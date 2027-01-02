import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPreviewManifest,
  compareSemver,
  computeNextPreviewVersion,
  derivePreviewBaseVersion,
  formatCatalogSnippet,
  isSafeBranchName,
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
});
