# Matching and crawl policy

Back to the [README](../README.md).

## How Matching Works

The matcher scans feed titles, descriptions, source text, and, when enabled, selected article pages. Brand terms scan both feed text and article body text. Topic terms scan feed text only, because full article bodies mention health care too often for that to be precise. The one exception is the `MVP Health Care` and `UVM Health` labels, which are also matched against any article body enrichment reads. A body-only match annotates a story that is already kept. It is added to `matchedTerms` after the keep decision and listed in `bodyOnlyTerms`, which the relevance gate, archive retention, Jev, and Gemini set aside, so it cannot keep, categorize, or file a story. The body is not kept, so `bodyOnlyTerms` is stored in the article cache and the audit JSON, like `bodyQuotedSpokespeople`. `src/body-labels.js` holds the logic.

Article scanning is selective. WCAX, VTDigger, Vermont Public, and the Times Argus use the `brandBody` mode, which fetches every new article unless its feed text already names us, because briefs and roundups can name Blue Cross VT only in the body. Vermont Business Magazine's feed already carries full article text, so its body mentions are matched without a page fetch. Items with a brand, topic, declared search fallback, or brand-required source signal can fetch article pages for body text and comments. The collector caches a negative result only after it fetched the article and found no match. Items that source policy does not fetch leave no blank cache record. Sources can also opt into `feedOnly`, `smart`, `brandBody`, or `always` article scan modes through source metadata.

For articles labeled `Paywall likely`, the collector also tries to publish a clearly labeled publisher preview from the normal unauthenticated page response. The preview is capped at two editorial paragraphs and 600 characters, excludes subscription and login prompts, and is cached separately from generated summaries. The collector does not use authenticated sessions, alternate user agents, AMP or cache copies, archive services, or embedded full-article metadata to bypass access controls.

The brand matcher includes common variants:

| Canonical area | Examples |
| --- | --- |
| BCBSVT shorthand | `BCBSVT`, `BCBS VT`, `BCBS of Vermont` |
| Blue Cross VT variants | `Blue Cross VT`, `BlueCrossVT`, `Blue Cross Vermont` |
| Full legal name | `Blue Cross and Blue Shield of Vermont`, `BlueCross & BlueShield of Vermont` |
| Related products and references | `Vermont Blue Advantage`, `Vermont Blues plan`, `Vermont's largest health insurer` |
| Community properties | `Girls on the Run`, `Mountain Days`, `Walk@Lunch` |

Topic matching covers Vermont health care agencies, hospitals, providers, coverage programs, rate review, Medicaid, Medicare, prior authorization, pharmacy, rural health, mental health, public health, medical costs, and related policy areas.

The Google News search feeds also carry the communications team's current Boolean set directly: Blue Cross and BCBS variants paired with VT/Vermont, Vermont healthcare/health care/hospitals, health insurers, health care affordability, UVM Health, and MVP Health Care.

The relevance gate then removes common false positives:

| False positive pattern | How it is handled |
| --- | --- |
| Crime, crash, and incident briefs | Hospital transport language is stripped before hospital matching |
| Obituaries | RSS categories, obituary URLs/titles, and narrow obituary prose are excluded before matching and archive merge |
| Broad national health lifestyle stories | Rejected unless they include payer, policy, coverage, or regional signals |
| Out-of-region outbreaks | Rejected unless they include policy, payer, or regional relevance |
| Infrastructure or grant stories | Rejected when health care is only an incidental phrase |
| Publisher placeholders, search pages, indexes, and provider directories | Rejected by narrow title and URL rules before summaries are published |
| Job listings and social discovery pages | Rejected because they are not press coverage |
| BlueCrossVT.org posts | Available as a section but hidden from the default All view |
| Social posts | Not collected by default; archived social items are pruned unless `ENABLE_SOCIAL_SOURCES=true` is set |

## Crawl Politeness

The current policy in `src/politeness.js` sets `noCrawl: true` for `bluecrossvt.org` and its subdomains. The fetcher refuses these URLs before opening a connection, including article links reached through search results. Historical archive entries can remain visible without refreshing their source pages.

The file retains host pacing and cache configuration, but those settings don't override `noCrawl`.

For permitted hosts, the collector spaces requests, honors cache freshness within configured caps, and retains response validators in the audit state. The global freshness cap defaults to one hour. Source cooldowns and bounded retries avoid repeatedly requesting a failing endpoint.

Paywall previews use ordinary unauthenticated publisher responses. The collector doesn't use authenticated sessions, alternate user agents, or archive copies to bypass access controls.
