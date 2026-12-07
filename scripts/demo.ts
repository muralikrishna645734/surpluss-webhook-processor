const API_URL = process.env.API_URL || 'http://localhost:3000';

async function postWebhook(
  eventId: string,
  simulate: string,
  orderId?: string,
): Promise<number> {
  const res = await fetch(`${API_URL}/webhooks`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      eventId,
      type: 'order.created',
      data: {
        orderId: orderId || `ORD-${eventId}`,
        customerId: 'CUS-42',
        simulate,
      },
    }),
  });
  return res.status;
}

async function run(): Promise<void> {
  const mode = process.argv[2] || 'core';
  const tag = Date.now().toString().slice(-5);

  try {
    if (mode === 'core') {
      console.log('1. Firing 10 simultaneous duplicate events...');
      const dupStatuses = await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          postWebhook(
            `evt_dup_${tag}`,
            'ok',
            i === 0 ? `ORD-FIRST-${tag}` : `ORD-IGNORED-${i}`,
          ),
        ),
      );
      console.log('   Statuses:', dupStatuses);

      console.log('2. Firing temporary failure event (fail_then_succeed:2)...');
      console.log(
        '   Status:',
        await postWebhook(`evt_temp_${tag}`, 'fail_then_succeed:2'),
      );

      console.log('3. Firing permanent failure event (always_fail)...');
      console.log(
        '   Status:',
        await postWebhook(`evt_perm_${tag}`, 'always_fail'),
      );

      console.log(
        '4. Firing 4 parallel slow events (slow:8) to demonstrate concurrent workers...',
      );
      const slowStatuses = await Promise.all([
        postWebhook(`evt_slow_1_${tag}`, 'slow:8'),
        postWebhook(`evt_slow_2_${tag}`, 'slow:8'),
        postWebhook(`evt_slow_3_${tag}`, 'slow:8'),
        postWebhook(`evt_slow_4_${tag}`, 'slow:8'),
      ]);
      console.log('   Statuses:', slowStatuses);

      console.log(
        '\nCore scenarios dispatched! Watch worker logs or open http://localhost:3001',
      );
    } else if (mode === 'burst') {
      console.log('Firing 500 concurrent events (burst stretch scenario)...');
      const start = Date.now();
      const statuses = await Promise.all(
        Array.from({ length: 500 }, (_, i) =>
          postWebhook(
            `evt_burst_${tag}_${i}`,
            i % 20 === 0 ? 'fail_then_succeed:1' : 'ok',
          ),
        ),
      );
      const accepted = statuses.filter((s) => s === 202).length;
      console.log(
        `Dispatched 500 events in ${Date.now() - start}ms (${accepted}/500 returned 202 Accepted)`,
      );
    }
  } catch (err: any) {
    console.error(
      `\nFailed to connect to ${API_URL}. Make sure the NestJS API is running first!`,
    );
    console.error('Details:', err?.cause?.code || err?.message || err);
    process.exit(1);
  }
}

export {};
run();