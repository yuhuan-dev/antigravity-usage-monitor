/**
 * @fileoverview Consumption view account filter, recorded account cycle-anchor resolution,
 * and bounded per-account monthly breakdown aggregation.
 */

import { parseIsoMs } from '../metrics/measurement.mjs';
import {
  accumulateStepIntoModelMap,
  computeStepUsage,
  finalizeModelBreakdownMap,
  normalizeUsageOwnerAccount,
} from './calculation.mjs';

export const UNATTRIBUTED_CONSUMPTION_ACCOUNT = '__unattributed__';
const MAX_ACCOUNT_FILTER_LEN = 254;
const MAX_ACCOUNT_MONTHLY_CACHE = 4;
const ACCOUNT_POOL_PRIORITY_ORDER = ['Gemini', 'Argon', 'Carbon', 'Claude & GPT'];

/**
 * Normalizes a consumption account filter value (`'all'`, `'__unattributed__'`, or lowercased email).
 */
export function normalizeConsumptionAccountFilter(raw) {
  if (typeof raw !== 'string') return 'all';
  const trimmed = raw.trim().slice(0, MAX_ACCOUNT_FILTER_LEN);
  if (!trimmed) return 'all';
  const lower = trimmed.toLowerCase();
  if (lower === 'all') return 'all';
  if (lower === UNATTRIBUTED_CONSUMPTION_ACCOUNT) return UNATTRIBUTED_CONSUMPTION_ACCOUNT;
  return lower;
}

/**
 * Checks whether a normalized step owner matches the normalized consumption account filter.
 */
export function matchesConsumptionAccount(stepOwner, normalizedAccountFilter) {
  if (!normalizedAccountFilter || normalizedAccountFilter === 'all') return true;
  if (normalizedAccountFilter === UNATTRIBUTED_CONSUMPTION_ACCOUNT) return stepOwner === '';
  return stepOwner === normalizedAccountFilter;
}

/**
 * Collects unique account identifiers recorded across trajectory entries and steps,
 * ordering the current signed-in account first and tracking unattributed legacy steps.
 */
export function collectConsumptionAccountCatalog(entries = [], currentAccountName = '') {
  const displayByLower = new Map();
  let hasUnattributedAccounts = false;

  const currentRaw = typeof currentAccountName === 'string' ? currentAccountName.trim() : '';
  const currentLower = normalizeUsageOwnerAccount(currentRaw);
  if (currentLower) {
    displayByLower.set(currentLower, currentRaw);
  }

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry || typeof entry !== 'object') continue;
    const entryRaw = typeof entry.accountName === 'string' ? entry.accountName.trim() : '';
    const entryLower = normalizeUsageOwnerAccount(entryRaw);
    if (entryLower && !displayByLower.has(entryLower)) {
      displayByLower.set(entryLower, entryRaw);
    }
    const steps = Array.isArray(entry.steps) ? entry.steps : [];
    for (let j = 0; j < steps.length; j += 1) {
      const st = steps[j];
      if (!st || typeof st !== 'object' || st.isFailedAttemptStep) continue;
      const stRaw = typeof st.accountName === 'string' ? st.accountName.trim() : '';
      const stLower = normalizeUsageOwnerAccount(stRaw);
      const effectiveLower = stLower || entryLower;
      if (!effectiveLower) {
        hasUnattributedAccounts = true;
      } else if (!displayByLower.has(effectiveLower)) {
        displayByLower.set(effectiveLower, stRaw || entryRaw);
      }
    }
  }

  const availableAccounts = Array.from(displayByLower.entries())
    .sort(([aLower], [bLower]) => {
      if (currentLower) {
        if (aLower === currentLower && bLower !== currentLower) return -1;
        if (bLower === currentLower && aLower !== currentLower) return 1;
      }
      return aLower.localeCompare(bLower);
    })
    .map(([, display]) => display);

  return { availableAccounts, hasUnattributedAccounts };
}

/**
 * Filters only the active conversation family's entries/steps matching a normalized account filter
 * (used when recomputing session-only buckets on a filtered selected-range cache hit).
 */
export function filterFamilyEntriesByAccount(entries = [], familySet = null, accountFilter = 'all') {
  const normalizedFilter = normalizeConsumptionAccountFilter(accountFilter);
  if (normalizedFilter === 'all') return entries;
  const hasFamily = familySet instanceof Set && familySet.size > 0;
  const out = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry || typeof entry !== 'object') continue;
    const rawCid = String(entry.rawCascadeId || entry.cascadeId || '').toLowerCase();
    const cid = String(entry.cascadeId || '').toLowerCase();
    if (!entry.isCurrentConv && !(hasFamily && (familySet.has(rawCid) || familySet.has(cid)))) {
      continue;
    }
    const steps = Array.isArray(entry.steps) ? entry.steps : [];
    const entryOwner = normalizeUsageOwnerAccount(entry.accountName);
    const filteredSteps = [];
    for (let j = 0; j < steps.length; j += 1) {
      const st = steps[j];
      if (!st || typeof st !== 'object') continue;
      const stepOwner = normalizeUsageOwnerAccount(st.accountName) || entryOwner;
      if (matchesConsumptionAccount(stepOwner, normalizedFilter)) {
        filteredSteps.push(st);
      }
    }
    if (filteredSteps.length > 0) {
      out.push({
        cascadeId: entry.cascadeId,
        rawCascadeId: entry.rawCascadeId || entry.cascadeId,
        appSource: entry.appSource,
        accountName: entry.accountName,
        workspaceUri: entry.workspaceUri,
        title: entry.title,
        isCurrentConv: true,
        steps: filteredSteps,
      });
    }
  }
  return out;
}

/**
 * Resolves the quota pools map and official reset-time cycle anchors for a filtered account.
 * For non-active accounts, reuses their recorded latest official quota snapshot from
 * `account_quota_history.json` (falling back cleanly to default week windows when absent).
 */
export function resolveAccountCycleContext({
  accountFilter = 'all',
  currentAccountName = '',
  liveQuotaPoolsMap = null,
  liveCycleAnchors = {},
  savedAccountSnapshots = null,
  nowMs = Date.now(),
} = {}) {
  const normalizedFilter = normalizeConsumptionAccountFilter(accountFilter);
  const normalizedCurrent =
    currentAccountName === null ? '' : normalizeUsageOwnerAccount(currentAccountName);

  if (
    normalizedFilter === 'all' ||
    (normalizedCurrent && normalizedFilter === normalizedCurrent)
  ) {
    return {
      quotaPoolsMap: liveQuotaPoolsMap instanceof Map ? liveQuotaPoolsMap : new Map(),
      cycleAnchors: liveCycleAnchors || {},
      scopedQuotaPools: null,
      effectiveQuotaAccount: currentAccountName,
      cycleAnchorSig: '',
    };
  }

  if (normalizedFilter === UNATTRIBUTED_CONSUMPTION_ACCOUNT) {
    return {
      quotaPoolsMap: new Map(),
      cycleAnchors: {},
      scopedQuotaPools: [],
      effectiveQuotaAccount: '',
      cycleAnchorSig: 'unattributed',
    };
  }

  const savedSnap =
    savedAccountSnapshots && typeof savedAccountSnapshots === 'object'
      ? savedAccountSnapshots[normalizedFilter] || null
      : null;
  const rawPools = Array.isArray(savedSnap?.pools) ? savedSnap.pools : [];
  const quotaPoolsMap = new Map();
  for (const rawPool of rawPools) {
    if (!rawPool || typeof rawPool !== 'object') continue;
    const poolKey = String(rawPool.poolKey || rawPool.poolLabel || '').trim();
    if (!poolKey || poolKey === 'Unknown' || quotaPoolsMap.has(poolKey)) continue;
    quotaPoolsMap.set(poolKey, {
      poolKey,
      poolLabel: String(rawPool.poolLabel || poolKey).trim() || poolKey,
      ...(Number.isFinite(rawPool.remainingPct) ? { remainingPct: rawPool.remainingPct } : {}),
      ...(Number.isFinite(rawPool.weeklyRemainingPct)
        ? { weeklyRemainingPct: rawPool.weeklyRemainingPct }
        : {}),
      ...(rawPool.resetTime ? { resetTime: rawPool.resetTime } : {}),
      ...(rawPool.weeklyResetTime ? { weeklyResetTime: rawPool.weeklyResetTime } : {}),
    });
  }

  let fiveHourResetMs = 0;
  let weeklyResetMs = 0;
  let fallbackFiveHourResetMs = 0;
  let fallbackWeeklyResetMs = 0;
  const orderedKeys = [
    ...ACCOUNT_POOL_PRIORITY_ORDER.filter((pk) => quotaPoolsMap.has(pk)),
    ...Array.from(quotaPoolsMap.keys()).filter((pk) => !ACCOUNT_POOL_PRIORITY_ORDER.includes(pk)),
  ];
  for (const pk of orderedKeys) {
    const pool = quotaPoolsMap.get(pk);
    if (!pool) continue;
    const r5 = pool.resetTime ? parseIsoMs(pool.resetTime) || 0 : 0;
    const rW = pool.weeklyResetTime ? parseIsoMs(pool.weeklyResetTime) || 0 : 0;
    if (r5 > 0) {
      if (!fallbackFiveHourResetMs) fallbackFiveHourResetMs = r5;
      if (!fiveHourResetMs && r5 > nowMs) fiveHourResetMs = r5;
    }
    if (rW > 0) {
      if (!fallbackWeeklyResetMs) fallbackWeeklyResetMs = rW;
      if (!weeklyResetMs && rW > nowMs) weeklyResetMs = rW;
    }
  }
  fiveHourResetMs ||= fallbackFiveHourResetMs;
  weeklyResetMs ||= fallbackWeeklyResetMs;

  const scopedQuotaPools = orderedKeys.map((pk) => quotaPoolsMap.get(pk));
  const cycleAnchorSig = scopedQuotaPools
    .map((p) => `${p.poolKey}:${p.resetTime || ''}:${p.weeklyResetTime || ''}`)
    .join('|');

  return {
    quotaPoolsMap,
    cycleAnchors: { fiveHourResetMs, weeklyResetMs },
    scopedQuotaPools,
    effectiveQuotaAccount: normalizedFilter,
    cycleAnchorSig: cycleAnchorSig || 'empty',
  };
}

/**
 * Computes a 12-month series for a non-'all' account filter with a bounded per-snapshot LRU cache.
 */
export function computeBoundedMonthlySeriesForAccount({
  entries = [],
  currentYear,
  accountFilter = 'all',
  resolveStepModel,
  snapshot = null,
}) {
  const normalizedFilter = normalizeConsumptionAccountFilter(accountFilter);
  const cacheKey = `${Number(currentYear)}|${normalizedFilter}`;
  if (snapshot) {
    snapshot.monthlyByAccount ??= new Map();
    const cached = snapshot.monthlyByAccount.get(cacheKey);
    if (cached) {
      snapshot.monthlyByAccount.delete(cacheKey);
      snapshot.monthlyByAccount.set(cacheKey, cached);
      return cached;
    }
  }

  const monthBoundsMs = Array.from({ length: 13 }, (_, idx) =>
    new Date(currentYear, idx, 1).getTime()
  );
  const yearStartMs = monthBoundsMs[0];
  const nextYearStartMs = monthBoundsMs[12];
  const buckets = Array.from({ length: 12 }, (_, idx) => ({
    month: idx + 1,
    label: `${idx + 1}月`,
    calls: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    responseTokens: 0,
    thinkingTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    unpricedCalls: 0,
    perModelStats: new Map(),
  }));

  for (let eIdx = 0; eIdx < entries.length; eIdx += 1) {
    const entry = entries[eIdx];
    const steps = entry?.steps;
    if (!Array.isArray(steps) || steps.length === 0) continue;
    const entryOwner = normalizeUsageOwnerAccount(entry.accountName);
    for (let sIdx = 0; sIdx < steps.length; sIdx += 1) {
      const st = steps[sIdx];
      if (!st || typeof st !== 'object' || st.isFailedAttemptStep) continue;
      const tMs = Number(st.createdAtMs) > 0 ? Number(st.createdAtMs) : 0;
      if (tMs < yearStartMs || tMs >= nextYearStartMs) continue;
      const stepOwner = normalizeUsageOwnerAccount(st.accountName) || entryOwner;
      if (!matchesConsumptionAccount(stepOwner, normalizedFilter)) continue;

      const mInfo = resolveStepModel(st);
      const { inTok, cacheTok, respTok, thinkTok, stepTotalTokens, stepCost, resolvedCost, unpriced } =
        computeStepUsage(st, mInfo.pricing);
      let monthIdx = 11;
      for (let m = 0; m < 12; m += 1) {
        if (tMs < monthBoundsMs[m + 1]) {
          monthIdx = m;
          break;
        }
      }
      const mBucket = buckets[monthIdx];
      mBucket.calls += 1;
      mBucket.inputTokens += inTok;
      mBucket.cacheReadTokens += cacheTok;
      mBucket.responseTokens += respTok;
      mBucket.thinkingTokens += thinkTok;
      mBucket.totalTokens += stepTotalTokens;
      mBucket.costUsd += resolvedCost;
      mBucket.unpricedCalls += unpriced;
      accumulateStepIntoModelMap(mBucket.perModelStats, st, mInfo, stepCost);
    }
  }

  const finalized = buckets.map(({ perModelStats, ...mb }) => ({
    ...mb,
    costUsd: +mb.costUsd.toFixed(4),
    models: finalizeModelBreakdownMap(perModelStats),
  }));

  if (snapshot?.monthlyByAccount) {
    snapshot.monthlyByAccount.delete(cacheKey);
    snapshot.monthlyByAccount.set(cacheKey, finalized);
    while (snapshot.monthlyByAccount.size > MAX_ACCOUNT_MONTHLY_CACHE) {
      snapshot.monthlyByAccount.delete(snapshot.monthlyByAccount.keys().next().value);
    }
  }
  return finalized;
}
