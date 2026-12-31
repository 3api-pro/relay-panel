import { defineConfig } from 'vitest/config';

// Each integration file boots PostgreSQL WASM. Bound concurrent engines so
// large-core developer machines do not exhaust memory during setup.
export default defineConfig({ test: { maxWorkers: process.env.CI ? 2 : 4, ...(process.env.CI ? { testTimeout: 30_000, hookTimeout: 30_000 } : {}) } });
