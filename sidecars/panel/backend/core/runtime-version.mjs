/** @fileoverview 运行时代码版本计算。 */

import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { HERE, LOCAL_CATALOG_FILE } from './paths.mjs';

const RUNTIME_CODE_VERSION_TTL_MS = 5_000;
const RUNTIME_CODE_EXCLUDED_DIRECTORIES = new Set(['data', 'test', 'src', 'node_modules', 'dist', 'plan']);
const RUNTIME_CODE_ROOT_CANDIDATES = [
  join(HERE, 'app.js'),
  join(HERE, 'styles.css'),
  join(HERE, 'main.mjs'),
  join(HERE, 'standalone.mjs'),
  join(HERE, 'bridge-daemon.mjs'),
  join(HERE, 'mcp-entry.mjs'),
  join(HERE, 'cli-statusline.mjs'),
  join(HERE, 'cli-usage.mjs'),
  join(HERE, 'cli-usage-hook.mjs'),
  LOCAL_CATALOG_FILE,
];
const RUNTIME_CODE_SCAN_ROOTS = [join(HERE, 'shared'), join(HERE, 'backend')];

let cachedRuntimeCodeVersion = '';
let cachedRuntimeCodeVersionAtMs = 0;

function collectRuntimeCodeCandidates(dir, candidates) {
  try {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const target = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!entry.name.startsWith('.') && !RUNTIME_CODE_EXCLUDED_DIRECTORIES.has(entry.name)) {
          collectRuntimeCodeCandidates(target, candidates);
        }
      } else if (entry.isFile() && (entry.name.endsWith('.mjs') || entry.name.endsWith('.js'))) {
        candidates.push(target);
      }
    }
  } catch {
    // 忽略单个目录列举异常，其余代码候选仍参与版本计算
  }
}

/**
 * 计算前端产物与后端源码文件的最大修改时间戳，用于插件热更新后触发客户端重载。
 * 采用短 TTL 内存合并缓存；缓存命中零 I/O，过期、时钟回拨或 force 时重新扫描，
 * 不持有常驻 fs.watch 句柄（规避 macOS libuv FSEvents 周期重建导致的原生内存泄漏及 Windows 目录句柄锁）。
 *
 * @param {{ force?: boolean }} [options={}]
 * @returns {string}
 */
export function computeRuntimeCodeVersion(options = {}) {
  const nowMs = Date.now();
  if (
    !options?.force &&
    cachedRuntimeCodeVersion &&
    nowMs >= cachedRuntimeCodeVersionAtMs &&
    nowMs - cachedRuntimeCodeVersionAtMs < RUNTIME_CODE_VERSION_TTL_MS
  ) {
    return cachedRuntimeCodeVersion;
  }
  let maxMtime = 0;
  const candidates = RUNTIME_CODE_ROOT_CANDIDATES.slice();
  for (const rootDir of RUNTIME_CODE_SCAN_ROOTS) {
    collectRuntimeCodeCandidates(rootDir, candidates);
  }
  candidates.sort();
  let hash = 0x811c9dc5;
  let counted = 0;
  for (const file of candidates) {
    try {
      const st = statSync(file, { throwIfNoEntry: false });
      if (st) {
        const mtime = Math.floor(st.mtimeMs || 0);
        const size = Math.floor(st.size || 0);
        if (mtime > maxMtime) maxMtime = mtime;
        counted += 1;
        const entry = `${file}|${mtime}|${size}`;
        for (let i = 0; i < entry.length; i += 1) {
          hash ^= entry.charCodeAt(i);
          hash = Math.imul(hash, 0x01000193);
        }
      }
    } catch {
      // 忽略单文件 stat 异常
    }
  }
  const digest = (hash >>> 0).toString(16).padStart(8, '0');
  cachedRuntimeCodeVersion = `${maxMtime || nowMs}-${counted}-${digest}`;
  cachedRuntimeCodeVersionAtMs = nowMs;
  return cachedRuntimeCodeVersion;
}
