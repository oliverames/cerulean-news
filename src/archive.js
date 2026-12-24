import { readText } from "./fsx.js";
import { CrawlCacheError, readCrawlCaches } from "./audit-state.js";
import { normalizeJevCache, normalizeJevBaseline } from "./jev-relevance.js";
import { normalizeJevExampleState } from "./jev-freeze.js";
import { normalizeJevStoryKeys } from "./jev-cache-keys.js";
import { normalizeBrandAlertState } from "./brand-alerts.js";
import { normalizeMonthlyReportState } from "./monthly-report-state.js";
import { normalizeFeedbackState } from "./feedback.js";
import {
  cleanStorySnippet,
  cleanText,
  normalizePreviewText,
  parseDate,
  parsePositiveInteger,
} from "./utils.js";
import { isObituaryItem } from "./filters.js";
import {
  canonicalizeMatchedTerms,
  categorizeTerms,
  CATEGORY_BRAND,
  findMentionTerms,
  INDEFINITE_RETENTION_LABELS,
  MENTION_TERMS,
  TOPIC_TERMS,
} from "./matching.js";
import { parseFacebookRelativeDate } from "./parsers.js";
import { itemCategory, itemOutletName } from "./relevance.js";
import { isSocialSourceItem, socialSourcesEnabled } from "./sources.js";
import { bodyQuoteField } from "./quotes.js";
import { bodyOnlyField, mergeBodyOnly, withoutBodyOnly } from "./body-labels.js";

const CRAWL_STATE_VERSION = 1;

function normalizeString(value) {
  return typeof value === "string" ? value : "";
}

function normalizeHeaderState(value) {
  if (!value || typeof value !== "object") {
    return {};
  }

  const normalized = {};
  for (const [url, headers] of Object.entries(value)) {
    if (!url || !headers || typeof headers !== "object") {
      continue;
    }
    const etag = normalizeString(headers.etag);
    const lastModified = normalizeString(headers.lastModified);
    const checkedAt = normalizeString(headers.checkedAt);
    if (!etag && !lastModified && !checkedAt) {
      continue;
    }
    const freshUntil = normalizeString(headers.freshUntil);
    normalized[url] = {
      etag,
      lastModified,
      checkedAt,
      freshUntil: parseDate(freshUntil) ? freshUntil : "",
      preferLastModified: headers.preferLastModified === true,
    };
  }
  return normalized;
}

function normalizeSourceState(value) {
  if (!value || typeof value !== "object") {
    return {};
  }

  const normalized = {};
  for (const [sourceName, state] of Object.entries(value)) {
    if (!sourceName || !state || typeof state !== "object") {
      continue;
    }
    normalized[sourceName] = {
      primaryCooldownUntil: normalizeString(state.primaryCooldownUntil),
      lastPrimaryError: normalizeString(state.lastPrimaryError),
      lastPrimaryAttemptAt: normalizeString(state.lastPrimaryAttemptAt),
      lastPrimarySuccessAt: normalizeString(state.lastPrimarySuccessAt),
      feedHeaders: normalizeHeaderState(state.feedHeaders),
    };
  }
  return normalized;
}

function normalizeArticleCache(value) {
  if (!value || typeof value !== "object") {
    return {};
  }

  const normalized = {};
  for (const [url, entry] of Object.entries(value)) {
    if (!url || !entry || typeof entry !== "object") {
      continue;
    }

    const expiresAt = normalizeString(entry.expiresAt);
    if (expiresAt && !parseDate(expiresAt)) {
      continue;
    }

    normalized[url] = {
      url: normalizeString(entry.url) || url,
      resolvedUrl: normalizeString(entry.resolvedUrl) || url,
      title: normalizeString(entry.title),
      sourceName: normalizeString(entry.sourceName),
      checkedAt: normalizeString(entry.checkedAt),
      expiresAt,
      matchedTerms: canonicalizeMatchedTerms(entry.matchedTerms || []),
      snippet: cleanStorySnippet(entry.snippet || "", entry.title || ""),
      previewText: normalizePreviewText(entry.previewText || ""),
      previewChecked: entry.previewChecked === true,
      articleError: normalizeString(entry.articleError),
      comments: Array.isArray(entry.comments) ? entry.comments : [],
      matchSource: normalizeString(entry.matchSource),
      ...bodyQuoteField(entry.bodyQuotedSpokespeople),
      ...bodyOnlyField(entry.bodyOnlyTerms),
      articleHeaders: normalizeHeaderState({ article: entry.articleHeaders })
        .article || {},
    };
  }
  return normalized;
}

export function normalizeCrawlState(value = {}) {
  return {
    version: CRAWL_STATE_VERSION,
    sourceState: normalizeSourceState(value.sourceState),
    articleCache: normalizeArticleCache(value.articleCache),
    jevCache: normalizeJevCache(value.jevCache),
    jevExamples: normalizeJevExampleState(value.jevExamples),
    jevStories: normalizeJevStoryKeys(value.jevStories),
    brandAlerts: normalizeBrandAlertState(value.brandAlerts),
    monthlyReports: normalizeMonthlyReportState(value.monthlyReports),
    feedback: normalizeFeedbackState(value.feedback),
  };
}

export async function loadPreviousState(...jsonOutputPaths) {
  const cache = new Map();
  const archivedItems = [];
  const previousFailureStreaks = new Map();
  const previousFailureAlertState = new Map();
  let crawlState = normalizeCrawlState();
  const attemptedPaths = jsonOutputPaths.filter(Boolean);
  let loadedPath = "";

  for (const jsonOutputPath of attemptedPaths) {
    try {
      const raw = await readText(jsonOutputPath);
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.items)) {
        continue;
      }
      const archiveGeneratedAt = parseDate(parsed?.generatedAt);
      for (const source of parsed?.sources || []) {
        if (source?.name && Number.isInteger(source.consecutiveFailures)) {
          previousFailureStreaks.set(source.name, source.consecutiveFailures);
        }
        if (
          source?.name &&
          Array.isArray(source.failureAlertDeliveries)
        ) {
          previousFailureAlertState.set(
            source.name,
            [...new Set(source.failureAlertDeliveries)]
              .filter((id) => typeof id === "string" && id),
          );
        }
      }
      const { crawlState: savedCrawlState } = await readCrawlCaches(jsonOutputPath, parsed);
      crawlState = normalizeCrawlState(savedCrawlState || {});
      for (const item of parsed.items) {
        if (!item.link) {
          continue;
        }
        if (isObituaryItem(item)) {
          continue;
        }
        if (!socialSourcesEnabled() && isSocialSourceItem(item)) {
          continue;
        }
        const matchedTerms = canonicalizeMatchedTerms(item.matchedTerms || []);
        const recoveredPubDate =
          parseDate(item.pubDate) ||
          (archiveGeneratedAt
            ? parseFacebookRelativeDate(
                [item.snippet, item.content_text, item.description]
                  .filter(Boolean)
                  .join(" "),
                archiveGeneratedAt,
              )
            : null);
        const relevant =
          typeof item.relevant === "boolean" ? item.relevant : undefined;
        const sentiment = item.sentiment || undefined;
        const sentimentReason = sentiment
          ? item.sentimentReason || ""
          : undefined;
        const sentimentRubric = item.sentimentRubric || undefined;
        const sentimentScore =
          sentiment && Number.isFinite(item.sentimentScore) ? item.sentimentScore : undefined;
        const firstSeenAt = parseDate(item.firstSeenAt) || archiveGeneratedAt;
        cache.set(item.link, {
          title: item.title || "",
          matchedTerms,
          category: item.category || categorizeTerms(matchedTerms),
          pubDate: recoveredPubDate,
          snippet: cleanStorySnippet(item.snippet, item.title),
          previewText: normalizePreviewText(item.previewText || ""),
          previewChecked: item.previewChecked === true,
          summary: item.summary || "",
          reason: item.reason || "",
          relevant,
          sentiment,
          sentimentReason,
          sentimentRubric,
          sentimentScore,
          fromMediaTracker: item.fromMediaTracker || undefined,
          trackerOutlet: item.trackerOutlet || (item.fromMediaTracker ? item.outlet : undefined) || undefined,
          trackerSection: item.trackerSection || undefined,
          firstSeenAt,
          jevBaseline: normalizeJevBaseline(item.jevBaseline),
          comments: Array.isArray(item.comments) ? item.comments : [],
          articleError: item.articleError || "",
          matchSource: item.matchSource || "",
          ...bodyQuoteField(item.bodyQuotedSpokespeople),
          ...bodyOnlyField(item.bodyOnlyTerms),
        });
        archivedItems.push({
          sourceName: item.sourceName,
          sourceFeedUrl: item.sourceFeedUrl || "",
          title: item.title,
          link: item.link,
          guid: item.guid || item.link,
          pubDate: recoveredPubDate,
          matchedTerms,
          category: item.category || categorizeTerms(matchedTerms),
          snippet: cleanStorySnippet(item.snippet || "", item.title),
          previewText: normalizePreviewText(item.previewText || ""),
          previewChecked: item.previewChecked === true,
          summary: item.summary || "",
          reason: item.reason || "",
          relevant,
          sentiment,
          sentimentReason,
          sentimentRubric,
          sentimentScore,
          fromMediaTracker: item.fromMediaTracker || undefined,
          trackerOutlet: item.trackerOutlet || (item.fromMediaTracker ? item.outlet : undefined) || undefined,
          trackerSection: item.trackerSection || undefined,
          firstSeenAt,
          jevBaseline: normalizeJevBaseline(item.jevBaseline),
          comments: Array.isArray(item.comments) ? item.comments : [],
          articleError: item.articleError || "",
          matchSource: item.matchSource || "",
          ...bodyQuoteField(item.bodyQuotedSpokespeople),
          ...bodyOnlyField(item.bodyOnlyTerms),
        });
      }
      loadedPath = jsonOutputPath;
      break;
    } catch (error) {
      if (error instanceof CrawlCacheError) throw error;
      // Try the next path, if any. The public feed path is kept as a
      // migration fallback for older deployments that predate feed-audit.json.
    }
  }

  if (loadedPath) {
    console.log(`Loaded ${cache.size} previously matched items from ${loadedPath}`);
  } else {
    console.log("No existing feed found to populate cache, starting fresh.");
  }

  return {
    cache,
    archivedItems,
    previousFailureStreaks,
    previousFailureAlertState,
    crawlState,
  };
}

export const ARCHIVE_MAX_AGE_DAYS = parsePositiveInteger(
  process.env.ARCHIVE_MAX_AGE_DAYS,
  92,
);
const MAX_FUTURE_SKEW_HOURS = parsePositiveInteger(
  process.env.RSS_MAX_FUTURE_HOURS,
  6,
);

function isRejectedBySummary(item) {
  const reason = cleanText(item.reason || "").toLowerCase();
  return reason.includes("false positive") || reason === "irrelevant";
}

function isRejectedBySourceShape(item) {
  const isPressReleaseWire = /\/press_releases?\//i.test(item.link || "");
  return (
    isPressReleaseWire &&
    categorizeTerms(item.matchedTerms || []) !== CATEGORY_BRAND
  );
}

function isBrandCategoryItem(item) {
  return itemCategory(item) === CATEGORY_BRAND;
}

function isLongRetentionItem(item) {
  return canonicalizeMatchedTerms(withoutBodyOnly(item)).some((label) =>
    INDEFINITE_RETENTION_LABELS.includes(label),
  );
}

function isCuratedItem(item) {
  return item.fromMediaTracker === true;
}

function hasCurrentMatchingEvidence(item) {
  if (item.matchSource === "searchFallback" || item.matchSource === "mediaTracker") {
    return true;
  }

  if (isCuratedItem(item)) {
    return true;
  }

  const evidence = cleanText(
    [item.title, item.snippet, item.summary, item.reason]
      .filter(Boolean)
      .join(" "),
  );
  return findMentionTerms(evidence, [...MENTION_TERMS, ...TOPIC_TERMS]).length > 0;
}

function normalizeOutletLabel(value) {
  return cleanText(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function normalizeTitleForDedupe(item, isAggregatorItem) {
  const cleaned = cleanText(item.title || "").toLowerCase().trim();
  const match = cleaned.match(/^(.*\S)\s+-\s+([^-]+)$/);
  if (!match) {
    return cleaned;
  }
  const suffix = match[2].trim();
  if (isAggregatorItem) {
    return match[1].trim();
  }
  if (/\d/.test(suffix)) {
    return cleaned;
  }
  if (
    normalizeOutletLabel(suffix) !== normalizeOutletLabel(itemOutletName(item))
  ) {
    return cleaned;
  }
  return match[1].trim();
}

function aggregatorOutletForTitle(item) {
  const match = cleanText(item.title || "").match(/\s+-\s+([^-]+)$/);
  return match ? normalizeOutletLabel(match[1]) : "";
}

const TRACKING_QUERY_KEY_PATTERN =
  /^(?:utm_.+|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid)$/i;

function canonicalStoryLink(link) {
  try {
    const url = new URL(link);
    for (const key of [...url.searchParams.keys()]) {
      if (TRACKING_QUERY_KEY_PATTERN.test(key)) {
        url.searchParams.delete(key);
      }
    }
    url.searchParams.sort();
    url.hash = "";
    return url.toString();
  } catch {
    return link;
  }
}

function hasTrackingParameters(link) {
  try {
    return [...new URL(link).searchParams.keys()].some((key) =>
      TRACKING_QUERY_KEY_PATTERN.test(key),
    );
  } catch {
    return false;
  }
}

function canonicalLinkPresentation(primary, fallback) {
  const score = (item) => {
    const link = item?.link || item?.guid || "";
    let fragmentFree = true;
    try {
      fragmentFree = !new URL(link).hash;
    } catch {
      fragmentFree = true;
    }
    return (!hasTrackingParameters(link) ? 2 : 0) + (fragmentFree ? 1 : 0);
  };
  return score(fallback) > score(primary) ? fallback : primary;
}

function isGoogleDiscoveryItem(item) {
  if (/^Google News\b/i.test(item.sourceName || "")) {
    return true;
  }
  try {
    return new URL(item.sourceFeedUrl || "").hostname === "news.google.com";
  } catch {
    return false;
  }
}

function mergeArrayValues(primary, fallback) {
  const values = [...(primary || []), ...(fallback || [])];
  const seen = new Set();
  return values.filter((value) => {
    const key = JSON.stringify(value);
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function earliestFirstSeenAt(primary, fallback) {
  const dates = [primary?.firstSeenAt, fallback?.firstSeenAt]
    .map(parseDate)
    .filter(Boolean)
    .sort((left, right) => left.valueOf() - right.valueOf());
  return dates[0] || null;
}

function mergeEquivalentStoryItems(
  primary,
  fallback,
  { preferPrimaryVerdict = false } = {},
) {
  const merged = { ...fallback, ...primary };
  const evidenceFields = [
    "description",
    "content_text",
    "feedContent",
    "snippet",
    "previewText",
    "summary",
    "sentiment",
    "sentimentReason",
    "sentimentRubric",
  ];
  for (const field of evidenceFields) {
    if (!cleanText(primary?.[field]) && cleanText(fallback?.[field])) {
      merged[field] = fallback[field];
    }
  }
  const scoreSource = [primary, fallback].find((candidate) =>
    candidate?.sentiment && candidate.sentiment === merged.sentiment && Number.isFinite(candidate.sentimentScore));
  if (scoreSource) merged.sentimentScore = scoreSource.sentimentScore;
  else delete merged.sentimentScore;

  const termPrimary = primary?.fromMediaTracker
    ? primary
    : fallback?.fromMediaTracker
      ? fallback
      : primary;
  const termFallback = termPrimary === primary ? fallback : primary;
  const matchedTerms = canonicalizeMatchedTerms([
    ...(termPrimary?.matchedTerms || []),
    ...(termFallback?.matchedTerms || []),
  ]);
  if (
    matchedTerms.length > 0 ||
    Object.hasOwn(primary || {}, "matchedTerms") ||
    Object.hasOwn(fallback || {}, "matchedTerms")
  ) {
    merged.matchedTerms = matchedTerms;
    merged.category = itemCategory({ ...merged, matchedTerms });
  }
  delete merged.bodyOnlyTerms;
  Object.assign(merged, bodyOnlyField(mergeBodyOnly(primary, fallback)));
  const primaryPubDate = parseDate(primary?.pubDate);
  const fallbackPubDate = parseDate(fallback?.pubDate);
  if (!primaryPubDate && fallbackPubDate) {
    merged.pubDate = fallbackPubDate;
  }
  if (primary?.comments || fallback?.comments) {
    merged.comments = mergeArrayValues(primary?.comments, fallback?.comments);
  }
  if (primary?.previewChecked === true || fallback?.previewChecked === true) {
    merged.previewChecked = true;
  }

  if (!primary?.jevBaseline && fallback?.jevBaseline) merged.jevBaseline = fallback.jevBaseline;
  const firstSeenAt = earliestFirstSeenAt(primary, fallback);
  if (firstSeenAt) {
    merged.firstSeenAt = firstSeenAt;
  }

  if (preferPrimaryVerdict && primary?.relevant === false) {
    merged.relevant = false;
  } else if (primary?.relevant === true || fallback?.relevant === true) {
    merged.relevant = true;
  } else if (
    primary?.relevant === undefined ||
    fallback?.relevant === undefined
  ) {
    delete merged.relevant;
  } else if (primary?.relevant === false && fallback?.relevant === false) {
    merged.relevant = false;
  }

  if (
    !cleanText(primary?.reason) &&
    cleanText(fallback?.reason) &&
    ((merged.relevant === false && fallback?.relevant === false) ||
      (merged.relevant !== false && fallback?.relevant !== false))
  ) {
    merged.reason = fallback.reason;
  } else if (!cleanText(primary?.reason)) {
    delete merged.reason;
  }

  const curated = primary?.fromMediaTracker
    ? primary
    : fallback?.fromMediaTracker
      ? fallback
      : null;
  if (curated) {
    merged.fromMediaTracker = true;
    merged.trackerOutlet =
      curated.trackerOutlet ||
      primary?.trackerOutlet ||
      fallback?.trackerOutlet;
    merged.trackerSection = curated.trackerSection;
    merged.matchSource = curated.matchSource || "mediaTracker";
  }

  return merged;
}

function canonicalLinkQuality(item) {
  const link = item.link || item.guid || "";
  const usefulText = [
    item.summary,
    item.snippet,
    item.previewText,
    item.description,
    item.content_text,
  ].filter((value) => cleanText(value)).length;
  return (
    (item.fromMediaTracker ? 1_000 : 0) +
    (!isGoogleDiscoveryItem(item) ? 100 : 0) +
    (!hasTrackingParameters(link) ? 20 : 0) +
    (item.relevant === true ? 10 : item.relevant === undefined ? 5 : 0) +
    usefulText * 2 +
    Math.min((item.matchedTerms || []).length, 5)
  );
}

function canonicalLinkWinner(existing, incoming) {
  const existingQuality = canonicalLinkQuality(existing);
  const incomingQuality = canonicalLinkQuality(incoming);
  if (incomingQuality !== existingQuality) {
    return incomingQuality > existingQuality ? incoming : existing;
  }
  const identity = (item) =>
    cleanText([
      item.link || item.guid || "",
      item.sourceName || "",
      item.title || "",
    ].join("|"));
  return identity(incoming).localeCompare(identity(existing)) < 0
    ? incoming
    : existing;
}

function selectCanonicalLinkWinners(items) {
  const groups = new Map();
  for (const item of items) {
    const link = item.link || item.guid || "";
    const key = canonicalStoryLink(link);
    groups.set(key, [...(groups.get(key) || []), item]);
  }

  return [...groups.values()].map((group) => {
    const winner = group.reduce((existing, item) =>
      canonicalLinkWinner(existing, item),
    );
    const identity = (item) => cleanText([
      item.link || item.guid || "",
      item.sourceName || "",
      item.title || "",
    ].join("|"));
    const fallbacks = group
      .filter((item) => item !== winner)
      .sort((left, right) =>
        canonicalLinkQuality(right) - canonicalLinkQuality(left) ||
        identity(left).localeCompare(identity(right)),
      );
    const merged = fallbacks.reduce(
      (merged, fallback) => mergeEquivalentStoryItems(merged, fallback),
      winner,
    );
    const canonical = { ...merged, link: winner.link || winner.guid };
    const canonicalGuid = winner.guid || merged.guid;
    if (canonicalGuid) {
      canonical.guid = canonicalGuid;
    }
    return canonical;
  });
}

export function dedupeResolvedItems(items) {
  const seenLinks = new Set();
  const seenTitleDomain = new Map();
  const seenTitleOutlet = new Map();
  const seenTitleAny = new Map();
  const result = [];

  for (const item of selectCanonicalLinkWinners(items)) {
    const link = item.link || item.guid || "";
    if (seenLinks.has(link)) {
      continue;
    }

    let domain = "";
    try {
      domain = new URL(link).hostname.replace(/^www\./, "");
    } catch {
      domain = "";
    }
    const isAggregatorItem = domain === "news.google.com";
    const normalizedTitle = normalizeTitleForDedupe(item, isAggregatorItem);
    const aggregatorOutlet = isAggregatorItem
      ? aggregatorOutletForTitle(item)
      : "";
    const titleOutlet =
      aggregatorOutlet || normalizeOutletLabel(itemOutletName(item));
    const storyKey = normalizedTitle && titleOutlet
      ? `${normalizedTitle}|${titleOutlet}`
      : "";
    const titleKey = domain && normalizedTitle
      ? `${domain}|${aggregatorOutlet}|${normalizedTitle}`
      : "";

    if (titleKey && seenTitleDomain.has(titleKey) && !item.fromMediaTracker) {
      const existingIndex = seenTitleDomain.get(titleKey);
      if (Number.isInteger(existingIndex)) {
        result[existingIndex] = mergeEquivalentStoryItems(
          result[existingIndex],
          item,
        );
      }
      continue;
    }

    if (normalizedTitle && seenTitleAny.has(normalizedTitle)) {
      const existingIndex = seenTitleAny.get(normalizedTitle);
      const existingItem = result[existingIndex];
      let existingDomain = "";
      try {
        existingDomain = new URL(existingItem.link || existingItem.guid || "")
          .hostname.replace(/^www\./, "");
      } catch {
        existingDomain = "";
      }
      const existingIsAggregator = existingDomain === "news.google.com";
      if (
        item.fromMediaTracker &&
        !existingItem.fromMediaTracker &&
        existingIsAggregator
      ) {
        result[existingIndex] = mergeEquivalentStoryItems(item, existingItem);
        seenLinks.add(link);
        if (titleKey) {
          seenTitleDomain.set(titleKey, existingIndex);
        }
        if (storyKey) {
          seenTitleOutlet.set(storyKey, existingIndex);
        }
        continue;
      }
      if (
        existingItem.fromMediaTracker &&
        !item.fromMediaTracker &&
        isAggregatorItem
      ) {
        result[existingIndex] = mergeEquivalentStoryItems(existingItem, item);
        continue;
      }
    }

    if (storyKey && seenTitleOutlet.has(storyKey)) {
      const existingIndex = seenTitleOutlet.get(storyKey);
      const existingItem = result[existingIndex];
      let existingDomain = "";
      try {
        existingDomain = new URL(existingItem.link || existingItem.guid || "")
          .hostname.replace(/^www\./, "");
      } catch {
        existingDomain = "";
      }
      const existingIsAggregator = existingDomain === "news.google.com";

      if (item.fromMediaTracker && !existingItem.fromMediaTracker) {
        result[existingIndex] = mergeEquivalentStoryItems(item, existingItem);
        seenLinks.add(link);
        if (titleKey) {
          seenTitleDomain.set(titleKey, existingIndex);
        }
        continue;
      }

      if (existingIsAggregator || isAggregatorItem) {
        if (existingIsAggregator && !isAggregatorItem) {
          result[existingIndex] = mergeEquivalentStoryItems(item, existingItem);
          seenLinks.add(link);
          if (titleKey) {
            seenTitleDomain.set(titleKey, existingIndex);
          }
        } else {
          result[existingIndex] = mergeEquivalentStoryItems(existingItem, item);
        }
        continue;
      }
    }

    seenLinks.add(link);
    if (titleKey) {
      seenTitleDomain.set(titleKey, result.length);
    }
    if (storyKey) {
      seenTitleOutlet.set(storyKey, result.length);
    }
    if (normalizedTitle) {
      seenTitleAny.set(normalizedTitle, result.length);
    }
    result.push(item);
  }

  return result;
}

export function mergeWithArchive(currentItems, archivedItems, now = new Date()) {
  const byLink = new Map();

  function mergeSameLink(existing, incoming) {
    if (!existing) {
      return {
        ...incoming,
        firstSeenAt: parseDate(incoming.firstSeenAt) || now,
      };
    }

    const linkItem = canonicalLinkPresentation(incoming, existing);
    return {
      ...mergeEquivalentStoryItems(incoming, existing, {
        preferPrimaryVerdict: true,
      }),
      link: linkItem.link || linkItem.guid,
      guid: linkItem.guid || linkItem.link,
      firstSeenAt: earliestFirstSeenAt(existing, incoming) || now,
    };
  }

  for (const item of selectCanonicalLinkWinners(archivedItems)) {
    const key = canonicalStoryLink(item.link || item.guid || "");
    byLink.set(key, mergeSameLink(byLink.get(key), item));
  }
  for (const item of selectCanonicalLinkWinners(currentItems)) {
    const key = canonicalStoryLink(item.link || item.guid || "");
    byLink.set(key, mergeSameLink(byLink.get(key), item));
  }

  const cutoff = now.valueOf() - ARCHIVE_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
  const maxFutureTime = now.valueOf() + MAX_FUTURE_SKEW_HOURS * 60 * 60 * 1000;
  return [...byLink.values()].filter((item) => {
    if (isRejectedBySummary(item) || isRejectedBySourceShape(item)) {
      return false;
    }
    if (!hasCurrentMatchingEvidence(item)) {
      return false;
    }

    const publishedTime = parseDate(item.pubDate)?.valueOf();
    const firstSeenTime = parseDate(item.firstSeenAt)?.valueOf();
    if (Number.isFinite(publishedTime) && publishedTime > maxFutureTime) {
      return false;
    }
    if (
      isBrandCategoryItem(item) ||
      isCuratedItem(item) ||
      isLongRetentionItem(item)
    ) {
      return true;
    }
    const retentionTime = Number.isFinite(publishedTime)
      ? publishedTime
      : firstSeenTime;
    return Number.isFinite(retentionTime) && retentionTime >= cutoff;
  });
}
