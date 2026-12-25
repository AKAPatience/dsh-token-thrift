/**
 * Synthetic demonstration of Token Thrift transforms. These fixtures are
 * generated here; they are not a measurement of any real session or provider
 * bill. Run with: node scripts/bench.mjs
 */
import { createEngine } from '../engine.mjs';
import { estimateTokens } from '../core.mjs';

const SPILL = 'C:\\Temp\\dsh-spill\\session-demo\\abc123-tool.txt';
const saved = [];
const spill = {
  async saveText(input) {
    saved.push(input);
    return { locator: SPILL, bytes: Buffer.byteLength(input.content, 'utf8'), retrievalHint: 'read it' };
  },
};
const clock = { t: 1_000_000 };
const engine = createEngine({}, { now: () => clock.t, getSpill: () => spill, getMeter: () => undefined, logger: { info() {}, warn: console.warn } });
const exec = (tool) => ({ name: tool, callId: 'call-' + saved.length, signal: new AbortController().signal, agent: { session: { header: { id: 'demo' } } } });
const result = (text) => ({ isError: false, content: [{ type: 'text', text }] });

// 1. Pretty-printed uniform API records (lossless table encoding).
const apiRows = Array.from({ length: 300 }, (_, i) => ({
  id: i + 1,
  sku: `SKU-${String(i + 1).padStart(4, '0')}`,
  name: `Product ${i + 1}`,
  price: Number((9.99 + (i % 40) * 1.5).toFixed(2)),
  stock: (i * 37) % 500,
  active: i % 3 !== 0,
}));
const apiPretty = JSON.stringify({ total: 300, page: 1, items: apiRows }, null, 2);

// 2. Verbose nested JSON payload (JSON-aware prune).
const nested = {
  query: 'orders over the last 90 days',
  generatedAt: '2026-12-20T10:00:00Z',
  summary: { rows: 400, note: 'Reconciliation report. '.repeat(40) },
  orders: Array.from({ length: 400 }, (_, i) => ({
    orderId: `ORD-${String(100000 + i)}`,
    customer: { id: i % 97, name: `Customer ${i % 97}`, tier: i % 5 === 0 ? 'gold' : 'standard' },
    lines: Array.from({ length: 3 }, (_, j) => ({ sku: `SKU-${j}-${i % 30}`, qty: 1 + (i + j) % 4, unitPrice: 12.5 + j })),
    memo: `Manual review note for order ${i}: ` + 'checked against ledger entries; no discrepancy found. '.repeat(3),
  })),
};
const nestedText = JSON.stringify(nested, null, 2);

// 3. Long build log with an error buried in the middle (line-window prune).
const logLines = [];
for (let i = 1; i <= 800; i++) {
  if (i === 250) logLines.push('ERROR [worker-7] connection refused while processing job 250');
  else if (i === 251) logLines.push('Traceback (most recent call last):');
  else logLines.push(`2026-12-20T10:00:${String(i % 60).padStart(2, '0')} INFO worker-7 processed job ${i} payload=${'x'.repeat(28)}`);
}
const logText = logLines.join('\n');

const rows = [];
async function run(label, tool, text) {
  const before = estimateTokens(text);
  const out = await engine.handle(exec(tool), result(text), { kind: 'accept' });
  const after = estimateTokens(out.content[0].text);
  rows.push({ label, before, after, saved: before - after, pct: ((before - after) / before * 100).toFixed(1) });
}

await run('pretty API JSON (300 rows, lossless table)', 'mcp_api', apiPretty);
await run('nested JSON report (400 orders, JSON digest)', 'web_fetch', nestedText);
const logRepeatBefore = estimateTokens(logText);
saved.length = 0; // reset spill counter for the log's first occurrence
await run('800-line build log (text window + error rescue)', 'pwsh', logText);
clock.t += 12_000;
await run('same build log returned again (dedupe pointer)', 'pwsh', logText);

console.log('fixture'.padEnd(54), 'before'.padStart(8), 'after'.padStart(8), 'saved'.padStart(8), 'pct'.padStart(7));
for (const r of rows) {
  console.log(r.label.padEnd(54), String(r.before).padStart(8), String(r.after).padStart(8), String(r.saved).padStart(8), (r.pct + '%').padStart(7));
}
console.log('\nStatus:', JSON.stringify(engine.status('demo'), null, 1));
console.log('\nSpill files written:', saved.length, '| first spill bytes:', saved[0]?.content.length);
console.log('Log first-occurrence estimate was', logRepeatBefore, 'est. tokens');
const parsedDigest = JSON.parse((await (async () => {
  const e = createEngine({}, { now: () => clock.t, getSpill: () => spill, getMeter: () => undefined });
  return e.handle(exec('web_fetch'), result(nestedText), { kind: 'accept' });
})()).content[0].text);
console.log('JSON digest still parseable:', Boolean(parsedDigest.__token_thrift__?.trimmed), '| omitted marker count:', parsedDigest.data.orders.find((o) => o && o.__thrift_omitted_items__)?.__thrift_omitted_items__);
