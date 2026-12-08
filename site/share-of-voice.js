export const ENTITIES = [
  {
    key: "bcvt",
    label: "Blue Cross VT",
    matches: (item) => item.category === "Blue Cross VT",
  },
  {
    key: "mvp",
    label: "MVP Health Care",
    matches: (item) => termsOf(item).includes("MVP Health Care"),
  },
  {
    key: "uvm",
    label: "UVM Health",
    matches: (item) => termsOf(item).includes("UVM Health"),
  },
];

export const SHARE_OF_VOICE_START = "2026-01";

function termsOf(item) {
  return Array.isArray(item.matchedTerms) ? item.matchedTerms : [];
}

function hostOf(link) {
  try {
    return new URL(link).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

const OWNED_HOST = /(?:^|\.)bluecrossvt\.org$/i;
const ASSOCIATION_HOST = /(?:^|\.)bcbs\.com$/i;
const FACEBOOK_HOST = /(?:^|\.)facebook\.com$/i;
const SOCIAL_VIDEO_HOST =
  /(?:^|\.)(?:tiktok|youtube|instagram|threads|x|twitter|reddit)\.[a-z.]+$|^youtu\.be$/i;

export function isPressItem(item) {
  if (!item || item.relevant === false) {
    return false;
  }
  if (!/^\d{4}-\d{2}/.test(String(item.pubDate || ""))) {
    return false;
  }
  if (item.sourceType && item.sourceType !== "News") {
    return false;
  }
  const host = hostOf(item.link || item.url || "");
  if (
    OWNED_HOST.test(host) ||
    ASSOCIATION_HOST.test(host) ||
    FACEBOOK_HOST.test(host) ||
    SOCIAL_VIDEO_HOST.test(host)
  ) {
    return false;
  }
  return !/\bfacebook\b/i.test(item.sourceName || "");
}

export function entityKeysFor(item) {
  if (!isPressItem(item)) {
    return [];
  }
  return ENTITIES.filter((entity) => entity.matches(item)).map(
    (entity) => entity.key,
  );
}

export function monthKeyOf(iso) {
  return String(iso || "").slice(0, 7);
}

function nextMonthKey(key) {
  let [year, month] = key.split("-").map(Number);
  month += 1;
  if (month > 12) {
    month = 1;
    year += 1;
  }
  return `${year}-${String(month).padStart(2, "0")}`;
}

function emptyCounts() {
  return Object.fromEntries(ENTITIES.map((entity) => [entity.key, 0]));
}

function sharesOf(counts, total) {
  return Object.fromEntries(
    ENTITIES.map((entity) => [
      entity.key,
      total > 0 ? counts[entity.key] / total : null,
    ]),
  );
}

export function monthlyShareOfVoice(items, { start = SHARE_OF_VOICE_START } = {}) {
  const byMonth = new Map();
  for (const item of items) {
    const keys = entityKeysFor(item);
    if (keys.length === 0) {
      continue;
    }
    const month = monthKeyOf(item.pubDate);
    if (month < start) {
      continue;
    }
    if (!byMonth.has(month)) {
      byMonth.set(month, emptyCounts());
    }
    const counts = byMonth.get(month);
    for (const key of keys) {
      counts[key] += 1;
    }
  }

  const sorted = [...byMonth.keys()].sort();
  if (sorted.length === 0) {
    return [];
  }
  const months = [];
  for (
    let key = sorted[0];
    key <= sorted[sorted.length - 1];
    key = nextMonthKey(key)
  ) {
    const counts = byMonth.get(key) || emptyCounts();
    const total = ENTITIES.reduce((sum, entity) => sum + counts[entity.key], 0);
    months.push({
      key,
      counts,
      total,
      shares: sharesOf(counts, total),
    });
  }
  return months;
}

export function totalsOf(months) {
  const counts = emptyCounts();
  for (const month of months) {
    for (const entity of ENTITIES) {
      counts[entity.key] += month.counts[entity.key];
    }
  }
  const total = ENTITIES.reduce((sum, entity) => sum + counts[entity.key], 0);
  return { counts, total, shares: sharesOf(counts, total) };
}
