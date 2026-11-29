// A/B tests (SRS 7.11). Significance is calculated here; no winner without enough data (FR-MKT-EXP-03).
const { Experiment, Ad } = require("../models");
const { fail } = require("../lib/errors");
const metrics = require("./metrics2");
const { emit } = require("../platform/events");
const { runSystem, runTenant } = require("../lib/tenant");
const { notify } = require("../lib/notify");

// metric -> [successes, trials]: all are proportions, so a two-proportion z-test fits
const METRIC = { ctr: ["clicks", "impressions"], lead_rate: ["leads", "clicks"], purchase_rate: ["purchases", "clicks"], landing_rate: ["landingViews", "linkClicks"] };

const normalCdf = (z) => { const t = 1 / (1 + 0.2316419 * Math.abs(z)); const d = 0.3989422804 * Math.exp((-z * z) / 2); const p = d * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429)))); return z > 0 ? 1 - p : p; };
function zTest(a, b) {
  if (!a.n || !b.n) return { z: 0, p: 1 };
  const p1 = a.x / a.n, p2 = b.x / b.n, pool = (a.x + b.x) / (a.n + b.n), se = Math.sqrt(pool * (1 - pool) * (1 / a.n + 1 / b.n));
  if (!se) return { z: 0, p: 1, p1, p2 };
  const z = (p1 - p2) / se;
  return { z: Math.round(z * 1000) / 1000, p: Math.round(2 * (1 - normalCdf(Math.abs(z))) * 10000) / 10000, p1, p2, lift: p2 ? Math.round(((p1 - p2) / p2) * 1000) / 10 : null };
}

async function measure(org, e) {
  const from = e.startAt || e.createdAt, to = e.endAt && e.endAt < new Date() ? e.endAt : new Date();
  const [sx, sn] = METRIC[e.metric] || METRIC.ctr;
  const out = [];
  for (const v of e.variants) {
    let m = { [sx]: Number(v.x) || 0, [sn]: Number(v.n) || 0, spend: Number(v.spend) || 0 };
    if (v.adId) {
      const ad = await Ad.findOne({ organizationId: org, _id: v.adId }).lean();
      const rows = ad?.metaId ? (await metrics.paid(org, { from, to, groupBy: "adId" })).filter((r) => r.key === ad.metaId) : [];
      m = rows[0] || { [sx]: 0, [sn]: 0, spend: 0 };
    }
    out.push({ ...v, x: m[sx] || 0, n: m[sn] || 0, spend: m.spend || 0, rate: metrics.ratio((m[sx] || 0) * 100, m[sn]) });
  }
  return out;
}

async function evaluate(org, id) {
  const e = await Experiment.findOne({ _id: id, organizationId: org });
  if (!e) throw fail(404, "Experiment not found");
  if ((e.variants || []).length < 2) throw fail(400, "Add at least two variants");
  const v = await measure(org, e);
  const sorted = [...v].sort((a, b) => (b.rate || 0) - (a.rate || 0));
  const [best, second] = sorted;
  const test = zTest({ x: best.x, n: best.n }, { x: second.x, n: second.n });
  const alpha = 0.05 / Math.max(1, v.length - 1); // more variants = stricter (Bonferroni)
  const enough = v.every((x) => x.n >= (e.minSample || 1000)) && best.x + second.x >= 20;
  const daysRun = e.startAt ? (Date.now() - e.startAt) / 86400e3 : 0;
  const limitations = [];
  if (!e.native) limitations.push("Internal comparison: people may have seen more than one variant");
  if (!enough) limitations.push(`Sample too small: every variant needs ${e.minSample} and at least 20 results`);
  if (daysRun < 3) limitations.push("Less than 3 days: weekdays are not covered");
  const others = await Experiment.countDocuments({ organizationId: org, status: "running", _id: { $ne: e._id }, "variants.adId": { $in: v.map((x) => x.adId).filter(Boolean) } });
  if (others) limitations.push("Overlaps another running test with the same ads");
  const winner = enough && daysRun >= 3 && !others && test.p < alpha ? best.label : null;
  e.result = { variants: v, test: { ...test, alpha, method: "two-proportion z-test, two-sided, Bonferroni for more than two variants" }, winner, conclusion: winner ? `"${winner}" is better (p = ${test.p})` : "No winner: the difference is not reliable yet", at: new Date() };
  e.limitations = limitations;
  if (e.endAt && e.endAt < new Date() && e.status === "running") e.status = "finished";
  e.markModified("result");
  await e.save();
  return e.toObject();
}

async function start(org, id) {
  const e = await Experiment.findOne({ _id: id, organizationId: org });
  if (!e) throw fail(404, "Experiment not found");
  if (!String(e.hypothesis).trim()) throw fail(400, "Write the hypothesis first");
  if ((e.variants || []).length < 2) throw fail(400, "Add at least two variants");
  Object.assign(e, { status: "running", startAt: e.startAt || new Date() });
  await e.save();
  return e.toObject();
}

async function checkDue() {
  for (const e of await runSystem(() => Experiment.find({ status: "running" }).lean())) await runTenant(e.organizationId, async () => {
    const r = await evaluate(e.organizationId, e._id);
    if (r.status === "finished" || r.result?.winner) { await emit(e.organizationId, "experiment.ready", { experimentId: e._id, name: e.name, winner: r.result.winner }, { id: `exp:${e._id}:${r.result.winner || "end"}` }); await notify(e.organizationId, `A/B test: ${e.name}`, r.result.conclusion, "experiments"); }
  }).catch((err) => console.warn("experiment:", err.message));
}

module.exports = { METRIC, zTest, normalCdf, measure, evaluate, start, checkDue };
