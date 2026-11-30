# Incentive PDF Tool: deploying inside the Beats CRM

Handover for the platform team. The app follows the "Making your app run inside the CRM"
checklist and `USER-IDENTITY.md`.

## What to register

| | |
|---|---|
| Slug | `incentive-tool` |
| Version | `1.0.0` |
| Entry file | `index.html` (default) |
| How it runs | Live server: one Docker container that serves the page **and** the API |
| Container port | `8080` (change with the `PORT` variable) |
| Health check | `GET /api/health` returns `200 {"status":"ok"}`, no pass needed |
| Other hostnames the page calls | None. All calls are relative (`./api/...`) to its own server |

Source: https://github.com/Abhay-BITS/Square_Incentive, branch `main`.

## Build and run

From the repository root:

```bash
docker build -t incentive-tool .
docker run -d --name incentive-tool -p 5053:8080 \
  -v incentive-data:/data \
  --env-file incentive.env \
  incentive-tool
```

The root `Dockerfile` builds the React frontend, copies it into the .NET 8 backend's
`wwwroot`, and runs it. Use the root `Dockerfile`, not `backend/Dockerfile`, which is the
old API-only image.

**Keep `/data` on a persistent volume.** It holds the sent-email ledger, which stops the
same person being emailed twice. If `/data` is lost, for example on redeploy without a
volume, that protection resets.

## Environment variables (`incentive.env`)

The secret values are sent separately, not in this file.

| Variable | Required | Value |
|---|---|---|
| `VIBE_PUBLIC_KEY` | Yes | The **Live** key from `USER-IDENTITY.md` on the Live server (the UAT key on UAT). If it's missing, the API refuses every call (503). If it's malformed, the server won't start. |
| `SENDGRID_SMTP_HOST`, `SENDGRID_SMTP_PORT`, `SENDGRID_USERNAME`, `SENDGRID_PASSWORD` | Yes | SendGrid SMTP, for sending statements |
| `SENDGRID_READ_API_KEY` | Yes | SendGrid web API, for bounce and suppression checks |
| `BEATS_API_KEY` | Yes | For "Fetch from Beats" (incentive input data) |
| `ALLOWED_EMPLOYEE_IDS` | Later | Comma-separated **numeric** CRM employee IDs allowed to use the tool. Leave it empty for now; we'll send the IDs. While empty, anyone given menu access can use the tool. |
| `SENT_LEDGER_DIR` | No | Already set to `/data/sent_ledger` in the image |
| `PORT` | No | Default `8080` |
| `VIBE_AUTH_DISABLED` | **Do not set** | Only for our old standalone copy on Render. It turns the pass check off. It has no effect once `VIBE_PUBLIC_KEY` is set. |

## How identity works

- The page sends `Authorization: Bearer <vibe.token()>` on every API call, reading a fresh
  token each time.
- The server verifies it (RS256, audience `vibe-reports`) on every `/api` route except
  `/api/health`. The page and its static files need no pass.
- Calls without a valid pass get `401`. If an employee isn't on the allowlist, they get
  `403`, and the message shows their own employee ID.
- CORS allows `Origin: null`, because the sandboxed iframe has an opaque origin. Without
  it the browser blocks the app's own JS bundle. Access is decided by the pass, not the
  origin.

## What we need from the CRM side

1. **Forward the `Authorization` header** from the page to our server.
2. **Sandbox permissions:**
   - **`allow-downloads`** is essential: the tool's main output is downloaded PDFs, ZIPs and
     Excel files.
   - `allow-popups` is needed for the TCF links in the statement preview.
   - Clipboard write is optional ("Copy plain text"). The app shows a message if it's
     blocked.
3. **Proxy limits:**
   - Upload: Excel up to 20 MB (`POST /api/upload`).
   - PDF ZIP: each request carries 25 employees and the server streams the ZIP back. On a
     slow CPU this takes about 30 seconds per request.
   - Email: one request per employee, 6 in parallel. Each request carries the statement
     PDF and the server sends it through SendGrid.
4. **Outbound network from the container:**
   - SendGrid SMTP on port 587.
   - `https://api.sendgrid.com`.
   - `https://beats.squareyards.com/api/Project/ExportIncentiveEmailInput`.

## Quick check after deploying

- Open `https://beats-v3.squareyards.com/apps/incentive-tool`. The tier picker
  (T0/T1, T2/T3) should load.
- `https://<server>/api/health` should return `200`. Any other `/api/...` opened directly
  in a browser should return `401` "Not allowed".
- F12 → Network: calls to `api/...` should carry `Authorization: Bearer eyJ...`.
