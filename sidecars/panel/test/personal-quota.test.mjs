import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_PERSONAL_QUOTA_DESKTOP_NOTIFY,
  DEFAULT_PERSONAL_QUOTA_ENABLED,
  DEFAULT_PERSONAL_QUOTA_EXCEED_ALERT_ENABLED,
  DEFAULT_PERSONAL_QUOTA_SCOPE,
  DEFAULT_PERSONAL_QUOTA_SHARE_PCT,
  DEFAULT_PERSONAL_QUOTA_SHOW_OTHERS,
  DEFAULT_PERSONAL_QUOTA_WARN_THRESHOLD_PCT,
  normalizePersonalQuotaScope,
  normalizePersonalQuotaSharePct,
  normalizePersonalQuotaWarnThresholdPct,
  resolveEffectiveOverviewModules,
} from '../shared/settings-normalization.mjs';
import {
  calculatePersonalQuotaMetrics,
  computeQuotaWindowBreakdown,
  evaluatePersonalQuotaPools,
  evaluatePersonalQuotaWindow,
  formatPersonalQuotaNotificationCopy,
} from '../shared/telemetry-display-rules.mjs';
import {
  createPersonalQuotaAlertTracker,
  createQuotaReservationTracker,
} from '../backend/quota/reservation-tracker.mjs';
import { normalizeFullSettings } from '../backend/settings/schema.mjs';
import {
  buildExportableSettingsJson,
  parseImportedSettingsJson,
} from '../src/core/settingsBackup.js';
import { createMockDom } from './mock-dom.mjs';
import { setI18nLanguage } from '../src/i18n/index.js';
import { PersonalQuotaWidget } from '../src/components/widgets/PersonalQuotaWidget.js';
import { PersonalQuotaConfig } from '../src/components/settings/PersonalQuotaConfig.js';
import { backendHarness } from './backend-harness.mjs';

const RESET_WK_1 = '2026-12-31T02:26:13.000Z';
const RESET_WK_2 = '2027-01-07T02:26:13.000Z';
const RESET_5H_1 = '2026-12-26T09:31:05.000Z';
const NOW_MS = Date.parse('2026-12-26T05:00:00.000Z');

function makeReadyMeta(overrides = {}) {
  return {
    hasBaseline: true,
    isCalibrated: true,
    hasExternalUsage: true,
    hasPendingDrop: false,
    hasTentativeLease: false,
    hasPendingRecalibration: false,
    unpricedCalls: 0,
    rateSamples: 20,
    localScanIncomplete: false,
    ...overrides,
  };
}

function makeSettings(overrides = {}) {
  return normalizeFullSettings({
    language: 'zh-CN',
    detectExternalQuotaUsage: true,
    personalQuotaEnabled: true,
    personalQuotaSharePct: 65,
    personalQuotaScope: 'weekly',
    personalQuotaWarnThresholdPct: 80,
    personalQuotaExceedAlertEnabled: true,
    personalQuotaDesktopNotify: true,
    personalQuotaShowOthers: true,
    ...overrides,
  });
}

test('personal-quota Case 1: normal usage math matches spec and QuotaPoolsWidget selfUsedVal', () => {
  const breakdown = computeQuotaWindowBreakdown({
    usedPct: 58,
    reservedPct: 3,
    safetyReviewUsedPct: 1,
    externalUsedPct: 23,
  });
  assert.equal(breakdown.selfUsedVal, 31);
  assert.equal(breakdown.extVal, 23);
  assert.equal(breakdown.rsvVal, 3);
  assert.equal(breakdown.safetyVal, 1);

  const m = calculatePersonalQuotaMetrics({
    totalUsed: 58,
    externalUsed: 23,
    reserved: 3,
    safety: 1,
    personalShare: 65,
    warnThreshold: 80,
  });
  assert.ok(m);
  assert.equal(m.selfUsed, 31);
  assert.equal(m.selfRemaining, 34);
  assert.equal(m.selfOverage, 0);
  assert.ok(Math.abs(m.selfProgress - (31 / 65) * 100) < 1e-6);
  assert.ok(Math.abs(m.selfProgress - 47.69230769) < 1e-4);
  assert.equal(m.otherShare, 35);
  assert.equal(m.otherUsed, 23);
  assert.equal(m.otherRemaining, 12);
  assert.equal(m.otherOverage, 0);
  assert.ok(Math.abs(m.otherProgress - (23 / 35) * 100) < 1e-6);
  assert.ok(Math.abs(m.otherProgress - 65.71428571) < 1e-4);
  assert.equal(m.selfTone, 'normal');
  assert.equal(m.otherTone, 'normal');
  assert.equal(m.alertLevel, null);
});

test('personal-quota Case 2: triggers warning once at 80% threshold with exact Chinese & English copy', () => {
  const notices = [];
  const tracker = createPersonalQuotaAlertTracker();
  const settings = makeSettings({ personalQuotaSharePct: 65, personalQuotaWarnThresholdPct: 80 });
  const quotas = {
    meta: { hasOfficialData: true, isStale: false, fetchedAtMs: NOW_MS },
    pools: [
      {
        poolKey: 'Gemini',
        poolLabel: 'Gemini',
        family: 'Gemini',
        hasWeekly: true,
        weeklyUsedPct: 62,
        weeklyRemainingPct: 38,
        weeklyExternalUsedPct: 10,
        weeklyReservedPct: 0,
        weeklySafetyReviewUsedPct: 0,
        weeklyResetTime: RESET_WK_1,
        attributionMeta: { weekly: makeReadyMeta() },
      },
    ],
  };

  const first = tracker.evaluateAndDispatch({
    quotas,
    settings,
    accountScope: 'user@example.com',
    nowMs: NOW_MS,
    notifyFn: (title, body, event) => notices.push({ title, body, event }),
  });

  assert.equal(first.triggered.length, 1);
  assert.equal(first.triggered[0].level, 'warn');
  assert.equal(first.triggered[0].metrics.selfUsed, 52);
  assert.equal(first.triggered[0].metrics.selfProgress, 80);
  assert.equal(first.triggered[0].metrics.selfRemaining, 13);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].title, 'Gemini 周额度预警');
  assert.equal(
    notices[0].body,
    '你已使用个人预算的 80%，已消耗家庭额度 52% / 65%，个人剩余 13%。'
  );

  // English notification copy check
  const enCopy = formatPersonalQuotaNotificationCopy(first.triggered[0], { language: 'en-US' });
  assert.equal(enCopy.title, 'Gemini Weekly Quota Warning');
  assert.match(enCopy.body, /80%/);
  assert.match(enCopy.body, /52% \/ 65%/);
  assert.match(enCopy.body, /13%/);

  // Subsequent poll at 85% progress must NOT fire a duplicate warning
  quotas.pools[0].weeklyUsedPct = 65.25;
  const second = tracker.evaluateAndDispatch({
    quotas,
    settings,
    accountScope: 'user@example.com',
    nowMs: NOW_MS + 60_000,
    notifyFn: (title, body, event) => notices.push({ title, body, event }),
  });
  assert.equal(second.triggered.length, 0);
  assert.equal(notices.length, 1);
});

test('personal-quota Case 3: overage preserves untruncated progress, clamps bar, and direct 70%->105% jump fires only exceeded', () => {
  const m = calculatePersonalQuotaMetrics({
    totalUsed: 80,
    externalUsed: 10,
    personalShare: 65,
    warnThreshold: 80,
  });
  assert.equal(m.selfUsed, 70);
  assert.ok(Math.abs(m.selfProgress - (70 / 65) * 100) < 1e-6);
  assert.ok(Math.abs(m.selfProgress - 107.6923) < 1e-3);
  assert.equal(m.selfBarPct, 100);
  assert.equal(m.selfOverage, 5);
  assert.equal(m.selfRemaining, 0);
  assert.equal(m.selfTone, 'danger');
  assert.equal(m.alertLevel, 'exceeded');

  // Direct jump from 70% budget progress (45.5% used) straight to 107.69% (70% used): ONLY exceeded fires
  const notices = [];
  const tracker = createPersonalQuotaAlertTracker();
  const settings = makeSettings({ personalQuotaSharePct: 65 });
  const makePool = (weeklyUsedPct, weeklyExternalUsedPct) => ({
    meta: { hasOfficialData: true, isStale: false, fetchedAtMs: NOW_MS },
    pools: [
      {
        poolKey: 'Gemini',
        poolLabel: 'Gemini',
        family: 'Gemini',
        hasWeekly: true,
        weeklyUsedPct,
        weeklyRemainingPct: 100 - weeklyUsedPct,
        weeklyExternalUsedPct,
        weeklyResetTime: RESET_WK_1,
        attributionMeta: { weekly: makeReadyMeta() },
      },
    ],
  });

  // Below threshold (70% of 65 = 45.5%)
  const r0 = tracker.evaluateAndDispatch({
    quotas: makePool(55.5, 10),
    settings,
    nowMs: NOW_MS,
    notifyFn: (title, body) => notices.push({ title, body }),
  });
  assert.equal(r0.triggered.length, 0);

  // Jump straight to 70% selfUsed (107.69% progress) -> only exceeded
  const r1 = tracker.evaluateAndDispatch({
    quotas: makePool(80, 10),
    settings,
    nowMs: NOW_MS + 30_000,
    notifyFn: (title, body) => notices.push({ title, body }),
  });
  assert.equal(r1.triggered.length, 1);
  assert.equal(r1.triggered[0].level, 'exceeded');
  assert.equal(notices.length, 1);
  assert.equal(notices[0].title, 'Gemini 个人周额度已用完');
  assert.match(notices[0].body, /65%/);
  assert.match(notices[0].body, /已超额 5%/);

  // Even if usage dips slightly to 85% progress, warning must NOT fire retroactively in the same cycle
  const r2 = tracker.evaluateAndDispatch({
    quotas: makePool(65.25, 10),
    settings,
    nowMs: NOW_MS + 60_000,
    notifyFn: (title, body) => notices.push({ title, body }),
  });
  assert.equal(r2.triggered.length, 0);
  assert.equal(notices.length, 1);

  // Other member exceeding their 35% share triggers NO desktop notification
  const otherNotices = [];
  const otherTracker = createPersonalQuotaAlertTracker();
  const rOther = otherTracker.evaluateAndDispatch({
    quotas: makePool(55, 45), // self = 10%, other = 45% > 35%
    settings,
    nowMs: NOW_MS,
    notifyFn: (title, body) => otherNotices.push({ title, body }),
  });
  assert.equal(rOther.triggered.length, 0);
  assert.equal(otherNotices.length, 0);
});

test('personal-quota Case 4: official weekly reset clears alert markers independent of weekday', () => {
  const notices = [];
  const tracker = createPersonalQuotaAlertTracker();
  const settings = makeSettings({ personalQuotaSharePct: 65 });
  const buildQuotas = (weeklyUsedPct, weeklyExternalUsedPct, resetTime, fetchedAtMs) => ({
    meta: { hasOfficialData: true, isStale: false, fetchedAtMs },
    pools: [
      {
        poolKey: 'Gemini',
        poolLabel: 'Gemini',
        family: 'Gemini',
        hasWeekly: true,
        weeklyUsedPct,
        weeklyRemainingPct: 100 - weeklyUsedPct,
        weeklyExternalUsedPct,
        weeklyResetTime: resetTime,
        attributionMeta: { weekly: makeReadyMeta() },
      },
    ],
  });

  // Cycle 1 (resets Thursday 2026-12-31): hit warning
  tracker.evaluateAndDispatch({
    quotas: buildQuotas(62, 10, RESET_WK_1, NOW_MS),
    settings,
    nowMs: NOW_MS,
    notifyFn: (title, body) => notices.push({ title, body }),
  });
  assert.equal(notices.length, 1);

  // Minor 3-minute resetTime jitter in same cycle must NOT reset alert flag
  const jitterReset = new Date(Date.parse(RESET_WK_1) + 3 * 60_000).toISOString();
  const rJitter = tracker.evaluateAndDispatch({
    quotas: buildQuotas(62, 10, jitterReset, NOW_MS + 60_000),
    settings,
    nowMs: NOW_MS + 60_000,
    notifyFn: (title, body) => notices.push({ title, body }),
  });
  assert.equal(rJitter.resetKeys.length, 0);
  assert.equal(rJitter.triggered.length, 0);

  // Cycle 2 (next Thursday 2027-01-07): new cycle starts at 4% -> clears old markers
  const nextCycleNow = Date.parse('2027-01-01T08:00:00.000Z');
  const rReset = tracker.evaluateAndDispatch({
    quotas: buildQuotas(4, 0, RESET_WK_2, nextCycleNow),
    settings,
    nowMs: nextCycleNow,
    notifyFn: (title, body) => notices.push({ title, body }),
  });
  assert.equal(rReset.resetKeys.length, 1);
  assert.equal(rReset.triggered.length, 0);

  // Later in Cycle 2: crossing 80% fires a fresh warning!
  const rNewWarn = tracker.evaluateAndDispatch({
    quotas: buildQuotas(52, 0, RESET_WK_2, nextCycleNow + 3600_000),
    settings,
    nowMs: nextCycleNow + 3600_000,
    notifyFn: (title, body) => notices.push({ title, body }),
  });
  assert.equal(rNewWarn.triggered.length, 1);
  assert.equal(notices.length, 2);
});

test('personal-quota Case 5: friend setup with 35% share computes 80% progress at 28% selfUsed', () => {
  const m = calculatePersonalQuotaMetrics({
    totalUsed: 48,
    externalUsed: 20,
    personalShare: 35,
    warnThreshold: 80,
  });
  assert.equal(m.personalShare, 35);
  assert.equal(m.otherShare, 65);
  assert.equal(m.selfUsed, 28);
  assert.equal(m.selfRemaining, 7);
  assert.equal(m.selfProgress, 80);
  assert.equal(m.selfTone, 'warn');
  assert.equal(m.alertLevel, 'warn');
});

test('personal-quota Case 6: handles missing/stale data, external detect off, 100% share, reservation refund, multi-pool, restart, and unstable attribution', () => {
  const baseSettings = makeSettings();

  // 6a. No quota data
  const noData = evaluatePersonalQuotaWindow(
    { poolKey: 'Gemini', poolLabel: 'Gemini', isAvailable: false },
    'weekly',
    baseSettings,
    { quotasMeta: { hasOfficialData: false }, nowMs: NOW_MS }
  );
  assert.equal(noData.reliability, 'waiting');
  assert.equal(noData.waitingReason, 'no_quota_data');
  assert.equal(noData.metrics, null);

  // 6b. Stale quota data (isStale flag & expired fetchedAtMs)
  const staleByFlag = evaluatePersonalQuotaWindow(
    { poolKey: 'Gemini', weeklyUsedPct: 55, weeklyResetTime: RESET_WK_1 },
    'weekly',
    baseSettings,
    { quotasMeta: { hasOfficialData: true, isStale: true, fetchedAtMs: NOW_MS }, nowMs: NOW_MS }
  );
  assert.equal(staleByFlag.reliability, 'waiting');
  assert.equal(staleByFlag.waitingReason, 'stale_data');

  const staleByAge = evaluatePersonalQuotaWindow(
    { poolKey: 'Gemini', weeklyUsedPct: 55, weeklyResetTime: RESET_WK_1 },
    'weekly',
    baseSettings,
    {
      quotasMeta: { hasOfficialData: true, isStale: false, fetchedAtMs: NOW_MS - 35 * 60_000 },
      nowMs: NOW_MS,
    }
  );
  assert.equal(staleByAge.reliability, 'waiting');
  assert.equal(staleByAge.waitingReason, 'stale_data');

  // 6c. External detection disabled -> never fake 0% external attribution
  const extOff = evaluatePersonalQuotaWindow(
    { poolKey: 'Gemini', weeklyUsedPct: 60, weeklyResetTime: RESET_WK_1 },
    'weekly',
    makeSettings({ detectExternalQuotaUsage: false }),
    { quotasMeta: { hasOfficialData: true, isStale: false, fetchedAtMs: NOW_MS }, nowMs: NOW_MS }
  );
  assert.equal(extOff.reliability, 'waiting');
  assert.equal(extOff.waitingReason, 'external_detect_disabled');
  assert.equal(extOff.metrics, null);

  // 6d. personalShare = 100 -> otherShare = 0, no division by zero / NaN / Infinity
  const fullShare = calculatePersonalQuotaMetrics({
    totalUsed: 42,
    externalUsed: 0,
    personalShare: 100,
  });
  assert.equal(fullShare.otherShare, 0);
  assert.equal(fullShare.hasOtherShare, false);
  assert.equal(fullShare.otherProgress, null);
  assert.equal(fullShare.otherBarPct, 0);
  assert.equal(Number.isNaN(fullShare.selfProgress), false);

  const fullShareWithExt = calculatePersonalQuotaMetrics({
    totalUsed: 45,
    externalUsed: 3,
    personalShare: 100,
  });
  assert.equal(fullShareWithExt.otherProgress, null);
  assert.equal(fullShareWithExt.otherOverage, 3);
  assert.equal(fullShareWithExt.otherTone, 'danger');

  // 6e. Temporary reservation followed by refund causes ZERO false warnings
  const rsvNotices = [];
  const rsvTracker = createPersonalQuotaAlertTracker();
  const rsvMakeQuotas = (weeklyUsedPct, weeklyReservedPct, hasPendingDrop = false) => ({
    meta: { hasOfficialData: true, isStale: false, fetchedAtMs: NOW_MS },
    pools: [
      {
        poolKey: 'Gemini',
        poolLabel: 'Gemini',
        hasWeekly: true,
        weeklyUsedPct,
        weeklyRemainingPct: 100 - weeklyUsedPct,
        weeklyReservedPct,
        weeklyExternalUsedPct: 0,
        weeklyResetTime: RESET_WK_1,
        attributionMeta: { weekly: makeReadyMeta({ hasPendingDrop }) },
      },
    ],
  });
  // Before request: 50% self (76.9% of 65%, below 80%)
  rsvTracker.evaluateAndDispatch({
    quotas: rsvMakeQuotas(50, 0),
    settings: baseSettings,
    nowMs: NOW_MS,
    notifyFn: (t, b) => rsvNotices.push({ t, b }),
  });
  // Temporary reservation adds +6% (total 56%, reserved 6%, self still 50% -> NO alert!)
  rsvTracker.evaluateAndDispatch({
    quotas: rsvMakeQuotas(56, 6),
    settings: baseSettings,
    nowMs: NOW_MS + 10_000,
    notifyFn: (t, b) => rsvNotices.push({ t, b }),
  });
  // Refund pending drop -> unstable, NO alert
  rsvTracker.evaluateAndDispatch({
    quotas: rsvMakeQuotas(53, 0, true),
    settings: baseSettings,
    nowMs: NOW_MS + 20_000,
    notifyFn: (t, b) => rsvNotices.push({ t, b }),
  });
  // Refund settled back to 50% -> NO alert
  rsvTracker.evaluateAndDispatch({
    quotas: rsvMakeQuotas(50, 0, false),
    settings: baseSettings,
    nowMs: NOW_MS + 30_000,
    notifyFn: (t, b) => rsvNotices.push({ t, b }),
  });
  assert.equal(rsvNotices.length, 0);

  // 6f. Two pools + both windows evaluated independently (never summed!)
  const multiNotices = [];
  const multiTracker = createPersonalQuotaAlertTracker();
  const bothSettings = makeSettings({ personalQuotaScope: 'both', personalQuotaSharePct: 65 });
  const multiQuotas = {
    meta: { hasOfficialData: true, isStale: false, fetchedAtMs: NOW_MS },
    pools: [
      {
        poolKey: 'Gemini',
        poolLabel: 'Gemini',
        has5h: true,
        hasWeekly: true,
        usedPct: 52, // 80% of 65 -> 5h warn
        remainingPct: 48,
        externalUsedPct: 0,
        resetTime: RESET_5H_1,
        weeklyUsedPct: 30, // 46.2% -> normal
        weeklyRemainingPct: 70,
        weeklyExternalUsedPct: 0,
        weeklyResetTime: RESET_WK_1,
        attributionMeta: { win5h: makeReadyMeta(), weekly: makeReadyMeta() },
      },
      {
        poolKey: 'Claude & GPT',
        poolLabel: 'Claude & GPT',
        has5h: true,
        hasWeekly: true,
        usedPct: 20, // normal
        remainingPct: 80,
        externalUsedPct: 0,
        resetTime: RESET_5H_1,
        weeklyUsedPct: 70, // 107.7% -> weekly exceeded
        weeklyRemainingPct: 30,
        weeklyExternalUsedPct: 0,
        weeklyResetTime: RESET_WK_1,
        attributionMeta: { win5h: makeReadyMeta(), weekly: makeReadyMeta() },
      },
    ],
  };
  const multiEval = evaluatePersonalQuotaPools(multiQuotas, bothSettings, { nowMs: NOW_MS });
  assert.equal(multiEval.entries.length, 4);
  const multiRes = multiTracker.evaluateAndDispatch({
    quotas: multiQuotas,
    settings: bothSettings,
    nowMs: NOW_MS,
    notifyFn: (title, body, ev) => multiNotices.push({ title, body, ev }),
  });
  assert.equal(multiRes.triggered.length, 2);
  assert.deepEqual(
    multiRes.triggered.map((e) => `${e.poolKey}:${e.windowKind}:${e.level}`),
    ['Gemini:5h:warn', 'Claude & GPT:weekly:exceeded']
  );

  // 6g. Persistence across plugin restart prevents duplicate notifications
  let persistedBlob = null;
  const tracker1 = createPersonalQuotaAlertTracker({
    loadState: () => persistedBlob,
    saveState: (payload) => {
      persistedBlob = JSON.parse(JSON.stringify(payload));
    },
  });
  const restartNotices = [];
  tracker1.evaluateAndDispatch({
    quotas: multiQuotas,
    settings: bothSettings,
    nowMs: NOW_MS,
    notifyFn: (title, body) => restartNotices.push({ title, body }),
  });
  assert.equal(restartNotices.length, 2);
  assert.ok(persistedBlob && Object.keys(persistedBlob.entries).length >= 2);

  // Simulate restart with a fresh tracker instance loading persistedBlob
  const tracker2 = createPersonalQuotaAlertTracker({
    loadState: () => persistedBlob,
    saveState: (payload) => {
      persistedBlob = JSON.parse(JSON.stringify(payload));
    },
  });
  const afterRestart = tracker2.evaluateAndDispatch({
    quotas: multiQuotas,
    settings: bothSettings,
    nowMs: NOW_MS + 120_000,
    notifyFn: (title, body) => restartNotices.push({ title, body }),
  });
  assert.equal(afterRestart.triggered.length, 0);
  assert.equal(restartNotices.length, 2);

  // 6h. Unstable / uncalibrated attribution on first enable never fires false alarms
  const unstableNotices = [];
  const unstableTracker = createPersonalQuotaAlertTracker();
  for (const badMeta of [
    makeReadyMeta({ isCalibrated: false, hasExternalUsage: false, rateSamples: 1 }),
    makeReadyMeta({ localScanIncomplete: true }),
    makeReadyMeta({ hasTentativeLease: true }),
    makeReadyMeta({ hasPendingDrop: true }),
    makeReadyMeta({ hasPendingRecalibration: true }),
    makeReadyMeta({ hasExternalUsage: false, rateSamples: 3 }), // calibrated for display, not mature for alert yet
  ]) {
    const q = {
      meta: { hasOfficialData: true, isStale: false, fetchedAtMs: NOW_MS },
      pools: [
        {
          poolKey: 'Gemini',
          poolLabel: 'Gemini',
          hasWeekly: true,
          weeklyUsedPct: 68,
          weeklyRemainingPct: 32,
          weeklyExternalUsedPct: 0,
          weeklyResetTime: RESET_WK_1,
          attributionMeta: { weekly: badMeta },
        },
      ],
    };
    const r = unstableTracker.evaluateAndDispatch({
      quotas: q,
      settings: baseSettings,
      nowMs: NOW_MS,
      notifyFn: (title, body) => unstableNotices.push({ title, body }),
    });
    assert.equal(r.triggered.length, 0);
  }
  assert.equal(unstableNotices.length, 0);
});

test('personal-quota reservation-tracker attaches attributionMeta without breaking existing tracking', () => {
  const tracker = createQuotaReservationTracker();
  const pools = new Map([
    [
      'Gemini',
      {
        poolKey: 'Gemini',
        poolLabel: 'Gemini',
        family: 'Gemini',
        has5h: true,
        hasWeekly: true,
        remainingFraction: 0.9,
        usedPct: 10,
        remainingPct: 90,
        resetTime: RESET_5H_1,
        weeklyRemainingFraction: 0.5,
        weeklyUsedPct: 50,
        weeklyRemainingPct: 50,
        weeklyResetTime: RESET_WK_1,
      },
    ],
  ]);
  tracker.updatePools({
    quotaPoolsMap: pools,
    poolCycleStats: new Map(),
    detectExternalUsage: true,
    quotaFetchedAtMs: NOW_MS,
    nowMs: NOW_MS,
  });
  const gem = pools.get('Gemini');
  assert.ok(gem.attributionMeta);
  assert.equal(gem.attributionMeta.weekly.hasBaseline, true);
  assert.equal(gem.attributionMeta.weekly.hasExternalUsage, true);
  assert.equal(gem.weeklyExternalUsedPct, 50);
});

test('personal-quota settings normalization, auto-enabling external detection, layout placement, and backup/restore', () => {
  assert.equal(DEFAULT_PERSONAL_QUOTA_ENABLED, false);
  assert.equal(DEFAULT_PERSONAL_QUOTA_SHARE_PCT, 50);
  assert.equal(DEFAULT_PERSONAL_QUOTA_SCOPE, 'weekly');
  assert.equal(DEFAULT_PERSONAL_QUOTA_WARN_THRESHOLD_PCT, 80);
  assert.equal(DEFAULT_PERSONAL_QUOTA_EXCEED_ALERT_ENABLED, true);
  assert.equal(DEFAULT_PERSONAL_QUOTA_DESKTOP_NOTIFY, true);
  assert.equal(DEFAULT_PERSONAL_QUOTA_SHOW_OTHERS, true);

  assert.equal(normalizePersonalQuotaSharePct(0), 1);
  assert.equal(normalizePersonalQuotaSharePct(150), 100);
  assert.equal(normalizePersonalQuotaSharePct(33.333), 33.33);
  assert.equal(normalizePersonalQuotaSharePct('65.5'), 65.5);
  assert.equal(normalizePersonalQuotaScope('5h'), '5h');
  assert.equal(normalizePersonalQuotaScope('both'), 'both');
  assert.equal(normalizePersonalQuotaScope('invalid'), 'weekly');
  assert.equal(normalizePersonalQuotaWarnThresholdPct(85.5), 85.5);

  // Layout resolution: off -> omitted; on -> right after quotas; hidden -> omitted
  assert.deepEqual(resolveEffectiveOverviewModules({ personalQuotaEnabled: false }), [
    'metrics',
    'context',
    'quotas',
    'live_tasks',
  ]);
  assert.deepEqual(resolveEffectiveOverviewModules({ personalQuotaEnabled: true }), [
    'metrics',
    'context',
    'quotas',
    'personal_quota',
    'live_tasks',
  ]);
  assert.deepEqual(
    resolveEffectiveOverviewModules({
      personalQuotaEnabled: true,
      overviewModuleConfigs: { personal_quota: { hidden: true } },
    }),
    ['metrics', 'context', 'quotas', 'live_tasks']
  );

  // Backup export & import roundtrip
  const exportedJson = buildExportableSettingsJson(
    makeSettings({
      personalQuotaEnabled: true,
      personalQuotaSharePct: 35.5,
      personalQuotaScope: 'both',
      personalQuotaWarnThresholdPct: 85,
      personalQuotaExceedAlertEnabled: false,
      personalQuotaDesktopNotify: false,
      personalQuotaShowOthers: false,
    })
  );
  const imported = parseImportedSettingsJson(exportedJson);
  assert.equal(imported.ok, true);
  assert.equal(imported.patch.personalQuotaEnabled, true);
  assert.equal(imported.patch.personalQuotaSharePct, 35.5);
  assert.equal(imported.patch.personalQuotaScope, 'both');
  assert.equal(imported.patch.personalQuotaWarnThresholdPct, 85);
  assert.equal(imported.patch.personalQuotaExceedAlertEnabled, false);
  assert.equal(imported.patch.personalQuotaDesktopNotify, false);
  assert.equal(imported.patch.personalQuotaShowOthers, false);

  // Backend executeSettingsAction auto-enables detectExternalQuotaUsage when enabling personalQuotaEnabled
  const h = backendHarness();
  const res = h.executeSettingsAction({
    personalQuotaEnabled: true,
    personalQuotaSharePct: 65,
  });
  assert.equal(res.ok, true);
  assert.equal(res.updated.personalQuotaEnabled, true);
  assert.equal(res.updated.detectExternalQuotaUsage, true);
  assert.equal(res.updated.personalQuotaSharePct, 65);
  h.cleanup?.();
});

test('personal-quota UI widget and settings config render normal, overage, waiting, collapse, and decimal inputs cleanly', async (t) => {
  const dom = createMockDom();
  const origDocument = globalThis.document;
  const origWindow = globalThis.window;
  globalThis.document = dom.document;
  globalThis.window = dom.window;
  t.after(() => {
    globalThis.document = origDocument;
    globalThis.window = origWindow;
  });
  setI18nLanguage('zh-CN');

  let collapsedCbVal = null;
  const widget = PersonalQuotaWidget({
    mode: 'overview',
    onToggleCollapsed: (val) => {
      collapsedCbVal = val;
    },
  });
  dom.document.body.appendChild(widget.el);

  // Render Case 1 (Gemini normal) + Case 3 (Claude overage)
  widget.refs.update({
    data: {
      settings: makeSettings({ personalQuotaSharePct: 65, personalQuotaWarnThresholdPct: 80 }),
      quotas: {
        meta: { hasOfficialData: true, isStale: false, fetchedAtMs: Date.now() },
        pools: [
          {
            poolKey: 'Gemini',
            poolLabel: 'Gemini',
            hasWeekly: true,
            weeklyUsedPct: 58,
            weeklyRemainingPct: 42,
            weeklyExternalUsedPct: 23,
            weeklyReservedPct: 3,
            weeklySafetyReviewUsedPct: 1,
            weeklyResetTime: RESET_WK_1,
            attributionMeta: { weekly: makeReadyMeta() },
          },
          {
            poolKey: 'Claude & GPT',
            poolLabel: 'Claude & GPT',
            hasWeekly: true,
            weeklyUsedPct: 80,
            weeklyRemainingPct: 20,
            weeklyExternalUsedPct: 10,
            weeklyResetTime: RESET_WK_1,
            attributionMeta: { weekly: makeReadyMeta() },
          },
        ],
      },
    },
  });

  assert.equal(widget.refs.shareBadgeEl.textContent, '分配比例 65%');
  assert.equal(widget.refs.estimatedBadgeEl.textContent, '估算');
  const groups = widget.refs.groupsListEl.children;
  assert.equal(groups.length, 2);

  // Check Gemini numbers
  const gemText = groups[0].textContent;
  assert.ok(gemText.includes('Gemini · 周限'));
  assert.ok(gemText.includes('31.0% / 65.0%'));
  assert.ok(gemText.includes('47.7%'));
  assert.ok(gemText.includes('剩余 34.0%'));
  assert.ok(gemText.includes('23.0% / 35.0%'));
  assert.ok(gemText.includes('65.7%'));
  assert.ok(gemText.includes('剩余 12.0%'));

  // Check Claude overage numbers & danger class & bar clamped to 100%
  const claudeText = groups[1].textContent;
  assert.ok(claudeText.includes('70.0% / 65.0%'));
  assert.ok(claudeText.includes('107.7%'));
  assert.ok(claudeText.includes('已超额 5.0%'));
  const claudeSelfFill = groups[1].querySelector('[data-pq-role="self"] .pq-fill');
  assert.equal(claudeSelfFill.classList.contains('tone-danger'), true);
  assert.equal(claudeSelfFill.style.getPropertyValue('--fill-w'), '100.00%');

  // Collapse button works; inline hide button is intentionally omitted to prevent misclicks
  widget.refs.collapseBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  assert.equal(collapsedCbVal, true);
  assert.equal(widget.refs.bodyEl.hasAttribute('hidden'), true);
  assert.equal(widget.refs.hideBtn, undefined);

  // Waiting state when external detection is disabled
  widget.refs.update({
    data: {
      settings: makeSettings({ detectExternalQuotaUsage: false }),
      quotas: {
        meta: { hasOfficialData: true, isStale: false, fetchedAtMs: Date.now() },
        pools: [
          {
            poolKey: 'Gemini',
            poolLabel: 'Gemini',
            hasWeekly: true,
            weeklyUsedPct: 40,
            weeklyRemainingPct: 60,
            weeklyResetTime: RESET_WK_1,
          },
        ],
      },
    },
  });
  assert.ok(widget.refs.groupsListEl.textContent.includes('等待估算'));
  assert.ok(widget.refs.groupsListEl.textContent.includes('检测非自用额度'));
  widget.destroy();

  // PersonalQuotaConfig settings UI check
  const savedPatches = [];
  const cfg = PersonalQuotaConfig({
    onSavePatch: async (patch) => {
      savedPatches.push(patch);
    },
  });
  dom.document.body.appendChild(cfg.el);
  cfg.refs.update({
    settings: makeSettings({
      personalQuotaEnabled: false,
      detectExternalQuotaUsage: false,
      personalQuotaSharePct: 50,
    }),
  });
  assert.equal(cfg.refs.configBoxEl.hasAttribute('hidden'), true);
  // Turn ON -> auto-includes detectExternalQuotaUsage: true and expands config box
  const onBtn = cfg.refs.enableToggle.el.querySelector('[data-seg-value="on"]');
  onBtn.dispatchEvent({ type: 'click', preventDefault() {}, stopPropagation() {} });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(cfg.refs.configBoxEl.hasAttribute('hidden'), false);
  assert.deepEqual(savedPatches[0], {
    personalQuotaEnabled: true,
    detectExternalQuotaUsage: true,
  });

  // Update with 65.5% -> derived other member shows 34.5%
  cfg.refs.update({
    settings: makeSettings({ personalQuotaSharePct: 65.5, detectExternalQuotaUsage: false }),
  });
  assert.equal(cfg.refs.otherShareHintEl.textContent, '其他成员 34.5%');
  assert.equal(cfg.refs.depWarnBannerEl.hasAttribute('hidden'), false);
  cfg.destroy();

  // Restore banner is visible even while PersonalQuotaConfig is collapsed when card is hidden
  const restorePatches = [];
  const cfgHidden = PersonalQuotaConfig({
    onSavePatch: async (patch) => {
      restorePatches.push(patch);
    },
  });
  dom.document.body.appendChild(cfgHidden.el);
  cfgHidden.refs.update({
    settings: makeSettings({
      personalQuotaEnabled: true,
      overviewModuleConfigs: { personal_quota: { hidden: true } },
    }),
  });
  assert.equal(cfgHidden.refs.configBoxEl.hasAttribute('hidden'), true);
  assert.equal(cfgHidden.refs.restoreCardRowEl.hasAttribute('hidden'), false);
  cfgHidden.refs.restoreCardBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(cfgHidden.refs.restoreCardRowEl.hasAttribute('hidden'), true);
  assert.deepEqual(restorePatches[0], { overviewModuleConfigs: {} });
  cfgHidden.destroy();
});

test('Case 10: Mid-cycle weekly reset with unchanged resetTimeMs anchors pre-reset cost baseline so other member usage is detected', () => {
  let persisted = null;
  const makeTracker = () =>
    createQuotaReservationTracker({
      loadState: () => (persisted ? structuredClone(persisted) : null),
      saveState: (payload) => {
        persisted = structuredClone(payload);
      },
      persistMinIntervalMs: 0,
    });

  const tracker1 = makeTracker();
  const RESET_WK = Date.parse('2026-12-31T02:26:13.000Z');
  const RESET_5H_1 = Date.parse('2026-12-28T23:00:00.000Z');
  const RESET_5H_2 = Date.parse('2026-12-29T10:00:00.000Z');
  const RESET_5H_3 = Date.parse('2026-12-30T04:50:00.000Z');
  const T0 = Date.parse('2026-12-28T18:00:00.000Z');

  const runTick = (tracker, { nowMs, reset5hMs, resetWkMs, used5h, usedWk, cost5h, costWk, calls5h, callsWk, modelCostsWk, lastActMs }) => {
    const poolsMap = new Map([
      [
        'Gemini',
        {
          poolKey: 'Gemini',
          poolLabel: 'Gemini',
          has5h: true,
          hasWeekly: true,
          usedPct: used5h,
          remainingPct: 100 - used5h,
          remainingFraction: (100 - used5h) / 100,
          resetTime: new Date(reset5hMs).toISOString(),
          weeklyUsedPct: usedWk,
          weeklyRemainingPct: 100 - usedWk,
          weeklyRemainingFraction: (100 - usedWk) / 100,
          weeklyResetTime: new Date(resetWkMs).toISOString(),
        },
      ],
    ]);
    const statsMap = new Map([
      [
        'Gemini',
        {
          cycle5h: { calls: calls5h, costUsd: cost5h, unpricedCalls: 0, tokens: calls5h * 100_000 },
          cycleWeekly: { calls: callsWk, costUsd: costWk, unpricedCalls: 0, tokens: callsWk * 100_000 },
          exactCost5hUsd: cost5h,
          exactCostWeeklyUsd: costWk,
          modelCosts5h: cost5h > 0 ? { 'Gemini Neon': cost5h } : {},
          modelCostsWeekly: modelCostsWk || (costWk > 0 ? { 'Gemini Neon': costWk } : {}),
          recent10m: { lastActivityMs: lastActMs, activeSessionCount: lastActMs === nowMs ? 1 : 0, costUsd: 0 },
        },
      ],
    ]);
    tracker.updatePools({
      endpointId: 'local',
      accountScope: 'family@example.com',
      planTier: 'ultra-5x',
      quotaPoolsMap: poolsMap,
      poolCycleStats: statsMap,
      detectExternalUsage: true,
      quotaFetchedAtMs: nowMs,
      nowMs,
    });
    return poolsMap.get('Gemini');
  };

  // Calibrate ultra-5x rates (~0.6667%/usd 5h, ~0.1667%/usd weekly) while building $170 prior weekly spend (~28.33%)
  let c5 = 0;
  let cw = 160;
  let u5 = 0;
  let uw = 26.67;
  runTick(tracker1, {
    nowMs: T0,
    reset5hMs: RESET_5H_1,
    resetWkMs: RESET_WK,
    used5h: u5,
    usedWk: uw,
    cost5h: c5,
    costWk: cw,
    calls5h: 0,
    callsWk: 1900,
    modelCostsWk: { 'Gemini Neon': 140, 'Gemini Helium': 20 },
    lastActMs: T0,
  });
  for (let i = 1; i <= 10; i += 1) {
    const ts = T0 + i * 20_000;
    c5 += 1.0;
    cw += 1.0;
    u5 = +(u5 + 0.6667).toFixed(4);
    uw = +(uw + 0.1667).toFixed(4);
    runTick(tracker1, {
      nowMs: ts,
      reset5hMs: RESET_5H_1,
      resetWkMs: RESET_WK,
      used5h: u5,
      usedWk: uw,
      cost5h: c5,
      costWk: cw,
      calls5h: i,
      callsWk: 1900 + i,
      modelCostsWk: { 'Gemini Neon': 140 + i, 'Gemini Helium': 20 },
      lastActMs: ts,
    });
  }
  // At this point: weekly usedPct = 28.337%, cumulative weekly cost = $170 (pre-reset)

  // Mid-cycle official reset: Google zeroes weekly quota to 0% WITHOUT changing RESET_WK!
  // Local poolCycleStats still sums from RESET_WK - 7d, so raw costWk stays $170.
  const T_MID_RESET = T0 + 4 * 3600_000;
  runTick(tracker1, {
    nowMs: T_MID_RESET,
    reset5hMs: RESET_5H_2,
    resetWkMs: RESET_WK,
    used5h: 0,
    usedWk: 0,
    cost5h: 0,
    costWk: 170,
    calls5h: 0,
    callsWk: 1910,
    modelCostsWk: { 'Gemini Neon': 150, 'Gemini Helium': 20 },
    lastActMs: T0 + 200_000,
  });
  tracker1.flush(T_MID_RESET);

  // Verify persisted v1.6.7 native cycleBaseline captured pre-reset $170 cost
  const wkBucket = persisted.buckets['local::family@example.com::Gemini::weekly'];
  assert.ok(wkBucket.cycleBaseline, 'expected native cycleBaseline on mid-cycle reset');
  assert.equal(wkBucket.cycleBaseline.costUsd, 170);
  assert.equal(wkBucket.cycleBaseline.calls, 1910);
  assert.equal(wkBucket.lastCycleCostUsd, 0);

  // Simulate restart (rehydrating persisted baseline), then local user spends $30 (~5% weekly)
  const tracker2 = makeTracker();
  const T_LOCAL = T_MID_RESET + 2 * 3600_000;
  runTick(tracker2, {
    nowMs: T_LOCAL,
    reset5hMs: RESET_5H_2,
    resetWkMs: RESET_WK,
    used5h: 20.0,
    usedWk: 5.0,
    cost5h: 30,
    costWk: 200,
    calls5h: 100,
    callsWk: 2010,
    modelCostsWk: { 'Gemini Neon': 180, 'Gemini Helium': 20 },
    lastActMs: T_LOCAL,
  });

  // Next morning: user is idle (5h cost = $0, weekly raw cost stays $200),
  // other family member burns 12% of 5h and 24% of weekly (total weekly -> 29.0%).
  const T_EXT_1 = T_LOCAL + 12 * 3600_000;
  runTick(tracker2, {
    nowMs: T_EXT_1,
    reset5hMs: RESET_5H_3,
    resetWkMs: RESET_WK,
    used5h: 0,
    usedWk: 5.0,
    cost5h: 0,
    costWk: 200,
    calls5h: 0,
    callsWk: 2010,
    modelCostsWk: { 'Gemini Neon': 180, 'Gemini Helium': 20 },
    lastActMs: T_LOCAL,
  });
  const afterExt = runTick(tracker2, {
    nowMs: T_EXT_1 + 30 * 60_000,
    reset5hMs: RESET_5H_3,
    resetWkMs: RESET_WK,
    used5h: 12.0,
    usedWk: 29.0,
    cost5h: 0,
    costWk: 200,
    calls5h: 0,
    callsWk: 2010,
    modelCostsWk: { 'Gemini Neon': 180, 'Gemini Helium': 20 },
    lastActMs: T_LOCAL,
  });

  // External usage MUST be detected (~24% on weekly, ~12% on 5h), NOT masked to 0%!
  assert.ok(afterExt.externalUsedPct >= 11.5, `expected 5h external >= 11.5, got ${afterExt.externalUsedPct}`);
  assert.ok(afterExt.weeklyExternalUsedPct >= 23.0, `expected weekly external >= 23.0, got ${afterExt.weeklyExternalUsedPct}`);

  const pqEval = evaluatePersonalQuotaPools(
    { meta: { hasOfficialData: true, isStale: false, fetchedAtMs: T_EXT_1 + 30 * 60_000 }, pools: [afterExt] },
    makeSettings({ personalQuotaSharePct: 65 }),
    { nowMs: T_EXT_1 + 30 * 60_000 }
  );
  const wkItem = pqEval.entries.find((e) => e.poolKey === 'Gemini' && e.windowKind === 'weekly');
  assert.equal(wkItem.reliability, 'ready');
  assert.ok(wkItem.metrics.selfUsed <= 6.0, `expected selfUsed <= 6%, got ${wkItem.metrics.selfUsed}`);
  assert.ok(wkItem.metrics.otherUsed >= 23.0, `expected otherUsed >= 23%, got ${wkItem.metrics.otherUsed}`);

  // When official 7-day resetTimeMs later shifts forward, baseline clears back to 0
  const RESET_WK_NEXT = RESET_WK + 7 * 86400_000;
  const T_NEXT_WK = RESET_WK + 60_000;
  runTick(tracker2, {
    nowMs: T_NEXT_WK,
    reset5hMs: RESET_5H_3 + 24 * 3600_000,
    resetWkMs: RESET_WK_NEXT,
    used5h: 0,
    usedWk: 0,
    cost5h: 0,
    costWk: 0,
    calls5h: 0,
    callsWk: 0,
    modelCostsWk: {},
    lastActMs: T_LOCAL,
  });
  tracker2.flush(T_NEXT_WK);
  const wkBucketAfterRealReset = persisted.buckets['local::family@example.com::Gemini::weekly'];
  assert.equal(wkBucketAfterRealReset.cycleBaseline || null, null);
});
