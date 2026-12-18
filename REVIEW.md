# Review instructions

Failure in this repo means publishing fabricated or ungrounded claims, bypassing `scripts/publication-guard.js`, leaking API keys, or breaking newsletter/report generation. Those are always Important.

- Every claim about behavior needs a file path and line number as evidence.
- If a bug is part of a pattern, name the pattern so every call site gets fixed.
- When touching generation or publishing scripts, check `scripts/publication-guard.js` and `scripts/publish-mode.sh` invariants.
- Skip lockfiles, generated output, and anything `npm test` already checks.
- Style and naming are a Nit. Report five of those at most.
