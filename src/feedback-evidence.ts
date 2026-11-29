import {
  getStudyFeedbackIdentity,
  getStudyFeedbackRecord,
  DatasetNotFoundError,
  type StudyUse,
} from './dataset-repository';
import type { RubricCriterion } from './feedback-contract';
import { canonicalJson } from './json';
import { listRubricCriteria } from './repository';
import {
  EXECUTION_OUTCOMES,
  type ExecutionTestStatus,
  type TestStatus,
} from './runs';
import { splitSourceLines } from './source-lines';
import { sha256Hex } from './upload';

/**
 * Bumped whenever the model-facing projection or its ordering changes. A saved
 * target records this value so a retry never silently falls back to newer data.
 */
export const FEEDBACK_PROJECTION_VERSION = 'feedback-evidence/v2';

/**
 * Limits for one projection. Source is already capped at 64 KiB by upload and a
 * suite at 100 tests, but recorded output can still be large. Resolving a
 * target above the evidence budget fails explicitly instead of dropping tests.
 */
export const FEEDBACK_MAX_EVIDENCE_BYTES = 512 * 1024;
export const FEEDBACK_MAX_REQUEST_BYTES = 640 * 1024;

export type FeedbackTarget =
  | { kind: 'ordinary'; runId: string }
  | {
      kind: 'study';
      revisionId: string;
      datasetSubmissionId: string;
      use: StudyUse;
    };

export type FeedbackTargetFailure =
  | 'not_found'
  | 'ineligible'
  | 'oversize'
  | 'evidence_changed';

export class FeedbackTargetError extends Error {
  readonly code: FeedbackTargetFailure;

  constructor(code: FeedbackTargetFailure, message: string) {
    super(message);
    this.name = 'FeedbackTargetError';
    this.code = code;
  }
}

/**
 * Carries enough identity to record an oversize preflight failure against the
 * stable target even though the bulk evidence was never loaded.
 */
export class FeedbackOversizeError extends FeedbackTargetError {
  readonly identity: FeedbackTargetIdentity;

  constructor(message: string, identity: FeedbackTargetIdentity) {
    super('oversize', message);
    this.name = 'FeedbackOversizeError';
    this.identity = identity;
  }
}

export interface FeedbackTestExpectation {
  argumentsJson: string | null;
  expectedReturnJson: string | null;
}

export type FeedbackTestOutcome =
  | {
      available: true;
      status: ExecutionTestStatus;
      actualReturnJson: string | null;
      stdout: string | null;
      stdoutLossy: boolean;
      outputTruncated: boolean;
      stderr: string;
      diagnostic: string | null;
    }
  | { available: false; status: 'infrastructure_failure' | 'not_run' };

export interface FeedbackTestView {
  id: string;
  position: number;
  expectation: FeedbackTestExpectation;
  outcome: FeedbackTestOutcome;
}

export interface FeedbackProvenance {
  kind: 'ordinary' | 'study';
  runId: string;
  assignmentId: string;
  assignmentVersionId: string;
  rubricVersionId: string;
  testSuiteVersionId: string;
  datasetRevisionId: string | null;
  datasetSubmissionId: string | null;
  studyUse: StudyUse | null;
}

export interface FeedbackModelInput {
  task: { title: string; description: string; entryPoint: string | null };
  rubric: RubricCriterion[];
  source: { text: string; lineCount: number };
  tests: {
    id: string;
    expectation: FeedbackTestExpectation;
    outcome:
      | {
          available: true;
          status: ExecutionTestStatus;
          actualReturnJson: string | null;
          stdout: string | null;
          stdoutLossy: boolean;
          outputTruncated: boolean;
          stderr: string;
          diagnostic: string | null;
        }
      | { available: false; status: 'infrastructure_failure' | 'not_run' };
  }[];
}

export interface FeedbackProjection extends FeedbackTargetIdentity {
  format: 'function';
  assignment: {
    title: string;
    description: string;
    entryPoint: string | null;
    rubric: RubricCriterion[];
  };
  source: string;
  lines: string[];
  tests: FeedbackTestView[];
  modelInput: FeedbackModelInput;
  modelInputJson: string;
}

/** The stable target identity available before bulk evidence is loaded. */
export interface FeedbackTargetIdentity {
  targetKey: string;
  projectionVersion: string;
  digest: string;
  provenance: FeedbackProvenance;
}

interface OrdinaryPreflightRow {
  id: string;
  status: 'queued' | 'running' | 'complete' | 'incomplete';
  format: 'function' | 'script';
  assignment_id: string;
  assignment_version_id: string;
  rubric_version_id: string;
  test_suite_version_id: string;
  dataset_attempt: number;
  source_bytes: number;
  metadata_bytes: number;
  evidence_bytes: number;
}

interface OrdinaryEvidenceRow {
  title: string;
  description: string;
  entry_point: string | null;
  source: ArrayBuffer;
}

interface OrdinaryTestRow {
  test_id: string;
  position: number;
  arguments_json: string | null;
  expected_return_json: string | null;
  status: TestStatus;
  actual_json: string | null;
  stdout: string | null;
  stdoutLossy: number;
  outputTruncated: number;
  stderr: string | null;
  diagnostic: string | null;
}

/**
 * Resolves the authoritative evidence for a feedback target. Eligibility,
 * format, and limits are decided here for every feedback operation; the web
 * handlers never implement their own policies.
 */
export async function resolveFeedbackProjection(
  db: D1Database,
  target: FeedbackTarget,
): Promise<FeedbackProjection> {
  const preflight = await loadPreflight(db, target);
  if (preflight.format !== 'function') {
    throw new FeedbackTargetError('not_found', 'Only function submissions can receive feedback.');
  }
  if (
    preflight.sourceBytes + preflight.metadataBytes + preflight.evidenceBytes
    > FEEDBACK_MAX_EVIDENCE_BYTES
  ) {
    throw new FeedbackOversizeError(
      'This evidence is larger than the feedback model can accept.',
      await oversizeIdentity(preflight.identity),
    );
  }

  if (target.kind === 'ordinary') {
    return finalizeProjection(await loadOrdinaryProjection(db, target.runId));
  }
  return finalizeProjection(await loadStudyProjection(db, target));
}

async function finalizeProjection(
  projection: FeedbackProjection,
): Promise<FeedbackProjection> {
  if (
    new TextEncoder().encode(projection.modelInputJson).byteLength
    > FEEDBACK_MAX_EVIDENCE_BYTES
  ) {
    throw new FeedbackOversizeError(
      'This evidence is larger than the feedback model can accept.',
      await oversizeIdentity(projection),
    );
  }
  return {
    ...projection,
    digest: await sha256Hex(new TextEncoder().encode(projection.modelInputJson)),
  };
}

async function oversizeIdentity(
  identity: FeedbackTargetIdentity,
): Promise<FeedbackTargetIdentity> {
  return {
    ...identity,
    digest: await sha256Hex(
      new TextEncoder().encode(
        `oversize:${identity.targetKey}:${identity.projectionVersion}`,
      ),
    ),
  };
}

async function loadPreflight(
  db: D1Database,
  target: FeedbackTarget,
): Promise<{
  identity: FeedbackTargetIdentity;
  format: 'function' | 'script';
  sourceBytes: number;
  metadataBytes: number;
  evidenceBytes: number;
}> {
  if (target.kind === 'study') {
    let identity;
    try {
      identity = await getStudyFeedbackIdentity(
        db,
        target.revisionId,
        target.use,
        target.datasetSubmissionId,
      );
    } catch (error) {
      if (error instanceof DatasetNotFoundError) {
        throw targetNotFound();
      }
      throw error;
    }
    if (identity.format !== 'function') throw targetNotFound();
    return {
      identity: {
        targetKey: `study:${target.revisionId}:${target.datasetSubmissionId}:${target.use}`,
        projectionVersion: FEEDBACK_PROJECTION_VERSION,
        digest: '',
        provenance: {
          kind: 'study',
          runId: identity.frozenRunId,
          assignmentId: identity.assignmentId,
          assignmentVersionId: identity.assignmentVersionId,
          rubricVersionId: identity.rubricVersionId,
          testSuiteVersionId: identity.testSuiteVersionId,
          datasetRevisionId: target.revisionId,
          datasetSubmissionId: target.datasetSubmissionId,
          studyUse: target.use,
        },
      },
      format: identity.format,
      sourceBytes: identity.sourceBytes,
      metadataBytes: identity.metadataBytes,
      evidenceBytes: identity.evidenceBytes,
    };
  }

  const row = await db
    .prepare(
      `SELECT r.id, r.status, v.format, r.assignment_id, r.assignment_version_id,
              r.rubric_version_id, r.test_suite_version_id,
              EXISTS (SELECT 1 FROM dataset_attempts a WHERE a.run_id = r.id) AS dataset_attempt,
              length(s.source) AS source_bytes,
              length(CAST(v.title AS BLOB)) + length(CAST(v.description AS BLOB))
                + COALESCE(length(CAST(v.entry_point AS BLOB)), 0)
                + (SELECT COALESCE(SUM(
                    length(CAST(rc.criterion_id AS BLOB))
                    + length(CAST(rc.description AS BLOB))
                    + length(CAST(rc.expected_behavior AS BLOB))), 0)
                   FROM rubric_criteria rc
                   WHERE rc.rubric_version_id = v.rubric_version_id) AS metadata_bytes,
              (SELECT COALESCE(SUM(
                  COALESCE(length(CAST(t.arguments_json AS BLOB)), 0)
                  + COALESCE(length(CAST(t.expected_return_json AS BLOB)), 0)
                  + COALESCE(length(CAST(tr.actual_json AS BLOB)), 0)
                  + COALESCE(length(CAST(tr.stdout AS BLOB)), 0)
                  + COALESCE(length(CAST(tr.stderr AS BLOB)), 0)
                  + COALESCE(length(CAST(tr.diagnostic AS BLOB)), 0)), 0)
               FROM tests t
               JOIN test_results tr ON tr.run_id = r.id AND tr.test_id = t.test_id
               WHERE t.test_suite_version_id = r.test_suite_version_id) AS evidence_bytes
       FROM test_runs r
       JOIN submission_versions s ON s.id = r.submission_id
       JOIN assignment_versions v ON v.id = r.assignment_version_id
       WHERE r.id = ?`,
    )
    .bind(target.runId)
    .first<OrdinaryPreflightRow>();
  if (row === null) throw targetNotFound();
  if (row.dataset_attempt === 1) throw targetNotFound();
  if (row.status !== 'complete' && row.status !== 'incomplete') {
    throw new FeedbackTargetError(
      'ineligible',
      'Feedback is available after the run completes or the app confirms an outage.',
    );
  }
  return {
    identity: {
      targetKey: `ordinary:${target.runId}`,
      projectionVersion: FEEDBACK_PROJECTION_VERSION,
      digest: '',
      provenance: {
        kind: 'ordinary',
        runId: target.runId,
        assignmentId: row.assignment_id,
        assignmentVersionId: row.assignment_version_id,
        rubricVersionId: row.rubric_version_id,
        testSuiteVersionId: row.test_suite_version_id,
        datasetRevisionId: null,
        datasetSubmissionId: null,
        studyUse: null,
      },
    },
    format: row.format,
    sourceBytes: row.source_bytes,
    metadataBytes: row.metadata_bytes,
    evidenceBytes: row.evidence_bytes,
  };
}

async function loadOrdinaryProjection(
  db: D1Database,
  runId: string,
): Promise<FeedbackProjection> {
  const run = await db
    .prepare(
      `SELECT r.assignment_id, r.assignment_version_id, r.rubric_version_id,
              r.test_suite_version_id, v.title, v.description, v.entry_point, s.source
       FROM test_runs r
       JOIN submission_versions s ON s.id = r.submission_id
       JOIN assignment_versions v ON v.id = r.assignment_version_id
       WHERE r.id = ?`,
    )
    .bind(runId)
    .first<{
      assignment_id: string;
      assignment_version_id: string;
      rubric_version_id: string;
      test_suite_version_id: string;
      title: string;
      description: string;
      entry_point: string | null;
      source: ArrayBuffer;
    }>();
  if (run === null) throw targetNotFound();

  const [criteria, tests] = await Promise.all([
    listRubricCriteria(db, run.rubric_version_id),
    db
      .prepare(
        `SELECT t.test_id, t.position, t.arguments_json, t.expected_return_json,
                tr.status, tr.actual_json, tr.stdout, tr.stderr, tr.diagnostic,
                tr.stdout_lossy AS stdoutLossy, tr.output_truncated AS outputTruncated
         FROM test_runs r
         JOIN tests t ON t.test_suite_version_id = r.test_suite_version_id
         JOIN test_results tr ON tr.run_id = r.id AND tr.test_id = t.test_id
         WHERE r.id = ?
         ORDER BY t.position`,
      )
      .bind(runId)
      .all<OrdinaryTestRow>(),
  ]);

  return buildProjection({
    targetKey: `ordinary:${runId}`,
    provenance: {
      kind: 'ordinary',
      runId,
      assignmentId: run.assignment_id,
      assignmentVersionId: run.assignment_version_id,
      rubricVersionId: run.rubric_version_id,
      testSuiteVersionId: run.test_suite_version_id,
      datasetRevisionId: null,
      datasetSubmissionId: null,
      studyUse: null,
    },
    assignment: {
      title: run.title,
      description: run.description,
      entryPoint: run.entry_point,
      rubric: criteria,
    },
    source: decodeSource(run.source),
    tests: tests.results.map(mapTestRow),
  });
}

async function loadStudyProjection(
  db: D1Database,
  target: Extract<FeedbackTarget, { kind: 'study' }>,
): Promise<FeedbackProjection> {
  let record;
  try {
    record = await getStudyFeedbackRecord(
      db,
      target.revisionId,
      target.use,
      target.datasetSubmissionId,
    );
  } catch (error) {
    if (error instanceof DatasetNotFoundError) throw targetNotFound();
    throw error;
  }
  if (record.format !== 'function') throw targetNotFound();

  return buildProjection({
    targetKey: `study:${target.revisionId}:${target.datasetSubmissionId}:${target.use}`,
    provenance: {
      kind: 'study',
      runId: record.frozenRunId,
      assignmentId: record.assignmentId,
      assignmentVersionId: record.assignmentVersionId,
      rubricVersionId: record.rubricVersionId,
      testSuiteVersionId: record.testSuiteVersionId,
      datasetRevisionId: target.revisionId,
      datasetSubmissionId: target.datasetSubmissionId,
      studyUse: target.use,
    },
    assignment: record.assignment,
    source: record.source,
    tests: record.tests.map(mapTestRow),
  });
}

function mapTestRow(row: {
  test_id?: string;
  id?: string;
  position?: number;
  arguments_json?: string | null;
  argumentsJson?: string | null;
  expected_return_json?: string | null;
  expectedReturnJson?: string | null;
  status: TestStatus;
  actual_json?: string | null;
  actualJson?: string | null;
  stdout: string | null;
  stdoutLossy: number;
  outputTruncated: number;
  stderr: string | null;
  diagnostic: string | null;
}): FeedbackTestView {
  const id = row.test_id ?? row.id ?? '';
  const argumentsJson = row.arguments_json ?? row.argumentsJson ?? null;
  const expectedReturnJson = row.expected_return_json ?? row.expectedReturnJson ?? null;
  const actualReturnJson = row.actual_json ?? row.actualJson ?? null;
  return {
    id,
    position: row.position ?? 0,
    expectation: { argumentsJson, expectedReturnJson },
    outcome: outcomeFor(row.status, actualReturnJson, row),
  };
}

function outcomeFor(
  status: TestStatus,
  actualReturnJson: string | null,
  row: Pick<OrdinaryTestRow, 'stdout' | 'stderr' | 'diagnostic' | 'stdoutLossy' | 'outputTruncated'>,
): FeedbackTestOutcome {
  if (EXECUTION_OUTCOMES.has(status)) {
    return {
      available: true,
      status: status as ExecutionTestStatus,
      actualReturnJson,
      stdout: row.stdout,
      stdoutLossy: row.stdoutLossy === 1,
      outputTruncated: row.outputTruncated === 1,
      stderr: row.stderr ?? '',
      diagnostic: row.diagnostic,
    };
  }
  return {
    available: false,
    status: status === 'infrastructure_failure' ? 'infrastructure_failure' : 'not_run',
  };
}

function buildProjection(input: {
  targetKey: string;
  provenance: FeedbackProvenance;
  assignment: {
    title: string;
    description: string;
    entryPoint: string | null;
    rubric: RubricCriterion[];
  };
  source: string;
  tests: FeedbackTestView[];
}): FeedbackProjection {
  const lines = splitSourceLines(input.source);
  const modelInput: FeedbackModelInput = {
    task: {
      title: input.assignment.title,
      description: input.assignment.description,
      entryPoint: input.assignment.entryPoint,
    },
    rubric: input.assignment.rubric.map((criterion) => ({
      id: criterion.id,
      description: criterion.description,
      expectedBehavior: criterion.expectedBehavior,
    })),
    source: { text: input.source, lineCount: lines.length },
    tests: input.tests.map((test) => ({
      id: test.id,
      expectation: test.expectation,
      outcome: test.outcome.available
        ? {
            available: true,
            status: test.outcome.status,
            actualReturnJson: test.outcome.actualReturnJson,
             stdout: test.outcome.stdout,
             stdoutLossy: test.outcome.stdoutLossy,
             outputTruncated: test.outcome.outputTruncated,
            stderr: test.outcome.stderr,
            diagnostic: test.outcome.diagnostic,
          }
        : { available: false, status: test.outcome.status },
    })),
  };
  const modelInputJson = canonicalJson(modelInput);
  return {
    targetKey: input.targetKey,
    projectionVersion: FEEDBACK_PROJECTION_VERSION,
    digest: '',
    provenance: input.provenance,
    format: 'function',
    assignment: input.assignment,
    source: input.source,
    lines,
    tests: input.tests,
    modelInput,
    modelInputJson,
  };
}


function decodeSource(bytes: ArrayBuffer): string {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(new Uint8Array(bytes));
}

function targetNotFound(): FeedbackTargetError {
  return new FeedbackTargetError('not_found', 'That submission cannot receive feedback.');
}
