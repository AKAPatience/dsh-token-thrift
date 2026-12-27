/**
 * Token Thrift — a host-only DeepSeek Harness bundle.
 *
 * Extension points used (verified against DSH 0.3.0-rc.4, 0.3.0-rc.5 and 0.4.0-rc.1):
 *  - `tools/post-execute` waterfall: replace the model-facing content of a
 *    successful tool result before it is committed to the session.
 *  - `ctx.spillStore.saveText` (optional): persist the complete original when
 *    a lossy trim or dedupe fold is applied, so the replacement can carry a
 *    recovery path.
 *  - `ctx.tokenMeter.contextPressure` (optional): tighten the budget when the
 *    session's context is filling up.
 *  - `ctx.tools.register`: a tiny `token_thrift` status/reset tool. Profiles
 *    that use tool governance (for example `@noob-stupid/dsh-plugin-console`)
 *    may hide non-host tools until the model activates them through that
 *    plugin's catalog; the listener works regardless.
 */
import { createEngine } from './engine.mjs';
import { TOOL_NAME } from './core.mjs';

export const name = 'token-thrift';
export const inject = ['tools'];

const DESCRIPTION = "Show or reset Token Thrift's estimated savings for this session (tokens removed from tool results before they entered context; heuristic, not provider billing).";

const PARAMETERS = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: ['status', 'reset'],
      description: 'status (default) reports savings; reset clears the counters.',
    },
  },
};

const OUTPUT = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
};

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Record<string, unknown>} [config]
 */
export function apply(ctx, config = {}) {
  const engine = createEngine(config, {
    now: () => Date.now(),
    getSpill: () => (typeof ctx.get === 'function' ? ctx.get('spillStore') : undefined),
    getMeter: () => (typeof ctx.get === 'function' ? ctx.get('tokenMeter') : undefined),
    logger: ctx.logger,
  });
  const resolved = engine.config;
  if (!resolved.enabled) {
    ctx.logger?.info?.('token-thrift: disabled by configuration');
    return;
  }

  // The listener is appended, so it runs inside the prepended built-in
  // spill policy's `next()`. Any result it returns is therefore still subject
  // to the built-in spill bound, and results the built-in policy already
  // bounded arrive with a foreign notice that `handle` leaves untouched.
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next();
    try {
      if (exec.signal?.aborted) return decision;
      return await engine.handle(exec, result, decision);
    } catch (error) {
      // A throwing waterfall listener turns into an error tool result, so a
      // defect here must degrade to an untouched result instead.
      try { ctx.logger?.warn?.(`token-thrift: skipped "${exec?.name}": ${String(error)}`); } catch { /* ignore */ }
      return decision;
    }
  });

  ctx.tools.register({
    name: TOOL_NAME,
    description: DESCRIPTION,
    parameters: PARAMETERS,
    output: OUTPUT,
    host: 'independent',
    execute: async (args, exec) => {
      const sessionId = exec.agent?.session?.header?.id ?? exec.agent?.session?.id ?? null;
      const action = args !== null && typeof args === 'object' && args.action === 'reset' ? 'reset' : 'status';
      if (action === 'reset') return engine.reset(sessionId, exec.agent);
      return engine.status(sessionId, exec.agent);
    },
  });

  ctx.logger?.info?.(
    `token-thrift: active (maxResultTokens=${resolved.maxResultTokens}, keepRatio=${resolved.keepRatio}, dedupe=${resolved.dedupe}, losslessJson=${resolved.losslessJson}, adaptive=${resolved.adaptive})`,
  );
}
