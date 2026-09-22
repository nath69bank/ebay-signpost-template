import { describe, expect, it, vi } from 'vitest';
import { fingerprintOf, uploadResumable, type BlobApi, type SessionStore, type UploadSession } from './resumableUpload';
import { partSizeFor, slugify, SOURCE_PATH_RE, MIN_PART_SIZE } from '../../shared/source';

const MiB = 1024 * 1024;

function memoryStore(): SessionStore & { data: Map<string, UploadSession> } {
  const data = new Map<string, UploadSession>();
  return {
    data,
    get: (fp) => (data.has(fp) ? structuredClone(data.get(fp)!) : null),
    put: (s) => void data.set(s.fingerprint, structuredClone(s)),
    remove: (fp) => void data.delete(fp),
    list: () => [...data.values()],
  };
}

// A fake Blob multipart backend that records which parts it received and can
// be told to fail on a given part number.
function fakeBlob(opts: { failOnPart?: number } = {}) {
  const received = new Map<number, number>();
  const uploads = new Set<string>();
  let n = 0;
  const api: BlobApi = {
    createMultipartUpload: vi.fn(async () => {
      const uploadId = `up-${++n}`;
      uploads.add(uploadId);
      return { key: `key-${n}`, uploadId };
    }) as unknown as BlobApi['createMultipartUpload'],
    uploadPart: vi.fn(async (_p: string, body: unknown, o: { partNumber: number; uploadId: string }) => {
      if (!uploads.has(o.uploadId)) throw new Error('BlobNotFoundError: The requested upload does not exist');
      if (o.partNumber === opts.failOnPart) {
        opts.failOnPart = undefined;
        throw new Error('network down');
      }
      received.set(o.partNumber, (body as Blob).size);
      return { etag: `etag-${o.partNumber}`, partNumber: o.partNumber };
    }) as unknown as BlobApi['uploadPart'],
    completeMultipartUpload: vi.fn(async (pathname: string, parts: { partNumber: number }[]) => ({
      url: `https://blob.test/${pathname}`,
      downloadUrl: '',
      pathname,
      contentType: 'video/mp4',
      contentDisposition: '',
      etag: 'final',
      parts,
    })) as unknown as BlobApi['completeMultipartUpload'],
  };
  return { api, received, uploads };
}

const fakeFile = (bytes: number, name = 'Top 10 Tier List (FINAL).mp4') =>
  new File([new Uint8Array(bytes)], name, { type: 'video/mp4', lastModified: 1700000000000 });

const baseOpts = { getToken: async () => 'tok', newId: () => '12345678-1234-1234-1234-123456789abc', concurrency: 2 };

describe('uploadResumable', () => {
  it('uploads every part once and completes with ordered parts', async () => {
    const file = fakeFile(MIN_PART_SIZE * 2 + 5 * MiB);
    const { api, received } = fakeBlob();
    const store = memoryStore();
    const res = await uploadResumable(file, { ...baseOpts, api, store });

    expect([...received.keys()].sort()).toEqual([1, 2, 3]);
    expect(received.get(3)).toBe(5 * MiB);
    expect(res.pathname).toBe('sources/12345678-1234-1234-1234-123456789abc/top-10-tier-list-final.mp4');
    expect(SOURCE_PATH_RE.test(res.pathname)).toBe(true);
    const parts = vi.mocked(api.completeMultipartUpload).mock.calls[0][1];
    expect(parts.map((p) => p.partNumber)).toEqual([1, 2, 3]);
    expect(store.data.size).toBe(0);
  });

  it('resumes after a failure without re-sending finished parts', async () => {
    const file = fakeFile(MIN_PART_SIZE * 4);
    const blob = fakeBlob({ failOnPart: 3 });
    const store = memoryStore();

    await expect(uploadResumable(file, { ...baseOpts, concurrency: 1, api: blob.api, store })).rejects.toThrow('network down');
    const saved = store.get(fingerprintOf(file))!;
    expect(saved.parts.map((p) => p.partNumber)).toEqual([1, 2]);

    blob.received.clear();
    const progress: number[] = [];
    await uploadResumable(file, {
      ...baseOpts,
      concurrency: 1,
      api: blob.api,
      store,
      onProgress: (p) => progress.push(p.resumedFrom),
    });
    expect([...blob.received.keys()].sort()).toEqual([3, 4]);
    expect(blob.api.createMultipartUpload).toHaveBeenCalledTimes(1);
    expect(progress[0]).toBe(MIN_PART_SIZE * 2);
  });

  it('starts over when the saved multipart upload no longer exists', async () => {
    const file = fakeFile(MIN_PART_SIZE * 2);
    const blob = fakeBlob();
    const store = memoryStore();
    store.put({
      fingerprint: fingerprintOf(file),
      fileName: file.name,
      fileSize: file.size,
      pathname: 'sources/12345678-1234-1234-1234-123456789abc/old.mp4',
      sourceSlug: 'old',
      contentType: 'video/mp4',
      partSize: MIN_PART_SIZE,
      key: 'gone',
      uploadId: 'expired',
      parts: [{ partNumber: 1, etag: 'x' }],
      startedAt: 0,
    });
    const res = await uploadResumable(file, { ...baseOpts, api: blob.api, store });
    expect(res.session.uploadId).toBe('up-1');
    expect([...blob.received.keys()].sort()).toEqual([1, 2]);
  });

  it('stops cleanly when aborted and keeps the session', async () => {
    const file = fakeFile(MIN_PART_SIZE * 3);
    const blob = fakeBlob();
    const store = memoryStore();
    const ctrl = new AbortController();
    const orig = blob.api.uploadPart;
    blob.api.uploadPart = (async (...args: Parameters<typeof orig>) => {
      const r = await orig(...args);
      ctrl.abort();
      return r;
    }) as typeof orig;
    await expect(uploadResumable(file, { ...baseOpts, concurrency: 1, api: blob.api, store, signal: ctrl.signal })).rejects.toThrow(
      'paused',
    );
    expect(store.get(fingerprintOf(file))!.parts).toHaveLength(1);
  });

  it('rejects non-video files before touching Blob', async () => {
    const blob = fakeBlob();
    await expect(uploadResumable(fakeFile(10, 'notes.txt'), { ...baseOpts, api: blob.api, store: memoryStore() })).rejects.toThrow(
      'Unsupported',
    );
    expect(blob.api.createMultipartUpload).not.toHaveBeenCalled();
  });
});

describe('source helpers', () => {
  it('slugifies filenames', () => {
    expect(slugify('Top 10 Tier List (FINAL).mp4')).toBe('top-10-tier-list-final');
    expect(slugify('Ëxtra — Sauce!!.mov')).toBe('extra-sauce');
    expect(slugify('!!!.mp4')).toBe('source');
  });

  it('keeps part count under the Blob limit for huge files', () => {
    const size = 200 * 1024 * MiB;
    expect(Math.ceil(size / partSizeFor(size))).toBeLessThan(10_000);
    expect(partSizeFor(100 * MiB)).toBe(MIN_PART_SIZE);
  });
});
