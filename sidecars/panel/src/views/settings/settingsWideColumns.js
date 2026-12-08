/**
 * 控制中心宽屏两栏：独立窗口 ≥1200px 时把卡片挪进左右两栏，其余宽度按原顺序放回卡片栈。
 */

import { h, patchClasses } from '../../core/domPatch.js';

export function createSettingsWideColumns(
  stackEl,
  { main = [], side = [], layoutClass = '', onLayoutChange } = {}
) {
  const managedCards = new Set([...main, ...side]);
  const originalPositions = Array.from(stackEl.children)
    .filter((card) => managedCards.has(card))
    .map((card) => ({ card, nextSibling: card.nextSibling }));
  const firstCard = originalPositions[0]?.card;
  const mainCol = h('div', { className: 'settings-col is-main' });
  const sideCol = h('div', { className: 'settings-col is-side' });
  const wideQuery = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(min-width: 1200px)')
    : null;
  let isWide = false;

  function applyLayout() {
    const nextWide = Boolean(
      firstCard && wideQuery?.matches &&
      document.documentElement.getAttribute('data-standalone') === 'true'
    );
    if (nextWide === isWide) return false;

    if (nextWide) {
      stackEl.insertBefore(mainCol, firstCard);
      stackEl.insertBefore(sideCol, firstCard);
      for (const card of main) mainCol.appendChild(card);
      for (const card of side) sideCol.appendChild(card);
    } else {
      for (let index = originalPositions.length - 1; index >= 0; index -= 1) {
        const { card, nextSibling } = originalPositions[index];
        stackEl.insertBefore(card, nextSibling);
      }
      stackEl.removeChild(mainCol);
      stackEl.removeChild(sideCol);
    }

    patchClasses(stackEl, { 'has-wide-cols': nextWide, [layoutClass]: nextWide });
    isWide = nextWide;
    return true;
  }

  function refresh() {
    if (applyLayout()) onLayoutChange?.();
  }

  function destroy() {
    wideQuery?.removeEventListener?.('change', refresh);
  }

  applyLayout();
  wideQuery?.addEventListener?.('change', refresh);

  return { mainCol, sideCol, refresh, destroy };
}
