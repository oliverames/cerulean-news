# Clip email, sentiment and monthly report

Back to the [README](../README.md).

## Clip Email Draft

Every run drafts the communications team's daily clip email. `src/digest.js` exports `buildDigest(items, { now, windowHours = 24 })`, a pure function that returns `{ subject, html, text, sections, itemCount }` and does no I/O, so a later job can send the same output by email. `src/digest-output.js` writes `site/digest.html` and `site/digest.json` beside the RSS output. The page previews the email and has a "Copy email" button that puts the HTML and a plain text alternative on the clipboard. `digest.json` holds `{ generatedAt, subject, text, html, sections }` for the mail Worker. Its footer keeps only the AI note, because the Worker appends the affiliation disclaimer and unsubscribe links. The page is marked `noindex` and is not in the sitemap. A failure while writing the digest is logged and never fails the run.

- **Window.** Stories published or first seen in the last 24 hours. A future timestamp never counts.
- **Sections.** Blue Cross VT News, Vermont Healthcare News, National Healthcare News, then More News, which holds Blue Cross Blue Shield Association pages. Empty sections are left out. Each section runs newest first.
- **Left out.** Rejected items, BlueCrossVT.org posts, and social items.
- **Entries.** The linked headline, the outlet, and the one-sentence summary when there is one. Blue Cross VT entries add the sentiment label and score. A story several outlets covered is one entry led by the newest report, with an "Also covered by" line. It sits in the newest report's section.
- **Email safety.** Table layout, inline styles only, no scripts, no `<style>` block, no external CSS or fonts, and a 600 pixel column. The HTML stays under 100 KB, because Gmail clips longer messages. On a very busy day the oldest stories in the last sections are left out and the email says how many.

### Prerendered first page

The reader builds its list in the browser from a `feed.json` of several megabytes, so a crawler or a visitor without JavaScript would otherwise see only "Loading stories". `src/prerender.js` writes the newest 25 stories into `site/index.html` at generation time, between `<!-- prerender:start -->` and `<!-- prerender:end -->` inside the story list, along with a JSON-LD `ItemList` of the same stories between `<!-- prerender-jsonld:start -->` and `<!-- prerender-jsonld:end -->` in the head. It uses the reader's default view (every news section, the insurer's own posts and social items left out, reports of one event collapsed under the newest) and the reader's markup and classes. Every feed value is HTML-escaped. Comments are not prerendered. The reader's script replaces the list once the feed loads and keeps the prerendered stories on screen until then.

The committed page keeps both marker pairs empty, and a test enforces that. Running `npm run generate` locally rewrites the pair in your working copy of `site/index.html`. Running the prerender again replaces the block. Static-only deploys skip generation, so the workflow runs `node src/prerender.js` on the live `feed.json` it reuses. To prerender by hand, run `node src/prerender.js site/index.html site/feed.json`.

The share image for link previews is `site/share-card.png`, 1200 by 630 pixels, rendered from `site/share-card.html` with `NODE_PATH=$(npm root -g) node scripts/render-share-card.mjs` (needs Playwright with Chromium, which is not a project dependency). The template is kept out of the Worker bundle by `site/.assetsignore` and marked `noindex`, since a Pages deploy still serves it.

## Sentiment

Press coverage that names Blue Cross VT carries a sentiment score on a
five-point scale: `positive`, `neutral to positive`, `neutral`,
`neutral to negative`, `negative`. The scale and the judging rules come from
the communications team's own media tracker, where 155 clips are hand-scored.

Four rules travel in the Gemini prompt, taken from the rationale the tracker
records alongside its scores:

1. Judge the tone toward Blue Cross VT specifically, not the tone of the story
   overall.
2. Weight the headline heavily and separately from the body.
3. Weight mention prominence; a footnote mention pulls toward neutral.
4. A negative story topic drags the score down even when Blue Cross VT is not
   the target.

Scoring is deliberately narrow. An item is scored only when it is brand
coverage (`category` is `Blue Cross VT`) **and** it is press about us. These
are excluded:

- Vermont health care stories that never name us, which have no tone toward us
- BlueCrossVT.org posts, which are owned content
- Facebook items and short-video hosts such as TikTok, which are not press
- `bcbs.com` pages, which are national association web pages matching only the
  generic term "Blue Cross"
- Recruitment listings on job boards, which name us without reporting on us
- Stories about a *different* Blues plan. The matcher accepts a bare
  "Blue Cross", which is right for surfacing a story but too loose to score, so
  a bare match must be corroborated by Vermont: a Vermont-specific brand term,
  a Vermont outlet, or Vermont in the text.

Items in that coverage set carry `sentimentEligible: true` in the JSON feed,
so the trends page can count a story the hour it arrives, before it is scored.

Gemini scores ride in the same batched request as the summary, so sentiment
costs no extra API calls. They persist in `feed-audit.json` like summaries do,
and an item is scored exactly once.

### Standing context

Some scores turn on knowledge of an ongoing storyline that a headline does not
carry. `data/coverage-context.json` records those, and the notes reach the
scorer only for articles that match. It is the communications team's file: the
generator cannot derive its contents, and a malformed entry degrades to no
storylines rather than stopping the run. Add a storyline whenever scores keep
coming out wrong for the same subject.

`site/trends.html` charts the coverage set over time: volume by month, net
sentiment by month, sentiment mix by month, net sentiment by outlet, and the
themes we get covered for. It has a range and outlet filter, hover detail on
every mark, and a table view of the same numbers. Sentiment uses a diverging colour ramp with a
neutral midpoint; volume and themes are magnitude, so they use a single hue.

Because Google News search feeds name the query rather than the publisher,
every item also carries an `outlet` field, resolved from the article link. The
trends page groups by that rather than by `sourceName`.

### Brand-mention alerts

With `BRAND_ALERTS=on`, the run posts one Slack and Discord message when new press coverage names Blue Cross VT. It reuses the failure-alert webhooks. A story qualifies when `shouldScoreSentiment` accepts it and it is judged relevant, and it alerts once. The message lists up to 10 stories, then a "+N more" line, and shows fewer when Discord's 2,000-character limit demands it. Each story has its linked headline, outlet, sentiment label and score, and summary.

Stories are marked priority and listed first when the sentiment is `negative` or `neutral to negative`, or the score is below 35. The alerts run after Jev, so sentiment is final.

Alerted keys live in `crawlState.brandAlerts` in `feed-audit.json`, hashed and bounded to the newest 2,000. The first run with no stored state records every current item and sends nothing, so the archive never floods the channel. With the switch off, new coverage is still recorded and nothing is sent, so switching it on later starts from that moment. A failed delivery never fails the run. Each endpoint keeps its own pending list and retries on the next run without repeating an alert another endpoint already accepted.

`renderBrandAlertEmail(items, { now })` in `src/brand-alerts.js` returns `{ subject, html, text }` for subscriber email. It uses tables and inline styles, escapes all scraped text, drops non-http links, and contains no scripts. Every run writes the current batch to `site/alerts.json`, which the mail Worker sends to the alerts list. The batch does not depend on `BRAND_ALERTS`. See `mail/README.md` for how batches are kept and replaced.

### Share of voice

The trends page ends with a "Share of voice" section. It compares monthly press mentions of Blue Cross VT, MVP Health Care, and UVM Health, and each one's share of the combined total. The browser computes it from `feed.json`, and the counting lives in `site/share-of-voice.js` so the tests load the same code. Matched terms credit each organization. Blue Cross VT is the brand category, and the other two are stories carrying the `MVP Health Care` or `UVM Health` label. One story can count for several, so a share divides by combined mentions rather than by stories. Only relevant press counts. The insurer's own site, association pages, and social items are left out, as in the sentiment coverage set. Sentiment is scored only for Blue Cross VT, so none is shown for the others. The range and outlet filters apply, and every chart has a table.

Two limits shape the numbers. Topic terms match feed text, but the `MVP Health Care` and `UVM Health` labels are also matched against the article body wherever enrichment already reads it, so a rate-review story that names MVP only in its body counts. Stories archived before body matching carry no body match until a `rebuild_brand_excerpts` run re-reads them, so both may still be understated against Blue Cross VT. MVP Health Care and UVM Health stories are kept indefinitely like Blue Cross VT's, and the charts start at January 2026 (`SHARE_OF_VOICE_START`). Coverage before July 2026 for those two comes from a Google News backfill, so it is thinner than a full crawl would give, and a month the backfill has not reached shows as zero.

## Monthly report

Every feed build also writes a one-page summary of brand coverage for leadership, one page per month from January 2026 through the current month, at `site/reports/YYYY-MM.html` with a list at `site/reports/index.html`. The current month is marked "to date" and is compared with the whole prior month. Each page has print styles, so a browser's Save as PDF gives one or two clean pages. The trends page links the list from its footer. The pages carry `noindex` and are not in the sitemap.

`src/monthly-report.js` holds the logic and is pure. `buildMonthlyReport(items, { month: "YYYY-MM", now })` returns brand volume and the change from the prior month, net sentiment and the label mix, the mean `sentimentScore` with how many stories carry one, the top five outlets, the three most and least favorable stories, the top themes, Vermont health care volume from the `section` values, and a templated plain-language paragraph. The numbers and the summary paragraph are deterministic. `renderMonthlyReportEmail(report)` returns `{ subject, html, text }` with table layout and inline styles only. The mail Worker sends it (see [Email subscriptions](../README.md#email-subscriptions)).

The definitions are the trends page's own. The coverage set is items with `sentimentEligible` and a date, volume counts all of them including any not yet scored, and net sentiment is the mean of the five labels mapped to +2 through -2 over the scored ones. Months run on Eastern time, where the trends page uses UTC, so a story published after 8 pm on the last evening of a month counts in that month. The favorable and adverse lists show each group of repeated reports once and never place a story on the wrong side of neutral.

The pages are written by `npm run generate`, and `node scripts/build-monthly-reports.js [siteDir]` rebuilds them from a `feed.json` without a crawl. A static-only deploy rebuilds the pages the same way in the workflow's "Build monthly reports for static deploy" step.

### Vermont totals and their limit

The Vermont health care count covers the "Vermont Healthcare News" section. Those stories leave the archive after `ARCHIVE_MAX_AGE_DAYS` (92 days), so a month's live count shrinks as it ages. The report therefore snapshots each month's Vermont volume and distinct-story count into `crawlState.monthlyReports.vermontTotals`, which rides in `feed-audit.json`. A snapshot is written and refreshed only while the whole month, measured from midnight Eastern on its first day, is still inside the window. After that the snapshot stands. A month that has left the window with no snapshot shows "Not available: the archive keeps these stories for 92 days", and a comparison against such a month says there is no comparison instead of computing a change. In practice the months before July 2026 show no Vermont total, because nothing was recorded while they were whole (snapshots began on 2026-09-28). Blue Cross VT coverage is kept indefinitely, so every brand number is complete back to January.

### What stood out (AI findings)

Each report can carry a short "What stood out" section of two to four bullets, placed after the summary on the page and in the email, and marked "AI-generated". Gemini writes it from that month's report data only: the computed numbers, the outlet and theme lists, and the headline and one-line summary of each story. The prompt forbids any number or claim outside that data, and the reply must be JSON with two to four short plain-text lines. It is discarded if it has markup, links, or a number that does not appear in the input. Output is HTML-escaped. The template summary and all numbers stay deterministic.

`src/monthly-report-insights.js` reuses `geminiGenerate` from `src/summaries.js`, so it uses the same `GEMINI_API_KEY`, model list, timeouts, and retry rules. Lines are cached per month in `crawlState.monthlyReports.findings`, keyed by a hash of the input. A month is generated once and again only if its data changes. The current month is rewritten at most once a day. A run makes at most three calls, the last complete month first, so the backlog clears over a few runs. A failed or invalid reply is remembered for a day and never repeated for the same input. Without a key, or on any failure, the section is left out and the run continues.

`npm run generate` refreshes both parts before it writes the audit file. The static build (`scripts/build-monthly-reports.js`) has no key and no crawl. It reads the same state from the `feed-audit.json` that the workflow seeds from the live site, so old months keep their totals and the cached findings still show. It never writes the state back.
