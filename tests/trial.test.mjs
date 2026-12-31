import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_CONFIG, SCENARIOS } from '../src/physics.mjs';
import { createTrial, conclusion, guide } from '../src/scene3d/trial.mjs';

function message(time, { running = true, stopped = false, handle = -100, first = {}, mode = 'demo' } = {}) {
  const axles = Array.from({ length: 4 }, () => ({ state: 'rolling', peakMu: 0.24, slip: 0, normalForceN: 80000, contactForceN: -9600, brakeForceN: 20000, brakeTargetN: 20000 }));
  Object.assign(axles[0], first);
  return { running, controller: { source: 'software', softwareMode: mode },
    snapshot: { time, stopped, axles, speedKmh: stopped ? 0 : 50, distance: time * 14, brakeDistance: time * 13,
      config: { ...DEFAULT_CONFIG, handlePosition: handle } } };
}
const slide = { state: 'sliding', slip: 0.3, peakMu: 0.06 };
const lock = { ...slide, state: 'locked', slip: 1 };

test('all presets have distinct guidance and use the configured limits', () => {
  const config = { ...DEFAULT_CONFIG, lowAdhesionStart: 3, patchEnd: 200, zones: [{}], axleMu: [0.1, null, null, null] };
  const guides = SCENARIOS.map(item => guide({ ...config, scenario: item.id }));
  assert.equal(new Set(guides.map(g => g.purpose)).size, SCENARIOS.length);
  assert.ok(guides.every(g => g.expected.includes('1 个污染区、1 个轴限值')));
  assert.match(guide(config).expected, /3–10 s/);
  assert.match(guide({ ...config, scenario: 'patch' }).expected, /60–200 m/);
});

test('separate per-axle episodes, elapsed lock time, recovery and command transitions', () => {
  const trial = createTrial();
  trial.accept(message(0));
  trial.accept(message(0.05, { first: slide }));
  trial.accept(message(0.10, { first: { ...lock, brakeTargetN: 15000 } }));
  trial.accept(message(0.15, { first: { ...lock, brakeTargetN: 10000 } }));
  trial.accept(message(0.20, { first: { ...slide, brakeTargetN: 10000 } }));
  const report = trial.accept(message(0.25));
  const axis = report.axes[0];
  assert.equal(axis.maxSlip, 1);
  assert.equal(axis.slides, 1);
  assert.equal(axis.locks, 1);
  assert.equal(axis.lockTime, 0.1);
  assert.equal(axis.reductions, 1);
  assert.equal(axis.recoveries, 1);
  assert.equal(axis.longest, 0.2);
  assert.equal(report.axes[1].maxSlip, 0);
  assert.match(conclusion(report), /均在行驶中恢复/);
  const log = report.events.map(e => e.message).join(' ');
  assert.match(log, /低黏着.*滑行.*抱死.*开始减力.*目标制动力 15.00 kN.*实际制动力 20.00 kN.*解除抱死.*恢复基准黏着.*恢复滚动.*重新施加/);
});

test('pause, duplicate snapshots, resume, actual stop and reset have distinct lifetimes', () => {
  const trial = createTrial();
  assert.equal(trial.accept(message(0, { running: false })), null);
  trial.accept(message(0));
  const paused = message(0.05, { running: false, first: lock });
  const report = trial.accept(paused);
  const count = report.count;
  assert.equal(trial.accept(paused).count, count);
  assert.equal(report.finished, false);
  trial.accept(message(0.05, { first: lock }));
  const stop = message(0.1, { running: false, stopped: true });
  trial.accept(stop);
  assert.equal(report.finished, true);
  assert.equal(report.axes[0].recoveries, 0);
  assert.equal(report.axes[0].lockTime, 0.05);
  assert.equal(report.events.at(-1).message, '车辆停车');
  const finalCount = report.count;
  assert.equal(trial.accept(stop).count, finalCount);
  assert.equal(report.events.filter(e => e.message === '车辆停车').length, 1);
  assert.equal(trial.accept(message(0, { running: false })), null);
  assert.equal(trial.accept(message(0)).axes[0].locks, 0);
});

test('late joins and gaps are marked, no invented lock duration or recovery across gaps', () => {
  const trial = createTrial();
  assert.equal(trial.accept(message(3, { first: lock })).partial, true);
  const report = trial.accept(message(4));
  assert.equal(report.axes[0].lockTime, 0);
  assert.equal(report.axes[0].recoveries, 0);
  trial.accept(message(0));
  trial.disconnect();
  assert.equal(trial.accept(message(0.05)).partial, true);
});

test('a reduced driver request and delayed response are not automatic braking reductions', () => {
  const trial = createTrial();
  trial.accept(message(0));
  trial.accept(message(0.05, { handle: -50 }));
  const report = trial.accept(message(0.1, { handle: -50, first: { brakeTargetN: 10000 } }));
  assert.equal(report.axes[0].reductions, 0);
  trial.accept(message(0.15, { mode: 'open' }));
  assert.ok(report.mixed);
});

test('event memory is bounded without discarding the running totals', () => {
  const trial = createTrial();
  let report;
  for (let i = 0; i <= 800; i++) report = trial.accept(message(i / 20, { first: i % 2 ? slide : {} }));
  assert.equal(report.events.length, 600);
  assert.equal(report.axes[0].slides, 400);
  assert.equal(report.axes[0].recoveries, 400);
});

test('controller crossing, actuator response and adhesion use are separate observations', () => {
  const t = createTrial();
  t.accept(message(0));
  t.accept(message(0.05, { first: slide }));
  const m = message(0.10, { first: { ...slide, brakeTargetN: 15000 } });
  m.demo = { detectedAt: [0.08], slips: [0.27] };
  const a = t.accept(m).axes[0];
  assert.equal(Math.round(a.detected * 1000), 30);
  assert.equal(a.response, null);
  t.accept(message(0.15, { first: { ...slide, brakeForceN: 19000, brakeTargetN: 15000 } }));
  assert.equal(Math.round(a.response * 1000), 50);
  assert.equal(a.suspect, 0);
  assert.equal(Math.round(a.used / a.available * 100), 100);
});

test('a falling target on a rolling axle warrants review, not a confirmed detection', () => {
  const t = createTrial();
  t.accept(message(0));
  const r = t.accept(message(0.05, { first: { brakeTargetN: 18400 } }));
  assert.equal(r.axes[0].suspect, 1);
  assert.equal(r.axes[0].detected, null);
  assert.match(conclusion(r), /疑似非滑行减力/);
  assert.match(r.events.at(-1).message, /真实滑移 0.00%/);
});
