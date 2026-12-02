import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { validateConfig } from '../src/config';
import { FEEDBACK_JSON_SCHEMA } from '../src/feedback-contract';
import { reviseAssignment } from '../src/repository';
import {
  DEEPSEEK_ENDPOINT,
  FEEDBACK_INSTRUCTIONS,
  FEEDBACK_MAX_CAPTURE_BYTES,
  FEEDBACK_MAX_OUTPUT_TOKENS,
  FEEDBACK_MAX_RESPONSE_BYTES,
  OPENAI_ENDPOINT,
} from '../src/feedback-provider';
import {
  appendFeedbackReview,
  generateFeedback,
  readFeedback,
  type FeedbackDeps,
} from '../src/feedback';
import {
  FeedbackTargetError,
  resolveFeedbackProjection,
  type FeedbackTarget,
} from '../src/feedback-evidence';
import {
  claimRun,
  markRunIncomplete,
  markTestRunning,
  recordTestResult,
} from '../src/runs';
import { seedUser } from './helpers';
import { assignmentConfig } from './fixtures';
import {
  captureTransport,
  completedEnvelope,
  completeRun,
  createFunctionVersion,
  createScriptVersion,
  feedbackDeps,
  FEEDBACK_NOW,
  providerFor,
  queuedRun,
  validFeedback,
} from './feedback-fixtures';

async function partialOutageRun(userId: string) {
  const version = await createFunctionVersion(userId);
  const seeded = await queuedRun(version, userId);
  await claimRun(env.DB, seeded.runId, FEEDBACK_NOW);
  await markTestRunning(env.DB, seeded.runId, 'list-argument', FEEDBACK_NOW);
  await markTestRunning(env.DB, seeded.runId, 'empty-list', FEEDBACK_NOW);
  await recordTestResult(env.DB, seeded.runId, 'list-argument', {
    status: 'pass',
    actualJson: '{"kind":"int","value":"4"}',
    stdout: 'lossy preview',
    stderr: '',
    stdoutLossy: true,
    outputTruncated: true,
    diagnostic: null,
    executionMs: 5,
    startupMs: 10,
    runnerWarm: false,
    now: FEEDBACK_NOW,
  });
  await markRunIncomplete(env.DB, seeded.runId, 'The runner stopped responding.', FEEDBACK_NOW);
  return seeded;
}

async function unavailableRun(userId: string) {
  const version = await createFunctionVersion(userId);
  const seeded = await queuedRun(version, userId);
  await claimRun(env.DB, seeded.runId, FEEDBACK_NOW);
  await markRunIncomplete(env.DB, seeded.runId, 'The runner did not start.', FEEDBACK_NOW);
  return seeded;
}

const target = (runId: string): FeedbackTarget => ({ kind: 'ordinary', runId });

describe('ordinary feedback generation', () => {
  it('builds one draft from the pinned projection without archiving ordinary requests', async () => {
    const user = await seedUser();
    const { runId, version } = await completeRun(await createFunctionVersion(user.id), user.id);
    const projection = await resolveFeedbackProjection(env.DB, target(runId));
    const feedback = validFeedback(projection);
    const provider = captureTransport(() => completedEnvelope(feedback));

    await generateFeedback(feedbackDeps({ transport: provider.transport }), target(runId), user.id);

    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0]).toMatchObject({
      url: OPENAI_ENDPOINT,
      authorization: 'Bearer openai-key',
    });
    const expectedBody = {
      model: 'test-model',
      store: false,
      stream: false,
      instructions: FEEDBACK_INSTRUCTIONS,
      input: projection.modelInputJson,
      max_output_tokens: FEEDBACK_MAX_OUTPUT_TOKENS,
      text: {
        format: {
          type: 'json_schema',
          name: 'direct_feedback',
          strict: true,
          schema: FEEDBACK_JSON_SCHEMA,
        },
      },
    };
    expect(provider.requests[0]!.text).toBe(JSON.stringify(expectedBody));

    const body = JSON.parse(provider.requests[0]!.text) as {
      input: string;
      instructions: string;
    };
    expect(body.instructions).toContain('Never describe a test whose outcome is unavailable');

    const input = JSON.parse(body.input) as {
      task: { title: string; entryPoint: string };
      rubric: { id: string }[];
      source: { text: string; lineCount: number };
      tests: { id: string; outcome: { available: boolean } }[];
    };
    expect(input.task.title).toBe('First positive value');
    expect(input.task.entryPoint).toBe('first_positive');
    expect(input.rubric.map((criterion) => criterion.id)).toEqual(['r1', 'r2']);
    expect(input.source.text).toBe(projection.source);
    expect(input.tests.map((test) => test.id)).toEqual(['list-argument', 'empty-list']);
    expect(body.input).not.toContain(version.id);
    expect(body.input).not.toContain(projection.provenance.rubricVersionId);
    expect(body.input).not.toContain('provenance');
    expect(body.input).not.toContain('dataset');

    const view = await readFeedback(feedbackDeps(), target(runId));
    expect(view.state.draft?.preReview).toEqual(feedback);
    expect(view.state.draft?.aiDraft).toEqual(feedback);
    expect(view.state.attempts[0]).toMatchObject({
      status: 'succeeded',
      providerId: 'openai',
      providerEndpoint: OPENAI_ENDPOINT,
      reasoningEffort: null,
      modelId: 'test-model',
      promptVersion: 'direct-feedback/v2',
      providerResponseId: 'resp_test',
      providerRequestId: 'req_test',
      requestArchiveStatus: 'not_required',
      failureCode: null,
    });
    expect((await env.FEEDBACK_ARCHIVE.list()).objects).toHaveLength(0);

    const reopened = captureTransport(() => completedEnvelope(feedback));
    await generateFeedback(feedbackDeps({ transport: reopened.transport }), target(runId), user.id);
    expect(reopened.requests).toHaveLength(0);
    const again = await readFeedback(feedbackDeps(), target(runId));
    expect(again.state.attempts).toHaveLength(1);
  });

  it('records a safe failure and no draft when the model is not configured', async () => {
    const user = await seedUser();
    const { runId } = await completeRun(await createFunctionVersion(user.id), user.id);
    let called = false;
    await generateFeedback(
      feedbackDeps({
        model: null,
        provider: providerFor('openai', undefined, null),
        transport: async () => {
          called = true;
          return completedEnvelope({});
        },
      }),
      target(runId),
      user.id,
    );

    expect(called).toBe(false);
    const view = await readFeedback(feedbackDeps(), target(runId));
    expect(view.state.draft).toBeNull();
    expect(view.state.attempts[0]).toMatchObject({
      status: 'failed',
      failureCode: 'model_unconfigured',
    });
  });

  it('keeps completed outcomes beside unavailable tests in a partial outage', async () => {
    const user = await seedUser();
    const { runId } = await partialOutageRun(user.id);
    const projection = await resolveFeedbackProjection(env.DB, target(runId));

    expect(projection.tests.map((test) => test.outcome)).toEqual([
      expect.objectContaining({
        available: true, status: 'pass', stdoutLossy: true, outputTruncated: true,
      }),
      expect.objectContaining({ available: false, status: 'infrastructure_failure' }),
    ]);
    expect(projection.modelInput.tests[0]?.outcome).toMatchObject({
      stdout: 'lossy preview', stdoutLossy: true, outputTruncated: true,
    });
    expect(projection.modelInput.tests[1]).toMatchObject({
      id: 'empty-list',
      expectation: { argumentsJson: '[[]]', expectedReturnJson: 'null' },
      outcome: { available: false, status: 'infrastructure_failure' },
    });

    const feedback = validFeedback(projection, (_row, index) => index === 1
      ? {
          evidence: [{ kind: 'test', testId: 'empty-list', aspect: 'expectation' }],
          insufficiency: 'The interrupted run did not record an observed result.',
        }
      : {});
    const provider = captureTransport(() => completedEnvelope(feedback));
    await generateFeedback(feedbackDeps({ transport: provider.transport }), target(runId), user.id);

    const view = await readFeedback(feedbackDeps(), target(runId));
    expect(view.state.draft?.preReview).toEqual(feedback);
  });

  it('supports code-and-rubric feedback when every outcome is unavailable', async () => {
    const user = await seedUser();
    const { runId } = await unavailableRun(user.id);
    const projection = await resolveFeedbackProjection(env.DB, target(runId));
    expect(projection.tests.every((test) => !test.outcome.available)).toBe(true);
    expect(projection.modelInput.tests[0]?.expectation.expectedReturnJson).toBe('4');

    const feedback = validFeedback(projection, () => ({
      evidence: [{ kind: 'source', startLine: 1, endLine: 2 }],
      insufficiency: 'No test outcome is available from this run.',
    }));
    const provider = captureTransport(() => completedEnvelope(feedback));
    await generateFeedback(feedbackDeps({ transport: provider.transport }), target(runId), user.id);
    expect((await readFeedback(feedbackDeps(), target(runId))).state.draft?.preReview).toEqual(feedback);
  });

  it('denies queued runs, script runs, and dataset authoring runs', async () => {
    const user = await seedUser();
    const queued = await queuedRun(await createFunctionVersion(user.id), user.id);
    await expect(resolveFeedbackProjection(env.DB, target(queued.runId))).rejects.toMatchObject({
      code: 'ineligible',
    });

    const script = await completeRun(await createScriptVersion(user.id), user.id);
    await expect(resolveFeedbackProjection(env.DB, target(script.runId))).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it('shares one live provider request between concurrent generation calls', async () => {
    const user = await seedUser();
    const { runId } = await completeRun(await createFunctionVersion(user.id), user.id);
    const projection = await resolveFeedbackProjection(env.DB, target(runId));
    const feedback = validFeedback(projection);

    let calls = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started: () => void = () => {};
    const providerStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const deps = feedbackDeps({
      transport: async () => {
        calls += 1;
        started();
        await gate;
        return completedEnvelope(feedback);
      },
    });

    const first = generateFeedback(deps, target(runId), user.id);
    await providerStarted;
    await generateFeedback(deps, target(runId), user.id);
    release();
    await first;

    expect(calls).toBe(1);
    const view = await readFeedback(feedbackDeps(), target(runId));
    expect(view.state.draft?.preReview).toEqual(feedback);
    expect(view.state.attempts.filter((attempt) => attempt.status === 'succeeded')).toHaveLength(1);
  });

  it('returns without a second provider call when the winning claim fails during the losing insert', async () => {
    const user = await seedUser();
    const { runId } = await completeRun(await createFunctionVersion(user.id), user.id);
    let signalStarted!: () => void;
    let finishWinner!: (response: Response) => void;
    const started = new Promise<void>((resolve) => { signalStarted = resolve; });
    const finish = new Promise<Response>((resolve) => { finishWinner = resolve; });
    const provider = captureTransport(() => {
      signalStarted();
      return finish;
    });
    const deps = feedbackDeps({ transport: provider.transport });
    const winner = generateFeedback(deps, target(runId), user.id);
    await started;

    // Run the real guarded INSERT, then finish the winner before returning its
    // result. A follow-up query for a draft or generating attempt finds neither.
    const db = {
      prepare(sql: string) {
        const statement = env.DB.prepare(sql);
        if (!sql.startsWith('INSERT INTO feedback_attempts')) return statement;
        return {
          bind(...args: unknown[]) {
            return {
              async run() {
                const result = await statement.bind(...args).run();
                finishWinner(new Response(null, { status: 503 }));
                await winner;
                return result;
              },
            };
          },
        };
      },
    } as D1Database;
    await generateFeedback({ ...deps, db }, target(runId), user.id);

    expect(provider.requests).toHaveLength(1);
    const { state } = await readFeedback(deps, target(runId));
    expect(state.draft).toBeNull();
    expect(state.attempts).toMatchObject([{ status: 'failed', failureCode: 'provider_error' }]);
  });

  it('keeps a valid saved criterion and test ID beyond 120 characters', async () => {
    const user = await seedUser();
    const version = await createFunctionVersion(user.id);
    const criterionId = 'criterion-' + 'a'.repeat(121);
    const testId = 'test-' + 'b'.repeat(121);
    const config = validateConfig(assignmentConfig({
      criteria: [{ id: criterionId, description: 'Order', expectedBehavior: 'Check order.' }],
      tests: [{ id: testId, arguments: '[[4]]', expectedReturn: '4' }],
    }));
    if (!config.ok) throw new Error(JSON.stringify(config.errors));
    const revised = await reviseAssignment(
      env.DB, version.assignmentId, version.id, config.config, user.id, FEEDBACK_NOW,
    );
    const { runId } = await completeRun(revised.version, user.id);
    const projection = await resolveFeedbackProjection(env.DB, target(runId));
    const feedback = validFeedback(projection, () => ({
      evidence: [{ kind: 'test', testId, aspect: 'outcome' }],
    }));
    const deps = feedbackDeps({ transport: async () => completedEnvelope(feedback) });
    await generateFeedback(deps, target(runId), user.id);
    expect((await readFeedback(deps, target(runId))).state.draft?.preReview).toEqual(feedback);
  });

  it('archives exact streamed bytes just above the parser limit', async () => {
    const user = await seedUser();
    const { runId } = await completeRun(await createFunctionVersion(user.id), user.id);
    const bytes = new Uint8Array(FEEDBACK_MAX_RESPONSE_BYTES + 1);
    bytes.set([0xff, 0, 0xfe]);
    bytes[bytes.length - 1] = 0xfb;
    const deps = feedbackDeps({
      transport: async () => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(bytes.subarray(0, FEEDBACK_MAX_RESPONSE_BYTES));
          controller.enqueue(bytes.subarray(FEEDBACK_MAX_RESPONSE_BYTES));
          controller.close();
        },
      })),
    });
    await generateFeedback(deps, target(runId), user.id);
    const { state } = await readFeedback(deps, target(runId));
    const attempt = state.attempts[0]!;
    expect(state.draft).toBeNull();
    expect(attempt).toMatchObject({
      status: 'failed', failureCode: 'invalid_response', responseArchiveStatus: 'stored',
    });
    const stored = await env.FEEDBACK_ARCHIVE.get(`ordinary-unusable/${attempt.id}/response.body`);
    expect(await stored?.arrayBuffer()).toEqual(bytes.buffer);
  });

  it.each(['oversize', 'interrupted'] as const)(
    'records failed capture without a partial object for an %s response stream',
    async (failure) => {
      const user = await seedUser();
      const { runId } = await completeRun(await createFunctionVersion(user.id), user.id);
      let cancelled = false;
      let pulls = 0;
      const deps = feedbackDeps({
        transport: async () => new Response(new ReadableStream({
          pull(controller) {
            if (pulls++ === 0) {
              controller.enqueue(new Uint8Array(failure === 'oversize' ? FEEDBACK_MAX_CAPTURE_BYTES : 1));
            } else if (failure === 'oversize') {
              controller.enqueue(new Uint8Array(1));
            } else {
              controller.error(new Error('Stream interrupted'));
            }
          },
          cancel() { cancelled = true; },
        })),
      });
      await generateFeedback(deps, target(runId), user.id);
      const { state } = await readFeedback(deps, target(runId));
      expect(state.attempts[0]).toMatchObject({
        status: 'failed', failureCode: 'invalid_response', responseArchiveStatus: 'failed',
      });
      expect(state.draft).toBeNull();
      expect((await env.FEEDBACK_ARCHIVE.list()).objects).toHaveLength(0);
      expect(cancelled).toBe(failure === 'oversize');
    },
  );

  it('cannot publish a late response after the lease expires', async () => {
    const user = await seedUser();
    const { runId } = await completeRun(await createFunctionVersion(user.id), user.id);
    const projection = await resolveFeedbackProjection(env.DB, target(runId));
    const feedback = validFeedback(projection);

    let clock = new Date(FEEDBACK_NOW);
    let calls = 0;
    const deps: FeedbackDeps = feedbackDeps({
      leaseMs: 60_000,
      now: () => new Date(clock),
      transport: async () => {
        calls += 1;
        if (calls === 1) clock = new Date(clock.getTime() + 121_000);
        return completedEnvelope(feedback);
      },
    });

    await generateFeedback(deps, target(runId), user.id);
    const late = await readFeedback(deps, target(runId));
    expect(late.state.draft).toBeNull();
    expect(late.state.attempts[0]).toMatchObject({
      status: 'failed',
      failureCode: 'lease_expired',
    });

    await generateFeedback(deps, target(runId), user.id);
    const retried = await readFeedback(deps, target(runId));
    expect(retried.state.draft?.preReview).toEqual(feedback);
    expect(retried.state.attempts).toHaveLength(2);
    expect(retried.state.attempts.filter((attempt) => attempt.status === 'succeeded')).toHaveLength(1);
  });

  it('records failed attempts for provider errors and unusable output', async () => {
    const user = await seedUser();
    const { runId } = await partialOutageRun(user.id);
    const projection = await resolveFeedbackProjection(env.DB, target(runId));
    const feedback = validFeedback(projection);

    const cases: {
      label: string;
      transport: () => Response;
      code: string;
    }[] = [
      {
        label: 'http error',
        transport: () => new Response('provider-detail-canary', { status: 500 }),
        code: 'provider_error',
      },
      {
        label: 'invalid json',
        transport: () => completedEnvelopeText('not json'),
        code: 'invalid_response',
      },
      {
        label: 'missing criterion',
        transport: () => completedEnvelope({
          ...feedback,
          criteria: feedback.criteria.slice(0, 1),
        }),
        code: 'criteria_mismatch',
      },
      {
        label: 'unavailable outcome',
        transport: () => completedEnvelope(validFeedback(projection, (_row, index) => index === 0
          ? {
              evidence: [{ kind: 'test', testId: 'empty-list', aspect: 'outcome' }],
            }
          : {})),
        code: 'unavailable_outcome_reference',
      },
    ];

    for (const testCase of cases) {
      const provider = captureTransport(testCase.transport);
      await generateFeedback(feedbackDeps({ transport: provider.transport }), target(runId), user.id);
      const view = await readFeedback(feedbackDeps(), target(runId));
      expect(view.state.draft, testCase.label).toBeNull();
      expect(view.state.attempts[0]?.failureCode, testCase.label).toBe(testCase.code);
    }
  });

  it('reports oversize evidence without calling the model', async () => {
    const user = await seedUser();
    const version = await createFunctionVersion(user.id);
    const { runId } = await completeRun(version, user.id);
    await env.DB.prepare(
      `UPDATE test_results SET stderr = ? WHERE run_id = ? AND test_id = 'list-argument'`,
    )
      .bind('x'.repeat(600 * 1024), runId)
      .run();

    await expect(resolveFeedbackProjection(env.DB, target(runId))).rejects.toMatchObject({
      code: 'oversize',
    });

    let called = false;
    await generateFeedback(
      feedbackDeps({
        transport: async () => {
          called = true;
          return completedEnvelope({ criteria: [] });
        },
      }),
      target(runId),
      user.id,
    );
    expect(called).toBe(false);
    const attempt = await env.DB.prepare(
      `SELECT a.status, a.failure_code FROM feedback_attempts a
       JOIN feedback_targets t ON t.id = a.target_id
       WHERE t.target_key = ? ORDER BY a.created_at DESC, a.rowid DESC LIMIT 1`,
    )
      .bind(`ordinary:${runId}`)
      .first<{ status: string; failure_code: string }>();
    expect(attempt).toMatchObject({ status: 'failed', failure_code: 'oversize' });
    const drafts = await env.DB.prepare('SELECT COUNT(*) AS count FROM feedback_drafts').first<{
      count: number;
    }>();
    expect(drafts?.count).toBe(0);
  });

  it('keeps using the run’s pinned rubric after a newer version is published', async () => {
    const user = await seedUser();
    const version = await createFunctionVersion(user.id);
    const { runId } = await completeRun(version, user.id);

    const revised = validateConfig(
      assignmentConfig({
        title: 'First positive value (revised)',
        criteria: [
          ...assignmentConfig().criteria,
          { id: 'r3', description: 'Added later', expectedBehavior: 'Not in the saved run.' },
        ],
      }),
    );
    if (!revised.ok) throw new Error(JSON.stringify(revised.errors));
    await reviseAssignment(
      env.DB,
      version.assignmentId,
      version.id,
      revised.config,
      user.id,
      '2026-11-29T10:00:00.000Z',
    );

    const projection = await resolveFeedbackProjection(env.DB, target(runId));
    expect(projection.assignment.title).toBe('First positive value');
    expect(projection.assignment.rubric.map((criterion) => criterion.id)).toEqual(['r1', 'r2']);
    expect(projection.provenance.assignmentVersionId).toBe(version.id);
    expect(projection.provenance.rubricVersionId).toBe(version.rubricVersionId);

    const feedback = validFeedback(projection);
    const provider = captureTransport(() => completedEnvelope(feedback));
    await generateFeedback(feedbackDeps({ transport: provider.transport }), target(runId), user.id);
    expect((await readFeedback(feedbackDeps(), target(runId))).state.draft?.preReview).toEqual(feedback);
  });

  it('rejects a read when the persisted target digest no longer matches', async () => {
    const user = await seedUser();
    const { runId } = await completeRun(await createFunctionVersion(user.id), user.id);
    const target = { kind: 'ordinary' as const, runId };
    const projection = await resolveFeedbackProjection(env.DB, target);
    const feedback = validFeedback(projection);
    await generateFeedback(
      feedbackDeps({ transport: async () => completedEnvelope(feedback) }),
      target,
      user.id,
    );

    await env.DB.prepare(
      'UPDATE feedback_targets SET evidence_digest = ? WHERE target_key = ?',
    )
      .bind('a-different-digest', `ordinary:${runId}`)
      .run();

    await expect(readFeedback(feedbackDeps(), target)).rejects.toMatchObject({
      code: 'evidence_changed',
    });
  });

  it('records provider identifiers from a failed envelope', async () => {
    const user = await seedUser();
    const { runId } = await completeRun(await createFunctionVersion(user.id), user.id);
    await generateFeedback(
      feedbackDeps({
        transport: async () => new Response(
          JSON.stringify({
            id: 'resp_error',
            model: 'test-model-error',
            error: { message: 'The request was rejected.' },
          }),
          {
            status: 500,
            headers: { 'content-type': 'application/json', 'x-request-id': 'req_error' },
          },
        ),
      }),
      target(runId),
      user.id,
    );

    const view = await readFeedback(feedbackDeps(), target(runId));
    expect(view.state.attempts[0]).toMatchObject({
      status: 'failed',
      failureCode: 'provider_error',
      providerModel: 'test-model-error',
      providerResponseId: 'resp_error',
      providerRequestId: 'req_error',
    });
  });

  it('rejects a nonexistent run with a not-found target error', async () => {
    await expect(
      resolveFeedbackProjection(env.DB, target('00000000-0000-0000-0000-000000000000')),
    ).rejects.toBeInstanceOf(FeedbackTargetError);
  });
});

describe('DeepSeek provider profile', () => {
  const deepseekDeps = (overrides: Partial<FeedbackDeps> = {}): FeedbackDeps => feedbackDeps({
    provider: providerFor('deepseek', undefined, 'deepseek-key'),
    model: 'deepseek-flash',
    ...overrides,
  });

  const deepseekEnvelope = (output: unknown): Response => completedEnvelope(output, {
    id: 'resp_ds',
    model: 'DeepSeek-V4.1-Flash-1017',
    requestId: null,
  });

  it('sends the DeepSeek Responses request and records provider provenance', async () => {
    const user = await seedUser();
    const { runId } = await completeRun(await createFunctionVersion(user.id), user.id);
    const projection = await resolveFeedbackProjection(env.DB, target(runId));
    const feedback = validFeedback(projection);
    const provider = captureTransport(() => deepseekEnvelope(feedback));
    const deps = deepseekDeps({ transport: provider.transport });

    await generateFeedback(deps, target(runId), user.id);

    expect(provider.requests[0]).toMatchObject({
      url: DEEPSEEK_ENDPOINT,
      authorization: 'Bearer deepseek-key',
    });
    const expectedBody = {
      model: 'deepseek-flash',
      stream: false,
      instructions: FEEDBACK_INSTRUCTIONS,
      input: projection.modelInputJson,
      max_output_tokens: FEEDBACK_MAX_OUTPUT_TOKENS,
      text: {
        format: {
          type: 'json_schema',
          name: 'direct_feedback',
          schema: FEEDBACK_JSON_SCHEMA,
        },
      },
      reasoning: { effort: 'none' },
    };
    expect(provider.requests[0]!.text).toBe(JSON.stringify(expectedBody));

    const view = await readFeedback(deps, target(runId));
    expect(view.state.draft?.preReview).toEqual(feedback);
    expect(view.state.attempts[0]).toMatchObject({
      status: 'succeeded',
      providerId: 'deepseek',
      providerEndpoint: DEEPSEEK_ENDPOINT,
      modelId: 'deepseek-flash',
      reasoningEffort: 'none',
      providerModel: 'DeepSeek-V4.1-Flash-1017',
      providerResponseId: 'resp_ds',
      providerRequestId: null,
    });
  });

  it('sends and records an explicit reasoning effort', async () => {
    const user = await seedUser();
    const { runId } = await completeRun(await createFunctionVersion(user.id), user.id);
    const projection = await resolveFeedbackProjection(env.DB, target(runId));
    const feedback = validFeedback(projection);
    const provider = captureTransport(() => deepseekEnvelope(feedback));
    const deps = deepseekDeps({
      provider: providerFor('deepseek', 'high', 'deepseek-key'),
      transport: provider.transport,
    });

    await generateFeedback(deps, target(runId), user.id);

    const body = JSON.parse(provider.requests[0]!.text) as { reasoning?: { effort: string } };
    expect(body.reasoning).toEqual({ effort: 'high' });
    const view = await readFeedback(deps, target(runId));
    expect(view.state.attempts[0]?.reasoningEffort).toBe('high');
  });

  it.each([
    ['content_filter', 'provider_refusal'],
    ['max_output_tokens', 'provider_incomplete'],
  ] as const)('maps a %s stop to %s', async (reason, code) => {
    const user = await seedUser();
    const { runId } = await completeRun(await createFunctionVersion(user.id), user.id);
    const deps = deepseekDeps({
      transport: async () => new Response(
        JSON.stringify({
          id: 'resp_stop',
          model: 'DeepSeek-V4.1-Flash-1017',
          status: 'incomplete',
          incomplete_details: { reason },
          output: [],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    });

    await generateFeedback(deps, target(runId), user.id);

    const view = await readFeedback(deps, target(runId));
    expect(view.state.draft).toBeNull();
    expect(view.state.attempts[0]).toMatchObject({
      status: 'failed',
      failureCode: code,
      responseArchiveStatus: 'stored',
    });
  });

  it.each([402, 429, 500])('records DeepSeek HTTP %i as a provider error', async (status) => {
    const user = await seedUser();
    const { runId } = await completeRun(await createFunctionVersion(user.id), user.id);
    const canary = 'deepseek-error-canary';
    const deps = deepseekDeps({
      transport: async () => new Response(canary, { status }),
    });

    await generateFeedback(deps, target(runId), user.id);

    const view = await readFeedback(deps, target(runId));
    expect(view.state.draft).toBeNull();
    expect(view.state.attempts[0]).toMatchObject({
      status: 'failed',
      failureCode: 'provider_error',
      responseArchiveStatus: 'stored',
    });
    expect(JSON.stringify(view.state.attempts[0])).not.toContain(canary);
  });

  it('ignores reasoning output when extracting the answer', async () => {
    const user = await seedUser();
    const { runId } = await completeRun(await createFunctionVersion(user.id), user.id);
    const projection = await resolveFeedbackProjection(env.DB, target(runId));
    const feedback = validFeedback(projection);
    const deps = deepseekDeps({
      transport: async () => new Response(
        JSON.stringify({
          id: 'resp_reasoning',
          model: 'DeepSeek-V4.1-Flash-1017',
          status: 'completed',
          output: [
            {
              type: 'reasoning',
              content: [{ type: 'reasoning_text', text: '{"criteria":[]}' }],
            },
            {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: JSON.stringify(feedback) }],
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    });

    await generateFeedback(deps, target(runId), user.id);

    const view = await readFeedback(deps, target(runId));
    expect(view.state.draft?.preReview).toEqual(feedback);
  });

  it('reports an unknown provider without calling it', async () => {
    const user = await seedUser();
    const { runId } = await completeRun(await createFunctionVersion(user.id), user.id);
    let called = false;
    await generateFeedback(
      feedbackDeps({
        provider: null,
        transport: async () => {
          called = true;
          return deepseekEnvelope({ criteria: [] });
        },
      }),
      target(runId),
      user.id,
    );

    expect(called).toBe(false);
    const view = await readFeedback(feedbackDeps(), target(runId));
    expect(view.state.draft).toBeNull();
    expect(view.state.attempts[0]).toMatchObject({
      status: 'failed',
      failureCode: 'provider_unconfigured',
    });
  });

  it('does not call DeepSeek without its own key', async () => {
    const user = await seedUser();
    const { runId } = await completeRun(await createFunctionVersion(user.id), user.id);
    let called = false;
    await generateFeedback(
      deepseekDeps({
        provider: providerFor('deepseek', undefined, null),
        transport: async () => {
          called = true;
          return deepseekEnvelope({ criteria: [] });
        },
      }),
      target(runId),
      user.id,
    );

    expect(called).toBe(false);
    const view = await readFeedback(deepseekDeps(), target(runId));
    expect(view.state.draft).toBeNull();
    expect(view.state.attempts[0]).toMatchObject({
      status: 'failed',
      failureCode: 'model_unconfigured',
      providerId: 'deepseek',
      providerEndpoint: DEEPSEEK_ENDPOINT,
    });
  });

  it('keeps the selected provider when its reasoning setting is invalid', async () => {
    const user = await seedUser();
    const { runId } = await completeRun(await createFunctionVersion(user.id), user.id);
    let called = false;
    const deps = deepseekDeps({
      provider: providerFor('deepseek', 'minimal', 'deepseek-key'),
      transport: async () => {
        called = true;
        return deepseekEnvelope({ criteria: [] });
      },
    });

    await generateFeedback(deps, target(runId), user.id);

    expect(called).toBe(false);
    const view = await readFeedback(deps, target(runId));
    expect(view.state.draft).toBeNull();
    expect(view.state.attempts[0]).toMatchObject({
      status: 'failed',
      failureCode: 'provider_unconfigured',
      providerId: 'deepseek',
      providerEndpoint: DEEPSEEK_ENDPOINT,
      reasoningEffort: null,
    });
  });

  it('reviews a DeepSeek draft through accept, edit, and reject', async () => {
    const user = await seedUser();
    const { runId } = await completeRun(await createFunctionVersion(user.id), user.id);
    const projection = await resolveFeedbackProjection(env.DB, target(runId));
    const feedback = validFeedback(projection);
    const deps = deepseekDeps({ transport: async () => deepseekEnvelope(feedback) });

    await generateFeedback(deps, target(runId), user.id);
    const draftId = (await readFeedback(deps, target(runId))).state.draft!.id;

    await appendFeedbackReview(deps, target(runId), user.id, {
      draftId,
      expectedRevision: 0,
      decision: 'accept',
    });
    await appendFeedbackReview(deps, target(runId), user.id, {
      draftId,
      expectedRevision: 1,
      decision: 'edit',
      edit: feedback,
    });
    const view = await appendFeedbackReview(deps, target(runId), user.id, {
      draftId,
      expectedRevision: 2,
      decision: 'reject',
    });

    expect(view.state.draft?.reviews.map((review) => review.decision))
      .toEqual(['accept', 'edit', 'reject']);
  });
});

function completedEnvelopeText(text: string): Response {
  return new Response(
    JSON.stringify({
      id: 'resp_test',
      model: 'test-model',
      status: 'completed',
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
    }),
    { status: 200, headers: { 'content-type': 'application/json', 'x-request-id': 'req_test' } },
  );
}
