import { MotionAnalyzer } from "./motion.js";

const $ = (id) => document.getElementById(id);
const clamp01 = (v) => Math.min(1, Math.max(0, v));
const PRESET_KEY = "stroke-sync.preset.v2";

// ----------------------------- elements -----------------------------
const video = $("video");
const overlay = $("overlay");
const octx = overlay.getContext("2d");
const wave = $("wave");
const wctx = wave.getContext("2d");

// ----------------------------- state -----------------------------
const analyzer = new MotionAnalyzer({ windowMs: 2500, axisMode: "auto", spikeReject: true });
let stream = null;
let sourceKind = "screen";
let connected = false;
let controlling = false;
let roi = null; // {x,y,w,h} normalized, or null
let roiEnabled = true;
let outSpeed = 0; // smoothed device speed
let lastPost = 0;
let lastCmd = { speed: -1, minY: -1, maxY: -1 };

const map = {
  minSpm: 30, maxSpm: 180, floor: 0, ceil: 70,
  ramp: 5, ampRange: true, ampGain: 100, invert: false,
};

const PROFILES = {
  cam: { minSpm: 30, maxSpm: 180, floor: 0, ceil: 70, ramp: 5, window: 25, ampGain: 100, spike: true, ampRange: true },
  clip: { minSpm: 30, maxSpm: 220, floor: 0, ceil: 80, ramp: 8, window: 30, ampGain: 100, spike: true, ampRange: true },
};

// ----------------------------- tiny API layer -----------------------------
async function api(path, body) {
  const res = await fetch(path, {
    method: body ? "POST" : "GET",
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || res.statusText);
  return json;
}

// ----------------------------- segmented controls -----------------------------
function segGroup(selector, onPick) {
  const btns = document.querySelectorAll(selector);
  btns.forEach((b) =>
    b.addEventListener("click", () => {
      btns.forEach((x) => x.classList.remove("is-active"));
      b.classList.add("is-active");
      onPick(b.dataset);
    })
  );
}
segGroup('.seg [data-src]', (d) => (sourceKind = d.src));
segGroup('[data-axis]', (d) => analyzer.configure({ axisMode: d.axis }));
segGroup('[data-profile]', (d) => applyProfile(d.profile));

// ----------------------------- video sources -----------------------------
$("startSource").addEventListener("click", startSource);
$("stopSource").addEventListener("click", stopSource);
$("fileInput").addEventListener("change", (e) => {
  const file = e.target.files?.[0];
  if (file) playFile(file);
});

async function startSource() {
  stopSource();
  try {
    if (sourceKind === "screen") {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 30 } },
        audio: false,
        preferCurrentTab: false,
      });
      video.srcObject = stream;
      stream.getVideoTracks()[0].addEventListener("ended", stopSource);
    } else if (sourceKind === "camera") {
      stream = await navigator.mediaDevices.getUserMedia({ video: { width: 1280, height: 720 }, audio: false });
      video.srcObject = stream;
    } else {
      $("fileInput").click();
      return;
    }
    await video.play();
    onSourceReady();
  } catch (err) {
    $("stageHint").textContent = "Could not open source: " + err.message;
    $("stageHint").style.display = "grid";
  }
}

function playFile(file) {
  stopSource();
  video.srcObject = null;
  video.src = URL.createObjectURL(file);
  video.loop = true;
  video.play().then(onSourceReady).catch((e) => ($("stageHint").textContent = e.message));
}

function onSourceReady() {
  analyzer.reset();
  $("stageHint").style.display = "none";
  $("startSource").disabled = true;
  $("stopSource").disabled = false;
}

function stopSource() {
  if (stream) {
    stream.getTracks().forEach((t) => t.stop());
    stream = null;
  }
  if (video.src) {
    URL.revokeObjectURL(video.src);
    video.removeAttribute("src");
    video.load();
  }
  video.srcObject = null;
  $("startSource").disabled = false;
  $("stopSource").disabled = true;
  $("stageHint").style.display = "grid";
}

// ----------------------------- ROI selection -----------------------------
$("roiEnable").addEventListener("change", (e) => {
  roiEnabled = e.target.checked;
  if (!roiEnabled) roi = null;
});
$("roiReset").addEventListener("click", () => (roi = null));

let dragStart = null;
overlay.addEventListener("pointerdown", (e) => {
  if (!roiEnabled) return;
  overlay.setPointerCapture(e.pointerId);
  dragStart = frameCoords(e);
});
overlay.addEventListener("pointermove", (e) => {
  if (!dragStart) return;
  roi = normRect(dragStart, frameCoords(e));
});
overlay.addEventListener("pointerup", () => (dragStart = null));

// Pointer → normalized coords inside the video content (handles letterboxing).
function frameCoords(e) {
  const rect = overlay.getBoundingClientRect();
  const c = contentRect(rect.width, rect.height);
  return {
    x: clamp01((e.clientX - rect.left - c.x) / c.w),
    y: clamp01((e.clientY - rect.top - c.y) / c.h),
  };
}
function contentRect(elW, elH) {
  const vw = video.videoWidth || 16, vh = video.videoHeight || 10;
  const scale = Math.min(elW / vw, elH / vh);
  const w = vw * scale, h = vh * scale;
  return { x: (elW - w) / 2, y: (elH - h) / 2, w, h };
}
function normRect(a, b) {
  const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
  const w = Math.abs(a.x - b.x), h = Math.abs(a.y - b.y);
  return w > 0.02 && h > 0.02 ? { x, y, w, h } : null;
}

// ----------------------------- device connect / control -----------------------------
$("connect").addEventListener("click", async () => {
  setDot("busy");
  $("statusLine").textContent = "Connecting…";
  try {
    const r = await api("/api/connect", { token: $("token").value.trim() });
    connected = true;
    setDot("on");
    const inf = r.deviceInfo || {};
    $("statusLine").textContent = `Connected · fw ${inf.firmwareVersion ?? "?"} · ${inf.deviceType ?? ""}`;
    $("start").disabled = false;
    $("stop").disabled = false;
    subscribeEvents();
  } catch (err) {
    connected = false;
    setDot("off");
    $("statusLine").textContent = "Connect failed: " + err.message;
  }
});

$("start").addEventListener("click", async () => {
  if (!connected) return;
  try {
    await api("/api/control/start", {});
    controlling = true;
    $("statusLine").textContent = "Controlling — motion is driving the device.";
  } catch (err) {
    $("statusLine").textContent = "Start failed: " + err.message;
  }
});

$("stop").addEventListener("click", stopControl);
async function stopControl() {
  controlling = false;
  outSpeed = 0;
  try { await api("/api/control/stop", {}); } catch {}
  $("statusLine").textContent = "Stopped.";
  paintGauge(0, 0, 100);
}

function subscribeEvents() {
  const es = new EventSource("/api/events");
  const halt = () => { controlling = false; outSpeed = 0; };
  es.addEventListener("pause-button-pressed", () => {
    halt();
    $("statusLine").textContent = "Paused by device button.";
  });
  es.addEventListener("device-disconnected", () => {
    halt(); connected = false; setDot("off");
    $("statusLine").textContent = "Device disconnected.";
  });
  es.onerror = () => setDot("busy");
}

// Safety: stop driving when the tab is hidden.
document.addEventListener("visibilitychange", () => {
  if (document.hidden && controlling) stopControl();
});

// ----------------------------- tuning controls -----------------------------
bindSlider("minSpm"); bindSlider("maxSpm"); bindSlider("floor", "floorV");
bindSlider("ceil", "ceilV"); bindSlider("ramp", "rampV"); bindSlider("ampGain", "ampGainV");
bindWindow();
$("spike").addEventListener("change", (e) => analyzer.configure({ spikeReject: e.target.checked }));
$("ampRange").addEventListener("change", (e) => {
  map.ampRange = e.target.checked;
  $("ampGainWrap").style.opacity = map.ampRange ? 1 : 0.4;
});
$("invert").addEventListener("change", (e) => (map.invert = e.target.checked));
$("savePreset").addEventListener("click", savePreset);

function bindSlider(id, valId = id + "V") {
  const el = $(id), out = $(valId);
  const apply = () => { map[id] = Number(el.value); if (out) out.textContent = el.value; };
  el.addEventListener("input", apply);
  apply();
}
function bindWindow() {
  const el = $("window"), out = $("windowV");
  const apply = () => {
    const secs = Number(el.value) / 10;
    out.textContent = secs.toFixed(1);
    analyzer.configure({ windowMs: secs * 1000 });
  };
  el.addEventListener("input", apply);
  apply();
}

function applyProfile(name) {
  const p = PROFILES[name];
  if (!p) return;
  setVal("minSpm", p.minSpm); setVal("maxSpm", p.maxSpm); setVal("floor", p.floor);
  setVal("ceil", p.ceil); setVal("ramp", p.ramp); setVal("ampGain", p.ampGain);
  setVal("window", p.window);
  setCheck("spike", p.spike); setCheck("ampRange", p.ampRange);
}
function setVal(id, v) {
  const el = $(id);
  el.value = v;
  el.dispatchEvent(new Event("input"));
}
function setCheck(id, v) {
  const el = $(id);
  el.checked = v;
  el.dispatchEvent(new Event("change"));
}

// ----------------------------- presets (localStorage) -----------------------------
function savePreset() {
  const preset = {
    map: { ...map },
    window: $("window").value,
    axisMode: document.querySelector("[data-axis].is-active")?.dataset.axis || "auto",
    spike: $("spike").checked,
    invert: $("invert").checked,
    roi,
  };
  localStorage.setItem(PRESET_KEY, JSON.stringify(preset));
  const btn = $("savePreset");
  btn.textContent = "Saved ✓";
  setTimeout(() => (btn.textContent = "Save as default"), 1400);
}
function loadPreset() {
  let p;
  try { p = JSON.parse(localStorage.getItem(PRESET_KEY)); } catch { return; }
  if (!p) return;
  const m = p.map || {};
  for (const k of ["minSpm", "maxSpm", "floor", "ceil", "ramp", "ampGain"]) {
    if (m[k] != null) setVal(k, m[k]);
  }
  if (p.window != null) setVal("window", p.window);
  if (p.spike != null) setCheck("spike", p.spike);
  if (m.ampRange != null) setCheck("ampRange", m.ampRange);
  if (p.invert != null) setCheck("invert", p.invert);
  if (p.axisMode) {
    document.querySelectorAll("[data-axis]").forEach((b) => b.classList.toggle("is-active", b.dataset.axis === p.axisMode));
    analyzer.configure({ axisMode: p.axisMode });
  }
  if (p.roi) { roi = p.roi; roiEnabled = true; $("roiEnable").checked = true; }
}

// ----------------------------- main loop -----------------------------
function loop(now) {
  requestAnimationFrame(loop);
  const playing = (stream || video.currentSrc) && !video.paused && video.readyState >= 2;
  if (!playing) return;

  analyzer.feed(video, roiEnabled ? roi : null, now);
  const res = analyzer.getResult();
  updateReadout(res);
  drawOverlay(res);
  drawWave(res);
  driveDevice(res, now);
}
requestAnimationFrame(loop);

function updateReadout(res) {
  $("statSpm").textContent = res.spm > 1 ? Math.round(res.spm) : "0";
  $("statAxis").textContent = res.spm > 1 ? (res.axis === "h" ? "↔" : "↕") : "—";
  $("statAmp").textContent = (res.amplitude * 100).toFixed(0) + "%";
  $("statConf").textContent = (res.confidence * 100).toFixed(0) + "%";
}

function drawOverlay(res) {
  const w = (overlay.width = overlay.clientWidth);
  const h = (overlay.height = overlay.clientHeight);
  octx.clearRect(0, 0, w, h);
  const c = contentRect(w, h);
  const box = roiEnabled && roi ? roi : { x: 0, y: 0, w: 1, h: 1 };
  const bx = c.x + box.x * c.w, by = c.y + box.y * c.h, bw = box.w * c.w, bh = box.h * c.h;

  if (roiEnabled) {
    octx.strokeStyle = "#5b8cff";
    octx.lineWidth = 2;
    octx.setLineDash([6, 4]);
    octx.strokeRect(bx, by, bw, bh);
    octx.setLineDash([]);
  }
  // Tracked position: a line perpendicular to the active motion axis.
  octx.strokeStyle = res.spm > 1 ? "#27c07a" : "#8b95a5";
  octx.lineWidth = 2;
  octx.beginPath();
  if (res.axis === "h") {
    const x = bx + clamp01(res.position) * bw;
    octx.moveTo(x, by); octx.lineTo(x, by + bh);
  } else {
    const y = by + clamp01(res.position) * bh;
    octx.moveTo(bx, y); octx.lineTo(bx + bw, y);
  }
  octx.stroke();
}

function drawWave(res) {
  const w = wave.width, h = wave.height;
  wctx.clearRect(0, 0, w, h);
  wctx.strokeStyle = "#2a303b";
  wctx.beginPath(); wctx.moveTo(0, h / 2); wctx.lineTo(w, h / 2); wctx.stroke();
  const sig = res.signal;
  if (!sig || !sig.length) return;
  let max = 1e-4;
  for (const v of sig) max = Math.max(max, Math.abs(v));
  wctx.strokeStyle = res.axis === "h" ? "#f6b73c" : "#5b8cff";
  wctx.lineWidth = 2;
  wctx.beginPath();
  for (let i = 0; i < sig.length; i++) {
    const x = (i / (sig.length - 1)) * w;
    const y = h / 2 - (sig[i] / max) * (h / 2 - 4);
    i ? wctx.lineTo(x, y) : wctx.moveTo(x, y);
  }
  wctx.stroke();
}

// Compute the device command from the current motion and (throttled) send it.
function driveDevice(res, now) {
  const cmd = computeCommand(res);
  paintGauge(cmd.speed, cmd.minY, cmd.maxY);
  if (!controlling) return;
  const changed = cmd.speed !== lastCmd.speed || cmd.minY !== lastCmd.minY || cmd.maxY !== lastCmd.maxY;
  if (changed && now - lastPost > 120) {
    lastPost = now;
    lastCmd = cmd;
    api("/api/target", cmd).catch(() => {});
  }
}

function computeCommand(res) {
  let target = 0;
  if (res.spm > 0) {
    let t = clamp01((res.spm - map.minSpm) / Math.max(1, map.maxSpm - map.minSpm));
    if (map.invert) t = 1 - t;
    target = map.floor + t * Math.max(0, map.ceil - map.floor);
  }
  const alpha = clamp01(map.ramp / 40);
  outSpeed += alpha * (target - outSpeed);
  const speed = Math.round(clamp01(outSpeed / 100) * 100);

  let minY = 0, maxY = 100;
  if (map.ampRange) {
    const spanFrac = clamp01(res.amplitude * (map.ampGain / 100) * 2.5);
    const half = Math.max(0.1, spanFrac) * 50;
    minY = Math.round(clamp01((50 - half) / 100) * 100);
    maxY = Math.round(clamp01((50 + half) / 100) * 100);
  }
  return { speed, minY, maxY };
}

function paintGauge(speed, minY, maxY) {
  $("gaugeFill").style.width = speed + "%";
  $("gaugeVal").textContent = speed;
  const sel = $("rangeSel");
  sel.style.left = minY + "%";
  sel.style.right = 100 - maxY + "%";
  $("rangeVal").textContent = `${minY}–${maxY}`;
}

function setDot(kind) {
  $("connDot").className = "dot dot--" + (kind === "on" ? "on" : kind === "busy" ? "busy" : "off");
}

// ----------------------------- boot -----------------------------
loadPreset();
api("/api/config").then((c) => {
  if (c.hasSavedToken) $("token").placeholder = "Using token from server (.env)";
}).catch(() => {});
