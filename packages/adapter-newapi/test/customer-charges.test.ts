import { it, expect, vi } from 'vitest';
import { NewapiAdminClient } from '../src/adapter.js';
it('limits CRM billing to verified consumption rows and discards unrelated log fields', async () => {
  const raw = {
    id: 1,
    user_id: 7,
    type: 2,
    created_at: Date.parse('2026-10-01T01:00:00Z') / 1000,
    quota: 250000,
    model_name: 'm',
    prompt_tokens: 123,
    completion_tokens: 45,
    content: 'private',
  };
  const get = vi.fn().mockResolvedValue({ page: 1, page_size: 100, total: 1, items: [raw] });
  const client = new NewapiAdminClient({} as never, { get } as never);
  const charges = () => client.stats.customerCharges('2026-10-01', '2026-10-01', 1);
  const data = await charges();
  expect(data.items[0]).toMatchObject({ userId: '7', charge: 0.5, model: 'm', tokens: 168 });
  expect(JSON.stringify(data)).not.toContain('private');
  raw.type = 1;
  await expect(charges()).rejects.toThrow();
});
