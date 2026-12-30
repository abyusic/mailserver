/**
 * === MAILTRAP PROVIDER ===
 * Free tier: 150 emails/day, 4000/month
 * SMTP Host: live.smtp.mailtrap.io
 * Port: 587
 *
 * Signup kaise kare:
 * 1. https://mailtrap.io/signup pe jao
 * 2. Account verify karo
 * 3. Sending Domains → apna domain add karo aur DNS records verify karo
 *    (bina verified domain ke live sending start hi nahi hoti)
 * 4. Domain khol ke "Integration" → "SMTP" tab dekho. Wahan milega:
 *      - Host     → live.smtp.mailtrap.io
 *      - Username → "api" (Mailtrap mein ye hamesha "api" hota hai)
 *      - Password → tumhara API token
 * 5. .env mein MAILTRAP_API_TOKEN dalo
 *
 * IMPORTANT: Mailtrap ke DO alag streams hain — inko mix mat karo:
 *   - Email Sending (live)  → live.smtp.mailtrap.io  ← humein YE chahiye
 *   - Email Testing (sandbox) → sandbox.smtp.mailtrap.io
 *     Sandbox emails kabhi actually deliver nahi hote, sirf inbox mein
 *     capture hote hain. Testing ke liye achha, production ke liye nahi.
 */

import nodemailer from "nodemailer";
import { SendEmailRequest, SendEmailResponse, ProviderConfig } from "../config/types";
import { BaseProvider } from "./base.provider";

export class MailtrapProvider extends BaseProvider {
  private transporter: nodemailer.Transporter;

  constructor(config: ProviderConfig) {
    super(config);

    this.transporter = nodemailer.createTransport({
      host: config.credentials.host,
      port: config.credentials.port,
      secure: false, // 587 pe STARTTLS chalta hai, direct SSL nahi
      auth: {
        user: config.credentials.user, // hamesha "api"
        pass: config.credentials.pass, // tumhara API token
      },
    });
  }

  async send(email: SendEmailRequest): Promise<SendEmailResponse> {
    try {
      const result = await this.transporter.sendMail({
        from: email.from,
        to: Array.isArray(email.to) ? email.to.join(", ") : email.to,
        subject: email.subject,
        html: email.html,
        text: email.text,
        replyTo: email.replyTo,
      });

      return {
        success: true,
        messageId: result.messageId,
        provider: this.name,
        timestamp: new Date().toISOString(),
      };
    } catch (error) {
      return {
        success: false,
        provider: this.name,
        error: error instanceof Error ? error.message : "Unknown error",
        timestamp: new Date().toISOString(),
      };
    }
  }
}
