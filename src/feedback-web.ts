import { authenticatedPostError, type SessionUser } from './auth';
import {
  DatasetNotFoundError,
  listStudyCases,
  type StudyCaseSummary,
  type StudyUse,
} from './dataset-repository';
import type { EvidenceReference, RubricCriterion } from './feedback-contract';
import {
  FeedbackOversizeError,
  FeedbackTargetError,
  type FeedbackTarget,
} from './feedback-evidence';
import {
  appendFeedbackReview,
  feedbackDepsFromEnv,
  FeedbackValidationError,
  generateFeedback,
  readFeedback,
  StaleReviewError,
  type FeedbackDeps,
  type FeedbackView,
} from './feedback';
import { feedbackPage, studyFeedbackPickerPage, type FeedbackNotice } from './feedback-pages';
import type { FeedbackDocument } from './feedback-contract';
import { formString } from './forms';
import { requireResearcher } from './guard';
import { messagePage } from './html';
import { htmlResponse, methodNotAllowed, redirect } from './http';

const ORDINARY_PATH = /^\/runs\/([^/]+)\/feedback$/;
const ORDINARY_REVIEW_PATH = /^\/runs\/([^/]+)\/feedback\/review$/;
const STUDY_PICKER_PATH = /^\/datasets\/([^/]+)\/study\/feedback$/;
const STUDY_DETAIL_PATH = /^\/datasets\/([^/]+)\/study\/feedback\/([^/]+)$/;
const STUDY_REVIEW_PATH = /^\/datasets\/([^/]+)\/study\/feedback\/([^/]+)\/review$/;

/**
 * Feedback routes. Registered before the generic run and dataset HTML handlers
 * so their path prefixes cannot swallow these pages.
 */
export async function handleFeedbackHtml(
  request: Request,
  env: Env,
  path: string,
  deps: FeedbackDeps = feedbackDepsFromEnv(env),
): Promise<Response | null> {
  const ordinary = ORDINARY_PATH.exec(path);
  const ordinaryReview = ORDINARY_REVIEW_PATH.exec(path);
  const studyPicker = STUDY_PICKER_PATH.exec(path);
  const studyDetail = STUDY_DETAIL_PATH.exec(path);
  const studyReview = STUDY_REVIEW_PATH.exec(path);
  if (
    ordinary === null && ordinaryReview === null && studyPicker === null
    && studyDetail === null && studyReview === null
  ) {
    return null;
  }

  const guarded = await requireResearcher(request, env, 'html');
  if (!guarded.ok) return guarded.response;
  const session = guarded.session;

  try {
    if (ordinary !== null) {
      return await ordinaryPage(request, session, deps, ordinary[1] as string);
    }
    if (ordinaryReview !== null) {
      return await ordinaryReviewAction(request, session, deps, ordinaryReview[1] as string);
    }
    if (studyPicker !== null) {
      return await studyPickerPage(request, session, env, studyPicker[1] as string);
    }
    if (studyReview !== null) {
      return await studyReviewAction(
        request,
        session,
        deps,
        studyReview[1] as string,
        studyReview[2] as string,
      );
    }
    return await studyDetailPage(
      request,
      session,
      deps,
      studyDetail![1] as string,
      studyDetail![2] as string,
    );
  } catch (error) {
    return feedbackErrorPage(session, error);
  }
}

async function ordinaryPage(
  request: Request,
  session: SessionUser,
  deps: FeedbackDeps,
  runId: string,
): Promise<Response> {
  const target: FeedbackTarget = { kind: 'ordinary', runId };
  if (request.method === 'GET') {
    return renderFeedback(request, session, deps, target, {
      backHref: `/runs/${runId}`,
      backLabel: 'Test run',
    });
  }
  if (request.method !== 'POST') return methodNotAllowed('GET, POST');
  return generateAndRedirect(request, session, deps, target, `/runs/${runId}/feedback`);
}

async function ordinaryReviewAction(
  request: Request,
  session: SessionUser,
  deps: FeedbackDeps,
  runId: string,
): Promise<Response> {
  if (request.method !== 'POST') return methodNotAllowed('POST');
  const target: FeedbackTarget = { kind: 'ordinary', runId };
  return review(request, session, deps, target, {
    backHref: `/runs/${runId}`,
    backLabel: 'Test run',
    detailPath: `/runs/${runId}/feedback`,
  });
}

async function studyDetailPage(
  request: Request,
  session: SessionUser,
  deps: FeedbackDeps,
  revisionId: string,
  submissionId: string,
): Promise<Response> {
  const use = studyUse(request);
  if (use === null) return notFoundPage(session, 'That study submission is not available.');
  const target: FeedbackTarget = {
    kind: 'study',
    revisionId,
    datasetSubmissionId: submissionId,
    use,
  };
  if (request.method === 'GET') {
    return renderFeedback(request, session, deps, target, {
      backHref: `/datasets/${revisionId}/study/feedback`,
      backLabel: 'Study submissions',
    });
  }
  if (request.method !== 'POST') return methodNotAllowed('GET, POST');
  const detailPath = studyDetailPath(revisionId, submissionId, use);
  return generateAndRedirect(request, session, deps, target, detailPath);
}

async function studyReviewAction(
  request: Request,
  session: SessionUser,
  deps: FeedbackDeps,
  revisionId: string,
  submissionId: string,
): Promise<Response> {
  if (request.method !== 'POST') return methodNotAllowed('POST');
  const use = studyUse(request);
  if (use === null) return notFoundPage(session, 'That study submission is not available.');
  const target: FeedbackTarget = {
    kind: 'study',
    revisionId,
    datasetSubmissionId: submissionId,
    use,
  };
  return review(request, session, deps, target, {
    backHref: `/datasets/${revisionId}/study/feedback`,
    backLabel: 'Study submissions',
    detailPath: studyDetailPath(revisionId, submissionId, use),
  });
}

async function renderFeedback(
  request: Request,
  session: SessionUser,
  deps: FeedbackDeps,
  target: FeedbackTarget,
  navigation: { backHref: string; backLabel: string },
  extra: {
    notice?: FeedbackNotice;
    editDraft?: FeedbackDocument;
    expectedRevision?: number;
  } = {},
): Promise<Response> {
  const view = await readFeedback(deps, target);
  return htmlResponse(
    feedbackPage(session, view, {
      ...navigation,
      csrfToken: session.csrfToken,
      generationAvailable: deps.model !== null && deps.apiKey !== null,
      notice: extra.notice ?? noticeFromUrl(request),
      editDraft: extra.editDraft,
      expectedRevision: extra.expectedRevision,
    }),
  );
}

async function generateAndRedirect(
  request: Request,
  session: SessionUser,
  deps: FeedbackDeps,
  target: FeedbackTarget,
  detailPath: string,
): Promise<Response> {
  const form = await readForm(request);
  if (form === null) return blockedPage(session);
  if (authenticatedPostError(request, session, formString(form, '_csrf')) !== null) {
    return blockedPage(session);
  }
  await generateFeedback(deps, target, session.id);
  return redirect(`${detailPath}?notice=attempt`);
}

async function review(
  request: Request,
  session: SessionUser,
  deps: FeedbackDeps,
  target: FeedbackTarget,
  navigation: { backHref: string; backLabel: string; detailPath: string },
): Promise<Response> {
  const form = await readForm(request);
  if (form === null) return blockedPage(session);
  if (authenticatedPostError(request, session, formString(form, '_csrf')) !== null) {
    return blockedPage(session);
  }

  const expectedRevision = Number.parseInt(formString(form, 'expectedRevision'), 10);
  const decision = formString(form, 'decision');
  if (
    !Number.isInteger(expectedRevision) || expectedRevision < 0
    || (decision !== 'accept' && decision !== 'edit' && decision !== 'reject')
  ) {
    return reviewError(session, deps, target, navigation, {
      status: 422,
      message: 'Choose a decision and reload the page before saving.',
    });
  }

  const view = await readFeedback(deps, target);
  const edit = decision === 'edit'
    ? buildEditDocument(form, view.projection.assignment.rubric)
    : undefined;

  try {
    await appendFeedbackReview(deps, target, session.id, {
      draftId: formString(form, 'draftId'),
      expectedRevision,
      decision,
      edit,
    });
    return redirect(`${navigation.detailPath}?notice=saved`);
  } catch (error) {
    if (error instanceof StaleReviewError) {
      return reviewError(session, deps, target, navigation, {
        status: 409,
        message: `Revision ${error.latestRevision} is now the latest. Check it before saving your edits again.`,
        edit,
      });
    }
    if (error instanceof FeedbackValidationError) {
      return reviewError(session, deps, target, navigation, {
        status: 422,
        message: error.message,
        edit,
      });
    }
    throw error;
  }
}

async function reviewError(
  session: SessionUser,
  deps: FeedbackDeps,
  target: FeedbackTarget,
  navigation: { backHref: string; backLabel: string; detailPath: string },
  error: { status: 409 | 422; message: string; edit?: FeedbackDocument },
): Promise<Response> {
  const view = await readFeedback(deps, target);
  const expectedRevision = view.state.draft?.reviews.at(-1)?.revisionNumber ?? 0;
  return htmlResponse(
    feedbackPage(session, view, {
      backHref: navigation.backHref,
      backLabel: navigation.backLabel,
      csrfToken: session.csrfToken,
      generationAvailable: deps.model !== null && deps.apiKey !== null,
      notice: { kind: error.status === 409 ? 'warn' : 'error', message: error.message },
      editDraft: error.edit,
      expectedRevision,
    }),
    error.status,
  );
}

function buildEditDocument(
  form: FormData,
  rubric: RubricCriterion[],
): FeedbackDocument {
  const criteria = [];
  for (let index = 0; index < rubric.length; index += 1) {
    const name = (field: string) => `criteria[${index}][${field}]`;
    const evidence: EvidenceReference[] = [];
    const startText = formString(form, name('sourceStart')).trim();
    const endText = formString(form, name('sourceEnd')).trim();
    if (startText !== '' || endText !== '') {
      evidence.push({
        kind: 'source',
        startLine: Number.parseInt(startText, 10),
        endLine: Number.parseInt(endText, 10),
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

async function studyPickerPage(
  request: Request,
  session: SessionUser,
  env: Env,
  revisionId: string,
): Promise<Response> {
  if (request.method !== 'GET') return methodNotAllowed('GET');
  let pilot: StudyCaseSummary[];
  try {
    pilot = await listStudyCases(env.DB, revisionId, 'pilot');
  } catch (error) {
    if (error instanceof DatasetNotFoundError) {
      return notFoundPage(session, 'That frozen dataset revision is not available.');
    }
    throw error;
  }
  let main: StudyCaseSummary[] | null = null;
  try {
    main = await listStudyCases(env.DB, revisionId, 'main');
  } catch (error) {
    if (!(error instanceof DatasetNotFoundError)) throw error;
  }

  const header = await env.DB
    .prepare(
      `SELECT d.id AS dataset_id, r.package_revision
       FROM dataset_revisions r JOIN datasets d ON d.id = r.dataset_id
       WHERE r.id = ?`,
    )
    .bind(revisionId)
    .first<{ dataset_id: string; package_revision: string }>();
  if (header === null) return notFoundPage(session, 'That frozen dataset revision is not available.');

  return htmlResponse(
    studyFeedbackPickerPage(session, {
      revisionId,
      datasetId: header.dataset_id,
      packageRevision: header.package_revision,
      pilot,
      main,
    }),
  );
}

function studyDetailPath(revisionId: string, submissionId: string, use: StudyUse): string {
  return `/datasets/${revisionId}/study/feedback/${submissionId}?use=${use}`;
}

function studyUse(request: Request): StudyUse | null {
  const use = new URL(request.url).searchParams.get('use');
  return use === 'pilot' || use === 'main' ? use : null;
}

function noticeFromUrl(request: Request): FeedbackNotice | undefined {
  const notice = new URL(request.url).searchParams.get('notice');
  if (notice === 'attempt') {
    return {
      kind: 'ok',
      message: 'Generation finished. Check the attempt status and any reviewable draft below.',
    };
  }
  if (notice === 'saved') {
    return { kind: 'ok', message: 'The review decision was recorded.' };
  }
  return undefined;
}

async function readForm(request: Request): Promise<FormData | null> {
  try {
    return await request.formData();
  } catch {
    return null;
  }
}

function blockedPage(session: SessionUser): Response {
  return htmlResponse(
    messagePage({
      title: 'Request blocked',
      message: 'The form could not be verified. Reload the page and try again.',
      user: session,
    }),
    403,
  );
}

function notFoundPage(session: SessionUser, message: string): Response {
  return htmlResponse(
    messagePage({ title: 'Not found', message, user: session }),
    404,
  );
}

function feedbackErrorPage(session: SessionUser, error: unknown): Response {
  if (error instanceof FeedbackTargetError) {
    if (error instanceof FeedbackOversizeError) {
      return htmlResponse(
        messagePage({
          title: 'Evidence too large',
          message:
            'This submission carries more evidence than the configured model can accept. No provider call was made.',
          user: session,
        }),
        413,
      );
    }
    if (error.code === 'not_found') return notFoundPage(session, error.message);
    return htmlResponse(
      messagePage({ title: 'Generation unavailable', message: error.message, user: session }),
      409,
    );
  }
  throw error;
}
