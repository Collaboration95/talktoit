import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chromium } from "playwright";
import {
  RequestLedger,
  endpoints,
  panelExpectations,
  settlePhase,
} from "./performance-phase.mjs";
import {
  capturePreviousCanvases,
  chatRestoreNow,
  waitForRenderedPanels,
  waitForRestoredChat,
} from "./performance-render.mjs";

const titles = {
  summary: "Activity Rings",
  workouts: "Recent Workouts",
  volume: "Training Volume",
  steps: "Daily Steps",
  heart: "Resting Heart Rate",
  sleep: "Sleep Interval Coverage",
  sleep_stages: "Measured Sleep Stages",
  capabilities: "Metric Availability",
};
const capHeading = (
  period,
  { title = "Metric Availability", ariaLabel = `${title} (${period})` } = {},
) =>
  `<h2${ariaLabel !== null ? ` aria-label="${ariaLabel}"` : ""}><span aria-hidden="true">${title}</span><span aria-hidden="true">${period}</span></h2>`;
const html = `<!doctype html><body><p id="loading">Pending panels</p><script>
window.controllers=[];
window.start=(urls)=>{window.sent=true;return urls.map(url=>{const controller=new AbortController();window.controllers.push(controller);return fetch(url,{signal:controller.signal}).then(r=>r.json()).catch(e=>({error:e.name}))})};
window.paint=()=>{document.body.innerHTML=${JSON.stringify(
  Object.entries(titles)
    .map(
      ([key, title]) =>
        `<section>${key === "capabilities" ? capHeading("All imported data") : `<h2>${title}</h2>`}${["volume", "steps", "heart", "sleep"].includes(key) ? '<canvas width="10" height="10"></canvas>' : ""}${key === "workouts" ? "No workouts match this scope" : key === "capabilities" || key === "summary" ? "No data" : key === "sleep_stages" ? "Synthetic no stages" : ""}${key === "volume" ? '<button aria-pressed="true">week</button>' : ""}</section>`,
    )
    .join(""),
)}};
</script>`;
let release = false;
const pending = [];
function body(path) {
  if (path.endsWith("/summary")) return { days: [] };
  if (path.endsWith("/sleep/stages"))
    return {
      stage_data_available: false,
      stages_hours: {},
      message: "Synthetic no stages",
    };
  if (path.endsWith("/volume")) return { series: [{}] };
  if (["/steps", "/heart", "/sleep"].some((x) => path.endsWith(x)))
    return { series: [{ value: 1 }] };
  if (path.endsWith("/workouts")) return { workouts: [] };
  if (path.endsWith("/capabilities")) return { capabilities: [] };
  return {};
}
const server = createServer((req, res) => {
  const url = new URL(req.url, "http://synthetic");
  if (url.pathname === "/") {
    res.end(html);
    return;
  }
  if (url.pathname === "/api/settings") {
    res.writeHead(500, { "content-type": "application/json" });
    res.end("{}");
    return;
  }
  const finish = () => res.end(JSON.stringify(body(url.pathname)));
  res.writeHead(200, { "content-type": "application/json" });
  res.flushHeaders();
  if (release) finish();
  else pending.push(finish);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch(
  process.env.TTI_BROWSER_CHANNEL
    ? { channel: process.env.TTI_BROWSER_CHANNEL }
    : {},
);
try {
  const page = await browser.newPage();
  const ledger = new RequestLedger(page);
  await page.goto(base);
  await page.waitForLoadState("networkidle");
  await page.evaluate(() => window.paint());
  const phase = ledger.begin("scope", panelExpectations("scope", {}, "week"));
  await capturePreviousCanvases(page);
  await page.evaluate(
    (urls) => {
      window.start(urls);
    },
    phase.expected.map((signature) => signature.replace(/\?$/, "")),
  );
  let complete = false;
  const ready = (
    process.argv.includes("--historical-wait")
      ? async (page) => page.waitForLoadState("networkidle")
      : settlePhase
  )(page, phase, () => waitForRenderedPanels(page, phase)).then(() => {
    complete = true;
  });
  await page.waitForFunction(() => window.controllers.length === 8);
  assert.equal(complete, false);
  release = true;
  pending.splice(0).forEach((fn) => fn());
  await phase.waitForBodies();
  assert.equal(
    complete,
    false,
    "bodies alone cannot complete the render barrier",
  );
  await page.evaluate(() => window.paint());
  await ready;
  ledger.assertNormal();
  assert.equal(ledger.phaseRows(phase).length, 8);
  ledger.close();
  await page.close();

  // Nonempty Activity Rings must use the same all-canvas predicate as trends.
  // These short deadlines assert negative fixture states; they are not timing
  // samples, sleeps, production markers, or qualification-driver preconditions.
  const summaryPage = await browser.newPage();
  summaryPage.setDefaultTimeout(200);
  const summaryPhase = { bodies: async () => ({ summary: { days: [{}] } }) };
  const summaryHtml =
    '<section><h2>Activity Rings</h2><canvas width="100" height="100"></canvas></section>';
  for (const kind of [
    "absent",
    "zero_intrinsic",
    "zero_layout",
    "previous",
    "mixed_zero",
    "mixed_previous",
  ]) {
    await summaryPage.setContent(summaryHtml);
    await summaryPage.evaluate(() => {
      window.__ttiPreviousCanvases = new WeakSet();
    });
    if (kind === "previous" || kind === "mixed_previous")
      await capturePreviousCanvases(summaryPage);
    await summaryPage.evaluate((kind) => {
      const old = document.querySelector("canvas");
      if (kind === "absent") old.remove();
      if (kind === "zero_intrinsic") {
        old.width = 0;
        old.height = 0;
      }
      if (kind === "zero_layout") {
        old.style.width = "0px";
        old.style.height = "0px";
      }
      if (kind === "mixed_zero" || kind === "mixed_previous") {
        const extra = document.createElement("canvas");
        extra.width = kind === "mixed_zero" ? 0 : 100;
        extra.height = kind === "mixed_zero" ? 0 : 100;
        document.querySelector("section").append(extra);
      }
    }, kind);
    await assert.rejects(
      () => waitForRenderedPanels(summaryPage, summaryPhase),
      (error) => error.name === "TimeoutError",
      kind + " summary must remain pending",
    );
    await summaryPage.evaluate(() => {
      document.querySelectorAll("canvas").forEach((c) => c.remove());
      for (let i = 0; i < 2; i++) {
        const c = document.createElement("canvas");
        c.width = 100;
        c.height = 100;
        document.querySelector("section").append(c);
      }
    });
    await waitForRenderedPanels(summaryPage, summaryPhase);
  }
  await summaryPage.setContent(
    "<section><h2>Activity Rings</h2>No data</section>",
  );
  await waitForRenderedPanels(summaryPage, {
    bodies: async () => ({ summary: { days: [] } }),
  });
  const capPhase = {
    bodies: async () => ({
      capabilities: {
        capabilities: [
          { name: "steps", present: true, state: "available" },
          { name: "hrv", present: false, state: "unavailable" },
        ],
      },
    }),
  };
  const capList =
    '<ul aria-label="Metric availability"><li>Steps <span aria-hidden="true">✓</span> <span class="sr-only">Available</span></li><li>HRV (SDNN) Unavailable</li></ul>';
  for (const [reason, heading] of [
    ["stale capabilities period", capHeading("25 Dec 2024 to 31 Dec 2024")],
    [
      "wrong visible subtitle with matching aria-label",
      capHeading("25 Dec 2024 to 31 Dec 2024", {
        ariaLabel: "Metric Availability (All imported data)",
      }),
    ],
    [
      "wrong aria-label with matching visible spans",
      capHeading("All imported data", {
        ariaLabel: "Metric Availability (25 Dec 2024 to 31 Dec 2024)",
      }),
    ],
  ]) {
    await summaryPage.setContent(`<section>${heading}${capList}</section>`);
    await assert.rejects(
      () => waitForRenderedPanels(summaryPage, capPhase),
      (error) => error.name === "TimeoutError",
      `${reason} must remain pending`,
    );
  }
  await summaryPage.setContent(`<section>${capHeading("All imported data")}${capList}</section>`);
  await waitForRenderedPanels(summaryPage, capPhase);
  // Restore proof reads only the one Chat section and needs a visible drawn
  // answer canvas. Short deadlines assert negative fixture states only, as
  // above. Canvases marked data-ink are drawn once each fixture loads.
  const question = "Show daily steps from 2024-01-01 to 2024-06-28";
  const ink =
    '<canvas data-ink width="300" height="150" aria-hidden="true"></canvas>';
  const turn = (
    text,
    { expanded = "true", answer = `<p>Daily steps</p>${ink}`, wrap = "" } = {},
  ) =>
    `<div${wrap}><div><div><p tabindex="-1">${text}</p><button aria-expanded="${expanded}">Hide</button></div></div><div>${answer}</div><div aria-hidden="true"></div></div>`;
  const chat = (inside, outside = "") =>
    `${outside}<section aria-label="Chat"><div>${inside}</div></section>`;
  const note = (text, role = "status", extra = "") =>
    `<p role="${role}"${extra}>${text}</p>`;
  const answered = (answer) => chat(turn(question, { answer }));
  const load = async (content) => {
    await summaryPage.setContent(content);
    await summaryPage.evaluate(() => {
      for (const canvas of document.querySelectorAll("canvas[data-ink]"))
        canvas.getContext("2d").fillRect(0, 0, 10, 10);
    });
  };
  for (const [reason, content] of [
    ["live restore", chat(note("Checking your previous chat.") + turn(question))],
    [
      "history and draft copies",
      chat(
        `<textarea>${question}</textarea>`,
        `<nav><p tabindex="-1">${question}</p></nav>`,
      ),
    ],
    ["action-only answer", answered("<button>Copy answer</button>")],
    ["undrawn canvas", answered(ink.replace(" data-ink", ""))],
    ["0x0 canvas", answered(ink.replace('"300" height="150"', '"0" height="0"'))],
    ["zero-width canvas", answered(ink.replace("<canvas", '<canvas style="width:0"'))],
    ["hidden canvas", answered(`<div style="visibility:hidden">${ink}</div>`)],
    ["aria-hidden answer", answered(`<div aria-hidden="true">${ink}</div>`)],
    ["transparent turn", chat(turn(question, { wrap: ' style="opacity:0"' }))],
  ]) {
    await load(content);
    await assert.rejects(
      () => waitForRestoredChat(summaryPage, question),
      (error) => error.name === "TimeoutError",
      `${reason} must remain pending`,
    );
  }
  for (const [reason, content, expected] of [
    ["visible alert", chat(turn(question) + note("Failed", "alert")), "notice"],
    ["chart error", answered(note("Chart could not load.", "alert")), "notice"],
    ["reopen notice", chat(note("Couldn’t reopen this chat.")), "notice"],
    [
      "read-only conversation",
      chat(turn(question) + '<div aria-label="Read-only conversation">R</div>'),
      "notice",
    ],
    ["collapsed turn", chat(turn(question, { expanded: "false" })), "mismatch"],
    ["extra turn", chat(turn(question) + turn("Other")), "mismatch"],
    ["wrong question", chat(turn("Show daily steps")), "mismatch"],
    [
      "recovery answer",
      answered(`<p>This saved answer could not be restored.</p>${ink}`),
      "mismatch",
    ],
    [
      "unavailable answer",
      answered(`<p>This saved answer is unavailable.</p>${ink}`),
      "mismatch",
    ],
    ["duplicate chat sections", chat(turn(question)) + chat(""), "mismatch"],
    ["duplicate empty chat sections", chat("") + chat(""), "mismatch"],
    ["extra answer canvas", answered(ink + ink), "mismatch"],
    [
      "extra undrawn answer canvas",
      answered(ink + ink.replace(" data-ink", "")),
      "mismatch",
    ],
    ["stray canvas outside answer", chat(turn(question) + ink), "mismatch"],
    [
      "restored beside hidden and outside notices",
      chat(
        turn(question) +
          note("This chat uses a different import.", "status", " hidden") +
          note("Failed", "alert", ' style="display:none"'),
        note("Couldn’t reopen this chat.") + `<nav><p>${question}</p></nav>`,
      ),
      "restored",
    ],
  ]) {
    await load(content);
    assert.equal(
      await waitForRestoredChat(summaryPage, question),
      expected,
      reason,
    );
  }
  for (const [content, expected] of [
    ["<main></main>", "absent"],
    [chat(""), "empty"],
    [chat("") + chat(""), "mismatch"],
    [chat(turn(question)) + chat(""), "mismatch"],
    [answered(ink + ink), "mismatch"],
    [chat(note("Checking your previous chat.")), "checking"],
    [chat(turn(question)), "restored"],
  ]) {
    await load(content);
    assert.equal(await chatRestoreNow(summaryPage, question), expected);
  }
  await summaryPage.close();

  // Actual aborted browser body, explicit superseding action and observed signal.
  release = false;
  const cancelPage = await browser.newPage();
  const cancels = new RequestLedger(cancelPage);
  await cancelPage.goto(base);
  cancels.begin("mount", [
    { endpoint: "volume", query: { granularity: "week" } },
  ]);
  await cancelPage.evaluate(() => {
    window.start(["/api/dashboard/volume?granularity=week"]);
  });
  await cancelPage.waitForFunction(() => window.controllers.length === 1);
  cancels.begin("toggle", [
    { endpoint: "volume", query: { granularity: "month" } },
  ]);
  await cancelPage.evaluate(() => {
    window.controllers[0].abort();
    window.supersessionObserved = true;
    window.start(["/api/dashboard/volume?granularity=month"]);
  });
  release = true;
  pending.splice(0).forEach((fn) => fn());
  await cancels.drain();
  const observed = await cancelPage.evaluate(() => ({
    signal_aborted: window.controllers[0].signal.aborted,
    action_observed: window.supersessionObserved,
  }));
  cancels.markIntentional(1, {
    action: "volume_supersession",
    ...observed,
    superseded_by: 2,
  });
  cancels.assertIntentionalScenario();
  assert.throws(() => cancels.assertNormal(), /normal/);
  assert.equal(cancels.numeric().transport_failures, 1);
  await cancelPage.evaluate(() => fetch("/api/settings").then((r) => r.text()));
  await cancels.drain();
  assert.equal(cancels.numeric().http_failures, 1);
  assert.throws(() => cancels.assertIntentionalScenario(), /unrelated/);
  // A synthetic timeout is transport failure, not HTTP 500 or intentional abort.
  await cancelPage.route("**/api/settings?timeout=1", (route) =>
    route.abort("timedout"),
  );
  await cancelPage.evaluate(() =>
    fetch("/api/settings?timeout=1").catch(() => {}),
  );
  await cancels.drain();
  assert.equal(cancels.numeric().timeouts, 1);
  assert.throws(() => cancels.assertNormal(), /normal/);
  cancels.close();
  await cancelPage.close();
  release = false;
  const leavePage = await browser.newPage();
  const leaving = new RequestLedger(leavePage);
  await leavePage.goto(base);
  leaving.begin("scope", panelExpectations("scope"));
  await leavePage.evaluate(
    (urls) => {
      window.start(urls);
    },
    Object.values(endpoints).filter((p) => p !== "/api/status"),
  );
  await leavePage.waitForFunction(() => window.controllers.length === 8);
  await leavePage.evaluate(() => {
    window.controllers.forEach((c) => c.abort());
    window.unmountObserved = true;
    document.body.innerHTML = '<textarea aria-label="Chat input"></textarea>';
  });
  await leaving.drain();
  const leaveEvidence = await leavePage.evaluate(() => ({
    action_observed: window.unmountObserved,
    signals: window.controllers.map((c) => c.signal.aborted),
  }));
  for (const [i, row] of leaving.rows.entries())
    leaving.markIntentional(row.id, {
      action: "dashboard_unmount",
      action_observed: leaveEvidence.action_observed,
      signal_aborted: leaveEvidence.signals[i],
    });
  leaving.assertIntentionalScenario();
  assert.throws(() => leaving.assertNormal(), /normal/);
  assert.equal(leaving.numeric().transport_failures, 8);
  assert.ok(await leavePage.getByLabel("Chat input").isEnabled());
  release = true;
  pending.splice(0).forEach((fn) => fn());
  leaving.close();
  await leavePage.close();
  console.log(
    JSON.stringify({
      summaryCanvasControls: true,
      restoredChatControls: true,
      chatUnmountAbortLedger: true,
      bodyAndRenderedBarrier: true,
      exactEight: true,
      explicitSupersession: true,
      rawAbortRetained: true,
      http500Rejected: true,
      transportTimeoutRejected: true,
      normalZeroErrorsPreserved: true,
    }),
  );
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
