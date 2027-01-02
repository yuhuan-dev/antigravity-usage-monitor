/**
 * @fileoverview Bounded conversation and consumption caches.
 */

import { LOCAL_ENDPOINT_ID } from '../../shared/window-bridge-protocol.mjs';
import { resolveConsumptionComputeFlags } from '../../shared/settings-normalization.mjs';


const MAX_CONSUMPTION_RANGE_CACHE = 24;
const MAX_CONVERSATION_VIEW_CACHE = 12;
const MAX_CONVERSATION_VIEW_CACHE_STEPS = 10000;
const CONSUMPTION_PRESET_KEYS = ['cycle', 'today', '24h', '7d', '14d', '30d', 'all'];
const consumptionRangeCache = new Map();
const conversationViewCache = new Map();

export function normalizeConsumptionAccountCacheKey(accountFilter = 'all') {
  const raw = typeof accountFilter === 'string' ? accountFilter.trim().toLowerCase() : '';
  return raw || 'all';
}

export function makeConsumptionRangeCacheKey(
  range,
  customStartMs = 0,
  customEndMs = 0,
  cyclePool = 'all',
  accountFilter = 'all'
) {
  const key = String(range || 'all');
  let baseKey = key;
  if (key === 'custom') {
    baseKey = `custom:${Number(customStartMs || 0)}:${Number(customEndMs || 0)}`;
  } else if (key === 'cycle' && cyclePool && cyclePool !== 'all') {
    baseKey = `cycle:${String(cyclePool)}`;
  }
  const acct = normalizeConsumptionAccountCacheKey(accountFilter);
  return acct !== 'all' ? `${baseKey}|acct:${acct}` : baseKey;
}

export function selectedRangeCacheKey(range) {
  return range?.key
    ? makeConsumptionRangeCacheKey(range.key, range.startMs, range.endMs, range.pool, range.account)
    : '';
}

let consumptionCacheEpoch = 0;

export function getConsumptionCacheEpoch() {
  return consumptionCacheEpoch;
}

export function advanceConsumptionCacheEpoch() {
  consumptionCacheEpoch += 1;
  return consumptionCacheEpoch;
}

export function invalidateConsumptionCache() {
  consumptionCacheEpoch += 1;
  consumptionRangeCache.clear();
}

export function invalidateConversationCache() {
  conversationViewCache.clear();
}

function buildConsumptionScopeSig(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const ep = payload.endpoint || {};
  const acct = payload.account || {};
  const set = payload.settings || {};
  const cloud = payload.cloudStatus || {};
  return `${String(ep.id || LOCAL_ENDPOINT_ID)}|${String(acct.status || '')}|${String(acct.email || acct.name || '').toLowerCase()}|${String(set.weeklyLimitMode || '')}|${String(cloud.catalogVersion || '')}|${JSON.stringify(set.promptCacheFamilyTtlSec || null)}|${JSON.stringify(set.promptCacheModelTtlSec || null)}|${resolveConsumptionComputeFlags(set).sig}`;
}
export function recordConversationViewToCache(
  payload, sessionRangeKey = selectedRangeCacheKey(payload?.consumption?.selectedRange)
) {
  const active = payload?.activeConversation;
  const cidLower = String(active?.cascadeId || '').trim().toLowerCase();
  if (!cidLower || payload?.stepsOmitted || !Array.isArray(active?.recentSteps)) return;
  let stepCount = Array.isArray(active?.recentSteps) ? active.recentSteps.length : 0;
  if (Array.isArray(active?.agents)) {
    for (const ag of active.agents) {
      if (Array.isArray(ag?.recentSteps) && ag.recentSteps !== active.recentSteps) {
        stepCount += ag.recentSteps.length;
      }
    }
  }
  const entry = {
    cascadeId: active.cascadeId,
    activeConversation: active,
    activePool: payload.quotas?.activePool || null,
    weekly: payload.quotas?.weekly || null,
    sessionRangeKey,
    sessionConsumption: payload.consumption?.session || null,
    sessionPresets:
      payload.consumption?.sessionPresets ||
      (payload.consumption?.presets
        ? Object.fromEntries(
            Object.entries(payload.consumption.presets).map(([k, v]) => [k, v?.session || null])
          )
        : null),
    stepRevision: String(payload.stepRevision || ''),
    stepCount,
    cachedAtMs: Date.now(),
  };
  conversationViewCache.delete(cidLower);
  conversationViewCache.set(cidLower, entry);
  let totalCachedSteps = 0;
  for (const rec of conversationViewCache.values()) {
    totalCachedSteps += Number(rec?.stepCount || 0);
  }
  while (
    conversationViewCache.size > MAX_CONVERSATION_VIEW_CACHE ||
    (conversationViewCache.size > 2 && totalCachedSteps > MAX_CONVERSATION_VIEW_CACHE_STEPS)
  ) {
    const oldestKey = conversationViewCache.keys().next().value;
    if (oldestKey === undefined) break;
    const evicted = conversationViewCache.get(oldestKey);
    conversationViewCache.delete(oldestKey);
    totalCachedSteps -= Number(evicted?.stepCount || 0);
  }
}

export function resolveCachedConversationRootId(telemetry, effectiveConvId) {
  const target = String(effectiveConvId || '').trim();
  const convs = Array.isArray(telemetry?.conversations) ? telemetry.conversations : [];
  if (!target) {
    return String(convs[0]?.cascadeId || '').trim().toLowerCase();
  }
  const lower = target.toLowerCase();
  if (conversationViewCache.has(lower)) return lower;
  const matchedRoot = convs.find(
    (c) =>
      String(c?.cascadeId || '').toLowerCase() === lower ||
      (Array.isArray(c?.memberCascadeIds) &&
        c.memberCascadeIds.some((m) => String(m || '').toLowerCase() === lower))
  );
  return String(matchedRoot?.cascadeId || lower).trim().toLowerCase();
}
function putConsumptionRangeCacheEntry(cacheKey, entry) {
  if (!cacheKey || !entry) return;
  consumptionRangeCache.delete(cacheKey);
  consumptionRangeCache.set(cacheKey, entry);
  while (consumptionRangeCache.size > MAX_CONSUMPTION_RANGE_CACHE) {
    consumptionRangeCache.delete(consumptionRangeCache.keys().next().value);
  }
}

export function recordConsumptionSliceToCache(
  cons,
  modelBreakdown,
  {
    customStartMs = 0,
    customEndMs = 0,
    cyclePool = 'all',
    accountFilter = undefined,
    usageRevision = 0,
    conversationId = '',
  } = {}
) {
  const rangeKey = String(cons?.selectedRange?.key || '');
  if (!rangeKey) return;
  const resolvedPool =
    rangeKey === 'cycle'
      ? String(cons?.selectedRange?.pool || cyclePool || 'all')
      : 'all';
  const resolvedAccount = normalizeConsumptionAccountCacheKey(
    cons?.selectedRange?.account ?? accountFilter ?? 'all'
  );
  const cacheKey = makeConsumptionRangeCacheKey(
    rangeKey,
    rangeKey === 'custom' ? customStartMs || cons.selectedRange?.startMs || 0 : 0,
    rangeKey === 'custom' ? customEndMs || cons.selectedRange?.endMs || 0 : 0,
    resolvedPool,
    resolvedAccount
  );
  putConsumptionRangeCacheEntry(cacheKey, {
    cacheKey,
    revision: Number(cons.revision ?? usageRevision ?? 0),
    accountFilter: resolvedAccount,
    selectedRange: cons.selectedRange,
    session: cons.session,
    conversationId: conversationId.toLowerCase(),
    account: cons.account,
    trendSeries: Array.isArray(cons.trendSeries) ? cons.trendSeries : [],
    sourcesBreakdown: Array.isArray(cons.sourcesBreakdown) ? cons.sourcesBreakdown : [],
    topConversations: Array.isArray(cons.topConversations) ? cons.topConversations : [],
    topWorkspaces: Array.isArray(cons.topWorkspaces) ? cons.topWorkspaces : [],
    modelCongestion: Array.isArray(cons.modelCongestion) ? cons.modelCongestion : [],
    safetyRange: cons.safetyRange ?? null,
    ...(cons.monthlyYear !== undefined ? { monthlyYear: cons.monthlyYear } : {}),
    ...(Array.isArray(cons.monthlySeries) ? { monthlySeries: cons.monthlySeries } : {}),
    ...(Array.isArray(cons.availableAccounts) ? { availableAccounts: cons.availableAccounts } : {}),
    ...(cons.hasUnattributedAccounts !== undefined
      ? { hasUnattributedAccounts: Boolean(cons.hasUnattributedAccounts) }
      : {}),
    ...(cons.scopedQuotaPools !== undefined ? { scopedQuotaPools: cons.scopedQuotaPools } : {}),
    modelBreakdown: Array.isArray(modelBreakdown) ? modelBreakdown : [],
  });
}
export function hasAllPresetRangesCached(
  expectedRevision,
  expectedKeys = CONSUMPTION_PRESET_KEYS,
  accountFilter = 'all'
) {
  const keys = Array.isArray(expectedKeys) ? expectedKeys : CONSUMPTION_PRESET_KEYS;
  if (keys.length === 0) return true;
  const acct = normalizeConsumptionAccountCacheKey(accountFilter);
  for (const key of keys) {
    const entry = consumptionRangeCache.get(makeConsumptionRangeCacheKey(key, 0, 0, 'all', acct));
    if (!entry) return false;
    if (expectedRevision > 0 && entry.revision !== expectedRevision) return false;
  }
  return true;
}

let consumptionCacheScopeSig = '';
export function trackConsumptionCacheScope(payload) {
  const next = buildConsumptionScopeSig(payload);
  if (!next) return false;
  const changed = Boolean(consumptionCacheScopeSig && consumptionCacheScopeSig !== next);
  consumptionCacheScopeSig = next;
  return changed;
}
export function resetConsumptionCacheScope() { consumptionCacheScopeSig = ''; }
export function getConsumptionRangeCacheEntry(key) { return consumptionRangeCache.get(key); }
export function getConversationViewCacheEntry(key) { return conversationViewCache.get(key); }
