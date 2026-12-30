/**
 * === QUOTA TRACKER ===
 * Ye Redis mein track karta hai ki har provider ne aaj kitne email bheje.
 * 
 * Kaise kaam karta hai:
 * - Har baar email bhejne pe counter badhta hai
 * - Daily counter automatically midnight ko reset hota hai (Redis TTL se)
 * - Monthly counter month end pe reset hota hai
 * - Jab limit poori ho jaati hai, provider "unavailable" ho jaata hai
 * 
 * Redis Keys:
 * - quota:daily:{provider}  → aaj kitne bheje (TTL: end of day)
 * - quota:monthly:{provider} → is mahine kitne bheje (TTL: end of month)
 */

import Redis from "ioredis";
import { MailHistoryRecord, QuotaStatus } from "../config/types";

export class QuotaTracker {
  private redis: Redis;

  constructor(redisUrl: string) {
    this.redis = new Redis(redisUrl, {
      // Agar Redis connect nahi ho paya toh app crash na ho
      maxRetriesPerRequest: 3,
      retryStrategy(times) {
        // 3 baar try karo, phir band
        if (times > 3) return null;
        return Math.min(times * 200, 2000); // 200ms, 400ms, 600ms wait
      },
    });

    this.redis.on("error", (err) => {
      console.error("[QuotaTracker] Redis error:", err.message);
    });
  }

  /**
   * Email bheja → counter badha do
   * Ye tab call hota hai jab email successfully send ho jaye
   */
  async increment(provider: string, count: number = 1): Promise<void> {
    const dailyKey = `quota:daily:${provider}`;
    const monthlyKey = `quota:monthly:${provider}`;

    // Providers PER RECIPIENT count karte hain, per message nahi.
    // 3 logon ko ek email = provider ke liye 3 emails. Isliye INCRBY.
    const step = Math.max(1, Math.trunc(count) || 1);

    // Daily counter badha do
    await this.redis.incrby(dailyKey, step);

    // Agar ye key naya hai (pehli baar aaj) toh TTL set karo → midnight tak
    const dailyTTL = await this.redis.ttl(dailyKey);
    if (dailyTTL === -1) {
      // -1 = no expiry set, toh set karo
      const secondsTillMidnight = this.getSecondsTillMidnight();
      await this.redis.expire(dailyKey, secondsTillMidnight);
    }

    // Monthly counter badha do
    await this.redis.incrby(monthlyKey, step);

    // Monthly key ka TTL — month end tak
    const monthlyTTL = await this.redis.ttl(monthlyKey);
    if (monthlyTTL === -1) {
      const secondsTillMonthEnd = this.getSecondsTillMonthEnd();
      await this.redis.expire(monthlyKey, secondsTillMonthEnd);
    }
  }

  /**
   * Check karo ki provider itne recipients ke liye available hai ya nahi.
   *
   * `needed` = kitne recipients hain. Ye important hai: 3 recipients ke liye
   * 3 quota slots chahiye. Agar sirf 1 slot bacha hai toh ye provider skip
   * karna padega, warna provider apni limit cross kar ke reject karega.
   *
   * Returns: true = itne recipients bhej sakta hai, false = jagah nahi bachi
   */
  async isAvailable(
    provider: string,
    dailyLimit: number,
    monthlyLimit: number,
    needed: number = 1
  ): Promise<boolean> {
    const status = await this.getStatus(provider, dailyLimit, monthlyLimit);
    const slots = Math.max(1, Math.trunc(needed) || 1);

    return (
      status.dailyUsed + slots <= dailyLimit && status.monthlyUsed + slots <= monthlyLimit
    );
  }

  /**
   * Provider ka full quota status nikalo
   * Dashboard/API pe dikhane ke liye useful
   */
  async getStatus(provider: string, dailyLimit: number, monthlyLimit: number): Promise<QuotaStatus> {
    const dailyKey = `quota:daily:${provider}`;
    const monthlyKey = `quota:monthly:${provider}`;

    // Redis se current counts padho
    const [dailyStr, monthlyStr] = await Promise.all([
      this.redis.get(dailyKey),
      this.redis.get(monthlyKey),
    ]);

    const dailyUsed = parseInt(dailyStr || "0", 10);
    const monthlyUsed = parseInt(monthlyStr || "0", 10);

    return {
      provider,
      dailyUsed,
      dailyLimit,
      monthlyUsed,
      monthlyLimit,
      // Available = daily limit ke andar AND monthly limit ke andar
      isAvailable: dailyUsed < dailyLimit && monthlyUsed < monthlyLimit,
    };
  }

  /**
   * Sab providers ka status ek saath nikalo
   */
  async getAllStatus(
    providers: { name: string; dailyLimit: number; monthlyLimit: number }[]
  ): Promise<QuotaStatus[]> {
    const statuses = await Promise.all(
      providers.map((p) => this.getStatus(p.name, p.dailyLimit, p.monthlyLimit))
    );
    return statuses;
  }

  /**
   * Manually reset karo kisi provider ka counter
   * Testing ya emergency mein useful
   */
  async reset(provider: string): Promise<void> {
    await Promise.all([
      this.redis.del(`quota:daily:${provider}`),
      this.redis.del(`quota:monthly:${provider}`),
    ]);
  }

  /** Sab providers ka counter reset */
  async resetAll(providers: string[]): Promise<void> {
    await Promise.all(providers.map((p) => this.reset(p)));
  }

  /** Recent email history ko Redis mein newest-first save karo */
  async recordMail(record: MailHistoryRecord): Promise<void> {
    await this.redis
      .multi()
      .lpush("mail:history", JSON.stringify(record))
      .ltrim("mail:history", 0, 99)
      .exec();
  }

  /** Dashboard ke liye recent email history nikalo */
  async getRecentMails(limit: number = 100): Promise<MailHistoryRecord[]> {
    const safeLimit = Math.min(Math.max(Math.trunc(limit) || 100, 1), 100);
    const records = await this.redis.lrange("mail:history", 0, safeLimit - 1);

    return records.flatMap((record) => {
      try {
        return [JSON.parse(record) as MailHistoryRecord];
      } catch {
        console.warn("[QuotaTracker] Invalid mail history record skipped");
        return [];
      }
    });
  }

  /** Redis connection band karo (graceful shutdown ke liye) */
  async disconnect(): Promise<void> {
    await this.redis.quit();
  }

  // --- Helper Methods ---

  /** Aaj midnight tak kitne seconds bache hain */
  private getSecondsTillMidnight(): number {
    const now = new Date();
    const midnight = new Date(now);
    midnight.setHours(24, 0, 0, 0); // next midnight
    return Math.ceil((midnight.getTime() - now.getTime()) / 1000);
  }

  /** Is month ke end tak kitne seconds bache hain */
  private getSecondsTillMonthEnd(): number {
    const now = new Date();
    const monthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 1); // next month 1st
    return Math.ceil((monthEnd.getTime() - now.getTime()) / 1000);
  }
}
