import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { CRAWL_CACHE_FILE, encodeAudit, joinAudit, readAudit, writeAudit } from "../src/audit-state.js";
import { loadPreviousState } from "../src/archive.js";
import { generateFeed } from "../src/index.js";

const now = new Date("2026-12-24T12:00:00Z");
const jevKey = "a".repeat(64);
const link = "https://example.com/story";

function legacyAudit() {
  return {
    audit: true, generatedAt: "2026-12-24T11:30:00.000Z", sources: [{ name: "Example", consecutiveFailures: 2 }],
    crawlState: {
      version: 1,
      articleCache: { [link]: { url: link, title: "Blue Cross VT story", expiresAt: "2027-01-01T00:00:00.000Z", matchedTerms: [] } },
      jevCache: { [jevKey]: { model: "jev-1.13.0", rubricVersion: "relevance-v2", include: 0.9 } },
      monthlyReports: { vermontTotals: { "2026-03": { volume: 12, distinctStories: 10, recordedAt: "2026-04-02T12:00:00Z" } } },
    },
    items: [
      { id: "guid-1", guid: "guid-1", url: link, link, title: "Blue Cross VT story", sourceName: "Example",
        date_published: "2026-12-23T12:00:00.000Z", pubDate: "2026-12-23T12:00:00.000Z",
        tags: ["Blue Cross and Blue Shield of Vermont"], matchedTerms: ["Blue Cross and Blue Shield of Vermont"], relevant: true },
      { id: "different", guid: "guid-2", url: `${link}-2`, link: `${link}-2`, title: "Vermont health care", sourceName: "Example",
        pubDate: null, tags: ["Health care"], matchedTerms: ["Health care"], relevant: false, reason: "Not health policy." },
    ],
  };
}

async function workspace(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "cerulean-audit-state-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, audit: path.join(dir, "feed-audit.json"), cache: path.join(dir, CRAWL_CACHE_FILE) };
}

test("the caches leave the audit file, and only exact repeats leave its items", () => {
  const files = encodeAudit(legacyAudit());
  const audit = JSON.parse(files.audit), cache = JSON.parse(files.cache);
  assert.equal(audit.crawlState.articleCache, undefined);
  assert.equal(audit.crawlState.jevCache, undefined);
  assert.equal(audit.crawlState.cacheFile, CRAWL_CACHE_FILE);
  assert.deepEqual(audit.crawlState.monthlyReports, legacyAudit().crawlState.monthlyReports);
  assert.deepEqual(cache, { generatedAt: legacyAudit().generatedAt, articleCache: legacyAudit().crawlState.articleCache, jevCache: legacyAudit().crawlState.jevCache });
  for (const field of ["id", "url", "tags", "date_published"]) assert.equal(audit.items[0][field], undefined, field);
  assert.equal(audit.items[1].id, "different", "a value that is not a repeat stays");
});

test("splitting a joined audit gives the same bytes, so the migration can repeat", () => {
  const first = encodeAudit(legacyAudit());
  assert.deepEqual(encodeAudit(joinAudit(JSON.parse(first.audit), JSON.parse(first.cache))), first);
});

test("the old single file and the split files load the same state", async (t) => {
  const old = await workspace(t), split = await workspace(t);
  await writeFile(old.audit, JSON.stringify(legacyAudit()));
  await writeAudit(split.audit, legacyAudit());
  const before = await loadPreviousState(old.audit);
  assert.equal(before.archivedItems.length, 2);
  assert.equal(Object.keys(before.crawlState.jevCache).length, 1);
  assert.deepEqual(await loadPreviousState(split.audit), before);
});

test("a named cache file that is missing or damaged stops the run and does not fall back", async (t) => {
  const files = await workspace(t);
  const fallback = path.join(files.dir, "feed.json");
  await writeAudit(files.audit, legacyAudit());
  await writeFile(fallback, JSON.stringify({ items: [] }));
  await writeFile(files.cache, JSON.stringify({ articleCache: {} }));
  await assert.rejects(loadPreviousState(files.audit, fallback), /missing one of its caches/);
  await rm(files.cache);
  await assert.rejects(loadPreviousState(files.audit, fallback), /crawl-cache\.json, which could not be read/);
});

test("a feed run migrates the old file and the next run keeps every item and cache entry", async (t) => {
  const files = await workspace(t);
  await writeFile(files.audit, JSON.stringify(legacyAudit()));
  const run = () => generateFeed({ sources: [], now, rssOutputPath: path.join(files.dir, "feed.rss"),
    jsonOutputPath: path.join(files.dir, "feed.json"), auditJsonOutputPath: files.audit });
  for (const pass of ["migration", "repeat"]) {
    await run();
    assert.equal(JSON.parse(await readFile(files.audit, "utf8")).crawlState.jevCache, undefined, pass);
    const audit = await readAudit(files.audit);
    assert.deepEqual(audit.items.map((item) => item.link).sort(), [link, `${link}-2`], pass);
    assert.deepEqual(Object.keys(audit.crawlState.jevCache), [jevKey], pass);
    assert.deepEqual(Object.keys(audit.crawlState.articleCache), [link], pass);
    assert.equal(audit.crawlState.monthlyReports.vermontTotals["2026-03"].volume, 12, pass);
  }
  const feed = JSON.parse(await readFile(path.join(files.dir, "feed.json"), "utf8"));
  assert.equal(feed.items[0].url, link, "the public feed keeps its JSON Feed fields");
  assert.ok(feed.items[0].id && feed.items[0].tags && feed.items[0].date_published);
});
