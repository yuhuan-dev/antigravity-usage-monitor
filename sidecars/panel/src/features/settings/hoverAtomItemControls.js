/**
 * @fileoverview Contextual per-atom fine-grained format controls & hover-preview
 * helpers (`hoverAtomItemControls.js`) for the Composable Hover Block Editor.
 * Keeps every popover clean and restrained by mounting only the options relevant
 * to the clicked atom type (quota parts/mode/reset, context format, compact unit,
 * secondary currency, custom short label, and stat_row label visibility).
 */

import { h, patchAttr } from '../../core/domPatch.js';
import { t } from '../../i18n/index.js';
import { getHoverAtomLabel } from '../../registries/hoverAtomRegistry.js';
import { SegmentedControl } from '../../components/ui/SegmentedControl.js';
import { ToggleSwitch } from '../../components/ui/ToggleSwitch.js';

const UNIT_CUSTOMIZABLE_ATOMS = new Set([
  'tps',
  'response_tps',
  'stream_tps',
  'avg_tps',
  'peak_tps',
  'session_tokens',
  'step_tokens',
  'cache_read_tokens',
  'uncached_input_tokens',
  'output_tokens',
  'thinking_tokens',
  'today_tokens',
  'week_tokens',
  'month_tokens',
  'cycle_tokens',
  'turn_count',
  'step_count',
  'latest_duration_output',
]);

const COST_CUSTOMIZABLE_ATOMS = new Set([
  'session_cost',
  'step_cost',
  'today_cost',
  'week_cost',
  'month_cost',
  'cycle_cost',
]);

export function bindHoverSegmentPreview(segEl, onHoverVal) {
  if (!segEl?.addEventListener || typeof onHoverVal !== 'function') return () => {};
  const onOver = (e) => {
    const btn = e?.target?.closest?.('.seg-btn');
    if (btn && segEl.contains(btn)) {
      const val = btn.getAttribute('data-seg-value');
      if (val !== null && val !== undefined && val !== '') onHoverVal(val);
    }
  };
  const onLeave = () => onHoverVal(null);
  segEl.addEventListener('mouseover', onOver);
  segEl.addEventListener('mouseleave', onLeave);
  return () => {
    segEl.removeEventListener('mouseover', onOver);
    segEl.removeEventListener('mouseleave', onLeave);
  };
}

export function bindHoverChipPreview(rowEl, onHoverVal) {
  if (!rowEl?.addEventListener || typeof onHoverVal !== 'function') return () => {};
  const onOver = (e) => {
    const btn = e?.target?.closest?.('.canvas-menu-choice-chip');
    if (btn && rowEl.contains(btn)) {
      const val = btn.getAttribute('data-choice-val');
      if (val !== null && val !== undefined && val !== '') onHoverVal(val);
    }
  };
  const onLeave = () => onHoverVal(null);
  rowEl.addEventListener('mouseover', onOver);
  rowEl.addEventListener('mouseleave', onLeave);
  return () => {
    rowEl.removeEventListener('mouseover', onOver);
    rowEl.removeEventListener('mouseleave', onLeave);
  };
}

function buildItemSegRow({ labelText, modelValue, options, onChange, onHover, disposers }) {
  const seg = SegmentedControl({
    ariaLabel: labelText,
    modelValue,
    options,
    onUpdateModelValue: (val) => onChange(val),
  });
  disposers.push(
    () => seg.destroy(),
    bindHoverSegmentPreview(seg.el, (val) => onHover?.(val))
  );
  return {
    seg,
    rowEl: h('div', { className: 'canvas-menu-section-row' }, [
      h('span', { className: 'canvas-menu-section-label', text: labelText }),
      seg.el,
    ]),
  };
}

function buildItemToggleRow({ labelText, isOn, preset = 'visibility', onToggle, disposers }) {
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

export function buildHoverAtomItemControls({
  atomKey,
  blockType,
  itemConfig = null,
  defaultQuotaParts = 'pct',
  onChange,
  onPreview = null,
  onResize = null,
  disposers = [],
}) {
  const key = String(atomKey || '').trim();
  if (!key) return null;
  let draftCfg = itemConfig && typeof itemConfig === 'object' ? { ...itemConfig } : {};
  const rows = [];

  const applyDraftChange = (partial) => {
    draftCfg = { ...draftCfg, ...partial };
    onPreview?.(null);
    onChange?.(partial);
  };

  const applyDraftPreview = (partial) => {
    if (typeof onPreview !== 'function') return;
    onPreview(partial);
  };

  // 1. Quota atoms: display parts (pct / both / reset), display mode (global / used / remaining), reset format
  if (key.startsWith('quota_')) {
    const curParts = draftCfg.quotaParts || defaultQuotaParts || 'pct';
    const curMode = draftCfg.quotaMode || 'default';
    const curResetFmt = draftCfg.resetFormat || 'default';

    const modeRow = buildItemSegRow({
      labelText: t('hoverBlock.itemQuotaMode'),
      modelValue: curMode,
      options: [
        { value: 'default', label: t('hoverBlock.itemFollowGlobal') },
        { value: 'used', label: t('hoverBlock.itemQuotaUsed') },
        { value: 'remaining', label: t('hoverBlock.itemQuotaRemaining') },
      ],
      onChange: (val) => applyDraftChange({ quotaMode: val === 'default' ? undefined : val }),
      onHover: (val) =>
        applyDraftPreview(val ? { quotaMode: val === 'default' ? undefined : val } : null),
      disposers,
    });

    const resetFmtRow = buildItemSegRow({
      labelText: t('hoverBlock.itemResetFormat'),
      modelValue: curResetFmt,
      options: [
        { value: 'default', label: t('hoverBlock.itemFollowGlobal') },
        { value: 'relative', label: t('hoverBlock.itemResetRelative') },
        { value: 'exact', label: t('hoverBlock.itemResetExact') },
      ],
      onChange: (val) => applyDraftChange({ resetFormat: val === 'default' ? undefined : val }),
      onHover: (val) =>
        applyDraftPreview(val ? { resetFormat: val === 'default' ? undefined : val } : null),
      disposers,
    });

    patchAttr(modeRow.rowEl, 'hidden', curParts === 'reset');
    patchAttr(resetFmtRow.rowEl, 'hidden', curParts === 'pct');

    const partsRow = buildItemSegRow({
      labelText: t('hoverBlock.itemQuotaParts'),
      modelValue: curParts,
      options: [
        { value: 'pct', label: t('hoverBlock.itemQuotaPartsPct') },
        { value: 'both', label: t('hoverBlock.itemQuotaPartsBoth') },
        { value: 'reset', label: t('hoverBlock.itemQuotaPartsReset') },
      ],
      onChange: (val) => {
        patchAttr(modeRow.rowEl, 'hidden', val === 'reset');
        patchAttr(resetFmtRow.rowEl, 'hidden', val === 'pct');
        applyDraftChange({ quotaParts: val === defaultQuotaParts ? undefined : val });
        if (val !== 'reset') modeRow.seg.refs?.refreshGlider?.();
        if (val !== 'pct') resetFmtRow.seg.refs?.refreshGlider?.();
        onResize?.();
      },
      onHover: (val) =>
        applyDraftPreview(
          val ? { quotaParts: val === defaultQuotaParts ? undefined : val } : null
        ),
      disposers,
    });

    rows.push(partsRow.rowEl, modeRow.rowEl, resetFmtRow.rowEl);
  }

  // 2. Context exact: full / compact / used_only / pct
  if (key === 'context_exact') {
    const ctxRow = buildItemSegRow({
      labelText: t('hoverBlock.itemContextFormat'),
      modelValue: draftCfg.contextFormat || 'full',
      options: [
        { value: 'full', label: t('hoverBlock.itemCtxFull') },
        { value: 'compact', label: t('hoverBlock.itemCtxCompact') },
        { value: 'used_only', label: t('hoverBlock.itemCtxUsedOnly') },
        { value: 'pct', label: t('hoverBlock.itemCtxPct') },
      ],
      onChange: (val) => applyDraftChange({ contextFormat: val === 'full' ? undefined : val }),
      onHover: (val) =>
        applyDraftPreview(val ? { contextFormat: val === 'full' ? undefined : val } : null),
      disposers,
    });
    rows.push(ctxRow.rowEl);
  }

  // 3. Speed / Token / Turn / Step atoms: unit density (full / compact)
  if (UNIT_CUSTOMIZABLE_ATOMS.has(key)) {
    const unitRow = buildItemSegRow({
      labelText: t('settings.str.cardUnitModeLabel'),
      modelValue: draftCfg.unitMode === 'compact' ? 'compact' : 'full',
      options: [
        { value: 'full', label: t('settings.str.densityFull') },
        { value: 'compact', label: t('settings.str.densityCompact') },
      ],
      onChange: (val) => applyDraftChange({ unitMode: val === 'compact' ? 'compact' : undefined }),
      onHover: (val) =>
        applyDraftPreview(val ? { unitMode: val === 'compact' ? 'compact' : undefined } : null),
      disposers,
    });
    rows.push(unitRow.rowEl);
  }

  // 4. Cost atoms: inline secondary currency toggle
  if (COST_CUSTOMIZABLE_ATOMS.has(key)) {
    rows.push(
      buildItemToggleRow({
        labelText: t('hoverBlock.itemSecondaryCurrency'),
        isOn: draftCfg.showSecondaryCurrency === true,
        preset: 'visibility',
        onToggle: (on) => applyDraftChange({ showSecondaryCurrency: on ? true : undefined }),
        disposers,
      })
    );
  }

  // 5. Custom short label + optional hideLabel (stat_row / kv_list only)
  if (blockType === 'stat_row' || blockType === 'kv_list') {
    const labelInput = h('input', {
      type: 'text',
      className: 'settings-text-input hover-block-title-input',
      maxlength: '16',
      spellcheck: 'false',
      autocomplete: 'off',
      value: draftCfg.label || '',
      placeholder: getHoverAtomLabel(key),
      onInput: (e) => {
        const val = String(e?.target?.value ?? '').trim().slice(0, 16);
        applyDraftChange({ label: val || undefined });
      },
    });
    const labelGroupEl = h('div', { className: 'canvas-menu-choice-group' }, [
      h('span', {
        className: 'canvas-menu-section-label',
        text: t('hoverBlock.itemCustomLabel'),
      }),
      labelInput,
    ]);

    if (blockType === 'stat_row') {
      patchAttr(labelGroupEl, 'hidden', draftCfg.hideLabel === true);
      rows.push(
        buildItemToggleRow({
          labelText: t('hoverBlock.itemHideLabel'),
          isOn: draftCfg.hideLabel === true,
          preset: 'enable',
          onToggle: (on) => {
            patchAttr(labelGroupEl, 'hidden', on);
            applyDraftChange({ hideLabel: on ? true : undefined });
            onResize?.();
          },
          disposers,
        })
      );
    }
    rows.push(labelGroupEl);
  }

  if (rows.length === 0) return null;
  return h('div', { className: 'canvas-menu-section' }, rows);
}
