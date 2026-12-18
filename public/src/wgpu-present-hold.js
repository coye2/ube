// Optional frame hold for the hardware WebGPU path (`?presenthold=<ms>`).
//
// The core finishes frames unevenly and the replay worker shows each one the
// moment it is drawn. The hold delays early frames, never by more than the
// requested limit, towards a steady display schedule. It trades that much
// input latency for evenness, so it is off by default.

const NTSC_FRAME_MS = 1001 / 60;
const FRAME_PERIODS_MS = Object.freeze([NTSC_FRAME_MS, NTSC_FRAME_MS * 2]);
const RATE_WINDOW_FRAMES = 120;
// Below ~96% speed there is no slack to spend and holding adds to the
// unevenness, so frames go out at once.
const RATE_TOLERANCE = 0.04;
const RESYNC_MS = 25;
const EARLY_CORRECTION = 0.1;
const LATE_CORRECTION = 0.02;

export const WGPU_PRESENT_HOLD_MAX_MS = 12;

export function requestedWgpuPresentHoldMs(
  search = globalThis.location?.search ?? "",
  hardwareWebGpu = true
) {
  const value = Number(new URLSearchParams(search).get("presenthold"));
  if (!hardwareWebGpu || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(WGPU_PRESENT_HOLD_MAX_MS, value);
}

export function createWgpuPresentHold(maxHoldMs) {
  const arrivals = new Float64Array(RATE_WINDOW_FRAMES);
  let arrivalCount = 0;
  let clock = 0;
  let period = 0;
  let frameId = null;
  let dueAt = 0;
  const stats = { frames: 0, held: 0, heldTotalMs: 0 };

  const currentPeriod = (now) => {
    if (arrivalCount < RATE_WINDOW_FRAMES) return 0;
    const oldest = arrivals[arrivalCount % RATE_WINDOW_FRAMES];
    const average = (now - oldest) / RATE_WINDOW_FRAMES;
    return FRAME_PERIODS_MS.find(
      (candidate) => Math.abs(average / candidate - 1) <= RATE_TOLERANCE
    ) ?? 0;
  };

  const schedule = (now) => {
    const nextPeriod = currentPeriod(now);
    arrivals[arrivalCount % RATE_WINDOW_FRAMES] = now;
    arrivalCount += 1;
    if (nextPeriod === 0 || nextPeriod !== period) {
      period = nextPeriod;
      clock = now;
      return now;
    }
    clock += period;
    const error = now - clock;
    if (Math.abs(error) > RESYNC_MS) clock = now;
    else clock += error * (error < 0 ? EARLY_CORRECTION : LATE_CORRECTION);
    return Math.min(now + maxHoldMs, Math.max(now, clock + maxHoldMs / 2));
  };

  return {
    stats,
    // Milliseconds the frame starting at ring record `id` must still wait.
    remainingMs(id, now) {
      if (frameId !== id) {
        frameId = id;
        dueAt = schedule(now);
        stats.frames += 1;
        if (dueAt > now) {
          stats.held += 1;
          stats.heldTotalMs += dueAt - now;
        }
      }
      return Math.max(0, dueAt - now);
    },
    // Same, but null when `id` is not the frame that was held.
    remainingForWaiting(id, now) {
      return frameId === id ? Math.max(0, dueAt - now) : null;
    },
    // True while the frame at the head of the ring is waiting for its time.
    isWaiting(id, now) {
      return frameId === id && now < dueAt;
    },
    reset() {
      arrivalCount = 0;
      period = 0;
      frameId = null;
      dueAt = 0;
    },
  };
}
