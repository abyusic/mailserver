/**
 * === CONTACT STORE (Supabase) ===
 * Saved email addresses aur mailing groups ka manager.
 *
 *   contacts              → saved from/to addresses (dashboard dropdown ke liye)
 *   contact_groups        → named lists ("team", "customers")
 *   contact_group_members → kaun kis group mein hai
 *
 * === ActivityLogger se farak ===
 * ActivityLogger fire-and-forget hai kyunki logging kabhi email fail nahi
 * karni chahiye. Ye class ULTA hai: ye user ke direct actions handle karti hai
 * ("contact save karo", "group banao"), toh errors THROW hote hain taaki
 * dashboard user ko bata sake ki kaam nahi hua.
 *
 * Ek exception: captureFromSend() fire-and-forget hai — wo background mein
 * addresses yaad rakhta hai, uska fail hona kisi ko dikhna nahi chahiye.
 *
 * Supabase configured nahi hai toh isEnabled false rehta hai aur baaki methods
 * clear error throw karte hain (routes usse 503 bana dete hain).
 */

import {
  Contact,
  ContactGroup,
  ContactGroupWithMembers,
  ContactInput,
  ContactRole,
  SupabaseConfig,
} from "../config/types";
import { createSupabaseClient, MailserverSupabase } from "../tracking/supabase-client";

const TABLE = {
  contacts: "contacts",
  groups: "contact_groups",
  members: "contact_group_members",
} as const;

/** Reads pe timeout — dashboard atka na rahe */
const READ_TIMEOUT_MS = 4_000;

/** Ek request mein max kitne contacts/groups return karein */
const MAX_ROWS = 1_000;

/** Group name/id detect karne ke liye */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** contacts table se jo columns chahiye */
const CONTACT_COLUMNS = "id, email, name, role, created_at, updated_at";

export class ContactStore {
  private client: MailserverSupabase | null;

  constructor(supabaseConfig: SupabaseConfig) {
    this.client = createSupabaseClient(supabaseConfig);
  }

  /** Supabase configured hai ya nahi */
  get isEnabled(): boolean {
    return this.client !== null;
  }

  // ==========================================
  // CONTACTS
  // ==========================================

  /** Saare saved addresses. role do toh sirf wahi (+ "both") wale aayenge. */
  async listContacts(role?: ContactRole): Promise<Contact[]> {
    const client = this.requireClient();

    let query = client
      .from(TABLE.contacts)
      .select(CONTACT_COLUMNS)
      .order("email", { ascending: true })
      .limit(MAX_ROWS);

    // "from" maanga toh 'both' bhi bhejo — wo dono taraf valid hai
    if (role === "from" || role === "to") {
      query = query.in("role", [role, "both"]);
    }

    const { data, error } = await query.abortSignal(AbortSignal.timeout(READ_TIMEOUT_MS));
    if (error) throw new Error(`contacts query failed: ${error.message}`);

    return (data ?? []).map(toContact);
  }

  /**
   * Contact add karo ya update karo.
   * Email normalize + validate Postgres function karti hai, aur role merge
   * bhi wahi handle karti hai ('to' + 'from' = 'both').
   */
  async upsertContact(input: ContactInput): Promise<Contact> {
    const client = this.requireClient();

    const { data, error } = await client
      .rpc("upsert_contact", {
        p_email: input.email,
        p_name: input.name ?? null,
        p_role: input.role ?? "to",
      })
      .abortSignal(AbortSignal.timeout(READ_TIMEOUT_MS));

    if (error) throw new Error(cleanDbError(error.message));

    // RPC ek single row return karti hai (kabhi array mein wrapped)
    const row = Array.isArray(data) ? data[0] : data;
    if (!row) throw new Error("Contact save nahi hua — Supabase ne kuch return nahi kiya.");

    return toContact(row);
  }

  /** Contact delete karo. Uski group memberships bhi cascade se chali jaati hain. */
  async deleteContact(id: string): Promise<boolean> {
    const client = this.requireClient();

    const { data, error } = await client
      .from(TABLE.contacts)
      .delete()
      .eq("id", id)
      .select("id")
      .abortSignal(AbortSignal.timeout(READ_TIMEOUT_MS));

    if (error) throw new Error(`contact delete failed: ${error.message}`);

    return (data ?? []).length > 0;
  }

  // ==========================================
  // GROUPS
  // ==========================================

  /**
   * Saare groups + unke members.
   * PostgREST ka nested select use karte hain — ek hi round trip mein
   * group, membership aur contact sab aa jaate hain.
   */
  async listGroups(): Promise<ContactGroupWithMembers[]> {
    const client = this.requireClient();

    const { data, error } = await client
      .from(TABLE.groups)
      .select(
        `id, name, description, created_at,
         ${TABLE.members}(contact_id, ${TABLE.contacts}(${CONTACT_COLUMNS}))`
      )
      .order("name", { ascending: true })
      .limit(MAX_ROWS)
      .abortSignal(AbortSignal.timeout(READ_TIMEOUT_MS));

    if (error) throw new Error(`groups query failed: ${error.message}`);

    return (data ?? []).map(toGroupWithMembers);
  }

  /** Naya group banao */
  async createGroup(name: string, description?: string): Promise<ContactGroup> {
    const client = this.requireClient();

    const cleanName = String(name ?? "").trim();
    if (!cleanName) throw new Error("Group ka naam chahiye.");

    const { data, error } = await client
      .from(TABLE.groups)
      .insert({
        name: cleanName,
        description: description?.trim() || null,
      })
      .select("id, name, description, created_at")
      .abortSignal(AbortSignal.timeout(READ_TIMEOUT_MS));

    if (error) {
      // 23505 = unique violation → duplicate group name
      if (error.code === "23505") {
        throw new Error(`"${cleanName}" naam ka group already exist karta hai.`);
      }
      throw new Error(`group create failed: ${error.message}`);
    }

    const row = (data ?? [])[0];
    if (!row) throw new Error("Group banane ke baad kuch return nahi hua.");

    return { ...toGroup(row), memberCount: 0 };
  }

  /** Group delete karo (members ki memberships cascade, contacts safe rehte hain) */
  async deleteGroup(id: string): Promise<boolean> {
    const client = this.requireClient();

    const { data, error } = await client
      .from(TABLE.groups)
      .delete()
      .eq("id", id)
      .select("id")
      .abortSignal(AbortSignal.timeout(READ_TIMEOUT_MS));

    if (error) throw new Error(`group delete failed: ${error.message}`);

    return (data ?? []).length > 0;
  }

  /**
   * Group mein emails add karo.
   * Har email pehle contact ban jaati hai (ya existing use hoti hai),
   * phir membership add hoti hai. Already-member ho toh chup-chaap skip.
   */
  async addGroupMembers(groupId: string, emails: string[]): Promise<Contact[]> {
    const client = this.requireClient();

    const unique = [...new Set(emails.map((e) => String(e ?? "").trim()).filter(Boolean))];
    if (unique.length === 0) throw new Error("Kam se kam ek email address do.");

    // Pehle contacts banao/dhundo — validation Postgres function karti hai
    const contacts: Contact[] = [];
    for (const email of unique) {
      contacts.push(await this.upsertContact({ email, role: "to" }));
    }

    // Phir memberships. ignoreDuplicates = already member ho toh error na do.
    const { error } = await client.from(TABLE.members).upsert(
      contacts.map((contact) => ({ group_id: groupId, contact_id: contact.id })),
      { onConflict: "group_id,contact_id", ignoreDuplicates: true }
    );

    if (error) {
      // 23503 = FK violation → group id galat hai
      if (error.code === "23503") throw new Error("Aisa koi group nahi mila.");
      throw new Error(`group members add failed: ${error.message}`);
    }

    return contacts;
  }

  /** Group se ek member hatao (contact delete nahi hota, sirf membership) */
  async removeGroupMember(groupId: string, contactId: string): Promise<boolean> {
    const client = this.requireClient();

    const { data, error } = await client
      .from(TABLE.members)
      .delete()
      .eq("group_id", groupId)
      .eq("contact_id", contactId)
      .select("contact_id")
      .abortSignal(AbortSignal.timeout(READ_TIMEOUT_MS));

    if (error) throw new Error(`group member remove failed: ${error.message}`);

    return (data ?? []).length > 0;
  }

  /**
   * Group ka naam ya id do → uske saare email addresses milenge.
   * /api/send isse use karta hai jab `group` bheja jaata hai.
   *
   * Returns: null agar group hi nahi mila (empty array = group hai par khaali)
   */
  async resolveGroupEmails(nameOrId: string): Promise<{ name: string; emails: string[] } | null> {
    const client = this.requireClient();

    const value = String(nameOrId ?? "").trim();
    if (!value) return null;

    let query = client
      .from(TABLE.groups)
      .select(`name, ${TABLE.members}(${TABLE.contacts}(email))`)
      .limit(1);

    // UUID jaisa dikhta hai toh id se dhundo, warna naam se
    query = UUID_PATTERN.test(value) ? query.eq("id", value) : query.eq("name", value);

    const { data, error } = await query.abortSignal(AbortSignal.timeout(READ_TIMEOUT_MS));
    if (error) throw new Error(`group lookup failed: ${error.message}`);

    const row = (data ?? [])[0] as any;
    if (!row) return null;

    const emails = (row[TABLE.members] ?? [])
      .map((member: any) => member?.[TABLE.contacts]?.email)
      .filter((email: unknown): email is string => typeof email === "string" && email.length > 0);

    return { name: row.name, emails: [...new Set<string>(emails)] };
  }

  // ==========================================
  // AUTO-CAPTURE
  // ==========================================

  /**
   * Send ke baad addresses chup-chaap yaad kar lo, taaki agli baar dropdown
   * mein mil jaayein. Fire-and-forget — ye fail ho toh kisi ko farak nahi.
   *
   * Sirf SUCCESSFUL sends pe call hota hai, warna typo'd addresses bhi
   * contact list mein bhar jaate.
   */
  captureFromSend(from: string, recipients: string[]): void {
    if (!this.client) return;

    void (async () => {
      try {
        // Sender "Name <email>" format mein ho sakta hai — address nikalo
        const fromAddress = extractAddress(from);
        if (fromAddress) {
          await this.upsertContact({ email: fromAddress, name: extractName(from), role: "from" });
        }

        for (const recipient of recipients) {
          const address = extractAddress(recipient);
          if (!address) continue;
          await this.upsertContact({
            email: address,
            name: extractName(recipient),
            role: "to",
          });
        }
      } catch (error) {
        // Chup-chaap log — user ka send already ho chuka hai
        console.warn(
          `[Contacts] Auto-save skip hua: ${error instanceof Error ? error.message : error}`
        );
      }
    })();
  }

  // ==========================================
  // PRIVATE
  // ==========================================

  private requireClient(): MailserverSupabase {
    if (!this.client) {
      throw new Error(
        "Contacts Supabase pe store hote hain. .env mein SUPABASE_URL aur SUPABASE_SERVICE_KEY set karo."
      );
    }
    return this.client;
  }
}

// ==========================================
// MAPPERS + HELPERS (module-level, stateless)
// ==========================================

/** contacts row → Contact */
function toContact(row: any): Contact {
  return {
    id: row.id,
    email: row.email,
    name: row.name ?? undefined,
    role: row.role,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** contact_groups row → ContactGroup (member count ke bina) */
function toGroup(row: any): ContactGroup {
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? undefined,
    createdAt: row.created_at,
    memberCount: 0,
  };
}

/** Nested group row → ContactGroupWithMembers */
function toGroupWithMembers(row: any): ContactGroupWithMembers {
  const memberRows = row[TABLE.members] ?? [];

  const members: Contact[] = memberRows
    .map((member: any) => member?.[TABLE.contacts])
    .filter(Boolean)
    .map(toContact)
    .sort((a: Contact, b: Contact) => a.email.localeCompare(b.email));

  return {
    ...toGroup(row),
    memberCount: members.length,
    members,
  };
}

/** "Abhishek <a@x.com>" → "a@x.com" */
function extractAddress(raw: string): string | null {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return null;

  const angled = trimmed.match(/<([^>]+)>/);
  const address = (angled ? angled[1] : trimmed).trim().toLowerCase();

  // Basic sanity — poori validation Postgres function karti hai
  return address.includes("@") ? address : null;
}

/** "Abhishek <a@x.com>" → "Abhishek" (naam na ho toh undefined) */
function extractName(raw: string): string | undefined {
  const trimmed = String(raw ?? "").trim();
  const match = trimmed.match(/^(.*?)\s*<[^>]+>$/);
  if (!match) return undefined;

  // Quoted display name ke quotes hata do
  const name = match[1].trim().replace(/^["']|["']$/g, "").trim();
  return name || undefined;
}

/** Postgres exception messages ko user-friendly banao */
function cleanDbError(message: string): string {
  // upsert_contact() apne raise exception messages deti hai — wo already saaf hain
  if (message.includes("Invalid email address")) {
    return message.replace(/^.*Invalid email address:\s*/, "Ye email address valid nahi hai: ");
  }
  if (message.includes("Invalid role")) {
    return message.replace(/^.*Invalid role:\s*/, "Role valid nahi hai: ");
  }
  return message;
}
