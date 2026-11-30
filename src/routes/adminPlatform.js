// Super Admin: business types and field templates, plans, AI models / prompts / costs / paid lock / benchmark, health.
// Mounted at /api/admin after requireAdmin (works across shops). Every change is in the audit log.
const router = require("express").Router();
const M = require("../models");
const { handle, fail } = require("../lib/errors");
const { pick } = require("../lib/utils");
const { tx } = require("../lib/tx");
const { requireFreshMfa } = require("../middleware/auth");
const { audit } = require("../platform/audit");
const taxonomy = require("../services/taxonomy");
const { slug } = require("../data/taxonomy");
const registry = require("../ai/registry");
const gateway = require("../ai/gateway");
const credits = require("../ai/credits");
const paid = require("../ai/paidProvider");
const benchmark = require("../ai/benchmark");
const { TASKS } = require("../ai/tasks");
const queue = require("../platform/queue");
const storage = require("../platform/storage");
const { N8N, AI, ORCHESTRATION_ENGINE } = require("../config");

// Rows of several workspaces with the workspace's name
async function named(rows) {
  const orgs = await M.Organization.find({ _id: { $in: [...new Set(rows.map((r) => r.organizationId))] } }).select("name").lean();
  return rows.map((r) => ({ ...r, workspace: orgs.find((o) => o._id === r.organizationId)?.name || (r.organizationId === "platform" ? "Platform" : "(deleted workspace)") }));
}
const log = (req, action, o = {}) => audit("platform", action, { actor: req.user, ip: req.ip, ...o });

/* ---------- taxonomy ---------- */
router.get("/taxonomy", handle(async (req, res) => res.json({ categories: await M.BusinessCategory.find().sort({ order: 1 }).lean(), subcategories: await M.BusinessSubcategory.find().sort({ name: 1 }).lean(), types: await M.BusinessType.find().sort({ name: 1 }).lean(), templates: await M.ConfigTemplate.find().lean(), fieldTypes: taxonomy.FIELD_TYPES })));
router.post("/taxonomy/categories", handle(async (req, res) => { const name = String(req.body.name || "").trim(); if (!name) throw fail(400, "Write a name"); await log(req, "taxonomy.category", { summary: name }); res.json(await M.BusinessCategory.create({ key: slug(name), name, order: (await M.BusinessCategory.countDocuments()) + 1 })); }));
router.put("/taxonomy/categories/:key", handle(async (req, res) => res.json(await M.BusinessCategory.findOneAndUpdate({ key: req.params.key }, pick(req.body, ["name", "order", "active"]), { new: true }))));
// A subcategory is stored once and can be in several categories
router.post("/taxonomy/subcategories", handle(async (req, res) => {
  const name = String(req.body.name || "").trim(), cats = [].concat(req.body.categoryKeys || []);
  if (!name || !cats.length || (await M.BusinessCategory.countDocuments({ key: { $in: cats } })) !== cats.length) throw fail(400, "Write a name and choose its categories");
  await log(req, "taxonomy.subcategory", { summary: name });
  res.json(await M.BusinessSubcategory.findOneAndUpdate({ key: slug(name) }, { $set: { name, businessTypeKey: req.body.businessTypeKey || "service" }, $addToSet: { categoryKeys: { $each: cats } } }, { upsert: true, new: true }));
}));
router.put("/taxonomy/subcategories/:key", handle(async (req, res) => res.json(await M.BusinessSubcategory.findOneAndUpdate({ key: req.params.key }, pick(req.body, ["name", "categoryKeys", "businessTypeKey", "active"]), { new: true }))));
router.post("/taxonomy/types", handle(async (req, res) => { const name = String(req.body.name || "").trim(); if (!name) throw fail(400, "Write a name"); await log(req, "taxonomy.type", { summary: name }); res.json(await M.BusinessType.create({ key: slug(name), name, kind: req.body.kind === "service" ? "service" : "product" })); }));
router.get("/taxonomy/types/:key/fields", handle(async (req, res) => res.json(await M.ProductFieldTemplate.find({ businessTypeKey: req.params.key }).sort({ order: 1 }).lean())));
router.put("/taxonomy/types/:key/fields", handle(async (req, res) => {
  if (!(await M.BusinessType.exists({ key: req.params.key }))) throw fail(404, "Unknown type");
  const fields = [];
  for (const [order, f] of (req.body.fields || []).entries()) {
    const name = String(f.name || "").trim();
    if (!name || !taxonomy.FIELD_TYPES.includes(f.type)) throw fail(400, `Field ${order + 1}: write a name and choose a type`);
    if (["dropdown", "multiselect"].includes(f.type) && !(f.options || []).length) throw fail(400, `${name}: write the options`);
    if (f.variantAxis && !["dropdown", "multiselect"].includes(f.type)) throw fail(400, `${name}: a variant axis needs options`);
    fields.push({ ...pick(f, ["type", "required", "multiple", "validation", "defaultValue", "options", "variantAxis", "aiUsage", "filterable", "searchable", "orderBlocking"]), name, key: f.key || slug(name), order, businessTypeKey: req.params.key, active: f.active !== false, ...(f.variantAxis ? { multiple: true } : {}) });
  }
  if (new Set(fields.map((f) => f.key)).size !== fields.length) throw fail(400, "Two fields have the same name");
  await tx(async (session) => { // both or nothing: the fields are never lost
    await M.ProductFieldTemplate.deleteMany({ businessTypeKey: req.params.key }, { session });
    await M.ProductFieldTemplate.insertMany(fields, { session });
  });
  await log(req, "taxonomy.fields", { summary: `${req.params.key}: ${fields.length} fields` });
  res.json(await M.ProductFieldTemplate.find({ businessTypeKey: req.params.key }).sort({ order: 1 }).lean());
}));
router.put("/taxonomy/templates", handle(async (req, res) => {
  const { layer, scope, data } = req.body;
  if (!["ai_workflow", "marketing", "integration"].includes(layer)) throw fail(400, "Unknown layer");
  const old = await M.ConfigTemplate.findOne({ layer, scope }).lean();
  res.json(await M.ConfigTemplate.findOneAndUpdate({ layer, scope }, { data, version: (old?.version || 0) + 1 }, { upsert: true, new: true })); // shops keep their own copies
}));

/* ---------- plans, billing, credits ---------- */
router.get("/plans", handle(async (req, res) => res.json(await M.Plan.find().sort({ price: 1 }).lean())));
router.put("/plans/:key", handle(async (req, res) => { await log(req, "plan.changed", { summary: req.params.key, after: req.body }); res.json(await M.Plan.findOneAndUpdate({ key: req.params.key }, { ...pick(req.body, ["name", "price", "limits", "features", "active"]), key: req.params.key }, { upsert: true, new: true })); }));
router.get("/invoices", handle(async (req, res) => res.json(await named(await M.SubscriptionInvoice.find().sort({ createdAt: -1 }).limit(200).lean()))));
router.post("/invoices/:id/paid", handle(async (req, res) => {
  const i = await M.SubscriptionInvoice.findOneAndUpdate({ _id: req.params.id, status: "due" }, { status: "paid", paidAt: new Date(), method: String(req.body.method || "by hand") }, { new: true }).lean();
  if (!i) throw fail(409, "Already paid");
  const plan = await M.Plan.findOne({ key: i.planKey }).lean();
  await M.Organization.updateOne({ _id: i.organizationId }, { plan: i.planKey, expiresAt: new Date(Date.now() + 31 * 86400e3) });
  await credits.subscription(i.organizationId);
  await M.Subscription.updateOne({ organizationId: i.organizationId }, { planKey: i.planKey, status: "active", renewsAt: new Date(Date.now() + 30 * 86400e3), cancelAtEnd: false });
  await credits.grant(i.organizationId, plan?.limits?.credits || 0, `Plan ${plan?.name}`);
  await log(req, "invoice.paid", { entityId: i._id, summary: `${i.organizationId} ${i.amount}` });
  res.json(i);
}));
router.post("/credits", handle(async (req, res) => { if (!(await M.Organization.exists({ _id: req.body.org }))) throw fail(404, "Workspace not found"); await log(req, "credits.granted", { summary: `${req.body.org}: ${req.body.amount}` }); res.json(await credits.grant(req.body.org, Number(req.body.amount) || 0, `by ${req.user.name}`)); }));

/* ---------- AI ---------- */
router.get("/ai", handle(async (req, res) => {
  await registry.refresh();
  res.json({ gate: AI.BENCHMARK_GATE, providers: await M.AiProvider.find().lean(), models: await M.AiModel.find().sort({ priority: 1 }).lean(), routes: await M.AiTaskRoute.find().sort({ task: 1 }).lean(), prompts: await M.PromptTemplate.find().sort({ task: 1, version: -1 }).lean(), health: registry.snapshot(), authorisations: await M.PaidApiAuthorisation.find().sort({ createdAt: -1 }).limit(50).lean(), tasks: Object.entries(TASKS).map(([key, t]) => ({ key, capability: t.cap, credits: t.credits, family: t.family })), presets: Object.keys(paid.PRESETS), benchmarks: await M.BenchmarkRun.find().sort({ createdAt: -1 }).limit(20).lean() });
}));
router.put("/ai/models/:id", handle(async (req, res) => {
  const m = req.params.id === "new" ? new M.AiModel({ providerKey: req.body.providerKey, name: req.body.name }) : await M.AiModel.findById(req.params.id);
  if (!m) throw fail(404, "Model not found");
  Object.assign(m, pick(req.body, ["version", "capabilities", "languages", "contextLength", "tier", "priority", "enabled", "costPer1k", "maxConcurrency", "timeoutMs"]));
  if (req.body.licence) { m.licence = { ...m.licence, ...pick(req.body.licence, ["name", "commercial", "url"]), checkedBy: req.user.name, checkedAt: new Date() }; m.markModified("licence"); }
  if (m.enabled && (!m.licence?.name || !m.licence?.commercial || !m.licence?.checkedAt)) throw fail(400, "Record the exact licence first. Only models whose licence allows commercial use can be switched on.");
  await m.save();
  await registry.refresh();
  await log(req, "ai.model", { entityId: m._id, summary: `${m.providerKey}/${m.name}`, after: { enabled: m.enabled, priority: m.priority } });
  res.json(m);
}));
router.put("/ai/providers/:key", handle(async (req, res) => {
  const p = await M.AiProvider.findOne({ key: req.params.key });
  if (p?.paid) throw fail(400, "Paid providers are changed under Paid lock");
  const kind = p?.kind || (["ollama", "vllm", "llamacpp", "speech"].includes(req.body.kind) ? req.body.kind : null);
  if (!kind) throw fail(400, "Unknown kind");
  await M.AiProvider.updateOne({ key: req.params.key }, { kind, paid: false, ...pick(req.body, ["baseUrl", "enabled"]) }, { upsert: true });
  await registry.refresh();
  await log(req, "ai.provider", { summary: req.params.key, after: pick(req.body, ["baseUrl", "enabled"]) });
  res.json({ ok: true });
}));
router.put("/ai/routes/:task", handle(async (req, res) => { if (!TASKS[req.params.task]) throw fail(404, "Unknown task"); const r = await M.AiTaskRoute.findOneAndUpdate({ task: req.params.task }, pick(req.body, ["modelIds", "note"]), { upsert: true, new: true }); await log(req, "ai.route", { summary: req.params.task, after: req.body }); res.json(r); }));
router.post("/ai/prompts", handle(async (req, res) => {
  const { task, language = "any", system } = req.body;
  if (!TASKS[task] || String(system || "").trim().length < 20) throw fail(400, "Choose a task and write the prompt");
  const last = await M.PromptTemplate.findOne({ task, language }).sort({ version: -1 }).lean();
  await M.PromptTemplate.updateMany({ task, language }, { active: false });
  const p = await M.PromptTemplate.create({ task, language, system, version: (last?.version || 0) + 1 });
  gateway.forgetPrompts();
  await log(req, "ai.prompt", { summary: `${task} ${language} v${p.version}` });
  res.json(p);
}));
router.post("/ai/prompts/:id/use", handle(async (req, res) => { const p = await M.PromptTemplate.findById(req.params.id); if (!p) throw fail(404, "Not found"); await M.PromptTemplate.updateMany({ task: p.task, language: p.language }, { active: false }); p.active = true; await p.save(); gateway.forgetPrompts(); res.json(p); }));

// ----- paid lock: MFA, reason, scope, cap, end date (AI-LOCK-02) -----
router.put("/ai/paid/provider", handle(async (req, res) => { await requireFreshMfa(req); const p = await paid.saveProvider(req.body); await log(req, "ai.paid_provider", { summary: `${p.key} ${p.enabled ? "on" : "off"}` }); res.json({ key: p.key, enabled: p.enabled }); }));
router.post("/ai/paid/authorise", handle(async (req, res) => {
  await requireFreshMfa(req);
  const b = req.body, expiresAt = new Date(b.expiresAt);
  if (String(b.reason || "").trim().length < 10) throw fail(400, "Write the reason (at least 10 letters)");
  if (!(Number(b.monthlyCap) > 0)) throw fail(400, "Write a monthly cap");
  if (isNaN(expiresAt) || expiresAt <= new Date() || expiresAt > new Date(Date.now() + 366 * 86400e3)) throw fail(400, "Choose an end date within a year");
  if (![...(b.tasks || []), ...(b.orgs || []), ...(b.plans || [])].length) throw fail(400, "Choose the scope: tasks, workspaces or plans");
  if ((b.tasks || []).some((t) => !TASKS[t])) throw fail(400, "Unknown task");
  if (!(await M.AiProvider.exists({ key: b.providerKey, paid: true, enabled: true }))) throw fail(400, "Set up the provider first");
  const a = await M.PaidApiAuthorisation.create({ ...pick(b, ["providerKey", "reason", "tasks", "orgs", "plans", "monthlyCap"]), expiresAt, createdBy: req.user.id });
  await log(req, "ai.paid_enabled", { entityId: a._id, summary: `${a.providerKey} cap ${a.monthlyCap} until ${expiresAt.toISOString().slice(0, 10)}: ${a.reason}`, after: pick(b, ["tasks", "orgs", "plans"]) });
  res.json(a);
}));
router.post("/ai/paid/:id/revoke", handle(async (req, res) => { const a = await M.PaidApiAuthorisation.findByIdAndUpdate(req.params.id, { revokedAt: new Date(), revokedBy: req.user.name }, { new: true }); if (!a) throw fail(404, "Not found"); await log(req, "ai.paid_disabled", { entityId: a._id, summary: a.providerKey }); res.json(a); }));

// ----- cost dashboard (AI-COST-03) -----
router.get("/ai/costs", handle(async (req, res) => {
  const month = /^\d{4}-\d{2}$/.test(req.query.month || "") ? req.query.month : gateway.month();
  const sum = { requests: { $sum: 1 }, ok: { $sum: { $cond: ["$success", 1, 0] } }, input: { $sum: "$inputTokens" }, output: { $sum: "$outputTokens" }, ms: { $avg: { $cond: [{ $gt: ["$ms", 0] }, "$ms", null] } }, selfHosted: { $sum: "$estimatedCost" }, paid: { $sum: "$actualCost" }, hits: { $sum: { $cond: [{ $eq: ["$cache", "hit"] }, 1, 0] } }, cacheable: { $sum: { $cond: [{ $in: ["$cache", ["hit", "miss"]] }, 1, 0] } }, credits: { $sum: "$credits" } };
  const by = (f) => M.AiUsageRecord.aggregate([{ $match: { month } }, { $group: { _id: `$${f}`, ...sum } }, { $sort: { requests: -1 } }, { $limit: 100 }]);
  const [types, tenants, tasks, models, all, allocation, orgs] = await Promise.all([by("costType"), by("organizationId"), by("task"), by("model"), M.AiUsageRecord.aggregate([{ $match: { month } }, { $group: { _id: null, ...sum } }]), M.AiCostAllocation.findOne({ month }).lean(), M.Organization.find().select("name plan").lean()]);
  const fam = (f) => tasks.filter((t) => TASKS[t._id]?.family === f).reduce((a, t) => ({ n: a.n + t.ok - t.hits, cost: a.cost + t.selfHosted + t.paid }), { n: 0, cost: 0 });
  const per = (x) => (x.n ? Math.round((x.cost / x.n) * 10000) / 10000 : null);
  const fairUse = [];
  for (const t of tenants) { const o = orgs.find((x) => x._id === t._id); const p = await credits.planOf(t._id); t.name = o?.name || "(deleted workspace)"; if (t.credits > (p.limits?.credits || 0)) fairUse.push({ org: t._id, name: t.name, credits: t.credits, plan: p.limits?.credits }); }
  const a = all[0] || { requests: 0, selfHosted: 0, paid: 0, hits: 0, cacheable: 0, ok: 0 };
  const alerts = [];
  if (a.paid > 0) alerts.push(`Paid AI expense is ${Math.round(a.paid * 100) / 100}`);
  const target = Number(process.env.AI_TARGET_COST_PER_REQUEST) || 0.5;
  const model = types.find((x) => x._id === "self_hosted")?.requests || 0;
  if (model > 0 && a.selfHosted / model > target) alerts.push(`Self-hosted cost per request ${Math.round((a.selfHosted / model) * 1000) / 1000} is above ${target}`);
  for (const f of fairUse) alerts.push(`${f.name} is over its fair use (${f.credits} of ${f.plan})`);
  res.json({ month, paidExpense: a.paid, selfHostedExpense: { estimated: a.selfHosted, allocated: allocation ? allocation.servers + allocation.storage + allocation.bandwidth + allocation.engineering : Number(process.env.AI_SERVER_MONTHLY_COST) || 0, detail: allocation }, ruleBased: types.find((x) => x._id === "rules")?.requests || 0, types, tenants, tasks, models, cacheHitRate: a.cacheable ? Math.round((a.hits / a.cacheable) * 1000) / 10 : null, errorRate: a.requests ? Math.round(((a.requests - a.ok) / a.requests) * 1000) / 10 : null, costPer: { contentItem: per(fam("content")), campaignAnalysis: per(fam("analysis")), supportReply: per(fam("support")), lead: per(fam("lead")) }, alerts, queues: await queue.health() });
}));
router.put("/ai/costs/:month", handle(async (req, res) => { if (!/^\d{4}-\d{2}$/.test(req.params.month)) throw fail(400, "Month like 2026-11"); await log(req, "ai.cost_allocation", { summary: req.params.month, after: req.body }); res.json(await M.AiCostAllocation.findOneAndUpdate({ month: req.params.month }, Object.fromEntries(["servers", "storage", "bandwidth", "engineering"].map((k) => [k, Math.max(0, Number(req.body[k]) || 0)])), { upsert: true, new: true })); }));

// ----- benchmark (11.11) -----
router.post("/ai/benchmark", handle(async (req, res) => res.json(await benchmark.start(req.body, req.user))));
router.get("/ai/benchmark/:id", handle(async (req, res) => { const r = await M.BenchmarkRun.findById(req.params.id).lean(); if (!r) throw fail(404, "Not found"); res.json({ ...r, results: await M.BenchmarkResult.find({ runId: r._id }).lean() }); }));
router.post("/ai/benchmark/:id/rate/:resultId", handle(async (req, res) => { const n = Number(req.body.rating); if (!(n >= 1 && n <= 5)) throw fail(400, "Rate 1 to 5"); await M.BenchmarkResult.updateOne({ _id: req.params.resultId, runId: req.params.id }, { humanRating: n }); res.json(await benchmark.summarise(req.params.id)); }));

/* ---------- platform health ---------- */
router.get("/health", handle(async (req, res) => {
  const n8n = ORCHESTRATION_ENGINE === "n8n" && N8N.HEALTH_URL ? await fetch(N8N.HEALTH_URL, { signal: AbortSignal.timeout(3000) }).then((r) => r.ok, () => false) : null;
  const since = new Date(Date.now() - 86400e3);
  const [runs, dead, webhooks, publish, accounts, outbound] = await Promise.all([M.WorkflowRun.aggregate([{ $match: { createdAt: { $gte: since } } }, { $group: { _id: { s: "$status", e: "$engine" }, n: { $sum: 1 } } }]), M.DeadLetter.countDocuments({ status: "open" }), M.WebhookEvent.aggregate([{ $match: { createdAt: { $gte: since } } }, { $group: { _id: "$status", n: { $sum: 1 } } }]), M.PublishingAttempt.aggregate([{ $match: { createdAt: { $gte: since } } }, { $group: { _id: "$ok", n: { $sum: 1 } } }]), M.SocialAccount.aggregate([{ $group: { _id: "$health", n: { $sum: 1 } } }]), M.OutboundMessage.aggregate([{ $match: { createdAt: { $gte: since } } }, { $group: { _id: { c: "$channel", s: "$status" }, n: { $sum: 1 } } }])]);
  res.json({ engine: ORCHESTRATION_ENGINE, database: true, redis: queue.redis ? queue.redis.status === "ready" : null, storage: await storage.health(), n8n, ai: registry.snapshot(), queues: await queue.health(), runs, dead, webhooks, publish, accounts, outbound });
}));
router.get("/audit", handle(async (req, res) => res.json(await named(await M.AuditLog.find(req.query.org ? { organizationId: String(req.query.org) } : {}).sort({ createdAt: -1 }).limit(300).lean()))));
router.get("/workflows", handle(async (req, res) => res.json(await M.WorkflowDefinition.find().sort({ key: 1 }).lean())));
router.put("/workflows/:key", handle(async (req, res) => res.json(await M.WorkflowDefinition.findOneAndUpdate({ key: req.params.key }, pick(req.body, ["enabled", "engine"]), { new: true }))));

module.exports = router;
