import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TABLE_KEY,
  TOOL_NAME,
  dedupeNotice,
  estimateTokens,
  hasForeignNotice,
  hasUnsafeJsonNumbers,
  isOwnOutput,
  minifyJsonWhitespace,
  normalizeConfig,
  passesLossyGate,
  planJsonPrune,
  planLinePrune,
  tryLossless,
} from '../core.mjs';

const cfg = (overrides = {}) => normalizeConfig(overrides);

function makeLog(lines = 800) {
  const out = [];
  for (let i = 1; i <= lines; i++) {
    if (i === 250) out.push('ERROR [worker-7] connection refused while processing job 250');
    else if (i === 251) out.push('Traceback (most recent call last):');
    else if (i === 400) out.push('2026-12-20 WARN retrying batch 400 with backoff');
    else out.push(`2026-12-20T10:00:${String(i % 60).padStart(2, '0')} INFO worker-7 processed job ${i} payload=${'x'.repeat(20)}`);
  }
  return out.join('\n');
}

test('estimateTokens grows with ASCII and wide text', () => {
  assert.equal(estimateTokens(''), 0);
  assert.ok(estimateTokens('a'.repeat(400)) > estimateTokens('a'.repeat(40)));
  const wide = estimateTokens('中文测试'.repeat(20));
  const ascii = estimateTokens('a'.repeat(80));
  assert.ok(wide > ascii * 3, `wide=${wide} ascii=${ascii}`);
});

test('normalizeConfig applies defaults and clamps out-of-range values', () => {
  const d = cfg();
  assert.equal(d.maxResultTokens, 1600);
  assert.equal(d.keepRatio, 0.8);
  assert.ok(d.skipTools.includes('read'));
  assert.ok(d.skipTools.includes(TOOL_NAME));
  const c = cfg({ maxResultTokens: 5, keepRatio: 99, headRatio: -1, skipTools: ['glob', 'glob', 3, ''], enabled: 'yes' });
  assert.equal(c.maxResultTokens, 200);
  assert.equal(c.keepRatio, 0.95);
  assert.equal(c.headRatio, 0.1);
  assert.deepEqual(c.skipTools, ['glob', TOOL_NAME]);
  assert.equal(c.enabled, true);
  assert.equal(cfg(null).maxResultTokens, 1600);
  assert.equal(cfg('nonsense').maxResultTokens, 1600);
});

test('lossless: pretty JSON is compacted and remains equivalent', () => {
  const value = { users: [{ id: 1, name: '甲', tags: ['a'] }, { id: 2, name: '乙', tags: ['b', 'c'] }], note: '中文说明'.repeat(20) };
  const pretty = JSON.stringify(value, null, 2);
  const result = tryLossless(pretty, cfg({ tabularJson: false }));
  assert.ok(result);
  assert.equal(result.kind, 'json-compact');
  assert.deepEqual(JSON.parse(result.text), value);
  assert.ok(estimateTokens(result.text) < estimateTokens(pretty));
});

test('lossless: big integers and non-canonical numbers are never rounded or rewritten', () => {
  // 9007199254740993 is not representable as a JS number; JSON.parse would round it.
  const rows = Array.from({ length: 20 }, (_, i) => ({ id: '9007199254740993', seq: i, name: `snowflake-${i}`, flag: true }));
  const pretty = JSON.stringify(rows, null, 2).replace('"id": "9007199254740993"', '"id": 9007199254740993');
  const result = tryLossless(pretty, cfg());
  assert.ok(result);
  assert.equal(result.kind, 'json-compact', 'parsed table encoding must be skipped for unsafe integers');
  assert.ok(!result.text.includes(TABLE_KEY));
  assert.ok(result.text.includes('"id":9007199254740993,'));
  // A parsed digest would round the id, so JSON pruning refuses and the engine
  // falls back to the text window instead.
  assert.equal(hasUnsafeJsonNumbers(result.text), true);
  assert.equal(planJsonPrune(result.text, cfg(), 200, '/tmp/spill.txt'), null);
  // Already-compact document with an unsafe integer: no lossless change at all.
  assert.equal(tryLossless(result.text, cfg()), null);
});

test('minifier preserves strings, escapes, duplicate keys and number literals byte-for-byte', () => {
  const original = '{\n  "note": "keep  double spaces, {braces}, \\"quote\\" and \\\\ backslash",\n  "big": 9007199254740993,\n  "spread": 1.50,\n  "exp": 1e3,\n  "negzero": -0,\n  "dup": 1,\n  "dup": 2\n}';
  const mini = minifyJsonWhitespace(original);
  assert.equal(mini, '{"note":"keep  double spaces, {braces}, \\"quote\\" and \\\\ backslash","big":9007199254740993,"spread":1.50,"exp":1e3,"negzero":-0,"dup":1,"dup":2}');
  assert.doesNotThrow(() => JSON.parse(mini));
  assert.equal(hasUnsafeJsonNumbers(mini), true);
  // Ordinary canonical numbers are safe.
  assert.equal(hasUnsafeJsonNumbers('{"a":1,"b":-2.5,"c":1e-7,"d":[0,true,null]}'), false);
  assert.equal(hasUnsafeJsonNumbers('{"text":"9007199254740993 inside a string is fine"}'), false);
  const kept = tryLossless(original, cfg({ minLosslessSavedTokens: 1 }));
  assert.ok(kept && kept.kind === 'json-compact');
  assert.ok(kept.text.includes('9007199254740993'));
  assert.ok(kept.text.includes('1.50'));
  assert.ok(kept.text.includes('1e3'));
  assert.ok(kept.text.includes('-0'));
});

test('lossless: uniform flat rows become a compact table', () => {
  const rows = Array.from({ length: 200 }, (_, i) => ({
    id: i, name: `item-${i}`, price: i * 1.5, active: i % 2 === 0, note: null,
  }));
  const pretty = JSON.stringify(rows, null, 2);
  const result = tryLossless(pretty, cfg());
  assert.ok(result);
  assert.equal(result.kind, 'json-table');
  assert.ok(estimateTokens(result.text) < estimateTokens(pretty) * 0.6);
  const parsed = JSON.parse(result.text);
  assert.deepEqual(parsed, {
    [TABLE_KEY]: {
      cols: ['id', 'name', 'price', 'active', 'note'],
      rows: rows.map((r) => [r.id, r.name, r.price, r.active, r.note]),
    },
  });
});

test('lossless: tables are found inside nested objects and arrays', () => {
  const rows = Array.from({ length: 30 }, (_, i) => ({ id: i, title: `row ${i}`, ok: true }));
  const value = { total: 30, pages: [{ items: rows }] };
  const pretty = JSON.stringify(value, null, 2);
  const result = tryLossless(pretty, cfg());
  assert.ok(result);
  assert.equal(result.kind, 'json-table');
  const parsed = JSON.parse(result.text);
  assert.equal(parsed.total, 30);
  assert.equal(parsed.pages[0].items[TABLE_KEY].rows.length, 30);
  assert.equal(parsed.pages[0].items[TABLE_KEY].cols[1], 'title');
});

test('lossless: an own "__proto__" key survives table encoding inside a parent object', () => {
  const rows = Array.from({ length: 12 }, (_, i) => JSON.parse(`{"id":${i},"name":"item-${i}","price":${i}.5,"active":true}`));
  const value = JSON.parse(`{"__proto__":"keep-me","items":${JSON.stringify(rows)}}`);
  const pretty = JSON.stringify(value, null, 2);
  const result = tryLossless(pretty, cfg());
  assert.ok(result);
  assert.equal(result.kind, 'json-table');
  assert.ok(result.text.includes('"__proto__":"keep-me"'));
  const parsed = JSON.parse(result.text);
  assert.equal(Object.getOwnPropertyDescriptor(parsed, '__proto__').value, 'keep-me');
  assert.equal(parsed.items[TABLE_KEY].rows.length, 12);
  assert.deepEqual(parsed.items[TABLE_KEY].cols, ['id', 'name', 'price', 'active']);
});

test('lossless: non-uniform or nested rows fall back to compaction only', () => {
  const rows = Array.from({ length: 20 }, (_, i) => ({ id: i, ...(i % 2 ? { extra: 'yes' } : {}), nested: { deep: [i, i] } }));
  const pretty = JSON.stringify(rows, null, 2);
  const result = tryLossless(pretty, cfg());
  assert.ok(result);
  assert.equal(result.kind, 'json-compact');
  assert.ok(!result.text.includes(TABLE_KEY));
});

test('lossless: skips non-JSON, already-compact, tiny and scalar documents', () => {
  assert.equal(tryLossless('plain text that is not json at all '.repeat(10), cfg()), null);
  assert.equal(tryLossless('{not valid json', cfg()), null);
  assert.equal(tryLossless('"a long string scalar"', cfg()), null);
  assert.equal(tryLossless('42', cfg()), null);
  // Already compact and long enough to pass the length gate: nothing to gain.
  assert.equal(tryLossless(JSON.stringify({ a: 'x'.repeat(200), b: [1, 2, 3] }), cfg()), null);
  assert.equal(tryLossless(JSON.stringify({ a: 1 }, null, 2), cfg()), null);
  assert.equal(tryLossless(JSON.stringify({ a: 'x'.repeat(200) }, null, 2), cfg({ losslessJson: false, tabularJson: false })), null);
});

test('json prune: digest is valid JSON, within budget, and records omissions', () => {
  const items = Array.from({ length: 500 }, (_, i) => ({
    id: i,
    title: `Record ${i} ` + 'lorem ipsum '.repeat(12),
    tags: ['alpha', 'beta', 'gamma'],
  }));
  const original = JSON.stringify({ meta: { count: 500, note: 'n'.repeat(600) }, items }, null, 2);
  const budget = 800;
  const path = 'C:\\Temp\\dsh-spill\\session-abc\\file.txt';
  const out = planJsonPrune(original, cfg(), budget, path);
  assert.ok(out);
  assert.ok(estimateTokens(out) <= budget, `tokens=${estimateTokens(out)} budget=${budget}`);
  const parsed = JSON.parse(out);
  assert.equal(parsed.__token_thrift__.trimmed, true);
  assert.equal(parsed.__token_thrift__.full_result, path);
  assert.equal(parsed.__token_thrift__.omitted_from, undefined);
  assert.ok(Array.isArray(parsed.data.items));
  const marker = parsed.data.items.find((x) => x && typeof x === 'object' && !Array.isArray(x) && '__thrift_omitted_items__' in x);
  assert.ok(marker && marker.__thrift_omitted_items__ > 0);
  const kept = parsed.data.items.filter((x) => !(x && typeof x === 'object' && '__thrift_omitted_items__' in x));
  assert.equal(kept.length + marker.__thrift_omitted_items__, 500);
  assert.equal(parsed.data.items[0].id, 0);
  assert.equal(parsed.data.items[1].id, 1);
  assert.ok(kept.length >= 1);
});

test('json prune: object keys are kept as a prefix and the omitted count is exact', () => {
  const obj = {};
  for (let i = 0; i < 300; i++) obj[`key_${String(i).padStart(3, '0')}`] = `value-${i}-` + 'z'.repeat(30);
  const text = JSON.stringify(obj);
  const out = planJsonPrune(text, cfg(), 500, '/tmp/spill.txt');
  assert.ok(out);
  assert.ok(estimateTokens(out) <= 500);
  const parsed = JSON.parse(out);
  const keys = Object.keys(parsed.data);
  assert.ok(keys.includes('key_000'));
  const omitted = parsed.data.__thrift_omitted_keys__;
  assert.equal(typeof omitted, 'number');
  assert.equal(keys.length - 1 + omitted, 300);
});

test('json prune: over-long strings are truncated with a marker and stay valid JSON', () => {
  const value = { id: 7, text: 'a'.repeat(50000), tail: 'kept?' };
  const out = planJsonPrune(JSON.stringify(value), cfg(), 400, '/tmp/s.txt');
  assert.ok(out);
  assert.ok(estimateTokens(out) <= 400);
  const parsed = JSON.parse(out);
  assert.equal(parsed.data.id, 7);
  assert.ok(parsed.data.text.startsWith('aaa'));
  assert.match(parsed.data.text, /omitted/);
});

test('json prune: pathological nesting neither throws nor overflows', () => {
  let deep = 'x'.repeat(3000);
  for (let i = 0; i < 60; i++) deep = { level: i, child: deep };
  const out = planJsonPrune(JSON.stringify({ root: deep }), cfg(), 500, '/tmp/deep.txt');
  assert.ok(out);
  assert.ok(estimateTokens(out) <= 500);
  assert.doesNotThrow(() => JSON.parse(out));
});

test('json prune: returns null for non-object input', () => {
  assert.equal(planJsonPrune('not json', cfg(), 300, '/tmp/x'), null);
  assert.equal(planJsonPrune('"scalar"', cfg(), 300, '/tmp/x'), null);
  assert.equal(planJsonPrune('12345', cfg(), 300, '/tmp/x'), null);
});

test('line prune: keeps head/tail, rescues error lines with numbers, and fits the budget', () => {
  const text = makeLog(800);
  const budget = 500;
  const path = '/tmp/dsh-spill/session-s1/abc-pwsh.txt';
  const out = planLinePrune(text, cfg({ maxErrorLines: 5 }), budget, path);
  assert.ok(out);
  assert.ok(estimateTokens(out) <= budget, `tokens=${estimateTokens(out)}`);
  assert.ok(out.includes('processed job 1 '));
  assert.ok(out.includes('processed job 800 '));
  assert.ok(out.includes('L250: ERROR [worker-7] connection refused'));
  assert.ok(out.includes('L251: Traceback (most recent call last):'));
  assert.ok(out.includes('[token-thrift] omitted lines'));
  assert.ok(out.includes(path));
  assert.ok(!out.includes('processed job 300 '));
  assert.ok(!out.includes('retrying batch 400'), 'WARN line is not an error line and stays omitted');
});

test('line prune: single long line falls back to a character window', () => {
  const long = 'HEAD-' + 'x'.repeat(60000) + '-TAIL';
  const budget = 400;
  const out = planLinePrune(long, cfg(), budget, '/tmp/spill.txt');
  assert.ok(out);
  assert.ok(estimateTokens(out) <= budget);
  assert.ok(out.startsWith('HEAD-'));
  assert.ok(out.includes('-TAIL'));
  assert.ok(out.includes('omitted') && out.includes('/tmp/spill.txt'));
});

test('line prune: already under budget returns null', () => {
  assert.equal(planLinePrune('short text', cfg(), 500, '/tmp/x'), null);
  assert.equal(planLinePrune(makeLog(5), cfg(), 5000, '/tmp/x'), null);
});

test('line prune: maxErrorLines=0 performs no rescue', () => {
  const out = planLinePrune(makeLog(800), cfg({ maxErrorLines: 0 }), 500, '/tmp/p.txt');
  assert.ok(out);
  assert.ok(!out.includes('L250:'));
  assert.ok(estimateTokens(out) <= 500);
});

test('gates and marker helpers', () => {
  const c = cfg();
  const at = (n) => 'a'.repeat(Math.round(n / 0.26));
  // 1300 -> 1040 is exactly 80% and saves 260: passes.
  assert.equal(passesLossyGate(1300, at(1040), c), true);
  // 1066 / 1300 > 0.8: fails the ratio gate.
  assert.equal(passesLossyGate(1300, at(1066), c), false);
  // tiny absolute saving: fails the floor.
  assert.equal(passesLossyGate(1010, at(1000), c), false);
  // never larger.
  assert.equal(passesLossyGate(1000, at(1000), c), false);
  assert.ok(isOwnOutput('[token-thrift] Duplicate result omitted'));
  assert.ok(isOwnOutput('{"__token_thrift__":{"trimmed":true},"data":[]}'));
  assert.ok(!isOwnOutput('normal output'));
  assert.ok(hasForeignNotice('x\n\n(Omitted 12 bytes. Full formatted result stored at: /tmp/x)\n'));
  assert.ok(hasForeignNotice('head\n\n[... tool result middle pruned ...]\n\ntail'));
  assert.ok(!hasForeignNotice('normal output'));
  const notice = dedupeNotice(12, 300, '/tmp/full-original.txt', 'pwsh');
  assert.match(notice, /12s ago/);
  assert.match(notice, /earlier "pwsh" result/);
  assert.match(notice, /\/tmp\/full-original\.txt/);
});
