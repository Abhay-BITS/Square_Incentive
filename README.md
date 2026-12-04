# Incentive PDF Tool

A web version of the Incentive PDF Tool: upload an Excel workbook, review the results,
then preview and download a PDF breakdown for every RM.

## Flow

1. **Upload** (`#/t0` or `#/t2`): drop or select an `.xlsx` with `RMs` and `Deals` sheets.
2. **Validation** (`#/t0/validate`): row counts plus any errors or warnings.
3. **Preview** (`#/t0/preview`): search and filter recipients, see each breakdown, download its PDF or
   HTML, or copy the plain text.
4. **Export** (`#/t0/export`): download every PDF as one ZIP, or the raw HTML files.

## PDF generation

PDFs are generated on the server with [QuestPDF](https://www.questpdf.com), which redraws
the template with the same wording and colours. The site calls `POST /api/pdf/single` (one
RM) and `POST /api/pdf/zip` (an array of RMs). Both take the same RM objects the frontend
already holds (RM fields plus the calculation results), so no calculation logic is
duplicated in C#. The renderer is in [backend/Pdf/Renderer.cs](backend/Pdf/Renderer.cs);
fonts (Inter and JetBrains Mono, both SIL OFL) are in `backend/Pdf/fonts`.

Rough numbers on a laptop: 500 RMs takes about 34 seconds and produces a ZIP of about
90 MB (each PDF is roughly 180 KB because it embeds its fonts). The ZIP is streamed from the
server one PDF at a time, so memory stays low (about 190 MB while producing 1,667 PDFs).

Large exports run as many small requests (25 RMs each) instead of one long one, so a slow or
sleeping server never hits a connection timeout. The page shows progress with a time
estimate, retries a failed batch, and collects the PDFs into ZIP files of at most about
450 MB (`..._part1.zip`, `..._part2.zip`, and so on), saving each as soon as it fills.

Speed depends on the server. On a laptop a PDF takes roughly 0.07 seconds. On Render's free
plan (a fraction of one CPU) it took about 1.1 seconds each in a test, so 5,000 RMs would
take well over an hour there. A paid instance with more CPU is the practical fix for that
volume.

## Where the calculation lives

The validation, calculation and HTML template code is in
[frontend/src/lib/engine.js](frontend/src/lib/engine.js), a plain JavaScript file copied
from the original single-file tool. The only edits made to it are replacing em dashes with
hyphens in text that appears in the PDF. The backend's Excel job is to turn the upload into
raw row objects ([backend/Excel/ExcelSheetReader.cs](backend/Excel/ExcelSheetReader.cs)).

## Project structure

```
/frontend    React + TypeScript (Vite)
/backend     ASP.NET Core (.NET 8) Web API: Excel upload and QuestPDF generation
```

## Local development

Backend:
```bash
cd backend
dotnet run --urls http://localhost:5080
```
With `VIBE_PUBLIC_KEY` unset and `ASPNETCORE_ENVIRONMENT=Development` (the default for
`dotnet run`), the CRM pass check is off so the API works without the CRM.

Frontend:
```bash
cd frontend
npm install
npm run dev
```
The app calls `./api/...`; the Vite dev server forwards `/api` to `http://localhost:5080`
(`vite.config.ts`). `VITE_API_BASE_URL` can point a dev build somewhere else; production
builds ignore it.

## Path note for .NET

If the repository path contains a `|` character, MSBuild fails to resolve project
outputs. Clone or copy the repo to a path without special characters before building the
backend. The frontend is not affected.

## Deploying (inside the Beats CRM)

The CRM embeds the app in a sandboxed iframe at
`https://beats-v3.squareyards.com/vibe/<slug>/v<version>/` and forwards requests to our
server with that prefix stripped. So the app runs as **one server** that serves both the
page and the API:

- The frontend is built with relative paths (`base: './'`) and hash routing, and calls
  `./api/...` on its own server. Fonts are bundled; nothing is loaded from other hosts.
- The backend serves the built frontend from `wwwroot` and checks the CRM's signed pass
  (`Authorization: Bearer <vibe.token()>`) on every `/api` call except `/api/health`
  ([backend/Services/VibeAuth.cs](backend/Services/VibeAuth.cs)). See `USER-IDENTITY.md`.
- CORS always allows origin `null`, because the sandboxed iframe has an opaque origin.
  Access is decided by the pass, not the origin.
- Browser `confirm()` dialogs are replaced with an in-page dialog, since the sandbox may
  block them.

Build and run with the root `Dockerfile`:
```bash
docker build -t incentive-tool .
docker run -p 5053:8080 -v incentive-data:/data --env-file backend/.env.production incentive-tool
```

Without Docker: `cd frontend && npm ci && npm run build`, copy `frontend/dist/*` into
`backend/wwwroot/`, then `dotnet publish -c Release` and run the output.

Environment variables:

| Variable | Needed | Notes |
|---|---|---|
| `VIBE_PUBLIC_KEY` | Yes | Live or UAT key from `USER-IDENTITY.md`. Missing in Production means every API call is refused. |
| `ALLOWED_EMPLOYEE_IDS` | Recommended | Comma-separated **numeric** CRM employee IDs (the Beats "Employee ID", e.g. `12345`), not employee codes like `SQY00000`. Unset means anyone the CRM lets open it. Someone not on the list sees their own ID in the error, so it can be added. |
| `SENT_LEDGER_DIR` | Set by Dockerfile | `/data/sent_ledger`. Keep `/data` on a persistent volume or the double-send protection resets on every deploy. |
| `SENDGRID_*`, `BEATS_API_KEY`, `SENDGRID_READ_API_KEY` | Yes | As in `backend/.env`. Never bake them into the image. |
| `PORT` | No | Port inside the container, default 8080. |

### Standalone copy (Vercel + Render)

The same code still runs as the old standalone copy until the CRM version is live:

- **Frontend (Vercel):** when the page is served from a `*.vercel.app` address it calls the
  Render backend (`VITE_API_BASE_URL` if set, else `https://square-incentive.onrender.com`).
  Every other address, the CRM included, calls its own server.
- **Backend (Render):** set `VIBE_AUTH_DISABLED=true`. There is no CRM there to sign passes,
  so without it every API call gets a 503. Deploy Render before Vercel, because the new
  page uses endpoints the old backend doesn't have.

`VIBE_AUTH_DISABLED` leaves the API open to anyone, as the Render copy always was. Never set
it on the CRM server; it is ignored there anyway once `VIBE_PUBLIC_KEY` is set.

## Licensing note

QuestPDF is used under its Community license, which is free for open-source projects and
small organisations. Check the current terms at https://www.questpdf.com/license/ if the
tool is used commercially.
