export function normalizeKey(filePath) {
  return String(filePath).replace(/^\/+/, "").replace(/^\.\//, "");
}

export function createR2FileSystem(bucket) {
  return {
    async readText(filePath) {
      const object = await bucket.get(normalizeKey(filePath));
      if (!object) {
        const error = new Error(`R2 object not found: ${normalizeKey(filePath)}`);
        error.code = "ENOENT";
        throw error;
      }
      return object.text();
    },
    async writeText(filePath, contents) {
      const key = normalizeKey(filePath);
      await bucket.put(key, contents, {
        httpMetadata: { contentType: contentTypeFor(key) },
      });
    },
  };
}

export function contentTypeFor(key) {
  if (key.endsWith(".json")) {
    return "application/json; charset=utf-8";
  }
  if (key.endsWith(".rss") || key.endsWith(".xml")) {
    return "application/rss+xml; charset=utf-8";
  }
  return "text/plain; charset=utf-8";
}

async function cacheKey(url) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(url),
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function pooled(items, limit, worker) {
  const results = [];
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

const KV_TTL_FLOOR_SECONDS = 60;
const KV_TTL_GRACE_SECONDS = 30 * 24 * 60 * 60;

function expirationTtlFor(entry, nowMs) {
  const expiresAt = Date.parse(entry?.expiresAt ?? "");
  const remainingSeconds = Number.isFinite(expiresAt)
    ? Math.floor((expiresAt - nowMs) / 1000)
    : 0;
  return Math.max(
    KV_TTL_FLOOR_SECONDS,
    remainingSeconds + KV_TTL_GRACE_SECONDS,
  );
}

export function createArticleCacheStore(kv, { concurrency = 12 } = {}) {
  const stats = { reads: 0, hits: 0, writes: 0, deletes: 0 };

  return {
    stats,

    async prefetch(urls) {
      const wanted = [...new Set(urls.filter(Boolean))];
      const loaded = {};
      await pooled(wanted, concurrency, async (url) => {
        stats.reads += 1;
        const entry = await kv.get(await cacheKey(url), { type: "json" });
        if (entry) {
          stats.hits += 1;
          loaded[url] = entry;
        }
      });
      return loaded;
    },

    async persist(cache, loadedRefs) {
      const nowMs = Date.now();
      const previous = loadedRefs ?? new Map();
      const changed = [];
      for (const [url, entry] of Object.entries(cache)) {
        if (previous.get(url) !== entry) {
          changed.push([url, entry]);
        }
      }
      const removed = [...previous.keys()].filter((url) => !(url in cache));

      await pooled(changed, concurrency, async ([url, entry]) => {
        stats.writes += 1;
        await kv.put(await cacheKey(url), JSON.stringify(entry), {
          expirationTtl: expirationTtlFor(entry, nowMs),
        });
      });
      await pooled(removed, concurrency, async (url) => {
        stats.deletes += 1;
        await kv.delete(await cacheKey(url));
      });
    },
  };
}
