import { FEEDBACK_JSON_SCHEMA } from './feedback-contract';
import type { FeedbackProjection } from './feedback-evidence';

export const FEEDBACK_PROMPT_VERSION = 'direct-feedback/v1';

export const FEEDBACK_PROVIDER_ENDPOINT = 'https://api.openai.com/v1/responses';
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
- If the evidence cannot support a claim, set "insufficiency" to the specific gap and include only the evidence you actually used. Use null only when the row has supporting evidence and no gap.
Do not invent tests, criteria, files, line numbers, or behaviour that the evidence does not show. Return only JSON that matches the provided schema.`;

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
  model: string,
  projection: FeedbackProjection,
): FeedbackRequestBody {
  const body = {
    model,
    store: false,
    stream: false,
    instructions: FEEDBACK_INSTRUCTIONS,
    input: projection.modelInputJson,
    max_output_tokens: FEEDBACK_MAX_OUTPUT_TOKENS,
    text: {
      format: {
        type: 'json_schema',
        name: 'direct_feedback',
        strict: true,
        schema: FEEDBACK_JSON_SCHEMA,
      },
    },
  };
  const text = JSON.stringify(body);
  return { text, bytes: new TextEncoder().encode(text) };
}

export function buildProviderRequest(
  bodyBytes: Uint8Array,
  apiKey: string,
  deadlineMs = FEEDBACK_PROVIDER_DEADLINE_MS,
): Request {
  return new Request(FEEDBACK_PROVIDER_ENDPOINT, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${apiKey}`,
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

export type ProviderOutcome =
  | {
      ok: true;
      outputText: string;
      rawBytes: Uint8Array;
      providerModel: string | null;
      responseId: string | null;
      requestId: string | null;
    }
  | {
      ok: false;
      code: ProviderFailureCode;
      rawBytes: Uint8Array | null;
      httpStatus?: number;
    };

const encoder = new TextEncoder();

/**
 * Calls the Responses API through an injectable transport. Every returned body
 * is kept as exact bytes so an unusable response can be archived unchanged.
 */
export async function callFeedbackProvider(
  transport: (request: Request) => Promise<Response>,
  request: Request,
): Promise<ProviderOutcome> {
  let response: Response;
  try {
    response = await transport(request);
  } catch (error) {
    if (isTimeout(error)) return { ok: false, code: 'provider_timeout', rawBytes: null };
    return { ok: false, code: 'provider_error', rawBytes: null };
  }

  let rawBytes: Uint8Array | null = null;
  try {
    rawBytes = new Uint8Array(await response.arrayBuffer());
  } catch {
    rawBytes = null;
  }
  const requestId = response.headers.get('x-request-id') ?? response.headers.get('request-id');

  if (!response.ok) {
    return { ok: false, code: 'provider_error', rawBytes, httpStatus: response.status };
  }
  if (rawBytes === null) {
    return { ok: false, code: 'invalid_response', rawBytes: null };
  }
  if (rawBytes.byteLength > FEEDBACK_MAX_RESPONSE_BYTES) {
    return { ok: false, code: 'invalid_response', rawBytes };
  }

  let envelope: unknown;
  try {
    envelope = JSON.parse(new TextDecoder().decode(rawBytes));
  } catch {
    return { ok: false, code: 'invalid_response', rawBytes };
  }
  if (!isRecord(envelope)) {
    return { ok: false, code: 'invalid_response', rawBytes };
  }
  if (isRecord(envelope.error)) {
    return { ok: false, code: 'provider_error', rawBytes, httpStatus: response.status };
  }
  if (envelope.status === 'failed') {
    return { ok: false, code: 'provider_error', rawBytes, httpStatus: response.status };
  }
  if (envelope.status === 'incomplete') {
    return { ok: false, code: 'provider_incomplete', rawBytes };
  }

  const output = outputContent(envelope.output);
  if (output.refused) {
    return { ok: false, code: 'provider_refusal', rawBytes };
  }
  if (output.text === null) {
    return { ok: false, code: 'invalid_response', rawBytes };
  }

  return {
    ok: true,
    outputText: output.text,
    rawBytes,
    providerModel: typeof envelope.model === 'string' ? envelope.model : null,
    responseId: typeof envelope.id === 'string' ? envelope.id : null,
    requestId,
  };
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

export function bodyByteLength(text: string): number {
  return encoder.encode(text).byteLength;
}
