// autoblow.mjs — a tiny, dependency-free client for the Autoblow AI Ultra.
//
// Reimplements just what this app needs from the official @xsense/autoblow-sdk
// using Node's global fetch, so the project has zero npm dependencies (nothing
// for `npm install` to resolve, and nothing to break). Endpoints and the
// x-device-token auth match the official SDK v2.

const CONNECT_URL = "https://latency.autoblowapi.com/autoblow/connected";

class ApiError extends Error {
  constructor(message, status, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function clusterBase(cluster) {
  let url = cluster.includes("http") ? cluster : `https://${cluster}`;
  return url.endsWith("/") ? url.slice(0, -1) : url;
}

// Connect to a device by token. Returns an Ultra client (throws otherwise).
export async function deviceInit(deviceToken) {
  if (!deviceToken || deviceToken.length < 5) throw new ApiError("Device token is invalid", 400);

  const conn = await fetch(CONNECT_URL, { headers: { "x-device-token": deviceToken } });
  if (conn.status === 429) throw new ApiError("Too many requests. Please wait and try again.", 429, "RateLimitError");
  const connection = await conn.json().catch(() => ({}));
  if (!connection.connected || !connection.cluster) {
    throw new ApiError("Device not connected", 502, "DeviceNotConnectedError");
  }

  const base = clusterBase(connection.cluster);
  const infoRes = await fetch(`${base}/autoblow/info`, { headers: { "x-device-token": deviceToken } });
  if (infoRes.status === 429) throw new ApiError("Too many requests. Please wait and try again.", 429, "RateLimitError");
  const deviceInfo = await infoRes.json();

  if (deviceInfo.deviceType !== "autoblow-ultra") {
    throw new ApiError(`Connected device is "${deviceInfo.deviceType}", not an Autoblow Ultra.`, 400);
  }
  return new Ultra(deviceToken, base, deviceInfo);
}

export class Ultra {
  constructor(deviceToken, base, deviceInfo) {
    this.deviceToken = deviceToken;
    this.base = base;
    this.deviceInfo = deviceInfo;
    this._eventAbort = null;
  }

  async request(path, { method = "GET", body } = {}) {
    const headers = { "x-device-token": this.deviceToken };
    if (body) headers["Content-Type"] = "application/json";
    const res = await fetch(`${this.base}/${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.ok) return res.json().catch(() => ({}));

    if (res.status === 502) throw new ApiError("Device not connected", 502, "DeviceNotConnectedError");
    if (res.status === 504) throw new ApiError("Device timeout", 504, "DeviceTimeoutError");
    if (res.status === 429) throw new ApiError("Rate limited", 429, "RateLimitError");
    const json = await res.json().catch(() => null);
    const msg = json?.error?.message || json?.error?.code || json?.error || `HTTP ${res.status}`;
    throw new ApiError(String(msg), res.status);
  }

  getState() {
    return this.request("autoblow/state");
  }
  oscillateStart() {
    return this.request("autoblow/oscillate/start", { method: "PUT" });
  }
  oscillateStop() {
    return this.request("autoblow/oscillate/stop", { method: "PUT" });
  }
  oscillateSet(speed, minY, maxY) {
    return this.request("autoblow/oscillate", { method: "PUT", body: { speed, minY, maxY } });
  }
  goToPosition(position, speed) {
    return this.request("autoblow/goto", { method: "PUT", body: { position, speed } });
  }

  // Subscribe to the device event stream (hardware buttons). Parses SSE over
  // fetch (Node has no global EventSource) and auto-reconnects until stopped.
  startEvents({ onButton, onError } = {}) {
    this.stopEvents();
    const url = `${this.base}/events/stream?deviceToken=${encodeURIComponent(this.deviceToken)}`;
    const controller = new AbortController();
    this._eventAbort = controller;

    const run = async () => {
      while (!controller.signal.aborted) {
        try {
          const res = await fetch(url, { signal: controller.signal, headers: { Accept: "text/event-stream" } });
          if (!res.ok || !res.body) throw new Error(`SSE ${res.status}`);
          const reader = res.body.getReader();
          const decoder = new TextDecoder();
          let buf = "";
          let event = "message";
          while (!controller.signal.aborted) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            let nl;
            while ((nl = buf.indexOf("\n")) >= 0) {
              const line = buf.slice(0, nl).replace(/\r$/, "");
              buf = buf.slice(nl + 1);
              if (line === "") { event = "message"; continue; }
              if (line.startsWith("event:")) event = line.slice(6).trim();
              else if (line.startsWith("data:")) onButton?.(event);
            }
          }
        } catch (err) {
          if (controller.signal.aborted) return;
          onError?.(err);
        }
        // brief backoff before reconnecting
        await new Promise((r) => setTimeout(r, 2000));
      }
    };
    run();
  }

  stopEvents() {
    if (this._eventAbort) {
      this._eventAbort.abort();
      this._eventAbort = null;
    }
  }
}
