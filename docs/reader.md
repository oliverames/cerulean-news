# Reader, calendar and storylines

Back to the [README](../README.md).

## Reader Experience

The reader is a static HTML page that loads `feed.json` in the browser. It shows the newest 25 stories first, supports simple search, and keeps comments hidden behind a per-story button. The section filter UI is switched off (the markup and script remain), so the reader always shows the default selection: every news category, with the insurer's own posts and social items excluded.

The reader and trends pages carry a password gate. It is a presentation gate, not access control. The check runs in the browser, `site/gate.js` holds only the password's SHA-256 hash, and `feed.json`, `feed.rss`, and the audit feed stay public by choice. A page opts in with `gate.css`, a one-line early check in `<head>`, and `gate.js` at the start of `<body>`. Pages that must stay open, such as email signup, leave it out. A returning visitor is remembered in `localStorage`.

Each story can include:

| Field | Purpose |
| --- | --- |
| Date | Publication date from the source feed, listing page, or post HTML |
| Access label | `Free to read`, `Paywall likely`, `May require login`, or `Access varies` |
| Summary | AI-generated one or two sentence summary when Gemini is configured |
| Publisher preview | Up to two lead paragraphs and 600 characters from a paywalled publisher's ordinary unauthenticated page, when available |
| Sentiment | Five-point score, shown only on press coverage that names Blue Cross VT |
| Why it is here | Short relevance reason for a reader who wants to skim quickly |
| Also covered by | Other outlets' reports of the same event, linked by outlet name under the newest one |
| Comments | Publicly parseable article or post comments, hidden by default |
| Quotes | `Quotes: Name (title)` on the meta line of press coverage that quotes Blue Cross VT staff |

When several outlets report one event, the reader and RSS feed show it once, led by the newest report. An "Also covered by" line beneath it links each other outlet's report by name, with that report's headline on hover. `src/story-groups.js` compares headlines and summaries published within three days, including shared figures such as "760,000." An article joins a group only when it matches more than half of the group's articles. Blue Cross VT coverage, letters, columns, and roundups are not grouped, and one outlet's own articles group only when their headlines are nearly identical. Grouping is display only. The JSON Feed keeps every article and marks group members with a shared `storyGroupId`, so coverage counts and the trends page are unchanged. Search runs before grouping, so a search for one outlet still finds its report.

The reader also has a publication date range, saved searches, and a CSV export, built in `site/search-tools.js`. The from and to dates are inclusive and use the day shown on each story in the reader's own time zone, so stories without a date drop out once a bound is set. The search text, section, and dates sit in the address (`#section=vermont&q=hospital&from=2026-09-01&to=2026-09-28`), so any view can be linked. A saved search stores a short name with that same state in the browser's `localStorage` under `cerulean-news:saved-searches:v1`, up to 20, and shows as a link that restores it. If storage is blocked the reader still works and saved searches last only for the visit. "Download CSV" saves every story matching the current search, section, and dates, not just the visible page, as `cerulean-news-YYYY-MM-DD.csv` with the columns `date`, `section`, `outlet`, `title`, `url`, `sentiment`, `sentimentScore`, and `summary`. It is RFC 4180 CSV with a UTF-8 byte order mark for Excel. Each report is its own row, so stories grouped under "Also covered by" export separately. Text that starts with `=`, `+`, `-`, or `@` gets a leading apostrophe so a spreadsheet will not run it as a formula. Nothing is sent to a server. The pure helpers are tested in `test/search-tools.test.js`.

The browser does not recrawl sources. GitHub Actions does the collection and deploys the latest feed several times a day; reloading the page loads the latest published feed.

### Spokesperson quotes

`src/quotes.js` flags Blue Cross VT coverage that quotes the insurer's staff. `data/spokespeople.json` lists each person as `name`, `aliases`, `title`, and optional `since` and `until` dates (`YYYY-MM-DD`, inclusive). A story counts only when a listed name sits beside attribution language in its snippet, feed description, or publisher preview, or in the article body read during enrichment. Attribution means "said", "told", "according to", "spokesperson", or a closing quote mark directly before the name. A bare mention such as "Beth Roberts took over on Saturday" is not a quote, and neither is model-written summary text.

Collisions with common names are handled three ways. A last name alone counts only after the full name has appeared in the same text. A name tied to another organization ("Mayor Beth Roberts", "Beth Roberts, a nurse at UVM") is skipped. A person with `since` or `until` is matched only on stories published inside that window, and an undated story cannot match a dated role.

The result is published as `quotedSpokespeople` on Blue Cross VT items in `feed.json`, with the titles in a top-level `spokespeopleTitles` map for the reader. The article body is not kept after enrichment, so its result is stored as `bodyQuotedSpokespeople` in the article cache and the audit JSON, and the public feed omits it.

## Regulatory Calendar

`site/calendar.html` lists upcoming Vermont health care events for the next 60 days, and `site/calendar.ics` is the same list for a calendar app to subscribe to. `src/calendar.js` builds both, plus `site/calendar.json`, once per run of `npm run generate`. It reads five public sources through the same `fetchText` as the feeds.

| Source | What it gives |
| --- | --- |
| Green Mountain Care Board meeting page | Board and committee meetings for the year |
| Green Mountain Care Board hospital budget schedule | Hearing and deliberation days, with times |
| Green Mountain Care Board public comment page | Comment deadlines and forums, read from two sentence patterns |
| Vermont Legislature scheduled meetings (JSON) | Health, human services, insurance, and fiscal committees |
| State agency meeting calendar (ICS) | Blueprint, payment reform, and drug utilization meetings |

Events are `{ date, time?, title, body, source, url, kind }`. A source that fails or no longer looks like itself is recorded in `calendar.json`, and its events from the previous run stay until they fall out of the window. The state calendar's own Board entries are ignored because they disagree with the Board's page. The calendar runs from `npm run generate`. Its fallback depends on retaining the previous `calendar.json` between runs, so preserve that file alongside the audit archive.

## Storylines

The [storylines page](https://cerulean.news/storylines) follows ongoing subjects over time. Each section shows a weekly volume strip, the Blue Cross VT sentiment marks for the same weeks, and a dated list of the stories, newest first.

`data/storylines.json` defines what to follow: an `id`, a `name`, a one-line `description`, `match` phrases, and optionally `exclude` phrases and a `start` date. All terms are lowercase substrings checked against a story's title, summary, and snippet. The file is for tracking only. Notes that steer sentiment scoring stay in `data/coverage-context.json`, which the communications team owns. A missing or malformed file means no storylines and never stops a run.

`src/storylines.js` loads the file once. Each published item in `feed.json` gets a `storylines` array of ids when it belongs to one, and every run writes `site/storylines.json` with weekly counts, weekly sentiment counts, and the story list per storyline. Weeks start on Monday, UTC. Sentiment counts only scored brand press coverage, so a storyline about federal policy may show none.
