import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig(async () => {
  const migrations = await readD1Migrations('./migrations');
  const legacyMigrations = migrations.filter(
    (migration) => migration.name.startsWith('0001_') || migration.name.startsWith('0002_'),
  );
  const preFeedbackMigrations = migrations.filter(
    (migration) => migration.name < '0006_',
  );
  const preProviderMigrations = migrations.filter(
    (migration) => migration.name < '0007_',
  );

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: './wrangler.jsonc' },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            LEGACY_TEST_MIGRATIONS: legacyMigrations,
            PRE_FEEDBACK_TEST_MIGRATIONS: preFeedbackMigrations,
            PRE_PROVIDER_TEST_MIGRATIONS: preProviderMigrations,
          },
        },
      }),
    ],
    test: {
      include: ['test/**/*.test.ts'],
      setupFiles: ['./test/setup.ts'],
    },
  };
});
