import {
  putArchiveObject,
  ordinaryUnusableResponseKey,
  studyRequestKey,
  studyUnusableResponseKey,
} from './feedback-archive';
import {
  FEEDBACK_SCHEMA_VERSION,
  validateFeedbackForAssignment,
  type FeedbackDocument,
  type RubricCriterion,
  type TestAvailability,
} from './feedback-contract';
import {
  FEEDBACK_MAX_REQUEST_BYTES,
  FeedbackOversizeError,
  FeedbackTargetError,
  resolveFeedbackProjection,
  type FeedbackProjection,
  type FeedbackTarget,
  type FeedbackTargetIdentity,
} from './feedback-evidence';
import {
  buildFeedbackRequestBody,
  buildProviderRequest,
  callFeedbackProvider,
  FEEDBACK_PROMPT_VERSION,
  FEEDBACK_PROVIDER_DEADLINE_MS,
  resolveFeedbackProvider,
  type ConfiguredFeedbackProvider,
  type FeedbackProvider,
  type ProviderFailureCode,
} from './feedback-provider';
import {
  attemptIsLive,
  claimAttempt,
  findOrCreateTarget,
  finishAttemptFailure,
  getTargetByKey,
  insertReview,
  loadFeedbackState,
  markRequestArchiveFailed,
  markResponseArchiveFailed,
  publishDraft,
  recordAttemptProviderIds,
  recordRequestArchive,
  recordResponseArchive,
  StaleReviewError,
  type FeedbackStateView,
} from './feedback-repository';

export const FEEDBACK_LEASE_MS = 90_000;
/** Reserved for archiving and the guarded D1 commit after the provider call. */
export const FEEDBACK_COMMIT_RESERVE_MS = 10_000;

export type FeedbackFailureCode =
  | ProviderFailureCode
  | 'model_unconfigured'
  | 'provider_unconfigured'
  | 'archive_unconfigured'
  | 'archive_failed'
  | 'oversize'
  | 'criteria_mismatch'
  | 'unknown_test_reference'
  | 'unavailable_outcome_reference'
  | 'source_range_out_of_bounds'
  | 'snapshot_too_large'
  | 'lease_expired'
  | 'internal_error';

/** Safe copy for researchers. Provider body fragments never reach this map. */
export const FEEDBACK_FAILURE_MESSAGES: Record<FeedbackFailureCode, string> = {
  model_unconfigured: 'Feedback generation is not configured for this deployment.',
  provider_unconfigured: 'Feedback generation is not configured for the selected provider.',
  archive_unconfigured: 'The feedback archive is not configured, so the model was not called.',
  provider_error: 'The model provider could not complete the request.',
  provider_timeout: 'The model did not respond before the deadline.',
  provider_incomplete: 'The model response was incomplete.',
  provider_refusal: 'The model declined to produce feedback.',
  invalid_response: 'The model returned unusable feedback.',
  criteria_mismatch: 'The model did not cover every rubric criterion.',
  unknown_test_reference: 'A cited test is not part of the supplied evidence.',
  unavailable_outcome_reference: 'The model cited a test outcome that is unavailable.',
  source_range_out_of_bounds: 'The model cited source lines outside the submission.',
  snapshot_too_large: 'The generated feedback is too large to store.',
  oversize: 'This evidence is larger than the feedback model can accept.',
  archive_failed: 'The study request could not be archived, so the model was not called.',
  lease_expired: 'Generation stopped before it finished. Try again.',
  internal_error: 'Feedback generation failed unexpectedly.',
};

export class FeedbackValidationError extends Error {
  readonly code: FeedbackFailureCode;

  constructor(code: FeedbackFailureCode, message: string) {
    super(message);
    this.name = 'FeedbackValidationError';
    this.code = code;
  }
}

export interface FeedbackDeps {
  db: D1Database;
  archive: R2Bucket | null;
  provider: FeedbackProvider | null;
  model: string | null;
  transport: (request: Request) => Promise<Response>;
  now: () => Date;
  leaseMs?: number;
  deadlineMs?: number;
}

export function feedbackDepsFromEnv(env: Env): FeedbackDeps {
  return {
    db: env.DB,
    archive: env.FEEDBACK_ARCHIVE ?? null,
    provider: resolveFeedbackProvider(env),
    model: env.FEEDBACK_MODEL?.trim() || null,
    transport: (request) => fetch(request),
    now: () => new Date(),
  };
}

type FeedbackUnavailableCode =
  | 'model_unconfigured'
  | 'provider_unconfigured'
  | 'archive_unconfigured';

/**
 * The single source of truth for whether generation can run, and why not.
 * A missing key keeps the historical `model_unconfigured` code.
 */
function feedbackUnavailableCode(deps: FeedbackDeps): FeedbackUnavailableCode | null {
  if (deps.provider === null || !deps.provider.valid) return 'provider_unconfigured';
  if (deps.model === null || deps.provider.apiKey === null) return 'model_unconfigured';
  if (deps.archive === null) return 'archive_unconfigured';
  return null;
}

export function feedbackGenerationAvailable(
  deps: FeedbackDeps,
): deps is FeedbackDeps & {
  provider: ConfiguredFeedbackProvider;
  model: string;
  archive: R2Bucket;
} {
  return feedbackUnavailableCode(deps) === null;
}

export interface FeedbackView {
  projection: FeedbackProjection;
  state: FeedbackStateView;
}

/**
 * Resolves the pinned evidence and current attempt/draft state. Every read
 * rechecks ordinary eligibility and frozen study access.
 */
export async function readFeedback(
  deps: Pick<FeedbackDeps, 'db' | 'now'>,
  target: FeedbackTarget,
): Promise<FeedbackView> {
  const projection = await resolveFeedbackProjection(deps.db, target);
  const targetRow = await getTargetByKey(deps.db, projection.targetKey);
  assertPinnedEvidence(targetRow, projection.digest);
  const state = await loadFeedbackState(
    deps.db,
    targetRow?.id ?? null,
    deps.now().toISOString(),
  );
  return { projection, state };
}

function assertPinnedEvidence(
  targetRow: { evidence_digest: string } | null,
  digest: string,
): void {
  if (targetRow !== null && targetRow.evidence_digest !== digest) {
    throw new FeedbackTargetError(
      'evidence_changed',
      'The pinned feedback evidence changed and cannot be reconstructed.',
    );
  }
}

/**
 * Generates feedback once per target. Concurrent callers share one live claim;
 * the loser returns the winner's state without calling the provider.
 */
export async function generateFeedback(
  deps: FeedbackDeps,
  target: FeedbackTarget,
  actorId: string,
): Promise<void> {
  const started = deps.now();
  let projection: FeedbackProjection | null = null;
  let identity: FeedbackTargetIdentity;
  try {
    projection = await resolveFeedbackProjection(deps.db, target);
    identity = projection;
  } catch (error) {
    if (!(error instanceof FeedbackOversizeError)) throw error;
    identity = error.identity;
  }

  const nowIso = started.toISOString();
  const targetRow = await findOrCreateTarget(deps.db, identity, nowIso);
  const model = deps.model;
  const leaseMs = deps.leaseMs ?? FEEDBACK_LEASE_MS;

  const attemptId = await claimAttempt(
    deps.db,
    targetRow.id,
    actorId,
    {
      modelId: model ?? 'unconfigured',
      provider: {
        providerId: deps.provider?.id ?? 'unconfigured',
        providerEndpoint: deps.provider?.endpoint ?? 'unconfigured',
        reasoningEffort: deps.provider?.reasoningEffort ?? null,
      },
      promptVersion: FEEDBACK_PROMPT_VERSION,
      schemaVersion: FEEDBACK_SCHEMA_VERSION,
      leaseExpiresAt: new Date(started.getTime() + leaseMs).toISOString(),
    },
    nowIso,
  );
  if (attemptId === null) return;
  if (projection === null) {
    await finishAttemptFailure(deps.db, attemptId, 'oversize', deps.now().toISOString());
    return;
  }
  if (!feedbackGenerationAvailable(deps)) {
    const code = feedbackUnavailableCode(deps) ?? 'provider_unconfigured';
    await finishAttemptFailure(deps.db, attemptId, code, deps.now().toISOString());
    return;
  }

  const body = buildFeedbackRequestBody(deps.provider, deps.model, projection);
  if (body.bytes.byteLength > FEEDBACK_MAX_REQUEST_BYTES) {
    await finishAttemptFailure(deps.db, attemptId, 'oversize', deps.now().toISOString());
    return;
  }

  if (projection.provenance.kind === 'study') {
    const revisionId = projection.provenance.datasetRevisionId;
    if (revisionId === null) {
      await markRequestArchiveFailed(deps.db, attemptId);
      await finishAttemptFailure(deps.db, attemptId, 'archive_failed', deps.now().toISOString());
      return;
    }
    const key = studyRequestKey(revisionId, attemptId);
    try {
      const sha256 = await putArchiveObject(deps.archive, key, body.bytes);
      await recordRequestArchive(deps.db, attemptId, { key, sha256 });
    } catch {
      await markRequestArchiveFailed(deps.db, attemptId);
      await finishAttemptFailure(deps.db, attemptId, 'archive_failed', deps.now().toISOString());
      return;
    }
  }

  // Slow preflight or archive work may have pushed the claim past its lease.
  if (!(await attemptIsLive(deps.db, attemptId, deps.now().toISOString()))) {
    await finishAttemptFailure(deps.db, attemptId, 'lease_expired', deps.now().toISOString());
    return;
  }

  const remainingLeaseMs = started.getTime() + leaseMs - deps.now().getTime();
  const providerDeadlineMs = Math.min(
    deps.deadlineMs ?? FEEDBACK_PROVIDER_DEADLINE_MS,
    remainingLeaseMs - FEEDBACK_COMMIT_RESERVE_MS,
  );
  if (providerDeadlineMs <= 0) {
    await finishAttemptFailure(deps.db, attemptId, 'lease_expired', deps.now().toISOString());
    return;
  }

  const request = buildProviderRequest(deps.provider, body.bytes, providerDeadlineMs);
  const outcome = await callFeedbackProvider(deps.transport, request);

  if (!outcome.ok) {
    await recordAttemptProviderIds(deps.db, attemptId, {
      providerModel: outcome.providerModel,
      providerResponseId: outcome.responseId,
      providerRequestId: outcome.requestId,
    });
    if (outcome.rawBytes !== null) {
      await archiveUnusableResponse(deps, projection, attemptId, outcome.rawBytes);
    } else if (outcome.capture === 'too_large' || outcome.capture === 'failed') {
      await markResponseArchiveFailed(deps.db, attemptId);
    }
    await finishAttemptFailure(deps.db, attemptId, outcome.code, deps.now().toISOString());
    return;
  }

  await recordAttemptProviderIds(deps.db, attemptId, {
    providerModel: outcome.providerModel,
    providerResponseId: outcome.responseId,
    providerRequestId: outcome.requestId,
  });

  const validation = validateProviderOutput(outcome.outputText, projection);
  if (!validation.ok) {
    await archiveUnusableResponse(deps, projection, attemptId, outcome.rawBytes);
    await finishAttemptFailure(deps.db, attemptId, validation.code, deps.now().toISOString());
    return;
  }

  const snapshot = JSON.stringify(validation.feedback);
  // Direct generation keeps the AI draft and pre-review snapshot identical.
  await publishDraft(
    deps.db,
    attemptId,
    { aiDraftJson: snapshot, preReviewJson: snapshot },
    deps.now().toISOString(),
  );
}

function validateProviderOutput(
  outputText: string,
  projection: FeedbackProjection,
):
  | { ok: true; feedback: FeedbackDocument }
  | { ok: false; code: FeedbackFailureCode } {
  let value: unknown;
  try {
    value = JSON.parse(outputText);
  } catch {
    return { ok: false, code: 'invalid_response' };
  }
  const context = validationContext(projection);
  const result = validateFeedbackForAssignment(
    value,
    context.rubric,
    context.tests,
    context.lineCount,
    { allowUnresolvedReferences: true },
  );
  if (result.ok) return { ok: true, feedback: result.feedback };
  return { ok: false, code: validationFailureCode(result.code) };
}

function validationContext(projection: FeedbackProjection): {
  rubric: RubricCriterion[];
  tests: TestAvailability[];
  lineCount: number;
} {
  return {
    rubric: projection.assignment.rubric,
    tests: projection.tests.map((test) => ({
      id: test.id,
      outcomeAvailable: test.outcome.available,
    })),
    lineCount: projection.lines.length,
  };
}

function validationFailureCode(
  code:
    | 'invalid_shape'
    | 'snapshot_too_large'
    | 'criteria_mismatch'
    | 'source_range_out_of_bounds'
    | 'unknown_test_reference'
    | 'unavailable_outcome_reference',
): FeedbackFailureCode {
  return code === 'invalid_shape' ? 'invalid_response' : code;
}

async function archiveUnusableResponse(
  deps: FeedbackDeps,
  projection: FeedbackProjection,
  attemptId: string,
  bytes: Uint8Array,
): Promise<void> {
  if (deps.archive === null) {
    await markResponseArchiveFailed(deps.db, attemptId);
    return;
  }
  const revisionId = projection.provenance.datasetRevisionId;
  const key = projection.provenance.kind === 'study' && revisionId !== null
    ? studyUnusableResponseKey(revisionId, attemptId)
    : ordinaryUnusableResponseKey(attemptId);
  try {
    const sha256 = await putArchiveObject(deps.archive, key, bytes);
    await recordResponseArchive(deps.db, attemptId, { key, sha256 });
  } catch {
    await markResponseArchiveFailed(deps.db, attemptId);
  }
}

export interface ReviewSubmission {
  draftId: string;
  expectedRevision: number;
  decision: 'accept' | 'edit' | 'reject';
  edit?: unknown;
}

/**
 * Appends a review decision for the scoped draft. Accept approves the original
 * pre-review snapshot, Edit approves validated submitted content, and Reject
 * records a decision with no approved feedback.
 */
export async function appendFeedbackReview(
  deps: Pick<FeedbackDeps, 'db' | 'now'>,
  target: FeedbackTarget,
  actorId: string,
  submission: ReviewSubmission,
): Promise<FeedbackView> {
  const projection = await resolveFeedbackProjection(deps.db, target);
  const targetRow = await getTargetByKey(deps.db, projection.targetKey);
  if (targetRow === null) {
    throw new FeedbackTargetError('not_found', 'That feedback draft does not exist.');
  }
  assertPinnedEvidence(targetRow, projection.digest);
  const state = await loadFeedbackState(deps.db, targetRow.id, deps.now().toISOString());
  if (state.draft === null || state.draft.id !== submission.draftId) {
    throw new FeedbackTargetError('not_found', 'That feedback draft does not exist.');
  }
  const latestRevision = state.draft.reviews.at(-1)?.revisionNumber ?? 0;
  if (submission.expectedRevision !== latestRevision) {
    throw new StaleReviewError(latestRevision);
  }

  let effectiveJson: string | null = null;
  if (submission.decision === 'accept') {
    effectiveJson = JSON.stringify(state.draft.preReview);
  } else if (submission.decision === 'edit') {
    const context = validationContext(projection);
    const validated = validateFeedbackForAssignment(
      submission.edit,
      context.rubric,
      context.tests,
      context.lineCount,
      { allowUnresolvedReferences: false },
    );
    if (!validated.ok) {
      throw new FeedbackValidationError(
        validationFailureCode(validated.code),
        validated.message,
      );
    }
    effectiveJson = JSON.stringify(validated.feedback);
  }

  const now = deps.now().toISOString();
  await insertReview(deps.db, {
    draftId: state.draft.id,
    expectedRevision: submission.expectedRevision,
    actorId,
    decision: submission.decision,
    effectiveJson,
    now,
  });

  const updated = await loadFeedbackState(deps.db, targetRow.id, now);
  return { projection, state: updated };
}

export { StaleReviewError };
