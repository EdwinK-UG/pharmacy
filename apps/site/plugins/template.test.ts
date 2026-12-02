import { describe, expect, it } from 'vitest';
import { siteConfig, type SiteConfig } from '../site.config.mjs';
import { buildHeadersFile, renderTemplate, templateValues } from './template.js';

const empty: SiteConfig = {
  ...siteConfig,
  companyName: '',
  whatsappNumber: '',
  phone: '',
  email: '',
  downloadUrl: '',
  videoUrl: '',
  turnstileSiteKey: '',
};
const full: SiteConfig = {
  ...empty,
  companyName: 'Example Ltd',
  whatsappNumber: '+256 700 000 000',
  phone: '+256 700 000 000',
  email: 'info@example.com',
  downloadUrl: 'https://downloads.example.com/DawaTill-Setup.exe',
};

describe('templates', () => {
  it('hides blocks whose value is not set, shows them when set, and escapes values', () => {
    const t =
      'A<!--if:whatsappLink-->[{{whatsappLink}}]<!--/if:whatsappLink--><!--ifnot:whatsappLink-->none<!--/ifnot:whatsappLink-->';
    expect(renderTemplate(t, empty)).toBe('Anone');
    expect(renderTemplate(t, full)).toBe('A[https://wa.me/256700000000]');
    expect(templateValues({ ...full, companyName: '<script>"x"' })['companyName']).toBe(
      '&lt;script&gt;&quot;x&quot;',
    );
  });
  it('fails the build on a typo instead of shipping {{typo}}', () => {
    expect(() => renderTemplate('{{nope}}', empty)).toThrow(/Unknown/);
    expect(() => renderTemplate('<!--if:nope-->x<!--/if:nope-->', empty)).toThrow(/Unknown/);
  });
  it('marks the current page in a partial', () => {
    const out = renderTemplate('<!--include:h page=home-->', empty, {
      h: '<a{{current_home}}>1</a><a{{current_x}}>2</a>',
    });
    expect(out).toBe('<a aria-current="page">1</a><a>2</a>');
  });
  it('drops a non-https download or video address', () => {
    expect(templateValues({ ...full, downloadUrl: 'javascript:alert(1)' })['downloadUrl']).toBe('');
    expect(
      templateValues({ ...full, downloadUrl: 'http://insecure.example.com/a.exe' })['downloadUrl'],
    ).toBe('');
  });
  it('video slot: placeholder, file, and click-to-load embed', () => {
    expect(templateValues(empty)['video']).toContain('Demo video coming soon');
    expect(templateValues({ ...empty, videoUrl: '/video/demo.mp4' })['video']).toContain('<video');
    const embed = templateValues({
      ...empty,
      videoUrl: 'https://www.youtube-nocookie.com/embed/abc',
    })['video'];
    expect(embed).toContain('data-embed="https://www.youtube-nocookie.com/embed/abc"');
    expect(embed).not.toContain('<iframe');
  });
});

describe('_headers', () => {
  const rules = (text: string) => text.split('\n').filter((l) => l && !l.startsWith('#'));
  it('has the security headers and exactly one Cache-Control per path rule', () => {
    const h = buildHeadersFile(empty);
    expect(h).toContain('X-Content-Type-Options: nosniff');
    expect(h).toContain("frame-ancestors 'none'");
    expect(h).toContain("script-src 'self';");
    const blocks = rules(h)
      .join('\n')
      .split(/\n(?=\S)/);
    for (const b of blocks.slice(1))
      expect(b.match(/Cache-Control/g)?.length ?? 0).toBeLessThanOrEqual(1);
    expect(rules(h).filter((l) => !l.startsWith(' ')).length).toBeLessThanOrEqual(100);
  });
  it('allows Turnstile and the video host only when configured', () => {
    const h = buildHeadersFile({
      ...empty,
      turnstileSiteKey: 'k',
      videoUrl: 'https://www.youtube-nocookie.com/embed/abc',
    });
    expect(h).toContain("script-src 'self' https://challenges.cloudflare.com");
    expect(h).toContain(
      'frame-src https://challenges.cloudflare.com https://www.youtube-nocookie.com',
    );
    expect(buildHeadersFile(empty)).toContain("frame-src 'none'");
  });
});

describe('contact details', () => {
  it('never prints the e-mail address in the page, only the pieces a script puts together', () => {
    const html = renderTemplate('{{emailLink}}', { ...empty, email: 'sales@dawatill.app' });
    expect(html).not.toContain('sales@dawatill.app');
    expect(html).not.toContain('mailto:');
    expect(html).toContain('data-u="sales"');
    expect(html).toContain('data-d="dawatill.app"');
    expect(html).toContain('sales (at) dawatill.app');
  });
  it("the shipped defaults are the owner's public WhatsApp, phone and e-mail", () => {
    const v = templateValues(siteConfig);
    expect(v['whatsappLink']).toBe('https://wa.me/256755221543');
    expect(v['phone']).toBe('0755 221 543');
    expect(v['telLink']).toBe('tel:+256755221543');
    expect(v['emailLink']).toContain('data-u="sales"');
    expect(v['companyName']).toBe('');
  });
});

describe('public installer address (S3)', () => {
  it('ships pointing at the downloads address and its manifest, and allows only that origin to be fetched', () => {
    expect(siteConfig.downloadUrl).toBe('https://downloads.dawatill.app/DawaTill-Setup-latest.exe');
    expect(siteConfig.downloadManifestUrl).toBe('https://downloads.dawatill.app/latest.json');
    expect(buildHeadersFile(siteConfig)).toContain(
      "connect-src 'self' https://downloads.dawatill.app",
    );
  });
  it('with no manifest address nothing extra is allowed, and an empty download address shows "coming soon"', () => {
    expect(buildHeadersFile({ ...empty, downloadManifestUrl: '' })).toContain(
      "connect-src 'self';",
    );
    const t = '<!--ifnot:downloadUrl-->soon<!--/ifnot:downloadUrl-->';
    expect(renderTemplate(t, { ...empty, downloadUrl: '' })).toBe('soon');
  });
});

describe('demo link', () => {
  it('"Try the demo" is hidden while the demo address is unset, shown when it is set', () => {
    const t = '<!--if:demoUrl--><a href="{{demoUrl}}">Try the demo</a><!--/if:demoUrl-->';
    expect(renderTemplate(t, { ...empty, demoUrl: '' })).toBe('');
    expect(renderTemplate(t, { ...empty, demoUrl: 'https://demo.dawatill.app' })).toBe(
      '<a href="https://demo.dawatill.app/">Try the demo</a>',
    );
    // Only https addresses are ever linked.
    expect(renderTemplate(t, { ...empty, demoUrl: 'javascript:alert(1)' })).toBe('');
  });
  it('the shipped default leaves the demo unset until the owner sets SITE_DEMO_URL', () => {
    expect(siteConfig.demoUrl).toBe('');
  });
});
