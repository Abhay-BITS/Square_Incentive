import type { ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { askConfirm } from '../lib/confirmDialog';
import { useApp } from '../context/AppContextT0T1';

export function Layout({ children }: { children: ReactNode }) {
  const { navStatus, rms, reset } = useApp();
  const navigate = useNavigate();
  function confirmDiscard(): Promise<boolean> {
    if (rms.length === 0) return Promise.resolve(true);
    return askConfirm(
      `Discard the ${rms.length} loaded employee${rms.length === 1 ? '' : 's'}? Your uploaded data and calculations will be cleared and you'll need to re-upload.`,
    );
  }
  return (
    <div className="app-shell">
      <nav className="top-nav">
        <div className="brand">
          <img className="brand-logo" src={`${import.meta.env.BASE_URL}logo.png`} alt="Square Yards" />
          <span className="brand-name">Incentive PDF Tool</span>
          <span className="brand-sub">for Primary Sales T0 · T1</span>
        </div>
        <div className="nav-spacer"></div>
        <span className="nav-badge">{navStatus}</span>
        <button
          className="btn ghost"
          onClick={async () => {
            if (!(await confirmDiscard())) return;
            reset();
            navigate('/');
          }}
        >
          ← Home
        </button>
        {rms.length > 0 && (
          <button
            className="btn ghost"
            onClick={async () => {
              if (!(await confirmDiscard())) return;
              reset();
              navigate('/t0');
            }}
          >
            Start over
          </button>
        )}
      </nav>
      {children}
    </div>
  );
}
