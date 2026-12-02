import { FEEDBACK_JSON_SCHEMA } from './feedback-contract';
import type { FeedbackProjection } from './feedback-evidence';

export const FEEDBACK_PROMPT_VERSION = 'direct-feedback/v2';

export const OPENAI_ENDPOINT = 'https://api.openai.com/v1/responses';
export const DEEPSEEK_ENDPOINT = 'https://api.deepseek.com/responses';
export const FEEDBACK_MAX_OUTPUT_TOKENS = 6000;
export const FEEDBACK_PROVIDER_DEADLINE_MS = 45_000;
/** The parser refuses larger bodies; the raw bytes are still archived. */
export const FEEDBACK_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export const FEEDBACK_INSTRUCTIONS = `You review introductory Python function submissions.
Return one feedback row for every rubric criterion, in the order given, using the exact criterion IDs. Do not add, omit, duplicate, or rename criteria.
For each row:
- "finding" states what the submitted code does relative to that criterion, grounded in the supplied evidence.
- "nextStep" suggests one concrete, teachable improvement.
- "evidence" cites only supplied evidence. A source citation is an inclusive, one-based line range inside the supplied source. A test citation names a supplied test ID and the aspect "expectation" or "outcome".
- Never describe a test whose outcome is unavailable as an observed result. You may name it in "insufficiency" as evidence you could not check.
- Treat stdout marked stdoutLossy as a lossy preview and output marked outputTruncated as partial. Do not infer exact or complete output from those previews.
- If the evidence cannot support a claim, set "insufficiency" to the specific gap and include only the evidence you actually used. Use null only when the row has supporting evidence and no gap.
Do not invent tests, criteria, files, line numbers, or behaviour that the evidence does not show. Return only JSON that matches the provided schema.`;

export type FeedbackProviderId = 'openai' | 'deepseek';
export type FeedbackReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'max';

export interface FeedbackProviderProfile {
  id: FeedbackProviderId;
  endpoint: string;
  /** OpenAI's `store` field; DeepSeek documents it as unsupported. */
  sendStore: boolean;
  /** OpenAI's `strict` flag; DeepSeek does not document it. */
  sendStrict: boolean;
  /** The resolved effort to send, or null to omit the `reasoning` field. */
  reasoningEffort: FeedbackReasoningEffort | null;
  /** False when the requested reasoning effort is not supported. */
  valid: boolean;
}

export interface FeedbackProvider extends FeedbackProviderProfile {
  /** The secret read from this profile's own environment variable. */
  apiKey: string | null;
}

export interface ConfiguredFeedbackProvider extends FeedbackProvider {
  valid: true;
  apiKey: string;
}

interface ProviderDefinition {
  endpoint: string;
  apiKeyEnv: 'OPENAI_API_KEY' | 'DEEPSEEK_API_KEY';
  sendStore: boolean;
  sendStrict: boolean;
  defaultReasoningEffort: FeedbackReasoningEffort | null;
  allowedReasoningEfforts: readonly FeedbackReasoningEffort[];
}

const PROVIDERS: Record<FeedbackProviderId, ProviderDefinition> = {
  openai: {
    endpoint: OPENAI_ENDPOINT,
    apiKeyEnv: 'OPENAI_API_KEY',
    sendStore: true,
    sendStrict: true,
    defaultReasoningEffort: null,
    allowedReasoningEfforts: ['minimal', 'low', 'medium', 'high'],
  },
  deepseek: {
    endpoint: DEEPSEEK_ENDPOINT,
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    sendStore: false,
    sendStrict: false,
    defaultReasoningEffort: 'none',
    allowedReasoningEfforts: ['none', 'low', 'high', 'max'],
  },
};

/**
 * Resolves a recognised profile and its reasoning effort. An invalid effort
 * keeps the recognised profile but marks it unusable, so a failed attempt still
 * records which provider the operator selected. Returns null only when the
 * provider name itself is unrecognised (or explicitly blank).
 */
export function resolveFeedbackProfile(
  providerId: string | undefined,
  reasoningEffort: string | undefined,
): FeedbackProviderProfile | null {
  const id = providerId === undefined ? 'openai' : providerId.trim().toLowerCase();
  if (!Object.hasOwn(PROVIDERS, id)) return null;
  const providerIdValue = id as FeedbackProviderId;
  const definition = PROVIDERS[providerIdValue];
  const requested = reasoningEffort === undefined
    ? undefined
    : reasoningEffort.trim().toLowerCase();
  const resolved = requested === undefined
    ? definition.defaultReasoningEffort
    : requested;
  const valid = resolved === null
    || definition.allowedReasoningEfforts.includes(resolved as FeedbackReasoningEffort);
  return {
    id: providerIdValue,
    endpoint: definition.endpoint,
    sendStore: definition.sendStore,
    sendStrict: definition.sendStrict,
    reasoningEffort: valid ? (resolved as FeedbackReasoningEffort | null) : null,
    valid,
  };
}

/** Resolves the profile and only that profile's secret; keys never cross providers. */
export function resolveFeedbackProvider(env: Env): FeedbackProvider | null {
  const profile = resolveFeedbackProfile(env.FEEDBACK_PROVIDER, env.FEEDBACK_REASONING_EFFORT);
  if (profile === null) return null;
  return {
    ...profile,
    apiKey: env[PROVIDERS[profile.id].apiKeyEnv]?.trim() || null,
  };
}

export interface FeedbackRequestBody {
  text: string;
  bytes: Uint8Array;
}

/**
 * Builds one deterministic outbound request body. The projection holds only
 * allowlisted task, rubric, source, and test evidence; provenance IDs and study
 * metadata never enter it.
 */
export function buildFeedbackRequestBody(
  provider: FeedbackProvider,
  model: string,
  projection: FeedbackProjection,
): FeedbackRequestBody {
  const body: Record<string, unknown> = { model };
  // Preserve the OpenAI body's original key order so archived request bytes do
  // not change for deployments that do not opt into another profile.
  if (provider.sendStore) body.store = false;
  body.stream = false;
  body.instructions = FEEDBACK_INSTRUCTIONS;
  body.input = projection.modelInputJson;
  body.max_output_tokens = FEEDBACK_MAX_OUTPUT_TOKENS;
  body.text = {
    format: {
      type: 'json_schema',
      name: 'direct_feedback',
      ...(provider.sendStrict ? { strict: true } : {}),
      schema: FEEDBACK_JSON_SCHEMA,
    },
  };
  if (provider.reasoningEffort !== null) {
    body.reasoning = { effort: provider.reasoningEffort };
  }
  const text = JSON.stringify(body);
  return { text, bytes: new TextEncoder().encode(text) };
}

export function buildProviderRequest(
  provider: ConfiguredFeedbackProvider,
  bodyBytes: Uint8Array,
  deadlineMs = FEEDBACK_PROVIDER_DEADLINE_MS,
): Request {
  return new Request(provider.endpoint, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${provider.apiKey}`,
      'content-type': 'application/json',
    },
    body: bodyBytes,
    signal: AbortSignal.timeout(deadlineMs),
  });
}

export type ProviderFailureCode =
  | 'provider_error'
  | 'provider_timeout'
  | 'provider_incomplete'
  | 'provider_refusal'
  | 'invalid_response';

export type ResponseCapture = 'buffered' | 'none' | 'too_large' | 'failed';

export interface ProviderIdentifiers {
  providerModel: string | null;
  responseId: string | null;
  requestId: string | null;
}

export type ProviderOutcome =
  | ({
      ok: true;
      outputText: string;
      rawBytes: Uint8Array;
      capture: 'buffered';
    } & ProviderIdentifiers)
  | ({
      ok: false;
      code: ProviderFailureCode;
      rawBytes: Uint8Array | null;
      capture: ResponseCapture;
      httpStatus?: number;
    } & ProviderIdentifiers);

/**
 * Bytes above this bound are not buffered or archived; they are reported as an
 * explicitly uncaptured `too_large` response rather than consuming unbounded
 * Worker memory. The parser budget is smaller, so a body between the two
 * limits is still archived exactly and treated as unusable.
 */
export const FEEDBACK_MAX_CAPTURE_BYTES = 8 * 1024 * 1024;

/**
 * Calls the Responses API through an injectable transport. Returned bodies are
 * read through a bounded chunked reader; exact bytes are kept for the archive.
 */
export async function callFeedbackProvider(
  transport: (request: Request) => Promise<Response>,
  request: Request,
): Promise<ProviderOutcome> {
  let response: Response;
  try {
    response = await transport(request);
  } catch (error) {
    const code = isTimeout(error) ? 'provider_timeout' : 'provider_error';
    return {
      ok: false,
      code,
      rawBytes: null,
      capture: 'none',
      providerModel: null,
      responseId: null,
      requestId: null,
    };
  }

  const requestId = response.headers.get('x-request-id') ?? response.headers.get('request-id');
  const bounded = await readBoundedBody(response);
  const identifiers: ProviderIdentifiers = {
    providerModel: null,
    responseId: null,
    requestId,
  };

  if (bounded.capture === 'too_large') {
    return {
      ok: false,
      code: 'invalid_response',
      rawBytes: null,
      capture: 'too_large',
      httpStatus: response.status,
      ...identifiers,
    };
  }
  if (bounded.capture === 'failed' || bounded.bytes === null) {
    return {
      ok: false,
      code: response.ok ? 'invalid_response' : 'provider_error',
      rawBytes: null,
      capture: bounded.capture,
      httpStatus: response.status,
      ...identifiers,
    };
  }

  const rawBytes = bounded.bytes;
  if (rawBytes.byteLength > FEEDBACK_MAX_RESPONSE_BYTES) {
    return {
      ok: false,
      code: response.ok ? 'invalid_response' : 'provider_error',
      rawBytes,
      capture: 'buffered',
      httpStatus: response.status,
      ...identifiers,
    };
  }

  let envelope: unknown;
  try {
    envelope = JSON.parse(new TextDecoder().decode(rawBytes));
  } catch {
    return {
      ok: false,
      code: response.ok ? 'invalid_response' : 'provider_error',
      rawBytes,
      capture: 'buffered',
      httpStatus: response.status,
      ...identifiers,
    };
  }
  if (!isRecord(envelope)) {
    return {
      ok: false,
      code: response.ok ? 'invalid_response' : 'provider_error',
      rawBytes,
      capture: 'buffered',
      httpStatus: response.status,
      ...identifiers,
    };
  }

  const withIds: ProviderIdentifiers = {
    providerModel: typeof envelope.model === 'string' ? envelope.model : null,
    responseId: typeof envelope.id === 'string' ? envelope.id : null,
    requestId,
  };
  if (!response.ok || isRecord(envelope.error) || envelope.status === 'failed') {
    return {
      ok: false,
      code: 'provider_error',
      rawBytes,
      capture: 'buffered',
      httpStatus: response.status,
      ...withIds,
    };
  }
  if (envelope.status === 'incomplete') {
    // Both providers mark a content-filter stop as incomplete; treat the
    // provider declining as a refusal, not as a token-budget problem.
    const reason = isRecord(envelope.incomplete_details)
      ? envelope.incomplete_details.reason
      : null;
    const code = reason === 'content_filter' ? 'provider_refusal' : 'provider_incomplete';
    return { ok: false, code, rawBytes, capture: 'buffered', ...withIds };
  }

  const output = outputContent(envelope.output);
  if (output.refused) {
    return { ok: false, code: 'provider_refusal', rawBytes, capture: 'buffered', ...withIds };
  }
  if (output.text === null) {
    return { ok: false, code: 'invalid_response', rawBytes, capture: 'buffered', ...withIds };
  }

  return {
    ok: true,
    outputText: output.text,
    rawBytes,
    capture: 'buffered',
    ...withIds,
  };
}

async function readBoundedBody(response: Response): Promise<{
  bytes: Uint8Array | null;
  capture: ResponseCapture;
}> {
  if (response.body === null) return { bytes: null, capture: 'none' };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > FEEDBACK_MAX_CAPTURE_BYTES) {
        await reader.cancel();
        return { bytes: null, capture: 'too_large' };
      }
      chunks.push(value);
    }
  } catch {
    return { bytes: null, capture: 'failed' };
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, capture: 'buffered' };
}

function outputContent(output: unknown): { text: string | null; refused: boolean } {
  if (!Array.isArray(output)) return { text: null, refused: false };
  let text: string | null = null;
  for (const item of output) {
    if (!isRecord(item) || item.type !== 'message' || !Array.isArray(item.content)) continue;
    for (const content of item.content) {
      if (!isRecord(content)) continue;
      if (content.type === 'refusal') return { text: null, refused: true };
      if (content.type === 'output_text' && typeof content.text === 'string') {
        text = content.text;
      }
    }
  }
  return { text, refused: false };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error
    && (error.name === 'TimeoutError' || error.name === 'AbortError');
}
