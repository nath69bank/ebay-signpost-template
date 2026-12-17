const ACCESS_KEY_LS = 'rage.accessKey';

export function loadAccessKey(): string {
  try {
    return localStorage.getItem(ACCESS_KEY_LS) ?? '';
  } catch {
    return '';
  }
}

export function saveAccessKey(key: string): void {
  try {
    localStorage.setItem(ACCESS_KEY_LS, key);
  } catch {
    /* ignore */
  }
}

export class AccessDenied extends Error {}

// Speaks the same `blob.generate-client-token` event the SDK's upload() sends,
// so the route is a plain handleUpload() handler.
export async function requestUploadToken(pathname: string, accessKey: string): Promise<string> {
  const res = await fetch('/api/upload', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      type: 'blob.generate-client-token',
      payload: { pathname, multipart: true, clientPayload: JSON.stringify({ accessKey }) },
    }),
  });
  const data = (await res.json().catch(() => ({}))) as { clientToken?: string; error?: string };
  if (res.status === 403) throw new AccessDenied(data.error ?? 'Access denied');
  if (!res.ok || !data.clientToken) throw new Error(data.error ?? `Token request failed (${res.status})`);
  return data.clientToken;
}

// Confirms the finished blob is really there and whole: a 1-byte range read
// whose Content-Range total must equal the local file size.
export async function verifyBlob(url: string, expectedBytes: number): Promise<{ ok: boolean; detail: string }> {
  try {
    const res = await fetch(url, { headers: { range: 'bytes=0-0' }, cache: 'no-store' });
    const total = Number(res.headers.get('content-range')?.split('/')[1] ?? res.headers.get('content-length'));
    if (!res.ok) return { ok: false, detail: `Blob URL returned ${res.status}` };
    if (!Number.isFinite(total) || total <= 1) return { ok: true, detail: 'Blob reachable (size header not exposed)' };
    return total === expectedBytes
      ? { ok: true, detail: `Blob reachable, ${total.toLocaleString()} bytes match` }
      : { ok: false, detail: `Size mismatch: blob ${total} vs file ${expectedBytes}` };
  } catch (err) {
    return { ok: false, detail: `Could not read blob URL: ${(err as Error).message}` };
  }
}
