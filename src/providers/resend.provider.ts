/**
 * === RESEND PROVIDER ===
 * Free tier: 100 emails/day, 3000/month
 * SMTP Host: smtp.resend.com
 * Port: 587
 * 
 * Signup kaise kare:
 * 1. https://resend.com/signup pe jao
 * 2. Dashboard → API Keys → Create API Key
 * 3. .env mein RESEND_API_KEY dalo (format: re_xxxxxxxxx)
 * 
 * NOTE: Resend mein SMTP username hamesha "resend" hota hai,
 * aur password = tumhari API key
 */

import nodemailer from "nodemailer";
import { SendEmailRequest, SendEmailResponse, ProviderConfig } from "../config/types";
import { BaseProvider } from "./base.provider";

export class ResendProvider extends BaseProvider {
  private transporter: nodemailer.Transporter;

  constructor(config: ProviderConfig) {
    super(config);

    this.transporter = nodemailer.createTransport({
      host: config.credentials.host,
      port: config.credentials.port,
      secure: false,
      auth: {
        user: config.credentials.user, // hamesha "resend"
        pass: config.credentials.pass, // tumhari API key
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
