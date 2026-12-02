import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import {
  getDatasetRevision,
  listStudyCases,
  releaseDataset,
} from '../src/dataset-repository';
import { generateFeedback, readFeedback } from '../src/feedback';
import {
  resolveFeedbackProjection,
  type FeedbackTarget,
} from '../src/feedback-evidence';
import { completeRun, createFunctionVersion } from './feedback-fixtures';
import {
  captureTransport,
  completedEnvelope,
  feedbackDeps,
  frozenDataset,
  functionCase,
  providerFor,
  validFeedback,
} from './feedback-fixtures';
import { seedUser } from './helpers';
import { recordProtocolLock, STUDY_PROTOCOL } from './dataset-helpers';

function studyTarget(
  revisionId: string,
  datasetSubmissionId: string,
  use: 'pilot' | 'main' = 'pilot',
): FeedbackTarget {
  return { kind: 'study', revisionId, datasetSubmissionId, use };
}

async function archivedBytes(key: string): Promise<Uint8Array> {
  const object = await env.FEEDBACK_ARCHIVE.get(key);
  if (object === null) throw new Error(`Missing archive object ${key}`);
  return new Uint8Array(await object.arrayBuffer());
}

describe('study feedback generation', () => {
  it('archives the exact outbound request before a successful pilot call', async () => {
    const user = await seedUser();
    const dataset = await frozenDataset(user.id);
    const studyCase = functionCase(dataset.pilot, 'dev-fn-partial');
    const submissionId = studyCase.submissionIds[0]!;
    const target = studyTarget(dataset.revisionId, submissionId);
    const projection = await resolveFeedbackProjection(env.DB, target);
    expect(projection.assignment.rubric.map((criterion) => criterion.id)).toEqual([
      'inclusive-bounds',
      'single-pass',
    ]);

    const feedback = validFeedback(projection);
    const provider = captureTransport(() => completedEnvelope(feedback));
    await generateFeedback(feedbackDeps({ transport: provider.transport }), target, user.id);

    expect(provider.requests).toHaveLength(1);
    const sent = provider.requests[0]!;
    const view = await readFeedback(feedbackDeps(), target);
    const attempt = view.state.attempts[0]!;
    expect(attempt).toMatchObject({
      status: 'succeeded',
      requestArchiveStatus: 'stored',
    });
    expect(view.state.draft?.preReview).toEqual(feedback);

    const key = `study/${dataset.revisionId}/${attempt.id}/request.json`;
    expect(await archivedBytes(key)).toEqual(sent.body);

    const text = sent.text;
    expect(text).not.toContain('study-suite-covers-requirement');
    expect(text).not.toContain('targetedErrorIds');
    expect(text).not.toContain('dev-fn-partial');
    expect(text).not.toContain('held-fn-partial');
    expect(text).not.toContain('inverted-test');
    expect(text).not.toContain('original');
    expect(text).not.toContain('corrected');
    expect(text).not.toContain('scoring');
    expect(text).not.toContain('caseKey');
  });

  it('archives the exact DeepSeek request before a pilot call', async () => {
    const user = await seedUser();
    const dataset = await frozenDataset(user.id);
    const submissionId = functionCase(dataset.pilot, 'dev-fn-clean').submissionIds[0]!;
    const target = studyTarget(dataset.revisionId, submissionId);
    const projection = await resolveFeedbackProjection(env.DB, target);
    const feedback = validFeedback(projection);
    const provider = captureTransport(() => completedEnvelope(feedback, {
      model: 'DeepSeek-V4.1-Flash-1017',
      requestId: null,
    }));
    const deps = feedbackDeps({
      provider: providerFor('deepseek', undefined, 'deepseek-key'),
      model: 'deepseek-flash',
      transport: provider.transport,
    });

    await generateFeedback(deps, target, user.id);

    const view = await readFeedback(deps, target);
    const attempt = view.state.attempts[0]!;
    expect(attempt).toMatchObject({
      status: 'succeeded',
      providerId: 'deepseek',
      providerEndpoint: 'https://api.deepseek.com/responses',
      requestArchiveStatus: 'stored',
    });
    expect(view.state.draft?.preReview).toEqual(feedback);
    const key = `study/${dataset.revisionId}/${attempt.id}/request.json`;
    expect(await archivedBytes(key)).toEqual(provider.requests[0]!.body);

    const body = JSON.parse(provider.requests[0]!.text) as {
      reasoning?: { effort: string };
      store?: boolean;
    };
    expect(body.reasoning).toEqual({ effort: 'none' });
    expect(body.store).toBeUndefined();
  });

  it('never calls the model when the study request cannot be archived', async () => {    const user = await seedUser();
    const dataset = await frozenDataset(user.id);
    const submissionId = functionCase(dataset.pilot, 'dev-fn-clean').submissionIds[0]!;
    const target = studyTarget(dataset.revisionId, submissionId);

    let called = false;
    const archive = {
      put: async () => {
        throw new Error('archive unavailable');
      },
    } as unknown as R2Bucket;
    await generateFeedback(
      feedbackDeps({
        archive,
        transport: async () => {
          called = true;
          return completedEnvelope({ criteria: [] });
        },
      }),
      target,
      user.id,
    );

    expect(called).toBe(false);
    const view = await readFeedback(feedbackDeps(), target);
    expect(view.state.draft).toBeNull();
    expect(view.state.attempts[0]).toMatchObject({
      status: 'failed',
      failureCode: 'archive_failed',
      requestArchiveStatus: 'failed',
    });
    expect((await env.FEEDBACK_ARCHIVE.list()).objects).toHaveLength(0);
  });

  it('does not start a provider call when slow archive work consumes the lease', async () => {
    const user = await seedUser();
    const dataset = await frozenDataset(user.id);
    const submissionId = functionCase(dataset.pilot, 'dev-fn-clean').submissionIds[0]!;
    const target = studyTarget(dataset.revisionId, submissionId);

    let clock = new Date('2026-11-29T09:00:00.000Z');
    let called = false;
    const archive = {
      put: async () => {
        clock = new Date(clock.getTime() + 120_000);
        return { key: 'stored' };
      },
    } as unknown as R2Bucket;
    await generateFeedback(
      feedbackDeps({
        archive,
        leaseMs: 60_000,
        now: () => new Date(clock),
        transport: async () => {
          called = true;
          return completedEnvelope({ criteria: [] });
        },
      }),
      target,
      user.id,
    );

    expect(called).toBe(false);
    const attempt = await env.DB.prepare(
      `SELECT a.failure_code FROM feedback_attempts a
       JOIN feedback_targets t ON t.id = a.target_id
       WHERE t.target_key = ? ORDER BY a.created_at DESC, a.rowid DESC LIMIT 1`,
    )
      .bind(`study:${dataset.revisionId}:${submissionId}:pilot`)
      .first<{ failure_code: string }>();
    expect(attempt?.failure_code).toBe('lease_expired');
  });

  it('denies unreleased main, wrong splits, wrong revisions, scripts, and authoring runs', async () => {
    const user = await seedUser();
    const dataset = await frozenDataset(user.id);
    const detail = await getDatasetRevision(env.DB, dataset.revisionId);
    const heldFunction = detail.cases.find(
      (datasetCase) => datasetCase.split === 'held_out' && datasetCase.format === 'function',
    )!;
    const scriptCase = detail.cases.find((datasetCase) => datasetCase.format === 'script')!;
    const devFunction = detail.cases.find(
      (datasetCase) => datasetCase.split === 'development' && datasetCase.format === 'function',
    )!;

    expect(dataset.main).toHaveLength(0);
    await expect(listStudyCases(env.DB, dataset.revisionId, 'main')).rejects.toMatchObject({
      name: 'DatasetNotFoundError',
    });
    await expect(
      resolveFeedbackProjection(
        env.DB,
        studyTarget(dataset.revisionId, heldFunction.submissions[0]!.id, 'main'),
      ),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      resolveFeedbackProjection(
        env.DB,
        studyTarget(dataset.revisionId, heldFunction.submissions[0]!.id, 'pilot'),
      ),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      resolveFeedbackProjection(
        env.DB,
        studyTarget(dataset.revisionId, scriptCase.submissions[0]!.id, 'pilot'),
      ),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      resolveFeedbackProjection(
        env.DB,
        studyTarget('00000000-0000-0000-0000-000000000000', devFunction.submissions[0]!.id),
      ),
    ).rejects.toMatchObject({ code: 'not_found' });

    const frozenRunId = devFunction.submissions[0]!.frozenRunId!;
    await expect(
      resolveFeedbackProjection(env.DB, { kind: 'ordinary', runId: frozenRunId }),
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it('accepts the intended held-out submission after release', async () => {
    const user = await seedUser();
    const dataset = await frozenDataset(user.id);
    await recordProtocolLock(dataset.revisionId, user.id);
    await releaseDataset(env.DB, dataset.revisionId, user.id, STUDY_PROTOCOL, '2026-11-29T10:00:00.000Z');
    const main = await listStudyCases(env.DB, dataset.revisionId, 'main');
    const studyCase = functionCase(main, 'held-fn-partial');
    const target = studyTarget(dataset.revisionId, studyCase.submissionIds[0]!, 'main');
    const projection = await resolveFeedbackProjection(env.DB, target);
    const feedback = validFeedback(projection);
    const provider = captureTransport(() => completedEnvelope(feedback));
    await generateFeedback(feedbackDeps({ transport: provider.transport }), target, user.id);

    const view = await readFeedback(feedbackDeps(), target);
    expect(view.state.draft?.preReview).toEqual(feedback);
    expect(provider.requests[0]!.text).not.toContain('held-fn-partial');
  });
});

describe('restricted archive', () => {
  it('archives an ordinary unusable response but never its request', async () => {
    const user = await seedUser();
    const { runId } = await completeRun(await createFunctionVersion(user.id), user.id);
    const canary = 'ordinary-provider-body-canary';
    const provider = captureTransport(() => new Response(canary, { status: 500 }));
    await generateFeedback(feedbackDeps({ transport: provider.transport }), { kind: 'ordinary', runId }, user.id);

    const view = await readFeedback(feedbackDeps(), { kind: 'ordinary', runId });
    const attempt = view.state.attempts[0]!;
    expect(attempt).toMatchObject({
      status: 'failed',
      failureCode: 'provider_error',
      requestArchiveStatus: 'not_required',
      responseArchiveStatus: 'stored',
    });
    const key = `ordinary-unusable/${attempt.id}/response.body`;
    expect(new TextDecoder().decode(await archivedBytes(key))).toBe(canary);

    const keys = (await env.FEEDBACK_ARCHIVE.list()).objects.map((object) => object.key);
    expect(keys).toEqual([key]);
    expect(keys.some((candidate) => candidate.endsWith('request.json'))).toBe(false);
    expect(keys.some((candidate) => candidate.startsWith('study/'))).toBe(false);
  });

  it('archives exact study unusable bytes next to the study request', async () => {
    const user = await seedUser();
    const dataset = await frozenDataset(user.id);
    const submissionId = functionCase(dataset.pilot, 'dev-fn-clean').submissionIds[0]!;
    const target = studyTarget(dataset.revisionId, submissionId);
    const canary = 'study-provider-body-canary';
    const provider = captureTransport(() => new Response(canary, { status: 502 }));
    await generateFeedback(feedbackDeps({ transport: provider.transport }), target, user.id);

    const view = await readFeedback(feedbackDeps(), target);
    const attempt = view.state.attempts[0]!;
    expect(attempt).toMatchObject({
      requestArchiveStatus: 'stored',
      responseArchiveStatus: 'stored',
      failureCode: 'provider_error',
    });
    const requestKey = `study/${dataset.revisionId}/${attempt.id}/request.json`;
    const responseKey = `study/${dataset.revisionId}/${attempt.id}/unusable-response.body`;
    expect(await archivedBytes(requestKey)).toEqual(provider.requests[0]!.body);
    expect(new TextDecoder().decode(await archivedBytes(responseKey))).toBe(canary);

    const keys = (await env.FEEDBACK_ARCHIVE.list()).objects.map((object) => object.key).sort();
    expect(keys).toEqual([requestKey, responseKey].sort());
  });

  it('records metadata only when no response body was returned', async () => {
    const user = await seedUser();
    const dataset = await frozenDataset(user.id);
    const submissionId = functionCase(dataset.pilot, 'dev-fn-clean').submissionIds[0]!;
    const target = studyTarget(dataset.revisionId, submissionId);
    await generateFeedback(
      feedbackDeps({
        transport: async () => {
          throw new Error('network down');
        },
      }),
      target,
      user.id,
    );

    const view = await readFeedback(feedbackDeps(), target);
    expect(view.state.attempts[0]).toMatchObject({
      status: 'failed',
      failureCode: 'provider_error',
      requestArchiveStatus: 'stored',
      responseArchiveStatus: 'none',
    });
    const keys = (await env.FEEDBACK_ARCHIVE.list()).objects.map((object) => object.key);
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/\/request\.json$/);
  });
});
