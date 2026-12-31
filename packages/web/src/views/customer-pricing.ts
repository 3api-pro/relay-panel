export type Scenario = { price: number; retention: number; volume: number; target: number };
export function comparePlans(rows: { charge: number | null; cost: number | null }[], s: Scenario) {
  const sample = rows.filter((r) => r.charge != null && r.cost != null);
  if (
    !sample.length ||
    !Object.values(s).every(Number.isFinite) ||
    s.price < 0 ||
    s.retention < 0 ||
    s.retention > 100 ||
    s.volume < 0 ||
    s.volume > 1000 ||
    s.target < 0 ||
    s.target > 95
  )
    return null;
  const count = sample.length,
    kept = (count * s.retention) / 100;
  const base = sample.reduce((n, r) => n + r.charge!, 0),
    cost = sample.reduce((n, r) => n + r.cost!, 0);
  const revenue = kept * s.price,
    expense = (((cost * s.retention) / 100) * s.volume) / 100;
  const profit = revenue - expense;
  return {
    count,
    kept,
    revenue,
    expense,
    profit,
    original: base - cost,
    delta: profit - (base - cost),
    margin: revenue ? profit / revenue : null,
    minimum: Math.ceil((((cost / count) * s.volume) / 100 / (1 - s.target / 100)) * 100 - 1e-9) / 100,
    higher: sample.filter((r) => s.price > r.charge!).length,
    loss: sample.filter((r) => s.price < (r.cost! * s.volume) / 100).length,
  };
}
