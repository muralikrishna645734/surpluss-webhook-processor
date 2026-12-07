'use client';

import React, { useCallback, useEffect, useState } from 'react';

const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3000';

interface AttemptHistory {
  id: string;
  attemptNumber: number;
  workerId: string;
  startedAt: string;
  finishedAt: string;
  result: 'SUCCESS' | 'FAILED';
  errorMessage: string | null;
}

interface WebhookEvent {
  eventId: string;
  type: string;
  payload: Record<string, unknown>;
  status: 'PENDING' | 'PROCESSING' | 'COMPLETED' | 'FAILED';
  attemptCount: number;
  maxAttempts: number;
  nextRunAt: string;
  lockedUntil: string | null;
  lockedBy: string | null;
  lastError: string | null;
  createdAt: string;
  attempts: AttemptHistory[];
  processedOrder: {
    orderId: string;
    eventId: string;
    processedAt: string;
  } | null;
}

interface ActiveWorker {
  eventId: string;
  lockedBy: string;
  lockedUntil: string;
  attemptCount: number;
}

interface ApiResponse {
  events: WebhookEvent[];
  summary: {
    totalEvents: number;
    processedOrdersCount: number;
    activeWorkers: ActiveWorker[];
  };
}

export default function OperationsDashboard() {
  const [data, setData] = useState<ApiResponse | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [loadingAction, setLoadingAction] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const notify = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 3500);
  };

  const fetchEvents = useCallback(async () => {
    try {
      const res = await fetch(`${API_URL}/webhooks?limit=150`, {
        cache: 'no-store',
      });
      if (res.ok) {
        const json: ApiResponse = await res.json();
        setData(json);
      }
    } catch {
      // Backend might be restarting; retry on next poll
    }
  }, []);

  useEffect(() => {
    fetchEvents();
    const timer = setInterval(fetchEvents, 1500);
    return () => clearInterval(timer);
  }, [fetchEvents]);

  const sendWebhook = async (
    eventId: string,
    simulate: string,
    orderId?: string,
  ) => {
    await fetch(`${API_URL}/webhooks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        eventId,
        type: 'order.created',
        data: {
          orderId: orderId || `ORD-${Math.floor(1000 + Math.random() * 9000)}`,
          customerId: 'CUS-42',
          simulate,
        },
      }),
    });
  };

  const runScenario = async (scenario: string) => {
    setLoadingAction(scenario);
    const suffix = Date.now().toString().slice(-5);
    try {
      if (scenario === 'ok') {
        const id = `evt_ok_${suffix}`;
        await sendWebhook(id, 'ok');
        notify(`Sent ${id} (ok)`);
      } else if (scenario === 'duplicate') {
        const id = `evt_dup_${suffix}`;
        const orderId = `ORD-DUP-${suffix}`;
        await Promise.all(
          Array.from({ length: 5 }, () => sendWebhook(id, 'ok', orderId)),
        );
        notify(`Fired 5 simultaneous requests for ${id}`);
      } else if (scenario === 'temp_fail') {
        const id = `evt_temp_${suffix}`;
        await sendWebhook(id, 'fail_then_succeed:2');
        notify(`Sent ${id} (fail_then_succeed:2)`);
      } else if (scenario === 'perm_fail') {
        const id = `evt_fail_${suffix}`;
        await sendWebhook(id, 'always_fail');
        notify(`Sent ${id} (always_fail)`);
      } else if (scenario === 'slow') {
        const id = `evt_slow_${suffix}`;
        await sendWebhook(id, 'slow:12');
        notify(`Sent ${id} (slow:12s)`);
      }
      await fetchEvents();
    } finally {
      setLoadingAction(null);
    }
  };

  const handleRetry = async (eventId: string) => {
    setLoadingAction(`retry-${eventId}`);
    try {
      const res = await fetch(`${API_URL}/webhooks/${eventId}/retry`, {
        method: 'POST',
      });
      if (res.ok) {
        notify(`Queued manual retry for ${eventId}`);
        await fetchEvents();
      }
    } finally {
      setLoadingAction(null);
    }
  };

  const handleSimulateCrash = async (eventId: string) => {
    setLoadingAction(`crash-${eventId}`);
    try {
      const res = await fetch(
        `${API_URL}/webhooks/${eventId}/simulate-crash`,
        { method: 'POST' },
      );
      if (res.ok) {
        notify(`Expired lease for ${eventId} — another worker will recover it`);
        await fetchEvents();
      }
    } finally {
      setLoadingAction(null);
    }
  };

  const statusBadge = (status: WebhookEvent['status']) => {
    const map: Record<WebhookEvent['status'], string> = {
      PENDING: 'bg-amber-100 text-amber-800 border-amber-300',
      PROCESSING: 'bg-blue-100 text-blue-800 border-blue-300',
      COMPLETED: 'bg-emerald-100 text-emerald-800 border-emerald-300',
      FAILED: 'bg-rose-100 text-rose-800 border-rose-300',
    };
    return (
      <span
        className={`px-2 py-0.5 text-xs font-semibold rounded border ${map[status]}`}
      >
        {status}
      </span>
    );
  };

  return (
    <main className="min-h-screen bg-slate-50 text-slate-900 p-6 max-w-7xl mx-auto">
      <header className="flex flex-wrap items-center justify-between gap-4 pb-6 border-b border-slate-200">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">
            Surpluss Webhook Operations Console
          </h1>
          <p className="text-sm text-slate-600">
            Idempotent ingestion, concurrent PostgreSQL SKIP LOCKED workers,
            and lease-based crash recovery
          </p>
        </div>
        <button
          onClick={fetchEvents}
          className="px-3 py-1.5 text-sm font-medium bg-white border border-slate-300 rounded hover:bg-slate-100"
        >
          Refresh Now
        </button>
      </header>

      {toast && (
        <div className="mt-4 p-3 rounded bg-slate-900 text-white text-sm font-medium">
          {toast}
        </div>
      )}

      {/* Summary Cards */}
      <section className="grid grid-cols-1 md:grid-cols-3 gap-4 mt-6">
        <div className="bg-white p-4 rounded-lg border border-slate-200">
          <div className="text-xs font-semibold uppercase text-slate-500">
            Ingested Webhook Events
          </div>
          <div className="text-3xl font-bold mt-1">
            {data?.summary.totalEvents ?? 0}
          </div>
        </div>
        <div className="bg-white p-4 rounded-lg border border-slate-200">
          <div className="text-xs font-semibold uppercase text-slate-500">
            Processed Orders (Unique Side-Effects)
          </div>
          <div className="text-3xl font-bold text-emerald-700 mt-1">
            {data?.summary.processedOrdersCount ?? 0}
          </div>
        </div>
        <div className="bg-white p-4 rounded-lg border border-slate-200">
          <div className="text-xs font-semibold uppercase text-slate-500">
            Active Worker Leases
          </div>
          <div className="mt-1 text-sm">
            {data?.summary.activeWorkers.length ? (
              data.summary.activeWorkers.map((w) => (
                <div
                  key={w.eventId}
                  className="font-mono text-xs text-blue-700 truncate"
                >
                  {w.lockedBy} → {w.eventId} (attempt #{w.attemptCount})
                </div>
              ))
            ) : (
              <span className="text-slate-400">Idle — polling queue</span>
            )}
          </div>
        </div>
      </section>

      {/* Quick Scenario Launcher */}
      <section className="bg-white p-4 rounded-lg border border-slate-200 mt-6">
        <h2 className="text-sm font-semibold text-slate-700 mb-3">
          Quick Test Scenarios
        </h2>
        <div className="flex flex-wrap gap-2">
          <button
            disabled={!!loadingAction}
            onClick={() => runScenario('ok')}
            className="px-3 py-1.5 text-xs font-medium bg-emerald-600 text-white rounded hover:bg-emerald-700 disabled:opacity-50"
          >
            + Send OK Event
          </button>
          <button
            disabled={!!loadingAction}
            onClick={() => runScenario('duplicate')}
            className="px-3 py-1.5 text-xs font-medium bg-indigo-600 text-white rounded hover:bg-indigo-700 disabled:opacity-50"
          >
            + Fire 5x Duplicate Burst
          </button>
          <button
            disabled={!!loadingAction}
            onClick={() => runScenario('temp_fail')}
            className="px-3 py-1.5 text-xs font-medium bg-amber-600 text-white rounded hover:bg-amber-700 disabled:opacity-50"
          >
            + Temporary Fail (2x then OK)
          </button>
          <button
            disabled={!!loadingAction}
            onClick={() => runScenario('perm_fail')}
            className="px-3 py-1.5 text-xs font-medium bg-rose-600 text-white rounded hover:bg-rose-700 disabled:opacity-50"
          >
            + Permanent Fail (always_fail)
          </button>
          <button
            disabled={!!loadingAction}
            onClick={() => runScenario('slow')}
            className="px-3 py-1.5 text-xs font-medium bg-sky-600 text-white rounded hover:bg-sky-700 disabled:opacity-50"
          >
            + Slow Event (12s)
          </button>
        </div>
      </section>

      {/* Events Table */}
      <section className="bg-white rounded-lg border border-slate-200 mt-6 overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-sm">
            <thead className="bg-slate-100 border-b border-slate-200 text-xs uppercase text-slate-600">
              <tr>
                <th className="p-3">Event ID</th>
                <th className="p-3">Type / Simulate</th>
                <th className="p-3">State</th>
                <th className="p-3">Attempts</th>
                <th className="p-3">Processed Order</th>
                <th className="p-3">Last Error</th>
                <th className="p-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {!data?.events.length ? (
                <tr>
                  <td colSpan={7} className="p-6 text-center text-slate-500">
                    No webhook events received yet. Use the scenario buttons
                    above or POST to /webhooks.
                  </td>
                </tr>
              ) : (
                data.events.map((ev) => {
                  const isExpanded = expandedId === ev.eventId;
                  return (
                    <React.Fragment key={ev.eventId}>
                      <tr className="hover:bg-slate-50">
                        <td className="p-3 font-mono text-xs font-semibold">
                          {ev.eventId}
                        </td>
                        <td className="p-3 text-xs">
                          <div>{ev.type}</div>
                          <div className="font-mono text-slate-500">
                            simulate: {String(ev.payload?.simulate ?? 'ok')}
                          </div>
                        </td>
                        <td className="p-3">{statusBadge(ev.status)}</td>
                        <td className="p-3 font-mono text-xs">
                          {ev.attemptCount} / {ev.maxAttempts}
                        </td>
                        <td className="p-3 font-mono text-xs">
                          {ev.processedOrder ? (
                            <span className="text-emerald-700">
                              {ev.processedOrder.orderId}
                            </span>
                          ) : (
                            <span className="text-slate-400">—</span>
                          )}
                        </td>
                        <td className="p-3 text-xs text-rose-600 max-w-xs truncate">
                          {ev.lastError || '—'}
                        </td>
                        <td className="p-3 text-right space-x-2">
                          <button
                            onClick={() =>
                              setExpandedId(isExpanded ? null : ev.eventId)
                            }
                            className="px-2 py-1 text-xs border border-slate-300 rounded hover:bg-slate-100"
                          >
                            {isExpanded
                              ? 'Hide History'
                              : `History (${ev.attempts.length})`}
                          </button>

                          {ev.status === 'PROCESSING' && (
                            <button
                              disabled={loadingAction === `crash-${ev.eventId}`}
                              onClick={() => handleSimulateCrash(ev.eventId)}
                              className="px-2 py-1 text-xs bg-orange-600 text-white rounded hover:bg-orange-700"
                            >
                              Expire Lease
                            </button>
                          )}

                          {ev.status === 'FAILED' && (
                            <button
                              disabled={loadingAction === `retry-${ev.eventId}`}
                              onClick={() => handleRetry(ev.eventId)}
                              className="px-2 py-1 text-xs bg-slate-900 text-white rounded hover:bg-slate-800"
                            >
                              Manual Retry
                            </button>
                          )}
                        </td>
                      </tr>

                      {isExpanded && (
                        <tr className="bg-slate-50">
                          <td colSpan={7} className="p-4">
                            <div className="text-xs font-semibold text-slate-700 mb-2">
                              Attempt History for {ev.eventId}
                            </div>
                            {ev.attempts.length === 0 ? (
                              <div className="text-xs text-slate-500">
                                No attempts recorded yet.
                              </div>
                            ) : (
                              <table className="w-full text-xs bg-white border border-slate-200 rounded">
                                <thead className="bg-slate-100 text-slate-600">
                                  <tr>
                                    <th className="p-2 text-left">Attempt #</th>
                                    <th className="p-2 text-left">Worker ID</th>
                                    <th className="p-2 text-left">Started</th>
                                    <th className="p-2 text-left">Finished</th>
                                    <th className="p-2 text-left">Result</th>
                                    <th className="p-2 text-left">Error</th>
                                  </tr>
                                </thead>
                                <tbody className="divide-y divide-slate-200">
                                  {ev.attempts.map((att) => (
                                    <tr key={att.id}>
                                      <td className="p-2 font-mono">
                                        #{att.attemptNumber}
                                      </td>
                                      <td className="p-2 font-mono">
                                        {att.workerId}
                                      </td>
                                      <td className="p-2">
                                        {new Date(
                                          att.startedAt,
                                        ).toLocaleTimeString()}
                                      </td>
                                      <td className="p-2">
                                        {new Date(
                                          att.finishedAt,
                                        ).toLocaleTimeString()}
                                      </td>
                                      <td className="p-2 font-semibold">
                                        {att.result}
                                      </td>
                                      <td className="p-2 text-rose-600">
                                        {att.errorMessage || '—'}
                                      </td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            )}
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>
    </main>
  );
}