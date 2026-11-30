// Every call to our own backend goes through here.
//
// Inside the Beats CRM the app is served from /vibe/<slug>/v<version>/, so API paths
// must be relative ("./api/..."): the CRM strips that prefix and forwards the call to
// our server's /api/... route. An absolute "/api" or "https://..." address would leave
// our folder or be blocked by the CRM's security policy.
//
// Each request also carries the signed pass from the CRM SDK (vibe.token()). The backend
// checks it and refuses the call without it. vibe.token() is read on every request,
// never stored, because it expires every 15 minutes.
//
// Local development: run the backend on http://localhost:5080; the Vite dev server
// proxies /api to it (vite.config.ts). VITE_API_BASE_URL can still point the dev build
// at another backend. Production builds ignore it so they always use relative paths.

declare global {
  interface Window {
    vibe?: {
      token: () => string;
      onReady: (cb: (user: { employeeName?: string } & Record<string, unknown>) => void) => void;
      ready: () => void;
    };
  }
}

const DEV_BASE = import.meta.env.DEV ? (import.meta.env.VITE_API_BASE_URL || '').replace(/\/$/, '') : '';

/** Turns "/api/upload" into "./api/upload" (or the dev override). */
export function apiUrl(path: string): string {
  const p = path.startsWith('/') ? path : `/${path}`;
  return DEV_BASE ? `${DEV_BASE}${p}` : `.${p}`;
}

/** The CRM pass for this moment, or null outside the CRM (local development). */
export function vibeToken(): string | null {
  try {
    return window.vibe?.token() || null;
  } catch {
    return null;
  }
}

/** fetch() for our backend: relative URL plus the Authorization header. */
export function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  const token = vibeToken();
  if (token) headers.set('Authorization', `Bearer ${token}`);
  return fetch(apiUrl(path), { ...init, headers });
}
