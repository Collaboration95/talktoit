// Private, source-neutral observation of rendered panels. No application hooks,
// data mutation, chart module imports or source-specific timing delays are installed.
export async function capturePreviousCanvases(page) {
  await page.evaluate(() => {
    window.__ttiPreviousCanvases = new WeakSet(
      document.querySelectorAll("canvas"),
    );
  });
}

const HEALTH_DATE_FORMAT = new Intl.DateTimeFormat("en-SG", {
  dateStyle: "medium",
  timeZone: "Asia/Singapore",
});
const CAPABILITY_LABELS = {
  steps: "Steps",
  resting_hr: "Resting HR",
  hrv: "HRV (SDNN)",
  active_energy: "Active Energy",
  activity_rings: "Activity Rings",
  sleep: "Sleep",
  workouts: "Workouts",
  distance: "Walking, running or cycling distance (records)",
};
const CAPABILITY_STATES = {
  available: "Available",
  unavailable: "Unavailable",
  out_of_range: "Out of range",
  malformed: "Malformed",
  unsupported: "Unsupported",
  unknown: "Unknown",
};
function formatIsoDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000-"))
    return null;
  const dt = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(dt.getTime()) || dt.toISOString().slice(0, 10) !== value) return null;
  return HEALTH_DATE_FORMAT.format(new Date(`${value}T12:00:00+08:00`)).replace(/\bSept\b/, "Sep");
}
function expectedCapabilitiesHeading(scope) {
  const title = "Metric Availability";
  const [start, end] = [formatIsoDate(scope?.start), formatIsoDate(scope?.end)];
  const period =
    start && end && scope.start <= scope.end
      ? scope.start === scope.end
        ? start
        : `${start} to ${end}`
      : "All imported data";
  return { title, period, ariaLabel: `${title} (${period})` };
}
function expectedCapabilityChip(flag, filtered) {
  const state =
    flag?.state == null
      ? flag?.present === true
        ? "available"
        : flag?.present === false
          ? "unavailable"
          : "unknown"
      : typeof flag.state === "string" && Object.hasOwn(CAPABILITY_STATES, flag.state)
        ? flag.state
        : "unknown";
  const label =
    flag.name === "workouts" && filtered
      ? "Workouts (before filtering)"
      : Object.hasOwn(CAPABILITY_LABELS, flag.name)
        ? CAPABILITY_LABELS[flag.name]
        : flag.name.replaceAll("_", " ");
  return `${label}${state === "available" ? " ✓" : ""} ${CAPABILITY_STATES[state]}`;
}

export async function waitForRenderedPanels(
  page,
  phase,
  { scope = {}, granularity = "week" } = {},
) {
  const bodies = await phase.bodies();
  const filtered = Boolean(scope?.activityType || scope?.activity_type || scope?.source);
  // Only derived structural counts and readiness flags cross into the page.
  // Actual body values stay in the private ledger/Playwright response objects.
  const expected = Object.entries(bodies).map(([endpoint, body]) => ({
    heading: endpoint === "capabilities" ? expectedCapabilitiesHeading(scope) : null,
    endpoint,
    empty:
      endpoint === "summary"
        ? body.days.length === 0
        : endpoint === "capabilities"
          ? body.capabilities.length === 0
          : false,
    stages_message: endpoint === "sleep_stages" ? body.message : null,
    stage_names:
      endpoint === "sleep_stages" && body.stage_data_available
        ? Object.keys(body.stages_hours)
        : [],
    rows: endpoint === "workouts" ? body.workouts.length : 0,
    chart:
      endpoint === "summary"
        ? body.days.length > 0
        : endpoint === "volume"
          ? body.series.length > 0
          : ["steps", "heart", "sleep"].includes(endpoint)
            ? body.series.some((p) => p.value !== null)
            : false,
    caps:
      endpoint === "capabilities"
        ? body.capabilities.map((c) => expectedCapabilityChip(c, filtered))
        : [],
  }));
  await page.waitForFunction(
    ({ expected, scope, granularity }) => {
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
      const sections = [...document.querySelectorAll("section")];
      if (
        !sections.length ||
        document.querySelector('[data-testid="tab-loading"]')
      )
        return false;
      if (
        document.body.textContent.includes("Could not load") ||
        document.body.textContent.includes("Chart could not be loaded")
      )
        return false;
      for (const item of expected) {
        if (item.endpoint === "status") {
          if (!document.querySelector('[aria-label="Imported data coverage"]'))
            return false;
          continue;
        }
        const section = sections.find((s) =>
          s.querySelector("h2")?.textContent.startsWith(titles[item.endpoint]),
        );
        if (
          !section ||
          section.querySelector('[data-testid^="panel-loading-"]') ||
          section.textContent.includes("Loading chart…")
        )
          return false;
        if (item.chart) {
          const canvases = [...section.querySelectorAll("canvas")];
          if (
            !canvases.length ||
            canvases.some(
              (c) =>
                window.__ttiPreviousCanvases?.has(c) ||
                c.width <= 0 ||
                c.height <= 0 ||
                c.getBoundingClientRect().width <= 0 ||
                c.getBoundingClientRect().height <= 0,
            )
          )
            return false;
        } else if (
          ["steps", "heart", "sleep", "volume"].includes(item.endpoint) &&
          !section.textContent.includes("No data")
        )
          return false;
        if (
          item.endpoint === "workouts" &&
          (section.querySelectorAll("tbody tr").length !== item.rows ||
            (!item.rows &&
              !section.textContent.includes("No workouts match this scope")))
        )
          return false;
        if (item.empty && !section.textContent.includes("No data"))
          return false;
        if (
          item.endpoint === "sleep_stages" &&
          (!section.textContent.includes(item.stages_message) ||
            !item.stage_names.every((name) =>
              [...section.querySelectorAll("dt")].some(
                (dt) => dt.textContent.toLowerCase() === name.toLowerCase(),
              ),
            ))
        )
          return false;
        if (item.endpoint === "capabilities") {
          const norm = (value) => value.replace(/\s+/g, " ").trim();
          const h2 = section.querySelector("h2");
          const spans = h2 ? [...h2.querySelectorAll("span")] : [];
          const headingOk =
            h2?.getAttribute("aria-label") === item.heading.ariaLabel &&
            spans.length === 2 &&
            norm(spans[0].textContent) === item.heading.title &&
            norm(spans[1].textContent) === item.heading.period;
          const list = section.querySelector("ul");
          const items = list ? [...list.querySelectorAll("li")] : [];
          const listOk = !item.caps.length
            ? !list && section.querySelectorAll("li").length === 0
            : list?.getAttribute("aria-label") === "Metric availability" &&
              items.length === item.caps.length &&
              section.querySelectorAll("li").length === item.caps.length &&
              item.caps.every((text, i) => norm(items[i].textContent) === text);
          if (!headingOk || !listOk) return false;
        }
        if (
          item.endpoint === "volume" &&
          !section
            .querySelector(`button[aria-pressed="true"]`)
            ?.textContent.toLowerCase()
            .includes(granularity)
        )
          return false;
      }
      if (
        scope.start &&
        (!location.search.includes(scope.start) ||
          !location.search.includes(scope.end))
      )
        return false;
      return true;
    },
    { expected, scope, granularity },
  );
}

// Restore state of the one Chat section as its reader sees it. Copies and
// notices outside it never count. Duplicate Chat sections fail as mismatch even
// for legacy builds. A restored answer needs one matching visible drawn canvas,
// whose own aria-hidden is expected. While waiting, pending states return false
// so polling continues.
function chatRestoreState({ question, waiting }) {
  const recovery =
    /This saved answer (could not be restored|is unavailable)|This answer could not be displayed/;
  const visible = (node) => {
    const box = node.getBoundingClientRect();
    return (
      box.width > 0 &&
      box.height > 0 &&
      node.checkVisibility({ opacityProperty: true, visibilityProperty: true })
    );
  };
  const shown = (node) => !node.closest('[aria-hidden="true"]') && visible(node);
  const drawn = (canvas) => {
    if (
      canvas.width <= 0 ||
      canvas.height <= 0 ||
      !canvas.parentElement ||
      canvas.parentElement.closest('[aria-hidden="true"]') ||
      !visible(canvas)
    )
      return false;
    const ctx = canvas.getContext("2d");
    return Boolean(
      ctx &&
        ctx
          .getImageData(0, 0, canvas.width, canvas.height)
          .data.some((value, i) => i % 4 === 3 && value > 0),
    );
  };
  const pending = (state) => (waiting ? false : state);
  const chats = document.querySelectorAll('section[aria-label="Chat"]');
  if (!chats.length) return pending("absent");
  if (chats.length > 1) return "mismatch";
  const [chat] = chats;
  const all = (selector) => [...chat.querySelectorAll(selector)].filter(shown);
  const status = all('[role="status"]').map((node) => node.textContent);
  if (status.some((text) => text.includes("Checking your previous chat")))
    return pending("checking");
  if (
    all('[role="alert"], [aria-label="Read-only conversation"]').length ||
    status.some((text) =>
      /different import|reopen this chat|following up on is unavailable/.test(
        text,
      ),
    )
  )
    return "notice";
  const chatCanvases = chat.querySelectorAll("canvas").length;
  // Each transcript turn, of any status, has one focusable question paragraph.
  const asked = chat.querySelectorAll('p[tabindex="-1"]');
  if (!asked.length) return chatCanvases ? "mismatch" : pending("empty");
  const [turn] = asked;
  const frame = turn.parentElement?.parentElement;
  if (!frame?.parentElement) return "mismatch";
  const answer = [...frame.parentElement.children].filter((n) => n !== frame);
  const canvases = answer.flatMap((node) => [
    ...node.querySelectorAll("canvas"),
  ]);
  if (
    asked.length !== 1 ||
    turn.textContent !== question ||
    !turn.parentElement.querySelector(':scope > button[aria-expanded="true"]') ||
    answer.some((node) => recovery.test(node.textContent)) ||
    canvases.length > 1 ||
    chatCanvases !== canvases.length
  )
    return "mismatch";
  return shown(turn) && canvases.length === 1 && drawn(canvases[0])
    ? "restored"
    : pending("pending");
}

// Wait for the restore outcome, which is "restored", "notice" or "mismatch".
export async function waitForRestoredChat(page, question) {
  const result = await page.waitForFunction(chatRestoreState, {
    question,
    waiting: true,
  });
  return result.jsonValue();
}

// One immediate observation of the same state.
export function chatRestoreNow(page, question) {
  return page.evaluate(chatRestoreState, { question, waiting: false });
}
