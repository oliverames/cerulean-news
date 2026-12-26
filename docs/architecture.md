# Architecture

Back to the [README](../README.md).

## Architecture

```text
src/index.js       Entry point, generator orchestration, public re-export surface
src/sources.js     Default source list, Google News queries, parked Facebook sources
src/matching.js    Brand terms, topic terms, canonical labels, snippets
src/parsers.js     RSS, Atom, listing pages, article text and comments, Facebook public HTML
src/fetching.js    Fetch retries, size caps, source collection, domain throttling
src/politeness.js  Per-host crawl policy: request pacing and cache freshness
src/enrich.js      Google News decoding, article scanning, match enrichment
src/relevance.js   Deterministic relevance, source type, access labels
src/archive.js     Audit loading, archive retention, dedupe rules
src/story-groups.js  Groups different outlets' reports of one event for display
src/digest.js      Builds the daily clip email (HTML, text, sections) from items
src/digest-output.js  Writes site/digest.html and site/digest.json
src/summaries.js   Gemini prompt, batching, parsing, summary cache behavior
src/jev-cache-keys.js  Jev cache keys, miss classification, reference library hashes
src/jev-freeze.js  Frozen reference example text, kept in crawlState.jevExamples
src/alerts.js      Failure streaks and optional webhook alerts
src/brand-alerts.js  New brand coverage alerts and the subscriber email renderer
src/outputs.js     RSS, JSON Feed, audit JSON, file writes
src/monthly-report.js  Monthly leadership report: numbers, email rendering, and pages
src/monthly-report-insights.js  Monthly report Vermont snapshots and AI findings
src/monthly-report-state.js  Crawl-state normalizer for both
src/utils.js       Shared text, date, URL, and concurrency helpers
src/prerender.js   Prerenders the reader's first page and an ItemList into site/index.html
src/fsx.js         Indirection over file reads and writes, so the generator can
                   run somewhere without a filesystem
src/egress.js      Routes hosts that refuse the runtime's IP range through a relay
src/feedback.js    Fetches the team's votes from the mail Worker and applies them before Jev
site/index.html    Static text reader
site/trends.html   Sentiment-over-time and share-of-voice charts
site/share-of-voice.js  Share-of-voice counting, shared by the page and tests
test/index.test.js Node test suite
worker/            Parked Cloudflare Worker build (see below)
proxy/             Fetch relay the Worker build needs (see proxy/README.md)
```

The workflow is deliberately simple:

1. Fetch source feeds and listing pages.
2. Apply source cooldowns and fallbacks when primary feeds are blocked.
3. Resolve and enrich matching items, using selective article scanning and the article cache.
4. Merge with the live audit archive.
5. Apply deterministic relevance rules.
6. Add summaries when Gemini is configured.
7. Write RSS, JSON Feed, and audit JSON.
8. Publish `site/` to Cloudflare Pages (direct upload with wrangler).

## Alternate Worker Runtime

`worker/` and `proxy/` retain an alternate Cloudflare execution path. The committed publish workflow uses the Node generator and Cloudflare Pages. The alternate Worker uses KV-backed article caching and can route selected fetches through the configured relay.

`src/egress.js` leaves requests unchanged unless `FETCH_PROXY_URL` is set. See the [relay instructions](../proxy/README.md) and [Worker configuration](../wrangler.toml) for that path. The [publish workflow](../.github/workflows/publish-feed.yml) defines the publishing path.

Both Workers report errors to Sentry through `@sentry/cloudflare` once the optional `SENTRY_DSN` secret is set, with a `worker` tag naming which one. `worker/sentry.js` keeps events to the error, its stack, and the request method and path; see `mail/README.md` for what it strips.
