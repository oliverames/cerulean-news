import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readText, writeText } from "./fsx.js";

export const PAGE_SIZE = 25;
export const LIST_START = "<!-- prerender:start -->";
export const LIST_END = "<!-- prerender:end -->";
export const JSONLD_START = "<!-- prerender-jsonld:start -->";
export const JSONLD_END = "<!-- prerender-jsonld:end -->";

const PAGE_URL = "https://cerulean.news/";
const DATE_ZONE = "America/New_York";

const SENTIMENT_COLORS = new Map([
  ["positive", "var(--s-pos)"],
  ["neutral to positive", "var(--s-npos)"],
  ["neutral", "var(--s-neu)"],
  ["neutral to negative", "var(--s-nneg)"],
  ["negative", "var(--s-neg)"],
]);

const PREVIEW_PROMOTION_PATTERN =
  /^(?:get (?:our|your) (?:daily|weekly) dose\b|good morning, everyone\b)/i;

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeHttpUrl(value) {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:"
      ? String(value)
      : "";
  } catch {
    return "";
  }
}

function displayablePreviewText(value = "") {
  const previewText = String(value).trim();
  return PREVIEW_PROMOTION_PATTERN.test(previewText) ? "" : previewText;
}

function formatDate(iso) {
  if (!iso) {
    return "";
  }
  const date = new Date(iso);
  if (Number.isNaN(date.valueOf())) {
    return "";
  }
  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: DATE_ZONE,
  });
}

function isOwnedItem(item) {
  return (
    item.sourceType === "BlueCrossVT.org" ||
    /bluecrossvt\.org/i.test(item.link || item.url || "")
  );
}

function isSocialItem(item) {
  return (
    item.sourceType === "Social" ||
    /\bfacebook\b/i.test(`${item.sourceName || ""} ${item.link || ""}`)
  );
}

function orderedItems(items) {
  return [...items].sort((a, b) => {
    const aTime = a.pubDate ? new Date(a.pubDate).valueOf() : 0;
    const bTime = b.pubDate ? new Date(b.pubDate).valueOf() : 0;
    return bTime - aTime;
  });
}

function groupStories(items) {
  const entries = [];
  const byGroup = new Map();
  for (const item of items) {
    const group = item.storyGroupId && byGroup.get(item.storyGroupId);
    if (group) {
      group.related.push(item);
      continue;
    }
    const entry = { item, related: [] };
    if (item.storyGroupId) {
      byGroup.set(item.storyGroupId, entry);
    }
    entries.push(entry);
  }
  return entries;
}

export function selectFirstPage(items, pageSize = PAGE_SIZE) {
  const news = (Array.isArray(items) ? items : []).filter(
    (item) => item && !isOwnedItem(item) && !isSocialItem(item),
  );
  return groupStories(orderedItems(news)).slice(0, pageSize);
}

function renderRelated(related) {
  const links = related
    .map((item) => {
      const href = safeHttpUrl(item.link);
      const attrs = `${href ? ` href="${escapeHtml(href)}"` : ""} title="${escapeHtml(item.title)}"`;
      return `<a${attrs}>${escapeHtml(item.outlet || item.sourceName)}</a>`;
    })
    .join(" · ");
  return `<p class="related"><span class="reason-label">Also covered by: </span>${links}</p>`;
}

export function renderStoryItem({ item, related = [] }) {
  const parts = [];
  const meta = [formatDate(item.pubDate), item.sourceName, item.access]
    .filter(Boolean)
    .join(" · ");
  parts.push(`<div class="meta">${escapeHtml(meta)}</div>`);

  const href = safeHttpUrl(item.link);
  parts.push(
    `<h2 class="headline"><a${href ? ` href="${escapeHtml(href)}"` : ""}>${escapeHtml(item.title)}</a></h2>`,
  );

  const summary = item.summary || item.snippet;
  if (summary) {
    parts.push(`<p class="summary">${escapeHtml(summary)}</p>`);
  }

  const previewText = displayablePreviewText(item.previewText);
  if (item.access === "Paywall likely" && previewText) {
    parts.push(
      `<blockquote class="publisher-preview"><span class="publisher-preview-label">Publisher preview: </span>${escapeHtml(previewText)}</blockquote>`,
    );
  }

  if (item.reason) {
    parts.push(
      `<p class="reason"><span class="reason-label">Included because: </span>${escapeHtml(item.reason)}</p>`,
    );
  }

  if (related.length > 0) {
    parts.push(renderRelated(related));
  }

  if (item.sentiment && SENTIMENT_COLORS.has(item.sentiment)) {
    const hasScore = Number.isFinite(item.sentimentScore);
    const label = hasScore
      ? `Sentiment: ${item.sentimentScore} · ${item.sentiment}`
      : `Sentiment: ${item.sentiment}`;
    const title = hasScore
      ? ` title="0 is negative, 50 neutral, 100 positive toward Blue Cross VT"`
      : "";
    const reason = item.sentimentReason
      ? escapeHtml(` — ${item.sentimentReason}`)
      : "";
    parts.push(
      `<p class="sentiment"><span class="sentiment-swatch" style="background: ${SENTIMENT_COLORS.get(item.sentiment)};"></span><span class="sentiment-label"${title}>${escapeHtml(label)}</span>${reason}</p>`,
    );
  }

  return `<li>${parts.join("")}</li>`;
}

export function renderStoryList(entries) {
  return entries.map(renderStoryItem).join("\n");
}

function jsonForScript(value) {
  return JSON.stringify(value, null, 2)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function buildItemListJsonLd(entries) {
  const itemListElement = [];
  for (const { item } of entries) {
    const url = safeHttpUrl(item.link);
    if (!url) {
      continue;
    }
    itemListElement.push({
      "@type": "ListItem",
      position: itemListElement.length + 1,
      url,
      name: String(item.title ?? ""),
    });
  }
  return {
    "@context": "https://schema.org",
    "@type": "ItemList",
    "@id": `${PAGE_URL}#latest-stories`,
    name: "Latest stories",
    url: PAGE_URL,
    itemListOrder: "https://schema.org/ItemListOrderDescending",
    numberOfItems: itemListElement.length,
    itemListElement,
  };
}

function replaceBetween(html, startMarker, endMarker, content) {
  const start = html.indexOf(startMarker);
  if (start === -1) {
    return null;
  }
  const bodyStart = start + startMarker.length;
  const end = html.indexOf(endMarker, bodyStart);
  if (end === -1) {
    return null;
  }
  return html.slice(0, bodyStart) + content + html.slice(end);
}

export function injectPrerender(html, items) {
  const entries = selectFirstPage(items);
  const list = entries.length > 0 ? `\n${renderStoryList(entries)}\n` : "";
  const withList = replaceBetween(html, LIST_START, LIST_END, list);
  if (withList === null) {
    return null;
  }
  const jsonLd =
    entries.length > 0
      ? `\n<script type="application/ld+json">\n${jsonForScript(buildItemListJsonLd(entries))}\n</script>\n`
      : "";
  return (
    replaceBetween(withList, JSONLD_START, JSONLD_END, jsonLd) ?? withList
  );
}

export async function prerenderIndex(indexPath, items) {
  let html;
  try {
    html = await readText(indexPath);
  } catch {
    return { written: false, reason: "no page" };
  }
  const next = injectPrerender(html, items);
  if (next === null) {
    console.warn(`Prerender skipped: ${indexPath} has no prerender markers.`);
    return { written: false, reason: "no markers" };
  }
  if (next !== html) {
    await writeText(indexPath, next);
  }
  return { written: true, count: selectFirstPage(items).length };
}

async function main() {
  const [indexArg = "site/index.html", feedArg = "site/feed.json"] =
    process.argv.slice(2);
  const indexPath = path.resolve(process.cwd(), indexArg);
  const feed = JSON.parse(await readText(path.resolve(process.cwd(), feedArg)));
  const result = await prerenderIndex(indexPath, feed.items);
  if (!result.written) {
    throw new Error(`Prerender failed: ${result.reason}`);
  }
  console.log(`Prerendered ${result.count} stories into ${indexPath}`);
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
