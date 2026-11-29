import type { FeedbackDocument } from './feedback-contract';
import { FEEDBACK_SCHEMA_VERSION } from './feedback-contract';
import {
  FeedbackTargetError,
  type FeedbackTargetIdentity,
} from './feedback-evidence';

export type StoredFeedbackDocument = FeedbackDocument;

export interface FeedbackTargetRow {
  id: string;
  target_key: string;
  kind: 'ordinary' | 'study';
  run_id: string | null;
  dataset_revision_id: string | null;
  dataset_submission_id: string | null;
  study_use: 'pilot' | 'main' | null;
  assignment_id: string;
  assignment_version_id: string;
  rubric_version_id: string;
  test_suite_version_id: string;
  evidence_projection_version: string;
  evidence_digest: string;
  created_at: string;
}

interface TargetDbRow {
  id: string;
  target_key: string;
  kind: 'ordinary' | 'study';
  run_id: string | null;
  dataset_revision_id: string | null;
  dataset_submission_id: string | null;
  study_use: 'pilot' | 'main' | null;
  assignment_id: string;
  assignment_version_id: string;
  rubric_version_id: string;
  test_suite_version_id: string;
  evidence_projection_version: string;
  evidence_digest: string;
  created_at: string;
}

interface AttemptDbRow {
  id: string;
  status: 'generating' | 'failed' | 'succeeded';
  created_at: string;
  lease_expires_at: string;
  finished_at: string | null;
  model_id: string;
  prompt_version: string;
  schema_version: string;
  provider_model: string | null;
  provider_response_id: string | null;
  provider_request_id: string | null;
  failure_code: string | null;
  request_archive_status: 'not_required' | 'stored' | 'failed';
  response_archive_status: 'none' | 'stored' | 'failed';
}

interface DraftDbRow {
  id: string;
  attempt_id: string;
  ai_draft_json: string;
  pre_review_json: string;
  schema_version: string;
  created_at: string;
}

interface ReviewDbRow {
  id: string;
  revision_number: number;
  actor_id: string;
  email: string;
  created_at: string;
  decision: 'accept' | 'edit' | 'reject';
  effective_json: string | null;
}

export interface FeedbackAttemptView {
  id: string;
  /** An elapsed lease is presented as a failed, retryable attempt. */
  status: 'generating' | 'failed' | 'succeeded';
  leaseElapsed: boolean;
  createdAt: string;
  finishedAt: string | null;
  modelId: string;
  promptVersion: string;
  schemaVersion: string;
  providerModel: string | null;
  providerResponseId: string | null;
  providerRequestId: string | null;
  failureCode: string | null;
  requestArchiveStatus: 'not_required' | 'stored' | 'failed';
  responseArchiveStatus: 'none' | 'stored' | 'failed';
}

export interface FeedbackReviewView {
  id: string;
  revisionNumber: number;
  actor: { id: string; email: string };
  createdAt: string;
  decision: 'accept' | 'edit' | 'reject';
  effective: StoredFeedbackDocument | null;
}

export interface FeedbackDraftView {
  id: string;
  attemptId: string;
  createdAt: string;
  aiDraft: StoredFeedbackDocument;
  preReview: StoredFeedbackDocument;
  reviews: FeedbackReviewView[];
}

export interface FeedbackStateView {
  target: { id: string; targetKey: string; kind: 'ordinary' | 'study' } | null;
  attempts: FeedbackAttemptView[];
  draft: FeedbackDraftView | null;
}

export class StaleReviewError extends Error {
  readonly latestRevision: number;

  constructor(latestRevision: number) {
    super('A newer review revision already exists.');
    this.name = 'StaleReviewError';
    this.latestRevision = latestRevision;
  }
}

export async function getTargetByKey(
  db: D1Database,
  targetKey: string,
): Promise<FeedbackTargetRow | null> {
  const row = await db
    .prepare(
      `SELECT id, target_key, kind, run_id, dataset_revision_id, dataset_submission_id,
              study_use, assignment_id, assignment_version_id, rubric_version_id,
              test_suite_version_id, evidence_projection_version, evidence_digest, created_at
       FROM feedback_targets WHERE target_key = ?`,
    )
    .bind(targetKey)
    .first<TargetDbRow>();
  return row === null ? null : toTargetRow(row);
}

/**
 * Creates or returns the stable target for a projection. A changed digest for
 * the same target key means the pinned evidence can no longer be reconstructed.
 */
export async function findOrCreateTarget(
  db: D1Database,
  projection: FeedbackTargetIdentity,
  now: string,
): Promise<FeedbackTargetRow> {
  const provenance = projection.provenance;
  await db
    .prepare(
      `INSERT INTO feedback_targets
         (id, target_key, kind, run_id, dataset_revision_id, dataset_submission_id,
          study_use, assignment_id, assignment_version_id, rubric_version_id,
          test_suite_version_id, evidence_projection_version, evidence_digest, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(target_key) DO NOTHING`,
    )
    .bind(
      crypto.randomUUID(),
      projection.targetKey,
      provenance.kind,
      provenance.kind === 'ordinary' ? provenance.runId : null,
      provenance.datasetRevisionId,
      provenance.datasetSubmissionId,
      provenance.studyUse,
      provenance.assignmentId,
      provenance.assignmentVersionId,
      provenance.rubricVersionId,
      provenance.testSuiteVersionId,
      projection.projectionVersion,
      projection.digest,
      now,
    )
    .run();

  const target = await getTargetByKey(db, projection.targetKey);
  if (target === null) throw new Error('The feedback target could not be persisted.');
  if (target.evidence_digest !== projection.digest) {
    throw new FeedbackTargetError(
      'evidence_changed',
      'The pinned feedback evidence changed and cannot be reconstructed.',
    );
  }
  return target;
}

export type ClaimResult =
  | { kind: 'claimed'; attemptId: string }
  | { kind: 'draft'; draftId: string }
  | { kind: 'active'; attemptId: string };

/**
 * Expires elapsed claims, then inserts the next claim only when the target has
 * no draft and no live generating attempt. The partial unique index makes a
 * concurrent loser return the winner's state without calling the provider.
 */
export async function claimAttempt(
  db: D1Database,
  targetId: string,
  actorId: string,
  configuration: {
    modelId: string;
    promptVersion: string;
    schemaVersion: string;
    leaseExpiresAt: string;
  },
  now: string,
): Promise<ClaimResult> {
  await expireTargetAttempts(db, targetId, now);

  const draft = await db
    .prepare('SELECT id FROM feedback_drafts WHERE target_id = ?')
    .bind(targetId)
    .first<{ id: string }>();
  if (draft !== null) return { kind: 'draft', draftId: draft.id };

  const attemptId = crypto.randomUUID();
  const result = await db
    .prepare(
      `INSERT INTO feedback_attempts
         (id, target_id, status, created_by, created_at, lease_expires_at, finished_at,
          model_id, prompt_version, schema_version,
          request_archive_status, response_archive_status)
       SELECT ?, ?, 'generating', ?, ?, ?, NULL, ?, ?, ?, 'not_required', 'none'
       WHERE NOT EXISTS (SELECT 1 FROM feedback_drafts WHERE target_id = ?)
         AND NOT EXISTS (
           SELECT 1 FROM feedback_attempts WHERE target_id = ? AND status = 'generating'
         )
       ON CONFLICT DO NOTHING`,
    )
    .bind(
      attemptId,
      targetId,
      actorId,
      now,
      configuration.leaseExpiresAt,
      configuration.modelId,
      configuration.promptVersion,
      configuration.schemaVersion,
      targetId,
      targetId,
    )
    .run();
  if ((result.meta.changes ?? 0) > 0) return { kind: 'claimed', attemptId };

  const existingDraft = await db
    .prepare('SELECT id FROM feedback_drafts WHERE target_id = ?')
    .bind(targetId)
    .first<{ id: string }>();
  if (existingDraft !== null) return { kind: 'draft', draftId: existingDraft.id };

  const active = await db
    .prepare(
      `SELECT id FROM feedback_attempts
       WHERE target_id = ? AND status = 'generating'
       ORDER BY created_at DESC LIMIT 1`,
    )
    .bind(targetId)
    .first<{ id: string }>();
  if (active === null) throw new Error('The feedback claim could not be established.');
  return { kind: 'active', attemptId: active.id };
}

export async function recordRequestArchive(
  db: D1Database,
  attemptId: string,
  archive: { key: string; sha256: string },
): Promise<void> {
  await db
    .prepare(
      `UPDATE feedback_attempts
       SET request_archive_key = ?, request_archive_sha256 = ?, request_archive_status = 'stored'
       WHERE id = ? AND status = 'generating'`,
    )
    .bind(archive.key, archive.sha256, attemptId)
    .run();
}

export async function markRequestArchiveFailed(
  db: D1Database,
  attemptId: string,
): Promise<void> {
  await db
    .prepare(
      `UPDATE feedback_attempts SET request_archive_status = 'failed'
       WHERE id = ? AND status = 'generating'`,
    )
    .bind(attemptId)
    .run();
}

export async function recordResponseArchive(
  db: D1Database,
  attemptId: string,
  archive: { key: string; sha256: string },
): Promise<void> {
  await db
    .prepare(
      `UPDATE feedback_attempts
       SET response_archive_key = ?, response_archive_sha256 = ?, response_archive_status = 'stored'
       WHERE id = ?`,
    )
    .bind(archive.key, archive.sha256, attemptId)
    .run();
}

export async function markResponseArchiveFailed(
  db: D1Database,
  attemptId: string,
): Promise<void> {
  await db
    .prepare(
      `UPDATE feedback_attempts SET response_archive_status = 'failed'
       WHERE id = ? AND response_archive_status = 'none'`,
    )
    .bind(attemptId)
    .run();
}

export async function finishAttemptFailure(
  db: D1Database,
  attemptId: string,
  failureCode: string,
  now: string,
): Promise<void> {
  await db
    .prepare(
      `UPDATE feedback_attempts
       SET status = 'failed', finished_at = ?, failure_code = ?
       WHERE id = ? AND status = 'generating'`,
    )
    .bind(now, failureCode, attemptId)
    .run();
}

/** Rechecks the live claim after slow preflight and archive work. */
export async function attemptIsLive(
  db: D1Database,
  attemptId: string,
  now: string,
): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS live FROM feedback_attempts
       WHERE id = ? AND status = 'generating' AND lease_expires_at > ?`,
    )
    .bind(attemptId, now)
    .first<{ live: number }>();
  return row !== null;
}

export async function recordAttemptProviderIds(
  db: D1Database,
  attemptId: string,
  ids: {
    providerModel: string | null;
    providerResponseId: string | null;
    providerRequestId: string | null;
  },
): Promise<void> {
  await db
    .prepare(
      `UPDATE feedback_attempts
       SET provider_model = ?, provider_response_id = ?, provider_request_id = ?
       WHERE id = ?`,
    )
    .bind(ids.providerModel, ids.providerResponseId, ids.providerRequestId, attemptId)
    .run();
}

/**
 * Publishes the immutable draft and marks the same still-live attempt succeeded
 * in one transaction. A late provider response after lease expiry inserts
 * nothing and updates nothing.
 */
export async function publishDraft(
  db: D1Database,
  attemptId: string,
  snapshots: { aiDraftJson: string; preReviewJson: string },
  now: string,
): Promise<boolean> {
  try {
    const results = await db.batch([
      db
        .prepare(
          `INSERT INTO feedback_drafts
             (id, target_id, attempt_id, ai_draft_json, pre_review_json, schema_version, created_at)
           SELECT ?, a.target_id, a.id, ?, ?, ?, ?
           FROM feedback_attempts a
           WHERE a.id = ? AND a.status = 'generating' AND a.lease_expires_at > ?
             AND NOT EXISTS (SELECT 1 FROM feedback_drafts WHERE target_id = a.target_id)
           ON CONFLICT DO NOTHING`,
        )
        .bind(
          crypto.randomUUID(),
          snapshots.aiDraftJson,
          snapshots.preReviewJson,
          FEEDBACK_SCHEMA_VERSION,
          now,
          attemptId,
          now,
        ),
      db
        .prepare(
          `UPDATE feedback_attempts SET status = 'succeeded', finished_at = ?
           WHERE id = ? AND status = 'generating' AND lease_expires_at > ?
             AND EXISTS (SELECT 1 FROM feedback_drafts WHERE attempt_id = ?)`,
        )
        .bind(now, attemptId, now, attemptId),
    ]);
    return (results[1]?.meta.changes ?? 0) > 0;
  } catch (error) {
    if (error instanceof Error && /UNIQUE constraint failed/.test(error.message)) {
      return false;
    }
    throw error;
  }
}

export async function expireTargetAttempts(
  db: D1Database,
  targetId: string,
  now: string,
): Promise<void> {
  await db
    .prepare(
      `UPDATE feedback_attempts
       SET status = 'failed', failure_code = 'lease_expired', finished_at = ?
       WHERE target_id = ? AND status = 'generating' AND lease_expires_at <= ?`,
    )
    .bind(now, targetId, now)
    .run();
}

/** Reconciles abandoned attempts from the scheduled handler. */
export async function expireFeedbackAttempts(db: D1Database, now: string): Promise<number> {
  const result = await db
    .prepare(
      `UPDATE feedback_attempts
       SET status = 'failed', failure_code = 'lease_expired', finished_at = ?
       WHERE status = 'generating' AND lease_expires_at <= ?`,
    )
    .bind(now, now)
    .run();
  return result.meta.changes ?? 0;
}

export async function loadFeedbackState(
  db: D1Database,
  targetId: string | null,
  now: string,
): Promise<FeedbackStateView> {
  if (targetId === null) return { target: null, attempts: [], draft: null };

  const target = await db
    .prepare(
      `SELECT id, target_key, kind, run_id, dataset_revision_id, dataset_submission_id,
              study_use, assignment_id, assignment_version_id, rubric_version_id,
              test_suite_version_id, evidence_projection_version, evidence_digest, created_at
       FROM feedback_targets WHERE id = ?`,
    )
    .bind(targetId)
    .first<TargetDbRow>();
  if (target === null) return { target: null, attempts: [], draft: null };

  const { results: attempts } = await db
    .prepare(
      `SELECT id, status, created_at, lease_expires_at, finished_at, model_id,
              prompt_version, schema_version, provider_model, provider_response_id,
              provider_request_id, failure_code, request_archive_status,
              response_archive_status
       FROM feedback_attempts WHERE target_id = ? ORDER BY created_at DESC, rowid DESC`,
    )
    .bind(targetId)
    .all<AttemptDbRow>();

  const draftRow = await db
    .prepare(
      `SELECT id, attempt_id, ai_draft_json, pre_review_json, schema_version, created_at
       FROM feedback_drafts WHERE target_id = ?`,
    )
    .bind(targetId)
    .first<DraftDbRow>();

  let draft: FeedbackDraftView | null = null;
  if (draftRow !== null) {
    const { results: reviews } = await db
      .prepare(
        `SELECT r.id, r.revision_number, r.actor_id, u.email, r.created_at,
                r.decision, r.effective_json
         FROM feedback_reviews r
         JOIN users u ON u.id = r.actor_id
         WHERE r.draft_id = ?
         ORDER BY r.revision_number`,
      )
      .bind(draftRow.id)
      .all<ReviewDbRow>();
    draft = {
      id: draftRow.id,
      attemptId: draftRow.attempt_id,
      createdAt: draftRow.created_at,
      aiDraft: parseDocument(draftRow.ai_draft_json),
      preReview: parseDocument(draftRow.pre_review_json),
      reviews: reviews.map((review) => ({
        id: review.id,
        revisionNumber: review.revision_number,
        actor: { id: review.actor_id, email: review.email },
        createdAt: review.created_at,
        decision: review.decision,
        effective:
          review.effective_json === null ? null : parseDocument(review.effective_json),
      })),
    };
  }

  return {
    target: { id: target.id, targetKey: target.target_key, kind: target.kind },
    attempts: attempts.map((attempt) => toAttemptView(attempt, now)),
    draft,
  };
}

export async function findDraftTarget(
  db: D1Database,
  draftId: string,
): Promise<{ id: string; targetId: string } | null> {
  const row = await db
    .prepare('SELECT id, target_id FROM feedback_drafts WHERE id = ?')
    .bind(draftId)
    .first<{ id: string; target_id: string }>();
  return row === null ? null : { id: row.id, targetId: row.target_id };
}

/**
 * Appends a review revision only when the expected revision is still the
 * latest. Returns the new revision number, or throws with the newer one.
 */
export async function insertReview(
  db: D1Database,
  input: {
    draftId: string;
    expectedRevision: number;
    actorId: string;
    decision: 'accept' | 'edit' | 'reject';
    effectiveJson: string | null;
    now: string;
  },
): Promise<number> {
  const nextRevision = input.expectedRevision + 1;
  const result = await db
    .prepare(
      `INSERT INTO feedback_reviews
         (id, draft_id, revision_number, actor_id, created_at, decision, effective_json)
       SELECT ?, ?, ?, ?, ?, ?, ?
       WHERE ? = (
         SELECT COALESCE(MAX(revision_number), 0)
         FROM feedback_reviews WHERE draft_id = ?
       )`,
    )
    .bind(
      crypto.randomUUID(),
      input.draftId,
      nextRevision,
      input.actorId,
      input.now,
      input.decision,
      input.effectiveJson,
      input.expectedRevision,
      input.draftId,
    )
    .run();
  if ((result.meta.changes ?? 0) > 0) return nextRevision;

  const latest = await db
    .prepare(
      'SELECT COALESCE(MAX(revision_number), 0) AS revision FROM feedback_reviews WHERE draft_id = ?',
    )
    .bind(input.draftId)
    .first<{ revision: number }>();
  throw new StaleReviewError(latest?.revision ?? 0);
}

function toTargetRow(row: TargetDbRow): FeedbackTargetRow {
  return {
    id: row.id,
    target_key: row.target_key,
    kind: row.kind,
    run_id: row.run_id,
    dataset_revision_id: row.dataset_revision_id,
    dataset_submission_id: row.dataset_submission_id,
    study_use: row.study_use,
    assignment_id: row.assignment_id,
    assignment_version_id: row.assignment_version_id,
    rubric_version_id: row.rubric_version_id,
    test_suite_version_id: row.test_suite_version_id,
    evidence_projection_version: row.evidence_projection_version,
    evidence_digest: row.evidence_digest,
    created_at: row.created_at,
  };
}

function toAttemptView(row: AttemptDbRow, now: string): FeedbackAttemptView {
  const leaseElapsed = row.status === 'generating' && row.lease_expires_at <= now;
  return {
    id: row.id,
    status: leaseElapsed ? 'failed' : row.status,
    leaseElapsed,
    createdAt: row.created_at,
    finishedAt: row.finished_at,
    modelId: row.model_id,
    promptVersion: row.prompt_version,
    schemaVersion: row.schema_version,
    providerModel: row.provider_model,
    providerResponseId: row.provider_response_id,
    providerRequestId: row.provider_request_id,
    failureCode: leaseElapsed ? 'lease_expired' : row.failure_code,
    requestArchiveStatus: row.request_archive_status,
    responseArchiveStatus: row.response_archive_status,
  };
}

function parseDocument(json: string): StoredFeedbackDocument {
  return JSON.parse(json) as StoredFeedbackDocument;
}
