// Live test of the n8n workflow "MarketingFlow AI V2": signature, every lane, AI lanes, callbacks.   npm run test:n8n
// Needs the stack, n8n on :5678 with the workflow published, SANDBOX_MODE=on and ALLOW_SIGNUP=on.
const { test, before } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env"), quiet: true });
const { WORKFLOWS } = require("../src/data/workflows");
const BASE = process.env.BASE_URL || "http://localhost:3100";
const HOOK = process.env.N8N_TEST_HOOK || "http://localhost:5678/webhook/marketingflow-v2";
const run = Date.now().toString(36);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let cookie = "";
async function call(method, url, body) {
  const res = await fetch(BASE + url, { method, headers: { "Content-Type": "application/json", Cookie: cookie }, body: body ? JSON.stringify(body) : undefined });
  if (res.headers.get("set-cookie")) cookie = res.headers.get("set-cookie").split(";")[0];
  const json = await res.json().catch(() => ({}));
  assert.ok(res.ok, `${method} ${url} ${res.status} ${JSON.stringify(json).slice(0, 200)}`);
  return json;
}
const hook = (body, { secret = process.env.N8N_TRIGGER_SECRET, ts = String(Date.now()) } = {}) => { const raw = JSON.stringify(body); return fetch(HOOK, { method: "POST", headers: { "Content-Type": "application/json", "X-MF-Timestamp": ts, "X-MF-Signature": "sha256=" + crypto.createHmac("sha256", secret).update(`${ts}.${raw}`).digest("hex") }, body: raw }); };
const runs = async () => (await call("GET", "/api/automation")).runs;
async function finished(id, ms = 180000) { const end = Date.now() + ms; while (Date.now() < end) { const r = (await runs()).find((x) => x._id === id); if (r && ["succeeded", "failed"].includes(r.status)) return r; await sleep(1500); } return (await runs()).find((x) => x._id === id); }

before(async () => {
  await call("POST", "/api/auth/signup", { name: "N8n", email: `n8n.${run}@example.com`, password: "Passw0rd!x", business: `N8n Shop ${run}` });
  await call("POST", "/api/onboarding/generate", { categoryKey: "e_commerce_online_retail", subcategoryKey: "fashion_clothing", businessName: `N8n Shop ${run}`, businessModels: ["B2C"] });
});

test("wrong, old and missing signatures are refused", async () => {
  assert.equal((await hook({ workflow: "WF-MKT-001", executionId: "x" }, { secret: "wrong" })).status, 401);
  assert.equal((await hook({ workflow: "WF-MKT-001", executionId: "x" }, { ts: String(Date.now() - 10 * 60e3) })).status, 401);
  assert.equal((await fetch(HOOK, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 401);
  assert.equal((await hook({ workflow: "WF-MKT-001" })).status, 401, "no execution id");
});

test("every workflow without AI runs through n8n and reports back", async () => {
  const plain = WORKFLOWS.filter((w) => !w.ai);
  const p = await call("POST", "/api/products", { name: `Shirt ${run}`, price: 500, stock: 50 });
  const o = await call("POST", "/api/orders", { customerName: "N8n Buyer", phone: "01788888888", address: "House 1, Road 2, Mirpur, Dhaka", items: [{ productId: p._id, qty: 1 }] });
  const pay = await call("POST", "/api/payments/confirm", { orderId: o._id, reference: `N8N-${run}` });
  const lead = await call("POST", "/api/leads", { name: "Lead", phone: "01799999999", message: "price?" });
  const exp = await call("POST", "/api/crm", { name: "Seg", phone: "01712121212" });
  const payload = { orderId: o._id, orderNo: o.orderNo, total: o.total, paymentId: pay._id, amount: pay.amount, submissionId: lead._id, customerId: exp._id, productId: p._id, name: p.name, available: 3, title: "test", error: "(#190) token expired", contentId: "none", to: "x@example.com", subject: "Hi", body: "Hello", reason: "test", number: "RET-1", returnId: "none", conversationId: "none", campaignId: "none", approvalId: "none", briefId: "none", experimentId: "none", event: "", template: "t" };
  const started = [];
  for (const w of plain) started.push([w, await call("POST", `/api/automation/run/${w.key}`, { payload })]);
  const bad = [];
  for (const [w, r] of started) {
    const done = await finished(r._id);
    const expectFail = ["WF-MKT-015", "WF-MKT-016"].includes(w.key); // need a real campaign / experiment
    if (done?.engine !== "n8n" || !(done.status === "succeeded" || (expectFail && done.status === "failed"))) bad.push(`${w.key} ${done?.engine} ${done?.status} ${done?.error}`);
    if (done?.status === "succeeded") assert.ok(done.steps.length === w.steps.length || done.steps.some((s) => s.output?.stop), `${w.key}: ${done.steps.length} of ${w.steps.length} steps`);
  }
  assert.deepEqual(bad, []);
});

test("AI lanes: comment, lead, report and the support agent use the gateway", async () => {
  const p = await call("POST", "/api/products", { name: `Polo ${run}`, price: 750, stock: 9 });
  const o = await call("POST", "/api/orders", { customerName: "R", phone: "01711223344", address: "House 1, Road 2, Mirpur, Dhaka", items: [{ productId: p._id, qty: 1 }] });
  await call("POST", `/api/orders/${o._id}/status`, { status: "confirmed" });
  const c = await call("POST", "/api/comments/simulate", { message: "Do you people ship to a village near the river?" });
  const l = await call("POST", "/api/leads", { name: "Hot", phone: "01755667788", message: "I want to buy 50 pieces today, please call me now" });
  const k = await call("POST", "/api/knowledge/items", { topic: "delivery", title: "Delivery", text: "Delivery outside Dhaka takes 3 to 5 days." });
  await call("POST", `/api/knowledge/items/${k._id}/approve`);
  const chat = await call("POST", "/api/inbox/simulate", { text: "hello there" });
  await call("POST", `/api/inbox/${chat.conversationId}/ai`, { on: true });
  const start = async (key, payload) => finished((await call("POST", `/api/automation/run/${key}`, { payload }))._id, 240000);
  const results = {};
  for (const [key, payload] of [["WF-MKT-009", { submissionId: l._id, customerId: null, score: 20 }], ["WF-MKT-013", {}], ["WF-COM-016", { conversationId: chat.conversationId }]]) {
    const r = await start(key, payload);
    results[key] = `${r?.engine} ${r?.status} ${r?.error || ""} ${JSON.stringify(r?.steps?.at(-1)?.output || {}).slice(0, 160)}`;
    console.log(`    ${key}: ${results[key]}`);
    assert.equal(r?.engine, "n8n", key);
    assert.equal(r?.status, "succeeded", `${key} ${r?.error}`);
  }
  const own = (await runs()).find((x) => x.workflowKey === "WF-MKT-007" && x.payload.commentId === c._id);
  const done = own && (await finished(own._id));
  console.log(`    WF-MKT-007 (event): ${done?.engine} ${done?.status} ${JSON.stringify(done?.steps?.map((s) => [s.step, s.output]))?.slice(0, 260)}`);
  if (c.category === "other") assert.deepEqual([done?.engine, done?.status, done?.steps.length], ["n8n", "succeeded", 3]);
  const b = await call("GET", "/api/billing");
  assert.ok(b.usage.some((u) => u._id === "self_hosted"));
  assert.ok(!b.usage.some((u) => u._id === "paid"));
});

test("a step can't be used for another workflow, and runs are not repeated", async () => {
  const r = await call("POST", "/api/automation/run/WF-MKT-004", { payload: {} });
  const done = await finished(r._id);
  assert.equal(done.status, "succeeded");
  const internal = crypto.createHmac("sha256", process.env.N8N_CALLBACK_SECRET).update("n8n-step-key").digest("hex");
  const again = await fetch(`${BASE}/internal/n8n/step`, { method: "POST", headers: { "Content-Type": "application/json", "x-mf-key": internal }, body: JSON.stringify({ executionId: r._id, step: "approval.route" }) });
  assert.equal(again.status, 409, "the run is finished");
  const r2 = await call("POST", "/api/automation/run/WF-MKT-017", { payload: {} });
  const wrong = await fetch(`${BASE}/internal/n8n/step`, { method: "POST", headers: { "Content-Type": "application/json", "x-mf-key": internal }, body: JSON.stringify({ executionId: r2._id, step: "payment.fulfil" }) });
  assert.ok([400, 409].includes(wrong.status));
});

test("timers start the scheduled workflows once per period", async () => {
  const internal = crypto.createHmac("sha256", process.env.N8N_CALLBACK_SECRET).update("n8n-step-key").digest("hex");
  const tick = () => fetch(`${BASE}/internal/n8n/tick`, { method: "POST", headers: { "Content-Type": "application/json", "x-mf-key": internal }, body: JSON.stringify({ cadence: "15m" }) }).then((r) => r.json());
  await tick();
  const second = await tick();
  assert.equal(second.started, 0);
});
