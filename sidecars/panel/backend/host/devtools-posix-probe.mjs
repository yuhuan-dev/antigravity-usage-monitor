/**
 * @fileoverview macOS / Linux 下 VS Code 主进程回环调试端口兜底发现。
 */

const POSIX_VSCODE_CONFIG = {
  darwin: {
    executableField: 'comm',
    binaries: [
      '/Applications/Visual Studio Code.app/Contents/MacOS/Code',
      '/Applications/Visual Studio Code.app/Contents/MacOS/Electron',
      '/Applications/Visual Studio Code - Insiders.app/Contents/MacOS/Code - Insiders',
      '/Applications/Visual Studio Code - Insiders.app/Contents/MacOS/Electron',
    ],
    pattern: /^\/Users\/[^/]+\/Applications\/Visual Studio Code(?: - Insiders)?\.app\/Contents\/MacOS\/(?:Code(?: - Insiders)?|Electron)$/,
    lsof: '/usr/sbin/lsof',
  },
  linux: {
    executableField: 'exe',
    binaries: ['/usr/share/code/code', '/usr/share/code-insiders/code-insiders'],
    pattern: /^\/snap\/code(?:-insiders)?\/[^/]+\/usr\/share\/code(?:-insiders)?\/code(?:-insiders)?$/,
    lsof: '/usr/bin/lsof',
  },
};

export function isPosixVsCodeProbePlatform(platform) {
  return typeof platform === 'string' && Object.hasOwn(POSIX_VSCODE_CONFIG, platform);
}

function matchesVsCodeExecutable(executable, platform, config) {
  const normalized = platform === 'linux' ? executable.replace(/ \(deleted\)$/, '') : executable;
  return config.binaries.includes(normalized) || Boolean(config.pattern?.test(normalized));
}

// Linux 的 Electron 子进程与主进程共用可执行文件，须排除带 --type 或 Electron-as-Node 的辅助进程。
function isLinuxCodeMainProcess(pid, readFn) {
  try {
    const argv = readFn(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    return (
      Boolean(argv[0]) &&
      !argv.some(
        (arg) =>
          arg === '--type' ||
          arg.startsWith('--type=') ||
          arg === '--ms-enable-electron-run-as-node'
      )
    );
  } catch {
    return false;
  }
}

/**
 * 在 macOS / Linux 下通过 `ps` + `lsof` 枚举当前用户 VS Code 主进程在 IPv4 回环地址上的监听端口。
 * Linux 侧依赖 `procps-ng >= 3.3.17`（`exe` 列）与 `/usr/bin/lsof`；不可用时安静退回空列表。
 *
 * @param {Set<'ide'|'desktop'|'vscode'>} products
 * @param {string} platform
 * @param {(bin: string, args: string[], opts: object) => Promise<string>} execFn
 * @param {(path: string, enc: string) => string} readFn
 * @returns {Promise<Array<{ product: 'vscode', port: number }>>}
 */
export async function discoverPosixVsCodePorts(products, platform, execFn, readFn) {
  if (!isPosixVsCodeProbePlatform(platform) || !(products instanceof Set) || !products.has('vscode')) {
    return [];
  }
  const config = POSIX_VSCODE_CONFIG[platform];
  if (typeof process?.getuid !== 'function') return [];
  const uid = String(process.getuid());
  const opts = { encoding: 'utf8', timeout: 2000, maxBuffer: 1024 * 1024 };
  let rows = '';
  try {
    rows = await execFn(
      '/bin/ps',
      ['-U', uid, '-ww', '-o', `pid=,uid=,${config.executableField}=`],
      opts
    );
  } catch {
    return [];
  }
  const pids = new Set();
  for (const row of String(rows || '').split('\n')) {
    const match = /^\s*([1-9]\d*)\s+(\d+)\s+(.+)$/.exec(row.trimEnd());
    if (!match) continue;
    const [, pid, owner, executable] = match;
    if (owner !== uid || !matchesVsCodeExecutable(executable, platform, config)) continue;
    if (platform === 'linux' && !isLinuxCodeMainProcess(pid, readFn)) continue;
    pids.add(pid);
  }
  if (!pids.size) return [];

  let sockets = '';
  try {
    sockets = await execFn(
      config.lsof,
      ['-nP', '-a', '-p', [...pids].join(','), '-u', uid, '-i4TCP@127.0.0.1', '-sTCP:LISTEN', '-Fpn'],
      opts
    );
  } catch (err) {
    sockets = String(err?.stdout || '');
    if (!sockets) return [];
  }
  const ports = new Set();
  let owned = false;
  for (const line of String(sockets || '').split('\n')) {
    if (line.startsWith('p')) owned = pids.has(line.slice(1));
    const match = owned && /^n127\.0\.0\.1:(\d+)$/.exec(line);
    if (!match) continue;
    const port = Number(match[1]);
    if (port >= 1024 && port <= 65535) ports.add(port);
  }
  return Array.from(ports, (port) => ({ product: 'vscode', port }));
}
