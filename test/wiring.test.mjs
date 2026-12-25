import test from 'node:test';
import assert from 'node:assert/strict';
import { apply, inject, name } from '../index.js';
import { estimateTokens } from '../core.mjs';

function makeCtx(spill) {
  const handlers = [];
  const registered = [];
  const infos = [];
  const warns = [];
  const ctx = {
    logger: { info: (m) => infos.push(m), warn: (m) => warns.push(m) },
    get: (service) => (service === 'spillStore' ? spill : undefined),
    on: (event, fn) => { handlers.push({ event, fn }); return () => {}; },
    tools: { register: (definition) => { registered.push(definition); return () => {}; } },
  };
  return { ctx, handlers, registered, infos, warns };
}

function makeLog(lines = 600) {
  return Array.from({ length: lines }, (_, i) => `line ${i + 1} payload=${'v'.repeat(40)}${i === 300 ? ' ERROR boom' : ''}`).join('\n');
}

function makeExec() {
  return {
    name: 'pwsh',
    callId: 'call-9',
    signal: new AbortController().signal,
    agent: { session: { header: { id: 'session-wiring' } } },
  };
}

test('plugin identity and registration contract', () => {
  assert.equal(name, 'token-thrift');
  assert.deepEqual(inject, ['tools']);
});

test('apply registers one waterfall listener and one small status tool', async () => {
  const saved = [];
  const spill = {
    async saveText(input) {
      saved.push(input);
      return { locator: 'C:\\Temp\\spill.txt', bytes: input.content.length, retrievalHint: 'read it' };
    },
  };
  const { ctx, handlers, registered, infos } = makeCtx(spill);
  apply(ctx, { maxResultTokens: 400, minSavedTokens: 60 });

  assert.equal(handlers.length, 1);
  assert.equal(handlers[0].event, 'tools/post-execute');
  assert.equal(registered.length, 1);
  const tool = registered[0];
  assert.equal(tool.name, 'token_thrift');
  assert.equal(typeof tool.description, 'string');
  assert.ok(tool.description.length < 220, 'status tool description must stay small');
  assert.deepEqual(tool.parameters.properties.action.enum, ['status', 'reset']);
  assert.equal(tool.parameters.required, undefined);
  assert.equal(typeof tool.output.render, 'function');
  assert.equal(typeof tool.execute, 'function');
  assert.ok(infos.some((line) => line.includes('active')));

  // The waterfall listener must call next() and transform the downstream decision.
  const original = makeLog(600);
  let nextCalled = false;
  const decision = await handlers[0].fn(makeExec(), { isError: false, content: [{ type: 'text', text: original }] }, async () => {
    nextCalled = true;
    return { kind: 'accept' };
  });
  assert.equal(nextCalled, true);
  assert.notEqual(decision.content[0].text, original);
  assert.ok(estimateTokens(decision.content[0].text) <= 400);
  assert.ok(decision.content[0].text.includes('C:\\Temp\\spill.txt'));
  assert.equal(saved.length, 1);
  assert.equal(saved[0].content, original);

  // The status tool reports the same session's counters through the canonical value.
  const status = await tool.execute({ action: 'status' }, makeExec());
  assert.equal(status.plugin, 'token-thrift');
  assert.equal(status.session, 'session-wiring');
  assert.equal(status.events, 1);
  assert.ok(status.estTokensSaved > 500);
  assert.equal(status.byKind.compact, 1);
  assert.equal(status.effectiveBudget, 400);
  assert.equal(status.spillAvailable, true);
  assert.equal(status.meterAvailable, false);
  assert.equal(status.pressure.factor, 1);
  assert.equal(status.lastDecision.outcome, 'saved');
  assert.equal(status.lastDecision.kind, 'compact');
  assert.ok(Array.isArray(tool.output.render({}, status)));
  assert.match(tool.output.render({}, status)[0].text, /"plugin":"token-thrift"/);

  // Reset returns the cleared summary; default action is status.
  const cleared = await tool.execute({ action: 'reset' }, makeExec());
  assert.equal(cleared.events, 0);
  assert.equal(cleared.estTokensSaved, 0);
  const after = await tool.execute({}, makeExec());
  assert.equal(after.events, 0);
});

test('an unexpected spill failure never turns the tool call into an error result', async () => {
  // A spill object whose saveText getter throws unexpectedly: the listener must
  // still return the downstream decision instead of rejecting.
  const spill = {};
  Object.defineProperty(spill, 'saveText', { get() { throw new Error('mystery'); } });
  const { ctx, handlers, warns } = makeCtx(spill);
  apply(ctx, { maxResultTokens: 300, minSavedTokens: 50 });
  const original = makeLog(600);
  const downstream = { kind: 'accept' };
  const out = await handlers[0].fn(makeExec(), { isError: false, content: [{ type: 'text', text: original }] }, async () => downstream);
  assert.equal(out, downstream);
  assert.ok(warns.length >= 1);
});

test('disabled config registers nothing', () => {
  const { ctx, handlers, registered } = makeCtx(undefined);
  apply(ctx, { enabled: false });
  assert.equal(handlers.length, 0);
  assert.equal(registered.length, 0);
});
