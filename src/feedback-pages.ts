import type { SessionUser } from './auth';
import type {
  EvidenceReference,
  FeedbackDocument,
  CriterionFeedback,
} from './feedback-contract';
import type { FeedbackTestView, FeedbackProjection } from './feedback-evidence';
import {
  FEEDBACK_FAILURE_MESSAGES,
  type FeedbackFailureCode,
  type FeedbackView,
} from './feedback';
import type {
  FeedbackAttemptView,
  FeedbackReviewView,
} from './feedback-repository';
import { escapeHtml, shell } from './html';
import { formatTimestamp } from './pages';
import { splitSourceLines } from './source-lines';
import type { StudyCaseSummary } from './dataset-repository';

export interface FeedbackNotice {
  kind: 'ok' | 'warn' | 'error';
  message: string;
}

export interface FeedbackPageOptions {
  backHref: string;
  backLabel: string;
  generationAvailable: boolean;
  csrfToken: string;
  notice?: FeedbackNotice;
  /** Preserves submitted edits after a stale save or validation error. */
  editDraft?: FeedbackDocument;
  expectedRevision?: number;
}

export function feedbackPage(
  user: SessionUser,
  view: FeedbackView,
  options: FeedbackPageOptions,
): string {
  const { projection, state } = view;
  const draft = state.draft;
  const latestRevision = draft?.reviews.at(-1)?.revisionNumber ?? 0;
  const expectedRevision = options.expectedRevision ?? latestRevision;
  const editing = options.editDraft ?? latestEffective(draft) ?? draft?.preReview;

  const body = `<div class="head">
  <div>
    <h1>Direct AI feedback</h1>
    <p class="muted">${escapeHtml(projection.assignment.title)} · ${escapeHtml(projection.provenance.kind === 'study' ? 'Frozen study submission' : 'Ordinary submission')} · ${projection.lines.length} source lines · ${projection.tests.length} tests</p>
  </div>
  <div class="actions">
    <a class="button" href="${escapeHtml(options.backHref)}">${escapeHtml(options.backLabel)}</a>
  </div>
</div>
${noticeBlock(options.notice)}
${projectionPanel(projection)}
${attemptPanel(view, options)}
${draft === null ? '' : draftPanel(user, view, editing, expectedRevision, options)}`;

  return shell({ title: 'Direct AI feedback', user, body });
}

function noticeBlock(notice: FeedbackNotice | undefined): string {
  if (notice === undefined) return '';
  const className = notice.kind === 'ok'
    ? 'alert alert-ok'
    : notice.kind === 'warn'
      ? 'alert alert-warn'
      : 'alert alert-error';
  return `<div class="${className}" role="alert">${escapeHtml(notice.message)}</div>`;
}

function projectionPanel(projection: FeedbackProjection): string {
  const rubric = projection.assignment.rubric
    .map(
      (criterion, index) => `<div class="row-card">
    <div class="row-head"><span class="row-title">${index + 1} · ${escapeHtml(criterion.id)}</span></div>
    <p><strong>${escapeHtml(criterion.description)}</strong></p>
    <p class="muted small">${escapeHtml(criterion.expectedBehavior)}</p>
  </div>`,
    )
    .join('');

  const tests = projection.tests.map((test) => testRow(test)).join('');
  const lines = splitSourceLines(projection.source)
    .map(
      (line, index) =>
        `<div class="source-line"><span class="source-number">${index + 1}</span><span class="source-code">${escapeHtml(line)}</span></div>`,
    )
    .join('');

  return `<div class="split">
  <section class="panel">
    <div class="panel-top"><h2>Pinned source</h2><span class="tag">${projection.source.length} chars</span></div>
    <div class="source" id="source-lines" role="region" aria-label="Pinned source with line numbers" tabindex="0">${lines}</div>
  </section>
  <div class="stack">
    <section class="panel">
      <div class="panel-top"><h2>Pinned rubric</h2><span class="tag">${projection.assignment.rubric.length}</span></div>
      ${rubric}
    </section>
    <section class="panel">
      <div class="panel-top"><h2>Supplied tests</h2><span class="tag">${projection.tests.length}</span></div>
      <div class="table-wrap"><table>
        <thead><tr><th>Test</th><th>Expectation</th><th>Outcome</th></tr></thead>
        <tbody>${tests}</tbody>
      </table></div>
    </section>
    <section class="panel pad">
      <h2>Package references</h2>
      <p class="small muted">Entry point <span class="mono">${escapeHtml(projection.assignment.entryPoint ?? '—')}</span></p>
      <p class="small muted prewrap">Rubric version <span class="mono">${escapeHtml(projection.provenance.rubricVersionId)}</span><br>Test suite version <span class="mono">${escapeHtml(projection.provenance.testSuiteVersionId)}</span><br>Run <span class="mono">${escapeHtml(projection.provenance.runId)}</span></p>
      <p class="small muted prewrap">Evidence projection ${escapeHtml(projection.projectionVersion)} · digest <span class="mono">${escapeHtml(projection.digest)}</span></p>
    </section>
  </div>
</div>`;
}

function testRow(test: FeedbackTestView): string {
  const outcome = test.outcome.available
    ? `<span class="tag ${test.outcome.status === 'pass' ? 'ok' : 'warn'}">${escapeHtml(test.outcome.status)}</span>
       ${test.outcome.actualReturnJson === null ? '<span class="small muted">No return recorded</span>' : `<span class="small mono prewrap">${escapeHtml(test.outcome.actualReturnJson)}</span>`}`
    : `<span class="tag bad">unavailable</span> <span class="small muted">${escapeHtml(test.outcome.status)}</span>`;
  return `<tr>
  <td><code>${escapeHtml(test.id)}</code></td>
  <td class="small mono prewrap">args ${escapeHtml(test.expectation.argumentsJson ?? '—')}<br>expected ${escapeHtml(test.expectation.expectedReturnJson ?? '—')}</td>
  <td>${outcome}</td>
</tr>`;
}

function attemptPanel(view: FeedbackView, options: FeedbackPageOptions): string {
  const attempts = view.state.attempts;
  const rows = attempts.length === 0
    ? '<tr><td colspan="5" class="small muted">No generation attempt yet.</td></tr>'
    : attempts.map((attempt) => attemptRow(attempt)).join('');
  const active = attempts.find((attempt) => attempt.status === 'generating');
  const draft = view.state.draft;
  const failed = attempts.find((attempt) => attempt.status === 'failed');

  let action: string;
  if (draft !== null) {
    action = '<p class="small muted">A reviewable draft exists, so generation is closed. Use the review actions below.</p>';
  } else if (active !== undefined) {
    action = `<div class="alert alert-warn" role="status"><strong>Generation in progress.</strong> Attempt <span class="mono">${escapeHtml(active.id)}</span> holds the claim. Reload this page to see the result.</div>`;
  } else if (options.generationAvailable) {
    action = `<form method="post" action="${escapeHtml(currentAction(view))}" class="actions">
      <input type="hidden" name="_csrf" value="${escapeHtml(options.csrfToken)}">
      <button class="primary" type="submit">${failed === undefined ? 'Generate feedback' : 'Retry generation'}</button>
    </form>`;
  } else {
    action = '<div class="alert alert-warn" role="status"><strong>Generation is unavailable.</strong> This deployment has no feedback model configured. Saved drafts remain reviewable.</div>';
  }

  return `<section class="panel end">
  <div class="panel-top"><h2>Generation attempts</h2><span class="tag">${attempts.length}</span></div>
  <div class="table-wrap"><table>
    <thead><tr><th>Attempt</th><th>Status</th><th>Model / prompt</th><th>Failure</th><th>Archive</th></tr></thead>
    <tbody>${rows}</tbody>
  </table></div>
  <div class="pad stack">${action}</div>
</section>`;
}

function attemptRow(attempt: FeedbackAttemptView): string {
  const statusClass = attempt.status === 'succeeded'
    ? 'ok'
    : attempt.status === 'generating'
      ? 'info'
      : 'bad';
  const failure = attempt.failureCode === null
    ? '—'
    : failureLabel(attempt.failureCode);
  return `<tr>
  <td class="small"><span class="mono">${escapeHtml(attempt.id)}</span><br>${escapeHtml(formatTimestamp(attempt.createdAt))}<br>${escapeHtml(attempt.providerResponseId ?? '')}</td>
  <td><span class="tag ${statusClass}">${escapeHtml(attempt.status)}</span></td>
  <td class="small"><span class="mono">${escapeHtml(attempt.modelId)}</span><br>${escapeHtml(attempt.promptVersion)} · ${escapeHtml(attempt.schemaVersion)}</td>
  <td class="small">${failure}</td>
  <td class="small">${escapeHtml(archiveLabel(attempt))}</td>
</tr>`;
}

function archiveLabel(attempt: FeedbackAttemptView): string {
  const request = attempt.requestArchiveStatus === 'stored'
    ? 'request stored'
    : attempt.requestArchiveStatus === 'failed'
      ? 'request archive failed'
      : 'no request archive';
  const response = attempt.responseArchiveStatus === 'stored'
    ? 'response stored'
    : attempt.responseArchiveStatus === 'failed'
      ? 'response archive failed'
      : 'no response archive';
  return `${request} · ${response}`;
}

function failureLabel(code: string): string {
  const message = FEEDBACK_FAILURE_MESSAGES[code as FeedbackFailureCode];
  return message === undefined ? '<span class="small muted">Recorded failure</span>' : escapeHtml(message);
}

function draftPanel(
  user: SessionUser,
  view: FeedbackView,
  editing: FeedbackDocument | undefined,
  expectedRevision: number,
  options: FeedbackPageOptions,
): string {
  const draft = view.state.draft!;
  const latest = draft.reviews.at(-1);
  const effective = latestEffective(draft) ?? draft.preReview;
  const approved = latest === undefined || latest.decision !== 'reject';
  const acceptLabel = draft.reviews.some((review) => review.decision === 'edit')
    ? 'Accept original'
    : 'Accept';
  const rows = readonlyRows(view, effective);
  const original = readonlyRows(view, draft.preReview);
  const aiDraft = JSON.stringify(draft.aiDraft) === JSON.stringify(draft.preReview)
    ? ''
    : `<details class="pad"><summary class="small"><strong>Original AI draft (before automatic processing)</strong></summary>${readonlyRows(view, draft.aiDraft)}</details>`;
  const history = reviewHistory(draft.preReview, draft.reviews);
  const editRows = editing === undefined
    ? ''
    : editing.criteria.map((criterion, index) => editRow(view, criterion, index)).join('');

  const summary = approved
    ? `<div class="alert alert-ok" role="status"><strong>${escapeHtml(decisionLabel(latest))}.</strong> Revision ${latest?.revisionNumber ?? 0} by ${escapeHtml(latest?.actor.email ?? '')} at ${escapeHtml(formatTimestamp(latest?.createdAt ?? draft.createdAt))}.</div>`
    : '<div class="alert alert-warn" role="status"><strong>Rejected.</strong> No feedback is currently approved for this draft.</div>';

  const reviewForm = `<form method="post" action="${escapeHtml(reviewAction(view))}" class="stack">
  <input type="hidden" name="_csrf" value="${escapeHtml(user.csrfToken)}">
  <input type="hidden" name="draftId" value="${escapeHtml(draft.id)}">
  <input type="hidden" name="expectedRevision" value="${expectedRevision}">
  <div class="stack">${editRows}</div>
  <div class="actions">
    <button class="primary" type="submit" name="decision" value="accept">${escapeHtml(acceptLabel)}</button>
    <button type="submit" name="decision" value="edit">Save edit and approve</button>
    <button type="submit" name="decision" value="reject">Reject</button>
  </div>
</form>`;

  return `<section class="panel end" id="draft">
  <div class="panel-top">
    <h2>Feedback draft</h2>
    <span class="tag ${approved ? 'ok' : 'warn'}">${approved ? 'approved' : 'rejected'}</span>
  </div>
  <div class="pad">${summary}</div>
  ${rows}
  <details class="pad"><summary class="small"><strong>Original pre-review feedback</strong></summary>${original}</details>
  ${aiDraft}
  <div class="pad">
    <p class="small muted">The original AI draft is preserved separately from the pre-review snapshot. Both are immutable; reviews append revisions.</p>
  </div>
  <div class="panel-top"><h2>Review history</h2><span class="tag">${draft.reviews.length}</span></div>
  ${history}
  <div class="panel-top"><h2>Record a decision</h2></div>
  <div class="pad">${reviewForm}</div>
</section>`;
}

function readonlyRows(view: FeedbackView, document: FeedbackDocument): string {
  return document.criteria.map((criterion, index) => {
    const rubric = view.projection.assignment.rubric[index];
    return `<div class="row-card">
      <div class="row-head">
        <span class="row-title">${index + 1} · ${escapeHtml(rubric?.id ?? criterion.criterionId)}</span>
      </div>
      <p><strong>Finding.</strong> ${escapeHtml(criterion.finding)}</p>
      <p><strong>Next step.</strong> ${escapeHtml(criterion.nextStep)}</p>
      <p class="small">${criterion.evidence.length === 0 ? '<span class="muted">No supporting evidence.</span>' : criterion.evidence.map((reference) => citation(view.projection, reference)).join(' · ')}</p>
      ${criterion.insufficiency === null ? '' : `<p class="small muted"><strong>Insufficiency.</strong> ${escapeHtml(criterion.insufficiency)}</p>`}
    </div>`;
  }).join('');
}

function editRow(
  view: FeedbackView,
  criterion: CriterionFeedback,
  index: number,
): string {
  const name = (field: string) => `criteria[${index}][${field}]`;
  const source = criterion.evidence.find(
    (reference): reference is Extract<EvidenceReference, { kind: 'source' }> =>
      reference.kind === 'source',
  );
  const selected = new Set(
    criterion.evidence
      .filter((reference) => reference.kind === 'test')
      .map((reference) => `${reference.testId}|${reference.aspect}`),
  );
  const options = view.projection.tests.flatMap((test) => {
    const aspects = test.outcome.available
      ? (['expectation', 'outcome'] as const)
      : (['expectation'] as const);
    return aspects.map((aspect) => {
      const value = `${test.id}|${aspect}`;
      return `<option value="${escapeHtml(value)}"${selected.has(value) ? ' selected' : ''}>${escapeHtml(test.id)} · ${aspect}</option>`;
    });
  }).join('');
  const rubric = view.projection.assignment.rubric[index];

  return `<div class="row-card">
    <div class="row-head"><span class="row-title">${index + 1} · ${escapeHtml(rubric?.id ?? criterion.criterionId)}</span></div>
    <div class="fields">
      <label class="wide">Finding
        <textarea name="${escapeHtml(name('finding'))}" rows="3">${escapeHtml(criterion.finding)}</textarea>
      </label>
      <label class="wide">Next step
        <textarea name="${escapeHtml(name('nextStep'))}" rows="2">${escapeHtml(criterion.nextStep)}</textarea>
      </label>
      <label class="wide">Insufficiency note (required when no evidence is selected)
        <textarea name="${escapeHtml(name('insufficiency'))}" rows="2">${escapeHtml(criterion.insufficiency ?? '')}</textarea>
      </label>
      <label>Source start line
        <input name="${escapeHtml(name('sourceStart'))}" inputmode="numeric" value="${source === undefined ? '' : source.startLine}">
      </label>
      <label>Source end line
        <input name="${escapeHtml(name('sourceEnd'))}" inputmode="numeric" value="${source === undefined ? '' : source.endLine}">
      </label>
      <label class="wide">Test evidence (choose only supplied expectations or available outcomes)
        <select name="${escapeHtml(name('testRef'))}" multiple size="${Math.min(8, Math.max(2, options.length))}">${options}</select>
      </label>
    </div>
  </div>`;
}

function citation(projection: FeedbackProjection, reference: EvidenceReference): string {
  if (reference.kind === 'source') {
    return `<a href="#source-lines">lines ${reference.startLine}–${reference.endLine}</a>`;
  }
  const test = projection.tests.find((candidate) => candidate.id === reference.testId);
  if (test === undefined) {
    return `<code>${escapeHtml(reference.testId)}</code> ${escapeHtml(reference.aspect)} <span class="muted">(unresolved test reference)</span>`;
  }
  if (projection.provenance.kind === 'ordinary') {
    return `<a href="/runs/${escapeHtml(projection.provenance.runId)}/tests/${escapeHtml(test.id)}">test <code>${escapeHtml(test.id)}</code></a> · ${escapeHtml(reference.aspect)}`;
  }
  return `test <code>${escapeHtml(test.id)}</code> · ${escapeHtml(reference.aspect)}`;
}

function reviewHistory(
  preReview: FeedbackDocument,
  reviews: FeedbackReviewView[],
): string {
  if (reviews.length === 0) {
    return '<div class="pad small muted">No review decisions yet. The pre-review snapshot is the current baseline.</div>';
  }
  let baseline = preReview;
  const rows = reviews.map((review) => {
    const changes = review.effective === null ? [] : describeChanges(baseline, review.effective);
    if (review.effective !== null) baseline = review.effective;
    const changesText = review.decision === 'reject'
      ? '<span class="muted">No approved feedback.</span>'
      : changes.length === 0
        ? '<span class="muted">No content change.</span>'
        : `<ul class="small">${changes.map((change) => `<li>${escapeHtml(change)}</li>`).join('')}</ul>`;
    return `<tr>
  <td>${review.revisionNumber}</td>
  <td><span class="tag ${review.decision === 'reject' ? 'bad' : 'ok'}">${escapeHtml(review.decision)}</span></td>
  <td class="small">${escapeHtml(review.actor.email)}<br>${escapeHtml(formatTimestamp(review.createdAt))}</td>
  <td>${changesText}</td>
</tr>`;
  }).join('');
  return `<div class="table-wrap"><table>
    <thead><tr><th>Revision</th><th>Decision</th><th>Actor</th><th>Changes</th></tr></thead>
    <tbody>${rows}</tbody>
  </table></div>`;
}

function describeChanges(before: FeedbackDocument, after: FeedbackDocument): string[] {
  const changes: string[] = [];
  for (const [index, criterion] of after.criteria.entries()) {
    const previous = before.criteria[index];
    const label = criterion.criterionId;
    if (previous === undefined) {
      changes.push(`${label}: row added`);
      continue;
    }
    if (previous.finding !== criterion.finding) changes.push(`${label}: finding revised`);
    if (previous.nextStep !== criterion.nextStep) changes.push(`${label}: next step revised`);
    if (previous.insufficiency !== criterion.insufficiency) {
      changes.push(`${label}: insufficiency note revised`);
    }
    if (JSON.stringify(previous.evidence) !== JSON.stringify(criterion.evidence)) {
      changes.push(`${label}: evidence references changed`);
    }
  }
  return changes;
}

function latestEffective(
  draft: FeedbackView['state']['draft'],
): FeedbackDocument | null {
  if (draft === null) return null;
  for (let index = draft.reviews.length - 1; index >= 0; index -= 1) {
    const review = draft.reviews[index]!;
    if (review.effective !== null) return review.effective;
  }
  return null;
}

function decisionLabel(review: FeedbackReviewView | undefined): string {
  if (review === undefined) return 'Pre-review feedback';
  if (review.decision === 'accept') return 'Original feedback accepted';
  if (review.decision === 'edit') return 'Edited feedback approved';
  return 'Feedback rejected';
}

function currentAction(view: FeedbackView): string {
  const provenance = view.projection.provenance;
  if (provenance.kind === 'study' && provenance.datasetRevisionId !== null) {
    return `/datasets/${provenance.datasetRevisionId}/study/feedback/${provenance.datasetSubmissionId}?use=${provenance.studyUse}`;
  }
  return `/runs/${provenance.runId}/feedback`;
}

function reviewAction(view: FeedbackView): string {
  return `${currentAction(view)}/review`;
}

export function studyFeedbackPickerPage(
  user: SessionUser,
  options: {
    revisionId: string;
    datasetId: string;
    packageRevision: string;
    pilot: StudyCaseSummary[];
    main: StudyCaseSummary[] | null;
  },
): string {
  const section = (label: string, use: 'pilot' | 'main', cases: StudyCaseSummary[]) => {
    const functionCases = cases.filter((studyCase) => studyCase.format === 'function');
    const rows = functionCases.length === 0
      ? '<p class="muted small">No eligible function submissions.</p>'
      : functionCases.map((studyCase) => `<div class="row-card">
        <div class="row-head"><span class="row-title mono">${escapeHtml(studyCase.caseKey)}</span><span class="tag">function</span></div>
        <div class="actions">${studyCase.submissionIds.map((submissionId) =>
          `<a class="button" href="/datasets/${escapeHtml(options.revisionId)}/study/feedback/${escapeHtml(submissionId)}?use=${use}">Open submission ${escapeHtml(submissionId.slice(0, 8))}</a>`).join('')}</div>
      </div>`).join('');
    return `<section class="panel">
      <div class="panel-top"><h2>${escapeHtml(label)}</h2><span class="tag">${functionCases.length} function cases</span></div>
      ${rows}
    </section>`;
  };

  const mainSection = options.main === null
    ? `<section class="panel pad"><h2>Main study</h2><p class="muted small">Held-out cases stay authoring-only until a researcher releases this frozen revision after the protocol lock.</p></section>`
    : section('Main study · held-out', 'main', options.main);

  const body = `<div class="head">
  <div>
    <h1>Study feedback</h1>
    <p class="muted">${escapeHtml(options.datasetId)} · revision ${escapeHtml(options.packageRevision)}. Only the frozen, allowlisted study projection reaches the model.</p>
  </div>
  <div class="actions"><a class="button" href="/datasets/${escapeHtml(options.revisionId)}">Dataset revision</a></div>
</div>
${section('Pilot · development', 'pilot', options.pilot)}
${mainSection}`;

  return shell({ title: 'Study feedback', user, body });
}
