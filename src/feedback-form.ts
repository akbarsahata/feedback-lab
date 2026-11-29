import type {
  EvidenceReference,
  FeedbackDocument,
  RubricCriterion,
} from './feedback-contract';

/** Shared field names for the edit form and its parser. */
export function criterionFieldName(index: number, field: string): string {
  return `criteria[${index}][${field}]`;
}

/**
 * Rebuilds the submitted edit document from the pinned rubric. Criterion IDs
 * come from the rubric, never from the form. Every source range and test
 * reference the reviewer submitted is retained; invalid numbers become
 * unreachable values so schema validation reports a correction instead of
 * silently dropping a citation.
 */
export function parseFeedbackEditForm(
  form: FormData,
  rubric: RubricCriterion[],
): FeedbackDocument {
  const criteria = [];
  for (let index = 0; index < rubric.length; index += 1) {
    const name = (field: string) => criterionFieldName(index, field);
    const evidence: EvidenceReference[] = [];

    const starts = form.getAll(name('sourceStart'));
    const ends = form.getAll(name('sourceEnd'));
    const ranges = Math.max(starts.length, ends.length);
    for (let range = 0; range < ranges; range += 1) {
      const startText = stringAt(starts, range).trim();
      const endText = stringAt(ends, range).trim();
      if (startText === '' && endText === '') continue;
      evidence.push({
        kind: 'source',
        startLine: parseLine(startText),
        endLine: parseLine(endText),
      });
    }

    for (const value of form.getAll(name('testRef'))) {
      if (typeof value !== 'string') continue;
      const separator = value.lastIndexOf('|');
      if (separator <= 0) continue;
      const testId = value.slice(0, separator);
      const aspect = value.slice(separator + 1);
      if (aspect !== 'expectation' && aspect !== 'outcome') continue;
      evidence.push({ kind: 'test', testId, aspect });
    }

    const insufficiency = formString(form, name('insufficiency')).trim();
    criteria.push({
      criterionId: rubric[index]?.id ?? '',
      finding: formString(form, name('finding')),
      nextStep: formString(form, name('nextStep')),
      evidence,
      insufficiency: insufficiency === '' ? null : insufficiency,
    });
  }
  return { criteria } as FeedbackDocument;
}

function stringAt(values: unknown[], index: number): string {
  const value = values[index];
  return typeof value === 'string' ? value : '';
}

function parseLine(value: string): number {
  if (!/^\d+$/.test(value)) return Number.NaN;
  return Number.parseInt(value, 10);
}

function formString(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === 'string' ? value : '';
}
