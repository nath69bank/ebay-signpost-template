import { useCallback, useEffect, useRef, useState } from 'react';
import {
  contentTypeFor,
  localSessionStore,
  uploadResumable,
  type UploadProgress,
  type UploadSession,
} from '../lib/resumableUpload';
import { AccessDenied, loadAccessKey, requestUploadToken, saveAccessKey, verifyBlob } from '../lib/api';
import { bytes, duration } from '../lib/format';

export interface UploadedSource {
  url: string;
  pathname: string;
  sourceSlug: string;
  fileName: string;
  fileSize: number;
}

type State =
  | { kind: 'idle'; notice?: string }
  | { kind: 'uploading'; file: File; progress: UploadProgress | null }
  | { kind: 'paused'; file: File; progress: UploadProgress | null; error?: string }
  | { kind: 'done'; source: UploadedSource; check: { ok: boolean; detail: string } | null };

// Rolling average over the last few seconds so the speed doesn't jitter.
function useThroughput() {
  const samples = useRef<{ t: number; loaded: number }[]>([]);
  return useCallback((loaded: number | null) => {
    if (loaded === null) {
      samples.current = [];
      return 0;
    }
    const now = performance.now();
    const s = samples.current;
    s.push({ t: now, loaded });
    while (s.length > 2 && now - s[0].t > 6000) s.shift();
    const first = s[0];
    const dt = (now - first.t) / 1000;
    return dt > 0.5 ? (loaded - first.loaded) / dt : 0;
  }, []);
}

export function UploadScreen({ onUploaded }: { onUploaded: (s: UploadedSource) => void }) {
  const [accessKey, setAccessKey] = useState(loadAccessKey);
  const [keyDraft, setKeyDraft] = useState('');
  const [state, setState] = useState<State>({ kind: 'idle' });
  const [speed, setSpeed] = useState(0);
  const [pending, setPending] = useState<UploadSession[]>(() => localSessionStore.list());
  const [dragging, setDragging] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const throughput = useThroughput();

  useEffect(() => () => abortRef.current?.abort(), []);

  const start = useCallback(
    async (file: File) => {
      if (!contentTypeFor(file)) {
        setState({ kind: 'idle', notice: `${file.name} isn't a supported video. Use MP4, MOV, MKV, M4V or WebM.` });
        return;
      }
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      throughput(null);
      setSpeed(0);
      setState({ kind: 'uploading', file, progress: null });

      try {
        const blob = await uploadResumable(file, {
          store: localSessionStore,
          signal: ctrl.signal,
          getToken: (pathname) => requestUploadToken(pathname, accessKey),
          onProgress: (progress) => {
            setSpeed(throughput(progress.loaded - progress.resumedFrom));
            setState((prev) => (prev.kind === 'uploading' ? { ...prev, progress } : prev));
          },
        });
        const source: UploadedSource = {
          url: blob.url,
          pathname: blob.pathname,
          sourceSlug: blob.session.sourceSlug,
          fileName: file.name,
          fileSize: file.size,
        };
        setPending(localSessionStore.list());
        setState({ kind: 'done', source, check: null });
        onUploaded(source);
        const check = await verifyBlob(blob.url, file.size);
        setState((prev) => (prev.kind === 'done' ? { ...prev, check } : prev));
      } catch (err) {
        setPending(localSessionStore.list());
        if (err instanceof AccessDenied) {
          saveAccessKey('');
          setAccessKey('');
          setState({ kind: 'idle', notice: 'That access key was refused. Enter it again.' });
          return;
        }
        const paused = ctrl.signal.aborted;
        setState((prev) => ({
          kind: 'paused',
          file,
          progress: prev.kind === 'uploading' || prev.kind === 'paused' ? prev.progress : null,
          error: paused ? undefined : (err as Error).message || 'Upload failed',
        }));
      }
    },
    [accessKey, onUploaded, throughput],
  );

  const pick = (files: FileList | null) => {
    const file = files?.[0];
    if (file) void start(file);
  };

  const discard = (s: UploadSession) => {
    localSessionStore.remove(s.fingerprint);
    setPending(localSessionStore.list());
  };

  if (!accessKey) {
    return (
      <section className="panel narrow">
        <h1 className="headline">Team access</h1>
        <p className="lede">Enter the RAGE access key once. It stays on this device.</p>
        {state.kind === 'idle' && state.notice && <p className="alert">{state.notice}</p>}
        <form
          className="keyform"
          onSubmit={(e) => {
            e.preventDefault();
            const k = keyDraft.trim();
            if (!k) return;
            saveAccessKey(k);
            setAccessKey(k);
            setKeyDraft('');
            setState({ kind: 'idle' });
          }}
        >
          <input
            type="password"
            autoComplete="current-password"
            placeholder="Access key"
            aria-label="Access key"
            value={keyDraft}
            onChange={(e) => setKeyDraft(e.target.value)}
          />
          <button className="btn" type="submit">
            Unlock
          </button>
        </form>
      </section>
    );
  }

  if (state.kind === 'uploading' || state.kind === 'paused') {
    const p = state.progress;
    const pct = p ? (p.loaded / p.total) * 100 : 0;
    const remaining = p && speed > 0 ? (p.total - p.loaded) / speed : NaN;
    return (
      <section className="panel">
        <p className="eyebrow">{state.kind === 'uploading' ? 'Uploading source' : state.error ? 'Upload stopped' : 'Paused'}</p>
        <h1 className="headline filename" title={state.file.name}>
          {state.file.name}
        </h1>
        <div className="meter" role="progressbar" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}>
          <div className="meter-fill" style={{ width: `${pct}%` }} />
        </div>
        <div className="readout">
          <span className="big">{pct.toFixed(1)}%</span>
          <span>
            {bytes(p?.loaded ?? 0)} / {bytes(state.file.size)}
          </span>
          {state.kind === 'uploading' && (
            <>
              <span>{speed > 0 ? `${bytes(speed)}/s` : 'Starting…'}</span>
              <span>{Number.isFinite(remaining) ? `${duration(remaining)} left` : ''}</span>
            </>
          )}
          {p && (
            <span className="muted">
              Part {p.partsDone}/{p.partsTotal}
              {p.resumedFrom > 0 && ` · resumed at ${bytes(p.resumedFrom)}`}
            </span>
          )}
        </div>
        {state.kind === 'paused' && state.error && <p className="alert">{state.error}</p>}
        <div className="actions">
          {state.kind === 'uploading' ? (
            <button className="btn ghost" onClick={() => abortRef.current?.abort()}>
              Pause
            </button>
          ) : (
            <>
              <button className="btn" onClick={() => void start(state.file)}>
                Resume
              </button>
              <button
                className="btn ghost"
                onClick={() => {
                  setPending(localSessionStore.list());
                  setState({ kind: 'idle' });
                }}
              >
                Back
              </button>
            </>
          )}
        </div>
        <p className="hint">Safe to close the tab. Drop the same file again later and it carries on from the last finished part.</p>
      </section>
    );
  }

  if (state.kind === 'done') {
    const { source, check } = state;
    return (
      <section className="panel">
        <p className="eyebrow">Source uploaded</p>
        <h1 className="headline filename" title={source.fileName}>
          {source.fileName}
        </h1>
        <dl className="facts">
          <div>
            <dt>Size</dt>
            <dd>{bytes(source.fileSize)}</dd>
          </div>
          <div>
            <dt>Slug</dt>
            <dd>{source.sourceSlug}</dd>
          </div>
          <div>
            <dt>Check</dt>
            <dd className={check ? (check.ok ? 'ok' : 'bad') : 'muted'}>{check ? check.detail : 'Verifying…'}</dd>
          </div>
        </dl>
        <a className="bloburl" href={source.url} target="_blank" rel="noreferrer">
          {source.url}
        </a>
        <p className="hint">Next stage: the worker probes this file and shows resolution, fps, duration and audio here.</p>
        <div className="actions">
          <button className="btn ghost" onClick={() => setState({ kind: 'idle' })}>
            Upload another
          </button>
        </div>
      </section>
    );
  }

  return (
    <section className="panel">
      <h1 className="headline">
        Drop the source.
        <br />
        <em>We find the clips.</em>
      </h1>
      {state.notice && <p className="alert">{state.notice}</p>}
      <label
        className={`dropzone${dragging ? ' is-over' : ''}`}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          pick(e.dataTransfer.files);
        }}
      >
        <input
          ref={inputRef}
          type="file"
          accept="video/mp4,video/quicktime,video/x-matroska,video/webm,video/x-m4v,.mp4,.mov,.mkv,.webm,.m4v"
          onChange={(e) => {
            pick(e.target.files);
            e.target.value = '';
          }}
        />
        <span className="drop-title">Drop a video or click to choose</span>
        <span className="drop-sub">MP4 · MOV · MKV · WebM — up to 4K, any length</span>
      </label>

      {pending.length > 0 && (
        <div className="pending">
          <p className="eyebrow">Unfinished uploads on this device</p>
          {pending.map((s) => {
            const done = Math.min(s.fileSize, s.parts.length * s.partSize);
            return (
              <div className="pending-row" key={s.fingerprint}>
                <div>
                  <strong>{s.fileName}</strong>
                  <span className="muted">
                    {bytes(done)} of {bytes(s.fileSize)} · {Math.floor((done / s.fileSize) * 100)}%
                  </span>
                </div>
                <div className="pending-actions">
                  <button className="btn small" onClick={() => inputRef.current?.click()}>
                    Pick file to resume
                  </button>
                  <button className="btn small ghost" onClick={() => discard(s)} aria-label={`Discard ${s.fileName}`}>
                    Discard
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
      <button
        className="linkish"
        onClick={() => {
          saveAccessKey('');
          setAccessKey('');
        }}
      >
        Change access key
      </button>
    </section>
  );
}
