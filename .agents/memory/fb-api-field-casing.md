---
name: F&B API field casing
description: Raw-SQL F&B endpoints return database column names while screens expect camelCase; symptoms are silent empty screens.
---

The F&B endpoints built on raw SQL (tables, menu items, bill item rows) return snake_case or aliased names, while Drizzle-backed ones return camelCase. The bill endpoint returns lines beside the order, not inside it.

**Why:** several staff screens showed empty tables, empty menus or vanished bill lines with no error, and typecheck did not catch it because responses are `any`.

**How to apply:** when a F&B screen is unexpectedly empty, compare the live response field names with what the component reads before looking for data problems.
