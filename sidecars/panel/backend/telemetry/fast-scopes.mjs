/** @fileoverview 已完成遥测快照和 conversation/consumption/presets 快路径。 */

import { LOCAL_ENDPOINT_ID } from '../../shared/window-bridge-protocol.mjs';
import {
  aggregateConsumptionPresetBundle,
  aggregateSelectedWindowUsage,
  aggregateSessionUsageForFamily,
} from '../usage/selected.mjs';
import {
  appendSafetyModelsToBreakdown,
  attachSafetyReviewsToActiveConversation,
  buildActivePoolAndWeeklyQuotas,
  enrichTopConversationTitles,
  enrichTopWorkspaces,
  resolveActivePoolKeyFromStep,
} from './views.mjs';
import { buildActiveConversationAssembly } from './agents.mjs';
import { computeRuntimeCodeVersion } from '../core/runtime-version.mjs';
import { findTrajectoryCacheEntry } from './steps.mjs';
import { getEndpointCacheStore } from '../upstream/endpoints.mjs';
import { getPricingPhaseEpoch, pricingCatalogRevision } from '../pricing/catalog.mjs';
import { loadSettings } from '../settings/store.mjs';
import { lsRuntimeEndpoint } from '../core/environment.mjs';
import { summarizeSafetyMonitorForRange } from '../safety/log-format.mjs';

const MAX_TELEMETRY_SNAPSHOT_ENDPOINTS = 8;
const lastCompletedTelemetrySnapshotsByEndpoint = new Map();

export const LITE_NOOP_CACHE_STORE = Object.freeze({
  getCachedTrajectory: () => null,
  getCachedTrajectoryEntryByLower: () => null,
  getHydratedTrajectory: () => null,
  getHydratedTrajectoryEntryByLower: () => null,
  listCachedTrajectoryEntries: () => [],
  hasPendingTrajectoryCacheSave: () => false,
  ensureHotSessionCapacity: () => {},
  setCachedTrajectory: () => {},
  removeCachedTrajectory: () => {},
  persistTrajectoryCacheIfNeeded: () => {},
});

/**
 * 极简配额+并发模式：仅基于 `conversation_summaries.db` 摘要快照构建根会话与活跃子代理视图，
 * 零 `.db` 轨迹解析、零 `GetCascadeTrajectory` RPC、零 `trajectory_store.sqlite` 读写。
 */
export function buildLiteSummarySessions({
  localSummaries = null,
  allTrajRes = null,
  requestedConvId = '',
} = {}) {
  const rawList = [];
  const byLower = new Map();
  const STALE_RUNNING_MS = 10 * 60_000;
  const nowMs = Date.now();

  if (localSummaries?.available && localSummaries.byId instanceof Map) {
    for (const [cidLower, row] of localSummaries.byId.entries()) {
      if (!cidLower || !row) continue;
      const isKilled = Boolean(row.killed);
      const isRunning =
        !isKilled &&
        row.status === 'CASCADE_RUN_STATUS_RUNNING' &&
        (Number(row.lastModifiedMs || 0) <= 0 || nowMs - Number(row.lastModifiedMs || 0) <= STALE_RUNNING_MS);
      const isSideQuestion = Boolean(row.isSideQuestion);
      const parentId = String(
        row.parentConversationId || (isSideQuestion ? row.forkParentConversationId : '') || ''
      )
        .trim()
        .toLowerCase();
      const rootId = String(row.rootConversationId || '').trim().toLowerCase();
      const rec = {
        cascadeId: cidLower,
        title: String(row.title || '').trim() || (isSideQuestion ? '旁路提问' : cidLower.slice(0, 8)),
        stepCount: Number(row.stepCount || 0),
        rawStepCount: Number(row.stepCount || 0),
        status: isRunning ? 'CASCADE_RUN_STATUS_RUNNING' : 'IDLE',
        killed: isKilled,
        lastModifiedTime: row.lastModifiedTime || '',
        lastModifiedMs: Number(row.lastModifiedMs || 0),
        createdTimeMs: 0,
        workspaceUri: row.workspaceUri || '',
        isSubagent: Boolean(isSideQuestion || parentId || (rootId && rootId !== cidLower)),
        isSideQuestion,
        isSwarmWorker: Boolean(!isSideQuestion && parentId && row.agentName && !row.subagentSpec?.typeName),
        parentConversationId: parentId,
        rootConversationId: (rootId && rootId !== cidLower ? rootId : '') || parentId,
        subagentSpec: row.subagentSpec || (row.agentName ? { role: row.agentName } : null),
        agentScriptName: row.agentName || '',
        subagents: [],
      };
      byLower.set(cidLower, rec);
      rawList.push(rec);
    }
  } else if (allTrajRes?.trajectorySummaries && typeof allTrajRes.trajectorySummaries === 'object') {
    for (const [cid, item] of Object.entries(allTrajRes.trajectorySummaries)) {
      const cidLower = String(cid || '').trim().toLowerCase();
      if (!cidLower || !item) continue;
      const meta = item.trajectoryMetadata || item.metadata || {};
      const parentId = String(meta.parentConversationId || '').trim().toLowerCase();
      const rootId = String(meta.rootConversationId || '').trim().toLowerCase();
      const isKilled = Boolean(item.killed);
      const isRunning = !isKilled && item.status === 'CASCADE_RUN_STATUS_RUNNING';
      const rec = {
        cascadeId: cidLower,
        title: String(item.annotations?.title || item.summary || '').trim() || cidLower.slice(0, 8),
        stepCount: Number(item.stepCount || 0),
        rawStepCount: Number(item.stepCount || 0),
        status: isRunning ? 'CASCADE_RUN_STATUS_RUNNING' : 'IDLE',
        killed: isKilled,
        lastModifiedTime: item.lastModifiedTime || '',
        lastModifiedMs: Date.parse(item.lastModifiedTime || '') || 0,
        createdTimeMs: 0,
        workspaceUri: '',
        isSubagent: Boolean(parentId || (rootId && rootId !== cidLower)),
        isSideQuestion: false,
        isSwarmWorker: false,
        parentConversationId: parentId,
        rootConversationId: (rootId && rootId !== cidLower ? rootId : '') || parentId,
        subagentSpec: meta.subagentSpec || null,
        agentScriptName: meta.agentScript?.name || '',
        subagents: [],
      };
      byLower.set(cidLower, rec);
      rawList.push(rec);
    }
  }

  const resolveTopRoot = (rec) => {
    let cur = rec.rootConversationId || rec.parentConversationId || '';
    const seen = new Set([rec.cascadeId]);
    for (let hop = 0; hop < 8 && cur; hop++) {
      if (seen.has(cur)) break;
      seen.add(cur);
      const parent = byLower.get(cur);
      const next = parent ? parent.rootConversationId || parent.parentConversationId || '' : '';
      if (!next || next === cur) return cur;
      cur = next;
    }
    return cur;
  };

  const roots = [];
  const rootMap = new Map();
  for (const rec of rawList) {
    if (!rec.isSubagent) {
      rootMap.set(rec.cascadeId, rec);
      roots.push(rec);
    }
  }
  for (const rec of rawList) {
    if (!rec.isSubagent || rec.killed || rec.status !== 'CASCADE_RUN_STATUS_RUNNING') continue;
    const topId = resolveTopRoot(rec);
    const parentRoot = topId ? rootMap.get(topId) : null;
    if (parentRoot) {
      rec.rootConversationId = topId;
      parentRoot.subagents.push(rec);
    } else {
      roots.push(rec);
    }
  }

  for (const root of roots) {
    let maxMs = root.lastModifiedMs || 0;
    let totalSteps = root.stepCount || 0;
    let swarmCount = 0;
    for (const sub of root.subagents) {
      if ((sub.lastModifiedMs || 0) > maxMs) maxMs = sub.lastModifiedMs;
      totalSteps += sub.stepCount || 0;
      if (sub.isSwarmWorker) swarmCount += 1;
    }
    root.groupLastModifiedMs = maxMs;
    root.totalStepCount = totalSteps;
    root.subagentCount = root.subagents.length;
    root.swarmCount = swarmCount;
  }
  roots.sort((a, b) => (b.groupLastModifiedMs || 0) - (a.groupLastModifiedMs || 0));

  const reqLower = String(requestedConvId || '').trim().toLowerCase();
  const activeConvSummary = reqLower
    ? rootMap.get(reqLower) ||
      roots.find((r) => r.subagents.some((s) => s.cascadeId === reqLower)) ||
      roots[0] ||
      null
    : roots[0] || null;
  return {
    conversations: roots,
    activeConvSummary,
    activeCascadeId: activeConvSummary?.cascadeId || null,
    deferredCascadeIds: null,
  };
}

export function selectConversationsForListView(conversations, liteMode) {
  if (!liteMode) return conversations;
  return conversations.filter(
    (c, i) =>
      i < 40 ||
      c.status === 'CASCADE_RUN_STATUS_RUNNING' ||
      (Array.isArray(c.subagents) && c.subagents.some((s) => s.status === 'CASCADE_RUN_STATUS_RUNNING'))
  );
}

function resolveValidFastSnapshot(endpoint = null) {
  const isRemote = Boolean(endpoint?.isRemote);
  const endpointId = isRemote ? String(endpoint.id || 'remote') : LOCAL_ENDPOINT_ID;
  const snap = lastCompletedTelemetrySnapshotsByEndpoint.get(endpointId);
  if (!snap || !snap.basePayload || !snap.aggContext) return null;
  const expectedSig = isRemote
    ? `${Number(endpoint?.instanceId || 0)}|${String(endpoint?.baseUrl || '')}|${String(endpoint?.csrfToken || '')}`
    : String(lsRuntimeEndpoint.addr || '');
  if (snap.endpointSig !== expectedSig) return null;
  if (
    snap.catalogRevision !== pricingCatalogRevision ||
    snap.phaseEpoch !== getPricingPhaseEpoch()
  ) {
    return null;
  }
  const latestSettings = loadSettings();
  if (
    latestSettings.weeklyLimitMode !== snap.weeklyLimitMode ||
    latestSettings.weeklyTokenBudget !== snap.weeklyTokenBudget ||
    latestSettings.weeklyCostBudget !== snap.weeklyCostBudget ||
    (latestSettings.quotaConcurrencyOnly === true) !== Boolean(snap.liteMode)
  ) {
    return null;
  }
  return snap;
}

function entryNeedsLazyTelemetryUpgrade(entry) {
  if (!entry || entry.archived || !Array.isArray(entry.steps)) {
    return false;
  }
  if (entry.steps.length === 0) {
    return Number(entry.rawStepCount) > 0 && Number(entry.anomalyTelemetry || 0) < 2;
  }
  const grpVer = Number(entry.contextGroupsTelemetry || 0);
  const needsUndoCtxUpgrade =
    grpVer < 2 || (grpVer === 2 && !entry.steps.some((st) => Boolean(st?.contextBreakdown)));
  let needsContextDetailsUpgrade = false;
  if (!entry.offlineTranscriptFallback && Number(entry.contextDetailsTelemetry || 0) < 1) {
    for (let i = entry.steps.length - 1; i >= 0; i--) {
      const cb = entry.steps[i]?.contextBreakdown;
      if (!cb || typeof cb !== 'object') continue;
      if (!cb.details) {
        const staticSum =
          Number(cb.systemToolsTokens || 0) +
          Number(cb.mcpToolsTokens || 0) +
          Number(cb.skillsTokens || 0) +
          Number(cb.systemPromptTokens || 0) +
          Number(cb.userRulesTokens || 0);
        needsContextDetailsUpgrade = staticSum > 0;
      }
      break;
    }
  }
  return (
    !entry.turnRailTelemetry ||
    Number(entry.anomalyTelemetry || 0) < 2 ||
    needsUndoCtxUpgrade ||
    needsContextDetailsUpgrade
  );
}

export function tryBuildFastConversationPayload(requestedConvId, filterOpts = {}) {
  const endpoint = filterOpts?.endpoint && filterOpts.endpoint.isRemote ? filterOpts.endpoint : null;
  const endpointId = endpoint ? String(endpoint.id || 'remote') : LOCAL_ENDPOINT_ID;
  const snap = resolveValidFastSnapshot(endpoint);
  if (!snap || snap.liteMode || !Array.isArray(snap.sessions?.conversations)) return null;
  const cacheStore = getEndpointCacheStore(endpoint);

  const convList = snap.sessions.conversations;
  const reqLower = String(requestedConvId || '').trim().toLowerCase();
  const activeConvSummary = reqLower
    ? convList.find((c) => String(c?.cascadeId || '').toLowerCase() === reqLower) ||
      convList.find((c) =>
        (c?.subagents || []).some((s) => String(s?.cascadeId || '').toLowerCase() === reqLower)
      ) ||
      null
    : convList[0] || null;
  if (!activeConvSummary?.cascadeId) return null;

  const activeCascadeId = activeConvSummary.cascadeId;
  if (
    snap.deferredCascadeIds instanceof Set &&
    (snap.deferredCascadeIds.has(String(activeCascadeId).toLowerCase()) ||
      (reqLower && snap.deferredCascadeIds.has(reqLower)))
  ) {
    return null;
  }
  const activeEntry = findTrajectoryCacheEntry(activeCascadeId, cacheStore, { hydrate: true });
  if (!activeEntry) return null;

  const subagentSummaries = Array.isArray(activeConvSummary.subagents)
    ? activeConvSummary.subagents
    : [];
  let needsBackgroundSync =
    activeConvSummary.status === 'CASCADE_RUN_STATUS_RUNNING' ||
    entryNeedsLazyTelemetryUpgrade(activeEntry);
  if (!needsBackgroundSync) {
    for (const subSum of subagentSummaries) {
      if (subSum?.status === 'CASCADE_RUN_STATUS_RUNNING') {
        needsBackgroundSync = true;
        break;
      }
      const subEntry = findTrajectoryCacheEntry(subSum?.cascadeId, cacheStore, { hydrate: true });
      if (!subEntry || entryNeedsLazyTelemetryUpgrade(subEntry)) {
        needsBackgroundSync = true;
        break;
      }
    }
  }

  const settings = loadSettings();
  const {
    activeConversation: assembledFastConversation,
    activeFamilyCascadeIds,
    latestFamilyStep,
  } = buildActiveConversationAssembly({
    activeCascadeId,
    activeConvSummary,
    activeEntry,
    resolveStepModel: snap.aggContext.resolveStepModel,
    knownUpstreamByModelKey: snap.knownUpstreamByModelKey,
    modelInputs: snap.aggContext.modelInputs,
    accountScope: snap.aggContext.currentAccountName,
    endpointId,
    cacheStore,
  });
  const activeConversation = attachSafetyReviewsToActiveConversation(assembledFastConversation, {
    enabled: settings.showStepSafetyReview === true,
    isRemote: Boolean(snap.basePayload?.endpoint?.isRemote),
    safetyMonitorSnapshot: snap.safetyMonitorSnapshot,
    activeFamilyCascadeIds,
    conversations: snap.sessions?.conversations,
    cacheStore,
  });

  const { activePoolKey, activeLive5h, activeLiveWeekly } = resolveActivePoolKeyFromStep(
    latestFamilyStep,
    snap.quotaContext.quotaPoolsMap
  );
  const { activePoolQuota, weeklyQuota } = buildActivePoolAndWeeklyQuotas({
    activePoolKey,
    activeLive5h,
    activeLiveWeekly,
    quotaPoolsMap: snap.quotaContext.quotaPoolsMap,
    isCustomWeeklyMode: snap.quotaContext.isCustomWeeklyMode,
    settings,
    weekBucket: snap.quotaContext.weekBucket,
    quotaWeekBucket: snap.quotaContext.quotaWeekBucket,
    poolsWeeklySummary: snap.quotaContext.poolsWeeklySummary,
  });

  const sessionUsage = aggregateSessionUsageForFamily({
    filterOpts,
    cycleAnchors: snap.aggContext.cycleAnchors,
    isCustomWeeklyMode: snap.aggContext.isCustomWeeklyMode,
    currentAccountName: snap.aggContext.currentAccountName,
    activeCascadeId,
    activeFamilyCascadeIds,
    resolveStepModel: snap.aggContext.resolveStepModel,
    quotaPoolsMap: snap.quotaContext.quotaPoolsMap,
    modelInputs: snap.aggContext.modelInputs,
    endpoint,
  });

  return {
    scope: 'conversation',
    timestamp: new Date().toISOString(),
    endpoint: snap.basePayload.endpoint,
    uiBundleVersion: snap.basePayload.uiBundleVersion || computeRuntimeCodeVersion(),
    account: snap.basePayload.account,
    activeCascadeId,
    activeConversation,
    quotas: {
      activePool: activePoolQuota,
      weekly: weeklyQuota,
      weeklyCapacityEstimate: snap.basePayload.quotas?.weeklyCapacityEstimate || null,
      ...(snap.basePayload.quotas?.externalChannels?.length > 0
        ? { externalChannels: snap.basePayload.quotas.externalChannels }
        : {}),
    },
    consumption: {
      session: sessionUsage.finalizedSelectedSession,
      sessionPresets: sessionUsage.sessionPresets,
    },
    needsBackgroundSync,
  };
}

export function tryBuildFastConsumptionPayload(filterOpts = {}) {
  const endpoint = filterOpts?.endpoint && filterOpts.endpoint.isRemote ? filterOpts.endpoint : null;
  const snap = resolveValidFastSnapshot(endpoint);
  if (!snap) return null;
  const nowMs = Date.now();
  const agg = aggregateSelectedWindowUsage({
    filterOpts,
    ...snap.aggContext,
    endpoint,
  });
  const safetyRange = snap.safetyMonitorSnapshot
    ? summarizeSafetyMonitorForRange(
        snap.safetyMonitorSnapshot,
        { key: agg.selectedWindow.key, startMs: agg.trendStartMs, endMs: agg.trendEndMs },
        nowMs
      )
    : null;
  return {
    scope: 'consumption',
    timestamp: new Date(nowMs).toISOString(),
    endpoint: snap.basePayload.endpoint,
    uiBundleVersion: snap.basePayload.uiBundleVersion || computeRuntimeCodeVersion(),
    usageRevision: agg.usageRevision,
    consumption: {
      revision: agg.usageRevision,
      selectedRange: {
        key: agg.selectedWindow.key,
        ...(agg.selectedWindow.pool ? { pool: agg.selectedWindow.pool } : {}),
        ...(agg.selectedWindow.poolLabel ? { poolLabel: agg.selectedWindow.poolLabel } : {}),
        ...(agg.selectedWindow.isFallbackWeek ? { isFallbackWeek: true } : {}),
        label: agg.selectedWindow.label,
        startMs: agg.trendStartMs,
        endMs: agg.trendEndMs,
      },
      session: agg.finalizedSelectedSession,
      account: agg.finalizedSelectedAccount,
      trendSeries: agg.trendSeries,
      sourcesBreakdown: agg.sourcesBreakdown,
      topConversations: enrichTopConversationTitles(
        agg.topConversations,
        snap.sessions?.conversations
      ),
      topWorkspaces: enrichTopWorkspaces(agg.topWorkspaces, snap.sessions?.conversations),
      ...(safetyRange ? { safetyRange } : {}),
    },
    modelBreakdown: appendSafetyModelsToBreakdown(
      agg.modelBreakdown,
      safetyRange,
      agg.selectedWindow.pool
    ),
  };
}

export function tryBuildConsumptionPresetsPayload(filterOpts = {}) {
  const endpoint = filterOpts?.endpoint && filterOpts.endpoint.isRemote ? filterOpts.endpoint : null;
  const snap = resolveValidFastSnapshot(endpoint);
  if (!snap) return null;
  const nowMs = Date.now();
  const bundle = aggregateConsumptionPresetBundle({
    ...snap.aggContext,
    endpoint,
  });
  const enrichedRanges = {};
  for (const [rangeKey, entry] of Object.entries(bundle.ranges || {})) {
    const safetyRange = snap.safetyMonitorSnapshot
      ? summarizeSafetyMonitorForRange(
          snap.safetyMonitorSnapshot,
          {
            key: entry?.selectedRange?.key || rangeKey,
            startMs: entry?.selectedRange?.startMs || 0,
            endMs: entry?.selectedRange?.endMs || 0,
          },
          nowMs
        )
      : null;
    enrichedRanges[rangeKey] = {
      ...entry,
      modelBreakdown: appendSafetyModelsToBreakdown(
        entry?.modelBreakdown,
        safetyRange,
        entry?.selectedRange?.pool
      ),
      topConversations: enrichTopConversationTitles(
        entry?.topConversations,
        snap.sessions?.conversations
      ),
      topWorkspaces: enrichTopWorkspaces(entry?.topWorkspaces, snap.sessions?.conversations),
      ...(safetyRange ? { safetyRange } : {}),
    };
  }
  return {
    scope: 'consumption-presets',
    timestamp: new Date(nowMs).toISOString(),
    endpoint: snap.basePayload.endpoint,
    uiBundleVersion: snap.basePayload.uiBundleVersion || computeRuntimeCodeVersion(),
    usageRevision: bundle.usageRevision,
    ranges: enrichedRanges,
  };
}

export function deleteCompletedTelemetrySnapshot(endpointId) {
  lastCompletedTelemetrySnapshotsByEndpoint.delete(endpointId);
}

export function clearCompletedTelemetrySnapshots() {
  lastCompletedTelemetrySnapshotsByEndpoint.clear();
}

export function getCompletedTelemetrySnapshot(endpointId) {
  return lastCompletedTelemetrySnapshotsByEndpoint.get(endpointId);
}

export function prepareCompletedTelemetrySnapshot(endpointId) {
  lastCompletedTelemetrySnapshotsByEndpoint.delete(endpointId);
  if (lastCompletedTelemetrySnapshotsByEndpoint.size >= MAX_TELEMETRY_SNAPSHOT_ENDPOINTS) {
    const oldestKey = lastCompletedTelemetrySnapshotsByEndpoint.keys().next().value;
    if (oldestKey !== undefined) {
      lastCompletedTelemetrySnapshotsByEndpoint.delete(oldestKey);
    }
  }
}

export function rememberCompletedTelemetrySnapshot(endpointId, snapshot) {
  lastCompletedTelemetrySnapshotsByEndpoint.set(endpointId, snapshot);
}
