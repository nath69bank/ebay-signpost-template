// End-to-end check of the browser upload path, run in real Chromium:
//   access key -> token route -> multipart parts -> pause -> reload ->
//   re-pick the same file -> resume -> complete -> verify.
// Vercel Blob's multipart API is replaced by a local mock (same wire protocol
// the SDK speaks) so this runs offline. It does not replace testing against a
// real Blob store; see README.
import { createSecureServer } from 'node:http2';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer as createVite } from 'vite';
import { chromium } from 'playwright';

const MiB = 1024 * 1024;
const FILE_BYTES = 70 * MiB + 12345; // 5 parts at 16 MiB
const ACCESS_KEY = 'e2e-key';
const tmp = join(import.meta.dirname, '.tmp');
mkdirSync(tmp, { recursive: true });
const filePath = join(tmp, 'Tier List Meltdown.mp4');
const fileBytes = randomBytes(FILE_BYTES);
writeFileSync(filePath, fileBytes);

// ---- mock Blob API ----
// Chrome streams part bodies with fetch(), which requires HTTP/2, so the mock
// speaks h2 over TLS with a throwaway self-signed cert, like the real API.
const keyPath = join(tmp, 'mock.key');
const certPath = join(tmp, 'mock.crt');
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-subj', '/CN=127.0.0.1'], { stdio: 'ignore' });
const uploads = new Map(); // uploadId -> { pathname, parts: Map<n, Buffer> }
const blobs = new Map(); // pathname -> Buffer
const partHits = new Map(); // partNumber -> completed uploads
let seq = 0;
const cors = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': '*',
  'access-control-allow-methods': 'GET,POST,PUT,OPTIONS',
  'access-control-expose-headers': 'content-range,content-length',
};
const mock = createSecureServer({ key: readFileSync(keyPath), cert: readFileSync(certPath), allowHTTP1: true }, async (req, res) => {
  if (process.env.E2E_DEBUG) console.log('mock', req.method, req.url, req.headers['x-mpu-action'] ?? '');
  if (req.method === 'OPTIONS') return res.writeHead(204, cors).end();
  const url = new URL(req.url, 'http://x');
  if (req.method === 'GET') {
    const buf = blobs.get(decodeURIComponent(url.pathname.slice(1)));
    if (!buf) return res.writeHead(404, cors).end();
    const m = /bytes=(\d+)-(\d+)/.exec(req.headers.range ?? '');
    if (m) {
      const [s, e] = [Number(m[1]), Number(m[2])];
      return res.writeHead(206, { ...cors, 'content-range': `bytes ${s}-${e}/${buf.length}` }).end(buf.subarray(s, e + 1));
    }
    return res.writeHead(200, cors).end(buf);
  }
  if (url.pathname !== '/mpu') return res.writeHead(404, cors).end();
  if (!/^Bearer vercel_blob_client_/.test(req.headers.authorization ?? '')) {
    return res.writeHead(403, { ...cors, 'content-type': 'application/json' }).end(JSON.stringify({ error: { code: 'forbidden', message: 'bad token' } }));
  }
  // Parts 1-2 land fast, later parts are slow, so the test can pause with
  // some parts finished and others in flight.
  const partNo = Number(req.headers['x-mpu-part-number'] ?? 0);
  if (partNo > 2) await new Promise((r) => setTimeout(r, 2500));
  const chunks = [];
  try {
    for await (const c of req) chunks.push(c);
  } catch {
    return; // client aborted mid-part
  }
  if (req.aborted || res.destroyed) return;
  const body = Buffer.concat(chunks);
  const json = (o) => res.writeHead(200, { ...cors, 'content-type': 'application/json' }).end(JSON.stringify(o));
  const pathname = url.searchParams.get('pathname');
  const action = req.headers['x-mpu-action'];
  if (action === 'create') {
    const uploadId = `mpu-${++seq}`;
    uploads.set(uploadId, { pathname, parts: new Map() });
    return json({ key: `key-${seq}`, uploadId });
  }
  const up = uploads.get(req.headers['x-mpu-upload-id']);
  if (!up) return res.writeHead(404, cors).end(JSON.stringify({ error: { code: 'not_found', message: 'upload does not exist' } }));
  if (action === 'upload') {
    const n = Number(req.headers['x-mpu-part-number']);
    up.parts.set(n, body);
    partHits.set(n, (partHits.get(n) ?? 0) + 1);
    return json({ etag: `"etag-${n}-${body.length}"` });
  }
  if (action === 'complete') {
    const parts = JSON.parse(body.toString());
    const buf = Buffer.concat(parts.map((p) => up.parts.get(p.partNumber)));
    blobs.set(pathname, buf);
    const port = mock.address().port;
    return json({
      url: `https://127.0.0.1:${port}/${pathname}`,
      downloadUrl: `https://127.0.0.1:${port}/${pathname}?download=1`,
      pathname,
      contentType: 'video/mp4',
      contentDisposition: 'inline',
    });
  }
  res.writeHead(400, cors).end();
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const mockUrl = `https://127.0.0.1:${mock.address().port}`;

// ---- app ----
process.env.BLOB_READ_WRITE_TOKEN = 'vercel_blob_rw_e2estore_secretsecretsecret';
process.env.RAGE_ACCESS_KEY = ACCESS_KEY;
const vite = await createVite({ root: join(import.meta.dirname, '..'), server: { port: 0, host: '127.0.0.1' }, logLevel: 'warn' });
await vite.listen();
const appUrl = vite.resolvedUrls.local[0];

const browser = await chromium.launch();
const failures = [];
const check = (cond, msg) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${msg}`);
  if (!cond) failures.push(msg);
};
try {
  const page = await browser.newPage({ ignoreHTTPSErrors: true });
  await page.addInitScript((u) => {
    globalThis.process = { env: { VERCEL_BLOB_API_URL: u } };
  }, mockUrl);
  if (process.env.E2E_DEBUG) page.on('console', (m) => console.log('browser', m.type(), m.text().slice(0, 300)));
  page.on('pageerror', (e) => failures.push(`page error: ${e.message}`));

  await page.goto(appUrl);
  await page.getByLabel('Access key').fill('wrong-key');
  await page.getByRole('button', { name: 'Unlock' }).click();
  await page.locator('input[type=file]').setInputFiles(filePath);
  await page.getByText('That access key was refused').waitFor({ timeout: 10000 });
  check(true, 'wrong access key is refused by the token route');

  await page.getByLabel('Access key').fill(ACCESS_KEY);
  await page.getByRole('button', { name: 'Unlock' }).click();
  await page.locator('input[type=file]').setInputFiles(filePath);
  await page.getByText(/Part 2\/5/).waitFor({ timeout: 20000 });
  await page.getByRole('button', { name: 'Pause' }).click();
  await page.getByText('Paused').waitFor();
  const partsBeforePause = new Map(partHits);
  check(partsBeforePause.size >= 2 && partsBeforePause.size < 5, `paused with ${partsBeforePause.size}/5 parts on the server`);

  await page.reload();
  await page.getByText('Unfinished uploads on this device').waitFor();
  check(await page.getByText('Tier List Meltdown.mp4').isVisible(), 'unfinished upload listed after reload');

  await page.locator('input[type=file]').setInputFiles(filePath);
  await page.getByText(/resumed at/).waitFor({ timeout: 10000 });
  check(true, 'UI reports resuming from saved progress');
  await page.getByText('Source uploaded').waitFor({ timeout: 60000 });
  await page.getByText(/bytes match/).waitFor({ timeout: 10000 });
  check(true, 'UI verified the blob size against the local file');

  const [pathname, buf] = [...blobs.entries()][0] ?? [];
  check(/^sources\/[0-9a-f-]{36}\/tier-list-meltdown\.mp4$/.test(pathname ?? ''), `blob path ${pathname}`);
  const sha = (b) => createHash('sha256').update(b).digest('hex');
  check(buf && sha(buf) === sha(fileBytes), 'assembled blob is byte-identical to the source file');
  const resent = [...partsBeforePause.keys()].filter((n) => partHits.get(n) > 1);
  check(resent.length === 0, `no finished part was re-uploaded (re-sent: ${resent.join(',') || 'none'})`);
  check(uploads.size === 1, `one multipart upload used across the pause (${uploads.size})`);
  const leftover = await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('rage.upload.')).length);
  check(leftover === 0, 'resume state cleared after completion');
  await page.screenshot({ path: join(tmp, 'upload-done.png'), fullPage: true });
} catch (err) {
  failures.push(String(err));
  await browser.contexts()[0]?.pages()[0]?.screenshot({ path: join(tmp, "fail.png") }).catch(() => {});
  console.error("mock uploads", uploads.size, "hits", [...partHits]);
  console.error(err);
} finally {
  await browser.close();
  await vite.close();
  mock.close();
}
if (failures.length) {
  console.error(`\n${failures.length} failure(s):\n- ${failures.join('\n- ')}`);
  process.exit(1);
}
console.log('\nE2E upload path OK');
