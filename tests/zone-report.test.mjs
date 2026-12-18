import test from 'node:test';
import assert from 'node:assert/strict';
import { Simulation } from '../src/physics.mjs';
import { createTrial } from '../src/scene3d/trial.mjs';
import { bands, colors, routes } from '../src/scene3d/zones.mjs';

const short = { start: 1, end: 3, mu: 0.06 };

function trialFor(zones, scenario = 'custom') {
  const sim = new Simulation({ scenario, zones, handlePosition: -100, patchStart: 1, patchEnd: 3 });
  const trial = createTrial();
  return (time, distance, first = {}, handlePosition = -100) => {
    sim.time = time;
    sim.distance = distance;
    const snapshot = sim.snapshot();
    snapshot.config.handlePosition = handlePosition;
    Object.assign(snapshot.axles[0], first);
    return trial.accept({ snapshot, running: true, controller: { source: 'software', softwareMode: 'demo' } });
  };
}

test('route gradients use axle positions, are validated and colour by local limits', () => {
  for (const r of routes) assert.ok(bands(new Simulation({ zones: r.zones }).config).length);
  const sim = new Simulation({ scenario: 'custom', zones: routes[3].zones });
  sim.distance = 80;
  assert.ok(Math.abs(sim.peakMu(0) - 0.12) < 1e-9);
  assert.ok(sim.peakMu(1) > sim.peakMu(0));
  assert.deepEqual(bands(sim.config).map(b => b.color), [...colors].reverse());
  sim.configure({ zones: [...routes[3].zones, { start: 70, end: 90, mu: 0.03 }] });
  assert.equal(sim.peakMu(0), 0.03);
  assert.equal(bands(sim.config).find(b => b.start === 70).color, colors[0]);
  assert.throws(() => sim.configure({ zones: [{ ...short, endMu: 1.1 }] }), /终点 μ/);
});

test('per-zone slip episodes, partial lock interval and recovery against actual brake force', () => {
  const add = trialFor([short]);
  add(0, 0);
  add(.05, 1, { state: 'sliding', slip: .1 });
  add(.10, 2, { state: 'locked', slip: 1 });
  add(.15, 4, { brakeForceN: 17999, brakeTargetN: 20000 });
  const r = add(.20, 5, { brakeForceN: 18000 });
  const [a, b, c] = r.zones[0].axes;
  assert.equal(a.slides, 1);
  assert.equal(a.peak, 1);
  assert.ok(Math.abs(a.locked - .025) < 1e-9);
  assert.ok(Math.abs(a.recovery - .05) < 1e-9);
  assert.equal(b.status, '区内');
  assert.equal(c.peak, null);
  assert.deepEqual(r.events.filter(e => /进入污染区/.test(e.message)).map(e => e.axis), [1, 2]);
  assert.equal(r.events.filter(e => /离开污染区/.test(e.message)).length, 1);
});

test('overlapping preset and manual zones remain distinct, interrupted recovery is not zero', () => {
  const add = trialFor([{ start: 2, end: 4, mu: .05 }], 'patch');
  add(0, 0);
  add(.05, 2);
  const r = add(.10, 3, { brakeForceN: 20000 });
  assert.equal(r.zones[0].axes[0].status, '不可比');
  assert.equal(r.zones[1].axes[0].status, '区内');
  add(.15, 4);
  add(.20, 5, { brakeForceN: 20000 }, -50);
  assert.equal(r.zones[1].axes[0].recovery, null);
  assert.equal(r.zones[1].axes[0].status, '不可比');
});

test('no fabricated measurements across dropped frames or a missed short zone', () => {
  const add = trialFor([short]);
  add(0, 0);
  const r = add(.05, 4);
  assert.equal(r.zones[0].axes[0].status, '帧间通过');
  assert.equal(r.zones[0].axes[0].peak, null);
  add(.5, 7);
  assert.equal(r.zones[0].axes[1].status, '采样中断');
  assert.equal(r.zones[0].axes[1].recovery, null);
  assert.equal(add(0, 0).zones[0].axes[0].status, '未进入');
});
