/**
 * === ACTIVITY LOGGER (Supabase) ===
 * Ye class Supabase mein sab kuch permanently store karti hai:
 *
 *   mail_logs        → har email ka full record (routing trail ke saath)
 *   activity_logs    → audit trail (send, skip, config change, error, boot)
 *   quota_snapshots  → quota usage ka time-series
 *   provider_settings → provider priority/enabled (restart pe restore hota hai)
 *   app_settings     → routing strategy
 *
 * === DO IMPORTANT RULES ===
 *
 * 1. LOGGING KABHI EMAIL KO FAIL NAHI KARE.
 *    Writes fire-and-forget hain — hum unhe await nahi karte. Supabase down ho
 *    ya slow ho, email phir bhi normal speed se jaayega. Errors sirf console
 *    pe log hote hain, kabhi throw nahi hote.
 *
 * 2. SUPABASE OPTIONAL HAI.
 *    Config nahi hai toh har method chup-chaap no-op ho jaata hai.
 *    App Redis-only mode mein pehle ki tarah chalta rehta hai.
 *
 * Fire-and-forget writes track hote rehte hain taaki shutdown pe flush()
 * unka wait kar sake — warna last kuch logs gum ho jaate.
 */

import {
  ActivityLogEntry,
  ActivityLogFilter,
  ActivityLogRecord,
  MailHistoryRecord,
  MailLogFilter,
  MailStats,
  MailStatsRow,
  PersistedProviderSetting,
  PersistedSettings,
  QuotaStatus,
  RoutingStrategy,
  SupabaseConfig,
} from "../config/types";
import { createSupabaseClient, MailserverSupabase } from "./supabase-client";

/** Table names — ek jagah, taaki typo na ho */
const TABLE = {
  mailLogs: "mail_logs",
  activityLogs: "activity_logs",
  quotaSnapshots: "quota_snapshots",
  providerSettings: "provider_settings",
  appSettings: "app_settings",
} as const;

/** app_settings mein strategy is key pe rehti hai */
const STRATEGY_KEY = "routing_strategy";

/** Query limits — koi galti se 1 lakh rows na maang le */
const DEFAULT_QUERY_LIMIT = 100;
const MAX_QUERY_LIMIT = 500;

/**
 * Read queries pe timeout.
 * Writes fire-and-forget hain toh unki slowness kisi ko nahi dikhti, par reads
 * HTTP response ko block karte hain. Supabase down ho toh uska DNS/retry
 * ~7 second kha jaata tha — dashboard tab tak atka rehta tha. Ye timeout
 * fail-fast karta hai taaki /api/mails turant Redis pe fallback ho jaye.
 */
const READ_TIMEOUT_MS = 4_000;

/** Health check aur zyada aggressive — ye monitoring probe hai */
const HEALTH_TIMEOUT_MS = 2_500;

/** Itne consecutive failures ke baad hi dobara log karo (console flood se bachne ke liye) */
const FAILURE_LOG_INTERVAL = 25;

/** limit ko safe range mein le aao */
function clampLimit(limit: number | undefined): number {
  const value = Math.trunc(Number(limit) || DEFAULT_QUERY_LIMIT);
  return Math.min(Math.max(value, 1), MAX_QUERY_LIMIT);
}

export class ActivityLogger {
  private client: MailserverSupabase | null;
  private persistSettingsEnabled: boolean;

  /** Chal rahe fire-and-forget writes — flush() inka wait karta hai */
  private pending = new Set<Promise<unknown>>();

  /** Lagatar kitne writes fail hue (console flood control ke liye) */
  private consecutiveFailures = 0;

  constructor(supabaseConfig: SupabaseConfig) {
    this.client = createSupabaseClient(supabaseConfig);
    this.persistSettingsEnabled = supabaseConfig.enabled && supabaseConfig.persistSettings;

    if (this.client) {
      console.log(`[Supabase] Activity logging enabled (schema: ${supabaseConfig.schema})`);
    } else {
      console.log("[Supabase] Not configured — Redis-only mode (koi permanent log nahi)");
    }
  }

  /** Supabase configured hai ya nahi */
  get isEnabled(): boolean {
    return this.client !== null;
  }

  /** Settings persistence on hai ya nahi */
  get isPersistingSettings(): boolean {
    return this.persistSettingsEnabled && this.client !== null;
  }

  // ==========================================
  // WRITES — sab fire-and-forget
  // ==========================================

  /**
   * Ek email ka poora record save karo.
   * mail_logs mein 1 row + activity_logs mein us send ke saare events.
   */
  recordSend(record: MailHistoryRecord): void {
    this.fireAndForget("mail_logs insert", async (client) => {
      await this.insert(client, TABLE.mailLogs, {
        id: record.id,
        sent_at: record.timestamp,
        from_address: record.from,
        to_addresses: record.to,
        subject: record.subject,
        provider: record.provider,
        message_id: record.messageId ?? null,
        status: record.status,
        error: record.error ?? null,
        strategy: record.strategy ?? null,
        attempt_count: record.attemptCount ?? record.attempts?.length ?? 0,
        duration_ms: record.durationMs ?? null,
        attempts: record.attempts ?? [],
        skipped: record.skipped ?? [],
        recipient_count: record.recipientCount ?? record.to.length ?? 1,
      });
    });

    // Us send se jude saare activity events ek hi batch insert mein
    this.logMany(this.buildSendActivity(record));
  }

  /** Ek activity event log karo */
  log(entry: ActivityLogEntry): void {
    this.logMany([entry]);
  }

  /** Kai activity events ek saath log karo (ek round-trip) */
  logMany(entries: ActivityLogEntry[]): void {
    if (entries.length === 0) return;

    this.fireAndForget("activity_logs insert", async (client) => {
      await this.insert(client, TABLE.activityLogs, entries.map(toActivityRow));
    });
  }

  /** Sab providers ka quota usage snapshot save karo */
  recordQuotaSnapshot(statuses: QuotaStatus[]): void {
    if (statuses.length === 0) return;

    const capturedAt = new Date().toISOString();

    this.fireAndForget("quota_snapshots insert", async (client) => {
      await this.insert(
        client,
        TABLE.quotaSnapshots,
        statuses.map((status) => ({
          captured_at: capturedAt,
          provider: status.provider,
          daily_used: status.dailyUsed,
          daily_limit: status.dailyLimit,
          monthly_used: status.monthlyUsed,
          monthly_limit: status.monthlyLimit,
          is_available: status.isAvailable,
        }))
      );
    });
  }

  // ==========================================
  // SETTINGS PERSISTENCE
  // ==========================================

  /** Routing strategy save karo (restart pe restore hogi) */
  saveStrategy(strategy: RoutingStrategy): void {
    if (!this.persistSettingsEnabled) return;

    this.fireAndForget("app_settings upsert", async (client) => {
      const { error } = await client
        .from(TABLE.appSettings)
        .upsert(
          { key: STRATEGY_KEY, value: { strategy }, updated_at: new Date().toISOString() },
          { onConflict: "key" }
        );
      if (error) throw new Error(error.message);
    });
  }

  /** Provider priority/enabled save karo */
  saveProviderSettings(settings: PersistedProviderSetting[]): void {
    if (!this.persistSettingsEnabled || settings.length === 0) return;

    const updatedAt = new Date().toISOString();

    this.fireAndForget("provider_settings upsert", async (client) => {
      const { error } = await client.from(TABLE.providerSettings).upsert(
        settings.map((setting) => ({
          provider: setting.provider,
          priority: setting.priority,
          enabled: setting.enabled,
          updated_at: updatedAt,
        })),
        { onConflict: "provider" }
      );
      if (error) throw new Error(error.message);
    });
  }

  /**
   * Boot pe saved settings load karo.
   * Kuch bhi galat ho toh null — app .env defaults se chalu ho jayega.
   */
  async loadSettings(): Promise<PersistedSettings | null> {
    if (!this.persistSettingsEnabled || !this.client) return null;

    try {
      const [strategyResult, providersResult] = await Promise.all([
        this.client
          .from(TABLE.appSettings)
          .select("value")
          .eq("key", STRATEGY_KEY)
          .abortSignal(AbortSignal.timeout(READ_TIMEOUT_MS))
          .maybeSingle(),
        this.client
          .from(TABLE.providerSettings)
          .select("provider, priority, enabled")
          .abortSignal(AbortSignal.timeout(READ_TIMEOUT_MS)),
      ]);

      if (strategyResult.error) throw new Error(strategyResult.error.message);
      if (providersResult.error) throw new Error(providersResult.error.message);

      const rawStrategy = (strategyResult.data as { value?: { strategy?: string } } | null)?.value
        ?.strategy;
      const strategy = isRoutingStrategy(rawStrategy) ? rawStrategy : undefined;

      const providers: PersistedProviderSetting[] = (
        (providersResult.data ?? []) as {
          provider: string;
          priority: number;
          enabled: boolean;
        }[]
      ).map((row) => ({
        provider: row.provider,
        priority: row.priority,
        enabled: row.enabled,
      }));

      return { strategy, providers };
    } catch (error) {
      console.error(`[Supabase] Could not load saved settings: ${errorMessage(error)}`);
      return null;
    }
  }

  // ==========================================
  // READS — ye throw kar sakte hain, caller handle kare
  // ==========================================

  /** Mail history nikalo (Redis ke 100 record cap ke bina) */
  async getMails(filter: MailLogFilter = {}): Promise<MailHistoryRecord[]> {
    const client = this.requireClient();

    let query = client
      .from(TABLE.mailLogs)
      .select(
        "id, sent_at, from_address, to_addresses, subject, provider, message_id, status, error, strategy, attempt_count, duration_ms, attempts, skipped, recipient_count"
      )
      .order("sent_at", { ascending: false })
      .limit(clampLimit(filter.limit));

    if (filter.provider) query = query.eq("provider", filter.provider);
    if (filter.status) query = query.eq("status", filter.status);
    if (filter.since) query = query.gte("sent_at", filter.since);

    const { data, error } = await query.abortSignal(AbortSignal.timeout(READ_TIMEOUT_MS));
    if (error) throw new Error(`mail_logs query failed: ${error.message}`);

    return (data ?? []).map(toMailHistoryRecord);
  }

  /** Activity logs nikalo */
  async getActivity(filter: ActivityLogFilter = {}): Promise<ActivityLogRecord[]> {
    const client = this.requireClient();

    let query = client
      .from(TABLE.activityLogs)
      .select("id, created_at, event_type, level, message, provider, ref_id, metadata")
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(clampLimit(filter.limit));

    if (filter.eventType) query = query.eq("event_type", filter.eventType);
    if (filter.level) query = query.eq("level", filter.level);
    if (filter.provider) query = query.eq("provider", filter.provider);
    if (filter.since) query = query.gte("created_at", filter.since);

    const { data, error } = await query.abortSignal(AbortSignal.timeout(READ_TIMEOUT_MS));
    if (error) throw new Error(`activity_logs query failed: ${error.message}`);

    return (data ?? []).map(toActivityLogRecord);
  }

  /** Aggregate stats — pichhle N din ka delivered/failed breakdown */
  async getStats(days: number = 7): Promise<MailStats> {
    const client = this.requireClient();
    const safeDays = Math.min(Math.max(Math.trunc(Number(days) || 7), 1), 365);

    const { data, error } = await client
      .rpc("get_mail_stats", { p_days: safeDays })
      .abortSignal(AbortSignal.timeout(READ_TIMEOUT_MS));
    if (error) throw new Error(`get_mail_stats failed: ${error.message}`);

    return aggregateStats((data ?? []) as MailStatsRow[], safeDays);
  }

  /** Supabase reachable hai ya nahi (health endpoint ke liye) */
  async healthCheck(): Promise<boolean> {
    if (!this.client) return false;

    try {
      const { error } = await this.client
        .from(TABLE.appSettings)
        .select("key")
        .limit(1)
        .abortSignal(AbortSignal.timeout(HEALTH_TIMEOUT_MS));
      return !error;
    } catch {
      return false;
    }
  }

  // ==========================================
  // LIFECYCLE
  // ==========================================

  /**
   * Pending writes ka wait karo. Shutdown pe call hota hai taaki
   * last kuch logs gum na ho jaayein.
   */
  async flush(): Promise<void> {
    if (!this.client) return;

    // Flush ke dauraan naye writes bhi aa sakte hain — thoda loop maar lo
    for (let round = 0; round < 5 && this.pending.size > 0; round++) {
      await Promise.allSettled([...this.pending]);
    }
  }

  // ==========================================
  // PRIVATE
  // ==========================================

  /** Client chahiye — nahi hai toh clear error */
  private requireClient(): MailserverSupabase {
    if (!this.client) {
      throw new Error("Supabase configured nahi hai. SUPABASE_URL aur SUPABASE_SERVICE_KEY set karo.");
    }
    return this.client;
  }

  /**
   * Write ko background mein chala do aur track karo.
   * Error aaye toh sirf log — kabhi throw nahi.
   */
  private fireAndForget(
    label: string,
    run: (client: MailserverSupabase) => Promise<void>
  ): void {
    const client = this.client;
    if (!client) return;

    const task = run(client).then(
      () => this.onWriteSuccess(),
      (error: unknown) => this.onWriteFailure(label, error)
    );

    this.pending.add(task);
    void task.finally(() => this.pending.delete(task));
  }

  /** Insert helper — Supabase error ko exception banata hai */
  private async insert(
    client: MailserverSupabase,
    table: string,
    rows: Record<string, unknown> | Record<string, unknown>[]
  ): Promise<void> {
    const { error } = await client.from(table).insert(rows);
    if (error) throw new Error(error.message);
  }

  private onWriteSuccess(): void {
    if (this.consecutiveFailures > 0) {
      console.log(`[Supabase] Recovered after ${this.consecutiveFailures} failed write(s)`);
      this.consecutiveFailures = 0;
    }
  }

  private onWriteFailure(label: string, error: unknown): void {
    this.consecutiveFailures += 1;

    // Pehla failure log karo, phir har 25th — warna console bhar jayega
    const shouldLog =
      this.consecutiveFailures === 1 || this.consecutiveFailures % FAILURE_LOG_INTERVAL === 0;

    if (shouldLog) {
      console.error(
        `[Supabase] ${label} failed (${this.consecutiveFailures}x): ${errorMessage(error)}`
      );
    }
  }

  /**
   * Ek send ke record se activity events banao:
   * skipped providers, failed attempts, aur final result.
   */
  private buildSendActivity(record: MailHistoryRecord): ActivityLogEntry[] {
    const entries: ActivityLogEntry[] = [];
    const recipients = record.to.length;

    for (const skip of record.skipped ?? []) {
      entries.push({
        eventType: "provider.skipped",
        level: "warn",
        message: `${skip.provider} skipped: ${skip.reason}`,
        provider: skip.provider,
        refId: record.id,
        metadata: { reason: skip.reason },
      });
    }

    for (const attempt of record.attempts ?? []) {
      if (attempt.success) continue;
      entries.push({
        eventType: "provider.attempt_failed",
        level: "warn",
        message: `${attempt.provider} failed: ${attempt.error ?? "unknown error"}`,
        provider: attempt.provider,
        refId: record.id,
        metadata: { error: attempt.error ?? null, durationMs: attempt.durationMs },
      });
    }

    entries.push(
      record.status === "delivered"
        ? {
            eventType: "email.sent",
            level: "info",
            message: `Email sent via ${record.provider} to ${recipients} recipient(s): ${record.subject}`,
            provider: record.provider,
            refId: record.id,
            metadata: {
              subject: record.subject,
              recipients,
              messageId: record.messageId ?? null,
              strategy: record.strategy ?? null,
              attemptCount: record.attemptCount ?? null,
              durationMs: record.durationMs ?? null,
            },
          }
        : {
            eventType: "email.failed",
            level: "error",
            message: `Email failed after ${record.attemptCount ?? 0} attempt(s): ${record.error ?? "unknown error"}`,
            refId: record.id,
            metadata: {
              subject: record.subject,
              recipients,
              error: record.error ?? null,
              strategy: record.strategy ?? null,
              attemptCount: record.attemptCount ?? null,
              durationMs: record.durationMs ?? null,
            },
          }
    );

    return entries;
  }
}

// ==========================================
// MAPPERS + HELPERS (module-level, stateless)
// ==========================================

/** ActivityLogEntry → activity_logs row */
function toActivityRow(entry: ActivityLogEntry): Record<string, unknown> {
  return {
    event_type: entry.eventType,
    level: entry.level ?? "info",
    message: entry.message,
    provider: entry.provider ?? null,
    ref_id: entry.refId ?? null,
    metadata: entry.metadata ?? {},
  };
}

/** activity_logs row → ActivityLogRecord */
function toActivityLogRecord(row: any): ActivityLogRecord {
  return {
    id: Number(row.id),
    createdAt: row.created_at,
    eventType: row.event_type,
    level: row.level,
    message: row.message,
    provider: row.provider ?? undefined,
    refId: row.ref_id ?? undefined,
    metadata: row.metadata ?? {},
  };
}

/** mail_logs row → MailHistoryRecord (dashboard ka expected shape) */
function toMailHistoryRecord(row: any): MailHistoryRecord {
  return {
    id: row.id,
    from: row.from_address,
    to: row.to_addresses ?? [],
    subject: row.subject,
    provider: row.provider,
    messageId: row.message_id ?? undefined,
    status: row.status,
    error: row.error ?? undefined,
    timestamp: row.sent_at,
    strategy: row.strategy ?? undefined,
    attemptCount: row.attempt_count ?? undefined,
    durationMs: row.duration_ms ?? undefined,
    attempts: row.attempts ?? [],
    skipped: row.skipped ?? [],
    recipientCount: row.recipient_count ?? undefined,
  };
}

/** get_mail_stats() ke raw rows ko dashboard-friendly bundle mein badlo */
function aggregateStats(rows: MailStatsRow[], days: number): MailStats {
  const byProvider = new Map<string, { delivered: number; failed: number }>();
  const byDay = new Map<string, { delivered: number; failed: number }>();

  let delivered = 0;
  let failed = 0;

  for (const row of rows) {
    // PostgREST bigint ko string bhi bhej sakta hai — Number() se safe rakho
    const rowDelivered = Number(row.delivered) || 0;
    const rowFailed = Number(row.failed) || 0;

    delivered += rowDelivered;
    failed += rowFailed;

    const provider = byProvider.get(row.provider) ?? { delivered: 0, failed: 0 };
    provider.delivered += rowDelivered;
    provider.failed += rowFailed;
    byProvider.set(row.provider, provider);

    const day = byDay.get(row.day) ?? { delivered: 0, failed: 0 };
    day.delivered += rowDelivered;
    day.failed += rowFailed;
    byDay.set(row.day, day);
  }

  const total = delivered + failed;

  return {
    days,
    totals: {
      delivered,
      failed,
      total,
      // 1 decimal tak — 99.4 jaisa dikhe
      successRate: total === 0 ? 0 : Math.round((delivered / total) * 1000) / 10,
    },
    byProvider: [...byProvider.entries()]
      .map(([provider, counts]) => ({
        provider,
        delivered: counts.delivered,
        failed: counts.failed,
        total: counts.delivered + counts.failed,
      }))
      .sort((a, b) => b.total - a.total),
    byDay: [...byDay.entries()]
      .map(([day, counts]) => ({
        day,
        delivered: counts.delivered,
        failed: counts.failed,
        total: counts.delivered + counts.failed,
      }))
      .sort((a, b) => (a.day < b.day ? 1 : -1)),   // newest first
  };
}

/** Saved strategy value valid hai ya nahi */
function isRoutingStrategy(value: unknown): value is RoutingStrategy {
  return value === "priority" || value === "round-robin" || value === "failover";
}

/** Error ka message nikalo, kuch bhi ho */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
