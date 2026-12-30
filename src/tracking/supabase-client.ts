/**
 * === SUPABASE CLIENT ===
 * Sirf ek kaam karta hai: Supabase client banao (agar configured hai).
 *
 * Design decision:
 * - Config nahi hai toh `null` return karta hai, error nahi throw karta.
 *   Isse app Supabase ke bina bhi chalta rehta hai (Redis-only mode).
 * - Service key use hoti hai — ye RLS bypass karti hai, isliye ye client
 *   SIRF server pe banna chahiye, browser mein kabhi nahi.
 * - Auth session persist nahi karte — hum service key se server-to-server
 *   baat kar rahe hain, koi logged-in user nahi hai.
 */

import { createClient, SupabaseClient } from "@supabase/supabase-js";
import { SupabaseConfig } from "../config/types";

/**
 * Generated `Database` types nahi hain, isliye `any` + `string` schema.
 * Queries ke results ko hum khud apne types mein map karte hain.
 */
export type MailserverSupabase = SupabaseClient<any, string, string>;

/** Supabase requests itne ms mein complete hone chahiye, warna abort */
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * Client banao. Config incomplete hai toh null.
 */
export function createSupabaseClient(supabaseConfig: SupabaseConfig): MailserverSupabase | null {
  if (!supabaseConfig.enabled) {
    return null;
  }

  return createClient<any, string>(supabaseConfig.url, supabaseConfig.serviceKey, {
    db: {
      schema: supabaseConfig.schema,
      // Supabase hang ho jaye toh request lataki na rahe
      timeout: REQUEST_TIMEOUT_MS,
    },
    auth: {
      // Server-side hai — na session save karna hai, na token refresh
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
    global: {
      headers: { "x-client-info": "mailserver" },
    },
  });
}
