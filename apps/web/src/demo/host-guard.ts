/**
 * Run-time guard between the public DEMO build and the real app (S2, mirrors the build-time
 * refusals in scripts/build-env.mjs). Whatever a Pages project is configured to do, a demo build
 * will not start on a production address, and a non-demo build will not start on the demo address.
 */

/** Addresses that belong to the real product: the marketing site and the POS web app. */
const REAL_HOSTS = ['dawatill.app', 'www.dawatill.app', 'app.dawatill.app'];
const DEMO_HOST = 'demo.dawatill.app';

/**
 * A plain-English reason this build must not run on `hostname`, or null when it may. A demo build
 * also refuses to run inside the desktop app (`inDesktopShell`): "Reset demo" there would wipe a
 * real installation's web view data.
 */
export function hostProblem(
  isDemoBuild: boolean,
  hostname: string,
  inDesktopShell = false,
): string | null {
  if (isDemoBuild && inDesktopShell) {
    return 'This is the DEMO build of DawaTill. It cannot run inside the desktop app.';
  }
  const host = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (isDemoBuild && REAL_HOSTS.includes(host)) {
    return `This is the DEMO build of DawaTill. It must never run on ${host}.`;
  }
  if (!isDemoBuild && host === DEMO_HOST) {
    return `${host} is for the DEMO build only. This build must not run here.`;
  }
  return null;
}
