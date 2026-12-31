import test from 'node:test';
import assert from 'node:assert/strict';
import { Simulation, DEFAULT_CONFIG, ADHESION_TABLE } from '../src/physics.mjs';

const BRAKE_FORCES = [20000, 20000, 20000, 20000];

function advance(simulation, duration, dt = 0.01, external = null) {
  const count = Math.round(duration / dt);
  let state = simulation.snapshot();
  for (let i = 0; i < count; i++) state = simulation.step(dt, external);
  return state;
}

test('defaults, reset semantics and input validation are explicit', () => {
  const sim = new Simulation({ initialSpeedKmh: 10, handlePosition: -50 });
  assert.equal(sim.snapshot().speedKmh, 10);
  assert.throws(() => sim.configure({ handlePosition: 101 }), /handlePosition/);
  assert.throws(() => sim.configure({ handlePosition: -101 }), /handlePosition/);
  assert.throws(() => sim.configure({ handlePosition: NaN }), /handlePosition/);
  assert.throws(() => sim.configure({ controller: 'demo' }), /未知仿真参数/);
  assert.throws(() => sim.configure({ mass: -1 }), /mass/);
  assert.equal(sim.config.mass, DEFAULT_CONFIG.mass);
  assert.throws(() => sim.configure({ lowAdhesionEnd: 1 }), /结束/);
  assert.throws(() => sim.step(NaN), /时长/);
  sim.step(0.01);
  assert.throws(() => sim.configure({ radius: 0.4 }), /重新初始化/);
  assert.equal(sim.reset().speedKmh, DEFAULT_CONFIG.initialSpeedKmh);
  assert.equal(sim.config.handlePosition, 0);
  assert.equal(ADHESION_TABLE[2][1], 0.24);
});

test('dry braking follows coupled force balance with finite creep and separate inertia', () => {
  const sim = new Simulation({ scenario: 'dry' });
  const state = advance(sim, 4, 0.01, BRAKE_FORCES);
  assert.ok(state.speedKmh < 55 && state.speedKmh > 45);
  for (const axle of state.axles) {
    assert.equal(axle.state, 'rolling');
    assert.ok(axle.slip > 0.01 && axle.slip < 0.03);
    assert.ok(axle.wheelSpeedKmh < state.speedKmh);
    assert.ok(axle.contactForceN < 0);
  }
  const forceAcceleration = (state.totalContactForceN - state.resistanceForceN - state.gradeForceN) / state.config.mass;
  assert.ok(Math.abs(forceAcceleration - state.acceleration) < 1e-7);
  const { mass, inertia, radius, brakeForceN } = state.config;
  const approximateRollingAcceleration = -(4 * brakeForceN + state.resistanceForceN) / (mass + 4 * inertia / radius ** 2);
  assert.ok(Math.abs(state.acceleration - approximateRollingAcceleration) < 0.02);
});

test('no kinetic-energy creation in flat coasting or braking, including locking and rest', () => {
  for (const [config, external] of [
    [{ scenario: 'dry' }, null],
    [{ scenario: 'dry' }, BRAKE_FORCES],
    [{ scenario: 'all' }, BRAKE_FORCES],
    [{ scenario: 'dry', initialSpeedKmh: 0.1 }, BRAKE_FORCES],
  ]) {
    const sim = new Simulation(config);
    let previous = sim.snapshot().energyJ;
    for (let i = 0; i < 1800; i++) {
      const state = sim.step(0.01, external);
      assert.ok(state.energyJ <= previous + 1e-7, `${JSON.stringify(config)} creates energy at ${state.time}`);
      assert.ok(state.speedKmh >= 0 && state.axles.every(axle => axle.omega >= 0));
      previous = state.energyJ;
    }
  }
});

test('single, multiple and all-axle low adhesion lock only the requested axes', () => {
  for (const [scenario, expected] of [['single', [1]], ['single2', [2]], ['single3', [3]], ['single4', [4]], ['multi', [1, 3]], ['all', [1, 2, 3, 4]]]) {
    const sim = new Simulation({ scenario });
    const state = advance(sim, 4, 0.01, BRAKE_FORCES);
    assert.deepEqual(state.axles.filter(axle => axle.state === 'locked').map(axle => axle.id), expected);
    for (const axle of state.axles) {
      assert.equal(axle.peakMu, expected.includes(axle.id) ? 0.06 : 0.24);
      assert.ok(Math.abs(axle.contactForceN) <= axle.normalForceN * axle.peakMu + 1e-7);
    }
  }
});

test('spatial contamination follows physical axle offsets', () => {
  const sim = new Simulation({ scenario: 'patch', patchStart: 20, patchEnd: 40 });
  let state = advance(sim, 1.1);
  assert.deepEqual(state.axles.filter(axle => axle.peakMu === 0.06).map(axle => axle.id), [1, 2]);
  state = advance(sim, 0.8);
  assert.deepEqual(state.axles.filter(axle => axle.peakMu === 0.06).map(axle => axle.id), [2, 3, 4]);
});

test('traction starts from rest through wheel torque and signed contact', () => {
  const sim = new Simulation({ handlePosition: 100, initialSpeedKmh: 0, scenario: 'dry' });
  const state = advance(sim, 3);
  assert.ok(state.speedKmh > 10);
  assert.ok(state.acceleration > 1);
  assert.ok(state.axles.every(axle => axle.wheelSpeedKmh > state.speedKmh && axle.contactForceN > 0 && axle.slip < 0));
});

test('low-adhesion traction produces wheel overspeed classified as spinning', () => {
  const sim = new Simulation({ handlePosition: 100, initialSpeedKmh: 10, scenario: 'single', lowAdhesionStart: 0 });
  const state = advance(sim, 2);
  const lowAdhesionAxle = state.axles[0];
  assert.equal(lowAdhesionAxle.state, 'spinning');
  assert.ok(lowAdhesionAxle.slip < -0.03);
  assert.ok(lowAdhesionAxle.wheelSpeedKmh > state.speedKmh * 2, 'wheel overspeed must evolve freely without speed clipping');
  assert.ok(lowAdhesionAxle.contactForceN > 0);
  assert.ok(state.axles.slice(1).every(axle => axle.state === 'rolling'));
});

test('passive brakes cannot drive a stationary wheel backward', () => {
  const sim = new Simulation({ initialSpeedKmh: 0 });
  const state = advance(sim, 2, 0.01, [100000, 100000, 100000, 100000]);
  assert.equal(state.speedKmh, 0);
  assert.equal(state.energyJ, 0);
  assert.ok(state.stopped);
  assert.ok(state.axles.every(axle => axle.omega === 0 && axle.contactForceN === 0));
});

test('a locked wheel spins up from rail contact after brake release', () => {
  const sim = new Simulation({ scenario: 'all' });
  assert.ok(advance(sim, 4, 0.01, BRAKE_FORCES).axles.every(axle => axle.state === 'locked'));
  const state = advance(sim, 6);
  assert.ok(state.speedKmh > 30);
  assert.ok(state.axles.every(axle => axle.wheelSpeedKmh > state.speedKmh * 0.95));
});

test('a stopped vehicle resumes traction after the old brake force decays', () => {
  const sim = new Simulation({ initialSpeedKmh: 2, scenario: 'dry' });
  assert.ok(advance(sim, 2, 0.01, BRAKE_FORCES).stopped);
  sim.configure({ handlePosition: 100 });
  const state = advance(sim, 3);
  assert.ok(state.speedKmh > 8);
  assert.ok(state.axles.every(axle => axle.brakeForceN < 0.01 && axle.tractionForceN > 11900));
});

test('near-zero static contact holds a moderate grade when brake capacity is sufficient', () => {
  const sim = new Simulation({ initialSpeedKmh: 0, gradePermille: -20, scenario: 'dry' });
  const state = advance(sim, 2, 0.01, BRAKE_FORCES);
  assert.ok(state.stopped);
  assert.equal(state.speedKmh, 0);
  assert.ok(state.distance < 0.001, 'only initial actuator-build drift is expected');
  assert.ok(Math.abs(state.totalContactForceN - state.resistanceForceN - state.gradeForceN) < 1e-7);
  assert.ok(state.axles.every(axle => Math.abs(axle.contactForceN) <= axle.brakeForceN && axle.mu <= axle.peakMu));
});

test('actuator build and release match the exact first-order solution', () => {
  const sim = new Simulation({ initialSpeedKmh: 0, scenario: 'dry' });
  let state = advance(sim, 0.3, 0.03, BRAKE_FORCES);
  const expectedBuild = 20000 * (1 - Math.exp(-0.3 / 0.2));
  assert.ok(Math.abs(state.axles[0].brakeForceN - expectedBuild) < 1e-8);
  state = advance(sim, 0.16, 0.04);
  assert.ok(Math.abs(state.axles[0].brakeForceN - expectedBuild * Math.exp(-0.16 / 0.08)) < 1e-8);
});

test('only external commands set four independent braking targets', () => {
  const forces = [5000, 10000, 15000, 20000];
  const sim = new Simulation({ scenario: 'all', lowAdhesionStart: 0 });
  const state = advance(sim, 3, 0.01, forces);
  assert.deepEqual(state.axles.map(axle => axle.brakeTargetN), forces);
  for (let i = 0; i < 4; i++) assert.ok(Math.abs(state.axles[i].brakeForceN - forces[i]) < 0.01);
  assert.ok(state.axles[3].state === 'locked');
  for (const invalid of [[1, 2, NaN, 4], [1, 2, -1, 4], [1, 2, 100001, 4], [1, 2, 3], Array(4), 'force']) {
    assert.throws(() => sim.step(0.01, invalid), /外部制动力/);
  }
  const noPacket = sim.step(0.01);
  assert.deepEqual(noPacket.axles.map(axle => axle.brakeTargetN), [0, 0, 0, 0]);
});

test('returning the handle to coast preserves the board command until the board releases it', () => {
  const sim = new Simulation({ handlePosition: -100, scenario: 'dry' });
  advance(sim, 1, 0.01, BRAKE_FORCES);
  sim.configure({ handlePosition: 0 });
  let state = advance(sim, 0.2, 0.01, BRAKE_FORCES);
  assert.deepEqual(state.axles.map(axle => axle.brakeTargetN), BRAKE_FORCES);
  assert.ok(state.axles.every(axle => axle.brakeForceN > 19900));
  assert.ok(state.acceleration < -2);
  const heldForce = state.axles[0].brakeForceN;
  state = sim.step(0.02, [0, 0, 0, 0]);
  assert.deepEqual(state.axles.map(axle => axle.brakeTargetN), [0, 0, 0, 0]);
  assert.ok(Math.abs(state.axles[0].brakeForceN - heldForce * Math.exp(-0.02 / DEFAULT_CONFIG.releaseTau)) < 1e-8);
  assert.ok(state.axles[0].brakeForceN > 15000, 'actuator force must decay rather than disappear on release');
});

test('only positive handle positions generate proportional traction; braking requires an external command', () => {
  for (const handlePosition of [-100, 0, 25, 100]) {
    const sim = new Simulation({ handlePosition, initialSpeedKmh: 0, scenario: 'dry' });
    const state = advance(sim, 0.2);
    const expectedForce = Math.max(handlePosition, 0) / 100 * DEFAULT_CONFIG.tractionForceN * (1 - Math.exp(-1));
    assert.ok(state.axles.every(axle => Math.abs(axle.tractionForceN - expectedForce) < 1e-8));
    assert.ok(state.axles.every(axle => axle.brakeForceN === 0 && axle.brakeTargetN === 0));
    if (handlePosition <= 0) assert.equal(state.speedKmh, 0);
    else assert.ok(state.speedKmh > 0);
  }
});

test('positive traction handle does not discard external braking force', () => {
  const sim = new Simulation({ handlePosition: 50, scenario: 'dry' });
  const state = advance(sim, 1, 0.01, BRAKE_FORCES);
  assert.deepEqual(state.axles.map(axle => axle.brakeTargetN), BRAKE_FORCES);
  assert.ok(state.axles.every(axle => axle.brakeForceN > 19000 && axle.tractionForceN > 5900));
  assert.ok(state.acceleration < 0);
});

test('time-step halving converges across an adhesion transition', () => {
  const states = [0.001, 0.0005, 0.00025].map(dt => advance(new Simulation({ scenario: 'single' }), 4, dt, BRAKE_FORCES));
  const coarseError = Math.abs(states[0].speedKmh - states[1].speedKmh);
  const fineError = Math.abs(states[1].speedKmh - states[2].speedKmh);
  assert.ok(fineError < coarseError * 0.65);
  assert.ok(Math.abs(states[0].speedKmh - states[2].speedKmh) < 0.001);
  assert.ok(Math.abs(states[0].distance - states[2].distance) < 0.001);
  const batched = advance(new Simulation({ scenario: 'single' }), 4, 0.04, BRAKE_FORCES);
  assert.ok(Math.abs(batched.speedKmh - states[0].speedKmh) < 1e-8);
});

test('grade changes translational acceleration and is not added as axle torque', () => {
  const uphill = advance(new Simulation({ gradePermille: 20 }), 1);
  const downhill = advance(new Simulation({ gradePermille: -20 }), 1);
  assert.ok(uphill.speedKmh < 80);
  assert.ok(downhill.speedKmh > 80);
  assert.ok(uphill.gradeForceN > 0 && downhill.gradeForceN < 0);
});
