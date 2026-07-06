// autoblow-live — local control server (zero npm dependencies).
//
// The browser does all the video analysis; this process owns the Autoblow
// connection (token stays local, no CORS) and coalesces the stream of
// target-speed updates into a rate-limited trickle the cloud API tolerates
// (it returns 429 if spammed). Uses only Node built-ins + ./autoblow.mjs.

import http from "node:http";
import { readFile, readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, normalize, extname } from "node:path";
import { deviceInit } from "./autoblow.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLIC = join(__dirname, "public");

// --- minimal .env loader ---------------------------------------------------
(function loadDotEnv() {
  const path = join(__dirname, ".env");
  if (!existsSync(path)) return;
  for (const raw of readFileSync(path, "utf8").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    if (process.env[key] === undefined) process.env[key] = line.slice(eq + 1).trim();
  }
})();

const PORT = Number(process.env.PORT) || 3000;
const MAX_WRITES_PER_SEC = Math.max(1, Number(process.env.DEVICE_MAX_WRITES_PER_SEC) || 5);

// ---------------------------------------------------------------------------
// DeviceController: owns the connection and coalesces oscillate writes.
// ---------------------------------------------------------------------------
class DeviceController {
  constructor() {
    this.ultra = null;
    this.deviceInfo = null;
    this.controlling = false;
    this.pending = { speed: 0, minY: 0, maxY: 100 };
    this.lastSent = { speed: -1, minY: -1, maxY: -1 };
    this.lastError = null;
    this.flushTimer = null;
    this.sending = false;
    this.listeners = new Set();
  }

  get connected() {
    return !!this.ultra;
  }

  async connect(token) {
    this.ultra = await deviceInit(token);
    this.deviceInfo = this.ultra.deviceInfo;
    this.lastError = null;
    this.ultra.startEvents({
      onButton: (name) => {
        if (name === "pause-button-pressed") {
          this.controlling = false;
          this.setTarget({ speed: 0 });
        }
        this.broadcast(name, null);
      },
      onError: () => this.broadcast("device-stream-error", null),
    });
    this._startFlushLoop();
    const state = await this.ultra.getState();
    return { deviceInfo: this.deviceInfo, state };
  }

  setTarget({ speed, minY, maxY }) {
    if (speed != null) this.pending.speed = clampInt(speed, 0, 100);
    if (minY != null) this.pending.minY = clampInt(minY, 0, 100);
    if (maxY != null) this.pending.maxY = clampInt(maxY, 0, 100);
    if (this.pending.maxY <= this.pending.minY) this.pending.maxY = clampInt(this.pending.minY + 1, 1, 100);
  }

  async start() {
    if (!this.ultra) throw new Error("Device not connected.");
    this.controlling = true;
    try {
      await this.ultra.oscillateStart();
    } catch (err) {
      this.lastError = String(err?.message || err);
    }
  }

  async stop() {
    this.controlling = false;
    this.setTarget({ speed: 0 });
    this.lastSent = { speed: -1, minY: -1, maxY: -1 };
    if (!this.ultra) return;
    try {
      await this.ultra.oscillateStop();
    } catch (err) {
      this.lastError = String(err?.message || err);
    }
  }

  async goto(position, speed) {
    if (!this.ultra) throw new Error("Device not connected.");
    return this.ultra.goToPosition(clampInt(position, 0, 100), clampInt(speed, 0, 100));
  }

  getState() {
    return this.ultra ? this.ultra.getState() : Promise.resolve(null);
  }

  _startFlushLoop() {
    if (this.flushTimer) return;
    this.flushTimer = setInterval(() => this._flush(), Math.round(1000 / MAX_WRITES_PER_SEC));
  }

  async _flush() {
    if (!this.ultra || !this.controlling || this.sending) return;
    const p = this.pending;
    if (p.speed === this.lastSent.speed && p.minY === this.lastSent.minY && p.maxY === this.lastSent.maxY) return;
    this.sending = true;
    const snapshot = { ...p };
    try {
      await this.ultra.oscillateSet(snapshot.speed, snapshot.minY, snapshot.maxY);
      this.lastSent = snapshot;
      this.lastError = null;
    } catch (err) {
      this.lastError = String(err?.message || err);
      if (err?.code === "DeviceNotConnectedError" || err?.code === "DeviceTimeoutError") {
        this.controlling = false;
        this.broadcast("device-disconnected", { error: this.lastError });
      }
    } finally {
      this.sending = false;
    }
  }

  addListener(res) {
    this.listeners.add(res);
    res.on("close", () => this.listeners.delete(res));
  }

  broadcast(event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data ?? null)}\n\n`;
    for (const res of this.listeners) {
      try {
        res.write(payload);
      } catch {
        this.listeners.delete(res);
      }
    }
  }
}

function clampInt(v, lo, hi) {
  v = Math.round(Number(v));
  if (Number.isNaN(v)) return lo;
  return Math.min(hi, Math.max(lo, v));
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

function sendJson(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => {
      data += c;
      if (data.length > 1e6) req.destroy();
    });
    req.on("end", () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        resolve({});
      }
    });
    req.on("error", () => resolve({}));
  });
}

function serveStatic(res, pathname) {
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const filePath = normalize(join(PUBLIC, rel));
  if (!filePath.startsWith(PUBLIC)) {
    res.writeHead(403).end("Forbidden");
    return;
  }
  readFile(filePath, (err, buf) => {
    if (err) {
      res.writeHead(404, { "Content-Type": "text/plain" }).end("Not found");
      return;
    }
    res.writeHead(200, { "Content-Type": MIME[extname(filePath)] || "application/octet-stream" });
    res.end(buf);
  });
}

// ---------------------------------------------------------------------------
const controller = new DeviceController();

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const { pathname } = url;
  const method = req.method;

  if (!pathname.startsWith("/api/")) return serveStatic(res, pathname);

  try {
    if (method === "GET" && pathname === "/api/config") {
      return sendJson(res, 200, { hasSavedToken: !!process.env.AUTOBLOW_DEVICE_TOKEN, maxWritesPerSec: MAX_WRITES_PER_SEC });
    }
    if (method === "GET" && pathname === "/api/status") {
      return sendJson(res, 200, {
        connected: controller.connected,
        controlling: controller.controlling,
        deviceInfo: controller.deviceInfo,
        pending: controller.pending,
        lastSent: controller.lastSent,
        lastError: controller.lastError,
      });
    }
    if (method === "POST" && pathname === "/api/connect") {
      const body = await readBody(req);
      const token = (body?.token || process.env.AUTOBLOW_DEVICE_TOKEN || "").trim();
      if (!token) return sendJson(res, 400, { error: "A device token is required." });
      try {
        const info = await controller.connect(token);
        return sendJson(res, 200, { ok: true, ...info });
      } catch (err) {
        return sendJson(res, err?.status || 502, { error: String(err?.message || err) });
      }
    }
    if (method === "POST" && pathname === "/api/control/start") {
      await controller.start();
      return sendJson(res, 200, { ok: true });
    }
    if (method === "POST" && pathname === "/api/control/stop") {
      await controller.stop();
      return sendJson(res, 200, { ok: true });
    }
    if (method === "POST" && pathname === "/api/target") {
      const body = await readBody(req);
      controller.setTarget(body || {});
      return sendJson(res, 200, { ok: true, pending: controller.pending, controlling: controller.controlling });
    }
    if (method === "POST" && pathname === "/api/goto") {
      const body = await readBody(req);
      const result = await controller.goto(body?.position, body?.speed);
      return sendJson(res, 200, { ok: true, result });
    }
    if (method === "GET" && pathname === "/api/state") {
      return sendJson(res, 200, { ok: true, state: await controller.getState() });
    }
    if (method === "GET" && pathname === "/api/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
      res.write(": connected\n\n");
      return controller.addListener(res);
    }
    return sendJson(res, 404, { error: "Not found" });
  } catch (err) {
    return sendJson(res, err?.status || 400, { error: String(err?.message || err) });
  }
});

server.listen(PORT, () => {
  console.log(`\n  autoblow-live running →  http://localhost:${PORT}\n`);
  if (process.env.AUTOBLOW_DEVICE_TOKEN) console.log("  Using device token from environment.");
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, async () => {
    try {
      await controller.stop();
    } catch {}
    process.exit(0);
  });
}
