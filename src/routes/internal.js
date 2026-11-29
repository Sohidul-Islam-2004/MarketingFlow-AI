// What n8n may call (SRS 12): steps of a workflow run, timers, the result callback, and our AI Gateway in the format
// n8n's AI nodes understand. Every request is tied to one run (executionId), and the run decides the shop: n8n never
// names a shop by itself, and never sees a token.
//   /internal/n8n/step      key  { executionId, step, input }
//   /internal/n8n/tick      key  { cadence }
//   /internal/n8n/callback  HMAC { executionId, status, output, error }
//   /internal/ai/v1/…       key  model = "<task>@<executionId>"
const router = require("express").Router();
const crypto = require("crypto");
const { WorkflowRun, WorkflowDefinition, Organization, DeadLetter } = require("../models");
const { handle, fail } = require("../lib/errors");
const { runSystem, runTenant } = require("../lib/tenant");
const events = require("../platform/events");
const { withLock } = require("../platform/queue");
const { WORKFLOWS, CADENCES } = require("../data/workflows");
const { N8N } = require("../config");
const gateway = require("../ai/gateway");
const { TASKS } = require("../ai/tasks");
const knowledge = require("../services/knowledge");

const same = (a, b) => { const x = Buffer.from(String(a || "")), y = Buffer.from(String(b || "")); return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y); };
// Two different keys, both made from the callback secret, so one secret is enough on the n8n side
const stepKey = () => crypto.createHmac("sha256", N8N.CALLBACK_SECRET).update("n8n-step-key").digest("hex");
const aiKey = () => crypto.createHmac("sha256", N8N.CALLBACK_SECRET).update("n8n-ai-key").digest("hex");
const need = (key) => (req, res, next) => {
  const given = req.headers["x-mf-key"] || String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!N8N.CALLBACK_SECRET || !same(given, key())) return res.status(401).json({ error: { message: "Wrong key" } });
  next();
};
const runOf = async (id) => { const r = await runSystem(() => WorkflowRun.findById(String(id || "")).lean()); if (!r) throw fail(404, "Unknown execution"); return r; };
const open = (r) => { if (["succeeded", "failed"].includes(r.status)) throw fail(409, "This run is finished"); if (Date.now() - r.createdAt > 24 * 3600e3) throw fail(409, "This run is too old"); };

router.post("/n8n/step", need(stepKey), handle(async (req, res) => {
  const { executionId, step, input = {} } = req.body;
  const run = await runOf(executionId);
  open(run);
  const allowed = { aiText: typeof input.aiText === "string" ? input.aiText.slice(0, 8000) : undefined };
  const output = await runTenant(run.organizationId, () => events.runStep(run.organizationId, run._id, String(step), allowed));
  res.json({ ok: true, step, stop: !!output.stop, ...output });
}));

router.post("/n8n/callback", handle(async (req, res) => {
  const raw = (req.rawBody || "").toString();
  if (!events.verify(N8N.CALLBACK_SECRET, req.headers["x-mf-timestamp"], raw, req.headers["x-mf-signature"])) return res.status(401).json({ error: "Wrong signature" });
  const { executionId, status, output = null, error = "", n8nExecutionId = "" } = req.body;
  const run = await runOf(executionId);
  const done = await runTenant(run.organizationId, () => events.finish(run.organizationId, run._id, { status: status === "SUCCEEDED" ? "succeeded" : "failed", output, error: String(error).slice(0, 500), n8nExecutionId }));
  res.json({ ok: true, status: done?.status || run.status });
}));

// Timers: starts the scheduled workflows for every active shop, at most once per period
router.post("/n8n/tick", need(stepKey), handle(async (req, res) => {
  const cadence = String(req.body.cadence || "");
  if (!CADENCES[cadence]) throw fail(400, "Unknown cadence");
  res.json(await tick(cadence, "n8n"));
}));
async function tick(cadence) {
  const period = Math.floor(Date.now() / CADENCES[cadence]);
  return (await withLock(`tick:${cadence}`, 60000, async () => {
    const keys = WORKFLOWS.filter((w) => w.schedule === cadence).map((w) => w.key);
    const defs = await WorkflowDefinition.find({ key: { $in: keys }, enabled: true }).lean();
    const orgs = await runSystem(() => Organization.find({ suspended: { $ne: true }, $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }] }).select("_id").lean());
    let n = 0;
    for (const o of orgs) for (const d of defs) if (await events.startRun(o._id, d, `timer:${cadence}`, {}, `${d.key}:tick:${period}`)) n++;
    return { started: n, shops: orgs.length, workflows: defs.length };
  })) || { started: 0, busy: true };
}

// n8n's own errors (Error Trigger node)
router.post("/n8n/error", need(stepKey), handle(async (req, res) => {
  await runSystem(() => DeadLetter.create({ organizationId: "platform", source: "n8n", refId: String(req.body.execution || ""), payload: { workflow: req.body.workflow, node: req.body.node }, error: String(req.body.message || "").slice(0, 500), attempts: 1 }));
  res.json({ ok: true });
}));

// Tool of the n8n AI Agent: search the approved knowledge of the run's shop
router.all("/n8n/knowledge", need(stepKey), handle(async (req, res) => {
  const run = await runOf(req.body?.executionId || req.query.executionId);
  open(run);
  const q = String(req.body?.query || req.query.query || "").slice(0, 300);
  const r = await runTenant(run.organizationId, () => knowledge.search(run.organizationId, q));
  res.json({ facts: r.facts.map((f) => f.text), note: r.facts.length ? "Approved facts" : "Nothing approved about this: ask the customer, or hand over to a person" });
}));

/* ---------- the AI Gateway in OpenAI format, for n8n's AI nodes ---------- */
router.get("/ai/v1/models", need(aiKey), (req, res) => res.json({ object: "list", data: Object.keys(TASKS).map((id) => ({ id, object: "model", owned_by: "marketingflow-gateway" })) }));
router.post("/ai/v1/chat/completions", need(aiKey), async (req, res) => {
  try {
    const [task, executionId] = String(req.body.model || "").split("@");
    if (!TASKS[task] || ["embed", "vision", "speech"].includes(task)) throw fail(400, "Unknown task. Use <task>@<executionId>");
    const run = await runOf(executionId);
    open(run);
    const text = (c) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((x) => x.text || "").join("\n") : "");
    const all = (req.body.messages || []).map((m) => ({ role: m.role, content: text(m.content), ...(m.tool_calls ? { tool_calls: m.tool_calls } : {}), ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}) }));
    const system = all.filter((m) => ["system", "developer"].includes(m.role)).map((m) => m.content).join("\n");
    const schema = TASKS[task].schema;
    const r = await runTenant(run.organizationId, () => gateway.run({ org: run.organizationId, task, ...(TASKS[task].system ? { systemExtra: "" } : { system: system || "You are a helpful shop assistant." }), messages: all.filter((m) => !["system", "developer"].includes(m.role)), tools: req.body.tools, schema: schema || null, json: !schema && !req.body.tools?.length && /JSON only/i.test(system), refId: run._id }));
    const message = { role: "assistant", content: r.toolCalls?.length ? null : r.text, ...(r.toolCalls?.length ? { tool_calls: r.toolCalls } : {}) };
    const usage = { prompt_tokens: r.usage?.inputTokens || 0, completion_tokens: r.usage?.outputTokens || 0, total_tokens: (r.usage?.inputTokens || 0) + (r.usage?.outputTokens || 0) };
    const base = { id: `chatcmpl-${crypto.randomUUID()}`, created: Math.floor(Date.now() / 1000), model: req.body.model };
    const finish = r.toolCalls?.length ? "tool_calls" : "stop";
    if (req.body.stream) { // n8n may ask for a stream: the checked answer is sent in one piece
      res.setHeader("Content-Type", "text/event-stream");
      const delta = { ...message, ...(message.tool_calls ? { tool_calls: message.tool_calls.map((c, index) => ({ index, ...c })) } : {}) };
      res.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: finish }], usage })}\n\n`);
      return res.end("data: [DONE]\n\n");
    }
    res.json({ ...base, object: "chat.completion", choices: [{ index: 0, message, finish_reason: finish }], usage });
  } catch (e) { res.status(e.status || 500).json({ error: { message: e.message, type: e.code || "gateway_error" } }); }
});

module.exports = router;
module.exports.stepKey = stepKey;
module.exports.aiKey = aiKey;
module.exports.tick = tick;
