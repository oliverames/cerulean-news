import { parseNonNegativeInteger } from "./utils.js";

const CACHE_FRESHNESS_CAP_MS = parseNonNegativeInteger(
  process.env.RSS_CACHE_FRESHNESS_CAP_MS,
  24 * 60 * 60 * 1000,
);
const BLUE_CROSS_DELAY_MS = parseNonNegativeInteger(
  process.env.RSS_BLUECROSSVT_DELAY_MS,
  5000,
);

const HOST_POLICIES = [
  {
    hostPattern: /(^|\.)bluecrossvt\.org$/i,
    throttleGroup: "bluecrossvt.org",
    throttleDelayMs: BLUE_CROSS_DELAY_MS,
    honorCacheControl: true,
    cacheFreshnessCapMs: CACHE_FRESHNESS_CAP_MS,
    noCrawl: true,
  },
];

export function isNoCrawlUrl(url) {
  return politenessPolicyFor(url)?.noCrawl === true;
}

export function politenessPolicyFor(url) {
  let hostname = "";
  try {
    hostname = new URL(url).hostname;
  } catch {
    return null;
  }
  if (!hostname) {
    return null;
  }

  return (
    HOST_POLICIES.find((policy) => policy.hostPattern.test(hostname)) || null
  );
}

function cacheControlDirectives(value = "") {
  const directives = new Map();
  for (const part of String(value).split(",")) {
    const [name, directiveValue = ""] = part.split("=");
    const key = name.trim().toLowerCase();
    if (key) {
      directives.set(key, directiveValue.trim().replace(/^"|"$/g, ""));
    }
  }
  return directives;
}

export function freshUntilFromHeaders(headers, now = new Date(), capMs = 0) {
  const getHeader = (name) => headers?.get?.(name) ?? "";
  const directives = cacheControlDirectives(getHeader("cache-control"));
  if (directives.has("no-store") || directives.has("no-cache")) {
    return "";
  }

  const maxAgeSeconds = Number.parseInt(
    directives.get("s-maxage") ?? directives.get("max-age") ?? "",
    10,
  );
  if (!Number.isFinite(maxAgeSeconds) || maxAgeSeconds <= 0) {
    return "";
  }

  const ageSeconds = Number.parseInt(getHeader("age"), 10);
  const remainingMs =
    (maxAgeSeconds - (Number.isFinite(ageSeconds) && ageSeconds > 0 ? ageSeconds : 0)) *
    1000;
  if (remainingMs <= 0) {
    return "";
  }

  const boundedMs = capMs > 0 ? Math.min(remainingMs, capMs) : remainingMs;
  return new Date(now.valueOf() + boundedMs).toISOString();
}
