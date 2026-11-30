// In-page replacement for window.confirm().
//
// Inside the Beats CRM the app runs in a sandboxed iframe. Browser dialogs
// (alert/confirm/prompt) are blocked there unless the sandbox allows modals, and a
// blocked confirm() quietly returns false, so the action would just never happen.
// This draws the same question as a normal modal in the page instead.

export function askConfirm(message: string, okLabel = 'OK', cancelLabel = 'Cancel'): Promise<boolean> {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');

    const body = document.createElement('div');
    body.className = 'modal-body';
    body.style.maxWidth = '520px';

    const text = document.createElement('p');
    text.textContent = message;
    text.style.cssText = 'margin:0 0 20px;white-space:pre-line;font-size:14px;line-height:1.55;color:var(--ink)';

    const actions = document.createElement('div');
    actions.style.cssText = 'display:flex;justify-content:flex-end;gap:8px';

    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'btn ghost';
    cancel.textContent = cancelLabel;

    const ok = document.createElement('button');
    ok.type = 'button';
    ok.className = 'btn primary';
    ok.textContent = okLabel;

    const finish = (answer: boolean) => {
      document.removeEventListener('keydown', onKey, true);
      overlay.remove();
      resolve(answer);
    };
    // Escape cancels. Enter is left to the focused button (OK by default), so
    // pressing Enter while Cancel is focused cancels, as it should.
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    };

    cancel.onclick = () => finish(false);
    ok.onclick = () => finish(true);
    overlay.onclick = (e) => { if (e.target === overlay) finish(false); };
    document.addEventListener('keydown', onKey, true);

    actions.append(cancel, ok);
    body.append(text, actions);
    overlay.append(body);
    document.body.append(overlay);
    ok.focus();
  });
}
