---
name: Legacy startup bootstrap stops early
description: The API's legacy schema bootstrap fails partway on old schema drift, silently skipping later statements and anything gated on it.
---

Do not place new schema changes or must-run schedulers inside the legacy startup bootstrap or behind its success flag.

**Why:** It fails on a missing column in an older table and the error is only logged. This silently stopped nightly backups for months and made every audit write fail.

**How to apply:** Run new idempotent schema steps and safety jobs independently, then verify the columns exist in the database instead of trusting a successful server start.
