// stroke-sync — local control server.
//
// The browser does all the video analysis; this process owns the Autoblow
// connection (so the device token never leaves your machine and there are no
// CORS issues) and coalesces the stream of target-speed updates into a
// rate-limited trickle the cloud API tolerates (it returns 429 if spammed).

import http from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import express from "express";
import { deviceInit } from "@xsense/autoblow-sdk";

const __dirname = dirname(fileURLToPath(import.meta.url));

// --- minimal .env loader (no dependency) -----------------------------------
function loadDotEnv() {
  const path = join(__dirname, ".env");
  if (!existsSync(path)) return;
  for (const raw of readFileSync(path, "utf8").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    if (process.env[key] === undefined) process.env[key] = val;
  }
}
loadDotEnv();

const PORT = Number(process.env.PORT) || 3000;
const MAX_WRITES_PER_SEC = Math.max(1, Number(process.env.DEVICE_MAX_WRITES_PER_SEC) || 5);

// ---------------------------------------------------------------------------
// DeviceController: owns the SDK connection and coalesces oscillate writes.
// ---------------------------------------------------------------------------
class DeviceController {
  constructor() {
    this.ultra = null;
    this.deviceInfo = null;
    this.controlling = false; // true once the user hits START
    this.pending = { speed: 0, minY: 0, maxY: 100 };
    this.lastSent = { speed: -1, minY: -1, maxY: -1 };
    this.lastError = null;
    this.flushTimer = null;
    this.sending = false;
    this.listeners = new Set(); // SSE clients
  }

  get connected() {
    return !!this.ultra;
  }

  async connect(token) {
    const result = await deviceInit(token);
    if (result.deviceType !== "autoblow-ultra" || !result.ultra) {
      throw new Error(`Connected device is "${result.deviceType}", not an Autoblow Ultra.`);
    }
    this.ultra = result.ultra;
    this.deviceInfo = result.deviceInfo;
    this.lastError = null;
    this._wireDeviceEvents();
    this._startFlushLoop();
    const state = await this.ultra.getState();
    return { deviceInfo: this.deviceInfo, state };
  }

  _wireDeviceEvents() {
    const ev = this.ultra.deviceEvents;
    if (!ev) return;
    const forward = (name) => (e) => this.broadcast(name, safeJson(e?.data));
    ev.addEventListener("speed-up-button-pressed", forward("speed-up-button-pressed"));
    ev.addEventListener("speed-down-button-pressed", forward("speed-down-button-pressed"));
    ev.addEventListener("mode-button-pressed", forward("mode-button-pressed"));
    // The physical pause button is a hardware kill-switch: reflect it in software.
    ev.addEventListener("pause-button-pressed", () => {
      this.controlling = false;
      this.setTarget({ speed: 0 });
      this.broadcast("pause-button-pressed", null);
    });
    ev.onerror = () => this.broadcast("device-stream-error", null);
  }

  // Set the desired oscillation target. Clamped + rounded; actually written to
  // the device by the flush loop at a bounded rate.
  setTarget({ speed, minY, maxY }) {
    if (speed != null) this.pending.speed = clampInt(speed, 0, 100);
    if (minY != null) this.pending.minY = clampInt(minY, 0, 100);
    if (maxY != null) this.pending.maxY = clampInt(maxY, 0, 100);
    if (this.pending.maxY <= this.pending.minY) {
      this.pending.maxY = clampInt(this.pending.minY + 1, 1, 100);
    }
  }

  async start() {
    if (!this.ultra) throw new Error("Device not connected.");
    this.controlling = true;
    try {
      await this.ultra.oscillateStart();
    } catch (err) {
      // If it's already oscillating the device may reject start; that's fine.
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

  async getState() {
    if (!this.ultra) return null;
    return this.ultra.getState();
  }

  _startFlushLoop() {
    if (this.flushTimer) return;
    const interval = Math.round(1000 / MAX_WRITES_PER_SEC);
    this.flushTimer = setInterval(() => this._flush(), interval);
  }

  async _flush() {
    if (!this.ultra || !this.controlling || this.sending) return;
    const p = this.pending;
    if (p.speed === this.lastSent.speed && p.minY === this.lastSent.minY && p.maxY === this.lastSent.maxY) {
      return; // nothing changed since last write
    }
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
      // On rate-limit (429) we simply skip this tick and retry next interval.
    } finally {
      this.sending = false;
    }
  }

  // --- SSE fan-out ---------------------------------------------------------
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

function safeJson(str) {
  try {
    return JSON.parse(str);
  } catch {
    return str ?? null;
  }
}

// ---------------------------------------------------------------------------
// HTTP API
// ---------------------------------------------------------------------------
const controller = new DeviceController();
const app = express();
app.use(express.json());
app.use(express.static(join(__dirname, "public")));

app.get("/api/config", (_req, res) => {
  res.json({
    hasSavedToken: !!process.env.AUTOBLOW_DEVICE_TOKEN,
    maxWritesPerSec: MAX_WRITES_PER_SEC,
  });
});

app.get("/api/status", (_req, res) => {
  res.json({
    connected: controller.connected,
    controlling: controller.controlling,
    deviceInfo: controller.deviceInfo,
    pending: controller.pending,
    lastSent: controller.lastSent,
    lastError: controller.lastError,
  });
});

app.post("/api/connect", async (req, res) => {
  const token = (req.body?.token || process.env.AUTOBLOW_DEVICE_TOKEN || "").trim();
  if (!token) return res.status(400).json({ error: "A device token is required." });
  try {
    const info = await controller.connect(token);
    res.json({ ok: true, ...info });
  } catch (err) {
    res.status(502).json({ error: String(err?.message || err) });
  }
});

app.post("/api/control/start", async (_req, res) => {
  try {
    await controller.start();
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: String(err?.message || err) });
  }
});

app.post("/api/control/stop", async (_req, res) => {
  try {
    await controller.stop();
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: String(err?.message || err) });
  }
});

// The hot path: the browser posts target speed + stroke range many times a
// second. We just record it; the flush loop rate-limits actual device writes.
app.post("/api/target", (req, res) => {
  const { speed, minY, maxY } = req.body || {};
  controller.setTarget({ speed, minY, maxY });
  res.json({ ok: true, pending: controller.pending, controlling: controller.controlling });
});

app.post("/api/goto", async (req, res) => {
  const { position, speed } = req.body || {};
  try {
    const result = await controller.goto(position, speed);
    res.json({ ok: true, result });
  } catch (err) {
    res.status(400).json({ error: String(err?.message || err) });
  }
});

app.get("/api/state", async (_req, res) => {
  try {
    res.json({ ok: true, state: await controller.getState() });
  } catch (err) {
    res.status(400).json({ error: String(err?.message || err) });
  }
});

app.get("/api/events", (req, res) => {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  res.write(": connected\n\n");
  controller.addListener(res);
});

const server = http.createServer(app);
server.listen(PORT, () => {
  console.log(`\n  stroke-sync running →  http://localhost:${PORT}\n`);
  if (process.env.AUTOBLOW_DEVICE_TOKEN) console.log("  Using device token from environment.");
});

// Belt-and-suspenders: try to stop the device if we're killed.
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, async () => {
    try {
      await controller.stop();
    } catch {}
    process.exit(0);
  });
}
