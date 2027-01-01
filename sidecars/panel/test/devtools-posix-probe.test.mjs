import test from 'node:test';
import assert from 'node:assert/strict';
import { discoverPosixVsCodePorts, isPosixVsCodeProbePlatform } from '../backend/host/devtools-posix-probe.mjs';
import { createDevToolsPortProber } from '../backend/host/devtools-port-probe.mjs';

const candidateFiles = ['/fixture/Code/DevToolsActivePort'];
const identity = (port, id = 'active') => ({
  Browser: 'Chrome/144',
  webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/${id}`,
});
const makeFsOps = (text) => ({
  existsSync: () => text !== null,
  statSync: () => ({ size: text.length, mtimeMs: 1 }),
  readFileSync: () => text,
});

test('isPosixVsCodeProbePlatform guards prototype keys and supports darwin/linux only', () => {
  assert.equal(isPosixVsCodeProbePlatform('darwin'), true);
  assert.equal(isPosixVsCodeProbePlatform('linux'), true);
  assert.equal(isPosixVsCodeProbePlatform('win32'), false);
  assert.equal(isPosixVsCodeProbePlatform('toString'), false);
  assert.equal(isPosixVsCodeProbePlatform('__proto__'), false);
});

test('macOS and Linux select only owned VS Code main-process loopback listeners with exact ps/lsof args', { skip: typeof process.getuid !== 'function' }, async () => {
  const uid = process.getuid();
  for (const platform of ['darwin', 'linux']) {
    const exe = platform === 'darwin'
      ? '/Applications/Visual Studio Code.app/Contents/MacOS/Electron'
      : '/usr/share/code/code (deleted)';
    const lsofBin = platform === 'darwin' ? '/usr/sbin/lsof' : '/usr/bin/lsof';
    const psField = platform === 'darwin' ? 'comm' : 'exe';
    const execFn = async (bin, args) => {
      if (bin === '/bin/ps') {
        assert.deepEqual(args, ['-U', String(uid), '-ww', '-o', `pid=,uid=,${psField}=`]);
        return [
          `11 ${uid} ${exe}`,
          `12 ${uid + 1} ${exe}`,
          `13 ${uid} ${exe} Helper`,
          `14 ${uid} /tmp/Code`,
          `15 ${uid} ${exe}`,
          `16 ${uid} ${exe}`,
          `17 ${uid} ${exe}`,
        ].join('\n');
      }
      assert.equal(bin, lsofBin);
      assert.deepEqual(args, [
        '-nP', '-a', '-p', platform === 'darwin' ? '11,15,16,17' : '11,15',
        '-u', String(uid), '-i4TCP@127.0.0.1', '-sTCP:LISTEN', '-Fpn',
      ]);
      return 'p11\nf3\nn127.0.0.1:51001\nn127.0.0.1:51001\nn*:51002\np12\nn127.0.0.1:51003\np15\nn127.0.0.1:51004\nn127.0.0.1:1023\nn127.0.0.1:65536\n';
    };
    const readFn = (filePath) => {
      if (filePath.includes('/16/')) return 'code\0--type=renderer\0';
      if (filePath.includes('/17/')) return 'code\0--ms-enable-electron-run-as-node\0';
      return 'code\0';
    };
    const hits = await discoverPosixVsCodePorts(new Set(['vscode']), platform, execFn, readFn);
    assert.deepEqual(hits.map((h) => h.port), [51001, 51004]);
    assert.deepEqual(await discoverPosixVsCodePorts(new Set(['desktop']), platform, assert.fail, readFn), []);
  }
});

test('discoverPosixVsCodePorts handles ps/lsof failures gracefully and keeps partial lsof stdout', { skip: typeof process.getuid !== 'function' }, async () => {
  const uid = process.getuid();
  const empty = await discoverPosixVsCodePorts(new Set(['vscode']), 'darwin', async () => { throw new Error('boom'); }, () => '');
  assert.deepEqual(empty, []);

  const partial = await discoverPosixVsCodePorts(
    new Set(['vscode']),
    'darwin',
    async (bin) => {
      if (bin === '/bin/ps') return `11 ${uid} /Applications/Visual Studio Code.app/Contents/MacOS/Code\n`;
      throw Object.assign(new Error('exit 1'), { stdout: 'p11\nn127.0.0.1:52001\n' });
    },
    () => ''
  );
  assert.deepEqual(partial.map((h) => h.port), [52001]);
});

test('POSIX VS Code fallback does not run when DevToolsActivePort is healthy or on win32 missing descriptor', async () => {
  let calls = 0;
  const healthy = createDevToolsPortProber({
    platform: 'darwin',
    enableProcessFallback: true,
    fsOps: makeFsOps('51000\n/devtools/browser/active'),
    fetchVersionFn: async (port) => identity(port),
    discoverProcessPortsFn: async () => { calls += 1; return []; },
  });
  assert.deepEqual((await healthy.probeActiveDevToolsPorts({ candidateFiles })).vsCodeLivePorts, [51000]);
  assert.equal(calls, 0);

  const win32Missing = createDevToolsPortProber({
    platform: 'win32',
    enableProcessFallback: true,
    fsOps: makeFsOps(null),
    discoverProcessPortsFn: async () => { calls += 1; return []; },
  });
  assert.deepEqual((await win32Missing.probeActiveDevToolsPorts({ candidateFiles })).vsCodeLivePorts, []);
  assert.equal(calls, 0);
});

test('POSIX VS Code fallback recovers missing, malformed, overwritten, and closed descriptors with strict port check', async () => {
  for (const platform of ['darwin', 'linux']) {
    for (const text of [null, 'truncated', '51000\n/devtools/browser/old', '51099\n/devtools/browser/dead']) {
      let calls = 0;
      let now = 100_000;
      let id = 'active';
      const probe = createDevToolsPortProber({
        platform,
        enableProcessFallback: true,
        nowFn: () => now,
        fsOps: makeFsOps(text),
        discoverProcessPortsFn: async () => {
          calls += 1;
          return [51001, 51002, 51003, 51004, 51005].map((port) => ({ product: 'vscode', port }));
        },
        fetchVersionFn: async (port) => {
          if (port === 51099) throw new Error('ECONNREFUSED');
          if (port === 51002) return identity(51007);
          if (port === 51003) return { Browser: 'node.js' };
          if (port === 51004) return { ...identity(port), 'User-Agent': 'Antigravity/2.0' };
          if (port === 51005) return { Browser: 'Chrome/144', webSocketDebuggerUrl: 'ws://127.0.0.1:99999/devtools/browser/bad' };
          return identity(port, id);
        },
      });
      const probePorts = async () => (await probe.probeActiveDevToolsPorts({ candidateFiles })).vsCodeLivePorts;
      assert.deepEqual(await probePorts(), [51001]);
      assert.deepEqual(await probePorts(), [51001]);
      id = 'replaced';
      assert.deepEqual(await probePorts(), []);
      assert.equal(calls, 1);
      now += 16_000;
      assert.deepEqual(await probePorts(), [51001]);
      assert.equal(calls, 2);
    }
  }
});

test('POSIX expectedVsCodePort check does not reject legitimate non-vscode desktop candidates', async () => {
  const probe = createDevToolsPortProber({
    platform: 'darwin',
    enableProcessFallback: true,
    fsOps: makeFsOps('51099\n/devtools/browser/dead'),
    discoverProcessPortsFn: async () => [{ product: 'desktop', port: 52010 }],
    fetchVersionFn: async (port) => {
      if (port === 51099) throw new Error('ECONNREFUSED');
      return { ...identity(port, 'desk'), 'User-Agent': 'Antigravity/2.42.0 Chrome/144' };
    },
  });
  const report = await probe.probeActiveDevToolsPorts({
    candidateFiles: ['/fixture/Antigravity/DevToolsActivePort'],
  });
  assert.deepEqual(report.livePorts, [52010]);
});
