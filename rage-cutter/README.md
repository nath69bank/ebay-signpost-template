# RAGE Cutter

Internal tool for RAGE Clips: upload a long-form source, get finished vertical
clips back.

Lives in its own folder so it deploys as a separate Vercel project and leaves
the site at the repo root alone. That site's `vercel.json` redirects
`/rage-cutter/*` away, so this source is never served from it.

## Build stages

| # | Stage | Status |
|---|---|---|
| 1 | Upload: browser → Vercel Blob, multipart, resumable | **built** |
| 2 | Worker handshake + ffprobe ingest | next |
| 3 | Transcribe (Whisper large-v3, word timestamps, diarisation) | — |
| 4 | Score (Claude, overlapping windows, JSON clips) | — |
| 5 | Reframe + render (crop, captions, Blob export) | — |

## How the upload works

- `api/upload.ts` only issues upload tokens (`handleUpload`). It checks the
  team access key and that the path looks like `sources/<uuid>/<slug>.<ext>`.
  No video bytes pass through it.
- `src/lib/resumableUpload.ts` does a manual Blob multipart upload from the
  browser: parts of 16 MB or more, 4 at a time. The session (`uploadId`, `key`
  and the etag of each finished part) is saved to `localStorage` after every
  part. Pick the same file again, even after closing the tab, and it continues
  from the first missing part. Tokens are refreshed automatically during long
  uploads. If Blob has already dropped the multipart session, the upload
  starts again from zero.
- Once the upload finishes, the page reads 1 byte of the blob to check that its
  size matches the local file.

## Setup (one time)

1. In Vercel, create a new project from this repo. Set **Root Directory** to
   `rage-cutter`. The framework preset is Vite.
2. Go to Storage → create a **Blob** store and connect it to the project. This
   adds `BLOB_READ_WRITE_TOKEN`.
3. Add the env var `RAGE_ACCESS_KEY` (for example the output of `openssl rand -hex 24`)
   to Production, Preview and Development.
4. Deploy.

Local dev:

```bash
cd rage-cutter
npm install
vercel link && vercel env pull .env.local   # or copy .env.example to .env.local and fill it in
npm run dev
```

`npm run dev` serves `api/*.ts` through Vite, so you don't need `vercel dev`.
Locally, Blob can't reach `onUploadCompleted` on localhost. The SDK logs a
warning about this, which is harmless. On a deployment the callback fires.

## Checks

```bash
npm run typecheck
npm test          # token route + resume logic
npm run test:e2e  # real Chromium against a local mock of the Blob multipart API:
                  # wrong key refused, pause at 2/5 parts, reload, resume,
                  # byte-identical result, no finished part re-sent
```

The e2e mock uses the same wire protocol as the SDK but is not Vercel. You
still need to run the manual test below against the real store.

## Stage 1 test with real files (before moving to stage 2)

On the deployed URL:

1. **Key gate.** Enter a wrong key and drop a file. You should see *"That access
   key was refused"*. Then enter the real key.
2. **Small real file** (~200 MB MP4). The upload should finish and the Check
   card should show *"bytes match"* in green. Open the blob URL: it should
   play. In Vercel → Storage → Blob, the file should be at
   `sources/<uuid>/<slug>.mp4`.
3. **Callback.** In Vercel → Logs, look for
   `[upload] source stored sources/...`. This proves `onUploadCompleted`
   fires, and stage 2 depends on it.
4. **Resume.** Take a big 4K source (10 GB+). Start it, wait until it passes
   ~20%, then close the tab. Reopen the page. It should list the file under
   *Unfinished uploads*. Drop the same file. The progress line should say
   *"resumed at X GB"* and carry on from there, not from 0.
5. **Network drop.** Mid-upload, turn Wi-Fi off for 30 s and back on. The SDK
   retries each part. If it gives up, you get *Upload stopped* with a Resume
   button, and Resume carries on from the last finished part.
6. Record the real throughput shown for the 4K file. That number decides
   whether we need to change part size or concurrency.
