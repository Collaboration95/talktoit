import { chromium, webkit } from "playwright";

export const DEFAULT_BROWSER = "chromium";
export const SUPPORTED_BROWSERS = Object.freeze(["chromium", "webkit"]);
export const DEFAULT_BROWSER_ERROR_CODE =
  "unexpected-browser-network-or-runtime-error";

const BROWSER_ENGINES = new Map([
  ["chromium", chromium],
  ["webkit", webkit],
]);

const WEBKIT_CANCELLED_FETCH_CODES = new Map([
  ["cancelled", "webkit-requestfailed-same-origin-get-fetch-cancelled"],
  [
    "Cancelled",
    "webkit-requestfailed-same-origin-get-fetch-cancelled-titlecase",
  ],
  [
    "Load request cancelled",
    "webkit-requestfailed-same-origin-get-fetch-load-request-cancelled",
  ],
]);
const WEBKIT_CANCELLED_FETCH_CODE_SET = new Set(
  WEBKIT_CANCELLED_FETCH_CODES.values(),
);

export function resolveBrowserEngine(name = DEFAULT_BROWSER) {
  if (typeof name !== "string" || !BROWSER_ENGINES.has(name)) {
    throw new Error("unsupported-browser-engine");
  }
  return { name, engine: BROWSER_ENGINES.get(name) };
}

export function parseBrowserArg(argv) {
  let selected;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    let value;
    if (arg === "--browser") {
      if (i + 1 >= argv.length) throw new Error("missing-browser-value");
      value = argv[(i += 1)];
    } else if (arg.startsWith("--browser=")) {
      value = arg.slice("--browser=".length);
    } else {
      throw new Error("unsupported-browser-argument");
    }
    if (selected !== undefined) throw new Error("duplicate-browser-argument");
    selected = value;
  }
  return resolveBrowserEngine(selected ?? DEFAULT_BROWSER);
}

export function assertLaunchedBrowser(browser, expectedName) {
  const { name } = resolveBrowserEngine(expectedName);
  if (
    typeof browser?.browserType !== "function" ||
    browser.browserType()?.name?.() !== name
  ) {
    throw new Error("browser-engine-mismatch");
  }
  return name;
}

export function buildBrowserRuntime(name, playwrightVersion, browserVersion) {
  const { name: engineName } = resolveBrowserEngine(name);
  if (typeof playwrightVersion !== "string" || !playwrightVersion) {
    throw new Error("invalid-playwright-version");
  }
  if (typeof browserVersion !== "string" || !browserVersion) {
    throw new Error("invalid-browser-version");
  }
  return {
    playwright: playwrightVersion,
    [engineName]: browserVersion,
  };
}

export function classifyWebkitCancelledFetch(request, base) {
  if (
    request?.method?.() !== "GET" ||
    request?.resourceType?.() !== "fetch" ||
    request?.isNavigationRequest?.() !== false
  ) {
    return null;
  }
  const url = request?.url?.();
  if (
    typeof url !== "string" ||
    typeof base !== "string" ||
    !URL.canParse(url) ||
    !URL.canParse(base)
  ) {
    return null;
  }
  const baseOrigin = new URL(base).origin;
  if (baseOrigin === "null" || new URL(url).origin !== baseOrigin) {
    return null;
  }
  const errorText = request?.failure?.()?.errorText;
  return typeof errorText === "string"
    ? (WEBKIT_CANCELLED_FETCH_CODES.get(errorText) ?? null)
    : null;
}

export function mergeWebkitCancelledFetchCode(current, matched) {
  if (current === undefined) return matched;
  return current === matched ? current : null;
}

export function browserErrorFailureCode(
  browserName,
  errors,
  webkitCancelledCode,
) {
  if (
    browserName === "webkit" &&
    errors &&
    errors.request > 0 &&
    Object.entries(errors).every(([category, count]) =>
      category === "request" ? count > 0 : count === 0,
    ) &&
    typeof webkitCancelledCode === "string" &&
    WEBKIT_CANCELLED_FETCH_CODE_SET.has(webkitCancelledCode)
  ) {
    return webkitCancelledCode;
  }
  return DEFAULT_BROWSER_ERROR_CODE;
}
