/**
 * @fileoverview Sidecar Webview 与主窗口双栖桥接共享的 API 路由分发与运行时引导层。
 *
 * 与 `sidecar_sdk` 完全解耦，使同一套遥测聚合、偏好持久化、云端目录同步与自更新逻辑可同时服务于：
 * 1. Antigravity 2.0 客户端右侧辅助栏 (`main.mjs` -> `SidecarApp`)；
 * 2. Antigravity IDE / 2.0 后台守护桥接进程 (`mcp-entry.mjs` -> `bridge-daemon.mjs`)。
 */

import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { BRIDGE_API_ROUTE_DEFS, LOCAL_ENDPOINT_ID } from '../../shared/window-bridge-protocol.mjs';
import { isPromptCacheAutoCompactGateOpen } from '../../shared/settings-normalization.mjs';
import { buildPromptCacheCycleKey } from '../../shared/telemetry-display-rules.mjs';
import {
  bootBundleVersion,
  executePromptCacheAutoCompactAction,
  executePromptCacheCompactCycle,
  executeQuotaReservationLogAction,
  executeRebuildCacheAction,
  executeTelemetryAction,
  getPromptCacheAutoCompactSnapshot,
} from './telemetry.mjs';
import { getCompletedTelemetrySnapshot, tryBuildFastConversationPayload } from '../telemetry/fast-scopes.mjs';
import { clearTelemetryBuilderMemo } from '../telemetry/service.mjs';
import { findTrajectoryCacheEntry } from '../telemetry/steps.mjs';
import { extractLiveActivity } from '../metrics/activity.mjs';
import { readCachedActiveBackgroundTasks } from '../scanner/incremental-activity.mjs';
import { probeLocalRunningLiveTailSteps } from '../scanner/live-tail-probe.mjs';
import { readLocalSummarySnapshot } from '../storage/sqlite/native-summary.mjs';
import { readLocalSqliteLiveTail } from '../storage/sqlite/native-live.mjs';
import { ensureCliStatusLineConfigured } from '../cli/install.mjs';
import { ensureCliUsageHookConfigured } from '../cli/usage-hook-config.mjs';
import { ensureLsEndpointDiscovered } from '../upstream/discovery.mjs';
import {
  buildEndpointErrorResponse,
  isTrueRemoteEndpoint,
  resolveActionEndpoint,
} from '../upstream/endpoints.mjs';
import { callLsRpc } from '../upstream/rpc.mjs';
import { executeAccountCredentialAction } from './accounts.mjs';
import {
  executeBridgeRelaunchAction,
  executeCliStatusLineAction,
  executeHostI18nGetAction,
  executeHostI18nPostAction,
  executeModelContextWindowAction,
  executeResetSettingsAction,
  executeSettingsAction,
} from './settings.mjs';
import {
  executeNetworkProxyGetAction,
  executeNetworkProxyPostAction,
} from './network-proxy.mjs';
import {
  executeDeveloperRadarGetAction,
  executeDeveloperRadarPostAction,
} from './developer-radar.mjs';
import {
  executeSessionMigrationCatalogAction,
  executeSessionMigrationMigrateAction,
  executeSessionsCleanupPreviewAction,
  executeSessionsDeleteAction,
  executeSessionsListAction,
  executeSessionsRedactLedgerAction,
  executeSessionsRevealAction,
  executeSessionsSearchAction,
} from './sessions.mjs';
import { getCloudStatus, pluginUpdateState, readInstalledPluginVersion, rebuildActiveCatalog } from '../pricing/catalog.mjs';
import { getEffectiveHostTheme, recordPreloadHostTheme } from '../host/theme-store.mjs';
import { startSmartAwakeMonitor, waitForSmartAwakeSettled } from '../host/smart-awake.mjs';
import { isAccountSwitchFeatureActive } from '../settings/schema.mjs';
import { isPlainObject, readLocalAsync } from '../core/http-helpers.mjs';
import { loadSettings } from '../settings/store.mjs';
import { getActiveProductDataRoots, lsRuntimeEndpoint } from '../core/environment.mjs';
import {
  cleanupStaleUpdateStagingDirs,
  performPluginUpdate,
  scheduleSidecarRestart,
  setSidecarRestartHandler,
  syncCloudCatalog,
} from '../updater/plugin-updater.mjs';
import {
  inspectPluginInstallHealth,
  isPluginUpdateBusy,
  recoverStagedGitFastForwardUpdate,
} from '../updater/staged-apply.mjs';
import { revealLocalExportFile, writeLocalExportFile } from './local-files.mjs';
import { startDefaultWindowBridge } from '../bridge/controller.mjs';
import { sanitizeRouteCascadeId } from '../bridge/targets.mjs';
import { syncFxRates } from '../pricing/fx-rates.mjs';
import { warmAccountPublicListCache } from '../accounts/actions.mjs';

export async function executeCloudSyncAction() {
  const cloudStatus = await syncCloudCatalog({ force: true });
  clearTelemetryBuilderMemo();
  return {
    status: 200,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify({ ok: !cloudStatus.lastSyncError, cloudStatus }),
  };
}

export async function executeFxSyncAction(opts = {}) {
  const syncFn = typeof opts?.syncFxRatesFn === 'function' ? opts.syncFxRatesFn : syncFxRates;
  const fxStatus = await syncFn({ force: true });
  clearTelemetryBuilderMemo();
  return {
    status: 200,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify({ ok: !fxStatus.lastError, fxStatus }),
  };
}

const PLUGIN_UPDATE_ACCEPT_GRACE_MS = 150;

export async function executePluginUpdateAction() {
  const startedAtMs = Date.now();
  const previousVersion = readInstalledPluginVersion();
  const wasAlreadyUpdating = Boolean(pluginUpdateState.isUpdating || isPluginUpdateBusy());
  const updatePromise = performPluginUpdate({ isAuto: false });
  const raceResult = await Promise.race([
    updatePromise.then((result) => ({ settled: true, result })),
    new Promise((resolve) => setTimeout(() => resolve({ settled: false }), PLUGIN_UPDATE_ACCEPT_GRACE_MS)),
  ]);
  if (raceResult.settled && !raceResult.result?.inProgress) {
    return {
      status: 200,
      contentType: 'application/json',
      headers: { 'Cache-Control': 'no-store' },
      body: JSON.stringify({
        ...raceResult.result,
        cloudStatus: getCloudStatus({ updateChannel: loadSettings()?.pluginUpdateChannel }),
      }),
    };
  }
  if (!raceResult.settled) {
    updatePromise.catch(() => {});
  }
  const alreadyUpdating = Boolean(
    wasAlreadyUpdating || (raceResult.settled && raceResult.result?.inProgress)
  );
  const statusNow = getCloudStatus({ updateChannel: loadSettings()?.pluginUpdateChannel });
  return {
    status: 202,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify({
      ok: true,
      accepted: true,
      inProgress: true,
      ...(alreadyUpdating ? { alreadyUpdating: true } : {}),
      previousVersion,
      currentVersion: statusNow.currentPluginVersion || previousVersion,
      startedAtMs,
      message: alreadyUpdating
        ? raceResult.result?.message || '已有插件更新任务正在后台执行…'
        : '正在后台执行插件更新…',
      cloudStatus: { ...statusNow, isUpdating: true },
    }),
  };
}

export function executeExportFileAction(data, opts = {}) {
  const result = writeLocalExportFile(data || {}, {
    ...(opts?.exportDir ? { overrideDir: opts.exportDir } : {}),
    ...(opts?.homeDir ? { homeDir: opts.homeDir } : {}),
    ...(opts?.fallbackDataDir ? { fallbackDataDir: opts.fallbackDataDir } : {}),
  });
  return {
    status: Number(result.status || (result.ok ? 200 : 400)),
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify(result),
  };
}

export function executeRevealFileAction(data, opts = {}) {
  const result = revealLocalExportFile(data?.filePath, {
    ...(opts?.platform ? { platform: opts.platform } : {}),
    ...(typeof opts?.spawnFn === 'function' ? { spawnFn: opts.spawnFn } : {}),
  });
  return {
    status: Number(result.status || (result.ok ? 200 : 400)),
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify(result),
  };
}

async function executeManualPromptCacheCompactAction(data, opts) {
  const epCtx = resolveActionEndpoint(data, opts);
  if (!epCtx.ok) return buildEndpointErrorResponse(epCtx);
  const respond = (status, payload) => ({
    status,
    contentType: 'application/json',
    headers: { 'Cache-Control': 'no-store' },
    body: JSON.stringify(payload),
  });
  const skip = (status, reason) => respond(status, { ok: false, status: 'skipped', reason });
  if (epCtx.isRemote || epCtx.isTrueRemote) return skip(403, 'remote_not_supported');
  const settings = loadSettings();
  if (!isPromptCacheAutoCompactGateOpen(settings)) {
    return respond(403, { ok: false, status: 'blocked', error: 'riskNotAccepted', reason: 'risk_not_accepted' });
  }
  const cascadeId = typeof data.cascadeId === 'string' ? sanitizeRouteCascadeId(data.cascadeId) : '';
  if (!cascadeId) return skip(400, 'missing_cascade_id');

  const cidLower = cascadeId.toLowerCase();
  const conversations = getCompletedTelemetrySnapshot(LOCAL_ENDPOINT_ID)?.sessions?.conversations || [];
  const matchesTarget = (session) => session.cascadeId.toLowerCase() === cidLower;
  const main = conversations.find(matchesTarget);
  if (
    main?.isSubagent || main?.isSideQuestion ||
    (!main && conversations.some((c) => c.subagents?.some(matchesTarget)))
  ) {
    return skip(409, 'not_main_session');
  }
  const isBusy = (session) => session.isRunning || /(?:^|_)(?:RUNNING|CANCELL?ING)$/i.test(session.status);
  if (main && (isBusy(main) || main.subagents?.some(isBusy))) return skip(409, 'running');

  const cachedTouchMs = main && tryBuildFastConversationPayload(cascadeId)?.activeConversation?.promptCache?.lastTouchMs;
  const lastTouchMs = Number.isFinite(data.lastTouchMs) && data.lastTouchMs > 0 ? Math.floor(data.lastTouchMs) : 0;
  if (main && lastTouchMs) {
    const latestMs = cachedTouchMs ||
      findTrajectoryCacheEntry(cascadeId)?.steps?.findLast((step) => !step.isReverted)?.createdAtMs;
    if (latestMs > lastTouchMs) return skip(409, 'stale_target');
  }

  let cycleKey = buildPromptCacheCycleKey(cidLower, lastTouchMs || cachedTouchMs);
  if (!cycleKey) {
    // 下发成功会清空遥测快照，刷新前的重复点击仍需命中原周期。
    const { lastResult } = getPromptCacheAutoCompactSnapshot({ cascadeId }, settings);
    cycleKey = lastResult?.status === 'triggered' ? lastResult.cycleKey : `${cidLower}:manual`;
  }
  if (lsRuntimeEndpoint.addr === 'test.invalid' && !opts?.dispatchCompactFn) {
    return respond(200, { ok: false, status: 'skipped_test_env', reason: 'skipped_test_env', cycleKey, cascadeId });
  }
  const result = await executePromptCacheCompactCycle(
    { cycleKey, cascadeId, lastTouchMs: lastTouchMs || cachedTouchMs },
    { manual: true, dispatchCompactFn: opts?.dispatchCompactFn }
  );
  if (result.status === 'already_handled') return respond(200, result);
  return respond(200, { ...result, ok: result.status === 'triggered', cycleKey, cascadeId });
}

const BRIDGE_ROUTE_LOOKUP = new Map(
  BRIDGE_API_ROUTE_DEFS.map((r) => [`${r.method}:${r.path}`, r.action])
);

export async function dispatchBridgeApiRequest(pathname, method, data, opts = undefined) {
  const action = BRIDGE_ROUTE_LOOKUP.get(`${String(method || '').toUpperCase()}:${pathname}`);
  switch (action) {
    case 'telemetry':
      return executeTelemetryAction(data, opts);
    case 'settings':
      if (isPlainObject(data) && data.__bridgeAction === 'relaunch') {
        return executeBridgeRelaunchAction(data);
      }
      if (isPlainObject(data) && typeof data.__cliStatusLineAction === 'string') {
        return executeCliStatusLineAction(data.__cliStatusLineAction);
      }
      if (isPlainObject(data) && data.__sessionMigrationAction === 'catalog') {
        return executeSessionMigrationCatalogAction(data, opts);
      }
      if (isPlainObject(data) && data.__sessionMigrationAction === 'migrate') {
        return executeSessionMigrationMigrateAction(data.payload || data, opts);
      }
      if (isPlainObject(data) && typeof data.__sessionManagerAction === 'string') {
        const smPayload = isPlainObject(data.payload) ? data.payload : data;
        if (data.__sessionManagerAction === 'list') {
          return executeSessionsListAction(smPayload, opts);
        }
        if (data.__sessionManagerAction === 'cleanup_preview') {
          return executeSessionsCleanupPreviewAction(smPayload, opts);
        }
        if (data.__sessionManagerAction === 'delete') {
          return executeSessionsDeleteAction(smPayload, opts);
        }
        if (data.__sessionManagerAction === 'redact_ledger') {
          return executeSessionsRedactLedgerAction(smPayload, opts);
        }
        if (data.__sessionManagerAction === 'reveal') {
          return executeSessionsRevealAction(smPayload, opts);
        }
        if (data.__sessionManagerAction === 'search') {
          return executeSessionsSearchAction(smPayload, opts);
        }
      }
      if (isPlainObject(data) && data.__exportFileAction === 'save') {
        return executeExportFileAction(data.payload || data, opts);
      }
      if (isPlainObject(data) && data.__exportFileAction === 'reveal') {
        return executeRevealFileAction(data.payload || data, opts);
      }
      if (isPlainObject(data) && data.__quotaReservationAction === 'log') {
        return executeQuotaReservationLogAction();
      }
      if (isPlainObject(data) && typeof data.__hostI18nAction === 'string') {
        if (data.__hostI18nAction === 'get') {
          return executeHostI18nGetAction(opts);
        }
        return executeHostI18nPostAction(
          { ...(isPlainObject(data.payload) ? data.payload : {}), action: data.__hostI18nAction },
          opts
        );
      }
      if (isPlainObject(data) && typeof data.__networkProxyAction === 'string') {
        if (data.__networkProxyAction === 'get') {
          return executeNetworkProxyGetAction(data.payload || data, opts);
        }
        return executeNetworkProxyPostAction(
          { ...(isPlainObject(data.payload) ? data.payload : {}), action: data.__networkProxyAction },
          opts
        );
      }
      if (isPlainObject(data) && typeof data.__developerRadarAction === 'string') {
        if (data.__developerRadarAction === 'get') {
          return executeDeveloperRadarGetAction(data.payload || data, opts);
        }
        return executeDeveloperRadarPostAction(
          { ...(isPlainObject(data.payload) ? data.payload : {}), action: data.__developerRadarAction },
          opts
        );
      }
      if (isPlainObject(data) && data.__fxAction === 'sync') {
        return executeFxSyncAction(opts);
      }
      if (isPlainObject(data) && data.__hostThemeAction === 'cache') {
        const saved = recordPreloadHostTheme(data.payload);
        return {
          status: 200,
          contentType: 'application/json',
          headers: { 'Cache-Control': 'no-store' },
          body: JSON.stringify({
            ok: Boolean(saved),
            hostTheme: saved || getEffectiveHostTheme(),
          }),
        };
      }
      {
        const hasSmartAwakeMutation =
          isPlainObject(data) && Object.keys(data).some((k) => k.startsWith('smartAwake'));
        const hasExplicitEndpoint =
          opts?.endpointId !== undefined ||
          (isPlainObject(data) && data.endpointId !== undefined);
        if (hasSmartAwakeMutation && hasExplicitEndpoint) {
          const epRes = resolveActionEndpoint(data, opts);
          if (!epRes?.ok) return buildEndpointErrorResponse(epRes);
          if (isTrueRemoteEndpoint(epRes.endpoint)) {
            return {
              status: 403,
              contentType: 'application/json',
              headers: { 'Cache-Control': 'no-store' },
              body: JSON.stringify({
                ok: false,
                error: 'Smart Awake settings are only available on the local host',
                errorCode: 'unsupported_remote',
              }),
            };
          }
        }
        const res = executeSettingsAction(data);
        if (
          res?.ok &&
          hasSmartAwakeMutation &&
          typeof waitForSmartAwakeSettled === 'function'
        ) {
          await waitForSmartAwakeSettled(500);
        }
        return res;
      }
    case 'accounts_get':
      return executeAccountCredentialAction(undefined, opts);
    case 'accounts_update':
      return executeAccountCredentialAction(data, opts);
    case 'context_window':
      return executeModelContextWindowAction(data, opts);
    case 'settings_reset': {
      const hasExplicitEndpoint =
        opts?.endpointId !== undefined ||
        (isPlainObject(data) && data.endpointId !== undefined);
      let isRemoteReset = false;
      if (hasExplicitEndpoint) {
        const epRes = resolveActionEndpoint(data, opts);
        if (!epRes?.ok) return buildEndpointErrorResponse(epRes);
        isRemoteReset = isTrueRemoteEndpoint(epRes.endpoint);
      }
      const preserveSmartAwake = Boolean(opts?.preserveSmartAwake || isRemoteReset);
      const res = executeResetSettingsAction({ preserveSmartAwake });
      if (res?.ok && !preserveSmartAwake && typeof waitForSmartAwakeSettled === 'function') {
        await waitForSmartAwakeSettled(500);
      }
      return res;
    }
    case 'cache_rebuild':
      return executeRebuildCacheAction(data, opts);
    case 'cloud_sync':
      return executeCloudSyncAction();
    case 'fx_sync':
      return executeFxSyncAction(opts);
    case 'plugin_update':
      return executePluginUpdateAction();
    case 'bridge_relaunch':
      return executeBridgeRelaunchAction(data);
    case 'session_migration_catalog':
      return executeSessionMigrationCatalogAction(data, opts);
    case 'session_migration_migrate':
      return executeSessionMigrationMigrateAction(data, opts);
    case 'export_file':
      return executeExportFileAction(data, opts);
    case 'reveal_file':
      return executeRevealFileAction(data, opts);
    case 'quota_reservation_log':
      return executeQuotaReservationLogAction();
    case 'host_i18n_get':
      return executeHostI18nGetAction(opts);
    case 'host_i18n_action':
      return executeHostI18nPostAction(data, opts);
    case 'network_proxy_get':
      return executeNetworkProxyGetAction(data, opts);
    case 'network_proxy_action':
      return executeNetworkProxyPostAction(data, opts);
    case 'developer_radar_get':
      return executeDeveloperRadarGetAction(data, opts);
    case 'developer_radar_action':
      return executeDeveloperRadarPostAction(data, opts);
    case 'sessions_list_page':
      return executeSessionsListAction({ ...data, stream: true }, opts);
    case 'sessions_list':
      return executeSessionsListAction(data, opts);
    case 'sessions_search':
      return executeSessionsSearchAction(data, opts);
    case 'sessions_cleanup_preview':
      return executeSessionsCleanupPreviewAction(data, opts);
    case 'sessions_delete':
      return executeSessionsDeleteAction(data, opts);
    case 'sessions_redact_ledger':
      return executeSessionsRedactLedgerAction(data, opts);
    case 'sessions_reveal':
      return executeSessionsRevealAction(data, opts);
    case 'prompt_cache_auto_compact':
      if (String(data?.action || '').trim().toLowerCase() === 'compact_now') {
        return executeManualPromptCacheCompactAction(data, opts);
      }
      return executePromptCacheAutoCompactAction(data, opts);
    default:
      return {
        status: 404,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Not found' }),
      };
  }
}

const SMART_AWAKE_STALE_LOCAL_RUNNING_MAX_AGE_MS = 10 * 60_000;
const SMART_AWAKE_PROBE_BUDGET_MS = 1500;
const SMART_AWAKE_PROBE_SQLITE_OPTS = Object.freeze({ busyTimeoutMs: 50, maxAttempts: 1 });
const SMART_AWAKE_BG_TASK_ACTIVITY = Object.freeze({
  phase: 'working',
  actionKey: 'background_task',
  waitingApproval: false,
});

function resolveLocalConversationDbMeta(cid, roots) {
  for (const root of roots) {
    if (!root) continue;
    const candidate = join(root, 'conversations', `${cid}.db`);
    if (!existsSync(candidate)) continue;
    let mtimeMs = 0;
    let size = 0;
    let walMtimeMs = 0;
    let walSize = 0;
    try {
      const st = statSync(candidate);
      mtimeMs = Number(st.mtimeMs || 0);
      size = Number(st.size || 0);
    } catch {
      // 忽略瞬间并发删除
    }
    try {
      const walSt = statSync(`${candidate}-wal`);
      walMtimeMs = Number(walSt.mtimeMs || 0);
      walSize = Number(walSt.size || 0);
    } catch {
      // 无 WAL 文件属正常情况
    }
    return {
      dbPath: candidate,
      mtimeMs: Math.max(mtimeMs, walMtimeMs),
      diskFileSig: `${size}:${Math.trunc(mtimeMs)}:${walSize}:${Math.trunc(walMtimeMs)}`,
    };
  }
  return { dbPath: '', mtimeMs: 0, diskFileSig: '' };
}

function readLocalRunningActivityForCid(cid, lastModifiedMs, dbMeta) {
  if (!dbMeta?.dbPath) return extractLiveActivity([], true, lastModifiedMs);
  const tail = readLocalSqliteLiveTail(dbMeta.dbPath, 16, SMART_AWAKE_PROBE_SQLITE_OPTS);
  return extractLiveActivity(Array.isArray(tail?.steps) ? tail.steps : [], true, lastModifiedMs);
}

function parseRpcSummaryModifiedMs(summary) {
  const raw = summary?.lastModifiedTime ?? summary?.lastModifiedMs ?? summary?.updatedAt;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

/**
 * 轻量探测本机运行中的会话状态（不进入完整遥测、配额、安全扫描、自动切号或 CLI 写盘链路）。
 */
export async function probeLocalRunningConversationsForSmartAwake() {
  const startedMs = Date.now();
  const snapshot = getCompletedTelemetrySnapshot(LOCAL_ENDPOINT_ID);
  const snapshotAgeMs = startedMs - Number(snapshot?.completedAtMs || 0);
  if (snapshot && snapshotAgeMs >= 0 && snapshotAgeMs < 12000) {
    const list = Array.isArray(snapshot.runningConversations) ? snapshot.runningConversations : [];
    return list.filter((c) => !c?.isCloud);
  }
  const localSummaries = readLocalSummarySnapshot(null, SMART_AWAKE_PROBE_SQLITE_OPTS);
  if (localSummaries?.available && localSummaries.byId instanceof Map) {
    const roots = getActiveProductDataRoots();
    const sideQuestionParents = localSummaries.sideQuestionParents || {};
    const runningRoots = new Map();
    const runningChildrenByParent = new Map();
    const dbMetaByCid = new Map();
    const getDbMeta = (cid) => {
      if (!dbMetaByCid.has(cid)) dbMetaByCid.set(cid, resolveLocalConversationDbMeta(cid, roots));
      return dbMetaByCid.get(cid);
    };

    for (const [cid, entry] of localSummaries.byId.entries()) {
      if (!entry || entry.killed) continue;
      if (Date.now() - startedMs >= SMART_AWAKE_PROBE_BUDGET_MS) return null;

      let activeMode = '';
      let dbMeta = null;
      if (entry.status === 'CASCADE_RUN_STATUS_RUNNING') {
        dbMeta = getDbMeta(cid);
        const latestTouchMs = Math.max(dbMeta.mtimeMs || 0, Number(entry.lastModifiedMs || 0));
        if (
          latestTouchMs > 0 &&
          startedMs - latestTouchMs <= SMART_AWAKE_STALE_LOCAL_RUNNING_MAX_AGE_MS
        ) {
          activeMode = 'running';
        }
      }
      if (!activeMode && entry.notFullyIdle) {
        dbMeta = dbMeta || getDbMeta(cid);
        if (dbMeta.dbPath) {
          const bgTasks = readCachedActiveBackgroundTasks(
            cid,
            dbMeta.dbPath,
            dbMeta.diskFileSig,
            SMART_AWAKE_PROBE_SQLITE_OPTS
          );
          if (bgTasks.length > 0) activeMode = 'bg_task';
        }
      }
      if (!activeMode) continue;

      const parentId = String(
        entry.parentConversationId || sideQuestionParents[cid]?.parentConversationId || ''
      )
        .trim()
        .toLowerCase();
      const record = { cid, entry, activeMode, dbMeta };
      if (parentId && parentId !== cid) {
        const list = runningChildrenByParent.get(parentId) || [];
        list.push(record);
        runningChildrenByParent.set(parentId, list);
      } else {
        runningRoots.set(cid, record);
      }
    }

    const resolveActivity = ({ cid, entry, activeMode, dbMeta }) => {
      if (activeMode === 'bg_task') return SMART_AWAKE_BG_TASK_ACTIVITY;
      return readLocalRunningActivityForCid(cid, Number(entry.lastModifiedMs || 0), dbMeta);
    };

    const out = [];
    const seenRootIds = new Set();
    for (const [rootCid, record] of runningRoots.entries()) {
      if (Date.now() - startedMs >= SMART_AWAKE_PROBE_BUDGET_MS) return null;
      seenRootIds.add(rootCid);
      const childItems = runningChildrenByParent.get(rootCid) || [];
      const subagents = [];
      for (const childRec of childItems) {
        if (Date.now() - startedMs >= SMART_AWAKE_PROBE_BUDGET_MS) return null;
        subagents.push({
          cascadeId: childRec.cid,
          isRunning: true,
          liveActivity: resolveActivity(childRec),
        });
      }
      out.push({
        cascadeId: rootCid,
        isCloud: false,
        isMainRunning: true,
        isRunning: true,
        mainActivity: resolveActivity(record),
        subagents,
      });
    }
    for (const [parentId, childItems] of runningChildrenByParent.entries()) {
      if (seenRootIds.has(parentId)) continue;
      if (Date.now() - startedMs >= SMART_AWAKE_PROBE_BUDGET_MS) return null;
      const subagents = [];
      for (const childRec of childItems) {
        if (Date.now() - startedMs >= SMART_AWAKE_PROBE_BUDGET_MS) return null;
        subagents.push({
          cascadeId: childRec.cid,
          isRunning: true,
          liveActivity: resolveActivity(childRec),
        });
      }
      out.push({
        cascadeId: parentId,
        isCloud: false,
        isMainRunning: false,
        isRunning: true,
        mainActivity: null,
        subagents,
      });
    }
    return out;
  }

  const rpcRes = await callLsRpc('GetAllCascadeTrajectories', {}, 4000).catch(() => null);
  const summaries = rpcRes?.trajectorySummaries;
  if (!summaries || typeof summaries !== 'object') return null;
  const rawRunning = [];
  for (const [cid, summary] of Object.entries(summaries)) {
    if (
      !summary ||
      summary.cloud === true ||
      summary.killed ||
      summary.status !== 'CASCADE_RUN_STATUS_RUNNING'
    ) {
      continue;
    }
    rawRunning.push({
      cascadeId: cid,
      status: 'CASCADE_RUN_STATUS_RUNNING',
      stepCount: Number(summary.stepCount || 0),
      lastModifiedMs: parseRpcSummaryModifiedMs(summary),
    });
  }
  if (rawRunning.length === 0) return [];
  const tailStepsByCid = await probeLocalRunningLiveTailSteps({
    rawConversations: rawRunning,
    callLsRpcFn: callLsRpc,
    useDefaultRpc: true,
    nowMs: Date.now(),
  }).catch(() => new Map());
  return rawRunning.map((conv) => {
    const tailSteps = tailStepsByCid.get(String(conv.cascadeId || '').toLowerCase()) || [];
    return {
      cascadeId: conv.cascadeId,
      isCloud: false,
      isMainRunning: true,
      isRunning: true,
      mainActivity: extractLiveActivity(tailSteps, true, conv.lastModifiedMs),
      subagents: [],
    };
  });
}

/**
 * 幂等启动 Smart Awake 后台托管器（同时供 Sidecar/Daemon 和 Standalone 服务端复用）。
 */
export function ensureSmartAwakeMonitorStarted() {
  if (lsRuntimeEndpoint.addr === 'test.invalid') return null;
  if (typeof startSmartAwakeMonitor !== 'function') return null;
  return startSmartAwakeMonitor({
    probeActivity: probeLocalRunningConversationsForSmartAwake,
  });
}

/**
 * 启动进程级双栖窗口桥接器（兼容 Sidecar 环境与独立后台守护进程环境）。
 *
 * @param {{ allowDynamicLs?: boolean, onRestart?: () => void, isInitialBoot?: boolean }} [options]
 */
export function bootWindowBridgeRuntime({
  allowDynamicLs = false,
  onRestart = null,
  isInitialBoot = false,
} = {}) {
  if (lsRuntimeEndpoint.addr === 'test.invalid') return null;
  if (!allowDynamicLs && !lsRuntimeEndpoint.addr) return null;

  let recoverySettled = false;
  let deferredDriftRestart = false;
  const updateRecovery = recoverStagedGitFastForwardUpdate()
    .then((recovered) => {
      if (recovered) rebuildActiveCatalog();
      return recovered;
    })
    .catch((err) => {
      pluginUpdateState.lastError = err.message;
      console.error(`[usage-monitor] ${err.message}`);
      return false;
    })
    .finally(() => {
      recoverySettled = true;
    });

  setTimeout(() => {
    void updateRecovery.then(() => {
      cleanupStaleUpdateStagingDirs({ scheduleFollowUp: true });
      inspectPluginInstallHealth();
    });
  }, 1500).unref?.();

  const bootSettings = loadSettings();
  ensureSmartAwakeMonitorStarted();
  ensureCliStatusLineConfigured({ enabled: bootSettings.enableCliStatusLine !== false });
  ensureCliUsageHookConfigured({ enabled: bootSettings.enableCliUsageHook === true });
  if (allowDynamicLs && isAccountSwitchFeatureActive(bootSettings)) {
    setTimeout(() => {
      void warmAccountPublicListCache();
    }, 80).unref?.();
  }

  const triggerRestart =
    typeof onRestart === 'function' ? onRestart : () => scheduleSidecarRestart(150);
  if (typeof onRestart === 'function') {
    setSidecarRestartHandler(onRestart);
  }
  const handleVersionDrift = () => {
    if (!recoverySettled) {
      deferredDriftRestart = true;
      return;
    }
    triggerRestart();
  };

  void updateRecovery
    .then(async (recovered) => {
      if (recovered || deferredDriftRestart) {
        triggerRestart();
        return;
      }
      if (lsRuntimeEndpoint.baseUrl || (await ensureLsEndpointDiscovered({ force: false }))) {
        await syncCloudCatalog({ force: false });
      }
    })
    .catch(() => {});
  syncFxRates({ force: false }).catch(() => {});

  return startDefaultWindowBridge({
    handleApiRequest: (pathname, method, data, ctx) =>
      dispatchBridgeApiRequest(pathname, method, data, {
        onRestart: triggerRestart,
        ...(ctx?.endpointId !== undefined ? { endpointId: ctx.endpointId } : {}),
      }),
    readAssetFn: readLocalAsync,
    bootBundleVersion,
    onVersionDrift: handleVersionDrift,
  });
}
