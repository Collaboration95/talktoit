import { execFile } from "node:child_process";
import { isDeepStrictEqual, promisify } from "node:util";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import {
  comparisonOracle,
  equal,
  near,
  questions,
  requireCriterion,
  rideRouteParts,
  routePartsOracle,
  withinViewport,
  zeroMissingOracle,
} from "./contracts.mjs";
import {
  assertLaunchedBrowser,
  browserErrorFailureCode,
  buildBrowserRuntime,
  classifyWebkitCancelledFetch,
  mergeWebkitCancelledFetchCode,
  parseBrowserArg,
} from "./engine.mjs";

const [phase, base, privateDir, artifacts, python, ...browserArgs] =
  process.argv.slice(2);
const { name: browserName, engine: browserEngine } =
  parseBrowserArg(browserArgs);
const execute = promisify(execFile);
const criteria = {};
let current = "browser-start";
let page;
let context;
let browser;
let exit = 1;
let chatPosts = 0;
let conversationPosts = 0;
const errors = { page: 0, console: 0, external: 0, request: 0, http: 0 };
let webkitCancelledRequestCode;

async function criterion(name, action) {
  current = name;
  console.log(JSON.stringify({ checking: name }));
  await action();
  criteria[name] = true;
}

async function json(path) {
  const response = await context.request.get(base + path);
  equal(response.status(), 200, "http-oracle-status");
  return response.json();
}

async function until(predicate, name, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(name);
}

async function visible(text) {
  await page.getByText(text, { exact: true }).first().waitFor();
}

async function shot(name, { fullPage = true } = {}) {
  await page.evaluate(() => document.fonts.ready);
  // Visual settling only; never used to establish data/job readiness or timings.
  await page.waitForTimeout(300);
  const dimensions = await page.evaluate(() => ({
    width: innerWidth,
    scrollWidth: document.documentElement.scrollWidth,
  }));
  // Layout failures are accumulated so cancellation/restart still run. They
  // remain failing criteria and make the final command fail; none is waived.
  try {
    withinViewport(dimensions, page.viewportSize().width);
    criteria[`layout-${name}`] = true;
  } catch {
    criteria[`layout-${name}`] = false;
    console.log(
      JSON.stringify({
        failed: `layout-${name}`,
        code: "document-horizontal-overflow",
      }),
    );
  }
  await page.screenshot({
    path: join(artifacts, `${name}.png`),
    fullPage,
  });
}

async function tab(name) {
  await page
    .getByRole("navigation")
    .getByRole("button", { name, exact: true })
    .click();
}

const mainTabs = ["Chat", "Dashboard", "Diagnostics", "Settings"];

function boxesOverlap(a, b, tolerance = 1) {
  return (
    a.x < b.x + b.width - tolerance &&
    b.x < a.x + a.width - tolerance &&
    a.y < b.y + b.height - tolerance &&
    b.y < a.y + a.height - tolerance
  );
}

async function assertPhoneNav(activeTab, stage) {
  const viewport = page.viewportSize();
  const nav = page.getByRole("navigation", { name: "Main", exact: true });
  await nav.first().waitFor({ state: "visible" });
  equal(await nav.count(), 1, `${stage}-nav-single`);
  const buttons = nav.getByRole("button");
  equal(await buttons.count(), mainTabs.length, `${stage}-nav-count`);
  const navBox = await nav.boundingBox();
  requireCriterion(
    Boolean(
      navBox &&
        navBox.width > 0 &&
        navBox.height >= 44 &&
        navBox.x >= -0.5 &&
        navBox.x + navBox.width <= viewport.width + 0.5 &&
        navBox.y >= viewport.height / 2 &&
        navBox.y + navBox.height <= viewport.height + 0.5 &&
        viewport.height - (navBox.y + navBox.height) <= 2,
    ),
    `${stage}-nav-bounds`,
  );
  const boxes = [];
  for (const label of mainTabs) {
    const item = nav.getByRole("button", { name: label, exact: true });
    await item.waitFor({ state: "visible" });
    equal(
      await item.getAttribute("aria-current"),
      label === activeTab ? "page" : null,
      `${stage}-nav-aria-current`,
    );
    const box = await item.boundingBox();
    requireCriterion(
      Boolean(
        box &&
          box.width >= 44 &&
          box.height >= 44 &&
          box.x >= -0.5 &&
          box.x + box.width <= viewport.width + 0.5 &&
          box.y >= navBox.y - 0.5 &&
          box.y >= viewport.height / 2 &&
          box.y + box.height <= viewport.height + 0.5,
      ),
      `${stage}-nav-target-bounds`,
    );
    const hitCenter = await item.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      const hit = document.elementFromPoint(
        rect.left + rect.width / 2,
        rect.top + rect.height / 2,
      );
      return Boolean(hit && (el === hit || el.contains(hit)));
    });
    requireCriterion(hitCenter, `${stage}-nav-hit-test`);
    boxes.push(box);
  }
  for (let i = 1; i < boxes.length; i += 1) {
    requireCriterion(
      boxes[i].x >= boxes[i - 1].x + boxes[i - 1].width - 1 &&
        Math.abs(boxes[i].y - boxes[0].y) <= 2,
      `${stage}-nav-order`,
    );
  }
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      requireCriterion(
        !boxesOverlap(boxes[i], boxes[j]),
        `${stage}-nav-targets-clear`,
      );
    }
  }
  return nav;
}

async function assertControlClearOfNav(
  target,
  stage,
  { requireFocused = false } = {},
) {
  const viewport = page.viewportSize();
  const nav = page.getByRole("navigation", { name: "Main", exact: true });
  equal(await nav.count(), 1, `${stage}-nav-single`);
  const [targetBox, navBox] = await Promise.all([
    target.boundingBox(),
    nav.boundingBox(),
  ]);
  requireCriterion(
    Boolean(
      targetBox &&
        targetBox.width > 0 &&
        targetBox.height > 0 &&
        targetBox.x >= -0.5 &&
        targetBox.x + targetBox.width <= viewport.width + 0.5 &&
        targetBox.y >= -0.5 &&
        targetBox.y + targetBox.height <= viewport.height + 0.5,
    ),
    `${stage}-in-viewport`,
  );
  requireCriterion(
    Boolean(navBox) && !boxesOverlap(targetBox, navBox),
    `${stage}-clear-of-nav`,
  );
  const clear = await target.evaluate((el, needFocus) => {
    if (needFocus && el !== document.activeElement) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const inset = Math.min(6, Math.max(1, rect.height / 4));
    const cx = rect.left + rect.width / 2;
    const sampleYs = [
      rect.top + inset,
      rect.top + rect.height / 2,
      rect.bottom - inset,
    ];
    return sampleYs.every((y) => {
      const hit = document.elementFromPoint(cx, y);
      return Boolean(hit && (el === hit || el.contains(hit)));
    });
  }, requireFocused);
  requireCriterion(clear, `${stage}-unobscured`);
}

async function settings() {
  await tab("Settings");
  await page
    .getByRole("heading", { name: "Settings & data controls", exact: true })
    .waitFor();
  await page.getByLabel("Apple Health export file", { exact: true }).waitFor();
  await until(
    async () =>
      !(await page
        .getByText("Checking active imports…", { exact: true })
        .isVisible()),
    "import-discovery",
  );
}

async function upload(filename, includeRoutes = false) {
  const previous = new Set((await json("/api/imports")).map((job) => job.id));
  const archive = filename.endsWith(".zip");
  await page
    .getByLabel("Apple Health export file", { exact: true })
    .setInputFiles(join(privateDir, filename));
  if (archive) {
    const consent = page.getByRole("checkbox", { name: "Include GPS routes" });
    await consent.waitFor();
    equal(await consent.isChecked(), false, "routes-default-off");
    if (includeRoutes) await consent.check();
  }
  const [response] = await Promise.all([
    page.waitForResponse(
      (r) =>
        new URL(r.url()).pathname === "/api/imports" &&
        r.request().method() === "POST",
    ),
    page.getByRole("button", { name: "Import health data", exact: true }).click(),
  ]);
  equal(response.status(), 202, "native-upload-status");
  if (archive) {
    const params = new URL(response.url()).searchParams;
    equal(params.get("filename"), "export.zip", "archive-name-omitted");
    equal(
      params.get("include_routes"),
      includeRoutes ? "true" : null,
      "route-consent-parameter",
    );
  }
  // Chromium may evict POST bodies from its inspector cache. The public job
  // list is durable and independent of DevTools' response body retention.
  const created = (await json("/api/imports")).filter(
    (job) => !previous.has(job.id),
  );
  equal(created.length, 1, "one-new-upload-job");
  equal(
    created[0].filename,
    archive ? "export.zip" : filename,
    "native-upload-filename",
  );
  return created[0];
}

async function finished(job, state) {
  return until(
    async () => {
      const result = await json(`/api/imports/${job.id}`);
      if (["failed", "succeeded"].includes(result.state)) {
        equal(result.state, state, "terminal-job-state");
        return result;
      }
      return false;
    },
    "import-terminal-timeout",
    60000,
  );
}

async function cli(question) {
  const { stdout } = await execute(
    python,
    [
      fileURLToPath(new URL("./cli.py", import.meta.url)),
      "--question",
      question,
      "--json",
      "--cache-mode",
      "fresh",
    ],
    {
      env: process.env,
      timeout: 30000,
      maxBuffer: 4 * 1024 * 1024,
    },
  );
  return JSON.parse(stdout);
}

async function denials() {
  try {
    return await readFile(join(privateDir, "denials"), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return "";
    throw error;
  }
}

const isChatPost = (request) =>
  request.method() === "POST" &&
  new URL(request.url()).pathname === "/api/chat";
const isConversationPost = (request) =>
  request.method() === "POST" &&
  new URL(request.url()).pathname === "/api/conversations";
const button = (name) => page.getByRole("button", { name, exact: true });
const chatInput = () =>
  page.getByLabel("Ask a question about your health data", { exact: true });

function assertPinnedWorkoutLink(href, baseUrl, workout, dataset, prefix) {
  requireCriterion(
    typeof href === "string" && href.length > 0,
    `${prefix}-href-required`,
  );
  const destination = new URL(href, baseUrl);
  const id = destination.searchParams.get("workout");
  const fingerprint = destination.searchParams.get("workout_fp");
  const pin = destination.searchParams.get("workout_ds");
  requireCriterion(
    Boolean(id && fingerprint && pin && /^ds_/.test(pin)),
    `${prefix}-pinned-link-required`,
  );
  equal(
    [destination.searchParams.get("tab"), id, fingerprint, pin],
    [
      "workouts",
      String(workout.workout_id),
      workout.workout_fingerprint,
      dataset,
    ],
    `${prefix}-pinned-target`,
  );
  return { destination, id, fingerprint, pin };
}

async function assertGuardedChat(conversationResponse, chatRequest, question, identity, stage) {
  equal(conversationResponse.status(), 200, `${stage}-conversation-status`);
  const conversationRequest = conversationResponse.request().postDataJSON();
  equal(conversationRequest?.title, question, `${stage}-conversation-title`);
  const conversationId = (await conversationResponse.json())?.id;
  equal(
    conversationRequest?.expected_dataset_version_id,
    identity,
    `${stage}-conversation-dataset-guard`,
  );
  requireCriterion(
    typeof conversationId === "string" && conversationId.length > 0,
    `${stage}-conversation-id`,
  );
  equal(
    [
      chatRequest?.question,
      chatRequest?.conversation_id,
      chatRequest?.parent_turn_id ?? null,
      chatRequest?.expected_dataset_version_id ?? null,
    ],
    [question, conversationId, null, null],
    `${stage}-chat-request-contract`,
  );
}

async function sendChat(question, template) {
  const input = chatInput();
  if (question !== null) await input.fill(question);
  // Keyboard or button submission exercises the actual form, not a direct API call.
  const [response] = await Promise.all([
    page.waitForResponse((r) => isChatPost(r.request())),
    question === null ? button("Ask").click() : input.press("Enter"),
  ]);
  equal(response.status(), 200, "browser-chat-status");
  const body = await response.json();
  equal(body.template_id, template, "browser-chat-template");
  return { body, request: response.request().postDataJSON() };
}

async function ask(question, template, heading) {
  const priorDenials = await denials();
  await button("New conversation").click();
  const { body } = await sendChat(question, template);
  await page
    .getByRole("paragraph")
    .filter({ hasText: question })
    .first()
    .waitFor();
  await page
    .getByRole("button", { name: "Hide answer details", exact: true })
    .waitFor();
  if (heading)
    await page.getByRole("heading", { name: heading, exact: true }).waitFor();
  else if (body.narrative) await visible(body.narrative);
  const independent = await cli(question);
  equal(body.data, independent.data, "cli-browser-http-data-parity");
  equal(
    body.metadata.dataset_version_id,
    independent.metadata.dataset_version_id,
    "cli-browser-http-identity",
  );
  const status = await json("/api/status");
  equal(
    body.metadata.dataset_version_id,
    status.dataset.id,
    "answer-current-dataset",
  );
  const bodyText = await page.locator("body").innerText();
  requireCriterion(bodyText.includes(question), "original-question-visible");
  requireCriterion(
    !/SELECT\s|Traceback|tool_name|"template_id"|"arguments"/.test(bodyText),
    "no-implementation-leak",
  );
  const newDenials = (await denials()).slice(priorDenials.length);
  if (question === "What should I eat?") {
    requireCriterion(
      /^(provider\n)+$/.test(newDenials),
      "open-planning-denied-before-provider-execution",
    );
  } else {
    equal(newDenials, "", "recognized-questions-never-attempt-inference");
  }
  return body;
}

async function active(job) {
  const latest = await until(async () => {
    const value = await json(`/api/imports/${job.id}`);
    requireCriterion(
      value.state !== "succeeded" && value.state !== "failed",
      "real-import-ended-before-action",
    );
    return value.state === "running" && value.started_at ? value : false;
  }, "real-import-running");
  equal(latest.progress, 0, "no-invented-import-progress");
  await page
    .getByRole("button", { name: "Cancel import", exact: true })
    .waitFor();
  await page
    .getByRole("status")
    .filter({ hasText: `${job.filename} · Running` })
    .waitFor();
  return latest;
}

async function journey() {
  let identity;
  let lastRun;
  let dashboardSteps;
  async function assertFooterLabel(label, stage, oneLine = false) {
    const issue = await page.getByRole("region", { name: "Chat", exact: true }).evaluate((chat, [expected, singleLine]) => {
      const root = [...chat.querySelectorAll(".tti-answer-actions .tti-answer-footer")].at(-1);
      const summaries = root?.querySelectorAll(":scope > details > summary");
      if (summaries?.length !== 1) return "disclosure";
      const el = summaries[0], box = el.getBoundingClientRect(), fBox = root.getBoundingClientRect(), st = getComputedStyle(el);
      if (st.visibility !== "visible" || Number(st.opacity) <= 0 || box.width <= 0 || box.height <= 0) return "hidden";
      if (el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1 || box.right > fBox.right + 1) return "clipped";
      const oneBand = (rs) => rs.length > 0 &&
        rs.every((r) => Math.abs(r.top + r.bottom - rs[0].top - rs[0].bottom) <= Math.max(2, Math.min(r.height, rs[0].height)));
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT), range = document.createRange(), words = [], rects = [];
      for (let n; (n = walker.nextNode()); ) {
        const p = n.parentElement, ps = p && !p.closest("svg") && getComputedStyle(p);
        if (!ps || ps.display === "none" || ps.visibility !== "visible") continue;
        for (const m of (n.nodeValue ?? "").matchAll(/\S+/g)) {
          range.setStart(n, m.index);
          range.setEnd(n, m.index + m[0].length);
          const wr = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
          if (!oneBand(wr)) return wr.length ? "word-wrap" : "empty-word";
          if (wr.some((r) => r.left < box.left - 1 || r.right > box.right + 1 || r.top < box.top - 1 || r.bottom > box.bottom + 1)) return "clipped";
          words.push(m[0]);
          rects.push(...wr);
        }
      }
      if (!words.length || words.join(" ") !== expected) return "label";
      if (singleLine && !oneBand(rects)) {
        const a = root.querySelector(":scope > .tti-answer-footer-actions")?.getBoundingClientRect();
        const right = a && a.width > 0 && a.top < box.bottom && a.bottom > box.top ? a.left : fBox.right;
        const svgW = el.querySelector("svg")?.getBoundingClientRect().width ?? 0;
        if (right - box.left >= rects.reduce((s, r) => s + r.width, 0) + svgW + Math.max(...rects.map((r) => r.height)) * (words.length + 2)) return "line-wrap";
      }
    }, [label, oneLine]);
    requireCriterion(!issue, `${stage}-${issue}`);
  }
  await criterion("empty-onboarding-keyboard-settings", async () => {
    const originalViewport = page.viewportSize();
    requireCriterion(Boolean(originalViewport), "onboarding-original-viewport");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(base + "/?tab=chat");
    equal(
      (await json("/api/status")).readiness,
      "no_active_import",
      "empty-state-oracle",
    );
    const chat = page.getByRole("region", { name: "Chat", exact: true });
    await chat
      .getByRole("heading", { name: "Import Apple Health data", exact: true })
      .waitFor();
    const open = chat.getByRole("button", {
      name: "Import in Settings",
      exact: true,
    });
    await open.waitFor();
    equal(
      await chat.getByRole("button").count(),
      1,
      "unique-import-welcome-cta",
    );
    equal(await chatInput().count(), 0, "welcome-no-empty-ask-input");
    equal(await button("Ask").count(), 0, "welcome-no-empty-ask-button");
    await chat
      .getByText(
        /GPS routes are optional\. With a ZIP, check Include GPS routes before importing\./,
      )
      .waitFor();
    equal(
      page.viewportSize(),
      { width: 390, height: 844 },
      "onboarding-chat-phone-viewport-size",
    );
    equal(
      await page.evaluate(() => window.scrollY),
      0,
      "onboarding-chat-phone-scroll-top",
    );
    await shot("onboarding-chat-phone-viewport", { fullPage: false });
    await assertPhoneNav("Chat", "onboarding-chat-phone-viewport");
    const openBox = await open.boundingBox();
    requireCriterion(
      Boolean(openBox && openBox.width >= 44 && openBox.height >= 44),
      "onboarding-chat-cta-target-size",
    );
    await assertControlClearOfNav(open, "onboarding-chat-cta");
    await open.focus();
    await page.keyboard.press("Enter");
    await page
      .getByRole("heading", { name: "Settings & data controls", exact: true })
      .waitFor();
    await page
      .getByLabel("Apple Health export file", { exact: true })
      .waitFor();
    await visible("No health dataset has been imported yet.");
    equal(
      new URL(page.url()).searchParams.get("tab"),
      "settings",
      "welcome-opens-settings-url",
    );
    equal(chatPosts, 0, "welcome-no-chat-post");
    equal(conversationPosts, 0, "welcome-no-conversation-post");
    equal(
      (await json("/api/conversations")).length,
      0,
      "welcome-no-orphan-conversation",
    );
    await until(
      async () =>
        !(await page
          .getByText("Checking active imports…", { exact: true })
          .isVisible()),
      "import-discovery",
    );
    requireCriterion(
      await page
        .getByLabel("Apple Health export file", { exact: true })
        .isVisible(),
      "onboarding-settings-export-control-rendered",
    );
    equal(
      page.viewportSize(),
      { width: 390, height: 844 },
      "onboarding-settings-phone-viewport-size",
    );
    equal(
      await page.evaluate(() => window.scrollY),
      0,
      "onboarding-settings-phone-scroll-top",
    );
    const assertImport = async (stage, checkFocus = false) => {
      const file = page.getByLabel("Apple Health export file", { exact: true });
      const sub = button("Import health data");
      equal([await file.count(), await sub.count()], [1, 1], `${stage}-single`);
      requireCriterion(await file.isEnabled(), `${stage}-export-enabled`);
      requireCriterion(await sub.isVisible(), `${stage}-import-visible`);
      requireCriterion(await sub.isDisabled(), `${stage}-import-disabled`);
      await assertControlClearOfNav(file, `${stage}-export-input`);
      const issue = await file.evaluate((el, needFocus) => {
        const main = document.querySelector("main#content");
        const all = (s) => (main ? [...main.querySelectorAll(s)] : []);
        const [face, extra] = all(".tti-import-picker-face");
        if (!main || extra || face?.parentNode !== el.parentNode) return "face";
        const styleOf = (node) => getComputedStyle(node);
        const rectOf = (node) => node.getBoundingClientRect();
        const eq = (a, b, ks) => ks.every((k) => Math.abs(a[k] - b[k]) <= 0.5);
        const [r, fr] = [rectOf(el), rectOf(face)];
        const [es, fs] = [styleOf(el), styleOf(face)];
        const box = rectOf(el.closest(".tti-settings-import") ?? el.parentNode);
        const vis = (n) => rectOf(n).height > 0 && styleOf(n).visibility !== "hidden";
        const acts = "a[href],button,input,select,textarea,summary";
        const first = all(acts).find((n) => !n.matches(":disabled") && vis(n));
        if (el.type !== "file" || el.files?.length !== 0) return "input";
        if (el.closest("[inert],[aria-hidden='true']")) return "input-inert";
        if (r.width < 44 || r.height < 44 || first !== el) return "target";
        if (!eq(r, box, ["left", "right"]) || el.tabIndex < 0) return "width";
        if (es.visibility !== "visible" || parseFloat(es.opacity) !== 0) {
          return "input-opacity";
        }
        if (face.getAttribute("aria-hidden") !== "true") return "face-aria";
        if (face.textContent?.trim() !== "Choose file") return "face-text";
        const faceVis =
          fs.display !== "none" &&
          fs.visibility === "visible" &&
          parseFloat(fs.opacity) > 0;
        if (!faceVis) return "hidden";
        if (fs.pointerEvents !== "none") return "face-pointer";
        if (!eq(r, fr, ["left", "top", "right", "bottom"])) return "face-rect";
        const clipped =
          face.scrollWidth > face.clientWidth + 1 ||
          face.scrollHeight > face.clientHeight + 1;
        if (clipped) return "face-clip";
        for (let a = face.parentElement; a; a = a === main ? null : a.parentElement) {
          const [as, ar] = [styleOf(a), rectOf(a)];
          const bw = (p) => parseFloat(as[p]) || 0;
          const clipX =
            as.overflowX !== "visible" &&
            (fr.left < ar.left + bw("borderLeftWidth") - 0.5 ||
              fr.right > ar.right - bw("borderRightWidth") + 0.5);
          const clipY =
            as.overflowY !== "visible" &&
            (fr.top < ar.top + bw("borderTopWidth") - 0.5 ||
              fr.bottom > ar.bottom - bw("borderBottomWidth") + 0.5);
          if (clipX || clipY) return "face-clip";
        }
        const ix = Math.min(12, Math.max(1, fr.width / 4));
        const cy = fr.top + fr.height / 2;
        const hitOk = [fr.left + ix, fr.right - ix].every(
          (x) => document.elementFromPoint(x, cy) === el,
        );
        if (!hitOk) return "input-hit";
        if (!needFocus) return null;
        const [title, extraTitle] = all(".tti-settings-view h2.tti-settings-title");
        const titleOk =
          !extraTitle && title?.textContent?.trim() === "Settings & data controls";
        if (document.activeElement !== main || !titleOk) return "focus-main";
        const isVisibleColor = (color) => {
          const v = color.trim().toLowerCase();
          if (!v || v === "transparent") return false;
          const alpha =
            v.match(/^(?:rgba|hsla)\([^,]+,[^,]+,[^,]+,\s*([0-9]*\.?[0-9]+)%?\s*\)$/) ??
            v.match(/\/\s*([0-9]*\.?[0-9]+)%?\s*\)$/);
          return !alpha || parseFloat(alpha[1]) > 0;
        };
        const hasOutline = (node) => {
          const s = styleOf(node);
          const on =
            Boolean(s.outlineStyle) && !["none", "hidden"].includes(s.outlineStyle);
          return on && parseFloat(s.outlineWidth) > 0 && isVisibleColor(s.outlineColor);
        };
        const supportsHas =
          typeof CSS !== "undefined" &&
          typeof CSS.supports === "function" &&
          CSS.supports("selector(:has(*))");
        if (supportsHas) {
          if (hasOutline(main)) return "focus-main-outline";
          return hasOutline(title) ? null : "focus-heading-outline";
        }
        return hasOutline(main) ? null : "focus-indicator";
      }, checkFocus);
      requireCriterion(!issue, `${stage}-${issue}`);
    };
    await assertImport("onboarding-settings-phone", true);
    await shot("onboarding-settings-phone-viewport", { fullPage: false });
    await assertPhoneNav("Settings", "onboarding-settings-phone-viewport");
    await page.setViewportSize(originalViewport);
    equal(
      page.viewportSize(),
      originalViewport,
      "onboarding-settings-desktop-viewport-restored",
    );
    await shot("onboarding-settings-desktop");
    await assertImport("onboarding-settings-desktop");
  });
  await criterion("native-xml-upload-known-values-identity", async () => {
    const job = await upload("sample.xml");
    const terminal = await finished(job, "succeeded");
    equal(terminal.progress, 100, "successful-job-progress");
    await page
      .getByRole("status")
      .filter({ hasText: "sample.xml · Succeeded" })
      .waitFor();
    const status = await json("/api/status");
    equal(status.readiness, "ready", "import-ready");
    equal(
      [status.dataset.coverage_start, status.dataset.coverage_end],
      ["2026-06-01", "2026-06-10"],
      "sample-coverage",
    );
    equal(status.dataset.counts.workouts, 3, "sample-workout-count");
    identity = status.dataset.id;
    requireCriterion(/^ds_/.test(identity), "dataset-identity");
    const steps = await json(
      "/api/dashboard/steps?start=2026-06-01&end=2026-06-10&granularity=day",
    );
    near(
      steps.series.reduce((sum, point) => sum + (point.value ?? 0), 0),
      90954,
      "sample-step-total",
    );
    dashboardSteps = steps.series;
  });
  await criterion("first-steps-starter-keyboard-import-parity", async () => {
    const question = "Show my daily steps this month";
    const priorDenials = await denials();
    const before = [chatPosts, conversationPosts];
    const chat = page.getByRole("region", { name: "Chat", exact: true });
    const starters = chat.getByRole("region", { name: "Try asking", exact: true });
    const starter = starters.getByRole("button", { name: question, exact: true });
    const input = chatInput();
    await page.setViewportSize({ width: 390, height: 844 });
    await tab("Chat");
    await starter.waitFor();
    equal(await input.inputValue(), "", "starter-first-composer-empty");
    const periodNote = starters.getByText("This month · 1–10 Jun 2026", { exact: true });
    await periodNote.waitFor({ state: "visible" });
    equal(await periodNote.count(), 1, "starter-period-note-single");
    requireCriterion(await periodNote.isVisible(), "starter-period-note-visible");
    const periodNoteId = await periodNote.getAttribute("id");
    const describedBy = (await starter.getAttribute("aria-describedby"))
      ?.trim()
      .split(/\s+/)
      .filter(Boolean) ?? [];
    requireCriterion(
      typeof periodNoteId === "string" &&
        periodNoteId.length > 0 &&
        describedBy.includes(periodNoteId),
      "starter-period-note-describedby",
    );
    await shot("steps-starter-phone");
    await shot("steps-starter-phone-viewport", { fullPage: false });
    await assertPhoneNav("Chat", "steps-starter-phone");

    await input.fill("Keep this draft");
    await until(() => starter.isDisabled(), "starter-disabled-while-typing");
    equal(await input.inputValue(), "Keep this draft", "starter-preserves-text");
    await assertControlClearOfNav(input, "steps-starter-composer", {
      requireFocused: true,
    });
    await assertControlClearOfNav(button("Ask"), "steps-starter-ask");
    const draft = "Keep this draft";
    const [newChat, restore, discard] = ["New conversation", "Restore draft", "Discard draft"].map(button);
    const oneReady = async (l) => (await l.count()) === 1 && (await l.isVisible()) && (await l.isEnabled());
    await newChat.waitFor({ state: "visible" });
    await newChat.focus();
    await assertControlClearOfNav(newChat, "steps-starter-new-chat", { requireFocused: true });
    await page.keyboard.press("Enter");
    await until(async () =>
      (await input.inputValue()) === "" && (await oneReady(restore)) && (await oneReady(discard)),
      "starter-held-draft-ready",
    );
    requireCriterion(
      await starters.getByRole("button").evaluateAll((ns) => ns.length > 0 && ns.every((n) => n.disabled)),
      "starter-disabled-while-held",
    );
    const [discardBox, restoreBox] = [await discard.boundingBox(), await restore.boundingBox()];
    for (const [control, box, stage, focusFirst] of [
      [discard, discardBox, "steps-starter-discard-draft", false],
      [restore, restoreBox, "steps-starter-restore-draft", true],
    ]) {
      if (focusFirst) await control.focus();
      requireCriterion(Boolean(box && box.width >= 44 && box.height >= 44), `${stage}-target`);
      await assertControlClearOfNav(control, stage, { requireFocused: focusFirst });
    }
    requireCriterion(!boxesOverlap(discardBox, restoreBox), "steps-starter-held-buttons-clear");
    await page.keyboard.press("Enter");
    await until(async () =>
      (await input.inputValue()) === draft &&
      (await restore.count()) + (await discard.count()) + (await chat.getByRole("status").count()) === 0,
      "starter-held-draft-restored",
    );
    equal(
      await input.evaluate((f) => [f === document.activeElement, f.value, f.selectionStart, f.selectionEnd]),
      [true, draft, draft.length, draft.length],
      "starter-restored-draft-focus",
    );
    equal([chatPosts, conversationPosts], before, "starter-held-draft-no-posts");
    await assertControlClearOfNav(input, "steps-starter-restored-composer", { requireFocused: true });
    await input.fill("");
    await until(() => starter.isEnabled(), "starter-ready-after-clear");
    equal([chatPosts, conversationPosts], before, "starter-no-premature-send");
    await starter.focus();
    requireCriterion(
      await starter.evaluate((node) => node === document.activeElement),
      "starter-focused",
    );
    await assertControlClearOfNav(starter, "steps-starter-button", {
      requireFocused: true,
    });
    const [created, sent] = await Promise.all([
      page.waitForResponse((r) => isConversationPost(r.request())),
      page.waitForResponse((r) => isChatPost(r.request())),
      page.keyboard.press("Enter"),
    ]);
    await assertGuardedChat(created, sent.request().postDataJSON(), question, identity, "starter");
    equal(sent.status(), 200, "starter-http-status");
    const body = await sent.json();
    const series = body.data?.series;
    equal(
      [body.template_id, body.metadata?.dataset_version_id, body.data?.metric_label,
        body.data?.granularity, body.data?.start_date, body.data?.end_date],
      ["trend_chart", identity, "Steps", "day", "2026-06-01", "2026-06-10"],
      "starter-answer-scope",
    );
    equal(
      series.map(({ bucket }) => bucket),
      Array.from({ length: 10 }, (_, i) => "2026-06-" + String(i + 1).padStart(2, "0")),
      "starter-ten-calendar-days",
    );
    const readings = (points) => points.map(({ bucket, value }) => [bucket, value]);
    equal(readings(series), readings(dashboardSteps), "starter-dashboard-parity");
    await chat.getByRole("paragraph").and(chat.getByText(question, { exact: true })).waitFor();
    const plot = chat.getByRole("slider", { name: "Steps Trend", exact: true });
    await plot.press("Home");
    await until(async () => (await plot.getAttribute("aria-valuenow")) === "0", "starter-first");
    await plot.press("End");
    await until(async () =>
      (await plot.getAttribute("aria-valuenow")) === "9" &&
      (await plot.getAttribute("aria-valuetext")) === "10 Jun 2026: 10,100 steps",
      "starter-last-reading",
    );
    await chat.locator("canvas").waitFor({ state: "visible" });
    await shot("steps-trend-phone-viewport", { fullPage: false });
    await assertPhoneNav("Chat", "steps-trend-phone-viewport");
    const askButton = button("Ask");
    requireCriterion(await input.isVisible(), "steps-trend-composer-visible");
    requireCriterion(await input.isEnabled(), "steps-trend-composer-enabled");
    requireCriterion(await askButton.isVisible(), "steps-trend-ask-visible");
    requireCriterion(await askButton.isDisabled(), "steps-trend-ask-disabled");
    await assertControlClearOfNav(input, "steps-trend-composer");
    await assertControlClearOfNav(askButton, "steps-trend-ask");
    equal(
      await plot.evaluate((node) => [
        node === document.activeElement,
        node.getAttribute("aria-valuenow"),
        node.getAttribute("aria-valuetext"),
      ]),
      [true, "9", "10 Jun 2026: 10,100 steps"],
      "steps-trend-plot-focus-state",
    );
    const terminal = await cli(question);
    requireCriterion(isDeepStrictEqual(body.data, terminal.data), "starter-cli-parity");
    equal(terminal.metadata?.dataset_version_id, identity, "starter-cli-import");
    equal([chatPosts, conversationPosts], before.map((n) => n + 1), "starter-post-count");
    equal(await denials(), priorDenials, "starter-no-provider");
    await page.setViewportSize({ width: 1440, height: 900 });
    await plot.waitFor({ state: "visible" });
    await chat.locator("canvas").waitFor({ state: "visible" });
    await assertFooterLabel("Calculated locally", "steps-trend-desktop-source", true);
    await shot("steps-trend-desktop", { fullPage: false });
  });
  await criterion("first-workout-http-cli-browser", async () => {
    const workout = await ask(questions.workout, "workout_card", "Running");
    lastRun = workout.data;
    near(workout.data.duration_minutes, 45.5, "sample-run-duration");
    await visible("46 min");
    await shot("workout-desktop");
    await page.setViewportSize({ width: 390, height: 844 });
    await shot("workout-phone");
    await shot("workout-phone-viewport", { fullPage: false });
    await assertPhoneNav("Chat", "workout-phone-viewport");
    const input = chatInput();
    const askButton = button("Ask");
    requireCriterion(await input.isVisible(), "workout-composer-visible");
    requireCriterion(await input.isEnabled(), "workout-composer-enabled");
    requireCriterion(await askButton.isVisible(), "workout-ask-visible");
    requireCriterion(await askButton.isDisabled(), "workout-ask-disabled");
    await assertControlClearOfNav(input, "workout-composer");
    await assertControlClearOfNav(askButton, "workout-ask");
  });
  await criterion("workout-preview-draft-focus-and-history", async () => {
    const input = page.getByPlaceholder("Ask about your health data…");
    const link = page.getByRole("link", { name: "Open workout details" });
    const dialog = page.getByRole("dialog", { name: "Workout details" });
    const draft = "Synthetic follow-up draft";
    const chatUrl = page.url();
    const { destination, id, fingerprint } = assertPinnedWorkoutLink(
      await link.getAttribute("href"),
      chatUrl,
      lastRun,
      identity,
      "preview",
    );
    const details = [];
    const track = (request) => {
      const url = new URL(request.url());
      if (url.pathname.startsWith("/api/dashboard/"))
        details.push([
          url.pathname,
          url.searchParams.get("fingerprint"),
          url.searchParams.get("dataset"),
        ]);
    };
    page.on("request", track);
    try {
      await input.fill(draft);
      await link.focus();
      await page.keyboard.press("Enter");
      await dialog
        .getByText("Route could not be read", { exact: true })
        .waitFor();
      equal(page.url(), destination.href, "preview-address");
      equal(
        details,
        [[`/api/dashboard/workouts/${id}`, fingerprint, identity]],
        "only-selected-workout-requested",
      );
      requireCriterion(
        await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth),
        "workout-preview-phone-width",
      );
      const back = dialog.getByRole("button", { name: "Back to chat" });
      requireCriterion(
        await back.evaluate((node) => node === document.activeElement),
        "preview-focus",
      );
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "detached" });
      equal(page.url(), chatUrl, "escape-chat-address");
      requireCriterion(
        await link.evaluate((node) => node === document.activeElement),
        "restore-link-focus",
      );
      await page.goForward();
      await dialog
        .getByText("Route could not be read", { exact: true })
        .waitFor();
      equal(page.url(), destination.href, "forward-preview-address");
      await page.goBack();
      await dialog.waitFor({ state: "detached" });
      equal(page.url(), chatUrl, "back-chat-address");
      equal(await input.inputValue(), draft, "draft-survives-preview");
      await visible("46 min");
      equal(
        details,
        [
          [`/api/dashboard/workouts/${id}`, fingerprint, identity],
          [`/api/dashboard/workouts/${id}`, fingerprint, identity],
        ],
        "forward-loads-only-workout",
      );
      await input.fill("");
    } finally {
      page.off("request", track);
    }
  });
  await criterion(
    "scoped-dashboard-filter-zero-reset-keyboard-route",
    async () => {
      const table = page.getByRole("region", {
        name: "Recent workouts table",
        exact: true,
      });
      const volumeTotals = page.getByRole("group", {
        name: "Training volume totals",
        exact: true,
      });
      const source = page.getByLabel("Filter workouts by source", {
        exact: true,
      });
      const type = page.getByRole("group", { name: "Filter workouts by type" });
      const allVolumeTotals = ["3", "226 min", "53.5 km", "8,100 kJ"];
      const settled = (code) =>
        until(
          async () => (await page.locator('[aria-busy="true"]').count()) === 0,
          code,
        );
      const assertVolume = async (breakdown, totals, code) => {
        await visible(breakdown);
        await volumeTotals.waitFor();
        equal(await volumeTotals.locator("dd").allTextContents(), totals, code);
      };
      const assertRunningScope = async (expectedScope, prefix) => {
        await type
          .getByRole("button", {
            name: "Running 1",
            exact: true,
            pressed: true,
          })
          .waitFor();
        const params = new URL(page.url()).searchParams;
        equal(
          ["start", "end", "activity_type", "source"].map((k) => params.get(k)),
          expectedScope,
          `${prefix}-url-state`,
        );
        await table.waitFor();
        equal(
          await table.locator("tbody tr").count(),
          1,
          `${prefix}-row-count`,
        );
        await table
          .getByRole("button", { name: /5 Jun 2026.*Running/ })
          .waitFor();
        await page
          .getByLabel("Workout journal summary", { exact: true })
          .getByText("Filtered period", { exact: true })
          .waitFor();
        await assertVolume(
          "Activity breakdown (1)",
          ["1", "46 min", "8.5 km", "2,500 kJ"],
          `${prefix}-volume-totals`,
        );
        await settled(`${prefix}-panels-ready`);
      };
      await tab("Dashboard");
      await table.waitFor();
      await assertVolume(
        "Activity breakdown (3)",
        allVolumeTotals,
        "dashboard-initial-volume-totals",
      );
      await settled("dashboard-initial-panels-ready");
      await page
        .getByRole("button", { name: "Latest 7 data days", exact: true })
        .click();
      await until(
        async () =>
          (await page
            .getByLabel("Period start", { exact: true })
            .inputValue()) === "2026-06-04",
        "dataset-anchored-period",
      );
      equal(
        await page.getByLabel("Period end", { exact: true }).inputValue(),
        "2026-06-10",
        "dataset-anchored-end",
      );
      await type.getByRole("button", { name: "All 3", exact: true }).waitFor();
      await table.waitFor();
      await assertVolume(
        "Activity breakdown (3)",
        allVolumeTotals,
        "dashboard-7d-volume-totals",
      );
      await settled("dashboard-7d-panels-ready");
      // The only Strava workout is a ride on June 8. Verify the Running-only
      // list and volume render before picking Strava, then narrow around the run.
      await type
        .getByRole("button", { name: "Running 1", exact: true })
        .click();
      await assertRunningScope(
        ["2026-06-04", "2026-06-10", "Running", null],
        "running-scope",
      );
      await source.selectOption("Strava");
      await visible("No workouts match this scope. Change filters or Reset.");
      await type.getByRole("button", { name: "All 1", exact: true }).waitFor();
      await type
        .getByRole("button", { name: "Running 0", exact: true })
        .waitFor();
      await visible("No matching workouts in this period.");
      await settled("running-strava-panels-ready");
      await page.getByLabel("Period start", { exact: true }).fill("2026-06-01");
      await page.getByLabel("Period end", { exact: true }).fill("2026-06-07");
      await page.getByLabel("Period end", { exact: true }).press("Enter");
      await type.getByRole("button", { name: "All 0", exact: true }).waitFor();
      equal(
        await source.inputValue(),
        "Strava",
        "selected-source-still-visible",
      );
      await visible("No workouts match this scope. Change filters or Reset.");
      await visible("No matching workouts in this period.");
      await settled("scoped-zero-panels-ready");
      const scoped = new URL(page.url()).searchParams;
      equal(
        [
          scoped.get("start"),
          scoped.get("end"),
          scoped.get("activity_type"),
          scoped.get("source"),
        ],
        ["2026-06-01", "2026-06-07", "Running", "Strava"],
        "filter-url-state",
      );
      const oracle = await json(
        "/api/dashboard/workouts?start=2026-06-01&end=2026-06-07&activity_type=Running&source=Strava",
      );
      equal(oracle.workouts.length, 0, "filter-http-zero");
      equal(oracle.filters.total, 0, "filter-total-zero");
      equal(oracle.filters.sources, ["Apple Watch"], "in-range-sources-only");
      await shot("zero-results-phone");
      await source.selectOption("");
      await assertRunningScope(
        ["2026-06-01", "2026-06-07", "Running", null],
        "cleared-source-running",
      );
      equal(
        await source.getByRole("option", { name: "Strava" }).count(),
        0,
        "unselected-out-of-range-source-removed",
      );
      const reset = page.getByRole("button", { name: "Reset", exact: true });
      await reset.focus();
      await page.keyboard.press("Enter");
      await type.getByRole("button", { name: "All 3", exact: true }).waitFor();
      const run = page.getByRole("button", { name: /5 Jun 2026.*Running/ });
      await run.waitFor();
      await assertVolume(
        "Activity breakdown (3)",
        allVolumeTotals,
        "reset-volume-totals",
      );
      await settled("reset-dashboard-panels-ready");
      requireCriterion(
        !new URL(page.url()).searchParams.has("source"),
        "reset-clears-source",
      );
      await shot("dashboard-phone");
      await page.setViewportSize({ width: 1440, height: 900 });
      await shot("dashboard-desktop");
      equal(
        await run.getAttribute("aria-describedby"),
        null,
        "xml-run-no-saved-route-cue",
      );
      equal(
        await table.getByText("GPS route", { exact: true }).count(),
        0,
        "xml-no-saved-route-cue",
      );
      const listUrl = page.url();
      await run.focus();
      await page.keyboard.press("Enter");
      // The XML's run references a GPX that was deliberately not uploaded.
      await visible("Route could not be read");
      await page.getByText(/companion route file is unreadable/).waitFor();
      const expectedRunUrl = new URL(listUrl);
      expectedRunUrl.searchParams.set("workout", String(lastRun.workout_id));
      expectedRunUrl.searchParams.set("workout_fp", lastRun.workout_fingerprint);
      expectedRunUrl.searchParams.set("workout_ds", identity);
      equal(page.url(), expectedRunUrl.href, "dashboard-run-pinned-address");
      await page
        .getByRole("button", { name: "← Back to list", exact: true })
        .click();
      equal(page.url(), listUrl, "dashboard-run-back-address");
      const strength = page.getByRole("button", {
        name: /6 Jun 2026.*Traditional Strength Training/,
      });
      const strengthId = await strength.getAttribute("data-workout-id");
      requireCriterion(
        typeof strengthId === "string" && /^\d+$/.test(strengthId),
        "dashboard-strength-id-required",
      );
      await strength.focus();
      await page.keyboard.press("Enter");
      await visible("No route available");
      await page
        .getByText(/XML uploads do not include companion GPX files/)
        .waitFor();
      const strengthUrl = new URL(page.url());
      equal(
        [
          strengthUrl.searchParams.get("workout"),
          strengthUrl.searchParams.get("workout_ds"),
        ],
        [strengthId, identity],
        "dashboard-strength-pinned-url",
      );
      await shot("route-absence-desktop");
      await page.setViewportSize({ width: 390, height: 844 });
      await shot("route-absence-phone");
      await page
        .getByRole("button", { name: "← Back to list", exact: true })
        .click();
      equal(page.url(), listUrl, "dashboard-strength-back-address");
    },
  );
  await criterion("sleep-union-stages-http-cli-browser-parity", async () => {
    await tab("Chat");
    const sleep = await ask(
      questions.sleep,
      "trend_chart",
      "Sleep records · daily",
    );
    const dashboard = await json(
      "/api/dashboard/sleep?start=2026-06-01&end=2026-06-10&granularity=day",
    );
    equal(sleep.data.series, dashboard.series, "sleep-dashboard-series-parity");
    const values = Object.fromEntries(
      sleep.data.series.map((point) => [point.bucket, point.value]),
    );
    near(values["2026-06-05"], 7.5, "sleep-overlap-union");
    near(values["2026-06-08"], 7, "sleep-known-day");
    near(
      sleep.data.series.reduce((sum, point) => sum + (point.value ?? 0), 0),
      14.5,
      "sleep-union-total",
    );
    equal(values["2026-06-06"], null, "sleep-missing-bucket");
    requireCriterion(
      sleep.narrative.includes("awake and in-bed"),
      "sleep-measurement-disclosure",
    );
    await visible("Records started on 2 of 10 days.");
    await visible(
      "Records are grouped by start date and can include time awake or in bed. This does not measure time asleep.",
    );
    await until(
      async () => (await page.locator("canvas").count()) > 0,
      "sleep-chart-rendered",
    );
    await shot("sleep-phone");
    const stages = await json(
      "/api/dashboard/sleep/stages?start=2026-06-01&end=2026-06-10",
    );
    equal(stages.stage_data_available, true, "sleep-stages-available");
    near(stages.total_asleep_hours, 14.5, "sleep-stage-union");
    requireCriterion(
      Object.values(stages.stages_hours).reduce((a, b) => a + b, 0) <=
        stages.total_asleep_hours,
      "sleep-stage-partition",
    );
    await tab("Dashboard");
    await page
      .getByRole("button", { name: "All available data", exact: true })
      .click();
    await visible("Measured asleep time: 14.5 h");
    await page
      .getByLabel("Measured sleep stage durations", { exact: true })
      .waitFor();
    await shot("sleep-stages-phone");
    await page.setViewportSize({ width: 1440, height: 900 });
    try {
      await page
        .getByLabel("Active dashboard scope", { exact: true })
        .and(page.getByText("Showing 1 Jun 2026 to 10 Jun 2026", { exact: true }))
        .waitFor({ state: "visible" });
      const stepsRegion = page.getByRole("region", { name: "Steps", exact: true });
      await until(
        async () => (await stepsRegion.getAttribute("aria-busy")) === null,
        "dashboard-all-steps-ready",
      );
      await stepsRegion.getByText("65,221", { exact: true }).waitFor({ state: "visible" });
      const rings = page.getByRole("region", { name: /^Activity Rings\b/ });
      await until(
        async () => (await rings.getAttribute("aria-busy")) === null,
        "dashboard-all-summary-ready",
      );
      await rings
        .getByLabel("Activity ring readings", { exact: true })
        .waitFor({ state: "visible" });
      await page
        .getByLabel("Workout journal summary", { exact: true })
        .waitFor({ state: "visible" });
      await shot("dashboard-all-desktop", { fullPage: false });
    } finally {
      await page.setViewportSize({ width: 390, height: 844 });
    }
    await tab("Chat");
    const unsupported = await ask(
      "Why did I sleep badly?",
      "fallback",
      "Not supported yet",
    );
    equal(
      unsupported.data.reason,
      "unsupported",
      "sleep-interpretation-unsupported",
    );
  });
  await criterion("unequal-coverage-comparison-http-cli-browser", async () => {
    const comparison = await ask(
      questions.comparison,
      "comparison",
      "Measured metric comparison",
    );
    comparisonOracle(comparison);
    await visible("Steps per observed day");
    for (const coverage of [
      "3/3 days",
      "7/7 days",
      "2/3 days",
      "3/7 days",
      "1/3 days",
      "2/7 days",
    ])
      await visible(coverage);
    await shot("comparison-phone");
    await page.setViewportSize({ width: 1440, height: 900 });
    await shot("comparison-desktop");
    await page.setViewportSize({ width: 390, height: 844 });
    const missing = await ask(
      questions.missing,
      "comparison",
      "Measured metric comparison",
    );
    requireCriterion(
      missing.data.metrics.every(
        (row) => row.last_value === null && row.delta === null,
      ),
      "comparison-missing-period",
    );
    await visible("0/7 days");
    await shot("missing-comparison-phone");
    const workouts = await ask(
      "Compare my running this month vs last month",
      "comparison",
      "Running comparison",
    );
    const runningSummary =
      "You recorded 1 session (1 Jun 2026 to 10 Jun 2026) and 0 sessions (1 May 2026 to 31 May 2026).";
    equal(
      workouts.narrative,
      `Running · ${runningSummary}`,
      "running-comparison-raw-narrative",
    );
    const runningCard = page
      .getByRole("table", { name: "Running comparison", exact: true })
      .locator("..");
    await runningCard
      .getByRole("heading", { name: "Running comparison", exact: true })
      .waitFor();
    await runningCard
      .getByRole("paragraph")
      .and(runningCard.getByText(runningSummary, { exact: true }))
      .waitFor();
    const sessions = workouts.data.metrics.find(
      (row) => row.label === "Sessions",
    );
    requireCriterion(sessions, "legacy-workout-comparison-present");
    equal(
      [sessions.this_value, sessions.last_value],
      [1, 0],
      "legacy-workout-comparison-values",
    );
  });
  const assertAverageStepsView = async (chat, heading, expectedParagraphs, stage) => {
    await chat.getByRole("heading", { name: heading, exact: true }).waitFor();
    for (const text of expectedParagraphs) {
      await chat.getByRole("paragraph").and(chat.getByText(text, { exact: true })).waitFor();
    }
    const hideDetails = chat.getByRole("button", { name: "Hide answer details", exact: true });
    await hideDetails.waitFor();
    equal(await hideDetails.count(), 1, `${stage}-single-turn`);
    await chat.getByRole("button", { name: "Copy summary", exact: true }).waitFor({ state: "visible" });
    equal(
      await chat.getByRole("button", { name: "Ask about this answer", exact: true }).count(),
      0,
      `${stage}-no-followup-action`,
    );
  };
  await criterion("metric-average-steps-http-cli-browser-restore", async () => {
    const question = "Average daily steps from 2026-06-01 to 2026-06-07";
    const heading = "Average daily steps";
    const chat = page.getByRole("region", { name: "Chat", exact: true });
    const expectedData = {
      metric_id: "steps",
      start_date: "2026-06-01",
      end_date: "2026-06-07",
      total_steps: 60154,
      mean: 60154 / 7,
      observed_days: 7,
      requested_days: 7,
      zero_days: 0,
      value_basis: "observed_day_mean",
    };
    const expectedParagraphs = [
      question,
      "1–7 Jun 2026",
      "8,593 steps per day with usable readings",
      "60,154 steps in total. Based on 7 of 7 days.",
      "Step totals include all sources. Two devices can count the same steps.",
    ];
    const assertAverageView = (stage) =>
      assertAverageStepsView(chat, heading, expectedParagraphs, stage);
    const priorDenials = await denials();
    equal(page.viewportSize(), { width: 390, height: 844 }, "average-steps-phone-viewport");
    const [chatResponse, average] = await Promise.all([
      page.waitForResponse((r) => isChatPost(r.request())),
      ask(question, "metric_average", heading),
    ]);
    const conversationId = chatResponse.request().postDataJSON()?.conversation_id;
    const turnId = average.metadata?.turn_id;
    requireCriterion(
      typeof conversationId === "string" && Boolean(conversationId) &&
        typeof turnId === "string" && Boolean(turnId),
      "average-steps-turn-identity",
    );
    equal(average.template_id, "metric_average", "average-steps-template");
    requireCriterion(isDeepStrictEqual(average.data, expectedData), "average-steps-data");
    await assertAverageView("average-steps-phone");
    await shot("average-steps-phone");
    await shot("average-steps-phone-viewport", { fullPage: false });
    await assertPhoneNav("Chat", "average-steps-phone-viewport");
    await page.setViewportSize({ width: 1440, height: 900 });
    await assertAverageView("average-steps-desktop");
    await shot("average-steps-desktop");
    await page.setViewportSize({ width: 390, height: 844 });
    const beforeRestorePosts = [chatPosts, conversationPosts];
    await settings();
    const turnsUrl = new URL(`/api/conversations/${encodeURIComponent(conversationId)}/turns`, base);
    const [restoredResponse] = await Promise.all([
      page.waitForResponse((r) => {
        const u = new URL(r.url());
        return r.request().method() === "GET" && u.origin === turnsUrl.origin &&
          u.pathname === turnsUrl.pathname && u.search === "";
      }),
      tab("Chat"),
    ]);
    equal(restoredResponse.status(), 200, "average-steps-restore-status");
    const restoredTurns = await restoredResponse.json();
    requireCriterion(
      Array.isArray(restoredTurns) && restoredTurns.length === 1 &&
        typeof restoredTurns[0]?.response_json === "string",
      "average-steps-restore-turn-count",
    );
    const [restoredTurn] = restoredTurns;
    const restoredEnvelope = JSON.parse(restoredTurn.response_json);
    equal(
      [
        restoredTurn.id, restoredTurn.conversation_id, restoredTurn.question, restoredTurn.state,
        restoredEnvelope.template_id, restoredEnvelope.metadata?.turn_id,
        restoredEnvelope.metadata?.dataset_version_id,
      ],
      [turnId, conversationId, question, "completed", "metric_average", turnId, identity],
      "average-steps-restore-turn-identity",
    );
    requireCriterion(
      isDeepStrictEqual(restoredEnvelope.data, expectedData) &&
        isDeepStrictEqual(restoredEnvelope, average),
      "average-steps-restore-envelope",
    );
    await chat.getByRole("heading", { name: "Conversation", exact: true }).waitFor();
    await assertAverageView("average-steps-restored");
    await chat.getByLabel("Ask a question about your health data", { exact: true }).waitFor({ state: "visible" });
    equal(
      await chat.getByRole("region", { name: "Read-only conversation", exact: true }).count(),
      0,
      "average-steps-restore-editable",
    );
    equal(page.viewportSize(), { width: 390, height: 844 }, "average-steps-restore-viewport");
    equal([chatPosts, conversationPosts], beforeRestorePosts, "average-steps-restore-no-posts");
    equal(await denials(), priorDenials, "average-steps-no-provider-calls");
  });
  await criterion("dashboard-average-steps-draft-handoff-keyboard", async () => {
    const question = "Average daily steps from 4 Jun 2026 to 10 Jun 2026";
    const heading = "Average daily steps";
    const rangeLabel = "4–10 Jun 2026";
    const filterKeys = ["start", "end", "activity_type", "source"];
    const chat = page.getByRole("region", { name: "Chat", exact: true });
    const input = chatInput();
    const expectedData = {
      metric_id: "steps",
      start_date: "2026-06-04",
      end_date: "2026-06-10",
      total_steps: 65221,
      mean: 65221 / 7,
      observed_days: 7,
      requested_days: 7,
      zero_days: 0,
      value_basis: "observed_day_mean",
    };
    const expectedParagraphs = [
      question,
      "4–10 Jun 2026",
      "9,317 steps per day with usable readings",
      "65,221 steps in total. Based on 7 of 7 days.",
      "Step totals include all sources. Two devices can count the same steps.",
    ];
    const priorDenials = await denials();
    const beforePosts = [chatPosts, conversationPosts];
    equal(page.viewportSize(), { width: 390, height: 844 }, "dashboard-average-phone-viewport");
    const newChat = button("New conversation");
    await newChat.waitFor();
    await newChat.focus();
    await page.keyboard.press("Enter");
    await input.waitFor({ state: "visible" });
    await until(
      async () =>
        (await input.inputValue()) === "" &&
        (await chat.getByRole("button", { name: "Hide answer details", exact: true }).count()) === 0,
      "dashboard-average-empty-composer",
    );
    equal(await button("Restore draft").count(), 0, "dashboard-average-no-held-draft-before");

    await tab("Dashboard");
    const reset = button("Reset");
    await reset.waitFor();
    // Prior Dashboard checks selected "All available data"; clear carried URL filters first.
    if (filterKeys.some((key) => new URL(page.url()).searchParams.has(key))) {
      await reset.click();
    }
    await until(
      () => filterKeys.every((key) => !new URL(page.url()).searchParams.has(key)),
      "dashboard-average-unfiltered-url",
    );
    await visible("Imported coverage: 1 Jun 2026 to 10 Jun 2026");

    const stepsRegion = page.getByRole("region", { name: "Steps", exact: true });
    const range = stepsRegion.getByText(rangeLabel, { exact: true });
    await range.waitFor({ state: "visible" });
    await until(
      async () => (await stepsRegion.getAttribute("aria-busy")) === null,
      "dashboard-average-steps-ready",
    );
    const draftButtons = stepsRegion.getByRole("button", { name: /Draft in Chat/ });
    await draftButtons.first().waitFor({ state: "visible" });
    equal(await draftButtons.count(), 1, "dashboard-average-single-draft-action");
    const draftAction = draftButtons.first();
    await draftAction
      .getByText("Average steps per day with usable readings", { exact: true })
      .waitFor({ state: "visible" });
    const rangeId = await range.getAttribute("id");
    const describedBy = (await draftAction.getAttribute("aria-describedby"))
      ?.trim()
      .split(/\s+/)
      .filter(Boolean) ?? [];
    requireCriterion(
      typeof rangeId === "string" && rangeId.length > 0 && describedBy.includes(rangeId),
      "dashboard-average-range-describedby",
    );
    equal(
      await page.evaluate(() => window.scrollY),
      0,
      "dashboard-average-phone-scroll-top",
    );
    await shot("dashboard-average-phone-viewport", { fullPage: false });
    await assertPhoneNav("Dashboard", "dashboard-average-phone");
    await shot("dashboard-average-phone");

    const viewport = page.viewportSize();
    const weekDays = [
      ["4 Jun 2026", "9,321 steps"],
      ["5 Jun 2026", "12,100 steps"],
      ["6 Jun 2026", "7,600 steps"],
      ["7 Jun 2026", "5,400 steps"],
      ["8 Jun 2026", "11,800 steps"],
      ["9 Jun 2026", "8,900 steps"],
      ["10 Jun 2026", "10,100 steps"],
    ];
    const dayGroup = stepsRegion.getByRole("group", {
      name: "Daily steps in this window",
      exact: true,
    });
    const dayButtons = dayGroup.getByRole("button");
    const readout = stepsRegion.getByLabel("Selected day steps", {
      exact: true,
    });
    await dayGroup.waitFor({ state: "visible" });
    equal(await dayButtons.count(), weekDays.length, "dashboard-week-day-count");
    await assertControlClearOfNav(dayGroup, "dashboard-week-day-grid");
    const measureTextLine = (text) =>
      readout.getByText(text, { exact: true }).evaluate((el) => {
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        const range = document.createRange();
        let top = Infinity;
        let bottom = -Infinity;
        for (let node; (node = walker.nextNode()); ) {
          const content = node.nodeValue ?? "";
          const start = content.search(/\S/);
          const style = node.parentElement && getComputedStyle(node.parentElement);
          if (start < 0 || style?.visibility !== "visible" || style?.display === "none") continue;
          range.setStart(node, start);
          range.setEnd(node, content.trimEnd().length);
          for (const rect of range.getClientRects()) {
            if (rect.width <= 0 || rect.height <= 0) continue;
            top = Math.min(top, rect.top);
            bottom = Math.max(bottom, rect.bottom);
          }
        }
        return bottom > top ? [top, bottom - top] : null;
      });
    const measureLayout = async (texts) => {
      const boxes = await Promise.all(
        [stepsRegion, readout, dayGroup, draftAction].map((loc) =>
          loc.boundingBox(),
        ),
      );
      const lines = await Promise.all(texts.map(measureTextLine));
      const view = await stepsRegion.evaluate((node) => ({
        width: innerWidth,
        scrollWidth: document.documentElement.scrollWidth,
        scrollX: window.scrollX,
        scrollY: window.scrollY,
        overflow: node.scrollWidth > node.clientWidth,
      }));
      withinViewport(view, viewport.width);
      requireCriterion(
        !view.overflow &&
          boxes.every((box) => box && box.width >= 60 && box.height >= 24) &&
          lines.every((line) => line && line.every(Number.isFinite) && line[1] > 0),
        "dashboard-week-dimensions",
      );
      return [
        view.scrollX,
        view.scrollY,
        ...boxes.flatMap((box) => [box.x, box.y, box.width, box.height]),
        ...lines.flat(),
      ];
    };
    const baseLayout = await measureLayout(weekDays[6]);
    const navBox = await page
      .getByRole("navigation", { name: "Main", exact: true })
      .boundingBox();
    requireCriterion(Boolean(navBox), "dashboard-week-nav-bounds");
    const centers = await Promise.all(
      weekDays.map(async ([date, steps]) => {
        const box = await dayGroup
          .getByRole("button", { name: `${date}: ${steps}`, exact: true })
          .boundingBox();
        requireCriterion(
          Boolean(
            box &&
              box.width >= 44 &&
              box.height >= 44 &&
              box.x >= 0 &&
              box.x + box.width <= viewport.width &&
              box.y >= 0 &&
              box.y + box.height <= viewport.height &&
              !boxesOverlap(box, navBox),
          ),
          "dashboard-week-button-geometry",
        );
        return {
          x: box.x + box.width / 2,
          y: box.y + box.height / 2,
          left: box.x,
          right: box.x + box.width,
        };
      }),
    );
    requireCriterion(
      centers.every((c, i) => i === 0 || c.left >= centers[i - 1].right - 1),
      "dashboard-week-button-order",
    );
    const assertDay = async (index, stage, focused = false) => {
      const [date, steps] = weekDays[index];
      await dayGroup
        .getByRole("button", {
          name: `${date}: ${steps}`,
          pressed: true,
          exact: true,
        })
        .waitFor({ state: "visible" });
      for (const text of [date, steps]) {
        await readout.getByText(text, { exact: true }).waitFor({
          state: "visible",
        });
      }
      const states = await dayButtons.evaluateAll((nodes) =>
        nodes.map((node) => [
          node.getAttribute("aria-pressed"),
          node.tabIndex,
          node === document.activeElement,
        ]),
      );
      equal(
        states.map((state) => (focused ? state : state.slice(0, 2))),
        weekDays.map((_, i) => [
          i === index ? "true" : "false",
          i === index ? 0 : -1,
          ...(focused ? [i === index] : []),
        ]),
        `dashboard-week-${stage}-state`,
      );
      requireCriterion(
        (await measureLayout(weekDays[index])).every(
          (value, i) => Math.abs(value - baseLayout[i]) <= 1,
        ),
        `dashboard-week-${stage}-layout`,
      );
    };
    const dashboardUrl = page.url();
    let weekPosts = 0;
    let mouseDown = false;
    const trackWeekPost = (req) => {
      if (req.method() === "POST") weekPosts += 1;
    };
    page.on("request", trackWeekPost);
    try {
      await assertDay(6, "initial");
      await page.mouse.move(centers[5].x, centers[5].y);
      await page.mouse.down();
      mouseDown = true;
      await page.mouse.move(centers[3].x, centers[3].y, { steps: 6 });
      await assertDay(3, "drag-mid");
      await page.mouse.move(centers[1].x, centers[1].y, { steps: 6 });
      await page.mouse.up();
      mouseDown = false;
      await assertDay(1, "drag-end");
      await dayButtons.nth(1).focus();
      for (const [key, index, stage] of [
        ["ArrowRight", 2, "arrow-right"],
        ["Home", 0, "home"],
        ["End", 6, "end"],
        ["ArrowLeft", 5, "arrow-left"],
        ["ArrowLeft", 4, "final-day"],
      ]) {
        await page.keyboard.press(key);
        await assertDay(index, stage, true);
      }
      equal(page.url(), dashboardUrl, "dashboard-week-no-url-change");
      equal(
        [weekPosts, chatPosts, conversationPosts],
        [0, ...beforePosts],
        "dashboard-week-no-posts",
      );
    } finally {
      if (mouseDown) await page.mouse.up().catch(() => {});
      page.off("request", trackWeekPost);
    }

    await draftAction.focus();
    await assertControlClearOfNav(draftAction, "dashboard-average-draft-action", {
      requireFocused: true,
    });
    await page.keyboard.press("Enter");
    await input.waitFor({ state: "visible" });
    await chat
      .getByRole("region", { name: "Try asking", exact: true })
      .waitFor({ state: "visible" });
    const askButton = button("Ask");
    await until(
      async () =>
        (await input.inputValue()) === question &&
        (await input.isEditable()) &&
        (await input.evaluate((node) => node === document.activeElement)) &&
        (await askButton.isEnabled()),
      "dashboard-average-draft-focused-ready",
    );
    await assertControlClearOfNav(input, "dashboard-average-composer", {
      requireFocused: true,
    });
    await assertControlClearOfNav(askButton, "dashboard-average-ask");
    equal([chatPosts, conversationPosts], beforePosts, "dashboard-average-no-autosubmit");

    const conversationPromise = page.waitForResponse((r) => isConversationPost(r.request()));
    const [{ body: average, request: chatRequest }, conversationResponse] = await Promise.all([
      sendChat(null, "metric_average"),
      conversationPromise,
    ]);
    await assertGuardedChat(
      conversationResponse, chatRequest, question, identity, "dashboard-average",
    );
    equal(average.metadata?.dataset_version_id, identity, "dashboard-average-response-dataset");
    requireCriterion(
      typeof average.metadata?.turn_id === "string" && Boolean(average.metadata.turn_id),
      "dashboard-average-turn-id",
    );
    requireCriterion(isDeepStrictEqual(average.data, expectedData), "dashboard-average-data");

    await assertAverageStepsView(chat, heading, expectedParagraphs, "dashboard-average-phone");
    await shot("dashboard-average-answer-phone-viewport", { fullPage: false });

    const independent = await cli(question);
    equal(average.data, independent.data, "dashboard-average-cli-data-parity");
    equal(
      average.metadata?.dataset_version_id,
      independent.metadata?.dataset_version_id,
      "dashboard-average-cli-identity",
    );
    equal(
      [chatPosts, conversationPosts],
      [beforePosts[0] + 1, beforePosts[1] + 1],
      "dashboard-average-one-post-each",
    );
    equal(await input.inputValue(), "", "dashboard-average-composer-cleared");
    equal(await button("Restore draft").count(), 0, "dashboard-average-no-held-draft-after");
    equal(page.viewportSize(), { width: 390, height: 844 }, "dashboard-average-end-viewport");
    equal(await denials(), priorDenials, "dashboard-average-no-provider-calls");
  });
  await criterion(
    "actionable-fallback-original-question-keyboard",
    async () => {
      const empty = await ask(
        "Show daily sleep from 2025-01-01 to 2025-01-07",
        "fallback",
        "No matching measurements",
      );
      equal(empty.data.reason, "no_matching_data", "empty-reason");
      const original = "Compare steps this week";
      const [request, clarify] = await Promise.all([
        page.waitForRequest(isChatPost),
        ask(original, "fallback", "A little more detail needed"),
      ]);
      const conversation = request.postDataJSON()?.conversation_id;
      requireCriterion(
        typeof conversation === "string" && conversation.length > 0,
        "clarification-conversation",
      );
      equal(
        clarify.data.reason,
        "clarification_needed",
        "clarification-reason",
      );
      requireCriterion(
        clarify.data.text.includes("two complete date ranges"),
        "actionable-clarification",
      );
      await visible(clarify.data.text);
      await assertFooterLabel("Guidance", "fallback-phone-guidance");
      await shot("fallback-phone");
      const details = page.getByRole("button", {
        name: "Hide answer details",
        exact: true,
      });
      await details.focus();
      await page.keyboard.press("Enter");
      await page
        .getByRole("button", { name: "Show answer details", exact: true })
        .press("Enter");
      await page
        .getByRole("heading", {
          name: "A little more detail needed",
          exact: true,
        })
        .waitFor();
      const suggestion = clarify.data.text.match(/“([^”]+)”/u)?.[1];
      equal(
        suggestion,
        "Compare steps this week vs last week",
        "example-keeps-metric",
      );
      const beforeEdit = [chatPosts, conversationPosts];
      const priorDenials = await denials();
      const input = chatInput();
      const edit = button("Edit question");
      await edit.focus();
      await assertControlClearOfNav(edit, "clarification-edit-button", {
        requireFocused: true,
      });
      await page.keyboard.press("Enter");
      equal(
        await input.evaluate((field) => [
          field === document.activeElement,
          field.value, field.selectionStart, field.selectionEnd,
        ]),
        [true, original, original.length, original.length],
        "clarification-focused-draft",
      );
      await page.keyboard.type(" vs last week");
      equal(await input.inputValue(), suggestion, "clarification-editable");
      await shot("clarification-draft-phone");
      await shot("clarification-draft-phone-viewport", { fullPage: false });
      await assertFooterLabel("Guidance", "clarification-draft-guidance");
      await assertPhoneNav("Chat", "clarification-draft-phone");
      await assertControlClearOfNav(input, "clarification-draft-composer", {
        requireFocused: true,
      });
      await assertControlClearOfNav(button("Ask"), "clarification-draft-ask");
      equal([chatPosts, conversationPosts], beforeEdit, "clarification-no-auto-send");
      const retry = await sendChat(null, "comparison");
      equal(
        [
          retry.request?.question, retry.request?.conversation_id,
          retry.request?.parent_turn_id ?? null, retry.body.metadata?.dataset_version_id,
        ],
        [suggestion, conversation, null, clarify.metadata.dataset_version_id],
        "clarification-same-chat",
      );
      await page.getByRole("heading", { name: "Measured metric comparison", exact: true }).waitFor();
      // The collapsed history can have the same title as the first question.
      const chat = page.getByRole("region", { name: "Chat", exact: true });
      for (const question of [original, suggestion]) {
        await chat.getByRole("paragraph").and(chat.getByText(question, { exact: true })).waitFor();
      }
      equal(await input.inputValue(), "", "clarification-cleared");
      equal(await edit.count(), 0, "clarification-old-action-removed");
      equal(
        [chatPosts, conversationPosts],
        [beforeEdit[0] + 1, beforeEdit[1]],
        "clarification-post-count",
      );
      equal(await denials(), priorDenials, "clarification-revision-no-provider");
      const repaired = await ask(
        suggestion,
        "comparison",
        "Measured metric comparison",
      );
      equal(retry.body.data, repaired.data, "clarification-revision-independent-parity");
      equal(repaired.data.metrics.length, 1, "example-only-steps");
      const steps = repaired.data.metrics[0];
      equal(steps.unit, "steps/day", "example-step-unit");
      near(steps.this_value, 30800 / 3, "example-this-week");
      near(steps.last_value, 60154 / 7, "example-last-week");
      await visible("3/3 days");
      await visible("7/7 days");
      const unavailable = await ask(
        "What should I eat?",
        "fallback",
        "Question provider unavailable",
      );
      equal(
        unavailable.data.reason,
        "provider_unavailable",
        "provider-fallback-reason",
      );
    },
  );
  await criterion(
    "editable-followup-keeps-selected-workout-range",
    async () => {
      const query = "Show my recent workouts from 2026-06-06 to 2026-06-08";
      const edited = "Show only rides";
      const parentBanner = `Following up on: ${query}`;
      const priorDenials = await denials();
      const input = chatInput();
      await button("New conversation").click();
      const workouts = await sendChat(query, "recent_workouts");
      await visible("Recent workouts");
      const steps = await sendChat("Show steps on 2026-06-10", "trend_chart");
      await visible("10,100 steps");
      const parent = workouts.body.metadata?.turn_id;
      const conversation = workouts.request?.conversation_id;
      requireCriterion(
        typeof parent === "string" &&
          parent &&
          typeof conversation === "string" &&
          conversation &&
          workouts.body.data.start_date === "2026-06-06" &&
          workouts.body.data.end_date === "2026-06-08" &&
          steps.request?.conversation_id === conversation &&
          steps.body.metadata?.turn_id !== parent,
        "followup-setup-turns",
      );

      const beforeFollowup = chatPosts;
      const show = button("Show answer details").first();
      if (await show.isVisible()) await show.click();
      await button("Ask about this answer").first().click();
      await visible(parentBanner);
      await page
        .getByRole("group", { name: "Follow-up suggestions", exact: true })
        .getByRole("button", { name: "Only rides", exact: true })
        .click();
      equal(await input.inputValue(), "Only rides", "followup-suggestion");
      await input.fill(edited);
      await tab("Diagnostics");
      await visible("Local diagnostics");
      await button("Export redacted JSON").waitFor();
      equal(
        await page.getByRole("alert").count(),
        0,
        "diagnostics-loaded-without-alert",
      );
      equal(
        page.viewportSize(),
        { width: 390, height: 844 },
        "diagnostics-phone-viewport-size",
      );
      equal(
        await page.evaluate(() => window.scrollY),
        0,
        "diagnostics-viewport-phone-scroll-top",
      );
      await shot("diagnostics-viewport-phone", { fullPage: false });
      await assertPhoneNav("Diagnostics", "diagnostics-viewport-phone");
      await tab("Chat");
      await visible(parentBanner);
      equal(await input.inputValue(), edited, "followup-draft-restored");
      equal(chatPosts, beforeFollowup, "followup-no-post-before-submit");

      const { body, request } = await sendChat(null, "recent_workouts");
      const [ride] = body.data.workouts;
      equal(
        [request?.question, request?.parent_turn_id, request?.conversation_id],
        [edited, parent, conversation],
        "followup-request-contract",
      );
      equal(
        [
          body.metadata?.dataset_version_id,
          body.data.start_date,
          body.data.end_date,
          body.data.workouts.length,
          ride?.activity_type,
          ride?.date?.slice?.(0, 10),
        ],
        [identity, "2026-06-06", "2026-06-08", 1, "Cycling", "2026-06-08"],
        "followup-response-contract",
      );
      near(ride.distance_meters, 45000, "followup-ride-distance");
      await visible(edited);
      await page
        .getByRole("region", { name: "Recent cycling workouts", exact: true })
        .getByRole("listitem")
        .getByText("45 km", { exact: true })
        .waitFor();
      equal(chatPosts, beforeFollowup + 1, "followup-single-chat-post");
      equal(await denials(), priorDenials, "followup-no-inference-attempts");
    },
  );
  await criterion("real-job-navigation-reload-reconnect-cancel", async () => {
    await settings();
    await page.getByText(/Choose an Apple Health ZIP or XML file/).waitFor();
    const job = await upload("lifecycle.xml");
    await active(job);
    await tab("Chat");
    await settings();
    await active(job);
    await page.reload();
    await active(job);
    equal(
      page.viewportSize(),
      { width: 390, height: 844 },
      "active-import-phone-viewport-size",
    );
    const cancelImport = page.getByRole("button", {
      name: "Cancel import",
      exact: true,
    });
    equal(
      await page.evaluate(() => window.scrollY),
      0,
      "active-import-phone-scroll-top",
    );
    await shot("active-import-phone-viewport", { fullPage: false });
    await assertPhoneNav("Settings", "active-import-phone");
    await assertControlClearOfNav(cancelImport, "active-import-cancel-visible");
    await shot("active-import-phone");
    await cancelImport.focus();
    await assertControlClearOfNav(cancelImport, "active-import-cancel", {
      requireFocused: true,
    });
    await cancelImport.click();
    const terminal = await finished(job, "failed");
    equal(
      terminal.error,
      "The import was cancelled.",
      "cancelled-backend-truth",
    );
    await page
      .getByRole("status")
      .filter({ hasText: "lifecycle.xml · Cancelled" })
      .waitFor();
    equal(
      (await json("/api/status")).dataset.id,
      identity,
      "cancel-preserves-dataset",
    );
    await shot("cancelled-import-phone");
  });
  await criterion("real-job-running-before-hard-stop", async () => {
    const job = await upload("lifecycle.xml");
    await active(job);
    // Private handoff only; no opaque IDs are published in the receipt.
    await writeFile(
      join(privateDir, "handoff.json"),
      JSON.stringify({ job: job.id, identity }),
    );
  });
}

async function verifyPartBendMeasure() {
  const route = page.getByRole("region", { name: "GPS Route", exact: true });
  const allParts = "GPS recorded 2 parts. Choose one to explore.";
  const view = route.getByRole("combobox", { name: "Route view" });
  const panel = page.getByRole("dialog", { name: "Route explorer" });
  const expand = route.getByRole("button", { name: "Expand route", exact: true });
  const btn = (name) => panel.getByRole("button", { name, exact: true });
  const [overhead, tilted, clear, collapse] = [
    "Overhead",
    "3D elevation",
    "Clear",
    "Collapse route",
  ].map(btn);
  const slider = panel.getByRole("slider", { name: "Route point" });
  const rotate = panel.getByRole("slider", { name: "Rotate route" });
  const readout = panel.getByTestId("route-segment-readout");
  const readoutMeta = readout.locator(":scope > .route-explorer-readout-meta");
  const readoutValue = readout.locator(":scope > .route-explorer-readout-value");
  const readoutParts = readoutValue.locator(":scope > span");
  const expectedValueText =
    "Point 101 of 250 · 8:03 elapsed · 0.4 km · 64 m elevation. " +
    "Segment measured in reverse from Point 151 (12:03 elapsed) to Point 101 (8:03 elapsed), " +
    "4:00 elapsed, 220 m along the recorded GPX track, -2 m net elevation";
  const expectedReadoutMeta = "12:03 → 8:03 · measured in reverse · GPX track";
  const expectedReadoutParts = ["4:00", "220 m", "-2 m net elev."];
  const expectedReadoutSeparators = [" · ", " · "];
  const hasFocus = (locator) =>
    locator.evaluate((node) => node === document.activeElement);
  const svgAngle = async (locator, attr) =>
    Number(
      (await locator.getAttribute(attr))?.match(/\brotate\((-?\d+(?:\.\d+)?)\)/)?.[1],
    );
  const withinWidth = async (locator, width, code) => {
    await locator.scrollIntoViewIfNeeded();
    const box = await locator.boundingBox();
    requireCriterion(
      box && box.width > 0 && box.height > 0 && box.x >= -0.5 && box.x + box.width <= width + 0.5,
      code,
    );
  };
  const openPanel = async (code) => {
    await expand.click();
    await panel.waitFor();
    requireCriterion(await hasFocus(collapse), code);
  };
  const closePanel = async (code) => {
    await page.keyboard.press("Escape");
    await panel.waitFor({ state: "hidden" });
    requireCriterion(await hasFocus(expand), code);
  };
  const assertBendReadout = async (prefix) => {
    equal(await slider.inputValue(), "483", `${prefix}-second`);
    equal(
      await slider.getAttribute("aria-valuetext"),
      expectedValueText,
      `${prefix}-valuetext`,
    );
    await readout.waitFor({ state: "visible" });
    await readoutMeta.waitFor({ state: "visible" });
    await readoutValue.waitFor({ state: "visible" });
    equal(
      (await readoutMeta.innerText()).replace(/\s+/g, " ").trim(),
      expectedReadoutMeta,
      `${prefix}-readout-meta`,
    );
    equal(
      await readoutMeta.textContent(),
      expectedReadoutMeta,
      `${prefix}-readout-meta-dom`,
    );
    equal(
      await readoutParts.count(),
      expectedReadoutParts.length,
      `${prefix}-readout-part-count`,
    );
    const visibleParts = [];
    for (let i = 0; i < expectedReadoutParts.length; i += 1) {
      await readoutParts.nth(i).waitFor({ state: "visible" });
      visibleParts.push(
        (await readoutParts.nth(i).innerText()).replace(/\s+/g, " ").trim(),
      );
    }
    equal(visibleParts, expectedReadoutParts, `${prefix}-readout-parts`);
    const readoutCheck = await readout.evaluate(
      (container, { parts, separators }) => {
        const meta = container.querySelector(
          ":scope > .route-explorer-readout-meta",
        );
        const value = container.querySelector(
          ":scope > .route-explorer-readout-value",
        );
        const extraNode = (n) =>
          n !== meta &&
          n !== value &&
          (n.nodeType !== Node.TEXT_NODE || n.nodeValue.trim() !== "");
        if (
          !meta ||
          !value ||
          container.children.length !== 2 ||
          container.children[0] !== meta ||
          container.children[1] !== value ||
          [...container.childNodes].some(extraNode)
        ) {
          return "row-structure";
        }
        const nodes = [...value.childNodes];
        if (nodes.length !== parts.length + separators.length) {
          return "value-nodes";
        }
        const partEls = [];
        for (let i = 0; i < nodes.length; i += 1) {
          const node = nodes[i];
          if (i % 2 === 0) {
            if (
              node.nodeType !== Node.ELEMENT_NODE ||
              node.tagName !== "SPAN" ||
              node.children.length !== 0 ||
              node.textContent !== parts[i / 2]
            ) {
              return "part-dom";
            }
            partEls.push(node);
          } else if (
            node.nodeType !== Node.TEXT_NODE ||
            node.nodeValue !== separators[(i - 1) / 2]
          ) {
            return "separator-dom";
          }
        }
        const unclipped = (el) =>
          el.scrollWidth <= el.clientWidth + 1 &&
          (getComputedStyle(el).overflowY === "visible" ||
            el.scrollHeight <= el.clientHeight + 1);
        const box = container.getBoundingClientRect();
        const [metaBox, valueBox, ...partBoxes] = [meta, value, ...partEls].map(
          (el) => el.getBoundingClientRect(),
        );
        const inside = (r) =>
          r.width > 0 &&
          r.height > 0 &&
          r.left >= box.left - 0.5 &&
          r.right <= box.right + 0.5 &&
          r.top >= box.top - 0.5 &&
          r.bottom <= box.bottom + 0.5;
        return box.width > 0 &&
          box.height > 0 &&
          metaBox.bottom <= valueBox.top + 0.5 &&
          [container, meta, value, ...partEls].every(unclipped) &&
          [metaBox, valueBox, ...partBoxes].every(inside) &&
          partBoxes.every(
            (r, i) =>
              i === 0 ||
              partBoxes[i - 1].right <= r.left + 0.5 ||
              partBoxes[i - 1].bottom <= r.top + 0.5,
          )
          ? "ok"
          : "geometry";
      },
      { parts: expectedReadoutParts, separators: expectedReadoutSeparators },
    );
    requireCriterion(readoutCheck === "ok", `${prefix}-readout-${readoutCheck}`);
  };
  const measureBend = async (prefix) => {
    await slider.press("Home");
    for (let step = 0; step < 6; step += 1) await slider.press("PageUp");
    equal(await slider.inputValue(), "723", `${prefix}-anchor-second`);
    await btn("Measure").click();
    await clear.waitFor();
    requireCriterion(await hasFocus(slider), `${prefix}-measure-focuses-slider`);
    await page.keyboard.press("PageDown");
    await page.keyboard.press("PageDown");
    await assertBendReadout(prefix);
  };
  await view.selectOption({ label: "Part 2" });
  await route.getByText("Part 2 of 2", { exact: true }).waitFor();
  // Desktop 1440×900 Part 2 bend measurement (151→101) in Overhead and 3D.
  await page.setViewportSize({ width: 1440, height: 900 });
  await openPanel("bend-expanded-collapse-focus");
  await panel.getByText("Part 2 of 2", { exact: true }).waitFor();
  await overhead.click();
  await panel.getByRole("img", { name: "Overhead route, north up", exact: true }).waitFor();
  equal(await overhead.getAttribute("aria-pressed"), "true", "bend-overhead");
  await measureBend("bend-overhead");
  // A full-page capture would show the underlying workout outside the fixed dialog.
  await shot("zip-route-bend-overhead-desktop", { fullPage: false });
  await tilted.click();
  const scene = panel.getByRole("img", {
    name: "Tilted route with measured GPX elevation",
    exact: true,
  });
  await scene.waitFor();
  equal(await tilted.getAttribute("aria-pressed"), "true", "bend-tilted");
  equal(await rotate.inputValue(), "25", "bend-rotate-default");
  const compass = panel.getByTestId("north-compass");
  const needle = compass.locator("svg g[transform]");
  await compass.waitFor({ state: "visible" });
  const initialNorth = Number(await compass.getAttribute("data-north-angle"));
  requireCriterion(
    initialNorth < -30 && (await svgAngle(needle, "transform")) === initialNorth,
    "bend-compass-initial",
  );
  for (const key of ["PageDown", "PageDown", "ArrowLeft", "ArrowLeft"])
    await rotate.press(key);
  equal(await rotate.inputValue(), "-45", "bend-rotate-angle");
  equal(
    (await panel.getByTestId("route-rotation-readout").textContent())?.trim(),
    "-45°",
    "bend-rotate-readout",
  );
  const northAngle = Number(await compass.getAttribute("data-north-angle"));
  const rad = Math.PI / 180;
  const expectedNorth =
    Math.atan2(-Math.sin(-45 * rad), Math.cos(-45 * rad) * Math.cos(54 * rad)) / rad;
  requireCriterion(
    northAngle > 0 &&
      Math.abs(northAngle - expectedNorth) <= 0.1 &&
      Math.abs(northAngle - initialNorth) > 90,
    "bend-compass-rotated",
  );
  equal(await svgAngle(needle, "transform"), northAngle, "bend-compass-svg-rotation");
  equal(await svgAngle(scene.locator("pattern"), "patternTransform"), 45, "bend-scene-grid-rotation");
  await panel.getByText("Height ×17", { exact: true }).waitFor({ state: "visible" });
  await assertBendReadout("bend-tilted");
  await shot("zip-route-bend-3d-desktop", { fullPage: false });
  const verifyHeightToggle = async (prefix, width, naturalShot, minLabelPx = 0) => {
    const hud = panel.getByTestId("route-instrument-bar");
    const scaleBar = hud.getByTestId("route-scale-bar");
    const autoBtn = hud.getByRole("button", {
      name: "Height ×17. Use equal height and distance scales",
      exact: true,
    });
    const naturalBtn = hud.getByRole("button", {
      name: "Height ×1. Exaggerate height 17 times",
      exact: true,
    });
    const readHudState = async () => [
      await rotate.inputValue(),
      await compass.getAttribute("data-north-angle"),
      await scaleBar.evaluate((el) => [
        el.textContent?.trim() ?? "",
        el.querySelector("path")?.getAttribute("d")?.trim() ?? "",
      ]),
    ];
    const readGeo = () =>
      scene.evaluate((svg) => {
        const track = svg.querySelector('[data-testid="route-active-track"] path');
        const stem = svg.querySelector('[data-testid="route-selected-point"] line');
        if (!track?.getAttribute("d")?.trim() || !stem) return null;
        const b = track.getBBox();
        const box = [b.x, b.y, b.width, b.height];
        const coords = ["x1", "y1", "y2"].map((k) =>
          stem.getAttribute(k)?.trim() ? Number(stem.getAttribute(k)) : NaN,
        );
        return box.every(Number.isFinite) &&
          b.width > 0 &&
          b.height > 0 &&
          coords.every(Number.isFinite)
          ? { track: box, stem: coords }
          : null;
      });
    const assertState = async (button, label, step, base) => {
      await Promise.all(
        [hud, scaleBar, button, compass].map((loc) => loc.waitFor({ state: "visible" })),
      );
      await button.getByText(label, { exact: true }).waitFor({ state: "visible" });
      equal((await button.textContent())?.trim(), label, `${step}-label`);
      requireCriterion(await hasFocus(button), `${step}-focus`);
      await withinWidth(hud, width, `${step}-hud-bounds`);
      await withinWidth(button, width, `${step}-btn-bounds`);
      const [hb, sb, bb, cb] = await Promise.all(
        [hud, scaleBar, button, compass].map((loc) => loc.boundingBox()),
      );
      const inside = (b) =>
        b &&
        b.width > 0 &&
        b.height > 0 &&
        b.x >= hb.x - 0.5 &&
        b.x + b.width <= hb.x + hb.width + 0.5 &&
        b.y >= hb.y - 0.5 &&
        b.y + b.height <= hb.y + hb.height + 0.5;
      requireCriterion(
        hb &&
          hb.width > 0 &&
          hb.height > 0 &&
          [sb, bb, cb].every(inside) &&
          (await hud.evaluate((el) => el.scrollWidth <= el.clientWidth)) &&
          sb.x + sb.width <= bb.x &&
          bb.x + bb.width <= cb.x &&
          Math.max(sb.y, bb.y, cb.y) <
            Math.min(sb.y + sb.height, bb.y + bb.height, cb.y + cb.height),
        `${step}-hud-layout`,
      );
      if (minLabelPx) {
        const legible = (el, minPx) =>
          parseFloat(getComputedStyle(el).fontSize) >= minPx &&
          el.scrollWidth <= el.clientWidth + 1 &&
          el.scrollHeight <= el.clientHeight + 1;
        requireCriterion(
          (await button.getByText(label, { exact: true }).evaluate(legible, minLabelPx)) &&
            (await scaleBar.locator("div").evaluate(legible, minLabelPx)) &&
            (await panel.evaluate((node) => node.scrollWidth <= node.clientWidth)),
          `${step}-larger-labels`,
        );
      }
      if (!base) return bb;
      requireCriterion(
        ["x", "y", "width", "height"].every((k) => Math.abs(bb[k] - base.box[k]) <= 0.5),
        `${step}-btn-stable`,
      );
      await assertBendReadout(step);
      equal(await readHudState(), base.state, `${step}-state`);
      return bb;
    };
    await autoBtn.waitFor({ state: "visible" });
    await autoBtn.focus();
    const box = await assertState(autoBtn, "Height ×17", `${prefix}-initial`);
    const [state, autoGeo] = [await readHudState(), await readGeo()];
    const autoLift = autoGeo ? autoGeo.stem[1] - autoGeo.stem[2] : 0;
    requireCriterion(
      state[0] !== "" &&
        Number.isFinite(Number(state[0])) &&
        state[1]?.trim() &&
        Number.isFinite(Number(state[1])) &&
        state[2][0] &&
        state[2][1] &&
        autoGeo &&
        autoLift > 0,
      `${prefix}-baseline`,
    );
    await page.keyboard.press("Enter");
    await assertState(naturalBtn, "Height ×1", `${prefix}-1x`, { box, state });
    const natGeo = await readGeo();
    const natLift = natGeo ? natGeo.stem[1] - natGeo.stem[2] : 0;
    requireCriterion(
      natGeo &&
        natGeo.stem[0] === autoGeo.stem[0] &&
        natGeo.stem[1] === autoGeo.stem[1] &&
        Math.abs(natGeo.track[0] - autoGeo.track[0]) <= 0.1 &&
        Math.abs(natGeo.track[2] - autoGeo.track[2]) <= 0.1 &&
        natGeo.track[1] > autoGeo.track[1] &&
        natLift > 0 &&
        natLift < autoLift &&
        Math.abs(natLift - autoLift / 17) <= Math.min(0.25, autoLift / 34),
      `${prefix}-geometry-1x`,
    );
    await shot(naturalShot, { fullPage: false });
    await page.keyboard.press("Space");
    await assertState(autoBtn, "Height ×17", `${prefix}-restored`, { box, state });
    equal(await readGeo(), autoGeo, `${prefix}-geometry-restored`);
  };
  await verifyHeightToggle("bend-height", 1440, "zip-route-bend-3d-1x-desktop");
  await closePanel("bend-collapse-focus");
  // Narrow 320 CSS phone Part 2 picker, genuine 2-point measure, and bounds.
  await page.setViewportSize({ width: 320, height: 844 });
  equal(
    (await view.locator("option:checked").textContent())?.trim(),
    "Part 2",
    "narrow-part-selected",
  );
  await withinWidth(view, 320, "narrow-part-picker-bounds");
  await expand.scrollIntoViewIfNeeded();
  const narrowNav = await assertPhoneNav("Dashboard", "narrow-route-before-expand");
  const narrowNavBox = await narrowNav.boundingBox();
  requireCriterion(Boolean(narrowNavBox), "narrow-route-nav-before-bounds");
  await openPanel("narrow-panel-collapse-focus");
  await narrowNav.waitFor({ state: "hidden" });
  const panelClearsNav = await panel.evaluate((node, band) => {
    const navEl = document.querySelector('nav[aria-label="Main"]');
    const rect = node.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const cy = Math.min(
      rect.bottom - 4,
      Math.max(rect.top + 4, band.y + band.height / 2),
    );
    return [0.2, 0.5, 0.8].every((fraction) => {
      const hit = document.elementFromPoint(band.x + band.width * fraction, cy);
      return Boolean(
        hit &&
          (node === hit || node.contains(hit)) &&
          (!navEl || (hit !== navEl && !navEl.contains(hit))),
      );
    });
  }, narrowNavBox);
  requireCriterion(panelClearsNav, "narrow-panel-clears-nav");
  for (const [control, code] of [
    [slider, "narrow-panel-slider-hit-test"],
    [rotate, "narrow-panel-rotate-hit-test"],
  ]) {
    const controlHit = await control.evaluate((el) => {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      if (r.top < 0 || r.bottom > window.innerHeight) return false;
      const hit = document.elementFromPoint(
        r.left + r.width / 2,
        r.top + r.height / 2,
      );
      return Boolean(hit && (el === hit || el.contains(hit)));
    });
    requireCriterion(controlHit, code);
  }
  await measureBend("narrow");
  requireCriterion(
    await panel.evaluate((node) => node.scrollWidth <= node.clientWidth),
    "narrow-panel-overflow",
  );
  for (const [control, code] of [
    [panel, "narrow-panel-bounds"],
    [readout, "narrow-readout-bounds"],
    [clear, "narrow-clear-bounds"],
    [slider, "narrow-slider-bounds"],
    [rotate, "narrow-rotate-bounds"],
    [overhead, "narrow-overhead-bounds"],
    [tilted, "narrow-tilted-bounds"],
    [collapse, "narrow-collapse-bounds"],
  ])
    await withinWidth(control, 320, code);
  await shot("zip-route-bend-narrow-phone", { fullPage: false });
  await verifyHeightToggle("narrow-height", 320, "zip-route-bend-1x-narrow-phone");
  // Let the labels wrap without shifting the plot as the user switches height.
  const largerType = await page.addStyleTag({ content: ":root { font-size: 32px; }" });
  try {
    await verifyHeightToggle("large-type-height", 320, "zip-route-bend-1x-large-type", 22);
    const assertCompactHeader = async (prefix, width, height, clearTargets) => {
      const inBox = (b) =>
        Boolean(b && b.width > 0 && b.height > 0 && b.x >= -0.5 && b.y >= -0.5 &&
          b.x + b.width <= width + 0.5 && b.y + b.height <= height + 0.5);
      const controls = [overhead, tilted, collapse];
      for (const loc of controls) equal(await loc.count(), 1, `${prefix}-control-single`);
      equal(await tilted.getAttribute("aria-pressed"), "true", `${prefix}-3d-selected`);
      equal(await overhead.getAttribute("aria-pressed"), "false", `${prefix}-overhead-unselected`);
      requireCriterion(await collapse.isEnabled(), `${prefix}-exit-usable`);
      const [vis, boxes, hits, headerBox] = await Promise.all([
        Promise.all(controls.map((loc) => loc.isVisible())),
        Promise.all(controls.map((loc) => loc.boundingBox())),
        Promise.all(controls.map((loc) => loc.evaluate((el) => {
          const r = el.getBoundingClientRect();
          const hit = r.width > 0 && r.height > 0 && document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return Boolean(hit && (el === hit || el.contains(hit)));
        }))),
        collapse.evaluate((btn) => {
          const dialog = btn.closest('[role="dialog"]');
          const sceneEl = dialog?.querySelector('[role="img"][aria-label="Tilted route with measured GPX elevation"]');
          let hdr = btn;
          while (dialog && sceneEl && hdr.parentElement && hdr.parentElement !== dialog && !hdr.parentElement.contains(sceneEl))
            hdr = hdr.parentElement;
          if (!dialog || !sceneEl || hdr === dialog || hdr.contains(sceneEl)) return null;
          const r = hdr.getBoundingClientRect();
          return { x: r.x, y: r.y, width: r.width, height: r.height };
        }),
      ]);
      const headerBottom = headerBox ? headerBox.y + headerBox.height : Infinity;
      requireCriterion(
        vis.every(Boolean) && boxes.every(inBox) && hits.every(Boolean) && inBox(headerBox) &&
          !boxesOverlap(boxes[0], boxes[1]) && !boxesOverlap(boxes[0], boxes[2]) && !boxesOverlap(boxes[1], boxes[2]) &&
          boxes.every((b) => b.x >= headerBox.x - 0.5 && b.x + b.width <= headerBox.x + headerBox.width + 0.5 && b.y >= headerBox.y - 0.5 && b.y + b.height <= headerBottom + 0.5) &&
          clearTargets.every((b) => inBox(b) && headerBottom <= b.y + 0.5),
        `${prefix}-bounds`,
      );
    };
    await assertCompactHeader("large-type-header", 320, 844, [await scene.boundingBox()]);
    // In short landscape, rotating the map scrolls the controls past the header.
    // The entire map and ruler should stay visible alongside the focused slider.
    await page.setViewportSize({ width: 568, height: 320 });
    const priorYaw = Number(await rotate.inputValue());
    await rotate.press("PageUp");
    equal(Number(await rotate.inputValue()), priorYaw + 30, "landscape-rotate-angle");
    await assertBendReadout("landscape-rotate");
    const instruments = panel.getByTestId("route-instrument-bar");
    const inView = (b) =>
      b &&
      b.width > 0 &&
      b.height > 0 &&
      b.x >= -0.5 &&
      b.x + b.width <= 568.5 &&
      b.y >= -0.5 &&
      b.y + b.height <= 320.5;
    const [plot, bar, control] = await Promise.all(
      [scene, instruments, rotate].map((loc) => loc.boundingBox()),
    );
    requireCriterion(
      (await hasFocus(rotate)) &&
        (await panel.evaluate((n) => n.scrollTop > 0 && n.scrollWidth <= n.clientWidth)) &&
        [plot, bar, control].every(inView) &&
        plot.height >= 128 &&
        plot.y + plot.height <= bar.y + 0.5 &&
        Math.max(plot.x + plot.width, bar.x + bar.width) <= control.x + 0.5,
      "landscape-rotate-bounds",
    );
    await assertCompactHeader("landscape-rotate-header", 568, 320, [plot, control]);
    await shot("zip-route-bend-rotate-landscape", { fullPage: false });
    await rotate.press("PageDown");
    equal(Number(await rotate.inputValue()), priorYaw, "landscape-rotate-restored");
    await assertBendReadout("landscape-restored");
    await page.setViewportSize({ width: 320, height: 844 });
  } finally {
    await largerType.evaluate((style) => style.remove());
  }
  await closePanel("narrow-collapse-focus");
  await narrowNav.waitFor({ state: "visible" });
  await until(
    async () =>
      narrowNav.evaluate(
        (el) =>
          getComputedStyle(el).position === "fixed" &&
          getComputedStyle(el).visibility === "visible",
      ),
    "narrow-route-nav-restored",
  );
  await assertPhoneNav("Dashboard", "narrow-route-after-collapse");
  await page.setViewportSize({ width: 390, height: 844 });
  await view.selectOption({ label: "All parts" });
  await route.getByText(allParts, { exact: true }).waitFor();
}

async function recovery() {
  await criterion("hard-stop-restart-durable-job-ui-truth", async () => {
    const handoff = JSON.parse(
      await readFile(join(privateDir, "handoff.json"), "utf8"),
    );
    const terminal = await json(`/api/imports/${handoff.job}`);
    equal(terminal.state, "failed", "restart-job-failed");
    equal(
      terminal.error,
      "The import was interrupted. Choose your export to try again.",
      "restart-job-actionable",
    );
    equal(terminal.progress, 0, "restart-no-success-progress");
    equal(
      (await json("/api/status")).dataset.id,
      handoff.identity,
      "restart-preserves-identity",
    );
    await page.goto(base + "/?tab=settings");
    await visible(terminal.error);
    await page
      .getByRole("status")
      .filter({ hasText: "lifecycle.xml · Failed" })
      .waitFor();
    equal(
      await page
        .getByRole("button", { name: "Cancel import", exact: true })
        .count(),
      0,
      "restart-no-active-cancel",
    );
    await shot("recovered-job-desktop");
    await page.setViewportSize({ width: 390, height: 844 });
    await shot("recovered-job-phone");
    await tab("Chat");
    const workout = await ask(questions.workout, "workout_card", "Running");
    near(workout.data.duration_minutes, 45.5, "restart-known-value");
  });
  await criterion(
    "zero-versus-missing-browser-http-cli-new-identity",
    async () => {
      await settings();
      const before = (await json("/api/status")).dataset.id;
      const job = await upload("zero.xml");
      await finished(job, "succeeded");
      await page
        .getByRole("status")
        .filter({ hasText: "zero.xml · Succeeded" })
        .waitFor();
      requireCriterion(
        (await json("/api/status")).dataset.id !== before,
        "replacement-mints-new-identity",
      );
      await tab("Chat");
      const zero = await ask(
        questions.zero,
        "comparison",
        "Measured metric comparison",
      );
      zeroMissingOracle(zero);
      const row = page
        .getByRole("row")
        .filter({ hasText: "Steps per observed day" });
      requireCriterion(
        (await row.innerText()).includes("0 steps/day"),
        "zero-rendered-numerically",
      );
      requireCriterion(
        (await row.innerText()).includes("—"),
        "missing-rendered-dash",
      );
      await visible("1/1 days");
      await visible("0/1 days");
      await shot("zero-missing-phone");
      await page.setViewportSize({ width: 1440, height: 900 });
      await shot("zero-missing-desktop");
    },
  );
  await criterion("zip-route-consent-resets-when-file-changes", async () => {
    await settings();
    const file = page.getByLabel("Apple Health export file", { exact: true });
    const checkbox = page.getByRole("checkbox", { name: "Include GPS routes" });
    await file.setInputFiles(join(privateDir, "private-name.zip"));
    await checkbox.check();
    await file.setInputFiles(join(privateDir, "sample.xml"));
    await checkbox.waitFor({ state: "detached" });
  });
  let previousZipIdentity;
  for (const include of [false, true]) {
    const mode = include ? "included" : "excluded";
    await criterion(`zip-gps-${mode}-workout-preview`, async () => {
      if (include) await settings();
      const job = await upload("private-name.zip", include);
      const { report } = await finished(job, "succeeded");
      equal(report.archive.routes_included, include, "gps-consent-truth");
      // The ZIP carries the run's track and the ride's two recorded parts.
      equal(report.archive.routes_saved, include ? 2 : 0, "gps-saved-count");
      equal(report.counts.records, 40, "zip-record-count");
      equal(report.counts.workouts, 3, "zip-workout-count");
      await page
        .getByRole("status")
        .filter({ hasText: "export.zip · Succeeded" })
        .waitFor();
      await page
        .getByText(
          include
            ? /Saved GPS samples for 2 workouts\./
            : /GPS routes were not included/,
        )
        .waitFor();
      const zipIdentity = (await json("/api/status")).dataset.id;
      requireCriterion(/^ds_/.test(zipIdentity), "zip-dataset-identity");
      if (previousZipIdentity) {
        requireCriterion(
          zipIdentity !== previousZipIdentity,
          "zip-reimport-mints-new-identity",
        );
      }
      previousZipIdentity = zipIdentity;
      await tab("Chat");
      const workout = await ask(questions.workout, "workout_card", "Running");
      const link = page.getByRole("link", { name: "Open workout details" });
      const chatUrl = page.url();
      const { destination } = assertPinnedWorkoutLink(
        await link.getAttribute("href"),
        chatUrl,
        workout.data,
        zipIdentity,
        "zip-preview",
      );
      await link.click();
      const dialog = page.getByRole("dialog", { name: "Workout details" });
      const download = dialog.getByText("Download GeoJSON", { exact: true });
      if (include) {
        await dialog
          .getByRole("img", {
            name: "Tilted route with measured GPX elevation",
          })
          .waitFor();
        equal(page.url(), destination.href, "zip-preview-address");
        await download.waitFor();
        const [file] = await Promise.all([
          page.waitForEvent("download"),
          download.click(),
        ]);
        try {
          const geo = JSON.parse(await readFile(await file.path(), "utf8"));
          equal(
            Object.keys(geo).sort(),
            ["coordinates", "type"],
            "geojson-fields",
          );
          equal(geo.type, "LineString", "geojson-shape");
          equal(geo.coordinates.length, 3, "geojson-point-count");
          requireCriterion(
            geo.coordinates.every(
              (xy) => xy.length === 2 && xy.every(Number.isFinite),
            ),
            "geojson-only-two-dimensions",
          );
        } finally {
          await file.delete();
        }
        await dialog
          .getByRole("region", { name: "Measured elevation over elapsed time" })
          .waitFor();
        const sample = dialog.getByRole("slider", { name: "Route point" });
        await sample.press("End");
        equal(await sample.inputValue(), "120", "last-measured-second");
        requireCriterion(
          (await sample.getAttribute("aria-valuetext")).includes("2:00"),
          "end-time-announced",
        );
        await shot("zip-measured-route-desktop");
        await page.setViewportSize({ width: 390, height: 844 });
        await shot("zip-measured-route-phone");
        const expand = dialog.getByRole("button", { name: "Expand route" });
        await expand.click();
        const route = page.getByRole("dialog", { name: "Route explorer" });
        await route.waitFor();
        equal(
          await sample.inputValue(),
          "120",
          "expanded-route-keeps-selection",
        );
        await route
          .getByRole("button", { name: "Measure", exact: true })
          .click();
        await sample.press("ArrowLeft");
        equal(await sample.inputValue(), "60", "prior-sample-time");
        requireCriterion(
          (await sample.getAttribute("aria-valuetext")).includes(
            "1:00 elapsed,",
          ),
          "reverse-segment-time",
        );
        await route
          .getByRole("button", { name: "Clear", exact: true })
          .waitFor();
        const routeSample = route.getByRole("slider", { name: "Route point" });
        const segReadout = route.getByTestId("route-segment-readout");
        const profile = route.getByRole("region", {
          name: "Measured elevation over elapsed time",
          exact: true,
        });
        const summary = profile.locator(".route-profile-summary");
        const profileSvg = profile.locator(
          'svg[aria-label="Elapsed-time measured elevation profile"]',
        );
        await Promise.all([
          routeSample.waitFor({ state: "visible" }),
          segReadout.waitFor({ state: "visible" }),
          summary.waitFor({ state: "visible" }),
          profileSvg.waitFor({ state: "visible" }),
        ]);
        equal(
          await routeSample.getAttribute("aria-valuetext"),
          "Point 2 of 3 · 1:00 elapsed · 139 m · 12 m elevation. " +
            "Segment measured in reverse from Point 3 (2:00 elapsed) to Point 2 (1:00 elapsed), " +
            "1:00 elapsed, 159 m estimated from displayed points, +1 m net elevation",
          "expanded-reverse-segment-valuetext",
        );
        const readoutCheck = await route.evaluate(
          (el, exp) => {
            const readout = el.querySelector(
              '[data-testid="route-segment-readout"]',
            );
            const meta = readout?.querySelector(
              ":scope > .route-explorer-readout-meta",
            );
            const value = readout?.querySelector(
              ":scope > .route-explorer-readout-value",
            );
            const sum = el.querySelector(
              '[role="region"][aria-label="Measured elevation over elapsed time"] .route-profile-summary',
            );
            const spans = value
              ? [...value.querySelectorAll(":scope > span")]
              : [];
            if (
              !readout ||
              !meta ||
              !value ||
              !sum ||
              spans.length !== exp.parts.length
            ) {
              return "structure";
            }
            const eq = (n, t) =>
              n.textContent === t &&
              n.innerText.replace(/\s+/g, " ").trim() === t;
            if (!eq(meta, exp.meta)) return "meta";
            if (
              spans.some((n, i) => n.children.length > 0 || !eq(n, exp.parts[i]))
            ) {
              return "parts";
            }
            if (!eq(sum, exp.summary)) return "summary";
            const d = el.getBoundingClientRect();
            const minX = Math.max(d.left, 0) - 0.5;
            const maxX = Math.min(d.right, 390) + 0.5;
            const minY = Math.max(d.top, 0) - 0.5;
            const maxY = Math.min(d.bottom, 844) + 0.5;
            const uncut = (n) => {
              const s = getComputedStyle(n);
              const r = n.getBoundingClientRect();
              return (
                s.display !== "none" &&
                s.visibility === "visible" &&
                Number(s.opacity) > 0 &&
                r.width > 0 &&
                r.height > 0 &&
                r.left >= minX &&
                r.right <= maxX &&
                r.top >= minY &&
                r.bottom <= maxY &&
                n.scrollWidth <= n.clientWidth + 1 &&
                (s.overflowY === "visible" ||
                  n.scrollHeight <= n.clientHeight + 1)
              );
            };
            const nodes = [
              readout,
              meta,
              ...(meta.lastElementChild ? [meta.lastElementChild] : []),
              value,
              ...spans,
              sum,
            ];
            return nodes.every(uncut) &&
              meta.getBoundingClientRect().bottom <=
                value.getBoundingClientRect().top + 0.5
              ? "ok"
              : "bounds";
          },
          {
            meta: "2:00 → 1:00 · measured in reverse · GPX track",
            parts: ["1:00", "159 m", "+1 m net elev."],
            summary: "10–12 m · 299 m route",
          },
        );
        requireCriterion(
          readoutCheck === "ok",
          `expanded-reverse-readout-${readoutCheck}`,
        );
        const svgCheck = await profileSvg.evaluate((svg) => {
          const axes = svg.querySelectorAll(
            '[data-testid="profile-distance-axis-label"]',
          );
          const markers = svg.querySelectorAll(
            '[data-testid="profile-distance-landmarks"] text',
          );
          const elevs = [
            ...svg.querySelectorAll('text[text-anchor="end"]'),
          ].filter((n) => n.textContent?.trim() === "12 m");
          if (
            axes.length !== 1 ||
            markers.length !== 1 ||
            elevs.length !== 1 ||
            axes[0].textContent?.trim() !== "Distance" ||
            markers[0].textContent?.trim() !== "139 m"
          ) {
            return "labels";
          }
          const fill = (n) => {
            const s = getComputedStyle(n);
            return s.display !== "none" &&
              s.visibility === "visible" &&
              Number(s.opacity) > 0 &&
              Number(s.fillOpacity) > 0 &&
              s.fill &&
              s.fill !== "none" &&
              s.fill !== "transparent" &&
              s.fill !== "rgba(0, 0, 0, 0)"
              ? s.fill
              : null;
          };
          const [axis, marker, elev] = [axes[0], markers[0], elevs[0]];
          const [af, mf, ef] = [axis, marker, elev].map(fill);
          if (!af || af !== mf || !ef || af === ef) return "fill";
          const sb = svg.getBoundingClientRect();
          const [ab, mb, eb] = [axis, marker, elev].map((n) =>
            n.getBoundingClientRect(),
          );
          const inSvg = (r) =>
            r.width > 0 &&
            r.height > 0 &&
            r.left >= sb.left - 0.5 &&
            r.right <= sb.right + 0.5 &&
            r.top >= sb.top - 0.5 &&
            r.bottom <= sb.bottom + 0.5;
          const disjoint = (u, v) =>
            u.right <= v.left ||
            v.right <= u.left ||
            u.bottom <= v.top ||
            v.bottom <= u.top;
          return sb.width > 0 &&
            sb.height > 0 &&
            [ab, mb, eb].every(inSvg) &&
            ab.right < mb.left &&
            disjoint(ab, eb) &&
            disjoint(mb, eb)
            ? "ok"
            : "bounds";
        });
        requireCriterion(
          svgCheck === "ok",
          `expanded-distance-plot-${svgCheck}`,
        );
        await shot("zip-expanded-route-phone", { fullPage: false });
        await page.keyboard.press("Escape");
        await route.waitFor({ state: "hidden" });
        equal(
          await sample.inputValue(),
          "60",
          "collapse-keeps-selected-sample",
        );
        requireCriterion(
          await expand.evaluate((node) => node === document.activeElement),
          "collapse-restores-route-focus",
        );
      } else {
        await dialog
          .getByText("GPS routes excluded", { exact: true })
          .waitFor();
        equal(page.url(), destination.href, "zip-preview-address");
        equal(await download.count(), 0, "excluded-no-geojson");
        equal(
          await dialog.getByRole("slider").count(),
          0,
          "excluded-no-route-controls",
        );
      }
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "hidden" });
      equal(page.url(), chatUrl, "zip-escape-chat-address");
      const dashboardWorkouts = await json(
        "/api/dashboard/workouts?start=2026-06-01&end=2026-06-10",
      );
      const ride = dashboardWorkouts.workouts.find(
        (item) => item.activity_type === "Cycling",
      );
      requireCriterion(ride, "dashboard-ride-present");
      equal(
        dashboardWorkouts.workouts
          .filter((item) => item.has_saved_route === true)
          .map((item) => item.id)
          .sort((a, b) => a - b),
        include ? [workout.data.workout_id, ride.id].sort((a, b) => a - b) : [],
        "dashboard-saved-route-oracle",
      );
      await tab("Dashboard");
      const table = page.getByRole("region", {
        name: "Recent workouts table",
        exact: true,
      });
      const run = table.getByRole("button", {
        name: /5 Jun 2026.*Running/,
      });
      await run.waitFor();
      const describedBy = await run.getAttribute("aria-describedby");
      if (include) {
        requireCriterion(
          typeof describedBy === "string" && describedBy.length > 0,
          "included-route-cue-described-by",
        );
        equal(
          await page.evaluate(
            (id) => document.getElementById(id)?.textContent?.trim() ?? null,
            describedBy,
          ),
          "GPS route",
          "included-route-cue-text",
        );
        equal(
          await table.getByText("GPS route", { exact: true }).count(),
          2,
          "included-run-and-ride-route-cues",
        );
      } else {
        equal(describedBy, null, "excluded-no-route-cue-described-by");
        equal(
          await table.getByText("GPS route", { exact: true }).count(),
          0,
          "excluded-no-route-cue",
        );
      }
    });
  }
  await criterion("zip-gps-disconnected-route-parts", async () => {
    // run.py's ride track: two parts recorded 25 min and 2 km apart.
    await page.setViewportSize({ width: 390, height: 844 });
    const ride = page
      .getByRole("region", { name: "Recent workouts table", exact: true })
      .getByRole("button", { name: /8 Jun 2026.*Cycling/ });
    const cue = await ride.getAttribute("aria-describedby");
    equal(
      await page.evaluate((id) => document.getElementById(id)?.innerText, cue),
      "GPS route",
      "ride-route-cue",
    );
    await ride.focus();
    await page.keyboard.press("Enter");
    const route = page.getByRole("region", { name: "GPS Route", exact: true });
    const allParts = "GPS recorded 2 parts. Choose one to explore.";
    for (const text of [
      allParts,
      "All parts · simplified 2D",
      "GPS length uses all recorded points within each part. It skips gaps between parts and can differ from the workout distance.",
    ])
      await route.getByText(text, { exact: true }).waitFor();
    const overview = route.getByRole("img", {
      name: "Overhead overview of 2 parts, north up",
      exact: true,
    });
    await overview.waitFor();
    const facts = (name) =>
      page.getByLabel(name, { exact: true }).evaluate((list) =>
        Object.fromEntries(
          [...list.children].map((item) =>
            ["dt", "dd"].map((tag) => item.querySelector(tag)?.textContent),
          ),
        ),
      );
    equal(
      (await facts("Primary workout metrics")).Distance,
      "45 km",
      "ride-workout-distance-kept",
    );
    equal(
      await facts("GPS route summary (all parts)"),
      {
        "Displayed points": "500",
        "Approx. GPS length": "2.2 km",
        "Elevation range": "10–70 m",
      },
      "all-parts-facts-exclude-gap",
    );
    const strokes = await overview
      .locator('[data-testid="route-part-stroke"] polyline:first-child')
      .evaluateAll((lines) =>
        lines.map((line) =>
          line
            .getAttribute("points")
            .split(" ")
            .map((xy) => xy.split(",").map(Number)),
        ),
      );
    await shot("zip-route-parts-phone");
    const view = route.getByRole("combobox", { name: "Route view" });
    equal(
      await view.locator("option").allTextContents(),
      ["All parts", "Part 1", "Part 2"],
      "route-part-options",
    );
    await view.selectOption({ label: "Part 2" });
    await route.getByText("Part 2 of 2", { exact: true }).waitFor();
    // Even while one part is shown, the export holds every recorded part.
    const [file] = await Promise.all([
      page.waitForEvent("download"),
      route.getByRole("button", { name: "Download GeoJSON" }).click(),
    ]);
    let geo;
    try {
      geo = JSON.parse(await readFile(await file.path(), "utf8"));
    } finally {
      await file.delete();
    }
    routePartsOracle(geo, rideRouteParts);
    equal(
      strokes.map((stroke) => stroke.length),
      geo.coordinates.map((line) => line.length),
      "overview-one-stroke-per-part",
    );
    const span = ([x1, y1], [x2, y2]) => Math.hypot(x2 - x1, y2 - y1);
    const step = Math.max(
      ...strokes.flatMap((s) => s.slice(1).map((xy, i) => span(s[i], xy))),
    );
    requireCriterion(
      span(strokes[0].at(-1), strokes[1][0]) > 20 * step,
      "overview-gap-not-drawn",
    );
    const points = geo.coordinates[1].length;
    equal(
      await facts("Part 2 route summary"),
      {
        "Displayed points": String(points),
        "Approx. GPS length": "1.1 km",
        "Elevation range": "60–70 m",
      },
      "part-facts-exclude-gap",
    );
    // Part 2's clock restarts at 0 s; 3900 s would count part 1 and the gap.
    const sample = route.getByRole("slider", { name: "Route point" });
    for (const [key, value, at, time, distance, height] of [
      ["End", "1200", points, "20:00", "1.1 km", 70],
      ["Home", "0", 1, "0:00", "0 km", 60],
    ]) {
      await sample.press(key);
      equal(
        [
          await sample.inputValue(),
          await sample.getAttribute("aria-valuetext"),
        ],
        [
          value,
          `Point ${at} of ${points} · ${time} elapsed · ${distance} · ${height} m elevation`,
        ],
        "part-elapsed-excludes-gap",
      );
    }
    await view.selectOption({ label: "All parts" });
    await route.getByText(allParts, { exact: true }).waitFor();
  });
  await criterion("zip-gps-part-bend-measure", verifyPartBendMeasure);
}

try {
  browser = await browserEngine.launch();
  assertLaunchedBrowser(browser, browserName);
  const playwrightVersion = JSON.parse(
    await readFile(
      new URL("./node_modules/playwright/package.json", import.meta.url),
      "utf8",
    ),
  ).version;
  await writeFile(
    join(privateDir, "browser-runtime.json"),
    JSON.stringify(
      buildBrowserRuntime(browserName, playwrightVersion, browser.version()),
    ),
  );
  context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    serviceWorkers: "block",
  });
  await context.route("**/*", (route) => {
    if (new URL(route.request().url()).origin === base) return route.continue();
    errors.external++;
    return route.abort("blockedbyclient");
  });
  await context.routeWebSocket("**/*", (socket) => {
    errors.external++;
    socket.close();
  });
  page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.on("pageerror", () => errors.page++);
  page.on("console", (message) => {
    if (message.type() === "error") errors.console++;
  });
  page.on("request", (request) => {
    if (isChatPost(request)) chatPosts++;
    if (isConversationPost(request)) conversationPosts++;
  });
  page.on("requestfailed", (request) => {
    // Unmounted panels deliberately abort in-flight fetches; every other failure
    // remains a failing criterion (no retries, broad suppression or body logging).
    if (request.failure()?.errorText !== "net::ERR_ABORTED") {
      errors.request++;
      if (browserName === "webkit") {
        webkitCancelledRequestCode = mergeWebkitCancelledFetchCode(
          webkitCancelledRequestCode,
          classifyWebkitCancelledFetch(request, base),
        );
      }
    }
  });
  page.on("response", (response) => {
    if (response.status() >= 400) errors.http++;
  });
  await (phase === "journey" ? journey() : recovery());
  await criterion(`${phase}-no-browser-errors-or-external-egress`, async () => {
    for (const [category, count] of Object.entries(errors))
      criteria[`${phase}-no-${category}-errors`] = count === 0;
    requireCriterion(
      Object.values(errors).every((count) => count === 0),
      browserErrorFailureCode(browserName, errors, webkitCancelledRequestCode),
    );
  });
  exit = Object.values(criteria).every((value) => value === true) ? 0 : 1;
} catch (error) {
  criteria[current] = false;
  const code = /^[a-z][a-z0-9-]{0,100}$/.test(error.message)
    ? error.message
    : error.name;
  console.log(
    JSON.stringify({
      failed: current,
      code,
      location: error.stack?.match(/browser\.mjs:\d+:\d+/)?.[0],
      systemCode: error.code,
    }),
  );
  if (page) {
    await page
      .screenshot({
        path: join(artifacts, `${phase}-failure.png`),
        fullPage: true,
      })
      .catch(() => {});
  }
} finally {
  if (browser) await browser.close();
  await writeFile(join(privateDir, `${phase}.json`), JSON.stringify(criteria));
  process.exitCode = exit;
}
