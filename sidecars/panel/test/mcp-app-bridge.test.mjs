import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import {
  MCP_APP_API_TOOL_NAME,
  MCP_APP_CHUNK_SIZE_CHARS,
  MCP_APP_GLOBAL_TITLE,
  MCP_APP_OPEN_TOOL_NAME,
  MCP_APP_RESOURCE_MIME,
  MCP_APP_RESOURCE_URI,
  buildMcpAppBootstrapScript,
  buildMcpAppHtml,
  forwardMcpPanelApiCall,
  resolveMcpAppRouteTimeoutMs,
  validateMcpPanelApiArgs,
} from '../backend/runtime/mcp-app-bridge.mjs';
import { createWindowBridgeController } from '../backend/bridge/controller.mjs';
import {
  handleMcpJsonRpcMessage,
  handleMcpJsonRpcMessageAsync,
  resolveActiveBridgeLeaseEndpoint,
} from '../mcp-entry.mjs';
import { hasNativeHostTheme, syncHostThemeFallback } from '../src/core/appearance.js';
import {
  callSidecarApi,
  canSafelyReloadSidecarWindow,
  isMcpAppMode,
  openExternalUrl,
} from '../src/core/httpClient.js';
import { triggerSidecarBundleReload } from '../src/core/sidebarHotReload.js';
import { createMockDom } from './mock-dom.mjs';

test('MCP App server advertises global sidebar entrypoint, app-only visibility, and self-contained ui:// resource', () => {
  const initResp = handleMcpJsonRpcMessage(
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25' },
    },
    '1.6.8'
  );
  assert.deepEqual(initResp.result.capabilities, { tools: {}, resources: {} });

  const toolsResp = handleMcpJsonRpcMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, '1.6.8');
  const openTool = toolsResp.result.tools.find((t) => t.name === MCP_APP_OPEN_TOOL_NAME);
  const apiTool = toolsResp.result.tools.find((t) => t.name === MCP_APP_API_TOOL_NAME);
  assert.ok(openTool, 'open_usage_monitor tool exists');
  assert.ok(apiTool, 'panel_api tool exists');
  assert.equal(openTool._meta.ui.resourceUri, MCP_APP_RESOURCE_URI);
  assert.deepEqual(openTool._meta.ui.visibility, ['app']);
  assert.deepEqual(openTool._meta['com.google.antigravity/ui'].entrypoints, [
    { type: 'global', title: MCP_APP_GLOBAL_TITLE },
  ]);
  assert.deepEqual(apiTool._meta.ui.visibility, ['app']);

  const resList = handleMcpJsonRpcMessage({ jsonrpc: '2.0', id: 3, method: 'resources/list' }, '1.6.8');
  assert.equal(resList.result.resources.length, 1);
  assert.equal(resList.result.resources[0].uri, MCP_APP_RESOURCE_URI);
  assert.equal(resList.result.resources[0].mimeType, MCP_APP_RESOURCE_MIME);
  assert.equal(resList.result.resources[0]._meta.ui.prefersBorder, false);

  const openRes = handleMcpJsonRpcMessage(
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: MCP_APP_OPEN_TOOL_NAME, arguments: {} } },
    '1.6.8'
  );
  assert.equal(openRes.result.structuredContent.ok, true);

  const missingRes = handleMcpJsonRpcMessage(
    { jsonrpc: '2.0', id: 5, method: 'resources/read', params: { uri: 'ui://usage-monitor/unknown.html' } },
    '1.6.8'
  );
  assert.equal(missingRes.error.code, -32002);
});

test('buildMcpAppHtml reads host-theme-cache.json / lease theme, localizes lang, escapes tags, and injects version', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'ag-mcp-app-html-'));
  try {
    writeFileSync(join(scratch, 'styles.css'), 'body { color: red; } /* </style> */', 'utf8');
    writeFileSync(join(scratch, 'app.js'), 'window.__ok = "</script>";', 'utf8');
    writeFileSync(join(scratch, 'settings.json'), JSON.stringify({ language: 'en-US' }), 'utf8');
    writeFileSync(
      join(scratch, 'host-theme-cache.json'),
      JSON.stringify({
        colorScheme: 'dark',
        vars: { '--background': '#1b1d24', '--foreground': '#e6eaf2' },
        source: 'cdp',
        updatedAtMs: Date.now(),
      }),
      'utf8'
    );

    const html = buildMcpAppHtml({
      panelDir: scratch,
      dataDir: scratch,
      version: '1.6.8',
      env: {},
    });
    assert.match(html, /<html lang="en-US" data-standalone="true" data-mcp-app="true">/);
    assert.match(html, /id="ag-host-theme-fallback"/);
    assert.match(html, /--background:#1b1d24/);
    assert.match(html, /version:\s*"1\.6\.8"/);
    assert.equal(html.includes('/* <\\/style> */'), true);
    assert.equal(html.includes('window.__ok = "<\\/script>";'), true);
    assert.ok(Buffer.byteLength(html, 'utf8') < 10 * 1024 * 1024);

    // Fresh window-bridge-lease.json hostTheme takes precedence over host-theme-cache.json
    writeFileSync(
      join(scratch, 'window-bridge-lease.json'),
      JSON.stringify({
        pid: process.pid,
        updatedAtMs: Date.now(),
        hostTheme: {
          colorScheme: 'light',
          vars: { '--background': '#fafafa', '--foreground': '#18181b' },
          source: 'cdp',
        },
      }),
      'utf8'
    );
    const leaseHtml = buildMcpAppHtml({
      panelDir: scratch,
      dataDir: scratch,
      version: '1.6.8',
      env: {},
    });
    assert.match(leaseHtml, /--background:#fafafa/);

    const readResp = handleMcpJsonRpcMessage(
      { jsonrpc: '2.0', id: 6, method: 'resources/read', params: { uri: MCP_APP_RESOURCE_URI } },
      '1.6.8',
      { panelDir: scratch, dataDir: scratch, env: {} }
    );
    assert.equal(readResp.result.contents[0].mimeType, MCP_APP_RESOURCE_MIME);
    assert.equal(readResp.result.contents[0].text, leaseHtml);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('resolveMcpAppRouteTimeoutMs matches main.mjs per-route budgets and export compat body limits', () => {
  assert.equal(resolveMcpAppRouteTimeoutMs('/api/plugin-update'), 90_000);
  assert.equal(resolveMcpAppRouteTimeoutMs('/api/cache/rebuild'), 60_000);
  assert.equal(resolveMcpAppRouteTimeoutMs('/api/cloud-sync'), 30_000);
  assert.equal(resolveMcpAppRouteTimeoutMs('/api/fx-sync'), 25_000);
  assert.equal(resolveMcpAppRouteTimeoutMs('/api/telemetry?force=1'), 20_000);
  assert.equal(resolveMcpAppRouteTimeoutMs('/api/telemetry'), 30_000);
  assert.equal(MCP_APP_CHUNK_SIZE_CHARS, 512 * 1024);

  const largePayload = 'A'.repeat(100 * 1024);
  const blockedSettings = validateMcpPanelApiArgs({
    method: 'POST',
    path: '/api/settings',
    body: { customNote: largePayload },
  });
  assert.equal(blockedSettings.status, 413);

  const allowedExportCompat = validateMcpPanelApiArgs({
    method: 'POST',
    path: '/api/settings',
    body: { __exportFileAction: 'save', payload: { filename: 'a.xlsx', content: largePayload } },
  });
  assert.equal(allowedExportCompat.ok, true);
});

test('validateMcpPanelApiArgs & forwardMcpPanelApiCall enforce allowlist, safe POST retries, and byte-safe chunking', async () => {
  assert.equal(validateMcpPanelApiArgs({ path: '/api/evil' }).status, 404);
  assert.equal(validateMcpPanelApiArgs({ path: '//127.0.0.1/api/telemetry' }).status, 400);
  assert.equal(validateMcpPanelApiArgs({ path: '/api/telemetry', method: 'DELETE' }).status, 405);
  assert.equal(validateMcpPanelApiArgs({ path: '/api/telemetry', endpointId: 'bad id!' }).status, 400);

  // POST retry safety: retry on ECONNREFUSED, NEVER blindly replay POST on ECONNRESET/EPIPE/ETIMEDOUT
  let postResetCalls = 0;
  const postResetRes = await forwardMcpPanelApiCall(
    { method: 'POST', path: '/api/settings', body: { language: 'en-US' } },
    {
      resolveLeaseEndpoint: () => ({ port: 12345, token: 'a'.repeat(64) }),
      sleepFn: async () => {},
      callBridgeFn: async () => {
        postResetCalls += 1;
        const err = new Error('socket hang up');
        err.code = 'ECONNRESET';
        throw err;
      },
    }
  );
  assert.equal(postResetCalls, 1, 'POST must NOT replay on ECONNRESET');
  assert.equal(postResetRes.structuredContent.ok, false);

  let postRefusedCalls = 0;
  const postRefusedRes = await forwardMcpPanelApiCall(
    { method: 'POST', path: '/api/settings', body: { language: 'en-US' } },
    {
      resolveLeaseEndpoint: () => ({ port: 12345, token: 'a'.repeat(64) }),
      sleepFn: async () => {},
      callBridgeFn: async () => {
        postRefusedCalls += 1;
        if (postRefusedCalls === 1) {
          const err = new Error('refused');
          err.code = 'ECONNREFUSED';
          throw err;
        }
        return { ok: true, status: 200, data: { saved: true } };
      },
    }
  );
  assert.equal(postRefusedCalls, 2, 'POST retries on ECONNREFUSED');
  assert.equal(postRefusedRes.structuredContent.ok, true);

  let getResetCalls = 0;
  const getResetRes = await forwardMcpPanelApiCall(
    { method: 'GET', path: '/api/telemetry' },
    {
      resolveLeaseEndpoint: () => ({ port: 12345, token: 'a'.repeat(64) }),
      sleepFn: async () => {},
      callBridgeFn: async () => {
        getResetCalls += 1;
        if (getResetCalls === 1) {
          const err = new Error('reset');
          err.code = 'ECONNRESET';
          throw err;
        }
        return { ok: true, status: 200, data: { recovered: true } };
      },
    }
  );
  assert.equal(getResetCalls, 2, 'GET retries on ECONNRESET');
  assert.equal(getResetRes.structuredContent.ok, true);

  // Multibyte CJK chunking stays strictly < 1 MiB after JSON.stringify
  const cjkRaw = JSON.stringify({ text: '用'.repeat(400_000) });
  const cjkFirst = await forwardMcpPanelApiCall(
    { method: 'GET', path: '/api/telemetry' },
    {
      resolveLeaseEndpoint: () => ({ port: 12345, token: 'a'.repeat(64) }),
      callBridgeFn: async () => ({ ok: true, status: 200, rawJson: cjkRaw }),
    }
  );
  assert.equal(cjkFirst.structuredContent.ok, true);
  assert.ok(cjkFirst.structuredContent.chunked.totalChunks >= 2);
  let assembled = cjkFirst.structuredContent.chunked.chunk;
  assert.ok(Buffer.byteLength(JSON.stringify(assembled), 'utf8') < 1024 * 1024);
  const { id: cjkChunkId, totalChunks } = cjkFirst.structuredContent.chunked;
  for (let i = 1; i < totalChunks; i += 1) {
    const nextRes = await forwardMcpPanelApiCall({ chunkId: cjkChunkId, chunkIndex: i });
    assert.equal(nextRes.structuredContent.ok, true);
    assert.ok(
      Buffer.byteLength(JSON.stringify(nextRes.structuredContent.chunked.chunk), 'utf8') < 1024 * 1024
    );
    assembled += nextRes.structuredContent.chunked.chunk;
  }
  assert.equal(assembled, cjkRaw);

  const expectedToken = 'a'.repeat(64);
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      seen.push({
        method: req.method,
        url: req.url,
        origin: req.headers.origin,
        token: req.headers['x-usage-monitor-token'],
        endpoint: req.headers['x-usage-monitor-endpoint'],
        body: bodyStr ? JSON.parse(bodyStr) : null,
      });
      if (req.headers['x-usage-monitor-token'] !== expectedToken) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid bridge token' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, echo: req.url }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const getResp = await handleMcpJsonRpcMessageAsync(
      {
        jsonrpc: '2.0',
        id: 20,
        method: 'tools/call',
        params: {
          name: MCP_APP_API_TOOL_NAME,
          arguments: { method: 'GET', path: '/api/telemetry?delta=1' },
        },
      },
      '1.6.8',
      { resolveLeaseEndpoint: () => ({ port, token: expectedToken }) }
    );
    assert.equal(getResp.result.structuredContent.ok, true);
    assert.equal(getResp.result.structuredContent.data.echo, '/api/telemetry?delta=1');
    assert.equal(seen[0].origin, 'https://127.0.0.1:443');
    assert.equal(seen[0].token, expectedToken);

    const postResp = await handleMcpJsonRpcMessageAsync(
      {
        jsonrpc: '2.0',
        id: 21,
        method: 'tools/call',
        params: {
          name: MCP_APP_API_TOOL_NAME,
          arguments: {
            method: 'POST',
            path: '/api/settings',
            body: { language: 'en-US' },
            endpointId: 'remote:devbox',
          },
        },
      },
      '1.6.8',
      { resolveLeaseEndpoint: () => ({ port, token: expectedToken }) }
    );
    assert.equal(postResp.result.structuredContent.ok, true);
    assert.equal(seen[1].method, 'POST');
    assert.equal(seen[1].endpoint, 'remote:devbox');
    assert.deepEqual(seen[1].body, { language: 'en-US' });

    let reads = 0;
    const retried = await forwardMcpPanelApiCall(
      { method: 'GET', path: '/api/accounts' },
      {
        resolveLeaseEndpoint: () => {
          reads += 1;
          return { port, token: reads === 1 ? 'b'.repeat(64) : expectedToken };
        },
        sleepFn: async () => {},
      }
    );
    assert.equal(retried.structuredContent.ok, true);
    assert.equal(reads, 2);

    const scratch = mkdtempSync(join(tmpdir(), 'ag-mcp-lease-'));
    try {
      const leasePath = join(scratch, 'window-bridge-lease.json');
      writeFileSync(
        leasePath,
        JSON.stringify({
          pid: process.pid,
          bridgePort: port,
          bridgeToken: expectedToken,
          updatedAtMs: Date.now(),
        }),
        'utf8'
      );
      const ep = resolveActiveBridgeLeaseEndpoint({ leaseFilePath: leasePath });
      assert.equal(ep?.port, port);
      assert.equal(ep?.token, expectedToken);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('MCP App inline bootstrap validates event.source, cleans stale theme vars, maps tertiary to --muted only, and handles corrupt chunks', async (t) => {
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  t.after(() => {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
  });

  const attrs = new Map();
  const styles = new Map();
  const mockDocEl = {
    setAttribute(k, v) {
      attrs.set(k, String(v));
    },
    removeAttribute(k) {
      attrs.delete(k);
    },
    getAttribute(k) {
      return attrs.has(k) ? attrs.get(k) : null;
    },
    style: {
      colorScheme: '',
      setProperty(k, v) {
        styles.set(k, String(v));
      },
      removeProperty(k) {
        styles.delete(k);
      },
      getPropertyValue(k) {
        return styles.get(k) || '';
      },
    },
  };
  const messageListeners = [];
  const sentToParent = [];
  const mockParent = {
    postMessage(payload) {
      sentToParent.push(payload);
    },
  };
  const mockWin = {
    parent: mockParent,
    location: { protocol: 'https:', href: 'https://sandbox.invalid/' },
    addEventListener(type, fn) {
      if (type === 'message') messageListeners.push(fn);
    },
    removeEventListener() {},
  };
  const mockDoc = { documentElement: mockDocEl };

  const emitFromSource = (source, data) => {
    for (const fn of messageListeners) fn({ source, data });
  };
  const emitFromParent = (data) => emitFromSource(mockParent, data);

  vm.runInNewContext(buildMcpAppBootstrapScript({ version: '1.6.8' }), {
    window: mockWin,
    document: mockDoc,
    setTimeout,
    clearTimeout,
    Promise,
    Map,
    Error,
    Object,
    Array,
    Number,
    String,
    Boolean,
    JSON,
  });

  assert.equal(attrs.get('data-standalone'), 'true');
  assert.equal(attrs.get('data-mcp-app'), 'true');
  assert.equal(sentToParent.length, 1);
  assert.equal(sentToParent[0].method, 'ui/initialize');
  assert.equal(sentToParent[0].params.appInfo.version, '1.6.8');

  globalThis.window = mockWin;
  globalThis.document = mockDoc;
  assert.equal(isMcpAppMode(), true);
  assert.equal(canSafelyReloadSidecarWindow(), false);
  assert.deepEqual(triggerSidecarBundleReload('12345'), { mode: 'skip' });

  // Spoofed message with null/missing event.source MUST be ignored
  emitFromSource(null, {
    jsonrpc: '2.0',
    method: 'ui/notifications/host-context-changed',
    params: { theme: 'dark', styles: { variables: { '--color-background-primary': '#000000' } } },
  });
  assert.equal(styles.has('--background'), false);

  const pendingTelemetry = callSidecarApi('/api/telemetry');

  // Host replies to ui/initialize with dark theme + variables (no --secondary mapping from tertiary!)
  emitFromParent({
    jsonrpc: '2.0',
    id: sentToParent[0].id,
    result: {
      protocolVersion: '2026-01-26',
      hostCapabilities: { serverTools: {}, openLinks: {} },
      hostContext: {
        theme: 'dark',
        styles: {
          variables: {
            '--color-background-primary': '#111318',
            '--color-background-secondary': '#191c24',
            '--color-background-tertiary': '#222633',
            '--color-text-primary': '#f2f4f8',
            '--color-border-primary': '#2d3240',
          },
        },
      },
    },
  });

  await Promise.resolve();
  await Promise.resolve();

  assert.equal(attrs.get('data-theme'), 'dark');
  assert.equal(styles.get('--background'), '#111318');
  assert.equal(styles.get('--card'), '#191c24');
  assert.equal(styles.get('--muted'), '#222633');
  assert.equal(styles.has('--secondary'), false, 'tertiary must NOT map to --secondary');

  // Theme switch removes stale inline vars that were omitted in the new hostContext
  emitFromParent({
    jsonrpc: '2.0',
    method: 'ui/notifications/host-context-changed',
    params: {
      theme: 'light',
      styles: { variables: { '--color-background-primary': '#ffffff' } },
    },
  });
  assert.equal(attrs.get('data-theme'), 'light');
  assert.equal(styles.get('--background'), '#ffffff');
  assert.equal(styles.has('--card'), false, 'stale --card must be removed on theme switch');
  assert.equal(styles.has('--muted'), false, 'stale --muted must be removed on theme switch');

  // Theme-only update without color variables clears data-theme rather than leaving bare marker
  emitFromParent({
    jsonrpc: '2.0',
    method: 'ui/notifications/host-context-changed',
    params: { theme: 'dark', styles: { variables: {} } },
  });
  assert.equal(attrs.has('data-theme'), false);

  // Resolve pending telemetry
  emitFromParent({
    jsonrpc: '2.0',
    id: sentToParent[2].id,
    result: {
      content: [{ type: 'text', text: '' }],
      structuredContent: { ok: true, status: 200, data: { activeConversation: { cascadeId: 'c1' } } },
    },
  });
  const telData = await pendingTelemetry;
  assert.equal(telData.activeConversation.cascadeId, 'c1');

  // openExternalUrl delegates to MCP App openLink RPC
  const openPromise = openExternalUrl('https://example.com/docs');
  await new Promise((r) => setTimeout(r, 0));
  const openCall = sentToParent[sentToParent.length - 1];
  assert.equal(openCall.method, 'ui/open-link');
  assert.equal(openCall.params.url, 'https://example.com/docs');
  emitFromParent({ jsonrpc: '2.0', id: openCall.id, result: {} });
  assert.equal(await openPromise, true);

  // Corrupt chunk payload rejects cleanly with httpStatus 502
  const corruptPromise = callSidecarApi('/api/telemetry?bad=1');
  await new Promise((r) => setTimeout(r, 0));
  const badCall = sentToParent[sentToParent.length - 1];
  emitFromParent({
    jsonrpc: '2.0',
    id: badCall.id,
    result: {
      content: [{ type: 'text', text: '' }],
      structuredContent: {
        ok: true,
        status: 200,
        chunked: { id: 'chk_bad', totalChunks: 1, chunkIndex: 0, chunk: '{corrupt json' },
      },
    },
  });
  await assert.rejects(corruptPromise, (err) => err?.httpStatus === 502);
});

test('hasNativeHostTheme preserves fallback style in MCP App when data-theme is present without inline host vars', () => {
  const { document, makeElement } = createMockDom();
  document.documentElement.setAttribute('data-standalone', 'true');
  document.documentElement.setAttribute('data-mcp-app', 'true');
  document.documentElement.setAttribute('data-theme', 'dark');
  const fallback = makeElement('style');
  fallback.id = 'ag-host-theme-fallback';
  fallback.textContent = ':root { --background: #1b1d24; }';
  document.head.appendChild(fallback);

  assert.equal(hasNativeHostTheme(document), false);
  const res = syncHostThemeFallback(null, { doc: document, isStandalone: false, telemetryLoaded: false });
  assert.equal(res.mode, 'bridged');
  assert.equal(document.getElementById('ag-host-theme-fallback'), fallback);

  // Once host injects inline --background, native host theme takes over
  document.documentElement.style.setProperty('--background', '#111318');
  assert.equal(hasNativeHostTheme(document), true);
});

test('Sidebar-only mode maintains lease heartbeat and loopback bridge without scanning CDP ports', async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), 'ag-mcp-sidebar-lease-'));
  const leasePath = join(scratch, 'window-bridge-lease.json');
  let cdpProbeCalls = 0;

  const controller = createWindowBridgeController({
    env: {},
    homeDir: scratch,
    leaseFilePath: leasePath,
    existsHostFn: () => false,
    getSettingsFn: () => ({ enableWindowOverlay: false, windowMountMode: 'sidebar' }),
    getBundleVersionFn: () => '100',
    handleApiRequest: async () => ({ status: 200, body: '{}' }),
    readAssetFn: async () => '',
    portProberOptions: {
      probeHttpPortFn: async () => {
        cdpProbeCalls += 1;
        return { ok: false, reason: 'econnrefused' };
      },
    },
  });
  t.after(async () => {
    await controller.stop({ disposeWindows: false });
    rmSync(scratch, { recursive: true, force: true });
  });

  const syncRes = await controller.syncAllWindows();
  assert.equal(syncRes.ok, true);
  assert.equal(syncRes.enabled, false);
  assert.equal(cdpProbeCalls, 0, 'Sidebar mode must not scan CDP ports');

  // Wait briefly for async ensureBridgeServer() triggered on leadership acquisition
  let lease = null;
  for (let i = 0; i < 40; i += 1) {
    try {
      lease = JSON.parse(readFileSync(leasePath, 'utf8'));
      if (lease?.bridgePort > 0 && lease?.bridgeToken) break;
    } catch {
      // Wait for lease write
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(lease?.pid, process.pid);
  assert.ok(Number(lease?.bridgePort) > 0, 'Bridge server must start on leadership acquisition in sidebar mode');
  assert.ok(String(lease?.bridgeToken || '').length >= 32);
  assert.ok(Number(lease?.updatedAtMs) > 0);
});
