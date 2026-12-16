import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import {
  emptyNumeric,
  RequestLedger,
  panelExpectations,
  restoreChecks,
  restoreExpectations,
  validateNumeric,
} from "./performance-phase.mjs";
import { chatRestoreNow, waitForRestoredChat } from "./performance-render.mjs";

const tick = () => new Promise(setImmediate);
function fixture() {
  const page = new EventEmitter();
  const ledger = new RequestLedger(page);
  const request = (url) => ({
    url: () => `http://127.0.0.1:8000${url}`,
    method: () => "GET",
    failure: () => ({ errorText: "net::ERR_ABORTED" }),
  });
  function headers(req, status = 200) {
    let finish;
    const body = new Promise((resolve) => {
      finish = resolve;
    });
    page.emit("response", {
      request: () => req,
      status: () => status,
      finished: () => body,
    });
    return () => {
      finish(null);
      page.emit("requestfinished", req);
    };
  }
  return { page, ledger, request, headers };
}
const one = (query = {}) => [{ endpoint: "volume", query }];

test("headers are not body completion; exact query scope and epoch bind late events", async () => {
  const { page, ledger, request, headers } = fixture();
  const old = ledger.begin("mount", one({ granularity: "week" }));
  const first = request("/api/dashboard/volume?granularity=week");
  page.emit("request", first);
  const finishOld = headers(first);
  const next = ledger.begin(
    "scope",
    one({ start: "2024-01-01", end: "2024-01-07", granularity: "week" }),
  );
  let settled = false;
  const waiting = next.waitForBodies().then(() => {
    settled = true;
  });
  finishOld();
  await tick();
  assert.equal(settled, false);
  assert.equal(ledger.rows[0].epoch, old.epoch);
  const event = ledger.events.find(
    (e) => e.id === 1 && e.event === "body_complete",
  );
  assert.equal(event.issuing_phase, "mount");
  assert.equal(event.event_phase, "scope");
  const current = request(
    "/api/dashboard/volume?end=2024-01-07&granularity=week&start=2024-01-01",
  );
  page.emit("request", current);
  const finishCurrent = headers(current);
  await tick();
  assert.equal(settled, false);
  finishCurrent();
  await waiting;
  next.assertComplete();
  assert.equal(ledger.rows[1].epoch, next.epoch);
  ledger.assertNormal();
  ledger.close();
});

test("wrong date/type/source, cursor, duplicates or unexpected endpoints cannot satisfy a phase", async () => {
  for (const suffix of [
    "start=2024-01-02",
    "start=2024-01-01&source=other",
    "start=2024-01-01&activity_type=other",
    "start=2024-01-01&cursor=next",
  ]) {
    const { page, ledger, request, headers } = fixture();
    const phase = ledger.begin("scope", one({ start: "2024-01-01" }));
    const req = request(`/api/dashboard/volume?${suffix}`);
    page.emit("request", req);
    headers(req)();
    await tick();
    assert.throws(() => phase.assertComplete(), /phase/);
    ledger.close();
  }
  const { page, ledger, request, headers } = fixture();
  const phase = ledger.begin("toggle", one({ granularity: "month" }));
  for (let i = 0; i < 2; i++) {
    const r = request("/api/dashboard/volume?granularity=month");
    page.emit("request", r);
    headers(r)();
  }
  await tick();
  assert.throws(() => phase.assertComplete(), /phase/);
  ledger.close();
});

test("HTTP 500 and actual transport timeout remain errors even with completed bodies", async () => {
  const { page, ledger, request, headers } = fixture();
  ledger.begin("mount", one());
  const bad = request("/api/dashboard/volume");
  page.emit("request", bad);
  headers(bad, 500)();
  const timeout = request("/api/settings");
  timeout.failure = () => ({ errorText: "net::ERR_TIMED_OUT" });
  page.emit("request", timeout);
  page.emit("requestfailed", timeout);
  await tick();
  assert.throws(() => ledger.assertNormal(), /normal/);
  const numeric = ledger.numeric();
  assert.equal(numeric.http_failures, 1);
  assert.equal(numeric.transport_failures, 1);
  assert.equal(numeric.timeouts, 1);
  assert.equal(ledger.rows[0].body_complete, true);
  assert.equal(ledger.rows[1].transport_error, "net::ERR_TIMED_OUT");
  ledger.close();
});

test("supersession classification needs explicit signal/action evidence and never clears the raw count", async () => {
  const { page, ledger, request, headers } = fixture();
  ledger.begin("mount", one({ granularity: "week" }));
  const old = request("/api/dashboard/volume?granularity=week");
  page.emit("request", old);
  page.emit("requestfailed", old);
  const row = ledger.rows[0];
  assert.throws(
    () =>
      ledger.markIntentional(row.id, {
        action: "volume_supersession",
        signal_aborted: false,
      }),
    /evidence/,
  );
  ledger.begin("toggle", one({ granularity: "month" }));
  const next = request("/api/dashboard/volume?granularity=month");
  page.emit("request", next);
  headers(next)();
  await tick();
  ledger.markIntentional(row.id, {
    action: "volume_supersession",
    signal_aborted: true,
    action_observed: true,
    superseded_by: ledger.rows[1].id,
  });
  assert.equal(ledger.numeric().transport_failures, 1);
  assert.equal(ledger.numeric().intentional_cancellations, 1);
  assert.throws(() => ledger.assertNormal(), /normal/);
  ledger.assertIntentionalScenario();
  const unrelated = request("/api/settings");
  page.emit("request", unrelated);
  headers(unrelated, 500)();
  await tick();
  assert.throws(() => ledger.assertIntentionalScenario(), /unrelated/);
  ledger.close();
});

test("unmount cancellation is distinct from an unexplained ERR_ABORTED and from network failure", async () => {
  const { page, ledger, request } = fixture();
  ledger.begin("scope", one());
  const r = request("/api/dashboard/volume");
  page.emit("request", r);
  page.emit("requestfailed", r);
  assert.throws(() => ledger.assertIntentionalScenario(), /unrelated/);
  ledger.markIntentional(1, {
    action: "dashboard_unmount",
    signal_aborted: true,
    action_observed: true,
  });
  ledger.assertIntentionalScenario();
  assert.throws(() => ledger.assertNormal(), /normal/);
  const network = request("/api/settings");
  network.failure = () => ({ errorText: "net::ERR_CONNECTION_RESET" });
  page.emit("request", network);
  page.emit("requestfailed", network);
  assert.throws(
    () =>
      ledger.markIntentional(2, {
        action: "dashboard_unmount",
        signal_aborted: true,
        action_observed: true,
      }),
    /evidence/,
  );
  assert.throws(() => ledger.assertIntentionalScenario(), /unrelated/);
  ledger.close();
});

test("normal ledger includes Chat-return failures before the next dashboard phase", async () => {
  const { page, ledger, request } = fixture();
  ledger.begin("cached_chat", []);
  const r = request("/api/dashboard/workouts");
  page.emit("request", r);
  page.emit("requestfailed", r);
  ledger.begin("cached_dashboard", []);
  assert.equal(ledger.rows[0].phase, "cached_chat");
  assert.equal(ledger.numeric().panel_transport_failures, 1);
  assert.throws(() => ledger.assertNormal(), /normal/);
  ledger.close();
});

test("public numeric payload is closed and cannot publish URLs, health values, question text, SQL or paths", () => {
  const { ledger } = fixture();
  const payload = ledger.numeric();
  validateNumeric(payload);
  for (const key of ["url", "question", "sql", "path", "rows", "generation_id"])
    assert.throws(
      () => validateNumeric({ ...payload, [key]: "private" }),
      /numeric/,
    );
  assert.throws(
    () =>
      validateNumeric({
        ...payload,
        endpoints: { ...payload.endpoints, "/private": 1 },
      }),
    /numeric/,
  );
  ledger.close();
});

test("portable phase expectations preserve exact 9/1/8 and explicit reference toggle 8", () => {
  assert.equal(panelExpectations("mount", {}, "week").length, 9);
  assert.equal(panelExpectations("toggle", {}, "month", 1).length, 1);
  assert.equal(panelExpectations("toggle", {}, "month", 8).length, 8);
  assert.equal(
    panelExpectations(
      "scope",
      { start: "2024-01-01", end: "2024-01-07" },
      "month",
    ).length,
    8,
  );
});

test("an HTTP error on an aborted request cannot be reclassified as intentional", async () => {
  for (const status of [404, 500]) {
    const { page, ledger, request, headers } = fixture();
    ledger.begin("scope", one());
    const r = request("/api/dashboard/volume");
    page.emit("request", r);
    headers(r, status);
    page.emit("requestfailed", r);
    assert.throws(
      () =>
        ledger.markIntentional(1, {
          action: "dashboard_unmount",
          signal_aborted: true,
          action_observed: true,
        }),
      /evidence/,
    );
    ledger.close();
  }
});

test("an unrecognized extra dashboard endpoint fails the exact phase contract", async () => {
  const { page, ledger, request, headers } = fixture();
  const phase = ledger.begin("cached_chat", []);
  const r = request("/api/dashboard/unexpected");
  page.emit("request", r);
  headers(r)();
  await tick();
  assert.throws(() => phase.assertComplete(), /phase/);
  ledger.close();
});

test("invalid JSON is a retained parse failure, not a delivered successful phase", async () => {
  const { page, ledger, request } = fixture();
  const phase = ledger.begin("scope", one());
  const r = request("/api/dashboard/volume");
  page.emit("request", r);
  page.emit("response", {
    request: () => r,
    status: () => 200,
    finished: async () => null,
    json: async () => {
      throw new SyntaxError("synthetic invalid JSON");
    },
  });
  page.emit("requestfinished", r);
  await tick();
  await assert.rejects(() => phase.bodies(), /synthetic invalid JSON/);
  assert.throws(() => ledger.assertNormal(), /normal/);
  ledger.close();
});

function deliver(page, req, body, status = 200) {
  page.emit("response", {
    request: () => req,
    status: () => status,
    finished: async () => null,
    json: async () => body,
  });
  page.emit("requestfinished", req);
}
const saved = {
  conversationId: "cv_1",
  turnId: "tr_1",
  question: "Q",
  generation: "g1",
  data: { points: [1, 2] },
};
const paths = {
  list: "/api/conversations",
  status: "/api/status",
  turns: "/api/conversations/cv_1/turns",
};
const restoring = (ledger) =>
  ledger.begin("cached_chat", restoreExpectations(1, saved), {
    restore: true,
  });

test("cached_chat restore reads need the declared build and identity", () => {
  const { ledger } = fixture();
  assert.deepEqual(
    restoring(ledger).expected,
    Object.values(paths).map((path) => `${path}?`),
  );
  assert.deepEqual(restoreExpectations(0), []);
  for (const [resume, ids] of [
    [2, {}],
    ["1", {}],
    [1, { conversationId: "" }],
    [1, { turnId: undefined }],
  ])
    assert.throws(
      () => restoreExpectations(resume, { ...saved, ...ids }),
      /phase-chat-/,
    );
  for (const [expected, options] of [
    [restoreExpectations(1, saved), {}],
    [[{ path: "/api/settings" }], { restore: true }],
  ])
    assert.throws(
      () => ledger.begin("cached_chat", expected, options),
      /phase-endpoint/,
    );
  assert.equal(validateNumeric(emptyNumeric()).requests, 0);
  ledger.close();
});

test("a delayed serial restore settles each read in order, not at drain", async () => {
  const { page, ledger, request } = fixture();
  const chat = restoring(ledger);
  const bodies = [[{ id: "cv_1" }], { readiness: "ready" }, []];
  for (const [index, path] of Object.values(paths).entries()) {
    const req = request(path);
    page.emit("request", req);
    let settled = false;
    const read = chat.read(index + 1).then((body) => {
      settled = true;
      return body;
    });
    await tick();
    assert.equal(settled, false, "an undelivered read cannot settle");
    deliver(page, req, bodies[index]);
    assert.deepEqual(await read, bodies[index]);
    await ledger.drain();
    if (index < 2) assert.throws(() => chat.assertComplete(), /phase/);
  }
  chat.assertComplete();
  ledger.assertNormal();
  assert.equal(ledger.phaseRows(chat).filter((row) => row.panel).length, 1);
  page.emit("request", request(paths.list));
  assert.throws(() => chat.assertComplete(), /phase/, "a later list read");
  ledger.close();
});

test("late, repeated, queried, non-GET, foreign, failed or extra reads fail at once", async () => {
  const { list, status, turns } = paths;
  for (const reads of [
    [[status]],
    [[list], [status], [list]],
    [[list], [status], [status]],
    [[`${list}?archived=true`]],
    [[list, "POST"]],
    [[list], [status], ["/api/conversations/cv_2/turns"]],
    [[list, "GET", 500]],
    [[list], [status], [turns], [turns]],
  ]) {
    const { page, ledger, request } = fixture();
    const waiting = restoring(ledger).waitForBodies();
    for (const [path, method = "GET", code = 200] of reads) {
      const req = { ...request(path), method: () => method };
      page.emit("request", req);
      deliver(page, req, [], code);
    }
    await assert.rejects(
      waiting,
      /phase-request-failed-or-unexpected/,
      JSON.stringify(reads),
    );
    ledger.close();
  }
});

test("close rejects a pending read and drain at once", async () => {
  const { page, ledger, request } = fixture();
  const chat = restoring(ledger);
  page.emit("request", request(paths.list));
  const closed = Promise.all(
    [chat.read(1), ledger.drain()].map((wait) =>
      assert.rejects(wait, /ledger-closed/),
    ),
  );
  ledger.close();
  await closed;
  assert.deepEqual([ledger.waiters.size, ledger.listeners.size], [0, 0]);
});

test("each restore body must match this chat, its import and its first answer", () => {
  const answer = (fields = {}, metadata = {}) =>
    JSON.stringify({
      template_id: "trend_chart",
      data: saved.data,
      narrative: "N",
      ...fields,
      metadata: {
        api_version: "v1",
        provenance: "deterministic_local",
        turn_id: "tr_1",
        dataset_version_id: "g1",
        ...metadata,
      },
    });
  const turn = (fields = {}) => [
    {
      id: "tr_1",
      conversation_id: "cv_1",
      question: "Q",
      state: "completed",
      response_json: answer(),
      ...fields,
    },
  ];
  const stored = (fields, metadata) =>
    turn({ response_json: answer(fields, metadata) });
  const listed = (fields = {}) => [
    { id: "cv_1", archived: 0, dataset_version_id: "g1", ...fields },
  ];
  const ready = (id = "g1", readiness = "ready") => ({
    readiness,
    dataset: { id },
  });
  const cases = [
    [
      [listed(), listed({ archived: false })],
      [
        [],
        { items: listed() },
        listed({ id: "cv_2" }),
        listed({ archived: 1 }),
        listed({ archived: undefined }),
        listed({ dataset_version_id: "g0" }),
        [...listed(), ...listed()],
      ],
    ],
    [[ready()], [null, ready("g1", "importing"), ready("g0")]],
    [
      [turn()],
      [
        [],
        [...turn(), ...turn({ id: "tr_2" })],
        turn({ id: "tr_2" }),
        turn({ conversation_id: "cv_2" }),
        turn({ question: "Other" }),
        turn({ state: "pending" }),
        turn({ response_json: JSON.parse(answer()) }),
        turn({ response_json: "{" }),
        stored({ template_id: "fallback" }),
        stored({ narrative: null }),
        stored({ data: { points: [1] } }),
        stored({ data: { points: [1, 3] } }),
        stored({}, { api_version: "v2" }),
        stored({}, { provenance: "fallback" }),
        stored({}, { turn_id: "tr_2" }),
        stored({}, { dataset_version_id: "g0" }),
      ],
    ],
  ];
  for (const [index, [criterion, holds]] of restoreChecks.entries()) {
    const [good, bad] = cases[index];
    for (const body of good) assert.equal(holds(body, saved), true, criterion);
    for (const body of bad) assert.equal(holds(body, saved), false, criterion);
  }
  const [[, listCheck], [, genCheck], [, turns]] = restoreChecks;
  const blank = turn({ id: "", response_json: answer({}, { turn_id: "" }) });
  assert.equal(turns(blank, { ...saved, turnId: "" }), false, "empty turn ID");
  assert.equal(
    listCheck(listed({ dataset_version_id: "" }), { ...saved, generation: "" }),
    false,
    "empty generation in list",
  );
  assert.equal(
    genCheck(ready(""), { ...saved, generation: "" }),
    false,
    "empty generation in status",
  );
  assert.equal(
    turns(stored({}, { dataset_version_id: "" }), { ...saved, generation: "" }),
    false,
    "empty generation in turns",
  );
  assert.equal(
    turns(stored({ data: undefined }), { ...saved, data: undefined }),
    false,
    "undefined data",
  );
});

test("chatRestoreState distinguishes duplicate Chat sections and confirms one drawn canvas", async () => {
  const box = (w = 100, h = 100) => ({ width: w, height: h });
  const makeCanvas = ({
    w = 300,
    h = 150,
    layout = box(w, h),
    visible = true,
    parentHidden = false,
    inked = true,
  } = {}) => ({
    width: w,
    height: h,
    parentElement: {
      closest: (s) =>
        s === '[aria-hidden="true"]' && parentHidden ? {} : null,
    },
    getBoundingClientRect: () => layout,
    checkVisibility: () => visible,
    getContext: () => ({
      getImageData: () => ({
        data: inked ? [0, 0, 0, 255] : [0, 0, 0, 0],
      }),
    }),
  });
  const makeNode = ({
    text = "",
    visible = true,
    ariaHidden = false,
    canvases = [],
  } = {}) => ({
    textContent: text,
    closest: (s) => (s === '[aria-hidden="true"]' && ariaHidden ? {} : null),
    getBoundingClientRect: () => (visible ? box() : box(0, 0)),
    checkVisibility: () => visible,
    querySelectorAll: (s) => (s === "canvas" ? canvases : []),
  });
  const makeTurn = ({
    text = "Q",
    expanded = true,
    visible = true,
    answers = [makeNode({ canvases: [makeCanvas()] })],
  } = {}) => {
    const parent = {
      querySelector: (s) =>
        s === ':scope > button[aria-expanded="true"]' && expanded ? {} : null,
    };
    const frame = {};
    const container = { children: [frame, ...answers] };
    frame.parentElement = container;
    parent.parentElement = frame;
    return {
      textContent: text,
      parentElement: parent,
      closest: () => null,
      getBoundingClientRect: () => (visible ? box() : box(0, 0)),
      checkVisibility: () => visible,
    };
  };
  const makeSection = ({
    statuses = [],
    alerts = [],
    turns = [],
    extraCanvases = [],
  } = {}) => {
    const answerCanvases = turns.flatMap((t) =>
      t.parentElement.parentElement.parentElement.children
        .slice(1)
        .flatMap((n) => n.querySelectorAll("canvas")),
    );
    const allCanvases = [...answerCanvases, ...extraCanvases];
    return {
      querySelectorAll: (selector) => {
        if (selector === '[role="status"]') return statuses;
        if (selector === '[role="alert"], [aria-label="Read-only conversation"]')
          return alerts;
        if (selector === 'p[tabindex="-1"]') return turns;
        if (selector === "canvas") return allCanvases;
        return [];
      },
    };
  };
  const evalState = (sections, waiting) => {
    const context = {
      document: {
        querySelectorAll: (s) =>
          s === 'section[aria-label="Chat"]' ? sections : [],
      },
    };
    if (!waiting) {
      return chatRestoreNow(
        {
          evaluate: (fn, arg) =>
            runInNewContext(`(${fn.toString()})`, context)(arg),
        },
        "Q",
      );
    }
    let observed;
    const page = {
      waitForFunction: async (fn, arg) => {
        observed = runInNewContext(`(${fn.toString()})`, context)(arg);
        return { jsonValue: async () => observed };
      },
    };
    return waitForRestoredChat(page, "Q");
  };

  assert.equal(evalState([], false), "absent");
  assert.equal(await evalState([], true), false);
  assert.equal(evalState([makeSection()], false), "empty");
  assert.equal(await evalState([makeSection()], true), false);
  assert.equal(
    evalState([makeSection(), makeSection()], false),
    "mismatch",
    "legacy duplicate empty Chat sections must be mismatch",
  );
  assert.equal(
    await evalState([makeSection(), makeSection()], true),
    "mismatch",
    "duplicate empty Chat sections while waiting must be mismatch",
  );
  assert.equal(
    await evalState([makeSection({ turns: [makeTurn()] }), makeSection()], true),
    "mismatch",
  );
  assert.equal(
    evalState([makeSection({ extraCanvases: [makeCanvas()] })], false),
    "mismatch",
    "stray canvas in empty Chat section",
  );

  assert.equal(
    evalState(
      [makeSection({ statuses: [makeNode({ text: "Checking your previous chat." })] })],
      false,
    ),
    "checking",
  );
  assert.equal(
    await evalState(
      [makeSection({ statuses: [makeNode({ text: "Checking your previous chat." })] })],
      true,
    ),
    false,
  );
  assert.equal(
    await evalState([makeSection({ alerts: [makeNode({ text: "Failed" })] })], true),
    "notice",
  );

  assert.equal(
    await evalState([makeSection({ turns: [makeTurn()] })], true),
    "restored",
  );
  assert.equal(
    evalState([makeSection({ turns: [makeTurn()] })], false),
    "restored",
  );
  for (const canvasOpts of [
    { inked: false },
    { w: 0, h: 0 },
    { layout: box(0, 150) },
    { visible: false },
    { parentHidden: true },
  ]) {
    const sec = [
      makeSection({
        turns: [makeTurn({ answers: [makeNode({ canvases: [makeCanvas(canvasOpts)] })] })],
      }),
    ];
    assert.equal(evalState(sec, false), "pending");
    assert.equal(await evalState(sec, true), false);
  }
  assert.equal(
    await evalState(
      [
        makeSection({
          turns: [
            makeTurn({
              answers: [makeNode({ canvases: [makeCanvas(), makeCanvas()] })],
            }),
          ],
        }),
      ],
      true,
    ),
    "mismatch",
    "two drawn canvases in answer",
  );
  assert.equal(
    await evalState(
      [
        makeSection({
          turns: [
            makeTurn({
              answers: [
                makeNode({
                  canvases: [makeCanvas(), makeCanvas({ inked: false })],
                }),
              ],
            }),
          ],
        }),
      ],
      true,
    ),
    "mismatch",
    "drawn plus undrawn canvas in answer",
  );
  assert.equal(
    await evalState(
      [
        makeSection({
          turns: [makeTurn()],
          extraCanvases: [makeCanvas()],
        }),
      ],
      true,
    ),
    "mismatch",
    "stray canvas outside answer",
  );
  assert.equal(
    await evalState(
      [makeSection({ turns: [makeTurn({ expanded: false })] })],
      true,
    ),
    "mismatch",
  );
  assert.equal(
    await evalState([makeSection({ turns: [makeTurn({ text: "Other" })] })], true),
    "mismatch",
  );
  assert.equal(
    await evalState(
      [
        makeSection({
          turns: [
            makeTurn({
              answers: [
                makeNode({
                  text: "This saved answer could not be restored.",
                  canvases: [makeCanvas()],
                }),
              ],
            }),
          ],
        }),
      ],
      true,
    ),
    "mismatch",
  );
});
