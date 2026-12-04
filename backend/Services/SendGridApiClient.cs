using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;

namespace IncentiveTool.Api.Services;

// Thin wrapper over SendGrid v3 Web API. Used for pre-flight suppression checks
// and post-flight delivery reconciliation. Deliberately NOT the SendGrid SDK: we
// only need a few GET endpoints and the SDK pulls in a lot of transitive deps.
public class SendGridApiClient
{
    private readonly ILogger<SendGridApiClient> _logger;
    private readonly HttpClient _http;
    private readonly string? _apiKey;
    private const string Base = "https://api.sendgrid.com/v3";

    public SendGridApiClient(ILogger<SendGridApiClient> logger, IHttpClientFactory httpFactory)
    {
        _logger = logger;
        _http = httpFactory.CreateClient();
        _http.Timeout = TimeSpan.FromSeconds(45);
        // Preferred: a dedicated read-only key with suppressions.read + email_activity.read.
        // Falls back to the send key  -  which usually does NOT have those scopes  -  so
        // operators get a clear error instead of silent zeros.
        _apiKey = Environment.GetEnvironmentVariable("SENDGRID_READ_API_KEY")
                  ?? Environment.GetEnvironmentVariable("SENDGRID_API_KEY")
                  ?? Environment.GetEnvironmentVariable("SENDGRID_PASSWORD");
    }

    public bool IsConfigured => !string.IsNullOrWhiteSpace(_apiKey);

    // Key for POST /v3/mail/send. The read key above usually lacks mail.send, so this
    // prefers SENDGRID_API_KEY and falls back to the SMTP password, which for SendGrid
    // SMTP (username "apikey") is itself an API key with the mail.send scope.
    private readonly string? _sendKey =
        Environment.GetEnvironmentVariable("SENDGRID_API_KEY") is { Length: > 0 } k ? k
        : Environment.GetEnvironmentVariable("SENDGRID_PASSWORD");

    public bool IsSendConfigured => !string.IsNullOrWhiteSpace(_sendKey);

    private HttpRequestMessage Req(HttpMethod m, string path, string? key = null)
    {
        var req = new HttpRequestMessage(m, Base + path);
        req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", key ?? _apiKey);
        req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
        return req;
    }

    public record MailSendResult(bool Success, string? MessageId, SendGridError? Error);

    // POST /v3/mail/send with a ready-built payload (see MailerController). SendGrid
    // answers 202 Accepted with an X-Message-Id header. 429 and 5xx are retried with
    // backoff (honouring Retry-After / X-RateLimit-Reset); other 4xx are returned at
    // once because they will not change on retry (bad payload, unverified sender, scope).
    public async Task<MailSendResult> SendMailAsync(object payload, CancellationToken ct)
    {
        if (!IsSendConfigured)
            return new MailSendResult(false, null, new SendGridError { StatusCode = 0, Message = "No SendGrid send key configured on server (SENDGRID_API_KEY or SENDGRID_PASSWORD)." });

        var json = JsonSerializer.Serialize(payload);
        const int maxRetries = 3;
        for (int attempt = 0; ; attempt++)
        {
            using var req = Req(HttpMethod.Post, "/mail/send", _sendKey);
            req.Content = new StringContent(json, Encoding.UTF8, "application/json");
            HttpResponseMessage res;
            try
            {
                res = await _http.SendAsync(req, ct);
            }
            catch (HttpRequestException ex) when (attempt < maxRetries)
            {
                _logger.LogWarning(ex, "SendGrid /mail/send network error, attempt {Attempt}", attempt + 1);
                await Task.Delay(Backoff(attempt), ct);
                continue;
            }
            catch (TaskCanceledException ex) when (!ct.IsCancellationRequested && attempt < maxRetries)
            {
                _logger.LogWarning(ex, "SendGrid /mail/send timed out, attempt {Attempt}", attempt + 1);
                await Task.Delay(Backoff(attempt), ct);
                continue;
            }

            using (res)
            {
                if (res.IsSuccessStatusCode)
                {
                    var id = res.Headers.TryGetValues("X-Message-Id", out var ids) ? ids.FirstOrDefault() : null;
                    return new MailSendResult(true, id, null);
                }

                var code = (int)res.StatusCode;
                var body = await res.Content.ReadAsStringAsync(ct);
                var msg = ExtractError(body) ?? (string.IsNullOrWhiteSpace(body) ? res.ReasonPhrase ?? "Error" : body);
                var retryable = code == 429 || code >= 500;
                if (!retryable || attempt >= maxRetries)
                {
                    _logger.LogWarning("SendGrid /mail/send returned {Status}: {Msg}", code, msg);
                    return new MailSendResult(false, null, new SendGridError { StatusCode = code, Message = msg });
                }

                var wait = Backoff(attempt);
                if (res.Headers.RetryAfter?.Delta is { } ra) wait = ra;
                else if (res.Headers.TryGetValues("X-RateLimit-Reset", out var resets)
                         && long.TryParse(resets.FirstOrDefault(), out var resetUnix))
                {
                    var until = DateTimeOffset.FromUnixTimeSeconds(resetUnix) - DateTimeOffset.UtcNow;
                    if (until > TimeSpan.Zero) wait = until;
                }
                if (wait > TimeSpan.FromSeconds(20)) wait = TimeSpan.FromSeconds(20);
                _logger.LogWarning("SendGrid /mail/send {Status}, retrying in {Ms}ms", code, (int)wait.TotalMilliseconds);
                await Task.Delay(wait, ct);
            }
        }
    }

    private static TimeSpan Backoff(int attempt) =>
        TimeSpan.FromMilliseconds(Math.Pow(2, attempt) * 500 + Random.Shared.Next(0, 250));

    public record SuppressionEntry(string Email, string? Reason, long? Created);

    // Rich error object  -  callers can tell "API key lacks scope" apart from "actually empty".
    public class SendGridError
    {
        public int StatusCode { get; init; }
        public string Message { get; init; } = "";
        /// <summary>On 429: seconds SendGrid says to wait (x-ratelimit-reset / Retry-After).</summary>
        public int? RetryAfterSeconds { get; init; }
        public bool IsScopeIssue => StatusCode == 403 || Message.Contains("Missing Scope", StringComparison.OrdinalIgnoreCase) || Message.Contains("access forbidden", StringComparison.OrdinalIgnoreCase);
    }

    public record SuppressionResult(IReadOnlyList<SuppressionEntry> Entries, bool CapHit, SendGridError? Error);

    public async Task<SuppressionResult> GetSuppressionsAsync(string kind, CancellationToken ct)
    {
        // kind in: bounces | blocks | invalid_emails | spam_reports
        if (!IsConfigured) return new SuppressionResult(Array.Empty<SuppressionEntry>(), false, new SendGridError { StatusCode = 0, Message = "No API key configured on server." });

        const int perPage = 500;       // SendGrid returns up to 500 per page by default
        const int maxPages = 100;      // safety cap: 100 x 500 = 50,000 rows per kind
        var all = new List<SuppressionEntry>();
        var capHit = false;

        for (int page = 0; page < maxPages; page++)
        {
            var offset = page * perPage;
            using var res = await _http.SendAsync(Req(HttpMethod.Get, $"/suppression/{kind}?limit={perPage}&offset={offset}"), ct);
            if (!res.IsSuccessStatusCode)
            {
                var body = await res.Content.ReadAsStringAsync(ct);
                var msg = ExtractError(body) ?? body;
                _logger.LogWarning("SendGrid /suppression/{Kind} offset={Offset} returned {Status}: {Msg}", kind, offset, (int)res.StatusCode, msg);
                return new SuppressionResult(all, capHit, new SendGridError { StatusCode = (int)res.StatusCode, Message = msg });
            }
            var json = await res.Content.ReadAsStringAsync(ct);
            using var doc = JsonDocument.Parse(json);
            if (doc.RootElement.ValueKind != JsonValueKind.Array) break;
            var got = 0;
            foreach (var el in doc.RootElement.EnumerateArray())
            {
                got++;
                string? email = el.TryGetProperty("email", out var e) ? e.GetString() : null;
                if (string.IsNullOrWhiteSpace(email)) continue;
                string? reason = el.TryGetProperty("reason", out var r) ? r.GetString() : null;
                long? created = el.TryGetProperty("created", out var c) && c.TryGetInt64(out var cv) ? cv : null;
                all.Add(new SuppressionEntry(email!, reason, created));
            }
            if (got < perPage) break;      // last page
            if (page == maxPages - 1) capHit = true;
        }
        return new SuppressionResult(all, capHit, null);
    }

    public record MessageStatus(string MessageId, string FromEmail, string ToEmail, string Subject, string Status, long LastEventTime, int OpensCount, int ClicksCount);
    public record MessageQueryResult(IReadOnlyList<MessageStatus> Messages, SendGridError? Error);

    // Query the Email Activity API. Caller provides the query string (SendGrid DSL,
    // URL-encoded automatically). Cap: 1000 per call; caller does time-window slicing.
    // Requires Pro plan + email_activity.read scope; returns an error payload otherwise.
    public async Task<MessageQueryResult> QueryMessagesAsync(string query, int limit, CancellationToken ct)
    {
        if (!IsConfigured) return new MessageQueryResult(Array.Empty<MessageStatus>(), new SendGridError { StatusCode = 0, Message = "No API key configured on server." });
        var url = $"/messages?limit={Math.Clamp(limit, 1, 1000)}&query={Uri.EscapeDataString(query)}";
        using var res = await _http.SendAsync(Req(HttpMethod.Get, url), ct);
        if (!res.IsSuccessStatusCode)
        {
            var body = await res.Content.ReadAsStringAsync(ct);
            var msg = ExtractError(body) ?? body;
            if (string.IsNullOrWhiteSpace(msg)) msg = (int)res.StatusCode == 429 ? "SendGrid rate limit" : $"HTTP {(int)res.StatusCode}";
            _logger.LogWarning("SendGrid /messages returned {Status}: {Msg}", (int)res.StatusCode, msg);
            return new MessageQueryResult(Array.Empty<MessageStatus>(), new SendGridError { StatusCode = (int)res.StatusCode, Message = msg, RetryAfterSeconds = RateLimitWait(res) });
        }
        var json = await res.Content.ReadAsStringAsync(ct);
        using var doc = JsonDocument.Parse(json);
        var list = new List<MessageStatus>();
        if (!doc.RootElement.TryGetProperty("messages", out var msgs) || msgs.ValueKind != JsonValueKind.Array)
            return new MessageQueryResult(list, null);
        foreach (var el in msgs.EnumerateArray())
        {
            string id = el.TryGetProperty("msg_id", out var m) ? m.GetString() ?? "" : "";
            string from = el.TryGetProperty("from_email", out var f) ? f.GetString() ?? "" : "";
            string to = el.TryGetProperty("to_email", out var t) ? t.GetString() ?? "" : "";
            string subj = el.TryGetProperty("subject", out var s) ? s.GetString() ?? "" : "";
            string status = el.TryGetProperty("status", out var st) ? st.GetString() ?? "" : "";
            long ts = el.TryGetProperty("last_event_time", out var lt) && lt.ValueKind == JsonValueKind.String && DateTimeOffset.TryParse(lt.GetString(), out var parsed)
                ? parsed.ToUnixTimeSeconds() : 0;
            int opens = el.TryGetProperty("opens_count", out var oc) && oc.TryGetInt32(out var ocv) ? ocv : 0;
            int clicks = el.TryGetProperty("clicks_count", out var cc) && cc.TryGetInt32(out var ccv) ? ccv : 0;
            list.Add(new MessageStatus(id, from, to, subj, status, ts, opens, clicks));
        }
        return new MessageQueryResult(list, null);
    }

    // The Email Activity API allows 6 queries per short window and sends x-ratelimit-reset
    // as seconds until the window resets (or, on some endpoints, a unix timestamp).
    private static int? RateLimitWait(HttpResponseMessage res)
    {
        if (res.Headers.RetryAfter?.Delta is { } d) return (int)Math.Ceiling(d.TotalSeconds);
        if (res.Headers.TryGetValues("X-RateLimit-Reset", out var vals) && long.TryParse(vals.FirstOrDefault(), out var v))
        {
            var secs = v > 1_000_000_000 ? v - DateTimeOffset.UtcNow.ToUnixTimeSeconds() : v;
            return (int)Math.Clamp(secs, 1, 60);
        }
        return null;
    }

    public record DeleteResult(int Removed, SendGridError? Error);

    // Delete a batch of addresses from one suppression bucket. SendGrid's DELETE
    // endpoint accepts up to a few hundred emails per call in the request body.
    // Returns the count removed (per the server) + any error.
    public async Task<DeleteResult> DeleteSuppressionsAsync(string kind, IEnumerable<string> emails, CancellationToken ct)
    {
        if (!IsConfigured) return new DeleteResult(0, new SendGridError { StatusCode = 0, Message = "No API key configured on server." });
        var list = (emails ?? Array.Empty<string>()).Where(e => !string.IsNullOrWhiteSpace(e)).Distinct(StringComparer.OrdinalIgnoreCase).ToList();
        if (list.Count == 0) return new DeleteResult(0, null);

        // SendGrid accepts up to 1000 per batch comfortably. Chunk for safety.
        const int chunkSize = 200;
        var totalRemoved = 0;
        for (int i = 0; i < list.Count; i += chunkSize)
        {
            var chunk = list.Skip(i).Take(chunkSize).ToArray();
            using var req = Req(HttpMethod.Delete, $"/suppression/{kind}");
            var payload = JsonSerializer.Serialize(new { emails = chunk });
            req.Content = new StringContent(payload, Encoding.UTF8, "application/json");
            using var res = await _http.SendAsync(req, ct);
            if (!res.IsSuccessStatusCode)
            {
                var body = await res.Content.ReadAsStringAsync(ct);
                var msg = ExtractError(body) ?? body;
                _logger.LogWarning("SendGrid DELETE /suppression/{Kind} returned {Status}: {Msg}", kind, (int)res.StatusCode, msg);
                return new DeleteResult(totalRemoved, new SendGridError { StatusCode = (int)res.StatusCode, Message = msg });
            }
            // SendGrid returns 204 No Content on success. Count the chunk size as removed
            // from the caller's perspective; downstream verify step reconciles the truth.
            totalRemoved += chunk.Length;
        }
        return new DeleteResult(totalRemoved, null);
    }

    private static string? ExtractError(string body)
    {
        if (string.IsNullOrWhiteSpace(body)) return null;
        try
        {
            using var doc = JsonDocument.Parse(body);
            if (doc.RootElement.TryGetProperty("errors", out var errs) && errs.ValueKind == JsonValueKind.Array)
            {
                var msgs = new List<string>();
                foreach (var e in errs.EnumerateArray())
                    if (e.TryGetProperty("message", out var m) && m.GetString() is { } s) msgs.Add(s);
                if (msgs.Count > 0) return string.Join("; ", msgs);
            }
        }
        catch (JsonException) { /* fall through */ }
        return null;
    }
}
