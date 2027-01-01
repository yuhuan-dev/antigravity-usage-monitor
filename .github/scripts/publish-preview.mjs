#!/usr/bin/env node
/**
 * @fileoverview Helper for manual one-click GitHub Actions rolling Pre-release publishing.
 *
 * Updates a single rolling Pre-release (tag `preview`) with a versioned runtime-only ZIP
 * (`usage-monitor-<base>-preview.<N>.zip`), its `.sha256`, and `preview-manifest.json`,
 * without touching `main` or requiring a personal access token.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const RELEASE_BRANCH_RE = /^release\/v?(\d+\.\d+\.\d+)$/;
const PREVIEW_ZIP_ASSET_RE = /^usage-monitor-([0-9A-Za-z._-]+)\.zip(?:\.sha256)?$/;
const PREVIEW_TAG = 'preview';

export function compareSemver(a, b) {
  const ma = SEMVER_RE.exec(String(a || '').trim());
  const mb = SEMVER_RE.exec(String(b || '').trim());
  if (!ma || !mb) return 0;
  for (let i = 1; i <= 3; i += 1) {
    const va = Number(ma[i]);
    const vb = Number(mb[i]);
    if (va !== vb) return va > vb ? 1 : -1;
  }
  const preA = ma[4] || '';
  const preB = mb[4] || '';
  if (!preA && !preB) return 0;
  if (!preA) return 1;
  if (!preB) return -1;
  const idsA = preA.split('.');
  const idsB = preB.split('.');
  const len = Math.min(idsA.length, idsB.length);
  for (let i = 0; i < len; i += 1) {
    if (idsA[i] === idsB[i]) continue;
    const numA = /^\d+$/.test(idsA[i]);
    const numB = /^\d+$/.test(idsB[i]);
    if (numA && numB) {
      const ba = BigInt(idsA[i]);
      const bb = BigInt(idsB[i]);
      if (ba !== bb) return ba > bb ? 1 : -1;
      continue;
    }
    if (numA !== numB) return numA ? -1 : 1;
    return idsA[i] < idsB[i] ? -1 : 1;
  }
  if (idsA.length === idsB.length) return 0;
  return idsA.length > idsB.length ? 1 : -1;
}

export function isSafeBranchName(branchName) {
  const s = String(branchName || '').trim();
  return Boolean(
    s &&
      !s.startsWith('-') &&
      !s.startsWith('/') &&
      !s.endsWith('/') &&
      !s.includes('..') &&
      !s.includes('@{') &&
      !s.includes('//') &&
      /^[A-Za-z0-9._/-]+$/.test(s)
  );
}

export function parseReleaseBranchVersion(branchName) {
  const match = RELEASE_BRANCH_RE.exec(String(branchName || '').trim());
  return match ? match[1] : '';
}

export function selectPreviewTargetBranch({
  requestedBranch = '',
  remoteBranches = [],
  stableVersion = '0.0.0',
}) {
  const cleanList = Array.from(
    new Set(
      (Array.isArray(remoteBranches) ? remoteBranches : [])
        .map((b) => String(b || '').trim().replace(/^origin\//, ''))
        .filter((b) => b && b !== 'HEAD')
    )
  );
  const req = String(requestedBranch || '').trim().replace(/^origin\//, '');
  if (req) {
    if (!isSafeBranchName(req)) {
      throw new Error(`Invalid branch name: ${req}`);
    }
    if (!cleanList.includes(req)) {
      throw new Error(`Branch not found on origin: ${req}`);
    }
    return { branch: req, branchVersion: parseReleaseBranchVersion(req) };
  }
  const candidates = cleanList
    .map((branch) => ({ branch, branchVersion: parseReleaseBranchVersion(branch) }))
    .filter((item) => item.branchVersion && compareSemver(item.branchVersion, stableVersion) > 0)
    .sort((a, b) => compareSemver(b.branchVersion, a.branchVersion));
  if (candidates.length === 0) {
    throw new Error(
      `No release/v* branch higher than stable v${stableVersion} was found; pass the branch input explicitly.`
    );
  }
  return candidates[0];
}

export function derivePreviewBaseVersion({
  branch = '',
  manifestVersion = '',
  stableVersion = '0.0.0',
}) {
  const fromBranch = parseReleaseBranchVersion(branch);
  if (fromBranch && compareSemver(fromBranch, stableVersion) > 0) {
    return fromBranch;
  }
  const mMan = SEMVER_RE.exec(String(manifestVersion || '').trim());
  if (mMan) {
    const core = `${mMan[1]}.${mMan[2]}.${mMan[3]}`;
    if (compareSemver(core, stableVersion) > 0) return core;
  }
  const mStable = SEMVER_RE.exec(String(stableVersion || '').trim());
  if (!mStable) {
    throw new Error(`Invalid stable version: ${stableVersion}`);
  }
  return `${mStable[1]}.${mStable[2]}.${Number(mStable[3]) + 1}`;
}

export function computeNextPreviewVersion({ baseVersion, previousManifest = null }) {
  const escaped = String(baseVersion || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const prevVer = String(previousManifest?.latestPrereleaseVersion || '').trim().replace(/^v/i, '');
  const match = new RegExp(`^${escaped}-preview\\.(\\d+)$`).exec(prevVer);
  const nextSeq = match ? Number(match[1]) + 1 : 1;
  return `${baseVersion}-preview.${nextSeq}`;
}

export function buildPreviewManifest({
  repo,
  version,
  branch,
  commitSha,
  assetName,
  sha256,
  updatedAt = new Date().toISOString(),
}) {
  return {
    schemaVersion: 1,
    updatedAt,
    latestPrereleaseVersion: version,
    prereleaseUrl: `https://github.com/${repo}/releases/tag/${PREVIEW_TAG}`,
    prereleaseDownloadUrl: `https://github.com/${repo}/releases/download/${PREVIEW_TAG}/${assetName}`,
    branch,
    commitSha,
    sha256,
  };
}

export function selectOldPreviewAssetsToDelete(assets, currentAssetName, keepLatestCount = 2) {
  const currentBase = String(currentAssetName || '').replace(/\.sha256$/i, '');
  const groups = new Map();
  for (const asset of Array.isArray(assets) ? assets : []) {
    const name = String(asset?.name || '');
    if (!PREVIEW_ZIP_ASSET_RE.test(name)) continue;
    const base = name.replace(/\.sha256$/i, '');
    if (base === currentBase) continue;
    const ts = Date.parse(asset.updated_at || asset.created_at || '') || 0;
    const prev = groups.get(base) || { base, newestTs: 0, maxId: 0, items: [] };
    prev.newestTs = Math.max(prev.newestTs, ts);
    prev.maxId = Math.max(prev.maxId, Number(asset.id || 0));
    prev.items.push(asset);
    groups.set(base, prev);
  }
  const previousToKeep = Math.max(0, Number(keepLatestCount) - 1);
  const sorted = [...groups.values()].sort(
    (a, b) => b.newestTs - a.newestTs || b.maxId - a.maxId
  );
  const toDelete = [];
  for (const group of sorted.slice(previousToKeep)) {
    for (const item of group.items) {
      if (item?.id) toDelete.push({ id: item.id, name: item.name });
    }
  }
  return toDelete;
}

export function formatCatalogSnippet(manifest) {
  return JSON.stringify(
    {
      latestPrereleaseVersion: manifest.latestPrereleaseVersion,
      prereleaseUrl: manifest.prereleaseUrl,
      prereleaseDownloadUrl: manifest.prereleaseDownloadUrl,
    },
    null,
    2
  );
}

function runCmd(bin, args, opts = {}) {
  return execFileSync(bin, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim();
}

function writeGithubOutput(pairs) {
  const outFile = process.env.GITHUB_OUTPUT;
  if (!outFile) return;
  const lines = Object.entries(pairs).map(([k, v]) => `${k}=${String(v ?? '').replace(/[\r\n]+/g, ' ')}`);
  appendFileSync(outFile, `${lines.join('\n')}\n`, 'utf8');
}

function appendStepSummary(markdown) {
  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryFile) return;
  appendFileSync(summaryFile, `${markdown}\n`, 'utf8');
}

function fetchExistingPreviewRelease(repo) {
  try {
    const raw = runCmd('gh', ['api', `repos/${repo}/releases/tags/${PREVIEW_TAG}`]);
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function fetchExistingPreviewManifest(releaseObj) {
  const asset = (releaseObj?.assets || []).find((item) => item?.name === 'preview-manifest.json');
  if (!asset?.url) return null;
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '';
  const headers = {
    Accept: 'application/octet-stream',
    'User-Agent': 'antigravity-usage-monitor-preview-publisher',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  try {
    const res = await fetch(asset.url, { headers, signal: AbortSignal.timeout(15000) });
    if (!res.ok) return null;
    const parsed = await res.json();
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function parseRepoRootArg(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--repo-root' && argv[i + 1]) return resolve(argv[i + 1]);
    if (argv[i].startsWith('--repo-root=')) return resolve(argv[i].slice(12));
  }
  return process.cwd();
}

async function cmdResolve(repoRoot) {
  const repo = String(process.env.GITHUB_REPOSITORY || '').trim();
  const requestedBranch = String(process.env.INPUT_BRANCH || '').trim();
  const force = String(process.env.INPUT_FORCE || '').trim().toLowerCase() === 'true';

  if (requestedBranch && !isSafeBranchName(requestedBranch)) {
    throw new Error(`Invalid branch input: ${requestedBranch}`);
  }
  if (requestedBranch) {
    runCmd('git', [
      '-C',
      repoRoot,
      'fetch',
      'origin',
      '--depth=50',
      `+refs/heads/${requestedBranch}:refs/remotes/origin/${requestedBranch}`,
    ]);
  }

  const mainManifest = JSON.parse(runCmd('git', ['-C', repoRoot, 'show', 'origin/main:plugin.json']));
  const stableVersion = String(mainManifest?.version || '').trim().replace(/^v/i, '');
  const refsRaw = runCmd('git', [
    '-C',
    repoRoot,
    'for-each-ref',
    '--format=%(refname:short)',
    'refs/remotes/origin',
  ]);
  const remoteBranches = refsRaw ? refsRaw.split(/\r?\n/) : [];
  const { branch } = selectPreviewTargetBranch({ requestedBranch, remoteBranches, stableVersion });

  const commitSha = runCmd('git', ['-C', repoRoot, 'rev-parse', `origin/${branch}^{commit}`]);
  const shortSha = commitSha.slice(0, 7);
  let branchManifestVer = '';
  try {
    const branchManifest = JSON.parse(
      runCmd('git', ['-C', repoRoot, 'show', `origin/${branch}:plugin.json`])
    );
    branchManifestVer = String(branchManifest?.version || '').trim();
  } catch {
    branchManifestVer = '';
  }

  const baseVersion = derivePreviewBaseVersion({
    branch,
    manifestVersion: branchManifestVer,
    stableVersion,
  });
  const existingRelease = repo ? fetchExistingPreviewRelease(repo) : null;
  const previousManifest = await fetchExistingPreviewManifest(existingRelease);
  const sameCommitAlreadyPublished = Boolean(
    previousManifest &&
      previousManifest.commitSha === commitSha &&
      typeof previousManifest.latestPrereleaseVersion === 'string' &&
      previousManifest.latestPrereleaseVersion.startsWith(`${baseVersion}-preview.`)
  );

  if (sameCommitAlreadyPublished && !force) {
    writeGithubOutput({
      should_publish: 'false',
      branch,
      commit_sha: commitSha,
      short_sha: shortSha,
      stable_version: stableVersion,
      preview_version: previousManifest.latestPrereleaseVersion,
      asset_name: '',
    });
    appendStepSummary(
      [
        '### Preview Release Skipped',
        '',
        `- Branch: \`${branch}\` (\`${shortSha}\`)`,
        `- Already published as \`v${previousManifest.latestPrereleaseVersion}\`. Re-run with \`force=true\` to republish.`,
      ].join('\n')
    );
    console.log(`Skipped: ${branch} @ ${shortSha} already published as v${previousManifest.latestPrereleaseVersion}`);
    return;
  }

  const previewVersion = computeNextPreviewVersion({ baseVersion, previousManifest });
  const assetName = `usage-monitor-${previewVersion}.zip`;
  writeGithubOutput({
    should_publish: 'true',
    branch,
    commit_sha: commitSha,
    short_sha: shortSha,
    stable_version: stableVersion,
    preview_version: previewVersion,
    asset_name: assetName,
  });
  console.log(`Resolved preview target: ${branch} @ ${shortSha} -> v${previewVersion}`);
}

async function cmdPackAndPublish(repoRoot) {
  const repo = String(process.env.GITHUB_REPOSITORY || '').trim();
  const branch = String(process.env.TARGET_BRANCH || '').trim();
  const commitSha = String(process.env.TARGET_SHA || '').trim();
  const previewVersion = String(process.env.PREVIEW_VERSION || '').trim();
  const stableVersion = String(process.env.STABLE_VERSION || '').trim();
  const assetName = String(process.env.ASSET_NAME || `usage-monitor-${previewVersion}.zip`).trim();
  const shortSha = commitSha.slice(0, 7);

  if (!repo || !branch || !commitSha || !previewVersion) {
    throw new Error('Missing required environment variables for pack-and-publish');
  }

  const manifestPath = join(repoRoot, 'plugin.json');
  const originalManifestText = readFileSync(manifestPath, 'utf8');
  const distDir = join(repoRoot, 'dist');
  mkdirSync(distDir, { recursive: true });
  const zipPath = join(distDir, assetName);
  const shaPath = join(distDir, `${assetName}.sha256`);
  const previewManifestPath = join(distDir, 'preview-manifest.json');
  const notesPath = join(distDir, 'preview-notes.md');

  let packSummary;
  try {
    const manifestObj = JSON.parse(originalManifestText);
    manifestObj.version = previewVersion;
    writeFileSync(manifestPath, `${JSON.stringify(manifestObj, null, 2)}\n`, 'utf8');

    const packModUrl = pathToFileURL(
      join(repoRoot, 'sidecars', 'panel', 'scripts', 'pack-release-zip.mjs')
    ).href;
    const { packReleaseZip } = await import(packModUrl);
    packSummary = packReleaseZip({ repoRoot, outFile: zipPath });
  } finally {
    writeFileSync(manifestPath, originalManifestText, 'utf8');
  }

  const zipBuf = readFileSync(zipPath);
  const sha256 = createHash('sha256').update(zipBuf).digest('hex');
  writeFileSync(shaPath, `${sha256}  ${assetName}\n`, 'utf8');

  const manifest = buildPreviewManifest({
    repo,
    version: previewVersion,
    branch,
    commitSha,
    assetName,
    sha256,
  });
  writeFileSync(previewManifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  let recentCommits = '';
  try {
    recentCommits = runCmd('git', [
      '-C',
      repoRoot,
      'log',
      '--no-merges',
      '--pretty=format:- `%h` %s',
      '-n',
      '25',
      'origin/main..HEAD',
    ]);
  } catch {
    recentCommits = '';
  }

  const releaseNotes = [
    `Rolling preview build for \`${branch}\` (\`${shortSha}\`).`,
    '',
    `- **Version**: \`v${previewVersion}\``,
    `- **Base stable**: \`v${stableVersion}\``,
    `- **Asset**: \`${assetName}\` (${(packSummary.zipBytes / 1024).toFixed(1)} KB)`,
    `- **SHA-256**: \`${sha256}\``,
    ...(recentCommits ? ['', '### Recent Changes', recentCommits] : []),
  ].join('\n');
  writeFileSync(notesPath, `${releaseNotes}\n`, 'utf8');

  // Ensure rolling `preview` tag points to TARGET_SHA
  let tagExists = false;
  try {
    runCmd('gh', ['api', `repos/${repo}/git/ref/tags/${PREVIEW_TAG}`]);
    tagExists = true;
  } catch {
    tagExists = false;
  }
  if (tagExists) {
    runCmd('gh', [
      'api',
      `repos/${repo}/git/refs/tags/${PREVIEW_TAG}`,
      '-X',
      'PATCH',
      '-f',
      `sha=${commitSha}`,
      '-F',
      'force=true',
    ]);
  } else {
    runCmd('gh', [
      'api',
      `repos/${repo}/git/refs`,
      '-X',
      'POST',
      '-f',
      `ref=refs/tags/${PREVIEW_TAG}`,
      '-f',
      `sha=${commitSha}`,
    ]);
  }

  const releaseTitle = `Preview v${previewVersion}`;
  let existingRelease = fetchExistingPreviewRelease(repo);
  if (!existingRelease) {
    runCmd('gh', [
      'release',
      'create',
      PREVIEW_TAG,
      '--repo',
      repo,
      '--prerelease',
      '--target',
      commitSha,
      '--title',
      releaseTitle,
      '--notes-file',
      notesPath,
    ]);
    existingRelease = fetchExistingPreviewRelease(repo);
  } else {
    runCmd('gh', [
      'release',
      'edit',
      PREVIEW_TAG,
      '--repo',
      repo,
      '--prerelease',
      '--title',
      releaseTitle,
      '--notes-file',
      notesPath,
    ]);
  }

  // Upload ZIP + sha256 first, then preview-manifest.json so manifest never points to a missing asset
  runCmd('gh', [
    'release',
    'upload',
    PREVIEW_TAG,
    zipPath,
    shaPath,
    '--repo',
    repo,
    '--clobber',
  ]);
  runCmd('gh', [
    'release',
    'upload',
    PREVIEW_TAG,
    previewManifestPath,
    '--repo',
    repo,
    '--clobber',
  ]);

  const updatedRelease = fetchExistingPreviewRelease(repo);
  const staleAssets = selectOldPreviewAssetsToDelete(updatedRelease?.assets || [], assetName, 2);
  for (const stale of staleAssets) {
    try {
      runCmd('gh', ['api', `repos/${repo}/releases/assets/${stale.id}`, '-X', 'DELETE']);
    } catch {
      // Ignore cleanup failure so the fresh preview stays published
    }
  }

  appendStepSummary(
    [
      `### Published Preview \`v${previewVersion}\``,
      '',
      `- **Branch**: \`${branch}\` (\`${shortSha}\`)`,
      `- **Release**: ${manifest.prereleaseUrl}`,
      `- **Download**: ${manifest.prereleaseDownloadUrl}`,
      `- **Bundle**: ${packSummary.fileCount} runtime files, ${(packSummary.zipBytes / 1024).toFixed(1)} KB`,
      `- **SHA-256**: \`${sha256}\``,
      '',
      '<details><summary>Optional <code>pricing-catalog.json</code> fields for legacy v1.6.7 clients</summary>',
      '',
      '```json',
      formatCatalogSnippet(manifest),
      '```',
      '</details>',
    ].join('\n')
  );

  if (existsSync(notesPath)) rmSync(notesPath, { force: true });
  console.log(`Published rolling preview v${previewVersion} (${assetName})`);
}

const isDirectEntry =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectEntry) {
  const subcmd = process.argv[2];
  const repoRoot = parseRepoRootArg(process.argv.slice(3));
  if (subcmd === 'resolve') {
    await cmdResolve(repoRoot);
  } else if (subcmd === 'pack-and-publish') {
    await cmdPackAndPublish(repoRoot);
  } else {
    throw new Error(`Unknown subcommand: ${subcmd || '(empty)'}`);
  }
}
