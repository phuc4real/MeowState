import fs from 'node:fs';
import path from 'node:path';
import { defineWorkersConfig } from '@cloudflare/vitest-pool-workers/config';

const migrationSql = fs.readFileSync(
  path.join(__dirname, 'migrations', '0001_init.sql'),
  'utf-8',
);

export default defineWorkersConfig({
  test: {
    // cli/ has its own tests, which run in Node.js
    include: ['test/**/*.test.ts'],
    poolOptions: {
      workers: {
        wrangler: { configPath: './wrangler.jsonc' },
        miniflare: {
          bindings: {
            ADMIN_MASTER_KEY: 'test-master-secret-key',
            INLINE_THRESHOLD_BYTES: '128',
            TEST_MIGRATION_SQL: migrationSql,
          },
        },
      },
    },
  },
});
