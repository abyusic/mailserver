/**
 * === TYPES ===
 * Ye file poore project ke types define karti hai.
 * Isko samajh lo toh baaki sab samajh aa jayega.
 */

// ---------- Email Types ----------

/** Ek email bhejne ke liye ye info chahiye */
export interface SendEmailRequest {
  from: string;          // Sender — "Abhishek <hello@yourdomain.com>"
  to: string | string[]; // Recipient(s) — ek ya multiple
  subject: string;       // Subject line
  html?: string;         // HTML body (optional)
  text?: string;         // Plain text body (optional)
  replyTo?: string;      // Reply-to address (optional)
}

/** Email bhejne ke baad ye response milega */
export interface SendEmailResponse {
  success: boolean;
  messageId?: string;       // Provider ka message ID
  provider: string;         // Kis provider ne bheja — "brevo", "resend", etc.
  error?: string;           // Agar fail hua toh reason
  timestamp: string;        // Kab bheja
  routing?: RoutingDecision; // Router ne kya socha — logging/debug ke liye
}

/** Dashboard ke recent email history ka ek record */
export interface MailHistoryRecord {
  id: string;
  from: string;
  to: string[];
  subject: string;
  provider: string;
  messageId?: string;
  status: "delivered" | "failed";
  error?: string;
  timestamp: string;

  // --- Ye fields optional hain (purane Redis records mein nahi honge) ---
  strategy?: RoutingStrategy;    // Kis strategy se route hua
  attemptCount?: number;         // Kitne providers try kiye
  durationMs?: number;           // Poore send flow mein kitna time laga
  attempts?: SendAttempt[];      // Har attempt ka detail
  skipped?: SkippedProvider[];   // Jo providers skip hue + reason
  recipientCount?: number;       // Kitne recipients — quota isi hisaab se kata
}

// ---------- Provider Types ----------

/** Har provider ke credentials ka format */
export interface ProviderCredentials {
  host: string;         // SMTP host — e.g., "smtp-relay.brevo.com"
  port: number;         // Port — usually 587
  user: string;         // Username/login
  pass: string;         // Password/API key
}

/** Provider config — priority, limits, enabled/disabled */
export interface ProviderConfig {
  name: string;              // "brevo" | "resend" | "mailjet" | "smtp2go" | "mailtrap"
  priority: number;          // 1 = highest priority (pehle isse try karo)
  dailyLimit: number;        // Free tier daily cap
  monthlyLimit: number;      // Free tier monthly cap
  enabled: boolean;          // true = active, false = skip karo
  credentials: ProviderCredentials;
}

// ---------- Router Types ----------

/** Routing strategy — emails kaise distribute kare */
export type RoutingStrategy = "priority" | "round-robin" | "failover";

/**
 * priority    → Pehle highest priority (lowest number) wale se bhejo,
 *               quota full hone pe next pe jao
 * round-robin → Sab providers mein equally distribute karo
 * failover    → Sirf primary use karo, fail hone pe hi next pe switch
 */

/** Full router configuration */
export interface RouterConfig {
  strategy: RoutingStrategy;
  providers: ProviderConfig[];
}

/** Ek provider pe kiya gaya single send attempt */
export interface SendAttempt {
  provider: string;
  success: boolean;
  error?: string;
  durationMs: number;   // Is attempt mein kitna time laga
}

/** Kis provider ko kyun skip kiya (quota khatam, credentials missing, etc.) */
export interface SkippedProvider {
  provider: string;
  reason: string;
}

/**
 * Router ka poora decision trail — kaun candidate tha, kisko skip kiya,
 * kya try kiya, kaun jeeta. Ye Supabase mein log hota hai.
 */
export interface RoutingDecision {
  strategy: RoutingStrategy;
  candidates: string[];          // Try order mein available providers
  skipped: SkippedProvider[];    // Jo skip hue + reason
  attempts: SendAttempt[];       // Actually jo try kiye
  selectedProvider?: string;     // Jisne finally bheja
  totalDurationMs: number;       // Poore routing flow ka time
}

// ---------- Quota Types ----------

/** Ek provider ka current quota status */
export interface QuotaStatus {
  provider: string;
  dailyUsed: number;
  dailyLimit: number;
  monthlyUsed: number;
  monthlyLimit: number;
  isAvailable: boolean;   // true = abhi bhej sakta hai
}
// ---------- Activity Log Types (Supabase) ----------

/**
 * Har wo cheez jo hum activity log mein store karte hain.
 * Naming convention: "<subject>.<action>" — filter karna easy ho jaata hai.
 */
export type ActivityEventType =
  | "email.sent"                // Email successfully chala gaya
  | "email.failed"              // Sab providers fail ho gaye
  | "email.rejected"            // Request hi invalid thi (validation fail)
  | "provider.attempt_failed"   // Ek provider fail hua, next try kiya
  | "provider.skipped"          // Quota khatam tha, skip kiya
  | "provider.toggled"          // Dashboard se enable/disable hua
  | "provider.priority_changed" // Priority reorder hui
  | "strategy.changed"          // Routing strategy switch hui
  | "quota.snapshot"            // Periodic quota usage snapshot
  | "server.started"            // Boot hua
  | "server.stopped"            // Graceful shutdown
  | "error";                    // Kuch unexpected

/** Log ka severity level */
export type ActivityLevel = "info" | "warn" | "error";

/** Ek activity log likhne ke liye ye info chahiye */
export interface ActivityLogEntry {
  eventType: ActivityEventType;
  message: string;                        // Human-readable summary
  level?: ActivityLevel;                  // Default "info"
  provider?: string;                      // Kis provider se related hai (optional)
  refId?: string;                         // mail_logs.id — email se link karne ke liye
  metadata?: Record<string, unknown>;     // Extra structured data (jsonb mein jaata hai)
}

/** Supabase se wapas padha gaya activity log row */
export interface ActivityLogRecord extends ActivityLogEntry {
  id: number;
  level: ActivityLevel;
  createdAt: string;
}

/** /api/activity pe filter karne ke options */
export interface ActivityLogFilter {
  limit?: number;
  eventType?: ActivityEventType;
  level?: ActivityLevel;
  provider?: string;
  since?: string;        // ISO timestamp — iske baad wale logs
}

/** /api/mails pe filter karne ke options */
export interface MailLogFilter {
  limit?: number;
  provider?: string;
  status?: "delivered" | "failed";
  since?: string;
}

// ---------- Stats Types ----------

/** get_mail_stats() RPC se aane wala raw row */
export interface MailStatsRow {
  day: string;
  provider: string;
  delivered: number;
  failed: number;
}

/** Dashboard ke liye aggregate kiya hua stats bundle */
export interface MailStats {
  days: number;
  totals: {
    delivered: number;
    failed: number;
    total: number;
    successRate: number;   // 0-100, 1 decimal
  };
  byProvider: { provider: string; delivered: number; failed: number; total: number }[];
  byDay: { day: string; delivered: number; failed: number; total: number }[];
}

// ---------- Persisted Settings (Supabase) ----------

/**
 * Provider ki wo settings jo restart ke baad bhi yaad rehni chahiye.
 * Pehle ye sirf memory mein thi — restart pe reset ho jaati thi.
 */
export interface PersistedProviderSetting {
  provider: string;
  priority: number;
  enabled: boolean;
}

/** Boot pe Supabase se restore hone wali settings */
export interface PersistedSettings {
  strategy?: RoutingStrategy;
  providers: PersistedProviderSetting[];
}

// ---------- Contacts & Groups (Supabase) ----------

/**
 * Address kis taraf use hota hai:
 *   "from" → sender
 *   "to"   → recipient
 *   "both" → dono taraf use hua hai
 */
export type ContactRole = "from" | "to" | "both";

/** Ek saved email address */
export interface Contact {
  id: string;
  email: string;
  name?: string;
  role: ContactRole;
  createdAt: string;
  updatedAt: string;
}

/** Ek mailing group (bina members ke) */
export interface ContactGroup {
  id: string;
  name: string;
  description?: string;
  createdAt: string;
  memberCount: number;
}

/** Group + uske saare members */
export interface ContactGroupWithMembers extends ContactGroup {
  members: Contact[];
}

/** Naya contact banane/update karne ke liye input */
export interface ContactInput {
  email: string;
  name?: string;
  role?: ContactRole;
}

// ---------- Saved Messages / Templates (Supabase) ----------

/**
 * Ek saved message — subject + body ek naam ke neeche.
 *
 * Dono bodies store hoti hain kyunki dashboard mein do tab hain:
 *   bodyPlain → "Write (Auto-Markup)" wala raw text
 *   bodyHtml  → jo actually send hota hai
 * Dono save karne se load karne pe form exactly waisa hi wapas aata hai.
 */
export interface MessageTemplate {
  id: string;
  name: string;
  subject?: string;
  bodyPlain?: string;
  bodyHtml?: string;
  createdAt: string;
  updatedAt: string;
}

/** Message save/update karne ke liye input (naam se upsert hota hai) */
export interface MessageTemplateInput {
  name: string;
  subject?: string;
  bodyPlain?: string;
  bodyHtml?: string;
}

// ---------- Supabase Config ----------

/** Supabase connection ke liye config */
export interface SupabaseConfig {
  url: string;
  serviceKey: string;
  schema: string;
  /** true = url + serviceKey dono set hain, logging on hai */
  enabled: boolean;
  /** Runtime settings Supabase mein persist kare ya nahi */
  persistSettings: boolean;
  /** Kitne minute pe quota snapshot le (0 = band) */
  snapshotIntervalMinutes: number;
}
