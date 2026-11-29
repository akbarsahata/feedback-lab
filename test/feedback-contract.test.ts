import { describe, expect, it } from 'vitest';
import {
  FEEDBACK_JSON_SCHEMA,
  validateFeedbackForAssignment,
  type FeedbackDocument,
  type RubricCriterion,
} from '../src/feedback-contract';
import { splitSourceLines } from '../src/source-lines';

const RUBRIC: RubricCriterion[] = [
  { id: 'bounds', description: 'Inclusive bounds', expectedBehavior: 'Counts both endpoints.' },
  { id: 'single-pass', description: 'Single pass', expectedBehavior: 'Visits each value once.' },
];
const TESTS = [
  { id: 'both-bounds', outcomeAvailable: true },
  { id: 'interrupted', outcomeAvailable: false },
];

function document(overrides: Partial<FeedbackDocument['criteria'][number]>[] = []): FeedbackDocument {
  return {
    criteria: RUBRIC.map((criterion, index) => ({
      criterionId: criterion.id,
      finding: `Finding ${index}.`,
      nextStep: `Step ${index}.`,
      evidence: index === 0
        ? [{ kind: 'source' as const, startLine: 1, endLine: 2 }]
        : [{ kind: 'test' as const, testId: 'both-bounds', aspect: 'outcome' as const }],
      insufficiency: index === 0 ? 'The first line alone cannot show runtime errors.' : null,
      ...(overrides[index] ?? {}),
    })),
  };
}

describe('feedback contract', () => {
  it('declares explicit string types for Structured Outputs citation enums', () => {
    const [source, test] = FEEDBACK_JSON_SCHEMA.properties.criteria.items
      .properties.evidence.items.anyOf;
    expect(source.properties.kind).toEqual({ type: 'string', enum: ['source'] });
    expect(test.properties.kind).toEqual({ type: 'string', enum: ['test'] });
    expect(test.properties.aspect).toEqual({ type: 'string', enum: ['expectation', 'outcome'] });
  });

  it('accepts one ordered row per criterion with evidence and a gap note', () => {
    const result = validateFeedbackForAssignment(document(), RUBRIC, TESTS, 4);
    expect(result.ok).toBe(true);
  });

  it('rejects missing, duplicate, and reordered criteria', () => {
    const missing = document();
    missing.criteria.pop();
    expect(validateFeedbackForAssignment(missing, RUBRIC, TESTS, 4)).toMatchObject({
      ok: false,
      code: 'criteria_mismatch',
    });

    const duplicate = document();
    duplicate.criteria[1]!.criterionId = 'bounds';
    expect(validateFeedbackForAssignment(duplicate, RUBRIC, TESTS, 4)).toMatchObject({
      ok: false,
      code: 'criteria_mismatch',
    });

    const reordered = document();
    reordered.criteria.reverse();
    expect(validateFeedbackForAssignment(reordered, RUBRIC, TESTS, 4)).toMatchObject({
      ok: false,
      code: 'criteria_mismatch',
    });
  });

  it('rejects blank text and a row with neither evidence nor an insufficiency note', () => {
    expect(
      validateFeedbackForAssignment(document([{ finding: '   ' }]), RUBRIC, TESTS, 4),
    ).toMatchObject({ ok: false, code: 'invalid_shape' });

    expect(
      validateFeedbackForAssignment(document([{ evidence: [], insufficiency: null }]), RUBRIC, TESTS, 4),
    ).toMatchObject({ ok: false, code: 'invalid_shape' });

    expect(
      validateFeedbackForAssignment(document([{ evidence: [], insufficiency: 'No test ran.' }]), RUBRIC, TESTS, 4),
    ).toMatchObject({ ok: true });
  });

  it('rejects an unavailable outcome as support but allows its expectation and a note', () => {
    expect(
      validateFeedbackForAssignment(
        document([{}, { evidence: [{ kind: 'test', testId: 'interrupted', aspect: 'outcome' }] }]),
        RUBRIC,
        TESTS,
        4,
      ),
    ).toMatchObject({ ok: false, code: 'unavailable_outcome_reference' });

    expect(
      validateFeedbackForAssignment(
        document([{}, {
          evidence: [{ kind: 'test', testId: 'interrupted', aspect: 'expectation' }],
          insufficiency: 'The interrupted outcome could not be observed.',
        }]),
        RUBRIC,
        TESTS,
        4,
      ),
    ).toMatchObject({ ok: true });
  });

  it('allows generated out-of-bounds source locators only with a gap note', () => {
    const outOfBounds = document([{
      evidence: [{ kind: 'source', startLine: 9, endLine: 9 }],
      insufficiency: null,
    }]);
    expect(validateFeedbackForAssignment(outOfBounds, RUBRIC, TESTS, 4)).toMatchObject({
      ok: false,
      code: 'source_range_out_of_bounds',
    });
    expect(
      validateFeedbackForAssignment(outOfBounds, RUBRIC, TESTS, 4, {
        allowUnresolvedReferences: true,
      }),
    ).toMatchObject({ ok: false, code: 'invalid_shape' });
    expect(
      validateFeedbackForAssignment(
        document([{
          evidence: [{ kind: 'source', startLine: 9, endLine: 9 }],
          insufficiency: 'The cited range is outside the saved source.',
        }]),
        RUBRIC,
        TESTS,
        4,
        { allowUnresolvedReferences: true },
      ),
    ).toMatchObject({ ok: true });
  });

  it('rejects source ranges outside the submission or out of order', () => {
    expect(
      validateFeedbackForAssignment(
        document([{ evidence: [{ kind: 'source', startLine: 3, endLine: 9 }] }]),
        RUBRIC,
        TESTS,
        4,
      ),
    ).toMatchObject({ ok: false, code: 'source_range_out_of_bounds' });

    expect(
      validateFeedbackForAssignment(
        document([{ evidence: [{ kind: 'source', startLine: 3, endLine: 2 }] }]),
        RUBRIC,
        TESTS,
        4,
      ),
    ).toMatchObject({ ok: false, code: 'invalid_shape' });
  });

  it('leaves unknown test locators for display-time resolution only when allowed', () => {
    const unknown = document([{}, {
      evidence: [{ kind: 'test', testId: 'not-supplied', aspect: 'outcome' }],
      insufficiency: 'No supplied test covers this criterion.',
    }]);
    expect(validateFeedbackForAssignment(unknown, RUBRIC, TESTS, 4)).toMatchObject({
      ok: false,
      code: 'unknown_test_reference',
    });
    expect(
      validateFeedbackForAssignment(unknown, RUBRIC, TESTS, 4, {
        allowUnresolvedReferences: true,
      }),
    ).toMatchObject({ ok: true });
  });

  it('requires a gap note when no reference resolves', () => {
    const unresolvable = document([{}, {
      evidence: [{ kind: 'test', testId: 'not-supplied', aspect: 'outcome' }],
      insufficiency: null,
    }]);
    expect(
      validateFeedbackForAssignment(unresolvable, RUBRIC, TESTS, 4, {
        allowUnresolvedReferences: true,
      }),
    ).toMatchObject({ ok: false, code: 'invalid_shape' });

    expect(
      validateFeedbackForAssignment(
        document([{}, {
          evidence: [{ kind: 'test', testId: 'not-supplied', aspect: 'outcome' }],
          insufficiency: 'No supplied test exercises this criterion.',
        }]),
        RUBRIC,
        TESTS,
        4,
        { allowUnresolvedReferences: true },
      ),
    ).toMatchObject({ ok: true });
  });
});

describe('source line convention', () => {
  it('splits CRLF, CR, and LF and drops only the trailing empty line', () => {
    expect(splitSourceLines('a\r\nb\r\n')).toEqual(['a', 'b']);
    expect(splitSourceLines('a\rb')).toEqual(['a', 'b']);
    expect(splitSourceLines('a\nb\n\n')).toEqual(['a', 'b', '']);
    expect(splitSourceLines('\uFEFFx\ny')).toEqual(['\uFEFFx', 'y']);
    expect(splitSourceLines('')).toEqual(['']);
  });
});
