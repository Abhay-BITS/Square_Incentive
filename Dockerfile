# Production image for the Beats CRM: one server that serves both the web page and the
# API, so the page can call ./api/... on its own origin.
#
#   docker build -t incentive-tool .
#   docker run -p 5053:8080 -v incentive-data:/data --env-file backend/.env.production incentive-tool
#
# Required environment variables at run time (never baked into the image):
#   VIBE_PUBLIC_KEY        Beats CRM public key (Live or UAT, see USER-IDENTITY.md)
#   SENDGRID_*, BEATS_API_KEY, SENDGRID_READ_API_KEY   as in backend/.env
# Optional:
#   ALLOWED_EMPLOYEE_IDS   comma-separated employee IDs allowed to use the tool
#   PORT                   port to listen on inside the container (default 8080)

# 1) Build the frontend
FROM node:20-alpine AS web
WORKDIR /web
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci
COPY frontend/ ./
RUN npm run build

# 2) Build the backend, with the frontend copied into wwwroot
FROM mcr.microsoft.com/dotnet/sdk:8.0 AS api
WORKDIR /src
COPY backend/IncentiveTool.Api.csproj .
RUN dotnet restore
COPY backend/ ./
COPY --from=web /web/dist ./wwwroot
RUN dotnet publish -c Release -o /app

# 3) Run
FROM mcr.microsoft.com/dotnet/aspnet:8.0
# QuestPDF's native renderer needs fontconfig on Linux.
RUN apt-get update && apt-get install -y --no-install-recommends libfontconfig1 \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=api /app .
ENV ASPNETCORE_ENVIRONMENT=Production
# The sent-email ledger (protection against emailing someone twice) must survive
# redeploys. Mount a persistent volume here, e.g. -v incentive-data:/data
ENV SENT_LEDGER_DIR=/data/sent_ledger
VOLUME /data
EXPOSE 8080
ENTRYPOINT ["sh", "-c", "ASPNETCORE_URLS=http://0.0.0.0:${PORT:-8080} exec dotnet IncentiveTool.Api.dll"]
