import { useMemo, useState } from 'react';
import { Navigate, useNavigate } from 'react-router-dom';
import { fmtINR } from '../../lib/t2t3/engine-t2t3.js';
import { downloadHtmlZip } from '../../lib/t2t3/pdfExport-t2t3.js';
import { downloadServerPdfZip, type ZipProgress } from '../../lib/t2t3/serverPdf-t2t3.js';
import { useAppT2T3 } from '../../context/AppContextT2T3.js';
import { LayoutT2T3 } from '../../components/LayoutT2T3.js';
import { BackLink } from '../../components/BackLink.js';

export default function ExportPageT2T3() {
  const { rms, toast } = useAppT2T3();
  const navigate = useNavigate();
  const [zipProgress, setZipProgress] = useState<ZipProgress | null>(null);

  const diag = useMemo(() => {
    const buckets = { positive: 0, zero: 0, held: 0, negative: 0 };
    let totalDisburse = 0;
    rms.forEach((rm) => {
      const sc = rm.calc.overallScenario;
      if (sc === 'positive') {
        buckets.positive++;
        totalDisburse += rm.calc.dueForRelease;
      } else if (sc === 'held_pip') buckets.held++;
      else if (sc === 'negative_due' || sc === 'nil_due') buckets.negative++;
      else buckets.zero++;
    });
    return { rmCount: rms.length, dealCount: rms.reduce((s, r) => s + r.deals.length, 0), ...buckets, totalDisburse };
  }, [rms]);

  if (rms.length === 0) return <Navigate to="/t2" replace />;

  async function handleServerZip() {
    setZipProgress({ message: 'Starting…' });
    try {
      const { parts, generated, skippedPromo } = await downloadServerPdfZip(rms, setZipProgress);
      const base = parts > 1 ? `Generated ${generated} PDFs in ${parts} ZIP files` : `Generated ${generated} PDFs`;
      if (skippedPromo.length > 0) {
        const preview = skippedPromo.slice(0, 5).join(', ');
        const more = skippedPromo.length > 5 ? ` and ${skippedPromo.length - 5} more` : '';
        toast(`${base}. Skipped ${skippedPromo.length} promo employee(s)  -  use HTML export for: ${preview}${more}`, 'warn');
      } else {
        toast(base, 'success');
      }
    } catch (e) {
      toast('PDF generation failed: ' + (e instanceof Error ? e.message : String(e)), 'err');
    } finally {
      setZipProgress(null);
    }
  }

  async function handleDownloadHtmlZip() {
    try {
      await downloadHtmlZip(rms);
      toast('HTML ZIP downloaded', 'success');
    } catch (e) {
      toast('Export failed: ' + (e instanceof Error ? e.message : String(e)), 'err');
    }
  }

  return (
    <LayoutT2T3>
     <section className="view active">
       <div className="export">
         <BackLink to="/t2/preview">Back to preview</BackLink>
        <h1>Bulk export</h1>
         <p className="lede">Pick the format that matches how you'll distribute these.</p>

         <div className="export-option">
           <div className="export-option-body">
             <h3>ZIP of PDFs</h3>
             <p>
               One PDF per employee, filename <code>EmployeeCode_MonthDD.pdf</code>. Large exports run in small batches with a progress counter and are split into several ZIP files automatically, so your browser may ask to allow multiple downloads. On a free server this can take a long time for thousands of employees, so keep the tab open.
             </p>
           </div>
           <button className="btn primary" onClick={handleServerZip} disabled={zipProgress !== null}>
             {zipProgress ? (
               <>
                 <span className="spinner"></span> Generating…
               </>
             ) : (
               'Download PDFs (ZIP)'
             )}
           </button>
           {zipProgress && (
             <div className="zip-progress" role="status" aria-live="polite">
               <div className={'progress' + (zipProgress.percent === undefined ? ' indeterminate' : '')}>
                 <div className="progress-bar" style={zipProgress.percent === undefined ? undefined : { width: zipProgress.percent + '%' }} />
               </div>
               <div className="zip-progress-row">
                 <span className="zip-progress-text">{zipProgress.message}</span>
                 {zipProgress.percent !== undefined && <span className="zip-progress-percent">{zipProgress.percent}%</span>}
               </div>
               {zipProgress.detail && <div className="upload-status-hint zip-progress-detail">{zipProgress.detail}</div>}
               <div className="upload-status-hint zip-progress-detail">Keep this tab open until it finishes.</div>
             </div>
           )}
         </div>

         <div className="export-option">
           <div className="export-option-body">
             <h3>ZIP of .html files (archive only)</h3>
             <p>Raw HTML per employee for archiving or internal debugging. Do not distribute outside the incentive team.</p>
             <div className="use-with">
               Use with: <strong>Internal archive</strong> only
             </div>
           </div>
           <button className="btn ghost" onClick={handleDownloadHtmlZip}>
             Download HTML ZIP
           </button>
         </div>

         <div className="export-option">
           <div className="export-option-body">
             <h3>Email to Employees</h3>
             <p>
               Send each employee their PDF incentive statement by email, with CC to their reporting chain.
               Tracks progress so you can resume across the Google Workspace 2,000/day limit.
             </p>
             <div className="use-with">
               Uses: <strong>incentive@squareyards.com</strong> via SMTP
             </div>
           </div>
           <button className="btn primary" onClick={() => navigate('/t2/send')}>
             Send emails
           </button>
         </div>

         <div className="diag">
           <h3>This run</h3>
           <div className="diag-row">
             <span className="k">Employees in file</span>
             <span className="v">{diag.rmCount}</span>
           </div>
           <div className="diag-row">
             <span className="k">Deals joined</span>
             <span className="v">{diag.dealCount}</span>
           </div>
           <div className="diag-row">
             <span className="k">Positive incentive</span>
             <span className="v">{diag.positive}</span>
           </div>
           <div className="diag-row">
             <span className="k">Zero incentive</span>
             <span className="v">{diag.zero}</span>
           </div>
           <div className="diag-row">
             <span className="k">Held (PIP)</span>
             <span className="v">{diag.held}</span>
           </div>
           <div className="diag-row">
             <span className="k">Negative Due</span>
             <span className="v">{diag.negative}</span>
           </div>
           <div className="diag-row">
             <span className="k">Total to disburse this cycle</span>
             <span className="v">{fmtINR(diag.totalDisburse)}</span>
           </div>
         </div>

       </div>
     </section>
    </LayoutT2T3>
  );
}
