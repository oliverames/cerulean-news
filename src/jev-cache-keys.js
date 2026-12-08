import { createHash } from "node:crypto";

const sha = (value) => createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex");
export const shortKey = (hex) => String(hex).slice(0, 12);

export function jevStoryKey({ alignmentVersion, version, sentimentVersion, request }) {
  const withoutReferences = JSON.stringify(request, (key, value) => (key === "reference_examples" ? undefined : value));
  return sha({ alignmentVersion, version, sentimentVersion, request: withoutReferences });
}

export function referenceSignature(trace) {
  if (!trace?.inclusion) return null;
  return {
    inclusion: trace.inclusion.map((row) => [row.id, row.include !== false]),
    sentiment: (trace.sentiment || []).map((row) => [row.id, row.sentiment || null]),
  };
}

export function jevCacheKey(storyKey, signature) {
  return sha({ story: storyKey, references: signature });
}

export const sentimentRequestHash = request => sha(JSON.stringify({
  state: request.state, model: request.model, questions: { sentiment: request.questions.sentiment },
}));

export function legacyJevCacheKey({ alignmentVersion, version, sentimentVersion, request }) {
  return sha({ alignmentVersion, version, sentimentVersion, request });
}

const MAX_STORY_KEYS = 20000;
export function normalizeJevStoryKeys(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((key) => typeof key === "string" && /^[a-f0-9]{12}$/.test(key)))].slice(0, MAX_STORY_KEYS);
}

export function classifyMiss(storyShort, { answered, seen, unclassified }) {
  if (unclassified) return "unclassified";
  if (answered.has(storyShort)) return "referenceChanged";
  if (seen.has(storyShort)) return "unanswered";
  return "storyChanged";
}

export function referenceLibraryHashes(liveExamples, frozenExamples) {
  const lines = (rows, text) => rows.map((row) => [row.id, row.include !== false, row.sentiment || "", ...(text ? [row.title, row.outlet, row.excerpt, row.context] : [])].join("|")).sort().join("\n");
  return {
    referenceCount: liveExamples.length,
    referenceIdHash: shortKey(sha(`${liveExamples.length}\n${lines(liveExamples, false)}`)),
    referenceLiveTextHash: shortKey(sha(`${liveExamples.length}\n${lines(liveExamples, true)}`)),
    referenceFrozenTextHash: shortKey(sha(`${frozenExamples.length}\n${lines(frozenExamples, true)}`)),
  };
}
