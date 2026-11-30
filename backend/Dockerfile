# Legacy API-only image (Render). For the Beats CRM use the Dockerfile in the repo root,
# which also serves the web page. Note: in Production the API now refuses every call
# unless VIBE_PUBLIC_KEY is set (see Services/VibeAuth.cs).
FROM mcr.microsoft.com/dotnet/sdk:8.0 AS build
WORKDIR /src
COPY IncentiveTool.Api.csproj .
RUN dotnet restore
COPY . .
RUN dotnet publish -c Release -o /app

FROM mcr.microsoft.com/dotnet/aspnet:8.0
# QuestPDF's native renderer needs fontconfig on Linux.
RUN apt-get update && apt-get install -y --no-install-recommends libfontconfig1 \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /app .
ENV ASPNETCORE_ENVIRONMENT=Production
# Render (and most hosts) provide the port in $PORT.
ENTRYPOINT ["sh", "-c", "ASPNETCORE_URLS=http://0.0.0.0:${PORT:-8080} exec dotnet IncentiveTool.Api.dll"]
