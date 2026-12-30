/**
 * === BREVO PROVIDER ===
 * Free tier: 300 emails/day
 * SMTP Host: smtp-relay.brevo.com
 * Port: 587
 * 
 * Signup kaise kare:
 * 1. https://app.brevo.com/account/register pe jao
 * 2. Account verify karo
 * 3. Settings → SMTP & API → SMTP tab kholo. Wahan do values milengi:
 *      - "Login"    → SMTP username. Naye accounts mein ye ek dedicated
 *                     address hota hai (xxxxx@smtp-brevo.com), account email
 *                     nahi. Purane accounts mein account email dikhta hai.
 *      - "SMTP key" → password (xsmtpsib-... se shuru). API key (xkeysib-...)
 *                     se alag cheez hai, wo yahan kaam nahi karegi.
 * 4. .env mein BREVO_USER = Login, BREVO_PASS = SMTP key
 */

import nodemailer from "nodemailer";
import { SendEmailRequest, SendEmailResponse, ProviderConfig } from "../config/types";
import { BaseProvider } from "./base.provider";

export class BrevoProvider extends BaseProvider {
  private transporter: nodemailer.Transporter;

  constructor(config: ProviderConfig) {
    super(config);

    // Nodemailer transporter — ye actual SMTP connection manage karta hai
    this.transporter = nodemailer.createTransport({
      host: config.credentials.host,
      port: config.credentials.port,
      secure: false, // 587 port pe TLS use hota hai (STARTTLS), direct SSL nahi
      auth: {
        user: config.credentials.user,
        pass: config.credentials.pass,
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
