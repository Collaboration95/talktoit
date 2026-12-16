import assert from "node:assert/strict";
import { chromium, webkit } from "playwright";
import {
  equal,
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
  DEFAULT_BROWSER,
  DEFAULT_BROWSER_ERROR_CODE,
  mergeWebkitCancelledFetchCode,
  parseBrowserArg,
  resolveBrowserEngine,
} from "./engine.mjs";

const { name: browserName, engine: browserEngine } = parseBrowserArg(
  process.argv.slice(2),
);

// Mutation sensitivity: a plausible-looking zero substitution must fail the same
// acceptance assertion used for real HTTP/CLI/browser results.
const envelope = {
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
      { unit: "bpm", this_value: null, last_value: 42 },
      { unit: "ms", this_value: 30, last_value: null },
    ].map((row) => ({
      ...row,
      delta: null,
      this_requested_days: 1,
      last_requested_days: 1,
    })),
  },
};
zeroMissingOracle(envelope);
const broken = structuredClone(envelope);
broken.data.metrics[0].this_value = null;
assert.throws(() => zeroMissingOracle(broken), /zero-is-not-missing/);
assert.throws(
  () => equal("wrong-dataset", "expected-dataset", "identity"),
  /identity/,
);

// run.py's ride as import samples it: each 401-point part keeps 250 points.
const degree = 1 / 111_195.08;
const part = (east, north, eastFirst) =>
  Array.from({ length: 250 }, (_, k) => {
    const index = Math.round((k * 400) / 249);
    const ahead = Math.min(index, 200) * 2.75;
    const turned = Math.max(index - 200, 0) * 2.75;
    const [x, y] = eastFirst ? [ahead, turned] : [turned, ahead];
    return [0.01 + (east + x) * degree, 0.01 + (north + y) * degree];
  });
const route = {
  type: "MultiLineString",
  coordinates: [part(0, 0, true), part(2550, 550, false)],
};
routePartsOracle(route, rideRouteParts);
const shift = (line, metres) => line.map(([x, y]) => [x + metres * degree, y]);
const [west, east] = route.coordinates;
for (const [message, coordinates, type = "MultiLineString", extra] of [
  ["route-parts-joined", [...west, ...east], "LineString"],
  ["route-part-count", [west]],
  ["route-point-count", [west, east.slice(1)]],
  ["route-part-gap", [west, shift(east, -2000)]],
  ["route-part-jump", [west.with(125, shift([west[125]], 2000)[0]), east]],
  ["route-part-order", [east, west]],
  ["route-part-2d", [west, east.with(0, [...east[0], 60])]],
  ["route-fields", route.coordinates, undefined, { properties: {} }],
]) {
  const broken = { type, coordinates, ...extra };
  assert.throws(() => routePartsOracle(broken, rideRouteParts), { message });
}

assert.equal(DEFAULT_BROWSER, "chromium");
assert.deepEqual(parseBrowserArg([]), { name: "chromium", engine: chromium });
assert.deepEqual(resolveBrowserEngine(), {
  name: "chromium",
  engine: chromium,
});
assert.deepEqual(parseBrowserArg(["--browser", "chromium"]), {
  name: "chromium",
  engine: chromium,
});
assert.deepEqual(parseBrowserArg(["--browser=chromium"]), {
  name: "chromium",
  engine: chromium,
});
assert.deepEqual(parseBrowserArg(["--browser", "webkit"]), {
  name: "webkit",
  engine: webkit,
});
assert.deepEqual(parseBrowserArg(["--browser=webkit"]), {
  name: "webkit",
  engine: webkit,
});
for (const invalid of [
  "firefox",
  "chrome",
  "",
  "Chromium",
  "/usr/bin/safari",
  "toString",
  "__proto__",
  "constructor",
]) {
  assert.throws(() => resolveBrowserEngine(invalid), {
    message: "unsupported-browser-engine",
  });
  assert.throws(() => parseBrowserArg(["--browser", invalid]), {
    message: "unsupported-browser-engine",
  });
}
assert.throws(() => parseBrowserArg(["--browser="]), {
  message: "unsupported-browser-engine",
});
assert.throws(() => parseBrowserArg(["--browser"]), {
  message: "missing-browser-value",
});
for (const invalidArgs of [
  ["--b", "webkit"],
  ["--b=webkit"],
  ["--channel", "chrome"],
  ["webkit"],
]) {
  assert.throws(() => parseBrowserArg(invalidArgs), {
    message: "unsupported-browser-argument",
  });
}
for (const duplicateArgs of [
  ["--browser", "chromium", "--browser", "chromium"],
  ["--browser", "webkit", "--browser", "webkit"],
  ["--browser=webkit", "--browser=webkit"],
  ["--browser", "chromium", "--browser", "webkit"],
]) {
  assert.throws(() => parseBrowserArg(duplicateArgs), {
    message: "duplicate-browser-argument",
  });
}
assert.deepEqual(buildBrowserRuntime("chromium", "1.63.0", "153.0.8010.12"), {
  playwright: "1.63.0",
  chromium: "153.0.8010.12",
});
assert.deepEqual(buildBrowserRuntime("webkit", "1.63.0", "18.4"), {
  playwright: "1.63.0",
  webkit: "18.4",
});
assert.throws(() => buildBrowserRuntime("firefox", "1.63.0", "1.0"), {
  message: "unsupported-browser-engine",
});
assert.throws(() => buildBrowserRuntime("webkit", "", "18.4"), {
  message: "invalid-playwright-version",
});
assert.throws(() => buildBrowserRuntime("webkit", "1.63.0", ""), {
  message: "invalid-browser-version",
});
assert.equal(
  assertLaunchedBrowser({ browserType: () => ({ name: () => "webkit" }) }, "webkit"),
  "webkit",
);
assert.throws(
  () =>
    assertLaunchedBrowser(
      { browserType: () => ({ name: () => "chromium" }) },
      "webkit",
    ),
  { message: "browser-engine-mismatch" },
);

const mockRequest = ({
  method = "GET",
  resourceType = "fetch",
  isNavigationRequest = false,
  url = "http://127.0.0.1:8123/api/summary",
  errorText = "cancelled",
} = {}) => ({
  method: () => method,
  resourceType: () => resourceType,
  isNavigationRequest: () => isNavigationRequest,
  url: () => url,
  failure: () => (errorText === null ? null : { errorText }),
});
const webkitBase = "http://127.0.0.1:8123";
for (const [errorText, expectedCode] of [
  ["cancelled", "webkit-requestfailed-same-origin-get-fetch-cancelled"],
  [
    "Cancelled",
    "webkit-requestfailed-same-origin-get-fetch-cancelled-titlecase",
  ],
  [
    "Load request cancelled",
    "webkit-requestfailed-same-origin-get-fetch-load-request-cancelled",
  ],
]) {
  const code = classifyWebkitCancelledFetch(
    mockRequest({ errorText }),
    webkitBase,
  );
  assert.equal(code, expectedCode);
  assert.match(code, /^[a-z][a-z0-9-]{0,100}$/);
  assert.equal(
    mergeWebkitCancelledFetchCode(
      mergeWebkitCancelledFetchCode(undefined, code),
      code,
    ),
    expectedCode,
  );
  assert.equal(
    browserErrorFailureCode(
      "webkit",
      { page: 0, console: 0, external: 0, request: 2, http: 0 },
      expectedCode,
    ),
    expectedCode,
  );
  assert.equal(
    browserErrorFailureCode(
      "chromium",
      { page: 0, console: 0, external: 0, request: 2, http: 0 },
      expectedCode,
    ),
    DEFAULT_BROWSER_ERROR_CODE,
  );
}
for (const nonMatching of [
  mockRequest({ method: "POST" }),
  mockRequest({ resourceType: "script" }),
  mockRequest({ isNavigationRequest: true }),
  mockRequest({ url: "http://127.0.0.1:9999/api/summary" }),
  mockRequest({ url: "https://example.com/api/summary" }),
  mockRequest({ url: "not-a-url" }),
  mockRequest({ errorText: "net::ERR_ABORTED" }),
  mockRequest({ errorText: "Load failed" }),
  mockRequest({ errorText: "toString" }),
  mockRequest({ errorText: null }),
]) {
  assert.equal(classifyWebkitCancelledFetch(nonMatching, webkitBase), null);
}
assert.equal(
  mergeWebkitCancelledFetchCode(
    "webkit-requestfailed-same-origin-get-fetch-cancelled",
    "webkit-requestfailed-same-origin-get-fetch-cancelled-titlecase",
  ),
  null,
);
assert.equal(
  mergeWebkitCancelledFetchCode(
    "webkit-requestfailed-same-origin-get-fetch-cancelled",
    null,
  ),
  null,
);
assert.equal(
  browserErrorFailureCode(
    "webkit",
    { page: 1, console: 0, external: 0, request: 1, http: 0 },
    "webkit-requestfailed-same-origin-get-fetch-cancelled",
  ),
  DEFAULT_BROWSER_ERROR_CODE,
);
assert.equal(
  browserErrorFailureCode(
    "webkit",
    { page: 0, console: 0, external: 0, request: 1, http: 0 },
    "arbitrary-unregistered-code",
  ),
  DEFAULT_BROWSER_ERROR_CODE,
);

const browser = await browserEngine.launch();
try {
  assertLaunchedBrowser(browser, browserName);
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.setContent(
    "<!doctype html><html><body><button>Recovery</button></body></html>",
  );
  const dimensions = () =>
    page.evaluate(() => ({
      width: innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
    }));
  withinViewport(await dimensions(), 390);
  await page.evaluate(() => {
    const broken = document.createElement("div");
    broken.style.width = "2000px";
    broken.style.height = "10px";
    document.body.append(broken);
  });
  let rejected = false;
  try {
    withinViewport(await dimensions(), 390);
  } catch {
    rejected = true;
  }
  requireCriterion(rejected, "injected-browser-overflow-not-detected");
  console.log(
    JSON.stringify({
      browser: browserName,
      version: browser.version(),
      zeroMutationRejected: true,
      identityMutationRejected: true,
      routePartMutationsRejected: true,
      browserSelectionValidated: true,
      browserOverflowMutationRejected: true,
    }),
  );
} finally {
  await browser.close();
}
