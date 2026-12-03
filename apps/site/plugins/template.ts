import type { SiteConfig } from '../site.config.mjs';

/** HTML-escapes a value for text and attribute positions. */
export function esc(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Digits only (for wa.me and tel: links). */
export function digitsOnly(value: string): string {
  return value.replace(/\D+/g, '');
}

/** An https address only; anything else is dropped (a mistyped config value can never inject a script URL). */
export function safeHttpsUrl(value: string): string {
  if (!value) return '';
  try {
    const u = new URL(value, 'https://placeholder.invalid');
    if (value.startsWith('/')) return value;
    return u.protocol === 'https:' ? u.toString() : '';
  } catch {
    return '';
  }
}

export type VideoKind = 'none' | 'file' | 'embed';

export function videoKind(url: string): VideoKind {
  if (!url) return 'none';
  if (/\.(mp4|webm)(\?.*)?$/i.test(url)) return 'file';
  return 'embed';
}

/** The origin a video needs the Content-Security-Policy to allow, or '' for the site itself. */
export function videoOrigin(url: string): string {
  if (!url || url.startsWith('/')) return '';
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

function videoHtml(cfg: SiteConfig): string {
  const url = safeHttpsUrl(cfg.videoUrl);
  const kind = videoKind(url);
  if (kind === 'file') {
    const type = /\.webm(\?.*)?$/i.test(url) ? 'video/webm' : 'video/mp4';
    const poster = safeHttpsUrl(cfg.videoPoster);
    return (
      `<video class="video-frame" controls playsinline preload="none"` +
      `${poster ? ` poster="${esc(poster)}"` : ''}>` +
      `<source src="${esc(url)}" type="${type}">` +
      `<p>Your browser cannot play this video. <a href="${esc(url)}">Open the video</a>.</p></video>`
    );
  }
  if (kind === 'embed') {
    return (
      `<div class="video-frame video-embed" data-embed="${esc(url)}">` +
      `<button type="button" class="video-play" data-video-load>` +
      `<span class="video-play-icon" aria-hidden="true"></span>` +
      `<span>Watch the 2-minute demo</span></button>` +
      `<noscript><a href="${esc(url)}">Open the demo video</a></noscript></div>`
    );
  }
  return (
    `<div class="video-frame video-soon" role="img" aria-label="Demo video coming soon">` +
    `<span class="video-play-icon" aria-hidden="true"></span>` +
    `<p class="video-soon-title">Demo video coming soon</p>` +
    `<p class="video-soon-sub">Want to see it working now? Contact us and we will show you.</p></div>`
  );
}

/** Every value a page template can use as {{name}} (already safe to put in HTML). */
export function templateValues(cfg: SiteConfig): Record<string, string> {
  const wa = digitsOnly(cfg.whatsappNumber);
  const tel = (cfg.phoneTel || cfg.phone).replace(/[^\d+]/g, '');
  const [mailUser = '', mailDomain = ''] = cfg.email.split('@');
  const download = safeHttpsUrl(cfg.downloadUrl);
  return {
    productName: esc(cfg.productName),
    siteUrl: esc(cfg.siteUrl.replace(/\/$/, '')),
    appUrl: esc(cfg.appUrl.replace(/\/$/, '')),
    demoUrl: esc(safeHttpsUrl(cfg.demoUrl)),
    companyName: esc(cfg.companyName),
    companyLocation: esc(cfg.companyLocation),
    whatsappNumber: esc(wa),
    whatsappLink: wa ? `https://wa.me/${wa}` : '',
    phone: esc(cfg.phone),
    telLink: tel ? `tel:${esc(tel)}` : '',
    // Never the plain address: see `emailLink`. `email` only says "an address is set".
    email: mailDomain ? `${esc(mailUser)} (at) ${esc(mailDomain)}` : '',
    // The address is assembled in the browser (src/main.ts); without JavaScript this goes to the form.
    emailLink: mailDomain
      ? `<a class="obf-mail" href="/activate/" data-u="${esc(mailUser)}" data-d="${esc(mailDomain)}">${esc(mailUser)} (at) ${esc(mailDomain)}</a>`
      : '',
    hours: esc(cfg.hours),
    downloadUrl: esc(download),
    downloadManifestUrl: esc(safeHttpsUrl(cfg.downloadManifestUrl)),
    downloadVersion: esc(cfg.downloadVersion),
    downloadSize: esc(cfg.downloadSize),
    turnstileSiteKey: esc(cfg.turnstileSiteKey),
    video: videoHtml(cfg),
    year: String(new Date().getUTCFullYear()),
  };
}

/** Which values count as "set" for <!--if:name--> blocks. */
export function templateFlags(cfg: SiteConfig): Record<string, boolean> {
  const v = templateValues(cfg);
  const flags: Record<string, boolean> = {};
  for (const [k, val] of Object.entries(v)) flags[k] = val !== '';
  flags['anyContact'] = !!(v['whatsappLink'] || v['telLink'] || v['emailLink']);
  flags['videoReady'] = videoKind(safeHttpsUrl(cfg.videoUrl)) !== 'none';
  return flags;
}

/**
 * Fills a page: `{{name}}` becomes the value; `<!--if:name-->…<!--/if:name-->` keeps its content
 * only when the value is set; `<!--ifnot:name-->…<!--/ifnot:name-->` only when it is empty.
 * An unknown name throws, so a typo fails the build instead of shipping `{{typo}}`.
 */
export function renderTemplate(
  html: string,
  cfg: SiteConfig,
  partials: Record<string, string> = {},
): string {
  const values = templateValues(cfg);
  // <!--include:header page=home--> pastes partials/header.html; {{current_home}} inside it becomes
  // ' aria-current="page"' on the page that asked for it (so the menu works without JavaScript).
  html = html.replace(
    /<!--include:(\w+)(?: page=(\w+))?-->/g,
    (_m, name: string, page: string | undefined) => {
      const partial = partials[name];
      if (partial === undefined) throw new Error(`Unknown partial "${name}"`);
      return partial.replace(/\{\{current_(\w+)\}\}/g, (_x, p: string) =>
        p === page ? ' aria-current="page"' : '',
      );
    },
  );
  const flags = templateFlags(cfg);
  const known = (name: string) => {
    if (!(name in flags)) throw new Error(`Unknown template name "${name}"`);
  };
  let out = html;
  for (let pass = 0; pass < 6; pass++) {
    const before = out;
    out = out.replace(
      /<!--if:(\w+)-->([\s\S]*?)<!--\/if:\1-->/g,
      (_m, name: string, body: string) => {
        known(name);
        return flags[name] ? body : '';
      },
    );
    out = out.replace(
      /<!--ifnot:(\w+)-->([\s\S]*?)<!--\/ifnot:\1-->/g,
      (_m, name: string, body: string) => {
        known(name);
        return flags[name] ? '' : body;
      },
    );
    if (out === before) break;
  }
  return out.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => {
    const v = values[name];
    if (v === undefined) throw new Error(`Unknown template value "${name}"`);
    return v;
  });
}

/** The `_headers` file for the site (security headers and caching), built from the config. */
export function buildHeadersFile(cfg: SiteConfig): string {
  const vo = videoOrigin(safeHttpsUrl(cfg.videoUrl));
  const turnstile = cfg.turnstileSiteKey ? 'https://challenges.cloudflare.com' : '';
  const script = ["'self'", turnstile].filter(Boolean).join(' ');
  const frame = [turnstile, vo].filter(Boolean).join(' ') || "'none'";
  const media = ["'self'", vo].filter(Boolean).join(' ');
  // The Download page reads the release manifest from the (public, CORS-enabled) downloads address.
  const manifestOrigin = videoOrigin(safeHttpsUrl(cfg.downloadManifestUrl));
  const connect = ["'self'", manifestOrigin].filter(Boolean).join(' ');
  const csp = [
    "default-src 'self'",
    `script-src ${script}`,
    "style-src 'self'",
    "img-src 'self' data:",
    `media-src ${media}`,
    `frame-src ${frame}`,
    `connect-src ${connect}`,
    "form-action 'self'",
    "base-uri 'none'",
    "object-src 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
  return `# Cloudflare Pages response headers for the DawaTill marketing site (generated by the build
# from site.config.mjs; docs/hosting/CLOUDFLARE.md). Cache-Control is set by exactly ONE rule per
# path, because Pages joins repeated headers with a comma.

/*
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
  X-Frame-Options: DENY
  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()
  Content-Security-Policy: ${csp}
  Strict-Transport-Security: max-age=31536000

# Pages: always check for a new version (they are tiny); files named with a hash never change.
/
  Cache-Control: public, max-age=0, must-revalidate
/index.html
  Cache-Control: public, max-age=0, must-revalidate
/activate/*
  Cache-Control: public, max-age=0, must-revalidate
/download/*
  Cache-Control: public, max-age=0, must-revalidate
/privacy/*
  Cache-Control: public, max-age=0, must-revalidate
/404.html
  Cache-Control: public, max-age=0, must-revalidate
/assets/*
  Cache-Control: public, max-age=31536000, immutable
/img/*
  Cache-Control: public, max-age=604800
/video/*
  Cache-Control: public, max-age=604800
/theme.js
  Cache-Control: public, max-age=86400
/favicon.svg
  Cache-Control: public, max-age=86400
/robots.txt
  Cache-Control: public, max-age=3600
/sitemap.xml
  Cache-Control: public, max-age=3600

# The form endpoint must never be cached.
/api/*
  Cache-Control: no-store
`;
}

export function buildSitemap(cfg: SiteConfig): string {
  const base = cfg.siteUrl.replace(/\/$/, '');
  const paths = ['/', '/download/', '/activate/', '/privacy/'];
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${paths
    .map((p) => `  <url><loc>${base}${p}</loc></url>`)
    .join('\n')}\n</urlset>\n`;
}

export function buildRobots(cfg: SiteConfig): string {
  return `User-agent: *\nAllow: /\nDisallow: /api/\nSitemap: ${cfg.siteUrl.replace(/\/$/, '')}/sitemap.xml\n`;
}
