#!/usr/bin/env node
// Writes one audit file with its crawl caches inside, the form the repair scripts freeze and compare.
import { readAudit } from "../src/audit-state.js";
import { writeJsonAtomic } from "./sentiment-repair.js";

const [input, output] = process.argv.slice(2);
if (!input || !output) {
  console.error("usage: node scripts/join-audit.js site/feed-audit.json repair/frozen-feed-audit.json");
  process.exitCode = 1;
} else {
  await writeJsonAtomic(output, await readAudit(input));
}
