# Reliable Webhook Processor

A fault-tolerant webhook ingestion and background processing system built with **TypeScript**, **NestJS**, **Next.js**, and **PostgreSQL**.

## Quick Start

### Option A: One-Command Docker Startup (Recommended)
```bash
docker compose up --build
```
* **API:** `http://localhost:3000` (`POST /webhooks`, `GET /webhooks`, `POST /webhooks/:eventId/retry`)
* **Operations Console (Next.js):** `http://localhost:3001`
* **Workers:** `worker-1` and `worker-2` run as separate containers polling concurrently.

### Option B: Local Node.js + Local PostgreSQL
1. Ensure PostgreSQL is running and `backend/.env` sets `DATABASE_URL` (e.g., `postgresql://postgres:password@localhost:5432/webhooks_db?schema=public`).
2. Run migrations and start the 4 services in separate terminals:
```bash
# Terminal 1 — API
cd backend && npx prisma migrate deploy && npm run start:dev

# Terminal 2 — Worker 1 (Windows CMD)
cd backend && set WORKER_ID=worker-1&& npm run start:worker

# Terminal 3 — Worker 2 (Windows CMD)
cd backend && set WORKER_ID=worker-2&& npm run start:worker

# Terminal 4 — Operations UI
cd frontend && npm run dev -- -p 3001
```

### Running Tests & Demo Scenarios
```bash
# Run integration & concurrency tests
cd backend && npx vitest run --config vitest.config.e2e.ts

# Trigger core scenarios (duplicate burst, temp failure, permanent failure, parallel slow)
node scripts/demo.ts core

# Trigger 500-event burst scenario
node scripts/demo.ts burst
```

---

## Architecture
1. **Ingestion (`POST /webhooks`):** Validates the incoming payload with `class-validator` and executes `INSERT INTO webhook_events ... ON CONFLICT (event_id) DO NOTHING`, immediately returning `202 Accepted` for both new and duplicate deliveries while preserving the first payload.
2. **PostgreSQL-Backed Queue (`FOR UPDATE SKIP LOCKED`):** Workers poll PostgreSQL directly using an atomic CTE that selects either ready `PENDING` events (`next_run_at <= NOW()`) or expired `PROCESSING` leases (`locked_until < NOW()`) with `FOR UPDATE SKIP LOCKED`, transitions the row to `PROCESSING`, increments `attempt_count`, and stamps a 15-second `locked_until` lease.
3. **Atomic Side-Effects:** Upon completion, a single PostgreSQL transaction inserts into `processed_orders` (`ON CONFLICT (event_id) DO NOTHING`), marks `webhook_events` as `COMPLETED`, and appends an `attempt_history` audit row.
4. **Retries & Manual Recovery:** Transient failures reschedule `next_run_at` with exponential backoff (`1s, 2s, 4s...`) until `max_attempts` is exhausted (`FAILED`). Manual retry (`POST /webhooks/:eventId/retry`) extends `max_attempts` without resetting `attempt_count`.

## Libraries Chosen & Why
* **NestJS + class-validator:** Enforces strict runtime validation on incoming webhook payloads and modular separation between HTTP ingestion and worker execution.
* **Prisma ORM + Raw SQL CTEs:** Provides type-safe schema migrations and queries while allowing raw `FOR UPDATE SKIP LOCKED` and `ON CONFLICT DO NOTHING` statements for lock-free concurrency.
* **Next.js (App Router) + Tailwind CSS:** Lightweight polling operations dashboard displaying event states, expandable attempt histories, active worker leases, and manual retry controls.
* **Vitest:** Fast TypeScript-native integration testing for concurrent HTTP bursts and simulated worker crashes.

## Correctness Guarantees
* **Strict Idempotency Under Concurrency:** Two database-level constraints (`PRIMARY KEY (event_id)` on `webhook_events` and `UNIQUE (event_id)` on `processed_orders`) ensure simultaneous duplicate deliveries or post-crash retries never create duplicate business rows.
* **Zero Dual-Claiming:** `FOR UPDATE SKIP LOCKED` guarantees two healthy workers never claim the same event simultaneously.
* **Crash Recovery:** Any worker killed mid-flight (`docker kill`) leaves its row with a finite `locked_until` timestamp; once expired, another worker reclaims and finishes it.

## Known Limitations
* **Lease Expiry During Long Jobs (`slow:N` > `LEASE_SECONDS`):** If a job runs longer than the 15-second `LEASE_SECONDS` window (e.g., `slow:30`), a second worker will reclaim the event while the first is still sleeping. The `UNIQUE (event_id)` constraint on `processed_orders` prevents duplicate order creation, though `attempt_history` will record both attempts.
* **Polling Latency & Database Load:** Workers poll PostgreSQL every 300ms. Under idle load this adds minor query overhead, and under extreme scale (`>10k events/sec`) polling contention would warrant moving to a dedicated broker or `LISTEN/NOTIFY`.
* **No In-Flight Fencing Token:** A slow worker whose lease expired can still commit its `attempt_history` entry after a second worker has already claimed the job (though `updateMany` guards against overwriting a `COMPLETED` status).

## Decisions & Trade-offs
* **PostgreSQL as Queue vs. Redis/BullMQ:** Chosen so event persistence, job locking, and writing to `processed_orders` share a single ACID database—eliminating dual-write inconsistencies between Redis and Postgres when a worker crashes right after writing the business record.
* **Preserving First Payload on Duplicate `eventId`:** Implemented via `ON CONFLICT (event_id) DO NOTHING` at the database layer rather than read-then-write in application code to eliminate TOCTOU race conditions.

## What I Would Do Next
1. **Heartbeat Lease Extension:** Have workers extend `locked_until` periodically while processing long-running tasks (`slow:N`) so healthy slow jobs are never prematurely reclaimed.
2. **Fencing Tokens (`lock_version`):** Increment a version column on every claim and include `WHERE lock_version = $expected` during completion so stale workers cannot mutate state after losing a lease.
3. **PostgreSQL `LISTEN/NOTIFY`:** Replace fixed-interval polling with event-driven notifications to reduce idle DB load and cut dispatch latency to sub-10ms.