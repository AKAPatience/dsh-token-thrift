import test from 'node:test';
import assert from 'node:assert/strict';
import { createEngine } from '../engine.mjs';
import { estimateTokens } from '../core.mjs';

const LOCATOR = 'C:\\Temp\\dsh-spill\\session-s1\\abc-pwsh.txt';

function makeLog(lines = 800) {
  const out = [];
  for (let i = 1; i <= lines; i++) {
    if (i === 250) out.push('ERROR [worker-7] connection refused while processing job 250');
    else if (i === 251) out.push('Traceback (most recent call last):');
    else out.push(`2026-12-20T10:00:${String(i % 60).padStart(2, '0')} INFO worker-7 processed job ${i} payload=${'x'.repeat(20)}`);
  }
  return out.join('\n');
}

function makeSpill({ fail = false, locator = LOCATOR } = {}) {
  const saved = [];
  return {
    saved,
    async saveText(input) {
      if (fail) throw new Error('disk full');
      saved.push(input);
      return { locator, bytes: Buffer.byteLength(input.content, 'utf8'), retrievalHint: 'use read or grep' };
    },
  };
}

function makeExec({ tool = 'pwsh', sessionId = 's1', aborted = false } = {}) {
  const controller = new AbortController();
  if (aborted) controller.abort();
  return {
    name: tool,
    callId: 'call-1',
    signal: controller.signal,
    agent: { session: { header: { id: sessionId } } },
  };
}

const textResult = (text) => ({ isError: false, content: [{ type: 'text', text }] });
const accept = () => ({ kind: 'accept' });

function makeEngine({ config = {}, spill = makeSpill(), meter, clock = { t: 1000 }, logger } = {}) {
  const warns = [];
  const infos = [];
  const engine = createEngine(config, {
    now: () => clock.t,
    getSpill: () => spill,
    getMeter: () => meter,
    logger: logger ?? { warn: (m) => warns.push(m), info: (m) => infos.push(m) },
  });
  return { engine, spill, clock, warns, infos };
}

test('large log is replaced by a recoverable trim and counted', async () => {
  const { engine, spill } = makeEngine({ config: { maxResultTokens: 500, minSavedTokens: 80 } });
  const original = makeLog(800);
  const decision = { kind: 'accept', additionalContexts: [{ role: 'user', content: [] }] };
  const out = await engine.handle(makeExec(), textResult(original), decision);
  assert.notEqual(out, decision);
  assert.equal(out.kind, 'accept');
  assert.deepEqual(out.additionalContexts, decision.additionalContexts);
  assert.equal(out.content.length, 1);
  const shown = out.content[0].text;
  assert.notEqual(shown, original);
  assert.ok(estimateTokens(shown) <= 500);
  assert.ok(shown.includes(LOCATOR));
  assert.ok(shown.includes('L250: ERROR [worker-7] connection refused'));
  assert.equal(spill.saved.length, 1);
  assert.equal(spill.saved[0].content, original, 'the full original is spilled verbatim');
  assert.deepEqual(spill.saved[0].owner, { sessionId: 's1' });
  assert.equal(spill.saved[0].source.kind, 'tool');
  assert.equal(spill.saved[0].source.toolName, 'pwsh');
  assert.equal(spill.saved[0].suggestedName, 'pwsh.txt');

  const status = engine.status('s1');
  assert.equal(status.events, 1);
  assert.equal(status.byKind.compact, 1);
  assert.ok(status.estTokensSaved > 1000);
  assert.equal(status.topTools[0].tool, 'pwsh');
  assert.ok(status.charsSaved > 0);
  assert.ok(estimateTokens(original) - estimateTokens(shown) === status.estTokensSaved);
});

test('an identical result inside the window becomes a short duplicate pointer', async () => {
  const { engine, spill, clock } = makeEngine({ config: { maxResultTokens: 500, minSavedTokens: 80, dedupeWindowMs: 60000 } });
  const original = makeLog(800);
  const first = await engine.handle(makeExec(), textResult(original), accept());
  assert.ok(estimateTokens(first.content[0].text) <= 500);
  clock.t += 5000;
  const second = await engine.handle(makeExec(), textResult(original), accept());
  assert.notEqual(second, null);
  assert.match(second.content[0].text, /Duplicate result omitted/);
  assert.match(second.content[0].text, /5s ago/);
  assert.match(second.content[0].text, /earlier "pwsh" result/);
  assert.ok(second.content[0].text.includes(LOCATOR), 'dedupe notice must carry the spill path');
  assert.ok(second.content[0].text.length < 450);
  assert.equal(spill.saved.length, 1, 'dedupe reuses the first result\'s spill and needs no new spill');
  const status = engine.status('s1');
  assert.equal(status.byKind.dedupe, 1);
  assert.equal(status.byKind.compact, 1);
  assert.equal(status.events, 2);
});

test('dedupe expires when the window has passed', async () => {
  const { engine, spill, clock } = makeEngine({ config: { maxResultTokens: 500, minSavedTokens: 80, dedupeWindowMs: 1000 } });
  const original = makeLog(800);
  await engine.handle(makeExec(), textResult(original), accept());
  clock.t += 5000;
  const again = await engine.handle(makeExec(), textResult(original), accept());
  assert.ok(estimateTokens(again.content[0].text) <= 500);
  assert.ok(!again.content[0].text.includes('Duplicate result omitted'));
  assert.equal(spill.saved.length, 2);
  assert.equal(engine.status('s1').byKind.compact, 2);
});

test('an unchanged first result is remembered; folding its repeat spills the original first', async () => {
  const text = 'status line '.repeat(40); // ~125 est. tokens, under the result budget
  const { engine, spill, clock } = makeEngine({ config: { maxResultTokens: 20000, dedupeMinTokens: 60, dedupeWindowMs: 60000 } });
  const firstDecision = accept();
  const first = await engine.handle(makeExec(), textResult(text), firstDecision);
  assert.equal(first, firstDecision, 'first occurrence is passed through untouched');
  assert.equal(spill.saved.length, 0);
  assert.equal(engine.status('s1').events, 0);

  clock.t += 3000;
  const second = await engine.handle(makeExec(), textResult(text), accept());
  assert.match(second.content[0].text, /Duplicate result omitted/);
  assert.match(second.content[0].text, /3s ago/);
  assert.ok(second.content[0].text.includes(LOCATOR), 'the folded duplicate must name a readable spill file');
  assert.equal(spill.saved.length, 1, 'the original had to be spilled before folding');
  assert.equal(spill.saved[0].content, text);
  assert.deepEqual(spill.saved[0].owner, { sessionId: 's1' });
  const status = engine.status('s1');
  assert.equal(status.events, 1);
  assert.equal(status.byKind.dedupe, 1);

  // A third identical result reuses the locator stored by the second call.
  clock.t += 2000;
  const third = await engine.handle(makeExec(), textResult(text), accept());
  assert.ok(third.content[0].text.includes(LOCATOR));
  assert.equal(spill.saved.length, 1);
});

test('a repeat is NOT folded when its full original cannot be spilled', async () => {
  const text = 'status line '.repeat(40);
  const { engine, warns, clock } = makeEngine({
    config: { maxResultTokens: 20000, dedupeMinTokens: 60, dedupeWindowMs: 60000 },
    spill: makeSpill({ fail: true }),
  });
  const d1 = accept();
  assert.equal(await engine.handle(makeExec(), textResult(text), d1), d1);
  clock.t += 3000;
  const d2 = accept();
  const second = await engine.handle(makeExec(), textResult(text), d2);
  assert.equal(second, d2, 'no recovery path means no folding');
  assert.ok(warns.some((w) => w.includes('folding a duplicate')));
  const status = engine.status('s1');
  assert.equal(status.events, 0);
  assert.equal(status.skips.dedupeSpillFailed, 1);
  assert.equal(status.lastDecision.reason, 'dedupeSpillFailed');
});

test('small duplicates below dedupeMinTokens are left alone', async () => {
  const { engine, clock } = makeEngine({ config: { dedupeMinTokens: 60 } });
  const small = 'hello world';
  await engine.handle(makeExec(), textResult(small), accept());
  clock.t += 1000;
  const decision = accept();
  const again = await engine.handle(makeExec(), textResult(small), decision);
  assert.equal(again, decision);
  assert.equal(engine.status('s1').events, 0);
});

test('skips read, errors, images, value replacements and blocked decisions', async () => {
  const { engine, spill } = makeEngine({ config: { maxResultTokens: 300 } });
  const big = makeLog(500);

  const d1 = accept();
  assert.equal(await engine.handle(makeExec({ tool: 'read' }), textResult(big), d1), d1);

  const d2 = accept();
  assert.equal(await engine.handle(makeExec(), { isError: true, content: [{ type: 'text', text: big }] }, d2), d2);

  const d3 = accept();
  const imageResult = { isError: false, content: [{ type: 'text', text: big }, { type: 'image', attachment: {} }] };
  assert.equal(await engine.handle(makeExec(), imageResult, d3), d3);

  const d4 = { kind: 'accept', value: { ok: true } };
  assert.equal(await engine.handle(makeExec(), textResult(big), d4), d4);

  const d5 = { kind: 'block', feedback: [{ type: 'text', text: 'no' }] };
  assert.equal(await engine.handle(makeExec(), textResult(big), d5), d5);

  assert.equal(spill.saved.length, 0);
  assert.equal(engine.status('s1').events, 0);
});

test('already-compressed or own output is never processed twice', async () => {
  const { engine, spill } = makeEngine({ config: { maxResultTokens: 300 } });
  const foreign = makeLog(100) + '\n(Omitted 999 bytes. Full formatted result stored at: /tmp/x)';
  const d1 = accept();
  assert.equal(await engine.handle(makeExec(), textResult(foreign), d1), d1);
  const own = '[token-thrift] Duplicate result omitted: identical to an earlier tool result';
  const d2 = accept();
  assert.equal(await engine.handle(makeExec(), textResult(own), d2), d2);
  const wrapped = JSON.stringify({ __token_thrift__: { trimmed: true }, data: [] });
  const d3 = accept();
  assert.equal(await engine.handle(makeExec(), textResult(wrapped), d3), d3);
  assert.equal(spill.saved.length, 0);
});

test('uses an upstream content replacement and preserves it when nothing is saved', async () => {
  const { engine } = makeEngine({ config: { maxResultTokens: 500, minSavedTokens: 80 } });
  const big = makeLog(800);
  const small = 'upstream already shrank this';
  const out = await engine.handle(makeExec(), textResult(big), { kind: 'accept', content: [{ type: 'text', text: small }] });
  assert.equal(out.content[0].text, small);
});

test('when spill fails, lossy compression is abandoned and the result is returned untouched', async () => {
  const { engine, warns } = makeEngine({ config: { maxResultTokens: 500, minSavedTokens: 80 }, spill: makeSpill({ fail: true }) });
  const original = makeLog(800);
  const decision = accept();
  const out = await engine.handle(makeExec(), textResult(original), decision);
  assert.equal(out, decision);
  assert.ok(warns.some((w) => w.includes('spill failed')));
  assert.equal(engine.status('s1').events, 0);
});

test('when spill fails, a lossless reduction is still delivered', async () => {
  const rows = Array.from({ length: 120 }, (_, i) => ({ id: i, name: `item-${i}`, price: i * 1.25, active: true }));
  const original = JSON.stringify(rows, null, 2);
  const { engine } = makeEngine({ config: { maxResultTokens: 300, minSavedTokens: 80 }, spill: makeSpill({ fail: true }) });
  const out = await engine.handle(makeExec(), textResult(original), accept());
  assert.notEqual(out.content[0].text, original);
  const parsed = JSON.parse(out.content[0].text);
  assert.ok(parsed.__token_thrift_table__);
  assert.ok(estimateTokens(out.content[0].text) < estimateTokens(original));
  assert.equal(engine.status('s1').byKind.lossless, 1);
});

test('lossless JSON reduction needs no spill and is counted', async () => {
  const rows = Array.from({ length: 60 }, (_, i) => ({ id: i, name: `item-${i}`, price: i * 1.25, active: true }));
  const original = JSON.stringify(rows, null, 2);
  const { engine, spill } = makeEngine({ config: { maxResultTokens: 20000 } });
  const out = await engine.handle(makeExec(), textResult(original), accept());
  assert.notEqual(out.content[0].text, original);
  assert.ok(out.content[0].text.includes('__token_thrift_table__'));
  assert.equal(spill.saved.length, 0);
  const status = engine.status('s1');
  assert.equal(status.byKind.lossless, 1);
  assert.equal(status.estTokensSaved, estimateTokens(original) - estimateTokens(out.content[0].text));
});

test('adaptive budget tightens under high context pressure and relaxes below low pressure', async () => {
  // ~1080 est. tokens of plain log lines: above the high-pressure budget of
  // 600, below the low-pressure budget of 1800 and below the neutral 1200.
  const lines = Array.from({ length: 38 }, (_, i) => `step ${String(i).padStart(3, '0')} processed batch with detail=${'d'.repeat(72)}`);
  const text = lines.join('\n');
  const tokens = estimateTokens(text);
  assert.ok(tokens > 1000 && tokens < 1150, `tokens=${tokens}`);
  const config = { maxResultTokens: 1200, minSavedTokens: 80, keepRatio: 0.8 };
  const meter = { pressure: { pressureTokens: 100, contextWindow: 1000 } };

  const high = makeEngine({ config, meter: { contextPressure: () => meter.pressure } });
  // Low pressure: factor 1.5 -> budget 1800; text fits, untouched.
  const low = await high.engine.handle(makeExec(), textResult(text), accept());
  assert.ok(!low?.content?.[0]?.text || low.content[0].text === text);
  assert.equal(high.engine.status('s1').events, 0);

  // High pressure: factor 0.5 -> budget 600; compressed within gate.
  const tight = makeEngine({ config, meter: { contextPressure: () => ({ pressureTokens: 900, contextWindow: 1000 }) } });
  const out = await tight.engine.handle(makeExec(), textResult(text), accept());
  assert.ok(out.content[0].text !== text);
  assert.ok(estimateTokens(out.content[0].text) <= 600);
  assert.equal(tight.engine.status('s1').byKind.compact, 1);
});

test('a missing or throwing meter degrades to a fixed budget', async () => {
  const { engine } = makeEngine({ config: { maxResultTokens: 500, minSavedTokens: 80 } });
  const out = await engine.handle(makeExec(), textResult(makeLog(800)), accept());
  assert.ok(estimateTokens(out.content[0].text) <= 500);

  const throwing = makeEngine({
    config: { maxResultTokens: 500, minSavedTokens: 80 },
    meter: { contextPressure: () => { throw new Error('no session'); } },
  });
  const out2 = await throwing.engine.handle(makeExec(), textResult(makeLog(800)), accept());
  assert.ok(estimateTokens(out2.content[0].text) <= 500);
});

test('status aggregates across sessions and reset clears counters and cache', async () => {
  const { engine } = makeEngine({ config: { maxResultTokens: 500, minSavedTokens: 80 } });
  const log = makeLog(800);
  await engine.handle(makeExec({ sessionId: 'a' }), textResult(log), accept());
  await engine.handle(makeExec({ sessionId: 'b' }), textResult(log + '\nend'), accept());
  assert.equal(engine.status('a').events, 1);
  assert.equal(engine.status('b').events, 1);
  assert.equal(engine.status(null).events, 2);
  assert.ok(engine.status(null).estTokensSaved > 0);

  const reset = engine.reset('a');
  assert.equal(reset.events, 0);
  assert.equal(reset.estTokensSaved, 0);
  assert.equal(engine.status('b').events, 1);
  // The dedupe cache was cleared for 'a', so the same result compacts again.
  const again = await engine.handle(makeExec({ sessionId: 'a' }), textResult(log), accept());
  assert.ok(again.content[0].text.includes('omitted lines'));
  assert.equal(engine.status('a').events, 1);
});

test('a session-less execution still gets lossless reduction but never lossy trimming or dedupe', async () => {
  const rows = Array.from({ length: 60 }, (_, i) => ({ id: i, name: `item-${i}`, price: i * 1.25, active: true }));
  const pretty = JSON.stringify(rows, null, 2);
  const { engine, spill } = makeEngine({ config: { maxResultTokens: 300 } });
  const noAgent = { name: 'pwsh', callId: 'c', signal: new AbortController().signal };
  const out = await engine.handle(noAgent, textResult(pretty), accept());
  assert.notEqual(out.content[0].text, pretty);
  assert.ok(out.content[0].text.includes('__token_thrift_table__'));

  const log = makeLog(800);
  const d = accept();
  const untouched = await engine.handle(noAgent, textResult(log), d);
  assert.equal(untouched, d);
  assert.equal(spill.saved.length, 0);
  assert.equal(engine.status(null).events, 0);
});

test('aborted executions are left untouched', async () => {
  const { engine, spill } = makeEngine({ config: { maxResultTokens: 300 } });
  const d = accept();
  assert.equal(await engine.handle(makeExec({ aborted: true }), textResult(makeLog(800)), d), d);
  assert.equal(spill.saved.length, 0);
});

test('status explains skips and the effective budget under context pressure', async () => {
  const pressure = { pressureTokens: 900, contextWindow: 1000 };
  const { engine } = makeEngine({
    config: { maxResultTokens: 1600, dedupeMinTokens: 60 },
    meter: { contextPressure: () => pressure },
  });
  const agent = { session: { header: { id: 's1' } } };
  const initial = engine.status('s1', agent);
  assert.equal(initial.effectiveBudget, 800, '1600 * 0.5 under 90% pressure');
  assert.equal(initial.pressure.ratio, 0.9);
  assert.equal(initial.pressure.factor, 0.5);
  assert.equal(initial.spillAvailable, true);
  assert.equal(initial.meterAvailable, true);
  assert.deepEqual(initial.skips, {});
  assert.equal(initial.lastDecision, null);

  await engine.handle(makeExec({ tool: 'read' }), textResult(makeLog(500)), accept());
  await engine.handle(makeExec(), { isError: true, content: [{ type: 'text', text: 'boom' }] }, accept());
  await engine.handle(makeExec(), { isError: false, content: [{ type: 'image', attachment: {} }] }, accept());
  const small = 'tiny ok';
  await engine.handle(makeExec(), textResult(small), accept());

  const status = engine.status('s1', agent);
  assert.equal(status.events, 0);
  assert.equal(status.skips.skipTool, 1);
  assert.equal(status.skips.errorResult, 1);
  assert.equal(status.skips.nonText, 1);
  assert.equal(status.skips.underBudget, 1);
  assert.equal(status.lastDecision.outcome, 'skipped');
  assert.equal(status.lastDecision.reason, 'underBudget');
  assert.equal(status.lastDecision.tool, 'pwsh');

  // Once a result is saved, lastDecision reflects the save.
  await engine.handle(makeExec(), textResult(makeLog(800)), accept());
  const after = engine.status('s1', agent);
  assert.equal(after.lastDecision.outcome, 'saved');
  assert.equal(after.lastDecision.kind, 'compact');
  assert.equal(after.events, 1);
});

test('the token_thrift ledger tool is invisible to its own skip accounting', async () => {
  const { engine } = makeEngine({ config: { maxResultTokens: 1600 } });
  // Seed some state with a real result first.
  await engine.handle(makeExec(), textResult(makeLog(800)), accept());
  const before = engine.status('s1');
  const d = accept();
  const ledger = await engine.handle(makeExec({ tool: 'token_thrift' }), textResult('{"ok":true}'), d);
  assert.equal(ledger, d);
  const after = engine.status('s1');
  assert.deepEqual(after.skips, before.skips);
  assert.deepEqual(after.lastDecision, before.lastDecision);
  assert.equal(after.events, before.events);
});

test('a borderline duplicate that cannot be folded never spills the same text twice', async () => {
  // 63 est. tokens: the path-free notice could be shorter, but with a long
  // Windows locator the notice is not shorter, so folding is refused.
  const text = 'status line '.repeat(20);
  const { engine, spill, clock } = makeEngine({ config: { maxResultTokens: 20000, dedupeMinTokens: 60, dedupeWindowMs: 60000 } });
  const d1 = accept();
  assert.equal(await engine.handle(makeExec(), textResult(text), d1), d1);
  clock.t += 1000;
  const d2 = accept();
  assert.equal(await engine.handle(makeExec(), textResult(text), d2), d2);
  clock.t += 1000;
  const d3 = accept();
  assert.equal(await engine.handle(makeExec(), textResult(text), d3), d3);
  assert.equal(spill.saved.length, 1, 'the locator written once is cached and reused');
  const status = engine.status('s1');
  assert.equal(status.events, 0);
  assert.ok(status.skips.dedupeNoticeTooLarge >= 2);
  assert.equal(status.lastDecision.reason, 'dedupeNoticeTooLarge');
});

test('verbose logging names a text window on JSON with unsafe integers, not a JSON digest', async () => {
  const rows = Array.from({ length: 40 }, (_, i) => `{"id":9007199254740993,"seq":${i},"name":"snowflake-${i}","note":"row detail padding padding padding"}`);
  const original = `[${rows.join(',')}]`;
  const { engine, spill, infos } = makeEngine({ config: { maxResultTokens: 500, minSavedTokens: 80, verbose: true } });
  const out = await engine.handle(makeExec(), textResult(original), accept());
  assert.ok(out.content[0].text !== original);
  assert.ok(out.content[0].text.includes('9007199254740993'), 'the big integer literal survives in the text window');
  assert.ok(out.content[0].text.includes(LOCATOR));
  assert.ok(!out.content[0].text.startsWith('{"__token_thrift__"'), 'no parsed JSON digest for unsafe numbers');
  assert.equal(spill.saved.length, 1);
  const line = infos.find((m) => m.includes('text-prune'));
  assert.ok(line, `expected a text-prune log, got: ${JSON.stringify(infos)}`);
  assert.ok(!infos.some((m) => m.includes('json-prune')));
});

test('status reports gate-rejected and spill-unavailable outcomes distinctly', async () => {
  // Budget 900, keepRatio 0.5: a ~1050-token log cannot both fit the budget
  // and shrink to <= 525, so the never-worse gate must reject it before any spill.
  const lines = Array.from({ length: 38 }, (_, i) => `step ${String(i).padStart(3, '0')} processed batch with detail=${'d'.repeat(72)}`);
  const text = lines.join('\n');
  const gated = makeEngine({
    config: { maxResultTokens: 900, keepRatio: 0.5, minSavedTokens: 80, dedupe: false },
  });
  const d = accept();
  const out = await gated.engine.handle(makeExec(), textResult(text), d);
  assert.equal(out, d);
  assert.equal(gated.spill.saved.length, 0);
  const status = gated.engine.status('s1');
  assert.equal(status.skips.gateRejected, 1);
  assert.equal(status.lastDecision.reason, 'gateRejected');

  // No spill service at all: lossy trimming is refused for the same reason class.
  const noSpill = createEngine({ maxResultTokens: 300, minSavedTokens: 80 }, { now: () => 1000, getSpill: () => undefined });
  const statusNoSpill = noSpill.status('s1');
  assert.equal(statusNoSpill.spillAvailable, false);
  assert.equal(statusNoSpill.meterAvailable, false);
  const d2 = accept();
  assert.equal(await noSpill.handle(makeExec(), textResult(makeLog(800)), d2), d2);
  const after = noSpill.status('s1');
  assert.equal(after.skips.spillUnavailable, 1);
  assert.equal(after.lastDecision.reason, 'spillUnavailable');
});

test('disabled config is a no-op', async () => {
  const { engine } = makeEngine({ config: { enabled: false, maxResultTokens: 300 } });
  const d = accept();
  assert.equal(await engine.handle(makeExec(), textResult(makeLog(800)), d), d);
});
