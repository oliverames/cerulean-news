import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parsePositiveInteger, sortItemsByDate } from "./utils.js";
import { buildSourcesFromEnv } from "./sources.js";
import { collectFeedItems } from "./fetching.js";
import {
  enrichAndFilterItems,
  previewBackfillCandidates,
  rebuildBrandExcerpts,
  selectPreviewBackfillItems,
} from "./enrich.js";
import { applyDeterministicRelevance } from "./relevance.js";
import { applyJevRelevance } from "./jev-relevance.js";
import { applyHumanRejections } from "./jev-alignment.js";
import { applyTeamFeedback, fetchTeamFeedback } from "./feedback.js";
import {
  dedupeResolvedItems,
  loadPreviousState,
  mergeWithArchive,
} from "./archive.js";
import { summarizeItems } from "./summaries.js";
import {
  applyFailureStreaks,
  configuredWebhookTargets,
  selectFailureAlerts,
  triggerWebhooks,
} from "./alerts.js";
import { sendBrandAlerts, writeEmailAlerts } from "./brand-alerts.js";
import { buildJsonSummary, buildRss, writeOutput } from "./outputs.js";
import { writeDigestOutputs } from "./digest-output.js";
import { writeMonthlyReports } from "./monthly-report.js";
import { refreshMonthlyReportState } from "./monthly-report-insights.js";
import {
  resolveStorylinesOutputPath,
  writeStorylinesSummary,
} from "./storylines.js";
import { prerenderIndex } from "./prerender.js";
import { generateCalendar } from "./calendar.js";

function resolveRssOutputPath() {
  if (process.env.RSS_OUTPUT_PATH) {
    return path.resolve(process.cwd(), process.env.RSS_OUTPUT_PATH);
  }

  return path.resolve(process.cwd(), "site", "feed.rss");
}

function resolveJsonOutputPath(rssOutputPath) {
  if (process.env.JSON_OUTPUT_PATH) {
    return path.resolve(process.cwd(), process.env.JSON_OUTPUT_PATH);
  }

  return path.join(path.dirname(rssOutputPath), "feed.json");
}

function resolveAuditJsonOutputPath(rssOutputPath) {
  if (process.env.AUDIT_JSON_OUTPUT_PATH) {
    return path.resolve(process.cwd(), process.env.AUDIT_JSON_OUTPUT_PATH);
  }

  return path.join(path.dirname(rssOutputPath), "feed-audit.json");
}

function createCrawlMetrics(sources, startedAt) {
  return {
    startedAt: startedAt.toISOString(),
    finishedAt: "",
    durationMs: 0,
    phases: {},
    collection: {
      sourceCount: sources.length,
      sourceFetches: 0,
      sourceFailures: 0,
      sourceFallbacks: 0,
      sourceCooldowns: 0,
      notModifiedFeeds: 0,
      cacheFreshSkips: 0,
      skippedSources: 0,
      feedItemsCollected: 0,
      dedupedFeedItems: 0,
    },
    enrichment: {
      itemsSeen: 0,
      matchedCacheHits: 0,
      articleCacheHits: 0,
      negativeCacheHits: 0,
      articleFetches: 0,
      articleFetchSkipped: 0,
      articleFetchDeferred: 0,
      articleNotModified: 0,
      articleErrors: 0,
      previewFetches: 0,
      previewCacheHits: 0,
      previewsFound: 0,
      previewUnavailable: 0,
      previewBackfillItems: 0,
      commentsFound: 0,
      scanModes: {},
    },
  };
}

async function measurePhase(metrics, name, callback) {
  const startedMs = Date.now();
  try {
    return await callback();
  } finally {
    metrics.phases[`${name}Ms`] = Date.now() - startedMs;
  }
}

function finishCrawlMetrics(metrics, startedMs) {
  metrics.finishedAt = new Date().toISOString();
  metrics.durationMs = Date.now() - startedMs;
}

export async function generateFeed({
  sources = buildSourcesFromEnv(),
  now = new Date(),
  rssOutputPath = resolveRssOutputPath(),
  jsonOutputPath = resolveJsonOutputPath(rssOutputPath),
  auditJsonOutputPath = resolveAuditJsonOutputPath(rssOutputPath),
  articleCacheStore = null,
  jevOptions = {},
} = {}) {
  const runStartedAt = new Date();
  const runStartedMs = Date.now();
  const crawlMetrics = createCrawlMetrics(sources, runStartedAt);
  const {
    cache,
    archivedItems,
    previousFailureStreaks,
    previousFailureAlertState,
    crawlState,
  } = await measurePhase(crawlMetrics, "load", () =>
    loadPreviousState(auditJsonOutputPath, jsonOutputPath),
  );
  const teamFeedbackPromise = fetchTeamFeedback();
  const collected = await measurePhase(crawlMetrics, "collect", () =>
    collectFeedItems(sources, now, crawlState, crawlMetrics),
  );
  const items = collected.items;
  if (articleCacheStore) {
    const candidateLinks = previewBackfillCandidates(archivedItems, items)
      .map((item) => item.link)
      .filter(Boolean);
    Object.assign(
      crawlState.articleCache,
      await articleCacheStore.prefetch(candidateLinks),
    );
  }
  const previewBackfillItems = selectPreviewBackfillItems(
    archivedItems,
    items,
    parsePositiveInteger(process.env.RSS_PREVIEW_BACKFILL_MAX_PER_RUN, 25),
    crawlState.articleCache,
    now,
  );
  crawlMetrics.enrichment.previewBackfillItems = previewBackfillItems.length;
  if (previewBackfillItems.length > 0) {
    console.log(
      `Backfilling previews for ${previewBackfillItems.length} archived paywall items`,
    );
  }
  const enrichmentItems = [...items, ...previewBackfillItems];
  let loadedArticleCacheRefs = null;
  if (articleCacheStore) {
    const enrichmentLinks = enrichmentItems
      .flatMap((item) => [item.link, item.url, item.resolvedUrl])
      .filter(Boolean);
    Object.assign(
      crawlState.articleCache,
      await articleCacheStore.prefetch(enrichmentLinks),
    );
    loadedArticleCacheRefs = new Map(Object.entries(crawlState.articleCache));
  }
  const sourceResults = applyFailureStreaks(
    collected.sourceResults,
    previousFailureStreaks,
    previousFailureAlertState,
  );

  const webhookTargets = configuredWebhookTargets();
  const webhookPromise = triggerWebhooks(
    selectFailureAlerts(
      sourceResults,
      undefined,
      webhookTargets.map((target) => target.id),
    ),
    webhookTargets,
  ).catch((error) => console.error("Webhook trigger error:", error));

  const currentMatched = await measurePhase(crawlMetrics, "enrich", () =>
    enrichAndFilterItems(enrichmentItems, cache, {
      articleCache: crawlState.articleCache,
      metrics: crawlMetrics,
      now,
    }),
  );
  const mergedItems = await measurePhase(crawlMetrics, "merge", async () =>
    dedupeResolvedItems(
      sortItemsByDate(mergeWithArchive(currentMatched, archivedItems, now)),
    ).map(applyDeterministicRelevance),
  );
  if (process.env.REBUILD_BRAND_EXCERPTS === "true") {
    crawlMetrics.excerptRebuild = await rebuildBrandExcerpts(mergedItems, {
      articleCache: crawlState.articleCache,
      limit: parsePositiveInteger(process.env.REBUILD_BRAND_EXCERPTS_MAX, 150),
    });
    console.log(
      `Brand excerpt rebuild: ${crawlMetrics.excerptRebuild.rebuilt} rebuilt, ${crawlMetrics.excerptRebuild.unchanged} unchanged, ${crawlMetrics.excerptRebuild.labelled} with body mentions added, ${crawlMetrics.excerptRebuild.failed} failed of ${crawlMetrics.excerptRebuild.candidates} candidates.`,
    );
  }
  await measurePhase(crawlMetrics, "summarize", () =>
    summarizeItems(mergedItems),
  );
  const teamFeedback = applyTeamFeedback(
    mergedItems,
    await teamFeedbackPromise,
    crawlState.feedback,
  );
  crawlMetrics.feedback = teamFeedback.summary;
  const reviewedItems = await applyHumanRejections(teamFeedback.items, {
    alignment: jevOptions.alignment,
  });
  const matchedItems = await measurePhase(crawlMetrics, "jevRelevance", () =>
    applyJevRelevance(reviewedItems, {
      ...jevOptions,
      feedbackExamples: teamFeedback.examples,
      cache: crawlState.jevCache,
      exampleState: crawlState.jevExamples,
      storyKeys: crawlState.jevStories,
      metrics: (crawlMetrics.jev = {}),
    }),
  );
  const brandAlertPromise = sendBrandAlerts(matchedItems, crawlState, { now });
  await Promise.all([webhookPromise, brandAlertPromise]);
  finishCrawlMetrics(crawlMetrics, runStartedMs);
  const rss = buildRss(matchedItems, { now });
  const jsonSummary = buildJsonSummary(matchedItems, sourceResults, now);
  await refreshMonthlyReportState(jsonSummary.items, crawlState, { now });
  const auditCrawlState = articleCacheStore
    ? { ...crawlState, articleCache: {} }
    : crawlState;
  const auditJsonSummary = buildJsonSummary(matchedItems, sourceResults, now, {
    includeRejected: true,
    feedUrl: "",
    crawlMetrics,
    crawlState: auditCrawlState,
  });

  await writeOutput(
    rss,
    jsonSummary,
    auditJsonSummary,
    rssOutputPath,
    jsonOutputPath,
    auditJsonOutputPath,
  );
  await writeDigestOutputs(matchedItems, { now, rssOutputPath });
  await writeEmailAlerts(crawlState.brandAlerts, {
    now,
    outputPath: path.join(path.dirname(rssOutputPath), "alerts.json"),
  });
  await writeMonthlyReports(jsonSummary.items, {
    outputDir: path.join(path.dirname(rssOutputPath), "reports"),
    now,
    state: crawlState.monthlyReports,
  });
  await writeStorylinesSummary(
    matchedItems,
    resolveStorylinesOutputPath(rssOutputPath),
    now,
  );
  try {
    await prerenderIndex(
      path.join(path.dirname(jsonOutputPath), "index.html"),
      jsonSummary.items,
    );
  } catch (error) {
    console.warn("Prerender failed:", String(error));
  }
  if (articleCacheStore) {
    await articleCacheStore.persist(
      crawlState.articleCache,
      loadedArticleCacheRefs,
    );
  }
  return {
    rssOutputPath,
    jsonOutputPath,
    auditJsonOutputPath,
    sourceResults,
    itemCount: matchedItems.length,
    items: matchedItems,
    crawlMetrics,
    crawlState,
  };
}

async function main() {
  const [result] = await Promise.all([
    generateFeed(),
    generateCalendar({ outputDir: path.dirname(resolveRssOutputPath()) }),
  ]);
  const healthySources = result.sourceResults.filter(
    (source) => source.ok && !source.skipped,
  );

  if (healthySources.length === 0) {
    throw new Error("No source feeds were fetched successfully.");
  }

  console.log(`Wrote ${result.itemCount} matching items to ${result.rssOutputPath}`);
  console.log(`Wrote public JSON feed to ${result.jsonOutputPath}`);
  console.log(`Wrote audit JSON to ${result.auditJsonOutputPath}`);
}

function invokedDirectly() {
  try {
    const entryScript = process.argv?.[1];
    if (!entryScript || !import.meta.url) {
      return false;
    }
    return (
      pathToFileURL(fileURLToPath(import.meta.url)).href ===
      pathToFileURL(path.resolve(entryScript)).href
    );
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

export {
  cleanStorySnippet,
  cleanText,
  escapeXml,
  normalizePreviewText,
  wrapCdata,
} from "./utils.js";
export {
  DEFAULT_SOURCES,
  BROAD_NATIONAL_SOURCE_NAMES,
  VERMONT_SOURCE_NAMES,
  buildSourcesFromEnv,
  backfillWindowFromEnv,
  applyBackfillWindow,
  isSocialSourceItem,
  socialSourcesEnabled,
} from "./sources.js";
export {
  buildSnippet,
  canonicalizeMatchedTerms,
  categorizeTerms,
  CATEGORY_BRAND,
  CATEGORY_TOPIC,
  findMentionTerms,
  MENTION_TERMS,
  TOPIC_TERMS,
} from "./matching.js";
export {
  articlePageContradictsExpectedIdentity,
  articlePageHasArticleEvidence,
  articleUrlQueriesMatch,
  articleUrlsMatch,
  extractArticleComments,
  extractArticlePreview,
  htmlToArticleText,
  mergeFacebookPagePostItem,
  parseBcbsAssociationNewsItems,
  parseCnnHealthSitemapItems,
  parseBlueCrossVtListingItems,
  parseFacebookEmbeddedComments,
  parseFacebookEmbeddedPosts,
  parseFacebookPageHtml,
  parseFacebookPostHtml,
  parseFeedItems,
  isFeedDocument,
  parseMediaTrackerSeedItems,
  parseUvmHealthNewsroomItems,
} from "./parsers.js";
export {
  collectFeedItems,
  fetchText,
  filterSourceItemsByDateWindow,
  isSourceWindowClosed,
  readResponseTextWithLimit,
  throttleRequest,
} from "./fetching.js";
export { freshUntilFromHeaders, isNoCrawlUrl, politenessPolicyFor } from "./politeness.js";
export { isObituaryItem } from "./filters.js";
export {
  brandExcerptRebuildCandidates,
  enrichAndFilterItems,
  previewBackfillCandidates,
  rebuildBrandExcerpts,
  selectPreviewBackfillItems,
} from "./enrich.js";
export {
  applyDeterministicRelevance,
  isAssociationItem,
  isJobListingItem,
  isLikelyPaywalled,
  isSocialVideoItem,
  itemCategory,
  itemOutletName,
  itemSection,
  namesBlueCrossVermont,
  SECTION_BRAND,
  SECTION_NATIONAL,
  SECTION_VERMONT,
} from "./relevance.js";
export {
  applyJevRelevance,
  buildJevRequest,
  classifyItemRelevance,
  decideJevRelevance,
  jevRelevanceMode,
  keywordVerdict,
  loadRelevanceRubric,
  selectJevCandidates,
} from "./jev-relevance.js";
export {
  dedupeResolvedItems,
  loadPreviousState,
  mergeWithArchive,
  normalizeCrawlState,
} from "./archive.js";
export {
  buildSummaryPrompt,
  geminiGenerate,
  matchStorylines,
  orderItemsForRun,
  selectPendingSummaryItems,
  setCoverageContext,
  normalizeSentiment,
  parseSummaryResponse,
  SENTIMENT_RUBRIC_VERSION,
  SENTIMENT_VALUES,
  shouldScoreSentiment,
  summarizeItems,
} from "./summaries.js";
export {
  applyFailureStreaks,
  buildFailureAlertMessages,
  configuredWebhookTargets,
  selectFailureAlerts,
  triggerWebhooks,
  webhookTargetId,
} from "./alerts.js";
export {
  buildBrandAlertMessage,
  renderBrandAlertEmail,
  sendBrandAlerts,
} from "./brand-alerts.js";
export { buildJsonSummary, buildRss } from "./outputs.js";
export { buildMonthlyReport, renderMonthlyReportEmail } from "./monthly-report.js";
