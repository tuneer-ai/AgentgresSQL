---
name: rollback-procedure
description: How to roll a service back to its previous version safely. Use when a recent deploy is the likely cause of errors and the runbook says to roll back.
license: Apache-2.0
metadata:
  owner: platform-team
allowed-tools: rollback_deploy
---

# Rollback procedure

1. **Confirm the suspect deploy** with `recent_deploys`. Roll back only if the newest deploy is less than 2 hours old.
2. **Pick the target**: the version deployed just before the newest one.
3. **Roll back** with `rollback_deploy` (this tool becomes available once this skill is loaded). Give the service and the target version.
4. **Check** the error rate again with `error_rate` over 5 minutes.
5. **Tell the owning team** in their channel with `notify_team`: what you rolled back, from which version to which, and the error rate before and after.

See `references/rollback-checklist.md` for when not to roll back.
