import { cleanText } from "./utils.js";

const MAX_FROZEN_EXAMPLES = 5000;
const TEXT_LIMITS = { excerpt: 700, outlet: 160, title: 300 };
const ARCHIVE_TITLE_PROVENANCE = new Set(["human label review", "team feedback"]);

export function normalizeJevExampleState(value) {
  const state = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return state;
  for (const [id, entry] of Object.entries(value)) {
    if (Object.keys(state).length >= MAX_FROZEN_EXAMPLES) break;
    if (!/^[a-f0-9]{64}$/.test(id) || !entry || typeof entry !== "object") continue;
    const frozen = {};
    for (const [field, limit] of Object.entries(TEXT_LIMITS)) {
      const text = typeof entry[field] === "string" ? cleanText(entry[field]).slice(0, limit) : "";
      if (text) frozen[field] = text;
    }
    if (Object.keys(frozen).length) state[id] = frozen;
  }
  return state;
}

export function freezeReferenceText(examples, state = {}) {
  const result = { examples, added: 0, changed: 0, lost: 0 };
  const frozen = examples.map((example) => {
    if (!/^[a-f0-9]{64}$/.test(example?.id || "")) return example;
    const fields = ARCHIVE_TITLE_PROVENANCE.has(example.provenance) ? ["excerpt", "outlet", "title"] : ["excerpt", "outlet"];
    let entry = state[example.id], next = example, added = false, changed = false, lost = false;
    for (const field of fields) {
      const live = cleanText(example[field] || "").slice(0, TEXT_LIMITS[field]);
      const kept = entry?.[field] || "";
      if (kept) {
        if (!live) lost = true;
        else if (live !== kept) changed = true;
        if (kept !== example[field]) next = next === example ? { ...example, [field]: kept } : { ...next, [field]: kept };
      } else if (live && (entry || Object.keys(state).length < MAX_FROZEN_EXAMPLES)) {
        entry = state[example.id] = { ...entry, [field]: live };
        added = true;
      }
    }
    result.added += added ? 1 : 0;
    result.changed += changed ? 1 : 0;
    result.lost += lost ? 1 : 0;
    return next;
  });
  result.examples = frozen;
  return result;
}
