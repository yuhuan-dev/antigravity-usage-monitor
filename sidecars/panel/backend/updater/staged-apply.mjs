/**
 * @fileoverview 插件安全分阶段落盘、核心产物完整性自检与 Git 防截断快进更新。
 *
 * 宿主进程（如 `language_server`）监听 `plugin.json` 等插件清单/入口文件变更并在毫秒内重启 Sidecar
 * 且终止其子进程树。本模块负责：
 * 1. 核心产物非空与过期 `.git/index.lock` 只读自检（`inspectPluginInstallHealth`）；
 * 2. Git 变更清单安全解析（`parseGitDiffTreeNameStatusZ`）；
 * 3. Git 通道离线暂存检出、语法/完整性预检、非触发文件增量落盘、提前原子推进 `HEAD`/`.git/index`
 *    与触发文件压轴写入及全量回滚（`applyStagedGitFastForwardUpdate`）。
 */

import { compareSemver, isValidSemver, pluginUpdateState } from '../pricing/catalog.mjs';
import { LS_ADDR, lsRuntimeEndpoint } from '../core/environment.mjs';
import { PLUGIN_ROOT } from '../core/paths.mjs';
import { basename, dirname, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  cpSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { execFile } from 'node:child_process';
import { parentPort, threadId } from 'node:worker_threads';
import { loadJson } from '../storage/cache/json-files.mjs';

/**
 * 宿主进程可能监听插件清单或入口文件变更并在毫秒内重启 Sidecar。
 * 将这些触发文件延后至全量非触发文件落盘、废弃文件清理及 Git 引用/索引推进之后再按序落盘
 * （`plugin.json` 置于最后），防止更新半途被宿主强杀导致文件截断为 0 字节或残留 `.git/index.lock`。
 */
export const DEFERRED_UPDATE_TRIGGER_FILES = Object.freeze([
  join('sidecars', 'panel', 'main.mjs'),
  join('sidecars', 'panel', 'sidecar.json'),
  'mcp_config.json',
  'plugin.json',
]);

export const REQUIRED_PLUGIN_CORE_FILES = Object.freeze([
  'plugin.json',
  join('sidecars', 'panel', 'main.mjs'),
  join('sidecars', 'panel', 'app.js'),
  join('sidecars', 'panel', 'styles.css'),
  join('sidecars', 'panel', 'index.html'),
]);

export const STALE_UPDATE_STAGING_MAX_AGE_MS = 2 * 60 * 1000;

/**
 * 以 Promise 形式安全执行外部子进程命令（默认隐藏 Windows 控制台窗口并设置 25 秒超时与 8 MiB 缓冲）。
 *
 * @param {string} cmd 可执行文件名
 * @param {string[]} args 参数列表
 * @param {object} [opts] `execFile` 附加选项
 * @returns {Promise<{stdout: string, stderr: string}>}
 */
export function runUpdaterExecFile(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    if (typeof execFile !== 'function') {
      reject(new Error('execFile unavailable in current environment'));
      return;
    }
    execFile(
      cmd,
      args,
      { windowsHide: true, timeout: 25000, maxBuffer: 8 * 1024 * 1024, ...opts },
      (err, stdout, stderr) => {
        if (err) {
          const detail = String(stderr || stdout || err.message || '').trim();
          reject(new Error(detail || err.message, { cause: err }));
          return;
        }
        resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
      }
    );
  });
}

/**
 * 在真实运行环境下对目标目录的核心 JS 文件执行 `node --check` 语法预检。
 *
 * @param {string} rootDir 插件根目录或暂存目录
 */
export async function verifyPluginJsSyntax(rootDir) {
  const activeAddr = lsRuntimeEndpoint.addr || LS_ADDR;
  if (!activeAddr || activeAddr === 'test.invalid') return;
  const nodeBin = process?.execPath || 'node';
  const filesToCheck = [
    join(rootDir, 'sidecars', 'panel', 'main.mjs'),
    join(rootDir, 'sidecars', 'panel', 'bridge-daemon.mjs'),
    join(rootDir, 'sidecars', 'panel', 'mcp-entry.mjs'),
    join(rootDir, 'sidecars', 'panel', 'app.js'),
  ];
  for (const file of filesToCheck) {
    if (existsSync(file)) {
      await runUpdaterExecFile(nodeBin, ['--check', file]);
    }
  }
}

function toPosixRelPath(p) {
  return String(p || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
}

export function normalizeUpdatePathKey(p) {
  return String(p || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

function isSafeRepoRelPath(relPath) {
  const raw = String(relPath || '');
  if (!raw || raw.includes('\0')) return false;
  const normalized = raw.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) return false;
  const segments = normalized.split('/');
  if (segments.length === 0) return false;
  if (segments[0].toLowerCase() === '.git') return false;
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return false;
  }
  return true;
}

function resolveRelInDir(baseDir, relPosixPath) {
  return join(baseDir, ...toPosixRelPath(relPosixPath).split('/'));
}

export function inspectRequiredPluginFiles(rootDir, { excludeRelKeys = null } = {}) {
  const missingFiles = [];
  const emptyFiles = [];
  for (const rel of REQUIRED_PLUGIN_CORE_FILES) {
    const relPosix = toPosixRelPath(rel);
    if (excludeRelKeys && excludeRelKeys.has(relPosix.toLowerCase())) continue;
    const fullPath = join(rootDir, rel);
    if (!existsSync(fullPath)) {
      missingFiles.push(relPosix);
      continue;
    }
    try {
      const st = statSync(fullPath);
      if (!st || (typeof st.isFile === 'function' && !st.isFile())) {
        missingFiles.push(relPosix);
      } else if (!Number.isFinite(st.size) || st.size <= 0) {
        emptyFiles.push(relPosix);
      }
    } catch {
      missingFiles.push(relPosix);
    }
  }
  return { missingFiles, emptyFiles };
}

export function formatCorruptedCoreFilesError(prefix, { missingFiles, emptyFiles }) {
  const parts = [];
  if (missingFiles.length > 0) parts.push(`缺失: ${missingFiles.join(', ')}`);
  if (emptyFiles.length > 0) parts.push(`空文件(0 字节): ${emptyFiles.join(', ')}`);
  return `${prefix}（${parts.join('；')}）`;
}

function resolvePluginGitDir(pluginRoot) {
  const dotGit = join(pluginRoot, '.git');
  if (!existsSync(dotGit)) return '';
  try {
    const st = statSync(dotGit);
    if (st && typeof st.isFile === 'function' && st.isFile()) {
      const content = String(readFileSync(dotGit, 'utf8') || '');
      const match = /^gitdir:\s*(.+)$/im.exec(content);
      if (!match) return '';
      const rawDir = match[1].trim();
      if (!rawDir) return '';
      if (rawDir.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(rawDir)) {
        return rawDir;
      }
      return join(pluginRoot, rawDir);
    }
  } catch {
    return '';
  }
  return dotGit;
}

/**
 * 解析 `git diff-tree -r --no-renames --name-status -z <oldSha> <targetSha>` 输出，
 * 返回经过路径穿越与 `.git` 防护校验的更新文件与删除文件清单。
 *
 * @param {string} stdout
 * @returns {{ updatedPaths: string[], deletedPaths: string[] }}
 */
export function parseGitDiffTreeNameStatusZ(stdout) {
  const updatedPaths = [];
  const deletedPaths = [];
  if (!stdout) return { updatedPaths, deletedPaths };
  const tokens = String(stdout).split('\0');
  while (tokens.length > 0 && tokens[tokens.length - 1] === '') {
    tokens.pop();
  }
  if (tokens.length % 2 !== 0) {
    throw new Error('Git 变更清单格式异常，已中止更新');
  }
  for (let i = 0; i < tokens.length; i += 2) {
    const status = String(tokens[i] || '').trim();
    const relPath = String(tokens[i + 1] || '');
    if (!isSafeRepoRelPath(relPath)) {
      throw new Error(`Git 变更包含不安全路径: ${relPath}`);
    }
    const posixRel = toPosixRelPath(relPath);
    if (status === 'D') {
      deletedPaths.push(posixRel);
    } else if (status === 'A' || status === 'M' || status === 'T') {
      updatedPaths.push(posixRel);
    } else {
      throw new Error(`Git 变更包含不支持的状态 (${status}): ${relPath}`);
    }
  }
  return { updatedPaths, deletedPaths };
}

function pruneEmptyParentDirs(startDir, stopDir) {
  const stopKey = normalizeUpdatePathKey(stopDir);
  if (!stopKey) return;
  let current = startDir;
  while (current) {
    const curKey = normalizeUpdatePathKey(current);
    if (!curKey || curKey === stopKey || !curKey.startsWith(`${stopKey}/`)) break;
    const base = basename(current).toLowerCase();
    if (base === '.git' || base === '.data' || base === 'node_modules' || base === 'plan') break;
    try {
      const entries = readdirSync(current);
      if (entries.length > 0) break;
      rmSync(current, { recursive: false, force: true });
    } catch {
      break;
    }
    const parent = dirname(current);
    if (!parent || normalizeUpdatePathKey(parent) === curKey) break;
    current = parent;
  }
}

/**
 * 启动期插件安装完整性自检（零子进程、只读不改写用户工作区）：
 * 检测核心运行产物是否缺失或被截断为 0 字节（如 `sidecars/panel/styles.css`），
 * 以及是否存在超过宽限期的残留 `.git/index.lock`。
 *
 * @param {{
 *   pluginRoot?: string,
 *   nowMs?: number,
 *   staleLockAgeMs?: number,
 *   logWarning?: boolean,
 * }} [options]
 */
export function inspectPluginInstallHealth({
  pluginRoot = PLUGIN_ROOT,
  nowMs = Date.now(),
  staleLockAgeMs = STALE_UPDATE_STAGING_MAX_AGE_MS,
  logWarning = true,
} = {}) {
  const { missingFiles, emptyFiles } = inspectRequiredPluginFiles(pluginRoot);
  const gitDir = resolvePluginGitDir(pluginRoot);
  const journalPath = gitDir && join(gitDir, GIT_UPDATE_STAGING, GIT_UPDATE_JOURNAL);
  const pendingGitUpdate = journalPath && existsSync(journalPath) ? { path: journalPath } : null;
  let staleGitIndexLock = null;
  if (!pluginUpdateState.isUpdating && gitDir) {
    const lockPath = join(gitDir, 'index.lock');
    if (existsSync(lockPath)) {
      try {
        const mtimeMs = Number(statSync(lockPath)?.mtimeMs || 0);
        const ageMs = mtimeMs > 0 ? Math.max(0, nowMs - mtimeMs) : 0;
        if (mtimeMs > 0 && ageMs >= staleLockAgeMs) {
          staleGitIndexLock = { path: lockPath, ageMs };
        }
      } catch {
        // 忽略锁文件读取竞争
      }
    }
  }
  const ok = missingFiles.length === 0 && emptyFiles.length === 0 && !staleGitIndexLock && !pendingGitUpdate;
  const result = { ok, missingFiles, emptyFiles, staleGitIndexLock, pendingGitUpdate };
  pluginUpdateState.installHealth = result;
  if (!ok && logWarning) {
    const issues = [];
    if (emptyFiles.length > 0) issues.push(`空文件(0 字节): ${emptyFiles.join(', ')}`);
    if (missingFiles.length > 0) issues.push(`缺失文件: ${missingFiles.join(', ')}`);
    if (staleGitIndexLock) {
      issues.push(
        `检测到过期 Git 锁文件: ${staleGitIndexLock.path} (${Math.round(staleGitIndexLock.ageMs / 1000)}s)`
      );
    }
    let recoveryHint = gitDir
      ? '请删除残留的 .git/index.lock 后在插件目录执行 `git reset --hard origin/main` 恢复。'
      : '请重新下载完整 Release 压缩包覆盖安装。';
    if (pendingGitUpdate) {
      issues.push(`Git 更新待恢复: ${pendingGitUpdate.path}`);
      recoveryHint = '请检查更新恢复错误，保留本地修改后重试。';
    }
    console.error(
      `[usage-monitor] 插件安装完整性异常（可能因上次更新被中断）: ${issues.join('；')}。${recoveryHint}`
    );
  }
  return result;
}

// Git 的暂存树与备份属于单个工作树，由更新事务清理，不参加 DATA_DIR 的过期清理。
const GIT_UPDATE_STAGING = 'usage-monitor-update';
const GIT_UPDATE_JOURNAL = 'pending.json';
const GIT_UPDATE_CLAIM = 'usage-monitor-update-claim-';
const gitUpdateSha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

async function withGitUpdateClaim(gitDir, callback) {
  const name = `${GIT_UPDATE_CLAIM}${process.pid}-${threadId}-${randomUUID()}`;
  const claim = join(gitDir, name);
  // 先通知宿主，确保 Worker 在创建声明后被终止时，宿主仍能在 exit 事件中清理。
  parentPort?.postMessage({ type: 'git_update_claim', path: claim });
  try {
    writeFileSync(claim, '', { flag: 'wx' });
    // 先发布声明，再检查其它持有者。随机后缀让死进程声明的清理不受 PID 复用影响。
    for (const other of readdirSync(gitDir)) {
      if (other === name || !other.startsWith(GIT_UPDATE_CLAIM)) continue;
      const pid = Number(other.slice(GIT_UPDATE_CLAIM.length).split('-')[0]);
      if (!Number.isSafeInteger(pid) || pid <= 0) continue;
      try {
        process.kill(pid, 0);
      } catch (err) {
        if (err?.code === 'ESRCH') {
          rmSync(join(gitDir, other), { force: true });
          continue;
        }
      }
      const err = new Error(`另一个进程或 Worker 正在处理 Git 插件更新（${other}），请稍后重试`);
      err.code = 'GIT_UPDATE_BUSY';
      throw err;
    }
    return await callback();
  } finally {
    rmSync(claim, { force: true });
    parentPort?.postMessage({ type: 'git_update_claim_released', path: claim });
  }
}

function createGitUpdateRunner(pluginRoot, execGit) {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete env[key];
  return (...args) => execGit('git', ['-C', pluginRoot, ...args], { env });
}

async function readGitUpdateHead(git, gitDir, branch) {
  const [metadata, head] = (await git('rev-parse', '--absolute-git-dir', 'HEAD')).stdout.trimEnd().split(/\r?\n/);
  const ref = (await git('symbolic-ref', 'HEAD')).stdout.trim();
  if (!metadata || realpathSync(metadata) !== realpathSync(gitDir) || ref !== `refs/heads/${branch}`) {
    throw new Error('Git 工作树或分支与更新记录不匹配');
  }
  return head;
}

function gitTriggerFingerprint(root, rel) {
  let parent = root;
  for (const part of rel.split('/').slice(0, -1)) {
    parent = join(parent, part);
    const info = lstatSync(parent, { throwIfNoEntry: false });
    if (info && !info.isDirectory()) throw new Error(`触发文件上级路径不是普通目录: ${rel}`);
  }
  const path = resolveRelInDir(root, rel);
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return null;
  if (!info.isFile()) throw new Error(`触发路径不是普通文件: ${rel}`);
  return `${info.mode & 0o777}:${createHash('sha256').update(readFileSync(path)).digest('hex')}`;
}

function verifyGitTriggerContents(pluginRoot, entry) {
  const current = gitTriggerFingerprint(pluginRoot, entry.rel);
  if (current === entry.after) return false;
  if (current === entry.before) return true;
  throw new Error(`触发文件与记录中的更新前、更新后内容均不匹配: ${entry.rel}`);
}

function finishGitUpdateTriggers(pluginRoot, stagingDir, record, onBeforeWriteFile) {
  const stagedTreeDir = join(stagingDir, 'tree');
  for (const entry of record.triggers) verifyGitTriggerContents(pluginRoot, entry);
  for (const entry of record.triggers) {
    const path = resolveRelInDir(pluginRoot, entry.rel);
    const tmp = join(dirname(path), `.usage-monitor-${record.token}-${basename(path)}.tmp`);
    try {
      rmSync(tmp, { force: true });
      if (!verifyGitTriggerContents(pluginRoot, entry)) continue;
      if (entry.after === null) {
        rmSync(path);
        continue;
      }
      if (onBeforeWriteFile) {
        onBeforeWriteFile(entry.rel);
        if (!verifyGitTriggerContents(pluginRoot, entry)) continue;
      }
      mkdirSync(dirname(path), { recursive: true });
      cpSync(resolveRelInDir(stagedTreeDir, entry.rel), tmp);
      renameSync(tmp, path);
    } finally {
      rmSync(tmp, { force: true });
    }
  }
}

function syncGitUpdateStagingDir(stagingDir) {
  if (process.platform === 'win32') return;
  const fd = openSync(stagingDir, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function publishGitUpdateJournal(path, record) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(record), { flag: 'wx', mode: 0o600, flush: true });
  renameSync(tmp, path);
}

function clearGitUpdateJournal(stagingDir, path) {
  rmSync(path);
  syncGitUpdateStagingDir(stagingDir);
}

function gitUpdateRecoveryError(path, err, cause = err) {
  return new Error(`Git 插件更新无法自动恢复（${path}）: ${err.message}。请保留本地修改并检查后重试。`, { cause });
}

export async function recoverStagedGitFastForwardUpdate({ pluginRoot = PLUGIN_ROOT } = {}) {
  const gitDir = resolvePluginGitDir(pluginRoot);
  if (!gitDir) return false;
  const stagingDir = join(gitDir, GIT_UPDATE_STAGING);
  const path = join(stagingDir, GIT_UPDATE_JOURNAL);
  for (let attempt = 0; lstatSync(path, { throwIfNoEntry: false }); attempt += 1) {
    try {
      return await withGitUpdateClaim(gitDir, async () => {
        if (!lstatSync(path, { throwIfNoEntry: false })) return false;
        const record = JSON.parse(readFileSync(path, 'utf8'));
        const { oldHeadSha, targetSha, branch, triggers, token } = record;
        if (record.rollingBack) throw new Error('上一次更新的回滚被中断，请检查暂存备份与 Git 工作树');
        if (record.version !== 1 || !gitUpdateSha.test(oldHeadSha) || !gitUpdateSha.test(targetSha) ||
            oldHeadSha === targetSha || !/^[a-f0-9-]{36}$/.test(token) || !Array.isArray(triggers) || !triggers.length) {
          throw new Error('恢复记录格式无效');
        }
        const allowed = new Set(DEFERRED_UPDATE_TRIGGER_FILES.map(normalizeUpdatePathKey));
        for (const entry of triggers) {
          if (!isSafeRepoRelPath(entry.rel) || !allowed.delete(entry.rel.toLowerCase()) ||
              gitTriggerFingerprint(join(stagingDir, 'backup'), entry.rel) !== entry.before ||
              gitTriggerFingerprint(join(stagingDir, 'tree'), entry.rel) !== entry.after) {
            throw new Error(`触发文件恢复记录或暂存内容无效: ${entry.rel}`);
          }
          verifyGitTriggerContents(pluginRoot, entry);
        }
        const git = createGitUpdateRunner(pluginRoot, runUpdaterExecFile);
        await git('merge-base', '--is-ancestor', oldHeadSha, targetSha);
        const head = await readGitUpdateHead(git, gitDir, branch);
        if (head !== oldHeadSha && head !== targetSha) throw new Error('HEAD 与恢复记录不匹配');
        if (lstatSync(join(gitDir, 'index.lock'), { throwIfNoEntry: false })) {
          throw new Error('检测到 Git 索引锁，请确认 Git 已退出后检查 index.lock');
        }
        const targetIndex = head === targetSha && !(await git('diff-index', '--cached', '--name-only', targetSha, '--')).stdout;
        if (!targetIndex && (await git('diff-index', '--cached', '--name-only', oldHeadSha, '--')).stdout) {
          throw new Error('Git 索引与预期提交不匹配');
        }
        for (const entry of triggers) verifyGitTriggerContents(pluginRoot, entry);
        if (head === oldHeadSha) await git('update-ref', '-m', 'plugin-updater: resume fast-forward', 'HEAD', targetSha, oldHeadSha);
        if (!targetIndex) await git('read-tree', targetSha);
        finishGitUpdateTriggers(pluginRoot, stagingDir, record);
        clearGitUpdateJournal(stagingDir, path);
        rmSync(stagingDir, { recursive: true, force: true });
        return true;
      });
    } catch (err) {
      if (err?.code !== 'GIT_UPDATE_BUSY' || attempt >= 4) throw gitUpdateRecoveryError(path, err);
      await new Promise((resolve) => setTimeout(resolve, 25 + Math.random() * 75));
    }
  }
  return false;
}

/**
 * 安全执行 Git 快进更新（防宿主监听 `plugin.json` 提前重启强杀 `git pull` 子进程导致文件截断与 `.git/index.lock` 残留）：
 * 1. 只读解析 `oldHeadSha -> targetSha` 精确变更清单（`git diff-tree --no-renames -z`），绝不触碰 `.gitignore` 忽略文件；
 * 2. 使用独立临时索引（`GIT_INDEX_FILE`）将 `targetSha` 离线检出到工作树自己的 Git 元数据目录，
 *    在修改工作区任何文件前完成核心产物非空校验、版本号复核与 `node --check` 语法预检；
 * 3. 精准备份受影响旧文件后，先删除废弃非触发文件并复制全部非触发新文件（`styles.css`/`app.js`/`backend/**` 等 100% 落盘）；
 * 4. 在写入任何触发文件前，原子推进 `HEAD`（CAS 校验 `oldHeadSha`）与主 `.git/index`（`git read-tree`），释放全部 Git 锁；
 * 5. 推进 Git 前发布恢复记录，最后按序原子替换触发文件（`plugin.json` 压轴）。
 */
export async function applyStagedGitFastForwardUpdate(options) {
  const { pluginRoot = PLUGIN_ROOT, targetBranch = 'main', oldHeadSha, targetSha, gitDir,
    execGit = runUpdaterExecFile } = options;
  if (!oldHeadSha || !targetSha || !gitDir) {
    throw new Error('缺少 Git 快进所需的提交或仓库元信息');
  }
  if (oldHeadSha === targetSha) {
    return { changedFiles: 0, deferredFiles: [], oldHeadSha, targetSha };
  }
  return withGitUpdateClaim(gitDir, async () => {
    const stagingDir = join(gitDir, GIT_UPDATE_STAGING);
    const journalPath = join(stagingDir, GIT_UPDATE_JOURNAL);
    if (lstatSync(journalPath, { throwIfNoEntry: false })) {
      throw new Error(`有待恢复的 Git 插件更新（${journalPath}），请重试恢复`);
    }
    const git = createGitUpdateRunner(pluginRoot, execGit);
    if (await readGitUpdateHead(git, gitDir, targetBranch) !== oldHeadSha ||
        (await git('status', '--porcelain')).stdout.trim()) {
      throw new Error('Git 工作树、分支或 HEAD 在准备更新期间已变更');
    }
    rmSync(stagingDir, { recursive: true, force: true });
    return applyStagedGitUpdate({ ...options, pluginRoot, targetBranch, execGit, git, stagingDir, journalPath });
  });
}

async function applyStagedGitUpdate({
  pluginRoot = PLUGIN_ROOT,
  targetBranch = 'main',
  oldHeadSha,
  targetSha,
  gitDir,
  previousVersion = '',
  execGit,
  git,
  stagingDir,
  journalPath,
  verifySyntax = verifyPluginJsSyntax,
  onBeforeUpdateRef = null,
  onBeforeWriteFile = null,
}) {
  const diffRes = await git(
    'diff-tree',
    '-r',
    '--no-renames',
    '--name-status',
    '-z',
    oldHeadSha,
    targetSha,
  );
  const { updatedPaths, deletedPaths } = parseGitDiffTreeNameStatusZ(diffRes.stdout);

  if (updatedPaths.length === 0 && deletedPaths.length === 0) {
    if (typeof onBeforeUpdateRef === 'function') {
      onBeforeUpdateRef();
    }
    await git(
      'update-ref',
      '-m',
      `plugin-updater: fast-forward ${targetBranch} to ${targetSha.slice(0, 12)}`,
      'HEAD',
      targetSha,
      oldHeadSha,
    );
    await git('read-tree', targetSha);
    return { changedFiles: 0, deferredFiles: [], oldHeadSha, targetSha };
  }

  const stagedTreeDir = join(stagingDir, 'tree');
  const backupDir = join(stagingDir, 'backup');
  const tempIndexFile = join(stagingDir, 'git.index');

  const deferredRank = new Map(
    DEFERRED_UPDATE_TRIGGER_FILES.map((rel, idx) => [toPosixRelPath(rel).toLowerCase(), idx])
  );

  const nonTriggerUpdatedPaths = [];
  const deferredWritePaths = [];
  for (const rel of updatedPaths) {
    if (deferredRank.has(rel.toLowerCase())) {
      deferredWritePaths.push(rel);
    } else {
      nonTriggerUpdatedPaths.push(rel);
    }
  }
  deferredWritePaths.sort(
    (a, b) => deferredRank.get(a.toLowerCase()) - deferredRank.get(b.toLowerCase())
  );

  const nonTriggerDeletedPaths = [];
  const deferredDeletePaths = [];
  for (const rel of deletedPaths) {
    if (deferredRank.has(rel.toLowerCase())) {
      deferredDeletePaths.push(rel);
    } else {
      nonTriggerDeletedPaths.push(rel);
    }
  }
  deferredDeletePaths.sort(
    (a, b) => deferredRank.get(a.toLowerCase()) - deferredRank.get(b.toLowerCase())
  );

  try {
    mkdirSync(stagedTreeDir, { recursive: true });
    const tempIndexEnv = { ...process.env, GIT_INDEX_FILE: tempIndexFile };
    delete tempIndexEnv.GIT_DIR;
    delete tempIndexEnv.GIT_WORK_TREE;
    delete tempIndexEnv.GIT_COMMON_DIR;
    await execGit('git', ['--git-dir', gitDir, 'read-tree', targetSha], { env: tempIndexEnv });
    await execGit(
      'git',
      ['--git-dir', gitDir, '--work-tree', stagedTreeDir, 'checkout-index', '-a', '-f'],
      { env: tempIndexEnv }
    );

    const stagedHealth = inspectRequiredPluginFiles(stagedTreeDir);
    if (stagedHealth.missingFiles.length > 0 || stagedHealth.emptyFiles.length > 0) {
      throw new Error(formatCorruptedCoreFilesError('目标提交缺少有效核心插件文件', stagedHealth));
    }
    if (previousVersion) {
      const stagedManifest = loadJson(join(stagedTreeDir, 'plugin.json'), null);
      const rawStagedVer =
        typeof stagedManifest?.version === 'string' ? stagedManifest.version.trim() : '';
      const stagedVer = isValidSemver(rawStagedVer) ? rawStagedVer.replace(/^v/i, '') : '';
      if (!stagedVer || compareSemver(stagedVer, previousVersion) <= 0) {
        throw new Error(
          `目标提交版本 (v${stagedVer || '未知'}) 不高于当前已安装版本 (v${previousVersion})，已中止更新`
        );
      }
    }
    await verifySyntax(stagedTreeDir);
    if ((await git('status', '--porcelain')).stdout.trim()) {
      throw new Error('Git 工作树在准备更新期间已变更');
    }

    for (const rel of deferredWritePaths) {
      if (!statSync(resolveRelInDir(stagedTreeDir, rel)).size) {
        throw new Error(`目标提交中的触发文件为空: ${rel}`);
      }
    }
  } catch (prepErr) {
    try {
      rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      // 忽略清理异常
    }
    throw prepErr;
  }

  const affectedPaths = [...new Set([...deletedPaths, ...updatedPaths])];
  const backedUpPaths = [];
  const createdPaths = [];
  let record;
  try {
    mkdirSync(backupDir, { recursive: true });
    for (const rel of affectedPaths) {
      const targetPath = resolveRelInDir(pluginRoot, rel);
      if (existsSync(targetPath)) {
        const backupPath = resolveRelInDir(backupDir, rel);
        mkdirSync(dirname(backupPath), { recursive: true });
        cpSync(targetPath, backupPath, { recursive: true, force: true });
        backedUpPaths.push(rel);
      } else {
        createdPaths.push(rel);
      }
    }
    const triggers = [...deferredDeletePaths, ...deferredWritePaths].map((rel) => ({
      rel,
      before: gitTriggerFingerprint(backupDir, rel),
      after: gitTriggerFingerprint(stagedTreeDir, rel),
    }));
    for (const entry of triggers) verifyGitTriggerContents(pluginRoot, entry);
    record = { version: 1, token: randomUUID(), branch: targetBranch, oldHeadSha, targetSha, triggers };
  } catch (backupErr) {
    try {
      rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      // 忽略清理异常
    }
    throw backupErr;
  }

  let refUpdated = false;
  let indexUpdated = false;
  let journalPublished = false;
  try {
    for (const rel of nonTriggerDeletedPaths) {
      const targetPath = resolveRelInDir(pluginRoot, rel);
      if (existsSync(targetPath)) {
        rmSync(targetPath, { recursive: true, force: true });
        pruneEmptyParentDirs(dirname(targetPath), pluginRoot);
      }
    }
    for (const rel of nonTriggerUpdatedPaths) {
      const srcPath = resolveRelInDir(stagedTreeDir, rel);
      const targetPath = resolveRelInDir(pluginRoot, rel);
      if (existsSync(targetPath)) {
        try {
          const st = statSync(targetPath);
          if (st && typeof st.isDirectory === 'function' && st.isDirectory()) {
            rmSync(targetPath, { recursive: true, force: true });
          }
        } catch {
          // 忽略类型探测错误，交由 cpSync 覆写
        }
      }
      mkdirSync(dirname(targetPath), { recursive: true });
      cpSync(srcPath, targetPath, { force: true });
    }

    const deferredRelKeys = new Set(deferredWritePaths.map((rel) => rel.toLowerCase()));
    const nonTriggerHealth = inspectRequiredPluginFiles(pluginRoot, {
      excludeRelKeys: deferredRelKeys,
    });
    if (nonTriggerHealth.missingFiles.length > 0 || nonTriggerHealth.emptyFiles.length > 0) {
      throw new Error(formatCorruptedCoreFilesError('更新后核心插件文件校验失败', nonTriggerHealth));
    }

    if (typeof onBeforeUpdateRef === 'function') {
      onBeforeUpdateRef();
    }
    if (record.triggers.length) {
      publishGitUpdateJournal(journalPath, record);
      journalPublished = true;
      syncGitUpdateStagingDir(stagingDir);
      syncGitUpdateStagingDir(gitDir);
    }
    await git(
      'update-ref',
      '-m',
      `plugin-updater: fast-forward ${targetBranch} to ${targetSha.slice(0, 12)}`,
      'HEAD',
      targetSha,
      oldHeadSha,
    );
    refUpdated = true;
    await git('read-tree', targetSha);
    indexUpdated = true;
    finishGitUpdateTriggers(pluginRoot, stagingDir, record, onBeforeWriteFile);
  } catch (applyErr) {
    try {
      for (const entry of record.triggers) verifyGitTriggerContents(pluginRoot, entry);
      if (journalPublished) {
        publishGitUpdateJournal(journalPath, { ...record, rollingBack: true });
        syncGitUpdateStagingDir(stagingDir);
      }
      if (refUpdated) {
        await git(
          'update-ref',
          '-m',
          'plugin-updater: rollback failed fast-forward',
          'HEAD',
          oldHeadSha,
          targetSha,
        );
      }
      if (indexUpdated) {
        await git('read-tree', oldHeadSha);
      }
      for (const rel of new Set([...createdPaths, ...updatedPaths])) {
        const targetPath = resolveRelInDir(pluginRoot, rel);
        if (existsSync(targetPath)) {
          rmSync(targetPath, { recursive: true, force: true });
          pruneEmptyParentDirs(dirname(targetPath), pluginRoot);
        }
      }
      for (const rel of backedUpPaths) {
        const backupPath = resolveRelInDir(backupDir, rel);
        const targetPath = resolveRelInDir(pluginRoot, rel);
        if (existsSync(backupPath)) {
          mkdirSync(dirname(targetPath), { recursive: true });
          cpSync(backupPath, targetPath, { recursive: true, force: true });
        }
      }
      if (journalPublished) clearGitUpdateJournal(stagingDir, journalPath);
    } catch (rollbackErr) {
      throw gitUpdateRecoveryError(journalPath, rollbackErr, applyErr);
    }
    try {
      rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      // 忽略清理异常
    }
    throw applyErr;
  }

  if (journalPublished) clearGitUpdateJournal(stagingDir, journalPath);
  try {
    rmSync(stagingDir, { recursive: true, force: true });
  } catch {
    // 下次 Git 更新持有声明后清理暂存目录。
  }

  return {
    changedFiles: updatedPaths.length + deletedPaths.length,
    deferredFiles: deferredWritePaths,
    oldHeadSha,
    targetSha,
  };
}
