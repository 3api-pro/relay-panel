import { z } from 'zod';
import { addDaysStr } from '../customers/service.js';
import { round } from './books.js';
export type Provider = 'openai' | 'anthropic';
const usd = z.object({ amount: z.object({ value: z.number().finite(), currency: z.literal('usd') }) });
const cents = z.object({
  amount: z.string().regex(/^-?\d+(\.\d+)?$/),
  currency: z.literal('USD').or(z.literal('usd')).optional(),
});
const response = z.object({
  data: z.array(
    z.object({
      start_time: z.number().optional(),
      end_time: z.number().optional(),
      starting_at: z.string().optional(),
      ending_at: z.string().optional(),
      results: z.array(z.unknown()),
    }),
  ),
  has_more: z.boolean(),
  next_page: z.string().nullable().optional(),
});
// Billing APIs use UTC days. Never infer a local usage window or send keys to user-controlled URLs.
export async function fetchCosts(
  provider: Provider,
  scope: string,
  key: string,
  from: string,
  to: string,
  request = fetch,
) {
  const ai = provider === 'openai';
  const url = new URL(
    ai ? 'https://api.openai.com/v1/organization/costs' : 'https://api.anthropic.com/v1/organizations/cost_report',
  );
  const start = Date.parse(from),
    end = Date.parse(to) + 86400000;
  const q = url.searchParams;
  if (ai) {
    q.set('start_time', String(start / 1000));
    q.set('end_time', String(end / 1000));
    q.set('project_ids', scope);
  } else {
    q.set('starting_at', from + 'T00:00:00Z');
    q.set('ending_at', addDaysStr(to, 1) + 'T00:00:00Z');
  }
  q.set('limit', '7');
  q.set(ai ? 'group_by' : 'group_by[]', ai ? 'project_id' : 'workspace_id');
  const headers: Record<string, string> = ai
    ? { Authorization: 'Bearer ' + key }
    : { 'x-api-key': key, 'anthropic-version': '2026-10-21' };
  const days = new Map<string, number>(),
    seen = new Set<string>();
  let matched = false;
  for (let page = 0; page < 32; page++) {
    const r = await request(url, { headers, signal: AbortSignal.timeout(12000), redirect: 'error' });
    if (!r.ok) throw new Error();
    const result = response.parse(await r.json());
    for (const b of result.data) {
      const t = ai ? b.start_time! * 1000 : Date.parse(b.starting_at!),
        u = ai ? b.end_time! * 1000 : Date.parse(b.ending_at!);
      if (!Number.isFinite(t) || t < start || t >= end || t % 86400000 || u !== t + 86400000) throw new Error();
      const day = new Date(t).toISOString().slice(0, 10);
      if (days.has(day)) throw new Error();
      // Anthropic reports group all workspaces. Discard unrelated rows before summing.
      const scoped = b.results.filter((row) => {
        const actual = z.record(z.string(), z.unknown()).parse(row)[ai ? 'project_id' : 'workspace_id'];
        if (actual === undefined || (ai && actual !== scope)) throw new Error();
        return actual === scope;
      });
      if (scoped.length) matched = true;
      const amount = scoped.reduce<number>(
        (n, x) => n + (ai ? usd.parse(x).amount.value : Number(cents.parse(x).amount) / 100),
        0,
      );
      if (!Number.isFinite(amount) || Math.abs(amount) > 1e9) throw new Error();
      days.set(day, round(amount));
    }
    if (!result.has_more && !matched) throw new Error();
    if (!result.has_more) return [...days].map(([day, amount]) => ({ day, amount }));
    if (!result.next_page || seen.has(result.next_page)) throw new Error();
    seen.add(result.next_page);
    q.set('page', result.next_page);
  }
  throw new Error();
}
