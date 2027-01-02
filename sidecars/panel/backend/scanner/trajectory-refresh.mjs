/** @fileoverview 会话轨迹批量读取、增量接纳、缓存更新与原失败恢复分支。 */

import { CACHE_SCHEMA_VERSION } from '../storage/cache/local-store.mjs';
import {
  attachStepAccountOwners,
  extractSubagentRefsFromSteps,
  extractTrajectorySubagentMeta,
  filterClonedTrajectorySteps,
  hasMissingTurnRailFields,
  mergeLiveStepsWithActiveBackgroundTasks,
  mergeRetainedRevertedSteps,
  preserveCachedContextTelemetry,
  resolveTurnTaskStepsFromRaw,
} from './trajectory-steps.mjs';
import {
  fetchCloudTrajectoryViaStepsRpc,
  getCloudRawStepsLatestTimestampMs,
  inferCloudUnsummarizedRunningState,
  isCloudProxyGetTrajectoryUnsupportedError,
} from './cloud-trajectory.mjs';
import {
  buildRemoteIncrementalTrajectoryResult,
  clearRemoteTimeoutBackoff,
  fetchRemoteIncrementalTailPaginated,
  fetchRemoteTrajectoryViaProdUiSteps,
  isRemoteTrajUnsupportedError,
  recordRemoteTimeoutBackoff,
  stripUnconfirmedBgTaskStepsForLiveActivity,
} from './remote-trajectory.mjs';
import {
  clearRemoteEphemeralPreview,
  fetchRemoteEphemeralTailPreview,
  fetchRemoteForkedOwnTrajectory,
  getRemoteEphemeralPreview,
  shouldUseRemoteEphemeralPreview,
} from './remote-cold-start.mjs';
import {
  buildRemoteIncrementalCursor,
  buildSeedRemoteIncrementalCursorFromCachedEntry,
  buildSqliteIncrementalCursor,
  continueTruncatedTrajectory,
  recordSqliteReconciledInputSig,
  remoteIncrementalCursorMap,
  resolveBestLiveActivity,
  serializeRemoteIncMeta,
  setRemoteIncrementalCursor,
  setSqliteIncrementalCursor,
  sqliteIncrementalCursorMap,
} from './incremental-activity.mjs';
import { callLsRpc, isRpcTimeoutError } from '../upstream/rpc.mjs';
import {
  enrichSqliteStepsFromTranscriptIfNeeded,
  loadOfflineTranscriptConversation,
  readTranscriptParkedState,
} from './transcript-recovery.mjs';
import {
  externalDeepStatsMemo,
  findCoveredPairMinSteps,
  loadExternalDeepStatsCache,
} from '../sources/external-stats.mjs';
import {
  extractActiveBackgroundTasks,
  extractSwarmMetaFromSteps,
  isParkedOnSwarmWait,
} from '../metrics/activity.mjs';
import { applyFirstPassSideQuestionRunningState } from '../storage/sqlite/native-live.mjs';
import { extractModelSteps } from '../metrics/model-steps.mjs';
import {
  findTranscriptPath,
  hasLocalPbFile,
  readConversationMtime,
} from './local-sources.mjs';
import { isDeepStrictEqual } from 'node:util';
import { isSqliteDbReadyForRead } from '../storage/sqlite/client.mjs';
import { readAnnotationTitleForCascade } from '../storage/sqlite/native-summary.mjs';
import { readLocalImageDimensionsFromUri } from '../storage/sqlite/native-step.mjs';
import { readLocalSqliteTrajectory, readLocalSqliteTrajectoryIncremental } from '../storage/sqlite/native-trajectory.mjs';

export const MAX_CONCURRENT_RPC = 4;
const stepFieldChecks = new WeakMap();

export const FAILED_RPC_COOLDOWN_MS = 60_000;
const ACTIVE_FAILED_RPC_COOLDOWN_MS = 15_000;
const REMOTE_FAILED_RPC_COOLDOWN_MS = 15 * 60_000;
const REMOTE_ACTIVE_FAILED_RPC_COOLDOWN_MS = 30_000;
const NOT_FOUND_RPC_COOLDOWN_MS = 30 * 60_000;
const REMOTE_TRAJECTORY_RPC_TIMEOUT_MS = 12_000;
export const REMOTE_POLL_TRAJECTORY_BUDGET_MS = 18_000;
export const REMOTE_MIN_REMAINING_BUDGET_MS = 2_500;
export const REMOTE_BACKGROUND_FETCH_LIMIT = 2;
export const REMOTE_CONSECUTIVE_TIMEOUT_BREAKER = 2;
const LS_SCAN_CHUNK_FLUSH_SIZE = 20;
export const failedFetchCooldownMap = new Map();

export function hasMissingStepFields(cached) {
  if (cached?._stepFlags) {
    return Boolean(cached._stepFlags.hasMissingStepFields);
  }
  const steps = cached?.steps || [];
  const lastCachedStep = steps[steps.length - 1];
  if (!lastCachedStep) return false;
  if (!Object.prototype.hasOwnProperty.call(lastCachedStep, 'contextBreakdown')) {
    return true;
  }
  const { missingResponseModel, missingToolResultsTokens } = readStepFieldChecks(steps);
  return missingResponseModel || missingToolResultsTokens;
}

export function readStepFieldChecks(steps) {
  const known = stepFieldChecks.get(steps);
  if (known) return known;
  let missingToolResultsTokens = false;
  for (let i = steps.length - 1; i >= 0; i--) {
    if (steps[i]?.contextBreakdown) {
      missingToolResultsTokens = !Object.prototype.hasOwnProperty.call(
        steps[i].contextBreakdown,
        'toolResultsTokens'
      );
      break;
    }
  }
  const checks = {
    missingResponseModel: steps.some((s) => !Object.prototype.hasOwnProperty.call(s, 'responseModel')),
    missingToolResultsTokens,
    hasIncompleteTiming: steps.some((s) => s.speedReason === 'incomplete_or_invalid_timing'),
  };
  stepFieldChecks.set(steps, checks);
  return checks;
}

export function createTrajectoryBatchFetcher({
  isRemote,
  brainDirsByCascadeId,
  remoteFetchBudget,
  attemptedFetchIds,
  maxConcurrentRpc,
  isRemoteFetchHalted,
  sliceYielder,
  buildConvSig,
  reqLower,
  cacheStore,
  getHydratedEntry,
  sqliteAvailable,
  forceRefresh,
  endpoint,
  getRemoteRemainingBudgetMs,
  mergedSideQuestionParents,
  getPollSwarmManifest,
  activeLiveActivityMemo,
  currentAccountName,
  activeBillingChannel = '',
  setEntry,
  cacheWriteState,
  diskConvMap,
  summariesFromLocalDb,
  getEntry,
  isStaleLocalGeneration,
  localSummaryByLower,
  activeCooldownMap,
  remoteBackgroundTasksByCid = null,
}) {
  let lazyExternalByLower = null;
  /**
   * 批量拉取会话轨迹并提取步骤、子代理元数据 (`trajectory.metadata`) 与子代理调用引用 (`invokeSubagent`)。
   *
   * @param {object[]} targetConvs
   */
  async function fetchTrajectoryBatch(targetConvs, { shouldAbort = null, bypassEphemeralPreview = false, budgetOverrideMs = 0, selectedRootId = '', contextTelemetryCascadeId = '', allowBackgroundHydration = false, giantPreviewOut = null, budgetOverride = null, cacheWriteStateOverride = null } = {}) {
    if (!Array.isArray(targetConvs) || targetConvs.length === 0) return;
    const activeBudget = budgetOverride || remoteFetchBudget;
    const activeWriteState = cacheWriteStateOverride || cacheWriteState;
    if (isRemote && activeBudget.remoteFetchStartedAtMs <= 0) activeBudget.remoteFetchStartedAtMs = Date.now();
    const overrideStartedAtMs = budgetOverrideMs > 0 ? Date.now() : 0;
    const rpcTimeoutCapMs = budgetOverrideMs > 0 ? Math.min(budgetOverrideMs, 45_000) : REMOTE_TRAJECTORY_RPC_TIMEOUT_MS;
    const getEffectiveRemainingBudgetMs = () =>
      budgetOverrideMs > 0
        ? Math.max(0, budgetOverrideMs - (Date.now() - overrideStartedAtMs))
        : budgetOverride
          ? Math.max(0, REMOTE_POLL_TRAJECTORY_BUDGET_MS - (Date.now() - activeBudget.remoteFetchStartedAtMs))
          : getRemoteRemainingBudgetMs();
    const isBatchHalted = () =>
      budgetOverrideMs > 0 || budgetOverride
        ? isRemote && (activeBudget.remoteConsecutiveTimeouts >= REMOTE_CONSECUTIVE_TIMEOUT_BREAKER || getEffectiveRemainingBudgetMs() < REMOTE_MIN_REMAINING_BUDGET_MS)
        : isRemoteFetchHalted();
    for (const c of targetConvs) attemptedFetchIds.add(c.cascadeId.toLowerCase());
    for (let i = 0; i < targetConvs.length; i += maxConcurrentRpc) {
      if (isBatchHalted() || shouldAbort?.()) break;
      const ypBatch = sliceYielder.maybeYield();
      if (ypBatch) await ypBatch;
      if (shouldAbort?.()) break;
      const batch = targetConvs.slice(i, i + maxConcurrentRpc);
      await Promise.all(
        batch.map(async (conv) => {
          const ypItem = sliceYielder.maybeYield();
          if (ypItem) await ypItem;
          if (shouldAbort?.()) return;
          const sig = buildConvSig(conv);
          const cooldownKey = `${conv.cascadeId.toLowerCase()}::${sig}`;
          const isRunning = conv.status === 'CASCADE_RUN_STATUS_RUNNING';
          const isReq = Boolean(reqLower && conv.cascadeId.toLowerCase() === reqLower);
          // 无本地 SQLite 来源的历史会话可能 RPC 失败，等拿到替换数据再加载旧详情。
          const deferDetails =
            !isRemote && !conv.dbPath && !isRunning && !isReq && cacheStore.isSqliteBacked &&
            typeof cacheStore.getCachedTrajectoryEntryByLower === 'function';
          let prev = deferDetails
            ? cacheStore.getCachedTrajectoryEntryByLower(conv.cascadeId)?.entry
            : getHydratedEntry(conv.cascadeId);
          let partialTailSteps = [];
          let hasTailStepInfo = false;
          let sqliteNotReady = false;
          let sqliteProbedEmpty = false;
          try {
            const cidLower = conv.cascadeId.toLowerCase();
            let trajRes = null;
            let loadedViaSqlite = false;
            let usedIncrementalSqlite = false;
            let incrementalTailModelSteps = null;
            let prevCursorForInc = null;
            let transcriptFirstTitle = '';
            if (!isRemote && conv.dbPath && sqliteAvailable) {
              if (!isSqliteDbReadyForRead(conv.dbPath)) {
                sqliteNotReady = true;
              } else {
                const candCursor = !forceRefresh
                  ? sqliteIncrementalCursorMap.get(cidLower) || null
                  : null;
                const canUseIncremental = Boolean(
                  candCursor &&
                    prev &&
                    prev.steps === candCursor.stepsRef.deref() &&
                    !prev.offlineTranscriptFallback &&
                    prev.contextLimitTelemetry &&
                    prev.speedClearedTelemetry &&
                    prev.turnRailTelemetry &&
                    Number(prev.contextGroupsTelemetry || 0) >= 3 &&
                    Number(prev.anomalyTelemetry || 0) >= 2 &&
                    prev.imageGenTelemetry &&
                    Number(prev.contextDetailsTelemetry || 0) >= 1 &&
                    !hasMissingStepFields(prev) &&
                    !hasMissingTurnRailFields(prev) &&
                    Array.isArray(prev.subagentRefs) &&
                    !prev.swarmMeta &&
                    prev.steps.length >= candCursor.stableModelStepsCount
                );
                if (canUseIncremental) {
                  const incRes = readLocalSqliteTrajectoryIncremental(conv.dbPath, candCursor, {
                    cascadeId: conv.cascadeId,
                    isRunning,
                  });
                  if (incRes && Array.isArray(incRes.trajectory?.steps)) {
                    const tailEnriched = enrichSqliteStepsFromTranscriptIfNeeded(
                      cidLower,
                      incRes.trajectory.steps,
                      { hasHumanUserStep: candCursor.hasHumanUserTurn, brainDirsByCascadeId }
                    );
                    const tailSwarm = extractSwarmMetaFromSteps(incRes.trajectory.steps);
                    if (!tailSwarm) {
                      const tailModelSteps = extractModelSteps(
                        incRes.trajectory.steps,
                        incRes.trajectory.generatorMetadata || [],
                        {
                          turnCounter: candCursor.turnCounter,
                          activeTurnIndex: candCursor.activeTurnIndex,
                          hasHumanUserTurn: candCursor.hasHumanUserTurn,
                          lastCompactionStepIdx: candCursor.lastCompactionStepIdx,
                          lastKnownGmStepIdx: candCursor.lastKnownGmStepIdx,
                          orchestratorExecModels: candCursor.orchestratorExecModels,
                          lastExplicitDonorStep: candCursor.lastExplicitDonorStep,
                          executorMetadatas:
                            incRes.executorMetadatas || incRes.trajectory?.executorMetadatas || [],
                        }
                      );
                      if (tailModelSteps.length > 0) {
                        trajRes = incRes;
                        loadedViaSqlite = true;
                        usedIncrementalSqlite = true;
                        prevCursorForInc = candCursor;
                        incrementalTailModelSteps = tailModelSteps;
                        transcriptFirstTitle = tailEnriched.firstUserTitle || '';
                      }
                    }
                  }
                }
                if (!trajRes) {
                  const sqlRes = readLocalSqliteTrajectory(conv.dbPath, {
                    cascadeId: conv.cascadeId,
                    isRunning,
                  });
                  if (sqlRes && Array.isArray(sqlRes.trajectory?.steps)) {
                    trajRes = sqlRes;
                    loadedViaSqlite = true;
                    const enriched = enrichSqliteStepsFromTranscriptIfNeeded(
                      cidLower,
                      trajRes.trajectory.steps,
                      { brainDirsByCascadeId }
                    );
                    transcriptFirstTitle = enriched.firstUserTitle || '';
                  } else {
                    sqliteProbedEmpty = true;
                    const diskFilesForEmptyCheck = diskConvMap.get(cidLower) || [];
                    if (
                      !isRunning &&
                      Number(conv.rawStepCount || 0) === 0 &&
                      !hasLocalPbFile(diskFilesForEmptyCheck) &&
                      !findTranscriptPath(cidLower, brainDirsByCascadeId)
                    ) {
                      // 已初始化但确实为 0 步（无 .pb 降级文件、摘要 0 步且无 transcript）的空本地会话，直接归档空缓存避免无意义 RPC 超时
                      trajRes = {
                        cascadeId: cidLower,
                        numTotalSteps: 0,
                        rawTableStepCount: 0,
                        steps: [],
                        generatorMetadata: [],
                        trajectory: { metadata: {}, steps: [], generatorMetadata: [] },
                      };
                      loadedViaSqlite = true;
                    }
                  }
                }
              }
            }
            let usedIncrementalRemote = false;
            let incrementalKeepPrevSteps = false;
            const remoteCursorKey = isRemote
              ? `${String(endpoint?.id || 'remote')}::${cidLower}`
              : conv.isCloud
                ? `cloud::${cidLower}`
                : '';
            const runCloudFetch = async (activeSig) => {
              const cloudRes = await fetchCloudTrajectoryViaStepsRpc({
                conv, prev, cidLower, sig: activeSig, isRunning, forceRefresh, shouldAbort,
                callRpc: (method, payload) => callLsRpc(method, payload, 8000, endpoint),
                hasMissingStepFieldsFn: hasMissingStepFields,
                cursorMap: remoteIncrementalCursorMap,
                buildSeedCursorFn: buildSeedRemoteIncrementalCursorFromCachedEntry,
              });
              if (!cloudRes || cloudRes.aborted) return false;
              trajRes = cloudRes.trajRes;
              if (cloudRes.usedIncremental) {
                usedIncrementalSqlite = true;
                usedIncrementalRemote = true;
                prevCursorForInc = cloudRes.prevCursor;
                incrementalTailModelSteps = cloudRes.incrementalTailModelSteps;
                incrementalKeepPrevSteps = cloudRes.incrementalKeepPrevSteps;
              }
              return true;
            };
            if (!trajRes && !isRemote && conv.isCloud) {
              if (!(await runCloudFetch(sig))) return;
            }
            if (!trajRes && isRemote && !endpoint?._remoteIncrementalUnsupported) {
              let candCursor = remoteIncrementalCursorMap.get(remoteCursorKey) || null;
              if ((!candCursor || !prev || prev.steps !== candCursor.stepsRef.deref()) && prev) {
                candCursor = buildSeedRemoteIncrementalCursorFromCachedEntry(prev, conv);
              }
              const canUseRemoteIncremental = Boolean(
                candCursor &&
                  prev &&
                  prev.steps === candCursor.stepsRef.deref() &&
                  !prev.offlineTranscriptFallback &&
                  prev.contextLimitTelemetry &&
                  prev.speedClearedTelemetry &&
                  prev.turnRailTelemetry &&
                  Number(prev.contextGroupsTelemetry || 0) >= 3 &&
                  Number(prev.anomalyTelemetry || 0) >= 2 &&
                  Number(prev.contextDetailsTelemetry || 0) >= 1 &&
                  prev.imageGenTelemetry &&
                  !hasMissingStepFields(prev) &&
                  !hasMissingTurnRailFields(prev) &&
                  Array.isArray(prev.subagentRefs) &&
                  prev.steps.length >= candCursor.stableModelStepsCount &&
                  Number(conv.rawStepCount || 0) >= candCursor.stableRawStepOffset
              );
              if (canUseRemoteIncremental) {
                const getIncTimeoutMs = () => Math.min(rpcTimeoutCapMs, Math.max(REMOTE_MIN_REMAINING_BUDGET_MS, getEffectiveRemainingBudgetMs()));
                try {
                  const incOut = await fetchRemoteIncrementalTailPaginated({
                    conv,
                    candCursor,
                    endpoint,
                    isRunning,
                    getTimeoutMs: getIncTimeoutMs,
                    shouldAbort: () => Boolean(shouldAbort?.() || isBatchHalted()),
                    callRpc: (method, payload, tMs) => callLsRpc(method, payload, tMs, endpoint),
                  });
                  if (incOut.aborted || shouldAbort?.()) return;
                  const rawTailSteps = incOut.steps;
                  const rawTailGm = incOut.generatorMetadata;
                  if (incOut.serverIgnoredOffset) {
                    console.warn(
                      `[remote-inc] Server ignored stepOffset=${candCursor.stableRawStepOffset} on ${endpoint?.id || 'remote'}; falling back to full GetCascadeTrajectory`
                    );
                  } else if (incOut.truncated) {
                    if (rawTailSteps && rawTailSteps.length > 0) {
                      partialTailSteps = rawTailSteps;
                      hasTailStepInfo = true;
                    }
                    throw new Error('Incomplete trajectory; retaining cached usage');
                  } else {
                    const incBuilt = buildRemoteIncrementalTrajectoryResult({
                      conv,
                      cidLower,
                      prev,
                      candCursor,
                      isRunning,
                      rawTailSteps,
                      rawTailGm,
                      usedProdUiSteps: incOut.usedProdUiSteps,
                    });
                    if (incBuilt) {
                      trajRes = incBuilt.trajRes;
                      usedIncrementalSqlite = true;
                      usedIncrementalRemote = true;
                      prevCursorForInc = candCursor;
                      incrementalTailModelSteps = incBuilt.tailModelSteps;
                      incrementalKeepPrevSteps = incBuilt.keepPrevSteps;
                    }
                  }
                } catch (incErr) {
                  if (
                    isRpcTimeoutError(incErr) ||
                    incErr?.code === 'ERR_REMOTE_RESPONSE_TOO_LARGE' ||
                    /Incomplete trajectory/i.test(String(incErr?.message || ''))
                  ) {
                    throw incErr;
                  }
                  if (isRemoteTrajUnsupportedError(incErr)) {
                    if (endpoint && !endpoint._remoteIncrementalUnsupported) {
                      endpoint._remoteIncrementalUnsupported = true;
                      console.warn(
                        `[remote-inc] GetCascadeTrajectorySteps unsupported on ${endpoint.id || 'remote'}: ${String(incErr?.message || '').slice(0, 160)}`
                      );
                    }
                  } else {
                    // Preserve Pitfall #21: transient GM/Steps failures retain cached usage instead of sealing partial state.
                    throw incErr;
                  }
                }
              }
            }
            if (!trajRes && isRemote) {
              const getRemoteRpcTimeoutMs = () =>
                Math.min(rpcTimeoutCapMs, Math.max(REMOTE_MIN_REMAINING_BUDGET_MS, getEffectiveRemainingBudgetMs()));
              const callRemoteRpc = (method, payload, tMs) => callLsRpc(method, payload, tMs, endpoint);
              if (!prev || conv.isSideQuestion || Boolean(conv.forkParentConversationId)) {
                const forkOut = await fetchRemoteForkedOwnTrajectory({ conv, endpoint, isRunning, allowVelocityHeuristic: !prev, getCachedEntry: getEntry, getTimeoutMs: getRemoteRpcTimeoutMs, shouldAbort, callRpc: callRemoteRpc });
                if (forkOut?.aborted || shouldAbort?.()) return;
                if (forkOut?.trajRes) trajRes = forkOut.trajRes;
              }
              const isSelectedActiveRoot = Boolean(
                !conv.isSubagent && !conv.isSideQuestion &&
                  (cidLower === selectedRootId || cidLower === reqLower || cidLower === contextTelemetryCascadeId)
              );
              if (!trajRes && !bypassEphemeralPreview && shouldUseRemoteEphemeralPreview({ conv, prev, isRemote, forceRefresh, isSelectedActiveRoot, endpoint, allowBackgroundHydration })) {
                const existingPreview = getRemoteEphemeralPreview(endpoint, conv.cascadeId);
                if (existingPreview && existingPreview.signature === sig && endpoint?.remoteGiantHydrationSet?.has(cidLower) && !isRunning) return;
                const previewOut = await fetchRemoteEphemeralTailPreview({ conv, sig, endpoint, isRunning, remoteBackgroundTasksByCid, getTimeoutMs: getRemoteRpcTimeoutMs, shouldAbort, callRpc: callRemoteRpc });
                if (previewOut?.aborted || shouldAbort?.()) return;
                if (previewOut?.preview) {
                  if (isRunning && previewOut.preview.liveActivity) {
                    conv.liveActivity = previewOut.preview.liveActivity;
                    activeLiveActivityMemo.set(cidLower, previewOut.preview.liveActivity);
                  }
                  giantPreviewOut?.push(conv);
                  return;
                }
              }
              if (!trajRes) {
                const prodUiOut = await fetchRemoteTrajectoryViaProdUiSteps({ conv, endpoint, isRunning, getTimeoutMs: getRemoteRpcTimeoutMs, shouldAbort, callRpc: callRemoteRpc });
                if (prodUiOut?.aborted || shouldAbort?.()) return;
                if (prodUiOut?.trajRes) trajRes = prodUiOut.trajRes;
              }
            }
            if (!trajRes) {
              if (isBatchHalted() || shouldAbort?.()) return;
              const rpcTimeoutMs = isRemote
                ? Math.min(rpcTimeoutCapMs, Math.max(REMOTE_MIN_REMAINING_BUDGET_MS, getEffectiveRemainingBudgetMs()))
                : 5000;
              try {
                trajRes = await callLsRpc('GetCascadeTrajectory', { cascadeId: conv.cascadeId }, rpcTimeoutMs, endpoint);
              } catch (trajErr) {
                if (!isRemote && isCloudProxyGetTrajectoryUnsupportedError(trajErr)) {
                  conv.isCloud = true;
                  conv.appSource = 'cloud';
                  if (!(await runCloudFetch(buildConvSig(conv)))) return;
                } else {
                  throw trajErr;
                }
              }
              if (shouldAbort?.()) return;
            }
            if (!Array.isArray(trajRes?.trajectory?.steps)) {
              throw new Error('Trajectory steps unavailable');
            }
            if (!loadedViaSqlite && !usedIncrementalRemote && !trajRes?.usedProdUiSteps) {
              const cont = await continueTruncatedTrajectory({
                trajRes, cascadeId: conv.cascadeId, isRemote, endpoint, shouldAbort,
                callRpc: (method, payload) => {
                  const contTimeoutMs = isRemote
                    ? Math.min(rpcTimeoutCapMs, Math.max(REMOTE_MIN_REMAINING_BUDGET_MS, getEffectiveRemainingBudgetMs()))
                    : 5000;
                  return callLsRpc(method, payload, contTimeoutMs, endpoint);
                },
              });
              if (cont.aborted) return;
              trajRes = cont.trajRes;
            }
            const rawStepsUnfiltered = trajRes.trajectory.steps;
            if (!loadedViaSqlite && !usedIncrementalRemote && !trajRes?.forkedPrefixSkipped && (
              Number(trajRes.numTotalSteps) > rawStepsUnfiltered.length ||
              (isRemote && (trajRes.truncated || Number(conv.rawStepCount || 0) > rawStepsUnfiltered.length))
            )) {
              if (rawStepsUnfiltered.length > 0) {
                partialTailSteps = rawStepsUnfiltered;
                const tailIdx =
                  rawStepsUnfiltered[rawStepsUnfiltered.length - 1]?.metadata?.sourceTrajectoryStepInfo
                    ?.stepIndex;
                hasTailStepInfo = Number.isFinite(Number(tailIdx));
              }
              throw new Error('Incomplete trajectory; retaining cached usage');
            }
            if (isRemote) {
              activeBudget.remoteConsecutiveTimeouts = 0;
              if (endpoint) endpoint.remoteConsecutiveTimeouts = 0;
              clearRemoteTimeoutBackoff(endpoint, conv.cascadeId);
            }
            activeCooldownMap.delete(cooldownKey);
            const rawGenMeta = trajRes?.trajectory?.generatorMetadata || [];
            const { steps: rawSteps, generatorMeta } = loadedViaSqlite || usedIncrementalRemote
              ? { steps: rawStepsUnfiltered, generatorMeta: rawGenMeta }
              : filterClonedTrajectorySteps(rawStepsUnfiltered, rawGenMeta, cidLower);
            if (!isRemote && !loadedViaSqlite && !conv.isCloud) {
              for (const rawSt of rawSteps) {
                const gi = rawSt?.generateImage;
                const mediaUri = gi?.generatedMedia?.uri;
                if (gi && mediaUri && !(Number(gi.width) > 0 && Number(gi.height) > 0)) {
                  const dims = readLocalImageDimensionsFromUri(mediaUri);
                  if (dims) {
                    gi.width = dims.width;
                    gi.height = dims.height;
                  }
                }
              }
            }
            const steps = usedIncrementalSqlite
              ? incrementalKeepPrevSteps
                ? prev.steps.slice()
                : prev.steps
                    .slice(0, prevCursorForInc.stableModelStepsCount)
                    .concat(incrementalTailModelSteps)
              : extractModelSteps(rawSteps, generatorMeta, {
                  executorMetadatas:
                    trajRes?.executorMetadatas || trajRes?.trajectory?.executorMetadatas || [],
                });
            if (
              steps.length === 0 &&
              (prev?.steps?.length || 0) > 0 &&
              !prev.offlineTranscriptFallback &&
              !conv.inSummaries &&
              !conv.dbPath
            ) {
              throw new Error('Empty orphan trajectory; retaining cached usage');
            }
            if (deferDetails && prev) {
              prev = getHydratedEntry(conv.cascadeId) || prev;
            }
            const nextLast = steps[steps.length - 1];

            // 提取轨迹内携带的子代理归属元数据、旁路提问父归属与派生的子代理引用列表
            const sqParentInfo = mergedSideQuestionParents[cidLower] || null;
            const extractedMeta = extractTrajectorySubagentMeta(trajRes, conv);
            const detectedSideQuestion = Boolean(
              trajRes?.isSideQuestion ||
                Number(trajRes?.trajectoryType) === 22 ||
                trajRes?.trajectoryType === 'CORTEX_TRAJECTORY_TYPE_SIDE_QUESTION' ||
                conv.isSideQuestion ||
                sqParentInfo
            );
            const defaultShortId = cidLower.slice(0, 8);
            const nonShortTitle = (t) => {
              const clean = String(t || '').trim();
              return clean && clean.toLowerCase() !== defaultShortId ? clean : '';
            };

            if (detectedSideQuestion) {
              const parentCid = String(
                sqParentInfo?.parentConversationId ||
                  trajRes?.forkParentConversationId ||
                  extractedMeta.parentConversationId ||
                  conv.parentConversationId ||
                  ''
              )
                .trim()
                .toLowerCase();
              const sqTitle = String(
                sqParentInfo?.title ||
                  trajRes?.firstOwnUserPrompt ||
                  transcriptFirstTitle ||
                  (prev?.isSideQuestion ? nonShortTitle(prev?.title) : '') ||
                  nonShortTitle(conv.title) ||
                  ''
              ).trim();
              const cleanSqRole = sqTitle && sqTitle !== '旁路提问' ? sqTitle : '';
              conv.isSideQuestion = true;
              conv.parentConversationId = parentCid;
              const extRoot = String(extractedMeta.rootConversationId || '').trim().toLowerCase();
              const prevConvRoot = String(conv.rootConversationId || '').trim().toLowerCase();
              conv.rootConversationId =
                (extRoot && extRoot !== cidLower ? extRoot : '') ||
                (prevConvRoot && prevConvRoot !== cidLower ? prevConvRoot : '') ||
                parentCid ||
                '';
              conv.title = cleanSqRole || '旁路提问';
              conv.subagentSpec = {
                typeName: 'side_question',
                role: cleanSqRole || '旁路提问',
              };
              conv.agentScriptName = '';
              conv.createdTimeMs =
                extractedMeta.createdTimeMs || steps[0]?.createdAtMs || conv.createdTimeMs || 0;
              conv.isSubagent = Boolean(conv.parentConversationId || conv.rootConversationId);
            } else {
              conv.parentConversationId = extractedMeta.parentConversationId;
              conv.rootConversationId = extractedMeta.rootConversationId;
              conv.subagentSpec = extractedMeta.subagentSpec;
              conv.agentScriptName = extractedMeta.agentScriptName;
              conv.createdTimeMs = extractedMeta.createdTimeMs;
              conv.isSubagent =
                Boolean(conv.parentConversationId) ||
                Boolean(
                  conv.rootConversationId && conv.rootConversationId !== cidLower
                );
              if (!isRemote && !nonShortTitle(conv.title)) {
                const annTitle = nonShortTitle(readAnnotationTitleForCascade(cidLower));
                const resolvedFallbackTitle =
                  annTitle || trajRes?.firstOwnUserPrompt || transcriptFirstTitle;
                if (resolvedFallbackTitle) {
                  conv.title = resolvedFallbackTitle;
                }
              }
            }
            const preRawCountInputSig =
              !isRemote && loadedViaSqlite && !conv.inSummaries && conv.dbPath
                ? buildConvSig(conv)
                : '';
            if ((loadedViaSqlite || trajRes?.isCloudTrajectory) && Number.isFinite(trajRes?.rawTableStepCount)) {
              if (trajRes?.isCloudTrajectory || !conv.inSummaries) {
                conv.rawStepCount = trajRes.rawTableStepCount;
              }
            }

            const tailSubagentRefs = extractSubagentRefsFromSteps(rawSteps);
            let subagentRefs;
            if (usedIncrementalSqlite && Array.isArray(prevCursorForInc?.prefixSubagentRefs)) {
              subagentRefs = prevCursorForInc.prefixSubagentRefs.slice();
              const seenIncRefs = new Set(subagentRefs.map((r) => r.cascadeId));
              for (const r of tailSubagentRefs) {
                if (r?.cascadeId && !seenIncRefs.has(r.cascadeId)) {
                  seenIncRefs.add(r.cascadeId);
                  subagentRefs.push(r);
                }
              }
            } else {
              subagentRefs = tailSubagentRefs;
            }
            const rpcSwarmMeta = usedIncrementalSqlite ? (prev?.swarmMeta || null) : extractSwarmMetaFromSteps(rawSteps);
            const ownSwarmManifest =
              !isRemote && !conv.isCloud && !conv.isSubagent ? getPollSwarmManifest(cidLower) : null;
            if (ownSwarmManifest?.workerRefs?.length) {
              const seenRefCids = new Set(subagentRefs.map((r) => r.cascadeId));
              for (const wRef of ownSwarmManifest.workerRefs) {
                if (!seenRefCids.has(wRef.cascadeId)) {
                  seenRefCids.add(wRef.cascadeId);
                  subagentRefs.push(wRef);
                }
              }
            }
            const resolvedSwarmTitle = !conv.isSubagent
              ? String(ownSwarmManifest?.title || rpcSwarmMeta?.title || '').trim()
              : '';
            if (!nonShortTitle(conv.title) && resolvedSwarmTitle) {
              conv.title = resolvedSwarmTitle;
            }
            conv.subagentRefs = subagentRefs;

            const lastStepMs = nextLast?.createdAtMs || 0;
            const lastCloudRawMs = conv.isCloud ? getCloudRawStepsLatestTimestampMs(rawSteps) : 0;
            const resolvedLastModMs = Math.max(conv.lastModifiedMs || 0, lastStepMs, lastCloudRawMs);
            conv.lastModifiedMs = resolvedLastModMs;
            conv.stepCount = steps.length;

            const hasAuthRemoteBgTasks = isRemote && remoteBackgroundTasksByCid instanceof Map;
            const authRemoteBgTasks = hasAuthRemoteBgTasks
              ? remoteBackgroundTasksByCid.get(cidLower) || []
              : null;
            const effectiveBgTasksForLive = hasAuthRemoteBgTasks
              ? authRemoteBgTasks
              : conv.activeBackgroundTasks;
            const liveRawStepsBase = hasAuthRemoteBgTasks
              ? stripUnconfirmedBgTaskStepsForLiveActivity(rawSteps)
              : rawSteps;
            const liveStepsForActivity = mergeLiveStepsWithActiveBackgroundTasks(
              liveRawStepsBase,
              effectiveBgTasksForLive
            );
            let detectedBgTasks =
              hasAuthRemoteBgTasks && (authRemoteBgTasks.length > 0 || trajRes?.usedProdUiSteps)
                ? authRemoteBgTasks.map((step) => ({ step }))
                : extractActiveBackgroundTasks(liveStepsForActivity);
            if (hasAuthRemoteBgTasks) {
              conv.activeBackgroundTasks = authRemoteBgTasks;
            }
            if (!isRunning && !conv.killed && detectedBgTasks.length > 0) {
              conv.status = 'CASCADE_RUN_STATUS_RUNNING';
              conv.isBackgroundTaskOnly = true;
              conv.activeBackgroundTasks = detectedBgTasks.map((t) => t.step);
            }
            applyFirstPassSideQuestionRunningState(conv, cidLower, rawSteps, resolvedLastModMs, isRemote);
            const hasActiveBgTasks =
              detectedBgTasks.length > 0 ||
              (Array.isArray(conv.activeBackgroundTasks) && conv.activeBackgroundTasks.length > 0);
            const isParkedSwarm = !hasActiveBgTasks && isParkedOnSwarmWait(rawSteps);
            if (!isRemote && conv.isCloud && !conv.inSummaries && !conv.dbPath) {
              const inferredCloudRunning = inferCloudUnsummarizedRunningState(rawSteps, {
                parentRunning: Boolean(conv.parentIsRunning),
                isKilled: Boolean(conv.killed),
                isParkedSwarm,
                hasActiveBgTasks,
                prevWasRunning: Boolean(prev?.wasRunning),
              });
              conv.status = inferredCloudRunning ? 'CASCADE_RUN_STATUS_RUNNING' : 'IDLE';
            }
            const effectiveIsRunning =
              conv.status === 'CASCADE_RUN_STATUS_RUNNING' && !isParkedSwarm;
            if (!effectiveIsRunning && conv.status === 'CASCADE_RUN_STATUS_RUNNING') {
              conv.status = 'IDLE';
            }

            const prevStoredTaskSteps =
              prevCursorForInc?.lastTaskSteps ||
              activeLiveActivityMemo.get(cidLower)?.taskSteps ||
              null;
            const fallbackTaskSteps = resolveTurnTaskStepsFromRaw(rawSteps, prevStoredTaskSteps);
            const liveAct = resolveBestLiveActivity(
              conv.cascadeId,
              liveStepsForActivity,
              effectiveIsRunning,
              resolvedLastModMs || conv.createdTimeMs || 0,
              {
                isRemote: isRemote || Boolean(conv.isCloud),
                brainDirsByCascadeId,
                liveActivityMemoMap: activeLiveActivityMemo,
                fallbackTaskSteps,
              }
            );
            if (liveAct && liveAct.actionKey !== 'swarm_wait') {
              conv.liveActivity = liveAct;
              activeLiveActivityMemo.set(cidLower, liveAct);
            } else {
              if (liveAct?.actionKey === 'swarm_wait') {
                conv.status = 'IDLE';
              }
              conv.liveActivity = null;
              activeLiveActivityMemo.delete(cidLower);
            }
            const finalSig = buildConvSig(conv);
            if (preRawCountInputSig) {
              recordSqliteReconciledInputSig(cidLower, conv.dbPath, preRawCountInputSig, finalSig);
            }

            const entryAccountName = prev?.accountName || currentAccountName || '';
            const contextPreserved = preserveCachedContextTelemetry(steps, prev);
            const stepsWithOwners = attachStepAccountOwners(
              contextPreserved.steps,
              prev,
              currentAccountName,
              entryAccountName,
              conv.appSource === 'cli' ? '' : activeBillingChannel
            );
            const mergedSteps = mergeRetainedRevertedSteps(stepsWithOwners, prev);
            const countBillableSteps = (list) =>
              Array.isArray(list)
                ? list.reduce((sum, st) => sum + (st && !st.isFailedAttemptStep ? 1 : 0), 0)
                : 0;
            const preservedRawStepCount = conv.rawStepCount ?? steps.length;
            conv.rawStepCount = preservedRawStepCount;
            conv.stepCount = countBillableSteps(mergedSteps);
            const cacheEntry = {
              signature: finalSig,
              accountName: entryAccountName,
              title: conv.title,
              lastModifiedMs: resolvedLastModMs,
              diskMtimeMs:
                conv.diskMtimeMs ?? readConversationMtime(diskConvMap.get(cidLower)),
              rawStepCount: preservedRawStepCount,
              wasRunning: conv.status === 'CASCADE_RUN_STATUS_RUNNING',
              contextLimitTelemetry: true,
              speedClearedTelemetry: true,
              turnRailTelemetry: true,
              wakeupTurnTelemetry: true,
              contextGroupsTelemetry: 3,
              anomalyTelemetry: 2,
              imageGenTelemetry: 1,
              contextDetailsTelemetry: 1,
              steps: mergedSteps,
              ...(contextPreserved.lastKnownStaticContext
                ? { lastKnownStaticContext: contextPreserved.lastKnownStaticContext }
                : {}),
              subagentRefs,
            };
            if (rpcSwarmMeta) cacheEntry.swarmMeta = rpcSwarmMeta;
            if (isParkedSwarm) cacheEntry.parkedOnSwarmWait = true;
            if (conv.diskFileSig) cacheEntry.diskFileSig = conv.diskFileSig;
            if (conv.workspaceUri) cacheEntry.workspaceUri = conv.workspaceUri;
            if (conv.appSource && conv.appSource !== 'standalone') {
              cacheEntry.appSource = conv.appSource;
            }
            if (conv.isCloud) {
              cacheEntry.isCloud = true;
            }
            if (conv.killed) {
              cacheEntry.killed = true;
            }
            if (conv.isSideQuestion) {
              cacheEntry.isSideQuestion = true;
            }
            if (conv.isSubagent) {
              cacheEntry.parentConversationId = conv.parentConversationId;
              cacheEntry.rootConversationId = conv.rootConversationId;
              if (conv.subagentSpec) cacheEntry.subagentSpec = conv.subagentSpec;
              if (conv.agentScriptName) cacheEntry.agentScriptName = conv.agentScriptName;
              if (conv.createdTimeMs) cacheEntry.createdTimeMs = conv.createdTimeMs;
              if (Number.isFinite(conv.spawnOrder)) cacheEntry.spawnOrder = conv.spawnOrder;
            }

            const metaChanged =
              !Array.isArray(prev?.subagentRefs) ||
              JSON.stringify(prev?.subagentRefs) !== JSON.stringify(subagentRefs) ||
              !isDeepStrictEqual(prev?.swarmMeta || null, cacheEntry.swarmMeta || null) ||
              !isDeepStrictEqual(
                prev?.lastKnownStaticContext || null,
                cacheEntry.lastKnownStaticContext || null
              ) ||
              Boolean(prev?.parkedOnSwarmWait) !== Boolean(cacheEntry.parkedOnSwarmWait) ||
              (prev?.parentConversationId || '') !== (cacheEntry.parentConversationId || '') ||
              (prev?.rootConversationId || '') !== (cacheEntry.rootConversationId || '') ||
              Boolean(prev?.parentCascadeId) ||
              Boolean(prev?.isSubagent) ||
              Boolean(prev?.isCloud) !== Boolean(cacheEntry.isCloud) ||
              Boolean(prev?.killed) !== Boolean(cacheEntry.killed) ||
              (prev?.appSource || '') !== (cacheEntry.appSource || '') ||
              Boolean(prev?.isSideQuestion) !== Boolean(cacheEntry.isSideQuestion);
            const stepsContentChanged =
              !prev || !isDeepStrictEqual(prev.steps, mergedSteps);
            const stepsChanged =
              stepsContentChanged ||
              Boolean(prev.offlineTranscriptFallback) ||
              prev.signature !== finalSig ||
              Boolean(prev.wasRunning) !== Boolean(cacheEntry.wasRunning) ||
              !prev.contextLimitTelemetry ||
              !prev.speedClearedTelemetry ||
              !prev.turnRailTelemetry ||
              Number(prev.contextGroupsTelemetry || 0) < 3 ||
              Number(prev.anomalyTelemetry || 0) < 2 ||
              !prev.imageGenTelemetry ||
              Number(prev.contextDetailsTelemetry || 0) < 1 ||
              metaChanged;

            if (!stepsContentChanged) cacheEntry.steps = prev.steps;
            const useRemoteCursor = isRemote || Boolean(conv.isCloud);
            const effectiveRemoteCursorKey = remoteCursorKey || (conv.isCloud ? `cloud::${cidLower}` : '');
            let nextRemoteCursor = null;
            if (useRemoteCursor) {
              nextRemoteCursor = buildRemoteIncrementalCursor({
                trajRes,
                rawSteps,
                rawStepsUnfilteredLen: rawStepsUnfiltered.length,
                generatorMeta,
                extractedSteps: steps,
                mergedSteps: cacheEntry.steps,
                rpcSwarmMeta,
                prevCursor: usedIncrementalRemote ? prevCursorForInc : null,
              });
              const nextRemoteIncMeta = serializeRemoteIncMeta(nextRemoteCursor);
              if (nextRemoteIncMeta) {
                cacheEntry.remoteIncMeta = nextRemoteIncMeta;
              }
            }
            const remoteIncMetaChanged =
              useRemoteCursor &&
              Boolean(cacheEntry.remoteIncMeta) &&
              (!prev?.remoteIncMeta ||
                prev.remoteIncMeta.stableGenMetaOffset !== cacheEntry.remoteIncMeta.stableGenMetaOffset ||
                prev.remoteIncMeta.stableRawStepOffset !== cacheEntry.remoteIncMeta.stableRawStepOffset);
            const isNoopEntryUpdate = () => {
              if (!prev || prev._coldSteps || stepsContentChanged || stepsChanged || remoteIncMetaChanged) {
                return false;
              }
              if (getEntry(conv.cascadeId) !== prev) return false;
              const prevKeys = Object.keys(prev);
              const nextKeys = Object.keys(cacheEntry);
              if (prevKeys.length !== nextKeys.length) return false;
              for (let kIdx = 0; kIdx < nextKeys.length; kIdx += 1) {
                const k = nextKeys[kIdx];
                if (k === 'steps') continue;
                if (!Object.prototype.hasOwnProperty.call(prev, k)) return false;
                const pv = prev[k];
                const nv = cacheEntry[k];
                if (pv === nv) continue;
                if (!isDeepStrictEqual(pv, nv)) return false;
              }
              return true;
            };
            const noop = isNoopEntryUpdate();
            if (!noop) setEntry(conv.cascadeId, cacheEntry);
            if (isRemote) clearRemoteEphemeralPreview(endpoint, conv.cascadeId);
            if (!isRemote && loadedViaSqlite) {
              const nextCursor = buildSqliteIncrementalCursor({
                trajRes,
                rawSteps,
                generatorMeta,
                extractedSteps: steps,
                mergedSteps: noop ? prev.steps : cacheEntry.steps,
                subagentRefs,
                rpcSwarmMeta,
                prevCursor: usedIncrementalSqlite ? prevCursorForInc : null,
              });
              setSqliteIncrementalCursor(cidLower, nextCursor, cacheStore, activeWriteState.background);
            } else if (useRemoteCursor && effectiveRemoteCursorKey) {
              setRemoteIncrementalCursor(effectiveRemoteCursorKey, nextRemoteCursor);
            } else {
              sqliteIncrementalCursorMap.delete(cidLower);
            }
            if (stepsChanged || remoteIncMetaChanged) {
              activeWriteState.cacheDirty = true;
            }
          } catch (err) {
            let offlineRecovered = false;
            const cidLower = conv.cascadeId.toLowerCase();
            const diskFiles = isRemote || conv.isCloud ? [] : diskConvMap.get(cidLower) || [];
            if (!isRemote && !conv.isCloud && (!prev || prev.offlineTranscriptFallback)) {
              if (!lazyExternalByLower) {
                lazyExternalByLower = new Map();
                const liveCoverageMap = new Map();
                for (const [rawId, cachedItem] of cacheStore.listCachedTrajectoryEntries()) {
                  const lid = String(rawId || '').toLowerCase();
                  if (!lid || !cachedItem || typeof cachedItem !== 'object') continue;
                  const prevCov = liveCoverageMap.get(lid);
                  if (!prevCov || (cachedItem.steps?.length || 0) > (prevCov.steps?.length || 0)) {
                    liveCoverageMap.set(lid, cachedItem);
                  }
                }
                for (const ext of loadExternalDeepStatsCache({ coveredByLive: liveCoverageMap }).values()) {
                  const extCid = String(ext?.cascadeId || '').toLowerCase();
                  if (!extCid) continue;
                  const existingExt = lazyExternalByLower.get(extCid);
                  if (!existingExt || (ext.steps?.length || 0) > (existingExt.steps?.length || 0)) {
                    lazyExternalByLower.set(extCid, ext);
                  }
                }
              }
              let coveredMinSteps = -1;
              if (
                !lazyExternalByLower.has(cidLower) &&
                externalDeepStatsMemo.pruned &&
                Array.isArray(externalDeepStatsMemo.coveredPairs)
              ) {
                coveredMinSteps = findCoveredPairMinSteps(
                  externalDeepStatsMemo.coveredPairs,
                  cidLower
                );
                if (coveredMinSteps > 0 && (!prev || (prev.steps?.length || 0) < coveredMinSteps)) {
                  for (const ext of loadExternalDeepStatsCache({ targetCascadeId: cidLower }).values()) {
                    const existingExt = lazyExternalByLower.get(cidLower);
                    if (!existingExt || (ext.steps?.length || 0) > (existingExt.steps?.length || 0)) {
                      lazyExternalByLower.set(cidLower, ext);
                    }
                  }
                }
              }
              const offlineFallback = loadOfflineTranscriptConversation(
                conv,
                diskFiles,
                lazyExternalByLower,
                localSummaryByLower.get(cidLower) || null,
                { skipSqlite: sqliteProbedEmpty || sqliteNotReady, brainDirsByCascadeId, getPollSwarmManifest }
              );
              if (offlineFallback && deferDetails && prev) {
                prev = getHydratedEntry(conv.cascadeId) || prev;
              }
              if (
                offlineFallback &&
                coveredMinSteps > 0 &&
                Array.isArray(prev?.steps) &&
                prev.steps.length >= coveredMinSteps &&
                offlineFallback.steps.length < prev.steps.length
              ) {
                offlineFallback.steps = prev.steps;
                offlineFallback.lastModifiedMs = Math.max(
                  Number(offlineFallback.lastModifiedMs || 0),
                  Number(prev.lastModifiedMs || 0)
                );
              }
              if (offlineFallback) {
                offlineRecovered = true;
                conv.title = offlineFallback.title;
                conv.lastModifiedMs = offlineFallback.lastModifiedMs;
                conv.stepCount = offlineFallback.steps.reduce(
                  (sum, st) => sum + (st && !st.isFailedAttemptStep ? 1 : 0),
                  0
                );
                conv.subagentRefs = offlineFallback.subagentRefs;
                if (offlineFallback.parentConversationId) {
                  conv.parentConversationId = offlineFallback.parentConversationId;
                }
                if (offlineFallback.rootConversationId) {
                  conv.rootConversationId = offlineFallback.rootConversationId;
                }
                conv.isSubagent =
                  Boolean(conv.parentConversationId) ||
                  Boolean(conv.rootConversationId && conv.rootConversationId !== cidLower);
                const resolvedDiskMtime = conv.diskMtimeMs ?? readConversationMtime(diskFiles);
                const offlineAccountName =
                  prev?.accountName || offlineFallback.accountName || currentAccountName || '';
                const offlinePreserved = preserveCachedContextTelemetry(offlineFallback.steps, prev);
                const offlineStepsWithOwners = attachStepAccountOwners(
                  offlinePreserved.steps,
                  prev,
                  offlineFallback.accountName || currentAccountName,
                  offlineAccountName,
                  offlineFallback.appSource === 'cli' ? '' : activeBillingChannel
                );
                const offlineEntry = {
                  signature: sig,
                  accountName: offlineAccountName,
                  title: offlineFallback.title,
                  ...(offlineFallback.appSource ? { appSource: offlineFallback.appSource } : {}),
                  ...(conv.workspaceUri ? { workspaceUri: conv.workspaceUri } : {}),
                  ...(conv.diskFileSig ? { diskFileSig: conv.diskFileSig } : {}),
                  lastModifiedMs: offlineFallback.lastModifiedMs,
                  diskMtimeMs: resolvedDiskMtime,
                  rawStepCount: conv.rawStepCount ?? offlineStepsWithOwners.length,
                  wasRunning: isRunning,
                  offlineTranscriptFallback: true,
                  ...(offlineFallback.fromSqlite ? { offlineSqliteTelemetry: true } : {}),
                  contextLimitTelemetry: true,
                  speedClearedTelemetry: true,
                  turnRailTelemetry: true,
                  wakeupTurnTelemetry: true,
                  contextGroupsTelemetry: 3,
                  anomalyTelemetry: 2,
                  steps: offlineStepsWithOwners,
                  ...(offlinePreserved.lastKnownStaticContext
                    ? { lastKnownStaticContext: offlinePreserved.lastKnownStaticContext }
                    : {}),
                  subagentRefs: offlineFallback.subagentRefs,
                };
                if (conv.isSubagent) {
                  offlineEntry.parentConversationId = conv.parentConversationId;
                  offlineEntry.rootConversationId = conv.rootConversationId;
                  if (conv.subagentSpec) offlineEntry.subagentSpec = conv.subagentSpec;
                  if (conv.agentScriptName) offlineEntry.agentScriptName = conv.agentScriptName;
                  if (conv.createdTimeMs) offlineEntry.createdTimeMs = conv.createdTimeMs;
                  if (Number.isFinite(conv.spawnOrder)) offlineEntry.spawnOrder = conv.spawnOrder;
                }
                const changed =
                  !prev ||
                  prev.signature !== sig ||
                  prev.title !== offlineEntry.title ||
                  Boolean(prev.wasRunning) !== isRunning ||
                  Boolean(prev.offlineSqliteTelemetry) !== Boolean(offlineEntry.offlineSqliteTelemetry) ||
                  JSON.stringify(prev.subagentRefs || []) !== JSON.stringify(offlineEntry.subagentRefs || []) ||
                  (prev.parentConversationId || '') !== (offlineEntry.parentConversationId || '') ||
                  (prev.rootConversationId || '') !== (offlineEntry.rootConversationId || '') ||
                  Boolean(prev.parentCascadeId) ||
                  Boolean(prev.isSubagent) ||
                  Number(prev.anomalyTelemetry || 0) < 2 ||
                  !isDeepStrictEqual(prev.steps, offlineEntry.steps);
                if (!changed) offlineEntry.steps = prev.steps;
                setEntry(conv.cascadeId, offlineEntry);
                if (changed) {
                  activeWriteState.cacheDirty = true;
                }
              }
            }
            if (
              !offlineRecovered &&
              !prev &&
              !isRemote &&
              (sqliteProbedEmpty || (!sqliteNotReady && hasLocalPbFile(diskFiles)))
            ) {
              // 本地 .db 为空壳或会话仅落盘加密 .pb、且连 transcript.jsonl 与 RPC 均无法恢复步骤时，避免顶栏继续虚标原始 step_count
              conv.stepCount = 0;
            }
            if (
              !offlineRecovered &&
              !(
                (!conv.inSummaries || summariesFromLocalDb || conv.appSource === 'cli') &&
                /(?:\(404\)|\bnot_found\b|Language Server address unavailable)/i.test(
                  String(err?.message || '')
                )
              )
            ) {
              console.error(`Failed loading trajectory ${conv.cascadeId}: ${err.message}`);
            }
            const errText = String(err?.message || '');
            const isNotFoundErr = /(?:\(404\)|\bnot_found\b)/i.test(errText);
            const isTimeoutErr = isRpcTimeoutError(err);
            const isIncompleteRemoteTraj = isRemote && /Incomplete trajectory/i.test(errText);
            const isOversizedRemoteErr = isRemote && err?.code === 'ERR_REMOTE_RESPONSE_TOO_LARGE';
            if (isRemote && (isTimeoutErr || isIncompleteRemoteTraj || isOversizedRemoteErr)) {
              if (isTimeoutErr || isIncompleteRemoteTraj) {
                activeBudget.remoteConsecutiveTimeouts += 1;
                if (endpoint) {
                  endpoint.remoteConsecutiveTimeouts = Math.max(
                    Number(endpoint.remoteConsecutiveTimeouts || 0) + 1,
                    activeBudget.remoteConsecutiveTimeouts
                  );
                }
              }
              recordRemoteTimeoutBackoff(endpoint, conv.cascadeId);
            }
            if (!(isRunning && (hasTailStepInfo || offlineRecovered))) {
              const cooldownMs = isNotFoundErr
                ? NOT_FOUND_RPC_COOLDOWN_MS
                : isRemote
                  ? isRunning || isReq
                    ? REMOTE_ACTIVE_FAILED_RPC_COOLDOWN_MS
                    : REMOTE_FAILED_RPC_COOLDOWN_MS
                  : isRunning || isReq
                    ? ACTIVE_FAILED_RPC_COOLDOWN_MS
                    : FAILED_RPC_COOLDOWN_MS;
              activeCooldownMap.set(cooldownKey, { failedAt: Date.now(), cooldownMs });
            }
            let parkedOnErr = false;
            if (isRunning && !offlineRecovered) {
              const parked = partialTailSteps.length > 0
                ? isParkedOnSwarmWait(partialTailSteps)
                : isRemote || conv.isCloud ? null : readTranscriptParkedState(conv.cascadeId, brainDirsByCascadeId);
              parkedOnErr = parked ?? (Boolean(prev?.parkedOnSwarmWait) && prev.signature === sig);
            }
            if (!isRunning || parkedOnErr) {
              if (isRunning) {
                conv.status = 'IDLE';
                conv.liveActivity = null;
              }
              activeLiveActivityMemo.delete(conv.cascadeId.toLowerCase());
            } else {
              const fallbackLive = resolveBestLiveActivity(
                conv.cascadeId,
                partialTailSteps,
                true,
                conv.lastModifiedMs || conv.createdTimeMs || 0,
                { isRemote, liveActivityMemoMap: activeLiveActivityMemo, brainDirsByCascadeId }
              );
              conv.liveActivity = fallbackLive;
              if (fallbackLive) {
                activeLiveActivityMemo.set(conv.cascadeId.toLowerCase(), fallbackLive);
              }
            }
            if (
              !offlineRecovered &&
              prev &&
              getEntry(conv.cascadeId) === prev &&
              String(prev.signature || '').startsWith(`${CACHE_SCHEMA_VERSION}:`) &&
              !Array.isArray(prev.subagentRefs)
            ) {
              setEntry(conv.cascadeId, { ...prev, subagentRefs: [] });
              activeWriteState.cacheDirty = true;
            }
          }
        })
      );
      if (
        !isRemote &&
        activeWriteState.cacheDirty &&
        cacheStore.isSqliteBacked &&
        typeof cacheStore.getDirtySessionCount === 'function' &&
        cacheStore.getDirtySessionCount() >= LS_SCAN_CHUNK_FLUSH_SIZE &&
        !shouldAbort?.() &&
        !isStaleLocalGeneration()
      ) {
        if (cacheStore.flushTrajectoryCacheNow()) {
          activeWriteState.cacheDirty = false;
        }
        await sliceYielder.forceYield();
      }
    }
  }

  return fetchTrajectoryBatch;
}
