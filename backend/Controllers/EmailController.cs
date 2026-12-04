using System.Text.Json;
using IncentiveTool.Api.Pdf;
using IncentiveTool.Api.Services;
using MailKit.Net.Smtp;
using MailKit.Security;
using Microsoft.AspNetCore.Mvc;
using MimeKit;

namespace IncentiveTool.Api.Controllers;

[ApiController]
[Route("api/email")]
public class EmailController : ControllerBase
{
    private readonly ILogger<EmailController> _logger;
    private readonly PdfCache _pdfCache;
    private readonly SentLedger _ledger;
    private readonly SendGridApiClient _sgApi;

    public EmailController(ILogger<EmailController> logger, PdfCache pdfCache, SentLedger ledger, SendGridApiClient sgApi)
    {
        _logger = logger;
        _pdfCache = pdfCache;
        _ledger = ledger;
        _sgApi = sgApi;
    }

    public record SendRequest(
        JsonElement Rm,
        string RecipientEmail,
        string RecipientName,
        string Subject,
        string Body,
        string[] CcEmails,
        string? SmtpUser = null,
        string? SmtpPass = null,
        string? Tier = null,
        string? FromEmail = null,
        string? FromName = null,
        string? PreRenderedHtml = null,
        string? AttachmentFileName = null,
        string? DdShort = null
    );

    private static (string host, int port, string user, string pass, string fromEmail, string fromName, bool ok) GetSendGridConfig()
    {
        var host = Environment.GetEnvironmentVariable("SENDGRID_SMTP_HOST") ?? "";
        var portStr = Environment.GetEnvironmentVariable("SENDGRID_SMTP_PORT") ?? "587";
        var user = Environment.GetEnvironmentVariable("SENDGRID_USERNAME") ?? "";
        var pass = Environment.GetEnvironmentVariable("SENDGRID_PASSWORD") ?? "";
        var fromEmail = Environment.GetEnvironmentVariable("SENDGRID_FROM_EMAIL") ?? "incentive@Squareyards.com";
        var fromName = Environment.GetEnvironmentVariable("SENDGRID_FROM_NAME") ?? "Incentive Team";
        var ok = !string.IsNullOrWhiteSpace(host) && !string.IsNullOrWhiteSpace(user) && !string.IsNullOrWhiteSpace(pass);
        return (host, int.TryParse(portStr, out var p) ? p : 587, user, pass, fromEmail, fromName, ok);
    }

    private static MimeMessage BuildMessage(string fromEmail, string fromName, string toEmail, string toName,
        string subject, string body, string fileName, byte[] attachmentBytes, ContentType attachmentType, string[]? ccEmails = null)
    {
        var message = new MimeMessage();
        message.From.Add(new MailboxAddress(fromName, fromEmail));
        message.To.Add(new MailboxAddress(toName, toEmail));

        if (ccEmails is { Length: > 0 })
        {
            // Defensive: CC cells in the source data may contain multiple addresses
            // separated by comma/semicolon, display-name wrappers, trailing junk, or
            // outright invalid strings. A single bad CC used to abort the whole email
            // via MailboxAddress.Parse. Split on common separators and TryParse each,
            // silently skipping ones MimeKit cannot parse. Dedupe by normalized address
            // to avoid sending the same manager two CC copies.
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var raw in ccEmails)
            {
                if (string.IsNullOrWhiteSpace(raw)) continue;
                foreach (var part in raw.Split(new[] { ',', ';' }, StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
                {
                    if (!part.Contains('@')) continue;
                    if (!MailboxAddress.TryParse(part, out var addr)) continue;
                    if (!seen.Add(addr.Address)) continue;
                    message.Cc.Add(addr);
                }
            }
        }

        message.Subject = subject;
        // Ship both plain-text and HTML parts. SendGrid injects its 1x1 open-tracking
        // pixel into the HTML part only; a TextBody-only message tracks zero opens.
        var bodyBuilder = new BodyBuilder
        {
            TextBody = body,
            HtmlBody = BuildHtmlBody(body),
        };
        bodyBuilder.Attachments.Add(fileName, attachmentBytes, attachmentType);
        message.Body = bodyBuilder.ToMessageBody();

        // Force per-message tracking settings via SendGrid's X-SMTPAPI header so we
        // do not depend on the account-level dashboard defaults (which this API key
        // cannot read to verify). Open tracking ON (pixel lets us measure reach),
        // click tracking OFF (we do not want recipient links rewritten through a
        // SendGrid redirect host).
        message.Headers.Add("X-SMTPAPI", "{\"filters\":{\"opentrack\":{\"settings\":{\"enable\":1}},\"clicktrack\":{\"settings\":{\"enable\":0,\"enable_text\":0}}}}");
        return message;
    }

    private static string BuildHtmlBody(string plain)
    {
        // Minimal HTML wrapper around the same text. Preserves paragraph breaks and
        // escapes HTML-significant characters. Carries a tracking-pixel-friendly
        // content-type so SendGrid's open tracking can inject its pixel.
        var escaped = System.Net.WebUtility.HtmlEncode(plain ?? string.Empty);
        var paragraphs = escaped
            .Replace("\r\n", "\n")
            .Split("\n\n", StringSplitOptions.None)
            .Select(p => "<p style=\"margin:0 0 12px 0;\">" + p.Replace("\n", "<br>") + "</p>");
        var inner = string.Join("", paragraphs);
        return "<!doctype html><html><body style=\"font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#1F2A44;line-height:1.55;\">"
             + inner
             + "</body></html>";
    }

    // NOTE: MimeKit.ContentType is NOT thread-safe  -  AttachmentCollection.Add mutates the
    // ContentType's internal header list when attaching it to a MIME part. Sharing a single
    // ContentType across concurrent BuildMessage calls causes HeaderList race conditions
    // ("Index was out of range", "Unexpected token at offset X"). Construct a fresh instance
    // every call.
    private (byte[] bytes, string fileName, ContentType type) BuildAttachment(
        JsonElement rm, string? tier, string? preRenderedHtml, string? attachmentFileName)
    {
        // Promo / client-side path: use pre-rendered HTML as the attachment.
        if (!string.IsNullOrWhiteSpace(preRenderedHtml))
        {
            var htmlBytes = System.Text.Encoding.UTF8.GetBytes(preRenderedHtml);
            var fallbackName = tier == "t2t3"
                ? RendererT2T3.FileName(rm).Replace(".pdf", ".html", StringComparison.OrdinalIgnoreCase)
                : Renderer.FileName(rm).Replace(".pdf", ".html", StringComparison.OrdinalIgnoreCase);
            var name = !string.IsNullOrWhiteSpace(attachmentFileName) ? attachmentFileName! : fallbackName;
            return (htmlBytes, name, new ContentType("text", "html") { Charset = "utf-8" });
        }

        // Standard path: server-rendered PDF. Reuse any identical PDF rendered in the last
        // 15 min (same RM payload hash)  -  the bulk-ZIP export warms this for the whole
        // cohort, so email send no longer re-runs QuestPDF per recipient.
        var t2t3 = tier == "t2t3";
        var cacheKey = PdfCache.KeyFor(rm, t2t3 ? "t2t3" : "t0t1");
        if (!_pdfCache.TryGet(cacheKey, out var pdfBytes))
        {
            pdfBytes = t2t3 ? RendererT2T3.Render(rm) : Renderer.Render(rm);
            _pdfCache.Set(cacheKey, pdfBytes);
        }
        var fileName = t2t3 ? RendererT2T3.FileName(rm) : Renderer.FileName(rm);
        return (pdfBytes, fileName, new ContentType("application", "pdf"));
    }

    // SMTP retry policy for SendGrid: transient 4xx (service unavailable, greylist,
    // connection resets) get a short jittered backoff; one retry for 5xx; non-retryable
    // permanent errors propagate immediately. Prevents a 0.5% blip from becoming ~15
    // avoidable failures on a 2,900-email run, and avoids silently re-routing them to
    // the DKIM-breaking Gmail fallback.
    private async Task SendViaSendGrid(MimeMessage message, string host, int port, string user, string pass, CancellationToken ct)
    {
        const int maxRetries = 3;
        var rng = Random.Shared;
        for (int attempt = 0; attempt <= maxRetries; attempt++)
        {
            try
            {
                using var client = new SmtpClient();
                await client.ConnectAsync(host, port, SecureSocketOptions.StartTls, ct);
                await client.AuthenticateAsync(user, pass, ct);
                await client.SendAsync(message, ct);
                await client.DisconnectAsync(true, ct);
                return;
            }
            catch (OperationCanceledException) { throw; }
            catch (AuthenticationException) { throw; }               // bad creds  -  never retry
            catch (SmtpCommandException ex) when (!IsTransientSmtp(ex)) { throw; }  // permanent 5xx
            catch (Exception ex) when (attempt >= maxRetries)
            {
                _logger.LogWarning(ex, "SendGrid SMTP failed after {Attempts} attempts", maxRetries + 1);
                throw;
            }
            catch (Exception ex)
            {
                var backoffMs = (int)(Math.Pow(2, attempt) * 500 + rng.Next(0, 250));
                _logger.LogWarning(ex, "SendGrid SMTP transient failure attempt {Attempt}, backing off {Ms}ms", attempt + 1, backoffMs);
                await Task.Delay(backoffMs, ct);
            }
        }
    }

    private static bool IsTransientSmtp(SmtpCommandException ex)
    {
        // 4xx responses + a few specific 5xx that are commonly transient on SendGrid.
        var code = (int)ex.StatusCode;
        if (code >= 400 && code < 500) return true;
        if (code == 421 || code == 450 || code == 451 || code == 452) return true;
        return false;
    }

    private static async Task SendViaSmtp(MimeMessage message, string smtpUser, string smtpPass, CancellationToken ct)
    {
        // The envelope sender on Gmail's SMTP must match the authenticated user  -  otherwise
        // DKIM/SPF alignment for the original From: domain fails and the message lands in spam
        // without any client-side signal. Rewrite From: to the Gmail account so what we tell
        // the user (and what DMARC checks) is consistent.
        message.From.Clear();
        message.From.Add(new MailboxAddress(smtpUser, smtpUser));

        using var client = new SmtpClient();
        await client.ConnectAsync("smtp.gmail.com", 587, SecureSocketOptions.StartTls, ct);
        await client.AuthenticateAsync(smtpUser, smtpPass, ct);
        await client.SendAsync(message, ct);
        await client.DisconnectAsync(true, ct);
    }

    [HttpPost("send")]
    [RequestSizeLimit(20_000_000)]
    public async Task<IActionResult> Send([FromBody] SendRequest req, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(req.RecipientEmail))
            return BadRequest(new { error = "RecipientEmail is required." });

        var sg = GetSendGridConfig();
        var hasSmtp = !string.IsNullOrWhiteSpace(req.SmtpUser) && !string.IsNullOrWhiteSpace(req.SmtpPass);

        if (!sg.ok && !hasSmtp)
            return BadRequest(new { error = "No email credentials available. Configure SendGrid or provide SMTP credentials." });

        byte[] attachmentBytes;
        string fileName;
        ContentType attachmentType;
        try
        {
            (attachmentBytes, fileName, attachmentType) = BuildAttachment(
                req.Rm, req.Tier, req.PreRenderedHtml, req.AttachmentFileName);
        }
        catch (Exception ex) when (ex is KeyNotFoundException or InvalidOperationException or JsonException)
        {
            _logger.LogWarning(ex, "Invalid RM payload for email attachment");
            return BadRequest(new { error = "Invalid RM payload: " + ex.Message });
        }

        var fromEmail = !string.IsNullOrWhiteSpace(req.FromEmail) ? req.FromEmail : sg.fromEmail;
        var fromName = !string.IsNullOrWhiteSpace(req.FromName) ? req.FromName : sg.fromName;

        // Try SendGrid first
        if (sg.ok)
        {
            try
            {
                var message = BuildMessage(fromEmail, fromName, req.RecipientEmail, req.RecipientName,
                    req.Subject, req.Body, fileName, attachmentBytes, attachmentType, req.CcEmails);
                await SendViaSendGrid(message, sg.host, sg.port, sg.user, sg.pass, ct);

                var empCode = req.Rm.TryGetProperty("empCode", out var ec) ? ec.GetString() ?? "?" : "?";
                _logger.LogInformation("Email sent via SendGrid to {Recipient} ({EmpCode})", req.RecipientEmail, empCode);
                WriteLedgerSafely(req.DdShort, new SentLedger.Entry(empCode, req.RecipientEmail, "sendgrid", DateTime.UtcNow));
                return Ok(new { success = true, via = "sendgrid" });
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "SendGrid failed for {Recipient}, trying SMTP fallback", req.RecipientEmail);
            }
        }

        // Fallback to user-provided SMTP
        if (hasSmtp)
        {
            try
            {
                var message = BuildMessage(fromEmail, fromName, req.RecipientEmail, req.RecipientName,
                    req.Subject, req.Body, fileName, attachmentBytes, attachmentType, req.CcEmails);
                await SendViaSmtp(message, req.SmtpUser!, req.SmtpPass!, ct);

                var empCode = req.Rm.TryGetProperty("empCode", out var ec) ? ec.GetString() ?? "?" : "?";
                _logger.LogInformation("Email sent via SMTP fallback to {Recipient} ({EmpCode})", req.RecipientEmail, empCode);
                WriteLedgerSafely(req.DdShort, new SentLedger.Entry(empCode, req.RecipientEmail, "smtp", DateTime.UtcNow));
                return Ok(new { success = true, via = "smtp" });
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "SMTP fallback also failed for {Recipient}", req.RecipientEmail);
                return StatusCode(502, new { error = "Both SendGrid and SMTP failed: " + ex.Message });
            }
        }

        return StatusCode(502, new { error = "SendGrid failed and no SMTP fallback credentials provided." });
    }

    [HttpPost("test")]
    public async Task<IActionResult> TestConnection([FromBody] SmtpTestRequest req, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(req.SmtpUser) || string.IsNullOrWhiteSpace(req.SmtpPass))
            return BadRequest(new { error = "SMTP credentials are required." });

        try
        {
            using var client = new SmtpClient();
            await client.ConnectAsync("smtp.gmail.com", 587, SecureSocketOptions.StartTls, ct);
            await client.AuthenticateAsync(req.SmtpUser, req.SmtpPass, ct);
            await client.DisconnectAsync(true, ct);
            return Ok(new { success = true, message = "SMTP connection successful." });
        }
        catch (Exception ex)
        {
            return StatusCode(502, new { error = "SMTP connection failed: " + ex.Message });
        }
    }

    public record SmtpTestRequest(string SmtpUser, string SmtpPass);

    public record TestEmailRequest(
        JsonElement Rm,
        string TestEmail,
        string Subject,
        string Body,
        string? Tier = null,
        string? SmtpUser = null,
        string? SmtpPass = null,
        string? FromEmail = null,
        string? FromName = null,
        string? PreRenderedHtml = null,
        string? AttachmentFileName = null,
        string[]? CcEmails = null
    );

    [HttpPost("test-send")]
    [RequestSizeLimit(20_000_000)]
    public async Task<IActionResult> TestSend([FromBody] TestEmailRequest req, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(req.TestEmail))
            return BadRequest(new { error = "TestEmail is required." });

        var sg = GetSendGridConfig();
        var hasSmtp = !string.IsNullOrWhiteSpace(req.SmtpUser) && !string.IsNullOrWhiteSpace(req.SmtpPass);

        if (!sg.ok && !hasSmtp)
            return BadRequest(new { error = "No email credentials available." });

        byte[] attachmentBytes;
        string fileName;
        ContentType attachmentType;
        try
        {
            (attachmentBytes, fileName, attachmentType) = BuildAttachment(
                req.Rm, req.Tier, req.PreRenderedHtml, req.AttachmentFileName);
        }
        catch (Exception ex) when (ex is KeyNotFoundException or InvalidOperationException or JsonException)
        {
            return BadRequest(new { error = "Invalid RM payload: " + ex.Message });
        }

        var fromEmail = !string.IsNullOrWhiteSpace(req.FromEmail) ? req.FromEmail : sg.fromEmail;
        var fromName = !string.IsNullOrWhiteSpace(req.FromName) ? req.FromName : sg.fromName;

        if (sg.ok)
        {
            try
            {
                var message = BuildMessage(fromEmail, fromName, req.TestEmail, "Test Recipient",
                    "[TEST] " + req.Subject, "[TEST EMAIL]\n\n" + req.Body, fileName, attachmentBytes, attachmentType, req.CcEmails);
                await SendViaSendGrid(message, sg.host, sg.port, sg.user, sg.pass, ct);

                _logger.LogInformation("Test email sent via SendGrid to {TestEmail}", req.TestEmail);
                return Ok(new { success = true, via = "sendgrid" });
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "SendGrid test-send failed, trying SMTP fallback");
            }
        }

        if (hasSmtp)
        {
            try
            {
                var message = BuildMessage(fromEmail, fromName, req.TestEmail, "Test Recipient",
                    "[TEST] " + req.Subject, "[TEST EMAIL]\n\n" + req.Body, fileName, attachmentBytes, attachmentType, req.CcEmails);
                await SendViaSmtp(message, req.SmtpUser!, req.SmtpPass!, ct);

                _logger.LogInformation("Test email sent via SMTP to {TestEmail}", req.TestEmail);
                return Ok(new { success = true, via = "smtp" });
            }
            catch (Exception ex)
            {
                return StatusCode(502, new { error = "Test send failed: " + ex.Message });
            }
        }

        return StatusCode(502, new { error = "SendGrid failed and no SMTP fallback provided." });
    }

    private void WriteLedgerSafely(string? ddShort, SentLedger.Entry entry)
    {
        if (string.IsNullOrWhiteSpace(ddShort)) return;
        try { _ledger.Append(ddShort, entry); }
        catch (Exception ex) { _logger.LogWarning(ex, "SentLedger append failed for {EmpCode}", entry.EmpCode); }
    }

    // ────────────────────────────────────────────────────────────────────────────
    // Sent ledger  -  frontend seeds its "already sent" set from this on page load,
    // so cross-browser / incognito / cleared-cookies sessions can't duplicate.
    // ────────────────────────────────────────────────────────────────────────────

    public record LedgerEntryDto(string EmpCode, string Email, string Via, DateTime SentAtUtc);

    public record LedgerRemoveRequest(string[] EmpCodes);

    [HttpPost("ledger/{ddShort}/remove")]
    [RequestSizeLimit(2_000_000)]
    public IActionResult RemoveFromLedger(string ddShort, [FromBody] LedgerRemoveRequest req)
    {
        var removed = _ledger.Remove(ddShort, req?.EmpCodes ?? Array.Empty<string>());
        var remaining = _ledger.Read(ddShort).Count;
        return Ok(new { ddShort, removed, remaining });
    }

    [HttpGet("ledger/{ddShort}")]
    public IActionResult GetLedger(string ddShort)
    {
        // The controller's JSON policy keeps property casing as-is, which would turn
        // the record's PascalCase fields into PascalCase JSON. The frontend expects
        // camelCase (`empCode`, `email`, `via`, `sentAtUtc`), so project to an
        // anonymous object with the exact casing the client reads.
        var entries = _ledger.Read(ddShort);
        return Ok(new
        {
            ddShort,
            count = entries.Count,
            entries = entries.Select(e => new { empCode = e.EmpCode, email = e.Email, via = e.Via, sentAtUtc = e.SentAtUtc }).ToList(),
        });
    }

    // ────────────────────────────────────────────────────────────────────────────
    // Pre-flight suppression check  -  surfaces which recipients SendGrid will drop
    // BEFORE the user clicks Send. This is the full-fat fix for the "1,290 silent
    // drops" bug from the last cycle.
    // ────────────────────────────────────────────────────────────────────────────

    public record PreflightRequest(string[] Emails);

    public record PreflightEntry(string Email, string Kind, string? Reason);

    [HttpPost("preflight")]
    [RequestSizeLimit(2_000_000)]
    public async Task<IActionResult> Preflight([FromBody] PreflightRequest req, CancellationToken ct)
    {
        if (!_sgApi.IsConfigured)
            return Ok(new { configured = false, blocked = Array.Empty<PreflightEntry>(), note = "SendGrid API key not configured on server." });

        // Pull all four suppression lists in parallel. Each call paginates internally
        // (up to 20 pages x 500 rows = 10,000 per kind). Returns a structured result
        // so we can distinguish "no suppressions" from "no permission to read them".
        var kinds = new[] { "bounces", "blocks", "invalid_emails", "spam_reports" };
        var tasks = kinds.Select(k => _sgApi.GetSuppressionsAsync(k, ct)).ToArray();
        await Task.WhenAll(tasks);

        var inputSet = new HashSet<string>(
            (req.Emails ?? Array.Empty<string>()).Where(e => !string.IsNullOrWhiteSpace(e)).Select(e => e.Trim().ToLowerInvariant()),
            StringComparer.OrdinalIgnoreCase);

        // Project every row to anonymous camelCase objects so the JSON matches what
        // the frontend reads. Returning the record types would ship PascalCase fields
        // and crash the React render that does `b.email.toLowerCase()`.
        var blocked = new List<object>();
        var totals = new List<object>();
        var errors = new List<object>();
        var anyScopeIssue = false;

        for (int i = 0; i < kinds.Length; i++)
        {
            var result = tasks[i].Result;
            totals.Add(new { kind = kinds[i], count = result.Entries.Count, capHit = result.CapHit });
            if (result.Error != null)
            {
                errors.Add(new { kind = kinds[i], statusCode = result.Error.StatusCode, message = result.Error.Message });
                if (result.Error.IsScopeIssue) anyScopeIssue = true;
                continue;
            }
            foreach (var s in result.Entries)
            {
                var em = s.Email.Trim().ToLowerInvariant();
                if (inputSet.Count > 0 && !inputSet.Contains(em)) continue;
                blocked.Add(new { email = em, kind = kinds[i], reason = s.Reason });
            }
        }

        var note = anyScopeIssue
            ? "The server's SendGrid API key does NOT have the 'suppressions.read' scope. "
              + "What you see above is incomplete (or empty). Generate a new API key in SendGrid with Suppressions > Read permission and set it as SENDGRID_READ_API_KEY on the server."
            : null;

        return Ok(new { configured = true, blocked, totals, errors, note });
    }

    // ────────────────────────────────────────────────────────────────────────────
    // Remove recipients from SendGrid's suppression lists. The frontend passes the
    // emails that preflight flagged as suppressed; we fire a DELETE against all four
    // buckets (bounces / blocks / invalid_emails / spam_reports) in parallel because
    // one address can be on multiple lists and leaving even one entry would keep
    // SendGrid dropping the message. Requires a key with the *.delete scopes.
    // ────────────────────────────────────────────────────────────────────────────

    // ExcludeKinds lets the caller opt a suppression bucket OUT of the DELETE sweep.
    // Primary use case: spam_reports. Those entries exist because the recipient hit
    // "Report Spam" on an earlier send, and clearing them without a conversation is a
    // deliverability-reputation risk. Clients default to skipping spam_reports.
    public record SuppressionRemoveRequest(string[] Emails, string[]? ExcludeKinds);

    [HttpPost("suppressions/remove")]
    [RequestSizeLimit(2_000_000)]
    public async Task<IActionResult> RemoveSuppressions([FromBody] SuppressionRemoveRequest req, CancellationToken ct)
    {
        if (!_sgApi.IsConfigured)
            return Ok(new { configured = false, note = "SendGrid API key not configured on server." });

        var emails = (req?.Emails ?? Array.Empty<string>())
            .Where(e => !string.IsNullOrWhiteSpace(e) && e.Contains('@'))
            .Select(e => e.Trim().ToLowerInvariant())
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToList();
        if (emails.Count == 0) return BadRequest(new { error = "No emails provided." });

        var allKinds = new[] { "bounces", "blocks", "invalid_emails", "spam_reports" };
        var excluded = new HashSet<string>(req?.ExcludeKinds ?? Array.Empty<string>(), StringComparer.OrdinalIgnoreCase);
        var kinds = allKinds.Where(k => !excluded.Contains(k)).ToArray();
        if (kinds.Length == 0) return BadRequest(new { error = "All suppression kinds were excluded; nothing to remove." });
        var tasks = kinds.Select(k => _sgApi.DeleteSuppressionsAsync(k, emails, ct)).ToArray();
        await Task.WhenAll(tasks);

        var perKind = new List<object>();
        var errors = new List<object>();
        var anyScopeIssue = false;
        var totalRemoved = 0;
        for (int i = 0; i < kinds.Length; i++)
        {
            var r = tasks[i].Result;
            totalRemoved += r.Removed;
            perKind.Add(new { kind = kinds[i], removed = r.Removed });
            if (r.Error != null)
            {
                errors.Add(new { kind = kinds[i], statusCode = r.Error.StatusCode, message = r.Error.Message });
                if (r.Error.IsScopeIssue) anyScopeIssue = true;
            }
        }

        string? note = null;
        if (anyScopeIssue)
        {
            note = "The server's SendGrid API key is missing one or more 'suppression.*.delete' scopes. "
                 + "Grant Full Access on the suppression lists in SendGrid and set the updated key as SENDGRID_READ_API_KEY.";
        }

        return Ok(new { configured = true, requested = emails.Count, totalRemoved, perKind, errors, note, excludedKinds = excluded.ToArray() });
    }

    // ────────────────────────────────────────────────────────────────────────────
    // Post-flight delivery reconciliation  -  uses SendGrid Email Activity API to
    // tell the user how many of the "Sent" rows were actually delivered vs bounced
    // vs dropped vs deferred. Requires Pro-plan Activity API access; returns an
    // empty payload if not available so the UI can degrade gracefully.
    // ────────────────────────────────────────────────────────────────────────────

    // SubjectContains / ToContains let the operator narrow a long window down to
    // a specific cycle (by subject) or to one person (by to-email fragment). Both
    // are SendGrid DSL LIKE filters so '%foo%' matches anywhere in the field.
    // ToRecipients: the employees the statements were addressed to (code + email), sent by
    // the Send page from the loaded file. When present, every count is "To" only: a row
    // counts only if it went to that employee's email AND its subject carries that
    // employee's code. CC copies to managers (and [TEST] sends) are left out. SendGrid's
    // activity log does not say which address was To and which was CC, hence the list.
    public record ToRecipientDto(string? Code, string? Email);
    public record ReconcileRequest(string FromEmail, DateTime SinceUtc, DateTime? UntilUtc, string? SubjectContains, string? ToContains, ToRecipientDto[]? ToRecipients = null);

    // True if the subject contains the code as a whole token ("... - SQY123" but not "SQY1234").
    private static bool SubjectHasCode(string subject, string code)
    {
        var i = 0;
        while ((i = subject.IndexOf(code, i, StringComparison.OrdinalIgnoreCase)) >= 0)
        {
            var before = i == 0 || !char.IsLetterOrDigit(subject[i - 1]);
            var end = i + code.Length;
            var after = end >= subject.Length || !char.IsLetterOrDigit(subject[end]);
            if (before && after) return true;
            i = end;
        }
        return false;
    }

    public record RecipientStatus(string Email, string Status, long LastEventTime, string Subject);

    [HttpPost("reconcile")]
    public async Task<IActionResult> Reconcile([FromBody] ReconcileRequest req, CancellationToken ct)
    {
        if (!_sgApi.IsConfigured)
            return Ok(new { configured = false, message = "SendGrid API key not configured on server." });
        if (string.IsNullOrWhiteSpace(req.FromEmail))
            return BadRequest(new { error = "FromEmail required." });

        var until = req.UntilUtc ?? DateTime.UtcNow;

        // Adaptive + parallel slice walker. Two big wins over the old sequential loop:
        //
        //   1. Adaptive slicing. Start with LARGE slices (4h). A sparse slice (quiet
        //      night, empty window) comes back in ~300 ms flat; we only subdivide the
        //      slices that actually hit the 1000-row cap. A typical 24h window has
        //      one ~2h dense cycle and 22h of empty - that's 6 slices to walk, not 144.
        //
        //   2. Parallelism. Up to 4 slices in flight at a time. SendGrid's EA API
        //      tolerates ~5-8 qps per key, so 4 concurrent requests keeps us under
        //      the 429 threshold while cutting wall-clock by ~4x.
        //
        // Result: 24h walk drops from 10+ min to ~30-60s under normal load.

        var all = new System.Collections.Concurrent.ConcurrentDictionary<string, SendGridApiClient.MessageStatus>(StringComparer.OrdinalIgnoreCase);
        var work = new System.Collections.Concurrent.ConcurrentQueue<(DateTime Start, DateTime End)>();
        SendGridApiClient.SendGridError? firstError = null;
        var errorLock = new object();
        var slicesWalked = 0;
        var cappedSlices = 0;
        var cappedAtMinimum = 0;
        var rateLimitedSlices = 0;
        // SendGrid Email Activity API's per-key quota is tight (~3-5 qps). Empirically
        // 4-way parallelism with 3 retries missed ~45% of yesterday's data because too
        // many slices exhausted their retries. Drop to concurrency=2 and raise retries
        // to 6 with a +250ms safety pause between requests - still ~3x faster than
        // sequential, and accurate.
        const int maxConcurrency = 2;
        const int maxRetriesPer429 = 10;
        const int interRequestPauseMs = 250;
        const int maxTotalSlices = 400;
        var initialSliceSize = TimeSpan.FromHours(4);
        // SendGrid returns at most 1000 messages per query, and a bulk send is often
        // delivered in bursts (1000+ deliveries inside a single minute). A slice that hits
        // the cap is split in half until it no longer does, down to 1 second (the query's
        // timestamp precision). The old 2-minute floor silently truncated those bursts to
        // an arbitrary 1000 rows, so the report under-counted and varied between runs.
        var minSliceSize = TimeSpan.FromSeconds(1);

        // Seed the work queue with large initial slices. Downstream subdivision happens
        // on 1000-row cap hits.
        var seed = req.SinceUtc;
        while (seed < until)
        {
            var e = seed + initialSliceSize;
            if (e > until) e = until;
            work.Enqueue((seed, e));
            seed = e;
        }

        string Clean(string s) => s.Replace("\"", "");
        var subjectClause = string.IsNullOrWhiteSpace(req.SubjectContains)
            ? "" : $" AND subject LIKE \"%{Clean(req.SubjectContains)}%\"";
        var toClause = string.IsNullOrWhiteSpace(req.ToContains)
            ? "" : $" AND to_email LIKE \"%{Clean(req.ToContains)}%\"";

        async Task ProcessSliceAsync(DateTime start, DateTime end)
        {
            var query = $"from_email=\"{req.FromEmail}\" AND last_event_time BETWEEN TIMESTAMP \"{start:yyyy-MM-ddTHH:mm:ssZ}\" AND TIMESTAMP \"{end:yyyy-MM-ddTHH:mm:ssZ}\"{subjectClause}{toClause}";
            SendGridApiClient.MessageQueryResult? result = null;
            // Baseline pacing between any two calls from the same worker. Keeps us
            // safely under SendGrid's qps ceiling even when both workers happen to fire
            // at the same moment.
            await Task.Delay(interRequestPauseMs, ct);
            for (int attempt = 0; attempt < maxRetriesPer429; attempt++)
            {
                result = await _sgApi.QueryMessagesAsync(query, 1000, ct);
                if (result.Error == null) break;
                if (result.Error.StatusCode != 429) break;
                Interlocked.Increment(ref rateLimitedSlices);
                // Wait as long as SendGrid says (x-ratelimit-reset), plus jitter so both
                // workers don't retry at the same instant; fall back to backoff without it.
                var waitSec = result.Error.RetryAfterSeconds is int ra
                    ? ra + 1 + Random.Shared.NextDouble() * 2
                    : Math.Min(30, Math.Pow(1.7, attempt) * 1.5);
                await Task.Delay(TimeSpan.FromSeconds(waitSec), ct);
            }
            Interlocked.Increment(ref slicesWalked);
            if (result == null || result.Error != null)
            {
                lock (errorLock) { firstError ??= result?.Error; }
                return;
            }
            foreach (var m in result.Messages) all.TryAdd(m.MessageId, m);
            if (result.Messages.Count >= 1000)
            {
                if (end - start >= minSliceSize + minSliceSize)
                {
                    Interlocked.Increment(ref cappedSlices);
                    // Whole seconds, since the query only carries second precision.
                    var mid = start.AddSeconds(Math.Floor((end - start).TotalSeconds / 2));
                    work.Enqueue((start, mid));
                    work.Enqueue((mid, end));
                }
                else
                {
                    // Over 1000 events inside one second: can't split further.
                    Interlocked.Increment(ref cappedAtMinimum);
                }
            }
        }

        // Driver loop: launch up to maxConcurrency workers; each worker drains the
        // queue. A worker can enqueue more work mid-flight (cap-hit subdivision),
        // so we keep looping until the queue is empty AND no tasks are running.
        var inFlight = new List<Task>();
        var sem = new SemaphoreSlim(maxConcurrency);
        while (true)
        {
            while (work.TryDequeue(out var slice) && slicesWalked < maxTotalSlices)
            {
                await sem.WaitAsync(ct);
                var s = slice;
                inFlight.Add(Task.Run(async () =>
                {
                    try { await ProcessSliceAsync(s.Start, s.End); }
                    finally { sem.Release(); }
                }, ct));
            }
            if (inFlight.Count == 0) break;
            // Wait for at least one in-flight slice to complete; it may have enqueued more work.
            var done = await Task.WhenAny(inFlight);
            inFlight.Remove(done);
        }
        await Task.WhenAll(inFlight);
        // Slices still queued when maxTotalSlices was reached were never queried.
        var unwalked = work.Count;
        var failedSlices = firstError != null;
        var incomplete = cappedAtMinimum > 0 || unwalked > 0 || failedSlices;

        // Only surface a hard failure if we got *nothing* - a partial walk is still
        // useful. firstError is informational (e.g. "some slices rate-limited").
        if (firstError != null && all.Count == 0)
        {
            var scopeNote = firstError.IsScopeIssue
                ? "The server's SendGrid API key does NOT have the 'email_activity.read' scope. "
                  + "Generate a new API key in SendGrid with Email Activity > Read permission and set it as SENDGRID_READ_API_KEY on the server."
                : null;
            return Ok(new
            {
                configured = true,
                total = 0,
                byStatus = new Dictionary<string, int>(),
                recipients = Array.Empty<RecipientStatus>(),
                capHit = false,
                error = firstError.Message,
                statusCode = firstError.StatusCode,
                note = scopeNote ?? firstError.Message,
            });
        }

        var allMsgs = all.Values.ToList();
        var allAddresses = allMsgs.Select(m => (m.ToEmail ?? "").Trim().ToLowerInvariant()).Where(e => e.Length > 0).Distinct().Count();
        var msgs = allMsgs;

        // "To" only: keep each employee's own statement, drop CC copies (see ReconcileRequest).
        Dictionary<string, HashSet<string>>? expected = null;
        var codeByEmail = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        if (req.ToRecipients is { Length: > 0 })
        {
            expected = new Dictionary<string, HashSet<string>>(StringComparer.OrdinalIgnoreCase);
            foreach (var t in req.ToRecipients)
            {
                var em = (t?.Email ?? "").Trim().ToLowerInvariant();
                if (em.Length == 0 || !em.Contains('@')) continue;
                if (!expected.TryGetValue(em, out var set)) expected[em] = set = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                var code = (t?.Code ?? "").Trim();
                if (code.Length > 0) set.Add(code);
            }
            var toMsgs = new List<SendGridApiClient.MessageStatus>();
            foreach (var m in allMsgs)
            {
                var em = (m.ToEmail ?? "").Trim().ToLowerInvariant();
                if (!expected.TryGetValue(em, out var codes)) continue;
                var subj = m.Subject ?? "";
                if (subj.StartsWith("[TEST]", StringComparison.OrdinalIgnoreCase)) continue;
                string? matched = null;
                if (codes.Count == 0) matched = "";
                else foreach (var c in codes) if (SubjectHasCode(subj, c)) { matched = c; break; }
                if (matched == null) continue;
                if (matched.Length > 0) codeByEmail[em] = matched;
                toMsgs.Add(m);
            }
            msgs = toMsgs;
        }

        // Per-row status breakdown (To rows only when ToRecipients is given, else To + CC).
        var byStatus = msgs.GroupBy(m => m.Status.ToLowerInvariant())
                            .ToDictionary(g => g.Key, g => g.Count());

        // Unique-recipient collapse. "Bounce wins" priority: if any send to this
        // address failed (not_delivered), the address counts as bounced - even if OTHER
        // sends to the same address delivered. The failed send is the one the operator
        // cares about operationally (that person's own statement never arrived; a
        // delivered CC copy doesn't make the To problem go away). This gives the honest
        // "who should I follow up with" number instead of absorbing bounces into
        // delivered via CC overlap.
        var byRecipient = new Dictionary<string, (bool EverDelivered, bool EverBounced, int Opens, long LastTs, string LastStatus, string Subject)>(StringComparer.OrdinalIgnoreCase);
        foreach (var m in msgs)
        {
            var key = (m.ToEmail ?? "").Trim().ToLowerInvariant();
            if (key.Length == 0) continue;
            var isDelivered = m.Status.Equals("delivered", StringComparison.OrdinalIgnoreCase);
            var isBounced = m.Status.Equals("not_delivered", StringComparison.OrdinalIgnoreCase);
            if (byRecipient.TryGetValue(key, out var cur2))
            {
                byRecipient[key] = (
                    EverDelivered: cur2.EverDelivered || isDelivered,
                    EverBounced:   cur2.EverBounced   || isBounced,
                    Opens:         cur2.Opens + m.OpensCount,
                    LastTs:        Math.Max(cur2.LastTs, m.LastEventTime),
                    LastStatus:    m.LastEventTime > cur2.LastTs ? m.Status : cur2.LastStatus,
                    Subject:       string.IsNullOrEmpty(cur2.Subject) ? m.Subject : cur2.Subject
                );
            }
            else
            {
                byRecipient[key] = (isDelivered, isBounced, m.OpensCount, m.LastEventTime, m.Status, m.Subject);
            }
        }

        var uniqueTotal = byRecipient.Count;
        // Bounced takes priority: any failed attempt means the recipient missed at least
        // one statement. These are the people HR needs to follow up on for mailbox issues.
        var uniqueBounced = byRecipient.Count(kv => kv.Value.EverBounced);
        // Delivered = received something successfully AND never bounced (so a person
        // whose To bounced but CC delivered does NOT count as delivered - their own
        // statement didn't arrive). This keeps delivered + bounced <= total.
        var uniqueDelivered = byRecipient.Count(kv => kv.Value.EverDelivered && !kv.Value.EverBounced);
        var uniqueOpened = byRecipient.Count(kv => kv.Value.Opens > 0);

        // Derived per-row status for the table: bounce-wins so the row shows the
        // state the operator actually needs to act on. A "delivered" badge on someone
        // whose statement actually bounced would be misleading.
        var recipients = byRecipient.Select(kv => new {
            email = kv.Key,
            status = kv.Value.EverBounced ? "not_delivered"
                   : kv.Value.EverDelivered ? "delivered"
                   : kv.Value.LastStatus,
            opensCount = kv.Value.Opens,
            lastEventTime = kv.Value.LastTs,
            subject = kv.Value.Subject,
            code = codeByEmail.TryGetValue(kv.Key, out var rc) ? rc : null,
        }).ToList();

        // Employees in the loaded file with no statement in this window (not sent yet,
        // sent outside the window, or not visible in SendGrid yet).
        var toNotFound = expected?
            .Where(kv => !byRecipient.ContainsKey(kv.Key))
            .Select(kv => new { email = kv.Key, code = kv.Value.FirstOrDefault() ?? "" })
            .OrderBy(x => x.code)
            .ToList();

        var noteParts = new List<string>();
        noteParts.Add($"Walked {slicesWalked} slice(s) over the window");
        if (cappedSlices > 0) noteParts.Add($"re-walked {cappedSlices} dense slice(s) at finer granularity");
        if (rateLimitedSlices > 0) noteParts.Add($"backed off {rateLimitedSlices} time(s) for SendGrid rate limits");
        if (firstError != null && all.Count > 0) noteParts.Add($"INCOMPLETE: some time windows could not be read ({firstError.Message}); run the check again");
        if (unwalked > 0) noteParts.Add($"INCOMPLETE: stopped after {maxTotalSlices} queries with {unwalked} time window(s) unread; narrow the time window or filter by subject");
        if (cappedAtMinimum > 0) noteParts.Add($"INCOMPLETE: {cappedAtMinimum} one-second window(s) had more than 1000 events and were cut to 1000; filter by subject to split them");
        var note = string.Join("; ", noteParts) + ".";

        return Ok(new
        {
            configured = true,
            total = msgs.Count,                             // row count (To only, or To + CCs)
            uniqueTotal, uniqueDelivered, uniqueBounced, uniqueOpened,
            toOnly = expected != null,
            toExpected = expected?.Count ?? 0,
            toNotFound,
            allAddresses,                                   // every address incl. CC, for reference
            ccRowsExcluded = allMsgs.Count - msgs.Count,
            deliveryRatePct = uniqueTotal > 0 ? Math.Round(100.0 * uniqueDelivered / uniqueTotal, 1) : 0,
            openRatePct = uniqueDelivered > 0 ? Math.Round(100.0 * uniqueOpened / uniqueDelivered, 1) : 0,
            bounceRatePct = uniqueTotal > 0 ? Math.Round(100.0 * uniqueBounced / uniqueTotal, 1) : 0,
            slicesWalked,
            cappedSlices,
            byStatus,
            recipients,
            capHit = incomplete,  // true only if some messages could not be counted
            note,
        });
    }
}
