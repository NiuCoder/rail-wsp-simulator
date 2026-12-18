import test from 'node:test';
import assert from 'node:assert/strict';
import { Simulation } from '../src/physics.mjs';

const BRAKE = [20000, 20000, 20000, 20000];

test('painted zones lower adhesion by track position and respect axle offsets', () => {
  const sim = new Simulation({ scenario: 'custom', zones: [{ start: 60, end: 130, mu: 0.06 }] });
  assert.deepEqual([0, 1, 2, 3].map(i => sim.peakMu(i)), [0.24, 0.24, 0.24, 0.24]);
  sim.distance = 70;
  assert.equal(sim.peakMu(0), 0.06);
  assert.equal(sim.peakMu(1), 0.06);
  assert.equal(sim.peakMu(2), 0.24);
  assert.equal(sim.peakMu(3), 0.24);
  sim.distance = 150;
  assert.deepEqual([0, 1, 2, 3].map(i => sim.peakMu(i)), [0.24, 0.24, 0.24, 0.24]);
});

test('per-axle ceilings combine with presets and null means unlimited', () => {
  const sim = new Simulation({ scenario: 'all', lowMu: 0.12, axleMu: [0.05, null, null, null] });
  sim.time = 5;
  assert.equal(sim.peakMu(0), 0.05);
  assert.equal(sim.peakMu(1), 0.12);
  const dry = new Simulation({ scenario: 'dry', axleMu: [null, 0.08, null, null] });
  assert.equal(dry.peakMu(0), 0.24);
  assert.equal(dry.peakMu(1), 0.08);
});

test('zones and per-axle ceilings are validated and can be edited while running', () => {
  const sim = new Simulation();
  assert.throws(() => sim.configure({ zones: [{ start: 10, end: 5, mu: 0.1 }] }), /终点/);
  assert.throws(() => sim.configure({ zones: [{ start: 0, end: 5, mu: 2 }] }), /μ/);
  assert.throws(() => sim.configure({ zones: 'none' }), /污染区/);
  assert.throws(() => sim.configure({ axleMu: [0.1, 0.1] }), /4 项/);
  assert.throws(() => sim.configure({ axleMu: [0.1, 0.1, 0.1, 2] }), /逐轴/);
  sim.step(0.01);
  sim.configure({ zones: [{ start: 0, end: 50, mu: 0.05 }] });
  assert.equal(sim.snapshot().config.zones.length, 1);
});

test('a painted zone makes the axles inside it slide while the others keep rolling', () => {
  const sim = new Simulation({ scenario: 'custom', zones: [{ start: 60, end: 400, mu: 0.05 }] });
  let state = sim.snapshot();
  while (state.distance < 72 && state.time < 10) state = sim.step(0.01, BRAKE);
  assert.ok(state.distance >= 72);
  assert.ok(state.axles[0].slip > 0.15, 'axle 1 slip ' + state.axles[0].slip);
  assert.ok(state.axles[1].slip > 0.15, 'axle 2 slip ' + state.axles[1].slip);
  assert.ok(state.axles[2].slip < 0.06, 'axle 3 slip ' + state.axles[2].slip);
  assert.ok(state.axles[3].slip < 0.06, 'axle 4 slip ' + state.axles[3].slip);
  assert.equal(state.axles[0].peakMu, 0.05);
  assert.equal(state.axles[2].peakMu, 0.24);
});
