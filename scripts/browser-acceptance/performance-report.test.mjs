import assert from "node:assert/strict";
import { test } from "node:test";
import {
  summarize,
  validateReport,
  validateIdentity,
  validateTrial,
  acceptTrial,
  browserReport,
  failureReport,
  METRICS,
} from "./performance-report.mjs";
import { emptyNumeric, endpoints as panels } from "./performance-phase.mjs";

test("stats retain outliers and use nearest-rank p95, median and population sigma", () => {
  const s = summarize([1, 2, 3, 4, 100]);
  assert.equal(s.median, 3);
  assert.equal(s.p95, 100);
  assert.equal(s.samples, 5);
  assert.equal(s.maximum, 100);
  assert.ok(Math.abs(s.stddev - Math.sqrt(1522)) < 1e-10);
});
test("report excludes exactly two warmups and keeps all twenty retained trials per metric", () => {
  const rows = Array.from({ length: 22 }, (_, i) => ({
    ordinal: i + 1,
    retained: i >= 2,
    phase_requests: {
      mount: 9,
      toggle: 1,
      scope: 8,
      cached_chat: 0,
      cached_dashboard: 9,
    },
    metrics: Object.fromEntries(METRICS.map((m) => [m, i < 2 ? 10000 : i - 1])),
    errors: {
      requests: 27,
      transport_failures: 0,
      panel_transport_failures: 0,
      http_failures: 0,
      body_failures: 0,
      parse_failures: 0,
      aborts: 0,
      network_failures: 0,
      timeouts: 0,
      intentional_cancellations: 0,
      incomplete_bodies: 0,
      endpoints: Object.fromEntries(
        [
          "status",
          "summary",
          "workouts",
          "volume",
          "steps",
          "heart",
          "sleep",
          "sleep_stages",
          "capabilities",
          "other",
        ].map((e) => [
          e,
          e === "other" ? 0 : e === "status" ? 2 : e === "volume" ? 4 : 3,
        ]),
      ),
    },
  }));
  const report = browserReport(
    {
      mode: "qualification",
      role: "main",
      chat_resume: 0,
      production_head: "a".repeat(40),
      harness_sha256: "b".repeat(64),
    },
    rows,
  );
  validateReport(report);
  assert.equal(report.samples, 20);
  assert.equal(report.warmups, 2);
  for (const metric of METRICS) {
    assert.equal(report.measurements[metric].median, 10.5);
    assert.equal(report.measurements[metric].p95, 19);
  }
  assert.throws(
    () => validateReport({ ...report, question: "private" }),
    /report/,
  );
  assert.throws(
    () => validateReport({ ...report, trials: rows.slice(1) }),
    /report/,
  );
  for (const name of [
    "transport_failures",
    "http_failures",
    "body_failures",
    "parse_failures",
    "intentional_cancellations",
    "incomplete_bodies",
  ]) {
    const tainted = structuredClone(report);
    tainted.trials[0].errors[name] = 1;
    assert.throws(() => validateReport(tainted), /report-normal-zero-errors/);
  }
  const bad = structuredClone(report);
  bad.trials[2].metrics.sql = 0;
  assert.throws(() => validateReport(bad), /report/);
});

const functional = (role = "main", chatResume = 0) => ({
  mode: "functional",
  role,
  chat_resume: chatResume,
  production_head: "a".repeat(40),
  harness_sha256: "b".repeat(64),
});
// One functional trial whose phase and endpoint counts follow its identity.
function trialRow({ role, chat_resume }) {
  const toggle = role === "reference" ? 8 : 1;
  const count = (name) =>
    name === "other"
      ? 2
      : name === "status"
        ? 2 + chat_resume
        : name === "volume" || toggle === 8
          ? 4
          : 3;
  const endpoints = Object.fromEntries(
    [...Object.keys(panels), "other"].map((name) => [name, count(name)]),
  );
  return {
    ordinal: 1,
    retained: true,
    metrics: {},
    phase_requests: {
      mount: 9,
      toggle,
      scope: 8,
      cached_chat: chat_resume,
      cached_dashboard: 9,
    },
    errors: {
      ...emptyNumeric(),
      requests: Object.values(endpoints).reduce((a, b) => a + b, 0),
      endpoints,
    },
  };
}

test("run identity values are validated wherever they are published", () => {
  const good = functional("main", 1);
  const row = trialRow(good);
  assert.equal(validateIdentity(good), good);
  for (const bad of [
    { mode: "draft" },
    { role: "control" },
    { chat_resume: "1" },
    { chat_resume: -1 },
    { production_head: "A".repeat(40) },
    { production_head: ["a".repeat(40)] },
    { harness_sha256: "b".repeat(63) },
  ]) {
    const identity = { ...good, ...bad };
    for (const publish of [
      () => validateIdentity(identity),
      () => validateTrial(row, 0, identity),
      () => browserReport(identity, [row]),
      () => failureReport(identity, "report", [], row.errors, 1),
    ])
      assert.throws(publish, /report-/);
  }
});

test("each trial follows its declared restore, role and exact endpoint counts", () => {
  for (const role of ["main", "reference"])
    for (const chat of [0, 1]) {
      const row = trialRow(functional(role, chat));
      validateTrial(row, 0, functional(role, chat));
      for (const wrong of [
        functional(role, 1 - chat),
        functional(role === "main" ? "reference" : "main", chat),
      ])
        assert.throws(
          () => validateTrial(row, 0, wrong),
          /report-exact-phase-requests/,
        );
    }
  const identity = functional("main", 1);
  for (const [deltas, extra, error] of [
    [{ status: -1, volume: 1 }, 0, /report-exact-endpoint-requests/],
    [{}, 1, /report-exact-endpoint-requests/],
    [{ heart: 1 }, 1, /report-request-ledger-reconciliation/],
  ]) {
    const row = trialRow(identity);
    for (const [name, delta] of Object.entries(deltas))
      row.errors.endpoints[name] += delta;
    row.errors.requests += extra;
    assert.throws(() => validateTrial(row, 0, identity), error);
  }
});

test("the old hardcoded 27 against 28 ledger rows fails its own trial before close", () => {
  const old = trialRow(functional("main", 1));
  old.phase_requests.cached_chat = 0;
  const trials = [];
  let closed = 0;
  const ledger = { close: () => closed++ };
  assert.throws(
    () => acceptTrial(trials, old, functional("main", 0), ledger),
    /report-request-ledger-reconciliation/,
  );
  assert.deepEqual([trials.length, closed], [0, 0]);
  const identity = functional("main", 1);
  acceptTrial(trials, trialRow(identity), identity, ledger);
  assert.deepEqual([trials.length, closed], [1, 1]);
  assert.equal(browserReport(identity, trials).chat_resume, 1);
});

test("failure receipts name the attempted trial without inventing one", () => {
  const identity = functional("main", 1);
  const done = [trialRow(functional())];
  const { errors } = done[0];
  for (const [stage, completed, attempted, ok] of [
    ["start", [], 1, true],
    ["cached_chat", done, 2, true],
    ["report", done, 2, true],
    ["report", done, 1, true],
    ["cached_dashboard", done, 1, false],
    ["report", done, 3, false],
    ["report", [], 0, false],
    ["cleanup", [], 1, false],
  ]) {
    const receipt = () =>
      failureReport(identity, stage, completed, errors, attempted);
    if (!ok) {
      assert.throws(receipt, /report-(attempted-trial|failure-stage)/);
      continue;
    }
    const r = receipt();
    assert.deepEqual(
      [r.failed_stage, r.completed_trials, r.attempted_trial, r.chat_resume],
      [stage, completed.length, attempted, 1],
    );
  }
  assert.throws(
    () =>
      failureReport(
        { ...identity, question: "private" },
        "report",
        [],
        errors,
        1,
      ),
    /report-closed-keys/,
  );
});
