// Issues short-lived client tokens so the browser can upload source video
// straight to Vercel Blob. Video bytes never pass through this function.
import { handleUpload, type HandleUploadBody } from '@vercel/blob/client';
import { timingSafeEqual } from 'node:crypto';
import { MAX_SOURCE_BYTES, SOURCE_PATH_RE, VIDEO_TYPES } from '../shared/source.js';

const TOKEN_LIFETIME_MS = 2 * 60 * 60 * 1000;

function keyMatches(given: unknown): boolean {
  const expected = process.env.RAGE_ACCESS_KEY;
  if (!expected || typeof given !== 'string') return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

class Forbidden extends Error {}

export async function POST(request: Request): Promise<Response> {
  let body: HandleUploadBody;
  try {
    body = (await request.json()) as HandleUploadBody;
  } catch {
    return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  try {
    const result = await handleUpload({
      body,
      request,
      onBeforeGenerateToken: async (pathname, clientPayload) => {
        let accessKey: unknown;
        try {
          accessKey = JSON.parse(clientPayload ?? '{}').accessKey;
        } catch {
          accessKey = undefined;
        }
        if (!keyMatches(accessKey)) throw new Forbidden('Wrong access key');
        if (!SOURCE_PATH_RE.test(pathname)) throw new Forbidden('Invalid source path');

        return {
          allowedContentTypes: Object.values(VIDEO_TYPES),
          maximumSizeInBytes: MAX_SOURCE_BYTES,
          // The client picks a unique path up front so a resumed upload can
          // request a fresh token for the same pathname.
          addRandomSuffix: false,
          allowOverwrite: false,
          validUntil: Date.now() + TOKEN_LIFETIME_MS,
          tokenPayload: JSON.stringify({ pathname }),
        };
      },
      onUploadCompleted: async ({ blob }) => {
        // Stage 2 hooks the worker in here: create the source row and
        // enqueue the ffprobe ingest job.
        console.log('[upload] source stored', blob.pathname, blob.url);
      },
    });
    return Response.json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Upload token error';
    const status = err instanceof Forbidden ? 403 : 400;
    return Response.json({ error: message }, { status });
  }
}
