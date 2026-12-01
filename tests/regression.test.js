// Bugs that were found and fixed, checked against the running Docker stack:   npm run test:regression
// It makes its own workspaces. Needs SANDBOX_MODE=on and ALLOW_SIGNUP=on.
const { test, before } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const BASE = process.env.BASE_URL || "http://localhost:3100";
const env = Object.fromEntries(fs.readFileSync(path.join(__dirname, "..", ".env"), "utf8").split(/\r?\n/).filter((l) => /^\w+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const run = Date.now().toString(36);
const mongo = (js) => execFileSync("docker", ["exec", "mf2-mongo", "mongosh", "--quiet", "marketingflow_v2", "--eval", js]).toString();

function client() {
  const c = { cookie: "" };
  c.raw = async (method, url, body, headers = {}) => {
    const form = body instanceof FormData, text = typeof body === "string";
    const r = await fetch(BASE + url, { method, redirect: "manual", headers: { ...(body && !form ? { "Content-Type": text ? "application/x-www-form-urlencoded" : "application/json" } : {}), ...(c.cookie ? { Cookie: c.cookie } : {}), ...headers }, body: !body ? undefined : form || text ? body : JSON.stringify(body) });
    if (r.headers.get("set-cookie")) c.cookie = r.headers.get("set-cookie").split(";")[0];
    const t = await r.text();
    let json = null; try { json = JSON.parse(t); } catch { /* not JSON */ }
    return { status: r.status, json, text: t, headers: r.headers };
  };
  c.ok = async (...a) => { const r = await c.raw(...a); assert.ok(r.status < 300, `${a[0]} ${a[1]} -> ${r.status} ${r.text.slice(0, 300)}`); return r.json; };
  c.get = (u) => c.ok("GET", u); c.post = (u, b = {}) => c.ok("POST", u, b); c.put = (u, b = {}) => c.ok("PUT", u, b);
  c.no = async (status, ...a) => { const r = await c.raw(...a); assert.equal(r.status, status, `${a[0]} ${a[1]}: ${r.text.slice(0, 200)}`); return r.json; };
  return c;
}
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const totp = (secret) => { const bits = [...secret].map((c) => B32.indexOf(c).toString(2).padStart(5, "0")).join(""); const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000))); const h = crypto.createHmac("sha1", Buffer.from(bits.match(/.{8}/g).map((x) => parseInt(x, 2)))).update(b).digest(); const o = h[19] & 15; return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, "0"); };

const A = client(), admin = client(), email = `reg.${run}@example.com`;
let org;
before(async () => {
  await A.post("/api/auth/signup", { name: "Reg", email, password: "Passw0rd!x", business: `Regression ${run}` });
  await admin.post("/api/auth/login", { email: env.SUPER_ADMIN_EMAILS.split(",")[0], password: env.SEED_ADMIN_PASSWORD });
  org = (await A.get("/api/auth/me")).org;
  await admin.put(`/api/admin/customers/${org}`, { plan: "pro" });
});

test("broken cookies, broken values and database operators are answered, not crashed on", async () => {
  await client().no(401, "GET", "/api/orders", undefined, { Cookie: "mf_session=%E0%A4%A" });
  await A.no(400, "POST", "/api/auth/login", { email: { $ne: null }, password: "x" });
  await A.no(400, "POST", "/api/billing/plan", { plan: { $ne: "x" } });
  await A.no(400, "POST", "/api/crm/follow-ups", { customerId: "x", dueAt: "not a date" });
  await A.get("/api/approvals?status[$ne]=x");
  assert.equal((await client().raw("POST", "/api/meta/data-deletion", "signed_request=abc.def")).status, 400);
  assert.equal((await client().raw("GET", "/api/health")).status, 200, "the server is still there");
});

test("private files can't be reached by writing the address differently", async () => {
  for (const u of ["/uploads/tenants/x/a.png", "/uploads//tenants/x/a.png", "/uploads/%74enants/x/a.png", "/uploads/x/../tenants/x/a.png", "/uploads/TENANTS/x/a.png"]) assert.equal((await client().raw("GET", u)).status, 404, u);
});

test("uploads: the name can't make a web page, SVG is refused", async () => {
  const form = (type, name) => { const f = new FormData(); f.append("files", new Blob(["<script>alert(1)</script>"], { type }), name); return f; };
  const [m] = await A.ok("POST", "/api/media", form("image/png", "evil.html"));
  assert.ok(m.url.endsWith(".png"), m.url);
  const file = await client().raw("GET", m.url);
  assert.ok(/sandbox/.test(file.headers.get("content-security-policy")) && !/html/.test(file.headers.get("content-type")));
  await A.no(400, "POST", "/api/media", form("image/svg+xml", "x.svg"));
  await A.post("/api/media/discard", { ids: [m._id] });
});

test("experiments and competitors can be changed and deleted", async () => {
  for (const [url, body, change] of [["/api/experiments", { name: "E", hypothesis: "h", metric: "ctr", variants: [] }, { hypothesis: "new" }], ["/api/competitors", { name: "C", urls: ["https://example.com"] }, { notes: "new" }]]) {
    const x = await A.post(url, body);
    const y = await A.put(`${url}/${x._id}`, { ...body, ...change });
    assert.equal(Object.values(change)[0], y[Object.keys(change)[0]]);
    await A.ok("DELETE", `${url}/${x._id}`);
    assert.ok(!(await A.get(url)).some((r) => r._id === x._id));
  }
});

test("a post that was changed after it was sent can't be approved; a published one can't go out again", async () => {
  await A.put("/api/settings/approvals", { content: true });
  const item = await A.post("/api/content", { text: "Hello from the shop" });
  await A.post(`/api/content/${item._id}/submit`);
  const approval = async () => (await A.get("/api/approvals")).find((x) => x.refId === item._id);
  await A.put(`/api/content/${item._id}`, { text: "Something else nobody looked at" });
  await A.no(409, "POST", `/api/approvals/${(await approval())._id}/decide`, { decision: "approve" });
  assert.equal((await A.get(`/api/content/${item._id}`)).status, "Draft");
  await A.post(`/api/content/${item._id}/submit`);
  await A.post(`/api/approvals/${(await approval())._id}/decide`, { decision: "approve" });
  await A.post(`/api/content/${item._id}/manual`, { permalink: "https://example.com/p" });
  const r = await A.post("/api/content/posts/bulk", { ids: [item._id], start: new Date(Date.now() + 864e5), copyReviewed: true });
  assert.equal(r[0].ok, false);
  await A.no(400, "POST", `/api/content/${item._id}/submit`);
  assert.equal((await A.get(`/api/content/${item._id}`)).status, "Published");
});

test("a cheap order that becomes expensive needs the approval too", async () => {
  const p = await A.post("/api/products", { name: `TV ${run}`, price: 15000, stock: 9 });
  const o = await A.post("/api/orders", { customerName: "Edit", phone: "01766666666", address: "House 5, Road 3, Banani, Dhaka", items: [{ productId: p._id, qty: 1 }] });
  assert.notEqual(o.status, "on_hold");
  const e = await A.put(`/api/orders/${o._id}`, { items: [{ productId: p._id, variantId: p.variants[0]._id, qty: 2 }] });
  assert.equal(e.status, "on_hold");
  await A.no(409, "POST", `/api/orders/${o._id}/status`, { status: "confirmed" });
  const a = (await A.get("/api/approvals")).find((x) => x.kind === "order_high_value" && x.refId === o._id);
  await A.post(`/api/approvals/${a._id}/decide`, { decision: "approve" });
  assert.equal((await A.get(`/api/orders/${o._id}`)).status, "pending");
});

test("editing a product while orders come in loses no reservation", async () => {
  const p = await A.post("/api/products", { name: `Busy ${run}`, price: 100, stock: 30 });
  const v = p.variants[0]._id;
  const orders = Array.from({ length: 10 }, (_, i) => A.raw("POST", "/api/orders", { customerName: `P${i}`, phone: `0181${String(3000000 + i)}`, address: `House ${i}, Road 5, Mirpur, Dhaka`, items: [{ productId: p._id, variantId: v, qty: 1 }] }));
  const edits = Array.from({ length: 10 }, (_, i) => A.raw("PUT", `/api/products/${p._id}`, { name: `Busy ${run}`, price: 100 + i, variants: [{ id: v, name: "Default" }] }));
  const r = await Promise.all([...orders, ...edits]);
  const sold = r.slice(0, 10).filter((x) => x.status === 200).length;
  assert.ok(sold >= 8, r.map((x) => x.status).join());
  const row = (await A.get("/api/inventory")).rows.find((x) => x.variantId === v);
  assert.deepEqual([row.onHand, row.reserved, row.available], [30, sold, 30 - sold]);
});

test("a refund that failed half way is finished, never paid twice", async () => {
  const p = await A.post("/api/products", { name: `Shoes ${run}`, price: 2420, stock: 5 });
  const o = await A.post("/api/orders", { customerName: "Refund", phone: "01777777777", address: "House 5, Road 3, Banani, Dhaka", district: "Dhaka", items: [{ productId: p._id, qty: 1 }] });
  assert.equal(o.total, 2500);
  const pay = await A.post("/api/payments/start", { orderId: o._id, gateway: "sandbox", amount: 1500 });
  await A.raw("POST", `/pay/sandbox/${pay.paymentId}`, "status=success");
  await A.post("/api/payments/confirm", { orderId: o._id, reference: `R-${run}`, amount: 1000 });
  mongo(`db.payments.updateOne({providerRef:"R-${run}"},{$set:{gateway:"bkash"}})`); // a gateway that can't be reached
  const f = await A.post("/api/payments/refunds", { orderId: o._id, amount: 2000, reason: "wrong size" });
  const a = (await A.get("/api/approvals")).find((x) => x.refId === f._id);
  for (let i = 0; i < 2; i++) await A.no(400, "POST", `/api/approvals/${a._id}/decide`, { decision: "approve" });
  mongo(`db.payments.updateOne({providerRef:"R-${run}"},{$set:{gateway:"bank"}})`);
  await A.post(`/api/approvals/${a._id}/decide`, { decision: "approve" });
  const pays = (await A.get("/api/payments")).payments.filter((x) => x.orderId === o._id);
  assert.deepEqual(pays.map((x) => x.refunded).sort((x, y) => x - y), [500, 1500]);
  assert.equal((await A.get(`/api/orders/${o._id}`)).refundedAmount, 2000);
});

test("rights: nobody gives more than they have, also not with \"orders.*\"", async () => {
  const role = await A.post("/api/team/roles", { name: `Lead ${run}`, permissions: ["users.view", "users.edit", "orders.view", "returns.view", "inventory.view", "fulfilment.view", "overview.view"] });
  const i = await A.post("/api/team/invite", { name: "Lead", email: `lead.${run}@example.com`, customRoleId: role._id, role: "custom" });
  const L = client();
  await L.post("/api/auth/set-password", { token: new URLSearchParams(i.link.split("?")[1]).get("token"), password: "Passw0rd!y" });
  await L.no(403, "POST", "/api/team/invite", { name: "Friend", email: `f.${run}@example.com`, role: "fulfilment_officer" }); // has orders.edit, returns.* …
  await L.no(403, "GET", "/api/PAYMENTS");
});

test("a plan that ended its month is renewed", async () => {
  await A.get("/api/billing");
  mongo(`db.subscriptions.updateOne({organizationId:"${org}"},{$set:{renewsAt:new Date(Date.now()-1000),credits:3,planKey:"trial"}})`);
  const out = execFileSync("docker", ["exec", "mf2-worker", "node", "-e", `require("./src/db").connectDB().then(async()=>{await require("./src/ai/credits").renewDue();process.exit()})`]).toString();
  const b = await A.get("/api/billing");
  assert.equal(b.subscription.credits, 8000, out);
  assert.ok(new Date(b.subscription.renewsAt) > new Date());
});

test("half-empty lists and text instead of a list are answered, not crashed on", async () => {
  const tries = [["products", { name: "P", price: 1, variants: [null] }], ["orders/quote", { items: "x" }], ["inventory/requisitions", { supplierId: "x", lines: [null] }], ["crm/segments", { name: "S", rules: [null] }], ["catalogue/sync/push", { rows: {} }]];
  for (const [u, body] of tries) { const r = await A.raw("POST", "/api/" + u, body); assert.ok(r.status < 500, u + " " + r.status + " " + r.text); }
});

test("a shop name has a sensible length", async () => {
  await A.no(400, "POST", "/api/onboarding/generate", { categoryKey: "e_commerce_online_retail", subcategoryKey: "fashion_clothing", businessName: "A".repeat(500), businessModels: ["B2C"] });
});

test("completed orders count as bought; a won lead stays in the pipeline", async () => {
  const phone = "01766600011";
  const p = await A.post("/api/products", { name: "Done shirt " + run, price: 500, stock: 5 });
  const o = await A.post("/api/orders", { customerName: "Done Buyer", phone, address: "House 1, Road 2, Mirpur, Dhaka", district: "Dhaka", items: [{ productId: p._id, qty: 1 }] });
  for (const status of ["confirmed", "packed", "shipped", "delivered", "completed"]) await A.post("/api/orders/" + o._id + "/status", { status, note: "t" });
  const c = (await A.get("/api/customers")).find((x) => x.phone === phone);
  assert.deepEqual([c.delivered, c.spent], [1, o.total]);
  const crm = (await A.get("/api/crm?q=" + phone)).rows[0];
  await A.post("/api/crm/" + crm._id + "/stage", { stage: "won" });
  assert.ok((await A.get("/api/crm/pipeline")).rows.some((x) => x._id === crm._id && x.pipelineStage === "won"));
});

test("a post without an account is never shown as published", async () => {
  const p = await A.post("/api/content", { text: "Nobody to send this to " + run });
  mongo(`db.contentitems.updateOne({_id:"${p._id}"},{$set:{status:"Scheduled",scheduledAt:new Date(Date.now()-60000)}})`);
  let row;
  for (let i = 0; i < 60; i++) { row = JSON.parse(mongo(`print(JSON.stringify(db.contentitems.findOne({_id:"${p._id}"})))`)); if (!["Scheduled", "Publishing"].includes(row.status)) break; await new Promise((r) => setTimeout(r, 2000)); }
  assert.equal(row.status, "Failed");
  assert.match(row.lastError, /account/);
});

test("wrong input gets a clear 400, never a server error", async () => {
  for (const u of ["/api/products?q=%00", "/api/customers?q=a%00b", "/api/inventory/suppliers?q=%00", "/api/audit?q=%00"]) await A.no(400, "GET", u);
  for (const u of ["/api/admin/payments?q=%00", "/api/admin/invoices?q=%00", "/api/admin/receipts?q=%00"]) await admin.no(400, "GET", u);
  await A.no(400, "POST", "/api/orders", { customerName: "a\0b" });
  for (const ids of ["x", 5, { a: 1 }, [null]]) await A.no(400, "POST", "/api/content/posts/bulk", { ids, start: "x" });
  for (const rows of ["x", 5, { a: 1 }]) { const r = await A.raw("POST", "/api/catalogue/price-lists", { name: `L${run}`, rows }); assert.ok(r.status === 200 || r.status === 400, `price list ${r.status}`); }
  for (const b of [{}, { gateway: "bkash", from: "x", to: "y" }]) await A.no(400, "POST", "/api/payments/reconcile", b);
  for (const rows of ["x", 5, null, [null, { ref: "A", amount: 10 }]]) await A.post("/api/payments/reconcile", { gateway: "bkash", from: "2026-01-01", to: "2026-01-02", rows });
  for (const b of [{ from: "x", to: "y" }, { from: "2026-02-01", to: "2026-01-01" }]) await A.no(400, "POST", "/api/analytics/reports", b);
  await A.no(400, "POST", "/api/inventory/requisitions", { lines: [{ qty: "x", cost: "x" }] });
  for (const fields of [undefined, "x", [null]]) await admin.no(400, "PUT", "/api/admin/taxonomy/types/service/fields", { fields });
  await admin.no(400, "PUT", "/api/admin/taxonomy/templates", { layer: "marketing" });
});

test("a Super Admin's workspace can't be suspended, by no address", async () => {
  const demo = (await admin.get("/api/admin/customers")).rows.filter((c) => c.kind === "platform");
  assert.ok(demo.length >= 1);
  for (const c of demo) { await admin.no(400, "PUT", `/api/admin/customers/${c._id}`, { suspended: true }); await admin.no(400, "POST", `/api/admin/customers/${c._id}/suspend`, { reason: "a test" }); }
});

test("the stack stays on: restart policies, health checks, own n8n volumes, no leftover processes", () => {
  const docker = (...x) => execFileSync("docker", x).toString().trim();
  const names = ["mongo", "redis", "minio", "ollama", "web", "worker", ...(env.ORCHESTRATION_ENGINE === "n8n" ? ["n8n", "n8n-worker", "n8n-postgres"] : [])];
  for (const n of names) {
    const c = JSON.parse(docker("inspect", `mf2-${n}`))[0];
    assert.equal(c.HostConfig.RestartPolicy.Name, "unless-stopped", n);
    assert.equal(c.State.Health?.Status, "healthy", n);
  }
  for (const n of ["web", "worker"]) assert.equal(docker("inspect", `mf2-${n}`, "--format", "{{.HostConfig.Init}}"), "true", n);
  if (env.ORCHESTRATION_ENGINE === "n8n") { const vol = (n) => docker("inspect", n, "--format", "{{range .Mounts}}{{.Name}}{{end}}"); assert.notEqual(vol("mf2-n8n"), vol("mf2-n8n-worker"), "a shared crash journal"); }
});

test("a new password doesn't replace the second step (last: it locks this login)", async () => {
  const s = await A.post("/api/auth/mfa/setup");
  await A.post("/api/auth/mfa/confirm", { code: totp(s.secret) });
  const { link } = await admin.post(`/api/admin/customers/${org}/link`);
  const N = client();
  const r = await N.post("/api/auth/set-password", { token: new URLSearchParams(link.split("?")[1]).get("token"), password: "Passw0rd!z" });
  assert.equal(r.mfa, true);
  assert.equal((await N.no(401, "GET", "/api/orders")).code, "MFA_REQUIRED");
  let last;
  for (let i = 0; i < 14; i++) { const C = client(); await C.post("/api/auth/login", { email, password: "Passw0rd!z" }); last = (await C.raw("POST", "/api/auth/mfa", { code: "000000" })).status; if (last === 429) break; }
  assert.equal(last, 429, "a new login gives no new tries");
});
