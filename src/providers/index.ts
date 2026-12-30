/**
 * === PROVIDERS INDEX ===
 * Sab providers ek jagah se import karne ke liye.
 * Naya provider add karna ho toh:
 * 1. xyz.provider.ts banao
 * 2. Yahan export karo
 * 3. providerFactory mein add karo — bas!
 */

import { ProviderConfig } from "../config/types";
import { BaseProvider } from "./base.provider";
import { BrevoProvider } from "./brevo.provider";
import { ResendProvider } from "./resend.provider";
import { MailjetProvider } from "./mailjet.provider";
import { Smtp2goProvider } from "./smtp2go.provider";
import { MailtrapProvider } from "./mailtrap.provider";

export { BaseProvider } from "./base.provider";
export { BrevoProvider } from "./brevo.provider";
export { ResendProvider } from "./resend.provider";
export { MailjetProvider } from "./mailjet.provider";
export { Smtp2goProvider } from "./smtp2go.provider";
export { MailtrapProvider } from "./mailtrap.provider";

/**
 * Jo provider names createProvider() samajhta hai.
 * Error messages isi list se bante hain — naya provider add karo toh
 * yahan naam daal do, phir har jagah message apne aap update ho jayega.
 */
export const SUPPORTED_PROVIDERS = [
  "brevo",
  "resend",
  "mailjet",
  "smtp2go",
  "mailtrap",
] as const;

/**
 * Provider Factory — config se correct provider instance bana ke deta hai.
 * 
 * Ye kaam karta hai aise:
 * config.name = "brevo" → BrevoProvider return karega
 * config.name = "resend" → ResendProvider return karega
 * ... aur aise hi
 */
export function createProvider(config: ProviderConfig): BaseProvider {
  switch (config.name) {
    case "brevo":
      return new BrevoProvider(config);
    case "resend":
      return new ResendProvider(config);
    case "mailjet":
      return new MailjetProvider(config);
    case "smtp2go":
      return new Smtp2goProvider(config);
    case "mailtrap":
      return new MailtrapProvider(config);
    default:
      throw new Error(
        `Unknown provider: ${config.name}. Supported: ${SUPPORTED_PROVIDERS.join(", ")}`
      );
  }
}
