import type { BrowserContext, Route } from '@playwright/test';

/**
 * A stand-in for Google Drive and Google's token endpoint, served through Playwright routes.
 * It speaks the real wire format (Drive v3 `files` list/create, multipart upload, `alt=media`
 * download, delete), so the app's REST adapter and OAuth code run unchanged; only Google is faked.
 * One mock can be installed on several browser contexts, so a "new PC" sees the same Drive.
 */
export interface MockDrive {
  files: Map<string, { name: string; parents: string[]; data: Buffer; createdTime: string }>;
  requests: { method: string; url: string }[];
  tokenGrants: string[];
  /** Make every Drive call fail as if the internet were down. */
  offline: boolean;
}

export function newMockDrive(): MockDrive {
  return { files: new Map(), requests: [], tokenGrants: [], offline: false };
}

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': '*',
  'access-control-allow-methods': 'GET,POST,DELETE,OPTIONS',
};

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({
    status,
    headers: { ...CORS, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function indexOfBytes(buf: Buffer, needle: Buffer, from = 0): number {
  return buf.indexOf(needle, from);
}

/** Splits a multipart/related body into [metadata JSON, file bytes]. */
function parseMultipart(
  body: Buffer,
  boundary: string,
): { meta: { name: string; parents: string[] }; data: Buffer } {
  const b = Buffer.from(`--${boundary}`);
  const first = indexOfBytes(body, b);
  const second = indexOfBytes(body, b, first + b.length);
  const third = indexOfBytes(body, b, second + b.length);
  const part1 = body.subarray(first + b.length, second);
  const part2 = body.subarray(second + b.length, third);
  const sep = Buffer.from('\r\n\r\n');
  const metaStart = indexOfBytes(part1, sep) + sep.length;
  const meta = JSON.parse(part1.subarray(metaStart, part1.length - 2).toString('utf8')) as {
    name: string;
    parents: string[];
  };
  const dataStart = indexOfBytes(part2, sep) + sep.length;
  return { meta, data: part2.subarray(dataStart, part2.length - 2) };
}

export async function installMockDrive(context: BrowserContext, drive: MockDrive): Promise<void> {
  let id = 1;
  await context.route('https://oauth2.googleapis.com/token', async (route) => {
    const req = route.request();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
    const form = new URLSearchParams(req.postData() ?? '');
    drive.tokenGrants.push(form.get('grant_type') ?? '');
    if (form.get('grant_type') === 'authorization_code') {
      if (!form.get('code_verifier') || form.get('code') !== 'TEST-AUTH-CODE') {
        return json(route, { error: 'invalid_grant' }, 400);
      }
      return json(route, {
        access_token: 'test-access',
        expires_in: 3600,
        refresh_token: 'test-refresh',
      });
    }
    if (form.get('refresh_token') !== 'test-refresh')
      return json(route, { error: 'invalid_grant' }, 400);
    return json(route, { access_token: 'test-access', expires_in: 3600 });
  });

  await context.route('https://www.googleapis.com/**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    drive.requests.push({ method: req.method(), url: url.pathname });
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
    if (drive.offline) return route.abort('internetdisconnected');
    if (req.headers()['authorization'] !== 'Bearer test-access') return json(route, {}, 401);

    if (url.pathname === '/drive/v3/files' && req.method() === 'GET') {
      const q = url.searchParams.get('q') ?? '';
      const folder = /name = '([^']+)' and mimeType/.exec(q);
      if (folder) {
        const hit = [...drive.files.entries()].find(
          ([, f]) => f.name === folder[1] && f.parents.length === 0,
        );
        return json(route, { files: hit ? [{ id: hit[0], name: hit[1].name }] : [] });
      }
      const parent = /'([^']+)' in parents/.exec(q)?.[1];
      return json(route, {
        files: [...drive.files.entries()]
          .filter(([, f]) => f.parents.includes(parent ?? ''))
          .map(([fid, f]) => ({
            id: fid,
            name: f.name,
            size: String(f.data.length),
            createdTime: f.createdTime,
          })),
      });
    }
    if (url.pathname === '/drive/v3/files' && req.method() === 'POST') {
      const meta = JSON.parse(req.postData() ?? '{}') as { name: string };
      const fid = `f${String(id++)}`;
      drive.files.set(fid, {
        name: meta.name,
        parents: [],
        data: Buffer.alloc(0),
        createdTime: new Date().toISOString(),
      });
      return json(route, { id: fid });
    }
    if (url.pathname === '/upload/drive/v3/files' && req.method() === 'POST') {
      const type = req.headers()['content-type'] ?? '';
      const boundary = /boundary=(.+)$/.exec(type)?.[1] ?? '';
      const { meta, data } = parseMultipart(req.postDataBuffer() ?? Buffer.alloc(0), boundary);
      const fid = `f${String(id++)}`;
      const createdTime = new Date().toISOString();
      drive.files.set(fid, { name: meta.name, parents: meta.parents, data, createdTime });
      return json(route, { id: fid, name: meta.name, size: String(data.length), createdTime });
    }
    const one = /^\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname);
    if (one?.[1] && req.method() === 'GET') {
      const f = drive.files.get(decodeURIComponent(one[1]));
      return f
        ? route.fulfill({
            status: 200,
            headers: { ...CORS, 'content-type': 'application/octet-stream' },
            body: f.data,
          })
        : json(route, {}, 404);
    }
    if (one?.[1] && req.method() === 'DELETE') {
      drive.files.delete(decodeURIComponent(one[1]));
      return route.fulfill({ status: 204, headers: CORS });
    }
    return json(route, {}, 404);
  });
}
