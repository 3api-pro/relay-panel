import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

// Require a shared, uninterrupted day. Keep the sample just before the boundary.
export function assess(streams, sites, now = Math.floor(Date.now() / 1000)) {
  if (
    streams.length !== 2 ||
    !sites.length ||
    new Set(sites).size !== sites.length ||
    !Number.isSafeInteger(now)
  )
    throw Error('invalid evidence');
  const start =
    Math.min(now, ...streams.map((rows) => rows.at(-1)?.[0])) - 86400;
  return streams.map((rows) => {
    const i = rows.findLastIndex(([t]) => t <= start);
    const span = rows.slice(Math.max(i, 0));
    if (!span.length) throw Error('empty history');
    let previous,
      peak = 0,
      maxGap = 0;
    for (const [time, values] of span) {
      if (
        !Number.isSafeInteger(time) ||
        time > now + 5 ||
        (previous !== undefined && time <= previous)
      )
        throw Error('invalid clock');
      if (previous !== undefined) maxGap = Math.max(maxGap, time - previous);
      previous = time;
      const missing = new Set(sites);
      for (const [name, status, errors, bytes] of values) {
        if (
          !missing.delete(name) ||
          status !== 'online' ||
          errors !== '0' ||
          typeof bytes !== 'string' ||
          !/^\d+$/.test(bytes) ||
          !Number.isSafeInteger(Number(bytes))
        )
          throw Error('invalid replication sample');
        peak = Math.max(peak, Number(bytes));
      }
      if (missing.size) throw Error('incomplete sample');
    }
    const last = span.at(-1);
    return {
      samples: span.length,
      seconds: last[0] - span[0][0],
      maxGap,
      peak,
      accepted:
        i >= 0 &&
        maxGap <= 90 &&
        now - last[0] <= 90 &&
        last[0] - span[0][0] >= 86400 &&
        last[1].every((v) => v[3] === '0'),
    };
  });
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [a, b, ...sites] = process.argv.slice(2);
  const files = [a, b].map((f) => fs.realpathSync(f));
  const stats = files.map((f) => fs.statSync(f));
  if (stats[0].dev === stats[1].dev && stats[0].ino === stats[1].ino)
    throw Error('duplicate history');
  const result = assess(
    files.map((f) =>
      fs
        .readFileSync(f, 'utf8')
        .trim()
        .split('\n')
        .map((x) => JSON.parse(x)),
    ),
    sites,
  );
  console.log(JSON.stringify(result));
  if (result.some((r) => !r.accepted)) process.exitCode = 1;
}
