/**
 * === BASE PROVIDER ===
 * Ye ek "contract" hai — har provider ko ye follow karna padega.
 * Isse ensure hota hai ki sab providers same tarike se kaam karein.
 * 
 * Socho aise: Ye ek form hai jisme har delivery boy ko apna naam, 
 * capacity aur "main deliver karunga" ka promise likhna hai.
 */

import { SendEmailRequest, SendEmailResponse, ProviderConfig } from "../config/types";

export abstract class BaseProvider {
  protected config: ProviderConfig;

  constructor(config: ProviderConfig) {
    this.config = config;
  }

  /** Provider ka naam — "brevo", "resend", etc. */
  get name(): string {
    return this.config.name;
  }

  /** Kya ye provider abhi enabled hai? */
  get isEnabled(): boolean {
    return this.config.enabled;
  }

  /** Daily limit kitna hai */
  get dailyLimit(): number {
    return this.config.dailyLimit;
  }

  /** Monthly limit kitna hai */
  get monthlyLimit(): number {
    return this.config.monthlyLimit;
  }

  /**
   * Email bhejo!
   * Har provider ye method apne tarike se implement karega.
   * (Abstract = "beta tu khud likh, main sirf bata raha hun ki ye hona chahiye")
   */
  abstract send(email: SendEmailRequest): Promise<SendEmailResponse>;
}
