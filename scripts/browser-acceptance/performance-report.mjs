import assert from "node:assert/strict";
import { validateNumeric } from "./performance-phase.mjs";
export const METRICS = Object.freeze([
  "cold_chat_ready_ms",
  "first_chart_canvas_ms",
  "cached_chat_shell_ms",
  "cached_dashboard_ms",
  "volume_response_plus_two_frames_ms",
  "first_chart_locator_upper_bound_ms",
]);
const IDENTITY = [
  "mode",
  "role",
  "chat_resume",
  "production_head",
  "harness_sha256",
];
const keys = (value, expected) =>
  assert.deepEqual(
    Object.keys(value).sort(),
    [...expected].sort(),
    "report-closed-keys",
  );
const hex = (value, length) =>
  typeof value === "string" &&
  value.length === length &&
  /^[a-f0-9]+$/.test(value);
const sum = (values) => values.reduce((a, b) => a + b, 0);
export function summarize(values) {
  assert.ok(
    values.length > 0 && values.every((v) => Number.isFinite(v) && v >= 0),
    "report-observations",
  );
  const sorted = [...values].sort((a, b) => a - b),
    n = sorted.length,
    mean = values.reduce((a, b) => a + b, 0) / n;
  return {
    samples: n,
    median:
      n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2,
    p95: sorted[Math.ceil(0.95 * n) - 1],
    minimum: sorted[0],
    maximum: sorted[n - 1],
    stddev: Math.sqrt(values.reduce((s, v) => s + (v - mean) ** 2, 0) / n),
  };
}
export function browserReport(identity, trials) {
  const retained = trials.filter((r) => r.retained);
  const report = {
    schema_version: 1,
    ...identity,
    samples: retained.length,
    warmups: trials.length - retained.length,
    trials,
    measurements:
      identity.mode === "qualification"
        ? Object.fromEntries(
            METRICS.map((m) => [
              m,
              summarize(retained.map((r) => r.metrics[m])),
            ]),
          )
        : {},
  };
  validateReport(report);
  return report;
}
// Every published identity value is closed. Mode, role and restore come from
// fixed sets and both digests must be lowercase hex of their exact length.
export function validateIdentity(identity) {
  assert.ok(
    ["functional", "qualification"].includes(identity.mode),
    "report-mode",
  );
  assert.ok(["main", "reference"].includes(identity.role), "report-role");
  assert.ok([0, 1].includes(identity.chat_resume), "report-chat-resume");
  assert.ok(hex(identity.production_head, 40), "report-head");
  assert.ok(hex(identity.harness_sha256, 64), "report-harness");
  return identity;
}
export function validateReport(report) {
  keys(report, [
    "schema_version",
    ...IDENTITY,
    "samples",
    "warmups",
    "trials",
    "measurements",
  ]);
  assert.equal(report.schema_version, 1, "report-version");
  validateIdentity(report);
  const formal = report.mode === "qualification";
  assert.equal(report.samples, formal ? 20 : 1, "report-samples");
  assert.equal(report.warmups, formal ? 2 : 0, "report-warmups");
  assert.equal(
    report.trials.length,
    report.samples + report.warmups,
    "report-trial-count",
  );
  for (const [index, row] of report.trials.entries())
    validateTrial(row, index, report);
  keys(report.measurements, formal ? METRICS : []);
  if (formal)
    for (const name of METRICS)
      assert.deepEqual(
        report.measurements[name],
        summarize(
          report.trials.filter((r) => r.retained).map((r) => r.metrics[name]),
        ),
        "report-recomputed-statistic",
      );
  return report;
}

// Validate one finished trial against the declared run identity. Expected
// counts come from role and chat_resume, never from the observed ledger.
export function validateTrial(row, index, identity) {
  validateIdentity(identity);
  const formal = identity.mode === "qualification";
  const reference = identity.role === "reference";
  keys(row, ["ordinal", "retained", "metrics", "errors", "phase_requests"]);
  assert.equal(row.ordinal, index + 1, "report-ordinal");
  assert.equal(
    row.retained,
    index >= (formal ? 2 : 0),
    "report-warmup-membership",
  );
  keys(row.metrics, formal ? METRICS : []);
  for (const n of Object.values(row.metrics))
    assert.ok(Number.isFinite(n) && n >= 0, "report-metric");
  const { requests, endpoints, ...errors } = validateNumeric(row.errors);
  assert.ok(
    Object.values(errors).every((value) => value === 0),
    "report-normal-zero-errors",
  );
  assert.deepEqual(
    row.phase_requests,
    {
      mount: 9,
      toggle: reference ? 8 : 1,
      scope: 8,
      cached_chat: identity.chat_resume,
      cached_dashboard: 9,
    },
    "report-exact-phase-requests",
  );
  const { other, ...panels } = endpoints;
  assert.equal(
    sum(Object.values(row.phase_requests)),
    sum(Object.values(panels)),
    "report-request-ledger-reconciliation",
  );
  // Status is read at mount, remount and a declared restore. Volume and every
  // reference panel are read four times, other main panels three times.
  assert.ok(
    Object.entries(panels).every(
      ([name, n]) =>
        n ===
        (name === "status"
          ? 2 + identity.chat_resume
          : name === "volume" || reference
            ? 4
            : 3),
    ) && requests === sum(Object.values(panels)) + other,
    "report-exact-endpoint-requests",
  );
  return row;
}

// Validate a finished trial while its ledger is still open. A failure then
// keeps the ledger for the public receipt and the report stage.
export function acceptTrial(trials, row, identity, ledger) {
  validateTrial(row, trials.length, identity);
  trials.push(row);
  ledger.close();
}

export function failureReport(identity, stage, completed, errors, attempted) {
  const stages = [
    "start",
    "cold_chat",
    "first_chart",
    "mount",
    "toggle",
    "scope",
    "cached_chat",
    "cached_dashboard",
    "trial_checks",
    "report",
  ];
  assert.ok(stages.includes(stage), "report-failure-stage");
  validateIdentity(identity);
  validateNumeric(errors);
  // Only a report failure can follow the last accepted trial. Any other
  // failure belongs to the next attempted trial, and none is invented.
  assert.ok(
    attempted === completed.length + 1 ||
      (stage === "report" && attempted === completed.length && attempted > 0),
    "report-attempted-trial",
  );
  const report = {
    schema_version: 1,
    ...identity,
    status: "incomplete",
    failed_stage: stage,
    completed_trials: completed.length,
    completed_retained: completed.filter((r) => r.retained).length,
    attempted_trial: attempted,
    errors,
  };
  keys(report, [
    "schema_version",
    ...IDENTITY,
    "status",
    "failed_stage",
    "completed_trials",
    "completed_retained",
    "attempted_trial",
    "errors",
  ]);
  assert.ok(
    Number.isInteger(report.completed_trials) && report.completed_trials >= 0,
    "report-completed-trials",
  );
  return report;
}
