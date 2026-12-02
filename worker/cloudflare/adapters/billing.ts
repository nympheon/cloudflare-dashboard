import Decimal from 'decimal.js';
import { obj, text, numeric, type Json } from '../json';
import type { Subscription } from '../../../shared/dashboard';
const aliases: Array<[RegExp, string]> = [
  [/Workers CPU ms/i, 'worker_standard_cpu_ms'],
  [/Workers.*(?:Standard.*Requests|Requests.*Standard)/i, 'worker_standard_request'],
  [/^Workers Standard(?:\s*\([^)]*\))?$/i, 'worker_standard_request'],
  [/D1.*Rows Read/i, 'd1_rows_read'],
  [/D1.*Rows Writ/i, 'd1_rows_written'],
  [/D1.*Storage/i, 'd1_storage'],
  [
    /Durable Objects.*(?:SQL|SQLite).*Read|^Durable Objects Storage Rows Read\b/i,
    'worker_durable_objects_sql_rows_read',
  ],
  [
    /Durable Objects.*(?:SQL|SQLite).*Writ|^Durable Objects Storage Rows Written\b/i,
    'worker_durable_objects_sql_rows_written',
  ],
  [/Durable Objects.*(?:SQL|SQLite).*Storage/i, 'worker_durable_objects_sql_storage'],
  [/Durable Objects.*Request/i, 'worker_durable_objects_requests'],
  [/Durable Objects.*Duration/i, 'worker_durable_objects_duration'],
  [/R2.*(?:IA|Infrequent).*Class A/i, 'r2_ia_class_a_operations'],
  [/R2.*(?:IA|Infrequent).*Class B/i, 'r2_ia_class_b_operations'],
  [/R2.*(?:IA|Infrequent).*Retriev/i, 'r2_ia_data_retrieval'],
  [/R2.*(?:IA|Infrequent).*Storage/i, 'r2_ia_storage'],
  [/R2.*Class A/i, 'r2_class_a_operations'],
  [/R2.*Class B/i, 'r2_class_b_operations'],
  [/R2.*Storage/i, 'r2_storage'],
  [/KV.*Read/i, 'worker_kv_reads'],
  [/KV.*Writ/i, 'worker_kv_writes'],
  [/KV.*Delet/i, 'worker_kv_deletes'],
  [/KV.*List/i, 'worker_kv_lists'],
  [/KV.*Stor/i, 'worker_kv_storage'],
  [/Build.*Minute/i, 'worker_build_minute'],
  [/^Observability Ingestion$/i, 'observability_ingestion'],
  [/^Observability Storage$/i, 'observability_storage'],
  [/Observability.*Event|Workers Logs/i, 'worker_observability_events'],
  [/^Artifacts Operations(?:\s*[—–-]\s*[\d,]+ included)?$/i, 'artifacts_operations'],
  [/Queue.*Operation/i, 'queues_standard_operations'],
  [/Image.*Unique.*Transform/i, 'image_unique_transformations'],
  [/Image.*Deliver/i, 'image_delivered_per_hundred_thousand'],
  [/Stream.*View|Stream.*Deliver/i, 'stream_viewed_thousand_minutes'],
  [/Browser.*Hour/i, 'browser_rendering_total_browser_hours'],
  [/^Regular Twitch Neurons(?:\s*\(RTN\))?$/i, 'workers_ai_regular_twitch_neurons'],
  [/^Fast Twitch Neurons(?:\s*\(FTN\))?$/i, 'workers_ai_fast_twitch_neurons'],
  [/Zaraz.*Load/i, 'zaraz_loads'],
];
export function billableMetricId(name: string): string | null {
  return aliases.find(([r]) => r.test(name))?.[1] ?? null;
}
const billingUsageMeters: Record<string, { productId: string; unit: RegExp }> = {
  observability_ingestion: { productId: 'observability', unit: /^gigabytes?$/i },
  observability_storage: { productId: 'observability', unit: /^gigabyte[- ]months?$/i },
  artifacts_operations: { productId: 'artifacts', unit: /^counts?$/i },
};
export function isBillingUsageMetric(id: string): boolean {
  return Object.hasOwn(billingUsageMeters, id);
}
export interface BillableAggregate {
  usage: string;
  cost: string;
  through: string;
  unit: string;
  name: string;
  currency: string;
  productId?: string;
}
const billingProducts: Record<string, string> = {
  workers: 'workers',
  d1: 'd1',
  r2: 'r2',
  kv: 'kv',
  'workers kv': 'kv',
  'workers ai': 'workers-ai',
  'durable objects': 'durable-objects',
  'browser rendering': 'browser',
  'browser run': 'browser',
  containers: 'containers',
  queues: 'queues',
  workflows: 'workflows',
  vectorize: 'vectorize',
  images: 'images',
  stream: 'stream',
  pipelines: 'pipelines',
  observability: 'observability',
  artifacts: 'artifacts',
  'email service': 'email',
  realtime: 'realtime',
  zaraz: 'network',
};
function latestChargeEnd(end: string, previous = end): string {
  const currentTime = Date.parse(end);
  const previousTime = Date.parse(previous);
  if (Number.isNaN(currentTime) || Number.isNaN(previousTime)) return '';
  return currentTime >= previousTime ? end : previous;
}
export function aggregateBillable(
  rows: Json[],
  cycleStart: string,
): Record<string, BillableAggregate> {
  const out: Record<string, BillableAggregate> = {};
  const seen = new Set<string>();
  for (const raw of rows) {
    const r = obj(raw);
    const start = text(r.BillingPeriodStart);
    if (!start || new Date(start).getTime() !== new Date(cycleStart).getTime()) continue;
    const signature = JSON.stringify(r);
    if (seen.has(signature)) continue;
    seen.add(signature);
    const name = text(r.ServiceName);
    const alias = billableMetricId(name);
    const meter = alias ? billingUsageMeters[alias] : undefined;
    const pricingUnit = text(r.PricingUnit).trim();
    let unit = text(r.ConsumedUnit).trim();
    let usage = numeric(r.ConsumedQuantity);
    // Some billing rows provide a unit only for PricingQuantity. Keep the quantity/unit pair intact.
    if (meter && !unit && pricingUnit) {
      const pricedUsage = numeric(r.PricingQuantity);
      if (pricedUsage !== null) {
        unit = pricingUnit;
        usage = pricedUsage;
      }
    }
    let id =
      alias ??
      `billing_${name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .slice(0, 120)}`;
    // Expand the case-sensitive GB symbol before comparing full unit names (Gb is gigabits).
    if (meter && !meter.unit.test(unit.replace(/^GB\b/, 'Gigabyte'))) {
      id = `billing_${id}__unit_${encodeURIComponent(unit)}`;
    }
    const cost = numeric(r.BilledCost);
    if (usage === null || cost === null) continue;
    const old = out[id];
    const family = text(r.ServiceFamilyName).trim().toLowerCase();
    const productId =
      meter?.productId ?? (id.startsWith('workers_ai_') ? 'workers-ai' : billingProducts[family]);
    out[id] = {
      usage: new Decimal(old?.usage ?? 0).plus(usage).toString(),
      cost: new Decimal(old?.cost ?? 0).plus(cost).toString(),
      through: latestChargeEnd(text(r.ChargePeriodEnd), old?.through),
      unit: meter ? unit : unit || pricingUnit,
      name,
      currency: text(r.BillingCurrency),
      productId: old && old.productId !== productId ? undefined : productId,
    };
  }
  return out;
}
export function normalizeSubscriptions(rows: Json[]): Subscription[] {
  return rows.map((raw) => {
    const r = obj(raw),
      plan = obj(r.rate_plan);
    return {
      id: text(r.id),
      name: text(plan.public_name) || text(obj(r.product).public_name),
      planId: text(plan.id),
      price: numeric(r.price) ?? '0',
      currency: text(r.currency) || 'USD',
      frequency: text(r.frequency),
      start: text(r.current_period_start) || null,
      end: text(r.current_period_end) || null,
      state: text(r.state),
      effectiveAt: text(r.created_date) || text(r.initial_period_start) || null,
      components: (Array.isArray(r.component_values) ? r.component_values : []).map((c) => {
        const v = obj(c);
        return {
          name: text(v.name),
          label: text(v.display_name),
          kind: text(v.kind),
          value: text(v.value),
        };
      }),
    };
  });
}
