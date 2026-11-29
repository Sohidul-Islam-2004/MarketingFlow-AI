# MarketingFlow AI v4

One multi-tenant platform for marketing, sales, commerce and customer operations, built from the Consolidated SRS v4.0.
Node.js, Express, MongoDB (replica set), Redis + BullMQ, MinIO, Ollama and n8n. The dashboard is plain HTML/CSS/JS without a build step.

- What is done for each SRS requirement, and what is not: [docs/SRS-COVERAGE.md](docs/SRS-COVERAGE.md)
- Running, backups, incidents, going live: [docs/OPERATIONS.md](docs/OPERATIONS.md)
- AI benchmark: [docs/BENCHMARK.md](docs/BENCHMARK.md)

## Run it (Docker)

```bash
node scripts/make-env.js                                   # .env with fresh secrets (once)
docker compose -p marketingflow-ai-v2 up -d --build        # http://localhost:3100
```

Log in with `SUPER_ADMIN_EMAILS` and `SEED_ADMIN_PASSWORD` from `.env`, then turn on two-step login (Workspace → Security).
The first start downloads the AI models (about 5 GB, container `mf2-ollama-models`). No NVIDIA GPU: remove the `deploy` block of `ollama` in `docker-compose.yml`.

| Container | What | Address |
|---|---|---|
| mf2-web | dashboard + API (`/api/v1`, docs at `/api/docs`) | http://localhost:3100 |
| mf2-worker | queues and timers | private |
| mf2-mongo, mf2-redis, mf2-minio | data, queues + cache, files | private |
| mf2-ollama | self-hosted AI models | private (AI network) |

The stack uses its own ports, so the older `marketingflow-ai` stack can run next to it.

### n8n

The workflow **MarketingFlow AI V2** runs in the n8n at http://localhost:5678.

```bash
npm run n8n:build      # n8n/MarketingFlow-AI-V2.json from src/data/workflows.js (no secrets inside)
node scripts/build-n8n.js --credentials | docker exec -i marketingflow-n8n sh -c 'umask 077; cat > /tmp/c.json; n8n import:credentials --input=/tmp/c.json --projectId=<project>; : > /tmp/c.json'
docker exec -i marketingflow-n8n sh -c 'cat > /tmp/w.json; n8n import:workflow --input=/tmp/w.json --projectId=<project>; n8n publish:workflow --id=MfAiV2Workflow01' < n8n/MarketingFlow-AI-V2.json
```

No key has to be typed in n8n: its four credentials are made from `.env`. A dedicated n8n in queue mode: `--profile n8n` (port 5679).

## Tests

```bash
npm test              # lint, paid-AI guard, unit tests
npm run test:e2e      # live: 28 flows, tenant isolation over every read address (needs SANDBOX_MODE=on, ALLOW_SIGNUP=on)
npm run test:n8n      # live: HMAC, all 36 workflows, AI lanes
npm run test:resilience   # live: stops the AI server for a moment; cache isolation, model switching, no credits for failures
```

## Where things are

```
server.js / worker.js     web + API / background jobs
src/lib/tenant.js         tenant isolation: every query is scoped, unscoped queries are refused
src/ai/                   AI Gateway: registry, prompts, cache, credits, validation, benchmark; paidProvider.js = the only paid door
src/platform/             permissions, MFA, audit, queue, storage, events, approvals, notifications
src/services/             business rules (orders, stock, payments, couriers, returns, risk, crm, leads, knowledge, support,
                          agent, comments, studio, creative, ads, experiments, reports, social, governance…)
src/routes/               URLs; internal.js = what n8n may call
src/data/                 taxonomy + field templates, workflows, benchmark requests
src/models/domains/       the collections of the bigger modules
public/js/kit.js          lists, forms, tabs for the pages in public/js/pages/
```

**A new API path** must be in `POLICY` (`src/platform/permissions.js`), otherwise only the owner may use it.
**A new workflow**: add it to `src/data/workflows.js`, its steps to `src/services/workflowSteps.js`, then `npm run n8n:build`.

## Main rules in the code

- **Stock**: pending = reserved for a limited time; confirmed (or paid / shipped, Setup → Policies) = deducted; a return waits in quarantine until it is inspected. Reserve, deduct and release are transactions (`services/stock.js`).
- **Money**: whole poisha inside (`lib/money.js`). Paid = verified by the gateway or by a person who saw the bank. Refunds need approval, big ones a two-step code.
- **AI**: rules → cache → self-hosted model → validation (schema, language, amounts, claims) → template or person. Prices and stock come from the database. Credits are taken only for success.
- **Benchmark gate** (`AI_BENCHMARK_GATE=on`): a module uses a model only after its family passed. Off = test only.
- **Paid AI**: no keys in `.env`. A Super Admin with a fresh code gives a capped, expiring authorisation. `npm run check:paid-ai` fails the build otherwise.
- **n8n** orders steps; the backend owns tokens, guardrails and every outside call. n8n down: the same steps run in the worker.
- **Approvals**: ad activation and live changes always; posts, refunds and high-value orders by policy.

## Meta app checklist

1. Facebook Login → Valid OAuth Redirect URIs: `https://YOUR-DOMAIN/auth/facebook/callback`.
2. `.env`: `PUBLIC_BASE_URL` (https), `FB_APP_ID`, `FB_APP_SECRET`, `META_WEBHOOK_VERIFY_TOKEN`. The webhook `PUBLIC_BASE_URL/webhooks/meta` is registered by itself on start.
3. Connect → Facebook, Instagram, Ads, Lead Ads, Insights are separate buttons: each asks only for its own permissions.
4. Other businesses' accounts need Business Verification and App Review. A shop can also use its own Meta app (Setup → Connections).
5. WhatsApp: Setup → Health → Connect WhatsApp (phone number id + System User token); webhook field `messages` of the WhatsApp Business Account.
6. Deletion and deauthorise callbacks: `/api/meta/data-deletion`, `/api/meta/deauthorize`.

## Coming from v2.3

- Data is upgraded once on the first start (`src/db.js`). `AI_API_KEY` / `AI_BASE_URL` (Groq, Gemini) are ignored: the SRS forbids paid AI by default.
- `stock` is deducted on confirmation now (Setup → Policies to change). Returned parcels are inspected before they are sellable.
