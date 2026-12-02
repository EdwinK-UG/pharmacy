import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';
import { missingOwnerValues, siteConfig } from '../site.config.mjs';
import { buildHeadersFile, buildRobots, buildSitemap, renderTemplate } from './template.js';

const partialsDir = resolve(dirname(fileURLToPath(import.meta.url)), '../partials');

function loadPartials(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of readdirSync(partialsDir)) {
    if (f.endsWith('.html')) out[f.slice(0, -5)] = readFileSync(resolve(partialsDir, f), 'utf8');
  }
  return out;
}

/** Fills the page templates from site.config.mjs and writes _headers, robots.txt and sitemap.xml. */
export function sitePlugin(): Plugin {
  return {
    name: 'dawa-site',
    buildStart() {
      const missing = missingOwnerValues();
      if (missing.length > 0) {
        console.warn(
          `[dawa-site] owner values not set yet (placeholders are hidden or shown as "coming soon"): ${missing.join(', ')}`,
        );
      }
    },
    transformIndexHtml: {
      order: 'pre',
      handler: (html) => renderTemplate(html, siteConfig, loadPartials()),
    },
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: '_headers', source: buildHeadersFile(siteConfig) });
      this.emitFile({ type: 'asset', fileName: 'robots.txt', source: buildRobots(siteConfig) });
      this.emitFile({ type: 'asset', fileName: 'sitemap.xml', source: buildSitemap(siteConfig) });
    },
  };
}
