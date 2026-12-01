# SRS v4.0 coverage

- **Done**: the code exists. "Tested" is used only where an automated test covers it (`tests/`).
- **Needs accounts**: written against the provider's documentation, never run against the real provider.
- **Partial / Not done**: read the note.

## Decisions that differ from the SRS

| SRS | Here | Why |
|---|---|---|
| Next.js + TypeScript, MySQL + Prisma (recommended) | Express + plain JS, MongoDB + Mongoose | The existing working product runs on it. A rewrite would have put every working feature at risk. |
| Row locks, DECIMAL, unique constraints (MySQL words) | MongoDB transactions with conditional updates, whole poisha, unique indexes | Same guarantee on this database |
| Prisma client extension | Mongoose plugin + AsyncLocalStorage (`src/lib/tenant.js`) | Same rule: unscoped queries are refused |
| 14–32B model for long texts | 4B and 1.7B | The development GPU has 4 GB. A bigger model is a setting in Super Admin → AI usage |

## Super Admin portal (2026-12)

| Requirement | Where | State |
|---|---|---|
| FR-TEN-01..04, F24 customers: create, filter, suspend, activate, expire | Customers, Subscriptions (`routes/admin.js`, `routes/adminBilling.js`, `services/subscriptions.js`) | Done, tested (`tests/admin.test.js`) |
| Plans, limits, trials, grace periods, renewals, credits (FR-SHR-01) | Plans & pricing, Subscriptions, System settings | Done, tested |
| F23 Pages and assets of all customers, token check | Pages | Done. Real tokens need a Meta app |
| FR-COM-PAY-01..04 for the platform's own payments | Payments, Invoices & receipts; Workspace → Billing | Done, tested. Recorded and verified by a person: no gateway callback pays a subscription by itself |
| AI-COST-01..04 | AI usage → Usage & costs; alerts go to the Super Admins | Done, tested |
| AI-GW-03..05 | AI usage → Models, Prompts | Done |
| AI-LOCK-01..05 | AI usage → Paid-AI lock: off, fresh code, reason, scope, cap, end, audit | Done, tested |
| AI-BENCH-01..04 | AI usage → Benchmark | Done. The gate itself is an `.env` setting |
| FR-ONB-05, FR-DYN-01 | System settings → Business types & fields, Categories, Business models, Templates | Done, tested. Business models are data now |
| §15 audit log | Audit logs. No query of the app can change or delete a row | Done, tested. Someone with database access still can |

## Requirements

| Requirement | Status | Where / note |
|---|---|---|
| FR-ROLE-01, 02 | Done, tested | `platform/permissions.js`: policy table (deny by default), asset and branch limits, custom roles |
| FR-TEN-01 … 04 | Done, tested | Context, query plugin, e2e test over every read address; agency clients |
| NFR-SCALE-01 … 03 | Done | web and worker apart, queues, fair share per shop. **No load test was run** |
| NFR-SCALE-04 | Partial | Monitoring and runbook done. Backups must be scheduled by you; **restore drill not done** |
| NFR-SCALE-05 | Done | organizationId leads the indexes |
| FR-ONB-01 … 05, FR-DYN-01, 02 | Done, tested | 20 categories; templates are data; tenant copies are not overwritten; regulated fields block orders |
| FR-MKT-ACC-01 … 07 | Needs accounts | OAuth, asset choice, capability flags, health centre |
| FR-MKT-BRD, PLN, GEN | Done, tested | Text quality depends on the model, see BENCHMARK.md |
| FR-MKT-CRE-01, 03 … 06 | Done | Templates in Chromium (Bangla shaping checked by eye), library, rights, versions, duplicates. No video re-encoding |
| FR-MKT-CRE-02 | Not done | Optional in the SRS; needs a bigger GPU |
| FR-MKT-PUB-01 … 05 | Done; publishing needs accounts | States, approval, idempotency, conflicts, manual publishing for unsupported formats |
| FR-MKT-COM-01 … 05 | Done; live needs accounts | Rules first, then model. Hide and delete yes; reporting a comment is not built (no API for it) |
| FR-MKT-ADS-01 … 08, AUD, TRK | Needs accounts | Drafts tested; created paused; two approvals; Conversions API with consent and event id |
| FR-MKT-OPT, BUD | Done; spend needs accounts | Detectors in code, modes, caps, pacing |
| FR-MKT-EXP-01, 03 | Done, tested | z-test in code, minimum sample |
| FR-MKT-EXP-02 | Partial | Internal comparison, labelled with its limits. Meta's own split tests are not created by API |
| FR-MKT-LEAD-01 … 06 | Done, tested; Lead Ads needs accounts | |
| FR-MKT-ANL-01 … 06 | Done, tested; live numbers need accounts | Reach and frequency added over days are approximate (labelled) |
| FR-MKT-CMP-01, 02 | Done | Public pages typed in by the shop, source and time kept; no scraping |
| FR-MKT-AGY-01 … 03 | Done, tested | Client portal, white label by plan, offboarding |
| FR-COM-CH-01 … 03 | Done; WhatsApp needs accounts | Human Agent tag is not sent (needs Meta approval): after 24 hours replies are refused |
| FR-COM-CH-04 | Partial | Cost per notification (`WHATSAPP_MESSAGE_COST`), shown apart from AI. Replies inside a chat are not counted |
| FR-COM-KB-01 … 04 | Done, tested | bge-m3; vectors are compared in the app per shop. Many thousands of items per shop need a vector index |
| FR-COM-AR-01 … 05, SA-01 … 03, HO-01 … 03 | Done, tested | |
| FR-COM-CAT-01, 02 | Done; ERP/POS by API push | Conflicts per field |
| FR-COM-ORD-01 … 04, INV-01 … 04 | Done, tested | Concurrency test on one SKU |
| FR-COM-PAY-01 … 04 | Done, tested with the sandbox gateway; SSLCommerz / bKash need accounts | |
| FR-COM-DEL-01, 02 | Done, tested with the manual courier; Steadfast / Pathao need accounts | |
| FR-COM-RET, RSK, CRM | Done, tested | No signals are shared between shops |
| FR-SHR-01 | Done, tested | Reserve, commit, release |
| FR-SHR-02 | Done; email needs SMTP | |
| AI-GW-01 … 07 | Done, tested | vLLM and llama.cpp adapters were not run (only Ollama was) |
| AI-MOD, AI-INF | Done for development | Licences in the registry. Production GPU to be chosen |
| AI-CACHE-01 … 03 | Done, tested | AI-CACHE-04 (semantic) is "later" in the SRS |
| AI-LOCK-01 … 05 | Done, tested | CI check `npm run check:paid-ai` |
| AI-COST-01 … 04 | Done | |
| AI-BENCH-01 … 04 | See BENCHMARK.md | Harness and gate done. Content needs human ratings |
| 12.2 workflows | Done, tested | 36 of 36 through one metadata-driven loop in n8n (27 nodes), HMAC both ways |
| WF-03 queue mode | Done, tested | With `ORCHESTRATION_ENGINE=n8n`: n8n + worker + PostgreSQL on Redis. Not started by default (licence, next row); workflow and credentials are installed by `n8n-init`. One host (see NFR-SCALE) |
| 12.4 n8n licence (WF-LIC-01) | Done by the documented alternative, tested | `ORCHESTRATION_ENGINE=bullmq` is the default: 36 of 36 without n8n, see N8N_LICENSING_AND_COMPLIANCE.md. Written confirmation is **not obtained** and is needed before production with `n8n` |
| FR-DATA-01, 02 | Partial | Retention and indexes yes; no time partitions in MongoDB |
| FR-API-01, 02 | Done, tested | `/api/v1`, `/api/openapi.json` |
| Languages, accessibility | Partial | Bangla / English for the menu and main words, some detail pages are English only. No formal accessibility audit |
| Logs, metrics, traces | Partial | Request ids, usage records, admin dashboards. No distributed tracing |

## Acceptance criteria (19.2)

Verified by automated tests: 1, 2, 3, 6, 7 (approval part), 11, 13, 14, 15, 16, 17, 18, 19, 21, 23, 24, 25.
Built, needs real Meta accounts to verify: 4, 5, 7 (live retries), 8, 9, 10, 12.
Monitoring built: 22. **Not met until the benchmark passes on your hardware: 20 and 26.**
