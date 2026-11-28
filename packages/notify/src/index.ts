export type NotificationChannel = 'in_app' | 'email' | 'sms';

export {
  addDaysToIsoDate,
  KAMPALA_OFFSET_MINUTES,
  kampalaInstant,
  kampalaParts,
  parseHm,
  type KampalaParts,
} from './kampala.js';
export {
  ALERT_TYPES,
  DEFAULT_PREFS,
  inQuietHours,
  latestDigestSlot,
  meetsMinSeverity,
  releaseTime,
  resolvePrefs,
  SEVERITIES,
  SEVERITY_RANK,
  type AlertType,
  type Channel,
  type DeliveryMode,
  type DigestSlot,
  type NotificationPrefs,
  type PrefAlertType,
  type Severity,
  type StoredPrefs,
} from './prefs.js';
export {
  PWA_SMTP_UNAVAILABLE_REASON,
  TauriSmtpTransport,
  UnavailableEmailTransport,
  type EmailMessage,
  type EmailTransport,
  type SendResult,
  type SmtpConfig,
  type SmtpConfigStatus,
  type SmtpSecurity,
  type TauriInvoke,
  type TransportStatus,
} from './email.js';
export { type SmsGateway, type SmsSendResult } from './sms.js';
export {
  renderAlertEmail,
  type AlertMessageItem,
  type RenderedEmail,
  type RenderEmailInput,
} from './render.js';
