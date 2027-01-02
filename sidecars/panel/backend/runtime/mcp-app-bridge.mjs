/**
 * @fileoverview Antigravity MCP App `global` entrypoint assembly and loopback bridge proxy.
 *
 * Serves the full-page V4 Usage Monitor HTML (`ui://usage-monitor/dashboard.html`) as a
 * zero-dependency self-contained MCP App resource and forwards `panel_api` tool calls to
 * the already-running local bridge leader (`sidecar` or `bridge-daemon`) over loopback HTTP.
 */

import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import {
  HOST_THEME_FALLBACK_STYLE_ID,
  buildHostThemeFallbackCss,
} from '../../shared/host-theme.mjs';
import { normalizeLanguageSetting } from '../../shared/settings-normalization.mjs';
import {
  BRIDGE_API_PATHS,
  LOCAL_ENDPOINT_ID,
  WINDOW_BRIDGE_ENDPOINT_HEADER,
} from '../../shared/window-bridge-protocol.mjs';
import { readCachedHostThemeSnapshotSync } from '../core/http-helpers.mjs';

export const MCP_APP_RESOURCE_URI = 'ui://usage-monitor/dashboard.html';
export const MCP_APP_RESOURCE_MIME = 'text/html;profile=mcp-app';
export const MCP_APP_OPEN_TOOL_NAME = 'open_usage_monitor';
export const MCP_APP_API_TOOL_NAME = 'panel_api';
export const MCP_APP_GLOBAL_TITLE = 'Usage Monitor';

const MCP_APP_PROTOCOL_VERSION = '2026-01-26';
const MCP_APP_MAX_HTML_BYTES = 10 * 1024 * 1024;
const MCP_APP_MAX_REQUEST_BODY_BYTES = 64 * 1024;
const MCP_APP_MAX_EXPORT_BODY_BYTES = 12 * 1024 * 1024;
const MCP_APP_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
export const MCP_APP_CHUNK_SIZE_CHARS = 512 * 1024;
const MCP_APP_MAX_CHUNK_JSON_BYTES = 768 * 1024;
const MCP_APP_CHUNK_TTL_MS = 20_000;
const MCP_APP_MAX_CHUNKS_CACHED = 6;
const MCP_APP_MAX_CHUNK_CACHE_BYTES = 32 * 1024 * 1024;
const MCP_APP_ALLOWED_PATHS = new Set(BRIDGE_API_PATHS);
const MCP_APP_ENDPOINT_ID_RE = /^[a-z0-9._:-]{1,128}$/i;
const MCP_APP_LOOPBACK_ORIGIN = 'https://127.0.0.1:443';
const MCP_APP_DEFAULT_TIMEOUT_MS = 30_000;
const MCP_APP_ROUTE_TIMEOUT_MS = Object.freeze({
  '/api/plugin-update': 90_000,
  '/api/cache/rebuild': 60_000,
  '/api/cloud-sync': 30_000,
  '/api/fx-sync': 25_000,
});

const mcpAppChunkStore = new Map();
let mcpAppChunkSeq = 0;
let mcpAppChunkCachedBytes = 0;

/**
 * Resolve per-route request timeout matching `main.mjs` worker timeout budgets.
 *
 * @param {string} rawPath
 * @returns {number}
 */
export function resolveMcpAppRouteTimeoutMs(rawPath) {
  try {
    const parsed = new URL(String(rawPath || '/'), 'http://127.0.0.1');
    const mapped = MCP_APP_ROUTE_TIMEOUT_MS[parsed.pathname];
    if (mapped) return mapped;
    if (parsed.pathname === '/api/telemetry' && parsed.searchParams.get('force') === '1') {
      return 20_000;
    }
  } catch {
    // Fall back to default timeout
  }
  return MCP_APP_DEFAULT_TIMEOUT_MS;
}

function mcpAppEvictChunkEntry(id) {
  const entry = mcpAppChunkStore.get(id);
  if (!entry) return;
  if (entry.timer) clearTimeout(entry.timer);
  mcpAppChunkCachedBytes = Math.max(0, mcpAppChunkCachedBytes - Number(entry.totalBytes || 0));
  mcpAppChunkStore.delete(id);
}

function mcpAppIsHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

function mcpAppSplitIntoSafeChunks(
  rawJson,
  chunkSize = MCP_APP_CHUNK_SIZE_CHARS,
  maxJsonBytes = MCP_APP_MAX_CHUNK_JSON_BYTES
) {
  const text = String(rawJson || '');
  const safeChars = Math.max(1024, Number(chunkSize) || MCP_APP_CHUNK_SIZE_CHARS);
  const safeMaxBytes = Math.max(2048, Number(maxJsonBytes) || MCP_APP_MAX_CHUNK_JSON_BYTES);
  const chunks = [];
  let offset = 0;
  while (offset < text.length) {
    let end = Math.min(text.length, offset + safeChars);
    if (end < text.length && end > offset + 1 && mcpAppIsHighSurrogate(text.charCodeAt(end - 1))) {
      end -= 1;
    }
    let slice = text.slice(offset, end);
    let encodedBytes = Buffer.byteLength(JSON.stringify(slice), 'utf8');
    if (encodedBytes > safeMaxBytes) {
      let lo = 1;
      let hi = end - offset;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        let candidateEnd = offset + mid;
        if (
          candidateEnd < text.length &&
          candidateEnd > offset + 1 &&
          mcpAppIsHighSurrogate(text.charCodeAt(candidateEnd - 1))
        ) {
          candidateEnd -= 1;
        }
        const candidateLen = Math.max(1, candidateEnd - offset);
        const candidateBytes = Buffer.byteLength(
          JSON.stringify(text.slice(offset, offset + candidateLen)),
          'utf8'
        );
        if (candidateBytes <= safeMaxBytes) {
          lo = candidateLen;
        } else {
          hi = mid - 1;
        }
      }
      end = offset + Math.max(1, lo);
      if (end < text.length && end > offset + 1 && mcpAppIsHighSurrogate(text.charCodeAt(end - 1))) {
        end -= 1;
      }
      slice = text.slice(offset, end);
    }
    chunks.push(slice);
    offset = end;
  }
  return chunks.length > 0 ? chunks : [''];
}

function mcpAppPutChunkedPayload(rawJson, chunkSize = MCP_APP_CHUNK_SIZE_CHARS) {
  const chunks = mcpAppSplitIntoSafeChunks(rawJson, chunkSize);
  const totalBytes = Buffer.byteLength(String(rawJson || ''), 'utf8');
  while (
    mcpAppChunkStore.size >= MCP_APP_MAX_CHUNKS_CACHED ||
    (mcpAppChunkStore.size > 0 && mcpAppChunkCachedBytes + totalBytes > MCP_APP_MAX_CHUNK_CACHE_BYTES)
  ) {
    const oldestKey = mcpAppChunkStore.keys().next().value;
    if (oldestKey === undefined) break;
    mcpAppEvictChunkEntry(oldestKey);
  }
  const id = `chk_${Date.now().toString(36)}_${++mcpAppChunkSeq}`;
  const totalChunks = chunks.length;
  const timer = setTimeout(() => mcpAppEvictChunkEntry(id), MCP_APP_CHUNK_TTL_MS);
  timer.unref?.();
  mcpAppChunkStore.set(id, { chunks, totalBytes, totalChunks, timer });
  mcpAppChunkCachedBytes += totalBytes;
  return {
    id,
    totalChunks,
    chunkIndex: 0,
    chunk: chunks[0],
  };
}

function mcpAppReadChunk(id, chunkIndex) {
  const entry = mcpAppChunkStore.get(String(id || ''));
  if (!entry) {
    return { ok: false, status: 410, error: 'Chunk expired' };
  }
  const idx = Number(chunkIndex);
  if (!Number.isInteger(idx) || idx < 0 || idx >= entry.totalChunks) {
    return { ok: false, status: 400, error: 'Invalid chunkIndex' };
  }
  const chunk = entry.chunks[idx];
  const totalChunks = entry.totalChunks;
  if (idx >= totalChunks - 1) {
    mcpAppEvictChunkEntry(id);
  }
  return {
    ok: true,
    status: 200,
    chunked: {
      id: String(id),
      totalChunks,
      chunkIndex: idx,
      chunk,
    },
  };
}

export function getMcpAppTools() {
  return [
    {
      name: MCP_APP_OPEN_TOOL_NAME,
      title: MCP_APP_GLOBAL_TITLE,
      description: 'Open the full-page Usage Monitor dashboard.',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      _meta: {
        ui: {
          resourceUri: MCP_APP_RESOURCE_URI,
          visibility: ['app'],
        },
        'com.google.antigravity/ui': {
          entrypoints: [
            {
              type: 'global',
              title: MCP_APP_GLOBAL_TITLE,
            },
          ],
        },
      },
    },
    {
      name: MCP_APP_API_TOOL_NAME,
      title: 'Usage Monitor Panel API',
      description: 'Internal bridge tool used by the Usage Monitor UI to call local endpoints.',
      inputSchema: {
        type: 'object',
        properties: {
          method: {
            type: 'string',
            enum: ['GET', 'POST'],
          },
          path: {
            type: 'string',
          },
          body: {},
          endpointId: {
            type: 'string',
          },
          chunkId: {
            type: 'string',
          },
          chunkIndex: {
            type: 'integer',
          },
        },
        additionalProperties: false,
      },
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
  ];
}

export function getMcpAppResources() {
  return [
    {
      uri: MCP_APP_RESOURCE_URI,
      name: MCP_APP_GLOBAL_TITLE,
      description: 'Antigravity Usage & Speed Monitor full-page dashboard.',
      mimeType: MCP_APP_RESOURCE_MIME,
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
  ];
}

function mcpAppEscapeInlineStyle(cssText) {
  return String(cssText || '').replace(/<\/(style)/gi, '<\\/$1');
}

function mcpAppEscapeInlineScript(jsText) {
  return String(jsText || '').replace(/<\/(script)/gi, '<\\/$1');
}

function mcpAppEscapeHtmlAttr(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function mcpAppReadCachedHostThemeCss(dataDir) {
  const dir = String(dataDir || '').trim();
  if (!dir) return '';
  try {
    const norm = readCachedHostThemeSnapshotSync({ dataDir: dir });
    return norm ? buildHostThemeFallbackCss(norm) : '';
  } catch {
    return '';
  }
}

function mcpAppResolveHtmlLang(
  dataDir,
  { locale = '', existsSyncFn = existsSync, readFileSyncFn = readFileSync } = {}
) {
  const explicitNorm = locale ? normalizeLanguageSetting(locale) : 'auto';
  if (explicitNorm !== 'auto') return explicitNorm;
  const dir = String(dataDir || '').trim();
  if (dir) {
    const settingsPath = join(dir, 'settings.json');
    try {
      if (existsSyncFn(settingsPath)) {
        const parsed = JSON.parse(readFileSyncFn(settingsPath, 'utf8'));
        const configured = normalizeLanguageSetting(parsed?.language);
        if (configured !== 'auto') return configured;
      }
    } catch {
      // Ignore unreadable settings.json
    }
  }
  return 'zh-CN';
}

export function buildMcpAppBootstrapScript({ version = '' } = {}) {
  const appVersion = JSON.stringify(String(version || '0.0.0'));
  const protoVersion = JSON.stringify(MCP_APP_PROTOCOL_VERSION);
  const apiToolName = JSON.stringify(MCP_APP_API_TOOL_NAME);
  return `(function () {
  var docEl = document.documentElement;
  if (docEl) {
    docEl.setAttribute('data-standalone', 'true');
    docEl.setAttribute('data-mcp-app', 'true');
  }
  var parentWin = window.parent;
  var nextRpcId = 1;
  var pending = new Map();
  var hostCapabilities = {};
  var hostContext = null;
  var isReady = false;
  var readyResolvers = [];
  var appliedInlineVars = [];
  var hasAppliedHostColorVars = false;
  var ROUTE_TIMEOUTS = {
    '/api/plugin-update': 90000,
    '/api/cache/rebuild': 60000,
    '/api/cloud-sync': 30000,
    '/api/fx-sync': 25000
  };
  var VAR_MAP = {
    '--color-background-primary': ['--background'],
    '--color-background-secondary': ['--card'],
    '--color-background-tertiary': ['--muted'],
    '--color-text-primary': ['--foreground'],
    '--color-text-secondary': ['--secondary-foreground'],
    '--color-text-tertiary': ['--muted-foreground'],
    '--color-border-primary': ['--border'],
    '--color-border-secondary': ['--card-border'],
    '--color-ring-primary': ['--ring'],
    '--color-text-danger': ['--error'],
    '--font-sans': ['--host-font-sans']
  };
  var UNSAFE_CSS_RE = /[\\r\\n;{}<>\\\\]|url\\s*\\(|expression\\s*\\(|@import/i;

  function resolveRouteTimeoutMs(rawPath) {
    var pathStr = String(rawPath || '/');
    var qIdx = pathStr.indexOf('?');
    var pathname = qIdx >= 0 ? pathStr.slice(0, qIdx) : pathStr;
    if (Object.prototype.hasOwnProperty.call(ROUTE_TIMEOUTS, pathname)) {
      return ROUTE_TIMEOUTS[pathname];
    }
    if (pathname === '/api/telemetry' && qIdx >= 0 && /(?:^|&)force=1(?:&|$)/.test(pathStr.slice(qIdx + 1))) {
      return 20000;
    }
    return 30000;
  }

  function sanitizeCssVal(raw) {
    if (typeof raw !== 'string') return '';
    var s = raw.trim();
    if (!s || s.length > 220 || UNSAFE_CSS_RE.test(s)) return '';
    return s;
  }

  function applyHostContext(ctx) {
    if (!ctx || typeof ctx !== 'object') return;
    hostContext = Object.assign({}, hostContext || {}, ctx);
    var root = document.documentElement;
    if (!root) return;
    var hasVarsObj = Boolean(ctx.styles && ctx.styles.variables && typeof ctx.styles.variables === 'object');
    if (hasVarsObj) {
      var vars = ctx.styles.variables;
      var nextAppliedMap = Object.create(null);
      var nextAppliedList = [];
      var nextHasColorVars = false;
      var keys = Object.keys(vars);
      for (var i = 0; i < keys.length; i++) {
        var key = keys[i];
        if (key.indexOf('--') !== 0) continue;
        var val = sanitizeCssVal(vars[key]);
        if (!val) continue;
        root.style.setProperty(key, val);
        if (!nextAppliedMap[key]) {
          nextAppliedMap[key] = true;
          nextAppliedList.push(key);
        }
        if (key !== '--font-sans') nextHasColorVars = true;
        var mapped = VAR_MAP[key];
        if (mapped) {
          for (var j = 0; j < mapped.length; j++) {
            var targetProp = mapped[j];
            root.style.setProperty(targetProp, val);
            if (!nextAppliedMap[targetProp]) {
              nextAppliedMap[targetProp] = true;
              nextAppliedList.push(targetProp);
            }
          }
        }
      }
      for (var k = 0; k < appliedInlineVars.length; k++) {
        var prevProp = appliedInlineVars[k];
        if (!nextAppliedMap[prevProp]) {
          if (typeof root.style.removeProperty === 'function') {
            root.style.removeProperty(prevProp);
          } else {
            root.style.setProperty(prevProp, '');
          }
        }
      }
      appliedInlineVars = nextAppliedList;
      hasAppliedHostColorVars = nextHasColorVars;
    }
    var effectiveTheme = (ctx.theme === 'dark' || ctx.theme === 'light')
      ? ctx.theme
      : (hostContext && (hostContext.theme === 'dark' || hostContext.theme === 'light') ? hostContext.theme : '');
    if (hasAppliedHostColorVars && effectiveTheme) {
      root.setAttribute('data-theme', effectiveTheme);
      root.style.colorScheme = effectiveTheme;
    } else if (hasVarsObj && !hasAppliedHostColorVars) {
      if (typeof root.removeAttribute === 'function') root.removeAttribute('data-theme');
      root.style.colorScheme = '';
    }
  }

  function postRpc(payload) {
    if (!parentWin || typeof parentWin.postMessage !== 'function') {
      throw new Error('MCP App host channel unavailable');
    }
    parentWin.postMessage(payload, '*');
  }

  function sendRpcRequest(method, params, timeoutMs, signal) {
    return new Promise(function (resolve, reject) {
      if (signal && signal.aborted) {
        var ab = new Error('Request aborted');
        ab.name = 'AbortError';
        reject(ab);
        return;
      }
      var id = nextRpcId++;
      var timer = null;
      function cleanup() {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort);
        }
        pending.delete(id);
      }
      function onAbort() {
        cleanup();
        var ab = new Error('Request aborted');
        ab.name = 'AbortError';
        reject(ab);
      }
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(function () {
        cleanup();
        reject(new Error('MCP App RPC timeout: ' + method));
      }, Math.max(1000, Number(timeoutMs) || 30000));
      pending.set(id, {
        resolve: function (val) { cleanup(); resolve(val); },
        reject: function (err) { cleanup(); reject(err); }
      });
      try {
        postRpc({ jsonrpc: '2.0', id: id, method: method, params: params || {} });
      } catch (err) {
        cleanup();
        reject(err);
      }
    });
  }

  function markReady() {
    if (isReady) return;
    isReady = true;
    var list = readyResolvers.splice(0, readyResolvers.length);
    for (var i = 0; i < list.length; i++) list[i]();
  }

  function waitReady(timeoutMs, signal) {
    if (isReady) return Promise.resolve();
    return new Promise(function (resolve, reject) {
      if (signal && signal.aborted) {
        var ab = new Error('Request aborted');
        ab.name = 'AbortError';
        reject(ab);
        return;
      }
      var done = false;
      var timer = setTimeout(function () {
        if (done) return;
        done = true;
        if (signal) signal.removeEventListener('abort', onAbort);
        reject(new Error('MCP App handshake timeout'));
      }, Math.max(1000, Number(timeoutMs) || 10000));
      function onAbort() {
        if (done) return;
        done = true;
        clearTimeout(timer);
        var ab = new Error('Request aborted');
        ab.name = 'AbortError';
        reject(ab);
      }
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      readyResolvers.push(function () {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      });
    });
  }

  window.addEventListener('message', function (event) {
    if (parentWin && event?.source !== parentWin) return;
    var msg = event && event.data;
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return;
    if (typeof msg.method === 'string') {
      if (msg.method === 'ping' && Object.prototype.hasOwnProperty.call(msg, 'id')) {
        try { postRpc({ jsonrpc: '2.0', id: msg.id, result: {} }); } catch (_) {}
        return;
      }
      if (msg.method === 'ui/notifications/host-context-changed') {
        applyHostContext(msg.params);
        return;
      }
      return;
    }
    if (!Object.prototype.hasOwnProperty.call(msg, 'id')) return;
    var entry = pending.get(msg.id);
    if (!entry) return;
    if (msg.error) {
      var rpcErr = new Error((msg.error && msg.error.message) || 'MCP App host error');
      rpcErr.code = msg.error.code;
      entry.reject(rpcErr);
    } else {
      entry.resolve(msg.result);
    }
  });

  function unwrapToolResult(result) {
    if (result && typeof result.structuredContent === 'object' && result.structuredContent !== null) {
      return result.structuredContent;
    }
    var content = result && Array.isArray(result.content) ? result.content : [];
    for (var i = 0; i < content.length; i++) {
      if (content[i] && content[i].type === 'text' && typeof content[i].text === 'string' && content[i].text.trim()) {
        try { return JSON.parse(content[i].text); } catch (_) {}
      }
    }
    return null;
  }

  window.__AG_MCP_APP_BRIDGE__ = {
    isReady: function () { return isReady; },
    getHostCapabilities: function () { return hostCapabilities; },
    getHostContext: function () { return hostContext; },
    request: function (path, opts) {
      var o = opts || {};
      var method = String(o.method || 'GET').toUpperCase();
      var routeTimeout = resolveRouteTimeoutMs(path);
      var explicitTimeout = Number(o.timeoutMs || 0);
      var timeoutMs = explicitTimeout > 0 ? Math.max(routeTimeout, explicitTimeout) : routeTimeout;
      var signal = o.signal;
      return waitReady(timeoutMs, signal).then(function () {
        var args = { method: method, path: String(path || '/') };
        if (o.body !== undefined) args.body = o.body;
        if (o.endpointId && o.endpointId !== 'local') args.endpointId = String(o.endpointId);
        return sendRpcRequest('tools/call', { name: ${apiToolName}, arguments: args }, timeoutMs, signal);
      }).then(function (result) {
        var payload = unwrapToolResult(result);
        if (!payload || typeof payload !== 'object') {
          var err = new Error((result && result.isError && result.content && result.content[0] && result.content[0].text) || 'Empty MCP App bridge response');
          err.httpStatus = 502;
          throw err;
        }
        if (payload.ok && payload.chunked && typeof payload.chunked.chunk === 'string') {
          var first = payload.chunked;
          var parts = [first.chunk];
          var total = Number(first.totalChunks || 1);
          var chunkId = String(first.id || '');
          function fetchNextChunk(idx) {
            if (idx >= total) {
              try {
                return Promise.resolve(JSON.parse(parts.join('')));
              } catch (_) {
                var parseErr = new Error('Invalid chunked MCP App bridge response');
                parseErr.httpStatus = 502;
                return Promise.reject(parseErr);
              }
            }
            return sendRpcRequest(
              'tools/call',
              { name: ${apiToolName}, arguments: { chunkId: chunkId, chunkIndex: idx } },
              timeoutMs,
              signal
            ).then(function (cRes) {
              var cPayload = unwrapToolResult(cRes);
              if (!cPayload || !cPayload.ok || !cPayload.chunked || typeof cPayload.chunked.chunk !== 'string') {
                var cErr = new Error((cPayload && cPayload.error) || 'MCP App chunk read failed');
                cErr.httpStatus = Number((cPayload && cPayload.status) || 502);
                throw cErr;
              }
              parts.push(cPayload.chunked.chunk);
              return fetchNextChunk(idx + 1);
            });
          }
          return fetchNextChunk(1);
        }
        if (payload.ok) return payload.data;
        var httpErr = new Error(payload.error || ('HTTP ' + (payload.status || 500)));
        httpErr.httpStatus = Number(payload.status || 500);
        httpErr.retryable = Boolean(payload.data && payload.data.retryable);
        if (payload.data !== undefined) httpErr.data = payload.data;
        throw httpErr;
      });
    },
    openLink: function (url) {
      var target = String(url || '').trim();
      if (!/^https?:\\/\\//i.test(target)) return Promise.resolve(false);
      return waitReady(5000).then(function () {
        return sendRpcRequest('ui/open-link', { url: target }, 5000).then(function () { return true; }, function () { return false; });
      }, function () { return false; });
    }
  };

  if (parentWin && parentWin !== window && typeof parentWin.postMessage === 'function') {
    sendRpcRequest('ui/initialize', {
      appInfo: { name: 'usage-monitor', version: ${appVersion} },
      appCapabilities: {},
      protocolVersion: ${protoVersion}
    }, 10000).then(function (initRes) {
      if (initRes && typeof initRes === 'object') {
        if (initRes.hostCapabilities && typeof initRes.hostCapabilities === 'object') {
          hostCapabilities = initRes.hostCapabilities;
        }
        if (initRes.hostContext) applyHostContext(initRes.hostContext);
      }
      try { postRpc({ jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} }); } catch (_) {}
      markReady();
    }, function () {
      markReady();
    });
  } else {
    markReady();
  }
})();`;
}

export function buildMcpAppHtml({
  panelDir,
  dataDir = '',
  version = '',
  locale = '',
  env = process.env,
  existsSyncFn = existsSync,
  readFileSyncFn = readFileSync,
} = {}) {
  const overridePath = String(env?.USAGE_MONITOR_MCP_APP_HTML || '').trim();
  if (overridePath && existsSyncFn(overridePath)) {
    const customHtml = String(readFileSyncFn(overridePath, 'utf8') || '');
    if (customHtml && Buffer.byteLength(customHtml, 'utf8') <= MCP_APP_MAX_HTML_BYTES) {
      return customHtml;
    }
  }

  const stylesPath = join(panelDir, 'styles.css');
  const appJsPath = join(panelDir, 'app.js');
  if (!existsSyncFn(stylesPath) || !existsSyncFn(appJsPath)) {
    throw new Error('Usage Monitor panel bundle is missing (styles.css / app.js)');
  }

  const stylesCss = mcpAppEscapeInlineStyle(readFileSyncFn(stylesPath, 'utf8'));
  const appJs = mcpAppEscapeInlineScript(readFileSyncFn(appJsPath, 'utf8'));
  const bootstrapJs = mcpAppEscapeInlineScript(buildMcpAppBootstrapScript({ version }));
  const fallbackThemeCss = mcpAppReadCachedHostThemeCss(dataDir);
  const fallbackStyleTag = fallbackThemeCss
    ? `  <style id="${HOST_THEME_FALLBACK_STYLE_ID}">${mcpAppEscapeInlineStyle(fallbackThemeCss)}</style>\n`
    : '';
  const htmlLang = mcpAppEscapeHtmlAttr(
    mcpAppResolveHtmlLang(dataDir, { locale, existsSyncFn, readFileSyncFn })
  );

  const html = `<!DOCTYPE html>
<html lang="${htmlLang}" data-standalone="true" data-mcp-app="true">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Usage Monitor</title>
${fallbackStyleTag}  <style>${stylesCss}</style>
</head>
<body>
  <div id="app-root"></div>
  <script>${bootstrapJs}</script>
  <script>${appJs}</script>
</body>
</html>`;

  if (Buffer.byteLength(html, 'utf8') > MCP_APP_MAX_HTML_BYTES) {
    throw new Error('MCP App HTML exceeds 10 MiB limit');
  }
  return html;
}

export function validateMcpPanelApiArgs(rawArgs) {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    return { ok: false, status: 400, error: 'Invalid arguments' };
  }
  const rawPath = String(rawArgs.path || '').trim();
  if (!rawPath || !rawPath.startsWith('/') || rawPath.startsWith('//')) {
    return { ok: false, status: 400, error: 'Invalid path' };
  }
  let parsedUrl;
  try {
    parsedUrl = new URL(rawPath, 'http://127.0.0.1');
  } catch {
    return { ok: false, status: 400, error: 'Malformed path' };
  }
  if (!MCP_APP_ALLOWED_PATHS.has(parsedUrl.pathname)) {
    return { ok: false, status: 404, error: 'Not found' };
  }

  const method = String(rawArgs.method || 'GET').trim().toUpperCase();
  if (method !== 'GET' && method !== 'POST') {
    return { ok: false, status: 405, error: 'Method not allowed' };
  }

  const rawEndpoint = String(rawArgs.endpointId || '').trim();
  let endpointId = LOCAL_ENDPOINT_ID;
  if (rawEndpoint) {
    if (!MCP_APP_ENDPOINT_ID_RE.test(rawEndpoint)) {
      return { ok: false, status: 400, error: 'Invalid endpointId' };
    }
    endpointId = rawEndpoint;
  }

  let bodyJson = undefined;
  if (method === 'POST' && rawArgs.body !== undefined) {
    try {
      bodyJson = JSON.stringify(rawArgs.body);
    } catch {
      return { ok: false, status: 400, error: 'Invalid JSON body' };
    }
    const isExportCompatSettings =
      parsedUrl.pathname === '/api/settings' &&
      rawArgs.body &&
      typeof rawArgs.body === 'object' &&
      !Array.isArray(rawArgs.body) &&
      typeof rawArgs.body.__exportFileAction === 'string';
    const maxBytes =
      parsedUrl.pathname === '/api/export-file' || isExportCompatSettings
        ? MCP_APP_MAX_EXPORT_BODY_BYTES
        : MCP_APP_MAX_REQUEST_BODY_BYTES;
    if (Buffer.byteLength(bodyJson, 'utf8') > maxBytes) {
      return { ok: false, status: 413, error: 'Payload too large' };
    }
  }

  return {
    ok: true,
    method,
    path: `${parsedUrl.pathname}${parsedUrl.search}`,
    pathname: parsedUrl.pathname,
    bodyJson,
    endpointId,
  };
}

export function callLoopbackBridgeApi({
  port,
  token,
  method = 'GET',
  path = '/api/telemetry',
  bodyJson = undefined,
  endpointId = LOCAL_ENDPOINT_ID,
  timeoutMs = undefined,
  chunkThresholdChars = MCP_APP_CHUNK_SIZE_CHARS,
  httpModule = http,
}) {
  const effectiveTimeoutMs =
    Number(timeoutMs) > 0 ? Math.max(1000, Number(timeoutMs)) : resolveMcpAppRouteTimeoutMs(path);
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(val);
    };

    const headers = {
      Origin: MCP_APP_LOOPBACK_ORIGIN,
      'X-Usage-Monitor-Token': String(token || ''),
      Connection: 'close',
    };
    if (endpointId && endpointId !== LOCAL_ENDPOINT_ID) {
      headers[WINDOW_BRIDGE_ENDPOINT_HEADER] = endpointId;
    }
    const bodyBuf =
      method === 'POST' && bodyJson !== undefined ? Buffer.from(bodyJson, 'utf8') : null;
    if (bodyBuf) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(bodyBuf.length);
    }

    const req = httpModule.request(
      {
        hostname: '127.0.0.1',
        port: Number(port),
        path,
        method,
        agent: false,
        headers,
      },
      (res) => {
        const chunks = [];
        let totalBytes = 0;
        let overflowed = false;
        res.on('error', (err) => finish(err));
        res.on('data', (chunk) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
          totalBytes += buf.length;
          if (totalBytes > MCP_APP_MAX_RESPONSE_BYTES) {
            overflowed = true;
            res.destroy();
            finish(null, { ok: false, status: 502, error: 'Bridge response too large' });
            return;
          }
          chunks.push(buf);
        });
        res.on('end', () => {
          if (overflowed) return;
          const status = Number(res.statusCode || 200);
          const rawText = Buffer.concat(chunks).toString('utf8').trim();
          const safeThreshold = Math.max(1024, Number(chunkThresholdChars) || MCP_APP_CHUNK_SIZE_CHARS);
          if (
            status >= 200 &&
            status < 300 &&
            (rawText.length > safeThreshold ||
              Buffer.byteLength(JSON.stringify(rawText), 'utf8') > MCP_APP_MAX_CHUNK_JSON_BYTES)
          ) {
            finish(null, { ok: true, status, rawJson: rawText });
            return;
          }
          let data;
          try {
            data = rawText ? JSON.parse(rawText) : {};
          } catch {
            if (status >= 200 && status < 300) {
              finish(null, { ok: false, status: 502, error: 'Invalid JSON response from bridge' });
              return;
            }
            finish(null, { ok: false, status, error: rawText || `HTTP ${status}` });
            return;
          }
          if (status >= 200 && status < 300) {
            finish(null, { ok: true, status, data });
          } else {
            finish(null, {
              ok: false,
              status,
              error: data?.error || `HTTP ${status}`,
              data,
            });
          }
        });
      }
    );

    req.setTimeout(effectiveTimeoutMs, () => {
      req.destroy(new Error('Loopback bridge request timeout'));
    });
    req.on('error', (err) => finish(err));
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

function mcpAppToToolResult(payload) {
  return {
    content: [{ type: 'text', text: '' }],
    structuredContent: payload,
  };
}

function mcpAppSleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

export async function forwardMcpPanelApiCall(
  rawArgs,
  {
    resolveLeaseEndpoint,
    ensureBackendReady = null,
    callBridgeFn = callLoopbackBridgeApi,
    sleepFn = mcpAppSleep,
    waitBudgetMs = 6000,
    pollIntervalMs = 120,
    timeoutMs = undefined,
    chunkSizeChars = MCP_APP_CHUNK_SIZE_CHARS,
  } = {}
) {
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) && rawArgs.chunkId) {
    return mcpAppToToolResult(mcpAppReadChunk(rawArgs.chunkId, rawArgs.chunkIndex));
  }

  const validated = validateMcpPanelApiArgs(rawArgs);
  if (!validated.ok) {
    return mcpAppToToolResult({
      ok: false,
      status: validated.status,
      error: validated.error,
    });
  }

  const effectiveTimeoutMs =
    Number(timeoutMs) > 0
      ? Math.max(1000, Number(timeoutMs))
      : resolveMcpAppRouteTimeoutMs(validated.path);

  const readEndpoint = () => {
    const ep = typeof resolveLeaseEndpoint === 'function' ? resolveLeaseEndpoint() : null;
    const port = Number(ep?.port || 0);
    const token = String(ep?.token || '').trim();
    return Number.isInteger(port) && port > 0 && token ? { port, token } : null;
  };

  let endpoint = readEndpoint();
  if (!endpoint) {
    ensureBackendReady?.();
    const deadline = Date.now() + Math.max(0, Number(waitBudgetMs) || 0);
    while (!endpoint && Date.now() < deadline) {
      await sleepFn(Math.max(20, Number(pollIntervalMs) || 120));
      endpoint = readEndpoint();
    }
  }
  if (!endpoint) {
    return mcpAppToToolResult({
      ok: false,
      status: 503,
      error: 'Usage Monitor backend is starting up',
      data: { retryable: true },
    });
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await callBridgeFn({
        port: endpoint.port,
        token: endpoint.token,
        method: validated.method,
        path: validated.path,
        bodyJson: validated.bodyJson,
        endpointId: validated.endpointId,
        timeoutMs: effectiveTimeoutMs,
        chunkThresholdChars: chunkSizeChars,
      });
      const tokenRotated =
        !res.ok && res.status === 403 && res.data?.error === 'Invalid bridge token';
      if (tokenRotated && attempt === 0) {
        await sleepFn(160);
        const refreshed = readEndpoint();
        if (refreshed && (refreshed.port !== endpoint.port || refreshed.token !== endpoint.token)) {
          endpoint = refreshed;
          continue;
        }
      }
      if (res.ok && typeof res.rawJson === 'string') {
        const chunked = mcpAppPutChunkedPayload(res.rawJson, chunkSizeChars);
        return mcpAppToToolResult({ ok: true, status: res.status || 200, chunked });
      }
      return mcpAppToToolResult(res);
    } catch (err) {
      const code = String(err?.code || '');
      const canRetryConnDrop =
        validated.method === 'POST'
          ? code === 'ECONNREFUSED'
          : code === 'ECONNREFUSED' ||
            code === 'ECONNRESET' ||
            code === 'EPIPE' ||
            code === 'ETIMEDOUT';
      if (canRetryConnDrop && attempt === 0) {
        ensureBackendReady?.();
        await sleepFn(200);
        const refreshed = readEndpoint();
        if (refreshed) {
          endpoint = refreshed;
          continue;
        }
      }
      return mcpAppToToolResult({
        ok: false,
        status: 503,
        error: err?.message || 'Loopback bridge unreachable',
        data: { retryable: true },
      });
    }
  }

  return mcpAppToToolResult({
    ok: false,
    status: 503,
    error: 'Loopback bridge unavailable',
    data: { retryable: true },
  });
}
