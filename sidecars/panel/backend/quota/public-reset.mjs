/**
 * @fileoverview Google 最近一次面向所有人的 Gemini 配额重置时间 (`public-reset.mjs`)。
 *
 * 数据源为 Gemini Resets 的免密钥公开接口，30 分钟内最多请求一次，多进程共用磁盘缓存。
 * 响应只取公告时间这一个数值，正文与链接一律不使用；请求失败时返回空值，面板不显示该行。
 */

import { PUBLIC_RESET_CACHE_FILE } from '../core/environment.mjs';
import { loadJson, saveJson } from '../storage/cache/json-files.mjs';
import { loadSettings } from '../settings/store.mjs';
import { resolveEffectivePluginProxyUrl } from '../proxy/system-proxy.mjs';
import { fetchHttpsViaExplicitProxy } from '../proxy/tunnel.mjs';

export const PUBLIC_RESET_URL =
  'https://gemini-resets.com/api/v1/status?ref=gh-antigravity-usage-monitor';
export const PUBLIC_RESET_TTL_MS = 30 * 60 * 1000;
const PUBLIC_RESET_TIMEOUT_MS = 6000;
const PUBLIC_RESET_MAX_BYTES = 256 * 1024;
const PUBLIC_RESET_CLOCK_SKEW_MS = 5 * 60 * 1000;

/**
 * 从接口响应中取出公告时间；最近一次重置并非面向所有人时返回 0。
 *
 * @param {unknown} json
 * @param {number} [nowMs]
 * @returns {number}
 */
export function parsePublicResetResponse(json, nowMs = Date.now()) {
  const data = json?.data;
  if (!data || typeof data !== 'object' || !('latest_reset' in data)) {
    throw new Error('Invalid public reset response');
  }
  const latest = data.latest_reset;
  if (latest?.reset_type !== 'full' || !['all', 'everyone'].includes(latest.scope)) return 0;
  const announcedAtMs =
    typeof latest.announced_at === 'string' ? Date.parse(latest.announced_at) : NaN;
  return announcedAtMs > 0 && announcedAtMs <= nowMs + PUBLIC_RESET_CLOCK_SKEW_MS
    ? announcedAtMs
    : 0;
}

async function fetchPublicResetJson() {
  const settings = loadSettings();
  const { hostname } = new URL(PUBLIC_RESET_URL);
  const headers = { Accept: 'application/json' };
  const proxyUrl = await resolveEffectivePluginProxyUrl(hostname, { settings });
  const res = proxyUrl
    ? await fetchHttpsViaExplicitProxy(PUBLIC_RESET_URL, {
        proxyUrl,
        headers,
        timeoutMs: PUBLIC_RESET_TIMEOUT_MS,
        maxBytes: PUBLIC_RESET_MAX_BYTES,
        maxRedirects: 0,
      })
    : await fetch(PUBLIC_RESET_URL, {
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(PUBLIC_RESET_TIMEOUT_MS),
      });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/**
 * 创建可独立实例化与单测隔离的重置时间管理器。
 */
export function createPublicResetManager({
  cacheFile = PUBLIC_RESET_CACHE_FILE,
  fetchJsonFn = fetchPublicResetJson,
  nowFn = () => Date.now(),
  loadJsonFn = loadJson,
  saveJsonFn = saveJson,
} = {}) {
  let announcedAtMs = 0;
  let checkedAtMs = 0;
  let inFlight = null;

  const isFresh = (ms) => ms > 0 && ms <= nowFn() && nowFn() - ms < PUBLIC_RESET_TTL_MS;

  function getStatus() {
    return announcedAtMs > 0 ? { announcedAtMs } : null;
  }

  async function refresh() {
    try {
      announcedAtMs = parsePublicResetResponse(await fetchJsonFn(), nowFn());
    } catch {
      announcedAtMs = 0;
      return;
    }
    saveJsonFn(cacheFile, { version: 1, announcedAtMs, fetchedAtMs: nowFn() });
  }

  function sync() {
    if (inFlight) return inFlight;
    if (isFresh(checkedAtMs)) return Promise.resolve();
    const cached = loadJsonFn(cacheFile, null);
    const fetchedAtMs = Number(cached?.fetchedAtMs);
    if (isFresh(fetchedAtMs)) {
      announcedAtMs = Number(cached.announcedAtMs) || 0;
      checkedAtMs = fetchedAtMs;
      return Promise.resolve();
    }
    checkedAtMs = nowFn();
    inFlight = refresh().finally(() => {
      inFlight = null;
    });
    return inFlight;
  }

  return { getStatus, sync };
}

const defaultPublicResetManager = createPublicResetManager();

export function getPublicReset(settings) {
  return settings?.showPublicReset === false ? null : defaultPublicResetManager.getStatus();
}

export function syncPublicReset(settings) {
  return settings?.showPublicReset === false
    ? Promise.resolve()
    : defaultPublicResetManager.sync();
}
