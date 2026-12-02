import { env, SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { getDatasetRevision, releaseDataset } from '../src/dataset-repository';
import {
  generateFeedback,
  readFeedback,
  type FeedbackDeps,
} from '../src/feedback';
import type { FeedbackDocument } from '../src/feedback-contract';
import { resolveFeedbackProjection, type FeedbackTarget } from '../src/feedback-evidence';
import { handleFeedbackHtml } from '../src/feedback-web';
import {
  apiFetch,
  postForm,
  seedUser,
  signIn,
  type SignedIn,
} from './helpers';
import {
  completedEnvelope,
  completeRun,
  createFunctionVersion,
  createScriptVersion,
  feedbackDeps,
  frozenDataset,
  providerFor,
  queuedRun,
  validFeedback,
} from './feedback-fixtures';
import { recordProtocolLock, STUDY_PROTOCOL } from './dataset-helpers';

const BASE_URL = 'https://feedback-lab.test';
const FEEDBACK_PATH = (runId: string) => `/runs/${runId}/feedback`;
const REVIEW_PATH = (runId: string) => `/runs/${runId}/feedback/review`;

interface DraftFixture {
  runId: string;
  target: FeedbackTarget;
  draftId: string;
  feedback: FeedbackDocument;
}

async function draftFixture(session: SignedIn): Promise<DraftFixture> {
  const { runId } = await completeRun(
    await createFunctionVersion(session.user.id),
    session.user.id,
  );
  const target: FeedbackTarget = { kind: 'ordinary', runId };
  const projection = await resolveFeedbackProjection(env.DB, target);
  const feedback = validFeedback(projection);
  await generateFeedback(
    feedbackDeps({ transport: async () => completedEnvelope(feedback) }),
    target,
    session.user.id,
  );
  const view = await readFeedback(feedbackDeps(), target);
  return { runId, target, draftId: view.state.draft!.id, feedback };
}

function editFields(
  feedback: FeedbackDocument,
  options: { finding?: string; badSourceRange?: boolean } = {},
): Record<string, string | string[]> {
  const fields: Record<string, string | string[]> = {};
  for (const [index, criterion] of feedback.criteria.entries()) {
    fields[`criteria[${index}][finding]`] = index === 0
      ? options.finding ?? criterion.finding
      : criterion.finding;
    fields[`criteria[${index}][nextStep]`] = criterion.nextStep;
    fields[`criteria[${index}][insufficiency]`] = criterion.insufficiency ?? '';
    const sources = criterion.evidence.filter(
      (reference): reference is Extract<typeof reference, { kind: 'source' }> =>
        reference.kind === 'source',
    );
    if (sources.length > 0) {
      fields[`criteria[${index}][sourceStart]`] = options.badSourceRange
        ? ['99']
        : sources.map((source) => String(source.startLine));
      fields[`criteria[${index}][sourceEnd]`] = options.badSourceRange
        ? ['99']
        : sources.map((source) => String(source.endLine));
    }
    const testRefs = criterion.evidence
      .filter((reference) => reference.kind === 'test')
      .map((reference) => `${reference.testId}|${reference.aspect}`);
    if (testRefs.length > 0) fields[`criteria[${index}][testRef]`] = testRefs;
  }
  return fields;
}

function reviewFields(
  fixture: DraftFixture,
  expectedRevision: number,
  decision: 'accept' | 'edit' | 'reject',
  edit: Record<string, string | string[]> = {},
): Record<string, string | string[]> {
  return {
    draftId: fixture.draftId,
    expectedRevision: String(expectedRevision),
    decision,
    ...edit,
  };
}

function requestFor(
  path: string,
  session: SignedIn,
  method = 'GET',
  body?: string,
): Request {
  return new Request(`${BASE_URL}${path}`, {
    method,
    headers: {
      cookie: session.cookie,
      origin: BASE_URL,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body,
    redirect: 'manual',
  });
}

describe('feedback web access', () => {
  it('requires a researcher and same-origin CSRF-checked posts', async () => {
    const researcher = await signIn(await seedUser());
    const member = await signIn(await seedUser('member'));
    const fixture = await draftFixture(researcher);

    const anonymous = await apiFetch(FEEDBACK_PATH(fixture.runId), { redirect: 'manual' });
    expect(anonymous.status).toBe(303);
    expect(anonymous.headers.get('location')).toContain('/sign-in');

    const denied = await apiFetch(FEEDBACK_PATH(fixture.runId), { session: member });
    expect(denied.status).toBe(403);

    const page = await apiFetch(FEEDBACK_PATH(fixture.runId), { session: researcher });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('Finding for r1.');

    const missingCsrf = await postForm(
      REVIEW_PATH(fixture.runId),
      reviewFields(fixture, 0, 'accept'),
      researcher,
      { includeCsrf: false },
    );
    expect(missingCsrf.status).toBe(403);

    const wrongOrigin = await SELF.fetch(`${BASE_URL}${REVIEW_PATH(fixture.runId)}`, {
      method: 'POST',
      headers: {
        cookie: researcher.cookie,
        origin: 'https://evil.example',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        _csrf: researcher.csrfToken,
        ...reviewFields(fixture, 0, 'accept'),
      }).toString(),
      redirect: 'manual',
    });
    expect(wrongOrigin.status).toBe(403);
  });
});

describe('feedback review decisions', () => {
  it('appends accept, edit, reject, and accept-original revisions with history', async () => {
    const first = await signIn(await seedUser());
    const second = await signIn(await seedUser());
    const fixture = await draftFixture(first);

    const accepted = await postForm(
      REVIEW_PATH(fixture.runId),
      reviewFields(fixture, 0, 'accept'),
      first,
    );
    expect(accepted.status).toBe(303);

    const edited = await postForm(
      REVIEW_PATH(fixture.runId),
      reviewFields(fixture, 1, 'edit', editFields(fixture.feedback, {
        finding: 'A clearer edited finding.',
      })),
      second,
    );
    expect(edited.status).toBe(303);

    let view = await readFeedback(feedbackDeps(), fixture.target);
    expect(view.state.draft?.reviews).toHaveLength(2);
    expect(view.state.draft?.reviews[1]).toMatchObject({
      revisionNumber: 2,
      decision: 'edit',
      actor: { email: second.user.email },
    });
    expect(view.state.draft?.reviews[1]?.effective?.criteria[0]?.finding).toBe(
      'A clearer edited finding.',
    );

    const rejected = await postForm(
      REVIEW_PATH(fixture.runId),
      reviewFields(fixture, 2, 'reject'),
      first,
    );
    expect(rejected.status).toBe(303);

    view = await readFeedback(feedbackDeps(), fixture.target);
    expect(view.state.draft?.reviews.at(-1)).toMatchObject({
      revisionNumber: 3,
      decision: 'reject',
      effective: null,
    });

    const page = await apiFetch(FEEDBACK_PATH(fixture.runId), { session: first });
    const html = await page.text();
    expect(html).toContain('Rejected.');
    expect(html).toContain('Accept original');
    expect(html).toContain(second.user.email);
    expect(html).toContain('finding revised');

    const restored = await postForm(
      REVIEW_PATH(fixture.runId),
      reviewFields(fixture, 3, 'accept'),
      second,
    );
    expect(restored.status).toBe(303);
    view = await readFeedback(feedbackDeps(), fixture.target);
    expect(view.state.draft?.reviews.at(-1)).toMatchObject({
      revisionNumber: 4,
      decision: 'accept',
      effective: fixture.feedback,
    });
  });

  it('retains every submitted source range when only the text changes', async () => {
    const researcher = await signIn(await seedUser());
    const { runId } = await completeRun(
      await createFunctionVersion(researcher.user.id),
      researcher.user.id,
    );
    const target: FeedbackTarget = { kind: 'ordinary', runId };
    const projection = await resolveFeedbackProjection(env.DB, target);
    const feedback = validFeedback(projection, (row, index) => index === 0
      ? {
          evidence: [
            { kind: 'source', startLine: 1, endLine: 1 },
            { kind: 'source', startLine: 2, endLine: 2 },
          ],
        }
      : {});
    await generateFeedback(
      feedbackDeps({ transport: async () => completedEnvelope(feedback) }),
      target,
      researcher.user.id,
    );
    const view = await readFeedback(feedbackDeps(), target);
    const fixture = {
      runId,
      target,
      draftId: view.state.draft!.id,
      feedback: view.state.draft!.preReview,
    };

    const response = await postForm(
      REVIEW_PATH(runId),
      reviewFields(fixture, 0, 'edit', editFields(fixture.feedback, {
        finding: 'Only the text changed.',
      })),
      researcher,
    );
    expect(response.status).toBe(303);
    const updated = await readFeedback(feedbackDeps(), target);
    expect(updated.state.draft?.reviews.at(-1)?.effective?.criteria[0]?.evidence).toEqual([
      { kind: 'source', startLine: 1, endLine: 1 },
      { kind: 'source', startLine: 2, endLine: 2 },
    ]);
  });

  it('keeps the second editor’s form on a stale save and never auto-applies it', async () => {
    const first = await signIn(await seedUser());
    const second = await signIn(await seedUser());
    const fixture = await draftFixture(first);

    await postForm(REVIEW_PATH(fixture.runId), reviewFields(fixture, 0, 'accept'), first);

    const staleInvalid = await postForm(
      REVIEW_PATH(fixture.runId),
      reviewFields(fixture, 0, 'edit', editFields(fixture.feedback, { badSourceRange: true })),
      second,
    );
    expect(staleInvalid.status).toBe(409);
    expect(await staleInvalid.text()).toContain('Revision 1 is now the latest');

    const stale = await postForm(
      REVIEW_PATH(fixture.runId),
      reviewFields(fixture, 0, 'edit', editFields(fixture.feedback, {
        finding: 'Stale but visible edit.',
      })),
      second,
    );
    expect(stale.status).toBe(409);
    const html = await stale.text();
    expect(html).toContain('Stale but visible edit.');
    expect(html).toContain('Revision 1 is now the latest');

    const view = await readFeedback(feedbackDeps(), fixture.target);
    expect(view.state.draft?.reviews).toHaveLength(1);
    expect(view.state.draft?.reviews[0]?.decision).toBe('accept');

    const retried = await postForm(
      REVIEW_PATH(fixture.runId),
      reviewFields(fixture, 1, 'edit', editFields(fixture.feedback, {
        finding: 'Updated after checks.',
      })),
      second,
    );
    expect(retried.status).toBe(303);
    const updated = await readFeedback(feedbackDeps(), fixture.target);
    expect(updated.state.draft?.reviews.at(-1)).toMatchObject({
      revisionNumber: 2,
      decision: 'edit',
    });
  });

  it('rejects fabricated references, blank notes, and cross-target drafts', async () => {
    const researcher = await signIn(await seedUser());
    const fixture = await draftFixture(researcher);

    const outOfRange = await postForm(
      REVIEW_PATH(fixture.runId),
      reviewFields(fixture, 0, 'edit', editFields(fixture.feedback, { badSourceRange: true })),
      researcher,
    );
    expect(outOfRange.status).toBe(422);
    expect(await outOfRange.text()).toContain(
      'A source reference points past the end of the submitted source.',
    );

    const noEvidence = editFields(fixture.feedback);
    noEvidence['criteria[0][sourceStart]'] = '';
    noEvidence['criteria[0][sourceEnd]'] = '';
    noEvidence['criteria[0][insufficiency]'] = '';    const blank = await postForm(
      REVIEW_PATH(fixture.runId),
      reviewFields(fixture, 0, 'edit', noEvidence),
      researcher,
    );
    expect(blank.status).toBe(422);
    expect(await blank.text()).toContain('The feedback shape is invalid.');

    const other = await completeRun(
      await createFunctionVersion(researcher.user.id),
      researcher.user.id,
    );
    const crossTarget = await postForm(
      REVIEW_PATH(other.runId),
      reviewFields(fixture, 0, 'accept'),
      researcher,
    );
    expect(crossTarget.status).toBe(404);

    const unknownDraft = await postForm(
      REVIEW_PATH(fixture.runId),
      {
        draftId: '00000000-0000-0000-0000-000000000000',
        expectedRevision: '0',
        decision: 'accept',
      },
      researcher,
    );
    expect(unknownDraft.status).toBe(404);
  });
});

describe('feedback UI and generation entry points', () => {
  it('renders a failed attempt with safe copy and a retry action', async () => {
    const researcher = await signIn(await seedUser());
    const { runId } = await completeRun(
      await createFunctionVersion(researcher.user.id),
      researcher.user.id,
    );
    const canary = 'raw-provider-canary';
    const deps: FeedbackDeps = feedbackDeps({
      transport: async () => new Response(canary, { status: 500 }),
    });

    const post = await handleFeedbackHtml(
      requestFor(FEEDBACK_PATH(runId), researcher, 'POST', new URLSearchParams({
        _csrf: researcher.csrfToken,
      }).toString()),
      env,
      FEEDBACK_PATH(runId),
      deps,
    );
    expect(post?.status).toBe(303);

    const page = await handleFeedbackHtml(
      requestFor(FEEDBACK_PATH(runId), researcher),
      env,
      FEEDBACK_PATH(runId),
      deps,
    );
    const html = await page!.text();
    expect(html).toContain('Retry generation');
    expect(html).toContain('The model provider could not complete the request.');
    expect(html).not.toContain(canary);
    expect(html).not.toContain('raw request');
  });

  it('shows the DeepSeek provider and reasoning effort on the attempt', async () => {
    const researcher = await signIn(await seedUser());
    const { runId } = await completeRun(
      await createFunctionVersion(researcher.user.id),
      researcher.user.id,
    );
    const target: FeedbackTarget = { kind: 'ordinary', runId };
    const projection = await resolveFeedbackProjection(env.DB, target);
    const feedback = validFeedback(projection);
    const deps: FeedbackDeps = feedbackDeps({
      provider: providerFor('deepseek', 'high', 'deepseek-key'),
      model: 'deepseek-flash',
      transport: async () => completedEnvelope(feedback),
    });
    await generateFeedback(deps, target, researcher.user.id);

    const page = await handleFeedbackHtml(
      requestFor(FEEDBACK_PATH(runId), researcher),
      env,
      FEEDBACK_PATH(runId),
      deps,
    );
    const html = await page!.text();
    expect(html).toContain('Provider / model / prompt');
    expect(html).toContain('deepseek');
    expect(html).toContain('deepseek-flash');
    expect(html).toContain('reasoning high');
  });

  it('keeps a saved draft reviewable when generation is unavailable', async () => {
    const researcher = await signIn(await seedUser());
    const fixture = await draftFixture(researcher);

    const page = await handleFeedbackHtml(
      requestFor(FEEDBACK_PATH(fixture.runId), researcher),
      env,
      FEEDBACK_PATH(fixture.runId),
      feedbackDeps({ provider: null }),
    );
    const html = await page!.text();
    expect(html).toContain('Feedback draft');
    expect(html).toContain(fixture.feedback.criteria[0]!.finding);
    expect(html).not.toContain('Generate feedback');
    expect(html).not.toContain('Retry generation');
  });

  it('keeps use on study generation redirects and review form actions', async () => {
    const researcher = await signIn(await seedUser());
    const dataset = await frozenDataset(researcher.user.id);
    const studyCase = dataset.pilot.find((candidate) => candidate.format === 'function')!;
    const submissionId = studyCase.submissionIds[0]!;
    const target: FeedbackTarget = {
      kind: 'study',
      revisionId: dataset.revisionId,
      datasetSubmissionId: submissionId,
      use: 'pilot',
    };
    const canary = {
      stdout: '<stdout-preview>',
      stderr: '<stderr-preview>',
      diagnostic: '<diagnostic-preview>',
    };
    await env.DB.prepare(`UPDATE test_results
      SET stdout = ?, stderr = ?, diagnostic = ?, stdout_lossy = 1, output_truncated = 1
      WHERE run_id = (SELECT frozen_run_id FROM dataset_submissions WHERE id = ?)`)
      .bind(canary.stdout, canary.stderr, canary.diagnostic, submissionId).run();
    const projection = await resolveFeedbackProjection(env.DB, target);
    const feedback = validFeedback(projection);
    const deps = feedbackDeps({
      transport: async (request) => {
        const body = await request.json<{ input: string }>();
        expect(JSON.parse(body.input).tests[0].outcome).toMatchObject({
          ...canary, stdoutLossy: true, outputTruncated: true,
        });
        return completedEnvelope(feedback);
      },
    });
    const basePath = `/datasets/${dataset.revisionId}/study/feedback/${submissionId}`;

    const post = await handleFeedbackHtml(
      requestFor(`${basePath}?use=pilot`, researcher, 'POST', new URLSearchParams({
        _csrf: researcher.csrfToken,
      }).toString()),
      env,
      basePath,
      deps,
    );
    expect(post?.status).toBe(303);
    expect(post?.headers.get('location')).toBe(
      `${basePath}?use=pilot&notice=attempt`,
    );

    const page = await handleFeedbackHtml(
      requestFor(`${basePath}?use=pilot`, researcher),
      env,
      basePath,
      deps,
    );
    const html = await page!.text();
    expect(html).toContain(`${basePath}/review?use=pilot`);
    expect(html).toContain('Finding for inclusive-bounds.');
    expect(html).toContain('lossy preview');
    expect(html).toContain('Output was truncated');
    for (const value of Object.values(canary)) {
      expect(html).toContain(value.replace('<', '&lt;').replace('>', '&gt;'));
      expect(html).not.toContain(value);
    }
  });

  it('shows an oversize attempt page with a retry action', async () => {
    const researcher = await signIn(await seedUser());
    const { runId } = await completeRun(
      await createFunctionVersion(researcher.user.id),
      researcher.user.id,
    );
    await env.DB.prepare(
      `UPDATE test_results SET stderr = ? WHERE run_id = ?`,
    )
      .bind('x'.repeat(600 * 1024), runId)
      .run();
    const deps = feedbackDeps({
      transport: async () => {
        throw new Error('Oversize evidence must not reach the provider.');
      },
    });

    const post = await handleFeedbackHtml(
      requestFor(FEEDBACK_PATH(runId), researcher, 'POST', new URLSearchParams({
        _csrf: researcher.csrfToken,
      }).toString()),
      env,
      FEEDBACK_PATH(runId),
      deps,
    );
    expect(post?.status).toBe(303);

    const page = await handleFeedbackHtml(
      requestFor(FEEDBACK_PATH(runId), researcher),
      env,
      FEEDBACK_PATH(runId),
      deps,
    );
    expect(page?.status).toBe(200);
    const html = await page!.text();
    expect(html).toContain('Evidence too large.');
    expect(html).toContain('Retry generation');
    expect(html).toContain('This evidence is larger than the feedback model can accept.');
  });

  it('never generates on a GET and offers feedback only for eligible runs', async () => {
    const researcher = await signIn(await seedUser());
    const version = await createFunctionVersion(researcher.user.id);
    const complete = await completeRun(version, researcher.user.id);

    await apiFetch(FEEDBACK_PATH(complete.runId), { session: researcher });
    await apiFetch(FEEDBACK_PATH(complete.runId), { session: researcher });
    const attempts = await env.DB.prepare('SELECT COUNT(*) AS count FROM feedback_attempts')
      .first<{ count: number }>();
    expect(attempts?.count).toBe(0);

    const runPage = await apiFetch(`/runs/${complete.runId}`, { session: researcher });
    expect(await runPage.text()).toContain(`/runs/${complete.runId}/feedback`);

    const queued = await queuedRun(version, researcher.user.id);
    const queuedPage = await apiFetch(`/runs/${queued.runId}`, { session: researcher });
    expect(await queuedPage.text()).not.toContain(`/runs/${queued.runId}/feedback`);

    const script = await completeRun(
      await createScriptVersion(researcher.user.id),
      researcher.user.id,
    );
    const scriptPage = await apiFetch(`/runs/${script.runId}`, { session: researcher });
    expect(await scriptPage.text()).not.toContain(`/runs/${script.runId}/feedback`);
  });

  it('links frozen study submissions without offering dataset authoring runs', async () => {
    const researcher = await signIn(await seedUser());
    const dataset = await frozenDataset(researcher.user.id);
    const detail = await getDatasetRevision(env.DB, dataset.revisionId);

    const datasetPage = await apiFetch(`/datasets/${dataset.revisionId}`, { session: researcher });
    expect(await datasetPage.text()).toContain(`/datasets/${dataset.revisionId}/study/feedback`);

    const authoringRun = detail.cases
      .flatMap((datasetCase) => datasetCase.submissions)
      .find((submission) => submission.frozenRunId !== null)!;
    const runPage = await apiFetch(`/runs/${authoringRun.frozenRunId}`, { session: researcher });
    expect(await runPage.text()).not.toContain(`/runs/${authoringRun.frozenRunId}/feedback`);

    const picker = await apiFetch(`/datasets/${dataset.revisionId}/study/feedback`, {
      session: researcher,
    });
    expect(picker.status).toBe(200);
    const pickerHtml = await picker.text();
    expect(pickerHtml).toContain('dev-fn-clean');
    expect(pickerHtml).toContain('Pilot · development');
    expect(pickerHtml).toContain('authoring-only until a researcher releases');

    await recordProtocolLock(dataset.revisionId, researcher.user.id);
    await releaseDataset(
      env.DB,
      dataset.revisionId,
      researcher.user.id,
      STUDY_PROTOCOL,
      '2026-11-29T10:00:00.000Z',
    );
    const released = await apiFetch(`/datasets/${dataset.revisionId}/study/feedback`, {
      session: researcher,
    });
    expect(await released.text()).toContain('Main study · held-out');
  });

  it('shows the unconfigured notice while keeping saved drafts reviewable', async () => {
    const researcher = await signIn(await seedUser());
    const fresh = await completeRun(
      await createFunctionVersion(researcher.user.id),
      researcher.user.id,
    );
    const freshPage = await apiFetch(FEEDBACK_PATH(fresh.runId), { session: researcher });
    const freshHtml = await freshPage.text();
    expect(freshHtml).toContain('Generation is unavailable.');
    expect(freshHtml).not.toContain('Generate feedback');

    const fixture = await draftFixture(researcher);
    const page = await apiFetch(FEEDBACK_PATH(fixture.runId), { session: researcher });
    const html = await page.text();
    expect(html).toContain('Finding for r1.');
    expect(html).toContain('A reviewable draft exists');
    expect(html).toContain('Record a decision');

    const directPost = await postForm(
      FEEDBACK_PATH(fixture.runId),
      {},
      researcher,
    );
    expect(directPost.status).toBe(303);
    const view = await readFeedback(feedbackDeps(), fixture.target);
    expect(view.state.attempts).toHaveLength(1);
  });

  it('disables ordinary generation when only the archive binding is missing', async () => {
    const researcher = await signIn(await seedUser());
    const { runId } = await completeRun(
      await createFunctionVersion(researcher.user.id),
      researcher.user.id,
    );
    const path = FEEDBACK_PATH(runId);
    let calls = 0;
    const deps = feedbackDeps({
      archive: null,
      transport: async () => {
        calls += 1;
        return new Response('Unusable output');
      },
    });
    const page = await handleFeedbackHtml(requestFor(path, researcher), env, path, deps);
    const html = await page!.text();
    expect(html).toContain('Generation is unavailable');
    expect(html).not.toContain('Generate feedback');

    const response = await handleFeedbackHtml(requestFor(
      path, researcher, 'POST',
      new URLSearchParams({ _csrf: researcher.csrfToken }).toString(),
    ), env, path, deps);
    expect(response?.status).toBe(303);
    expect(calls).toBe(0);
    const { state } = await readFeedback(deps, { kind: 'ordinary', runId });
    expect(state.attempts[0]).toMatchObject({
      status: 'failed', failureCode: 'archive_unconfigured',
    });
  });
});
