/**
 * In-app update settings (UPD1), shared by the build overlay and the publish script.
 *
 * Each brand pack has its OWN update feed ("channel"): `<base>/updates/<channel>/latest.json`, where
 * the channel is the brand name, or for the pilot brand its real channel from the build settings
 * (scripts/brand-identity.mjs, docs/pilot/BRAND_OVERRIDE.md). A
 * client brand's till therefore only ever finds that brand's builds (built with the real licence
 * keys), and the generic installer only finds generic builds.
 *
 * The app trusts ONE public update-signing key, compiled into the build. The matching private key
 * never lives in this repository: it is a GitHub environment secret (TAURI_SIGNING_PRIVATE_KEY).
 */

/** Where the feeds are published (the same R2 bucket and host as the public installer). */
export const DEFAULT_UPDATE_BASE_URL = 'https://downloads.dawatill.app';

/** The one platform the app ships on. */
export const UPDATE_PLATFORM = 'windows-x86_64';

const CHANNEL_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;

export function assertChannel(channel) {
  if (typeof channel !== 'string' || !CHANNEL_RE.test(channel)) {
    throw new Error(
      `Bad update channel "${String(channel)}": use lower-case letters, digits and -.`,
    );
  }
  return channel;
}

export function feedUrl(baseUrl, channel) {
  return `${baseUrl.replace(/\/+$/, '')}/updates/${assertChannel(channel)}/latest.json`;
}

/** True only for a local test feed (never a real address). */
function isLocalHttp(url) {
  return /^http:\/\/(127\.0\.0\.1|localhost)(:[0-9]{1,5})?(\/|$)/.test(url);
}

/**
 * Reads the PUBLIC update key. `pubkey` is the text of the `.pub` file `tauri signer generate`
 * writes (one base64 line). Returns '' when none is set (the build then has no updater). Refuses
 * anything that looks like a PRIVATE key, so a wrong paste can never end up in the repository or
 * an installer.
 */
export function parsePublicKey(text) {
  const value = String(text ?? '').trim();
  if (value === '') return '';
  if (!/^[A-Za-z0-9+/=]+$/.test(value)) {
    throw new Error('The update public key must be the one base64 line from the .pub file.');
  }
  const decoded = Buffer.from(value, 'base64').toString('utf8');
  if (/secret key/i.test(decoded)) {
    throw new Error(
      'That is a PRIVATE update key. Stop: put only the .pub file here, and keep the private key secret.',
    );
  }
  if (!/^untrusted comment: minisign public key/.test(decoded)) {
    throw new Error('That is not a Tauri update public key (expected the .pub file contents).');
  }
  return value;
}

/**
 * The `plugins.updater` section for a build, or null when the build has no update key (then the
 * app is built without an updater and says so on the Updates screen).
 * `baseUrl` may be a local http address ONLY for the CI update test.
 */
export function updaterPluginConfig({ channel, pubkey, baseUrl = DEFAULT_UPDATE_BASE_URL }) {
  const key = parsePublicKey(pubkey);
  if (key === '') return null;
  const endpoint = feedUrl(baseUrl, channel);
  const local = isLocalHttp(endpoint);
  if (!local && !endpoint.startsWith('https://')) {
    throw new Error(`The update feed must be https (got ${endpoint}).`);
  }
  return {
    pubkey: key,
    endpoints: [endpoint],
    windows: { installMode: 'passive' },
    ...(local ? { dangerousInsecureTransportProtocol: true } : {}),
  };
}

/** Tauri's static update feed (one platform). `signature` is the content of the `.sig` file. */
export function buildLatestJson({ version, notes, pubDate, url, signature }) {
  if (!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(version)) throw new Error(`Bad version: ${version}`);
  if (!signature || !url) throw new Error('A feed needs the installer address and its signature.');
  return {
    version,
    notes: notes ?? '',
    pub_date: pubDate,
    platforms: { [UPDATE_PLATFORM]: { signature: signature.trim(), url } },
  };
}
