using IncentiveTool.Api.Excel;
using IncentiveTool.Api.Services;
using QuestPDF.Drawing;
using QuestPDF.Infrastructure;

// Load .env file if present (for local development)
var envFile = Path.Combine(AppContext.BaseDirectory, "..", "..", "..", ".env");
if (File.Exists(envFile))
{
    foreach (var line in File.ReadAllLines(envFile))
    {
        var trimmed = line.Trim();
        if (string.IsNullOrEmpty(trimmed) || trimmed.StartsWith('#')) continue;
        var idx = trimmed.IndexOf('=');
        if (idx <= 0) continue;
        var key = trimmed[..idx].Trim();
        var val = trimmed[(idx + 1)..].Trim();
        Environment.SetEnvironmentVariable(key, val);
    }
}

// QuestPDF Community license (free for open-source projects). Review the terms at
// https://www.questpdf.com/license/ before any commercial use.
QuestPDF.Settings.License = LicenseType.Community;
foreach (var font in Directory.GetFiles(Path.Combine(AppContext.BaseDirectory, "Pdf", "fonts"), "*.ttf"))
{
    using var stream = File.OpenRead(font);
    FontManager.RegisterFont(stream);
}

var builder = WebApplication.CreateBuilder(args);

builder.Services.AddControllers().AddJsonOptions(o =>
{
    // Keep raw Excel header casing as property keys ("Employee Code", "TCF ID", ...)
    // rather than camelCasing them, since the frontend's ported JS reads rows by
    // those exact original header names (see pick() in engine.js).
    o.JsonSerializerOptions.PropertyNamingPolicy = null;
});
builder.Services.AddSingleton<ExcelSheetReader>();
builder.Services.AddSingleton<PdfCache>();
builder.Services.AddSingleton<SentLedger>();
builder.Services.AddHttpClient();
builder.Services.AddSingleton<SendGridApiClient>();

// CORS origin(s) for the deployed frontend, comma-separated. Defaults to the local
// Vite dev server so `dotnet run` works out of the box in development.
//
// "null" is always allowed: inside the Beats CRM the page runs in a sandboxed iframe
// with an opaque origin, so the browser sends "Origin: null" even when loading our own
// JS bundle and calling ./api on our own server. Without it the page stays blank.
// This is safe because access is decided by the signed CRM pass in the Authorization
// header (see VibeAuth), never by cookies or by the origin.
var corsOrigins = (Environment.GetEnvironmentVariable("CORS_ORIGINS") ?? "http://localhost:5173,https://squareincentive.vercel.app")
    .Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
    .Append("null")
    .Distinct()
    .ToArray();
builder.Services.AddCors(options =>
{
    options.AddPolicy("Frontend", policy =>
        policy.WithOrigins(corsOrigins).AllowAnyHeader().AllowAnyMethod());
});

var app = builder.Build();

app.UseCors("Frontend");

// The built frontend (frontend/dist) is served from wwwroot by this same server, so in
// the Beats CRM the page and the API share one origin and the page can call ./api/...
// index.html is never cached so a new deploy shows up at once; the hashed files in
// assets/ never change, so they can be cached for a long time.
app.UseDefaultFiles();
app.UseStaticFiles(new StaticFileOptions
{
    OnPrepareResponse = ctx =>
    {
        var headers = ctx.Context.Response.Headers;
        headers.CacheControl = ctx.File.Name.Equals("index.html", StringComparison.OrdinalIgnoreCase)
            ? "no-cache"
            : ctx.Context.Request.Path.StartsWithSegments("/assets") ? "public, max-age=31536000, immutable" : "public, max-age=3600";
    },
});

// Every /api call (except /api/health) must carry a valid Beats CRM pass.
app.UseVibeAuth();

app.MapControllers();

app.Run();
