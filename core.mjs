/**
 * Token Thrift core: dependency-free, deterministic text transforms.
 *
 * Design rules
 *  - Lossless transforms never need storage: JSON whitespace is removed and
 *    homogeneous flat-object arrays become a compact column/row table that
 *    still parses as JSON.
 *  - Lossy transforms are only ever applied by the engine after the complete
 *    original has been saved through the host's spill store; the replacement
 *    carries the recovery path.
 *  - Every replacement must pass a never-worse gate (see passesLossyGate).
 *  - Nothing here calls a model or performs I/O.
 */

export const TOOL_NAME = 'token_thrift';
export const MARKER_PREFIX = '[token-thrift]';
export const JSON_WRAP_KEY = '__token_thrift__';
export const TABLE_KEY = '__token_thrift_table__';
export const OMITTED_ITEMS_KEY = '__thrift_omitted_items__';
export const OMITTED_KEYS_KEY = '__thrift_omitted_keys__';

export const DEFAULTS = Object.freeze({
  enabled: true,
  maxResultTokens: 1600,
  minSavedTokens: 100,
  minLosslessSavedTokens: 8,
  keepRatio: 0.8,
  headRatio: 0.55,
  maxErrorLines: 20,
  errorLineMaxChars: 240,
  keepErrorResults: true,
  skipTools: Object.freeze(['read', 'read_image', 'skill', TOOL_NAME]),
  losslessJson: true,
  tabularJson: true,
  tabularMinRows: 8,
  tabularMinSavedTokens: 40,
  dedupe: true,
  dedupeWindowMs: 120000,
  dedupeMinTokens: 60,
  adaptive: true,
  highPressure: 0.6,
  lowPressure: 0.25,
  highFactor: 0.5,
  lowFactor: 1.5,
  maxSpillChars: 2000000,
  verbose: false,
});

function numberIn(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function intIn(value, fallback, min, max) {
  return Math.round(numberIn(value, fallback, min, max));
}

function boolOr(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

/**
 * Merge user config over defaults, clamping numeric values instead of throwing.
 * @param {Record<string, unknown> | undefined | null} raw
 */
export function normalizeConfig(raw) {
  const r = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const d = DEFAULTS;
  const skip = Array.isArray(r.skipTools)
    ? [...new Set(r.skipTools.filter((x) => typeof x === 'string' && x.length > 0))]
    : [...d.skipTools];
  if (!skip.includes(TOOL_NAME)) skip.push(TOOL_NAME);
  const lowPressure = numberIn(r.lowPressure, d.lowPressure, 0, 0.9);
  const highPressure = numberIn(r.highPressure, d.highPressure, 0.1, 0.99);
  return {
    enabled: boolOr(r.enabled, d.enabled),
    maxResultTokens: intIn(r.maxResultTokens, d.maxResultTokens, 200, 200000),
    minSavedTokens: intIn(r.minSavedTokens, d.minSavedTokens, 0, 100000),
    minLosslessSavedTokens: intIn(r.minLosslessSavedTokens, d.minLosslessSavedTokens, 1, 100000),
    keepRatio: numberIn(r.keepRatio, d.keepRatio, 0.1, 0.95),
    headRatio: numberIn(r.headRatio, d.headRatio, 0.1, 0.9),
    maxErrorLines: intIn(r.maxErrorLines, d.maxErrorLines, 0, 100),
    errorLineMaxChars: intIn(r.errorLineMaxChars, d.errorLineMaxChars, 60, 2000),
    keepErrorResults: boolOr(r.keepErrorResults, d.keepErrorResults),
    skipTools: skip,
    losslessJson: boolOr(r.losslessJson, d.losslessJson),
    tabularJson: boolOr(r.tabularJson, d.tabularJson),
    tabularMinRows: intIn(r.tabularMinRows, d.tabularMinRows, 3, 10000),
    tabularMinSavedTokens: intIn(r.tabularMinSavedTokens, d.tabularMinSavedTokens, 0, 100000),
    dedupe: boolOr(r.dedupe, d.dedupe),
    dedupeWindowMs: intIn(r.dedupeWindowMs, d.dedupeWindowMs, 0, 86400000),
    dedupeMinTokens: intIn(r.dedupeMinTokens, d.dedupeMinTokens, 1, 100000),
    adaptive: boolOr(r.adaptive, d.adaptive),
    lowPressure,
    highPressure: Math.max(highPressure, lowPressure + 0.01),
    highFactor: numberIn(r.highFactor, d.highFactor, 0.1, 1),
    lowFactor: numberIn(r.lowFactor, d.lowFactor, 1, 3),
    maxSpillChars: intIn(r.maxSpillChars, d.maxSpillChars, 1000, 50000000),
    verbose: boolOr(r.verbose, d.verbose),
  };
}

// Wide characters (CJK, kana, hangul, fullwidth forms, emoji) cost about one
// token each; other code points cost about 0.26 token each. This deliberately
// over-estimates CJK relative to the host's chars/4 heuristic, so Chinese
// output is not left oversized by an ASCII-tuned budget.
const WIDE_RE = /[\u1100-\u115F\u2E80-\u303E\u3041-\u33FF\u3400-\u4DBF\u4E00-\u9FFF\uA000-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6\u{1F300}-\u{1FAFF}\u{20000}-\u{3FFFD}]/gu;
const SURROGATE_PAIR_RE = /[\uD800-\uDBFF][\uDC00-\uDFFF]/g;

/** Heuristic token estimate for one text string. */
export function estimateTokens(text) {
  if (typeof text !== 'string' || text.length === 0) return 0;
  const wide = text.match(WIDE_RE)?.length ?? 0;
  const pairs = text.match(SURROGATE_PAIR_RE)?.length ?? 0;
  const codePoints = text.length - pairs;
  return Math.max(1, Math.ceil(wide + (codePoints - wide) * 0.26));
}

/** True when the text already carries Token Thrift's own markers. */
export function isOwnOutput(text) {
  return typeof text === 'string' && (text.includes(MARKER_PREFIX) || text.includes(JSON_WRAP_KEY));
}

/** True when another plugin's compression marker is present; do not double-process. */
export function hasForeignNotice(text) {
  if (typeof text !== 'string') return false;
  return text.includes('[... tool result middle pruned ...]')
    || text.includes('(Omitted ') && text.includes('Full formatted result stored at:')
    || text.includes('[save-token #');
}

/** Never-worse gate: substantial relative reduction plus an absolute saving floor. */
export function passesLossyGate(beforeTokens, candidate, cfg) {
  const afterTokens = estimateTokens(candidate);
  if (afterTokens >= beforeTokens) return false;
  if (afterTokens > beforeTokens * cfg.keepRatio) return false;
  if (beforeTokens - afterTokens < cfg.minSavedTokens) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Lossless transforms
// ---------------------------------------------------------------------------

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPrimitive(value) {
  return value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

function isUniformFlatTable(rows, minRows) {
  if (!Array.isArray(rows) || rows.length < minRows) return false;
  const first = rows[0];
  if (!isPlainObject(first)) return false;
  const cols = Object.keys(first);
  if (cols.length === 0) return false;
  const colSet = new Set(cols);
  for (const row of rows) {
    if (!isPlainObject(row)) return false;
    const keys = Object.keys(row);
    if (keys.length !== cols.length) return false;
    for (const key of keys) {
      if (!colSet.has(key) || !isPrimitive(row[key])) return false;
    }
  }
  return true;
}

function encodeTables(value, cfg, depth) {
  if (depth > 48) return value;
  if (Array.isArray(value)) {
    if (isUniformFlatTable(value, cfg.tabularMinRows)) {
      const cols = Object.keys(value[0]);
      return {
        [TABLE_KEY]: {
          cols,
          rows: value.map((row) => cols.map((col) => row[col])),
        },
      };
    }
    let changed = false;
    const out = value.map((item) => {
      const next = encodeTables(item, cfg, depth + 1);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? out : value;
  }
  if (isPlainObject(value)) {
    let changed = false;
    const out = {};
    for (const key of Object.keys(value)) {
      const next = encodeTables(value[key], cfg, depth + 1);
      if (next !== value[key]) changed = true;
      // defineProperty keeps an own "__proto__" key as data instead of
      // triggering the prototype setter (which would silently drop it).
      Object.defineProperty(out, key, {
        value: next,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return changed ? out : value;
  }
  return value;
}

/**
 * Remove formatting whitespace outside JSON strings with a lexical scan. Every
 * other character — string escapes, number literals, duplicate keys — is kept
 * byte-for-byte, so this never rounds big integers or rewrites `1.50`/`1e3`.
 */
export function minifyJsonWhitespace(text) {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; out += ch; continue; }
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') continue;
    out += ch;
  }
  return out;
}

/**
 * True when any number literal in the text would not survive a
 * `JSON.parse` -> `JSON.stringify` round trip token-for-token: unsafe integers
 * (> 2^53 - 1), non-canonical spellings such as `1.50` or `1e3`, `-0`, or
 * overflowing exponents. Parsed-value transforms (table encoding, JSON digest)
 * must be skipped for such documents; whitespace minification is still safe.
 */
export function hasUnsafeJsonNumbers(text) {
  const n = text.length;
  let i = 0;
  let inString = false;
  let escaped = false;
  while (i < n) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (ch === '"') { inString = true; i++; continue; }
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      let j = i;
      if (text[j] === '-') j++;
      while (j < n && text[j] >= '0' && text[j] <= '9') j++;
      if (text[j] === '.') {
        j++;
        while (j < n && text[j] >= '0' && text[j] <= '9') j++;
      }
      if (text[j] === 'e' || text[j] === 'E') {
        j++;
        if (text[j] === '+' || text[j] === '-') j++;
        while (j < n && text[j] >= '0' && text[j] <= '9') j++;
      }
      const token = text.slice(i, j);
      const value = Number(token);
      if (!Number.isFinite(value) || JSON.stringify(value) !== token) return true;
      i = j;
      continue;
    }
    i++;
  }
  return false;
}

/**
 * Re-encode a whole-document JSON object/array into a strictly smaller form.
 * Returns `{ text, kind }` or null. Both candidates remain valid JSON.
 *  - json-compact: formatting whitespace removed by a lexer (byte-faithful).
 *  - json-table: uniform flat-object arrays become `{__token_thrift_table__:{cols,rows}}`.
 *    This preserves the information but changes the parsed shape; decode the
 *    table with its `cols` header to recover the original array. It is only
 *    attempted when every number literal round-trips exactly.
 */
export function tryLossless(text, cfg) {
  if (!cfg || (!cfg.losslessJson && !cfg.tabularJson)) return null;
  const trimmed = text.trim();
  if (trimmed.length < 48) return null;
  const first = trimmed[0];
  if (first !== '{' && first !== '[') return null;
  let minified;
  try {
    JSON.parse(trimmed);
    minified = minifyJsonWhitespace(trimmed);
    JSON.parse(minified);
  } catch { return null; }
  if (minified === null || minified.length === 0 || (minified[0] !== '{' && minified[0] !== '[')) return null;
  const originalTokens = estimateTokens(text);
  let best = null;
  const consider = (candidate, kind, minSave) => {
    if (typeof candidate !== 'string') return;
    const tokens = estimateTokens(candidate);
    if (originalTokens - tokens < minSave) return;
    if (best === null || tokens < estimateTokens(best.text)) best = { text: candidate, kind };
  };
  if (cfg.losslessJson) consider(minified, 'json-compact', cfg.minLosslessSavedTokens);
  if (cfg.tabularJson && !hasUnsafeJsonNumbers(minified)) {
    try {
      const value = JSON.parse(minified);
      if (value !== null && typeof value === 'object') {
        const encoded = encodeTables(value, cfg, 0);
        if (encoded !== value) {
          consider(
            JSON.stringify(encoded),
            'json-table',
            Math.max(cfg.minLosslessSavedTokens, cfg.tabularMinSavedTokens),
          );
        }
      }
    } catch { /* pathological nesting: keep the other candidates */ }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Lossy JSON pruning (output stays valid JSON)
// ---------------------------------------------------------------------------

function truncateJsonString(str, budget) {
  const full = JSON.stringify(str);
  if (estimateTokens(full) <= budget) return full;
  const cps = Array.from(str);
  let lo = 0;
  let hi = cps.length;
  let best = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const omitted = cps.length - mid;
    const candidate = JSON.stringify(
      cps.slice(0, mid).join('') + (omitted > 0 ? `…[thrift: +${omitted} chars omitted]` : ''),
    );
    if (estimateTokens(candidate) <= budget) { best = candidate; lo = mid + 1; } else hi = mid - 1;
  }
  if (best !== null) return best;
  const minimal = JSON.stringify('…');
  return estimateTokens(minimal) <= budget ? minimal : null;
}

const MAX_JSON_DEPTH = 32;

/**
 * Serialize a JSON value as compact JSON whose estimated token count is at most
 * `budget`, keeping the beginning of objects/arrays/strings and recording what
 * was omitted. Returns null when nothing meaningful fits.
 */
function pruneNodeToText(value, budget, depth) {
  if (budget <= 0) return null;
  if (value === null || typeof value === 'number' || typeof value === 'boolean') {
    const text = JSON.stringify(value);
    return estimateTokens(text) <= budget ? text : null;
  }
  if (typeof value === 'string') return truncateJsonString(value, budget);
  if (depth > MAX_JSON_DEPTH) {
    const text = JSON.stringify('…[thrift: nesting limit]');
    return estimateTokens(text) <= budget ? text : null;
  }
  if (Array.isArray(value)) {
    const total = value.length;
    if (total === 0) return estimateTokens('[]') <= budget ? '[]' : null;
    if (budget < 4) return null;
    const markerFor = (n) => `{"${OMITTED_ITEMS_KEY}":${n}}`;
    // Attempt to keep every item without reserving an omission marker.
    const fullTry = [];
    let fullUsed = 0;
    let fitsAll = true;
    for (let i = 0; i < total; i++) {
      const comma = i > 0 ? 1 : 0;
      const room = budget - 2 - fullUsed - comma;
      if (room < 1) { fitsAll = false; break; }
      const piece = pruneNodeToText(value[i], room, depth + 1);
      if (piece === null) { fitsAll = false; break; }
      const cost = estimateTokens(piece) + comma;
      if (fullUsed + cost > budget - 2) { fitsAll = false; break; }
      fullTry.push(piece);
      fullUsed += cost;
    }
    if (fitsAll) {
      const joined = '[' + fullTry.join(',') + ']';
      if (estimateTokens(joined) <= budget) return joined;
    }
    const worstMarker = estimateTokens(',' + markerFor(total));
    const itemAvail = budget - 2 - worstMarker;
    if (itemAvail < 0) {
      const only = '[' + markerFor(total) + ']';
      return estimateTokens(only) <= budget ? only : null;
    }
    const kept = [];
    let used = 0;
    for (let i = 0; i < total; i++) {
      const comma = kept.length > 0 ? 1 : 0;
      const room = itemAvail - used - comma;
      if (room < 1) break;
      const piece = pruneNodeToText(value[i], room, depth + 1);
      if (piece === null) break;
      const cost = estimateTokens(piece) + comma;
      if (used + cost > itemAvail) break;
      kept.push(piece);
      used += cost;
    }
    const omitted = total - kept.length;
    if (omitted === 0) return '[' + kept.join(',') + ']';
    return '[' + (kept.length ? kept.join(',') + ',' : '') + markerFor(omitted) + ']';
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length === 0) return estimateTokens('{}') <= budget ? '{}' : null;
    if (budget < 4) return null;
    const markerKeyText = JSON.stringify(OMITTED_KEYS_KEY);
    // Attempt to keep every key without reserving an omission marker.
    const fullTry = [];
    let fullUsed = 0;
    let fitsAll = true;
    for (let i = 0; i < keys.length; i++) {
      const keyPart = JSON.stringify(keys[i]) + ':';
      const keyCost = estimateTokens(keyPart);
      const comma = i > 0 ? 1 : 0;
      const room = budget - 2 - fullUsed - comma - keyCost;
      if (room < 1) { fitsAll = false; break; }
      const piece = pruneNodeToText(value[keys[i]], room, depth + 1);
      if (piece === null) { fitsAll = false; break; }
      const cost = estimateTokens(keyPart + piece) + comma;
      if (fullUsed + cost > budget - 2) { fitsAll = false; break; }
      fullTry.push(keyPart + piece);
      fullUsed += cost;
    }
    if (fitsAll) {
      const joined = '{' + fullTry.join(',') + '}';
      if (estimateTokens(joined) <= budget) return joined;
    }
    const worstMarker = estimateTokens(',' + markerKeyText + ':' + String(keys.length));
    const itemAvail = budget - 2 - worstMarker;
    if (itemAvail < 0) {
      const only = '{' + markerKeyText + ':' + keys.length + '}';
      return estimateTokens(only) <= budget ? only : null;
    }
    const kept = [];
    let used = 0;
    for (const key of keys) {
      const keyPart = JSON.stringify(key) + ':';
      const keyCost = estimateTokens(keyPart);
      const comma = kept.length > 0 ? 1 : 0;
      const room = itemAvail - used - comma - keyCost;
      if (room < 1) break;
      const piece = pruneNodeToText(value[key], room, depth + 1);
      if (piece === null) break;
      const cost = estimateTokens(keyPart + piece) + comma;
      if (used + cost > itemAvail) break;
      kept.push(keyPart + piece);
      used += cost;
    }
    const omitted = keys.length - kept.length;
    if (omitted === 0) return '{' + kept.join(',') + '}';
    return '{' + (kept.length ? kept.join(',') + ',' : '') + markerKeyText + ':' + omitted + '}';
  }
  return null;
}

/**
 * Build a recoverable JSON digest of `text` within `budgetTokens`.
 * The digest is always valid JSON:
 *   {"__token_thrift__":{"trimmed":true,"full_result":"<path>","omitted_from":"json"},
 *    "data": <prefix-preserving pruned value>}
 * Returns the new text, or null when the input is not a JSON object/array or
 * cannot fit the budget.
 */
export function planJsonPrune(text, cfg, budgetTokens, recoveryPath) {
  // A parse/stringify digest can silently round unsafe integers or rewrite
  // non-canonical number spellings. Never do that: fall back to the text
  // window for such documents (whitespace minification stays lexical).
  if (hasUnsafeJsonNumbers(text)) return null;
  let value;
  try { value = JSON.parse(text); } catch { return null; }
  if (value === null || typeof value !== 'object') return null;
  const prefix = '{"__token_thrift__":{"trimmed":true,"full_result":'
    + JSON.stringify(recoveryPath ?? '') + '},"data":';
  const tail = '}';
  const overhead = estimateTokens(prefix + tail) + 1;
  for (let attempt = 0; attempt < 7; attempt++) {
    const target = Math.floor(budgetTokens * Math.pow(0.86, attempt));
    const dataBudget = target - overhead - 1;
    if (dataBudget < 8) break;
    let dataText;
    try { dataText = pruneNodeToText(value, dataBudget, 0); } catch { return null; }
    if (dataText === null || dataText === undefined) continue;
    const out = prefix + dataText + tail;
    if (estimateTokens(out) <= budgetTokens) return out;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Lossy text pruning (line-aware, error lines rescued)
// ---------------------------------------------------------------------------

const ERROR_LINE_RE = /(?:\berror\b|\bfatal\b|\bpanic\b|traceback|\bexception\b|\bfailed\b|\bfailure\b|timed? ?out|\brefused\b|\bdenied\b|ENOENT|EACCES|segfault|\bFAIL(?:ED)?\b|\bERR!|\b(?:Type|Reference|Syntax|Range|Assertion)Error\b|exit (?:code|status) [1-9]\d*)/i;

function clipLine(line, max) {
  const t = line.length > max ? line.slice(0, max) + '…' : line;
  return t;
}

function footerFor(trimmedDraftTokens, recoveryPath) {
  if (recoveryPath) {
    return `\n${MARKER_PREFIX} trimmed to ~${trimmedDraftTokens} est. tokens to stay within budget. Full original saved at: ${recoveryPath} — use read with offset/limit or grep on that path to inspect it.`;
  }
  return `\n${MARKER_PREFIX} trimmed to ~${trimmedDraftTokens} est. tokens to stay within budget.`;
}

function buildCharWindow(text, cfg, budgetTokens, recoveryPath, totalTokens, finalFooter) {
  const density = text.length / Math.max(1, totalTokens);
  const keepChars = Math.floor(budgetTokens * density * 0.8);
  if (keepChars < 32) return null;
  const cps = Array.from(text);
  if (cps.length <= keepChars + 16) return null;
  const headLen = Math.max(0, Math.floor(keepChars * cfg.headRatio));
  const tailLen = Math.max(0, keepChars - headLen);
  if (headLen + tailLen >= cps.length) return null;
  const head = cps.slice(0, headLen).join('');
  const tail = cps.slice(cps.length - tailLen).join('');
  const omitted = cps.length - headLen - tailLen;
  const marker = `\n[... ${MARKER_PREFIX} omitted ${omitted} chars from the middle ...]\n`;
  return head + marker + tail + finalFooter(estimateTokens(head + tail));
}

function buildTextPlanOnce(text, cfg, budgetTokens, recoveryPath, totalTokens) {
  const lines = text.split(/\r?\n/);
  const density = text.length / Math.max(1, totalTokens);
  const keepChars = Math.floor(budgetTokens * density * 0.82);
  const maxErrorChars = cfg.errorLineMaxChars;
  const footerOf = (draftTokens) => footerFor(draftTokens, recoveryPath) + (recoveryPath ? '\n' : '');

  if (lines.length < 4 || keepChars < 48) {
    return buildCharWindow(text, cfg, budgetTokens, recoveryPath, totalTokens, (d) => footerOf(d));
  }

  // Reserve room for error lines rescued from the omitted middle.
  const errorBudget = cfg.maxErrorLines > 0 ? Math.floor(keepChars * 0.22) : 0;
  const bodyBudget = keepChars - errorBudget;
  const headBudget = Math.floor(bodyBudget * cfg.headRatio);
  const tailBudget = bodyBudget - headBudget;

  let headCount = 0;
  let used = 0;
  while (headCount < lines.length - 1) {
    const cost = lines[headCount].length + 1;
    if (used + cost > headBudget) break;
    used += cost;
    headCount++;
  }
  let tailCount = 0;
  used = 0;
  while (tailCount < lines.length - 1) {
    const cost = lines[lines.length - 1 - tailCount].length + 1;
    if (used + cost > tailBudget) break;
    used += cost;
    tailCount++;
  }
  while (headCount + tailCount >= lines.length) {
    if (tailCount > 0) tailCount--;
    else if (headCount > 0) headCount--;
    else break;
  }
  if (headCount === 0 && tailCount === 0) {
    return buildCharWindow(text, cfg, budgetTokens, recoveryPath, totalTokens, (d) => footerOf(d));
  }

  const omittedFrom = headCount;
  const omittedTo = lines.length - tailCount; // exclusive
  const omittedCount = omittedTo - omittedFrom;
  if (omittedCount <= 0) {
    return buildCharWindow(text, cfg, budgetTokens, recoveryPath, totalTokens, (d) => footerOf(d));
  }

  let omittedChars = 0;
  for (let i = omittedFrom; i < omittedTo; i++) omittedChars += lines[i].length + 1;
  const headLines = lines.slice(0, headCount);
  const tailLines = lines.slice(omittedTo);

  // Collect error-like lines from the omitted middle, in original order.
  const errorLines = [];
  if (cfg.maxErrorLines > 0 && errorBudget > 0) {
    let errorChars = 0;
    for (let i = omittedFrom; i < omittedTo && errorLines.length < cfg.maxErrorLines; i++) {
      const line = lines[i];
      if (line.length === 0 || !ERROR_LINE_RE.test(line)) continue;
      const entry = `  L${i + 1}: ${clipLine(line.trim(), maxErrorChars)}`;
      if (errorChars + entry.length + 1 > errorBudget) break;
      errorChars += entry.length + 1;
      errorLines.push(entry);
    }
  }

  const marker = `[... ${MARKER_PREFIX} omitted lines L${omittedFrom + 1}-L${omittedTo} (${omittedCount} lines, ${omittedChars} chars) from the middle; ${errorLines.length} error-like line(s) rescued below ...]`;
  const parts = [];
  if (headLines.length) parts.push(headLines.join('\n'));
  parts.push(marker);
  if (errorLines.length) parts.push(errorLines.join('\n'));
  if (tailLines.length) parts.push(tailLines.join('\n'));
  const body = parts.join('\n');
  const draftTokens = estimateTokens(body);
  const out = body + '\n' + footerOf(draftTokens);
  return out;
}

/**
 * Build a lossy line-window plan for non-JSON text. Lines from the head and tail
 * are kept, error-like lines in the omitted middle are rescued with their
 * original line numbers, and a recovery footer names the spill path.
 * Returns the planned text or null.
 */
export function planLinePrune(text, cfg, budgetTokens, recoveryPath) {
  const totalTokens = estimateTokens(text);
  if (totalTokens <= budgetTokens) return null;
  for (let attempt = 0; attempt < 8; attempt++) {
    const target = Math.floor(budgetTokens * Math.pow(0.86, attempt));
    if (target < 32) break;
    let plan;
    try { plan = buildTextPlanOnce(text, cfg, target, recoveryPath, totalTokens); } catch { return null; }
    if (plan === null || typeof plan !== 'string' || plan.length === 0) continue;
    if (estimateTokens(plan) <= budgetTokens) return plan;
  }
  return null;
}

/**
 * Format the dedupe notice for a repeated identical tool result. The caller
 * only folds when it can provide a readable spill locator for the full text.
 */
export function dedupeNotice(ageSeconds, originalTokens, locator, earlierTool) {
  const source = earlierTool ? `the earlier "${earlierTool}" result` : 'an earlier tool result';
  const recovery = locator
    ? ` Full original saved at: ${locator} — use read with offset/limit or grep on that path to inspect it.`
    : '';
  return `${MARKER_PREFIX} Duplicate result omitted: identical to ${source} from ${ageSeconds}s ago in this session (${originalTokens} est. tokens).${recovery}`;
}
