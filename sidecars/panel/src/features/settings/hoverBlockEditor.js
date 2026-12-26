/**
 * @fileoverview Composable Hover Block & Preset Popover Editor (`hoverBlockEditor.js`).
 * Drives the categorized `+` Add menu (starter presets / atomic blocks / rich panels),
 * direct pure-canvas click pickers for every atomic block sub-piece (35 telemetry atoms),
 * and per-block `⋮` action menus (icon/title/accessory/ratio source/divider/card split/move/remove).
 */

import { h, patchAttr, patchClasses } from '../../core/domPatch.js';
import { t } from '../../i18n/index.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';
import {
  HOVER_ATOM_GROUP_DEFS,
  getHoverAtomLabel,
  getHoverAtomSparklineKey,
  isHoverQuotaAtomAvailable,
} from '../../registries/hoverAtomRegistry.js';
import { applyCanvasSlotSelection } from '../../components/settings/CanvasSlotMenu.js';
import { StageRuleEditor } from '../../components/settings/StageRuleEditor.js';
import { SegmentedControl } from '../../components/ui/SegmentedControl.js';
import { ToggleSwitch } from '../../components/ui/ToggleSwitch.js';
import {
  HOVER_ATOMIC_BLOCK_TYPES,
  HOVER_BLOCK_PRESET_KEYS,
  HOVER_HEADER_ICONS,
  HOVER_PANEL_BLOCK_TYPES,
  MAX_HOVER_BLOCKS,
  MAX_HOVER_KV_ITEMS,
  MAX_HOVER_STAT_ROW_ITEMS,
  createDefaultHoverBlock,
  createHoverPresetBlocks,
} from '../../../shared/settings-normalization.mjs';
import {
  bindHoverChipPreview,
  bindHoverSegmentPreview,
  buildHoverAtomItemControls,
} from './hoverAtomItemControls.js';

const HOVER_ATOM_NONE_SENTINEL = '__none__';

let hoverBlockIdSeq = 0;

function hoverBlkNextId(prefix) {
  hoverBlockIdSeq += 1;
  return `${prefix}_${Date.now().toString(36).slice(-4)}${hoverBlockIdSeq}`;
}

function hoverBlkResolveAtomStageFamily(atomKey) {
  if (
    atomKey === 'tps' ||
    atomKey === 'response_tps' ||
    atomKey === 'stream_tps' ||
    atomKey === 'avg_tps' ||
    atomKey === 'peak_tps'
  ) {
    return 'speed';
  }
  if (atomKey === 'ttft') return 'ttft';
  if (atomKey === 'cache_hit') return 'cache';
  if (atomKey === 'context_exact' || atomKey === 'context_pct') return 'context';
  if (atomKey === 'step_cost') return 'cost';
  if (String(atomKey || '').startsWith('quota_')) return 'quota';
  return '';
}

function hoverBlkBuildAtomOptions({
  allowNone = false,
  noneLabel = '',
  quotas = null,
  selectedKeys = [],
} = {}) {
  const selectedSet = new Set(
    (Array.isArray(selectedKeys) ? selectedKeys : []).filter(Boolean).map((k) => String(k))
  );
  const opts = [];
  if (allowNone) {
    opts.push({
      value: HOVER_ATOM_NONE_SENTINEL,
      label: noneLabel || t('hoverBlock.noneOption'),
      dimMeta: true,
    });
  }
  for (const grp of HOVER_ATOM_GROUP_DEFS) {
    const meta = t(grp.labelKey);
    for (const key of grp.keys) {
      if (!selectedSet.has(key) && !isHoverQuotaAtomAvailable(key, quotas)) {
        continue;
      }
      opts.push({
        value: key,
        label: getHoverAtomLabel(key),
        meta,
        dimMeta: true,
      });
    }
  }
  return opts;
}

function hoverBlkFilterAvailableItems(items, quotas) {
  if (!Array.isArray(items) || items.length === 0) return items;
  const filtered = items.filter((k) => isHoverQuotaAtomAvailable(k, quotas));
  return filtered.length > 0 ? filtered : items;
}

function hoverBlkBuildChipRow(labelText, activeValue, options, onSelect, { onHover = null, disposers = null } = {}) {
  let current = String(activeValue ?? '');
  const btns = [];
  for (const opt of options) {
    const children = [];
    if (opt.icon && opt.icon !== 'none') {
      children.push(createSvgIcon(opt.icon, { size: 12 }));
    }
    if (opt.label) {
      children.push(h('span', { text: opt.label }));
    }
    const btn = h(
      'button',
      {
        type: 'button',
        className:
          opt.value === current ? 'canvas-menu-choice-chip is-active' : 'canvas-menu-choice-chip',
        'data-choice-val': String(opt.value),
        title: opt.title || opt.label || opt.value,
        onClick: (e) => {
          e.stopPropagation();
          if (opt.value === current) return;
          current = opt.value;
          for (const item of btns) {
            patchClasses(item.el, { 'is-active': item.value === current });
          }
          onHover?.(null);
          onSelect(opt.value);
        },
      },
      children
    );
    btns.push({ value: opt.value, el: btn });
  }
  const chipRowEl = h(
    'div',
    { className: 'canvas-menu-chip-row' },
    btns.map((b) => b.el)
  );
  if (typeof onHover === 'function' && Array.isArray(disposers)) {
    disposers.push(bindHoverChipPreview(chipRowEl, onHover));
  }
  return h('div', { className: 'canvas-menu-choice-group' }, [
    h('span', { className: 'canvas-menu-section-label', text: labelText }),
    chipRowEl,
  ]);
}

function hoverBlkBuildToggleRow(labelText, isOn, onToggle, disposers, preset = 'enable') {
  const sw = ToggleSwitch({
    preset,
    ariaLabel: labelText,
    modelValue: isOn
      ? preset === 'visibility'
        ? 'show'
        : 'on'
      : preset === 'visibility'
        ? 'hide'
        : 'off',
    onUpdateModelValue: (val) => onToggle(val === 'show' || val === 'on'),
  });
  disposers.push(() => sw.destroy());
  return h('div', { className: 'canvas-menu-section-row' }, [
    h('span', { className: 'canvas-menu-section-label', text: labelText }),
    sw.el,
  ]);
}

function hoverBlkBuildSegRow(labelText, modelValue, options, onChange, disposers, onHover = null) {
  const seg = SegmentedControl({
    ariaLabel: labelText,
    modelValue,
    options,
    onUpdateModelValue: (val) => {
      onHover?.(null);
      onChange(val);
    },
  });
  disposers.push(() => seg.destroy());
  if (typeof onHover === 'function') {
    disposers.push(bindHoverSegmentPreview(seg.el, onHover));
  }
  return h('div', { className: 'canvas-menu-section-row' }, [
    h('span', { className: 'canvas-menu-section-label', text: labelText }),
    seg.el,
  ]);
}

function hoverBlkGetRangeOptions() {
  return [
    { value: 'today', label: t('cons.rangeToday') },
    { value: '7d', label: t('cons.range7d') },
    { value: '30d', label: t('cons.range30d') },
    { value: 'cycle', label: t('cons.rangeCycle') },
  ];
}

function hoverBlkGetRatioSourceOptions() {
  return [
    { value: 'token_session', label: t('hoverBlock.ratioTokenSession') },
    { value: 'token_step', label: t('hoverBlock.ratioTokenStep') },
    { value: 'context', label: t('hoverBlock.ratioContext') },
    { value: 'top_models', label: t('hoverBlock.ratioTopModels') },
  ];
}

function hoverBlkGetAccessoryOptions(metricKey) {
  const opts = [{ value: 'none', label: t('hoverBlock.accNone') }];
  if (!metricKey || getHoverAtomSparklineKey(metricKey)) {
    opts.push({ value: 'sparkline', label: t('hoverBlock.accSparkline') });
  }
  opts.push({ value: 'badge', label: t('hoverBlock.accBadge') });
  return opts;
}

const HOVER_PRESET_ICON_MAP = Object.freeze({
  speed_detail: 'bolt',
  token_summary: 'database',
  consumption_mini: 'chart-bar',
  kv_list: 'table',
});

const HOVER_ATOMIC_ICON_MAP = Object.freeze({
  card_header: 'file-text',
  hero: 'bolt',
  stat_row: 'sliders',
  ratio_bar: 'chart-bar',
  kv_list: 'table',
  meta_line: 'clock',
});

const HOVER_PANEL_ICON_MAP = Object.freeze({
  metrics: 'pulse',
  context: 'layers',
  quotas: 'shield',
  live_tasks: 'terminal',
});

export function createHoverBlockEditor({
  canvasMenu,
  getBlocks,
  commitBlocks,
  previewBlocks = null,
  getMaxStatCols = () => MAX_HOVER_STAT_ROW_ITEMS,
  getQuotas = () => null,
  sharedStyleBus = null,
  hostSection = null,
}) {
  function findBlockIndex(blockId) {
    const blocks = getBlocks() || [];
    return blocks.findIndex((b) => b.id === blockId);
  }

  function applyBlockUpdater(blocks, blockId, updater) {
    const list = [...(blocks || [])];
    const idx = list.findIndex((b) => b.id === blockId);
    if (idx < 0) return null;
    const prev = list[idx];
    const next = typeof updater === 'function' ? updater(prev) : { ...prev, ...updater };
    if (!next) return null;
    list[idx] = next;
    return list;
  }

  function patchBlock(blockId, updater) {
    previewBlocks?.(null);
    const nextList = applyBlockUpdater(getBlocks(), blockId, updater);
    if (nextList) commitBlocks(nextList);
  }

  function previewBlockPatch(blockId, updaterOrNull) {
    if (typeof previewBlocks !== 'function') return;
    if (!updaterOrNull) {
      previewBlocks(null);
      return;
    }
    const nextList = applyBlockUpdater(getBlocks(), blockId, updaterOrNull);
    if (nextList) previewBlocks(nextList);
  }

  function mergeItemConfigOnBlock(block, atomKey, partial) {
    const prevAll = block?.itemConfigs && typeof block.itemConfigs === 'object' ? block.itemConfigs : {};
    const prevItem = prevAll[atomKey] && typeof prevAll[atomKey] === 'object' ? prevAll[atomKey] : {};
    const nextItem = { ...prevItem, ...partial };
    for (const [k, v] of Object.entries(nextItem)) {
      if (v === undefined || v === null || v === '' || v === false) {
        delete nextItem[k];
      }
    }
    const nextAll = { ...prevAll };
    if (Object.keys(nextItem).length === 0) delete nextAll[atomKey];
    else nextAll[atomKey] = nextItem;
    const nextBlk = { ...block };
    if (Object.keys(nextAll).length === 0) delete nextBlk.itemConfigs;
    else nextBlk.itemConfigs = nextAll;
    return nextBlk;
  }

  function patchBlockItemConfig(blockId, atomKey, partial) {
    patchBlock(blockId, (prev) => mergeItemConfigOnBlock(prev, atomKey, partial));
  }

  function previewBlockItemConfig(blockId, atomKey, partialOrNull) {
    if (!partialOrNull) {
      previewBlockPatch(blockId, null);
      return;
    }
    previewBlockPatch(blockId, (prev) => mergeItemConfigOnBlock(prev, atomKey, partialOrNull));
  }

  function removeBlock(blockId) {
    const blocks = (getBlocks() || []).filter((b) => b.id !== blockId);
    commitBlocks(blocks);
  }

  function getCardBoundsForIndex(blocks, idx) {
    let start = idx;
    while (start > 0 && blocks[start - 1]?.type !== 'card_break') {
      start -= 1;
    }
    let end = idx;
    while (end < blocks.length - 1 && blocks[end + 1]?.type !== 'card_break') {
      end += 1;
    }
    return { start, end };
  }

  function cardRangeHasHeader(blocks, start, end) {
    for (let i = start; i <= end; i += 1) {
      if (blocks[i]?.type === 'card_header') return true;
    }
    return false;
  }

  function moveBlock(blockId, delta) {
    const blocks = [...(getBlocks() || [])];
    const idx = blocks.findIndex((b) => b.id === blockId);
    if (idx < 0 || !delta) return;
    const block = blocks[idx];

    if (block.type === 'card_header') {
      const { start, end } = getCardBoundsForIndex(blocks, idx);
      if (delta < 0) {
        if (start < 2) return;
        const prevBounds = getCardBoundsForIndex(blocks, start - 2);
        if (cardRangeHasHeader(blocks, prevBounds.start, prevBounds.end)) return;
        const [moved] = blocks.splice(idx, 1);
        blocks.splice(prevBounds.start, 0, moved);
        commitBlocks(blocks);
        return;
      }
      if (end + 2 >= blocks.length) return;
      const nextBounds = getCardBoundsForIndex(blocks, end + 2);
      if (cardRangeHasHeader(blocks, nextBounds.start, nextBounds.end)) return;
      const [moved] = blocks.splice(idx, 1);
      // Removing idx shifts indices after idx left by 1
      blocks.splice(nextBounds.start - 1, 0, moved);
      commitBlocks(blocks);
      return;
    }

    const nextIdx = idx + delta;
    if (nextIdx < 0 || nextIdx >= blocks.length) return;

    if (delta < 0 && blocks[nextIdx]?.type === 'card_header') {
      if (nextIdx < 2 || blocks[nextIdx - 1]?.type !== 'card_break') return;
      const [moved] = blocks.splice(idx, 1);
      blocks.splice(nextIdx - 1, 0, moved);
      commitBlocks(blocks);
      return;
    }

    if (
      delta > 0 &&
      blocks[nextIdx]?.type === 'card_break' &&
      blocks[nextIdx + 1]?.type === 'card_header'
    ) {
      const [moved] = blocks.splice(idx, 1);
      // Removing idx shifts indices after idx left by 1, so insert right after card_header
      blocks.splice(nextIdx + 1, 0, moved);
      commitBlocks(blocks);
      return;
    }

    const [moved] = blocks.splice(idx, 1);
    blocks.splice(nextIdx, 0, moved);
    commitBlocks(blocks);
  }

  function insertCardBreakAround(blockId, position) {
    const blocks = [...(getBlocks() || [])];
    const idx = blocks.findIndex((b) => b.id === blockId);
    if (idx < 0 || blocks.length >= MAX_HOVER_BLOCKS) return;
    if (position === 'before' && blocks[idx - 1]?.type === 'card_header') return;
    if (position === 'after' && blocks[idx]?.type === 'card_header') return;
    const insertIdx = position === 'before' ? idx : idx + 1;
    blocks.splice(insertIdx, 0, { id: hoverBlkNextId('brk'), type: 'card_break' });
    commitBlocks(blocks);
  }

  function insertBlockAfter(afterBlockId, newBlock) {
    const blocks = [...(getBlocks() || [])];
    if (!newBlock || blocks.length >= MAX_HOVER_BLOCKS) return;
    const idx = blocks.findIndex((b) => b.id === afterBlockId);
    if (idx < 0) {
      blocks.push(newBlock);
    } else {
      blocks.splice(idx + 1, 0, newBlock);
    }
    commitBlocks(blocks);
  }

  function insertBlockAtCardTop(targetBlockId, newBlock) {
    const blocks = [...(getBlocks() || [])];
    if (!newBlock || blocks.length >= MAX_HOVER_BLOCKS) return;
    const idx = blocks.findIndex((b) => b.id === targetBlockId);
    if (idx < 0) {
      blocks.unshift(newBlock);
      commitBlocks(blocks);
      return;
    }
    const { start, end } = getCardBoundsForIndex(blocks, idx);
    if (newBlock.type === 'card_header' && cardRangeHasHeader(blocks, start, end)) {
      return;
    }
    blocks.splice(start, 0, newBlock);
    commitBlocks(blocks);
  }

  function appendBlocks(newBlocks, { startNewCard = false } = {}) {
    const blocks = [...(getBlocks() || [])];
    if (blocks.length >= MAX_HOVER_BLOCKS) return;
    const toAdd = Array.isArray(newBlocks) ? newBlocks : [newBlocks];
    if (
      startNewCard &&
      blocks.length > 0 &&
      blocks[blocks.length - 1].type !== 'card_break' &&
      toAdd.length > 0 &&
      toAdd[0].type !== 'card_break'
    ) {
      blocks.push({ id: hoverBlkNextId('brk'), type: 'card_break' });
    }
    for (const blk of toAdd) {
      if (blocks.length >= MAX_HOVER_BLOCKS) break;
      blocks.push(blk);
    }
    commitBlocks(blocks);
  }

  function buildStageEditorIfApplicable(atomKey, disposers) {
    const family = hoverBlkResolveAtomStageFamily(atomKey);
    if (!family || !sharedStyleBus) return null;
    const ed = StageRuleEditor({
      family,
      standalone: true,
      metricStageRules: sharedStyleBus.getMetricStageRules?.(),
      onPreview: (nextRule) => {
        const nextMap = { ...(sharedStyleBus.getMetricStageRules?.() || {}) };
        if (!nextRule) delete nextMap[family];
        else nextMap[family] = nextRule;
        sharedStyleBus.previewMetricStageRules?.(nextMap);
      },
      onChange: (nextRule) => {
        const nextMap = { ...(sharedStyleBus.getMetricStageRules?.() || {}) };
        if (!nextRule) delete nextMap[family];
        else nextMap[family] = nextRule;
        sharedStyleBus.commitMetricStageRules?.(hostSection, nextMap);
      },
      onResize: () => canvasMenu.refreshLayout?.(),
    });
    disposers.push(() => ed.destroy());
    return ed.el;
  }

  function buildHeaderControls(block, disposers, anchorEl) {
    const iconOpts = HOVER_HEADER_ICONS.map((ic) => ({
      value: ic,
      icon: ic,
      label: ic === 'none' ? t('hoverBlock.noneOption') : '',
      title: ic === 'none' ? t('hoverBlock.noneOption') : ic,
    }));

    const titleInput = h('input', {
      type: 'text',
      className: 'settings-text-input hover-block-title-input',
      maxlength: '32',
      spellcheck: 'false',
      autocomplete: 'off',
      value: block.title || '',
      placeholder: block.titleKey ? t(block.titleKey) : t('hoverBlock.titlePlaceholder'),
      onInput: (e) => {
        const val = String(e?.target?.value ?? '').trim().slice(0, 32);
        patchBlock(block.id, (prev) => {
          const next = { ...prev };
          if (val) {
            next.title = val;
          } else {
            delete next.title;
          }
          return next;
        });
      },
    });

    const badgeBtn = h(
      'button',
      {
        type: 'button',
        className: 'canvas-menu-check-btn',
        onClick: (e) => {
          e.stopPropagation();
          canvasMenu.close?.();
          openBlockPartMenu(block.id, 'header_badge', anchorEl);
        },
      },
      [
        h('span', { text: t('hoverBlock.headerBadgeLabel') }),
        h('span', {
          className: 'canvas-menu-check-state',
          text: block.badgeMetric ? getHoverAtomLabel(block.badgeMetric) : t('hoverBlock.noneOption'),
        }),
      ]
    );

    return h('div', { className: 'canvas-menu-section' }, [
      hoverBlkBuildChipRow(
        t('hoverBlock.headerIconLabel'),
        block.icon || 'bolt',
        iconOpts,
        (val) => patchBlock(block.id, { icon: val }),
        {
          onHover: (val) => previewBlockPatch(block.id, val ? { icon: val } : null),
          disposers,
        }
      ),
      h('div', { className: 'canvas-menu-choice-group' }, [
        h('span', { className: 'canvas-menu-section-label', text: t('hoverBlock.headerTitleLabel') }),
        titleInput,
      ]),
      badgeBtn,
    ]);
  }

  function buildRatioControls(block, disposers) {
    let activeRange = block.range || 'today';
    let activeSort = block.sortBy === 'cost' || block.sortBy === 'calls' ? block.sortBy : 'tokens';
    let activeLimit = block.limit === 2 || block.limit === 5 ? block.limit : 3;
    let activeShowLegend = block.showLegend === true;
    const isTopModelsInit = block.source === 'top_models';
    const isCtxInit = block.source === 'context';

    const rangeSeg = SegmentedControl({
      ariaLabel: t('hoverCard.consRangeLabel'),
      modelValue: activeRange,
      options: hoverBlkGetRangeOptions(),
      onUpdateModelValue: (val) => {
        activeRange = val;
        patchBlock(block.id, { range: val });
      },
    });
    disposers.push(
      () => rangeSeg.destroy(),
      bindHoverSegmentPreview(rangeSeg.el, (val) =>
        previewBlockPatch(block.id, val ? { range: val } : null)
      )
    );
    const rangeRow = h('div', { className: 'canvas-menu-section-row' }, [
      h('span', { className: 'canvas-menu-section-label', text: t('hoverCard.consRangeLabel') }),
      rangeSeg.el,
    ]);
    patchAttr(rangeRow, 'hidden', !isTopModelsInit);

    const sortSeg = SegmentedControl({
      ariaLabel: t('hoverBlock.ratioSortLabel'),
      modelValue: activeSort,
      options: [
        { value: 'tokens', label: t('hoverBlock.ratioSortTokens') },
        { value: 'cost', label: t('hoverBlock.ratioSortCost') },
        { value: 'calls', label: t('hoverBlock.ratioSortCalls') },
      ],
      onUpdateModelValue: (val) => {
        activeSort = val;
        patchBlock(block.id, (prev) => {
          const next = { ...prev };
          if (val === 'tokens') delete next.sortBy;
          else next.sortBy = val;
          return next;
        });
      },
    });
    disposers.push(
      () => sortSeg.destroy(),
      bindHoverSegmentPreview(sortSeg.el, (val) =>
        previewBlockPatch(
          block.id,
          val ? (prev) => ({ ...prev, sortBy: val === 'tokens' ? undefined : val }) : null
        )
      )
    );
    const sortRow = h('div', { className: 'canvas-menu-section-row' }, [
      h('span', { className: 'canvas-menu-section-label', text: t('hoverBlock.ratioSortLabel') }),
      sortSeg.el,
    ]);
    patchAttr(sortRow, 'hidden', !isTopModelsInit);

    const limitSeg = SegmentedControl({
      ariaLabel: t('hoverBlock.ratioLimitLabel'),
      modelValue: String(activeLimit),
      options: [
        { value: '2', label: 'Top 2' },
        { value: '3', label: 'Top 3' },
        { value: '5', label: 'Top 5' },
      ],
      onUpdateModelValue: (val) => {
        const num = Number(val);
        activeLimit = num === 2 || num === 5 ? num : 3;
        patchBlock(block.id, (prev) => {
          const next = { ...prev };
          if (activeLimit === 3) delete next.limit;
          else next.limit = activeLimit;
          return next;
        });
      },
    });
    disposers.push(
      () => limitSeg.destroy(),
      bindHoverSegmentPreview(limitSeg.el, (val) => {
        if (!val) {
          previewBlockPatch(block.id, null);
          return;
        }
        const num = Number(val);
        previewBlockPatch(block.id, (prev) => ({ ...prev, limit: num === 3 ? undefined : num }));
      })
    );
    const limitRow = h('div', { className: 'canvas-menu-section-row' }, [
      h('span', { className: 'canvas-menu-section-label', text: t('hoverBlock.ratioLimitLabel') }),
      limitSeg.el,
    ]);
    patchAttr(limitRow, 'hidden', !isTopModelsInit);

    const ctxLegendRow = hoverBlkBuildToggleRow(
      t('hoverBlock.ratioCtxLegendLabel'),
      activeShowLegend,
      (on) => {
        activeShowLegend = on;
        patchBlock(block.id, (prev) => {
          const next = { ...prev };
          if (on) next.showLegend = true;
          else delete next.showLegend;
          return next;
        });
      },
      disposers,
      'visibility'
    );
    patchAttr(ctxLegendRow, 'hidden', !isCtxInit);

    return h('div', { className: 'canvas-menu-section' }, [
      hoverBlkBuildChipRow(
        t('hoverBlock.ratioSourceLabel'),
        block.source || 'token_session',
        hoverBlkGetRatioSourceOptions(),
        (val) => {
          const showTop = val === 'top_models';
          const showCtx = val === 'context';
          patchAttr(rangeRow, 'hidden', !showTop);
          patchAttr(sortRow, 'hidden', !showTop);
          patchAttr(limitRow, 'hidden', !showTop);
          patchAttr(ctxLegendRow, 'hidden', !showCtx);
          if (showTop) {
            rangeSeg.setProps({ modelValue: activeRange });
            sortSeg.setProps({ modelValue: activeSort });
            limitSeg.setProps({ modelValue: String(activeLimit) });
          }
          patchBlock(block.id, (prev) => ({
            ...prev,
            source: val,
            ...(showTop
              ? {
                  range: activeRange,
                  ...(activeSort !== 'tokens' ? { sortBy: activeSort } : {}),
                  ...(activeLimit !== 3 ? { limit: activeLimit } : {}),
                }
              : {}),
            ...(showCtx && activeShowLegend ? { showLegend: true } : {}),
          }));
          if (showTop) {
            rangeSeg.refs?.refreshGlider?.();
            sortSeg.refs?.refreshGlider?.();
            limitSeg.refs?.refreshGlider?.();
          }
          canvasMenu.refreshLayout?.();
        },
        {
          onHover: (val) =>
            previewBlockPatch(
              block.id,
              val
                ? (prev) => ({
                    ...prev,
                    source: val,
                    ...(val === 'top_models'
                      ? {
                          range: activeRange,
                          ...(activeSort !== 'tokens' ? { sortBy: activeSort } : {}),
                          ...(activeLimit !== 3 ? { limit: activeLimit } : {}),
                        }
                      : {}),
                    ...(val === 'context' && activeShowLegend ? { showLegend: true } : {}),
                  })
                : null
            ),
          disposers,
        }
      ),
      rangeRow,
      sortRow,
      limitRow,
      ctxLegendRow,
    ]);
  }

  function createWidthAwareHoverBlock(blkType) {
    const blk = createDefaultHoverBlock(blkType, hoverBlkNextId(blkType.slice(0, 3)));
    const quotas = getQuotas?.() || null;
    if (blk && blk.type === 'stat_row' && Array.isArray(blk.items)) {
      const colCap = Math.max(
        1,
        Math.min(MAX_HOVER_STAT_ROW_ITEMS, Number(getMaxStatCols?.()) || MAX_HOVER_STAT_ROW_ITEMS)
      );
      if (blk.items.length > colCap) {
        blk.items = blk.items.slice(0, colCap);
      }
    }
    if (blk && blk.type === 'kv_list' && Array.isArray(blk.items)) {
      blk.items = hoverBlkFilterAvailableItems(blk.items, quotas);
    }
    return blk;
  }

  function createAddMenuOptionBtn({ icon, label, desc = '', meta = '', disabled = false, onClick }) {
    const bodyChildren = [h('span', { className: 'select-option-text', text: label })];
    if (desc) {
      bodyChildren.push(h('span', { className: 'hover-add-menu-desc', text: desc }));
    }
    return h(
      'button',
      {
        type: 'button',
        className: `select-option hover-add-menu-item${disabled ? ' is-disabled' : ''}`,
        disabled,
        onClick: (e) => {
          e.stopPropagation();
          if (disabled) return;
          canvasMenu.close?.();
          onClick();
        },
      },
      [
        createSvgIcon(icon, { size: 13, className: 'hover-add-menu-icon' }),
        h('span', { className: 'select-option-body hover-add-menu-body' }, bodyChildren),
        ...(meta
          ? [h('span', { className: 'text-muted select-option-meta is-dim', text: meta })]
          : []),
      ]
    );
  }

  function openAddBlockIntoCardMenu(afterBlockId, anchorEl) {
    const blocks = getBlocks() || [];
    if (blocks.length >= MAX_HOVER_BLOCKS || !anchorEl) return;
    const existingPanels = new Set(blocks.map((b) => b.type));
    const afterIdx = blocks.findIndex((b) => b.id === afterBlockId);
    const cardBounds = afterIdx >= 0 ? getCardBoundsForIndex(blocks, afterIdx) : null;
    const cardHasHeader = cardBounds
      ? cardRangeHasHeader(blocks, cardBounds.start, cardBounds.end)
      : false;
    const preferredOrder = ['stat_row', 'ratio_bar', 'kv_list', 'meta_line', 'hero', 'card_header'];
    const atomicItems = preferredOrder.map((blkType) => {
      const isHeader = blkType === 'card_header';
      const disabled = isHeader && cardHasHeader;
      return createAddMenuOptionBtn({
        icon: HOVER_ATOMIC_ICON_MAP[blkType] || 'layers',
        label: t(`hoverBlock.${blkType}`),
        desc: t(`hoverBlock.desc_${blkType}`),
        meta: disabled ? t('hoverBlock.addedTag') : '',
        disabled,
        onClick: () => {
          const blk = createWidthAwareHoverBlock(blkType);
          if (!blk) return;
          if (isHeader) {
            insertBlockAtCardTop(afterBlockId, blk);
          } else {
            insertBlockAfter(afterBlockId, blk);
          }
        },
      });
    });
    const panelItems = HOVER_PANEL_BLOCK_TYPES.map((panelKey) => {
      const added = existingPanels.has(panelKey);
      return createAddMenuOptionBtn({
        icon: HOVER_PANEL_ICON_MAP[panelKey] || 'layers',
        label: t(`module.${panelKey}`),
        desc: t(`hoverBlock.desc_panel_${panelKey}`),
        meta: added ? t('hoverBlock.addedTag') : '',
        disabled: added,
        onClick: () => insertBlockAfter(afterBlockId, { id: panelKey, type: panelKey }),
      });
    });
    canvasMenu.open({
      anchorEl,
      mode: 'inspect',
      align: 'center',
      wide: true,
      title: t('hoverBlock.addRowMenuTitle'),
      beforeContent: [
        h('div', { className: 'hover-add-menu-group' }, atomicItems),
        h('div', { className: 'hover-add-menu-group is-last' }, [
          h('span', { className: 'canvas-menu-section-label', text: t('hoverBlock.groupPanels') }),
          ...panelItems,
        ]),
      ],
    });
  }

  function openAddBlockMenu(anchorEl) {
    const blocks = getBlocks() || [];
    if (blocks.length >= MAX_HOVER_BLOCKS) return;

    const existingPanels = new Set(blocks.map((b) => b.type));

    const presetGroup = h('div', { className: 'hover-add-menu-group' }, [
      h('span', { className: 'canvas-menu-section-label', text: t('hoverBlock.groupPresets') }),
      ...HOVER_BLOCK_PRESET_KEYS.map((presetKey) =>
        createAddMenuOptionBtn({
          icon: HOVER_PRESET_ICON_MAP[presetKey] || 'layers',
          label: t(`hoverPreset.${presetKey}`),
          desc: t(`hoverPreset.desc_${presetKey}`),
          meta: t('hoverBlock.presetTag'),
          onClick: () => {
            const prefix = hoverBlkNextId(presetKey.slice(0, 3));
            const quotas = getQuotas?.() || null;
            const presetBlocks = createHoverPresetBlocks(presetKey, prefix).map((blk) =>
              blk && blk.type === 'kv_list' && Array.isArray(blk.items)
                ? { ...blk, items: hoverBlkFilterAvailableItems(blk.items, quotas) }
                : blk
            );
            appendBlocks(presetBlocks, { startNewCard: true });
          },
        })
      ),
    ]);

    const panelGroup = h('div', { className: 'hover-add-menu-group' }, [
      h('span', { className: 'canvas-menu-section-label', text: t('hoverBlock.groupPanels') }),
      ...HOVER_PANEL_BLOCK_TYPES.map((panelKey) => {
        const added = existingPanels.has(panelKey);
        return createAddMenuOptionBtn({
          icon: HOVER_PANEL_ICON_MAP[panelKey] || 'layers',
          label: t(`module.${panelKey}`),
          desc: t(`hoverBlock.desc_panel_${panelKey}`),
          meta: added ? t('hoverBlock.addedTag') : '',
          disabled: added,
          onClick: () => appendBlocks([{ id: panelKey, type: panelKey }], { startNewCard: true }),
        });
      }),
    ]);

    const atomicItems = HOVER_ATOMIC_BLOCK_TYPES.map((blkType) =>
      createAddMenuOptionBtn({
        icon: HOVER_ATOMIC_ICON_MAP[blkType] || 'layers',
        label: t(`hoverBlock.${blkType}`),
        desc: t(`hoverBlock.desc_${blkType}`),
        onClick: () => {
          const blk = createWidthAwareHoverBlock(blkType);
          if (blk) appendBlocks([blk], { startNewCard: true });
        },
      })
    );
    const atomicGroup = h('div', { className: 'hover-add-menu-group is-last' }, [
      h('span', { className: 'canvas-menu-section-label', text: t('hoverBlock.groupAtomic') }),
      ...atomicItems,
    ]);

    canvasMenu.open({
      anchorEl,
      mode: 'inspect',
      align: 'center',
      wide: true,
      title: t('hoverBlock.addMenuTitle'),
      beforeContent: [presetGroup, panelGroup, atomicGroup],
    });
  }

  function openBlockPartMenu(blockId, partKey, anchorEl, extra = {}) {
    const blocks = getBlocks() || [];
    const block = blocks.find((b) => b.id === blockId);
    if (!block || !anchorEl) return;

    const disposers = [];

    const cleanupAndResetPreview = () => {
      previewBlockPatch(block.id, null);
      for (const fn of disposers) fn();
    };

    const appendAtomCustomPanels = (atomKey, targetList, { blockType = block.type, defaultQuotaParts = 'pct' } = {}) => {
      if (!atomKey) return;
      const itemCtrlEl = buildHoverAtomItemControls({
        atomKey,
        blockType,
        itemConfig: block.itemConfigs?.[atomKey] || null,
        defaultQuotaParts,
        onChange: (partial) => patchBlockItemConfig(block.id, atomKey, partial),
        onPreview: (partial) => previewBlockItemConfig(block.id, atomKey, partial),
        onResize: () => canvasMenu.refreshLayout?.(),
        disposers,
      });
      if (itemCtrlEl) targetList.push(itemCtrlEl);
      const stageEl = buildStageEditorIfApplicable(atomKey, disposers);
      if (stageEl) targetList.push(stageEl);
    };

    if (partKey === 'header_title') {
      canvasMenu.open({
        anchorEl,
        mode: 'inspect',
        align: 'left',
        wide: true,
        title: t('hoverBlock.card_header'),
        beforeContent: [buildHeaderControls(block, disposers, anchorEl)],
        canRemove: true,
        onRemove: () => removeBlock(block.id),
        onCloseCleanup: cleanupAndResetPreview,
      });
      return;
    }

    if (partKey === 'header_badge') {
      const quotas = getQuotas?.() || null;
      const afterContent = [];
      if (block.badgeMetric) {
        appendAtomCustomPanels(block.badgeMetric, afterContent, {
          blockType: 'card_header',
          defaultQuotaParts: 'pct',
        });
      }
      canvasMenu.open({
        anchorEl,
        mode: 'replace',
        align: 'right',
        wide: true,
        title: t('hoverBlock.headerBadgeLabel'),
        currentValue: block.badgeMetric || HOVER_ATOM_NONE_SENTINEL,
        options: hoverBlkBuildAtomOptions({
          allowNone: true,
          noneLabel: t('hoverBlock.noneOption'),
          quotas,
          selectedKeys: block.badgeMetric ? [block.badgeMetric] : [],
        }),
        afterContent: afterContent.length > 0 ? afterContent : undefined,
        onSelect: (val) => {
          const nextMetric = val === HOVER_ATOM_NONE_SENTINEL ? '' : val;
          patchBlock(block.id, (prev) => {
            const next = { ...prev };
            if (nextMetric) next.badgeMetric = nextMetric;
            else delete next.badgeMetric;
            return next;
          });
        },
        onCloseCleanup: cleanupAndResetPreview,
      });
      return;
    }

    if (partKey === 'hero_add_sparkline') {
      patchBlock(block.id, { accessory: 'sparkline' });
      return;
    }

    if (partKey === 'hero_metric') {
      const heroKey = block.metric || 'tps';
      const effectiveAcc =
        block.accessory === 'sparkline' && !getHoverAtomSparklineKey(heroKey)
          ? 'none'
          : block.accessory || 'none';
      const beforeContent = [
        h('div', { className: 'canvas-menu-section' }, [
          hoverBlkBuildSegRow(
            t('hoverBlock.heroAccessoryLabel'),
            effectiveAcc,
            hoverBlkGetAccessoryOptions(heroKey),
            (val) => {
              patchBlock(block.id, (prev) => ({
                ...prev,
                accessory: val,
                ...(val === 'badge' ? { badgeMetric: prev.badgeMetric || 'cache_hit' } : {}),
              }));
            },
            disposers,
            (val) =>
              previewBlockPatch(
                block.id,
                val
                  ? (prev) => ({
                      ...prev,
                      accessory: val,
                      ...(val === 'badge' ? { badgeMetric: prev.badgeMetric || 'cache_hit' } : {}),
                    })
                  : null
              )
          ),
        ]),
      ];
      const afterContent = [];
      appendAtomCustomPanels(heroKey, afterContent, {
        blockType: 'hero',
        defaultQuotaParts: 'pct',
      });

      const quotas = getQuotas?.() || null;
      canvasMenu.open({
        anchorEl,
        mode: 'replace',
        align: 'left',
        wide: true,
        title: t('hoverBlock.pickHeroMetric'),
        currentValue: heroKey,
        options: hoverBlkBuildAtomOptions({
          quotas,
          selectedKeys: [heroKey],
        }),
        beforeContent,
        afterContent: afterContent.length > 0 ? afterContent : undefined,
        canRemove: true,
        onSelect: (val) => patchBlock(block.id, { metric: val }),
        onRemove: () => removeBlock(block.id),
        onCloseCleanup: cleanupAndResetPreview,
      });
      return;
    }

    if (partKey === 'hero_accessory') {
      const wasBadge = block.accessory === 'badge';
      const heroKey = block.metric || 'tps';
      const badgeKey = block.badgeMetric || 'cache_hit';
      const effectiveAcc =
        block.accessory === 'sparkline' && !getHoverAtomSparklineKey(heroKey)
          ? 'none'
          : block.accessory || 'none';
      const accSec = h('div', { className: 'canvas-menu-section' }, [
        hoverBlkBuildSegRow(
          t('hoverBlock.heroAccessoryLabel'),
          effectiveAcc,
          hoverBlkGetAccessoryOptions(heroKey),
          (val) => {
            patchBlock(block.id, (prev) => ({
              ...prev,
              accessory: val,
              ...(val === 'badge' ? { badgeMetric: prev.badgeMetric || 'cache_hit' } : {}),
            }));
            const nowBadge = val === 'badge';
            if (nowBadge !== wasBadge) {
              canvasMenu.close?.();
              openBlockPartMenu(block.id, 'hero_accessory', anchorEl);
            }
          },
          disposers,
          (val) =>
            previewBlockPatch(
              block.id,
              val
                ? (prev) => ({
                    ...prev,
                    accessory: val,
                    ...(val === 'badge' ? { badgeMetric: prev.badgeMetric || 'cache_hit' } : {}),
                  })
                : null
            )
        ),
      ]);
      const afterContent = [];
      if (wasBadge) {
        appendAtomCustomPanels(badgeKey, afterContent, {
          blockType: 'hero',
          defaultQuotaParts: 'pct',
        });
      }
      const quotas = getQuotas?.() || null;
      canvasMenu.open({
        anchorEl,
        mode: wasBadge ? 'replace' : 'inspect',
        align: 'right',
        wide: true,
        title: t('hoverBlock.heroAccessoryLabel'),
        beforeContent: [accSec],
        afterContent: afterContent.length > 0 ? afterContent : undefined,
        currentValue: wasBadge ? badgeKey : null,
        options: wasBadge
          ? hoverBlkBuildAtomOptions({
              quotas,
              selectedKeys: [badgeKey],
            })
          : [],
        onSelect: wasBadge
          ? (val) => patchBlock(block.id, { accessory: 'badge', badgeMetric: val })
          : undefined,
        onCloseCleanup: cleanupAndResetPreview,
      });
      return;
    }

    if (partKey === 'stat_overflow') {
      const items = Array.isArray(block.items) ? [...block.items] : [];
      const overflowKeys = Array.isArray(extra.overflowItems) ? extra.overflowItems : [];
      if (overflowKeys.length === 0) return;
      const hintEl = h('div', {
        className: 'settings-hint-text hover-overflow-menu-hint',
        text: t('hoverBlock.overflowStatHint'),
      });
      const rows = overflowKeys.map((atomKey) => {
        const idx = items.indexOf(atomKey);
        return h(
          'button',
          {
            type: 'button',
            className: 'select-option hover-add-menu-item',
            onClick: (e) => {
              e.stopPropagation();
              canvasMenu.close?.();
              if (idx >= 0) {
                openBlockPartMenu(block.id, 'stat_item', anchorEl, {
                  itemIndex: idx,
                  atomKey,
                });
              }
            },
          },
          [
            h('span', { className: 'select-option-body' }, [
              h('span', { className: 'select-option-text', text: getHoverAtomLabel(atomKey) }),
            ]),
          ]
        );
      });
      canvasMenu.open({
        anchorEl,
        mode: 'inspect',
        align: 'right',
        wide: true,
        title: t('hoverBlock.overflowStatTitle'),
        beforeContent: [h('div', { className: 'hover-add-menu-group is-last' }, [hintEl, ...rows])],
      });
      return;
    }

    if (partKey === 'stat_item') {
      const items = Array.isArray(block.items) ? [...block.items] : [];
      const targetIdx =
        typeof extra.itemIndex === 'number' && extra.itemIndex >= 0
          ? extra.itemIndex
          : items.indexOf(extra.atomKey);
      if (targetIdx < 0) return;
      const curAtom = items[targetIdx];
      const afterContent = [];
      appendAtomCustomPanels(curAtom, afterContent, {
        blockType: 'stat_row',
        defaultQuotaParts: 'pct',
      });
      const quotas = getQuotas?.() || null;
      canvasMenu.open({
        anchorEl,
        mode: 'replace',
        align: 'left',
        wide: afterContent.length > 0,
        title: t('hoverBlock.pickStatAtom'),
        currentValue: curAtom,
        items,
        options: hoverBlkBuildAtomOptions({ quotas, selectedKeys: items }),
        afterContent: afterContent.length > 0 ? afterContent : null,
        canRemove: items.length > 1,
        minRemoveHint: t('settings.slot.minReached', { min: 1 }),
        onSelect: (nextVal) => {
          const next = applyCanvasSlotSelection(items, targetIdx, nextVal);
          if (next) patchBlock(block.id, { items: next });
        },
        onRemove: () => {
          if (items.length <= 1) return;
          patchBlock(block.id, { items: items.filter((_, i) => i !== targetIdx) });
        },
        onCloseCleanup: cleanupAndResetPreview,
      });
      return;
    }

    if (partKey === 'stat_add') {
      const items = Array.isArray(block.items) ? [...block.items] : [];
      const maxStatCols = Math.max(
        1,
        Math.min(MAX_HOVER_STAT_ROW_ITEMS, Number(getMaxStatCols?.()) || MAX_HOVER_STAT_ROW_ITEMS)
      );
      if (items.length >= maxStatCols) return;
      const quotas = getQuotas?.() || null;
      canvasMenu.open({
        anchorEl,
        mode: 'add',
        align: 'right',
        title: t('hoverBlock.addStatCell'),
        items,
        options: hoverBlkBuildAtomOptions({ quotas }),
        onSelect: (nextVal) => {
          if (items.length >= maxStatCols || items.includes(nextVal)) return;
          patchBlock(block.id, { items: [...items, nextVal] });
        },
      });
      return;
    }

    if (partKey === 'ratio_source') {
      canvasMenu.open({
        anchorEl,
        mode: 'inspect',
        align: 'left',
        wide: true,
        title: t('hoverBlock.ratio_bar'),
        beforeContent: [buildRatioControls(block, disposers)],
        canRemove: true,
        onRemove: () => removeBlock(block.id),
        onCloseCleanup: cleanupAndResetPreview,
      });
      return;
    }

    if (partKey === 'kv_item') {
      const items = Array.isArray(block.items) ? [...block.items] : [];
      const targetIdx =
        typeof extra.itemIndex === 'number' && extra.itemIndex >= 0
          ? extra.itemIndex
          : items.indexOf(extra.atomKey);
      if (targetIdx < 0) return;
      const curAtom = items[targetIdx];
      const afterContent = [];
      appendAtomCustomPanels(curAtom, afterContent, {
        blockType: 'kv_list',
        defaultQuotaParts: block.showResetTime === false ? 'pct' : 'both',
      });
      const quotas = getQuotas?.() || null;
      canvasMenu.open({
        anchorEl,
        mode: 'replace',
        align: 'left',
        wide: afterContent.length > 0,
        title: t('hoverCard.kvSwitchTitle'),
        currentValue: curAtom,
        items,
        options: hoverBlkBuildAtomOptions({ quotas, selectedKeys: items }),
        afterContent: afterContent.length > 0 ? afterContent : null,
        canRemove: items.length > 1,
        minRemoveHint: t('settings.slot.minReached', { min: 1 }),
        onSelect: (nextVal) => {
          const next = applyCanvasSlotSelection(items, targetIdx, nextVal);
          if (next) patchBlock(block.id, { items: next });
        },
        onRemove: () => {
          if (items.length <= 1) return;
          patchBlock(block.id, { items: items.filter((_, i) => i !== targetIdx) });
        },
        onCloseCleanup: cleanupAndResetPreview,
      });
      return;
    }

    if (partKey === 'kv_add') {
      const items = Array.isArray(block.items) ? [...block.items] : [];
      if (items.length >= MAX_HOVER_KV_ITEMS) return;
      const quotas = getQuotas?.() || null;
      canvasMenu.open({
        anchorEl,
        mode: 'add',
        align: 'center',
        title: t('hoverCard.kvAddTitle'),
        items,
        options: hoverBlkBuildAtomOptions({ quotas }),
        onSelect: (nextVal) => {
          if (items.length >= MAX_HOVER_KV_ITEMS || items.includes(nextVal)) return;
          patchBlock(block.id, { items: [...items, nextVal] });
        },
      });
      return;
    }

    if (partKey === 'meta_left' || partKey === 'meta_right') {
      const isLeft = partKey === 'meta_left';
      const curKey = isLeft ? block.left : block.right;
      const afterContent = [];
      appendAtomCustomPanels(curKey, afterContent, {
        blockType: 'meta_line',
        defaultQuotaParts: 'pct',
      });
      const quotas = getQuotas?.() || null;
      canvasMenu.open({
        anchorEl,
        mode: 'replace',
        align: isLeft ? 'left' : 'right',
        wide: afterContent.length > 0,
        title: t(isLeft ? 'hoverBlock.metaLeftLabel' : 'hoverBlock.metaRightLabel'),
        currentValue: curKey,
        options: hoverBlkBuildAtomOptions({
          quotas,
          selectedKeys: curKey ? [curKey] : [],
        }),
        afterContent: afterContent.length > 0 ? afterContent : null,
        onSelect: (val) => patchBlock(block.id, isLeft ? { left: val } : { right: val }),
        onCloseCleanup: cleanupAndResetPreview,
      });
    }
  }

  function openAtomicBlockMenu(blockId, anchorEl) {
    const blocks = getBlocks() || [];
    const idx = findBlockIndex(blockId);
    if (idx < 0 || !anchorEl) return;
    const block = blocks[idx];
    const disposers = [];
    const beforeContent = [];

    if (block.type === 'card_header') {
      beforeContent.push(buildHeaderControls(block, disposers, anchorEl));
    } else if (block.type === 'hero') {
      const effectiveAcc =
        block.accessory === 'sparkline' && !getHoverAtomSparklineKey(block.metric || 'tps')
          ? 'none'
          : block.accessory || 'none';
      const sec = h('div', { className: 'canvas-menu-section' }, [
        hoverBlkBuildSegRow(
          t('hoverBlock.heroAccessoryLabel'),
          effectiveAcc,
          hoverBlkGetAccessoryOptions(block.metric || 'tps'),
          (val) => {
            patchBlock(block.id, (prev) => ({
              ...prev,
              accessory: val,
              ...(val === 'badge' ? { badgeMetric: prev.badgeMetric || 'cache_hit' } : {}),
            }));
          },
          disposers
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'canvas-menu-check-btn',
            onClick: (e) => {
              e.stopPropagation();
              canvasMenu.close?.();
              openBlockPartMenu(block.id, 'hero_metric', anchorEl);
            },
          },
          [
            h('span', { text: t('hoverBlock.pickHeroMetric') }),
            h('span', {
              className: 'canvas-menu-check-state',
              text: getHoverAtomLabel(block.metric || 'tps'),
            }),
          ]
        ),
      ]);
      beforeContent.push(sec);
    } else if (block.type === 'stat_row') {
      beforeContent.push(
        h('div', { className: 'canvas-menu-section' }, [
          hoverBlkBuildToggleRow(
            t('hoverBlock.dividerTopLabel'),
            block.dividerTop === true,
            (on) => patchBlock(block.id, { dividerTop: on }),
            disposers
          ),
        ])
      );
    } else if (block.type === 'ratio_bar') {
      beforeContent.push(buildRatioControls(block, disposers));
    } else if (block.type === 'kv_list') {
      beforeContent.push(
        h('div', { className: 'canvas-menu-section' }, [
          hoverBlkBuildToggleRow(
            t('settings.str.quotaResetTime'),
            block.showResetTime !== false,
            (on) => patchBlock(block.id, { showResetTime: on }),
            disposers
          ),
        ])
      );
    } else if (block.type === 'meta_line') {
      beforeContent.push(
        h('div', { className: 'canvas-menu-section' }, [
          hoverBlkBuildToggleRow(
            t('hoverBlock.dividerTopLabel'),
            block.dividerTop === true,
            (on) => patchBlock(block.id, { dividerTop: on }),
            disposers
          ),
        ])
      );
    }

    // Ordering & card-split actions (card_header stays pinned to the top of its card)
    const { start: cardStart, end: cardEnd } = getCardBoundsForIndex(blocks, idx);
    const prevIsBlock = idx > 0 && blocks[idx - 1].type !== 'card_break';
    const nextIsBlock = idx < blocks.length - 1 && blocks[idx + 1].type !== 'card_break';
    let canMoveUp = false;
    let canMoveDown = false;
    if (block.type === 'card_header') {
      if (cardStart >= 2) {
        const prevBounds = getCardBoundsForIndex(blocks, cardStart - 2);
        canMoveUp = !cardRangeHasHeader(blocks, prevBounds.start, prevBounds.end);
      }
      if (cardEnd + 2 < blocks.length) {
        const nextBounds = getCardBoundsForIndex(blocks, cardEnd + 2);
        canMoveDown = !cardRangeHasHeader(blocks, nextBounds.start, nextBounds.end);
      }
    } else {
      canMoveUp = idx > 0 && !(blocks[idx - 1]?.type === 'card_header' && idx - 1 === 0);
      canMoveDown = idx < blocks.length - 1;
    }
    const canSplitAbove =
      prevIsBlock && blocks[idx - 1]?.type !== 'card_header' && blocks.length < MAX_HOVER_BLOCKS;
    const canSplitBelow =
      nextIsBlock && block.type !== 'card_header' && blocks.length < MAX_HOVER_BLOCKS;
    const actionChips = [];
    if (canMoveUp) {
      actionChips.push(
        h(
          'button',
          {
            type: 'button',
            className: 'canvas-menu-choice-chip',
            onClick: (e) => {
              e.stopPropagation();
              canvasMenu.close?.();
              moveBlock(block.id, -1);
            },
          },
          [createSvgIcon('arrow-up', { size: 11 }), h('span', { text: t('hoverBlock.moveUp') })]
        )
      );
    }
    if (canMoveDown) {
      actionChips.push(
        h(
          'button',
          {
            type: 'button',
            className: 'canvas-menu-choice-chip',
            onClick: (e) => {
              e.stopPropagation();
              canvasMenu.close?.();
              moveBlock(block.id, 1);
            },
          },
          [createSvgIcon('arrow-down', { size: 11 }), h('span', { text: t('hoverBlock.moveDown') })]
        )
      );
    }
    if (canSplitAbove) {
      actionChips.push(
        h(
          'button',
          {
            type: 'button',
            className: 'canvas-menu-choice-chip',
            onClick: (e) => {
              e.stopPropagation();
              canvasMenu.close?.();
              insertCardBreakAround(block.id, 'before');
            },
          },
          [h('span', { text: t('hoverBlock.splitAbove') })]
        )
      );
    }
    if (canSplitBelow) {
      actionChips.push(
        h(
          'button',
          {
            type: 'button',
            className: 'canvas-menu-choice-chip',
            onClick: (e) => {
              e.stopPropagation();
              canvasMenu.close?.();
              insertCardBreakAround(block.id, 'after');
            },
          },
          [h('span', { text: t('hoverBlock.splitBelow') })]
        )
      );
    }
    if (actionChips.length > 0) {
      beforeContent.push(
        h('div', { className: 'canvas-menu-section is-last' }, [
          h('div', { className: 'canvas-menu-chip-row' }, actionChips),
        ])
      );
    }

    canvasMenu.open({
      anchorEl,
      mode: 'inspect',
      align: 'right',
      wide: true,
      title: t(`hoverBlock.${block.type}`),
      beforeContent,
      canRemove: true,
      onRemove: () => removeBlock(block.id),
      onCloseCleanup: () => {
        previewBlockPatch(block.id, null);
        for (const fn of disposers) fn();
      },
    });
  }

  return {
    openAddBlockMenu,
    openAddBlockIntoCardMenu,
    openBlockPartMenu,
    openAtomicBlockMenu,
    removeBlock,
    patchBlock,
  };
}
