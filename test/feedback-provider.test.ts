import { describe, expect, it } from 'vitest';
import { feedbackDepsFromEnv, feedbackGenerationAvailable } from '../src/feedback';
import { DEEPSEEK_ENDPOINT, OPENAI_ENDPOINT } from '../src/feedback-provider';

function envWith(overrides: Record<string, string | undefined>): Env {
  return {
    DB: {} as D1Database,
    FEEDBACK_ARCHIVE: null,
    ...overrides,
  } as unknown as Env;
}

describe('feedback provider configuration', () => {
  it('defaults to the OpenAI profile and its own secret', () => {
    const deps = feedbackDepsFromEnv(envWith({
      FEEDBACK_MODEL: 'gpt-test',
      OPENAI_API_KEY: 'openai-key',
      DEEPSEEK_API_KEY: 'deepseek-key',
    }));

    expect(deps.provider).toMatchObject({
      id: 'openai',
      endpoint: OPENAI_ENDPOINT,
      reasoningEffort: null,
      apiKey: 'openai-key',
      valid: true,
    });
  });

  it('resolves the DeepSeek profile with non-thinking by default', () => {
    const deps = feedbackDepsFromEnv(envWith({
      FEEDBACK_PROVIDER: 'deepseek',
      FEEDBACK_MODEL: 'deepseek-flash',
      DEEPSEEK_API_KEY: 'deepseek-key',
      OPENAI_API_KEY: 'openai-key',
    }));

    expect(deps.provider).toMatchObject({
      id: 'deepseek',
      endpoint: DEEPSEEK_ENDPOINT,
      reasoningEffort: 'none',
      apiKey: 'deepseek-key',
    });
  });

  it('accepts an explicit reasoning effort for the selected profile', () => {
    const deps = feedbackDepsFromEnv(envWith({
      FEEDBACK_PROVIDER: 'deepseek',
      FEEDBACK_MODEL: 'deepseek-flash',
      DEEPSEEK_API_KEY: 'deepseek-key',
      FEEDBACK_REASONING_EFFORT: 'high',
    }));

    expect(deps.provider?.reasoningEffort).toBe('high');
  });

  it('treats an unknown provider as unconfigured without borrowing a key', () => {
    const deps = feedbackDepsFromEnv(envWith({
      FEEDBACK_PROVIDER: 'someone-else',
      FEEDBACK_MODEL: 'model',
      OPENAI_API_KEY: 'openai-key',
      DEEPSEEK_API_KEY: 'deepseek-key',
    }));

    expect(deps.provider).toBeNull();
  });

  it('does not treat an explicitly blank provider as OpenAI', () => {
    const deps = feedbackDepsFromEnv(envWith({
      FEEDBACK_PROVIDER: '   ',
      FEEDBACK_MODEL: 'gpt-test',
      OPENAI_API_KEY: 'openai-key',
    }));

    expect(deps.provider).toBeNull();
    expect(feedbackGenerationAvailable(deps)).toBe(false);
  });

  it('keeps a recognised provider but rejects an unsupported reasoning effort', () => {
    const deps = feedbackDepsFromEnv(envWith({
      FEEDBACK_PROVIDER: 'openai',
      FEEDBACK_MODEL: 'gpt-test',
      OPENAI_API_KEY: 'openai-key',
      FEEDBACK_REASONING_EFFORT: 'max',
    }));

    expect(deps.provider).toMatchObject({ id: 'openai', valid: false });
    expect(feedbackGenerationAvailable(deps)).toBe(false);
  });

  it('rejects an explicitly blank reasoning effort instead of defaulting', () => {
    const deps = feedbackDepsFromEnv(envWith({
      FEEDBACK_PROVIDER: 'deepseek',
      FEEDBACK_MODEL: 'deepseek-flash',
      DEEPSEEK_API_KEY: 'deepseek-key',
      FEEDBACK_REASONING_EFFORT: '  ',
    }));

    expect(deps.provider).toMatchObject({ id: 'deepseek', valid: false });
    expect(feedbackGenerationAvailable(deps)).toBe(false);
  });

  it('does not fall back to the other profile secret', () => {
    const deps = feedbackDepsFromEnv(envWith({
      FEEDBACK_PROVIDER: 'deepseek',
      FEEDBACK_MODEL: 'deepseek-flash',
      OPENAI_API_KEY: 'openai-key',
    }));

    expect(deps.provider?.id).toBe('deepseek');
    expect(deps.provider?.apiKey).toBeNull();
    expect(feedbackGenerationAvailable(deps)).toBe(false);
  });
});
