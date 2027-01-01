<p align="center"><img src="assets/icon.svg" width="96" height="96" alt="Model Release Radar icon"></p>

# Model Release Radar

A Next.js + Convex app that watches selected AI labs and sends Telegram alerts for verified model releases.

A release is sent only when it has an official page of its own from a selected lab and the AI classifier confirms that the page releases a new model of that lab.

## Selected Labs And Rejection Policy

### Sendable Labs

| Lab | Sendable source rule |
| --- | --- |
| OpenAI | Official OpenAI news/article page for a new model release |
| Anthropic | Official Anthropic news/article page for a new Claude model release |
| Google Gemini / DeepMind | Official Google, DeepMind, or Google Developers blog article for a Gemini/DeepMind model release |
| Mistral | Official Mistral news/article page for a new model release |
| DeepSeek | Official DeepSeek API docs/news article for a new model release |
| Meta | Official AI at Meta blog article for a new model release, for example Llama or Muse |
| xAI | Official xAI news article for a Grok model release |
| Qwen | Official qwen.ai blog article |
| Kimi / Moonshot | Official Kimi blog article |
| Z.ai | Official Z.ai model guide page for a new GLM model |
| MiniMax | Official MiniMax blog or news article |
| Xiaomi MiMo | Entry in the official MiMo model release log |
| NVIDIA Nemotron | Official Nemotron-specific release article only |
| Deepgram | Official dedicated Deepgram model release article |
| ElevenLabs | Official dedicated ElevenLabs model release article |
| AssemblyAI | Official dedicated AssemblyAI model release article |

### Always Rejected (Never Sendable)

- Cohere — not a monitored lab
- Posts about another lab's model, for example a cloud launch of a third-party model
- Articles that are more than 7 days old when the bot first sees them
- Generic Hugging Face updates (e.g. `deepseek-ai/DeepSeek-V4-Pro-DSpark updated ...`) — discovery evidence only
- OpenRouter catalog pages — discovery evidence only
- Broad NVIDIA hardware/platform/inference posts — must be Nemotron-specific
- AI Studio model docs, OpenRouter Gemini pages — not an official blog article
- Changelog-only pages, docs-index-only pages, catalog-row-only pages, benchmark-only pages, social posts, third-party articles

Kimi K2 is also used through OpenRouter as the final-message writer.

### Source Discovery Behavior

1. **Poll.** Every source is read for links to official articles. A page counts as changed only if its list of articles changed. A source that returns no articles counts as failed, so a broken page or feed is visible on the dashboard and raises the source failure alert after 10 failures.
2. **Eligibility.** `evaluateClassifierEligibility()` checks facts about the URL only: selected lab, official domain, dedicated page. It does not judge the wording.
3. **Age.** Articles that are older than 7 days when the bot finds them are skipped. The later one of the feed date and the date on the page counts, because labs also publish with an old date. After a pause of more than 3 days, articles without a date are skipped too, so a restart does not send old releases. The first poll after a change of a parser or source URL follows the same rule. The first poll of a new source only stores its articles and sends nothing.
4. **Classification.** The AI classifier reads the article and decides if it is a new release. This is a queue in `releaseCandidates`. A fetch or provider error is retried with growing delays for about 7 days. An article that was found in time stays current while it waits, so an outage of up to 7 days delays a release but does not lose it. A longer outage does.
5. **Delivery.** Approved releases go to the evidence, writer, and verifier pipeline. A failed summary is tried 3 times, about 15 minutes in total. After that, a short alert with the lab, the model and the link is sent. It needs no model, so it also arrives if a provider has no credit. Telegram errors are retried for up to 7 days after the approval. A run that was cut off is taken over after 15 minutes.

The classifier and the summary stages use the DeepSeek model in `DEFAULT_DEEPSEEK_MODEL` (`src/lib/radar/llm.ts`). If classification errors pile up, check first that DeepSeek still serves this model.

## Setup

### 1. Install Dependencies

```bash
npm install
```

### 2. Copy Environment Variables

```bash
cp .env.example .env.local
```

Edit `.env.local` with real values. See the Environment Variables section below.

### 3. Create A Convex Deployment

```bash
npm run convex:dev
```

Copy the generated `NEXT_PUBLIC_CONVEX_URL` and `CONVEX_DEPLOYMENT` into `.env.local` if the CLI does not do it automatically.

### 4. Set Convex Environment Variables

Propagate secrets to your Convex deployment:

```bash
awk -F= '/^TELEGRAM_BOT_TOKEN=/{print substr($0, index($0, "=")+1)}' .env.local | npx convex env set TELEGRAM_BOT_TOKEN
awk -F= '/^TELEGRAM_CHAT_ID=/{print substr($0, index($0, "=")+1)}' .env.local | npx convex env set TELEGRAM_CHAT_ID
awk -F= '/^DEEPSEEK_API_KEY=/{print substr($0, index($0, "=")+1)}' .env.local | npx convex env set DEEPSEEK_API_KEY
awk -F= '/^OPENROUTER_API_KEY=/{print substr($0, index($0, "=")+1)}' .env.local | npx convex env set OPENROUTER_API_KEY
awk -F= '/^OPENROUTER_KIMI_MODEL=/{print substr($0, index($0, "=")+1)}' .env.local | npx convex env set OPENROUTER_KIMI_MODEL
awk -F= '/^DASHBOARD_PASSWORD=/{print substr($0, index($0, "=")+1)}' .env.local | npx convex env set DASHBOARD_PASSWORD
```

These commands write to your development deployment. A deploy does not copy the variables, so run them again with `--prod` at the end for production. Without `DASHBOARD_PASSWORD` there, the production dashboard stays locked.

The bot sends nothing until you allow it. When you are ready for real Telegram messages, turn them on in production:

```bash
npx convex env set RADAR_TELEGRAM_SEND_ENABLED true --prod
```

### 5. Browser Dependencies (Playwright)

The live pipeline uses Playwright for JavaScript-heavy pages and PDF retrieval. Install Chromium:

```bash
npm run radar:browser:install
```

Inside a Docker container or executr environment, install system dependencies first:

```bash
npx playwright install-deps chromium
npm run radar:browser:install
```

If Playwright is not available, the pipeline falls back to HTTP-only fetching and marks results with `reducedConfidence: true`.

### 6. Verify Telegram

Find the Telegram chat id if needed:

```bash
npm run telegram:chats
```

Send a test message:

```bash
npm run telegram:test
```

### 7. Run The Dashboard

```bash
npm run dev
```

Convex schedules a polling cron every 5 minutes via `convex/crons.ts`. Feeds are read every 5 minutes, pages every 15 and Qwen every 60. The same run starts classification and delivery when something is due.

## Environment Variables

All required variables are documented in `.env.example` without real values.

| Variable | Required | Purpose |
| --- | --- | --- |
| `NEXT_PUBLIC_CONVEX_URL` | Yes | Convex deployment URL |
| `CONVEX_DEPLOYMENT` | Yes | Convex deployment identifier |
| `CONVEX_DEPLOY_KEY` | CI deploy | Convex deploy key used by GitHub Actions |
| `TELEGRAM_BOT_TOKEN` | For send | Telegram bot token |
| `TELEGRAM_CHAT_ID` | For send | Telegram target chat id |
| `RADAR_TELEGRAM_SEND_ENABLED` | No | Set `true` to enable live sends; default `false` |
| `DEEPSEEK_API_KEY` | For live LLM | DeepSeek API key for article/evidence summarization |
| `OPENROUTER_API_KEY` | For live LLM | OpenRouter API key for Kimi K2 final writer |
| `OPENROUTER_KIMI_MODEL` | No | Model ID; default `moonshotai/kimi-k2.6` |
| `ARTIFICIAL_ANALYSIS_API_KEY` | No | Artificial Analysis API key; drives the leaderboard rank/neighbor/pricing data used in the Telegram message's Benchmarks section |
| `MODEL_RELEASES_MAX_COST_USD` | No | Per-run cost cap in USD; default `1.00` |
| `RADAR_BROWSER_ENABLED` | No | Set `true` to enable Playwright browser; default `false` |
| `DASHBOARD_PASSWORD` | For dashboard | Password of the dashboard, at least 16 characters. Without it, the dashboard stays locked |

## CI And Production Deploys

GitHub Actions verifies every pull request and push with:

```bash
npm ci
npm run typecheck
npm test
```

Pushes to `main` deploy production through two independent integrations:

1. GitHub Actions verifies the project and deploys Convex with `CONVEX_DEPLOY_KEY`.
2. Vercel's Git integration deploys the same `main` commit using the production `NEXT_PUBLIC_CONVEX_URL` configured in the Vercel project.

Required GitHub repository secrets:

| Secret | Purpose |
| --- | --- |
| `CONVEX_DEPLOY_KEY` | Deploys the production Convex backend |

To go back to an older version, revert the code but keep `convex/schema.ts`. The older schema does not know the fields that are already stored, so Convex would refuse the deploy.

To immediately stop stale Telegram sends from any old Convex deployment, remove the Telegram environment variables from the production deployment:

```bash
npx convex env remove TELEGRAM_BOT_TOKEN --prod
npx convex env remove TELEGRAM_CHAT_ID --prod
```

## Cost Model

### Convex

A poll run without news is 3 function calls and 16 to 62 KB of database traffic, so the jobs need about 26,000 calls and 0.3 GB a month. To keep it that way:

- Do not write rows that did not change, and do not store anything that nothing reads.
- The dashboard has one query for the sources, which change with every poll, and one for everything else.
- Start work with `ctx.scheduler` when it is due. Do not add a second cron for it.

### Models

The bot uses two LLM providers:

- DeepSeek — AI release classification (rejects non-release articles before evidence gathering), article summarization, system-card topic summaries, benchmark aggregation, and evidence synthesis
- OpenRouter Kimi K2 — final writer only, producing a two-message Telegram pair (an alert-card message plus a threaded reply with the in-depth summary and system-card breakdown)

Pricing is configured in `src/lib/radar/llm.ts` with input/output token rates and last-verified dates. Per-stage token usage and estimated cost are recorded in every pipeline run and included in the pipeline's cost report.

Set `MODEL_RELEASES_MAX_COST_USD` to enforce a hard cap. The pipeline aborts before sending if the cap would be exceeded.

## Evaluation Commands

Offline eval is fully deterministic. No network calls, no provider tokens spent:

```bash
npm run radar:eval -- --fixtures tests/fixtures/release-benchmark.json --offline --max-cost-usd 0
```

The eval scores ten dimensions: source eligibility, extraction coverage, system-card coverage, benchmark coverage, LLM routing, cost accounting, final-message coverage, verifier precision, unsupported-claim count, and concision. A `not_scored` dimension fails the run.

## Live Smoke Commands

All smoke commands default to dry-run. The full fetch/extract/LLM/verifier path runs but no Telegram message is sent.

### DeepSeek V4 Acceptance Example

```bash
npm run radar:smoke -- --dry-run --release-url https://api-docs.deepseek.com/news/news260424 --max-cost-usd 0.25
```

This is the required acceptance example. See the DeepSeek V4 Acceptance section below for expected output.

### All-Labs Dry Run

```bash
npm run radar:smoke -- --dry-run --labs all --limit-per-lab 2 --max-cost-usd 1
```

Attempts up to two releases per selected lab. Structured skips are returned for labs with no recent article.

### Send A Verified Release (Telegram Required)

```bash
npm run radar:smoke -- --release-url https://api-docs.deepseek.com/news/news260424 --no-dry-run --send-telegram --max-cost-usd 0.25
```

Only runs when `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` are present. Returns a structured skip otherwise.

## DeepSeek V4 Acceptance Example

Required acceptance checks for `https://api-docs.deepseek.com/news/news260424`:

- Article gate accepts it as lab `DeepSeek`, type `official_dedicated_model_release_article`
- Extracts model names `DeepSeek-V4-Pro` and `DeepSeek-V4-Flash`
- Extracts release date `2026/04/24`
- Extracts tech report link, open weights link, API availability, and deprecation note for `deepseek-chat` and `deepseek-reasoner`
- Hugging Face links recorded as evidence only, not as sendable release sources
- Benchmark claims marked `vendor_provided` unless supported by independent evidence
- Safety/system-card status is explicit (`found`, `not_found`, or `not_applicable`) — no invented safety claims
- DeepSeek stage usage, Kimi final-writer usage, verifier status, and total estimated cost are present in output
- Final Telegram output is a two-message pair (see `docs/telegram-message-format-v2.md`): message 1 is the alert card (verdict, facts, benchmarks, sources) and message 2 is a threaded reply with the in-depth summary and system-card breakdown
- No Telegram send in dry-run mode

## Interpreting Structured Skips

When secrets are missing or a required capability is unavailable, the pipeline returns a structured skip instead of failing:

```json
{
  "ok": true,
  "status": "skipped",
  "missingSecrets": ["DEEPSEEK_API_KEY", "OPENROUTER_API_KEY"],
  "skippedStages": ["llm_summarization", "final_writer", "verifier"],
  "detail": "LLM secrets missing; pipeline ran fetch and gate only."
}
```

A structured skip with `ok: true` means no error occurred — the stage was intentionally bypassed. A structured skip with `ok: false` means a `--require-*` flag was set but the required resource was absent; the exit code is non-zero.

Stage-level skips appear under `skippedStages` with the exact reason string. The pipeline never silently proceeds past a missing dependency — every skip is reported.

## Interpreting Verifier Failures

The independent verifier runs after final writing and before any Telegram send. When a claim cannot be traced to article text, evidence chunks, benchmark rows, or explicit unknowns, the verifier blocks the send:

```json
{
  "verifierStatus": "blocked",
  "findings": [
    {
      "claim": "Achieves 95% on MMLU",
      "reason": "not_in_evidence",
      "suggestion": "Mark as vendor-provided or remove"
    }
  ]
}
```

A blocked verifier means no message is sent. The pipeline exits with `ok: false`, `status: "verifier_blocked"`, and the findings list. Fix by either removing the unsupported claim or adding it to explicit unknowns. A passing verifier returns `verifierStatus: "passed"` with a full evidence map.

## Ralphex / Executr Handoff

The executable plans live in `docs/plans/`:

- `docs/plans/model-release-bot.md` — primary implementation plan
- `docs/plans/model-release-bot-acceptance-red-team.md` — acceptance/red-team plan

`.ralphex/config` sets `branch = model-release-bot` and `plans_dir = docs/plans`.

### Supplying Secrets In Executr / Docker

Never commit secrets. Supply them through one of these mechanisms:

1. GitHub Actions secrets — set `DEEPSEEK_API_KEY`, `OPENROUTER_API_KEY`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `OPENROUTER_KIMI_MODEL`, `ARTIFICIAL_ANALYSIS_API_KEY`, and `MODEL_RELEASES_MAX_COST_USD` as repository secrets. Reference them in the workflow with `${{ secrets.NAME }}`.

2. Docker environment injection — pass secrets at container startup:
   ```bash
   docker run --env-file /path/to/secrets.env model-release-radar npm run radar:smoke -- --dry-run
   ```
   Never copy `secrets.env` into the image. Use `--env-file` at runtime only.

3. Convex environment variables — use `npx convex env set KEY VALUE` for secrets that the Convex backend needs. These are stored encrypted in Convex's secret store and never appear in the codebase.

4. Executr secret store — set secrets in the executr operator panel. The runner injects them as environment variables before each plan step.

### Browser Setup In Executr

Install Playwright inside the executr container before running live smoke:

```bash
npx playwright install-deps chromium
npx playwright install chromium
```

Add these steps to the executr pre-run hook or Dockerfile. Without Chromium, the pipeline falls back to HTTP-only mode (`reducedConfidence: true`) and logs the exact capability skip.

## Commands Reference

```bash
npm run test                     # Run all tests
npm run typecheck                # TypeScript type check
npm run build                    # Build production bundle
npm run radar:eval -- --fixtures tests/fixtures/release-benchmark.json --offline --max-cost-usd 0
npm run radar:smoke -- --dry-run --release-url https://api-docs.deepseek.com/news/news260424 --max-cost-usd 0.25
npm run radar:smoke -- --dry-run --labs all --limit-per-lab 2 --max-cost-usd 1
npm run convex:dev               # Start Convex dev server
npm run radar:browser:install    # Install Playwright Chromium
npm run telegram:test            # Send test Telegram message
npm run telegram:chats           # List available Telegram chats
```
