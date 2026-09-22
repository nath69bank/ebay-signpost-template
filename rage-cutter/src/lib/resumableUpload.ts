// Resumable direct-to-Blob multipart upload.
//
// The Blob SDK's `upload({ multipart: true })` retries failed parts but keeps
// its state in memory, so a closed tab or dropped connection on a 20 GB 4K
// source starts over from zero. Here the multipart session (uploadId, key and
// the etag of every finished part) lives in localStorage. Re-selecting the
// same file picks up at the first missing part.
import * as blobClient from '@vercel/blob/client';
import type { PutBlobResult } from '@vercel/blob';
import { extensionOf, partSizeFor, slugify, VIDEO_TYPES } from '../../shared/source';

export interface Part {
  partNumber: number;
  etag: string;
}

export interface UploadSession {
  fingerprint: string;
  fileName: string;
  fileSize: number;
  pathname: string;
  sourceSlug: string;
  contentType: string;
  partSize: number;
  key: string;
  uploadId: string;
  parts: Part[];
  startedAt: number;
}

export interface UploadProgress {
  loaded: number;
  total: number;
  partsDone: number;
  partsTotal: number;
  resumedFrom: number;
}

export interface SessionStore {
  get(fingerprint: string): UploadSession | null;
  put(session: UploadSession): void;
  remove(fingerprint: string): void;
  list(): UploadSession[];
}

export type BlobApi = Pick<
  typeof blobClient,
  'createMultipartUpload' | 'uploadPart' | 'completeMultipartUpload'
>;

export interface UploadOptions {
  getToken: (pathname: string) => Promise<string>;
  store: SessionStore;
  onProgress?: (p: UploadProgress) => void;
  onSession?: (s: UploadSession) => void;
  signal?: AbortSignal;
  concurrency?: number;
  api?: BlobApi;
  newId?: () => string;
}

export class UploadError extends Error {}

export function fingerprintOf(file: Pick<File, 'name' | 'size' | 'lastModified'>): string {
  return `${file.name}::${file.size}::${file.lastModified}`;
}

export function contentTypeFor(file: Pick<File, 'name' | 'type'>): string | null {
  const ext = extensionOf(file.name);
  if (!ext) return null;
  return file.type.startsWith('video/') ? file.type : VIDEO_TYPES[ext];
}

const LS_PREFIX = 'rage.upload.';

export const localSessionStore: SessionStore = {
  get(fp) {
    try {
      const raw = localStorage.getItem(LS_PREFIX + fp);
      return raw ? (JSON.parse(raw) as UploadSession) : null;
    } catch {
      return null;
    }
  },
  put(s) {
    try {
      localStorage.setItem(LS_PREFIX + s.fingerprint, JSON.stringify(s));
    } catch {
      // Storage full or blocked: the upload still works, it just can't resume.
    }
  },
  remove(fp) {
    try {
      localStorage.removeItem(LS_PREFIX + fp);
    } catch {
      /* ignore */
    }
  },
  list() {
    const out: UploadSession[] = [];
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (!k?.startsWith(LS_PREFIX)) continue;
        const s = JSON.parse(localStorage.getItem(k) ?? 'null') as UploadSession | null;
        if (s) out.push(s);
      }
    } catch {
      /* ignore */
    }
    return out.sort((a, b) => b.startedAt - a.startedAt);
  },
};

// Tokens are scoped to one pathname and expire, so cache per pathname and
// refresh a few minutes before expiry. A long upload crosses several tokens.
function tokenCache(getToken: (pathname: string) => Promise<string>, pathname: string) {
  let token: string | null = null;
  let expiresAt = 0;
  let pending: Promise<string> | null = null;
  return async (): Promise<string> => {
    if (token && Date.now() < expiresAt - 5 * 60 * 1000) return token;
    pending ??= getToken(pathname)
      .then((t) => {
        token = t;
        try {
          expiresAt = blobClient.getPayloadFromClientToken(t).validUntil;
        } catch {
          expiresAt = Date.now() + 30 * 60 * 1000;
        }
        return t;
      })
      .finally(() => {
        pending = null;
      });
    return pending;
  };
}

function isMissingUpload(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.name} ${err.message}` : String(err);
  return /not.?found|does not exist|NoSuchUpload|invalid upload/i.test(msg);
}

export async function uploadResumable(file: File, opts: UploadOptions): Promise<PutBlobResult & { session: UploadSession }> {
  try {
    return await runUpload(file, opts);
  } catch (err) {
    // A multipart upload that expired server-side can't be continued. Drop
    // the saved session and start clean once.
    const saved = opts.store.get(fingerprintOf(file));
    if (saved && saved.parts.length > 0 && isMissingUpload(err) && !opts.signal?.aborted) {
      opts.store.remove(saved.fingerprint);
      return runUpload(file, opts);
    }
    throw err;
  }
}

async function runUpload(file: File, opts: UploadOptions): Promise<PutBlobResult & { session: UploadSession }> {
  const api = opts.api ?? blobClient;
  const { store, signal } = opts;
  const concurrency = opts.concurrency ?? 4;
  const contentType = contentTypeFor(file);
  if (!contentType) {
    throw new UploadError('Unsupported file type. Use MP4, MOV, MKV, M4V or WebM.');
  }

  const fingerprint = fingerprintOf(file);
  let session = store.get(fingerprint);

  if (!session) {
    const sourceSlug = slugify(file.name);
    const id = (opts.newId ?? (() => crypto.randomUUID()))();
    const pathname = `sources/${id}/${sourceSlug}.${extensionOf(file.name)}`;
    const token = await tokenCache(opts.getToken, pathname)();
    const { key, uploadId } = await api.createMultipartUpload(pathname, {
      access: 'public',
      contentType,
      token,
      abortSignal: signal,
    });
    session = {
      fingerprint,
      fileName: file.name,
      fileSize: file.size,
      pathname,
      sourceSlug,
      contentType,
      partSize: partSizeFor(file.size),
      key,
      uploadId,
      parts: [],
      startedAt: Date.now(),
    };
    store.put(session);
  }
  const s = session;
  opts.onSession?.(s);

  const token = tokenCache(opts.getToken, s.pathname);
  const partsTotal = Math.max(1, Math.ceil(file.size / s.partSize));
  const done = new Map(s.parts.map((p) => [p.partNumber, p]));
  const partBytes = (n: number) => Math.min(s.partSize, file.size - (n - 1) * s.partSize);

  let completedBytes = 0;
  for (const n of done.keys()) completedBytes += partBytes(n);
  const resumedFrom = completedBytes;
  const inflight = new Map<number, number>();

  const report = () => {
    let loaded = completedBytes;
    for (const b of inflight.values()) loaded += b;
    opts.onProgress?.({
      loaded: Math.min(loaded, file.size),
      total: file.size,
      partsDone: done.size,
      partsTotal,
      resumedFrom,
    });
  };
  report();

  const queue: number[] = [];
  for (let n = 1; n <= partsTotal; n++) if (!done.has(n)) queue.push(n);

  const worker = async () => {
    for (let n = queue.shift(); n !== undefined; n = queue.shift()) {
      if (signal?.aborted) return;
      const start = (n - 1) * s.partSize;
      const chunk = file.slice(start, start + partBytes(n));
      inflight.set(n, 0);
      try {
        const part = await api.uploadPart(s.pathname, chunk, {
          access: 'public',
          contentType: s.contentType,
          token: await token(),
          key: s.key,
          uploadId: s.uploadId,
          partNumber: n,
          abortSignal: signal,
          onUploadProgress: ({ loaded }) => {
            inflight.set(n, loaded);
            report();
          },
        });
        done.set(n, { partNumber: n, etag: part.etag });
        completedBytes += chunk.size;
        s.parts = [...done.values()].sort((a, b) => a.partNumber - b.partNumber);
        store.put(s);
      } catch (err) {
        // The SDK already retried this part; stop handing out new ones.
        queue.length = 0;
        throw err;
      } finally {
        inflight.delete(n);
        report();
      }
    }
  };

  const workers = Array.from({ length: Math.min(concurrency, queue.length) }, worker);
  const results = await Promise.allSettled(workers);
  if (signal?.aborted) throw new DOMException('Upload paused', 'AbortError');
  const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failed) throw failed.reason;

  const blob = await api.completeMultipartUpload(s.pathname, s.parts, {
    access: 'public',
    contentType: s.contentType,
    token: await token(),
    key: s.key,
    uploadId: s.uploadId,
    abortSignal: signal,
  });
  store.remove(s.fingerprint);
  return { ...blob, session: s };
}
