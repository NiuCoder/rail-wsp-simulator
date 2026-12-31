import test from 'node:test';
import assert from 'node:assert/strict';
import { Simulation } from '../src/physics.mjs';
import { brakeCommands, DEFAULT_BOARD_PARAMS } from '../src/demo-board.mjs';
import { createTrial } from '../src/scene3d/trial.mjs';

function run(scenario, params = DEFAULT_BOARD_PARAMS) {
  const sim = new Simulation({ scenario, handlePosition: -100 });
  const board = { referenceSpeed: sim.speed, lastTime: 0, force: [0, 0, 0, 0] };
  const trial = createTrial();
  let forces;
  for (let i = 0; i < 45000; i++) {
    if (i % 20 === 0) {
      forces = brakeCommands(board, { running: true, simTimeS: sim.time, brakeDemandN: 20000,
        wheelSpeedMps: sim.axles.map(a => a.omega * sim.config.radius) }, 'demo', params, sim.config.radius);
    }
    const snapshot = sim.step(0.001, forces);
    if (i % 50 === 49 || snapshot.stopped) {
      const report = trial.accept({ snapshot, running: !snapshot.stopped, controller: { source: 'software', softwareMode: 'demo' } });
      if (snapshot.stopped) return report;
    }
  }
  assert.fail('did not stop');
}

test('default demo preserves braking on unaffected axles and recovers sliding axles', () => {
  for (const [scenario, affected] of [['dry', []], ['single', [0]], ['single2', [1]], ['single3', [2]], ['single4', [3]], ['multi', [0, 2]], ['all', [0, 1, 2, 3]]]) {
    const report = run(scenario);
    report.axes.forEach((a, i) => {
      if (!affected.includes(i)) assert.equal(a.reductions, 0, scenario + ' axle ' + (i + 1));
      else {
        assert.ok(a.slides && a.reductions);
        assert.equal(a.slides, a.recoveries);
        assert.equal(a.locks, 0);
      }
    });
  }
});

test('the previous demo tuning reproduces false releases on healthy axles', () => {
  const report = run('single', { ...DEFAULT_BOARD_PARAMS, refDecel: 1.2, slipRelease: 0.16, slipApply: 0.08, releaseRate: 80000 });
  for (const a of report.axes.slice(1)) {
    assert.equal(a.slides, 0);
    assert.equal(a.suspect, 5);
  }
});
