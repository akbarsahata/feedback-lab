import type { StudyUse } from './dataset-repository';

/**
 * One place for feedback URLs so page rendering and route handling cannot
 * disagree about where `use` and notices belong.
 */
export function ordinaryFeedbackPath(runId: string): string {
  return `/runs/${runId}/feedback`;
}

export function studyFeedbackPath(revisionId: string, submissionId: string): string {
  return `/datasets/${revisionId}/study/feedback/${submissionId}`;
}

export function feedbackQuery(use: StudyUse | null): string {
  return use === null ? '' : `?use=${use}`;
}

export function feedbackGenerationPath(basePath: string, use: StudyUse | null): string {
  return `${basePath}${feedbackQuery(use)}`;
}

export function feedbackReviewPath(basePath: string, use: StudyUse | null): string {
  return `${basePath}/review${feedbackQuery(use)}`;
}

export function feedbackNoticePath(
  basePath: string,
  use: StudyUse | null,
  notice: string,
): string {
  return use === null
    ? `${basePath}?notice=${notice}`
    : `${basePath}?use=${use}&notice=${notice}`;
}

export function feedbackPathFor(provenance: {
  kind: 'ordinary' | 'study';
  runId: string;
  datasetRevisionId: string | null;
  datasetSubmissionId: string | null;
}): string {
  if (
    provenance.kind === 'study'
    && provenance.datasetRevisionId !== null
    && provenance.datasetSubmissionId !== null
  ) {
    return studyFeedbackPath(provenance.datasetRevisionId, provenance.datasetSubmissionId);
  }
  return ordinaryFeedbackPath(provenance.runId);
}
