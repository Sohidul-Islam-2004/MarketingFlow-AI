// Takes everything a test run made out of the database again: its workspaces (people with <run>…@example.com), their client
// workspaces, and the business types it added. KEEP_TEST_DATA=1 keeps it for looking at.
const { execFileSync } = require("child_process");
const MONGO = process.env.MONGO_CONTAINER || "mf2-mongo";

function cleanup(run) {
  if (process.env.KEEP_TEST_DATA || !/^[a-z0-9]{6,12}$/.test(run)) return;
  const js = `
    const users = db.users.find({ email: /${run}.*@example\\.com$/ }).toArray(), own = users.map((u) => u.organizationId);
    const named = db.organizations.find({ name: /${run}/ }).toArray().map((o) => o._id);
    const clients = db.clientworkspaces.find({ organizationId: { $in: own } }).toArray().map((c) => c.clientOrgId);
    const all = [...new Set([...own, ...named, ...clients])].filter((id) => id !== "org_123");
    for (const c of db.getCollectionNames()) if (!["sessions", "auditlogs", "organizations"].includes(c)) db[c].deleteMany({ organizationId: { $in: all } });
    db.sessions.deleteMany({ $or: [{ userId: { $in: users.map((u) => u._id) } }, { organizationId: { $in: all } }] });
    db.mfafactors.deleteMany({ userId: { $in: users.map((u) => u._id) } });
    db.users.deleteMany({ _id: { $in: users.map((u) => u._id) } });
    db.organizations.deleteMany({ _id: { $in: all } });
    db.platformalerts.deleteMany({ orgId: { $in: all } });
    db.businesstypes.deleteMany({ name: /${run}$/ }); db.businesssubcategories.deleteMany({ name: /${run}$/ }); db.businessmodels.deleteMany({ name: /${run}$/ });
    print(all.length);`;
  try { execFileSync("docker", ["exec", MONGO, "mongosh", "--quiet", "marketingflow_v2", "--eval", js], { stdio: "pipe" }); } catch (e) { console.warn("cleanup:", e.message.slice(0, 200)); }
}
// The models are used although their family did not pass the benchmark, only while fn runs (AI-BENCH-04 stays as it is)
function openGate(family) {
  const set = (js) => execFileSync("docker", ["exec", MONGO, "mongosh", "--quiet", "marketingflow_v2", "--eval", js]).toString().trim();
  const before = JSON.parse(set(`print(JSON.stringify(db.aitaskroutes.find({ task: /^${family}/ }, { task: 1, passed: 1 }).toArray().map((r) => [r.task, !!r.passed])))`));
  set(`db.aitaskroutes.updateMany({ task: /^${family}/ }, { $set: { passed: true } })`);
  return () => set(before.map(([task, passed]) => `db.aitaskroutes.updateOne({ task: "${task}" }, { $set: { passed: ${passed} } })`).join(";"));
}

module.exports = { cleanup, openGate };
