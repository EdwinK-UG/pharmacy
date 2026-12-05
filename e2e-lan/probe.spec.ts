/**
 * ADR-027: an https page (treated by the browser as a public site, like app.dawatill.app) opens a
 * WebRTC data channel to the hub on a LAN address with nothing but the QR code's details, and the
 * browser refuses the hub when the fingerprint in the code is wrong. Also: what does NOT work, so a
 * browser change that makes it work (or stop working) is noticed: a plain fetch to http on the LAN
 * is blocked as mixed content.
 */
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer as createHttps, type Server } from 'node:https';
import { createServer as createHttp, type Server as HttpServer } from 'node:http';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, expect, test, type Browser } from '@playwright/test';

const PAGE_PORT = 47843;
const HUB_PORT = 47844;
const HTTP_PORT = 47845;
const probeBin =
  process.env['DAWA_LAN_PROBE'] ??
  join(process.cwd(), 'apps/desktop/lan-hub/target/debug/examples/probe');

/** This machine's first non-loopback IPv4 address: the hub's "LAN" address in the test. */
function lanIp(): string {
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) return a.address;
  }
  throw new Error('No non-loopback IPv4 address on this machine');
}

interface ProbeInfo {
  addrs: string[];
  ufrag: string;
  pwd: string;
  fingerprint: string;
}

let probe: ChildProcess;
let info: ProbeInfo;
let page: Server;
let plain: HttpServer;
let browser: Browser | undefined;
const ip = lanIp();

test.beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lan-e2e-'));
  // A throwaway certificate for the page's own https server (the hub's DTLS is the probe's).
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-keyout',
      join(dir, 'k.pem'),
      '-out',
      join(dir, 'c.pem'),
      '-days',
      '1',
      '-subj',
      '/CN=app.test',
    ],
    { stdio: 'ignore' },
  );
  const html = readFileSync(join(process.cwd(), 'apps/web/test-pages/lan-probe.html'));
  page = createHttps(
    { key: readFileSync(join(dir, 'k.pem')), cert: readFileSync(join(dir, 'c.pem')) },
    (_q, r) => {
      r.setHeader('content-type', 'text/html');
      r.end(html);
    },
  ).listen(PAGE_PORT, '127.0.0.1');
  plain = createHttp((_q, r) => {
    r.setHeader('access-control-allow-origin', '*');
    r.end('pong');
  }).listen(HTTP_PORT, ip);

  probe = spawn(probeBin, ['--json', '--bind', ip, '--port', String(HUB_PORT)], { cwd: dir });
  info = await new Promise<ProbeInfo>((resolve, reject) => {
    let out = '';
    let err = '';
    probe.stderr?.on('data', (d: Buffer) => (err += d.toString()));
    probe.stdout?.on('data', (d: Buffer) => {
      out += d.toString();
      const line = out.split('\n').find((l) => l.startsWith('{'));
      if (line) resolve(JSON.parse(line) as ProbeInfo);
    });
    probe.on('exit', (code) => reject(new Error(`The probe exited (${String(code)}): ${err}`)));
  });

  browser = await chromium.launch({
    ...(process.env['DAWA_CHROMIUM_PATH']
      ? { executablePath: process.env['DAWA_CHROMIUM_PATH'] }
      : {}),
    args: [
      '--no-proxy-server',
      '--host-resolver-rules=MAP app.test 127.0.0.1',
      // The page's server counts as a public site; the hub and the http server as the LAN.
      `--ip-address-space-overrides=127.0.0.1:${String(PAGE_PORT)}=public,${ip}:${String(HUB_PORT)}=local,${ip}:${String(HTTP_PORT)}=local`,
    ],
  });
});

test.afterAll(async () => {
  await browser?.close();
  probe?.kill();
  page?.close();
  plain?.close();
});

function context() {
  if (!browser) throw new Error('The browser did not start');
  return browser.newContext({ ignoreHTTPSErrors: true });
}

function link(fingerprint: string): string {
  const q = new URLSearchParams({
    a: info.addrs.join(','),
    u: info.ufrag,
    p: info.pwd,
    f: fingerprint,
  });
  return `https://app.test:${String(PAGE_PORT)}/lan-probe.html#${q.toString()}`;
}

test('a secure page reaches the hub over WebRTC with only the QR details', async () => {
  const ctx = await context();
  const tab = await ctx.newPage();
  await tab.goto(link(info.fingerprint));
  expect(await tab.evaluate(() => window.isSecureContext)).toBe(true);
  await tab.getByRole('button', { name: 'Test the connection' }).click();
  await expect(tab.locator('#verdict')).toHaveText('PASS', { timeout: 20_000 });
  await expect(tab.locator('#log')).toContainText('RESULT PASS');
  // 1 MB sent at once (as the app sends a large batch) came back whole.
  await expect(tab.locator('#log')).toContainText('1 MB burst in');
  await ctx.close();
});

test('the browser refuses a hub whose certificate is not the one in the code', async () => {
  const ctx = await context();
  const tab = await ctx.newPage();
  const wrong = (info.fingerprint.startsWith('A') ? 'B' : 'A') + info.fingerprint.slice(1);
  await tab.goto(link(wrong));
  await tab.getByRole('button', { name: 'Test the connection' }).click();
  await expect(tab.locator('#verdict')).toHaveText('FAIL', { timeout: 30_000 });
  await ctx.close();
});

test('what does not work: a plain fetch to http on the LAN is blocked as mixed content', async () => {
  const ctx = await context();
  const tab = await ctx.newPage();
  await tab.goto(link(info.fingerprint));
  const result = await tab.evaluate(
    async (url) => {
      try {
        await fetch(url);
        return 'fetched';
      } catch {
        return 'blocked';
      }
    },
    `http://${ip}:${String(HTTP_PORT)}/`,
  );
  expect(result).toBe('blocked');
  await ctx.close();
});
