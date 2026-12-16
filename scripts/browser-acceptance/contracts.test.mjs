import assert from "node:assert/strict";
import { test } from "node:test";
import {
  comparisonOracle,
  withinViewport,
  zeroMissingOracle,
} from "./contracts.mjs";

const expectCriterion = (fn, criterion) => {
  assert.match(criterion, /^[a-z]+(?:-[a-z0-9]+)+$/);
  assert.throws(fn, { name: "Error", message: criterion });
};

const comparisonEnvelope = () => ({
  template_id: "comparison",
  data: {
    metrics: [
      ["steps/day", 30800 / 3, 60154 / 7, 3, 7],
      ["bpm", 48.5, 51, 2, 3],
      ["ms", 38.9, 48.65, 1, 2],
    ].map(([unit, this_value, last_value, this_observed_days, last_observed_days]) => ({
      unit,
      this_value,
      last_value,
      delta: this_value - last_value,
      this_observed_days,
      last_observed_days,
      this_requested_days: 3,
      last_requested_days: 7,
      direction_tone: "neutral",
    })),
  },
});

const zeroEnvelope = ({ includeBpmMsObserved = true } = {}) => ({
  template_id: "comparison",
  data: {
    metrics: [
      {
        unit: "steps/day",
        this_value: 0,
        last_value: null,
        this_observed_days: 1,
        last_observed_days: 0,
      },
      {
        unit: "bpm",
        this_value: null,
        last_value: 42,
        ...(includeBpmMsObserved ? { this_observed_days: 0, last_observed_days: 1 } : {}),
      },
      {
        unit: "ms",
        this_value: 30,
        last_value: null,
        ...(includeBpmMsObserved ? { this_observed_days: 1, last_observed_days: 0 } : {}),
      },
    ].map((row) => ({
      ...row,
      delta: null,
      this_requested_days: 1,
      last_requested_days: 1,
    })),
  },
});

test("comparisonOracle enforces seeded metrics, true deltas, coverage and neutral tone", () => {
  comparisonOracle(comparisonEnvelope());
  const mutations = [
    ["comparison-template", (e) => { e.template_id = "period_summary"; }],
    ["comparison-metric-count", (e) => { e.data.metrics.pop(); }],
    ["comparison-metric-count", (e) => { e.data.metrics.push(structuredClone(e.data.metrics[1])); }],
    ["comparison-unit", (e) => { e.data.metrics[2] = structuredClone(e.data.metrics[1]); }],
    ["comparison-unit", (e) => { e.data.metrics[2] = null; }],
    ["comparison-current-value", (e) => { e.data.metrics[0].this_value = 10266.67; }],
    ["comparison-previous-value", (e) => { e.data.metrics[1].last_value = 51.1; }],
    ["comparison-delta", (e) => { e.data.metrics[0].delta = 1673.24; }],
    ["comparison-observed-days", (e) => { e.data.metrics[1].this_observed_days = 3; }],
    ["comparison-unequal-periods", (e) => { e.data.metrics[2].last_requested_days = 3; }],
    ["comparison-measured-only", (e) => { e.data.metrics[0].direction_tone = "positive"; }],
  ];
  for (const [criterion, mutate] of mutations) {
    const candidate = comparisonEnvelope();
    mutate(candidate);
    expectCriterion(() => comparisonOracle(candidate), criterion);
  }
  expectCriterion(() => comparisonOracle(null), "comparison-template");
});

test("zeroMissingOracle enforces unique units, strict zero/null sides, finite values and coverage", () => {
  zeroMissingOracle(zeroEnvelope({ includeBpmMsObserved: true }));
  zeroMissingOracle(zeroEnvelope({ includeBpmMsObserved: false }));
  const mutations = [
    ["zero-template", (e) => { e.template_id = "fallback"; }],
    ["zero-metric-count", (e) => { e.data.metrics.pop(); }],
    ["zero-metric-count", (e) => { e.data.metrics.push(structuredClone(e.data.metrics[1])); }],
    ["zero-unit", (e) => { e.data.metrics[2] = structuredClone(e.data.metrics[1]); }],
    ["zero-unit", (e) => { e.data.metrics[2].unit = "toString"; }],
    ["zero-unit", (e) => { e.data.metrics[2] = null; }],
    ["zero-is-not-missing", (e) => { e.data.metrics[0].this_value = null; }],
    ["zero-is-not-missing", (e) => { e.data.metrics[0].last_value = 0; }],
    ["zero-is-not-missing", (e) => { e.data.metrics[0].last_value = undefined; }],
    ["zero-observed-coverage", (e) => { e.data.metrics[0].this_observed_days = 0; }],
    ["zero-observed-coverage", (e) => { e.data.metrics[1].this_observed_days = 1; }],
    ["zero-observed-coverage", (e) => { e.data.metrics[1].last_observed_days = undefined; }],
    ["zero-observed-coverage", (e) => { e.data.metrics[2].last_observed_days = 1; }],
    ["missing-is-not-zero", (e) => { e.data.metrics[1].this_value = 0; }],
    ["missing-is-not-zero", (e) => { e.data.metrics[1].this_value = undefined; }],
    ["missing-is-not-zero", (e) => { e.data.metrics[2].last_value = 0; }],
    ["missing-is-not-zero", (e) => { e.data.metrics[2].last_value = Number.NaN; }],
    ["present-metric-values", (e) => { e.data.metrics[1].last_value = "42"; }],
    ["present-metric-values", (e) => { e.data.metrics[1].last_value = true; }],
    ["present-metric-values", (e) => { e.data.metrics[1].last_value = Number.POSITIVE_INFINITY; }],
    ["present-metric-values", (e) => { e.data.metrics[2].this_value = 0; }],
    ["present-metric-values", (e) => { e.data.metrics[2].this_value = -5; }],
    ["present-metric-values", (e) => { e.data.metrics[2].this_value = Number.NaN; }],
    ["missing-delta", (e) => { e.data.metrics[0].delta = 0; }],
    ["missing-delta", (e) => { e.data.metrics[1].delta = Number.NaN; }],
    ["zero-requested-days", (e) => { e.data.metrics[2].this_requested_days = 2; }],
  ];
  for (const [criterion, mutate] of mutations) {
    const candidate = zeroEnvelope();
    mutate(candidate);
    expectCriterion(() => zeroMissingOracle(candidate), criterion);
  }
  expectCriterion(() => zeroMissingOracle(null), "zero-template");
});

test("withinViewport enforces exact viewport width and non-overflowing finite scrollWidth", () => {
  withinViewport({ width: 390, scrollWidth: 390 }, 390);
  withinViewport({ width: 390, scrollWidth: 389 }, 390);
  expectCriterion(() => withinViewport({ width: 389, scrollWidth: 389 }, 390), "viewport-width");
  expectCriterion(() => withinViewport(null, 390), "viewport-width");
  for (const scrollWidth of [391, "390", null, Number.NaN, Number.POSITIVE_INFINITY, -1]) {
    expectCriterion(
      () => withinViewport({ width: 390, scrollWidth }, 390),
      "document-horizontal-overflow",
    );
  }
});
