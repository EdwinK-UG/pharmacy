import { useTenantIdentity } from '../tenant.js';

/** The pack's logo, or a typographic wordmark from the LICENSED trading name until one is supplied. */
export function BrandMark({ className = '' }: { className?: string }) {
  const tenant = useTenantIdentity();
  const logo = __DAWA_BRAND__.logo;
  if (logo) {
    return (
      <img
        data-testid="brand-logo"
        src={logo}
        alt={tenant.tradingName}
        className={`h-9 w-auto ${className}`}
      />
    );
  }
  return (
    <h1
      data-testid="brand-wordmark"
      className={`truncate text-lg font-bold tracking-tight sm:text-xl ${className}`}
    >
      {tenant.tradingName}
    </h1>
  );
}
