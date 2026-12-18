import test from 'node:test';
import assert from 'node:assert/strict';
import { createMotion } from '../src/scene3d/motion.mjs';

const snapshot = (time, distance = time * 10) => ({
  time, distance, speedKmh: 36, axles: [0, 10, 20, 30].map(omega => ({ omega })),
});

test('3D tracks authoritative distance after a long background gap and stops predicting on stale data', () => {
  const motion = createMotion();
  motion.accept(snapshot(1), true, 0);
  assert.equal(motion.read(5000).distance, 11);
  assert.equal(motion.accept(snapshot(6), true, 5000).distance, 60);
  assert.equal(motion.read(5050).distance, 60.5);
});

test('3D blends packet jitter for one broadcast and snaps on pause and reset', () => {
  const motion = createMotion();
  motion.accept(snapshot(1), true, 0);
  assert.equal(motion.accept(snapshot(1.05, 10.4), true, 50).distance, 10.5);
  assert.equal(motion.read(100).distance, 10.9);
  motion.accept(snapshot(1.1), false, 110);
  assert.equal(motion.read(900).distance, 11);
  assert.equal(motion.view.angles[0], 0);
  assert.ok(Math.abs(motion.view.angles[1] + 1) < 1e-9);
  motion.accept(snapshot(0), false, 910);
  assert.deepEqual(motion.view.angles, [0, 0, 0, 0]);
  assert.equal(motion.view.distance, 0);
});

test('locked axle stays fixed while the others rotate, including after resume', () => {
  const motion = createMotion();
  motion.accept(snapshot(2), false, 0);
  motion.accept(snapshot(2), true, 2000);
  const view = motion.read(2050);
  assert.equal(view.distance, 20.5);
  assert.deepEqual(view.angles, [0, -0.5, -1, -1.5]);
  const locked = snapshot(2.1);
  locked.axles[1].omega = 0;
  motion.accept(locked, true, 2100);
  const phase = view.angles[1];
  motion.read(2180);
  assert.equal(view.angles[1], phase);
  assert.ok(view.angles[2] < -3);
});
