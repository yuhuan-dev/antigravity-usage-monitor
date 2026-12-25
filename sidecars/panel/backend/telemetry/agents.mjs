/** @fileoverview Agent 指标、子代理分类、家族 turns/summary 和会话 assembly LRU。 */

import { LOCAL_ENDPOINT_ID } from '../../shared/window-bridge-protocol.mjs';
import { derivePromptCacheModelGroupId } from '../../shared/settings-normalization.mjs';
import { activeStepPrefix, assignFamilyTurns, reduceActiveModels, sameTelemetryModelMap } from './prefix.mjs';
import {
  enrichActiveConversationSteps,
  extractActiveContextTelemetry,
  findLastValidStepTokPerSec,
  findLastValidStepTtft,
  findTrajectoryCacheEntry,
  readTrajectoryModelFacts,
} from './steps.mjs';
import { extractLiveActivity, parseSwarmWorkerRole } from '../metrics/activity.mjs';
import { mergeCacheMissSummaries } from '../metrics/cache-attribution.mjs';
import { finalizeModelBreakdownMap } from '../usage/calculation.mjs';
import { mergeModelStatsMaps } from '../usage/snapshots.mjs';
import { isDeepStrictEqual } from 'node:util';
import {
  roundMetric,
  summarizeSpeed,
  summarizeTtft,
} from '../metrics/measurement.mjs';

const MAX_CONVERSATION_ASSEMBLY_CACHE = 4;
const MAX_CONVERSATION_ASSEMBLY_TOTAL_STEPS = 12000;
const EMPTY_AGENT_STEPS = Object.freeze([]);
const LARGE_SWARM_SLIM_HYDRATE_THRESHOLD = 48;
const LARGE_SWARM_RECENT_HYDRATE_LIMIT = 24;
const MAX_STORE_HOT_SESSION_CAP = 256;
const conversationAssemblyCache = new Map();

function isNewerOrderedStep(a, b) {
  if (!b) return true;
  const am = a?.createdAtMs || 0;
  const bm = b?.createdAtMs || 0;
  if (am !== bm) return am > bm;
  const ai = a?.agentIndex || 0;
  const bi = b?.agentIndex || 0;
  if (ai !== bi) return ai > bi;
  return (a?.stepIndex || 0) > (b?.stepIndex || 0);
}

function findMaxOrderedStep(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return null;
  let best = steps[steps.length - 1];
  for (let i = steps.length - 2; i >= 0; i -= 1) {
    const cand = steps[i];
    if (isNewerOrderedStep(cand, best)) {
      best = cand;
    }
    if ((cand?.createdAtMs || 0) > 0 && (best?.createdAtMs || 0) > 0) {
      break;
    }
  }
  return best;
}

function isValidTtftStep(st) {
  const v = st?.ttftSec;
  return v != null && Number.isFinite(Number(v)) && Number(v) >= 0;
}

function isValidTokPerSecStep(st) {
  if (
    !st ||
    st.isCompactionStep ||
    st.isImageGenStep ||
    st.isReverted ||
    st.isFailedAttemptStep
  ) {
    return false;
  }
  const v = st.tokPerSec;
  return v != null && Number.isFinite(Number(v)) && Number(v) > 0;
}

function findLastValidMetricStepsForAgent(steps) {
  let latestTtftStep = null;
  let latestTpsStep = null;
  if (!Array.isArray(steps) || steps.length === 0) {
    return { latestTtftStep, latestTpsStep };
  }
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const st = steps[i];
    if (isValidTtftStep(st) && (!latestTtftStep || isNewerOrderedStep(st, latestTtftStep))) {
      latestTtftStep = st;
    }
    if (isValidTokPerSecStep(st) && (!latestTpsStep || isNewerOrderedStep(st, latestTpsStep))) {
      latestTpsStep = st;
    }
    if (
      latestTtftStep &&
      latestTpsStep &&
      (latestTtftStep.createdAtMs || 0) > 0 &&
      (latestTpsStep.createdAtMs || 0) > 0 &&
      (st?.createdAtMs || 0) > 0
    ) {
      break;
    }
  }
  return { latestTtftStep, latestTpsStep };
}

/**
 * 为大 Swarm 选择需要从 SQLite 水合完整 `detail_json` 的子代理集合，并按需扩容热缓存。
 *
 * - 完整视图（`omitSteps: false`）在不超过热缓存物理上限（默认 256，留 1 槽给主会话）时全量水合；
 * - 精简视图（`omitSteps: true`）超过 48 个子代理，或任一视图超过物理上限时，
 *   按「运行中主线 → 运行中旁问 → 近期非空主线 → 近期非空旁问」顺序严格控制在容量上限内，
 *   杜绝跨轮询 SQLite LRU 颠簸，同时保障主线 `contextMetricAgent` 始终水合。
 */
export function selectSwarmSubagentHydrationSet(
  subagentSummaries,
  cacheStore,
  { omitSteps = false } = {}
) {
  const subs = Array.isArray(subagentSummaries) ? subagentSummaries : [];
  if (subs.length === 0) return null;

  const canExpand = typeof cacheStore?.ensureHotSessionCapacity === 'function';
  const currentLimit =
    typeof cacheStore?.getHotSessionLimit === 'function'
      ? Math.max(1, Number(cacheStore.getHotSessionLimit()) || 64)
      : 64;
  const maxStoreCap = canExpand ? Math.max(currentLimit, MAX_STORE_HOT_SESSION_CAP) : currentLimit;
  const maxHydratableSubs = Math.max(0, maxStoreCap - 1);

  const needsSelectiveHydration =
    subs.length > maxHydratableSubs ||
    (Boolean(omitSteps) && subs.length > LARGE_SWARM_SLIM_HYDRATE_THRESHOLD);

  if (!needsSelectiveHydration) {
    const requiredHotSessions = subs.length + 1;
    if (requiredHotSessions > currentLimit && canExpand) {
      cacheStore.ensureHotSessionCapacity(Math.min(maxStoreCap, requiredHotSessions + 16));
    }
    return null;
  }

  const runningMainline = [];
  const runningSide = [];
  const idleMainlineWithSteps = [];
  const idleSideWithSteps = [];

  for (let i = 0; i < subs.length; i += 1) {
    const subSum = subs[i];
    const cidLower = String(subSum?.cascadeId || '').toLowerCase();
    if (!cidLower) continue;
    const cachedRaw = findTrajectoryCacheEntry(subSum.cascadeId, cacheStore, { hydrate: false });
    const isSideQ = Boolean(
      subSum?.isSideQuestion ||
        cachedRaw?.isSideQuestion ||
        subSum?.subagentSpec?.typeName === 'side_question' ||
        cachedRaw?.subagentSpec?.typeName === 'side_question'
    );
    const modMs = Number(subSum?.lastModifiedMs || cachedRaw?.lastModifiedMs || 0);
    const stepLen = Array.isArray(cachedRaw?.steps)
      ? cachedRaw.steps.length
      : Number(subSum?.stepCount || 0);

    if (subSum?.status === 'CASCADE_RUN_STATUS_RUNNING') {
      (isSideQ ? runningSide : runningMainline).push({ cidLower, modMs });
    } else if (stepLen > 0) {
      (isSideQ ? idleSideWithSteps : idleMainlineWithSteps).push({ cidLower, modMs });
    }
  }

  const byModDesc = (a, b) => b.modMs - a.modMs;
  runningMainline.sort(byModDesc);
  runningSide.sort(byModDesc);
  idleMainlineWithSteps.sort(byModDesc);
  idleSideWithSteps.sort(byModDesc);

  const runningTotal = runningMainline.length + runningSide.length;
  const targetMax = omitSteps
    ? Math.min(maxHydratableSubs, runningTotal + LARGE_SWARM_RECENT_HYDRATE_LIMIT)
    : maxHydratableSubs;

  const hydrateSet = new Set();
  const addFrom = (list) => {
    for (let i = 0; i < list.length && hydrateSet.size < targetMax; i += 1) {
      hydrateSet.add(list[i].cidLower);
    }
  };
  addFrom(runningMainline);
  addFrom(runningSide);
  addFrom(idleMainlineWithSteps);
  addFrom(idleSideWithSteps);

  const requiredHotSessions = hydrateSet.size + 1;
  if (requiredHotSessions > currentLimit && canExpand) {
    cacheStore.ensureHotSessionCapacity(Math.min(maxStoreCap, requiredHotSessions + 16));
  }
  return hydrateSet;
}
export function roundSessionCost(val) {
  if (!Number.isFinite(val) || val <= 0) return 0;
  return val < 0.01 ? +val.toFixed(4) : +val.toFixed(2);
}

function buildMainPromptCacheAnchor({
  cascadeId,
  title,
  mainAgentTelemetry,
  enrichedActiveSteps,
  context,
  subAgentTelemetries,
}) {
  const steps = Array.isArray(enrichedActiveSteps) ? enrichedActiveSteps : [];
  let latestLiveStep = null;
  let lastTouchStep = null;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const st = steps[i];
    if (!st || st.isReverted) continue;
    if (!latestLiveStep) {
      latestLiveStep = st;
    }
    if (
      !st.isFailedAttemptStep &&
      !st.isImageGenStep &&
      Number(st.createdAtMs) > 0 &&
      Number(st.inputTokens || 0) + Number(st.cacheReadTokens || 0) > 0
    ) {
      lastTouchStep = st;
      break;
    }
  }
  const lastTouchMs = lastTouchStep ? Math.floor(Number(lastTouchStep.createdAtMs)) : 0;
  const modelKey = String(lastTouchStep?.modelKey || '');
  const modelUpstream = String(
    lastTouchStep?.baseModelUpstream ||
      lastTouchStep?.modelUpstream ||
      mainAgentTelemetry?.activeModelUpstream ||
      ''
  );
  const modelLabel = String(
    lastTouchStep?.baseModelLabel ||
      lastTouchStep?.modelLabel ||
      mainAgentTelemetry?.activeBaseModelLabel ||
      mainAgentTelemetry?.activeModelLabel ||
      ''
  );
  const modelFamily = String(lastTouchStep?.family || 'Other');
  const modelGroupId = derivePromptCacheModelGroupId({
    modelKey,
    modelUpstream,
    modelLabel,
  });
  return {
    cascadeId: String(cascadeId || ''),
    title: String(title || ''),
    isMainRunning: mainAgentTelemetry?.isRunning === true,
    hasRunningSubagents: Array.isArray(subAgentTelemetries)
      ? subAgentTelemetries.some((ag) => ag?.isRunning === true)
      : false,
    waitingApproval: Boolean(mainAgentTelemetry?.liveActivity?.waitingApproval),
    lastTouchMs,
    lastStepIsCompaction: Boolean(latestLiveStep?.isCompactionStep),
    contextTokens: Math.max(0, Number(context?.totalTokens || 0)),
    contextLimitTokens: Math.max(
      0,
      Number(context?.compactionLimitTokens || context?.limitTokens || 256000)
    ),
    contextPct: Math.max(0, Number(context?.usedPct || 0)),
    modelKey,
    modelGroupId,
    modelFamily,
    modelLabel,
  };
}

function snapshotFallbackUpstreams(fallbackModelKeys, upstream) {
  const map = new Map();
  if (fallbackModelKeys && upstream) {
    for (const key of fallbackModelKeys) {
      map.set(key, upstream.get(key) || '');
    }
  }
  return map;
}

function sameFallbackUpstreams(prevMap, fallbackModelKeys, upstream) {
  if (!prevMap) return !fallbackModelKeys || fallbackModelKeys.size === 0;
  if ((fallbackModelKeys?.size || 0) !== prevMap.size) return false;
  for (const [key, val] of prevMap.entries()) {
    if (!fallbackModelKeys.has(key) || (upstream?.get(key) || '') !== val) return false;
  }
  return true;
}

function prepareAgentSteps(
  rawSteps,
  resolveStepModel,
  upstream,
  agentFields,
  reuseInputs,
  fallbackStaticContext = null,
  accountingRev = 0
) {
  const facts = readTrajectoryModelFacts(rawSteps, accountingRev);
  for (const [key, model] of facts.upstream) upstream.set(key, model);
  const agentStepPrepCache = reuseInputs?.preparedAgentSteps;
  const canCache = Boolean(agentStepPrepCache && Array.isArray(rawSteps));
  let reusable = null;
  let common = 0;
  if (canCache) {
    const oldSteps = reuseInputs.previousByAgent?.get(agentFields.agentCascadeId)?.deref();
    const previous = agentStepPrepCache.get(rawSteps) || reuseInputs.previousPreparedAgentSteps?.get(oldSteps);
    reuseInputs.byAgent.set(agentFields.agentCascadeId, new WeakRef(rawSteps));
    if (
      previous &&
      isDeepStrictEqual(previous.agentFields, agentFields) &&
      previous.catalogRevision === reuseInputs.catalogRevision &&
      previous.phaseEpoch === reuseInputs.phaseEpoch &&
      (previous.promptCacheTtlSig || '') === (reuseInputs.promptCacheTtlSig || '') &&
      sameTelemetryModelMap(previous.dynamicModelMap, reuseInputs.dynamicModelMap) &&
      isDeepStrictEqual(previous.fallbackStaticContext || null, fallbackStaticContext || null) &&
      sameFallbackUpstreams(previous.fallbackUpstreams, facts.fallbackModelKeys, upstream)
    ) {
      if (oldSteps === rawSteps && previous.count === rawSteps.length && previous.accountingRev === accountingRev) {
        agentStepPrepCache.set(rawSteps, previous);
        return previous.prepared;
      }
      if (oldSteps !== rawSteps && oldSteps?.length === previous.count) {
        reusable = previous;
        common = activeStepPrefix(oldSteps, rawSteps);
      }
    }
  }
  const reuse = { common, previous: reusable?.checkpoint };
  const enrichedRes = enrichActiveConversationSteps(
    rawSteps,
    resolveStepModel,
    upstream,
    agentFields,
    reuseInputs?.promptCacheTtlSettings || null,
    reuse
  );
  const taggedSteps = enrichedRes.enrichedActiveSteps;
  const liveTaggedSteps = taggedSteps.filter((st) => !st?.isReverted);
  const latestLiveEnriched =
    liveTaggedSteps.length > 0 ? liveTaggedSteps[liveTaggedSteps.length - 1] : null;
  const models = reduceActiveModels(taggedSteps, resolveStepModel, reusable?.models);
  const prepared = {
    enrichedRes,
    models,
    recentSteps: taggedSteps.slice().reverse(),
    ctxRes: extractActiveContextTelemetry(
      liveTaggedSteps,
      latestLiveEnriched,
      enrichedRes.sessionInputTokens,
      enrichedRes.sessionCacheReadTokens,
      fallbackStaticContext
    ),
    modelBreakdown: models.rows,
  };
  // 代理的富化步骤随当前会话的组装缓存一起淘汰，轨迹热缓存不延长这些衍生数据的寿命。
  if (canCache) {
    agentStepPrepCache.set(rawSteps, {
      models, checkpoint: reuse.next, count: rawSteps.length, accountingRev,
      agentFields,
      catalogRevision: reuseInputs.catalogRevision,
      phaseEpoch: reuseInputs.phaseEpoch,
      promptCacheTtlSig: reuseInputs.promptCacheTtlSig || '',
      dynamicModelMap: reuseInputs.dynamicModelMap,
      fallbackStaticContext: fallbackStaticContext || null,
      fallbackUpstreams: snapshotFallbackUpstreams(facts.fallbackModelKeys, upstream),
      prepared,
    });
  }
  return prepared;
}

/**
 * 构建单个代理（主代理或子代理）的标准遥测单元对象。
 */
export function buildAgentUnitTelemetry({
  agentId,
  cascadeId,
  isMain,
  isSideQuestion = false,
  sideIndex = 0,
  agentKind = isMain ? 'main' : isSideQuestion ? 'side_question' : 'subagent',
  agentOrdinal = isMain ? 0 : isSideQuestion ? sideIndex : 0,
  customRole = '',
  swarmState = '',
  isSwarmAuxiliary = false,
  index,
  shortLabel,
  badgeText,
  role,
  typeName,
  agentLabel,
  status,
  rawSteps,
  accountingRev = 0,
  fallbackStaticContext = null,
  liveActivity = null,
  fallbackLastModMs,
  resolveStepModel,
  knownUpstreamByModelKey,
  includeRecentSteps = true,
  reuseInputs = null,
}) {
  const { enrichedRes, models, ctxRes, modelBreakdown, recentSteps } = prepareAgentSteps(
    rawSteps,
    resolveStepModel,
    knownUpstreamByModelKey,
    {
      agentId,
      agentCascadeId: cascadeId,
      agentKind,
      agentOrdinal,
      agentCustomRole: customRole,
      agentLabel,
      agentBadge: badgeText,
      agentRole: role,
      agentIndex: index,
      isSubagent: !isMain,
      ...(isSideQuestion ? { isSideQuestion: true, sideIndex } : {}),
    },
    reuseInputs,
    fallbackStaticContext,
    accountingRev
  );
  const taggedSteps = enrichedRes.enrichedActiveSteps;
  const latestMetric = enrichedRes.latestMetricStep;
  const latestModel = enrichedRes.latestEnriched?.hasKnownModel
    ? enrichedRes.latestEnriched
    : latestMetric || enrichedRes.latestEnriched;
  const lastModifiedMs =
    enrichedRes.latestEnriched?.createdAtMs || fallbackLastModMs || 0;
  const isRunning = status === 'CASCADE_RUN_STATUS_RUNNING';
  const resolvedLiveActivity = isRunning
    ? liveActivity ||
      extractLiveActivity([], true, lastModifiedMs || fallbackLastModMs || 0)
    : null;

  return {
    enrichedRes,
    models,
    taggedSteps,
    recentSteps,
    ctxRes,
    telemetryUnit: {
      agentId,
      cascadeId,
      isMain,
      agentKind,
      agentOrdinal,
      customRole,
      ...(swarmState ? { swarmState } : {}),
      ...(isSwarmAuxiliary ? { isSwarmAuxiliary: true } : {}),
      ...(isSideQuestion ? { isSideQuestion: true, sideIndex } : {}),
      index,
      shortLabel,
      badgeText,
      role,
      typeName,
      isRunning,
      status: status || 'IDLE',
      liveActivity: resolvedLiveActivity,
      stepCount: enrichedRes.realStepCount,
      latestTokPerSec: latestMetric?.tokPerSec ?? null,
      lastKnownTokPerSec: enrichedRes.lastKnownTokPerSec ?? null,
      latestStreamTokPerSec: latestMetric?.streamTokPerSec ?? null,
      latestStreamSec: latestMetric?.nativeStreamSec ?? null,
      latestStreamSpeedReason: latestMetric?.streamSpeedReason ?? null,
      latestStreamBufferedHint: Boolean(latestMetric?.streamBufferedHint),
      latestOutputTokens: latestMetric?.outputTokens ?? null,
      latestThinkingTokens: latestMetric?.thinkingTokens ?? null,
      latestTtftSec: latestMetric?.ttftSec ?? null,
      lastKnownTtftSec: enrichedRes.lastKnownTtftSec ?? null,
      latestSpeedReason: latestMetric?.selectedSpeedReason ?? null,
      avgTokPerSec: enrichedRes.sessionAvgTokPerSec,
      speedSummary: enrichedRes.sessionSpeed,
      ttftSummary: enrichedRes.sessionTtft,
      latestStepCostUsd: latestMetric?.costUsd ?? null,
      sessionCostUsd: roundSessionCost(enrichedRes.sessionCostUsd),
      sessionUnpricedCalls: enrichedRes.sessionUnpricedCalls,
      inputTokens: enrichedRes.sessionInputTokens,
      cacheReadTokens: enrichedRes.sessionCacheReadTokens,
      outputTokens: enrichedRes.sessionOutputTokens,
      totalTokens:
        enrichedRes.sessionInputTokens +
        enrichedRes.sessionCacheReadTokens +
        enrichedRes.sessionOutputTokens,
      latestPromptTokens: latestMetric
        ? Number(latestMetric.inputTokens || 0) +
          Number(latestMetric.cacheReadTokens || 0)
        : 0,
      latestCacheHitPct: ctxRes.latestCacheHitPct,
      sessionCacheHitPct: ctxRes.sessionCacheHitPct,
      cacheMissSummary: enrichedRes.cacheMissSummary,
      hasKnownModel: Boolean(latestModel?.hasKnownModel),
      activeModelKey: latestModel?.modelKey || '',
      latestModelKey: latestModel?.modelKey || '',
      activeBaseModelShort: latestModel?.baseModelShort || '',
      activeBaseModelLabel: latestModel?.baseModelLabel || '',
      activeModelShort: latestModel?.modelShort || '模型未知',
      activeModelLabel: latestModel?.modelLabel || '模型未知',
      activeModelUpstream:
        latestModel?.modelUpstream ||
        latestModel?.modelShort ||
        '模型未知',
      context: ctxRes.context,
      ...(includeRecentSteps ? { recentSteps } : {}),
      modelBreakdown,
      lastModifiedMs,
    },
  };
}

export function classifySubagentDisplayMeta(subSum, subEntry, idx, counters) {
  const subSpec = subSum.subagentSpec || subEntry?.subagentSpec || null;
  const isSideQ = Boolean(
    subSum.isSideQuestion || subEntry?.isSideQuestion || subSpec?.typeName === 'side_question'
  );
  const rawRole =
    subSpec?.role || subSum.agentScriptName || subEntry?.agentScriptName || subSpec?.typeName || '';
  const parsedSwarm = !isSideQ
    ? parseSwarmWorkerRole({
        role: subSpec?.role || '',
        typeName: subSpec?.typeName || '',
        agentScriptName: subSum.agentScriptName || subEntry?.agentScriptName || '',
        memberName: subSum.swarmMemberName || '',
      })
    : { isSwarmWorker: false };
  const isSwarmW = Boolean(!isSideQ && (subSum.isSwarmWorker || parsedSwarm.isSwarmWorker));
  const isSubRunning = subSum.status === 'CASCADE_RUN_STATUS_RUNNING';
  const isKilled = Boolean(subSum.killed || subSum.swarmState === 'killed');
  const subIndex = idx + 1;
  let sideIndex = 0;
  let agentKind = 'subagent';
  let agentOrdinal = 0;
  let customRole = '';
  let swarmState = '';
  let isSwarmAuxiliary = false;
  let shortLabel = '';
  let badgeText = '';
  let roleLabel = '';
  let runningRole = '';
  let typeName = '';
  let agentLabel = '';

  if (isSideQ) {
    sideIndex = ++counters.side;
    agentKind = 'side_question';
    agentOrdinal = sideIndex;
    shortLabel = `旁路提问 #${sideIndex}`;
    badgeText = `旁${sideIndex}`;
    const cleanSideRole =
      rawRole &&
      rawRole !== '旁路提问' &&
      rawRole !== 'Side Question' &&
      rawRole !== 'side_question'
        ? rawRole
        : '';
    customRole = cleanSideRole;
    roleLabel = cleanSideRole || '旁路提问';
    runningRole = cleanSideRole || shortLabel;
    typeName = 'side_question';
    agentLabel = cleanSideRole ? `${shortLabel} · ${cleanSideRole}` : shortLabel;
  } else if (isSwarmW) {
    const swOrd = ++counters.swarm;
    agentKind = 'swarm_worker';
    agentOrdinal = swOrd;
    const memberTag = parsedSwarm.memberName ? `@${parsedSwarm.memberName}` : '';
    customRole = memberTag;
    shortLabel = `蜂群 #${swOrd}`;
    badgeText = `蜂${swOrd}`;
    roleLabel = memberTag || '蜂群';
    runningRole = memberTag || shortLabel;
    typeName = 'worker';
    agentLabel = memberTag ? `${shortLabel} · ${memberTag}` : shortLabel;
    swarmState = isKilled ? 'killed' : isSubRunning ? 'working' : subSum.swarmState || 'waiting';
    isSwarmAuxiliary = Boolean(subSum.isSwarmAuxiliary || parsedSwarm.isAuxiliary);
  } else {
    const subOrd = ++counters.normal;
    agentKind = 'subagent';
    agentOrdinal = subOrd;
    customRole = rawRole && rawRole !== '子代理' && rawRole !== 'Subagent' ? rawRole : '';
    shortLabel = `子代理 #${subOrd}`;
    badgeText = `子${subOrd}`;
    roleLabel = rawRole || '子代理';
    runningRole = rawRole || shortLabel;
    typeName = subSpec?.typeName || '';
    agentLabel = rawRole ? `${shortLabel} · ${rawRole}` : shortLabel;
  }

  return {
    subSpec,
    isSideQ,
    isSwarmW,
    isSubRunning,
    isKilled,
    subIndex,
    sideIndex,
    agentKind,
    agentOrdinal,
    customRole,
    swarmState,
    isSwarmAuxiliary,
    shortLabel,
    badgeText,
    roleLabel,
    runningRole,
    typeName,
    agentLabel,
  };
}

export function buildActiveConversationAssembly({
  activeCascadeId,
  activeConvSummary,
  activeEntry,
  resolveStepModel,
  knownUpstreamByModelKey,
  modelInputs,
  accountScope,
  endpointId = LOCAL_ENDPOINT_ID,
  cacheStore = null,
  omitSteps = false,
}) {
  const activeSteps = activeEntry?.steps || EMPTY_AGENT_STEPS;
  const subagentSummaries = activeConvSummary?.subagents || [];
  const slimAssembly = Boolean(omitSteps && subagentSummaries.length > 0);
  const epKey = String(endpointId || LOCAL_ENDPOINT_ID);
  const fullCacheKey = `${epKey}::${String(activeCascadeId || '__empty__').toLowerCase()}`;
  const cacheKey = slimAssembly ? `${fullCacheKey}::slim` : fullCacheKey;

  const hydrateSubCidSet = selectSwarmSubagentHydrationSet(subagentSummaries, cacheStore, {
    omitSteps: slimAssembly,
  });
  const subEntries = subagentSummaries.map((subSum) => {
    const cidLower = String(subSum?.cascadeId || '').toLowerCase();
    const shouldHydrate = !hydrateSubCidSet || hydrateSubCidSet.has(cidLower);
    return findTrajectoryCacheEntry(subSum.cascadeId, cacheStore, { hydrate: shouldHydrate });
  });
  const subRawStepsList = subEntries.map((entry) => entry?.steps || EMPTY_AGENT_STEPS);
  const facts = [readTrajectoryModelFacts(activeSteps, activeEntry?._accountingRev),
    ...subRawStepsList.map((steps, i) => readTrajectoryModelFacts(steps, subEntries[i]?._accountingRev))];
  const combinedFallbackKeys = new Set();
  for (const agent of facts) {
    for (const key of agent.fallbackModelKeys) combinedFallbackKeys.add(key);
  }

  const assemblyMetaSig = JSON.stringify([
    activeCascadeId || '',
    activeConvSummary?.title || '',
    activeConvSummary?.swarmTitle || '',
    activeConvSummary?.status || 'IDLE',
    activeConvSummary?.lastModifiedMs || activeEntry?.lastModifiedMs || 0,
    activeConvSummary?.liveActivity || null,
    activeSteps.length, activeEntry?._accountingRev || 0,
    activeEntry?.lastKnownStaticContext || null,
    subagentSummaries.map((subSum, idx) => {
      const subEntry = subEntries[idx];
      const subSpec = subSum.subagentSpec || subEntry?.subagentSpec || null;
      return [
        subSum.cascadeId || '',
        subSum.status || 'IDLE',
        Boolean(subSum.killed),
        subSum.swarmState || '',
        Boolean(subSum.isSwarmWorker),
        Boolean(subSum.isSwarmAuxiliary),
        Boolean(subSum.isSideQuestion || subEntry?.isSideQuestion),
        subSum.swarmMemberName || '',
        subSum.agentScriptName || subEntry?.agentScriptName || '',
        subSum.lastModifiedMs || subEntry?.lastModifiedMs || 0,
        subSum.liveActivity || null,
        subRawStepsList[idx].length, subEntry?._accountingRev || 0,
        subEntry?.lastKnownStaticContext || null,
        subSpec?.role || '',
        subSpec?.typeName || '',
      ];
    }),
  ]);

  const checkAssemblyHit = (key) => {
    const rec = conversationAssemblyCache.get(key);
    const prevMain = rec?.main.deref();
    const cached = rec?.data.get(prevMain);
    const isSameScope =
      cached &&
      cached.accountScope === accountScope &&
      cached.endpointSig === modelInputs.endpointSig &&
      cached.catalogRevision === modelInputs.catalogRevision &&
      cached.phaseEpoch === modelInputs.phaseEpoch &&
      (cached.promptCacheTtlSig || '') === (modelInputs.promptCacheTtlSig || '') &&
      sameTelemetryModelMap(cached.dynamicModelMap, modelInputs.dynamicModelMap);
    const hit =
      Boolean(isSameScope) &&
      prevMain === activeSteps &&
      cached.assemblyMetaSig === assemblyMetaSig &&
      cached.subRawStepsList.length === subRawStepsList.length &&
      cached.subRawStepsList.every((ref, idx) => ref.deref() === subRawStepsList[idx]) &&
      sameFallbackUpstreams(
        cached.fallbackUpstreams,
        combinedFallbackKeys,
        knownUpstreamByModelKey
      );
    return { record: rec, cachedAssembly: cached, sameScope: Boolean(isSameScope), hit };
  };

  // Slim 请求优先复用已命中的完整缓存，避免折叠胶囊与完整面板交替轮询时互相驱逐
  if (slimAssembly) {
    const fullCheck = checkAssemblyHit(fullCacheKey);
    if (fullCheck.hit) {
      conversationAssemblyCache.delete(fullCacheKey);
      conversationAssemblyCache.set(fullCacheKey, fullCheck.record);
      for (const agent of facts) {
        for (const [key, model] of agent.upstream) knownUpstreamByModelKey.set(key, model);
      }
      return fullCheck.cachedAssembly.result;
    }
  }

  const { record, cachedAssembly, sameScope, hit } = checkAssemblyHit(cacheKey);
  if (hit) {
    conversationAssemblyCache.delete(cacheKey);
    conversationAssemblyCache.set(cacheKey, record);
    // 命中时同样按主、子代理顺序合并上游身份，供后续 quick stats 使用。
    for (const agent of facts) {
      for (const [key, model] of agent.upstream) knownUpstreamByModelKey.set(key, model);
    }
    return cachedAssembly.result;
  }

  const fallbackUpstreams = snapshotFallbackUpstreams(combinedFallbackKeys, knownUpstreamByModelKey);
  const preparedAgentSteps = new WeakMap();
  const agentReuseInputs = {
    ...modelInputs,
    endpointId: epKey,
    activeCascadeId,
    accountScope,
    preparedAgentSteps,
    byAgent: new Map(),
    previousByAgent: sameScope ? cachedAssembly.byAgent : null,
    previousPreparedAgentSteps: sameScope ? cachedAssembly.preparedAgentSteps : null,
  };
  const mainUnit = buildAgentUnitTelemetry({
    agentId: 'main',
    cascadeId: activeCascadeId,
    isMain: true,
    index: 0,
    shortLabel: '主代理',
    badgeText: '主',
    role: '主代理',
    typeName: 'root',
    agentLabel: '主代理',
    status: activeConvSummary?.status || 'IDLE',
    rawSteps: activeSteps,
    accountingRev: activeEntry?._accountingRev || 0,
    fallbackStaticContext: activeEntry?.lastKnownStaticContext || null,
    liveActivity: activeConvSummary?.liveActivity || null,
    fallbackLastModMs: activeConvSummary?.lastModifiedMs || activeEntry?.lastModifiedMs || 0,
    resolveStepModel,
    knownUpstreamByModelKey,
    includeRecentSteps: false,
    reuseInputs: agentReuseInputs,
  });

  const enrichedActiveSteps = mainUnit.taggedSteps;
  const {
    latestEnriched,
    sessionSpeed,
    sessionTtft,
    sessionAvgTokPerSec,
    sessionCostUsd,
    sessionUnpricedCalls,
    sessionInputTokens,
    sessionCacheReadTokens,
    sessionOutputTokens,
  } = mainUnit.enrichedRes;
  const { latestCacheHitPct, sessionCacheHitPct, context } = mainUnit.ctxRes;
  const mainAgentTelemetry = mainUnit.telemetryUnit;
  const mainModelBreakdown = mainAgentTelemetry.modelBreakdown;

  const activeFamilyCascadeIds = new Set(activeCascadeId ? [activeCascadeId.toLowerCase()] : []);
  const subAgentTelemetries = [];
  const hasSubagentSummaries = subagentSummaries.length > 0;
  const mainStepsForFamily = enrichedActiveSteps;
  const allCombinedRawSteps = hasSubagentSummaries ? activeSteps.slice() : [];
  const allCombinedEnrichedSteps = hasSubagentSummaries && !slimAssembly ? mainStepsForFamily.slice() : [];
  const slimAgentModelMaps = slimAssembly && mainUnit.models?.end?.stats ? [mainUnit.models.end.stats] : [];
  let slimLatestFamilyStep = slimAssembly ? findMaxOrderedStep(mainStepsForFamily) : null;
  const mainValidMetrics = slimAssembly ? findLastValidMetricStepsForAgent(mainStepsForFamily) : null;
  let slimLatestTtftStep = mainValidMetrics?.latestTtftStep || null;
  let slimLatestTpsStep = mainValidMetrics?.latestTpsStep || null;
  const hydratedCacheMissSummaries = [mainAgentTelemetry.cacheMissSummary];
  let totalRawSessionCostUsd = sessionCostUsd;
  let totalFamilyInputTokens = sessionInputTokens;
  let totalFamilyCacheReadTokens = sessionCacheReadTokens;
  let totalFamilyOutputTokens = sessionOutputTokens;

  const subCounters = { normal: 0, swarm: 0, side: 0 };
  for (let idx = 0; idx < subagentSummaries.length; idx++) {
    const subSum = subagentSummaries[idx];
    const subCid = subSum.cascadeId;
    activeFamilyCascadeIds.add(String(subCid || '').toLowerCase());
    const subEntry = subEntries[idx];
    const subRawSteps = subRawStepsList[idx];
    for (const step of subRawSteps) allCombinedRawSteps.push(step);

    const {
      isSideQ,
      subIndex,
      sideIndex,
      agentKind,
      agentOrdinal,
      customRole,
      swarmState,
      isSwarmAuxiliary,
      shortLabel,
      badgeText,
      roleLabel,
      typeName,
      agentLabel,
    } = classifySubagentDisplayMeta(subSum, subEntry, idx, subCounters);

    const subUnit = buildAgentUnitTelemetry({
      agentId: subCid,
      cascadeId: subCid,
      isMain: false,
      isSideQuestion: isSideQ,
      sideIndex,
      agentKind,
      agentOrdinal,
      customRole,
      swarmState,
      isSwarmAuxiliary,
      index: subIndex,
      shortLabel,
      badgeText,
      role: roleLabel,
      typeName,
      agentLabel,
      status: subSum.status || 'IDLE',
      rawSteps: subRawSteps,
      accountingRev: subEntry?._accountingRev || 0,
      fallbackStaticContext: subEntry?.lastKnownStaticContext || null,
      liveActivity: subSum.liveActivity || null,
      fallbackLastModMs: subSum.lastModifiedMs || subEntry?.lastModifiedMs || 0,
      resolveStepModel,
      knownUpstreamByModelKey,
      includeRecentSteps: false,
      reuseInputs: agentReuseInputs,
    });

    const isColdSub = Boolean(subEntry?._coldSteps);
    if (slimAssembly) {
      if (subUnit.models?.end?.stats) {
        slimAgentModelMaps.push(subUnit.models.end.stats);
      }
      const subMaxStep = findMaxOrderedStep(subUnit.taggedSteps);
      if (subMaxStep && isNewerOrderedStep(subMaxStep, slimLatestFamilyStep)) {
        slimLatestFamilyStep = subMaxStep;
      }
      const subValidMetrics = findLastValidMetricStepsForAgent(subUnit.taggedSteps);
      if (
        subValidMetrics.latestTtftStep &&
        (!slimLatestTtftStep || isNewerOrderedStep(subValidMetrics.latestTtftStep, slimLatestTtftStep))
      ) {
        slimLatestTtftStep = subValidMetrics.latestTtftStep;
      }
      if (
        subValidMetrics.latestTpsStep &&
        (!slimLatestTpsStep || isNewerOrderedStep(subValidMetrics.latestTpsStep, slimLatestTpsStep))
      ) {
        slimLatestTpsStep = subValidMetrics.latestTpsStep;
      }
    } else {
      for (const step of subUnit.taggedSteps) allCombinedEnrichedSteps.push(step);
    }
    if (!isColdSub) {
      hydratedCacheMissSummaries.push(subUnit.telemetryUnit.cacheMissSummary);
    }
    totalRawSessionCostUsd += subUnit.enrichedRes.sessionCostUsd;
    totalFamilyInputTokens += subUnit.enrichedRes.sessionInputTokens;
    totalFamilyCacheReadTokens += subUnit.enrichedRes.sessionCacheReadTokens;
    totalFamilyOutputTokens += subUnit.enrichedRes.sessionOutputTokens;
    subAgentTelemetries.push({
      ...subUnit.telemetryUnit,
      ...(isColdSub ? { cacheMissSummary: null } : {}),
      recentSteps: slimAssembly ? subUnit.taggedSteps.slice(-64).reverse() : subUnit.recentSteps,
    });
  }

  const allAgents = [mainAgentTelemetry, ...subAgentTelemetries];
  let aggregatedTelemetry = mainAgentTelemetry;
  let mainRecentSteps = mainUnit.recentSteps;
  let familyTurns = null;
  let familyModels = null;

  if (subAgentTelemetries.length > 0) {
    if (slimAssembly) {
      mainRecentSteps = mainStepsForFamily.slice(-64).reverse();
    } else {
      allCombinedEnrichedSteps.sort(
        (a, b) =>
          (a.createdAtMs || 0) - (b.createdAtMs || 0) ||
          (a.agentIndex || 0) - (b.agentIndex || 0) ||
          (a.stepIndex || 0) - (b.stepIndex || 0)
      );

      familyTurns = assignFamilyTurns(mainStepsForFamily, allCombinedEnrichedSteps,
        sameScope ? cachedAssembly.familyTurns : null);
      const mapped = step => familyTurns.get(step) || step;
      mainRecentSteps = mainRecentSteps.map(mapped);
      for (const agent of subAgentTelemetries) agent.recentSteps = agent.recentSteps.map(mapped);
    }
    const combinedSpeed = summarizeSpeed(allCombinedRawSteps);
    const combinedTtft = summarizeTtft(allCombinedRawSteps);
    const combinedAvgTokPerSec = roundMetric(combinedSpeed.avgTokPerSec);
    let combinedModelBreakdown;
    if (slimAssembly) {
      let mergedStats = new Map();
      for (let i = 0; i < slimAgentModelMaps.length; i += 1) {
        mergedStats = mergeModelStatsMaps(mergedStats, slimAgentModelMaps[i]);
      }
      combinedModelBreakdown = finalizeModelBreakdownMap(mergedStats);
    } else {
      familyModels = reduceActiveModels(allCombinedEnrichedSteps, resolveStepModel,
        sameScope ? cachedAssembly.familyModels : null);
      combinedModelBreakdown = familyModels.rows;
    }

    const runningAgent = allAgents.find((a) => a.isRunning);
    const latestActiveAgent =
      runningAgent ||
      allAgents
        .slice()
        .sort((a, b) => (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0))[0] ||
      mainAgentTelemetry;

    const agentsWithSteps = allAgents.filter((a) => a.stepCount > 0);
    const latestMetricAgent =
      latestActiveAgent.stepCount > 0
        ? latestActiveAgent
        : agentsWithSteps.find((a) => a.isRunning) ||
          agentsWithSteps
            .slice()
            .sort((a, b) => (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0))[0] ||
          latestActiveAgent;

    // 汇总视图与自动跟随上下文始终锁定主线（主代理与常规子代理），防止旁路提问抽屉篡改主会话 10 通道上下文水位
    const mainlineAgents = allAgents.filter((a) => !a.isSideQuestion);
    const activeMainlineAgent = !latestActiveAgent.isSideQuestion
      ? latestActiveAgent
      : mainlineAgents.find((a) => a.isRunning) ||
        mainlineAgents
          .slice()
          .sort((a, b) => (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0))[0] ||
        mainAgentTelemetry;
    const mainlineWithSteps = mainlineAgents.filter((a) => a.stepCount > 0);
    const contextMetricAgent = !latestMetricAgent.isSideQuestion
      ? latestMetricAgent
      : mainlineWithSteps.find((a) => a.isRunning) ||
        mainlineWithSteps
          .slice()
          .sort((a, b) => (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0))[0] ||
        mainAgentTelemetry;

    const roleSummaryParts = [];
    if (subCounters.swarm > 0) roleSummaryParts.push(`${subCounters.swarm} 蜂群`);
    if (subCounters.normal > 0) roleSummaryParts.push(`${subCounters.normal} 子代理`);
    if (subCounters.side > 0) {
      roleSummaryParts.push(
        roleSummaryParts.length > 0 ? `${subCounters.side} 旁问` : `${subCounters.side} 旁路提问`
      );
    }
    const aggregatedRoleLabel =
      roleSummaryParts.length > 0
        ? `主代理 + ${roleSummaryParts.join(' + ')}`
        : `主代理 + ${subAgentTelemetries.length} 子代理`;

    const totalCostUsd = roundSessionCost(totalRawSessionCostUsd);
    const totalUnpricedCalls = allAgents.reduce(
      (sum, a) => sum + (a.sessionUnpricedCalls || 0),
      0
    );
    const totalFamilyPromptTokens = totalFamilyInputTokens + totalFamilyCacheReadTokens;
    const combinedSessionCacheHitPct =
      totalFamilyPromptTokens > 0
        ? +((totalFamilyCacheReadTokens / totalFamilyPromptTokens) * 100).toFixed(1)
        : 0;

    const runningSubs = subAgentTelemetries.filter((a) => a.isRunning);
    const primaryRunningSub = runningSubs
      .slice()
      .sort((a, b) => (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0))[0];
    const activeActivityAgent =
      primaryRunningSub || (mainAgentTelemetry.isRunning ? mainAgentTelemetry : null);
    const aggregatedLiveActivity = activeActivityAgent?.liveActivity
      ? {
          ...activeActivityAgent.liveActivity,
          agentId: activeActivityAgent.agentId,
          agentKind: activeActivityAgent.agentKind || (activeActivityAgent.isMain ? 'main' : activeActivityAgent.isSideQuestion ? 'side_question' : 'subagent'),
          agentOrdinal: activeActivityAgent.agentOrdinal || 0,
          agentBadge: activeActivityAgent.badgeText,
          agentShortLabel: activeActivityAgent.shortLabel,
          agentRole: activeActivityAgent.role,
          agentIndex: activeActivityAgent.index,
          isMain: Boolean(activeActivityAgent.isMain),
          ...(activeActivityAgent.isSideQuestion
            ? { isSideQuestion: true, sideIndex: activeActivityAgent.sideIndex || 0 }
            : {}),
          parallelCount: runningSubs.length > 1 ? runningSubs.length : 1,
        }
      : null;

    const combinedLastKnownTtftSec = slimAssembly
      ? (slimLatestTtftStep ? Number(slimLatestTtftStep.ttftSec) : null) ??
        latestMetricAgent.lastKnownTtftSec ??
        null
      : findLastValidStepTtft(allCombinedEnrichedSteps) ??
        latestMetricAgent.lastKnownTtftSec ??
        null;
    const combinedLastKnownTokPerSec = slimAssembly
      ? (slimLatestTpsStep ? Number(slimLatestTpsStep.tokPerSec) : null) ??
        latestMetricAgent.lastKnownTokPerSec ??
        null
      : findLastValidStepTokPerSec(allCombinedEnrichedSteps) ??
        latestMetricAgent.lastKnownTokPerSec ??
        null;

    aggregatedTelemetry = {
      agentId: 'all',
      cascadeId: activeCascadeId,
      isMain: false,
      agentKind: 'all',
      agentOrdinal: 0,
      index: -1,
      shortLabel: '全部汇总',
      badgeText: '全部',
      role: aggregatedRoleLabel,
      typeName: 'all',
      activeAgentId: activeMainlineAgent.agentId,
      activeAgentKind: activeMainlineAgent.agentKind || (activeMainlineAgent.isMain ? 'main' : activeMainlineAgent.isSideQuestion ? 'side_question' : 'subagent'),
      activeAgentOrdinal: activeMainlineAgent.agentOrdinal || 0,
      activeAgentShortLabel: activeMainlineAgent.shortLabel,
      activeAgentBadge: activeMainlineAgent.badgeText,
      activeAgentRole: activeMainlineAgent.role,
      isRunning: allAgents.some((a) => a.isRunning),
      status: allAgents.some((a) => a.isRunning) ? 'CASCADE_RUN_STATUS_RUNNING' : 'IDLE',
      liveActivity: aggregatedLiveActivity,
      stepCount: allAgents.reduce((sum, a) => sum + Number(a.stepCount || 0), 0),
      latestTokPerSec: latestMetricAgent.latestTokPerSec,
      lastKnownTokPerSec: combinedLastKnownTokPerSec,
      latestStreamTokPerSec: latestMetricAgent.latestStreamTokPerSec ?? null,
      latestStreamSec: latestMetricAgent.latestStreamSec ?? null,
      latestStreamSpeedReason: latestMetricAgent.latestStreamSpeedReason ?? null,
      latestStreamBufferedHint: Boolean(latestMetricAgent.latestStreamBufferedHint),
      latestOutputTokens: latestMetricAgent.latestOutputTokens ?? null,
      latestThinkingTokens: latestMetricAgent.latestThinkingTokens ?? null,
      latestTtftSec: latestMetricAgent.latestTtftSec,
      lastKnownTtftSec: combinedLastKnownTtftSec,
      latestSpeedReason: latestMetricAgent.latestSpeedReason,
      avgTokPerSec: combinedAvgTokPerSec,
      speedSummary: combinedSpeed,
      ttftSummary: combinedTtft,
      latestStepCostUsd: latestMetricAgent.latestStepCostUsd,
      sessionCostUsd: totalCostUsd,
      sessionUnpricedCalls: totalUnpricedCalls,
      inputTokens: totalFamilyInputTokens,
      cacheReadTokens: totalFamilyCacheReadTokens,
      outputTokens: totalFamilyOutputTokens,
      totalTokens: totalFamilyInputTokens + totalFamilyCacheReadTokens + totalFamilyOutputTokens,
      latestPromptTokens: latestMetricAgent.latestPromptTokens ?? 0,
      latestCacheHitPct: latestMetricAgent.latestCacheHitPct,
      sessionCacheHitPct: combinedSessionCacheHitPct,
      cacheMissSummary: mergeCacheMissSummaries(hydratedCacheMissSummaries),
      hasKnownModel: Boolean(latestMetricAgent.hasKnownModel),
      activeModelKey: latestMetricAgent.activeModelKey || '',
      latestModelKey: latestMetricAgent.latestModelKey || latestMetricAgent.activeModelKey || '',
      activeBaseModelShort: latestMetricAgent.activeBaseModelShort || '',
      activeBaseModelLabel: latestMetricAgent.activeBaseModelLabel || '',
      activeModelShort: latestMetricAgent.activeModelShort,
      activeModelLabel: latestMetricAgent.activeModelLabel,
      activeModelUpstream: latestMetricAgent.activeModelUpstream,
      context: contextMetricAgent.context,
      modelBreakdown: combinedModelBreakdown,
      lastModifiedMs: latestActiveAgent.lastModifiedMs,
    };
  }

  const latestFamilyStep = slimAssembly
    ? slimLatestFamilyStep || latestEnriched
    : allCombinedEnrichedSteps.length > 0
      ? allCombinedEnrichedSteps[allCombinedEnrichedSteps.length - 1]
      : latestEnriched;

  const mainPromptCache = buildMainPromptCacheAnchor({
    cascadeId: activeCascadeId,
    title: activeConvSummary?.title || '',
    mainAgentTelemetry,
    enrichedActiveSteps,
    context,
    subAgentTelemetries,
  });

  let sessionAnomalyCount = 0;
  for (let i = 0; i < enrichedActiveSteps.length; i += 1) {
    const a = enrichedActiveSteps[i]?.anomaly;
    if (a && Number(a.count) > 0) {
      sessionAnomalyCount += Number(a.count);
    }
  }
  const latestMainStepAnomaly =
    enrichedActiveSteps.length > 0
      ? enrichedActiveSteps[enrichedActiveSteps.length - 1]?.anomaly || null
      : null;

  const activeConversation = {
    cascadeId: activeCascadeId,
    title: activeConvSummary?.title || '当前会话',
    ...(activeConvSummary?.swarmTitle ? { swarmTitle: activeConvSummary.swarmTitle } : {}),
    isRunning: activeConvSummary?.status === 'CASCADE_RUN_STATUS_RUNNING',
    status: activeConvSummary?.status || 'IDLE',
    liveActivity: mainAgentTelemetry.liveActivity || null,
    promptCache: mainPromptCache,
    sessionAnomalyCount,
    latestAnomaly: latestMainStepAnomaly,
    stepCount: mainAgentTelemetry.stepCount,
    hasSubagents: subAgentTelemetries.length > 0,
    subagentCount: subAgentTelemetries.length,
    swarmCount: subCounters.swarm,
    normalSubagentCount: subCounters.normal,
    sideQuestionCount: subCounters.side,
    totalStepsAllAgents: subAgentTelemetries.length
      ? aggregatedTelemetry.stepCount
      : mainAgentTelemetry.stepCount,
    latestTokPerSec: mainAgentTelemetry.latestTokPerSec,
    lastKnownTokPerSec:
      mainAgentTelemetry.lastKnownTokPerSec ?? findLastValidStepTokPerSec(enrichedActiveSteps),
    latestStreamTokPerSec: mainAgentTelemetry.latestStreamTokPerSec,
    latestStreamSec: mainAgentTelemetry.latestStreamSec,
    latestStreamSpeedReason: mainAgentTelemetry.latestStreamSpeedReason,
    latestStreamBufferedHint: mainAgentTelemetry.latestStreamBufferedHint,
    latestOutputTokens: mainAgentTelemetry.latestOutputTokens,
    latestThinkingTokens: mainAgentTelemetry.latestThinkingTokens,
    latestTtftSec: mainAgentTelemetry.latestTtftSec,
    lastKnownTtftSec:
      mainAgentTelemetry.lastKnownTtftSec ?? findLastValidStepTtft(enrichedActiveSteps),
    latestSpeedReason: mainAgentTelemetry.latestSpeedReason,
    avgTokPerSec: sessionAvgTokPerSec,
    speedSummary: sessionSpeed,
    ttftSummary: sessionTtft,
    latestStepCostUsd: mainAgentTelemetry.latestStepCostUsd,
    sessionCostUsd: roundSessionCost(sessionCostUsd),
    sessionUnpricedCalls,
    inputTokens: sessionInputTokens,
    cacheReadTokens: sessionCacheReadTokens,
    outputTokens: sessionOutputTokens,
    totalTokens: sessionInputTokens + sessionCacheReadTokens + sessionOutputTokens,
    latestPromptTokens: mainAgentTelemetry.latestPromptTokens,
    latestCacheHitPct,
    sessionCacheHitPct,
    cacheMissSummary: mainAgentTelemetry.cacheMissSummary,
    hasKnownModel: mainAgentTelemetry.hasKnownModel,
    activeModelKey: mainAgentTelemetry.activeModelKey || '',
    latestModelKey: mainAgentTelemetry.latestModelKey || mainAgentTelemetry.activeModelKey || '',
    activeBaseModelShort: mainAgentTelemetry.activeBaseModelShort,
    activeBaseModelLabel: mainAgentTelemetry.activeBaseModelLabel,
    activeModelShort: mainAgentTelemetry.activeModelShort,
    activeModelLabel: mainAgentTelemetry.activeModelLabel,
    activeModelUpstream: mainAgentTelemetry.activeModelUpstream,
    context,
    recentSteps: mainRecentSteps,
    modelBreakdown: mainModelBreakdown,
    agents: allAgents,
    aggregated: aggregatedTelemetry,
  };

  const result = {
    activeConversation,
    activeFamilyCascadeIds,
    latestFamilyStep,
  };

  let assemblyStepBudget = 0;
  if (slimAssembly) {
    assemblyStepBudget = Array.isArray(mainRecentSteps) ? mainRecentSteps.length : 0;
    for (const ag of subAgentTelemetries) {
      if (Array.isArray(ag?.recentSteps)) assemblyStepBudget += ag.recentSteps.length;
    }
  } else {
    assemblyStepBudget = Array.isArray(activeSteps) ? activeSteps.length : 0;
    for (const subSteps of subRawStepsList) {
      if (Array.isArray(subSteps)) assemblyStepBudget += subSteps.length;
    }
  }
  conversationAssemblyCache.delete(cacheKey);
  // 热轨迹被淘汰后，组装结果和尾部检查点随原数组一起释放。
  const data = new WeakMap();
  data.set(activeSteps, {
    familyTurns, familyModels, accountScope, endpointSig: modelInputs.endpointSig,
    byAgent: agentReuseInputs.byAgent,
    subRawStepsList: subRawStepsList.map(steps => new WeakRef(steps)),
    preparedAgentSteps,
    assemblyMetaSig,
    catalogRevision: modelInputs.catalogRevision,
    phaseEpoch: modelInputs.phaseEpoch,
    promptCacheTtlSig: modelInputs.promptCacheTtlSig || '',
    dynamicModelMap: modelInputs.dynamicModelMap,
    fallbackUpstreams,
    result,
  });
  conversationAssemblyCache.set(cacheKey, { main: new WeakRef(activeSteps), data, stepBudget: assemblyStepBudget });
  const endpointPrefixOf = (k) => {
    const str = String(k || '');
    const sep = str.indexOf('::');
    return sep >= 0 ? str.slice(0, sep) : str;
  };
  let totalAssemblySteps = 0;
  const endpointEntryCounts = new Map();
  for (const [k, rec] of conversationAssemblyCache.entries()) {
    totalAssemblySteps += Number(rec?.stepBudget || 0);
    const ep = endpointPrefixOf(k);
    endpointEntryCounts.set(ep, (endpointEntryCounts.get(ep) || 0) + 1);
  }
  while (conversationAssemblyCache.size > MAX_CONVERSATION_ASSEMBLY_CACHE) {
    const oldestKey = conversationAssemblyCache.keys().next().value;
    if (oldestKey === undefined) break;
    const evicted = conversationAssemblyCache.get(oldestKey);
    conversationAssemblyCache.delete(oldestKey);
    totalAssemblySteps -= Number(evicted?.stepBudget || 0);
    const ep = endpointPrefixOf(oldestKey);
    endpointEntryCounts.set(ep, Math.max(0, (endpointEntryCounts.get(ep) || 1) - 1));
  }
  if (totalAssemblySteps > MAX_CONVERSATION_ASSEMBLY_TOTAL_STEPS) {
    for (const key of Array.from(conversationAssemblyCache.keys())) {
      if (totalAssemblySteps <= MAX_CONVERSATION_ASSEMBLY_TOTAL_STEPS) break;
      const ep = endpointPrefixOf(key);
      if ((endpointEntryCounts.get(ep) || 0) <= 1) continue;
      const evicted = conversationAssemblyCache.get(key);
      conversationAssemblyCache.delete(key);
      totalAssemblySteps -= Number(evicted?.stepBudget || 0);
      endpointEntryCounts.set(ep, Math.max(0, (endpointEntryCounts.get(ep) || 1) - 1));
    }
  }

  return result;
}

export function deleteConversationAssembliesByPrefix(prefix) {
  for (const key of Array.from(conversationAssemblyCache.keys())) {
    if (key.startsWith(prefix)) {
      conversationAssemblyCache.delete(key);
    }
  }
}

export function clearConversationAssemblyMemo() {
  conversationAssemblyCache.clear();
}
