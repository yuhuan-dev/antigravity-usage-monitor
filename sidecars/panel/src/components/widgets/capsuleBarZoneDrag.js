/**
 * @fileoverview 2D cross-bar drag-and-drop engine for the Mount & Bar dual-row preview
 * (`capsuleBarZoneDrag.js`). Supports dragging individual metric slots, the multi-session
 * badge, or an entire zone capsule group across Top Bar and all 7 Antigravity 2.39.0
 * composer bottom-bar drop gaps, while computing canonical normalized mount settings.
 */

import {
  COMPOSER_MOUNT_ZONES,
  deriveMountSettingsFromItemZones,
  isComposerMountZone,
  normalizeTopbarCapsuleSlots,
} from '../../../shared/settings-normalization.mjs';
import { areSlotListsEqual, setTranslate3d } from '../../core/drag.js';
import { h, patchClasses } from '../../core/domPatch.js';

function areZoneMapsEqual(a, b) {
  const ka = Object.keys(a || {});
  const kb = Object.keys(b || {});
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i += 1) {
    const k = ka[i];
    if (a[k] !== b[k]) return false;
  }
  return true;
}

/**
 * Pure transition calculator: moves a single metric slot, the `multi` badge, or a whole zone
 * group into `targetZoneId` (at optional `insertIndexInZone`), returning the next canonical
 * `{ topbarCapsuleSlots, capsuleItemZones, windowMountMode, enableWindowOverlay }` payload.
 */
export function computeNextZoneLayout({
  itemKind,
  itemKey = '',
  sourceZoneId = 'topbar',
  targetZoneId = 'topbar',
  insertIndexInZone = null,
  currentSlots = [],
  currentZonesByKey = {},
  currentMountMode = 'dual',
  currentPersistedZones = {},
  includeMulti = true,
  fallbackZone = 'topbar',
}) {
  const normalizedSlots = normalizeTopbarCapsuleSlots(currentSlots);
  const nextZonesByKey = { ...currentZonesByKey };
  let nextSlots = [...normalizedSlots];

  if (itemKind === 'multi') {
    nextZonesByKey.multi = targetZoneId;
  } else if (itemKind === 'slot' && itemKey && normalizedSlots.includes(itemKey)) {
    nextZonesByKey[itemKey] = targetZoneId;
    const otherInTarget = normalizedSlots.filter(
      (k) => k !== itemKey && (nextZonesByKey[k] || fallbackZone) === targetZoneId
    );
    if (otherInTarget.length > 0) {
      const clampedIdx = Math.max(
        0,
        Math.min(
          otherInTarget.length,
          insertIndexInZone == null ? otherInTarget.length : Number(insertIndexInZone)
        )
      );
      const withoutMoved = normalizedSlots.filter((k) => k !== itemKey);
      if (clampedIdx < otherInTarget.length) {
        const beforeKey = otherInTarget[clampedIdx];
        const anchorIdx = withoutMoved.indexOf(beforeKey);
        if (anchorIdx >= 0) {
          withoutMoved.splice(anchorIdx, 0, itemKey);
        } else {
          withoutMoved.push(itemKey);
        }
      } else {
        const afterKey = otherInTarget[otherInTarget.length - 1];
        const anchorIdx = withoutMoved.indexOf(afterKey);
        if (anchorIdx >= 0) {
          withoutMoved.splice(anchorIdx + 1, 0, itemKey);
        } else {
          withoutMoved.push(itemKey);
        }
      }
      nextSlots = withoutMoved;
    }
  } else if (itemKind === 'group') {
    if (includeMulti && (nextZonesByKey.multi || fallbackZone) === sourceZoneId) {
      nextZonesByKey.multi = targetZoneId;
    }
    for (const slotKey of normalizedSlots) {
      if ((nextZonesByKey[slotKey] || fallbackZone) === sourceZoneId) {
        nextZonesByKey[slotKey] = targetZoneId;
      }
    }
  }

  const derived = deriveMountSettingsFromItemZones(nextZonesByKey, nextSlots, {
    includeMulti,
    fallbackZone,
  });

  const changed =
    !areSlotListsEqual(normalizedSlots, nextSlots) ||
    derived.windowMountMode !== currentMountMode ||
    !areZoneMapsEqual(currentPersistedZones || {}, derived.capsuleItemZones);

  return {
    changed,
    topbarCapsuleSlots: nextSlots,
    windowMountMode: derived.windowMountMode,
    enableWindowOverlay: derived.enableWindowOverlay,
    capsuleItemZones: derived.capsuleItemZones,
    nextZonesByKey,
  };
}

/**
 * Hit-test pointer `(clientX, clientY)` against the stacked Top Bar & Composer Bottom Bar
 * preview rows and all 7 composer drop gaps.
 */
export function hitTestZoneDropTarget(
  clientX,
  clientY,
  {
    topbarRowEl,
    composerRowEl,
    zoneElementsById,
    getZoneSlotEls,
    excludeSlotEl = null,
    initialZoneId = 'topbar',
  }
) {
  const topRect = topbarRowEl?.getBoundingClientRect?.() || null;
  const compRect = composerRowEl?.getBoundingClientRect?.() || null;
  const hasTop = Boolean(topRect && topRect.height > 0);
  const hasComp = Boolean(compRect && compRect.height > 0);
  const hasStackedGeometry = Boolean(hasTop && hasComp && compRect.top >= topRect.bottom - 4);

  let inComposerRow = isComposerMountZone(initialZoneId);
  if (hasStackedGeometry) {
    const midY = (topRect.bottom + compRect.top) * 0.5;
    inComposerRow = clientY >= midY;
  } else if (hasComp && !hasTop) {
    inComposerRow = true;
  } else if (hasTop && !hasComp) {
    inComposerRow = false;
  }

  let bestZoneId = 'topbar';
  if (inComposerRow) {
    let bestDist = Infinity;
    let bestCenterDist = Infinity;
    bestZoneId = isComposerMountZone(initialZoneId) ? initialZoneId : 'composer_right_start';

    if (hasStackedGeometry || !hasTop) {
      for (const zoneId of COMPOSER_MOUNT_ZONES) {
        const el = zoneElementsById.get(zoneId);
        const r = el?.getBoundingClientRect?.();
        if (!r || (r.width === 0 && r.height === 0 && r.left === 0 && r.right === 0)) continue;
        const expandedLeft = r.left - 6;
        const expandedRight = r.right + 6;
        const dist =
          clientX < expandedLeft
            ? expandedLeft - clientX
            : clientX > expandedRight
              ? clientX - expandedRight
              : 0;
        const centerX = (r.left + r.right) * 0.5;
        const centerDist = Math.abs(clientX - centerX);
        if (dist < bestDist - 0.5 || (Math.abs(dist - bestDist) <= 0.5 && centerDist < bestCenterDist)) {
          bestDist = dist;
          bestCenterDist = centerDist;
          bestZoneId = zoneId;
        }
      }
    }
  }

  const slotEls = (typeof getZoneSlotEls === 'function' ? getZoneSlotEls(bestZoneId) : []) || [];
  const siblingEls = slotEls.filter((el) => el && el !== excludeSlotEl && !el.hasAttribute?.('hidden'));
  let insertIndex = siblingEls.length;
  for (let i = 0; i < siblingEls.length; i += 1) {
    const r = siblingEls[i].getBoundingClientRect?.();
    if (!r || !(r.width > 0)) continue;
    const centerX = r.left + r.width * 0.5;
    if (clientX < centerX) {
      insertIndex = i;
      break;
    }
  }

  return {
    zoneId: bestZoneId,
    insertIndex,
    isComposer: isComposerMountZone(bestZoneId),
  };
}

function buildDragGhostNode(originEl, ghostLabelText = '') {
  const ghost = h('div', { className: 'preview-zone-drag-ghost', 'aria-hidden': 'true' });
  if (ghostLabelText) {
    ghost.appendChild(h('span', { className: 'preview-zone-ghost-text', text: ghostLabelText }));
    return ghost;
  }
  if (originEl && typeof originEl.cloneNode === 'function') {
    const clone = originEl.cloneNode(true);
    if (clone?.classList) {
      clone.classList.remove('is-drag-origin', 'is-dragging', 'is-canvas-menu-open');
    }
    ghost.appendChild(clone);
    return ghost;
  }
  const text = String(originEl?.textContent || '').trim();
  ghost.appendChild(h('span', { className: 'preview-zone-ghost-text', text }));
  return ghost;
}

/**
 * Starts a pointer-driven 2D cross-bar drag session. Distinguishes a click/tap (< threshold)
 * from a real drag so existing click-to-edit slot & multi-badge menus keep working cleanly.
 */
export function startCapsuleZoneDrag(
  pointerDownEvent,
  {
    hostBarEl,
    topbarRowEl,
    composerRowEl,
    zoneElementsById,
    getZoneSlotEls,
    originEl,
    originEls = null,
    excludeSlotEl = null,
    ghostLabelText = '',
    initialZoneId = 'topbar',
    threshold = 4,
    onDragStart = null,
    onTargetChange = null,
    onTap = null,
    onDrop = null,
    onCancel = null,
  }
) {
  const startX = Number(pointerDownEvent?.clientX || 0);
  const startY = Number(pointerDownEvent?.clientY || 0);
  const markedOriginEls = Array.isArray(originEls) && originEls.length > 0
    ? originEls.filter(Boolean)
    : originEl
      ? [originEl]
      : [];

  let moved = false;
  let active = true;
  let ghostEl = null;
  let ghostHalfW = 28;
  let ghostHalfH = 14;
  let activeTargetEl = null;
  let currentTarget = {
    zoneId: initialZoneId,
    insertIndex: null,
    isComposer: isComposerMountZone(initialZoneId),
  };

  function clearActiveHighlight() {
    if (activeTargetEl) {
      patchClasses(activeTargetEl, { 'is-drop-active': false });
      activeTargetEl = null;
    }
  }

  function applyTargetVisuals(nextTarget) {
    const targetEl = zoneElementsById.get(nextTarget.zoneId) || null;
    if (activeTargetEl !== targetEl) {
      clearActiveHighlight();
      activeTargetEl = targetEl;
      if (activeTargetEl) {
        patchClasses(activeTargetEl, { 'is-drop-active': true });
      }
    }
    if (ghostEl) {
      patchClasses(ghostEl, { 'is-composer-ghost': Boolean(nextTarget.isComposer) });
    }
    patchClasses(hostBarEl, {
      'is-drop-hover-composer': Boolean(nextTarget.isComposer),
      'is-drop-hover-topbar': !nextTarget.isComposer,
    });
  }

  function cleanupDom() {
    document.removeEventListener?.('pointermove', onPointerMove);
    document.removeEventListener?.('pointerup', onPointerUp);
    document.removeEventListener?.('pointercancel', onPointerCancel);
    document.removeEventListener?.('keydown', onKeyDown);
    if (typeof window !== 'undefined') {
      window.removeEventListener?.('blur', onWindowBlur);
    }
    clearActiveHighlight();
    if (ghostEl) {
      ghostEl.remove?.();
      ghostEl = null;
    }
    patchClasses(hostBarEl, {
      'is-dragging-capsule': false,
      'is-zone-dragging': false,
      'is-drop-hover-composer': false,
      'is-drop-hover-topbar': false,
    });
    for (const el of markedOriginEls) {
      patchClasses(el, { 'is-drag-origin': false });
    }
  }

  function cancel(silent = false) {
    if (!active) return;
    active = false;
    cleanupDom();
    if (!silent) {
      onCancel?.();
    }
  }

  function activateDrag(clientX, clientY) {
    moved = true;
    onDragStart?.();
    patchClasses(hostBarEl, {
      'is-dragging-capsule': true,
      'is-zone-dragging': true,
    });
    for (const el of markedOriginEls) {
      patchClasses(el, { 'is-drag-origin': true });
    }
    const ghostParent = hostBarEl?.getRootNode?.() || document.body;
    const mountParent =
      ghostParent && ghostParent !== document && typeof ghostParent.appendChild === 'function'
        ? ghostParent
        : document.body || hostBarEl;
    if (mountParent && typeof mountParent.appendChild === 'function') {
      ghostEl = buildDragGhostNode(originEl, ghostLabelText);
      mountParent.appendChild(ghostEl);
      const gr = ghostEl.getBoundingClientRect?.();
      if (gr && gr.width > 0 && gr.height > 0) {
        ghostHalfW = gr.width * 0.5;
        ghostHalfH = gr.height * 0.5;
      }
      setTranslate3d(ghostEl, clientX - ghostHalfW, clientY - ghostHalfH);
    }
  }

  function onPointerMove(e) {
    if (!active) return;
    const cx = Number(e?.clientX ?? startX);
    const cy = Number(e?.clientY ?? startY);
    if (!moved) {
      const dist = Math.hypot(cx - startX, cy - startY);
      if (dist < threshold) return;
      activateDrag(cx, cy);
    }
    e?.preventDefault?.();
    if (ghostEl) {
      setTranslate3d(ghostEl, cx - ghostHalfW, cy - ghostHalfH);
    }
    const nextTarget = hitTestZoneDropTarget(cx, cy, {
      topbarRowEl,
      composerRowEl,
      zoneElementsById,
      getZoneSlotEls,
      excludeSlotEl,
      initialZoneId,
    });
    const changed =
      nextTarget.zoneId !== currentTarget.zoneId ||
      nextTarget.insertIndex !== currentTarget.insertIndex;
    currentTarget = nextTarget;
    applyTargetVisuals(nextTarget);
    if (changed) {
      onTargetChange?.(nextTarget);
    }
  }

  function onPointerUp(e) {
    if (!active) return;
    const wasMoved = moved;
    if (wasMoved && e && Number.isFinite(e.clientX) && Number.isFinite(e.clientY)) {
      currentTarget = hitTestZoneDropTarget(e.clientX, e.clientY, {
        topbarRowEl,
        composerRowEl,
        zoneElementsById,
        getZoneSlotEls,
        excludeSlotEl,
        initialZoneId,
      });
    }
    const finalTarget = { ...currentTarget };
    active = false;
    cleanupDom();
    if (!wasMoved) {
      onTap?.();
    } else {
      onDrop?.(finalTarget);
    }
  }

  function onPointerCancel() {
    cancel(false);
  }

  function onKeyDown(e) {
    if (e?.key === 'Escape') {
      e?.preventDefault?.();
      cancel(false);
    }
  }

  function onWindowBlur() {
    cancel(false);
  }

  document.addEventListener?.('pointermove', onPointerMove);
  document.addEventListener?.('pointerup', onPointerUp);
  document.addEventListener?.('pointercancel', onPointerCancel);
  document.addEventListener?.('keydown', onKeyDown);
  if (typeof window !== 'undefined') {
    window.addEventListener?.('blur', onWindowBlur);
  }

  return {
    cancel,
    isMoved: () => moved,
    getTarget: () => currentTarget,
  };
}
