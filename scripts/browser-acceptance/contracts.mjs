// Failures expose a criterion name, never response bodies, questions or records.
export function requireCriterion(value, criterion) {
  if (!value) throw new Error(criterion);
}

export function equal(actual, expected, criterion) {
  requireCriterion(
    JSON.stringify(actual) === JSON.stringify(expected),
    criterion,
  );
}

export function near(actual, expected, criterion) {
  requireCriterion(
    typeof actual === "number" && Math.abs(actual - expected) < 1e-7,
    criterion,
  );
}

const isPositiveFinite = (value) =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

export function comparisonOracle(envelope) {
  equal(envelope?.template_id, "comparison", "comparison-template");
  const expectations = {
    "steps/day": [30800 / 3, 60154 / 7, 3, 7],
    bpm: [48.5, 51, 2, 3],
    ms: [38.9, 48.65, 1, 2],
  };
  const metrics = envelope?.data?.metrics;
  requireCriterion(
    Array.isArray(metrics) && metrics.length === 3,
    "comparison-metric-count",
  );
  for (const [
    unit,
    [current, previous, observed, priorObserved],
  ] of Object.entries(expectations)) {
    const row = metrics.find(
      (metric) => metric && typeof metric === "object" && metric.unit === unit,
    );
    requireCriterion(row, "comparison-unit");
    near(row.this_value, current, "comparison-current-value");
    near(row.last_value, previous, "comparison-previous-value");
    near(row.delta, current - previous, "comparison-delta");
    equal(
      [row.this_observed_days, row.last_observed_days],
      [observed, priorObserved],
      "comparison-observed-days",
    );
    equal(
      [row.this_requested_days, row.last_requested_days],
      [3, 7],
      "comparison-unequal-periods",
    );
    equal(row.direction_tone, "neutral", "comparison-measured-only");
  }
}

export function zeroMissingOracle(envelope) {
  equal(envelope?.template_id, "comparison", "zero-template");
  const metrics = envelope?.data?.metrics;
  requireCriterion(
    Array.isArray(metrics) && metrics.length === 3,
    "zero-metric-count",
  );
  const rows = new Map();
  for (const row of metrics) {
    const unit = row && typeof row === "object" ? row.unit : undefined;
    requireCriterion(
      typeof unit === "string" && !rows.has(unit),
      "zero-unit",
    );
    rows.set(unit, row);
  }
  const steps = rows.get("steps/day");
  const bpm = rows.get("bpm");
  const ms = rows.get("ms");
  requireCriterion(steps && bpm && ms, "zero-unit");
  requireCriterion(
    steps.this_value === 0 && steps.last_value === null,
    "zero-is-not-missing",
  );
  equal(
    [steps.this_observed_days, steps.last_observed_days],
    [1, 0],
    "zero-observed-coverage",
  );
  for (const [row, expected] of [
    [bpm, [0, 1]],
    [ms, [1, 0]],
  ]) {
    if (
      row.this_observed_days !== undefined ||
      row.last_observed_days !== undefined
    ) {
      equal(
        [row.this_observed_days, row.last_observed_days],
        expected,
        "zero-observed-coverage",
      );
    }
  }
  requireCriterion(
    bpm.this_value === null && ms.last_value === null,
    "missing-is-not-zero",
  );
  requireCriterion(
    isPositiveFinite(bpm.last_value) && isPositiveFinite(ms.this_value),
    "present-metric-values",
  );
  for (const row of [steps, bpm, ms]) {
    requireCriterion(row.delta === null, "missing-delta");
    equal(
      [row.this_requested_days, row.last_requested_days],
      [1, 1],
      "zero-requested-days",
    );
  }
}

// run.py's ride: two parts, sampled to 500 points, each starting farther east.
export const rideRouteParts = {
  lines: 2,
  points: 500,
  minGapMetres: 1500,
  maxStepMetres: 50,
};

export function metresBetween([lon1, lat1], [lon2, lat2]) {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((lat2 - lat1) * rad) / 2) ** 2 +
    Math.cos(lat1 * rad) *
      Math.cos(lat2 * rad) *
      Math.sin(((lon2 - lon1) * rad) / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.sqrt(Math.min(1, h)));
}

// A downloaded route keeps every recorded part as its own ordered 2D line:
// nothing joins the gap, jumps inside a part, or adds times and metadata.
export function routePartsOracle(geo, spec) {
  equal(Object.keys(geo).sort(), ["coordinates", "type"], "route-fields");
  equal(geo.type, "MultiLineString", "route-parts-joined");
  equal(geo.coordinates?.length, spec.lines, "route-part-count");
  equal(geo.coordinates.flat().length, spec.points, "route-point-count");
  geo.coordinates.forEach((line, index) => {
    requireCriterion(
      line.length > 1 &&
        line.every((xy) => xy.length === 2 && xy.every(Number.isFinite)),
      "route-part-2d",
    );
    for (let i = 1; i < line.length; i += 1)
      requireCriterion(
        metresBetween(line[i - 1], line[i]) <= spec.maxStepMetres,
        "route-part-jump",
      );
    const previous = geo.coordinates[index - 1];
    if (previous) {
      requireCriterion(previous[0][0] < line[0][0], "route-part-order");
      requireCriterion(
        metresBetween(previous.at(-1), line[0]) >= spec.minGapMetres,
        "route-part-gap",
      );
    }
  });
}

export function withinViewport(dimensions, expected) {
  const width = dimensions?.width;
  const scrollWidth = dimensions?.scrollWidth;
  requireCriterion(
    typeof width === "number" &&
      Number.isFinite(width) &&
      width === expected,
    "viewport-width",
  );
  requireCriterion(
    typeof scrollWidth === "number" &&
      Number.isFinite(scrollWidth) &&
      scrollWidth >= 0 &&
      scrollWidth <= width,
    "document-horizontal-overflow",
  );
}

export const questions = {
  workout: "Show my last run",
  sleep: "Show daily sleep from 2026-06-01 to 2026-06-10",
  stages: "Show my sleep stages from 2026-06-01 to 2026-06-10",
  comparison:
    "Compare steps, resting heart rate, and HRV from 2026-06-08 to 2026-06-10 vs 2026-06-01 to 2026-06-07",
  missing:
    "Compare steps, resting HR, and HRV between June 1–7 and May 25–31, 2026",
  zero: "Compare steps, resting heart rate, and HRV from 2024-01-01 to 2024-01-01 vs 2024-01-02 to 2024-01-02",
};
