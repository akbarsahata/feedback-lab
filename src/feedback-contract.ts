import { z } from 'zod';

/**
 * Versioned contract for a canonical AI feedback draft. Generated snapshots and
 * human edits share this shape; #6 owns deeper reference verification.
 */
export const FEEDBACK_SCHEMA_VERSION = 'direct-feedback/v1';
export const MAX_FEEDBACK_CRITERIA = 100;
export const MAX_FINDING_CHARS = 2000;
export const MAX_NEXT_STEP_CHARS = 1000;
export const MAX_INSUFFICIENCY_CHARS = 1000;
export const MAX_EVIDENCE_REFERENCES = 8;
export const MAX_CRITERION_ID_CHARS = 120;
export const MAX_TEST_ID_CHARS = 120;
export const MAX_SNAPSHOT_BYTES = 256 * 1024;

function nonBlankText(max: number) {
  return z
    .string()
    .max(max)
    .refine((value) => value.trim() !== '', 'Enter a nonblank value.');
}

const sourceReferenceSchema = z
  .object({
    kind: z.literal('source'),
    startLine: z.number().int().positive(),
    endLine: z.number().int().positive(),
  })
  .strict()
  .refine(
    (reference) => reference.endLine >= reference.startLine,
    'A source range must be positive, ordered, and inclusive.',
  );

const testReferenceSchema = z
  .object({
    kind: z.literal('test'),
    testId: z.string().min(1).max(MAX_TEST_ID_CHARS),
    aspect: z.enum(['expectation', 'outcome']),
  })
  .strict();

export const evidenceReferenceSchema = z.discriminatedUnion('kind', [
  sourceReferenceSchema,
  testReferenceSchema,
]);

export const criterionFeedbackSchema = z
  .object({
    criterionId: z.string().min(1).max(MAX_CRITERION_ID_CHARS),
    finding: nonBlankText(MAX_FINDING_CHARS),
    nextStep: nonBlankText(MAX_NEXT_STEP_CHARS),
    evidence: z.array(evidenceReferenceSchema).max(MAX_EVIDENCE_REFERENCES),
    insufficiency: nonBlankText(MAX_INSUFFICIENCY_CHARS).nullable(),
  })
  .strict()
  .superRefine((row, context) => {
    if (row.evidence.length === 0 && row.insufficiency === null) {
      context.addIssue({
        code: 'custom',
        message: 'Add evidence or an insufficiency note explaining what is unknown.',
        path: ['insufficiency'],
      });
    }
  });

export const feedbackDocumentSchema = z
  .object({
    criteria: z.array(criterionFeedbackSchema).min(1).max(MAX_FEEDBACK_CRITERIA),
  })
  .strict();

export type EvidenceReference = z.infer<typeof evidenceReferenceSchema>;
export type SourceReference = z.infer<typeof sourceReferenceSchema>;
export type TestReference = z.infer<typeof testReferenceSchema>;
export type CriterionFeedback = z.infer<typeof criterionFeedbackSchema>;
export type FeedbackDocument = z.infer<typeof feedbackDocumentSchema>;

export interface RubricCriterion {
  id: string;
  description: string;
  expectedBehavior: string;
}

export interface TestAvailability {
  id: string;
  outcomeAvailable: boolean;
}

export type FeedbackValidationCode =
  | 'invalid_shape'
  | 'snapshot_too_large'
  | 'criteria_mismatch'
  | 'source_range_out_of_bounds'
  | 'unknown_test_reference'
  | 'unavailable_outcome_reference';

export interface FeedbackValidationOptions {
  /**
   * Model output may contain well-formed locators that do not resolve against
   * the supplied evidence (#6 owns repair). Human edits must only use
   * references that actually exist.
   */
  allowUnresolvedReferences?: boolean;
}

export type FeedbackValidation =
  | { ok: true; feedback: FeedbackDocument }
  | { ok: false; code: FeedbackValidationCode; message: string };

/**
 * Validates a parsed feedback document against the pinned rubric and evidence.
 * Exactly one row per criterion, in rubric order, is required. A row whose
 * references all fail to resolve must explain the gap in an insufficiency note.
 */
export function validateFeedbackForAssignment(
  value: unknown,
  rubric: RubricCriterion[],
  tests: TestAvailability[],
  sourceLineCount: number,
  options: FeedbackValidationOptions = {},
): FeedbackValidation {
  const allowUnresolved = options.allowUnresolvedReferences === true;
  const parsed = feedbackDocumentSchema.safeParse(value);
  if (!parsed.success) {
    return { ok: false, code: 'invalid_shape', message: 'The feedback shape is invalid.' };
  }
  const feedback = parsed.data;

  if (feedback.criteria.length !== rubric.length) {
    return {
      ok: false,
      code: 'criteria_mismatch',
      message: 'Feedback must contain exactly one row for every rubric criterion.',
    };
  }

  const availability = new Map(tests.map((test) => [test.id, test.outcomeAvailable]));
  for (const [index, criterion] of feedback.criteria.entries()) {
    const expected = rubric[index];
    if (expected === undefined || criterion.criterionId !== expected.id) {
      return {
        ok: false,
        code: 'criteria_mismatch',
        message: 'Feedback rows must follow the pinned rubric order without duplicates.',
      };
    }
    let resolvable = false;
    for (const reference of criterion.evidence) {
      if (reference.kind === 'source') {
        const inBounds = reference.startLine <= sourceLineCount
          && reference.endLine <= sourceLineCount;
        if (!inBounds && !allowUnresolved) {
          return {
            ok: false,
            code: 'source_range_out_of_bounds',
            message: 'A source reference points past the end of the submitted source.',
          };
        }
        if (inBounds) resolvable = true;
        continue;
      }
      const available = availability.get(reference.testId);
      if (available === undefined && !allowUnresolved) {
        return {
          ok: false,
          code: 'unknown_test_reference',
          message: 'A test reference is not part of the supplied evidence.',
        };
      }
      if (available !== undefined && (reference.aspect === 'expectation' || available)) {
        resolvable = true;
        continue;
      }
      if (available === false && reference.aspect === 'outcome') {
        return {
          ok: false,
          code: 'unavailable_outcome_reference',
          message: 'An unavailable test outcome cannot support an observed-behaviour claim.',
        };
      }
    }
    if (!resolvable && criterion.insufficiency === null) {
      return {
        ok: false,
        code: 'invalid_shape',
        message: 'A row with no available reference must explain what remains unknown.',
      };
    }
  }

  const bytes = new TextEncoder().encode(JSON.stringify(feedback)).byteLength;
  if (bytes > MAX_SNAPSHOT_BYTES) {
    return {
      ok: false,
      code: 'snapshot_too_large',
      message: 'The feedback snapshot is too large to store.',
    };
  }

  return { ok: true, feedback };
}

/**
 * JSON Schema sent to the Responses API with `strict` Structured Outputs. Every
 * object field is required so the provider cannot silently omit a placeholder.
 */
export const FEEDBACK_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['criteria'],
  properties: {
    criteria: {
      type: 'array',
      minItems: 1,
      maxItems: MAX_FEEDBACK_CRITERIA,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['criterionId', 'finding', 'nextStep', 'evidence', 'insufficiency'],
        properties: {
          criterionId: { type: 'string', minLength: 1, maxLength: MAX_CRITERION_ID_CHARS },
          finding: { type: 'string', minLength: 1, maxLength: MAX_FINDING_CHARS },
          nextStep: { type: 'string', minLength: 1, maxLength: MAX_NEXT_STEP_CHARS },
          insufficiency: {
            anyOf: [
              { type: 'string', minLength: 1, maxLength: MAX_INSUFFICIENCY_CHARS },
              { type: 'null' },
            ],
          },
          evidence: {
            type: 'array',
            maxItems: MAX_EVIDENCE_REFERENCES,
            items: {
              anyOf: [
                {
                  type: 'object',
                  additionalProperties: false,
                  required: ['kind', 'startLine', 'endLine'],
                  properties: {
                    kind: { const: 'source' },
                    startLine: { type: 'integer', minimum: 1 },
                    endLine: { type: 'integer', minimum: 1 },
                  },
                },
                {
                  type: 'object',
                  additionalProperties: false,
                  required: ['kind', 'testId', 'aspect'],
                  properties: {
                    kind: { const: 'test' },
                    testId: { type: 'string', minLength: 1, maxLength: MAX_TEST_ID_CHARS },
                    aspect: { enum: ['expectation', 'outcome'] },
                  },
                },
              ],
            },
          },
        },
      },
    },
  },
} as const;
