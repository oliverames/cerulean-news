import { readText } from "./fsx.js";
import { finalUrlFrom, proxiedRequest } from "./egress.js";
import {
  mapWithConcurrency,
  parseDate,
  parseNonNegativeInteger,
  parsePositiveInteger,
  sleep,
} from "./utils.js";
import { isObituaryItem } from "./filters.js";
import { freshUntilFromHeaders, politenessPolicyFor } from "./politeness.js";
import {
  mergeFacebookPagePostItem,
  parseBcbsAssociationNewsItems,
  parseBlueCrossVtListingItems,
  parseCnnHealthSitemapItems,
  parseFacebookPageHtml,
  parseFacebookPostHtml,
  parseFeedItems,
  isFeedDocument,
  parseMediaTrackerSeedItems,
  parseUvmHealthNewsroomItems,
} from "./parsers.js";

const REQUEST_TIMEOUT_MS = parsePositiveInteger(
  process.env.RSS_TIMEOUT_MS,
  12000,
);
const SOURCE_CONCURRENCY = parsePositiveInteger(
  process.env.RSS_SOURCE_CONCURRENCY,
  4,
);
function globalCacheFreshnessCapMs() {
  return parseNonNegativeInteger(
    process.env.RSS_GLOBAL_CACHE_FRESHNESS_CAP_MS,
    60 * 60 * 1000,
  );
}
const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const MAX_FETCH_ATTEMPTS = parsePositiveInteger(
  process.env.RSS_FETCH_ATTEMPTS,
  3,
);
const MAX_RESPONSE_BYTES = parsePositiveInteger(
  process.env.RSS_MAX_RESPONSE_BYTES,
  10 * 1024 * 1024,
);
const PRIMARY_COOLDOWN_FORBIDDEN_MS = 24 * 60 * 60 * 1000;
const PRIMARY_COOLDOWN_RATE_LIMITED_MS = 2 * 60 * 60 * 1000;
const PRIMARY_COOLDOWN_ERROR_MS = 60 * 60 * 1000;

const DOMAIN_QUEUES = new Map();
const PER_DOMAIN_DELAY_MS = parseNonNegativeInteger(
  process.env.RSS_DOMAIN_DELAY_MS,
  1000,
);
const MAX_RETRY_SLEEP_MS = 15000;

export async function throttleRequest(url, throttleGroup = "", throttleDelayMs) {
  let hostname = "";
  try {
    hostname = new URL(url).hostname;
  } catch {
    return;
  }
  if (!hostname) {
    return;
  }

  const policy = politenessPolicyFor(url);
  const delayMs = parseNonNegativeInteger(
    throttleDelayMs ?? policy?.throttleDelayMs,
    PER_DOMAIN_DELAY_MS,
  );
  const queueKey = throttleGroup || policy?.throttleGroup || hostname;
  const previousSlot = DOMAIN_QUEUES.get(queueKey) || Promise.resolve();
  DOMAIN_QUEUES.set(
    queueKey,
    previousSlot.then(() => sleep(delayMs)),
  );
  await previousSlot;
}

function charsetFromContentType(contentType = "") {
  const match = /charset\s*=\s*"?([\w.-]+)"?/i.exec(contentType || "");
  return match ? match[1].toLowerCase() : "";
}

function sniffCharsetFromBody(buffer) {
  const head = buffer.subarray(0, 1024).toString("latin1");
  const match =
    /<\?xml[^>]*encoding=["']([\w.-]+)["']/i.exec(head) ||
    /<meta[^>]+charset=["']?([\w.-]+)/i.exec(head);
  return match ? match[1].toLowerCase() : "";
}

function tryDecode(buffer, label, fatal = false) {
  try {
    return new TextDecoder(label, { fatal }).decode(buffer);
  } catch {
    return null;
  }
}

function decodeBodyBytes(buffer, declaredCharset = "") {
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return tryDecode(buffer, "utf-16le") ?? new TextDecoder().decode(buffer);
  }
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    return tryDecode(buffer, "utf-16be") ?? new TextDecoder().decode(buffer);
  }

  const utf8 = tryDecode(buffer, "utf-8", true);
  if (utf8 !== null) {
    return utf8;
  }

  const charset = declaredCharset || sniffCharsetFromBody(buffer);
  if (charset && charset !== "utf-8" && charset !== "utf8") {
    const decoded = tryDecode(buffer, charset);
    if (decoded !== null) {
      return decoded;
    }
  }
  return new TextDecoder().decode(buffer);
}

export async function readResponseTextWithLimit(
  response,
  maxBytes = MAX_RESPONSE_BYTES,
) {
  function oversizedError(detail) {
    const error = new Error(`Response body exceeds ${maxBytes} bytes${detail}`);
    error.nonRetryable = true;
    return error;
  }

  const declaredLength = Number.parseInt(
    response.headers?.get?.("content-length") ?? "",
    10,
  );
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    await response.body?.cancel();
    throw oversizedError(` (content-length ${declaredLength})`);
  }

  if (!response.body) {
    return response.text();
  }

  const reader = response.body.getReader();
  const chunks = [];
  let receivedBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    receivedBytes += value.byteLength;
    if (receivedBytes > maxBytes) {
      await reader.cancel();
      throw oversizedError("");
    }
    chunks.push(value);
  }

  return decodeBodyBytes(
    Buffer.concat(chunks, receivedBytes),
    charsetFromContentType(response.headers?.get?.("content-type")),
  );
}

function retryAfterMsFromHeader(value) {
  const trimmed = String(value ?? "").trim();
  if (!trimmed) {
    return 0;
  }

  if (/^\d+$/.test(trimmed)) {
    return parsePositiveInteger(trimmed, 0) * 1000;
  }

  const date = parseDate(trimmed);
  if (date) {
    const deltaMs = date.valueOf() - Date.now();
    return deltaMs > 0 ? deltaMs : 0;
  }

  return 0;
}

function responseHeaderState(response) {
  return {
    etag: response.headers?.get?.("etag") || "",
    lastModified: response.headers?.get?.("last-modified") || "",
  };
}

async function discardResponseBody(response) {
  try {
    await response.body?.cancel();
  } catch {
    // Already consumed, errored, or absent — nothing to release.
  }
}

function conditionalRequestHeaders(conditional = {}) {
  const headers = {};
  const useEtag = conditional.etag && !conditional.preferLastModified;
  if (useEtag) {
    headers["if-none-match"] = conditional.etag;
  }
  if (conditional.lastModified) {
    headers["if-modified-since"] = conditional.lastModified;
  }
  return headers;
}

function revalidationWasIneffective(response, conditional = {}) {
  if (!conditional.etag || !conditional.lastModified) {
    return false;
  }
  if (conditional.preferLastModified) {
    return false;
  }
  const { etag, lastModified } = responseHeaderState(response);
  return etag === conditional.etag && lastModified === conditional.lastModified;
}

function withCauseDetail(error) {
  const detail = error?.cause?.code || error?.cause?.message;
  if (!detail || String(error.message).includes(String(detail))) {
    return error;
  }
  return new Error(`${error.message} (${detail})`, { cause: error.cause });
}

export async function fetchText(url, accept, options = {}) {
  let lastError = null;
  const policy = politenessPolicyFor(url);
  if (policy?.noCrawl) {
    throw new Error(`Crawling ${new URL(url).hostname} is disabled by policy`);
  }
  const now = options.now || new Date();
  const freshCapMs = policy?.honorCacheControl
    ? policy.cacheFreshnessCapMs
    : globalCacheFreshnessCapMs();
  const freshUntilFor = (headers) =>
    freshCapMs > 0
      ? freshUntilFromHeaders(headers, now, freshCapMs)
      : "";

  for (let attempt = 1; attempt <= MAX_FETCH_ATTEMPTS; attempt += 1) {
    if (attempt > 1 && options.beforeRetry) {
      await options.beforeRetry(attempt);
    }
    try {
      const headers = {
        accept,
        "user-agent": USER_AGENT,
        "accept-language": "en-US,en;q=0.9",
        "sec-ch-ua": '"Chromium";v="124", "Google Chrome";v="124", "Not-A.Brand";v="99"',
        "sec-ch-ua-mobile": "?0",
        "sec-ch-ua-platform": '"macOS"',
        "sec-fetch-dest": "document",
        "sec-fetch-mode": "navigate",
        "sec-fetch-site": "none",
        "sec-fetch-user": "?1",
        ...conditionalRequestHeaders(options.conditionalHeaders),
      };

      const request = proxiedRequest(url, headers);
      const response = await fetch(request.url, {
        headers: request.headers,
        redirect: "follow",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      if (response.status === 304) {
        return {
          text: "",
          url: finalUrlFrom(response, url, request.proxied),
          notModified: true,
          ...responseHeaderState(response),
          freshUntil: freshUntilFor(response.headers),
        };
      }

      if (!response.ok) {
        await discardResponseBody(response);
        const error = new Error(`HTTP ${response.status} while fetching ${url}`);
        error.status = response.status;
        const retryAfterMs = retryAfterMsFromHeader(
          response.headers.get("retry-after"),
        );
        if (retryAfterMs > 0) {
          error.retryAfterMs = retryAfterMs;
        }
        throw error;
      }

      return {
        text: await readResponseTextWithLimit(response),
        url: finalUrlFrom(response, url, request.proxied),
        ...responseHeaderState(response),
        preferLastModified:
          options.conditionalHeaders?.preferLastModified === true ||
          revalidationWasIneffective(response, options.conditionalHeaders),
        freshUntil: freshUntilFor(response.headers),
      };
    } catch (error) {
      lastError = error;

      const isRetryableClientStatus =
        error.status === 429 || error.status === 408;
      const isClientError =
        error.status >= 400 && error.status < 500 && !isRetryableClientStatus;
      if (isClientError || error.nonRetryable || attempt === MAX_FETCH_ATTEMPTS) {
        break;
      }

      const retryDelayMs = error.retryAfterMs || 750 * attempt;
      if (retryDelayMs > MAX_RETRY_SLEEP_MS) {
        break;
      }
      await sleep(retryDelayMs);
    }
  }

  throw withCauseDetail(lastError);
}

async function enrichFacebookPageItemsFromPosts(pageItems, source) {
  return mapWithConcurrency(pageItems, 2, async (pageItem) => {
    try {
      await throttleSourceRequest(source, pageItem.link);
      const { text: postHtml } = await fetchText(
        pageItem.link,
        "text/html, application/xhtml+xml, */*",
        {
          beforeRetry: () => throttleSourceRequest(source, pageItem.link),
        },
      );
      const postItem = parseFacebookPostHtml(postHtml, {
        ...source,
        title: pageItem.title,
        pubDate: pageItem.pubDate,
        facebookPostUrl: pageItem.link,
      });
      return mergeFacebookPagePostItem(pageItem, postItem, source);
    } catch (error) {
      console.warn(
        `Failed to enrich Facebook post ${pageItem.link}: ${error.message}`,
      );
      return pageItem;
    }
  });
}

async function throttleSourceRequest(source, url) {
  await throttleRequest(url, source.throttleGroup, source.throttleDelayMs);
}

function feedSource(source, feedConfig = {}) {
  const { fallbackFeed: _fallbackFeed, ...baseSource } = source;
  const merged = {
    ...baseSource,
    ...feedConfig,
  };
  for (const key of [
    "maxItems",
    "maxItemAgeDays",
    "minPubDate",
    "maxPubDate",
  ]) {
    if (baseSource[key] !== undefined) {
      merged[key] = baseSource[key];
    }
  }
  return merged;
}

function bumpMetric(metrics, section, key, amount = 1) {
  if (!metrics?.[section]) {
    return;
  }
  metrics[section][key] = (metrics[section][key] || 0) + amount;
}

function sourceStateFor(crawlState, sourceName) {
  if (!crawlState.sourceState || typeof crawlState.sourceState !== "object") {
    crawlState.sourceState = {};
  }
  if (!crawlState.sourceState[sourceName]) {
    crawlState.sourceState[sourceName] = {
      primaryCooldownUntil: "",
      lastPrimaryError: "",
      lastPrimaryAttemptAt: "",
      lastPrimarySuccessAt: "",
      feedHeaders: {},
    };
  }
  if (!crawlState.sourceState[sourceName].feedHeaders) {
    crawlState.sourceState[sourceName].feedHeaders = {};
  }
  return crawlState.sourceState[sourceName];
}

function feedHeaderStateFor(sourceState, url) {
  return sourceState.feedHeaders?.[url] || {};
}

function updateFeedHeaderState(sourceState, url, result, now) {
  const previous = feedHeaderStateFor(sourceState, url);
  const etag = result.etag || (result.notModified ? previous.etag : "") || "";
  const lastModified =
    result.lastModified || (result.notModified ? previous.lastModified : "") || "";
  const freshUntil = result.freshUntil || "";
  if (!etag && !lastModified && !freshUntil) {
    return;
  }

  sourceState.feedHeaders[url] = {
    etag,
    lastModified,
    checkedAt: now.toISOString(),
    freshUntil,
    preferLastModified:
      result.preferLastModified === true || previous.preferLastModified === true,
  };
}

function cachedResponseStillFresh(sourceState, url, now) {
  const freshUntil = parseDate(feedHeaderStateFor(sourceState, url).freshUntil);
  return Boolean(freshUntil) && freshUntil.valueOf() > now.valueOf();
}

function activeCooldownUntil(sourceState, now) {
  const cooldown = parseDate(sourceState.primaryCooldownUntil);
  if (!cooldown || cooldown.valueOf() <= now.valueOf()) {
    return null;
  }
  return cooldown;
}

function cooldownDurationForError(error) {
  if (Number.isFinite(error.retryAfterMs) && error.retryAfterMs > 0) {
    return Math.min(error.retryAfterMs, PRIMARY_COOLDOWN_FORBIDDEN_MS);
  }
  if (error.status === 403) {
    return PRIMARY_COOLDOWN_FORBIDDEN_MS;
  }
  if (error.status === 429) {
    return PRIMARY_COOLDOWN_RATE_LIMITED_MS;
  }
  return PRIMARY_COOLDOWN_ERROR_MS;
}

function setPrimaryCooldown(sourceState, error, now) {
  const durationMs = cooldownDurationForError(error);
  sourceState.primaryCooldownUntil = new Date(
    now.valueOf() + durationMs,
  ).toISOString();
  sourceState.lastPrimaryError = error.message || String(error);
}

async function fetchSourceText(
  source,
  sourceState,
  url,
  accept,
  metrics,
  now,
  options = {},
) {
  if (!source?.refetchIgnoringCache && cachedResponseStillFresh(sourceState, url, now)) {
    bumpMetric(metrics, "collection", "cacheFreshSkips");
    console.log(`Skipped ${url}: server-declared cache still fresh`);
    return { text: "", url, notModified: true, cacheFresh: true };
  }

  await throttleSourceRequest(source, url);
  bumpMetric(metrics, "collection", "sourceFetches");
  const result = await fetchText(url, accept, {
    conditionalHeaders: feedHeaderStateFor(sourceState, url),
    now,
    beforeRetry: () => throttleSourceRequest(source, url),
  });
  if (
    !result.notModified &&
    options.validateText &&
    !options.validateText(result.text)
  ) {
    throw new Error(`Response from ${url} is not an RSS, Atom, or RDF feed`);
  }
  updateFeedHeaderState(sourceState, url, result, now);
  if (result.notModified) {
    bumpMetric(metrics, "collection", "notModifiedFeeds");
  }
  return result;
}

const FEED_ACCEPT =
  "application/rss+xml, application/atom+xml, application/xml, text/xml, */*";

async function fetchSourceFeedXml(source, crawlState, now, metrics) {
  const primarySource = feedSource(source);
  const sourceState = sourceStateFor(crawlState, source.name);
  const cooldownUntil = source.fallbackFeed?.feedUrl
    ? activeCooldownUntil(sourceState, now)
    : null;

  if (cooldownUntil) {
    const fallbackSource = feedSource(source, source.fallbackFeed);
    bumpMetric(metrics, "collection", "sourceCooldowns");
    console.warn(
      `Primary feed cooldown active for ${source.name} until ${cooldownUntil.toISOString()}; trying fallback feed`,
    );
    const fallback = await fetchSourceText(
      fallbackSource,
      sourceState,
      fallbackSource.feedUrl,
      FEED_ACCEPT,
      metrics,
      now,
      { validateText: isFeedDocument },
    );
    return {
      xml: fallback.text,
      source: fallbackSource,
      fallbackFrom: primarySource.feedUrl,
      primaryError: sourceState.lastPrimaryError || "Primary feed cooldown active",
      primaryCooldown: true,
      primaryCooldownUntil: cooldownUntil.toISOString(),
      notModified: fallback.notModified,
    };
  }

  try {
    sourceState.lastPrimaryAttemptAt = now.toISOString();
    const primary = await fetchSourceText(
      primarySource,
      sourceState,
      primarySource.feedUrl,
      FEED_ACCEPT,
      metrics,
      now,
      { validateText: isFeedDocument },
    );
    sourceState.primaryCooldownUntil = "";
    sourceState.lastPrimaryError = "";
    sourceState.lastPrimarySuccessAt = now.toISOString();
    return {
      xml: primary.text,
      source: primarySource,
      notModified: primary.notModified,
    };
  } catch (primaryError) {
    if (!source.fallbackFeed?.feedUrl) {
      throw primaryError;
    }

    setPrimaryCooldown(sourceState, primaryError, now);
    const fallbackSource = feedSource(source, source.fallbackFeed);
    console.warn(
      `Primary feed failed for ${source.name}: ${primaryError.message}; trying fallback feed`,
    );
    const fallback = await fetchSourceText(
      fallbackSource,
      sourceState,
      fallbackSource.feedUrl,
      FEED_ACCEPT,
      metrics,
      now,
      { validateText: isFeedDocument },
    );
    return {
      xml: fallback.text,
      source: fallbackSource,
      fallbackFrom: primarySource.feedUrl,
      primaryError: primaryError.message,
      primaryCooldownUntil: sourceState.primaryCooldownUntil,
      notModified: fallback.notModified,
    };
  }
}

function dedupeItems(items) {
  const byKey = new Map();

  for (const item of items) {
    const key = item.link || item.guid;
    if (!key || byKey.has(key)) {
      continue;
    }

    byKey.set(key, item);
  }

  return [...byKey.values()];
}

export function filterSourceItemsByDateWindow(items, source, now = new Date()) {
  const maxItemAgeDays = Number(source.maxItemAgeDays);
  const hasRollingMinimum = Number.isFinite(maxItemAgeDays) && maxItemAgeDays > 0;
  if (!source.minPubDate && !source.maxPubDate && !hasRollingMinimum) {
    return items;
  }

  const minDate = parseDate(source.minPubDate);
  const maxDate = parseDate(source.maxPubDate);
  const rollingMinTime = hasRollingMinimum
    ? now.valueOf() - maxItemAgeDays * 24 * 60 * 60 * 1000
    : null;
  return items.filter((item) => {
    const time = item.pubDate?.valueOf();
    if (time === undefined || time === null || Number.isNaN(time)) {
      return false;
    }
    if (minDate && time < minDate.valueOf()) {
      return false;
    }
    if (rollingMinTime !== null && time < rollingMinTime) {
      return false;
    }
    if (maxDate && time >= maxDate.valueOf()) {
      return false;
    }
    return true;
  });
}

function applySourceItemBounds(items, source, now) {
  const datedItems = filterSourceItemsByDateWindow(items, source, now);
  const filteredItems = datedItems.filter((item) => !isObituaryItem(item));
  return source.maxItems ? filteredItems.slice(0, source.maxItems) : filteredItems;
}

export function isSourceWindowClosed(source, now = new Date()) {
  const maxDate = parseDate(source.maxPubDate);
  return Boolean(maxDate) && maxDate.valueOf() <= now.valueOf();
}

async function fetchItemsForSource(source, now, crawlState, metrics) {
  if (isSourceWindowClosed(source, now)) {
    console.log(`Skipped ${source.name}: date window closed`);
    return {
      sourceResult: {
        name: source.name,
        feedUrl: source.feedUrl || source.facebookPostUrl || source.facebookPageUrl,
        ok: true,
        skipped: true,
        itemCount: 0,
        note: `Date window closed ${source.maxPubDate}; archived items are retained.`,
      },
      items: [],
    };
  }

  try {
    let feedUrl;
    let sourceItems;
    let feedFallbackFrom;
    let primaryFeedError;
    let primaryCooldown;
    let primaryCooldownUntil;
    let notModified;
    const sourceState = sourceStateFor(crawlState, source.name);

    if (source.facebookPostUrl) {
      feedUrl = source.facebookPostUrl;
      const { text: html, notModified: pageNotModified } = await fetchSourceText(
        source,
        sourceState,
        feedUrl,
        "text/html, application/xhtml+xml, */*",
        metrics,
        now,
      );
      notModified = pageNotModified;
      const facebookItem = parseFacebookPostHtml(html, source);
      sourceItems = (facebookItem ? [facebookItem] : []).map(
        (item) => ({ ...item, requireBrandMatch: !!source.requireBrandMatch }),
      );
    } else if (source.facebookPageUrl) {
      feedUrl = source.facebookPageUrl;
      const { text: html, notModified: pageNotModified } = await fetchSourceText(
        source,
        sourceState,
        feedUrl,
        "text/html, application/xhtml+xml, */*",
        metrics,
        now,
      );
      notModified = pageNotModified;
      sourceItems = parseFacebookPageHtml(html, source);
      sourceItems = applySourceItemBounds(sourceItems, source, now);
      sourceItems = await enrichFacebookPageItemsFromPosts(sourceItems, source);
      sourceItems = sourceItems.map((item) => ({
        ...item,
        requireBrandMatch: !!source.requireBrandMatch,
      }));
    } else if (source.seedItemsPath) {
      feedUrl = source.seedItemsPath;
      const raw = await readText(source.seedItemsPath);
      sourceItems = parseMediaTrackerSeedItems(raw, source);
      sourceItems = applySourceItemBounds(sourceItems, source, now);
    } else if (source.listingUrl) {
      feedUrl = source.listingUrl;
      const {
        text: html,
        notModified: pageNotModified,
        cacheFresh: pageCacheFresh,
      } = await fetchSourceText(
        source,
        sourceState,
        feedUrl,
        "text/html, application/xhtml+xml, */*",
        metrics,
        now,
      );
      notModified = pageNotModified;
      if (source.listingParser === "uvmHealthNewsroom") {
        sourceItems = parseUvmHealthNewsroomItems(html, source);
      } else if (source.listingParser === "bcbsAssociationNews") {
        sourceItems = parseBcbsAssociationNewsItems(html, source);
      } else if (source.listingParser === "cnnHealthSitemap") {
        sourceItems = parseCnnHealthSitemapItems(html, source);
      } else {
        sourceItems = parseBlueCrossVtListingItems(html, source);
      }
      const minimumParsedItems = Number(source.minimumParsedItems || 0);
      if (
        !pageNotModified &&
        !pageCacheFresh &&
        minimumParsedItems > 0 &&
        sourceItems.length < minimumParsedItems
      ) {
        throw new Error(
          `${source.name} listing parser returned ${sourceItems.length} items; expected at least ${minimumParsedItems}`,
        );
      }
      sourceItems = applySourceItemBounds(sourceItems, source, now);
    } else {
      const feed = await fetchSourceFeedXml(source, crawlState, now, metrics);
      feedUrl = feed.source.feedUrl;
      sourceItems = parseFeedItems(feed.xml, feed.source);
      sourceItems = applySourceItemBounds(sourceItems, feed.source, now);
      feedFallbackFrom = feed.fallbackFrom;
      primaryFeedError = feed.primaryError;
      primaryCooldown = feed.primaryCooldown;
      primaryCooldownUntil = feed.primaryCooldownUntil;
      notModified = feed.notModified;
    }

    console.log(`Fetched ${sourceItems.length} items from ${source.name}`);
    return {
      sourceResult: {
        name: source.name,
        feedUrl,
        ok: true,
        itemCount: sourceItems.length,
        ...(notModified ? { notModified: true } : {}),
        ...(feedFallbackFrom
          ? {
              fallbackFrom: feedFallbackFrom,
              primaryError: primaryFeedError,
              primaryCooldown: primaryCooldown || undefined,
              primaryCooldownUntil,
            }
          : {}),
      },
      items: sourceItems,
    };
  } catch (error) {
    bumpMetric(metrics, "collection", "sourceFailures");
    console.warn(`Failed to fetch ${source.name}: ${error.message}`);
    return {
      sourceResult: {
        name: source.name,
        feedUrl: source.feedUrl || source.facebookPostUrl || source.facebookPageUrl,
        ok: false,
        itemCount: 0,
        error: error.message,
      },
      items: [],
    };
  }
}

export async function collectFeedItems(
  sources,
  now = new Date(),
  crawlState = { sourceState: {}, articleCache: {} },
  metrics = {},
) {
  const results = await mapWithConcurrency(
    sources,
    SOURCE_CONCURRENCY,
    (source) => fetchItemsForSource(source, now, crawlState, metrics),
  );
  const allItems = results.flatMap((result) => result.items);
  const dedupedItems = dedupeItems(allItems);
  if (metrics.collection) {
    metrics.collection.sourceCount = sources.length;
    metrics.collection.feedItemsCollected = allItems.length;
    metrics.collection.dedupedFeedItems = dedupedItems.length;
    metrics.collection.sourceFallbacks = results.filter(
      (result) => result.sourceResult.fallbackFrom,
    ).length;
    metrics.collection.skippedSources = results.filter(
      (result) => result.sourceResult.skipped,
    ).length;
  }

  return {
    items: dedupedItems,
    sourceResults: results.map((result) => result.sourceResult),
  };
}
