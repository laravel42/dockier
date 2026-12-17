# Kiro feature specs (historical)

This directory contains **point-in-time design and task documents** for specific engineering efforts (deploy adapters, observability proxy, workspaces, etc.).

These files are **not** the product source of truth. They may reference:

- The former **Encore** runtime or **pub/sub** deploy events
- Paths or module names that have since moved to **`backend/src/services/*`**
- Schema locations before consolidation into **`migrations/`** (an older round of
  these documents, and this file, said `supabase/migrations/`; there is no
  `supabase/` directory any more)
- A spec whose tasks are all unchecked may still be delivered: the boxes were
  not ticked as the work landed. Check the code before treating one as a backlog

For accurate product and architecture documentation, use:

- [`README.md`](../../README.md)
- [`PRODUCT.md`](../../PRODUCT.md)
- [`DESCRIPTION.md`](../../DESCRIPTION.md)
- [`AGENTS.md`](../../AGENTS.md)
- [`docs/api/overview.mdx`](../../docs/api/overview.mdx) and the generated `docs/api/openapi.json`

When implementing from a spec here, verify behavior against the current Fastify codebase first.
