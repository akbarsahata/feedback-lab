import { env } from 'cloudflare:test';
import { executeRun } from '../src/coordinator';
import { validateConfig } from '../src/config';
import {
  freezeDataset,
  getDatasetRevision,
  importDatasetPackage,
  listStudyCases,
  type StudyCaseSummary,
} from '../src/dataset-repository';
import { parseDatasetPackage } from '../src/dataset-package';
import type { CriterionFeedback, FeedbackDocument } from '../src/feedback-contract';
import type { FeedbackProjection } from '../src/feedback-evidence';
import type { FeedbackDeps } from '../src/feedback';
import {
  resolveFeedbackProfile,
  type FeedbackProvider,
} from '../src/feedback-provider';
import { createAssignment, type AssignmentVersionDetail } from '../src/repository';
import { createSubmissionRun } from '../src/runs';
import { sha256Hex } from '../src/upload';
import { validPackageBundle } from './dataset-fixtures';
import {
  DATASET_NOW,
  passingRunner,
  runEverySubmission,
  signEveryCase,
} from './dataset-helpers';
import { scriptConfig, assignmentConfig } from './fixtures';

export const FEEDBACK_NOW = '2026-11-29T09:00:00.000Z';
export const SOURCE =
  'def first_positive(values):\n    return next((v for v in values if v > 0), None)\n';

export interface SeededRun {
  runId: string;
  version: AssignmentVersionDetail;
}

export async function createFunctionVersion(
  userId: string,
): Promise<AssignmentVersionDetail> {
  const validation = validateConfig(assignmentConfig());
  if (!validation.ok) throw new Error(JSON.stringify(validation.errors));
  return createAssignment(env.DB, validation.config, userId, FEEDBACK_NOW);
}

export async function createScriptVersion(userId: string): Promise<AssignmentVersionDetail> {
  const validation = validateConfig(scriptConfig());
  if (!validation.ok) throw new Error(JSON.stringify(validation.errors));
  return createAssignment(env.DB, validation.config, userId, FEEDBACK_NOW);
}

export async function queuedRun(
  version: AssignmentVersionDetail,
  userId: string,
  source = SOURCE,
): Promise<SeededRun> {
  const bytes = new TextEncoder().encode(source);
  const run = await createSubmissionRun(env.DB, {
    assignmentId: version.assignmentId,
    assignmentVersionId: version.id,
    source: bytes,
    sourceSha256: await sha256Hex(bytes),
    userId,
    now: FEEDBACK_NOW,
  });
  return { runId: run.runId, version };
}

export async function completeRun(version: AssignmentVersionDetail, userId: string): Promise<SeededRun> {
  const seeded = await queuedRun(version, userId);
  await executeRun(
    { DB: env.DB },
    seeded.runId,
    { runner: passingRunner(), now: () => new Date(FEEDBACK_NOW) },
  );
  return seeded;
}

export interface CapturedRequest {
  body: Uint8Array;
  text: string;
  url: string;
  authorization: string | null;
}

export interface ProviderTransport {
  transport: (request: Request) => Promise<Response>;
  requests: CapturedRequest[];
}

/**
 * Captures the exact request bytes before handing them to the response
 * handler. Tests can then assert byte equality with archived objects.
 */
export function captureTransport(
  handler: (text: string) => Response | Promise<Response>,
): ProviderTransport {
  const requests: CapturedRequest[] = [];
  return {
    requests,
    async transport(request: Request): Promise<Response> {
      const body = new Uint8Array(await request.clone().arrayBuffer());
      const text = new TextDecoder().decode(body);
      requests.push({
        body,
        text,
        url: request.url,
        authorization: request.headers.get('authorization'),
      });
      return handler(text);
    },
  };
}

export function completedEnvelope(
  output: unknown,
  options: { id?: string; model?: string; requestId?: string | null } = {},
): Response {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const requestId = options.requestId === undefined ? 'req_test' : options.requestId;
  if (requestId !== null) headers['x-request-id'] = requestId;
  return new Response(
    JSON.stringify({
      id: options.id ?? 'resp_test',
      model: options.model ?? 'test-model',
      status: 'completed',
      output: [
        {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: JSON.stringify(output) }],
        },
      ],
    }),
    { status: 200, headers },
  );
}

export function validFeedback(
  projection: FeedbackProjection,
  edit: (row: CriterionFeedback, index: number) => Partial<CriterionFeedback> = () => ({}),
): FeedbackDocument {
  return {
    criteria: projection.assignment.rubric.map((criterion, index) => ({
      criterionId: criterion.id,
      finding: `Finding for ${criterion.id}.`,
      nextStep: `Next step for ${criterion.id}.`,
      evidence: [{ kind: 'source' as const, startLine: 1, endLine: 1 }],
      insufficiency: null,
      ...edit(
        {
          criterionId: criterion.id,
          finding: `Finding for ${criterion.id}.`,
          nextStep: `Next step for ${criterion.id}.`,
          evidence: [{ kind: 'source', startLine: 1, endLine: 1 }],
          insufficiency: null,
        },
        index,
      ),
    })),
  };
}

export function providerFor(
  id: 'openai' | 'deepseek',
  reasoningEffort?: string,
  apiKey: string | null = `${id}-key`,
): FeedbackProvider {
  const profile = resolveFeedbackProfile(id, reasoningEffort);
  if (profile === null) throw new Error(`Unsupported test provider ${id}`);
  return { ...profile, apiKey };
}

export function feedbackDeps(overrides: Partial<FeedbackDeps> = {}): FeedbackDeps {
  return {
    db: env.DB,
    archive: env.FEEDBACK_ARCHIVE,
    provider: providerFor('openai'),
    model: 'test-model',
    transport: () => Promise.reject(new Error('Unexpected provider call')),
    now: () => new Date(FEEDBACK_NOW),
    ...overrides,
  };
}

export interface FrozenDataset {
  revisionId: string;
  pilot: StudyCaseSummary[];
  main: StudyCaseSummary[];
}

export async function frozenDataset(userId: string): Promise<FrozenDataset> {
  const bundle = validPackageBundle();
  const parsed = parseDatasetPackage(bundle);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors));
  const imported = await importDatasetPackage(env.DB, parsed.package, bundle, userId, DATASET_NOW);
  await signEveryCase(imported.revisionId, userId);
  await runEverySubmission(imported.revisionId, userId);
  await freezeDataset(env.DB, imported.revisionId, userId, DATASET_NOW);
  const detail = await getDatasetRevision(env.DB, imported.revisionId);
  if (detail.status !== 'frozen') throw new Error('Dataset did not freeze.');
  return {
    revisionId: imported.revisionId,
    pilot: await listStudyCases(env.DB, imported.revisionId, 'pilot'),
    main: [],
  };
}

export function functionCase(
  cases: StudyCaseSummary[],
  caseKey: string,
): StudyCaseSummary {
  const found = cases.find((studyCase) => studyCase.caseKey === caseKey);
  if (found === undefined) throw new Error(`Missing study case ${caseKey}`);
  return found;
}
