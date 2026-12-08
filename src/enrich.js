import { GoogleDecoder } from "google-news-url-decoder";
import {
  cleanStorySnippet,
  cleanText,
  mapWithConcurrency,
  normalizePreviewText,
  parseDate,
  parsePositiveInteger,
} from "./utils.js";
import {
  buildSnippet,
  canonicalizeMatchedTerms,
  CATEGORY_BRAND,
  CATEGORY_TOPIC,
  findMentionTerms,
  MENTION_TERMS,
  TOPIC_TERMS,
} from "./matching.js";
import {
  articlePageContradictsExpectedIdentity,
  articlePageHasArticleEvidence,
  articlePageMatchesTitle,
  articleUrlQueriesMatch,
  articleUrlsMatch,
  extractArticleComments,
  extractArticlePreview,
  htmlToArticleText,
} from "./parsers.js";
import { fetchText, throttleRequest } from "./fetching.js";
import { decodeViaRelay, shouldProxy } from "./egress.js";
import { isLikelyPaywalled, itemCategory } from "./relevance.js";
import { bodyQuoteField, detectQuotedSpokespeople } from "./quotes.js";
import {
  bodyOnlyField,
  findBodyLabels,
  reconcileBodyOnly,
  withoutBodyOnly,
} from "./body-labels.js";

const googleDecoder = new GoogleDecoder();

const CONCURRENCY = parsePositiveInteger(process.env.RSS_CONCURRENCY, 6);
function enrichBudgetMs() {
  return parsePositiveInteger(process.env.RSS_ENRICH_BUDGET_MS, 0);
}
const NEGATIVE_CACHE_TTL_MS =
  parsePositiveInteger(process.env.RSS_NEGATIVE_CACHE_TTL_DAYS, 14) *
  24 *
  60 *
  60 *
  1000;
const ERROR_ENTRY_TTL_MS = 24 * 60 * 60 * 1000;

function scanArticlePages() {
  return process.env.RSS_ARTICLE_SCAN !== "false";
}

function bumpMetric(metrics, key, amount = 1) {
  if (!metrics?.enrichment) {
    return;
  }
  metrics.enrichment[key] = (metrics.enrichment[key] || 0) + amount;
}

function trackScanMode(metrics, mode) {
  if (!metrics?.enrichment) {
    return;
  }
  if (!metrics.enrichment.scanModes) {
    metrics.enrichment.scanModes = {};
  }
  metrics.enrichment.scanModes[mode] =
    (metrics.enrichment.scanModes[mode] || 0) + 1;
}

function articleCacheExpiresAt(now, ttlMs) {
  return new Date(now.valueOf() + ttlMs).toISOString();
}

function articleCacheKeys(originalLink, resolvedLink) {
  return [...new Set([originalLink, resolvedLink].filter(Boolean))];
}

function isFreshArticleCacheEntry(entry, now) {
  if (!entry) {
    return false;
  }
  const expiresAt = parseDate(entry.expiresAt);
  return Boolean(expiresAt) && expiresAt.valueOf() > now.valueOf();
}

function findArticleCacheEntry(articleCache, keys, predicate = () => true) {
  let newestEntry = null;
  let newestCheckedAt = Number.NEGATIVE_INFINITY;

  for (const key of keys) {
    const entry = articleCache[key];
    if (!entry || !predicate(entry)) {
      continue;
    }

    const checkedAt = parseDate(entry.checkedAt)?.valueOf();
    const checkedAtValue = Number.isFinite(checkedAt)
      ? checkedAt
      : Number.NEGATIVE_INFINITY;
    if (!newestEntry || checkedAtValue > newestCheckedAt) {
      newestEntry = entry;
      newestCheckedAt = checkedAtValue;
    }
  }

  return newestEntry;
}

function findFreshArticleCacheEntry(articleCache, keys, now) {
  return findArticleCacheEntry(
    articleCache,
    keys,
    (entry) => isFreshArticleCacheEntry(entry, now),
  );
}

function pruneExpiredArticleCache(articleCache, now) {
  const staleCutoff = now.valueOf() - NEGATIVE_CACHE_TTL_MS;
  for (const [url, entry] of Object.entries(articleCache)) {
    const expiresAt = parseDate(entry.expiresAt);
    if (!expiresAt) {
      delete articleCache[url];
      continue;
    }
    const hasValidators = Boolean(
      entry.articleHeaders?.etag || entry.articleHeaders?.lastModified,
    );
    const cutoff = hasValidators ? staleCutoff : now.valueOf();
    if (expiresAt.valueOf() <= cutoff) {
      delete articleCache[url];
    }
  }
}

function shouldFetchArticle(item, feedBrandMatches, topicMatches) {
  if (!scanArticlePages() || item.scanArticle === false) {
    return false;
  }

  const mode = item.articleScanMode || "smart";
  if (mode === "feedOnly") {
    return false;
  }
  if (mode === "always") {
    return true;
  }
  if (mode === "brandBody") {
    return feedBrandMatches.length === 0;
  }

  return (
    feedBrandMatches.length > 0 ||
    topicMatches.length > 0 ||
    (item.searchFallbackTerms || []).length > 0 ||
    item.requireBrandMatch
  );
}

function shouldFetchPreview(
  item,
  resolvedLink,
  feedBrandMatches,
  topicMatches,
  cachedMatches = [],
) {
  if (
    !scanArticlePages() ||
    item.previewArticle === false ||
    !isLikelyPaywalled({ ...item, link: resolvedLink })
  ) {
    return false;
  }

  return (
    feedBrandMatches.length > 0 ||
    topicMatches.length > 0 ||
    cachedMatches.length > 0 ||
    (item.searchFallbackTerms || []).length > 0 ||
    item.requireBrandMatch
  );
}

function writeArticleCache(articleCache, keys, item, resolvedLink, details, now) {
  const matchedTerms = canonicalizeMatchedTerms(details.matchedTerms || []);
  const isErrorOnlyEntry = Boolean(details.articleError) &&
    (matchedTerms.length === 0 || details.previewChecked !== true);
  const cacheEntry = {
    url: item.link,
    resolvedUrl: resolvedLink,
    title: item.title || "",
    sourceName: item.sourceName || "",
    checkedAt: now.toISOString(),
    expiresAt: articleCacheExpiresAt(
      now,
      isErrorOnlyEntry ? ERROR_ENTRY_TTL_MS : NEGATIVE_CACHE_TTL_MS,
    ),
    matchedTerms,
    snippet: cleanStorySnippet(details.snippet || "", item.title),
    previewText: normalizePreviewText(details.previewText || ""),
    previewChecked: details.previewChecked === true,
    articleError: details.articleError || "",
    comments: Array.isArray(details.comments) ? details.comments : [],
    matchSource: details.matchSource || "",
    ...bodyQuoteField(details.bodyQuotedSpokespeople),
    ...bodyOnlyField(details.bodyOnlyTerms),
    articleHeaders: {
      etag: details.articleHeaders?.etag || "",
      lastModified: details.articleHeaders?.lastModified || "",
    },
  };

  for (const key of keys) {
    articleCache[key] = cacheEntry;
  }
}

function fallbackMatchForItem(item) {
  const matchedTerms = canonicalizeMatchedTerms(
    item.fromMediaTracker
      ? [item.trackerSection === "vermont" ? "Health care" : "Blue Cross VT"]
      : item.searchFallbackTerms || [],
  );
  return {
    matchedTerms,
    matchSource: matchedTerms.length > 0
      ? item.fromMediaTracker
        ? "mediaTracker"
        : "searchFallback"
      : "",
  };
}

function cachedRejectionNeedsRejudge(item, cached, freshMatchedTerms) {
  if (cached?.relevant !== false) {
    return false;
  }
  const cachedTerms = new Set(
    canonicalizeMatchedTerms(cached.matchedTerms || []),
  );
  const hasNewTerm = freshMatchedTerms.some((term) => !cachedTerms.has(term));
  const cachedTitle = cleanText(cached.title || "").toLowerCase();
  const currentTitle = cleanText(item.title || "").toLowerCase();
  const titleChanged = Boolean(cachedTitle && currentTitle) &&
    cachedTitle !== currentTitle;
  return hasNewTerm || titleChanged;
}

function itemFromArticleCache(
  item,
  resolvedLink,
  cached,
  feedBrandMatches,
  topicMatches,
) {
  let matchedTerms = canonicalizeMatchedTerms([
    ...(cached.matchedTerms || []),
    ...feedBrandMatches,
    ...topicMatches,
  ]);
  let matchSource = cached.matchSource || "articleCache";
  if (matchedTerms.length === 0) {
    const fallback = fallbackMatchForItem(item);
    if (fallback.matchedTerms.length === 0) {
      return null;
    }
    matchedTerms = fallback.matchedTerms;
    matchSource = fallback.matchSource;
  }

  const link = cached.resolvedUrl || resolvedLink || item.link;
  return {
    ...item,
    link,
    matchedTerms,
    category: itemCategory({ ...item, link, matchedTerms }),
    snippet: cleanStorySnippet(cached.snippet || item.description || "", item.title),
    previewText: normalizePreviewText(cached.previewText || ""),
    previewChecked: cached.previewChecked === true,
    comments: mergeComments(item.comments, cached.comments),
    articleError: cached.articleError || "",
    matchSource,
    ...bodyQuoteField(cached.bodyQuotedSpokespeople),
    ...bodyOnlyField(
      reconcileBodyOnly(cached.bodyOnlyTerms, [
        ...feedBrandMatches,
        ...topicMatches,
      ]),
    ),
  };
}

function mergeComments(...commentLists) {
  const merged = [];
  const seen = new Set();

  for (const comments of commentLists) {
    if (!Array.isArray(comments)) {
      continue;
    }

    for (const comment of comments) {
      const text = cleanText(comment?.text || "");
      if (!text) {
        continue;
      }
      const author = cleanText(comment.author || "");
      const key = `${author.toLowerCase()}|${text.toLowerCase()}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      merged.push({
        ...comment,
        author,
        text,
        date: comment.date || null,
        replies: Array.isArray(comment.replies) ? comment.replies : [],
      });
    }
  }

  return merged;
}

export function previewBackfillCandidates(archivedItems, currentItems) {
  const currentLinks = new Set(
    currentItems.map((item) => item.link).filter(Boolean),
  );
  const normalizeTitle = (value) =>
    cleanText(value)
      .toLowerCase()
      .replace(/\s+-\s+[^-]{2,80}$/, "")
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  const normalizePublisher = (value) =>
    cleanText(value)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .split(/\s+/)
      .filter(
        (token) =>
          token && !["feed", "google", "health", "news", "search", "the"].includes(token),
      )
      .join("");
  const publisherForItem = (item) => {
    const suffix = cleanText(item.title).match(/\s+-\s+([^-]{2,80})$/)?.[1];
    if (suffix) {
      return normalizePublisher(suffix);
    }
    if (item.sourceName && !/^Google News\b/i.test(item.sourceName)) {
      return normalizePublisher(item.sourceName);
    }
    try {
      return normalizePublisher(
        new URL(item.link).hostname.replace(/^www\./i, "").split(".")[0],
      );
    } catch {
      return "";
    }
  };
  const storyKey = (item) => {
    const title = normalizeTitle(item.title);
    const publisher = publisherForItem(item);
    return title && publisher ? `${title}|${publisher}` : "";
  };
  const currentStoryKeys = new Set(
    currentItems.map(storyKey).filter(Boolean),
  );

  return archivedItems.filter(
    (item) =>
      item.relevant !== false &&
      item.previewChecked !== true &&
      !currentLinks.has(item.link) &&
      !currentStoryKeys.has(storyKey(item)) &&
      isLikelyPaywalled(item),
  );
}

export function selectPreviewBackfillItems(
  archivedItems,
  currentItems,
  limit = 25,
  articleCache = {},
  now = new Date(),
) {
  const boundedLimit = Number.isFinite(Number(limit)) && Number(limit) > 0
    ? Math.floor(Number(limit))
    : 25;

  return previewBackfillCandidates(archivedItems, currentItems)
    .filter((item) => {
      const cached = articleCache[item.link];
      const cacheExpiresAt = parseDate(cached?.expiresAt);
      const hasFreshCachedError = Boolean(cached?.articleError) &&
        Boolean(cacheExpiresAt) &&
        cacheExpiresAt.valueOf() > now.valueOf();
      return !hasFreshCachedError;
    })
    .sort(
      (left, right) =>
        (parseDate(right.pubDate)?.valueOf() || 0) -
        (parseDate(left.pubDate)?.valueOf() || 0),
    )
    .slice(0, boundedLimit)
    .map((item) => ({
      ...item,
      feedContent: cleanText(
        [item.title, item.snippet, item.summary, item.reason]
          .filter(Boolean)
          .join(" "),
      ),
    }));
}

export function brandExcerptRebuildCandidates(items, limit = 150) {
  const boundedLimit = Number.isFinite(Number(limit)) && Number(limit) > 0
    ? Math.floor(Number(limit))
    : 150;
  return items
    .filter(
      (item) =>
        item.relevant !== false &&
        item.category === CATEGORY_BRAND &&
        /^https?:\/\//i.test(item.link || "") &&
        !item.link.includes("news.google.com/") &&
        !isLikelyPaywalled(item) &&
        findMentionTerms(item.snippet || "", MENTION_TERMS).length === 0,
    )
    .sort(
      (left, right) =>
        (parseDate(right.pubDate)?.valueOf() || 0) -
        (parseDate(left.pubDate)?.valueOf() || 0),
    )
    .slice(0, boundedLimit);
}

export async function rebuildBrandExcerpts(items, options = {}) {
  const fetchArticleText = options.fetchText || fetchText;
  const throttleArticleRequest = options.throttleRequest || throttleRequest;
  const articleCache = options.articleCache || {};
  const candidates = brandExcerptRebuildCandidates(items, options.limit);
  const result = {
    candidates: candidates.length,
    rebuilt: 0,
    unchanged: 0,
    labelled: 0,
    failed: 0,
  };

  await mapWithConcurrency(candidates, CONCURRENCY, async (item) => {
    try {
      await throttleArticleRequest(item.link);
      const { text: html, url: finalUrl } = await fetchArticleText(
        item.link,
        "text/html, application/xhtml+xml, */*",
        { beforeRetry: () => throttleArticleRequest(item.link) },
      );
      const articleUrl = finalUrl || item.link;
      if (!articlePageMatchesTitle(html, item.title, { requireEvidence: true })) {
        result.unchanged += 1;
        return;
      }
      const articleText = htmlToArticleText(html, articleUrl);
      const bodyLabels = reconcileBodyOnly(
        findBodyLabels(articleText),
        withoutBodyOnly(item),
      );
      if (bodyLabels.some((label) => !(item.matchedTerms || []).includes(label))) {
        item.matchedTerms = canonicalizeMatchedTerms([
          ...(item.matchedTerms || []),
          ...bodyLabels,
        ]);
        item.bodyOnlyTerms = [
          ...new Set([...(item.bodyOnlyTerms || []), ...bodyLabels]),
        ];
        for (const key of new Set([item.link, item.url, articleUrl].filter(Boolean))) {
          if (articleCache[key]) {
            articleCache[key] = {
              ...articleCache[key],
              matchedTerms: canonicalizeMatchedTerms([
                ...(articleCache[key].matchedTerms || []),
                ...bodyLabels,
              ]),
              ...bodyOnlyField(item.bodyOnlyTerms),
            };
          }
        }
        result.labelled += 1;
      }
      const snippet = cleanStorySnippet(
        buildSnippet(articleText, MENTION_TERMS),
        item.title,
      );
      if (findMentionTerms(snippet, MENTION_TERMS).length === 0) {
        result.unchanged += 1;
        return;
      }
      item.snippet = snippet;
      for (const key of new Set([item.link, item.url, articleUrl].filter(Boolean))) {
        if (articleCache[key]) {
          articleCache[key] = { ...articleCache[key], snippet };
        }
      }
      result.rebuilt += 1;
    } catch (error) {
      result.failed += 1;
      console.warn(`Excerpt rebuild failed for ${item.link}: ${error.message}`);
    }
  });

  return result;
}

function articleUrlMateriallyChanged(originalUrl, finalUrl) {
  return !articleUrlsMatch(originalUrl, finalUrl);
}

export async function enrichAndFilterItems(items, cache = new Map(), options = {}) {
  const articleCache = options.articleCache || {};
  const metrics = options.metrics || {};
  const now = options.now || new Date();
  const fetchArticleText = options.fetchText || fetchText;
  const throttleArticleRequest = options.throttleRequest || throttleRequest;
  const decodeGoogleNewsUrl =
    options.decodeGoogleNewsUrl ||
    (shouldProxy("https://news.google.com/rss/articles/x")
      ? decodeViaRelay
      : (url) => googleDecoder.decode(url));
  if (metrics.enrichment) {
    metrics.enrichment.itemsSeen = items.length;
  }
  pruneExpiredArticleCache(articleCache, now);
  const budgetMs = enrichBudgetMs();
  const articleFetchDeadlineMs =
    budgetMs > 0 ? Date.now() + budgetMs : Infinity;

  const results = await mapWithConcurrency(items, CONCURRENCY, async (item) => {
    let articleText = "";
    let articleComments = [];
    let articleError = "";
    let previewText = "";
    let previewChecked = false;
    let inheritedCache = null;
    let matchedCachedItem = null;
    let resolvedLink = item.link;
    const originalLink = item.link;

    if (resolvedLink.includes("news.google.com/rss/articles")) {
      try {
        const decoded = await decodeGoogleNewsUrl(resolvedLink);
        if (decoded && decoded.status && decoded.decoded_url) {
          resolvedLink = decoded.decoded_url;
        }
      } catch (error) {
        console.warn(`Failed to decode Google News link ${resolvedLink}: ${error.message}`);
      }
    }

    const feedBrandMatches = findMentionTerms(item.feedContent, MENTION_TERMS);
    const topicMatches = findMentionTerms(item.feedContent, TOPIC_TERMS);
    const cacheKeys = articleCacheKeys(originalLink, resolvedLink);
    const freshArticleCache = findFreshArticleCacheEntry(
      articleCache,
      cacheKeys,
      now,
    );
    const matchedCacheEntry = cache.get(resolvedLink);
    const previewRequested = shouldFetchPreview(
      item,
      resolvedLink,
      feedBrandMatches,
      topicMatches,
      [
        ...(matchedCacheEntry?.matchedTerms || []),
        ...(freshArticleCache?.matchedTerms || []),
      ],
    );
    const articleFetchNeeded =
      shouldFetchArticle(item, feedBrandMatches, topicMatches) ||
      previewRequested;

    if (matchedCacheEntry) {
      bumpMetric(metrics, "matchedCacheHits");
      const cached = matchedCacheEntry;
      const freshMatchedTerms = canonicalizeMatchedTerms([
        ...feedBrandMatches,
        ...topicMatches,
      ]);
      const rejudgeCachedRejection = cachedRejectionNeedsRejudge(
        item,
        cached,
        freshMatchedTerms,
      );
      if (rejudgeCachedRejection) {
        bumpMetric(metrics, "matchedCacheRejudges");
      }
      let matchedTerms = canonicalizeMatchedTerms([
        ...(cached.matchedTerms || []),
        ...freshMatchedTerms,
      ]);
      let matchSource = rejudgeCachedRejection
        ? "text"
        : cached.matchSource || "";
      if (matchedTerms.length === 0) {
        const fallback = fallbackMatchForItem(item);
        matchedTerms = fallback.matchedTerms;
        matchSource = fallback.matchSource;
      }
      const cachedItem = {
        ...item,
        link: resolvedLink,
        matchedTerms,
        category: itemCategory({ ...item, link: resolvedLink, matchedTerms }),
        pubDate: item.pubDate || cached.pubDate || null,
        snippet: rejudgeCachedRejection
          ? cleanStorySnippet(item.description || "", item.title)
          : cleanStorySnippet(cached.snippet, item.title),
        previewText: rejudgeCachedRejection
          ? ""
          : normalizePreviewText(cached.previewText || ""),
        previewChecked:
          !rejudgeCachedRejection && cached.previewChecked === true,
        summary: rejudgeCachedRejection ? "" : cached.summary || "",
        reason: rejudgeCachedRejection ? "" : cached.reason || "",
        relevant: rejudgeCachedRejection ? undefined : cached.relevant,
        sentiment: rejudgeCachedRejection ? undefined : cached.sentiment,
        sentimentReason: rejudgeCachedRejection
          ? undefined
          : cached.sentimentReason,
        sentimentRubric: rejudgeCachedRejection
          ? undefined
          : cached.sentimentRubric,
        sentimentScore: rejudgeCachedRejection
          ? undefined
          : cached.sentimentScore,
        comments: mergeComments(item.comments, cached.comments),
        articleError: cached.articleError,
        matchSource,
        ...bodyQuoteField(cached.bodyQuotedSpokespeople),
        ...bodyOnlyField(
          reconcileBodyOnly(cached.bodyOnlyTerms, freshMatchedTerms),
        ),
      };
      matchedCachedItem = cachedItem;
      if (!previewRequested || cachedItem.previewChecked === true) {
        console.log(`Cache Hit: Skipping fetch/scrape for ${resolvedLink}`);
        if (cached.previewChecked === true) {
          bumpMetric(metrics, "previewCacheHits");
        }
        return cachedItem;
      }
      inheritedCache = cached;
    }

    if (freshArticleCache) {
      const cachedItem = itemFromArticleCache(
        item,
        resolvedLink,
        freshArticleCache,
        feedBrandMatches,
        topicMatches,
      );
      if (!cachedItem) {
        if (!articleFetchNeeded) {
          bumpMetric(metrics, "articleFetchSkipped");
        } else {
          bumpMetric(metrics, "negativeCacheHits");
        }
        return null;
      } else if (
        !previewRequested ||
        freshArticleCache.previewChecked === true ||
        Boolean(freshArticleCache.articleError)
      ) {
        bumpMetric(metrics, "articleCacheHits");
        if (freshArticleCache.previewChecked === true) {
          bumpMetric(metrics, "previewCacheHits");
        }
        if (!matchedCachedItem) {
          return cachedItem;
        }
        return {
          ...matchedCachedItem,
          previewText: cachedItem.previewText,
          previewChecked: cachedItem.previewChecked,
          comments: mergeComments(
            matchedCachedItem.comments,
            cachedItem.comments,
          ),
          articleError: cachedItem.articleError || matchedCachedItem.articleError,
        };
      }
      inheritedCache = inheritedCache || freshArticleCache;
    }

    const scanMode = item.articleScanMode || (item.scanArticle === false ? "feedOnly" : "smart");
    trackScanMode(metrics, scanMode);
    const withinFetchBudget = Date.now() < articleFetchDeadlineMs;
    const fetchArticle = articleFetchNeeded && withinFetchBudget;
    if (articleFetchNeeded && !withinFetchBudget) {
      bumpMetric(metrics, "articleFetchDeferred");
    }
    const collectPreview =
      fetchArticle && isLikelyPaywalled({ ...item, link: resolvedLink });
    if (fetchArticle) {
      await throttleArticleRequest(resolvedLink);
      try {
        bumpMetric(metrics, "articleFetches");
        if (collectPreview) {
          bumpMetric(metrics, "previewFetches");
        }
        const requestedArticleUrl = resolvedLink;
        const staleArticleCache = findArticleCacheEntry(articleCache, cacheKeys);
        const conditionalHeaders =
          collectPreview && staleArticleCache?.previewChecked !== true
            ? {}
            : staleArticleCache?.articleHeaders || {};
        const {
          text: html,
          url: finalUrl,
          notModified,
          etag,
          lastModified,
        } = await fetchArticleText(
          resolvedLink,
          "text/html, application/xhtml+xml, */*",
          {
            conditionalHeaders,
            beforeRetry: () => throttleArticleRequest(resolvedLink),
          },
        );
        if (notModified && staleArticleCache) {
          bumpMetric(metrics, "articleNotModified");
          const cachedItem = itemFromArticleCache(
            item,
            resolvedLink,
            staleArticleCache,
            feedBrandMatches,
            topicMatches,
          );
          const refreshedCache = {
            ...staleArticleCache,
            previewChecked: staleArticleCache.previewChecked === true,
          };
          writeArticleCache(
            articleCache,
            cacheKeys,
            item,
            resolvedLink,
            refreshedCache,
            now,
          );
          return cachedItem
            ? {
                ...cachedItem,
                previewText: normalizePreviewText(
                  staleArticleCache.previewText || "",
                ),
                previewChecked: refreshedCache.previewChecked,
              }
            : cachedItem;
        }

        const articleUrl = finalUrl || requestedArticleUrl;
        const urlChanged = articleUrlMateriallyChanged(
          requestedArticleUrl,
          articleUrl,
        );
        const semanticQueryChanged = !articleUrlQueriesMatch(
          requestedArticleUrl,
          articleUrl,
        );
        const titleIdentityMatches = articlePageMatchesTitle(
          html,
          item.title,
          { requireEvidence: true },
        );
        const identityContradicted = articlePageContradictsExpectedIdentity(
          html,
          articleUrl,
        );
        const redirectIdentityMatches =
          !identityContradicted &&
          !semanticQueryChanged &&
          (titleIdentityMatches ||
            (!urlChanged &&
              articlePageHasArticleEvidence(html, articleUrl)));
        if (redirectIdentityMatches) {
          resolvedLink = articleUrl;
          articleText = htmlToArticleText(html, articleUrl);
        }
        if (collectPreview) {
          previewChecked = true;
          const previewIdentityMatches = redirectIdentityMatches &&
            articlePageMatchesTitle(html, item.title);
          previewText = previewIdentityMatches
            ? extractArticlePreview(html, articleUrl)
            : "";
          bumpMetric(
            metrics,
            previewText ? "previewsFound" : "previewUnavailable",
          );
        }
        articleComments = redirectIdentityMatches
          ? extractArticleComments(html)
          : [];
        if (articleComments.length > 0) {
          bumpMetric(metrics, "commentsFound", articleComments.length);
        }
        item.articleHeaders = { etag, lastModified };
      } catch (error) {
        articleError = error.message;
        bumpMetric(metrics, "articleErrors");
        if (collectPreview) {
          bumpMetric(metrics, "previewUnavailable");
        }
      }
    } else {
      bumpMetric(metrics, "articleFetchSkipped");
    }

    const articleBrandMatches = findMentionTerms(articleText, MENTION_TERMS);
    const bodyQuotes = articleText
      ? detectQuotedSpokespeople(articleText, { at: item.pubDate })
      : inheritedCache?.bodyQuotedSpokespeople || [];

    if (
      item.requireBrandMatch &&
      feedBrandMatches.length === 0 &&
      articleBrandMatches.length === 0
    ) {
      if (fetchArticle) {
        writeArticleCache(
          articleCache,
          articleCacheKeys(originalLink, resolvedLink),
          item,
          resolvedLink,
          {
            matchedTerms: [],
            snippet: "",
            comments: mergeComments(item.comments, articleComments),
            articleError,
            matchSource: "",
            articleHeaders: item.articleHeaders,
          },
          now,
        );
      }
      return null;
    }

    const matchedTerms = [
      ...new Set([
        ...(inheritedCache ? withoutBodyOnly(inheritedCache) : []),
        ...feedBrandMatches,
        ...articleBrandMatches,
        ...topicMatches,
      ]),
    ];

    let finalMatchedTerms = canonicalizeMatchedTerms(matchedTerms);
    const hasFreshTextMatches =
      feedBrandMatches.length > 0 ||
      articleBrandMatches.length > 0 ||
      topicMatches.length > 0;
    let matchSource =
      inheritedCache?.matchSource === "searchFallback"
        ? "searchFallback"
        : hasFreshTextMatches
          ? "text"
          : inheritedCache?.matchSource || "text";
    if (finalMatchedTerms.length === 0) {
      const fallback = fallbackMatchForItem(item);
      if (fallback.matchedTerms.length === 0) {
        if (fetchArticle) {
          writeArticleCache(
            articleCache,
            articleCacheKeys(originalLink, resolvedLink),
            item,
            resolvedLink,
            {
              matchedTerms: [],
              snippet: "",
              comments: mergeComments(item.comments, articleComments),
              articleError,
              matchSource: "",
              articleHeaders: item.articleHeaders,
            },
            now,
          );
        }
        return null;
      }
      finalMatchedTerms = fallback.matchedTerms;
      matchSource = fallback.matchSource;
    }

    const bodyOnlyTerms = reconcileBodyOnly(
      [...(inheritedCache?.bodyOnlyTerms || []), ...findBodyLabels(articleText)],
      finalMatchedTerms,
    );
    finalMatchedTerms = canonicalizeMatchedTerms([
      ...finalMatchedTerms,
      ...bodyOnlyTerms,
    ]);

    const snippetSource =
      articleBrandMatches.length > 0 ? articleText : item.feedContent;
    const snippetTerms =
      articleBrandMatches.length > 0
        ? MENTION_TERMS
        : [...MENTION_TERMS, ...TOPIC_TERMS];
    const snippet = cleanStorySnippet(
      inheritedCache?.snippet || buildSnippet(snippetSource, snippetTerms),
      item.title,
    );
    const comments = mergeComments(
      item.comments,
      inheritedCache?.comments,
      articleComments,
    );
    if (fetchArticle) {
      writeArticleCache(
        articleCache,
        articleCacheKeys(originalLink, resolvedLink),
        item,
        resolvedLink,
        {
          matchedTerms: finalMatchedTerms,
          snippet,
          previewText,
          previewChecked,
          comments,
          articleError,
          matchSource,
          bodyQuotedSpokespeople: bodyQuotes,
          bodyOnlyTerms,
          articleHeaders: item.articleHeaders,
        },
        now,
      );
    }

    return {
      ...item,
      link: resolvedLink,
      matchedTerms: finalMatchedTerms,
      category: itemCategory({
        ...item,
        matchedTerms: finalMatchedTerms,
        link: resolvedLink,
      }),
      snippet,
      previewText,
      previewChecked,
      summary: inheritedCache?.summary || item.summary || "",
      reason: inheritedCache?.reason || item.reason || "",
      sentiment: inheritedCache?.sentiment || item.sentiment,
      sentimentReason:
        inheritedCache?.sentimentReason || item.sentimentReason,
      sentimentRubric:
        inheritedCache?.sentimentRubric || item.sentimentRubric,
      sentimentScore: inheritedCache?.sentiment
        ? inheritedCache.sentimentScore
        : item.sentimentScore,
      fromMediaTracker: item.fromMediaTracker || undefined,
      trackerOutlet: item.trackerOutlet || undefined,
      trackerSection: item.trackerSection || undefined,
      relevant:
        typeof inheritedCache?.relevant === "boolean"
          ? inheritedCache.relevant
          : item.relevant,
      comments,
      articleError,
      matchSource,
      ...bodyQuoteField(bodyQuotes),
      ...bodyOnlyField(bodyOnlyTerms),
    };
  });

  return results.filter(Boolean);
}
