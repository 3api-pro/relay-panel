import { createHash } from 'node:crypto';
import type { SitesService } from '../sites/service.js';

type Data = Awaited<ReturnType<SitesService['routingData']>>;
type History = Awaited<ReturnType<SitesService['upstreamHistory']>>;
export type Settings = { model: string; budget: number; breaker: boolean; optimize: boolean };
export type Values = { enabled: boolean; weight?: number; priority?: number };
export function values(c: Values): Values {
  return {
    enabled: c.enabled,
    ...(c.weight != null ? { weight: c.weight } : {}),
    ...(c.priority != null ? { priority: c.priority } : {}),
  };
}
export const hash = (input: unknown) => createHash('sha256').update(JSON.stringify(input)).digest('hex');
export function inventory(data: Data) {
  return data.channels
    .map((c) => {
      const b = data.balances.find((x) => x.id === c.id);
      const models = [...new Set(b?.models?.length ? b.models : c.models)].sort();
      const groups = [...(b?.routingScopes ?? c.groups ?? [])].sort();
      return {
        id: c.id,
        name: c.name,
        models,
        groups,
        protocol: c.protocol,
        current: values(c),
        identity: hash([c.id, c.name, c.protocol, c.baseUrl, models, groups, c.modelMapping]),
        usable:
          c.enabled &&
          b?.schedulable !== false &&
          b?.enabled !== false &&
          !(b?.quotaLimit && b.quotaLimit > 0 && (b.quotaUsed ?? 0) >= b.quotaLimit),
        rate: b?.rateMultiplier ?? null,
      };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
}

export function plan(data: Data, history: History, config: Settings, verifiedSpend: number | null = null) {
  const all = inventory(data);
  const models = [...new Set(all.flatMap((c) => c.models))].sort();
  const model =
    config.model ||
    models.find((m) => all.filter((c) => c.usable && c.models.includes(m)).length > 1) ||
    models[0] ||
    '';
  const candidates = all
    .filter((c) => c.models.includes(model))
    .map((c) => {
      const points = history.points.filter((p) => p.channel === c.id && p.model === model);
      const samples = points.reduce((n, p) => n + p.samples, 0);
      const errors = points.reduce((n, p) => n + p.errors, 0);
      const list = points.reduce((n, p) => n + p.list, 0);
      const cost = points.reduce((n, p) => n + p.cost, 0);
      const rate = list > 0 ? cost / list : c.rate;
      const health = !c.usable ? 0 : Math.round((100 * (samples - errors + 4)) / (samples + 5));
      const score = Math.round(health * (rate != null && rate >= 0 ? 0.6 + 0.4 / (1 + rate) : 0.6));
      return { ...c, samples, health, rate, score, proposed: { ...c.current } };
    })
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  const eligible = candidates.filter(
    (c) => c.usable && c.health >= 60 && c.groups.length && c.rate != null && c.rate >= 0,
  );
  const pools = new Map<string, typeof eligible>();
  for (const c of eligible) {
    const key = JSON.stringify([c.protocol, c.groups, history.engine === 'newapi' ? c.current.priority : null]);
    const group = pools.get(key) ?? [];
    group.push(c);
    pools.set(key, group);
  }
  if (config.optimize)
    for (const group of pools.values()) {
      if (group.length < 2) continue;
      if (history.engine === 'newapi' && group.every((c) => Number.isInteger(c.current.weight))) {
        const total = group.reduce((n, c) => n + c.score ** 2, 0);
        let left = 100;
        group.forEach((c, i) => {
          const w =
            i === group.length - 1
              ? left
              : Math.max(1, Math.min(left - group.length + i + 1, Math.round((100 * c.score ** 2) / total)));
          c.proposed.weight = w;
          left -= w;
        });
      } else if (history.engine === 'sub2api' && group.every((c) => Number.isInteger(c.current.priority))) {
        const priorities = group.map((c) => c.current.priority!).sort((a, b) => a - b);
        group.forEach((c, i) => {
          c.proposed.priority = priorities[i]!;
        });
      }
    }
  const points = history.points.filter((p) => candidates.some((c) => c.id === p.channel));
  const spent =
    verifiedSpend ??
    (history.engine === 'sub2api' &&
    !history.truncated.length &&
    !history.failed.length &&
    !history.skipped &&
    points.length &&
    points.every((p) => p.priced === p.samples)
      ? points.reduce((n, p) => n + p.cost, 0)
      : null);
  const blocked = config.budget > 0 && spent != null && spent >= config.budget;
  if (blocked) for (const c of candidates) c.proposed = { ...c.current, enabled: false };
  return {
    engine: history.engine,
    model,
    models,
    spent,
    aggregated: verifiedSpend !== null,
    blocked,
    candidates,
    recommended: blocked ? null : (eligible[0]?.id ?? null),
  };
}
export type Plan = ReturnType<typeof plan>;
export function circuit(previous: { fail: number; pass: number; open: boolean }, ok: boolean, backup: boolean) {
  const fail = ok ? 0 : previous.fail + 1,
    pass = ok ? previous.pass + 1 : 0;
  return { fail, pass, open: previous.open ? pass < 2 : fail >= 3 && backup };
}
