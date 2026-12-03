/**
 * @fileoverview Host conversation navigation for the main-window overlay (`hostNavigation.js`).
 *
 * Opens a conversation in the host (Antigravity App / chat frame) itself instead of the
 * plugin's own monitor panel. Two strategies, tried in order:
 * 1. Activate the host's own sidebar row/link for the conversation, so the host runs exactly
 *    the handler a manual click would run;
 * 2. Push `/c/<uuid>` onto the History API. The host router (TanStack Router) patches
 *    `history.pushState` and reloads its location from it; routers that only listen to
 *    `popstate` additionally get a synthetic `popstate`.
 */

import { readInjectedWindowBridge } from '../../shared/window-bridge-protocol.mjs';
import { extractHostRouteCascadeId } from '../store/telemetryStore.js';
import { isWindowOverlayMode } from './httpClient.js';

const HOST_CASCADE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HOST_CONVERSATION_HREF_RE = /\/c\/([0-9a-f-]{36})(?:[/?#]|$)/i;
const HOST_ROW_SELECTOR = '[data-testid^="conversation-row-"][data-cascade-id]';
const HOST_SIDEBAR_ROW_TESTID = 'conversation-row-sidebar';
// 宿主侧栏点击会话时同样会丢弃这些一次性查询参数，其余（如 project、extensionView）原样保留
const HOST_TRANSIENT_SEARCH_PARAMS = ['q', 'focused', 'tab', 'skipBattleRedirect'];
const HOST_ROUTE_POLL_MS = 40;
// URL 驱动的宿主在点击/pushState 后同步改写地址栏，轮询首帧即确认；
// 仅 DOM 驱动的内嵌聊天框需要等待会话视图重新渲染，故历史路由兜底给足时间
const HOST_LINK_SETTLE_MS = 1200;
const HOST_HISTORY_SETTLE_MS = 2500;

function normalizeHostCascadeId(raw) {
  const id = String(raw || '').trim();
  return HOST_CASCADE_UUID_RE.test(id) ? id : '';
}

function readHostRouteLower() {
  try {
    return String(extractHostRouteCascadeId() || '').trim().toLowerCase();
  } catch {
    return '';
  }
}

/**
 * 当前文档是否就是宿主会话单页应用本身（Antigravity App 主窗口或 IDE / VS Code 内嵌聊天框），
 * 即可以在页内直接切换宿主会话。IDE `workbench.html` 顶层窗口与聊天框跨域隔离，返回 `false`。
 *
 * @returns {boolean}
 */
export function canNavigateHostConversation() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return false;
  if (!isWindowOverlayMode()) return false;
  try {
    if (!/^https?:$/i.test(String(window.location?.protocol || ''))) return false;
    if (typeof document.querySelector === 'function' && document.querySelector('.monaco-workbench')) {
      return false;
    }
    return typeof window.history?.pushState === 'function';
  } catch {
    return false;
  }
}

function findHostConversationActivator(idLower) {
  if (typeof document.querySelectorAll !== 'function') return null;
  let fallbackRowTarget = null;
  try {
    for (const row of document.querySelectorAll(HOST_ROW_SELECTOR)) {
      const rowId = String(row?.getAttribute?.('data-cascade-id') || '').trim().toLowerCase();
      if (rowId !== idLower) continue;
      const target = row.querySelector?.('a[href]') || row;
      if (row.getAttribute?.('data-testid') === HOST_SIDEBAR_ROW_TESTID) return target;
      fallbackRowTarget = fallbackRowTarget || target;
    }
  } catch {
    // 忽略宿主 DOM 查询异常
  }
  if (fallbackRowTarget) return fallbackRowTarget;
  try {
    for (const link of document.querySelectorAll('a[href*="/c/"]')) {
      const rawHref = String(link?.getAttribute?.('href') || '');
      const m = rawHref.match(HOST_CONVERSATION_HREF_RE);
      if (!m || m[1].toLowerCase() !== idLower) continue;
      const isSameOrigin =
        (rawHref.startsWith('/') && !rawHref.startsWith('//')) ||
        (Boolean(link.origin) && link.origin === window.location?.origin);
      if (!isSameOrigin) continue;
      const linkTarget = String(link.getAttribute?.('target') || '').trim();
      if (linkTarget && linkTarget !== '_self') continue;
      if (link.hasAttribute?.('download')) continue;
      return link;
    }
  } catch {
    // 忽略宿主 DOM 查询异常
  }
  return null;
}

function activateHostElement(el) {
  try {
    if (typeof el.click === 'function') {
      el.click();
      return true;
    }
    if (typeof el.dispatchEvent === 'function' && typeof MouseEvent === 'function') {
      el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
      return true;
    }
  } catch {
    // 忽略宿主点击处理器异常
  }
  return false;
}

function waitForHostRoute(idLower, timeoutMs) {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    const check = () => {
      if (readHostRouteLower() === idLower) {
        resolve(true);
      } else if (Date.now() >= deadline) {
        resolve(false);
      } else {
        setTimeout(check, HOST_ROUTE_POLL_MS);
      }
    };
    check();
  });
}

function buildHostConversationUrl(cascadeId) {
  let qs = '';
  try {
    const params = new URLSearchParams(String(window.location?.search || ''));
    for (const key of HOST_TRANSIENT_SEARCH_PARAMS) params.delete(key);
    qs = params.toString();
  } catch {
    qs = '';
  }
  return `/c/${cascadeId}${qs ? `?${qs}` : ''}`;
}

function buildHostHistoryState() {
  const cur = window.history.state;
  const key = Math.random().toString(36).slice(2, 9);
  if (cur && typeof cur === 'object') {
    if (cur.__TSR_key !== undefined || cur.__TSR_index !== undefined) {
      return {
        routerPatchesHistory: true,
        state: { __TSR_index: (Number(cur.__TSR_index) || 0) + 1, key, __TSR_key: key },
      };
    }
    if (Number.isInteger(cur.idx)) {
      return { routerPatchesHistory: false, state: { usr: null, key, idx: cur.idx + 1 } };
    }
  }
  return { routerPatchesHistory: false, state: null };
}

/**
 * 内嵌扩展聊天框的地址栏可能是陈旧的（会话切换不经过 URL），此时改写 History 不会切换会话，
 * 还会把错误路径同步给扩展宿主；仅当地址栏路由与实时 DOM 会话一致时才视为 URL 驱动。
 */
function isHostUrlRouted() {
  const search = String(window.location?.search || '');
  const isExtView =
    readInjectedWindowBridge()?.isIdeChatFrame === true ||
    /[?&]extension(?:View|Variant)=/i.test(search);
  if (!isExtView) return true;
  const m = String(window.location?.pathname || '').match(/^\/c\/([0-9a-f-]{36})(?:\/|$)/i);
  return Boolean(m && m[1].toLowerCase() === readHostRouteLower());
}

function pushHostConversationRoute(cascadeId) {
  if (!isHostUrlRouted()) return false;
  try {
    const { state, routerPatchesHistory } = buildHostHistoryState();
    window.history.pushState(state, '', buildHostConversationUrl(cascadeId));
    if (
      !routerPatchesHistory &&
      typeof window.dispatchEvent === 'function' &&
      typeof PopStateEvent === 'function'
    ) {
      window.dispatchEvent(new PopStateEvent('popstate', { state }));
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * 在宿主窗口内打开指定会话。
 *
 * @param {string} rawCascadeId
 * @returns {Promise<{ ok: boolean, method: 'current'|'link'|'history'|'', reason?: 'invalid'|'unsupported'|'unconfirmed' }>}
 */
export async function navigateHostToConversation(rawCascadeId) {
  const cascadeId = normalizeHostCascadeId(rawCascadeId);
  if (!cascadeId) return { ok: false, method: '', reason: 'invalid' };
  if (!canNavigateHostConversation()) return { ok: false, method: '', reason: 'unsupported' };
  const idLower = cascadeId.toLowerCase();
  if (readHostRouteLower() === idLower) return { ok: true, method: 'current' };

  const activator = findHostConversationActivator(idLower);
  if (activator && activateHostElement(activator)) {
    if (await waitForHostRoute(idLower, HOST_LINK_SETTLE_MS)) {
      return { ok: true, method: 'link' };
    }
  }

  if (pushHostConversationRoute(cascadeId)) {
    if (await waitForHostRoute(idLower, HOST_HISTORY_SETTLE_MS)) {
      return { ok: true, method: 'history' };
    }
  }
  return { ok: false, method: '', reason: 'unconfirmed' };
}
