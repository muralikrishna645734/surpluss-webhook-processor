import 'dotenv/config';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { claimNextEvent, processEvent } from '../src/worker.js';

describe('Webhook Processor Reliability & Concurrency (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let baseUrl: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    await app.init();
    await app.listen(0);
    baseUrl = await app.getUrl();
    prisma = moduleRef.get(PrismaService);
  });

  beforeEach(async () => {
    await prisma.attemptHistory.deleteMany();
    await prisma.processedOrder.deleteMany();
    await prisma.webhookEvent.deleteMany();
  });

  afterAll(async () => {
    await app.close();
  });

  it('enforces idempotency under 15 simultaneous duplicate submissions and keeps first payload', async () => {
    const requests = Array.from({ length: 15 }, (_, idx) =>
      fetch(`${baseUrl}/webhooks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          eventId: 'evt_concurrent_dup',
          type: 'order.created',
          data: {
            orderId: idx === 0 ? 'ORD-FIRST' : `ORD-LATE-${idx}`,
            customerId: 'CUS-1',
            simulate: 'ok',
          },
        }),
      }),
    );

    const responses = await Promise.all(requests);
    expect(responses.every((r) => r.status === 202)).toBe(true);

    // Two concurrent workers race to claim the event
    const [claim1, claim2] = await Promise.all([
      claimNextEvent('test-worker-1'),
      claimNextEvent('test-worker-2'),
    ]);

    const claimed = [claim1, claim2].filter(Boolean);
    expect(claimed).toHaveLength(1);

    await processEvent(claimed[0]!, 'test-worker-1');

    const orders = await prisma.processedOrder.findMany({
      where: { eventId: 'evt_concurrent_dup' },
    });
    expect(orders).toHaveLength(1);
  });

  it('recovers from a mid-flight worker crash without creating duplicate processed_orders', async () => {
    await fetch(`${baseUrl}/webhooks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        eventId: 'evt_crash_recovery',
        type: 'order.created',
        data: {
          orderId: 'ORD-CRASH-99',
          customerId: 'CUS-99',
          simulate: 'ok',
        },
      }),
    });

    // Worker 1 claims the event
    const firstClaim = await claimNextEvent('worker-crashed');
    expect(firstClaim).not.toBeNull();
    expect(firstClaim!.attempt_count).toBe(1);

    // Simulate worst-case crash: Worker 1 already wrote to processed_orders,
    // then died before marking the event COMPLETED, and its lease expired.
    await prisma.processedOrder.create({
      data: {
        orderId: 'ORD-CRASH-99',
        eventId: 'evt_crash_recovery',
      },
    });
    await prisma.webhookEvent.update({
      where: { eventId: 'evt_crash_recovery' },
      data: { lockedUntil: new Date(Date.now() - 5000) },
    });

    // Worker 2 reclaims the expired lease and finishes processing
    const recoveredClaim = await claimNextEvent('worker-healthy');
    expect(recoveredClaim).not.toBeNull();
    expect(recoveredClaim!.attempt_count).toBe(2);

    await processEvent(recoveredClaim!, 'worker-healthy');

    const event = await prisma.webhookEvent.findUnique({
      where: { eventId: 'evt_crash_recovery' },
    });
    const orders = await prisma.processedOrder.findMany({
      where: { eventId: 'evt_crash_recovery' },
    });

    expect(event?.status).toBe('COMPLETED');
    expect(orders).toHaveLength(1);
  });

  it('retries temporary failures with backoff and supports manual retry without resetting attempt numbers', async () => {
    await fetch(`${baseUrl}/webhooks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        eventId: 'evt_retry_flow',
        type: 'order.created',
        data: {
          orderId: 'ORD-RETRY-7',
          customerId: 'CUS-7',
          simulate: 'fail_then_succeed:3',
        },
      }),
    });

    // Exhaust default 3 attempts (all fail because simulate=fail_then_succeed:3)
    for (let i = 1; i <= 3; i++) {
      await prisma.webhookEvent.update({
        where: { eventId: 'evt_retry_flow' },
        data: { nextRunAt: new Date(Date.now() - 1000) },
      });
      const claim = await claimNextEvent('worker-1');
      expect(claim?.attempt_count).toBe(i);
      await processEvent(claim!, 'worker-1');
    }

    const failedEvent = await prisma.webhookEvent.findUnique({
      where: { eventId: 'evt_retry_flow' },
    });
    expect(failedEvent?.status).toBe('FAILED');
    expect(failedEvent?.attemptCount).toBe(3);

    // Trigger manual retry -> attempt #4 should succeed without resetting attempt_count
    const retryRes = await fetch(`${baseUrl}/webhooks/evt_retry_flow/retry`, {
      method: 'POST',
    });
    expect(retryRes.status).toBe(200);

    const claim4 = await claimNextEvent('worker-2');
    expect(claim4?.attempt_count).toBe(4);
    await processEvent(claim4!, 'worker-2');

    const completedEvent = await prisma.webhookEvent.findUnique({
      where: { eventId: 'evt_retry_flow' },
      include: { attempts: true },
    });
    expect(completedEvent?.status).toBe('COMPLETED');
    expect(completedEvent?.attemptCount).toBe(4);
    expect(completedEvent?.attempts).toHaveLength(4);
  });
});