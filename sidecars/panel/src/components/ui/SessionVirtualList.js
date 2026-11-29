import { h, patchClasses } from '../../core/domPatch.js';

export function createSessionVirtualList(listEl, pitch, createRow, refresh) {
  const mounted = new Map();
  let windowRows = [];
  let virtual = false;
  let windowFrame = 0;
  const rowCanvas = h('div', { className: 'session-row-canvas' });
  rowCanvas.style.setProperty('--session-row-height', `${pitch - 2}px`);

  function setRows(filtered, empty) {
    windowRows = filtered;
    mounted.clear();
    rowCanvas.textContent = '';
    if (!filtered.length) {
      listEl.textContent = '';
      listEl.appendChild(empty());
      refresh();
      return;
    }
    if (rowCanvas.parentNode !== listEl) {
      listEl.textContent = '';
      listEl.appendChild(rowCanvas);
    }
    virtual = filtered.length > 32;
    patchClasses(rowCanvas, { 'is-virtual': virtual });
    rowCanvas.style.height = virtual ? `${filtered.length * pitch}px` : '';
    renderWindow();
  }

  function renderWindow() {
    const count = windowRows.length;
    if (!count) return;
    const height = listEl.clientHeight || 480;
    const top = Math.min(listEl.scrollTop || 0, Math.max(0, count * pitch - height));
    const start = virtual ? Math.max(0, Math.floor(top / pitch) - 4) : 0;
    const end = virtual ? Math.min(count, Math.ceil((top + height) / pitch) + 4) : count;
    for (const [index, node] of mounted) {
      if (index < start || index >= end) {
        node.remove();
        mounted.delete(index);
      }
    }
    for (let index = start; index < end; index++) {
      if (mounted.has(index)) continue;
      const row = createRow(windowRows[index], windowRows);
      if (virtual) row.style.top = `${index * pitch}px`;
      rowCanvas.insertBefore(row, rowCanvas.children[index - start] || null);
      mounted.set(index, row);
    }
    refresh();
  }

  function scheduleWindow() {
    if (windowFrame || !virtual) return;
    if (typeof requestAnimationFrame !== 'function') return renderWindow();
    windowFrame = requestAnimationFrame(() => {
      windowFrame = 0;
      renderWindow();
    });
  }
  listEl.addEventListener('scroll', scheduleWindow, { passive: true });
  const viewportObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(scheduleWindow) : null;
  viewportObserver?.observe(listEl);

  return {
    setRows,
    destroy() {
      listEl.removeEventListener('scroll', scheduleWindow);
      viewportObserver?.disconnect();
      if (windowFrame) cancelAnimationFrame(windowFrame);
    },
  };
}
