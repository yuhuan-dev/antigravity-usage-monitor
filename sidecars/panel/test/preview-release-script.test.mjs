import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildPreviewManifest,
  buildPreviewReleaseNotes,
  collectIncrementalCommits,
  compareSemver,
  computeNextPreviewVersion,
  derivePreviewBaseVersion,
  ensureIncrementalHistory,
  formatCatalogSnippet,
  isSafeBranchName,
  parseLsRemoteHeads,
  parseReleaseBranchVersion,
  selectOldPreviewAssetsToDelete,
  selectPreviewTargetBranch,
} from '../../../.github/scripts/publish-preview.mjs';

test('publish-preview helpers select highest release branch, increment preview sequence, build manifest, and prune stale assets safely', () => {
  assert.equal(parseReleaseBranchVersion('release/v1.6.8'), '1.6.8');
  assert.equal(parseReleaseBranchVersion('release/1.6.9'), '1.6.9');
  assert.equal(parseReleaseBranchVersion('feat/smart-awake'), '');

  assert.equal(isSafeBranchName('release/v1.6.8'), true);
  assert.equal(isSafeBranchName('fix/cdp-scan'), true);
  assert.equal(isSafeBranchName('../evil'), false);
  assert.equal(isSafeBranchName('-bad'), false);
  assert.equal(isSafeBranchName('branch;rm -rf'), false);

  assert.equal(compareSemver('1.6.8-preview.10', '1.6.8-preview.9'), 1);
  assert.equal(compareSemver('1.6.8', '1.6.8-preview.10'), 1);
  assert.equal(compareSemver('1.6.8-preview.1', '1.6.7'), 1);

  // Auto-select highest release/v* strictly above stable
  const autoPicked = selectPreviewTargetBranch({
    requestedBranch: '',
    remoteBranches: ['origin/main', 'origin/release/v1.6.7', 'origin/release/v1.6.8', 'origin/release/v1.6.10'],
    stableVersion: '1.6.7',
  });
  assert.equal(autoPicked.branch, 'release/v1.6.10');
  assert.equal(autoPicked.branchVersion, '1.6.10');

  assert.throws(
    () =>
      selectPreviewTargetBranch({
        requestedBranch: '',
        remoteBranches: ['origin/main', 'origin/release/v1.6.7'],
        stableVersion: '1.6.7',
      }),
    /No release\/v\* branch higher than stable/
  );

  // Explicit branch override
  const explicitPicked = selectPreviewTargetBranch({
    requestedBranch: 'release/v1.6.8',
    remoteBranches: ['origin/main', 'origin/release/v1.6.8', 'origin/release/v1.6.9'],
    stableVersion: '1.6.7',
  });
  assert.equal(explicitPicked.branch, 'release/v1.6.8');

  // Base version derivation & monotonic preview numbering
  assert.equal(
    derivePreviewBaseVersion({ branch: 'release/v1.6.8', manifestVersion: '1.6.7', stableVersion: '1.6.7' }),
    '1.6.8'
  );
  assert.equal(
    derivePreviewBaseVersion({ branch: 'feat/test', manifestVersion: '1.6.7', stableVersion: '1.6.7' }),
    '1.6.8'
  );
  assert.equal(
    computeNextPreviewVersion({ baseVersion: '1.6.8', previousManifest: null }),
    '1.6.8-preview.1'
  );
  assert.equal(
    computeNextPreviewVersion({
      baseVersion: '1.6.8',
      previousManifest: { latestPrereleaseVersion: '1.6.8-preview.9' },
    }),
    '1.6.8-preview.10'
  );
  assert.equal(
    computeNextPreviewVersion({
      baseVersion: '1.6.9',
      previousManifest: { latestPrereleaseVersion: '1.6.8-preview.10' },
    }),
    '1.6.9-preview.1'
  );

  // Manifest payload & legacy snippet
  const manifest = buildPreviewManifest({
    repo: 'yuhuan-dev/antigravity-usage-monitor',
    version: '1.6.8-preview.2',
    branch: 'release/v1.6.8',
    commitSha: 'd6fadf6c12345678',
    assetName: 'usage-monitor-1.6.8-preview.2.zip',
    sha256: 'abc123',
    updatedAt: '2027-01-02T09:00:00Z',
  });
  assert.equal(manifest.latestPrereleaseVersion, '1.6.8-preview.2');
  assert.equal(
    manifest.prereleaseUrl,
    'https://github.com/yuhuan-dev/antigravity-usage-monitor/releases/tag/preview'
  );
  assert.equal(
    manifest.prereleaseDownloadUrl,
    'https://github.com/yuhuan-dev/antigravity-usage-monitor/releases/download/preview/usage-monitor-1.6.8-preview.2.zip'
  );
  const snippet = JSON.parse(formatCatalogSnippet(manifest));
  assert.deepEqual(Object.keys(snippet).sort(), [
    'latestPrereleaseVersion',
    'prereleaseDownloadUrl',
    'prereleaseUrl',
  ]);

  // Keep current + 1 previous preview ZIP pair live; delete older preview assets only (never preview-manifest.json)
  const assets = [
    { id: 1, name: 'preview-manifest.json', updated_at: '2027-01-02T09:00:00Z' },
    { id: 2, name: 'usage-monitor-1.6.8-preview.1.zip', updated_at: '2027-01-01T01:00:00Z' },
    { id: 3, name: 'usage-monitor-1.6.8-preview.1.zip.sha256', updated_at: '2027-01-01T01:00:01Z' },
    { id: 4, name: 'usage-monitor-1.6.8-preview.2.zip', updated_at: '2027-01-02T01:00:00Z' },
    { id: 5, name: 'usage-monitor-1.6.8-preview.2.zip.sha256', updated_at: '2027-01-02T01:00:01Z' },
    { id: 6, name: 'usage-monitor-1.6.8-preview.3.zip', updated_at: '2027-01-02T09:00:00Z' },
    { id: 7, name: 'usage-monitor-1.6.8-preview.3.zip.sha256', updated_at: '2027-01-02T09:00:01Z' },
  ];
  const stale = selectOldPreviewAssetsToDelete(assets, 'usage-monitor-1.6.8-preview.3.zip', 2);
  assert.deepEqual(
    stale.map((a) => a.name).sort(),
    ['usage-monitor-1.6.8-preview.1.zip', 'usage-monitor-1.6.8-preview.1.zip.sha256']
  );

  // parseLsRemoteHeads extracts branch names without fetching objects
  const parsedBranches = parseLsRemoteHeads(
    [
      'dc39cb24\trefs/heads/main',
      'b7f2983d\trefs/heads/release/v1.6.8',
      '1eaba406\trefs/heads/release/v1.6.7',
      'aaaaaaaa\trefs/tags/v1.6.7',
    ].join('\n')
  );
  assert.deepEqual(parsedBranches, ['main', 'release/v1.6.8', 'release/v1.6.7']);

  // buildPreviewReleaseNotes renders strict incremental sections for first and subsequent previews
  const firstNotes = buildPreviewReleaseNotes({
    branch: 'release/v1.6.8',
    shortSha: 'b7f2983',
    previewVersion: '1.6.8-preview.1',
    stableVersion: '1.6.7',
    assetName: 'usage-monitor-1.6.8-preview.1.zip',
    zipBytes: 204800,
    sha256: 'abc123',
    commitsSinceStable: ['- `5575d52e` feat: preview updater', '- `028495de` fix: cdp scan'],
    totalCommitsSinceStable: 2,
  });
  assert.match(firstNotes, /### Changes since v1\.6\.7 \(2 commits\)/);
  assert.doesNotMatch(firstNotes, /New since/);
  assert.doesNotMatch(firstNotes, /<details>/);

  const nextNotes = buildPreviewReleaseNotes({
    branch: 'release/v1.6.8',
    shortSha: 'c0ffee1',
    previewVersion: '1.6.8-preview.2',
    stableVersion: '1.6.7',
    assetName: 'usage-monitor-1.6.8-preview.2.zip',
    zipBytes: 209920,
    sha256: 'def456',
    commitsSinceStable: [
      '- `c0ffee11` feat: account filter',
      '- `5575d52e` feat: preview updater',
    ],
    totalCommitsSinceStable: 4,
    previousPreviewVersion: '1.6.8-preview.1',
    commitsSincePrevious: ['- `c0ffee11` feat: account filter'],
    totalCommitsSincePrevious: 1,
  });
  assert.match(nextNotes, /- \*\*Previous preview\*\*: `v1\.6\.8-preview\.1`/);
  assert.match(nextNotes, /### New since v1\.6\.8-preview\.1 \(1 commit\)/);
  assert.match(nextNotes, /<details><summary>All changes since v1\.6\.7 \(4 commits\)<\/summary>/);
  assert.match(nextNotes, /\.\.\. and 2 more commits/);
});

test('ensureIncrementalHistory and collectIncrementalCommits exclude v1.6.7 and older commits even from depth=1 shallow clone', () => {
  const root = mkdtempSync(join(tmpdir(), 'preview-incr-test-'));
  const git = (cwd, args) =>
    execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    }).trim();

  try {
    const bareDir = join(root, 'origin.git');
    const seedDir = join(root, 'seed');
    const cloneDir = join(root, 'clone');
    execFileSync('git', ['init', '--bare', bareDir], { stdio: 'ignore' });
    execFileSync('git', ['init', '-b', 'main', seedDir], { stdio: 'ignore' });

    const commitFile = (name, content, message) => {
      writeFileSync(join(seedDir, name), content, 'utf8');
      git(seedDir, ['add', name]);
      git(seedDir, ['commit', '-m', message]);
      return git(seedDir, ['rev-parse', 'HEAD']);
    };

    commitFile('a.txt', 'v1\n', 'old: legacy commit before v1.6.7');
    commitFile('plugin.json', JSON.stringify({ version: '1.6.7' }), 'chore(release): 发布 v1.6.7');
    git(seedDir, ['tag', 'v1.6.7']);

    // Diverge release/v1.6.8 from v1.6.7 (like real repo)
    git(seedDir, ['checkout', '-b', 'release/v1.6.8']);
    const prevPreviewSha = commitFile('b.txt', 'p1\n', 'fix(cdp): first 1.6.8 change');
    const latestPreviewSha = commitFile('c.txt', 'p2\n', 'feat(consumption): second 1.6.8 change');

    // Advance main with a workflow-only commit after v1.6.7 (mirrors PR #264)
    git(seedDir, ['checkout', 'main']);
    commitFile('workflow.txt', 'wf\n', 'ci(release): workflow on main only');

    git(seedDir, ['remote', 'add', 'origin', bareDir]);
    git(seedDir, ['push', 'origin', 'main', 'release/v1.6.8', 'refs/tags/v1.6.7']);

    // Perform a REAL depth=1 shallow clone over file:// (reproduces actions/checkout fetch-depth: 1)
    const bareUrl = `file:///${bareDir.replace(/\\/g, '/')}`;
    execFileSync('git', ['clone', '--depth=1', '--branch', 'main', '--no-tags', bareUrl, cloneDir], {
      stdio: 'ignore',
    });

    ensureIncrementalHistory(cloneDir, {
      branch: 'release/v1.6.8',
      stableVersion: '1.6.7',
      previousPreviewSha: prevPreviewSha,
    });
    git(cloneDir, ['checkout', '--detach', latestPreviewSha]);

    const sinceMainOnly = collectIncrementalCommits(cloneDir, {
      headRef: 'HEAD',
      excludeRefs: ['origin/main'],
    });
    assert.equal(sinceMainOnly.hasReliableBase, true);
    assert.equal(sinceMainOnly.totalCount, 2);

    const sinceStable = collectIncrementalCommits(cloneDir, {
      headRef: 'HEAD',
      excludeRefs: ['origin/main', 'refs/tags/v1.6.7'],
    });
    assert.equal(sinceStable.hasReliableBase, true);
    assert.equal(sinceStable.totalCount, 2);
    assert.equal(sinceStable.commits.length, 2);
    assert.match(sinceStable.commits[0], /feat\(consumption\): second 1\.6\.8 change/);
    assert.match(sinceStable.commits[1], /fix\(cdp\): first 1\.6\.8 change/);
    const joined = sinceStable.commits.join('\n');
    assert.doesNotMatch(joined, /发布 v1\.6\.7/);
    assert.doesNotMatch(joined, /legacy commit/);
    assert.doesNotMatch(joined, /workflow on main only/);

    const sincePrev = collectIncrementalCommits(cloneDir, {
      headRef: 'HEAD',
      excludeRefs: [prevPreviewSha, 'origin/main', 'refs/tags/v1.6.7'],
    });
    assert.equal(sincePrev.hasReliableBase, true);
    assert.equal(sincePrev.totalCount, 1);
    assert.equal(sincePrev.commits.length, 1);
    assert.match(sincePrev.commits[0], /feat\(consumption\): second 1\.6\.8 change/);

    // Guard: unreachable/non-existent exclude refs must never dump unrelated history
    const noBase = collectIncrementalCommits(cloneDir, {
      headRef: 'HEAD',
      excludeRefs: ['refs/tags/does-not-exist'],
    });
    assert.equal(noBase.hasReliableBase, false);
    assert.deepEqual(noBase.commits, []);
    assert.equal(noBase.totalCount, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
