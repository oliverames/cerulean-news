import {
  canonicalizeMatchedTerms,
  findMentionTerms,
  INDEFINITE_RETENTION_LABELS,
  TOPIC_TERMS,
} from "./matching.js";

const LABEL_TERMS = TOPIC_TERMS.filter((term) =>
  INDEFINITE_RETENTION_LABELS.includes(term.label),
);

export function findBodyLabels(text) {
  return text ? findMentionTerms(text, LABEL_TERMS) : [];
}

export function reconcileBodyOnly(bodyLabels, supportedTerms = []) {
  const supported = new Set(canonicalizeMatchedTerms(supportedTerms));
  return canonicalizeMatchedTerms(bodyLabels || []).filter(
    (label) => !supported.has(label),
  );
}

export function bodyOnlyField(labels) {
  const list = Array.isArray(labels)
    ? labels.filter((label) => typeof label === "string" && label)
    : [];
  return list.length > 0 ? { bodyOnlyTerms: list } : {};
}

export function withoutBodyOnly(item) {
  const terms = Array.isArray(item?.matchedTerms) ? item.matchedTerms : [];
  const bodyOnly = Array.isArray(item?.bodyOnlyTerms) ? item.bodyOnlyTerms : [];
  if (bodyOnly.length === 0) {
    return terms;
  }
  const skip = new Set(bodyOnly);
  return terms.filter((term) => !skip.has(term));
}

export function mergeBodyOnly(primary, fallback) {
  const supported = [primary, fallback].flatMap((copy) =>
    canonicalizeMatchedTerms(withoutBodyOnly(copy)),
  );
  return reconcileBodyOnly(
    [...(primary?.bodyOnlyTerms || []), ...(fallback?.bodyOnlyTerms || [])],
    supported,
  );
}
