-- Issue #16: record which provider profile produced each feedback attempt.
--
-- Existing attempts were all generated through OpenAI. The defaults backfill
-- those rows; the claim path writes the resolved values explicitly for every
-- new attempt, so a default never decides provenance for new work.

ALTER TABLE feedback_attempts ADD COLUMN provider_id TEXT NOT NULL DEFAULT 'openai';
ALTER TABLE feedback_attempts ADD COLUMN provider_endpoint TEXT NOT NULL
  DEFAULT 'https://api.openai.com/v1/responses';
ALTER TABLE feedback_attempts ADD COLUMN reasoning_effort TEXT;
