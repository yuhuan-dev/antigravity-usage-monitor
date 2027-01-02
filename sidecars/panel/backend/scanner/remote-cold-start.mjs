/**
 * @fileoverview Remote-SSH Tier-A cold-start acceleration:
 * 1. Bit-for-bit lossless cloned-prefix skip for forked / side-question sessions (`Steps + GM` tail-probe);
 * 2. Collapsed-capsule active-family-only & range-aware foreground partitioning + calm background drain;
 * 3. Ephemeral in-memory `Tail-64` instant preview for uncached giant active sessions (`>= 2,000` steps)
 *    paired with a deduplicated background full-hydration job (keeping `cacheStore` 100% pure).
 */

import { isRpcTimeoutError } from '../core/http-helpers.mjs';
import { extractLiveActivity } from '../metrics/activity.mjs';
import { extractModelSteps } from '../metrics/model-steps.mjs';
import {
  filterClonedTrajectorySteps,
  mergeLiveStepsWithActiveBackgroundTasks,
  resolveTurnTaskStepsFromRaw,
} from './trajectory-steps.mjs';
import {
  CLIENT_TRAJECTORY_VERBOSITY_PROD_UI,
  getRemoteStepExplicitIdx,
  isRemoteTrajUnsupportedError,
  isRemoteVerbosityUnsupportedError,
  notifyRemoteBackgroundDrainHook,
  overlayRunningFullTailSteps,
  paginateRemoteGeneratorMetadataRpc,
  paginateRemoteStepsRpc,
  stripUnconfirmedBgTaskStepsForLiveActivity,
} from './remote-trajectory.mjs';

const REMOTE_FORK_MIN_STEPS = 128;
const REMOTE_FORK_VELOCITY_MIN_STEPS = 500;
const REMOTE_FORK_VELOCITY_STEPS_PER_MIN = 120;
const REMOTE_FORK_INITIAL_TAIL = 64;
const REMOTE_FORK_BACKWARD_DELTAS = Object.freeze([256, 1024, 4096]);
const REMOTE_FORK_MAX_ATTEMPTS = 4;
const REMOTE_GM_STEP_DOWN_RATIOS = Object.freeze([0.30, 0.22, 0.14, 0.08, 0.04, 0]);
const REMOTE_GM_PARENT_HINT_PAD = 32;
const REMOTE_GM_PARENT_HINT_PAD_RATIO = 0.03;

export const REMOTE_PREVIEW_MIN_STEPS = 2000;
export const REMOTE_PREVIEW_TAIL_STEPS = 64;
const REMOTE_PREVIEW_MAX_ENTRIES = 16;
export const REMOTE_GIANT_HYDRATION_BUDGET_MS = 60_000;

const REMOTE_COLD_RECENT_WINDOW_MS = 7 * 24 * 3600 * 1000;
const REMOTE_COLD_RANGE_PAD_MS = 60_000;
const REMOTE_COLD_CYCLE_PAD_MS = 600_000;
const REMOTE_COLD_BG_DRAIN_DELAY_MS = 1_500;
const REMOTE_COLD_BG_DRAIN_BUSY_WAIT_MS = 1_000;
const REMOTE_COLD_BG_DRAIN_MAX_BUSY_WAITS = 6;
const REMOTE_COLD_BG_DRAIN_MAX_CONVS = 40;

let remoteEphemeralPreviewSeq = 0;

function registerRemoteDisposeCallback(endpoint, key, fn) {
  if (endpoint?.disposeCallbacks instanceof Map) endpoint.disposeCallbacks.set(key, fn);
  else if (endpoint?.disposeCallbacks instanceof Set) endpoint.disposeCallbacks.add(fn);
}

function unregisterRemoteDisposeCallback(endpoint, key, fn) {
  if (endpoint?.disposeCallbacks instanceof Map) {
    if (endpoint.disposeCallbacks.get(key) === fn) endpoint.disposeCallbacks.delete(key);
  } else if (endpoint?.disposeCallbacks instanceof Set) {
    endpoint.disposeCallbacks.delete(fn);
  }
}

function isRemoteForeignOriginStep(step, cidLower) {
  const originCid = String(step?.metadata?.sourceTrajectoryStepInfo?.cascadeId || '').trim().toLowerCase();
  return Boolean(originCid && originCid !== cidLower && !originCid.includes('/'));
}

function mergeRemoteStepChunksByIndex(earlierSteps, laterSteps) {
  if (!Array.isArray(earlierSteps) || earlierSteps.length === 0) return laterSteps || [];
  if (!Array.isArray(laterSteps) || laterSteps.length === 0) return earlierSteps;
  const seen = new Set();
  const out = [];
  for (const list of [earlierSteps, laterSteps]) {
    for (let i = 0; i < list.length; i += 1) {
      const st = list[i];
      const idx = getRemoteStepExplicitIdx(st);
      if (idx !== null) {
        if (seen.has(idx)) continue;
        seen.add(idx);
      }
      out.push(st);
    }
  }
  return out;
}

function isGmAtOrBeforeStepBoundary(gm, cidLower, boundaryStepIdx, strictBefore = true) {
  if (!gm || typeof gm !== 'object') return false;
  const gmCid = String(gm?.chatModel?.customMetadata?.cascade_id || '').trim().toLowerCase();
  if (gmCid && gmCid !== cidLower && !gmCid.includes('/')) return true;
  const indices = Array.isArray(gm.stepIndices) ? gm.stepIndices : [];
  if (indices.length > 0 && Number.isFinite(Number(indices[0]))) {
    const firstIdx = Number(indices[0]);
    return strictBefore ? firstIdx < boundaryStepIdx : firstIdx <= boundaryStepIdx;
  }
  const lastStepIdx = Number(
    gm?.chatModel?.customMetadata?.last_step_index ??
      gm?.chatModel?.extraMeta?.last_step_index ??
      gm?.lastStepIndex ??
      gm?.last_step_index
  );
  if (Number.isFinite(lastStepIdx)) {
    return strictBefore ? lastStepIdx < boundaryStepIdx : lastStepIdx <= boundaryStepIdx;
  }
  return false;
}

/**
 * Checks whether a remote conversation qualifies for lossless cloned-prefix skip:
 * explicit side-question, explicit `/fork` parent link, or high-velocity cloned-step signature.
 */
export function isRemoteForkSkipCandidate(
  conv,
  endpoint = null,
  { allowVelocityHeuristic = true } = {}
) {
  if (!conv || endpoint?._remoteProdUiUnsupported || endpoint?._remoteIncrementalUnsupported) {
    return false;
  }
  const rawStepCount = Math.max(0, Number(conv.rawStepCount || 0));
  if (rawStepCount < REMOTE_FORK_MIN_STEPS) return false;
  if (conv.isSideQuestion || Boolean(conv.forkParentConversationId)) return true;
  if (!allowVelocityHeuristic) return false;
  const spanMs = (Number(conv.lastModifiedMs || 0) || 0) - (Number(conv.createdTimeMs || 0) || 0);
  return (
    rawStepCount >= REMOTE_FORK_VELOCITY_MIN_STEPS &&
    spanMs > 0 &&
    rawStepCount / (spanMs / 60_000) > REMOTE_FORK_VELOCITY_STEPS_PER_MIN
  );
}

/**
 * Probes trailing `GetCascadeTrajectoryGeneratorMetadata` entries using an optional cached-parent
 * hint followed by blind step-down ratios over `boundaryStepIdx`.
 */
export async function probeRemoteTailGeneratorMetadata({
  cascadeId, cidLower, boundaryStepIdx, parentHintSteps = null, strictBefore = true,
  getTimeoutMs, shouldAbort = null, callRpc,
}) {
  const safeBoundary = Math.max(0, Math.floor(Number(boundaryStepIdx) || 0));
  const triedOffsets = new Set();
  let upperBound = Infinity;

  const tryOffset = async (offset) => {
    const cleanOffset = Math.max(0, Math.floor(Number(offset) || 0));
    triedOffsets.add(cleanOffset);
    const gmOut = await paginateRemoteGeneratorMetadataRpc({
      cascadeId, startOffset: cleanOffset, explicitOffset: true, getTimeoutMs, shouldAbort, callRpc,
    });
    if (gmOut.aborted || shouldAbort?.()) return { status: 'aborted' };
    if (!gmOut.supported || gmOut.truncated) return { status: 'fallback' };
    const list = gmOut.generatorMetadata;
    if (cleanOffset === 0) return { status: 'hit', generatorMetadata: list, gmStartOffset: 0 };
    if (list.length === 0) {
      upperBound = Math.min(upperBound, cleanOffset);
      return { status: 'overshot' };
    }
    if (isGmAtOrBeforeStepBoundary(list[0], cidLower, safeBoundary, strictBefore)) {
      return { status: 'hit', generatorMetadata: list, gmStartOffset: cleanOffset };
    }
    upperBound = Math.min(upperBound, cleanOffset);
    return { status: 'too_late' };
  };

  if (Array.isArray(parentHintSteps) && parentHintSteps.length > 0 && safeBoundary > 0) {
    let countBefore = 0;
    for (let i = 0; i < parentHintSteps.length; i += 1) {
      if (Number(parentHintSteps[i]?.stepIndex) < safeBoundary) countBefore += 1;
    }
    const pad = Math.max(REMOTE_GM_PARENT_HINT_PAD, Math.ceil(countBefore * REMOTE_GM_PARENT_HINT_PAD_RATIO));
    const hintRes = await tryOffset(Math.max(0, countBefore - pad));
    if (hintRes.status === 'hit' || hintRes.status === 'aborted' || hintRes.status === 'fallback') {
      return hintRes;
    }
  }

  for (let i = 0; i < REMOTE_GM_STEP_DOWN_RATIOS.length; i += 1) {
    const ratio = REMOTE_GM_STEP_DOWN_RATIOS[i];
    const offset = ratio === 0 ? 0 : Math.floor(safeBoundary * ratio);
    if (triedOffsets.has(offset) || (offset > 0 && offset >= upperBound)) continue;
    const res = await tryOffset(offset);
    if (res.status === 'hit' || res.status === 'aborted' || res.status === 'fallback') return res;
  }
  return { status: 'fallback' };
}

/**
 * Fetches ONLY the own trailing steps + matching generatorMetadata of a forked / side-question
 * remote trajectory, keeping one confirmed foreign-origin anchor step strictly before
 * `firstOwnStepIdx` so `filterClonedTrajectorySteps` produces 100% bit-for-bit identical output.
 */
export async function fetchRemoteForkedOwnTrajectory({
  conv, endpoint = null, isRunning = false, allowVelocityHeuristic = true,
  getCachedEntry = null, getTimeoutMs, shouldAbort = null, callRpc,
}) {
  if (!isRemoteForkSkipCandidate(conv, endpoint, { allowVelocityHeuristic })) return null;
  const rawStepCount = Math.max(0, Math.floor(Number(conv.rawStepCount || 0)));
  const cidLower = String(conv.cascadeId || '').trim().toLowerCase();
  const lastUiIdx = Number(conv.lastUserInputStepIndex || 0);
  let probeOffset = Math.max(
    0,
    Math.min(
      rawStepCount - REMOTE_FORK_INITIAL_TAIL,
      lastUiIdx > 16 ? lastUiIdx - 16 : rawStepCount - REMOTE_FORK_INITIAL_TAIL
    )
  );
  if (probeOffset <= 0) return null;

  let collectedTail = [];
  let fetchUpperBound = rawStepCount;
  let firstOwnPos = -1;
  let matchedProbeOffset = probeOffset;

  try {
    for (let attempt = 0; attempt < REMOTE_FORK_MAX_ATTEMPTS; attempt += 1) {
      if (shouldAbort?.()) return { aborted: true, trajRes: null };
      const stepsOut = await paginateRemoteStepsRpc({
        cascadeId: conv.cascadeId, startOffset: probeOffset, expectedTotalSteps: fetchUpperBound,
        trajectoryVerbosity: CLIENT_TRAJECTORY_VERBOSITY_PROD_UI, endpoint, getTimeoutMs, shouldAbort, callRpc,
      });
      if (stepsOut.aborted || shouldAbort?.()) return { aborted: true, trajRes: null };
      if (!stepsOut.supported || stepsOut.serverIgnoredOffset || stepsOut.truncated || stepsOut.steps.length === 0) {
        if (endpoint && !stepsOut.supported) endpoint._remoteProdUiUnsupported = true;
        return null;
      }

      collectedTail = mergeRemoteStepChunksByIndex(stepsOut.steps, collectedTail);
      if (collectedTail.length === 0) return null;

      if (isRemoteForeignOriginStep(collectedTail[0], cidLower)) {
        let ownIdxPos = -1;
        for (let i = 1; i < collectedTail.length; i += 1) {
          if (!isRemoteForeignOriginStep(collectedTail[i], cidLower)) {
            ownIdxPos = i;
            break;
          }
        }
        if (ownIdxPos <= 0) return null;
        firstOwnPos = ownIdxPos;
        matchedProbeOffset = probeOffset;
        break;
      }

      if (probeOffset === 0 || attempt >= REMOTE_FORK_MAX_ATTEMPTS - 1) return null;
      const nextOffset = Math.max(0, probeOffset - (REMOTE_FORK_BACKWARD_DELTAS[attempt] || 4096));
      if (nextOffset === 0) return null;
      fetchUpperBound = probeOffset;
      probeOffset = nextOffset;
    }

    if (firstOwnPos <= 0) return null;
    let ownTailStepsWithForeignAnchor = collectedTail.slice(firstOwnPos - 1);
    const explicitFirstOwnIdx = getRemoteStepExplicitIdx(collectedTail[firstOwnPos]);
    const firstOwnStepIdx = explicitFirstOwnIdx !== null ? explicitFirstOwnIdx : matchedProbeOffset + firstOwnPos;

    if (isRunning && ownTailStepsWithForeignAnchor.length > 0) {
      ownTailStepsWithForeignAnchor = await overlayRunningFullTailSteps({
        cascadeId: conv.cascadeId, baseOffset: Math.max(0, firstOwnStepIdx - 1),
        steps: ownTailStepsWithForeignAnchor, getTimeoutMs, shouldAbort, callRpc,
      });
      if (shouldAbort?.()) return { aborted: true, trajRes: null };
    }

    const anchorOriginCid = String(
      ownTailStepsWithForeignAnchor[0]?.metadata?.sourceTrajectoryStepInfo?.cascadeId || ''
    ).trim();
    const validAnchorCid =
      anchorOriginCid && anchorOriginCid.toLowerCase() !== cidLower && !anchorOriginCid.includes('/')
        ? anchorOriginCid
        : '';
    const parentCid = String(
      conv.parentConversationId || conv.forkParentConversationId || conv.rootConversationId || validAnchorCid || ''
    ).trim();
    const parentEntry = parentCid && typeof getCachedEntry === 'function' ? getCachedEntry(parentCid) : null;
    const gmProbe = await probeRemoteTailGeneratorMetadata({
      cascadeId: conv.cascadeId, cidLower, boundaryStepIdx: firstOwnStepIdx,
      parentHintSteps: Array.isArray(parentEntry?.steps) ? parentEntry.steps : null,
      strictBefore: true, getTimeoutMs, shouldAbort, callRpc,
    });
    if (gmProbe.status === 'aborted' || shouldAbort?.()) return { aborted: true, trajRes: null };
    if (gmProbe.status !== 'hit') return null;

    const forwardedMeta =
      conv?.remoteTrajectoryMetadata && typeof conv.remoteTrajectoryMetadata === 'object'
        ? conv.remoteTrajectoryMetadata
        : {};
    return {
      aborted: false,
      trajRes: {
        cascadeId: conv.cascadeId, numTotalSteps: rawStepCount,
        usedProdUiSteps: true, forkedPrefixSkipped: true,
        forkedGenMetaOffset: Number.isFinite(gmProbe.gmStartOffset) ? gmProbe.gmStartOffset : 0,
        trajectory: { metadata: forwardedMeta, steps: ownTailStepsWithForeignAnchor, generatorMetadata: gmProbe.generatorMetadata },
      },
    };
  } catch (err) {
    if (isRpcTimeoutError(err) || err?.code === 'ERR_REMOTE_RESPONSE_TOO_LARGE') throw err;
    if (isRemoteTrajUnsupportedError(err) || isRemoteVerbosityUnsupportedError(err)) {
      if (endpoint) endpoint._remoteProdUiUnsupported = true;
    }
    return null;
  }
}

function isRemoteWeeklyBucket(bucket) {
  if (!bucket || typeof bucket !== 'object') return false;
  const w = String(bucket.window || '').trim().toLowerCase();
  const idAndName = `${bucket.bucketId || ''} ${bucket.displayName || ''}`.toLowerCase();
  if (
    w === '5h' ||
    /(?:^|[-_\s])5h(?:$|[-_\s])|five[-_\s]?hour/.test(w) ||
    /(?:^|[-_\s])5h(?:$|[-_\s])|five[-_\s]?hour/.test(idAndName)
  ) {
    return false;
  }
  return w === 'weekly' || w === '7d' || /week/.test(w) || /week/.test(idAndName);
}

export function extractRemoteFiveHourResetMs(officialQuota, nowMs = Date.now()) {
  if (!officialQuota || typeof officialQuota !== 'object') return 0;
  let earliest = 0;
  const checkReset = (raw, bucketObj = null) => {
    if (bucketObj && isRemoteWeeklyBucket(bucketObj)) return;
    if (typeof raw !== 'string' || !raw.trim()) return;
    const ts = Date.parse(raw);
    if (!Number.isFinite(ts) || ts <= nowMs || ts - nowMs > 6 * 3600_000) return;
    if (!earliest || ts < earliest) earliest = ts;
  };
  for (const grp of Array.isArray(officialQuota.groups) ? officialQuota.groups : []) {
    checkReset(grp?.resetTime, grp);
    for (const b of Array.isArray(grp?.buckets) ? grp.buckets : []) checkReset(b?.resetTime, b);
  }
  for (const b of Array.isArray(officialQuota.buckets) ? officialQuota.buckets : []) checkReset(b?.resetTime, b);
  return earliest;
}

export function extractRemoteWeeklyResetMs(officialQuota, nowMs = Date.now()) {
  if (!officialQuota || typeof officialQuota !== 'object') return 0;
  let earliest = 0;
  const checkWeekly = (raw, bucketObj = null) => {
    if (typeof raw !== 'string' || !raw.trim()) return;
    const ts = Date.parse(raw);
    if (!Number.isFinite(ts) || ts <= nowMs || ts - nowMs > 8 * 24 * 3600_000) return;
    const explicitWeekly = Boolean(bucketObj && isRemoteWeeklyBucket(bucketObj));
    if (!explicitWeekly && ts - nowMs <= 6 * 3600_000) return;
    if (!earliest || ts < earliest) earliest = ts;
  };
  for (const grp of Array.isArray(officialQuota.groups) ? officialQuota.groups : []) {
    checkWeekly(grp?.resetTime, grp);
    for (const b of Array.isArray(grp?.buckets) ? grp.buckets : []) checkWeekly(b?.resetTime, b);
  }
  for (const b of Array.isArray(officialQuota.buckets) ? officialQuota.buckets : []) checkWeekly(b?.resetTime, b);
  return earliest;
}

export function buildRemoteSyncScope(filterOpts = null, officialQuota = null, nowMs = Date.now()) {
  const range = String(filterOpts?.range || 'today').trim() || 'today';
  const startMs = Number(filterOpts?.startMs || 0) || 0;
  const endMs = Number(filterOpts?.endMs || 0) || 0;
  const omitSteps = Boolean(filterOpts?.omitSteps);
  const explicitCycleStartMs = Number(filterOpts?.cycleStartMs || 0) || 0;
  const cycleResetAtMs = (Number(filterOpts?.cycleResetAtMs || 0) || 0) || extractRemoteFiveHourResetMs(officialQuota, nowMs);
  const weeklyResetAtMs = (Number(filterOpts?.weeklyResetAtMs || 0) || 0) || extractRemoteWeeklyResetMs(officialQuota, nowMs);
  return {
    range, startMs, endMs, omitSteps, cycleResetAtMs, weeklyResetAtMs,
    ...(explicitCycleStartMs > 0 ? { cycleStartMs: explicitCycleStartMs } : {}),
    key: `${range}:${startMs}:${endMs}:${omitSteps ? '1' : '0'}`,
  };
}

export function resolveRemoteForegroundCutoffMs(
  remoteSyncScope = null,
  nowMs = Date.now(),
  defaultRecentWindowMs = REMOTE_COLD_RECENT_WINDOW_MS
) {
  const range = String(remoteSyncScope?.range || '').trim();
  switch (range) {
    case '5h': {
      const explicitStart = Number(remoteSyncScope?.cycleStartMs || 0);
      const resetAt = Number(remoteSyncScope?.cycleResetAtMs || 0);
      const cycleStartMs =
        explicitStart > 0
          ? explicitStart
          : resetAt > nowMs
            ? Math.min(nowMs, resetAt - 5 * 3600_000)
            : nowMs - 5 * 3600_000;
      return cycleStartMs - REMOTE_COLD_CYCLE_PAD_MS;
    }
    case 'cycle':
    case 'week': {
      const weeklyResetAt = Number(remoteSyncScope?.weeklyResetAtMs || 0);
      if (weeklyResetAt > nowMs) {
        return Math.min(nowMs, weeklyResetAt - 7 * 24 * 3600_000) - REMOTE_COLD_CYCLE_PAD_MS;
      }
      return nowMs - defaultRecentWindowMs - REMOTE_COLD_RANGE_PAD_MS;
    }
    case 'today': {
      const d = new Date(nowMs);
      d.setHours(0, 0, 0, 0);
      return d.getTime() - REMOTE_COLD_RANGE_PAD_MS;
    }
    case '24h': return nowMs - 24 * 3600_000 - REMOTE_COLD_RANGE_PAD_MS;
    case '7d': return nowMs - 7 * 24 * 3600_000 - REMOTE_COLD_RANGE_PAD_MS;
    case '14d': return nowMs - 14 * 24 * 3600_000 - REMOTE_COLD_RANGE_PAD_MS;
    case '30d': return nowMs - 30 * 24 * 3600_000 - REMOTE_COLD_RANGE_PAD_MS;
    case 'custom': {
      const startMs = Number(remoteSyncScope?.startMs || 0);
      return startMs > 0 ? startMs - REMOTE_COLD_RANGE_PAD_MS : nowMs - defaultRecentWindowMs;
    }
    default:
      return nowMs - defaultRecentWindowMs;
  }
}

/**
 * Partitions unsynced remote conversations into foreground `fetchQueue` vs `deferredOlderConvs`
 * (and `deferredAllConvs` for honest `deferredCascadeIds` / `remoteHydration` accounting).
 */
export function partitionRemoteColdStartQueue({
  toFetch = [], reqLower = '', contextTelemetryCascadeId = '', selectedRootId = '',
  nowMs = Date.now(), remoteFetchBudget = null, endpoint = null,
  recentWindowMs = REMOTE_COLD_RECENT_WINDOW_MS, remoteSyncScope = null,
} = {}) {
  const priorityConvs = [];
  const inRangeBackgroundConvs = [];
  const olderHistoryConvs = [];
  const omitSteps = Boolean(remoteSyncScope?.omitSteps);
  const cutoffMs = resolveRemoteForegroundCutoffMs(remoteSyncScope, nowMs, recentWindowMs);

  for (let i = 0; i < toFetch.length; i += 1) {
    const conv = toFetch[i];
    const lowerCid = conv.cascadeId.toLowerCase();
    const isPriority =
      conv.status === 'CASCADE_RUN_STATUS_RUNNING' ||
      lowerCid === reqLower ||
      lowerCid === contextTelemetryCascadeId ||
      lowerCid === selectedRootId ||
      Boolean(conv.rootConversationId && conv.rootConversationId.toLowerCase() === selectedRootId);
    if (isPriority) {
      priorityConvs.push(conv);
      continue;
    }
    const modMs = Number(conv.lastModifiedMs || conv.createdTimeMs || 0);
    if (modMs <= 0 || modMs >= cutoffMs) inRangeBackgroundConvs.push(conv);
    else olderHistoryConvs.push(conv);
  }

  if (omitSteps) {
    const deferredOlderConvs = [...inRangeBackgroundConvs, ...olderHistoryConvs];
    return { fetchQueue: priorityConvs, deferredOlderConvs, deferredAllConvs: deferredOlderConvs };
  }

  const fgBackground = [];
  const inRangeOverflowConvs = [];
  const giantHydrationBusy = Boolean(endpoint?.remoteGiantHydrationSet?.size > 0);
  let remaining = giantHydrationBusy
    ? 0
    : remoteFetchBudget
      ? Number(remoteFetchBudget.remainingRemoteBackgroundBudget || 0)
      : 0;
  for (let i = 0; i < inRangeBackgroundConvs.length; i += 1) {
    if (remaining > 0) {
      fgBackground.push(inRangeBackgroundConvs[i]);
      remaining -= 1;
    } else {
      inRangeOverflowConvs.push(inRangeBackgroundConvs[i]);
    }
  }

  const deferredOlderConvs = [];
  const allowBroadOlderBackfill = !remoteSyncScope?.range || remoteSyncScope.range === 'all';
  if (
    allowBroadOlderBackfill && !endpoint?._remoteBgDrainActive &&
    priorityConvs.length === 0 && fgBackground.length === 0 && remaining > 0
  ) {
    for (let i = 0; i < olderHistoryConvs.length; i += 1) {
      if (remaining > 0) {
        fgBackground.push(olderHistoryConvs[i]);
        remaining -= 1;
      } else {
        deferredOlderConvs.push(olderHistoryConvs[i]);
      }
    }
  } else {
    for (let i = 0; i < olderHistoryConvs.length; i += 1) deferredOlderConvs.push(olderHistoryConvs[i]);
  }

  if (remoteFetchBudget) remoteFetchBudget.remainingRemoteBackgroundBudget = remaining;
  return {
    fetchQueue: [...priorityConvs, ...fgBackground],
    deferredOlderConvs,
    deferredAllConvs: [...inRangeOverflowConvs, ...deferredOlderConvs],
  };
}

async function reconcileHydratedRemoteConv({
  conv, rawLenBefore, rawConversations, reconcileParentSubagentRefs, convergeSubagentRootChain, shouldAbort,
}) {
  if (typeof reconcileParentSubagentRefs === 'function') {
    await reconcileParentSubagentRefs({ candidateParents: [conv], shouldAbort });
  }
  if (shouldAbort?.()) return;
  if (typeof convergeSubagentRootChain === 'function' && Array.isArray(rawConversations)) {
    const touchedSubs = rawConversations.slice(rawLenBefore);
    if (conv.isSubagent) touchedSubs.unshift(conv);
    if (touchedSubs.length > 0) {
      convergeSubagentRootChain(
        touchedSubs,
        new Map(rawConversations.map((c) => [c.cascadeId.toLowerCase(), c]))
      );
    }
  }
}

/**
 * Schedules a single non-blocking, serial (`concurrency = 1`) background drain for deferred
 * remote history conversations with calm `1.5s` pacing that yields to live polls & running sessions.
 */
export function scheduleRemoteOlderHistoryDrain({
  endpoint, deferredOlderConvs = [], remoteFetchBudget = null, consecutiveTimeoutBreaker = 2,
  fetchTrajectoryBatch, reconcileParentSubagentRefs, convergeSubagentRootChain, rawConversations,
  attemptedFetchIds, isDeferredConvAlreadySynced, isFetchInCooldownLive, buildConvSig,
  cacheWriteState, hasPendingSave, cacheStore, trackRequestStart = null, trackRequestEnd = null,
  onBatchUpdated = null, delayMs = REMOTE_COLD_BG_DRAIN_DELAY_MS, busyWaitMs = REMOTE_COLD_BG_DRAIN_BUSY_WAIT_MS,
}) {
  if (
    !endpoint || !Array.isArray(deferredOlderConvs) || deferredOlderConvs.length === 0 ||
    endpoint._remoteBgDrainActive || endpoint._remoteBgDrainDisposed || typeof setTimeout !== 'function'
  ) {
    return false;
  }

  const drainGeneration = Number(endpoint.remoteDrainGeneration || 0);
  let cancelled = false;
  let abortTimer = null;
  let wakeTimer = null;
  const stopDrain = () => {
    cancelled = true;
    if (abortTimer) { clearTimeout(abortTimer); abortTimer = null; }
    if (wakeTimer) { const wake = wakeTimer; wakeTimer = null; wake(); }
  };
  registerRemoteDisposeCallback(endpoint, 'remote-older-history-drain', stopDrain);

  const queue = deferredOlderConvs.slice(0, REMOTE_COLD_BG_DRAIN_MAX_CONVS);
  endpoint._remoteBgDrainActive = true;
  const shouldAbortBg = () =>
    cancelled ||
    Boolean(endpoint._remoteBgDrainDisposed) ||
    Number(endpoint.remoteDrainGeneration || 0) !== drainGeneration ||
    Number(endpoint.remoteConsecutiveTimeouts || 0) >= consecutiveTimeoutBreaker;

  const waitDelay = (ms) => new Promise((resolve) => {
    if (shouldAbortBg()) { resolve(); return; }
    wakeTimer = resolve;
    abortTimer = setTimeout(() => { abortTimer = null; wakeTimer = null; resolve(); }, ms);
    abortTimer?.unref?.();
  });

  void (async () => {
    try {
      for (let i = 0; i < queue.length; i += 1) {
        if (shouldAbortBg()) return;
        await waitDelay(delayMs);
        if (shouldAbortBg()) return;
        let busyWaits = 0;
        while (!shouldAbortBg() && (Number(endpoint.inFlightCount || 0) > 0 || Boolean(endpoint._remoteHasRunningSessions))) {
          if (busyWaits >= REMOTE_COLD_BG_DRAIN_MAX_BUSY_WAITS) return;
          busyWaits += 1;
          await waitDelay(busyWaitMs);
        }
        if (shouldAbortBg()) return;
        const conv = queue[i];
        if (!conv || isDeferredConvAlreadySynced(conv)) continue;
        const sig = buildConvSig(conv);
        if (typeof isFetchInCooldownLive === 'function' && isFetchInCooldownLive(conv, sig)) continue;

        trackRequestStart?.(endpoint);
        try {
          const jobBudget = {
            remoteFetchStartedAtMs: Date.now(),
            remainingRemoteBackgroundBudget: 2,
            remoteConsecutiveTimeouts: Number(endpoint.remoteConsecutiveTimeouts || 0),
          };
          const jobWriteState = { cacheDirty: false };
          attemptedFetchIds.delete(conv.cascadeId.toLowerCase());
          const rawLenBefore = rawConversations.length;
          await fetchTrajectoryBatch([conv], {
            shouldAbort: shouldAbortBg,
            bypassEphemeralPreview: true,
            budgetOverride: jobBudget,
            cacheWriteStateOverride: jobWriteState,
          });
          if (shouldAbortBg()) return;
          await reconcileHydratedRemoteConv({
            conv, rawLenBefore, rawConversations, reconcileParentSubagentRefs, convergeSubagentRootChain, shouldAbort: shouldAbortBg,
          });
          if (shouldAbortBg()) return;
          if (jobWriteState.cacheDirty || cacheWriteState?.cacheDirty || hasPendingSave()) {
            cacheStore.flushTrajectoryCacheNow?.();
            jobWriteState.cacheDirty = false;
            if (cacheWriteState) cacheWriteState.cacheDirty = false;
            onBatchUpdated?.(endpoint.id);
            notifyRemoteBackgroundDrainHook(endpoint.id);
          }
        } finally {
          trackRequestEnd?.(endpoint);
        }
      }
    } catch {
      // Background drain errors stay isolated from foreground polling
    } finally {
      endpoint._remoteBgDrainActive = false;
      if (abortTimer) { clearTimeout(abortTimer); abortTimer = null; }
      wakeTimer = null;
      unregisterRemoteDisposeCallback(endpoint, 'remote-older-history-drain', stopDrain);
    }
  })();

  return true;
}

export function collectRemoteHydrationState({
  isRemote, deferredAllRemoteConvs = [], attemptedFetchIds = null,
  isDeferredConvAlreadySynced = null, endpoint = null, getEntry = null,
  byId = null, nowMs = Date.now(), quotaWindowMs = REMOTE_COLD_RECENT_WINDOW_MS,
}) {
  if (!isRemote) return { remoteDeferredCascadeIds: null, remoteHydration: null };
  const quotaCutoffMs = nowMs - quotaWindowMs;
  const quotaDeferredSet = new Set();
  const allPendingSet = new Set();
  for (let i = 0; i < deferredAllRemoteConvs.length; i += 1) {
    const conv = deferredAllRemoteConvs[i];
    if (!conv?.cascadeId) continue;
    const lower = conv.cascadeId.toLowerCase();
    if (attemptedFetchIds?.has(lower)) continue;
    if (typeof isDeferredConvAlreadySynced === 'function' && isDeferredConvAlreadySynced(conv)) continue;
    allPendingSet.add(lower);
    const modMs = Number(conv.lastModifiedMs || conv.createdTimeMs || 0);
    if (modMs <= 0 || modMs >= quotaCutoffMs) {
      quotaDeferredSet.add(lower);
    }
  }
  if (endpoint?.remoteEphemeralPreviewMap instanceof Map) {
    for (const lower of Array.from(endpoint.remoteEphemeralPreviewMap.keys())) {
      if (byId instanceof Map && !byId.has(lower)) {
        endpoint.remoteEphemeralPreviewMap.delete(lower);
        continue;
      }
      if (typeof getEntry === 'function' && getEntry(lower)) continue;
      allPendingSet.add(lower);
      quotaDeferredSet.add(lower);
    }
  }
  return {
    remoteDeferredCascadeIds: quotaDeferredSet.size > 0 ? quotaDeferredSet : null,
    remoteHydration: allPendingSet.size > 0 ? { active: true, pendingCount: allPendingSet.size } : null,
  };
}

function getRemoteEphemeralPreviewMap(endpoint, create = false) {
  if (!endpoint || typeof endpoint !== 'object') return null;
  if (!(endpoint.remoteEphemeralPreviewMap instanceof Map)) {
    if (!create) return null;
    endpoint.remoteEphemeralPreviewMap = new Map();
  }
  return endpoint.remoteEphemeralPreviewMap;
}

export function getRemoteEphemeralPreview(endpoint, cascadeId) {
  const map = getRemoteEphemeralPreviewMap(endpoint, false);
  const cidLower = String(cascadeId || '').trim().toLowerCase();
  return map && cidLower ? map.get(cidLower) || null : null;
}

export function setRemoteEphemeralPreview(endpoint, cascadeId, preview) {
  const map = getRemoteEphemeralPreviewMap(endpoint, true);
  const cidLower = String(cascadeId || '').trim().toLowerCase();
  if (!map || !cidLower || !preview) return;
  map.delete(cidLower);
  if (map.size >= REMOTE_PREVIEW_MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(cidLower, preview);
}

export function clearRemoteEphemeralPreview(endpoint, cascadeId) {
  const map = getRemoteEphemeralPreviewMap(endpoint, false);
  const cidLower = String(cascadeId || '').trim().toLowerCase();
  if (map && cidLower) map.delete(cidLower);
}

export function shouldUseRemoteEphemeralPreview({
  conv, prev, isRemote, forceRefresh = false, isSelectedActiveRoot = false,
  endpoint = null, allowBackgroundHydration = false,
}) {
  if (!isRemote || prev || forceRefresh || !isSelectedActiveRoot || !allowBackgroundHydration) return false;
  if (!conv || conv.isSubagent || conv.isSideQuestion || Boolean(conv.forkParentConversationId)) return false;
  if (endpoint?._remoteProdUiUnsupported || endpoint?._remoteIncrementalUnsupported) return false;
  return Number(conv.rawStepCount || 0) >= REMOTE_PREVIEW_MIN_STEPS;
}

/**
 * Fetches ONLY the last 64 steps (`FULL` if running, `PROD_UI` otherwise) + blind step-down tail GM,
 * caching the preview ONLY in `endpoint.remoteEphemeralPreviewMap` (never touching `cacheStore`).
 */
export async function fetchRemoteEphemeralTailPreview({
  conv, sig = '', endpoint = null, isRunning = false, remoteBackgroundTasksByCid = null,
  getTimeoutMs, shouldAbort = null, callRpc,
}) {
  const rawStepCount = Math.max(0, Math.floor(Number(conv?.rawStepCount || 0)));
  if (rawStepCount < REMOTE_PREVIEW_MIN_STEPS) return null;
  const cidLower = String(conv.cascadeId || '').trim().toLowerCase();
  const tailStartOffset = Math.max(0, rawStepCount - REMOTE_PREVIEW_TAIL_STEPS);

  try {
    const stepsOut = await paginateRemoteStepsRpc({
      cascadeId: conv.cascadeId, startOffset: tailStartOffset, expectedTotalSteps: rawStepCount,
      trajectoryVerbosity: isRunning ? 0 : CLIENT_TRAJECTORY_VERBOSITY_PROD_UI,
      endpoint, getTimeoutMs, shouldAbort, callRpc,
    });
    if (stepsOut.aborted || shouldAbort?.()) return { aborted: true, preview: null };
    if (!stepsOut.supported || stepsOut.serverIgnoredOffset || stepsOut.steps.length === 0) {
      if (endpoint && !stepsOut.supported) endpoint._remoteProdUiUnsupported = true;
      return null;
    }

    const firstTailExplicitIdx = getRemoteStepExplicitIdx(stepsOut.steps[0]);
    const gmProbe = await probeRemoteTailGeneratorMetadata({
      cascadeId: conv.cascadeId, cidLower,
      boundaryStepIdx: firstTailExplicitIdx !== null ? firstTailExplicitIdx : tailStartOffset,
      strictBefore: false, getTimeoutMs, shouldAbort, callRpc,
    });
    if (gmProbe.status === 'aborted' || shouldAbort?.()) return { aborted: true, preview: null };
    const tailGm = gmProbe.status === 'hit' ? gmProbe.generatorMetadata : [];

    const filtered = filterClonedTrajectorySteps(stepsOut.steps, tailGm, cidLower);
    const extractedSteps = extractModelSteps(filtered.steps, filtered.generatorMeta);
    const lastStep = extractedSteps.length > 0 ? extractedSteps[extractedSteps.length - 1] : null;

    let liveActivity = null;
    if (isRunning) {
      const hasAuthBg = remoteBackgroundTasksByCid instanceof Map;
      const authBgTasks = hasAuthBg ? remoteBackgroundTasksByCid.get(cidLower) || [] : conv.activeBackgroundTasks;
      const baseSteps = hasAuthBg ? stripUnconfirmedBgTaskStepsForLiveActivity(filtered.steps) : filtered.steps;
      const liveSteps = mergeLiveStepsWithActiveBackgroundTasks(baseSteps, authBgTasks);
      liveActivity = extractLiveActivity(liveSteps, true, conv.lastModifiedMs || conv.createdTimeMs || 0);
      if (liveActivity && !liveActivity.taskSteps) {
        const taskSteps = resolveTurnTaskStepsFromRaw(filtered.steps, null);
        if (taskSteps) liveActivity = { ...liveActivity, taskSteps };
      }
    }

    remoteEphemeralPreviewSeq += 1;
    const preview = {
      cascadeId: conv.cascadeId, signature: sig, isEphemeralPreview: true,
      rev: remoteEphemeralPreviewSeq, rawStepCount, steps: extractedSteps, lastStep,
      liveActivity, fetchedAtMs: Date.now(),
    };
    setRemoteEphemeralPreview(endpoint, conv.cascadeId, preview);
    return { aborted: false, preview };
  } catch (err) {
    if (isRpcTimeoutError(err) || err?.code === 'ERR_REMOTE_RESPONSE_TOO_LARGE') throw err;
    if (isRemoteTrajUnsupportedError(err) || isRemoteVerbosityUnsupportedError(err)) {
      if (endpoint) endpoint._remoteProdUiUnsupported = true;
    }
    return null;
  }
}

/**
 * Schedules a single deduplicated background full-hydration job on `endpoint.remoteGiantHydrationSet`.
 */
export function scheduleRemoteGiantFullHydration({
  endpoint, conv, fetchTrajectoryBatch, reconcileParentSubagentRefs = null, convergeSubagentRootChain = null,
  rawConversations = [], attemptedFetchIds = null, cacheWriteState = null, hasPendingSave = null,
  cacheStore = null, trackRequestStart = null, trackRequestEnd = null, onHydrated = null,
  budgetMs = REMOTE_GIANT_HYDRATION_BUDGET_MS,
}) {
  if (!endpoint || !conv?.cascadeId || endpoint._remoteBgDrainDisposed) return false;
  const cidLower = conv.cascadeId.toLowerCase();
  if (!(endpoint.remoteGiantHydrationSet instanceof Set)) endpoint.remoteGiantHydrationSet = new Set();
  // Serialize giant hydrations (max 1 active per endpoint) to avoid saturating the SSH tunnel.
  if (endpoint.remoteGiantHydrationSet.size > 0) return false;

  const drainGeneration = Number(endpoint.remoteDrainGeneration || 0);
  const disposeKey = `remote-giant-hydration:${cidLower}`;
  let cancelled = false;
  let kickoffTimer = null;
  const stopJob = () => {
    cancelled = true;
    if (kickoffTimer) { clearTimeout(kickoffTimer); kickoffTimer = null; }
  };
  registerRemoteDisposeCallback(endpoint, disposeKey, stopJob);

  endpoint.remoteGiantHydrationSet.add(cidLower);
  const shouldAbortJob = () =>
    cancelled ||
    Boolean(endpoint._remoteBgDrainDisposed) ||
    Number(endpoint.remoteDrainGeneration || 0) !== drainGeneration;

  const runJob = async () => {
    if (shouldAbortJob()) {
      endpoint.remoteGiantHydrationSet.delete(cidLower);
      unregisterRemoteDisposeCallback(endpoint, disposeKey, stopJob);
      return;
    }
    trackRequestStart?.(endpoint);
    try {
      const jobBudget = {
        remoteFetchStartedAtMs: Date.now(),
        remainingRemoteBackgroundBudget: 2,
        remoteConsecutiveTimeouts: Number(endpoint.remoteConsecutiveTimeouts || 0),
      };
      const jobWriteState = { cacheDirty: false };
      attemptedFetchIds?.delete(cidLower);
      const rawLenBefore = Array.isArray(rawConversations) ? rawConversations.length : 0;
      await fetchTrajectoryBatch([conv], {
        shouldAbort: shouldAbortJob,
        bypassEphemeralPreview: true,
        budgetOverrideMs: budgetMs,
        budgetOverride: jobBudget,
        cacheWriteStateOverride: jobWriteState,
      });
      if (shouldAbortJob()) return;
      await reconcileHydratedRemoteConv({
        conv, rawLenBefore, rawConversations, reconcileParentSubagentRefs, convergeSubagentRootChain, shouldAbort: shouldAbortJob,
      });
      if (shouldAbortJob()) return;
      const hydratedEntry = cacheStore?.getCachedTrajectory?.(conv.cascadeId);
      if (hydratedEntry) clearRemoteEphemeralPreview(endpoint, conv.cascadeId);
      if (jobWriteState.cacheDirty || cacheWriteState?.cacheDirty || hasPendingSave?.()) {
        cacheStore?.flushTrajectoryCacheNow?.();
        jobWriteState.cacheDirty = false;
        if (cacheWriteState) cacheWriteState.cacheDirty = false;
      }
      if (hydratedEntry) {
        onHydrated?.(endpoint.id, conv.cascadeId);
        notifyRemoteBackgroundDrainHook(endpoint.id);
      }
    } catch {
      // Background hydration errors stay isolated from foreground polling
    } finally {
      trackRequestEnd?.(endpoint);
      endpoint.remoteGiantHydrationSet.delete(cidLower);
      unregisterRemoteDisposeCallback(endpoint, disposeKey, stopJob);
    }
  };

  if (typeof setTimeout === 'function') {
    kickoffTimer = setTimeout(() => { kickoffTimer = null; void runJob(); }, 0);
    kickoffTimer?.unref?.();
  } else {
    void runJob();
  }
  return true;
}

export function applyRemoteEphemeralPreviewToConv({ conv, endpoint, getEntry }) {
  if (!conv?.cascadeId || !endpoint) return false;
  if (typeof getEntry === 'function' && getEntry(conv.cascadeId)) {
    clearRemoteEphemeralPreview(endpoint, conv.cascadeId);
    return false;
  }
  const preview = getRemoteEphemeralPreview(endpoint, conv.cascadeId);
  if (!preview) return false;
  conv.isEphemeralPreview = true;
  conv.ephemeralPreviewRev = preview.rev || 0;
  conv.steps = preview.steps;
  if (preview.lastStep) conv.lastStep = preview.lastStep;
  if (preview.liveActivity && conv.status === 'CASCADE_RUN_STATUS_RUNNING') {
    conv.liveActivity = preview.liveActivity;
  }
  return true;
}
