/**
 * === SMTP2GO PROVIDER ===
 * Free tier: 200 emails/day, 1000/month
 * SMTP Host: mail.smtp2go.com
 * Port: 587
 * 
 * Signup kaise kare:
 * 1. https://www.smtp2go.com/signup pe jao
 * 2. Account verify karo
 * 3. Settings → SMTP Users → Add SMTP User
 * 4. Username aur password set karo
 * 5. .env mein SMTP2GO_USER aur SMTP2GO_PASS dalo
 * 
 * IMPORTANT: Domain verify karna mat bhoolna (Settings → Sender Domains)
 * Bina verify ke 25 emails/hour limit lagti hai
 */

import nodemailer from "nodemailer";
import { SendEmailRequest, SendEmailResponse, ProviderConfig } from "../config/types";
import { BaseProvider } from "./base.provider";

export class Smtp2goProvider extends BaseProvider {
  private transporter: nodemailer.Transporter;

  constructor(config: ProviderConfig) {
    super(config);

    this.transporter = nodemailer.createTransport({
      host: config.credentials.host,
      port: config.credentials.port,
      secure: false,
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
