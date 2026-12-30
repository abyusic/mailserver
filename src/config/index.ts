/**
 * === APP CONFIG ===
 * .env file se values padh ke ek structured config object banata hai.
 * Agar koi value missing hai toh clearly bata dega.
 */

import dotenv from "dotenv";
import { ProviderConfig, RouterConfig, RoutingStrategy, SupabaseConfig } from "./types";

// .env file load karo (project root se)
dotenv.config();

/** Helper — env variable padho, missing ho toh error */
function requireEnv(key: string): string {
  const value = process.env[key];
  if (!value) {
    throw new Error(`Missing environment variable: ${key}. Check your .env file!`);
  }
  return value;
}

/** Helper — env variable padho, optional hai toh default de do */
function optionalEnv(key: string, defaultValue: string): string {
  return process.env[key] || defaultValue;
}

/** Helper — number env variable, invalid ho toh default */
function numberEnv(key: string, defaultValue: number): number {
  const parsed = parseInt(process.env[key] || "", 10);
  return Number.isFinite(parsed) ? parsed : defaultValue;
}

/** Helper — boolean env variable ("false" likho toh off, warna default) */
function booleanEnv(key: string, defaultValue: boolean): boolean {
  const raw = process.env[key];
  if (raw === undefined || raw === "") return defaultValue;
  return raw !== "false" && raw !== "0";
}

// ---------- Provider Configs ----------

const brevoConfig: ProviderConfig = {
  name: "brevo",
  priority: 1,
  dailyLimit: 300,
  monthlyLimit: 9000,
  enabled: process.env.BREVO_ENABLED !== "false",
  credentials: {
    host: "smtp-relay.brevo.com",
    port: 587,
    user: optionalEnv("BREVO_USER", ""),
    pass: optionalEnv("BREVO_PASS", ""),
  },
};

const resendConfig: ProviderConfig = {
  name: "resend",
  priority: 2,
  dailyLimit: 100,
  monthlyLimit: 3000,
  enabled: process.env.RESEND_ENABLED !== "false",
  credentials: {
    host: "smtp.resend.com",
    port: 587,
    user: "resend",  // Resend mein username hamesha "resend" hota hai
    pass: optionalEnv("RESEND_API_KEY", ""),
  },
};

const mailjetConfig: ProviderConfig = {
  name: "mailjet",
  priority: 3,
  dailyLimit: 200,
  monthlyLimit: 6000,
  enabled: process.env.MAILJET_ENABLED !== "false",
  credentials: {
    host: "in-v3.mailjet.com",
    port: 587,
    user: optionalEnv("MAILJET_API_KEY", ""),
    pass: optionalEnv("MAILJET_SECRET_KEY", ""),
  },
};

const smtp2goConfig: ProviderConfig = {
  name: "smtp2go",
  priority: 4,
  dailyLimit: 200,
  monthlyLimit: 1000,
  enabled: process.env.SMTP2GO_ENABLED !== "false",
  credentials: {
    host: "mail.smtp2go.com",
    port: 587,
    user: optionalEnv("SMTP2GO_USER", ""),
    pass: optionalEnv("SMTP2GO_PASS", ""),
  },
};

const mailtrapConfig: ProviderConfig = {
  name: "mailtrap",
  priority: 5,
  dailyLimit: 150,
  monthlyLimit: 4000,
  enabled: process.env.MAILTRAP_ENABLED !== "false",
  credentials: {
    host: "live.smtp.mailtrap.io",
    port: 587,
    // Mailtrap mein SMTP username hamesha "api" hota hai. Override rakha hai
    // sirf isliye ki kabhi custom SMTP credentials use karne pade toh.
    user: optionalEnv("MAILTRAP_USER", "api"),
    pass: optionalEnv("MAILTRAP_API_TOKEN", ""),
  },
};

// ---------- Supabase Config ----------
// Supabase = durable storage. Redis fast counters ke liye rehta hai,
// Supabase mein activity logs / mail history / settings permanently save hote hain.
//
// IMPORTANT: Service key server-side hi use karo — browser mein kabhi nahi.
// Ye RLS bypass karta hai, isliye ye sirf .env mein rehni chahiye.

const supabaseUrl = optionalEnv("SUPABASE_URL", "").replace(/\/+$/, ""); // trailing slash hatao
const supabaseServiceKey =
  optionalEnv("SUPABASE_SERVICE_KEY", "") ||
  optionalEnv("SUPABASE_SERVICE_ROLE_KEY", "") ||  // alternate naam (Supabase dashboard aise dikhata hai)
  optionalEnv("SUPABASE_SECRET_KEY", "");          // naye sb_secret_... keys

const supabaseConfig: SupabaseConfig = {
  url: supabaseUrl,
  serviceKey: supabaseServiceKey,
  schema: optionalEnv("SUPABASE_SCHEMA", "public"),
  // Dono cheezein set hain toh hi on — warna app Redis-only mode mein chalta rahega
  enabled: supabaseUrl !== "" && supabaseServiceKey !== "",
  persistSettings: booleanEnv("SUPABASE_PERSIST_SETTINGS", true),
  snapshotIntervalMinutes: numberEnv("SUPABASE_SNAPSHOT_INTERVAL_MINUTES", 60),
};

// ---------- Full Config Export ----------

export const config = {
  /** Server port */
  port: parseInt(optionalEnv("PORT", "3000"), 10),

  /** Redis connection URL */
  redisUrl: optionalEnv("REDIS_URL", "redis://localhost:6379"),

  /** API key for protecting your mail server endpoints */
  apiKey: optionalEnv("API_KEY", ""),

  /** Supabase — activity logs, mail history, quota snapshots, settings */
  supabase: supabaseConfig,

  /** Router configuration */
  router: {
    strategy: optionalEnv("ROUTING_STRATEGY", "priority") as RoutingStrategy,
    providers: [brevoConfig, resendConfig, mailjetConfig, smtp2goConfig, mailtrapConfig],
  } as RouterConfig,
};

export type AppConfig = typeof config;
