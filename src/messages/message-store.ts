/**
 * === MESSAGE STORE (Supabase) ===
 * Save ki hui messages ka manager.
 *
 *   message_templates → naam ke neeche saved subject + body
 *
 * ContactStore recipients yaad rakhta hai, ye content yaad rakhta hai.
 * Jo mail baar baar bhejni hoti hai (welcome mail, monthly update) usko ek
 * naam de do — dashboard se ek click mein compose form mein load ho jaayegi.
 *
 * === Errors ka contract (ContactStore jaisa hi) ===
 * Ye class user ke direct actions handle karti hai ("message save karo",
 * "delete karo"), toh errors THROW hote hain taaki dashboard bata sake ki
 * kaam nahi hua. Routes inhe 503 (Supabase off) ya 502 mein badalte hain.
 *
 * Supabase configured nahi hai toh isEnabled false rehta hai.
 */

import { MessageTemplate, MessageTemplateInput, SupabaseConfig } from "../config/types";
import { createSupabaseClient, MailserverSupabase } from "../tracking/supabase-client";

const TABLE = "message_templates";

/** Reads pe timeout — dashboard atka na rahe */
const READ_TIMEOUT_MS = 4_000;

/** Ek request mein max kitni messages return karein */
const MAX_ROWS = 500;

/** Naam ya id detect karne ke liye (resolveTemplate) */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** message_templates se jo columns chahiye */
const TEMPLATE_COLUMNS = "id, name, subject, body_plain, body_html, created_at, updated_at";

export class MessageStore {
  private client: MailserverSupabase | null;

  constructor(supabaseConfig: SupabaseConfig) {
    this.client = createSupabaseClient(supabaseConfig);
  }

  /** Supabase configured hai ya nahi */
  get isEnabled(): boolean {
    return this.client !== null;
  }

  /** Saari saved messages, naam se sorted */
  async listTemplates(): Promise<MessageTemplate[]> {
    const client = this.requireClient();

    const { data, error } = await client
      .from(TABLE)
      .select(TEMPLATE_COLUMNS)
      .order("name", { ascending: true })
      .limit(MAX_ROWS)
      .abortSignal(AbortSignal.timeout(READ_TIMEOUT_MS));

    if (error) throw new Error(`templates query failed: ${error.message}`);

    return (data ?? []).map(toTemplate);
  }

  /**
   * Message save karo. Naam pehle se hai toh purana overwrite ho jaata hai
   * (name unique hai, wahi conflict target hai) — duplicate nahi banta.
   *
   * updated_at yahan se explicitly bhejte hain: is schema mein koi trigger
   * nahi hai, toh overwrite pe wo apne aap nahi badlega.
   */
  async saveTemplate(input: MessageTemplateInput): Promise<MessageTemplate> {
    const client = this.requireClient();

    const name = String(input.name ?? "").trim();
    if (!name) throw new Error("Message ka naam chahiye.");

    const subject = blankToNull(input.subject);
    const bodyPlain = blankToNull(input.bodyPlain);
    const bodyHtml = blankToNull(input.bodyHtml);

    // Poora khaali message save karne ka koi matlab nahi
    if (!subject && !bodyPlain && !bodyHtml) {
      throw new Error("Message khaali hai — subject ya body mein kuch toh likho.");
    }

    const { data, error } = await client
      .from(TABLE)
      .upsert(
        {
          name,
          subject,
          body_plain: bodyPlain,
          body_html: bodyHtml,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "name" }
      )
      .select(TEMPLATE_COLUMNS)
      .abortSignal(AbortSignal.timeout(READ_TIMEOUT_MS));

    if (error) throw new Error(`template save failed: ${error.message}`);

    const row = (data ?? [])[0];
    if (!row) throw new Error("Message save nahi hua — Supabase ne kuch return nahi kiya.");

    return toTemplate(row);
  }

  /** Message delete karo */
  async deleteTemplate(id: string): Promise<boolean> {
    const client = this.requireClient();

    const { data, error } = await client
      .from(TABLE)
      .delete()
      .eq("id", id)
      .select("id")
      .abortSignal(AbortSignal.timeout(READ_TIMEOUT_MS));

    if (error) throw new Error(`template delete failed: ${error.message}`);

    return (data ?? []).length > 0;
  }

  /**
   * Naam ya id do → poori message milegi.
   * /api/send isse use karta hai jab `template` bheja jaata hai.
   *
   * Returns: null agar aisi koi message hi nahi hai.
   */
  async resolveTemplate(nameOrId: string): Promise<MessageTemplate | null> {
    const client = this.requireClient();

    const value = String(nameOrId ?? "").trim();
    if (!value) return null;

    let query = client.from(TABLE).select(TEMPLATE_COLUMNS).limit(1);

    // UUID jaisa dikhta hai toh id se dhundo, warna naam se
    query = UUID_PATTERN.test(value) ? query.eq("id", value) : query.eq("name", value);

    const { data, error } = await query.abortSignal(AbortSignal.timeout(READ_TIMEOUT_MS));
    if (error) throw new Error(`template lookup failed: ${error.message}`);

    const row = (data ?? [])[0];
    return row ? toTemplate(row) : null;
  }

  // ==========================================
  // PRIVATE
  // ==========================================

  private requireClient(): MailserverSupabase {
    if (!this.client) {
      throw new Error(
        "Saved messages Supabase pe store hoti hain. .env mein SUPABASE_URL aur SUPABASE_SERVICE_KEY set karo."
      );
    }
    return this.client;
  }
}

// ==========================================
// MAPPERS + HELPERS (module-level, stateless)
// ==========================================

/** message_templates row → MessageTemplate */
function toTemplate(row: any): MessageTemplate {
  return {
    id: row.id,
    name: row.name,
    subject: row.subject ?? undefined,
    bodyPlain: row.body_plain ?? undefined,
    bodyHtml: row.body_html ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Khaali / sirf whitespace wali string ko null banao.
 * Body ke andar ki formatting waise hi rehti hai — sirf dono kinaare trim
 * hote hain, taaki " " jaisi body database mein na jaaye.
 */
function blankToNull(value: string | undefined | null): string | null {
  const trimmed = String(value ?? "").trim();
  return trimmed === "" ? null : trimmed;
}
