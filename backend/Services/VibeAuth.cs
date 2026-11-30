using System.Security.Cryptography;
using Microsoft.IdentityModel.JsonWebTokens;
using Microsoft.IdentityModel.Tokens;

namespace IncentiveTool.Api.Services;

/// <summary>The employee the Beats CRM signed the pass for.</summary>
public sealed record VibeUser(long EmployeeId, string? DeptId, string? Name);

/// <summary>
/// Checks the signed pass (JWT) that the Beats CRM gives the page through vibe.token().
/// The page sends it as "Authorization: Bearer ..." on every call to /api. Without a
/// valid pass the call is refused, so the API cannot be used from outside the CRM.
///
/// Environment variables:
///   VIBE_PUBLIC_KEY       The CRM's public key (Live or UAT, see USER-IDENTITY.md).
///                         Required in Production. If it is missing, every API call is
///                         refused rather than left open. In Development it may be left
///                         empty to run without the CRM.
///   ALLOWED_EMPLOYEE_IDS  Optional, comma separated, e.g. "739,1024". When set, only
///                         these employees may use the API, even if the CRM shows the
///                         report to others.
///   VIBE_AUTH_DISABLED    "true" turns the pass check off when VIBE_PUBLIC_KEY is not
///                         set. Only for the old standalone copy (Vercel page + Render
///                         API), which has no CRM to sign passes. Never set it on the
///                         CRM server. If VIBE_PUBLIC_KEY is set, this is ignored.
///
/// /api/health stays open so uptime checks work.
/// </summary>
public static class VibeAuth
{
    private const string Audience = "vibe-reports";
    public const string ItemKey = "VibeUser";

    public static VibeUser? GetVibeUser(this HttpContext ctx) =>
        ctx.Items.TryGetValue(ItemKey, out var u) ? u as VibeUser : null;

    public static void UseVibeAuth(this WebApplication app)
    {
        var log = app.Logger;
        var rawKey = Environment.GetEnvironmentVariable("VIBE_PUBLIC_KEY");
        var authDisabled = string.Equals(
            Environment.GetEnvironmentVariable("VIBE_AUTH_DISABLED")?.Trim(), "true", StringComparison.OrdinalIgnoreCase);
        // Allowlist. If it is set but nothing in it is a valid numeric employee ID (for
        // example someone entered employee codes like "SQY39200"), refuse everyone rather
        // than silently treating it as "no limit".
        var allowRaw = (Environment.GetEnvironmentVariable("ALLOWED_EMPLOYEE_IDS") ?? "")
            .Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        var allowed = new HashSet<long>();
        foreach (var s in allowRaw)
        {
            if (long.TryParse(s, out var id)) allowed.Add(id);
            else log.LogError("ALLOWED_EMPLOYEE_IDS: '{Value}' is not a numeric employee ID and is ignored", s);
        }
        var allowlistBroken = allowRaw.Length > 0 && allowed.Count == 0;
        if (allowlistBroken)
            log.LogError("ALLOWED_EMPLOYEE_IDS is set but has no valid IDs: every /api call will be refused.");

        TokenValidationParameters? parameters = null;
        if (!string.IsNullOrWhiteSpace(rawKey))
        {
            var rsa = RSA.Create();
            try
            {
                rsa.ImportSubjectPublicKeyInfo(Convert.FromBase64String(CleanKey(rawKey)), out _);
            }
            catch (Exception ex) when (ex is FormatException or CryptographicException)
            {
                throw new InvalidOperationException(
                    "VIBE_PUBLIC_KEY is not a valid public key. Copy it exactly from USER-IDENTITY.md (Live or UAT).", ex);
            }
            parameters = new TokenValidationParameters
            {
                IssuerSigningKey = new RsaSecurityKey(rsa),
                ValidateIssuerSigningKey = true,
                ValidAlgorithms = new[] { SecurityAlgorithms.RsaSha256 },
                ValidateAudience = true,
                ValidAudience = Audience,
                ValidateIssuer = false,
                ValidateLifetime = true,
                RequireExpirationTime = true,
                ClockSkew = TimeSpan.FromSeconds(60),
            };
            log.LogInformation("CRM pass check is ON{Allow}",
                allowed.Count > 0 ? $" (limited to {allowed.Count} employee IDs)" : "");
        }
        else if (app.Environment.IsDevelopment())
        {
            log.LogWarning("VIBE_PUBLIC_KEY is not set: CRM pass check is OFF (Development only).");
        }
        else if (authDisabled)
        {
            log.LogWarning("VIBE_AUTH_DISABLED=true: CRM pass check is OFF. The API is open to anyone (standalone copy only).");
        }
        else
        {
            log.LogError("VIBE_PUBLIC_KEY is not set: every /api call will be refused until it is.");
        }

        var handler = new JsonWebTokenHandler();
        var devOpen = parameters is null && (app.Environment.IsDevelopment() || authDisabled);

        app.Use(async (ctx, next) =>
        {
            var path = ctx.Request.Path;
            var isApi = path.StartsWithSegments("/api");
            var isOpen = path.StartsWithSegments("/api/health") || HttpMethods.IsOptions(ctx.Request.Method);
            if (!isApi || isOpen || devOpen)
            {
                await next();
                return;
            }

            if (parameters is null)
            {
                ctx.Response.StatusCode = StatusCodes.Status503ServiceUnavailable;
                await ctx.Response.WriteAsJsonAsync(new { success = false, error = "Server is not set up: VIBE_PUBLIC_KEY is missing." });
                return;
            }

            var header = ctx.Request.Headers.Authorization.ToString();
            var token = header.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase) ? header[7..].Trim() : "";
            VibeUser? user = null;
            if (token.Length > 0)
            {
                var result = await handler.ValidateTokenAsync(token, parameters);
                // "sub" may arrive as a string ("739") or a number (739); TryGetClaim
                // returns the text either way, whereas jwt.Subject expects a string.
                if (result.IsValid && result.SecurityToken is JsonWebToken jwt
                    && long.TryParse(jwt.TryGetClaim("sub", out var sub) ? sub.Value : jwt.Subject, out var empId))
                {
                    user = new VibeUser(
                        empId,
                        jwt.TryGetClaim("deptId", out var d) ? d.Value : null,
                        jwt.TryGetClaim("name", out var n) ? n.Value : null);
                }
            }

            if (user is null)
            {
                ctx.Response.StatusCode = StatusCodes.Status401Unauthorized;
                await ctx.Response.WriteAsJsonAsync(new { success = false, error = "Not allowed. Please open this tool from the Beats CRM." });
                return;
            }

            if (allowlistBroken || (allowed.Count > 0 && !allowed.Contains(user.EmployeeId)))
            {
                log.LogWarning("Refused {Method} {Path} for employee {Emp} (not in ALLOWED_EMPLOYEE_IDS)",
                    ctx.Request.Method, path, user.EmployeeId);
                ctx.Response.StatusCode = StatusCodes.Status403Forbidden;
                // Show the person their own numeric CRM employee ID, so it can be added to
                // ALLOWED_EMPLOYEE_IDS (the CRM pass carries this ID, not the SQY code).
                await ctx.Response.WriteAsJsonAsync(new
                {
                    success = false,
                    error = $"You don't have access to this tool. Your CRM employee ID is {user.EmployeeId}; ask the incentive team to add it.",
                    employeeId = user.EmployeeId,
                });
                return;
            }

            ctx.Items[ItemKey] = user;
            if (!HttpMethods.IsGet(ctx.Request.Method))
                log.LogInformation("{Method} {Path} by employee {Emp}", ctx.Request.Method, path, user.EmployeeId);
            await next();
        });
    }

    // Accepts the bare base64 key from USER-IDENTITY.md, or a full PEM block.
    private static string CleanKey(string key) =>
        new string(key
            .Replace("-----BEGIN PUBLIC KEY-----", "")
            .Replace("-----END PUBLIC KEY-----", "")
            .Replace("\\n", "")
            .Where(c => !char.IsWhiteSpace(c))
            .ToArray());
}
