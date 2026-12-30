import { afterEach, expect, it, vi } from 'vitest';
import { buildVendorView, probeVendor, type VendorConfig } from '../src/upstream/vendors.js';
import { loadConfig } from '../src/config.js';

vi.mock('../src/net/guard.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/net/guard.js')>(),
  assertPublicUrl: vi.fn(),
}));

const vendor: VendorConfig = {
  vendor: 'fixture', label: 'Fixture', baseUrl: 'https://example.test',
  system: 'sub2api', apiKey: 'fixture',
};
const now = new Date('2026-12-10T00:00:00Z');
function wallet(actual: number[], balance = 20) {
  return Response.json({
    mode: 'unrestricted', isValid: true, balance, unit: 'USD',
    daily_usage: actual.map((actual_cost, i) => ({
      date: '2026-12-0' + (i + 1), cost: 10, actual_cost, requests: 1,
    })).reverse(),
  });
}
afterEach(() => vi.unstubAllGlobals());

it('uses actual charges and includes the 5% rate increase boundary', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(wallet([10, 10.5, 10.5, 10.5])));
  const view = buildVendorView(vendor, await probeVendor(vendor, now), 0, now);
  expect(view).toMatchObject({ previousRateMultiplier: 1, observedRateMultiplier: 1.05,
    rateChangePct: 5, rateHiked: true, costMonthToDate: 41.5 });
});

it('combines cost keys without duplicating the wallet and retains secondary rate alerts', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(wallet([10, 10, 10, 10]))
    .mockResolvedValueOnce(wallet([5, 6, 6, 6])));
  const probe = await probeVendor({ ...vendor, costKeys: ['secondary'] }, now);
  expect(probe).toMatchObject({ balance: 20, costMonthToDate: 63, rateHiked: true, rateChangePct: 20 });
});

it('flags exhausted balances without inventing a baseline for short history', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(wallet([0, 0], 0)));
  expect(buildVendorView(vendor, await probeVendor(vendor, now), 0, now)).toMatchObject({
    rateChangePct: null, rateHiked: false, low: true, costMonthToDate: 0,
  });
});

it('requires explicit loopback proxy opt-in', () => {
  expect(loadConfig({}).trustLoopbackProxy).toBe(false);
  expect(loadConfig({ RP_TRUST_LOOPBACK_PROXY: '1' }).trustLoopbackProxy).toBe(true);
});
