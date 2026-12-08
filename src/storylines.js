import { readFileSync } from "node:fs";
import path from "node:path";
import { writeText } from "./fsx.js";
import { itemOutletName } from "./relevance.js";
import { cleanText, parseDate } from "./utils.js";
import { SENTIMENT_VALUES, shouldScoreSentiment } from "./summaries.js";

const STORYLINES_PATH = process.env.STORYLINES_PATH || "data/storylines.json";

function lowerTerms(value) {
  return (Array.isArray(value) ? value : [])
    .map((term) => String(term || "").toLowerCase().trim())
    .filter(Boolean);
}

export function normalizeStorylines(doc) {
  const entries = Array.isArray(doc?.storylines) ? doc.storylines : [];
  const seen = new Set();
  const storylines = [];
  for (const entry of entries) {
    const id = String(entry?.id || "").toLowerCase().trim();
    const name = cleanText(entry?.name || "");
    const match = lowerTerms(entry?.match);
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id) || !name || match.length === 0 || seen.has(id)) {
      continue;
    }
    seen.add(id);
    const start = /^\d{4}-\d{2}-\d{2}$/.test(String(entry.start || ""))
      ? entry.start
      : "";
    storylines.push({
      id,
      name,
      description: cleanText(entry.description || ""),
      match,
      exclude: lowerTerms(entry.exclude),
      start,
    });
  }
  return storylines;
}

function loadStorylines() {
  try {
    const raw = readFileSync(path.resolve(process.cwd(), STORYLINES_PATH), "utf8");
    return normalizeStorylines(JSON.parse(raw));
  } catch {
    return [];
  }
}

let STORYLINES = loadStorylines();

export function getStorylines() {
  return STORYLINES;
}

export function setStorylines(doc) {
  STORYLINES = normalizeStorylines(doc);
  return STORYLINES;
}

function itemHaystack(item) {
  return [item?.title, item?.summary, item?.snippet, item?.description]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

function itemDateKey(item) {
  const date = parseDate(item?.pubDate);
  return date ? date.toISOString().slice(0, 10) : "";
}

export function storylinesForItem(item, storylines = STORYLINES) {
  const haystack = itemHaystack(item);
  if (!haystack) {
    return [];
  }
  const day = itemDateKey(item);
  return storylines
    .filter(
      (entry) =>
        entry.match.some((term) => haystack.includes(term)) &&
        !entry.exclude.some((term) => haystack.includes(term)) &&
        (!entry.start || (day && day >= entry.start)),
    )
    .map((entry) => entry.id);
}

export function weekStart(date) {
  const day = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
  return day.toISOString().slice(0, 10);
}

function nextWeek(key) {
  const day = new Date(`${key}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() + 7);
  return day.toISOString().slice(0, 10);
}

export function buildStorylinesSummary(items, now = new Date(), storylines = STORYLINES) {
  const visible = items.filter((item) => item.relevant !== false);
  const currentWeek = weekStart(now);
  return {
    generatedAt: now.toISOString(),
    storylines: storylines.map((entry) => {
      const byWeek = new Map();
      const stories = [];
      let undated = 0;
      let total = 0;
      for (const item of visible) {
        if (!storylinesForItem(item, [entry]).length) {
          continue;
        }
        total += 1;
        const date = parseDate(item.pubDate);
        const scored =
          shouldScoreSentiment(item) && SENTIMENT_VALUES.includes(item.sentiment);
        stories.push({
          title: cleanText(item.title || ""),
          url: item.link || item.url || "",
          date: date ? date.toISOString() : null,
          outlet: item.outlet || itemOutletName(item),
          sentiment: scored ? item.sentiment : undefined,
        });
        if (!date) {
          undated += 1;
          continue;
        }
        const key = weekStart(date);
        const bucket = byWeek.get(key) || { week: key, count: 0, scored: 0, sentiment: {} };
        bucket.count += 1;
        if (scored) {
          bucket.scored += 1;
          bucket.sentiment[item.sentiment] = (bucket.sentiment[item.sentiment] || 0) + 1;
        }
        byWeek.set(key, bucket);
      }
      stories.sort((a, b) => (b.date || "").localeCompare(a.date || ""));
      const weeks = [];
      const keys = [...byWeek.keys()].sort();
      if (keys.length > 0) {
        const last = keys.at(-1) > currentWeek ? keys.at(-1) : currentWeek;
        for (let key = keys[0]; key <= last; key = nextWeek(key)) {
          weeks.push(byWeek.get(key) || { week: key, count: 0, scored: 0, sentiment: {} });
        }
      }
      return {
        id: entry.id,
        name: entry.name,
        description: entry.description,
        total,
        undated,
        weeks,
        stories,
      };
    }),
  };
}

export function resolveStorylinesOutputPath(rssOutputPath) {
  if (process.env.STORYLINES_OUTPUT_PATH) {
    return path.resolve(process.cwd(), process.env.STORYLINES_OUTPUT_PATH);
  }
  return path.join(path.dirname(rssOutputPath), "storylines.json");
}

export async function writeStorylinesSummary(items, outputPath, now = new Date()) {
  const summary = buildStorylinesSummary(items, now);
  await writeText(outputPath, `${JSON.stringify(summary, null, 2)}\n`);
  return summary;
}
