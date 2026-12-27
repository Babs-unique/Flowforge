# Worker layout

- `handlers/` defines the queue-independent handler contract, registry, and
  example handler.
- `execution/` owns atomic claims, attempts, result/error persistence, and
  per-attempt heartbeats.
- `runtime/` connects BullMQ jobs to the execution service and owns process
  identity plus graceful shutdown policy.
- `worker.module.ts` is the Nest composition root; `worker.main.ts` starts the
  independently runnable process and enables Nest shutdown hooks.

BullMQ is transport. PostgreSQL remains authoritative for task state, and a
handler is marked complete only after its result has been persisted.
