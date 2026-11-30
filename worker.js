// Background worker: the queues and the timers. Run as many as needed; locks keep a timer from running twice.
const http = require("http");
const config = require("./src/config");
const { connectDB } = require("./src/db");
const { startJobs } = require("./src/jobs");
const queue = require("./src/platform/queue");
const health = require("./src/health");

connectDB()
  .then(async () => {
    require("./src/ai/registry").watch();
    await startJobs();
    http.createServer(async (req, res) => {
      const ok = await health.check();
      res.writeHead(ok.ok ? 200 : 503, { "Content-Type": "application/json" });
      res.end(JSON.stringify(ok));
    }).listen(config.PORT, () => console.log(`⚙️  Worker running (health on ${config.PORT})`));
    health.started();
  })
  .catch((e) => { console.error("❌ Worker could not start:", e.message); process.exit(1); });

process.on("unhandledRejection", (e) => console.error("unhandled:", e)); // logged; the worker goes on
for (const s of ["SIGTERM", "SIGINT"]) process.on(s, async () => { await queue.stop().catch(() => {}); process.exit(0); });
