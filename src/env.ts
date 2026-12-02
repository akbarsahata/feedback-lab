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
    /** `openai` (default) or `deepseek`. */
    FEEDBACK_PROVIDER?: string;
    /** Optional provider reasoning effort; profiles validate the value. */
    FEEDBACK_REASONING_EFFORT?: string;
    /** Worker secret provisioned outside source control. */
    OPENAI_API_KEY?: string;
    /** Worker secret for the DeepSeek profile. */
    DEEPSEEK_API_KEY?: string;
  }
}
