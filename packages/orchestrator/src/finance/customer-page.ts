import type { Db } from '../db/client.js';
import { bookKey } from './book-store.js';
import { combine, type Book } from './books.js';

// Never ship a whole month's per-customer lines to render a single table page.
export async function customerPage(
  db: Db,
  id: number,
  days: string[],
  search: string,
  page: number,
  demo?: Book[],
) {
  const size = 20,
    offset = page * size;
  if (demo) {
    const filtered = [...combine(demo.filter((d) => days.includes(d.day)).flatMap((d) => d.lines)).values()]
      .filter((r) => r.user.includes(search))
      .sort((a, b) => a.user.length - b.user.length || a.user.localeCompare(b.user));
    return { total: filtered.length, rows: filtered.slice(offset, offset + size) };
  }
  const [result] = await db.query<{ total: number; rows: unknown[] }>(
    `WITH customers AS MATERIALIZED (
 SELECT line->>'user' AS uid, SUM((line->>'count')::bigint) AS count,
 CASE WHEN bool_and(line->>'charge' IS NOT NULL) THEN sum((line->>'charge')::numeric) END AS charge,
 CASE WHEN bool_and(line->>'cost' IS NOT NULL) THEN sum((line->>'cost')::numeric) END AS cost,
 CASE WHEN bool_and(line->>'profit' IS NOT NULL) THEN sum((line->>'profit')::numeric) END AS profit
 FROM app_settings CROSS JOIN LATERAL jsonb_array_elements(value->'lines') AS line
 WHERE key = ANY($1::text[]) AND strpos(line->>'user',$2)>0
 GROUP BY line->>'user')
 SELECT count(*)::int AS total,COALESCE((SELECT jsonb_agg(p ORDER BY length(p."user"),p."user") FROM
 (SELECT uid AS "user", count, charge,cost,profit FROM customers ORDER BY length(uid),uid LIMIT 20 OFFSET $3) p),'[]'::jsonb) AS rows FROM customers`,
    [days.map((day) => bookKey(id, day)), search, offset],
  );
  return result!;
}
