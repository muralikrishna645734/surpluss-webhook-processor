import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import * as os from 'os';

const prisma = new PrismaClient();

const WORKER_ID =
  process.env.WORKER_ID || `worker-${os.hostname()}-${process.pid}`;
const LEASE_SECONDS = Number(process.env.LEASE_SECONDS || 15);
const POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS || 500);
const BASE_BACKOFF_MS = Number(process.env.BASE_BACKOFF_MS || 1000);

export interface ClaimedEvent {
  event_id: string;
  type: string;
  payload: Record<string, any>;
  attempt_count: number;
  max_attempts: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Atomically claims one eligible event using PostgreSQL FOR UPDATE SKIP LOCKED.
 * Picks up either:
 *  1) PENDING events whose backoff timer (next_run_at) has arrived, OR
 *  2) PROCESSING events whose worker lease (locked_until) expired (crash recovery).
 */
export async function claimNextEvent(
  workerId = WORKER_ID,
): Promise<ClaimedEvent | null> {
  const rows = await prisma.$queryRaw<ClaimedEvent[]>`
    WITH next_event AS (
      SELECT event_id
      FROM webhook_events
      WHERE (status = 'PENDING'::"EventStatus" AND next_run_at <= NOW())
         OR (status = 'PROCESSING'::"EventStatus" AND locked_until < NOW())
      ORDER BY next_run_at ASC, created_at ASC
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    )
    UPDATE webhook_events AS w
    SET
      status = 'PROCESSING'::"EventStatus",
      attempt_count = w.attempt_count + 1,
      locked_by = ${workerId},
      locked_until = NOW() + (${LEASE_SECONDS} * INTERVAL '1 second'),
      updated_at = NOW()
    FROM next_event
    WHERE w.event_id = next_event.event_id
    RETURNING
      w.event_id,
      w.type,
      w.payload,
      w.attempt_count,
      w.max_attempts
  `;

  return rows.length > 0 ? rows[0] : null;
}

/**
 * Evaluates data.simulate contract:
 *  - ok (or omitted)
 *  - fail_then_succeed:N
 *  - always_fail
 *  - slow:N
 */
async function executeBusinessSimulation(
  payload: Record<string, any>,
  attemptNumber: number,
): Promise<void> {
  const simulate = String(payload?.simulate || 'ok').trim();

  if (simulate === 'ok') {
    return;
  }

  if (simulate === 'always_fail') {
    throw new Error(`Simulated permanent failure (attempt #${attemptNumber})`);
  }

  if (simulate.startsWith('fail_then_succeed:')) {
    const failCount = Number(simulate.split(':')[1]);
    if (!Number.isNaN(failCount) && attemptNumber <= failCount) {
      throw new Error(
        `Simulated transient failure (${attemptNumber}/${failCount})`,
      );
    }
    return;
  }

  if (simulate.startsWith('slow:')) {
    const seconds = Number(simulate.split(':')[1]);
    if (!Number.isNaN(seconds) && seconds > 0) {
      await sleep(seconds * 1000);
    }
    return;
  }
}

export async function processEvent(
  event: ClaimedEvent,
  workerId = WORKER_ID,
): Promise<void> {
  const startedAt = new Date();
  const attemptNumber = event.attempt_count;
  const orderId = String(event.payload?.orderId || `ORD-${event.event_id}`);

  console.log(
    `[${workerId}] Claimed ${event.event_id} (attempt #${attemptNumber}/${event.max_attempts}, simulate=${event.payload?.simulate ?? 'ok'})`,
  );

  try {
    await executeBusinessSimulation(event.payload, attemptNumber);

    const finishedAt = new Date();

    // Atomic completion transaction:
    // 1. Insert business record into processed_orders (idempotent on event_id)
    // 2. Mark webhook_events COMPLETED (only if not already COMPLETED)
    // 3. Record attempt_history row
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`
        INSERT INTO processed_orders (order_id, event_id, processed_at)
        VALUES (${orderId}, ${event.event_id}, ${finishedAt})
        ON CONFLICT (event_id) DO NOTHING
      `;

      await tx.webhookEvent.updateMany({
        where: {
          eventId: event.event_id,
          status: { not: 'COMPLETED' },
        },
        data: {
          status: 'COMPLETED',
          lockedUntil: null,
          lockedBy: null,
          lastError: null,
        },
      });

      await tx.attemptHistory.create({
        data: {
          eventId: event.event_id,
          attemptNumber,
          workerId,
          startedAt,
          finishedAt,
          result: 'SUCCESS',
        },
      });
    });

    console.log(
      `[${workerId}] Completed ${event.event_id} -> order ${orderId}`,
    );
  } catch (err: any) {
    const finishedAt = new Date();
    const errorMessage = err?.message || 'Unknown worker error';
    const exhausted = attemptNumber >= event.max_attempts;

    // Exponential backoff: 1s, 2s, 4s...
    const backoffMs =
      BASE_BACKOFF_MS * Math.pow(2, Math.max(0, attemptNumber - 1));
    const nextRunAt = new Date(Date.now() + backoffMs);

    await prisma.$transaction(async (tx) => {
      // Do not regress an event if another concurrent worker already completed it
      await tx.webhookEvent.updateMany({
        where: {
          eventId: event.event_id,
          status: { not: 'COMPLETED' },
        },
        data: {
          status: exhausted ? 'FAILED' : 'PENDING',
          nextRunAt: exhausted ? undefined : nextRunAt,
          lockedUntil: null,
          lockedBy: null,
          lastError: errorMessage,
        },
      });

      await tx.attemptHistory.create({
        data: {
          eventId: event.event_id,
          attemptNumber,
          workerId,
          startedAt,
          finishedAt,
          result: 'FAILED',
          errorMessage,
        },
      });
    });

    console.warn(
      `[${workerId}] Failed ${event.event_id} (attempt #${attemptNumber}): ${errorMessage} -> ${
        exhausted ? 'PERMANENTLY FAILED' : `retrying in ${backoffMs}ms`
      }`,
    );
  }
}

async function runWorkerLoop() {
  await prisma.$connect();
  console.log(
    `[${WORKER_ID}] Started polling (lease=${LEASE_SECONDS}s, poll=${POLL_INTERVAL_MS}ms)`,
  );

  let isShuttingDown = false;
  const shutdown = async () => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(`[${WORKER_ID}] Shutting down gracefully...`);
    await prisma.$disconnect();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  while (!isShuttingDown) {
    try {
      const event = await claimNextEvent();
      if (event) {
        await processEvent(event);
      } else {
        await sleep(POLL_INTERVAL_MS);
      }
    } catch (loopErr) {
      console.error(`[${WORKER_ID}] Loop error:`, loopErr);
      await sleep(POLL_INTERVAL_MS);
    }
  }
}

const isDirectRun =
  process.argv[1] &&
  (process.argv[1].endsWith('worker.js') ||
    process.argv[1].endsWith('worker.ts'));

if (isDirectRun) {
  runWorkerLoop();
}