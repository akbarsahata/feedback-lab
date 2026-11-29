-- Feedback Lab schema for issue #5: direct AI feedback targets, generation
-- attempts, immutable drafts, and append-only review revisions.
--
-- Raw provider requests and unusable responses live in R2, never in D1. Run,
-- dataset, and assignment records are referenced rather than copied so a saved
-- target keeps pointing at the exact evidence it was generated from.

CREATE TABLE feedback_targets (
  id TEXT PRIMARY KEY,
  target_key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('ordinary', 'study')),
  run_id TEXT REFERENCES test_runs(id),
  dataset_revision_id TEXT REFERENCES dataset_revisions(id),
  dataset_submission_id TEXT REFERENCES dataset_submissions(id),
  study_use TEXT CHECK (study_use IN ('pilot', 'main')),
  assignment_id TEXT NOT NULL REFERENCES assignments(id),
  assignment_version_id TEXT NOT NULL REFERENCES assignment_versions(id),
  rubric_version_id TEXT NOT NULL REFERENCES rubric_versions(id),
  test_suite_version_id TEXT NOT NULL REFERENCES test_suite_versions(id),
  evidence_projection_version TEXT NOT NULL,
  evidence_digest TEXT NOT NULL,
  created_at TEXT NOT NULL,
  CHECK (
    (kind = 'ordinary' AND run_id IS NOT NULL
      AND dataset_revision_id IS NULL AND dataset_submission_id IS NULL
      AND study_use IS NULL)
    OR
    (kind = 'study' AND run_id IS NULL
      AND dataset_revision_id IS NOT NULL AND dataset_submission_id IS NOT NULL
      AND study_use IS NOT NULL)
  )
);

CREATE INDEX feedback_targets_run ON feedback_targets(run_id);
CREATE INDEX feedback_targets_study
  ON feedback_targets(dataset_revision_id, dataset_submission_id, study_use);

CREATE TABLE feedback_attempts (
  id TEXT PRIMARY KEY,
  target_id TEXT NOT NULL REFERENCES feedback_targets(id),
  status TEXT NOT NULL CHECK (status IN ('generating', 'failed', 'succeeded')),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  lease_expires_at TEXT NOT NULL,
  finished_at TEXT,
  model_id TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  schema_version TEXT NOT NULL,
  provider_model TEXT,
  provider_response_id TEXT,
  provider_request_id TEXT,
  failure_code TEXT,
  request_archive_key TEXT,
  request_archive_sha256 TEXT,
  request_archive_status TEXT NOT NULL
    CHECK (request_archive_status IN ('not_required', 'stored', 'failed')),
  response_archive_key TEXT,
  response_archive_sha256 TEXT,
  response_archive_status TEXT NOT NULL
    CHECK (response_archive_status IN ('none', 'stored', 'failed')),
  CHECK (
    (status = 'generating' AND finished_at IS NULL)
    OR (status IN ('failed', 'succeeded') AND finished_at IS NOT NULL)
  )
);

-- One live claim per target, and one successful attempt per target. A loser in
-- a concurrent generation race sees this constraint and never calls the model.
CREATE UNIQUE INDEX feedback_attempts_live
  ON feedback_attempts(target_id) WHERE status IN ('generating', 'succeeded');
CREATE INDEX feedback_attempts_target_created
  ON feedback_attempts(target_id, created_at DESC);
CREATE INDEX feedback_attempts_lease
  ON feedback_attempts(status, lease_expires_at);

CREATE TABLE feedback_drafts (
  id TEXT PRIMARY KEY,
  target_id TEXT NOT NULL UNIQUE REFERENCES feedback_targets(id),
  attempt_id TEXT NOT NULL UNIQUE REFERENCES feedback_attempts(id),
  ai_draft_json TEXT NOT NULL CHECK (length(ai_draft_json) <= 262144),
  pre_review_json TEXT NOT NULL CHECK (length(pre_review_json) <= 262144),
  schema_version TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE feedback_reviews (
  id TEXT PRIMARY KEY,
  draft_id TEXT NOT NULL REFERENCES feedback_drafts(id),
  revision_number INTEGER NOT NULL CHECK (revision_number > 0),
  actor_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('accept', 'edit', 'reject')),
  effective_json TEXT CHECK (effective_json IS NULL OR length(effective_json) <= 262144),
  UNIQUE (draft_id, revision_number),
  CHECK (
    (decision = 'reject' AND effective_json IS NULL)
    OR (decision IN ('accept', 'edit') AND effective_json IS NOT NULL)
  )
);

CREATE INDEX feedback_reviews_draft
  ON feedback_reviews(draft_id, revision_number);
