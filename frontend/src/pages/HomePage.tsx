import { useNavigate } from 'react-router-dom';

export default function HomePage() {
  const navigate = useNavigate();

  function pickTier(tier: 't0t1' | 't2t3') {
    // Remember the last-used tier so bookmarked legacy URLs (/send, /export, etc.)
    // route to the right flow instead of silently assuming T0/T1.
    try { localStorage.setItem('incentive_last_tier', tier); } catch { /* private window */ }
    navigate(tier === 't0t1' ? '/t0' : '/t2');
  }

  return (
    <div className="app-shell">
      <nav className="top-nav">
        <div className="brand">
          <img className="brand-logo" src={`${import.meta.env.BASE_URL}logo.png`} alt="Square Yards" />
          <span className="brand-name">Incentive PDF Tool</span>
          <span className="brand-sub">for Primary Sales</span>
        </div>
      </nav>

      <section className="view active">
        <div className="home-gate">
          <h1>Choose a tool</h1>
          <p className="lede">
            Pick the incentive tier that matches your Excel file, or the Bulk Mailer to send
            any email to a list. Each has its own upload, preview and send flow.
          </p>

          <div className="gate-cards">
            <button className="gate-card" onClick={() => pickTier('t0t1')}>
              <div className="gate-card-tier">T0 / T1</div>
              <div className="gate-card-desc">
                Single-stream provisional + confirmed incentive.
                5x salary target, 5% + 40% slabs, CRM release gate.
              </div>
              <span className="gate-card-action">Open T0/T1 tool →</span>
            </button>

            <button className="gate-card" onClick={() => pickTier('t2t3')}>
              <div className="gate-card-tier">T2 / T3</div>
              <div className="gate-card-desc">
                Dual-stream Team + Self incentive.
                Dynamic slab rates by tier, flat 5% self, PIP release gate.
              </div>
              <span className="gate-card-action">Open T2/T3 tool →</span>
            </button>

            <button className="gate-card" onClick={() => navigate('/mailer')}>
              <div className="gate-card-tier">Bulk Mailer</div>
              <div className="gate-card-desc">
                Any email to any list. Upload a CSV, paste your HTML, personalise it
                with {'{{column}}'} tags, send a test, then send to everyone via SendGrid.
              </div>
              <span className="gate-card-action">Open Bulk Mailer →</span>
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}
