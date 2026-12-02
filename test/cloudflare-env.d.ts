/// <reference types="@cloudflare/vitest-plugin/types" />

declare namespace Cloudflare {
  interface Env {
    TEST_MIGRATIONS: { name: string; queries: string[] }[];
    LEGACY_TEST_MIGRATIONS: { name: string; queries: string[] }[];
    PRE_FEEDBACK_TEST_MIGRATIONS: { name: string; queries: string[] }[];
    PRE_PROVIDER_TEST_MIGRATIONS: { name: string; queries: string[] }[];
    FEEDBACK_ARCHIVE: R2Bucket;
    FEEDBACK_MODEL?: string;
    FEEDBACK_PROVIDER?: string;
    FEEDBACK_REASONING_EFFORT?: string;
    OPENAI_API_KEY?: string;
    DEEPSEEK_API_KEY?: string;
  }
}
