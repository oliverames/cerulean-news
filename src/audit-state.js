import { createHash } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readText, writeText } from "./fsx.js";

// Cloudflare Pages refuses any file over 25 MiB, so the two large crawl caches
// live beside the audit file. The audit names the cache file; an audit without
// that name is the older single-file format, which stays readable.
export const CRAWL_CACHE_FILE = "crawl-cache.json";
const CACHE_KEYS = ["articleCache", "jevCache"];
const REPEATED_ITEM_FIELDS = [
  ["id", "guid"],
  ["url", "link"],
  ["date_published", "pubDate"],
  ["tags", "matchedTerms"],
];

export class CrawlCacheError extends Error {}

const isRecord = (value) =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const hashText = (text) => createHash("sha256").update(text).digest("hex");
const encode = (value) => `${JSON.stringify(value)}\n`;

export function crawlCacheFile(audit) {
  const name = audit?.crawlState?.cacheFile;
  if (name === undefined) return "";
  if (name !== CRAWL_CACHE_FILE) {
    throw new CrawlCacheError(`The audit names an unknown crawl cache file: ${String(name)}`);
  }
  return name;
}

function withoutRepeatedFields(item) {
  const slim = { ...item };
  for (const [copy, source] of REPEATED_ITEM_FIELDS) {
    if (item[source] != null && isDeepStrictEqual(item[copy], item[source])) delete slim[copy];
  }
  return slim;
}

// Returns the published text of each state file, cache file first.
export function encodeAudit(audit) {
  const caches = { generatedAt: audit.generatedAt };
  const crawlState = { ...audit.crawlState };
  for (const key of CACHE_KEYS) {
    caches[key] = crawlState[key] || {};
    delete crawlState[key];
  }
  const cache = encode(caches);
  crawlState.cacheFile = CRAWL_CACHE_FILE;
  crawlState.cacheHash = hashText(cache);
  return {
    cache,
    audit: encode({ ...audit, crawlState, items: audit.items.map(withoutRepeatedFields) }),
  };
}

// Two downloads can come from different publications. The hash proves they are a pair.
export function crawlCacheMatches(audit, cacheText) {
  return audit?.crawlState?.cacheHash === hashText(cacheText);
}

export function joinAudit(audit, cache) {
  if (!crawlCacheFile(audit)) return audit;
  if (!CACHE_KEYS.every((key) => isRecord(cache?.[key]))) {
    throw new CrawlCacheError(`${CRAWL_CACHE_FILE} is missing one of its caches: ${CACHE_KEYS.join(", ")}`);
  }
  const { cacheFile, cacheHash, ...crawlState } = audit.crawlState;
  for (const key of CACHE_KEYS) crawlState[key] = cache[key];
  return { ...audit, crawlState };
}

// An audit that names a cache file must have it. Carrying on without it would
// publish empty caches over the saved ones.
export async function readCrawlCaches(auditPath, audit) {
  const name = crawlCacheFile(audit);
  if (!name) return audit;
  const cachePath = path.join(path.dirname(auditPath), name);
  let cache;
  try {
    cache = JSON.parse(await readText(cachePath));
  } catch (error) {
    throw new CrawlCacheError(`${auditPath} needs ${cachePath}, which could not be read: ${error.message}`);
  }
  return joinAudit(audit, cache);
}

export async function readAudit(auditPath) {
  return readCrawlCaches(auditPath, JSON.parse(await readText(auditPath)));
}

export async function writeAudit(auditPath, audit) {
  const files = encodeAudit(audit);
  await writeText(path.join(path.dirname(auditPath), CRAWL_CACHE_FILE), files.cache);
  await writeText(auditPath, files.audit);
}
