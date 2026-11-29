export {};

declare global {
  interface Env {
    RUNNER?: Fetcher;
    TEST_RUN_QUEUE?: Queue<{ runId: string }>;
    ASSETS?: Fetcher;
    /** Private archive for study requests and unusable raw responses. */
    FEEDBACK_ARCHIVE?: R2Bucket;
    /** Structured-Outputs model; generation is unavailable when unset. */
    FEEDBACK_MODEL?: string;
    /** Worker secret provisioned outside source control. */
    OPENAI_API_KEY?: string;
  }
}
