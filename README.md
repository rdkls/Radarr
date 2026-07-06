# stroke-sync

Live video **motion analysis** that drives an **Autoblow AI Ultra** in real time.
Built for **live cam streams** (Stripchat-style): capture the browser tab, and it
follows the rhythm of the action and drives the device to match.

> ⚠️ **Safety first.** This controls a physical device on a person. Start with a
> low speed cap, keep the on-screen **STOP** in reach, and the device's own pause
> button is always the final override. Only for use by and with consenting adults.

---

## How it works

```
 browser tab ──▶ getDisplayMedia ──▶ motion analysis (auto axis) ──▶ target speed + range
 (Stripchat)      (you pick the tab)   grayscale downscale, dual-axis      │  (throttled ~8/s)
                                       centroid → autocorrelation          ▼
                                                                     local server ──▶ Autoblow cloud API
                                                                     (@xsense/autoblow-sdk,   │
                                                                      coalesces to a          ▼
                                                                      rate-limited trickle)  your Ultra
```

- **Motion analysis (`public/motion.js`)** runs entirely in your browser. Each
  frame is shrunk to a 64×48 grayscale buffer; the frame-to-frame difference
  gives a *motion-weighted centroid* on **both** axes. Whichever axis is more
  convincingly periodic drives the output (with hysteresis so it doesn't
  flip-flop). A rolling window (~2.5 s for cams) is autocorrelated to recover
  the stroke frequency (→ strokes/min); its robust peak-to-peak gives the
  amplitude (→ stroke range).
- **Cut / overlay rejection.** Tip animations, emote spam and hard cuts show up
  as frame-difference outliers and are dropped so they don't inject phantom
  speed.
- **The control server (`server.mjs`)** holds the device connection so your
  token never leaves your machine (and there are no browser CORS issues). It
  **coalesces** the fast stream of target updates into a few writes per second,
  because the cloud API rate-limits (`429`).
- The physical **pause button** and disconnects are forwarded over SSE and
  immediately stop software control.

The real-time device call is `PUT autoblow/oscillate { speed, minY, maxY }`
(speed `0–100`), via `Ultra.oscillateSet()` in the SDK.

## Requirements

- Node.js 18+ (uses global `fetch`).
- An Autoblow AI Ultra, powered on and online.
- Your **device token** — from the Autoblow app
  ([guide](https://autoblowme.com/autoblow-ultra/find-device-token)).
- **Chrome or Edge** (best `getDisplayMedia` tab-capture support).

## Run it

```bash
cd stroke-sync
npm install
npm start
# open http://localhost:3000
```

Optionally copy `.env.example` to `.env` and set `AUTOBLOW_DEVICE_TOKEN`.

### Using it with a live cam

1. **Device** panel → paste token → **Connect**.
2. Open the Stripchat stream in **another browser tab**.
3. **Video source** → **Tab / screen** → **Start source** → in the picker choose
   that **tab**. (If the capture shows black, the site is DRM-protected and the
   pixels can't be read — nothing downstream can fix that.)
4. Leave **Region of interest** on and **drag a box** over just the action —
   this is the single biggest quality win on cluttered cam pages (crops out
   chat, tip menus, borders).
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
- Best on a **single steady angle**. Rapid multi-angle editing, heavy zooms or
  full-scene motion degrade the estimate — a tight **ROI** helps a lot.
- **DRM** is the one thing code can't beat: if tab capture is black, that site
  renders through a protected path. Stripchat live is normally fine; some sites
  are not.
- Respect each platform's terms of service and the performer. This does no
  recording — frames are analysed in memory and discarded.

## API reference used

From `@xsense/autoblow-sdk` (v2): `deviceInit(token)` →
`GET latency.autoblowapi.com/autoblow/connected` (header `x-device-token`) →
cluster URL; then `Ultra.oscillateStart()` /
`oscillateSet(speed,minY,maxY)` (`PUT autoblow/oscillate`) / `oscillateStop()`,
plus `goToPosition()` and the `/events/stream` SSE button events.

Not affiliated with or endorsed by Autoblow.
