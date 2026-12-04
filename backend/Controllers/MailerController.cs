using System.Net;
using System.Text;
using System.Text.RegularExpressions;
using IncentiveTool.Api.Services;
using Microsoft.AspNetCore.Mvc;
using MimeKit;

namespace IncentiveTool.Api.Controllers;

// Bulk mailer. The page merges a pasted HTML template with one CSV row per recipient in
// the browser, then calls /send once per recipient (6 in parallel). Sending goes through
// the SendGrid v3 Web API (/v3/mail/send), not SMTP.
//
// Reuses the incentive send flow's SendGrid tooling in EmailController:
//   - /api/email/preflight            suppression check before a big send
//   - /api/email/suppressions/remove  clear suppressed recipients
//   - /api/email/reconcile            delivery and open metrics afterwards
//   - /api/email/ledger/{key}         "already sent" record; the mailer writes to it
//                                     under a "mailer-<campaign>" key so a campaign
//                                     can't email the same address twice.
[ApiController]
[Route("api/mailer")]
public partial class MailerController : ControllerBase
{
    private readonly ILogger<MailerController> _logger;
    private readonly SendGridApiClient _sg;
    private readonly SentLedger _ledger;

    public MailerController(ILogger<MailerController> logger, SendGridApiClient sg, SentLedger ledger)
    {
        _logger = logger;
        _sg = sg;
        _ledger = ledger;
    }

    private static string DefaultFromEmail => Environment.GetEnvironmentVariable("SENDGRID_FROM_EMAIL") ?? "incentive@Squareyards.com";
    private static string DefaultFromName => Environment.GetEnvironmentVariable("SENDGRID_FROM_NAME") ?? "Incentive Team";

    // SENDGRID_SANDBOX=true: SendGrid checks the API key and the payload and answers 200,
    // but delivers nothing. For trying the whole flow without emailing anyone. It does NOT
    // check that the From address is a verified sender; only a real send does that.
    private static bool Sandbox => string.Equals(Environment.GetEnvironmentVariable("SENDGRID_SANDBOX"), "true", StringComparison.OrdinalIgnoreCase);

    public record MailRequest(
        string To,
        string Subject,
        string Html,
        string? ToName = null,
        string[]? Cc = null,
        string? Text = null,
        string? FromEmail = null,
        string? FromName = null,
        string? ReplyTo = null,
        string[]? Categories = null,
        string? CampaignKey = null,
        string? RecipientKey = null
    );

    [HttpGet("status")]
    public IActionResult Status() => Ok(new
    {
        configured = _sg.IsSendConfigured,
        defaultFromEmail = DefaultFromEmail,
        defaultFromName = DefaultFromName,
        sandbox = Sandbox,
    });

    [HttpPost("send")]
    [RequestSizeLimit(20_000_000)]
    public Task<IActionResult> Send([FromBody] MailRequest req, CancellationToken ct) => SendCore(req, test: false, ct);

    // Test send: goes only to the given address (CC is dropped so managers on the CSV
    // aren't copied on a test), subject gets a [TEST] prefix, nothing is written to the
    // ledger, and it is tagged "test" in SendGrid so reconcile can tell it apart.
    [HttpPost("test-send")]
    [RequestSizeLimit(20_000_000)]
    public Task<IActionResult> TestSend([FromBody] MailRequest req, CancellationToken ct) => SendCore(req, test: true, ct);

    private async Task<IActionResult> SendCore(MailRequest req, bool test, CancellationToken ct)
    {
        if (!_sg.IsSendConfigured)
            return BadRequest(new { error = "SendGrid is not configured on the server (set SENDGRID_API_KEY, or SENDGRID_PASSWORD with an API key)." });

        var to = ParseAddress(req.To);
        if (to == null) return BadRequest(new { error = $"Invalid recipient address: '{req.To}'." });
        if (string.IsNullOrWhiteSpace(req.Subject)) return BadRequest(new { error = "Subject is required." });
        if (string.IsNullOrWhiteSpace(req.Html)) return BadRequest(new { error = "HTML body is required." });

        var from = ParseAddress(string.IsNullOrWhiteSpace(req.FromEmail) ? DefaultFromEmail : req.FromEmail!);
        if (from == null) return BadRequest(new { error = $"Invalid From address: '{req.FromEmail}'." });
        var fromName = string.IsNullOrWhiteSpace(req.FromName) ? DefaultFromName : req.FromName!.Trim();

        string? replyTo = null;
        if (!string.IsNullOrWhiteSpace(req.ReplyTo))
        {
            replyTo = ParseAddress(req.ReplyTo!);
            if (replyTo == null) return BadRequest(new { error = $"Invalid Reply-To address: '{req.ReplyTo}'." });
        }

        // SendGrid rejects a personalization where the same address appears twice
        // across to/cc, so dedupe CCs against each other and against To.
        var cc = new List<object>();
        if (!test)
        {
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { to };
            foreach (var raw in req.Cc ?? Array.Empty<string>())
                foreach (var part in (raw ?? "").Split(new[] { ',', ';' }, StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
                {
                    var addr = ParseAddress(part);
                    if (addr != null && seen.Add(addr)) cc.Add(new { email = addr });
                }
        }

        var subject = (test ? "[TEST] " : "") + req.Subject.Trim();
        var text = string.IsNullOrWhiteSpace(req.Text) ? HtmlToText(req.Html) : req.Text!;
        if (string.IsNullOrWhiteSpace(text)) text = " ";

        var categories = CleanCategories((req.Categories ?? Array.Empty<string>()).Append(test ? "test" : "bulk-mailer"));

        var personalization = new Dictionary<string, object>
        {
            ["to"] = new[] { string.IsNullOrWhiteSpace(req.ToName) ? (object)new { email = to } : new { email = to, name = req.ToName!.Trim() } },
        };
        if (cc.Count > 0) personalization["cc"] = cc;

        var payload = new Dictionary<string, object>
        {
            ["personalizations"] = new[] { personalization },
            ["from"] = new { email = from, name = fromName },
            ["subject"] = subject,
            // text/plain must come before text/html.
            ["content"] = new object[]
            {
                new { type = "text/plain", value = text },
                new { type = "text/html", value = req.Html },
            },
            // Same tracking choice as the incentive emails: opens on, clicks off so
            // links aren't rewritten through a SendGrid redirect host.
            ["tracking_settings"] = new
            {
                click_tracking = new { enable = false, enable_text = false },
                open_tracking = new { enable = true },
            },
        };
        if (replyTo != null) payload["reply_to"] = new { email = replyTo };
        if (categories.Count > 0) payload["categories"] = categories;
        if (Sandbox) payload["mail_settings"] = new { sandbox_mode = new { enable = true } };

        var customArgs = new Dictionary<string, string>();
        if (!string.IsNullOrWhiteSpace(req.CampaignKey)) customArgs["campaign"] = req.CampaignKey!.Trim();
        if (test) customArgs["test"] = "1";
        if (customArgs.Count > 0) payload["custom_args"] = customArgs;

        var result = await _sg.SendMailAsync(payload, ct);
        if (!result.Success)
        {
            var status = result.Error?.StatusCode is int sc and >= 400 and < 500 && sc != 429 ? 400 : 502;
            var msg = result.Error?.Message ?? "SendGrid send failed.";
            if (result.Error?.IsScopeIssue == true)
                msg += " (The SendGrid key needs the Mail Send permission, and the From address must be a verified sender or on an authenticated domain.)";
            return StatusCode(status, new { error = msg, sendgridStatus = result.Error?.StatusCode });
        }

        _logger.LogInformation("Mailer {Kind} {Verb} to {To} (campaign {Campaign}, msg {MsgId})",
            test ? "test" : "bulk", Sandbox ? "accepted in SANDBOX (not delivered)" : "sent", to, req.CampaignKey ?? "-", result.MessageId ?? "-");

        if (!test && !string.IsNullOrWhiteSpace(req.CampaignKey))
        {
            try
            {
                _ledger.Append(req.CampaignKey!, new SentLedger.Entry(
                    string.IsNullOrWhiteSpace(req.RecipientKey) ? to : req.RecipientKey!, to, "sendgrid", DateTime.UtcNow));
            }
            catch (Exception ex) { _logger.LogWarning(ex, "Ledger append failed for {To}", to); }
        }

        return Ok(new { success = true, via = "sendgrid", messageId = result.MessageId, cc = cc.Count, sandbox = Sandbox });
    }

    private static string? ParseAddress(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw) || !raw.Contains('@')) return null;
        if (!MailboxAddress.TryParse(raw.Trim(), out var mb)) return null;
        var addr = mb.Address.Trim();
        var at = addr.LastIndexOf('@');
        if (at <= 0 || at == addr.Length - 1 || !addr[(at + 1)..].Contains('.')) return null;
        return addr;
    }

    // SendGrid: at most 10 categories, each ASCII and at most 255 characters.
    private static List<string> CleanCategories(IEnumerable<string> raw)
    {
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var list = new List<string>();
        foreach (var c in raw)
        {
            var clean = new string((c ?? "").Where(ch => ch >= 0x20 && ch < 0x7F).ToArray()).Trim();
            if (clean.Length == 0) continue;
            if (clean.Length > 255) clean = clean[..255];
            if (seen.Add(clean)) list.Add(clean);
            if (list.Count == 10) break;
        }
        return list;
    }

    // Plain-text alternative for the HTML part. Not pretty, just readable: keeps line
    // breaks at block elements and shows link targets after the link text.
    internal static string HtmlToText(string html)
    {
        var s = html ?? "";
        s = HeadOrScriptRx().Replace(s, "");
        s = CommentRx().Replace(s, "");
        s = AnchorRx().Replace(s, m =>
        {
            var href = m.Groups[1].Value.Trim();
            var label = TagRx().Replace(m.Groups[2].Value, "").Trim();
            if (href.Length == 0 || href.StartsWith('#') || (href.StartsWith("mailto:", StringComparison.OrdinalIgnoreCase) && label.Length > 0))
                return label;
            return label.Length == 0 || WebUtility.HtmlDecode(label) == href ? href : $"{label} ({href})";
        });
        s = CellEndRx().Replace(s, " ");
        s = BreakRx().Replace(s, "\n");
        s = BlockEndRx().Replace(s, "\n");
        s = TagRx().Replace(s, "");
        s = WebUtility.HtmlDecode(s).Replace(' ', ' ');

        var sb = new StringBuilder();
        var blank = 0;
        foreach (var line in s.Replace("\r\n", "\n").Split('\n'))
        {
            var t = SpacesRx().Replace(line, " ").Trim();
            if (t.Length == 0) { if (++blank > 1 || sb.Length == 0) continue; }
            else blank = 0;
            sb.Append(t).Append('\n');
        }
        return sb.ToString().Trim();
    }

    [GeneratedRegex(@"<(head|style|script|title)\b[^>]*>.*?</\1\s*>", RegexOptions.IgnoreCase | RegexOptions.Singleline)]
    private static partial Regex HeadOrScriptRx();
    [GeneratedRegex(@"<!--.*?-->", RegexOptions.Singleline)]
    private static partial Regex CommentRx();
    [GeneratedRegex(@"<a\b[^>]*?href\s*=\s*[""']([^""']*)[""'][^>]*>(.*?)</a\s*>", RegexOptions.IgnoreCase | RegexOptions.Singleline)]
    private static partial Regex AnchorRx();
    [GeneratedRegex(@"</t[dh]\s*>", RegexOptions.IgnoreCase)]
    private static partial Regex CellEndRx();
    [GeneratedRegex(@"<br\s*/?>", RegexOptions.IgnoreCase)]
    private static partial Regex BreakRx();
    [GeneratedRegex(@"</(p|div|tr|li|h[1-6]|table|blockquote|section|article|header|footer)\s*>", RegexOptions.IgnoreCase)]
    private static partial Regex BlockEndRx();
    [GeneratedRegex(@"<[^>]+>")]
    private static partial Regex TagRx();
    [GeneratedRegex(@"[ \t\f\v]+")]
    private static partial Regex SpacesRx();
}
