// Events of the business ("order.confirmed", "lead.received"…). Each event:
//   1. runs the shop's own automation rules (no AI, no n8n)
//   2. starts the workflows that listen to it (data/workflows.js) in n8n, signed with HMAC
// n8n only orders the steps: every step calls back into this backend, which owns tokens, rules and all outside APIs
// (SRS 12.1). When n8n can't be reached the same steps run here, so nothing stops (SRS 16 Availability).
const crypto = require("crypto");
const { WorkflowRun, WorkflowDefinition, AutomationRule, DeadLetter } = require("../models");
const { N8N } = require("../config");
const queue = require("./queue");
const { runSystem, runTenant } = require("../lib/tenant");
const { WORKFLOWS } = require("../data/workflows");

const sign = (secret, timestamp, body) => "sha256=" + crypto.createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
function verify(secret, timestamp, body, signature) {
  if (!secret || !signature) return false;
  if (Math.abs(Date.now() - Number(timestamp)) > 5 * 60e3) return false; // replay protection
  const want = Buffer.from(sign(secret, timestamp, body)), got = Buffer.from(String(signature));
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

async function seed() {
  for (const w of WORKFLOWS) await runSystem(() => WorkflowDefinition.updateOne({ key: w.key }, { $set: { name: w.name, event: w.event || "", steps: w.steps, schedule: w.schedule || "" }, $setOnInsert: { engine: "n8n", enabled: true } }, { upsert: true }));
}
let defs = { until: 0, rows: [] };
async function definitions() {
  if (defs.until < Date.now()) defs = { until: Date.now() + 30000, rows: await runSystem(() => WorkflowDefinition.find({ enabled: true }).lean()) };
  return defs.rows;
}

// emit(org, "order.confirmed", {...}, { id }) : the same id starts each workflow only once
async function emit(org, event, payload = {}, { id = null } = {}) {
  try {
    const eventId = id || `${event}:${crypto.randomUUID()}`;
    await queue.enqueue("automation", "rules", { org, event, payload }, { id: `rules:${org}:${eventId}` });
    for (const w of (await definitions()).filter((d) => d.event === event)) await startRun(org, w, event, payload, `${w.key}:${eventId}`);
  } catch (e) { console.error(`event ${event}:`, e.message); } // an event never breaks the action that caused it
}

async function startRun(org, w, event, payload, idemKey) {
  let run;
  try {
    run = await runTenant(org, () => WorkflowRun.create({ organizationId: org, workflowKey: w.key, event, idemKey, payload, engine: w.engine }));
  } catch (e) { if (e.code === 11000) return null; throw e; }
  await queue.enqueue("automation", "dispatch", { org, id: run._id }, { id: `run:${run._id}` });
  return run;
}

// Sends a run to n8n. Three tries (queue), then the steps run here.
async function dispatch({ org, id }, job) {
  const run = await WorkflowRun.findOne({ _id: id, organizationId: org });
  if (!run || !["queued", "retry"].includes(run.status)) return;
  const def = (await definitions()).find((d) => d.key === run.workflowKey);
  run.attempts += 1;
  if (N8N.WEBHOOK_URL && N8N.TRIGGER_SECRET && def?.engine !== "backend") {
    try {
      const body = JSON.stringify({ workflow: run.workflowKey, executionId: run._id, tenantId: org, event: run.event, payload: run.payload, steps: def?.steps || [] });
      const ts = String(Date.now());
      const res = await fetch(N8N.WEBHOOK_URL, { method: "POST", headers: { "Content-Type": "application/json", "X-MF-Timestamp": ts, "X-MF-Signature": sign(N8N.TRIGGER_SECRET, ts, body) }, body, signal: AbortSignal.timeout(10000) });
      if (!res.ok) throw new Error(`n8n answered ${res.status}`);
      Object.assign(run, { status: "sent", engine: "n8n", error: "" });
      await run.save();
      // n8n took it but never reported back: finish it here after 15 minutes
      await queue.enqueue("automation", "watch", { org, id }, { id: `watch:${id}`, delay: 15 * 60e3 });
      return;
    } catch (e) {
      run.error = e.message;
      run.status = "retry";
      await run.save();
      if (job && job.attemptsMade + 1 < 3) throw e;
    }
  }
  await runHere(org, id);
}

// The same steps, in this process
async function runHere(org, id) {
  const run = await WorkflowRun.findOneAndUpdate({ _id: id, organizationId: org, status: { $in: ["queued", "retry", "sent"] } }, { status: "running", engine: "backend" }, { new: true }).lean();
  if (!run) return null;
  const def = WORKFLOWS.find((w) => w.key === run.workflowKey);
  try {
    for (const step of def?.steps || []) {
      const r = await runStep(org, id, step);
      if (r?.stop) break;
    }
    return finish(org, id, { status: "succeeded" });
  } catch (e) {
    await finish(org, id, { status: "failed", error: e.message });
    return null;
  }
}

// One step of a run. Called by n8n (POST /internal/n8n/step) or runHere. A step that is done is not done twice.
async function runStep(org, id, step, input = {}) {
  const { STEPS } = require("../services/workflowSteps");
  const run = await WorkflowRun.findOne({ _id: id, organizationId: org }).lean();
  if (!run) throw Object.assign(new Error("Unknown execution"), { status: 404 });
  const def = WORKFLOWS.find((w) => w.key === run.workflowKey);
  if (!def?.steps.includes(step) || !STEPS[step]) throw Object.assign(new Error(`Step ${step} does not belong to ${run.workflowKey}`), { status: 400 });
  const done = (run.steps || []).find((s) => s.step === step && s.ok);
  if (done) return done.output;
  if ((run.steps || []).some((s) => s.ok && s.output?.stop)) return { skipped: true, stop: true }; // an earlier step found nothing to do
  const state = Object.assign({}, run.payload, ...(run.steps || []).filter((s) => s.ok).map((s) => s.output || {}), input);
  const started = Date.now();
  try {
    const output = (await STEPS[step](org, state, run)) || {};
    await WorkflowRun.updateOne({ _id: id, organizationId: org }, { $push: { steps: { step, ok: true, output, ms: Date.now() - started, at: new Date() } } });
    return output;
  } catch (e) {
    await WorkflowRun.updateOne({ _id: id, organizationId: org }, { $push: { steps: { step, ok: false, error: e.message, ms: Date.now() - started, at: new Date() } } });
    throw e;
  }
}

async function finish(org, id, { status, output = null, error = "", n8nExecutionId = "" }) {
  const run = await WorkflowRun.findOneAndUpdate({ _id: id, organizationId: org, status: { $nin: ["succeeded"] } }, { status, output, error, finishedAt: new Date(), ...(n8nExecutionId ? { n8nExecutionId: String(n8nExecutionId) } : {}) }, { new: true }).lean();
  if (run && status === "failed") {
    await DeadLetter.create({ organizationId: org, source: run.workflowKey, refId: id, payload: run.payload, error: error || "failed", attempts: run.attempts });
    await require("../lib/notify").notify(org, `Automation stopped: ${run.workflowKey}`, error, "automation", { push: false });
  }
  return run;
}

async function retry(org, id) {
  const run = await WorkflowRun.findOneAndUpdate({ _id: id, organizationId: org, status: { $in: ["failed", "sent", "retry"] } }, { status: "queued", error: "" }, { new: true }).lean();
  if (!run) throw Object.assign(new Error("This run can't be started again"), { status: 400 });
  await DeadLetter.updateMany({ organizationId: org, refId: id }, { status: "retried" });
  await queue.enqueue("automation", "dispatch", { org, id });
  return run;
}

/* ---------- the shop's own rules: IF event + conditions THEN actions ---------- */
const at = (o, path) => String(path).split(".").reduce((x, k) => (x == null ? undefined : x[k]), o);
const TEST = { eq: (a, b) => String(a) === String(b), ne: (a, b) => String(a) !== String(b), gt: (a, b) => Number(a) > Number(b), lt: (a, b) => Number(a) < Number(b), contains: (a, b) => String(a ?? "").toLowerCase().includes(String(b).toLowerCase()), exists: (a) => a !== undefined && a !== null && a !== "" };
async function runRules({ org, event, payload }) {
  const { ACTIONS } = require("../services/workflowSteps");
  for (const r of await AutomationRule.find({ organizationId: org, event, enabled: true }).sort({ order: 1 }).lean()) {
    if (!(r.conditions || []).every((c) => TEST[c.op]?.(at(payload, c.field), c.value))) continue;
    for (const a of r.actions || []) if (ACTIONS[a.type]) await ACTIONS[a.type](org, payload, a.params || {});
    await AutomationRule.updateOne({ _id: r._id, organizationId: org }, { $inc: { runs: 1 }, lastRunAt: new Date() });
  }
}

queue.handle("automation", "rules", runRules);
queue.handle("automation", "dispatch", dispatch);
queue.handle("automation", "watch", async ({ org, id }) => { const r = await WorkflowRun.findOne({ _id: id, organizationId: org }).select("status").lean(); if (r?.status === "sent") await runHere(org, id); });

module.exports = { sign, verify, seed, emit, startRun, dispatch, runHere, runStep, finish, retry, definitions, runRules };
