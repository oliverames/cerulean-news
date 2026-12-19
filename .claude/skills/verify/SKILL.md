---
name: verify
description: Run targeted local verification for cerulean-news changes. Use before committing, when asked to verify or check a change, or before handoff in cerulean-news (newsletter and report generators, publication guard).
---

# Verify cerulean-news

Run targeted checks for what changed before committing or handing off.

Before opening a PR, run `bash scripts/check.sh`: it is the pre-PR gate, runs every fast check, and is what the cloud Stop hook runs.

## Steps

1. Run the project checks:
   ```bash
   npm test
   ```
2. Run the changed generator/script in dry-run or non-publishing mode with representative input and inspect output.
3. Report the exact commands run, exit codes, and observed output.
