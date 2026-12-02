# Local verification for issue #16

**Status: local verification complete on 2026-12-02. Hosted DeepSeek smoke test pending.**

This record covers the DeepSeek provider profile. No live provider call was made from this environment, and no deployment was performed.

## Local checks

| Check | Result |
| --- | --- |
| `npm run typecheck` | Passed |
| `npm test` | 262 tests across 21 files passed |
| `python3 -m unittest discover -s runner -p 'test_*.py'` | 32 tests passed |

New coverage exercised at the generation seam:

- OpenAI default profile: exact endpoint, bearer key, request body bytes (including `store`, `strict`, and field order), and OpenAI provenance on the attempt.
- DeepSeek profile: exact endpoint, bearer key, request body bytes (no `store` or `strict`, `reasoning.effort: none`), and DeepSeek provenance on the attempt.
- Explicit and invalid reasoning efforts, including preserving the recognised provider when the effort is rejected.
- Unknown and explicitly blank provider names, missing profile key, and cross-profile key isolation.
- Content-filter stops as refusals; token-budget stops as incomplete; DeepSeek HTTP 402, 429, and 500 as provider errors.
- Reasoning output items ignored when extracting the message.
- DeepSeek study request archived byte for byte before the call.
- A saved draft remains readable when generation is unavailable.
- A DeepSeek draft can be accepted, edited, and rejected through the existing review flow.
- Migration `0007` backfills an existing attempt as OpenAI, preserves its draft, and accepts a new attempt with explicit provider values.

## Hosted smoke test — pending

This environment had no `DEEPSEEK_API_KEY`, so the live check that a real `deepseek-flash` response validates against the feedback contract is still required.

Operator steps:

1. Provision the secret directly: `npx wrangler secret put DEEPSEEK_API_KEY`.
2. Set `FEEDBACK_PROVIDER=deepseek` and `FEEDBACK_MODEL=deepseek-flash` in the Worker `vars`. Optionally set `FEEDBACK_REASONING_EFFORT=none` explicitly.
3. Apply `0007_feedback_provider.sql`, deploy, and generate feedback for a disposable function run.
4. Confirm the draft validates, and that the attempt records provider `deepseek`, endpoint `https://api.deepseek.com/responses`, model `deepseek-flash`, reasoning `none`, and the provider-reported model `DeepSeek-V4.1-Flash-1017`.
5. Record the deployed revision, attempt IDs, and outcome here. Do not include keys, source, prompts, or raw responses.
