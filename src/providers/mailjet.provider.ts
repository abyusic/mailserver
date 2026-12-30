/**
 * === MAILJET PROVIDER ===
 * Free tier: 200 emails/day, 6000/month
 * SMTP Host: in-v3.mailjet.com
 * Port: 587
 * 
 * Signup kaise kare:
 * 1. https://app.mailjet.com/signup pe jao
 * 2. Account verify karo
 * 3. Account Settings → SMTP and SEND API Settings
 * 4. API Key = SMTP username, Secret Key = SMTP password
 * 5. .env mein MAILJET_API_KEY aur MAILJET_SECRET_KEY dalo
 */

import nodemailer from "nodemailer";
import { SendEmailRequest, SendEmailResponse, ProviderConfig } from "../config/types";
import { BaseProvider } from "./base.provider";

export class MailjetProvider extends BaseProvider {
  private transporter: nodemailer.Transporter;

  constructor(config: ProviderConfig) {
    super(config);

    this.transporter = nodemailer.createTransport({
      host: config.credentials.host,
      port: config.credentials.port,
      secure: false,
      auth: {
        user: config.credentials.user, // API Key
        pass: config.credentials.pass, // Secret Key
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
