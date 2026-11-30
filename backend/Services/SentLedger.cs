using System.Text.Json;

namespace IncentiveTool.Api.Services;

// File-based append-only ledger of successful email sends, keyed by (ddShort, empCode).
// Lets the SendPage reconcile its localStorage-only "already sent" set across browsers,
// machines, and incognito windows  -  the authoritative "did we send this?" answer.
//
// Storage: SENT_LEDGER_DIR env var, defaults to ./sent_ledger. One JSONL file per
// ddShort. Render's filesystem is ephemeral across dyno restarts  -  operators who care
// about cross-restart durability should mount a persistent disk at this path (Render:
// Settings → Disks). Even without a disk, this fixes the cross-browser / cross-session
// duplication class entirely within a single dyno's lifetime.
public class SentLedger
{
    private readonly ILogger<SentLedger> _logger;
    private readonly string _dir;
    private readonly Dictionary<string, object> _fileLocks = new();
    private readonly object _dirLock = new();

    public SentLedger(ILogger<SentLedger> logger)
    {
        _logger = logger;
        _dir = Environment.GetEnvironmentVariable("SENT_LEDGER_DIR") ?? Path.Combine(AppContext.BaseDirectory, "sent_ledger");
        Directory.CreateDirectory(_dir);
        _logger.LogInformation("SentLedger dir = {Dir}", _dir);
    }

    public record Entry(string EmpCode, string Email, string Via, DateTime SentAtUtc);

    private string FilePath(string ddShort) => Path.Combine(_dir, SafeName(ddShort) + ".jsonl");

    private static string SafeName(string s) => string.Concat((s ?? "unknown").Where(c => char.IsLetterOrDigit(c) || c is '_' or '-'));

    private object LockFor(string ddShort)
    {
        lock (_dirLock)
        {
            if (!_fileLocks.TryGetValue(ddShort, out var l)) _fileLocks[ddShort] = l = new object();
            return l;
        }
    }

    public void Append(string ddShort, Entry entry)
    {
        if (string.IsNullOrWhiteSpace(ddShort) || string.IsNullOrWhiteSpace(entry.EmpCode)) return;
        var line = JsonSerializer.Serialize(entry) + Environment.NewLine;
        lock (LockFor(ddShort))
        {
            File.AppendAllText(FilePath(ddShort), line);
        }
    }

    public IReadOnlyList<Entry> Read(string ddShort)
    {
        var path = FilePath(ddShort);
        if (!File.Exists(path)) return Array.Empty<Entry>();
        lock (LockFor(ddShort))
        {
            var entries = new List<Entry>();
            foreach (var line in File.ReadAllLines(path))
            {
                if (string.IsNullOrWhiteSpace(line)) continue;
                try
                {
                    var e = JsonSerializer.Deserialize<Entry>(line);
                    if (e != null) entries.Add(e);
                }
                catch (JsonException ex)
                {
                    _logger.LogWarning(ex, "SentLedger skipped malformed line in {Path}", path);
                }
            }
            return entries;
        }
    }

    public HashSet<string> ReadEmpCodes(string ddShort) =>
        new HashSet<string>(Read(ddShort).Select(e => e.EmpCode), StringComparer.OrdinalIgnoreCase);

    // Removes the given empCodes from the ledger file. Used when the operator wants
    // to re-send to recipients that were "sent" (SendGrid accepted the API call) but
    // silently dropped by SendGrid's suppression list. Rewrites the file atomically
    // so a concurrent append doesn't corrupt the file.
    public int Remove(string ddShort, IEnumerable<string> empCodesToRemove)
    {
        if (string.IsNullOrWhiteSpace(ddShort)) return 0;
        var removeSet = new HashSet<string>(empCodesToRemove ?? Array.Empty<string>(), StringComparer.OrdinalIgnoreCase);
        if (removeSet.Count == 0) return 0;

        lock (LockFor(ddShort))
        {
            var path = FilePath(ddShort);
            if (!File.Exists(path)) return 0;

            var kept = new List<string>();
            var removed = 0;
            foreach (var line in File.ReadAllLines(path))
            {
                if (string.IsNullOrWhiteSpace(line)) continue;
                try
                {
                    var e = JsonSerializer.Deserialize<Entry>(line);
                    if (e == null) { kept.Add(line); continue; }
                    if (removeSet.Contains(e.EmpCode)) { removed++; continue; }
                    kept.Add(line);
                }
                catch (JsonException)
                {
                    // Keep malformed lines rather than silently drop them.
                    kept.Add(line);
                }
            }

            if (removed == 0) return 0;

            // Atomic write: write to temp file, then rename over the target.
            var tmp = path + ".tmp";
            File.WriteAllLines(tmp, kept);
            File.Move(tmp, path, overwrite: true);
            _logger.LogInformation("SentLedger removed {Removed} entries from {Path}, {Kept} remain", removed, path, kept.Count);
            return removed;
        }
    }
}
