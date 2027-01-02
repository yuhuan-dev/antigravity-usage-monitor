import assert from 'node:assert/strict';
import test from 'node:test';

import { createModelFitChart } from '../src/components/charts/ModelFitChart.js';
import { createSessionLineChart } from '../src/components/charts/SessionLineChart.js';
import { createMockDom } from './mock-dom.mjs';

const steps = [20, 65, 40].map((tokPerSec, idx) => ({
  stepIndex: idx + 1,
  modelLabel: 'Gemini 3 Pro',
  tokPerSec,
  anomaly: { count: 1, primaryKind: 'timeout', severity: 'warn' },
}));
const params = { steps, metric: 'tps' };

for (const [createChart, defaultHeight, topY, bottomPad, lineSelector, pointSelector] of [
  [createSessionLineChart, 136, 22, 10, '.trend-grid line', '.sstep-anomaly-dot'],
  [createModelFitChart, 136, 16, 20, '.sstep-axis-spine', '.sstep-scatter-dot'],
]) {
  test(`${createChart.name} scales to SVG height, ignores hidden 0-height ticks, and restores default 136`, (context) => {
    const previousDocument = globalThis.document;
    const previousObserver = globalThis.ResizeObserver;
    const observed = new Set();
    let notifyResize;
    globalThis.document = createMockDom().document;
    globalThis.ResizeObserver = class {
      constructor(callback) { notifyResize = callback; }
      observe(target) { observed.add(target); }
      disconnect() { observed.clear(); }
    };
    context.after(() => {
      globalThis.document = previousDocument;
      globalThis.ResizeObserver = previousObserver;
    });

    const chart = createChart();
    context.after(() => chart.destroy());
    const svg = chart.el.querySelector('svg');
    const plotStage = chart.el.querySelector('.sstep-plot-stage');
    plotStage.clientWidth = 480;
    svg.setRect({ height: 0 });

    const assertLayout = (height) => {
      const bottomY = height - bottomPad;
      assert.equal(svg.getAttribute('viewBox'), `0 0 480 ${height}`);
      const baseline = svg.querySelectorAll(lineSelector).at(-1);
      assert.equal(baseline.getAttribute('y1'), String(bottomY));
      assert.equal(baseline.getAttribute('y2'), String(bottomY));
      assert.equal(svg.querySelector('.trend-hover-line').getAttribute('y2'), String(bottomY));
      const pointYs = svg.querySelectorAll(pointSelector).map((point) => Number(point.getAttribute('cy')));
      assert.equal(pointYs.length, steps.length);
      assert.ok(pointYs.every((pointY) => pointY >= topY && pointY <= bottomY));
      return pointYs;
    };

    chart.update(params);
    const defaultYs = assertLayout(defaultHeight);
    assert.ok(observed.has(plotStage) && observed.has(svg));

    // Stretch tall when container grows
    svg.clientHeight = 260;
    notifyResize([{ target: svg }]);
    const tallYs = assertLayout(260);
    assert.notDeepEqual(tallYs, defaultYs);

    // Hidden pane reports 0px height: must NOT churn or collapse back to defaultHeight
    svg.clientHeight = 0;
    svg.setRect({ height: 0 });
    notifyResize([{ target: svg }]);
    assert.deepEqual(assertLayout(260), tallYs);
    chart.update(params);
    assert.deepEqual(assertLayout(260), tallYs);

    // Visible fractional height updates cleanly
    svg.setRect({ height: 219.6 });
    chart.update(params);
    assert.notDeepEqual(assertLayout(220), tallYs);

    // Shrinking below defaultHeight (but still > 0) restores defaultHeight (136)
    svg.setRect({ height: defaultHeight - 1 });
    chart.update(params);
    assert.deepEqual(assertLayout(defaultHeight), defaultYs);
  });
}
