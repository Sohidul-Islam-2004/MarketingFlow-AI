// Docker health check: the web server's /api/ready, or the worker's health page
const http = require("http");
const req = http.get({ host: "127.0.0.1", port: process.env.PORT || 3000, path: "/api/ready", timeout: 4000 }, (r) => process.exit(r.statusCode === 200 ? 0 : 1));
req.on("error", () => process.exit(1));
req.on("timeout", () => process.exit(1));
