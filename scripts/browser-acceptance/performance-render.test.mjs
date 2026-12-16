import assert from "node:assert/strict";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { settlePhase } from "./performance-phase.mjs";
import { waitForRenderedPanels } from "./performance-render.mjs";

const tick = () => new Promise(setImmediate);
const canvas = (width = 100, height = 100, layout = { width, height }) => ({
  width,
  height,
  getBoundingClientRect: () => layout,
});

function fixture(canvases, old = [], empty = false, opts = {}) {
  const state = {
    canvases,
    heading: opts.heading ?? { textContent: "Activity Rings" },
    list: opts.list ?? null,
    text: opts.text ?? (empty ? "Activity Rings No data" : "Activity Rings"),
  };
  const section = {
    get textContent() {
      return state.text;
    },
    querySelector: (selector) =>
      selector === "h2"
        ? state.heading
        : selector === "ul"
          ? state.list
          : selector === "canvas"
            ? (state.canvases[0] ?? null)
            : null,
    querySelectorAll: (selector) =>
      selector === "canvas"
        ? state.canvases
        : selector === "li"
          ? (state.list?.querySelectorAll("li") ?? [])
          : [],
  };
  const context = {
    document: {
      body: { textContent: "Activity Rings" },
      querySelector: () => null,
      querySelectorAll: () => [section],
    },
    window: { __ttiPreviousCanvases: new WeakSet(old) },
    location: { search: opts.search ?? "" },
  };
  let poll;
  const page = {
    waitForFunction: (predicate, args) =>
      new Promise((resolve) => {
        const callback = runInNewContext(`(${predicate.toString()})`, context);
        poll = () => {
          if (callback(args)) resolve();
        };
        poll();
      }),
  };
  let bodiesDone;
  let delivered = false;
  const body = new Promise((resolve) => {
    bodiesDone = () => {
      delivered = true;
      resolve();
    };
  });
  const phase = {
    waitForBodies: () => body,
    assertComplete: () => assert.equal(delivered, true),
    bodies: async () => opts.bodies ?? { summary: { days: empty ? [] : [{}] } },
  };
  let settled = false;
  const result = settlePhase(page, phase, () =>
    waitForRenderedPanels(page, phase, opts.render),
  ).then(() => {
    settled = true;
  });
  return {
    state,
    deliver: bodiesDone,
    poll: () => poll(),
    settled: () => settled,
    result,
  };
}

const previous = canvas();
for (const [name, canvases, old] of [
  ["absent", [], []],
  ["zero intrinsic size", [canvas(0, 0)], []],
  ["zero layout size", [canvas(100, 100, { width: 0, height: 0 })], []],
  ["previous-phase canvas", [previous], [previous]],
  ["fresh canvas alongside a zero canvas", [canvas(), canvas(0, 0)], []],
  [
    "fresh canvas alongside a previous canvas",
    [canvas(), previous],
    [previous],
  ],
]) {
  test(`nonempty summary stays pending after body delivery with ${name}`, async () => {
    const f = fixture(canvases, old);
    await tick();
    assert.equal(f.settled(), false, "body barrier must run first");
    f.deliver();
    await tick();
    assert.equal(
      f.settled(),
      false,
      `${name} must not satisfy current render readiness`,
    );
    f.state.canvases = [canvas(), canvas()];
    f.poll();
    await f.result;
    assert.equal(
      f.settled(),
      true,
      "all fresh nonzero canvases complete the same pending operation",
    );
  });
}

test("a nonempty summary with all fresh nonzero canvases completes after body delivery", async () => {
  const f = fixture([canvas(), canvas()]);
  f.deliver();
  await f.result;
  assert.equal(f.settled(), true);
});

test("valid empty summary still completes without any canvas", async () => {
  const f = fixture([], [], true);
  await tick();
  assert.equal(f.settled(), false);
  f.deliver();
  await f.result;
  assert.equal(f.settled(), true);
});

const capHeading = (
  period,
  { title = "Metric Availability", ariaLabel = `${title} (${period})`, spans = [title, period] } = {},
) => ({
  textContent: spans.join(""),
  getAttribute: (a) => (a === "aria-label" ? ariaLabel : null),
  querySelectorAll: (s) => (s === "span" ? spans.map((textContent) => ({ textContent })) : []),
});
const capList = (items, ariaLabel = "Metric availability") => ({
  getAttribute: (a) => (a === "aria-label" ? ariaLabel : null),
  querySelectorAll: (s) => (s === "li" ? items.map((textContent) => ({ textContent })) : []),
});
async function checkCaps(caps, valid, rejected, opts = {}) {
  const suffix = opts.empty ? " No data" : "";
  const resolve = (patch) => [patch.h ?? valid[0], "ul" in patch ? patch.ul : valid[1]];
  const [h0, ul0] = resolve(rejected[0][1]);
  const f = fixture([], [], Boolean(opts.empty), {
    heading: h0, list: ul0, text: `${h0.textContent}${suffix}`, ...opts,
    bodies: { capabilities: { capabilities: caps } },
  });
  const set = ([heading, list]) => {
    Object.assign(f.state, { heading, list, text: `${heading.textContent}${suffix}` });
    f.poll();
  };
  f.deliver();
  await tick();
  for (const [reason, patch] of rejected) {
    set(resolve(patch));
    await tick();
    assert.equal(f.settled(), false, `${reason} must not settle`);
  }
  set(valid);
  await f.result;
  assert.equal(f.settled(), true);
}

test("capabilities readiness verifies heading, list, chips, empty, and workout filter", async () => {
  const p = "25 Dec 2024 to 31 Dec 2024";
  const aria = `Metric Availability (${p})`;
  const scoped = "?start=2024-12-25&end=2024-12-31";
  const okH = capHeading(p);
  const allH = capHeading("All imported data");
  const base = [
    [{ name: "steps", present: true, state: "available" }, "Steps ✓ Available"],
    [{ name: "hrv", present: true, state: "constructor" }, "HRV (SDNN) Unknown"],
    [{ name: "sleep" }, "Sleep Unknown"],
    [{ name: "workouts", present: true }, "Workouts ✓ Available"],
    [{ name: "constructor", present: false, state: "unavailable" }, "constructor Unavailable"],
  ];
  const ok = base.map(([, text]) => text);
  const swap = (i, text) => ({ ul: capList(ok.with(i, text)) });
  await checkCaps(
    base.map(([cap]) => cap),
    [okH, capList(ok)],
    [
      ["stale title", { h: capHeading(p, { title: "Data Sources" }) }],
      ["wrong visible title", { h: capHeading(p, { title: "Metric Availability Legacy", ariaLabel: aria }) }],
      ["wrong visible period", { h: capHeading("All imported data", { ariaLabel: aria }) }],
      ["missing visible span", { h: capHeading(p, { ariaLabel: aria, spans: ["Metric Availability"] }) }],
      ["wrong aria-label", { h: capHeading(p, { ariaLabel: "Metric Availability (All imported data)" }) }],
      ["missing aria-label", { h: capHeading(p, { ariaLabel: null }) }],
      ["stale All caption with same chips", { h: allH }],
      ["stale date window with same chips", { h: capHeading("1 Jan 2024 to 31 Dec 2024") }],
      ["stale list aria-label", { ul: capList(ok, "Data source availability") }],
      ["wrong label", swap(0, "Step Count ✓ Available")],
      ["wrong status", swap(0, "Steps Unavailable")],
      ["missing check cue", swap(0, "Steps Available")],
      ["wrong check symbol", swap(0, "Steps ✔ Available")],
      ["missing Available text", swap(0, "Steps ✓")],
      ["duplicate Available text", swap(0, "Steps ✓ Available Available")],
      ["prototype state rendered available", swap(1, "HRV (SDNN) ✓ Available")],
      ["missing present rendered unavailable", swap(2, "Sleep Unavailable")],
      ["missing item", { ul: capList(ok.slice(0, 4)) }],
      ["extra item", { ul: capList([...ok, "Distance Unavailable"]) }],
      ["wrong order", { ul: capList([ok[1], ok[0], ...ok.slice(2)]) }],
    ],
    { search: scoped, render: { scope: { start: "2024-12-25", end: "2024-12-31" } } },
  );
  // Empty state and synthetic workout pre-filter / reset (benchmark phases never filter workouts).
  const w = [{ name: "workouts", present: true }];
  const wFilt = capList(["Workouts (before filtering) ✓ Available"]);
  const wPlain = capList(["Workouts ✓ Available"]);
  await checkCaps([], [allH, null], [
    ["stale list on empty", { ul: capList([ok[0]]) }],
    ["caption guessed from URL", { h: okH }],
  ], { empty: true, search: scoped });
  await checkCaps(w, [allH, wFilt], [
    ["unfiltered workouts label", { ul: wPlain }],
  ], { render: { scope: { source: "Apple Watch" } } });
  await checkCaps(w, [allH, wPlain], [
    ["stale pre-filter label after reset", { ul: wFilt }],
    ["stale scoped period after reset", { h: okH }],
  ], { search: scoped });
});

test("capabilities heading matches format.ts for single-day, Sep, and under-100 year scopes", async () => {
  const caps = [{ name: "steps", present: true, state: "available" }];
  const list = capList(["Steps ✓ Available"]);
  for (const [start, end, expected, bad] of [
    ["2024-09-05", "2024-09-05", "5 Sep 2024", ["5 Sept 2024", "5 Sep 2024 to 5 Sep 2024", "All imported data"]],
    ["0042-09-05", "0042-09-05", "5 Sep 42", ["All imported data", "5 Sep 1942", "5 Sept 42"]],
    ["0001-01-01", "0099-09-09", "1 Jan 1 to 9 Sep 99", ["1 Jan 1901 to 9 Sep 1999", "All imported data"]],
    ["0000-01-01", "0000-01-02", "All imported data", ["1 Jan 0 to 2 Jan 0"]],
  ]) {
    await checkCaps(caps, [capHeading(expected), list], bad.map((b) => [b, { h: capHeading(b) }]), {
      search: `?start=${start}&end=${end}`,
      render: { scope: { start, end } },
    });
  }
});
