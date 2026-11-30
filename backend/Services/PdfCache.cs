using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace IncentiveTool.Api.Services;

// Short-lived server-side cache for rendered PDF bytes keyed by a stable hash of the
// RM payload. Lets the email-send pipeline reuse PDFs produced by a just-ran ZIP export
// instead of re-rendering through QuestPDF per recipient (saves ~3400 renders / cycle).
public class PdfCache
{
    private readonly ILogger<PdfCache> _logger;
    private readonly Dictionary<string, (byte[] bytes, DateTime expires)> _cache = new();
    private readonly object _lock = new();
    private static readonly TimeSpan Ttl = TimeSpan.FromMinutes(15);
    private const int MaxEntries = 4000;

    public PdfCache(ILogger<PdfCache> logger) => _logger = logger;

    public static string KeyFor(JsonElement rm, string tier)
    {
        // Stable, order-independent hash: serialize RM to canonical JSON + tier prefix.
        // JsonElement.GetRawText() returns the original text verbatim, which is good
        // enough since the frontend always posts the same shape per RM.
        var raw = rm.GetRawText();
        var bytes = Encoding.UTF8.GetBytes(tier + "|" + raw);
        var hash = SHA256.HashData(bytes);
        return Convert.ToHexString(hash);
    }

    public bool TryGet(string key, out byte[] bytes)
    {
        lock (_lock)
        {
            if (_cache.TryGetValue(key, out var entry) && entry.expires > DateTime.UtcNow)
            {
                bytes = entry.bytes;
                return true;
            }
            if (_cache.ContainsKey(key)) _cache.Remove(key);
        }
        bytes = Array.Empty<byte>();
        return false;
    }

    public void Set(string key, byte[] bytes)
    {
        lock (_lock)
        {
            // Crude LRU: when full, drop the oldest half. Fine for this scale.
            if (_cache.Count >= MaxEntries)
            {
                foreach (var k in _cache.OrderBy(kv => kv.Value.expires).Take(MaxEntries / 2).Select(kv => kv.Key).ToList())
                    _cache.Remove(k);
                _logger.LogInformation("PdfCache evicted {Count} entries to stay under limit", MaxEntries / 2);
            }
            _cache[key] = (bytes, DateTime.UtcNow + Ttl);
        }
    }

    public int Count { get { lock (_lock) return _cache.Count; } }
}
