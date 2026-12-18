---
name: verify
description: Run targeted local verification for cerulean-news changes before committing.
---

# Verify cerulean-news

Run targeted checks for what changed before committing or handing off.

## Steps

1. Run the project checks:
   ```bash
   npm test
   ```
2. Run the changed generator/script in dry-run or non-publishing mode with representative input and inspect output.
3. Report the exact commands run, exit codes, and observed output.
