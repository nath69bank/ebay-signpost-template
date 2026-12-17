import { beforeAll, describe, expect, it } from 'vitest';
import { getPayloadFromClientToken } from '@vercel/blob/client';
import { POST } from './upload';

const PATH = 'sources/12345678-1234-1234-1234-123456789abc/tier-list.mp4';

function tokenRequest(pathname: string, accessKey: string) {
  return new Request('https://rage.test/api/upload', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      type: 'blob.generate-client-token',
      payload: { pathname, multipart: true, clientPayload: JSON.stringify({ accessKey }) },
    }),
  });
}

beforeAll(() => {
  process.env.BLOB_READ_WRITE_TOKEN = 'vercel_blob_rw_teststore_secretsecret';
  process.env.RAGE_ACCESS_KEY = 'letmein';
});

describe('POST /api/upload', () => {
  it('issues a token scoped to the requested source path', async () => {
    const res = await POST(tokenRequest(PATH, 'letmein'));
    expect(res.status).toBe(200);
    const { clientToken } = await res.json();
    const payload = getPayloadFromClientToken(clientToken);
    expect(payload.pathname).toBe(PATH);
    expect(payload.addRandomSuffix).toBe(false);
    expect(payload.allowedContentTypes).toContain('video/mp4');
    expect(payload.validUntil).toBeGreaterThan(Date.now() + 60 * 60 * 1000);
  });

  it('refuses a wrong or missing access key', async () => {
    expect((await POST(tokenRequest(PATH, 'nope'))).status).toBe(403);
    expect((await POST(tokenRequest(PATH, ''))).status).toBe(403);
  });

  it('refuses paths outside sources/<uuid>/', async () => {
    for (const p of ['../evil.mp4', 'sources/abc/x.mp4', 'clips/12345678-1234-1234-1234-123456789abc/x.mp4', PATH.replace('.mp4', '.exe')]) {
      expect((await POST(tokenRequest(p, 'letmein'))).status).toBe(403);
    }
  });

  it('fails closed when no access key is configured', async () => {
    const saved = process.env.RAGE_ACCESS_KEY;
    delete process.env.RAGE_ACCESS_KEY;
    expect((await POST(tokenRequest(PATH, 'letmein'))).status).toBe(403);
    process.env.RAGE_ACCESS_KEY = saved;
  });

  it('rejects junk bodies', async () => {
    const res = await POST(new Request('https://rage.test/api/upload', { method: 'POST', body: 'x' }));
    expect(res.status).toBe(400);
  });
});
