/**
 * @fileoverview 10-channel segmented context window progress bar updated via
 * CSS custom variables against the current model's automatic compaction baseline,
 * dynamically ordered from largest to smallest segment.
 */

import { defineComponent } from '../../core/component.js';
import {
  applyContextChannelColorVar,
  h,
  patchAttr,
  patchClasses,
  patchStyleVar,
} from '../../core/domPatch.js';
import { t } from '../../i18n/index.js';

const SEGMENT_DEFS = [
  { key: 'assistant', labelKey: 'ctx.ch.assistant', cls: 'seg-assistant', getVal: (c) => Number(c.assistantTokens || 0) },
  { key: 'toolResults', labelKey: 'ctx.ch.toolResults', cls: 'seg-tool-results', getVal: (c) => Number(c.toolResultsTokens || 0) },
  {
    key: 'userInput',
    labelKey: 'ctx.ch.userInput',
    cls: 'seg-user-input',
    getVal: (c) => Number(c.userInputTokens ?? c.messagesTokens ?? 0),
  },
  { key: 'subagent', labelKey: 'ctx.ch.subagent', cls: 'seg-subagent-msg', getVal: (c) => Number(c.subagentTokens || 0) },
  { key: 'checkpoint', labelKey: 'ctx.ch.checkpoint', cls: 'seg-checkpoint', getVal: (c) => Number(c.checkpointTokens || 0) },
  { key: 'systemPrompt', labelKey: 'ctx.ch.systemPrompt', cls: 'seg-system-prompt', getVal: (c) => Number(c.systemPromptTokens || 0) },
  { key: 'systemTools', labelKey: 'ctx.ch.systemTools', cls: 'seg-system-tools', getVal: (c) => Number(c.systemToolsTokens || 0) },
  { key: 'mcpTools', labelKey: 'ctx.ch.mcpTools', cls: 'seg-mcp-tools', getVal: (c) => Number(c.mcpToolsTokens || 0) },
  { key: 'skills', labelKey: 'ctx.ch.skills', cls: 'seg-skills', getVal: (c) => Number(c.skillsTokens || 0) },
  { key: 'userRules', labelKey: 'ctx.ch.userRules', cls: 'seg-user-rules', getVal: (c) => Number(c.userRulesTokens || 0) },
];

export const ContextSegmentMeter = defineComponent({
  name: 'ContextSegmentMeter',
  setup({ getProps }) {
    const slotMeta = new Array(SEGMENT_DEFS.length).fill(null);

    // 固定 10 个位置槽位节点，不通过 appendChild 移动 DOM，防止浏览器中断 CSS transition 动画
    const slotEls = SEGMENT_DEFS.map((def, idx) => {
      const el = h('div', { className: `progress-seg ${def.cls}` });
      el.addEventListener?.('mouseenter', (ev) => {
        const meta = slotMeta[idx];
        const cb = getProps()?.onSegmentEnter;
        if (meta?.isActive && typeof cb === 'function') {
          cb(meta, el, ev);
        }
      });
      el.addEventListener?.('mousemove', (ev) => {
        const meta = slotMeta[idx];
        const cb = getProps()?.onSegmentMove;
        if (meta?.isActive && typeof cb === 'function') {
          cb(meta, el, ev);
        }
      });
      el.addEventListener?.('mouseleave', () => {
        const cb = getProps()?.onSegmentLeave;
        if (typeof cb === 'function') {
          cb(el);
        }
      });
      return el;
    });

    const overEl = h('div', { className: 'ctx-meter-over', hidden: true, 'aria-hidden': 'true' });
    const limitEl = h('div', { className: 'ctx-meter-limit', hidden: true, 'aria-hidden': 'true' });
    const trackEl = h(
      'div',
      {
        className: 'progress-track ctx-segment-meter',
        role: 'progressbar',
        'aria-valuemin': '0',
        'aria-valuemax': '100',
      },
      [...slotEls, overEl, limitEl]
    );

    let lastOrderSig = '';

    function syncMeter() {
      const props = getProps();
      const ctx = props.context || {};
      const channelColors = props.channelColors || {};
      const limit = Math.max(1, Number(ctx.compactionLimitTokens || ctx.limitTokens || 256000));
      const totalTokens = Number(ctx.totalTokens || 0);
      const rawPct = limit > 0 ? +((totalTokens / limit) * 100).toFixed(1) : 0;
      const isOver = totalTokens > limit && rawPct > 100;
      const limitPos = isOver ? (limit / totalTokens) * 100 : 0;

      const scored = SEGMENT_DEFS.map((def, defaultOrder) => {
        const val = def.getVal(ctx);
        const pct = isOver ? (val / limit) * 100 : Math.min(100, (val / limit) * 100);
        return { def, defaultOrder, val, pct };
      });
      const sumVals = isOver ? scored.reduce((sum, item) => sum + item.val, 0) : 0;
      const isOverNoChannels = isOver && sumVals === 0;

      scored.sort((a, b) => b.val - a.val || a.defaultOrder - b.defaultOrder);
      // 仅关注非零通道的相对顺序变化，决定是否启用 0.05s 先变色再伸缩的衔接延迟
      const activeOrderSig = scored
        .filter((x) => x.val > 0)
        .map((x) => x.def.key)
        .join(',');
      const orderChanged = Boolean(lastOrderSig && activeOrderSig && activeOrderSig !== lastOrderSig);
      if (activeOrderSig) {
        lastOrderSig = activeOrderSig;
      }

      patchClasses(trackEl, {
        'is-reordering': orderChanged,
        'is-over': isOver,
        'is-over-no-channels': isOverNoChannels,
      });
      patchStyleVar(trackEl, '--ctx-limit-pos', isOver ? `${limitPos.toFixed(2)}%` : '');
      patchAttr(overEl, 'hidden', !isOver);
      patchAttr(limitEl, 'hidden', !isOver);

      let seenActive = false;
      for (let i = 0; i < slotEls.length; i++) {
        const slotEl = slotEls[i];
        const item = scored[i];
        const isActive = item.val > 0 && item.pct > 0;
        const hasSep = isActive && seenActive;
        if (isActive) seenActive = true;
        const cls = `progress-seg ${item.def.cls}${isActive ? ' is-active' : ''}${hasSep ? ' has-sep' : ''}`;
        patchAttr(slotEl, 'class', cls);
        patchAttr(slotEl, 'data-seg-key', item.def.key);
        patchAttr(slotEl, 'title', null);
        // 超限时轨道用右内边距把内容区收到上限线以内（见 CSS .is-over），段宽按内容区百分比分配；
        // 当 sumVals === 0（仅上报总上下文未拆通道）时安全归零，避免 NaN% 与无序占位。
        const segWidth = isOver ? (sumVals > 0 ? (item.val / sumVals) * 100 : 0) : item.pct;
        patchStyleVar(slotEl, '--seg-w', isActive ? `${segWidth.toFixed(2)}%` : '0%');
        applyContextChannelColorVar(slotEl, channelColors[item.def.key] || '');
        slotMeta[i] = {
          key: item.def.key,
          labelKey: item.def.labelKey,
          cls: item.def.cls,
          val: item.val,
          pct: item.pct,
          isActive,
        };
      }

      patchAttr(trackEl, 'aria-valuenow', isOver ? 100 : Math.round(ctx.compactionUsedPct ?? ctx.usedPct ?? 0));
      patchAttr(
        trackEl,
        'aria-valuetext',
        isOver
          ? t('ctx.overAria', {
              pct: `${rawPct}%`,
              over: `${(rawPct - 100).toFixed(1)}%`,
            })
          : null
      );
    }

    syncMeter();

    return {
      el: trackEl,
      refs: { segments: slotEls },
      onPropsChange: syncMeter,
    };
  },
});
