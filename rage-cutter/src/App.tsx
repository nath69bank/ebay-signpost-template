import { useState } from 'react';
import { UploadScreen, type UploadedSource } from './screens/UploadScreen';

type Screen = 'upload' | 'review' | 'export';

const STEPS: { id: Screen; label: string }[] = [
  { id: 'upload', label: 'Upload' },
  { id: 'review', label: 'Review' },
  { id: 'export', label: 'Export' },
];

export function App() {
  const [screen] = useState<Screen>('upload');
  const [, setSource] = useState<UploadedSource | null>(null);

  return (
    <div className="shell">
      <header className="topbar">
        <div className="wordmark">
          RAGE<span>CUTTER</span>
        </div>
        <nav className="steps" aria-label="Steps">
          {STEPS.map((s, i) => (
            <span key={s.id} className={`step${s.id === screen ? ' is-active' : ''}`} aria-current={s.id === screen ? 'step' : undefined}>
              <b>{i + 1}</b>
              {s.label}
            </span>
          ))}
        </nav>
      </header>
      <main className="stage">{screen === 'upload' && <UploadScreen onUploaded={setSource} />}</main>
    </div>
  );
}
