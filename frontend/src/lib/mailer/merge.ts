// Merge tags for the bulk mailer.
//
//   {{First Name}}        value from the CSV column, HTML-escaped in the body
//   {{first_name|there}}  same, with a fallback when the cell is empty
//   {{{Link HTML}}}       triple braces insert the cell as raw HTML (not escaped)
//
// Column names match loosely: case, spaces, underscores, hyphens and dots are
// ignored, so {{first name}}, {{First_Name}} and {{firstname}} all hit "First Name".

const TAG_RX = /\{\{(\{?)\s*([^{}|]+?)\s*(?:\|\s*([^{}]*?)\s*)?(\}?)\}\}/g;

export function normKey(k: string): string {
  return k.toLowerCase().replace(/[\s_\-.]+/g, '');
}

export interface TagUse {
  /** Tag name as written in the template. */
  key: string;
  norm: string;
  /** True only if every use of this tag in the templates has a fallback. */
  allHaveFallback: boolean;
}

export function extractTags(...templates: string[]): TagUse[] {
  const byNorm = new Map<string, TagUse>();
  for (const tpl of templates) {
    for (const m of (tpl || '').matchAll(TAG_RX)) {
      const key = m[2].trim();
      const norm = normKey(key);
      if (!norm) continue;
      const hasFallback = m[3] !== undefined;
      const prev = byNorm.get(norm);
      if (prev) prev.allHaveFallback = prev.allHaveFallback && hasFallback;
      else byNorm.set(norm, { key, norm, allHaveFallback: hasFallback });
    }
  }
  return [...byNorm.values()];
}

/** Normalized-key lookup for one CSV row, plus `email` / `name` aliases. */
export function buildLookup(
  row: Record<string, string>,
  aliases: { email?: string; name?: string } = {},
): Map<string, string> {
  const map = new Map<string, string>();
  for (const [k, v] of Object.entries(row)) {
    const n = normKey(k);
    if (n && !map.has(n)) map.set(n, v ?? '');
  }
  // {{email}} and {{name}} always work, even when the columns are called
  // "Official Email ID" or "Employee Name", unless a column already has that name.
  if (aliases.email && !map.has('email')) map.set('email', row[aliases.email] ?? '');
  if (aliases.name && !map.has('name')) map.set('name', row[aliases.name] ?? '');
  return map;
}

export function knownKeys(headers: string[], aliases: { email?: string; name?: string } = {}): Set<string> {
  const s = new Set(headers.map(normKey).filter(Boolean));
  if (aliases.email) s.add('email');
  if (aliases.name) s.add('name');
  return s;
}

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export interface RenderOptions {
  /** Escape values for HTML (body). Off for the subject line. */
  html: boolean;
  /** Leave tags with no matching column visible as {{tag}} (used by the preview). */
  keepUnknown?: boolean;
}

export function renderTemplate(tpl: string, lookup: Map<string, string>, opts: RenderOptions): string {
  return (tpl || '').replace(TAG_RX, (whole, open: string, key: string, fallback: string | undefined, close: string) => {
    const norm = normKey(key);
    const known = lookup.has(norm);
    if (!known && fallback === undefined && opts.keepUnknown) return whole;
    let value = (known ? lookup.get(norm)! : '').trim();
    let raw = open === '{' && close === '}';
    if (!value && fallback !== undefined) {
      value = fallback;
      raw = false; // fallbacks are typed text, always escape them
    }
    if (!opts.html || raw) return value;
    return escapeHtml(value);
  });
}

/** Rows (from the given list) where a tag used without a fallback has an empty cell. */
export function emptyTagCounts(tags: TagUse[], lookups: Map<string, string>[]): Array<{ key: string; empty: number }> {
  const out: Array<{ key: string; empty: number }> = [];
  for (const t of tags) {
    if (t.allHaveFallback) continue;
    let empty = 0;
    for (const l of lookups) if (l.has(t.norm) && !(l.get(t.norm) || '').trim()) empty++;
    if (empty > 0) out.push({ key: t.key, empty });
  }
  return out;
}
