import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig(async () => {
  const migrations = await readD1Migrations('./migrations');
  const migrationsBefore = (cutoff: string) =>
    migrations.filter((migration) => migration.name < cutoff);
  const legacyMigrations = migrationsBefore('0003_');
  const preFeedbackMigrations = migrationsBefore('0006_');
  const preProviderMigrations = migrationsBefore('0007_');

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
