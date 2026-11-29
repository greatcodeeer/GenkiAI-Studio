/** Keep a fixed cadence without discarding the remainder of each display tick.
 * Resetting the deadline to `now` turns 24 fps into 20 on a 60 Hz display, and
 * a little timing jitter can cut a 60 fps animation down to 30. */
export function createFramePacer(fps?: number): (seconds: number) => boolean {
  const interval = fps && fps > 0 ? 1 / fps : 0;
  let next = 0;
  return (seconds) => {
    if (!interval) return true;
    if (seconds + 0.0005 < next) return false;
    next += Math.max(1, Math.floor((seconds - next + 0.0005) / interval) + 1) * interval;
    return true;
  };
}
