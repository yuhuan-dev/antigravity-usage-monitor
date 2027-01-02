/** @fileoverview Remote-SSH 主机协调器；独占连接、转发优先级和退避状态。 */

import {
  IDE_SSH_REMOTE_PROBE_SH,
  buildSshProbeCommandArgs,
  buildWslProbeCommandArgs,
  defaultHandshakeLsOrigin,
  defaultOpenLoopbackSshTunnel,
  getIdeSshNodeDeps,
  handshakeIdeSshTunnel,
  parseRemoteProbeCapabilities,
  parseRemoteProbeStdout,
} from './ssh-probe.mjs';
import { lsRuntimeEndpoint } from '../core/environment.mjs';

const IDE_SSH_BACKOFF_STEPS_MS = Object.freeze([30_000, 120_000, 300_000]);

const IDE_SSH_ABSENT_BACKOFF_STEPS_MS = Object.freeze([60_000, 180_000, 300_000]);

const IDE_SSH_CLI_IDLE_RETRY_MS = 15_000;

const IDE_SSH_HEALTHY_CACHE_TTL_MS = 20_000;

const IDE_SSH_REVALIDATE_HANDSHAKE_TIMEOUT_MS = 3_000;

const IDE_SSH_MAX_HOSTS = 32;

const IDE_SSH_MAX_TUNNEL_PORT_ATTEMPTS = 4;

const IDE_SSH_TIER1B_MAX_BUDGET_MS = 12_000;

/**
 * 创建按主机隔离的 IDE Remote-SSH 守护发现与回环隧道协调器。
 *
 * @param {{
 *   execSshProbeFn?: ((args: string[], timeoutMs: number) => Promise<string>)|null,
 *   handshakeFn?: ((baseUrl: string, csrfToken: string, timeoutMs?: number) => Promise<boolean>)|null,
 *   openTunnelFn?: ((params: { parsedAuthority: object, remotePort: number }) => Promise<{ localPort: number, remotePort: number, isAlive: () => boolean, close: () => void }>)|null,
 *   nowFn?: () => number,
 *   allowInTest?: boolean,
 * }} [options]
 */
export function createIdeRemoteSshCoordinator(options = {}) {
  const nowFn = options.nowFn || Date.now;
  const handshakeFn = options.handshakeFn || defaultHandshakeLsOrigin;
  const openTunnelFn = options.openTunnelFn || defaultOpenLoopbackSshTunnel;
  const allowInTest = Boolean(options.allowInTest);

  const execSshProbe =
    options.execSshProbeFn ||
    (async (sshArgs, timeoutMs = 6500) => {
      const { execFile } = await getIdeSshNodeDeps();
      if (typeof execFile !== 'function') {
        throw new Error('child_process.execFile unavailable');
      }
      return new Promise((resolve, reject) => {
        const child = execFile(
          'ssh',
          sshArgs,
          {
            windowsHide: true,
            timeout: timeoutMs,
            maxBuffer: 512 * 1024,
          },
          (err, stdout) => {
            if (err) {
              reject(err);
              return;
            }
            resolve(String(stdout || ''));
          }
        );
        if (child?.stdin) {
          child.stdin.on('error', () => {
            // 忽略远端提前关闭管道导致的 EPIPE
          });
          child.stdin.end(`${IDE_SSH_REMOTE_PROBE_SH}\n`);
        }
      });
    });

  const execWslProbe =
    options.execWslProbeFn ||
    (async (wslArgs, timeoutMs = 6500) => {
      const { execFile } = await getIdeSshNodeDeps();
      if (typeof execFile !== 'function') {
        throw new Error('child_process.execFile unavailable');
      }
      return new Promise((resolve, reject) => {
        const child = execFile(
          'wsl.exe',
          wslArgs,
          {
            windowsHide: true,
            timeout: timeoutMs,
            maxBuffer: 512 * 1024,
          },
          (err, stdout) => {
            if (err) {
              reject(err);
              return;
            }
            resolve(String(stdout || ''));
          }
        );
        if (child?.stdin) {
          child.stdin.on('error', () => {
            // 忽略发行版提前关闭管道导致的 EPIPE
          });
          child.stdin.end(`${IDE_SSH_REMOTE_PROBE_SH}\n`);
        }
      });
    });

  /**
   * @type {Map<string, {
   *   failCount: number,
   *   backoffUntilMs: number,
   *   resolvedBaseUrl: string,
   *   resolvedCsrfToken: string,
   *   resolvedMode: 'forwarded'|'tunnel'|'',
   *   verifiedAtMs: number,
   *   tunnel: { localPort: number, remotePort: number, isAlive: () => boolean, close: () => void }|null,
   *   inFlight: Promise<any>|null,
   * }>}
   */
  const hostStateMap = new Map();

  const emptyCapabilities = Object.freeze({
    known: false,
    hasCli: false,
    hasCliPlugin: false,
    hasVsCodeExt: false,
  });

  function getOrCreateHostState(stableHostKey) {
    const key = String(stableHostKey || '').trim().toLowerCase();
    let st = hostStateMap.get(key);
    if (!st) {
      if (hostStateMap.size >= IDE_SSH_MAX_HOSTS) {
        const oldestKey = hostStateMap.keys().next().value;
        if (oldestKey !== undefined) {
          disposeHost(oldestKey);
        }
      }
      st = {
        disposed: false,
        failCount: 0,
        absentCount: 0,
        backoffUntilMs: 0,
        discoveredTokens: [],
        triedForwardedInBackoff: new Set(),
        capabilities: { ...emptyCapabilities },
        resolvedBaseUrl: '',
        resolvedCsrfToken: '',
        resolvedMode: '',
        verifiedAtMs: 0,
        tunnel: null,
        inFlight: null,
      };
      hostStateMap.set(key, st);
    }
    return st;
  }

  function closeHostTunnel(st) {
    if (st?.tunnel) {
      try {
        st.tunnel.close();
      } catch {
        // 忽略关闭异常
      }
      st.tunnel = null;
    }
  }

  function disposeHost(stableHostKey) {
    const key = String(stableHostKey || '').trim().toLowerCase();
    const st = hostStateMap.get(key);
    if (!st) return;
    st.disposed = true;
    closeHostTunnel(st);
    hostStateMap.delete(key);
  }

  function disposeAll() {
    for (const st of hostStateMap.values()) {
      st.disposed = true;
      closeHostTunnel(st);
    }
    hostStateMap.clear();
  }

  function pruneInactiveHosts(activeHostKeys) {
    const keep = new Set();
    if (activeHostKeys && typeof activeHostKeys[Symbol.iterator] === 'function') {
      for (const rawKey of activeHostKeys) {
        const normKey = String(rawKey || '').trim().toLowerCase();
        if (normKey) keep.add(normKey);
      }
    }
    for (const key of Array.from(hostStateMap.keys())) {
      if (!keep.has(key)) {
        disposeHost(key);
      }
    }
  }

  /**
   * 解析目标 IDE / VS Code Remote-SSH 主机的最佳回环 RPC 连接参数（优先配对已转发端口，按需建立回环隧道）。
   *
   * @param {{
   *   parsedAuthority: { isSshRemote: boolean, host: string, user: string, port: number, sshDestination: string, stableHostKey: string, displayLabel: string },
   *   forwardedOrigins?: string[],
   *   requireCapabilities?: boolean,
   * }} params
   */
  async function resolveEndpointConnection({
    parsedAuthority,
    forwardedOrigins = [],
    requireCapabilities = false,
    localHubPorts = null,
    localHubTokens = null,
    lastSuccessfulRpcAtMs = 0,
    endpoint = null,
  } = {}) {
    const isSsh = Boolean(parsedAuthority?.isSshRemote);
    const isWsl = Boolean(parsedAuthority?.isWslRemote && parsedAuthority.distro);
    if ((!isSsh && !isWsl) || !parsedAuthority?.stableHostKey) {
      return {
        ok: false,
        reason: 'not_ssh_remote',
        baseUrl: '',
        csrfToken: '',
        mode: '',
        capabilities: { ...emptyCapabilities },
      };
    }
    const hasCustomProbe = isWsl ? Boolean(options.execWslProbeFn) : Boolean(options.execSshProbeFn);
    if (lsRuntimeEndpoint.addr === 'test.invalid' && !allowInTest && !hasCustomProbe) {
      return {
        ok: false,
        reason: 'test_sandbox_skipped',
        baseUrl: '',
        csrfToken: '',
        mode: '',
        capabilities: { ...emptyCapabilities },
      };
    }

    const hostKey = parsedAuthority.stableHostKey;
    const st = getOrCreateHostState(hostKey);
    const nowMs = nowFn();

    const cleanForwarded = Array.from(
      new Set(
        (Array.isArray(forwardedOrigins) ? forwardedOrigins : [])
          .map((o) => String(o || '').trim().replace(/\/+$/, ''))
          .filter((o) => /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+$/i.test(o))
      )
    );

    const readFreshRpcAtMs = () =>
      Math.max(Number(lastSuccessfulRpcAtMs || 0), Number(endpoint?.lastSuccessfulRpcAtMs || 0));
    const isConnectionLive = () =>
      Boolean(st.resolvedBaseUrl && (st.resolvedMode !== 'tunnel' || st.tunnel?.isAlive?.()));
    const isFreshByRecentRpc = (refNowMs) => {
      const rpcMs = readFreshRpcAtMs();
      return (
        rpcMs > 0 &&
        rpcMs >= st.verifiedAtMs &&
        refNowMs - rpcMs < IDE_SSH_HEALTHY_CACHE_TTL_MS
      );
    };

    if (
      isConnectionLive() &&
      (nowMs - st.verifiedAtMs < IDE_SSH_HEALTHY_CACHE_TTL_MS || isFreshByRecentRpc(nowMs))
    ) {
      const rpcMs = readFreshRpcAtMs();
      if (rpcMs > st.verifiedAtMs && nowMs - rpcMs < IDE_SSH_HEALTHY_CACHE_TTL_MS) {
        st.verifiedAtMs = rpcMs;
      }
      return {
        ok: true,
        cached: true,
        baseUrl: st.resolvedBaseUrl,
        csrfToken: st.resolvedCsrfToken,
        mode: st.resolvedMode,
        capabilities: { ...st.capabilities },
      };
    }

    if (nowMs < st.backoffUntilMs) {
      // 若此前因无聊天子帧导致隧道失败退避，随后用户打开了聊天面板出现新的已转发端口，允许零 SSH 开销尝试一次本地配对
      const untriedOrigins = cleanForwarded.filter((o) => !st.triedForwardedInBackoff.has(o));
      if (untriedOrigins.length > 0 && st.discoveredTokens.length > 0) {
        for (const origin of untriedOrigins) {
          st.triedForwardedInBackoff.add(origin);
          for (const tok of st.discoveredTokens) {
            if (await handshakeFn(origin, tok, 1000)) {
              if (st.disposed) {
                return {
                  ok: false,
                  reason: 'disposed',
                  baseUrl: '',
                  csrfToken: '',
                  mode: '',
                  capabilities: { ...st.capabilities },
                };
              }
              closeHostTunnel(st);
              st.failCount = 0;
              st.absentCount = 0;
              st.backoffUntilMs = 0;
              st.triedForwardedInBackoff.clear();
              st.resolvedBaseUrl = origin;
              st.resolvedCsrfToken = tok;
              st.resolvedMode = 'forwarded';
              st.verifiedAtMs = nowFn();
              return {
                ok: true,
                baseUrl: origin,
                csrfToken: tok,
                mode: 'forwarded',
                capabilities: { ...st.capabilities },
              };
            }
          }
        }
      }
      return {
        ok: false,
        reason: 'backoff',
        backoffUntilMs: st.backoffUntilMs,
        baseUrl: cleanForwarded[0] || '',
        csrfToken: '',
        mode: '',
        capabilities: { ...st.capabilities },
      };
    }

    if (st.inFlight) {
      return st.inFlight;
    }

    st.inFlight = (async () => {
      // 若之前已有已验证连接但刚过 TTL，先做一次轻量握手续期（或复核近期成功 RPC 活跃度），避免重下载期间误拆隧道
      if (
        isConnectionLive() &&
        (isFreshByRecentRpc(nowFn()) ||
          (await handshakeFn(
            st.resolvedBaseUrl,
            st.resolvedCsrfToken,
            IDE_SSH_REVALIDATE_HANDSHAKE_TIMEOUT_MS
          )) ||
          (isConnectionLive() && isFreshByRecentRpc(nowFn())))
      ) {
        if (st.disposed) {
          closeHostTunnel(st);
          return {
            ok: false,
            reason: 'disposed',
            baseUrl: '',
            csrfToken: '',
            mode: '',
            capabilities: { ...st.capabilities },
          };
        }
        st.verifiedAtMs = nowFn();
        return {
          ok: true,
          cached: true,
          baseUrl: st.resolvedBaseUrl,
          csrfToken: st.resolvedCsrfToken,
          mode: st.resolvedMode,
          capabilities: { ...st.capabilities },
        };
      }

      const probeArgs = isWsl
        ? buildWslProbeCommandArgs(parsedAuthority)
        : buildSshProbeCommandArgs(parsedAuthority, 5);
      if (!probeArgs) {
        return {
          ok: false,
          reason: 'invalid_authority',
          baseUrl: '',
          csrfToken: '',
          mode: '',
          capabilities: { ...emptyCapabilities },
        };
      }

      let probeStdout = '';
      try {
        probeStdout = isWsl
          ? await execWslProbe(probeArgs, 6500)
          : await execSshProbe(probeArgs, 6500);
      } catch {
        if (st.disposed) {
          return {
            ok: false,
            reason: 'disposed',
            baseUrl: '',
            csrfToken: '',
            mode: '',
            capabilities: { ...st.capabilities },
          };
        }
        st.failCount += 1;
        const stepIdx = Math.min(st.failCount - 1, IDE_SSH_BACKOFF_STEPS_MS.length - 1);
        st.backoffUntilMs = nowFn() + IDE_SSH_BACKOFF_STEPS_MS[stepIdx];
        st.triedForwardedInBackoff.clear();
        closeHostTunnel(st);
        st.resolvedBaseUrl = '';
        st.resolvedCsrfToken = '';
        st.resolvedMode = '';
        return {
          ok: false,
          reason: isWsl ? 'wsl_probe_failed' : 'ssh_probe_failed',
          backoffUntilMs: st.backoffUntilMs,
          baseUrl: cleanForwarded[0] || '',
          csrfToken: '',
          mode: '',
          capabilities: { ...st.capabilities },
        };
      }
      if (st.disposed) {
        return {
          ok: false,
          reason: 'disposed',
          baseUrl: '',
          csrfToken: '',
          mode: '',
          capabilities: { ...st.capabilities },
        };
      }

      const probedCapabilities = parseRemoteProbeCapabilities(probeStdout);
      if (probedCapabilities.known) {
        st.capabilities = probedCapabilities;
      }

      // 标准 VS Code Remote-SSH 未打开扩展时：若远端既无 VS Code Antigravity 扩展也无 agy CLI 插件，绝不拉起隧道
      if (
        requireCapabilities &&
        st.capabilities.known &&
        !st.capabilities.hasCliPlugin &&
        !st.capabilities.hasVsCodeExt &&
        cleanForwarded.length === 0
      ) {
        closeHostTunnel(st);
        st.resolvedBaseUrl = '';
        st.resolvedCsrfToken = '';
        st.resolvedMode = '';
        st.absentCount += 1;
        const absIdx = Math.min(st.absentCount - 1, IDE_SSH_ABSENT_BACKOFF_STEPS_MS.length - 1);
        st.backoffUntilMs = nowFn() + IDE_SSH_ABSENT_BACKOFF_STEPS_MS[absIdx];
        st.triedForwardedInBackoff.clear();
        return {
          ok: false,
          reason: 'no_remote_plugin',
          backoffUntilMs: st.backoffUntilMs,
          baseUrl: '',
          csrfToken: '',
          mode: '',
          capabilities: { ...st.capabilities },
        };
      }
      st.absentCount = 0;

      const candidates = parseRemoteProbeStdout(probeStdout);
      if (candidates.length === 0) {
        closeHostTunnel(st);
        st.resolvedBaseUrl = '';
        st.resolvedCsrfToken = '';
        st.resolvedMode = '';
        st.failCount += 1;
        const retryDelayMs =
          st.capabilities.known && st.capabilities.hasCliPlugin && !st.capabilities.hasVsCodeExt
            ? IDE_SSH_CLI_IDLE_RETRY_MS
            : IDE_SSH_BACKOFF_STEPS_MS[0];
        st.backoffUntilMs = nowFn() + retryDelayMs;
        st.triedForwardedInBackoff.clear();
        return {
          ok: false,
          reason: 'no_remote_daemon',
          backoffUntilMs: st.backoffUntilMs,
          baseUrl: cleanForwarded[0] || '',
          csrfToken: '',
          mode: '',
          capabilities: { ...st.capabilities },
        };
      }

      // Tier 1a: 优先与 IDE 已经转发到本机的回环聊天端口做 GetUserStatus 握手（零额外隧道）
      const uniqueTokens = Array.from(
        new Set(candidates.map((c) => c.csrfToken).filter(Boolean))
      );
      st.discoveredTokens = uniqueTokens;
      if (cleanForwarded.length > 0) {
        const tokensToTry = uniqueTokens.length > 0 ? uniqueTokens : [''];
        for (const origin of cleanForwarded) {
          for (const tok of tokensToTry) {
            if (await handshakeFn(origin, tok, 1200)) {
              if (st.disposed) {
                return {
                  ok: false,
                  reason: 'disposed',
                  baseUrl: '',
                  csrfToken: '',
                  mode: '',
                  capabilities: { ...st.capabilities },
                };
              }
              closeHostTunnel(st);
              st.failCount = 0;
              st.backoffUntilMs = 0;
              st.triedForwardedInBackoff.clear();
              st.resolvedBaseUrl = origin;
              st.resolvedCsrfToken = tok;
              st.resolvedMode = 'forwarded';
              st.verifiedAtMs = nowFn();
              return {
                ok: true,
                baseUrl: origin,
                csrfToken: tok,
                mode: 'forwarded',
                capabilities: { ...st.capabilities },
              };
            }
          }
        }
      }

      // Tier 1b: 远端端口尚未转发至本机时，按需建立 127.0.0.1 受管回环隧道（去重且限制单轮尝试上限与总预算）
      const maxTunnelPorts = Math.max(
        1,
        Number(options.maxTunnelPortAttempts) || IDE_SSH_MAX_TUNNEL_PORT_ATTEMPTS
      );
      const tier1bDeadlineMs =
        nowFn() + Math.max(500, Number(options.tier1bMaxBudgetMs) || IDE_SSH_TIER1B_MAX_BUDGET_MS);
      const tier1bAttempts = [];
      const triedTunnelKeys = new Set();

      outerCollectLoop: for (const cand of candidates) {
        const httpsSet = new Set(cand.httpsPorts || []);
        for (const remotePort of cand.ports) {
          if (!Number.isInteger(remotePort) || remotePort <= 0 || remotePort > 65535) continue;
          const dedupeKey = `${remotePort}:${cand.csrfToken || ''}`;
          if (triedTunnelKeys.has(dedupeKey)) continue;
          if (tier1bAttempts.length >= maxTunnelPorts) {
            break outerCollectLoop;
          }
          triedTunnelKeys.add(dedupeKey);
          tier1bAttempts.push({ remotePort, csrfToken: cand.csrfToken, httpsSet });
        }
      }

      if (isWsl) {
        for (const att of tier1bAttempts) {
          if (nowFn() >= tier1bDeadlineMs) break;
          // WSL2 localhostForwarding 可在 Windows 回环直连，但必须避开本机 Windows Hub 端口冲突和令牌串用
          const collidesWithLocalHub = Boolean(
            localHubPorts?.has?.(att.remotePort) &&
              (!att.csrfToken || localHubTokens?.has?.(att.csrfToken))
          );
          if (collidesWithLocalHub) continue;
          try {
            const candidateBaseUrl = await handshakeIdeSshTunnel(
              handshakeFn, att.remotePort, att.remotePort, att.httpsSet, att.csrfToken
            );
            if (candidateBaseUrl) {
              if (st.disposed) {
                return {
                  ok: false,
                  reason: 'disposed',
                  baseUrl: '',
                  csrfToken: '',
                  mode: '',
                  capabilities: { ...st.capabilities },
                };
              }
              closeHostTunnel(st);
              st.failCount = 0;
              st.backoffUntilMs = 0;
              st.triedForwardedInBackoff.clear();
              st.resolvedBaseUrl = candidateBaseUrl;
              st.resolvedCsrfToken = att.csrfToken;
              st.resolvedMode = 'wsl-loopback';
              st.verifiedAtMs = nowFn();
              return {
                ok: true,
                baseUrl: candidateBaseUrl,
                csrfToken: att.csrfToken,
                mode: 'wsl-loopback',
                capabilities: { ...st.capabilities },
              };
            }
          } catch {
            // 忽略单端口直连握手失败，继续尝试候选端口
          }
        }
      } else {
        const uniqueRemotePorts = Array.from(new Set(tier1bAttempts.map((a) => a.remotePort)));
        const supportsMultiPort =
          openTunnelFn === defaultOpenLoopbackSshTunnel || openTunnelFn?.supportsMultiPort === true;
        let runSinglePortFallback = !(uniqueRemotePorts.length > 1 && supportsMultiPort);
        if (!runSinglePortFallback && nowFn() < tier1bDeadlineMs) {
          let multiTunnel = null;
          let multiOpenFailed = false;
          try {
            multiTunnel = await openTunnelFn({
              parsedAuthority,
              remotePort: uniqueRemotePorts[0],
              remotePorts: uniqueRemotePorts,
            });
          } catch {
            multiOpenFailed = true;
          }
          if (multiOpenFailed) {
            runSinglePortFallback = true;
          } else {
            try {
              if (st.disposed) {
                multiTunnel?.close?.();
                return {
                  ok: false,
                  reason: 'disposed',
                  baseUrl: '',
                  csrfToken: '',
                  mode: '',
                  capabilities: { ...st.capabilities },
                };
              }
              for (const att of tier1bAttempts) {
                if (nowFn() >= tier1bDeadlineMs) break;
                const mappedLocalPort =
                  multiTunnel?.localPortsByRemotePort?.get?.(att.remotePort) ||
                  (att.remotePort === multiTunnel?.remotePort ? multiTunnel.localPort : 0);
                if (!mappedLocalPort) continue;
                const candidateBaseUrl = await handshakeIdeSshTunnel(
                  handshakeFn, mappedLocalPort, att.remotePort, att.httpsSet, att.csrfToken
                );
                if (candidateBaseUrl) {
                  if (st.disposed) {
                    multiTunnel.close();
                    return {
                      ok: false,
                      reason: 'disposed',
                      baseUrl: '',
                      csrfToken: '',
                      mode: '',
                      capabilities: { ...st.capabilities },
                    };
                  }
                  closeHostTunnel(st);
                  st.tunnel = multiTunnel;
                  st.failCount = 0;
                  st.backoffUntilMs = 0;
                  st.triedForwardedInBackoff.clear();
                  st.resolvedBaseUrl = candidateBaseUrl;
                  st.resolvedCsrfToken = att.csrfToken;
                  st.resolvedMode = 'tunnel';
                  st.verifiedAtMs = nowFn();
                  return {
                    ok: true,
                    baseUrl: candidateBaseUrl,
                    csrfToken: att.csrfToken,
                    mode: 'tunnel',
                    capabilities: { ...st.capabilities },
                  };
                }
              }
              multiTunnel?.close?.();
            } catch {
              multiTunnel?.close?.();
            }
          }
        }
        if (runSinglePortFallback) {
          for (const att of tier1bAttempts) {
            if (nowFn() >= tier1bDeadlineMs) break;
            let tunnelHandle = null;
            try {
              tunnelHandle = await openTunnelFn({ parsedAuthority, remotePort: att.remotePort });
              if (st.disposed) {
                tunnelHandle?.close?.();
                return {
                  ok: false,
                  reason: 'disposed',
                  baseUrl: '',
                  csrfToken: '',
                  mode: '',
                  capabilities: { ...st.capabilities },
                };
              }
              const candidateBaseUrl = await handshakeIdeSshTunnel(
                handshakeFn, tunnelHandle.localPort, att.remotePort, att.httpsSet, att.csrfToken
              );
              if (candidateBaseUrl) {
                if (st.disposed) {
                  tunnelHandle.close();
                  return {
                    ok: false,
                    reason: 'disposed',
                    baseUrl: '',
                    csrfToken: '',
                    mode: '',
                    capabilities: { ...st.capabilities },
                  };
                }
                closeHostTunnel(st);
                st.tunnel = tunnelHandle;
                st.failCount = 0;
                st.backoffUntilMs = 0;
                st.triedForwardedInBackoff.clear();
                st.resolvedBaseUrl = candidateBaseUrl;
                st.resolvedCsrfToken = att.csrfToken;
                st.resolvedMode = 'tunnel';
                st.verifiedAtMs = nowFn();
                return {
                  ok: true,
                  baseUrl: candidateBaseUrl,
                  csrfToken: att.csrfToken,
                  mode: 'tunnel',
                  capabilities: { ...st.capabilities },
                };
              }
              tunnelHandle.close();
            } catch {
              tunnelHandle?.close?.();
            }
          }
        }
      }

      closeHostTunnel(st);
      st.resolvedBaseUrl = '';
      st.resolvedCsrfToken = '';
      st.resolvedMode = '';
      st.failCount += 1;
      const stepIdx = Math.min(st.failCount - 1, IDE_SSH_BACKOFF_STEPS_MS.length - 1);
      st.backoffUntilMs = nowFn() + IDE_SSH_BACKOFF_STEPS_MS[stepIdx];
      st.triedForwardedInBackoff = new Set(cleanForwarded);
      return {
        ok: false,
        reason: 'handshake_failed',
        backoffUntilMs: st.backoffUntilMs,
        baseUrl: cleanForwarded[0] || '',
        csrfToken: uniqueTokens[0] || '',
        mode: '',
        capabilities: { ...st.capabilities },
      };
    })().finally(() => {
      st.inFlight = null;
    });

    return st.inFlight;
  }

  return {
    resolveEndpointConnection,
    disposeHost,
    disposeAll,
    pruneInactiveHosts,
    getActiveHostCount: () => hostStateMap.size,
  };
}
