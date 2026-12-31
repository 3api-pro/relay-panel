import { it, expect, vi } from 'vitest';
import { NewapiAdminClient } from '../src/adapter.js';
it('blocks nonzero quota and creates only a regular account', async () => {
  const post = vi.fn();
  const client = new NewapiAdminClient({} as never, { post } as never);
  const input = { username: 'user1', email: 'test@example.org', password: 'example', balance: 100 };
  await expect(client.users.importUser(input)).rejects.toThrow();
  expect(post).not.toHaveBeenCalled();
  await client.users.importUser({ ...input, balance: 0 });
  expect(post).toHaveBeenCalledWith('/api/user/', {
    username: 'user1',
    password: 'example',
    role: 1,
    display_name: 'user1',
  });
});
