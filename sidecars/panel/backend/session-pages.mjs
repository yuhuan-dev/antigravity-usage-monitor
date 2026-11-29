import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';

const scans = new Map();
const MAX_SCANS = 8;
const IDLE_MS = 120_000;
let worker;

function closeScan(scan) {
  scans.delete(scan.id);
  clearTimeout(scan.expiry);
  worker?.postMessage({ action: 'close', id: scan.id });
  scan.wake?.();
}

export function invalidateSessionPages() {
  for (const scan of scans.values()) closeScan(scan);
  worker?.postMessage({ action: 'clear' });
}

function getWorker() {
  if (worker) return worker;
  const current = new Worker(new URL('./session-page-worker.mjs', import.meta.url), {
    execArgv: [],
    env: { ...process.env, USAGE_MONITOR_SESSION_SCAN_WORKER: '1' },
  });
  worker = current;
  current.on('message', ({ id, page, error }) => {
    const scan = scans.get(id);
    if (!scan) return;
    scan.page = page;
    scan.error = error;
    scan.wake?.();
  });
  function lost(error) {
    if (worker !== current) return;
    worker = undefined;
    for (const scan of scans.values()) {
      scan.error = String(error?.message || 'Session scan worker stopped');
      scan.wake?.();
    }
  }
  current.on('error', lost);
  current.on('exit', () => lost());
  current.unref();
  return current;
}

// Bounded long polling works over the JSON-only desktop, HTTP and CDP bridges.
// At most one page per reader is produced ahead of its acknowledgement.
export async function readSessionPage(request, options = {}) {
  const index = request.index ?? 0;
  if (!Number.isSafeInteger(index) || index < 0) throw new Error('Invalid session page');
  if (request.cancel && !request.scanId) return { done: true };
  let scan = scans.get(request.scanId);
  if (!scan && (request.scanId || index !== 0)) throw new Error('Session scan expired');
  if (!scan) {
    // A finished scan only retains its final page for a possible transport retry.
    if (scans.size >= MAX_SCANS) {
      const finished = [...scans.values()].find((entry) => entry.page?.done || entry.error);
      if (finished) closeScan(finished);
      else throw new Error('Too many active session scans');
    }
    scan = { id: randomUUID(), index: -1 };
    scans.set(scan.id, scan);
  }
  if (request.cancel) {
    closeScan(scan);
    return { done: true };
  }
  clearTimeout(scan.expiry);
  scan.expiry = setTimeout(() => closeScan(scan), IDLE_MS);
  scan.expiry.unref();
  if (index !== scan.index) {
    if (scan.error || scan.page?.done || index !== scan.index + 1 || (scan.index >= 0 && !scan.page)) {
      throw new Error('Unexpected session page');
    }
    scan.index = index;
    scan.page = null;
    scan.ready = new Promise((resolve) => { scan.wake = resolve; });
    try {
      getWorker().postMessage({ action: 'next', id: scan.id, ...(index === 0 ? { options } : {}) });
    } catch (error) {
      closeScan(scan);
      throw error;
    }
  }
  if (!scan.page && !scan.error) {
    let timer;
    try {
      await Promise.race([scan.ready, new Promise((resolve) => { timer = setTimeout(resolve, 250); })]);
    } finally {
      clearTimeout(timer);
    }
  }
  if (scan.error || !scans.has(scan.id)) throw new Error(scan.error || 'Session scan expired');
  if (scan.index !== index) throw new Error('Unexpected session page');
  return { scanId: scan.id, index, ...(scan.page || { pending: true }) };
}
