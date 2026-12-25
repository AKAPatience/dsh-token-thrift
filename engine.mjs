/**
 * Token Thrift engine: session state, dedupe cache, adaptive budget and the
 * accept/replace decision for one tool result. Dependencies are injected so the
 * engine can be unit-tested without a running Harness.
 */
import { createHash } from 'node:crypto';
import {
  MARKER_PREFIX,
  TOOL_NAME,
  dedupeNotice,
  estimateTokens,
  hasForeignNotice,
  isOwnOutput,
  normalizeConfig,
  passesLossyGate,
  planJsonPrune,
  planLinePrune,
  tryLossless,
} from './core.mjs';

const MAX_SEEN_PER_SESSION = 512;
const MAX_SESSIONS = 256;

function emptyStats() {
  return {
    events: 0,
    tokensSaved: 0,
    charsSaved: 0,
    byKind: { lossless: 0, compact: 0, dedupe: 0 },
    savedByKind: { lossless: 0, compact: 0, dedupe: 0 },
    byTool: {},
    skips: {},
    lastDecision: null,
    firstAt: null,
    lastAt: null,
  };
}

function safeFileName(tool) {
  const cleaned = String(tool).replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 64);
  return (cleaned.length > 0 ? cleaned : 'tool') + '.txt';
}

/**
 * @param {Record<string, unknown> | undefined | null} rawConfig
 * @param {{
 *   now?: () => number,
 *   getSpill?: () => ({ saveText?: Function } | undefined),
 *   getMeter?: () => ({ contextPressure?: Function } | undefined),
 *   logger?: { info?: Function, warn?: Function, debug?: Function },
 * }} deps
 */
export function createEngine(rawConfig, deps = {}) {
  const cfg = normalizeConfig(rawConfig);
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const getSpill = typeof deps.getSpill === 'function' ? deps.getSpill : () => undefined;
  const getMeter = typeof deps.getMeter === 'function' ? deps.getMeter : () => undefined;
  const logger = deps.logger;
  /** @type {Map<string, { stats: ReturnType<typeof emptyStats>, seen: Map<string, {at:number, locator:string|null, tool:string, callId:any}>, lastTouched: number }>} */
  const sessions = new Map();

  function stateOf(sessionId, nowMs) {
    let state = sessions.get(sessionId);
    if (state === undefined) {
      state = { stats: emptyStats(), seen: new Map(), lastTouched: nowMs };
      sessions.set(sessionId, state);
      if (sessions.size > MAX_SESSIONS) {
        let oldestId = null;
        let oldestAt = Infinity;
        for (const [id, value] of sessions) {
          if (id !== sessionId && value.lastTouched < oldestAt) { oldestAt = value.lastTouched; oldestId = id; }
        }
        if (oldestId !== null) sessions.delete(oldestId);
      }
    }
    state.lastTouched = nowMs;
    return state;
  }

  function remember(state, hash, entry) {
    state.seen.set(hash, entry);
    while (state.seen.size > MAX_SEEN_PER_SESSION) {
      const first = state.seen.keys().next();
      if (first.done) break;
      state.seen.delete(first.value);
    }
  }

  function record(state, tool, kind, before, after, charsBefore, charsAfter, nowMs) {
    const saved = Math.max(0, before - after);
    const stats = state.stats;
    stats.events += 1;
    stats.tokensSaved += saved;
    stats.charsSaved += Math.max(0, charsBefore - charsAfter);
    stats.byKind[kind] = (stats.byKind[kind] ?? 0) + 1;
    stats.savedByKind[kind] = (stats.savedByKind[kind] ?? 0) + saved;
    const entry = stats.byTool[tool] ?? { events: 0, tokensSaved: 0 };
    entry.events += 1;
    entry.tokensSaved += saved;
    stats.byTool[tool] = entry;
    stats.lastDecision = { tool, outcome: 'saved', kind, at: nowMs };
    if (stats.firstAt === null) stats.firstAt = nowMs;
    stats.lastAt = nowMs;
  }

  function markSkip(state, tool, reason, nowMs) {
    if (state === null) return;
    state.stats.skips[reason] = (state.stats.skips[reason] ?? 0) + 1;
    state.stats.lastDecision = {
      tool: typeof tool === 'string' ? tool : null,
      outcome: 'skipped',
      reason,
      at: nowMs,
    };
  }

  function pressureFor(agent) {
    if (!cfg.adaptive || !agent || !agent.session) return { factor: 1, ratio: null };
    try {
      const meter = getMeter();
      if (!meter || typeof meter.contextPressure !== 'function') return { factor: 1, ratio: null };
      const pressure = meter.contextPressure(agent.session) ?? {};
      const used = pressure.pressureTokens;
      const window = pressure.contextWindow;
      if (typeof used !== 'number' || typeof window !== 'number' || !(window > 0)) {
        return { factor: 1, ratio: null };
      }
      const ratio = used / window;
      if (ratio >= cfg.highPressure) return { factor: cfg.highFactor, ratio };
      if (ratio <= cfg.lowPressure) return { factor: cfg.lowFactor, ratio };
      return { factor: 1, ratio };
    } catch {
      return { factor: 1, ratio: null };
    }
  }

  function availability() {
    let spillAvailable = false;
    let meterAvailable = false;
    try {
      const spill = getSpill();
      spillAvailable = !!(spill && typeof spill.saveText === 'function');
    } catch { /* unavailable */ }
    try {
      const meter = getMeter();
      meterAvailable = !!(meter && typeof meter.contextPressure === 'function');
    } catch { /* unavailable */ }
    return { spillAvailable, meterAvailable };
  }

  /** Aggregate stats for a session, or across sessions when sessionId is null. */
  function status(sessionId, agent) {
    let stats;
    if (sessionId !== null && sessionId !== undefined) {
      stats = sessions.get(sessionId)?.stats ?? emptyStats();
    } else {
      stats = emptyStats();
      for (const state of sessions.values()) {
        const s = state.stats;
        stats.events += s.events;
        stats.tokensSaved += s.tokensSaved;
        stats.charsSaved += s.charsSaved;
        for (const kind of Object.keys(stats.byKind)) {
          stats.byKind[kind] += s.byKind[kind] ?? 0;
          stats.savedByKind[kind] += s.savedByKind[kind] ?? 0;
        }
        for (const [tool, entry] of Object.entries(s.byTool)) {
          const target = stats.byTool[tool] ?? { events: 0, tokensSaved: 0 };
          target.events += entry.events;
          target.tokensSaved += entry.tokensSaved;
          stats.byTool[tool] = target;
        }
        for (const [reason, count] of Object.entries(s.skips)) {
          stats.skips[reason] = (stats.skips[reason] ?? 0) + count;
        }
        if (s.lastDecision !== null && (stats.lastDecision === null || s.lastDecision.at >= stats.lastDecision.at)) {
          stats.lastDecision = s.lastDecision;
        }
      }
    }
    const topTools = Object.entries(stats.byTool)
      .map(([tool, entry]) => ({ tool, events: entry.events, estTokensSaved: entry.tokensSaved }))
      .sort((a, b) => b.estTokensSaved - a.estTokensSaved)
      .slice(0, 5);
    const { factor, ratio } = pressureFor(agent);
    const effectiveBudget = Math.max(64, Math.round(cfg.maxResultTokens * factor));
    const { spillAvailable, meterAvailable } = availability();
    return {
      ok: true,
      plugin: 'token-thrift',
      session: sessionId ?? null,
      estTokensSaved: stats.tokensSaved,
      events: stats.events,
      byKind: stats.byKind,
      estTokensSavedByKind: stats.savedByKind,
      charsSaved: stats.charsSaved,
      topTools,
      effectiveBudget,
      pressure: {
        ratio: ratio === null ? null : Math.round(ratio * 1000) / 1000,
        factor,
        lowPressure: cfg.lowPressure,
        highPressure: cfg.highPressure,
        lowFactor: cfg.lowFactor,
        highFactor: cfg.highFactor,
      },
      spillAvailable,
      meterAvailable,
      skips: stats.skips,
      lastDecision: stats.lastDecision,
      config: {
        maxResultTokens: cfg.maxResultTokens,
        minSavedTokens: cfg.minSavedTokens,
        keepRatio: cfg.keepRatio,
        dedupeWindowMs: cfg.dedupeWindowMs,
        losslessJson: cfg.losslessJson,
        tabularJson: cfg.tabularJson,
        adaptive: cfg.adaptive,
      },
      note: 'Estimated tokens removed from tool results before they entered the model context. Counters live in this host process and are not provider billing.',
    };
  }

  function reset(sessionId, agent) {
    if (sessionId !== null && sessionId !== undefined) {
      const state = sessions.get(sessionId);
      if (state !== undefined) {
        state.stats = emptyStats();
        state.seen.clear();
      }
    } else {
      sessions.clear();
    }
    return status(sessionId, agent);
  }

  /**
   * Given the downstream `tools/post-execute` decision, return the possibly
   * replaced decision. Never throws for expected conditions; the caller wraps
   * unexpected failures.
   */
  async function handle(exec, result, decision) {
    if (!cfg.enabled) return decision;
    if (exec?.signal?.aborted) return decision;
    const sessionId = exec?.agent?.session?.header?.id ?? exec?.agent?.session?.id ?? null;
    const nowMs = now();
    const state = sessionId === null ? null : stateOf(sessionId, nowMs);
    const tool = exec?.name;
    const skip = (reason) => { markSkip(state, tool, reason, nowMs); return decision; };

    if (!decision || decision.kind !== 'accept' || Object.hasOwn(decision, 'value')) return skip('notAccepted');
    if (typeof tool !== 'string') return skip('notAccepted');
    if (cfg.skipTools.includes(tool)) {
      // Viewing the savings ledger is meta-traffic, not a skipped tool result.
      if (tool === TOOL_NAME) return decision;
      return skip('skipTool');
    }
    if (cfg.keepErrorResults && result?.isError === true) return skip('errorResult');
    const content = decision.content ?? result?.content;
    if (!Array.isArray(content) || content.length === 0) return skip('nonText');
    if (!content.every((block) => block && block.type === 'text' && typeof block.text === 'string')) return skip('nonText');
    const original = content.length === 1 ? content[0].text : content.map((block) => block.text).join('\n');
    if (original.length === 0) return skip('empty');
    if (original.length > cfg.maxSpillChars) return skip('tooLarge');
    if (isOwnOutput(original) || hasForeignNotice(original)) return skip('alreadyMarked');

    const beforeTokens = estimateTokens(original);
    const hash = createHash('sha256').update(original).digest('hex');
    const rememberOriginal = (locator) => {
      if (state !== null && cfg.dedupe && beforeTokens >= cfg.dedupeMinTokens) {
        remember(state, hash, {
          at: nowMs,
          locator: locator ?? null,
          tool,
          callId: exec.callId ?? null,
        });
      }
    };

    // 1. Exact-duplicate suppression within the session window. Folding is
    //    only allowed when a readable spill locator for the full original is
    //    or can be made available, so the notice always carries a recovery path.
    let dedupeFallbackReason = null;
    let dedupeLocator = null;
    if (cfg.dedupe && state !== null && beforeTokens >= cfg.dedupeMinTokens) {
      const previous = state.seen.get(hash);
      if (previous !== undefined && nowMs >= previous.at && nowMs - previous.at <= cfg.dedupeWindowMs) {
        const previousTool = previous.tool ?? tool;
        const ageSeconds = Math.max(0, Math.round((nowMs - previous.at) / 1000));
        let locator = previous.locator ?? null;
        let spillProblem = null;
        if (locator === null) {
          // If even a path-free notice would not be shorter, no spill can make
          // folding worthwhile; do not write an orphan spill for it.
          if (estimateTokens(dedupeNotice(ageSeconds, beforeTokens, null, previousTool)) >= beforeTokens) {
            spillProblem = 'dedupeNoticeTooLarge';
          } else {
            try {
              const spill = getSpill();
              if (spill && typeof spill.saveText === 'function') {
                const ref = await spill.saveText({
                  owner: { sessionId },
                  source: {
                    kind: 'tool',
                    toolName: previousTool,
                    callId: previous.callId ?? exec.callId,
                    label: 'result',
                  },
                  suggestedName: safeFileName(previousTool),
                  content: original,
                });
                if (ref && typeof ref.locator === 'string' && ref.locator.length > 0) locator = ref.locator;
                else spillProblem = 'dedupeSpillFailed';
              } else {
                spillProblem = 'dedupeNoSpill';
              }
            } catch (error) {
              spillProblem = 'dedupeSpillFailed';
              logger?.warn?.(`token-thrift: spill failed while folding a duplicate of "${tool}"; keeping the repeated result: ${String(error)}`);
            }
          }
        }
        if (exec?.signal?.aborted) return decision;
        if (locator !== null) {
          // Cache the locator immediately, even if the notice turns out too
          // long to fold, so later duplicates never spill the same text again.
          previous.locator = locator;
          dedupeLocator = locator;
          const notice = dedupeNotice(ageSeconds, beforeTokens, locator, previousTool);
          const afterTokens = estimateTokens(notice);
          if (afterTokens < beforeTokens) {
            previous.at = nowMs;
            record(state, tool, 'dedupe', beforeTokens, afterTokens, original.length, notice.length, nowMs);
            if (cfg.verbose) logger?.info?.(`token-thrift: ${tool} dedupe ${beforeTokens}->${afterTokens} est. tokens`);
            return { ...decision, content: [{ type: 'text', text: notice }] };
          }
        }
        dedupeFallbackReason = spillProblem ?? 'dedupeNoticeTooLarge';
      }
    }

    // 2. Lossless reduction: JSON whitespace / uniform arrays -> table. No spill needed.
    let working = original;
    let losslessKind = null;
    try {
      const lossless = tryLossless(original, cfg);
      if (lossless !== null && estimateTokens(lossless.text) < beforeTokens) {
        working = lossless.text;
        losslessKind = lossless.kind;
      }
    } catch { /* keep the original */ }
    const workingTokens = estimateTokens(working);

    // 3. Recoverable lossy reduction when still above the (adaptive) budget.
    let finalText = working;
    let lossy = false;
    let lossyMode = null;
    let spilledLocator = null;
    let lossySkipReason = null;
    const { factor } = pressureFor(exec.agent);
    const budget = Math.max(64, Math.round(cfg.maxResultTokens * factor));
    if (workingTokens > budget) {
      if (sessionId === null) {
        lossySkipReason = 'noSession';
      } else {
        let preview = null;
        try {
          preview = planJsonPrune(working, cfg, budget, null) ?? planLinePrune(working, cfg, budget, null);
        } catch { preview = null; }
        if (preview === null) {
          lossySkipReason = 'pruneUnavailable';
        } else if (!passesLossyGate(workingTokens, preview, cfg)) {
          lossySkipReason = 'gateRejected';
        } else {
          let ref = null;
          let spillProblem = null;
          try {
            const spill = getSpill();
            if (spill && typeof spill.saveText === 'function') {
              ref = await spill.saveText({
                owner: { sessionId },
                source: { kind: 'tool', toolName: tool, callId: exec.callId, label: 'result' },
                suggestedName: safeFileName(tool),
                content: original,
              });
              if (!(ref && typeof ref.locator === 'string' && ref.locator.length > 0)) spillProblem = 'spillFailed';
            } else {
              spillProblem = 'spillUnavailable';
            }
          } catch (error) {
            spillProblem = 'spillFailed';
            logger?.warn?.(`token-thrift: spill failed for "${tool}"; keeping the result uncompressed lossily: ${String(error)}`);
            ref = null;
          }
          if (exec?.signal?.aborted) return decision;
          if (spillProblem !== null) {
            lossySkipReason = spillProblem;
          } else {
            let plan = null;
            let mode = null;
            try {
              plan = planJsonPrune(working, cfg, budget, ref.locator);
              if (plan !== null) mode = 'json';
              else {
                plan = planLinePrune(working, cfg, budget, ref.locator);
                if (plan !== null) mode = 'text';
              }
            } catch { plan = null; mode = null; }
            if (plan !== null && passesLossyGate(workingTokens, plan, cfg)) {
              finalText = plan;
              lossy = true;
              lossyMode = mode;
              spilledLocator = ref.locator;
            } else {
              lossySkipReason = plan === null ? 'pruneUnavailable' : 'gateRejected';
            }
          }
        }
      }
    }

    if (finalText === original) {
      rememberOriginal(dedupeLocator);
      if (dedupeFallbackReason !== null) return skip(dedupeFallbackReason);
      if (lossySkipReason !== null) return skip(lossySkipReason);
      return skip('underBudget');
    }
    const afterTokens = estimateTokens(finalText);
    if (afterTokens >= beforeTokens) {
      rememberOriginal(dedupeLocator);
      return skip(lossy ? 'gateRejected' : 'noGain');
    }

    const kind = lossy ? 'compact' : 'lossless';
    if (state !== null) {
      record(state, tool, kind, beforeTokens, afterTokens, original.length, finalText.length, nowMs);
      rememberOriginal(spilledLocator ?? dedupeLocator);
    }
    if (cfg.verbose || lossy) {
      logger?.info?.(
        `token-thrift: ${tool} ${beforeTokens}->${afterTokens} est. tokens (${lossy ? (lossyMode === 'json' ? 'json-prune' : 'text-prune') : losslessKind}${spilledLocator ? ', spilled' : ''})`,
      );
    }
    return { ...decision, content: [{ type: 'text', text: finalText }] };
  }

  return { config: cfg, handle, status, reset, TOOL_NAME, MARKER_PREFIX };
}
