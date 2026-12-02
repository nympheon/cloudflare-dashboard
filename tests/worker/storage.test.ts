// Fixture identities, billing dates and quantities are synthetic.
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { refreshDashboard } from '../../worker/refresh';
import { demoSnapshot } from '../../src/demo';
import { encryptToken } from '../../worker/settings/crypto';
import { reset } from 'cloudflare:test';
import sql from '../../migrations/0001_dashboard.sql?raw';
import leaseSql from '../../migrations/0002_refresh_lease.sql?raw';
import { Repository } from '../../worker/storage/repository';
import { saveCredential, deleteCredential, publicSettings } from '../../worker/settings/service';
import worker from '../../worker/index';
import { CloudflareReadClient } from '../../worker/cloudflare/client';
const fixtureAccount = 'a'.repeat(32),
  fixtureToken = 'fixture_token_without_any_real_access';
const transport: typeof fetch = async (input) =>
  Response.json({
    success: true,
    result: String(input).includes('/verify')
      ? { status: 'active' }
      : [{ id: fixtureAccount, name: 'Test Account' }],
  });
beforeEach(async () => {
  await reset();
  for (const statement of (sql + leaseSql).split(';').filter((s) => s.trim()))
    await env.DB.prepare(statement).run();
});
describe('encrypted settings and revision gates in D1', () => {
  beforeEach(() => {
    vi.setSystemTime(new Date('2026-10-23T12:00:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  it.each([
    ['Workers Standard', false],
    ['Workers Standard Requests (first 10M are included)', false],
    ['Workers Future Meter', false],
    ['Workers Standard', true],
  ] as const)(
    'merges reported Workers charge %s (empty analytics: %s)',
    async (serviceName, emptyAnalytics) => {
      const repo = new Repository(env.DB);
      await saveCredential(repo, 'user', fixtureToken, env.TOKEN_ENCRYPTION_KEY, transport);
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = String(input);
        if (path.includes('/graphql')) {
          const query = JSON.parse(String(init?.body)).query as string;
          const name = query.match(/(\w+)\(limit:/)?.[1] ?? '';
          return Response.json({
            data: {
              viewer: {
                accounts: [
                  {
                    [name]:
                      name === 'workersInvocationsAdaptive' && !emptyAnalytics
                        ? [{ sum: { requests: '12500000', cpuTimeUs: '0' } }]
                        : [],
                  },
                ],
              },
            },
            errors: null,
          });
        }
        const result = path.includes('/subscriptions')
          ? [
              {
                id: 'monthly',
                rate_plan: { id: 'workers_paid', public_name: 'Workers Paid' },
                price: 5,
                currency: 'USD',
                frequency: 'monthly',
                state: 'Paid',
                current_period_start: '2026-10-15T00:00:00Z',
                current_period_end: '2026-11-15T00:00:00Z',
              },
            ]
          : path.includes('/billable-usage')
            ? [
                {
                  ServiceName: serviceName,
                  ServiceFamilyName: 'Workers',
                  BillingPeriodStart: '2026-10-15T00:00:00Z',
                  ChargePeriodEnd: '2026-10-23T00:00:00Z',
                  ConsumedQuantity: '12500000',
                  ConsumedUnit: 'Count',
                  BilledCost: '0.75',
                  BillingCurrency: 'USD',
                },
              ]
            : [];
        return Response.json({ success: true, result, result_info: { total_pages: 1 } });
      });
      try {
        const next = await refreshDashboard('manual', env);
        expect(next.costs.reported).toBe('0.75');
        expect(next.costs.estimated).toBe('0');
        if (serviceName !== 'Workers Future Meter')
          expect(next.metrics.worker_standard_request.current.usage).toBe('12500000');
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );
  it('merges Artifacts and Observability bills across the December pricing change', async () => {
    vi.setSystemTime(new Date('2026-11-30T12:00:00Z'));
    const repo = new Repository(env.DB);
    await saveCredential(repo, 'user', fixtureToken, env.TOKEN_ENCRYPTION_KEY, transport);
    const cycleStart = '2026-11-20T00:00:00Z';
    const cycleEnd = '2026-12-20T00:00:00Z';
    const cutover = '2026-12-01T00:00:00Z';
    const today = '2026-12-02T00:00:00Z';
    let liveLogRequests = 0;
    const charges = [
      [
        'Artifacts Operations — 10,000 included',
        'Artifacts',
        'Count',
        '12000',
        '0.3',
        cutover,
        today,
      ],
      ['Observability Ingestion', 'Observability', 'Gigabytes', '51', '0.25', cutover, today],
      ['Observability Storage', 'Observability', 'GB-months', '14', '0.4', cutover, today],
      ['Workers Observability Events', 'Workers', 'Count', '21000000', '0.6', cycleStart, cutover],
    ].map(
      ([
        ServiceName,
        ServiceFamilyName,
        ConsumedUnit,
        ConsumedQuantity,
        BilledCost,
        ChargePeriodStart,
        ChargePeriodEnd,
      ]) => ({
        BillingPeriodStart: cycleStart,
        BillingCurrency: 'USD',
        ServiceName,
        ServiceFamilyName,
        ConsumedUnit,
        ConsumedQuantity,
        BilledCost,
        ChargePeriodStart,
        ChargePeriodEnd,
      }),
    );
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path.includes('/graphql')) {
        const query = JSON.parse(String(init?.body)).query as string;
        const name = query.match(/(\w+)\(limit:/)?.[1] ?? '';
        const records =
          name === 'workersInvocationsAdaptive'
            ? [{ sum: { requests: '12500000', cpuTimeUs: '0' } }]
            : [];
        return Response.json({ data: { viewer: { accounts: [{ [name]: records }] } } });
      }
      let result: unknown = [];
      const nextCycle = Date.now() >= Date.parse(cycleEnd);
      if (path.includes('/subscriptions'))
        result = [
          {
            id: 'monthly',
            rate_plan: { id: 'workers_paid', public_name: 'Workers Paid' },
            price: 5,
            currency: 'USD',
            frequency: 'monthly',
            state: 'Paid',
            current_period_start: nextCycle ? cycleEnd : cycleStart,
            current_period_end: nextCycle ? '2027-01-20T00:00:00Z' : cycleEnd,
          },
        ];
      if (path.includes('/billable-usage') && !nextCycle && Date.now() >= Date.parse(today))
        result = charges;
      if (path.includes('/workers/observability/usage')) {
        liveLogRequests++;
        result = { events: Date.now() < Date.parse(cutover) ? '21000000' : '40000000' };
      }
      return Response.json({ success: true, result, result_info: { total_pages: 1 } });
    });
    try {
      const before = await refreshDashboard('manual', env);
      expect(before.metrics.worker_observability_events.current).toMatchObject({
        usage: '21000000',
        status: 'ok',
      });
      expect(liveLogRequests).toBe(1);
      vi.setSystemTime(new Date('2026-12-02T12:00:00Z'));
      const next = await refreshDashboard('manual', env);
      expect(next.metrics.artifacts_operations).toMatchObject({
        definition: { productId: 'artifacts', included: '10000' },
        current: { usage: '12000', reportedCost: '0.3' },
      });
      expect(next.metrics.observability_ingestion).toMatchObject({
        definition: { productId: 'observability' },
        current: { usage: '51', reportedCost: '0.25' },
      });
      expect(next.metrics.observability_storage).toMatchObject({
        definition: { productId: 'observability' },
        current: { usage: '14', reportedCost: '0.4' },
      });
      expect(next.metrics.worker_observability_events.current).toMatchObject({
        usage: '21000000',
        reportedCost: '0.6',
      });
      expect(liveLogRequests).toBe(1);
      expect(next.metrics.worker_observability_events.definition.included).toBeUndefined();
      expect(next.metrics.worker_observability_events.definition.pricing).toBeUndefined();
      expect(next.costs).toMatchObject({ reported: '1.55', estimated: '0.75' });
      expect(next.warnings.some((item) => item.includes('部分账单项目尚未匹配'))).toBe(false);
      vi.setSystemTime(new Date('2026-12-21T12:00:00Z'));
      const following = await refreshDashboard('manual', env);
      expect(following.metrics.worker_observability_events.capability.visibility).toBe('excluded');
      expect(liveLogRequests).toBe(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('keeps bill-only readings on a failed refresh until a successful empty response or a new cycle', async () => {
    const firstRead = '2026-12-02T12:00:00.000Z';
    vi.setSystemTime(new Date(firstRead));
    const repo = new Repository(env.DB);
    await saveCredential(repo, 'user', fixtureToken, env.TOKEN_ENCRYPTION_KEY, transport);
    const cycleStart = '2026-12-01T00:00:00Z';
    const subscription = {
      rate_plan: { id: 'workers_paid' },
      current_period_start: cycleStart,
      current_period_end: '2027-01-01T00:00:00Z',
    };
    const charges = [
      ['Observability Ingestion', 'Observability', 'GB', '55', '1.25'],
      ['Observability Storage', 'Observability', 'GB-months', '12', '0.20'],
      ['Artifacts Operations', 'Artifacts', 'Count', '11000', '0.15'],
      ['Future Meter', 'Unknown', '', '1', '0.05'],
    ].map(([ServiceName, ServiceFamilyName, ConsumedUnit, ConsumedQuantity, BilledCost]) => ({
      ServiceName,
      ServiceFamilyName,
      ConsumedUnit,
      ConsumedQuantity,
      BilledCost,
      BillingCurrency: 'USD',
      BillingPeriodStart: cycleStart,
      ChargePeriodEnd: firstRead,
    }));
    let billingResponse: 'rows' | 'failure' | 'empty' = 'rows';
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path.includes('/graphql'))
        return Response.json({
          data: { viewer: { accounts: [{ artifactsEventsAdaptiveGroups: [] }] } },
        });
      if (path.includes('/subscriptions')) return Response.json({ result: [subscription] });
      if (path.includes('/billable-usage')) {
        if (billingResponse === 'failure') return new Response(null, { status: 503 });
        return Response.json({ result: billingResponse === 'rows' ? charges : [] });
      }
      return Response.json({ result: [] });
    });
    const ids = ['observability_ingestion', 'observability_storage', 'artifacts_operations'];
    try {
      const first = await refreshDashboard('manual', env);
      expect(first.costs.reported).toBe('1.65');
      expect(first.metrics.billing_future_meter).toMatchObject({
        definition: { unit: '待核实' },
        current: { usage: '1' },
      });
      vi.setSystemTime(new Date('2026-12-02T13:00:00Z'));
      billingResponse = 'failure';
      const failed = await refreshDashboard('manual', env);
      for (const id of ids) {
        expect(failed.metrics[id].current).toMatchObject({ status: 'error', usage: null });
        expect(failed.metrics[id].capability.visibility).toBe('visible');
        expect(failed.metrics[id].lastSuccess).toEqual(first.metrics[id].current);
      }
      expect(failed.metrics.billing_future_meter).toBeUndefined();
      expect(failed.costs.reported).toBe('0');
      billingResponse = 'empty';
      const empty = await refreshDashboard('manual', env);
      for (const id of ids) {
        expect(empty.metrics[id].current).toMatchObject({ status: 'partial', usage: null });
        expect(empty.metrics[id].lastSuccess).toBeNull();
        expect(empty.metrics[id].capability.visibility).toBe('excluded');
      }
      billingResponse = 'rows';
      await refreshDashboard('manual', env);
      vi.setSystemTime(new Date('2027-01-02T00:00:00Z'));
      const unavailable = await refreshDashboard('manual', env);
      for (const id of ids) {
        expect(unavailable.metrics[id].current.period.start).toBeNull();
        expect(unavailable.metrics[id].lastSuccess).toBeNull();
        expect(unavailable.metrics[id].capability.visibility).toBe('excluded');
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('saves two tokens independently and never returns plaintext', async () => {
    const repo = new Repository(env.DB);
    await saveCredential(repo, 'account', fixtureToken, env.TOKEN_ENCRYPTION_KEY, transport);
    const s = await saveCredential(
      repo,
      'user',
      fixtureToken + '2',
      env.TOKEN_ENCRYPTION_KEY,
      transport,
    );
    expect(Object.keys(s.credentials)).toEqual(['account', 'user']);
    expect(JSON.stringify(s)).not.toContain(fixtureToken);
    const row = await env.DB.prepare('SELECT data FROM dashboard_settings WHERE id=1').first<{
      data: string;
    }>();
    expect(row!.data).not.toContain(fixtureToken);
    await deleteCredential(repo, 'account', true);
    expect(publicSettings(await repo.settings(), true).credentials.user).toBeDefined();
  });
  it('rejects mismatched accounts and does not overwrite a saved credential', async () => {
    const repo = new Repository(env.DB);
    await saveCredential(repo, 'account', fixtureToken, env.TOKEN_ENCRYPTION_KEY, transport);
    const other: typeof fetch = async () =>
      Response.json({ success: true, result: [{ id: 'b'.repeat(32), name: 'Other' }] });
    await expect(
      saveCredential(repo, 'user', fixtureToken, env.TOKEN_ENCRYPTION_KEY, other),
    ).rejects.toThrow('同一个');
    expect((await repo.settings()).revision).toBe(1);
  });
  it('rejects stale settings updates', async () => {
    const repo = new Repository(env.DB),
      a = await repo.settings(),
      b = await repo.settings();
    await repo.saveSettings(a, 0);
    await expect(repo.saveSettings(b, 0)).rejects.toThrow('更新');
  });
  it('never reuses a prior account subscription if a new account subscription read fails', async () => {
    const repo = new Repository(env.DB),
      previous = demoSnapshot('normal');
    previous.account = { id: fixtureAccount, name: 'Account A' };
    previous.settingsRevision = 0;
    await repo.saveSnapshot(previous, 0);
    const settings = await repo.settings();
    settings.account = { id: 'b'.repeat(32), name: 'Account B' };
    settings.credentials.user = {
      encrypted: await encryptToken(fixtureToken, env.TOKEN_ENCRYPTION_KEY),
      suffix: 'test',
      verifiedAt: new Date().toISOString(),
    };
    await repo.saveSettings(settings, 0);
    vi.stubGlobal('fetch', async () => new Response('unavailable', { status: 503 }));
    try {
      const next = await refreshDashboard('manual', env);
      expect(next.subscriptions).toEqual([]);
      expect(next.billingPeriod.start).toBeNull();
      expect(next.costs.fixed).toBeNull();
      expect(next.metrics.subscription_count.current.status).toBe('error');
      expect(next.metrics.platforms_subscription.current.status).toBe('error');
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it.each([
    { scenario: 'no AI bill', serviceName: null, through: null, daily: '0.022', unmatched: false },
    {
      scenario: 'an AI charge ending at the UTC day boundary',
      serviceName: 'Regular Twitch Neurons (RTN)',
      through: '2026-10-23T00:00:00Z',
      daily: '0.022',
      unmatched: false,
    },
    {
      scenario: 'an AI charge covering part of the current UTC day',
      serviceName: 'Regular Twitch Neurons (RTN)',
      through: '2026-10-23T06:00:00Z',
      daily: '0',
      unmatched: false,
    },
    {
      scenario: 'an unrecognized Workers AI charge',
      serviceName: 'Future Workers AI meter',
      through: '2026-10-23T00:00:00Z',
      daily: '0',
      unmatched: true,
    },
    {
      scenario: 'a current-day RTN charge with no product family',
      serviceName: 'Regular Twitch Neurons (RTN)',
      family: null,
      through: '2026-10-23T06:00:00Z',
      daily: '0',
      unmatched: false,
    },
    {
      scenario: 'a charge for an unknown product',
      serviceName: 'Future product usage',
      family: 'Future Product',
      through: '2026-10-23T00:00:00Z',
      daily: '0',
      unmatched: true,
      expectedEstimate: '0',
    },
  ])(
    'preserves billing-cycle totals with $scenario',
    async ({
      serviceName,
      family = 'Workers AI',
      through,
      daily,
      unmatched,
      expectedEstimate = '0.75',
    }) => {
      const repo = new Repository(env.DB);
      await saveCredential(repo, 'user', fixtureToken, env.TOKEN_ENCRYPTION_KEY, transport);
      const subscriptions = [
        {
          id: 'monthly',
          rate_plan: { id: 'workers_paid', public_name: 'Workers Paid' },
          price: 5,
          currency: 'USD',
          frequency: 'monthly',
          current_period_start: '2026-10-15T00:00:00Z',
          current_period_end: '2026-11-15T00:00:00Z',
          state: 'Paid',
        },
        {
          id: 'annual',
          rate_plan: { id: 'annual', public_name: 'Annual Plan' },
          price: 20,
          currency: 'USD',
          frequency: 'yearly',
          current_period_start: '2026-01-01T00:00:00Z',
          current_period_end: '2027-01-01T00:00:00Z',
          state: 'Paid',
        },
      ];
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes('/graphql')) {
          const q = JSON.parse(String(init?.body)).query as string;
          const name = q.match(/(\w+)\(limit:/)?.[1] ?? '';
          let records: unknown[] = [];
          if (name === 'workersInvocationsAdaptive')
            records = [{ sum: { requests: '12500000', cpuTimeUs: '0' } }];
          if (name === 'aiInferenceAdaptiveGroups' && q.includes('totalNeurons'))
            records = [{ sum: { totalNeurons: '12000' } }];
          return Response.json({
            data: {
              viewer: {
                accounts: [{ [name]: records }],
              },
            },
            errors: null,
          });
        }
        const path = String(input);
        let result: unknown[] = [];
        if (path.includes('/subscriptions')) result = subscriptions;
        if (path.includes('/billable-usage') && serviceName)
          result = [
            {
              ServiceName: serviceName,
              ServiceFamilyName: family ?? undefined,
              BillingPeriodStart: '2026-10-15T00:00:00Z',
              ChargePeriodStart: '2026-10-22T00:00:00Z',
              ChargePeriodEnd: through,
              ConsumedQuantity: '15000',
              ConsumedUnit: 'Count',
              BilledCost: '0.2',
              BillingCurrency: 'USD',
            },
          ];
        return Response.json({ success: true, result, result_info: { total_pages: 1 } });
      });
      try {
        const next = await refreshDashboard('manual', env);
        expect(next.costs.fixed).toBe('5');
        expect(next.costs.fixedOther).toEqual([{ frequency: 'yearly', amount: '20' }]);
        expect(next.costs.reported).toBe(serviceName ? '0.2' : '0');
        expect(next.costs.dailyEstimated).toBe(daily);
        expect(next.costs.estimated).toBe(expectedEstimate);
        expect(next.warnings.some((item) => item.includes('部分账单项目尚未匹配'))).toBe(unmatched);
        expect(next.metrics.workers_ai_neurons.current).toMatchObject({
          usage: '12000',
          period: { kind: 'day' },
        });
        if (serviceName && !unmatched) {
          const billed = next.metrics.workers_ai_regular_twitch_neurons;
          expect(billed.definition.productId).toBe('workers-ai');
          expect(billed.current).toMatchObject({
            usage: '15000',
            period: { kind: 'billing_cycle' },
            reportedCost: '0.2',
          });
        }
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );
  it('deduplicates concurrent refreshes using a bounded D1 lease and releases it', async () => {
    const repo = new Repository(env.DB);
    expect(await repo.acquireRefresh('first', 1000)).toBe(true);
    expect(await repo.acquireRefresh('second', 1001)).toBe(false);
    await repo.releaseRefresh('first');
    expect(await repo.acquireRefresh('second', 1002)).toBe(true);
  });
  it('uses INTEGER PRIMARY KEY and measured D1 metadata', async () => {
    const repo = new Repository(env.DB);
    await repo.settings();
    expect(repo.diagnostics.rowsRead).toBe(1);
    expect(repo.diagnostics.rowsWritten).toBe(0);
    const q = await env.DB.prepare(
      'EXPLAIN QUERY PLAN SELECT data FROM dashboard_settings WHERE id = 1',
    ).all();
    expect(JSON.stringify(q.results)).toContain('INTEGER PRIMARY KEY');
    const s = await repo.settings();
    await repo.saveSettings(s, s.revision);
    expect(repo.diagnostics.rowsWritten).toBe(1);
  });
});
describe('API routes', () => {
  it('invokes fetch without binding the client as the runtime receiver', async () => {
    const strictTransport: typeof fetch = async function (this: unknown) {
      if (this !== undefined) throw new TypeError('Illegal invocation');
      return Response.json({ success: true, result: { ok: true } });
    };
    expect(
      await new CloudflareReadClient('fixture', strictTransport).get('/accounts/test'),
    ).toEqual({ ok: true });
  });
  it('provides bootstrap without credentials and refuses cross-origin writes', async () => {
    const a = await worker.fetch(new Request('http://example.test/api/bootstrap'), env);
    expect(a.status).toBe(200);
    expect(JSON.stringify(await a.json())).not.toContain('ciphertext');
    const b = await worker.fetch(
      new Request('http://example.test/api/tokens/user', {
        method: 'PUT',
        headers: { Origin: 'https://outside.test', 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: fixtureToken }),
      }),
      env,
    );
    expect(b.status).toBe(403);
  });
  it('does not accept invalid refresh reasons', async () => {
    const r = await worker.fetch(
      new Request('http://example.test/api/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"reason":"timer"}',
      }),
      env,
    );
    expect(r.status).toBe(400);
  });
});
