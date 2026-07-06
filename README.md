# autoblow-live

Live video **motion analysis** that drives an **Autoblow AI Ultra** in real time.
Built for **live cam streams** (Stripchat-style): capture the browser tab, and it
follows the rhythm of the action and drives the device to match.

**Zero npm dependencies.** One small local Node process, no `npm install` needed.

> ⚠️ **Safety first.** This controls a physical device on a person. Start with a
> low speed cap, keep the on-screen **STOP** in reach, and the device's own pause
> button is always the final override. Only for use by and with consenting adults.

---

## Run it

```bash
cd autoblow-live
node server.mjs
# open http://localhost:3000
```

That's it — no install step. Requires **Node.js 18+** (for the built-in
`fetch`). Optionally copy `.env.example` to `.env` and set
`AUTOBLOW_DEVICE_TOKEN`.

## Does this "run locally"? What's the server for?

Yes — everything runs on your machine; nothing is uploaded anywhere. The only
remote thing is **Autoblow's own cloud API**, which the device itself requires
(the Ultra has no local/LAN control API — commands go via their cluster).

The tiny local Node process (`server.mjs`, ~1 file, no dependencies) does just
two things, both local:

1. **Serves the page** to your browser on `localhost`. Browsers only allow
   camera/screen capture from a secure context (`https` or `localhost`) — **not**
   from a double-clicked `file://` page — so the page has to be served, not
   opened directly.
2. **Relays** the browser's commands to Autoblow's cloud, which sidesteps
   browser **CORS** restrictions and keeps your device token off the page.

It binds `localhost` and talks to nothing but your browser and Autoblow.
(Could it be pure browser-only with no Node at all? Only if Autoblow's API sends
permissive CORS headers *and* you still serve the page over `localhost` some
other way — the Node process is simply the no-install way to guarantee both.)

## How it works

```
 browser tab ──▶ getDisplayMedia ──▶ motion analysis (auto axis) ──▶ target speed + range
 (Stripchat)      (you pick the tab)   grayscale downscale, dual-axis      │  (throttled ~8/s)
                                       centroid → autocorrelation          ▼
                                                                  local relay (server.mjs) ──▶ Autoblow cloud
                                                                  coalesces to a few writes/s     │
                                                                  (respects the 429 limit)        ▼
                                                                                              your Ultra
```

- **Motion analysis (`public/motion.js`)** runs entirely in your browser. Each
  frame is shrunk to a 64×48 grayscale buffer; the frame-to-frame difference
  gives a *motion-weighted centroid* on **both** axes. Whichever axis is more
  convincingly periodic drives the output (with hysteresis so it doesn't
  flip-flop). A rolling window (~2.5 s for cams) is autocorrelated — with
  parabolic peak interpolation — to recover the stroke frequency (→ strokes/min);
  its robust peak-to-peak gives the amplitude (→ stroke range).
- **Cut / overlay rejection.** Tip animations, emote spam and hard cuts show up
  as frame-difference outliers and are dropped so they don't inject phantom
  speed.
- **The relay (`server.mjs` + `autoblow.mjs`)** holds the device connection so
  your token never leaves your machine, and **coalesces** the fast stream of
  target updates into a few writes per second (the cloud API rate-limits, `429`).
- The physical **pause button** and disconnects are forwarded over SSE and
  immediately stop software control.

The real-time device call is `PUT autoblow/oscillate { speed, minY, maxY }`
(speed `0–100`).

## Requirements

- Node.js 18+.
- An Autoblow AI Ultra, powered on and online.
- Your **device token** — from the Autoblow app
  ([guide](https://autoblowme.com/autoblow-ultra/find-device-token)).
- **Chrome or Edge** (best `getDisplayMedia` tab-capture support).

## Using it with a live cam

1. **Device** panel → paste token → **Connect**.
2. Open the Stripchat stream in **another browser tab**.
3. **Video source** → **Tab / screen** → **Start source** → in the picker choose
   that **tab**. (If the capture shows black, the site is DRM-protected and the
   pixels can't be read — nothing downstream can fix that.)
4. Leave **Region of interest** on and **drag a box** over just the action —
   the single biggest quality win on cluttered cam pages.
5. Watch **Strokes / min**, the **Axis** indicator (↕ / ↔) and the waveform
   settle. Keep the **Live cam** profile.
6. Tune, then press **START control**. **STOP** halts the device instantly.

## Tuning panel

| Control | What it does |
| --- | --- |
| **Profile** (Live cam / Edited clip) | One-tap sensible defaults. |
| **Motion axis** (Auto / Vertical / Horizontal) | Auto tracks the more periodic axis; pin it if auto keeps guessing wrong. |
| **Idle below N spm** | Below this detected rate, output stays at the floor. |
| **Full speed at N spm** | Detected rate that maps to your max speed cap. |
| **Min speed / Max speed cap** | Output floor and hard ceiling — the cap is your main safety limit. |
| **Smoothing / ramp** | How quickly output chases the target (low = gentle). |
| **Window** | Analysis window. Shorter = snappier but noisier; longer = steadier. |
| **Reject tip/emote flashes & cuts** | Outlier-frame rejection (leave on for cams). |
| **Map amplitude → stroke range** | Longer visible strokes → longer device strokes. |
| **Invert** | Fast video → slow device (and vice-versa). |
| **Save as default** | Persists all of the above (and your ROI) to `localStorage`. |

Because the device's `speed` is an abstract `0–100`, the spm→speed mapping is
yours to calibrate — dial the two spm sliders to the performer's pace.

## Notes & limitations

- **It follows rhythm, not exact position, ~1 s behind** (analysis window +
  network + device). Great for cams; it will briefly lurch on a hard cut before
  re-locking.
- Best on a **single steady angle**. A tight **ROI** helps a lot.
- **DRM** is the one thing code can't beat: if tab capture is black, that site
  renders through a protected path. Stripchat live is normally fine.
- No recording — frames are analysed in memory and discarded. Respect each
  platform's terms and the performer.

## API used

`GET latency.autoblowapi.com/autoblow/connected` (header `x-device-token`) →
cluster URL; then `PUT autoblow/oscillate` (start/stop/set), `PUT autoblow/goto`,
`GET autoblow/state`, and the `/events/stream` SSE for hardware buttons. All
implemented dependency-free in `autoblow.mjs`.

Not affiliated with or endorsed by Autoblow.
