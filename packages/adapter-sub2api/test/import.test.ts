import { it, expect, vi } from 'vitest';
import { Sub2apiAdminClient } from '../src/adapter.js';
it('maps balance in USD without forwarding roles or old credentials', async () => {
  const post = vi.fn();
  const client = new Sub2apiAdminClient({} as never, { post } as never);
  const input = { username: 'user1', email: 'test@example.org', password: 'example', balance: 0.25 };
  await client.users.importUser({ ...input, ...{ role: 'admin', apiKey: 'ignored' } });
  expect(post).toHaveBeenCalledWith('/api/v1/admin/users', { ...input, concurrency: 1 });
});
