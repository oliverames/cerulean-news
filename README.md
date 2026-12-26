<p align="center">
  <img src="site/readme-icon.svg" width="80" height="80" alt="Cerulean News">
</p>

<h1 align="center">Cerulean News</h1>

<p align="center">
  <strong>A text-first news monitor for Blue Cross VT mentions and Vermont health care coverage.</strong>
</p>

<p align="center">
  <code>150 default sources</code> &bull;
  <code>RSS + JSON Feed</code> &bull;
  <code>Cloudflare Pages publishing</code>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-f5a542?style=flat-square" alt="MIT license"></a>
  <a href="https://www.buymeacoffee.com/oliverames"><img src="https://img.shields.io/badge/Buy_Me_a_Coffee-support-f5a542?style=flat-square&logo=buy-me-a-coffee&logoColor=white" alt="Buy Me a Coffee"></a>
  <a href="https://github.com/oliverames/cerulean-news/actions/workflows/publish-feed.yml"><img src="https://img.shields.io/github/actions/workflow/status/oliverames/cerulean-news/publish-feed.yml?branch=main&style=flat-square&label=publish&color=f5a542" alt="Publish workflow"></a>
  <a href="https://cerulean.news/"><img src="https://img.shields.io/badge/reader-cerulean.news-f5a542?style=flat-square" alt="Cerulean News reader"></a>
</p>

---

Cerulean News collects public news items that matter to a Vermont health care communications team: direct Blue Cross VT mentions first, Vermont health care coverage second, then regional and national policy stories when they have a clear payer, coverage, or system angle. It publishes a plain reader, RSS feed, JSON Feed, and audit feed from a scheduled GitHub Actions workflow.

The project is intentionally text-heavy. It follows the spirit of `text.npr.org`: fast, readable, useful, and clear about what was collected.

## Why This Exists

News monitoring gets messy when the search target is both narrow and broad. A direct BCBSVT mention is obvious. A hospital budget story, rate review hearing, Vermont Medicaid update, or Medicare Advantage policy story can matter just as much, but only when it fits the team’s actual geography and business context.

This monitor is built around that judgment. It prioritizes Vermont and Blue Cross VT, keeps official BlueCrossVT.org posts available without letting them flood the default view, and archives direct Blue Cross VT mentions (and MVP Health Care and UVM Health stories) indefinitely so important coverage does not disappear when a source feed rolls over.

It also keeps an audit trail. Rejected items, source failures, matched terms, summary reasons, comments, failure streaks, source cooldowns, crawler cache state, and crawl metrics all live in `feed-audit.json`, which makes the system inspectable instead of mysterious.

## Quick Start

Requires Node.js 20.19 or later. Install dependencies and run the offline tests first:

```sh
npm ci
npm test
```

To collect sources and write feeds, run `npm run generate`. Generation makes network requests and updates files under `site/`. Optional model and notification integrations run when configured. Use the alternate output paths in [Development](#development) when you need to preserve committed output files.

The generator writes:

| Output | Path | Purpose |
| --- | --- | --- |
| RSS | `site/feed.rss` | Subscriber-friendly RSS 2.0 feed |
| JSON Feed | `site/feed.json` | Public reader data and machine-readable feed |
| Audit JSON | `site/feed-audit.json` | Rejected items, source status, summary cache, and archive state |
| Crawl cache | `site/crawl-cache.json` | Article and Jev caches, kept apart because Cloudflare Pages limits one file to 25 MiB |
| Reader | `site/index.html` | Text-only browser with search and paging |
| Storylines | `site/storylines.json` | Weekly volume, brand sentiment, and stories for each tracked storyline |

> **Warning.** The live `feed-audit.json` and `crawl-cache.json` are the only copy of the feed's saved state. Code from before December 24, 2026 reads the caches from inside `feed-audit.json`, so going back to it would drop them without an error. Fix forward, or first publish a joined file made with `scripts/join-audit.js` and `jq -c`, which must be under 25 MiB.

The live reader is published at [cerulean.news](https://cerulean.news/), with shortcuts at [/sentiment](https://cerulean.news/sentiment), [/rss](https://cerulean.news/rss), and [/json](https://cerulean.news/json).

## What it watches

The generator ships with 150 default sources: Vermont outlets, state health agencies, hospitals, official Blue Cross and health system pages, national health policy and payer trade feeds, and Google News searches. Direct Blue Cross VT mentions are kept indefinitely, and so are stories that match the MVP Health Care or UVM Health terms. Other stories use a 92-day archive window by default. The full list is in [docs/sources.md](docs/sources.md).

### Sections

The reader's three sections mean exactly this:

| Section | Meaning |
| --- | --- |
| Blue Cross VT | The story mentions us |
| VT Health Care | Vermont health news that does not mention us |
| BlueCrossVT.org | Our own site |

## What's in the reader

The [live reader](https://cerulean.news/) shows the newest 25 stories first, with search, a date range, saved searches and CSV export. Each story can carry a short summary, an access label such as `Paywall likely`, a sentiment score for press coverage that names Blue Cross VT, and links to other outlets that reported the same event. The same run also builds a calendar of upcoming Vermont health care events, a daily clip email draft, a storylines page, coverage trends and a monthly leadership report.

The reader and trends pages carry a password gate. It is a presentation gate, not access control, and `feed.json`, `feed.rss` and the audit feed stay public by choice.

## Reference

| Page | What's in it |
| --- | --- |
| [Sources](docs/sources.md) | Every source category, retention and the three reader sections |
| [Matching and crawl policy](docs/matching.md) | Brand and topic matching, false positive rules, paywall previews and crawl politeness |
| [Reader, calendar and storylines](docs/reader.md) | Reader features, spokesperson quotes, prerendering, the regulatory calendar and storylines |
| [Clip email, sentiment and monthly report](docs/reports.md) | The daily clip email, sentiment scoring, brand alerts, share of voice and the monthly report |
| [Configuration](docs/configuration.md) | Environment variables, Jev article evaluation, team feedback and failure handling |
| [Architecture](docs/architecture.md) | Source layout and the alternate Worker runtime |

## How it works

The publish workflow is deliberately simple:

1. Fetch source feeds and listing pages.
2. Apply source cooldowns and fallbacks when primary feeds are blocked.
3. Resolve and enrich matching items, using selective article scanning and the article cache.
4. Merge with the live audit archive.
5. Apply deterministic relevance rules.
6. Add summaries when Gemini is configured.
7. Write RSS, JSON Feed, and audit JSON.
8. Publish `site/` to Cloudflare Pages (direct upload with wrangler).

## Email subscriptions

Readers can subscribe at [/subscribe](https://cerulean.news/subscribe) to a daily digest, brand-mention alerts, or a monthly leadership report. Sign-up is double opt-in and every email carries a personal unsubscribe link. `mail/` is a separate Worker, `cerulean-news-mail`, that keeps subscribers in D1 and sends through Cloudflare Email Service. It fetches the content it mails from `digest.json`, `alerts.json`, and `reports/latest-email.json` on the public site. It is deployed by the dispatch-only `deploy-mail.yml` workflow and needs a few one-time account steps. See `mail/README.md` for the setup steps, the content contracts, and the sending limits. The same Worker runs team sign-in and the reader's feedback votes (see [Team feedback](docs/configuration.md#team-feedback)).

## Development

```bash
npm test
for file in src/*.js; do node --check "$file"; done
```

For a local run that does not touch committed outputs, write to a temporary directory:

```bash
mkdir -p /tmp/cerulean-news
cp site/feed-audit.json /tmp/cerulean-news/feed-audit.json
[ ! -f site/crawl-cache.json ] || cp site/crawl-cache.json /tmp/cerulean-news/crawl-cache.json

RSS_OUTPUT_PATH=/tmp/cerulean-news/feed.rss \
JSON_OUTPUT_PATH=/tmp/cerulean-news/feed.json \
AUDIT_JSON_OUTPUT_PATH=/tmp/cerulean-news/feed-audit.json \
RSS_ARTICLE_SCAN=false \
npm run generate
```

The publish workflow runs on pushes to `main`, manual dispatches, and a schedule at minutes 17 and 47 of every hour. Runs are serialized, and each installs dependencies and runs the tests.

Scheduled and manual runs generate feeds. Static-reader or documentation-only pushes reuse the published feed and deploy the static artifact. The separate mail workflow is dispatch-only. Check Actions and the resulting site's timestamps when verifying a deployment.

## License

[MIT](LICENSE).

---

<p align="center">
  <a href="https://www.buymeacoffee.com/oliverames"><img src="https://img.shields.io/badge/Buy_Me_a_Coffee-support-f5a542?style=for-the-badge&logo=buy-me-a-coffee&logoColor=white" alt="Buy Me a Coffee"></a>
</p>

<p align="center">
  <sub>Built by <a href="https://ames.consulting">Oliver Ames</a> in Vermont
  &bull; <a href="https://github.com/oliverames">GitHub</a>
  &bull; <a href="https://linkedin.com/in/oliverames">LinkedIn</a>
  &bull; <a href="https://bsky.app/profile/oliverames.bsky.social">Bluesky</a></sub>
</p>
