/**
 * @fileoverview Remote-SSH lossless trajectory RPC fetching (`Steps(PROD_UI) + GM`),
 * paginated incremental tails, authoritative `ListBackgroundTasks` normalization,
 * per-conversation exponential timeout backoff, and recency-first cold-start scheduling.
 */

import { isRpcTimeoutError } from '../core/http-helpers.mjs';
import { extractSwarmMetaFromSteps } from '../metrics/activity.mjs';
import { extractModelSteps } from '../metrics/model-steps.mjs';
import { filterClonedTrajectorySteps } from './trajectory-steps.mjs';

export const CLIENT_TRAJECTORY_VERBOSITY_PROD_UI = 2;
const REMOTE_TRAJ_RUNNING_FULL_TAIL = 15;
const REMOTE_TRAJ_SMALL_RUNNING_DELTA = 20;
const REMOTE_TRAJ_MAX_STEPS_PAGES = 64;
const REMOTE_TRAJ_MAX_GM_PAGES = 8;
const REMOTE_TRAJ_UNSUMMARIZED_PAGE_MIN = 50;
const REMOTE_TRAJ_MIN_PAGE_BUDGET_MS = 2_500;
const REMOTE_TRAJ_RECENT_WINDOW_MS = 7 * 24 * 3600 * 1000;
const REMOTE_TRAJ_TIMEOUT_BACKOFF_BASE_MS = 30_000;
const REMOTE_TRAJ_TIMEOUT_BACKOFF_MAX_MS = 5 * 60_000;
const REMOTE_TRAJ_TIMEOUT_BACKOFF_MAX_ENTRIES = 256;
const REMOTE_TRAJ_BG_DRAIN_DELAY_MS = 1_500;
const REMOTE_TRAJ_BG_DRAIN_BUSY_WAIT_MS = 1_000;
const REMOTE_TRAJ_BG_DRAIN_MAX_BUSY_WAITS = 6;
const REMOTE_TRAJ_BG_DRAIN_MAX_CONVS = 40;
const REMOTE_LIST_BG_TASKS_COOLDOWN_MS = 30_000;

const REMOTE_CONV_NOT_FOUND_RE =
  /"code"\s*:\s*"not_found"|\bnot_found\b|\b(?:cascade|conversation|trajectory)\b[^.\n]*\bnot found\b/i;
const REMOTE_TRAJ_METHOD_UNSUPPORTED_RE =
  /\b501\b|unimplemented|not allowed|unknown method|unexpected remote rpc/i;
const REMOTE_TRAJ_ROUTE_404_RE = /\b404\b|\bnot found\b/i;
const REMOTE_TRAJ_VERBOSITY_UNSUPPORTED_RE = /unknown field|invalid[_\s]argument/i;
const REMOTE_BG_TASK_TERMINAL_STATUS_RE =
  /(?:DONE|COMPLETED|KILLED|CANCELED|CANCELLED|FAILED|ERROR|STOPPED|FINISHED|EXITED)/i;

let remoteBackgroundDrainHook = null;

export function setRemoteBackgroundDrainHook(hook) {
  remoteBackgroundDrainHook = typeof hook === 'function' ? hook : null;
}

export function isRemoteTrajUnsupportedError(err) {
  const msg = String(err?.message || '');
  if (!msg || REMOTE_CONV_NOT_FOUND_RE.test(msg)) return false;
  return REMOTE_TRAJ_METHOD_UNSUPPORTED_RE.test(msg) || REMOTE_TRAJ_ROUTE_404_RE.test(msg);
}

export function isRemoteVerbosityUnsupportedError(err) {
  const msg = String(err?.message || '');
  if (!msg || REMOTE_CONV_NOT_FOUND_RE.test(msg)) return false;
  return REMOTE_TRAJ_VERBOSITY_UNSUPPORTED_RE.test(msg);
}

function getRemoteStepExplicitIdx(step) {
  const raw = step?.metadata?.sourceTrajectoryStepInfo?.stepIndex;
  if (raw === undefined || raw === null || raw === '') return null;
  const num = Number(raw);
  return Number.isFinite(num) ? num : null;
}

function normalizeRemoteTrajSteps(rawSteps, startOffset = 0) {
  return rawSteps.map((step, localIdx) => {
    if (!step || typeof step !== 'object') return step;
    if (getRemoteStepExplicitIdx(step) !== null) return step;
    const globalIdx = startOffset + localIdx;
    return {
      ...step,
      idx: globalIdx,
      metadata: {
        ...(step.metadata || {}),
        sourceTrajectoryStepInfo: {
          ...(step.metadata?.sourceTrajectoryStepInfo || {}),
          stepIndex: globalIdx,
        },
      },
    };
  });
}

function detectRemoteOffsetIgnored(pageSteps, stepOffset, expectedTotalSteps) {
  if (stepOffset <= 0 || !Array.isArray(pageSteps) || pageSteps.length === 0) return false;
  const firstIdx = getRemoteStepExplicitIdx(pageSteps[0]);
  if (firstIdx !== null) {
    return firstIdx < stepOffset - 1;
  }
  // Only apply length-based fallback when stepIndex is absent on large trajectories,
  // avoiding false positives when a small running conversation grows between summary and RPC.
  if (
    expectedTotalSteps >= 32 &&
    pageSteps.length >= expectedTotalSteps &&
    stepOffset >= 16
  ) {
    return true;
  }
  return false;
}

function isPlainRemoteRpcObject(res) {
  return Boolean(res && typeof res === 'object' && !Array.isArray(res));
}

async function paginateRemoteStepsRpc({
  cascadeId,
  startOffset = 0,
  expectedTotalSteps = 0,
  trajectoryVerbosity = 0,
  endpoint = null,
  getTimeoutMs,
  shouldAbort = null,
  callRpc,
}) {
  const collected = [];
  let offset = Math.max(0, Math.floor(Number(startOffset) || 0));
  let serverIgnoredOffset = false;
  let truncated = false;
  let firstPageSeen = false;

  for (let page = 0; page < REMOTE_TRAJ_MAX_STEPS_PAGES; page += 1) {
    if (shouldAbort?.()) {
      return { supported: true, steps: collected, serverIgnoredOffset, truncated: true, aborted: true };
    }
    const timeoutMs = getTimeoutMs();
    if (page > 0 && timeoutMs < REMOTE_TRAJ_MIN_PAGE_BUDGET_MS) {
      truncated = expectedTotalSteps <= 0 || offset < expectedTotalSteps;
      break;
    }
    const payload = {
      cascadeId,
      stepOffset: offset,
      ...(trajectoryVerbosity > 0 ? { trajectoryVerbosity } : {}),
    };
    const res = await callRpc('GetCascadeTrajectorySteps', payload, timeoutMs);
    if (shouldAbort?.()) {
      return { supported: true, steps: collected, serverIgnoredOffset, truncated: true, aborted: true };
    }
    // ConnectRPC protojson omits empty repeated `steps` (returning `{}` for 0-step convs / empty tails).
    const hasStepsArray = Array.isArray(res?.steps);
    const pageSteps = hasStepsArray
      ? res.steps
      : isPlainRemoteRpcObject(res) && (offset > 0 || expectedTotalSteps === 0)
        ? []
        : null;
    if (!firstPageSeen) {
      firstPageSeen = true;
      if (!pageSteps) {
        return { supported: false, steps: [], serverIgnoredOffset: false, truncated: false, aborted: false };
      }
      if (offset === 0 && pageSteps.length === 0 && expectedTotalSteps > 0) {
        return { supported: false, steps: [], serverIgnoredOffset: false, truncated: false, aborted: false };
      }
    }
    if (!pageSteps || pageSteps.length === 0) {
      if (expectedTotalSteps > 0 && offset < expectedTotalSteps) {
        truncated = true;
      }
      break;
    }
    if (detectRemoteOffsetIgnored(pageSteps, offset, expectedTotalSteps)) {
      serverIgnoredOffset = true;
      if (endpoint && !endpoint._remoteIncrementalUnsupported) {
        endpoint._remoteIncrementalUnsupported = true;
      }
      break;
    }
    const normalized = normalizeRemoteTrajSteps(pageSteps, offset);
    let addedInPage = 0;
    let maxExplicitAdded = -1;
    for (let i = 0; i < normalized.length; i += 1) {
      const step = normalized[i];
      const explicitIdx = getRemoteStepExplicitIdx(step);
      if (offset > 0 && explicitIdx !== null && explicitIdx < offset) {
        continue;
      }
      collected.push(step);
      addedInPage += 1;
      if (explicitIdx !== null && explicitIdx > maxExplicitAdded) {
        maxExplicitAdded = explicitIdx;
      }
    }
    if (addedInPage === 0) {
      if (expectedTotalSteps > 0 && offset < expectedTotalSteps) {
        truncated = true;
      }
      break;
    }
    offset = maxExplicitAdded >= offset ? maxExplicitAdded + 1 : offset + addedInPage;
    if (expectedTotalSteps > 0) {
      if (offset >= expectedTotalSteps) break;
    } else if (pageSteps.length < REMOTE_TRAJ_UNSUMMARIZED_PAGE_MIN) {
      break;
    } else if (page === REMOTE_TRAJ_MAX_STEPS_PAGES - 1) {
      truncated = true;
    }
  }

  if (!serverIgnoredOffset && expectedTotalSteps > 0 && offset < expectedTotalSteps) {
    truncated = true;
  }
  return {
    supported: firstPageSeen,
    steps: collected,
    serverIgnoredOffset,
    truncated,
    aborted: false,
  };
}

async function paginateRemoteGeneratorMetadataRpc({
  cascadeId,
  startOffset = 0,
  explicitOffset = false,
  getTimeoutMs,
  shouldAbort = null,
  callRpc,
}) {
  const collected = [];
  let offset = Math.max(0, Math.floor(Number(startOffset) || 0));
  let expectedTotal = 0;
  let truncated = false;

  for (let page = 0; page < REMOTE_TRAJ_MAX_GM_PAGES; page += 1) {
    if (shouldAbort?.()) {
      return { supported: true, generatorMetadata: collected, truncated: true, aborted: true };
    }
    const timeoutMs = getTimeoutMs();
    if (page > 0 && timeoutMs < REMOTE_TRAJ_MIN_PAGE_BUDGET_MS) {
      truncated = expectedTotal > 0 && offset < expectedTotal;
      break;
    }
    const payload =
      explicitOffset || offset > 0 ? { cascadeId, generatorMetadataOffset: offset } : { cascadeId };
    const res = await callRpc('GetCascadeTrajectoryGeneratorMetadata', payload, timeoutMs);
    if (shouldAbort?.()) {
      return { supported: true, generatorMetadata: collected, truncated: true, aborted: true };
    }
    if (!isPlainRemoteRpcObject(res)) {
      return { supported: false, generatorMetadata: [], truncated: false, aborted: false };
    }
    // ConnectRPC protojson omits empty repeated `generatorMetadata` (`{}`).
    const pageGm = Array.isArray(res.generatorMetadata) ? res.generatorMetadata : [];
    const totalFromRes = Number(res.numTotalGeneratorMetadata || 0);
    if (Number.isFinite(totalFromRes) && totalFromRes > expectedTotal) {
      expectedTotal = totalFromRes;
    }
    if (pageGm.length === 0) {
      if (expectedTotal > 0 && offset < expectedTotal) {
        truncated = true;
      }
      break;
    }
    for (let i = 0; i < pageGm.length; i += 1) {
      collected.push(pageGm[i]);
    }
    offset += pageGm.length;
    if (expectedTotal <= 0 || offset >= expectedTotal) {
      break;
    }
  }

  if (expectedTotal > 0 && offset < expectedTotal) {
    truncated = true;
  }
  return {
    supported: true,
    generatorMetadata: collected,
    truncated,
    aborted: false,
  };
}

async function overlayRunningFullTailSteps({
  cascadeId,
  baseOffset = 0,
  steps,
  getTimeoutMs,
  shouldAbort = null,
  callRpc,
}) {
  if (!Array.isArray(steps) || steps.length === 0 || shouldAbort?.()) return steps;
  const tailTimeoutMs = getTimeoutMs();
  if (tailTimeoutMs < REMOTE_TRAJ_MIN_PAGE_BUDGET_MS) return steps;

  let maxStepIdx = baseOffset + steps.length - 1;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const idx = getRemoteStepExplicitIdx(steps[i]);
    if (idx !== null) {
      maxStepIdx = Math.max(maxStepIdx, idx);
      break;
    }
  }
  const totalEndOffset = maxStepIdx + 1;
  const tailOffset = Math.max(baseOffset, totalEndOffset - REMOTE_TRAJ_RUNNING_FULL_TAIL);

  try {
    const tailRes = await callRpc(
      'GetCascadeTrajectorySteps',
      { cascadeId, stepOffset: tailOffset },
      tailTimeoutMs
    );
    if (shouldAbort?.()) return steps;
    const rawTail = Array.isArray(tailRes?.steps) ? tailRes.steps : null;
    if (!rawTail || rawTail.length === 0) return steps;
    if (detectRemoteOffsetIgnored(rawTail, tailOffset, totalEndOffset)) return steps;
    const normalizedTail = normalizeRemoteTrajSteps(rawTail, tailOffset);

    // Replace existing steps in-place by explicit stepIndex so a shorter FULL tail never drops
    // trailing PROD_UI steps and an off-by-1 server page start never duplicates steps.
    const idxToPos = new Map();
    const scanStart = Math.max(0, steps.length - REMOTE_TRAJ_RUNNING_FULL_TAIL - 8);
    for (let i = scanStart; i < steps.length; i += 1) {
      const idx = getRemoteStepExplicitIdx(steps[i]);
      if (idx !== null) idxToPos.set(idx, i);
    }

    let replacedAny = false;
    const merged = steps.slice();
    for (let i = 0; i < normalizedTail.length; i += 1) {
      const tailStep = normalizedTail[i];
      const idx = getRemoteStepExplicitIdx(tailStep);
      if (idx === null || idx < tailOffset || idx >= totalEndOffset) continue;
      const pos = idxToPos.get(idx);
      if (pos !== undefined) {
        merged[pos] = tailStep;
        replacedAny = true;
      }
    }
    return replacedAny ? merged : steps;
  } catch {
    return steps;
  }
}

/**
 * Fetches a full remote trajectory losslessly using `GetCascadeTrajectorySteps(trajectoryVerbosity: 2)`
 * + `GetCascadeTrajectoryGeneratorMetadata()` (omitting server-side tool blobs, `messagePrompts`, and
 * `executorMetadatas`), overlaying the last 15 `FULL` steps for actively running sessions.
 * Returns `null` when the remote LS does not support the split RPCs so caller falls back cleanly.
 */
export async function fetchRemoteTrajectoryViaProdUiSteps({
  conv,
  endpoint = null,
  isRunning = false,
  getTimeoutMs,
  shouldAbort = null,
  callRpc,
}) {
  if (endpoint?._remoteProdUiUnsupported || endpoint?._remoteIncrementalUnsupported) {
    return null;
  }
  const expectedTotalSteps = Math.max(0, Number(conv?.rawStepCount || 0));

  let stepsOut;
  let gmOut;
  try {
    [stepsOut, gmOut] = await Promise.all([
      paginateRemoteStepsRpc({
        cascadeId: conv.cascadeId,
        startOffset: 0,
        expectedTotalSteps,
        trajectoryVerbosity: CLIENT_TRAJECTORY_VERBOSITY_PROD_UI,
        endpoint,
        getTimeoutMs,
        shouldAbort,
        callRpc,
      }),
      paginateRemoteGeneratorMetadataRpc({
        cascadeId: conv.cascadeId,
        startOffset: 0,
        getTimeoutMs,
        shouldAbort,
        callRpc,
      }),
    ]);
  } catch (err) {
    if (isRpcTimeoutError(err) || err?.code === 'ERR_REMOTE_RESPONSE_TOO_LARGE') {
      throw err;
    }
    if (isRemoteTrajUnsupportedError(err) || isRemoteVerbosityUnsupportedError(err)) {
      if (endpoint) endpoint._remoteProdUiUnsupported = true;
    }
    return null;
  }

  if (stepsOut.aborted || gmOut.aborted || shouldAbort?.()) {
    return { aborted: true, trajRes: null };
  }
  if (!stepsOut.supported || stepsOut.serverIgnoredOffset || !gmOut.supported) {
    if (endpoint && (!stepsOut.supported || !gmOut.supported)) {
      endpoint._remoteProdUiUnsupported = true;
    }
    return null;
  }

  let finalSteps = stepsOut.steps;
  const anyTruncated = Boolean(stepsOut.truncated || gmOut.truncated);
  if (isRunning && !anyTruncated && finalSteps.length > 0) {
    finalSteps = await overlayRunningFullTailSteps({
      cascadeId: conv.cascadeId,
      baseOffset: 0,
      steps: finalSteps,
      getTimeoutMs,
      shouldAbort,
      callRpc,
    });
    if (shouldAbort?.()) {
      return { aborted: true, trajRes: null };
    }
  }

  const forwardedMeta =
    conv?.remoteTrajectoryMetadata && typeof conv.remoteTrajectoryMetadata === 'object'
      ? conv.remoteTrajectoryMetadata
      : {};

  return {
    aborted: false,
    trajRes: {
      cascadeId: conv.cascadeId,
      numTotalSteps: anyTruncated
        ? Math.max(expectedTotalSteps, finalSteps.length + 1)
        : Math.max(expectedTotalSteps, finalSteps.length),
      usedProdUiSteps: true,
      trajectory: {
        metadata: forwardedMeta,
        steps: finalSteps,
        generatorMetadata: gmOut.generatorMetadata,
      },
    },
  };
}

/**
 * Fetches remote incremental tail steps with multi-page continuation and automatic `PROD_UI`
 * compression on idle sessions or large catch-up deltas (`> 20` steps).
 * Strictly propagates `GetCascadeTrajectoryGeneratorMetadata` errors (Pitfall #21) so transient
 * failures never seal incomplete accounting into cache.
 */
export async function fetchRemoteIncrementalTailPaginated({
  conv,
  candCursor,
  endpoint = null,
  isRunning = false,
  getTimeoutMs,
  shouldAbort = null,
  callRpc,
}) {
  const startOffset = Math.max(0, Number(candCursor?.stableRawStepOffset || 0));
  const expectedTotalSteps = Math.max(0, Number(conv?.rawStepCount || 0));
  const expectedDelta = expectedTotalSteps > startOffset ? expectedTotalSteps - startOffset : 0;
  const useFullDirectly =
    Boolean(endpoint?._remoteProdUiUnsupported) ||
    (isRunning && expectedDelta <= REMOTE_TRAJ_SMALL_RUNNING_DELTA);
  const verbosity = useFullDirectly ? 0 : CLIENT_TRAJECTORY_VERBOSITY_PROD_UI;
  let fellBackToFullVerbosity = false;

  let stepsPromise = paginateRemoteStepsRpc({
    cascadeId: conv.cascadeId,
    startOffset,
    expectedTotalSteps,
    trajectoryVerbosity: verbosity,
    endpoint,
    getTimeoutMs,
    shouldAbort,
    callRpc,
  });
  if (verbosity > 0) {
    stepsPromise = stepsPromise.catch((err) => {
      if (!isRemoteVerbosityUnsupportedError(err)) {
        throw err;
      }
      fellBackToFullVerbosity = true;
      if (endpoint) endpoint._remoteProdUiUnsupported = true;
      return paginateRemoteStepsRpc({
        cascadeId: conv.cascadeId,
        startOffset,
        expectedTotalSteps,
        trajectoryVerbosity: 0,
        endpoint,
        getTimeoutMs,
        shouldAbort,
        callRpc,
      });
    });
  }

  const [stepsOut, gmOut] = await Promise.all([
    stepsPromise,
    paginateRemoteGeneratorMetadataRpc({
      cascadeId: conv.cascadeId,
      startOffset: Math.max(0, Number(candCursor?.stableGenMetaOffset || 0)),
      explicitOffset: true,
      getTimeoutMs,
      shouldAbort,
      callRpc,
    }),
  ]);

  if (stepsOut.aborted || gmOut.aborted || shouldAbort?.()) {
    return {
      aborted: true,
      steps: null,
      generatorMetadata: [],
      serverIgnoredOffset: false,
      truncated: true,
      usedProdUiSteps: false,
    };
  }
  if (!gmOut.supported) {
    return {
      aborted: false,
      steps: null,
      generatorMetadata: [],
      serverIgnoredOffset: false,
      truncated: false,
      usedProdUiSteps: false,
    };
  }

  const usedProdUiSteps = verbosity > 0 && !fellBackToFullVerbosity;
  const anyTruncated = Boolean(stepsOut.truncated || gmOut.truncated);
  let finalSteps = stepsOut.supported ? stepsOut.steps : null;
  if (
    finalSteps &&
    finalSteps.length > 0 &&
    isRunning &&
    usedProdUiSteps &&
    !stepsOut.serverIgnoredOffset &&
    !anyTruncated
  ) {
    finalSteps = await overlayRunningFullTailSteps({
      cascadeId: conv.cascadeId,
      baseOffset: startOffset,
      steps: finalSteps,
      getTimeoutMs,
      shouldAbort,
      callRpc,
    });
    if (shouldAbort?.()) {
      return {
        aborted: true,
        steps: null,
        generatorMetadata: [],
        serverIgnoredOffset: false,
        truncated: true,
        usedProdUiSteps,
      };
    }
  }

  return {
    aborted: false,
    steps: finalSteps,
    generatorMetadata: gmOut.generatorMetadata,
    serverIgnoredOffset: stepsOut.serverIgnoredOffset,
    truncated: anyTruncated,
    usedProdUiSteps,
  };
}

/**
 * Evaluates a fetched remote incremental tail against the cached cursor and builds
 * a synthetic incremental `trajRes` when safe (no cloned steps or swarm transitions).
 */
export function buildRemoteIncrementalTrajectoryResult({
  conv,
  cidLower,
  prev,
  candCursor,
  isRunning,
  rawTailSteps,
  rawTailGm,
  usedProdUiSteps = true,
}) {
  const mergedMeta =
    candCursor.trajectoryMetadata && Object.keys(candCursor.trajectoryMetadata).length > 0
      ? candCursor.trajectoryMetadata
      : conv?.remoteTrajectoryMetadata && typeof conv.remoteTrajectoryMetadata === 'object'
        ? conv.remoteTrajectoryMetadata
        : {};

  if (rawTailSteps && rawTailSteps.length > 0) {
    const filteredTail = filterClonedTrajectorySteps(rawTailSteps, rawTailGm, cidLower);
    const tailSwarm = extractSwarmMetaFromSteps(filteredTail.steps);
    if (filteredTail.steps.length === rawTailSteps.length && !tailSwarm) {
      const tailModelSteps = extractModelSteps(filteredTail.steps, filteredTail.generatorMeta, {
        turnCounter: candCursor.turnCounter,
        activeTurnIndex: candCursor.activeTurnIndex,
        hasHumanUserTurn: candCursor.hasHumanUserTurn,
        lastCompactionStepIdx: candCursor.lastCompactionStepIdx,
        lastKnownGmStepIdx: candCursor.lastKnownGmStepIdx,
        orchestratorExecModels: candCursor.orchestratorExecModels,
        lastExplicitDonorStep: candCursor.lastExplicitDonorStep,
      });
      const canAcceptEmptyModelTail =
        tailModelSteps.length === 0 &&
        filteredTail.steps.length > 0 &&
        (prev.steps.length === candCursor.stableModelStepsCount ||
          (isRunning && Number(conv.rawStepCount || 0) >= Number(prev.rawStepCount || 0)));
      if (tailModelSteps.length > 0 || canAcceptEmptyModelTail) {
        return {
          trajRes: {
            incremental: true,
            cascadeId: conv.cascadeId,
            numTotalSteps: candCursor.stableRawStepOffset + filteredTail.steps.length,
            usedProdUiSteps: Boolean(usedProdUiSteps),
            isSideQuestion: candCursor.isSideQuestion,
            trajectoryType: candCursor.trajectoryType,
            forkParentConversationId: candCursor.forkParentConversationId,
            firstOwnUserPrompt: candCursor.firstOwnUserPrompt,
            trajectory: {
              metadata: mergedMeta,
              steps: filteredTail.steps,
              generatorMetadata: filteredTail.generatorMeta,
            },
          },
          tailModelSteps,
          keepPrevSteps: canAcceptEmptyModelTail,
        };
      }
    }
    return null;
  }

  if (
    rawTailSteps &&
    rawTailSteps.length === 0 &&
    prev.steps.length === candCursor.stableModelStepsCount &&
    Number(conv.rawStepCount || 0) === candCursor.stableRawStepOffset
  ) {
    return {
      trajRes: {
        incremental: true,
        cascadeId: conv.cascadeId,
        numTotalSteps: candCursor.stableRawStepOffset,
        usedProdUiSteps: Boolean(usedProdUiSteps),
        isSideQuestion: candCursor.isSideQuestion,
        trajectoryType: candCursor.trajectoryType,
        forkParentConversationId: candCursor.forkParentConversationId,
        firstOwnUserPrompt: candCursor.firstOwnUserPrompt,
        trajectory: {
          metadata: mergedMeta,
          steps: [],
          generatorMetadata: rawTailGm,
        },
      },
      tailModelSteps: [],
      keepPrevSteps: true,
    };
  }
  return null;
}

/**
 * Fetches authoritative non-daemon background tasks from `ListBackgroundTasks` (~655 B gz)
 * so `PROD_UI` trajectories never misclassify daemon or killed background tasks.
 * Handles ConnectRPC protojson empty `{}` cleanly as 0 active tasks (`new Map()`).
 * Returns `null` only when unsupported/unavailable so caller cleanly falls back to step heuristics.
 */
export async function fetchRemoteBackgroundTasksByConversation(
  endpoint,
  callRpc,
  timeoutMs = 2500
) {
  if (!endpoint || typeof callRpc !== 'function' || endpoint._listBackgroundTasksUnsupported) {
    return null;
  }
  const nowMs = Date.now();
  if (Number(endpoint._listBackgroundTasksCooldownUntilMs || 0) > nowMs) {
    return null;
  }
  let res;
  try {
    res = await callRpc('ListBackgroundTasks', {}, timeoutMs);
    endpoint._listBackgroundTasksCooldownUntilMs = 0;
  } catch (err) {
    if (isRemoteTrajUnsupportedError(err)) {
      endpoint._listBackgroundTasksUnsupported = true;
    } else {
      endpoint._listBackgroundTasksCooldownUntilMs = Date.now() + REMOTE_LIST_BG_TASKS_COOLDOWN_MS;
    }
    return null;
  }
  if (!isPlainRemoteRpcObject(res)) return null;
  // ConnectRPC protojson omits empty repeated `tasks`, returning `{}` when 0 tasks are active.
  const rawList = Array.isArray(res.tasks)
    ? res.tasks
    : Array.isArray(res.backgroundTasks)
      ? res.backgroundTasks
      : Array.isArray(res.response?.tasks)
        ? res.response.tasks
        : Object.keys(res).length === 0
          ? []
          : null;
  if (!rawList) return null;

  const byCid = new Map();
  for (let i = 0; i < rawList.length; i += 1) {
    const item = rawList[i];
    if (!item || typeof item !== 'object') continue;
    const task = item.task && typeof item.task === 'object' ? item.task : item;
    if (task.isDaemon === true || item.isDaemon === true) continue;
    const taskStatus = String(task.status || item.status || '').trim();
    if (taskStatus && REMOTE_BG_TASK_TERMINAL_STATUS_RE.test(taskStatus)) continue;
    const cidLower = String(
      item.conversationId || item.cascadeId || task.conversationId || task.cascadeId || ''
    )
      .trim()
      .toLowerCase();
    if (!cidLower) continue;
    const stepIndex = Number(task.stepIndex ?? item.stepIndex);
    const startTime = task.startTime || item.startTime || '';
    const toolName = String(task.toolName || item.toolName || '').trim();
    const title = String(task.toolSummary || task.title || toolName || '').trim();
    const desc = String(task.description || '').trim();
    const syntheticStep = {
      ...(Number.isFinite(stepIndex) ? { idx: stepIndex } : {}),
      type: 'CORTEX_STEP_TYPE_BACKGROUND_TASK',
      status: 'CORTEX_STEP_STATUS_RUNNING',
      metadata: {
        ...(startTime ? { createdAt: startTime } : {}),
        ...(Number.isFinite(stepIndex) ? { sourceTrajectoryStepInfo: { stepIndex } } : {}),
        ...(toolName ? { toolCall: { name: toolName } } : {}),
      },
      taskDetails: {
        id: String(task.taskId || task.id || `bg-${i}`),
        title,
        description: desc,
        movedToBackgroundAt: startTime || undefined,
      },
    };
    let list = byCid.get(cidLower);
    if (!list) {
      list = [];
      byCid.set(cidLower, list);
    }
    list.push(syntheticStep);
  }
  return byCid;
}

/**
 * Strips `taskDetails` from raw trajectory steps before `resolveBestLiveActivity` when
 * `ListBackgroundTasks` has already provided the authoritative active task list, preventing
 * `PROD_UI`-stripped daemon/killed steps from hijacking live activity badges.
 */
export function stripUnconfirmedBgTaskStepsForLiveActivity(rawSteps) {
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) return rawSteps;
  let hasAnyTaskDetails = false;
  for (let i = 0; i < rawSteps.length; i += 1) {
    if (rawSteps[i]?.taskDetails && typeof rawSteps[i].taskDetails === 'object') {
      hasAnyTaskDetails = true;
      break;
    }
  }
  if (!hasAnyTaskDetails) return rawSteps;
  return rawSteps.map((step) => {
    if (!step?.taskDetails || typeof step.taskDetails !== 'object') return step;
    const copy = { ...step };
    delete copy.taskDetails;
    return copy;
  });
}

function getRemoteTimeoutBackoffMap(endpoint) {
  if (!endpoint || typeof endpoint !== 'object') return null;
  if (!(endpoint.remoteTimeoutBackoffMap instanceof Map)) {
    endpoint.remoteTimeoutBackoffMap = new Map();
  }
  return endpoint.remoteTimeoutBackoffMap;
}

export function recordRemoteTimeoutBackoff(endpoint, cascadeId, nowMs = Date.now()) {
  const map = getRemoteTimeoutBackoffMap(endpoint);
  const cidLower = String(cascadeId || '').trim().toLowerCase();
  if (!map || !cidLower) return 0;
  const prev = map.get(cidLower);
  const count = Math.min(8, Number(prev?.count || 0) + 1);
  const cooldownMs = Math.min(
    REMOTE_TRAJ_TIMEOUT_BACKOFF_MAX_MS,
    REMOTE_TRAJ_TIMEOUT_BACKOFF_BASE_MS * 2 ** (count - 1)
  );
  map.delete(cidLower);
  if (map.size >= REMOTE_TRAJ_TIMEOUT_BACKOFF_MAX_ENTRIES) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }
  map.set(cidLower, { failedAt: nowMs, count, cooldownMs });
  return cooldownMs;
}

export function clearRemoteTimeoutBackoff(endpoint, cascadeId) {
  const map = endpoint?.remoteTimeoutBackoffMap;
  const cidLower = String(cascadeId || '').trim().toLowerCase();
  if (map instanceof Map && cidLower) {
    map.delete(cidLower);
  }
}

export function clearAllRemoteTimeoutBackoffs(endpoint) {
  if (endpoint?.remoteTimeoutBackoffMap instanceof Map) {
    endpoint.remoteTimeoutBackoffMap.clear();
  }
}

export function isRemoteConvInTimeoutBackoff(endpoint, cascadeId, nowMs = Date.now()) {
  const map = endpoint?.remoteTimeoutBackoffMap;
  const cidLower = String(cascadeId || '').trim().toLowerCase();
  if (!(map instanceof Map) || !cidLower) return false;
  const rec = map.get(cidLower);
  if (!rec) return false;
  const elapsed = nowMs - rec.failedAt;
  if (elapsed < rec.cooldownMs) {
    return true;
  }
  // Keep `rec.count` intact after cooldown expires so consecutive retries escalate
  // (30s -> 60s -> 120s -> 240s -> 300s); evict only after quiet decay (or on success via clear).
  if (elapsed >= rec.cooldownMs + REMOTE_TRAJ_TIMEOUT_BACKOFF_MAX_MS) {
    map.delete(cidLower);
  }
  return false;
}

/**
 * Partitions remote conversations to fetch into:
 * 1. Foreground `fetchQueue`: active/selected family & running convs first, plus up to
 *    `backgroundBudget` recent-window (`<= 7d`) convs (never cold-fetching `> 7d` history
 *    in the same foreground poll as priority convs or while background drain is already active);
 * 2. `deferredOlderConvs`: older (`> 7d`) unsynced history suitable for non-blocking background drain.
 */
export function partitionRemoteColdStartQueue({
  toFetch = [],
  reqLower = '',
  contextTelemetryCascadeId = '',
  selectedRootId = '',
  nowMs = Date.now(),
  remoteFetchBudget = null,
  endpoint = null,
  recentWindowMs = REMOTE_TRAJ_RECENT_WINDOW_MS,
} = {}) {
  const priorityConvs = [];
  const recentWindowConvs = [];
  const olderHistoryConvs = [];
  const cutoffMs = nowMs - recentWindowMs;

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
    if (modMs <= 0 || modMs >= cutoffMs) {
      recentWindowConvs.push(conv);
    } else {
      olderHistoryConvs.push(conv);
    }
  }

  const fgBackground = [];
  let remaining = remoteFetchBudget ? Number(remoteFetchBudget.remainingRemoteBackgroundBudget || 0) : 0;
  for (let i = 0; i < recentWindowConvs.length && remaining > 0; i += 1) {
    fgBackground.push(recentWindowConvs[i]);
    remaining -= 1;
  }
  const deferredOlderConvs = [];
  const bgDrainActive = Boolean(endpoint?._remoteBgDrainActive);
  if (!bgDrainActive && priorityConvs.length === 0 && fgBackground.length === 0 && remaining > 0) {
    for (let i = 0; i < olderHistoryConvs.length; i += 1) {
      if (remaining > 0) {
        fgBackground.push(olderHistoryConvs[i]);
        remaining -= 1;
      } else {
        deferredOlderConvs.push(olderHistoryConvs[i]);
      }
    }
  } else {
    for (let i = 0; i < olderHistoryConvs.length; i += 1) {
      deferredOlderConvs.push(olderHistoryConvs[i]);
    }
  }

  if (remoteFetchBudget) {
    remoteFetchBudget.remainingRemoteBackgroundBudget = remaining;
  }

  return {
    fetchQueue: [...priorityConvs, ...fgBackground],
    deferredOlderConvs,
  };
}

/**
 * Schedules a single non-blocking, serial (`concurrency = 1`) background drain for older
 * (`> 7d`) remote history conversations with calm pacing (`1.5s` between items) that yields
 * whenever a foreground poll or active running session is present on the SSH host.
 * Automatically cancels on endpoint dispose, cache rebuild, reconnect, or timeout breaker.
 */
export function scheduleRemoteOlderHistoryDrain({
  endpoint,
  deferredOlderConvs = [],
  remoteFetchBudget = null,
  consecutiveTimeoutBreaker = 2,
  fetchTrajectoryBatch,
  reconcileParentSubagentRefs,
  convergeSubagentRootChain,
  rawConversations,
  attemptedFetchIds,
  isDeferredConvAlreadySynced,
  isFetchInCooldownLive,
  buildConvSig,
  cacheWriteState,
  hasPendingSave,
  cacheStore,
  trackRequestStart = null,
  trackRequestEnd = null,
  onBatchUpdated = null,
  delayMs = REMOTE_TRAJ_BG_DRAIN_DELAY_MS,
  busyWaitMs = REMOTE_TRAJ_BG_DRAIN_BUSY_WAIT_MS,
}) {
  if (
    !endpoint ||
    !Array.isArray(deferredOlderConvs) ||
    deferredOlderConvs.length === 0 ||
    endpoint._remoteBgDrainActive ||
    endpoint._remoteBgDrainDisposed ||
    typeof setTimeout !== 'function'
  ) {
    return false;
  }

  const drainGeneration = Number(endpoint.remoteDrainGeneration || 0);
  let cancelled = false;
  let abortTimer = null;
  let wakeTimer = null;
  const stopDrain = () => {
    cancelled = true;
    if (abortTimer) {
      clearTimeout(abortTimer);
      abortTimer = null;
    }
    if (wakeTimer) {
      const wake = wakeTimer;
      wakeTimer = null;
      wake();
    }
  };
  if (endpoint.disposeCallbacks instanceof Map) {
    endpoint.disposeCallbacks.set('remote-older-history-drain', stopDrain);
  } else if (endpoint.disposeCallbacks instanceof Set) {
    endpoint.disposeCallbacks.add(stopDrain);
  }

  const queue = deferredOlderConvs.slice(0, REMOTE_TRAJ_BG_DRAIN_MAX_CONVS);
  endpoint._remoteBgDrainActive = true;
  const shouldAbortBg = () =>
    cancelled ||
    Boolean(endpoint._remoteBgDrainDisposed) ||
    Number(endpoint.remoteDrainGeneration || 0) !== drainGeneration ||
    Number(endpoint.remoteConsecutiveTimeouts || 0) >= consecutiveTimeoutBreaker;

  const waitDelay = (ms) =>
    new Promise((resolve) => {
      if (shouldAbortBg()) {
        resolve();
        return;
      }
      wakeTimer = resolve;
      abortTimer = setTimeout(() => {
        abortTimer = null;
        wakeTimer = null;
        resolve();
      }, ms);
      abortTimer?.unref?.();
    });

  void (async () => {
    try {
      for (let i = 0; i < queue.length; i += 1) {
        if (shouldAbortBg()) return;
        await waitDelay(delayMs);
        if (shouldAbortBg()) return;

        // Yield while a foreground poll is active or remote agent sessions are running so
        // older-history backfill never competes with live SSH telemetry or active agent work.
        let busyWaits = 0;
        while (
          !shouldAbortBg() &&
          (Number(endpoint.inFlightCount || 0) > 0 || Boolean(endpoint._remoteHasRunningSessions))
        ) {
          if (busyWaits >= REMOTE_TRAJ_BG_DRAIN_MAX_BUSY_WAITS) {
            return;
          }
          busyWaits += 1;
          await waitDelay(busyWaitMs);
        }
        if (shouldAbortBg()) return;

        const conv = queue[i];
        if (!conv || isDeferredConvAlreadySynced(conv)) continue;
        const sig = buildConvSig(conv);
        if (typeof isFetchInCooldownLive === 'function' && isFetchInCooldownLive(conv, sig)) {
          continue;
        }

        trackRequestStart?.(endpoint);
        try {
          if (remoteFetchBudget) {
            remoteFetchBudget.remoteFetchStartedAtMs = Date.now();
            remoteFetchBudget.remainingRemoteBackgroundBudget = 2;
            remoteFetchBudget.remoteConsecutiveTimeouts = Number(
              endpoint.remoteConsecutiveTimeouts || 0
            );
          }
          attemptedFetchIds.delete(conv.cascadeId.toLowerCase());
          const rawLenBefore = rawConversations.length;
          await fetchTrajectoryBatch([conv], { shouldAbort: shouldAbortBg });
          if (shouldAbortBg()) return;
          await reconcileParentSubagentRefs({
            candidateParents: [conv],
            shouldAbort: shouldAbortBg,
          });
          if (shouldAbortBg()) return;
          const touchedSubs = rawConversations.slice(rawLenBefore);
          if (conv.isSubagent) touchedSubs.unshift(conv);
          if (touchedSubs.length > 0) {
            const latestById = new Map(
              rawConversations.map((c) => [c.cascadeId.toLowerCase(), c])
            );
            convergeSubagentRootChain(touchedSubs, latestById);
          }
          if (cacheWriteState.cacheDirty || hasPendingSave()) {
            cacheStore.flushTrajectoryCacheNow?.();
            cacheWriteState.cacheDirty = false;
            onBatchUpdated?.(endpoint.id);
            remoteBackgroundDrainHook?.(endpoint.id);
          }
        } finally {
          trackRequestEnd?.(endpoint);
        }
      }
    } catch {
      // Background drain errors stay isolated from foreground polling
    } finally {
      endpoint._remoteBgDrainActive = false;
      if (abortTimer) {
        clearTimeout(abortTimer);
        abortTimer = null;
      }
      wakeTimer = null;
      if (
        endpoint.disposeCallbacks instanceof Map &&
        endpoint.disposeCallbacks.get('remote-older-history-drain') === stopDrain
      ) {
        endpoint.disposeCallbacks.delete('remote-older-history-drain');
      } else if (endpoint.disposeCallbacks instanceof Set) {
        endpoint.disposeCallbacks.delete(stopDrain);
      }
    }
  })();

  return true;
}
