import * as Sentry from "@sentry/cloudflare";
import { setFileSystem } from "../src/fsx.js";
import { sentryOptions } from "./sentry.js";
import { generateFeed, setCoverageContext } from "../src/index.js";
import {
  contentTypeFor,
  createArticleCacheStore,
  createR2FileSystem,
  normalizeKey,
} from "./storage.js";

const RSS_KEY = "site/feed.rss";
const JSON_KEY = "site/feed.json";
const AUDIT_KEY = "site/feed-audit.json";
const COVERAGE_CONTEXT_KEY = "data/coverage-context.json";

const GENERATED_ROUTES = new Map([
  ["/feed.rss", RSS_KEY],
  ["/feed.json", JSON_KEY],
  ["/feed-audit.json", AUDIT_KEY],
]);

async function loadCoverageContextFrom(bucket) {
  try {
    const object = await bucket.get(COVERAGE_CONTEXT_KEY);
    if (!object) {
      return 0;
    }
    return setCoverageContext(JSON.parse(await object.text())).length;
  } catch (error) {
    console.warn("Coverage context unavailable:", String(error));
    return 0;
  }
}

export async function runGeneration(env) {
  const bucket = env.STATE;
  setFileSystem(createR2FileSystem(bucket));
  const storylines = await loadCoverageContextFrom(bucket);
  const articleCacheStore = createArticleCacheStore(env.ARTICLE_CACHE);

  const startedMs = Date.now();
  const result = await generateFeed({
    rssOutputPath: RSS_KEY,
    jsonOutputPath: JSON_KEY,
    auditJsonOutputPath: AUDIT_KEY,
    articleCacheStore,
  });

  const healthySources = result.sourceResults.filter(
    (source) => source.ok && !source.skipped,
  );
  if (healthySources.length === 0) {
    throw new Error("No source feeds were fetched successfully.");
  }

  const summary = {
    items: result.itemCount,
    sourcesOk: healthySources.length,
    sourcesTotal: result.sourceResults.length,
    storylines,
    articleCache: articleCacheStore.stats,
    durationMs: Date.now() - startedMs,
    phases: result.crawlMetrics.phases,
  };
  console.log("Generation complete:", JSON.stringify(summary));
  return summary;
}

async function serveFromR2(env, key, request) {
  const object = await env.STATE.get(key);
  if (!object) {
    return new Response("Not found", { status: 404 });
  }
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("content-type", contentTypeFor(normalizeKey(key)));
  headers.set("etag", object.httpEtag);
  headers.set("cache-control", "public, max-age=300, stale-while-revalidate=3600");

  const ifNoneMatch = request.headers.get("if-none-match");
  if (ifNoneMatch && ifNoneMatch === object.httpEtag) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(request.method === "HEAD" ? null : object.body, { headers });
}

export default Sentry.withSentry(sentryOptions("cerulean-news"), {
  async scheduled(event, env, _ctx) {
    try {
      await runGeneration(env);
    } catch (error) {
      console.error("Generation failed:", error?.stack || String(error));
      throw error;
    }
  },

  async fetch(request, env, _ctx) {
    const url = new URL(request.url);

    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method not allowed", { status: 405 });
    }

    const generatedKey = GENERATED_ROUTES.get(url.pathname);
    if (generatedKey) {
      return serveFromR2(env, generatedKey, request);
    }

    if (url.pathname === "/__run") {
      const token = request.headers.get("x-trigger-token");
      if (!env.TRIGGER_TOKEN || token !== env.TRIGGER_TOKEN) {
        return new Response("Forbidden", { status: 403 });
      }
      try {
        const summary = await runGeneration(env);
        return Response.json(summary);
      } catch (error) {
        Sentry.captureException(error);
        return Response.json(
          { error: String(error?.message || error) },
          { status: 500 },
        );
      }
    }

    return env.ASSETS.fetch(request);
  },
});
