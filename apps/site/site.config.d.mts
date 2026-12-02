export interface SiteConfig {
  productName: string;
  siteUrl: string;
  appUrl: string;
  demoUrl: string;
  companyName: string;
  companyLocation: string;
  whatsappNumber: string;
  phone: string;
  phoneTel: string;
  email: string;
  hours: string;
  downloadUrl: string;
  downloadManifestUrl: string;
  downloadVersion: string;
  downloadSize: string;
  videoUrl: string;
  videoPoster: string;
  turnstileSiteKey: string;
}
export const siteConfig: SiteConfig;
export function missingOwnerValues(cfg?: SiteConfig): string[];
