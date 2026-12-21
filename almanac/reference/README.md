---
title: Reference
topics: [reference]
sources: []
---

# Reference

Reference pages document exact lookup material for the machinery of Proto-Familiar: commands, schemas, contracts, and operating rules that future work must follow or understand.

- [Engineering conventions](engineering-conventions) — the repo-wide operating rules (versioning, degradation, id schemes, MCP contracts, test discipline, accessibility requirements) that apply across every component.
- [Batch deletes](batch-deletes) — the two-call confirm-then-act shape shared by `schedule_delete_many`, `intention_drop_many`, and `memory_delete_many`, and the ward rules baked into their filters.
