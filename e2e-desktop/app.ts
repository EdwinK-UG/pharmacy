import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test';

/**
 * The application under test, in one of two modes:
 *
 *  - **desktop** (`DAWA_DESKTOP_EXE` is the installed DawaTill.exe): the real app is started, its
 *    WebView2 is opened to remote debugging on a port, and Playwright connects over CDP. Files go
 *    to `DAWA_DOWNLOAD_DIR` (the shell's native save), RAW prints to the test printer's file.
 *  - **browser** (`DAWA_SMOKE_URL` is a production build served locally): the same web app in
 *    Chromium, for a dry run of the flow on any machine. Downloads are browser downloads.
 */
export type Mode = 'desktop' | 'browser';

export interface SavedDownload {
  /** Where the file is now (readable by the test). */
  path: string;
  /** The name it was saved under. */
  name: string;
}

export interface Smoke {
  mode: Mode;
  page: Page;
  /** Runs `trigger` (a click on an export button) and returns the file it produced. */
  expectFile: (trigger: () => Promise<unknown>, namePattern: RegExp) => Promise<SavedDownload>;
  /** Closes the app, wipes ALL its data (a new PC) and starts it again; returns the new page. */
  restartFresh: () => Promise<Page>;
  /**
   * Desktop only, for the in-app update test: waits for the app to close ON ITS OWN (the installer
   * ends it), then for the new version to open its window, and returns that page.
   */
  reattach: () => Promise<Page>;
  close: () => Promise<void>;
}

const CDP_PORT = Number(process.env['DAWA_CDP_PORT'] ?? 9222);

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

/** What was running and what Windows logged, printed when the app never showed its window. */
function diagnoseWindows(): string {
  if (process.platform !== 'win32') return '';
  const script = [
    "Write-Output '--- processes'",
    "Get-Process | Where-Object { $_.Name -match 'dawa|webview2|msedge' } | Select-Object Name, Id, StartTime | Format-Table -AutoSize | Out-String",
    "Write-Output '--- WebView2 browser process command lines'",
    "Get-CimInstance Win32_Process -Filter \"Name='msedgewebview2.exe'\" | Where-Object { $_.CommandLine -notmatch '--type=' } | ForEach-Object { $_.ProcessId.ToString() + ' ' + ($_.CommandLine -replace ' --', \"`n    --\") }",
    "Write-Output '--- WebView2 runtime version'",
    "Get-ItemProperty 'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty pv",
    "Write-Output '--- application errors, last 10 minutes'",
    "Get-WinEvent -FilterHashtable @{LogName='Application'; Level=1,2; StartTime=(Get-Date).AddMinutes(-10)} -MaxEvents 8 -ErrorAction SilentlyContinue | ForEach-Object { $_.TimeCreated.ToString('HH:mm:ss') + ' ' + $_.ProviderName + ': ' + ($_.Message -split \"`n\")[0] }",
    "Write-Output '--- listening ports'",
    "Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $_.LocalAddress -match '127.0.0.1|::1' } | Select-Object LocalAddress, LocalPort, OwningProcess | Format-Table -AutoSize | Out-String",
  ].join('; ');
  const r = spawnSync('powershell', ['-NoProfile', '-Command', script], {
    encoding: 'utf8',
    timeout: 60_000,
  });
  return `${r.stdout ?? ''}${r.stderr ?? ''}`;
}

async function waitForCdp(timeoutMs: number, exited: () => string | null): Promise<void> {
  const until = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < until) {
    const gone = exited();
    if (gone)
      throw new Error(`The app closed before its window opened (${gone})\n${diagnoseWindows()}`);
    try {
      const res = await fetch(`http://127.0.0.1:${String(CDP_PORT)}/json/version`);
      if (res.ok) return;
      last = `HTTP ${String(res.status)}`;
    } catch (e) {
      last = e instanceof Error ? e.message : String(e);
    }
    await sleep(500);
  }
  throw new Error(
    `The app's WebView2 did not open its debug port ${String(CDP_PORT)}: ${last}\n${diagnoseWindows()}`,
  );
}

function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    child.kill('SIGKILL');
  }
}

function listFiles(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).filter((f) => !f.endsWith('.part')) : [];
}

async function pollForNewFile(dir: string, before: Set<string>, pattern: RegExp): Promise<string> {
  const until = Date.now() + 60_000;
  while (Date.now() < until) {
    const fresh = listFiles(dir).find((f) => !before.has(f) && pattern.test(f));
    if (fresh) return fresh;
    await sleep(250);
  }
  throw new Error(`No file matching ${String(pattern)} appeared in ${dir} within 60 s`);
}

export async function startSmoke(): Promise<Smoke> {
  const exe = process.env['DAWA_DESKTOP_EXE'];
  return exe ? startDesktop(exe) : startBrowser(process.env['DAWA_SMOKE_URL']);
}

// ---- desktop (WebView2) ------------------------------------------------------------------------

async function startDesktop(exe: string): Promise<Smoke> {
  if (!existsSync(exe)) throw new Error(`DAWA_DESKTOP_EXE does not exist: ${exe}`);
  const work = process.env['DAWA_SMOKE_DIR'] ?? mkdtempSync(join(tmpdir(), 'dawa-smoke-'));
  const downloads = join(work, 'downloads');
  const webview = join(work, 'webview2');
  const identifier = (
    JSON.parse(readFileSync('apps/desktop/src-tauri/tauri.conf.json', 'utf8')) as {
      identifier: string;
    }
  ).identifier;
  const appData = join(process.env['APPDATA'] ?? '', identifier);
  mkdirSync(downloads, { recursive: true });

  let child: ChildProcess | null = null;
  let browser: Browser | null = null;

  // The debug port is part of the SMOKE BUILD's window arguments (brand-overlay.mjs): neither the
  // WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS variable nor the policy value is honoured, because the
  // shell sets its own arguments.

  const launch = async (): Promise<Page> => {
    child = spawn(exe, [], {
      env: {
        ...process.env,
        WEBVIEW2_USER_DATA_FOLDER: webview,
        DAWA_DOWNLOAD_DIR: downloads,
      },
      stdio: 'ignore',
    });
    let gone: string | null = null;
    child.on('error', (e) => {
      gone = `could not start: ${e.message}`;
    });
    child.on('exit', (code, signal) => {
      gone = `exit code ${String(code)}, signal ${String(signal)}`;
    });
    await waitForCdp(90_000, () => gone);
    return connectPage();
  };

  const connectPage = async (): Promise<Page> => {
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${String(CDP_PORT)}`);
    const until = Date.now() + 60_000;
    for (;;) {
      const page = browser
        .contexts()
        .flatMap((c: BrowserContext) => c.pages())
        .find((p) => /^https?:\/\/tauri\.localhost|^tauri:\/\//.test(p.url()));
      if (page) return page;
      if (Date.now() > until) {
        const urls = browser.contexts().flatMap((c) => c.pages().map((p) => p.url()));
        throw new Error(`The app window never showed its page (saw: ${urls.join(', ') || 'none'})`);
      }
      await sleep(500);
    }
  };

  const stop = async (): Promise<void> => {
    try {
      await browser?.close();
    } catch {
      // the app may already be gone
    }
    browser = null;
    if (child) killTree(child);
    child = null;
    // After an in-app update the running app is the one the installer started, not our child.
    if (adopted && process.platform === 'win32') {
      spawnSync('taskkill', ['/IM', basename(exe), '/T', '/F'], { stdio: 'ignore' });
    }
    await sleep(2_000);
  };
  let adopted = false;

  let page: Page;
  try {
    page = await launch();
  } catch (error) {
    await stop();
    throw error;
  }
  return {
    mode: 'desktop',
    get page() {
      return page;
    },
    expectFile: async (trigger, pattern) => {
      const before = new Set(listFiles(downloads));
      await trigger();
      const name = await pollForNewFile(downloads, before, pattern);
      return { path: join(downloads, name), name };
    },
    restartFresh: async () => {
      await stop();
      rmSync(appData, { recursive: true, force: true });
      rmSync(webview, { recursive: true, force: true });
      page = await launch();
      return page;
    },
    reattach: async () => {
      // The app closes by itself (the installer ends it) and the new version opens by itself.
      try {
        await browser?.close();
      } catch {
        // already gone
      }
      browser = null;
      const goneBy = Date.now() + 5 * 60_000;
      while (Date.now() < goneBy) {
        try {
          const res = await fetch(`http://127.0.0.1:${String(CDP_PORT)}/json/version`);
          if (!res.ok) break;
        } catch {
          break; // the old window is gone
        }
        await sleep(500);
      }
      adopted = true;
      await waitForCdp(5 * 60_000, () => null);
      page = await connectPage();
      return page;
    },
    close: async () => {
      await stop();
    },
  };
}

// ---- browser (dry run) --------------------------------------------------------------------------

async function startBrowser(url: string | undefined): Promise<Smoke> {
  if (!url) {
    throw new Error(
      'Set DAWA_DESKTOP_EXE (the installed app) or DAWA_SMOKE_URL (a production build)',
    );
  }
  const browser = await chromium.launch();
  const out = mkdtempSync(join(tmpdir(), 'dawa-smoke-dl-'));
  let context = await browser.newContext({ acceptDownloads: true, baseURL: url });
  let page = await context.newPage();
  await page.goto('/');
  return {
    mode: 'browser',
    get page() {
      return page;
    },
    expectFile: async (trigger, pattern) => {
      const [download] = await Promise.all([page.waitForEvent('download'), trigger()]);
      const name = download.suggestedFilename();
      if (!pattern.test(name)) throw new Error(`Downloaded ${name}, expected ${String(pattern)}`);
      const path = join(out, name);
      await download.saveAs(path);
      return { path, name };
    },
    restartFresh: async () => {
      await context.close();
      context = await browser.newContext({ acceptDownloads: true, baseURL: url });
      page = await context.newPage();
      await page.goto('/');
      return page;
    },
    reattach: () => Promise.reject(new Error('In-app updates need the installed desktop app')),
    close: async () => {
      await context.close();
      await browser.close();
    },
  };
}
