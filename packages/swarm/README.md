# @zana-ai/swarm

Multi-daemon swarm coordination for
[Zana](https://github.com/grebmann1/zana) — router, events, spawner.

**Status:** FROZEN (ADR 0009). This package is dormant, kept for a future
call but not a default feature. Swarm tools are gated by
`ZANA_MASTER_MODE=true` AND `ZANA_SWARM_EXPERIMENTAL=1`. For ordinary
single-daemon orchestration, the in-process agent tools in
[`@zana-ai/core`](../core) are sufficient.

## Install

```bash
npm install @zana-ai/swarm
```

## Modules

| File | What |
|---|---|
| `swarm/router.ts` | Cross-daemon task routing |
| `swarm/events.ts` | Cross-daemon event channels |
| `swarm/spawner.ts` | Sub-daemon lifecycle (spawn, supervise, reap) |

## Public surface

```ts
import { swarmRouter, swarmEvents, swarmSpawner } from "@zana-ai/swarm";
```

## Master mode (experimental)

The companion `zana_swarm_*` MCP tools require BOTH
`ZANA_MASTER_MODE=true` AND `ZANA_SWARM_EXPERIMENTAL=1`. Set these only
on the master daemon — sub-daemons remain plain Zana daemons with no
swarm tool surface.

## See also

- [`@zana-ai/core`](../core) — base agent runtime each sub-daemon runs
- [`@zana-ai/mcp`](../mcp) — MCP surface that exposes swarm tools when
  master mode is on
