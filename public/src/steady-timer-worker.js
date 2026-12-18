// Keeps short timers running, which makes short waits in other threads end on
// time in Chrome on Windows (`?steadytimer=0` turns it off).
//
// The core paces itself with Atomics.wait. In Chrome on Windows about a
// quarter of those short waits end more than 3 ms late, some by 15 ms, unless
// another thread always has a short timer pending. Four overlapping 8 ms
// chains leave no gap. The main thread's own timers did not have this effect.
const CHAINS = 4;
const INTERVAL_MS = 8;

for (let index = 0; index < CHAINS; index += 1) {
  const tick = () => setTimeout(tick, INTERVAL_MS);
  setTimeout(tick, index * (INTERVAL_MS / CHAINS));
}
