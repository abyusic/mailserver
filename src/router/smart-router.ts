/**
 * === SMART ROUTER ===
 * Ye project ka "brain" hai. Jab email bhejni ho toh ye decide karta hai:
 * - Konsa provider use kare?
 * - Kiska quota bacha hai?
 * - Fail ho gaya toh next kisko try kare?
 * 
 * 3 Strategies:
 * 
 * 1. PRIORITY (default)
 *    → Pehle highest priority wala (priority=1)
 *    → Uska quota khatam? Next priority wala
 *    → Sab khatam? Error
 * 
 * 2. ROUND-ROBIN
 *    → Har email alag provider se (1→2→3→4→1→2...)
 *    → Equally distribute karta hai load
 * 
 * 3. FAILOVER
 *    → Sirf primary provider use karo
 *    → Agar send FAIL ho jaye (network error etc.) TABHI next pe jao
 *    → Quota full hona = fail nahi, wo priority jaisa kaam karega
 */

import {
  SendEmailRequest,
  SendEmailResponse,
  RoutingStrategy,
  ProviderConfig,
  RoutingDecision,
  SendAttempt,
  SkippedProvider,
  PersistedSettings,
} from "../config/types";
import { BaseProvider, createProvider } from "../providers";
import { QuotaTracker } from "../quota";
import { ActivityLogger } from "../tracking";

export class SmartRouter {
  private providers: BaseProvider[] = [];
  private providerConfigs: ProviderConfig[] = [];
  private quotaTracker: QuotaTracker;
  private strategy: RoutingStrategy;
  private roundRobinIndex: number = 0; // round-robin ke liye last used index
  private activityLogger?: ActivityLogger; // optional — Supabase configured ho toh

  constructor(
    providerConfigs: ProviderConfig[],
    quotaTracker: QuotaTracker,
    strategy: RoutingStrategy = "priority",
    activityLogger?: ActivityLogger
  ) {
    this.providerConfigs = providerConfigs;
    this.quotaTracker = quotaTracker;
    this.strategy = strategy;
    this.activityLogger = activityLogger;

    // Har config se provider instance banao (sirf enabled + configured wale)
    this.rebuildProviders();

    console.log(
      `[Router] Initialized with strategy="${strategy}", providers: [${this.providers.map((p) => p.name).join(", ")}]`
    );
  }

  /**
   * EMAIL BHEJO — ye main method hai
   * Strategy ke hisaab se provider choose karega aur bhejega
   */
  async send(email: SendEmailRequest): Promise<SendEmailResponse> {
    const startedAt = Date.now();

    // Poora decision trail collect karte jaao — ye Supabase mein log hoga
    const skipped: SkippedProvider[] = [];
    const attempts: SendAttempt[] = [];

    // Kitne recipients hain — providers per recipient count karte hain,
    // isliye quota check aur increment dono isi number pe depend karte hain.
    const recipientCount = countRecipients(email.to);

    // Available providers nikalo (jinke paas itne recipients ki jagah hai)
    const available = await this.getAvailableProviders(skipped, recipientCount);

    // Strategy ke hisaab se order decide karo
    const ordered = available.length > 0 ? this.orderByStrategy(available) : [];

    /** Har return path pe same decision object banane ke liye chhota helper */
    const buildDecision = (selectedProvider?: string): RoutingDecision => ({
      strategy: this.strategy,
      candidates: ordered.map((p) => p.name),
      skipped,
      attempts,
      selectedProvider,
      totalDurationMs: Date.now() - startedAt,
    });

    if (ordered.length === 0) {
      // Do bilkul alag wajah ho sakti hai, aur inka fix bhi alag hai:
      //   - pool khaali hai      → koi provider enabled/configured hi nahi
      //   - pool bhara par quota → sabka limit khatam
      // Pehle dono ke liye "quota khatam" jaata tha, jo galat direction deta tha.
      const inactive = this.describeInactiveProviders();

      if (this.providers.length === 0) {
        return {
          success: false,
          provider: "none",
          error:
            `Koi provider active nahi hai${inactive ? `: ${inactive}` : ""}. ` +
            `Dashboard se enable karo ya .env mein credentials daal ke server restart karo.`,
          timestamp: new Date().toISOString(),
          routing: buildDecision(),
        };
      }

      // Recipient count bata dete hain — "1 slot bacha tha par 3 chahiye the"
      // wala case warna confusing lagta hai.
      const detail =
        recipientCount > 1
          ? ` (${recipientCount} recipients ke liye jagah chahiye thi)`
          : "";

      return {
        success: false,
        provider: "none",
        error:
          `Sab active providers ka quota khatam ho gaya aaj ka.${detail}` +
          (inactive ? ` Pool se bahar: ${inactive}.` : ""),
        timestamp: new Date().toISOString(),
        routing: buildDecision(),
      };
    }

    // Try each provider in order until one succeeds
    for (const provider of ordered) {
      console.log(`[Router] Trying provider: ${provider.name}`);

      const attemptStartedAt = Date.now();
      const result = await provider.send(email);
      const durationMs = Date.now() - attemptStartedAt;

      attempts.push({
        provider: provider.name,
        success: result.success,
        error: result.error,
        durationMs,
      });

      if (result.success) {
        // Success! Quota counter badha do — PER RECIPIENT, per message nahi.
        // 3 logon ko bheja = provider ne 3 emails count kiye.
        await this.quotaTracker.increment(provider.name, recipientCount);
        console.log(
          `[Router] Email sent via ${provider.name} ✓ (${durationMs}ms, ${recipientCount} recipient(s))`
        );
        return { ...result, routing: buildDecision(provider.name) };
      }

      // Fail hua — next provider try karo
      console.warn(`[Router] ${provider.name} failed: ${result.error}. Trying next...`);
    }

    // Sab fail ho gaye.
    // Message mein batate hain ki asal mein KAUN try hua — "all providers"
    // sun ke lagta hai chaaron try hue, par disabled / credentials-missing
    // wale pool mein hi nahi aate. Wahi confusion debugging mehngi kar deti hai.
    const tried = ordered.map((p) => p.name).join(", ");
    const inactive = this.describeInactiveProviders();

    return {
      success: false,
      provider: "none",
      error:
        `Email nahi ja payi. Try kiye gaye providers: ${tried}.` +
        (inactive ? ` Pool se bahar: ${inactive}.` : "") +
        ` Har provider ki exact error "attempts" mein hai.`,
      timestamp: new Date().toISOString(),
      routing: buildDecision(),
    };
  }

  /**
   * Jo providers routing pool mein hi nahi aaye, unki wajah batao.
   * Sirf error messages ke liye — per-email activity log mein ye nahi jaata
   * (warna har email pe repeat hoke log bhar jaata).
   */
  private describeInactiveProviders(): string {
    const active = new Set(this.providers.map((p) => p.name));

    return this.providerConfigs
      .filter((c) => !active.has(c.name))
      .map((c) => {
        if (!c.enabled) return `${c.name} (disabled)`;
        if (c.credentials.pass === "") return `${c.name} (credentials missing)`;
        return c.name;
      })
      .join(", ");
  }

  /**
   * Strategy change karo (runtime pe, bina restart ke)
   */
  changeStrategy(newStrategy: RoutingStrategy): void {
    const previousStrategy = this.strategy;

    this.strategy = newStrategy;
    this.roundRobinIndex = 0; // reset round-robin counter
    console.log(`[Router] Strategy changed to: ${newStrategy}`);

    if (previousStrategy === newStrategy) return;

    // Supabase mein save karo — restart ke baad bhi yaad rahegi
    this.activityLogger?.saveStrategy(newStrategy);
    this.activityLogger?.log({
      eventType: "strategy.changed",
      message: `Routing strategy changed from "${previousStrategy}" to "${newStrategy}"`,
      metadata: { from: previousStrategy, to: newStrategy },
    });
  }

  /**
   * Provider ka priority/order change karo
   * newPriority = desired position (1-based index)
   * Ye swap karega — purane position wale ko current wale ki jagah dega
   */
  updatePriority(providerName: string, newPriority: number): boolean {
    // Sort by current priority to get current order
    const sorted = [...this.providerConfigs].sort((a, b) => a.priority - b.priority);
    const currentIndex = sorted.findIndex((c) => c.name === providerName);
    if (currentIndex === -1) return false;

    // newPriority is 1-based target index from dashboard
    const targetIndex = newPriority - 1;
    if (targetIndex < 0 || targetIndex >= sorted.length) return false;
    if (targetIndex === currentIndex) return false;

    // Swap in sorted array
    const temp = sorted[currentIndex];
    sorted[currentIndex] = sorted[targetIndex];
    sorted[targetIndex] = temp;

    // Reassign priorities based on new order (1, 2, 3, 4...)
    sorted.forEach((c, i) => {
      c.priority = i + 1;
    });

    // Rebuild providers list
    this.rebuildProviders();

    const newOrder = sorted.map((c) => c.name);
    console.log(`[Router] ${providerName} moved to position ${newPriority}. New order: ${newOrder.join(', ')}`);

    this.persistProviderSettings();
    this.activityLogger?.log({
      eventType: "provider.priority_changed",
      message: `${providerName} moved to position ${newPriority}. New order: ${newOrder.join(" → ")}`,
      provider: providerName,
      metadata: { newPriority, order: newOrder },
    });

    return true;
  }

  /**
   * Provider enable/disable karo
   */
  toggleProvider(providerName: string, enabled: boolean): boolean {
    const config = this.providerConfigs.find((c) => c.name === providerName);
    if (!config) return false;

    const wasEnabled = config.enabled;
    config.enabled = enabled;

    // Providers list rebuild karo
    this.rebuildProviders();

    console.log(`[Router] ${providerName} ${enabled ? "enabled" : "disabled"}`);

    if (wasEnabled === enabled) return true;

    this.persistProviderSettings();
    this.activityLogger?.log({
      eventType: "provider.toggled",
      message: `${providerName} ${enabled ? "enabled" : "disabled"}`,
      provider: providerName,
      metadata: { enabled },
    });

    return true;
  }

  /**
   * Boot pe Supabase se saved settings apply karo.
   * .env ke defaults ke upar ye override hoti hain.
   * Returns: kya-kya restore hua (boot log ke liye)
   */
  applySettings(settings: PersistedSettings): string[] {
    const applied: string[] = [];

    if (settings.strategy && settings.strategy !== this.strategy) {
      this.strategy = settings.strategy;
      this.roundRobinIndex = 0;
      applied.push(`strategy=${settings.strategy}`);
    }

    for (const saved of settings.providers) {
      const config = this.providerConfigs.find((c) => c.name === saved.provider);
      if (!config) continue; // Purana provider jo ab exist nahi karta — ignore

      if (config.priority !== saved.priority) {
        config.priority = saved.priority;
        applied.push(`${saved.provider}.priority=${saved.priority}`);
      }

      if (config.enabled !== saved.enabled) {
        config.enabled = saved.enabled;
        applied.push(`${saved.provider}.enabled=${saved.enabled}`);
      }
    }

    if (applied.length > 0) {
      this.rebuildProviders();
    }

    return applied;
  }

  /** Current strategy kya hai */
  getStrategy(): RoutingStrategy {
    return this.strategy;
  }

  /** Sab providers ki list (with configs) */
  getProviders(): ProviderConfig[] {
    return this.providerConfigs;
  }

  // ============ PRIVATE METHODS ============

  /**
   * Provider instances dobara banao current configs se.
   * Sirf enabled + credentials wale providers list mein aate hain.
   * (Constructor aur har config change ke baad ye chalta hai)
   */
  private rebuildProviders(): void {
    this.providers = this.providerConfigs
      .filter((c) => c.enabled)
      .filter((c) => c.credentials.pass !== "") // credentials missing toh skip
      .map((c) => createProvider(c));
  }

  /**
   * Current provider settings Supabase mein save karo.
   * Supabase off hai toh chup-chaap kuch nahi hota.
   */
  private persistProviderSettings(): void {
    this.activityLogger?.saveProviderSettings(
      this.providerConfigs.map((c) => ({
        provider: c.name,
        priority: c.priority,
        enabled: c.enabled,
      }))
    );
  }

  /**
   * Available providers nikalo — jinka quota abhi bacha hai
   */
  private async getAvailableProviders(
    skipped: SkippedProvider[] = [],
    recipientCount: number = 1
  ): Promise<BaseProvider[]> {
    const available: BaseProvider[] = [];

    for (const provider of this.providers) {
      const config = this.providerConfigs.find((c) => c.name === provider.name)!;

      // Poore recipient count ke liye jagah honi chahiye — aadha message
      // bhejne ka koi matlab nahi. Jagah kam hai toh next provider try karo.
      const hasQuota = await this.quotaTracker.isAvailable(
        provider.name,
        config.dailyLimit,
        config.monthlyLimit,
        recipientCount
      );

      if (hasQuota) {
        available.push(provider);
        continue;
      }

      // Kitni jagah bachi thi, ye bata dena debugging mein bahut kaam aata hai
      const status = await this.quotaTracker.getStatus(
        provider.name,
        config.dailyLimit,
        config.monthlyLimit
      );
      const dailyLeft = Math.max(0, config.dailyLimit - status.dailyUsed);
      const monthlyLeft = Math.max(0, config.monthlyLimit - status.monthlyUsed);

      const reason =
        recipientCount > 1
          ? `quota exhausted (needs ${recipientCount}, ${dailyLeft} left today / ${monthlyLeft} this month)`
          : "quota exhausted";

      console.log(`[Router] ${provider.name} — ${reason}, skipping`);
      // Ye skip reason pehle console mein gum ho jaata tha — ab log hota hai.
      // Disabled / credentials-missing providers ko yahan nahi daalte:
      // wo har email pe repeat hote aur activity log bhar dete.
      skipped.push({ provider: provider.name, reason });
    }

    return available;
  }

  /**
   * Strategy ke hisaab se providers ka order decide karo
   */
  private orderByStrategy(available: BaseProvider[]): BaseProvider[] {
    switch (this.strategy) {
      case "priority":
        return this.orderByPriority(available);

      case "round-robin":
        return this.orderByRoundRobin(available);

      case "failover":
        // Failover = basically priority, but retry sirf send failure pe
        return this.orderByPriority(available);

      default:
        return available;
    }
  }

  /**
   * Priority order — lowest number = highest priority
   */
  private orderByPriority(available: BaseProvider[]): BaseProvider[] {
    return [...available].sort((a, b) => {
      const configA = this.providerConfigs.find((c) => c.name === a.name)!;
      const configB = this.providerConfigs.find((c) => c.name === b.name)!;
      return configA.priority - configB.priority;
    });
  }

  /**
   * Round-robin — har baar agle provider se start karo
   * 1st email → Brevo, 2nd → Resend, 3rd → Mailjet, 4th → SMTP2GO,
   * 5th → Mailtrap, 6th → wapas Brevo...
   */
  private orderByRoundRobin(available: BaseProvider[]): BaseProvider[] {
    if (available.length === 0) return [];

    // Current index se start karo, wrap around
    const reordered: BaseProvider[] = [];
    for (let i = 0; i < available.length; i++) {
      const index = (this.roundRobinIndex + i) % available.length;
      reordered.push(available[index]);
    }

    // Next call ke liye index badha do
    this.roundRobinIndex = (this.roundRobinIndex + 1) % available.length;

    return reordered;
  }
}

// ==========================================
// HELPERS (module-level, stateless)
// ==========================================

/**
 * Ek recipient entry se asli email address nikalo.
 * "Abhishek <a@x.com>" → "a@x.com", "  A@X.com " → "a@x.com"
 */
function extractAddress(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Display-name format: Name <email@domain>
  const angled = trimmed.match(/<([^>]+)>/);
  const address = (angled ? angled[1] : trimmed).trim().toLowerCase();

  return address || null;
}

/**
 * Kitne DISTINCT recipients hain — quota isi hisaab se count hota hai.
 *
 * Ye kyun zaroori hai: providers per recipient count karte hain, per message
 * nahi. 3 logon ko ek email bhejna = provider ke liye 3 emails.
 *
 * Do edge cases handle karte hain:
 *  - nodemailer comma-separated string bhi accept karta hai
 *    ("a@x.com, b@y.com" = 2 recipients, 1 nahi)
 *  - duplicate addresses ek hi baar count hote hain
 *
 * Limitation: agar display name mein hi comma ho (e.g. `"Doe, John" <j@x.com>`)
 * toh usko split nahi karte — `<` wale entries ko single address maante hain.
 */
function countRecipients(to: string | string[]): number {
  const entries = Array.isArray(to) ? to : [to];
  const addresses = new Set<string>();

  for (const entry of entries) {
    if (typeof entry !== "string") continue;

    // `<` hai matlab display-name format hai — comma display name ka part
    // ho sakta hai, isliye split nahi karte.
    const parts = entry.includes("<") ? [entry] : entry.split(/[,;]/);

    for (const part of parts) {
      const address = extractAddress(part);
      if (address) addresses.add(address);
    }
  }

  // Kam se kam 1 — warna increment no-op ban jaata.
  // (Empty `to` ko route validation pehle hi reject kar deta hai.)
  return Math.max(1, addresses.size);
}
