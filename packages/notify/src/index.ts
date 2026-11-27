export type NotificationChannel = 'in_app' | 'email' | 'sms';

/** Pluggable SMS gateway interface for Phase 2+ (PLAN §8.2). */
export interface SmsGateway {
  readonly id: string;
  send(to: string, message: string): Promise<{ providerMessageId: string }>;
}
