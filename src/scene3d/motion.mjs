// Snapshots normally arrive every 50 ms. Limit extrapolation to two broadcasts.
export function createMotion() {
  let at = 0;
  let sample;
  let correction = 0;
  let running = false;
  const angles = [0, 0, 0, 0];
  const view = { distance: 0, speed: 0, angles: angles.slice() };

  function read(now) {
    if (!sample) return view;
    const elapsed = running ? Math.min(0.1, Math.max(0, (now - at) / 1000)) : 0;
    view.distance = sample.distance + elapsed * view.speed + correction * Math.max(0, 1 - elapsed / 0.05);
    for (let i = 0; i < angles.length; i++) {
      view.angles[i] = angles[i] - sample.axles[i].omega * elapsed;
    }
    return view;
  }

  function accept(next, advancing, now) {
    const dt = sample ? next.time - sample.time : 0;
    const error = read(now).distance - next.distance;
    // Blend small packet jitter, snap immediately on reset, resume or a missed burst.
    correction = running && advancing && dt > 0 && dt < 0.2 && now - at < 200 && Math.abs(error) < 0.5 ? error : 0;
    if (!sample || next.time === 0 || dt < 0) angles.fill(0);
    else if (dt > 0) {
      for (let i = 0; i < angles.length; i++) {
        angles[i] -= (sample.axles[i].omega + next.axles[i].omega) * dt / 2;
      }
    }
    sample = next;
    running = advancing;
    at = now;
    view.speed = next.speedKmh / 3.6;
    return read(now);
  }
  return { view, read, accept };
}
