import test from 'node:test';
import assert from 'node:assert/strict';
import { createWheelFeedback, parseBrakeCommand, parseWheelFeedback } from '../server/protocol.mjs';

const session = 'test-session-123';
function packet(changes = {}) {
  return Buffer.from(JSON.stringify({ version: 2, type: 'brake_command', session, seq: 2, telemetrySeq: 3,
    timestampMs: 1000, unit: 'N', values: [100, 200, 300, 400], ...changes }));
}

test('wheel-equivalent N and axle N*m both convert to explicitly typed per-axle forces', () => {
  assert.deepEqual(parseBrakeCommand(packet(), { session }).forces, [100, 200, 300, 400]);
  assert.deepEqual(parseBrakeCommand(packet({ unit: 'N*m' }), { session, unit: 'N*m', radius: 0.5 }).forces, [200, 400, 600, 800]);
  assert.throws(() => parseBrakeCommand(packet({ unit: 'N*m' }), { session, unit: 'N' }), /单位/);
  assert.throws(() => parseBrakeCommand(packet(), { session, unit: 'clamp-N' }), /单位/);
  assert.deepEqual(parseBrakeCommand(packet({ values: [0, 100000, 0, 100000] }), { session }).forces, [0, 100000, 0, 100000]);
  assert.throws(() => parseBrakeCommand(packet({ values: [100001, 0, 0, 0] }), { session }), /范围/);
});

test('strict command schema rejects malformed, incomplete, extra, nonfinite and wrong-session data', () => {
  for (const changes of [
    { version: 1 }, { type: 'other' }, { session: 'old-session' }, { seq: -1 }, { seq: 0.1 },
    { telemetrySeq: '3' }, { timestampMs: null }, { values: [1, 2] }, { values: [1, 2, 3, null] },
    { values: [-1, 2, 3, 4] }, { values: [1e7, 2, 3, 4] }, { extra: true }, { values: [1, 2, '3', 4] },
  ]) assert.throws(() => parseBrakeCommand(packet(changes), { session }));
  assert.throws(() => parseBrakeCommand(Buffer.from('{oops'), { session }), /JSON/);
  assert.throws(() => parseBrakeCommand(Buffer.alloc(4097), { session }), /4096/);
  assert.throws(() => parseBrakeCommand(packet({ unit: 'N*m', values: [1e5, 0, 0, 0] }), { session, unit: 'N*m', radius: 0.1 }), /超过范围/);
});

test('feedback exposes wheel speeds and known demand without simulator ground truth', () => {
  const feedback = createWheelFeedback({ session, seq: 0, timestampMs: 1000, snapshot: {
    time: 2, speedKmh: 80, mu: 0.06, config: { brakeForceN: 20000, handlePosition: -50 },
    axles: [72, 36, 0, 54].map(wheelSpeedKmh => ({ wheelSpeedKmh, mu: 0.06, slip: 0.2, contactForceN: 5000 })),
  } });
  assert.deepEqual(feedback.wheelSpeedMps, [20, 10, 0, 15]);
  assert.equal(feedback.brakeDemandN, 10000);
  assert.deepEqual(Object.keys(feedback).sort(), ['brakeDemandN', 'commandUnit', 'handlePosition', 'running', 'seq', 'session', 'simTimeS', 'timestampMs', 'type', 'version', 'wheelSpeedMps'].sort());
  assert.deepEqual(parseWheelFeedback(Buffer.from(JSON.stringify(feedback))), feedback);
});

test('handle feedback keeps zero/traction demand at zero and rejects invalid v2 control fields', () => {
  const snapshot = { time: 0, config: { handlePosition: 0, brakeForceN: 20000 },
    axles: Array.from({ length: 4 }, () => ({ wheelSpeedKmh: 0 })) };
  const make = handlePosition => createWheelFeedback({ session, seq: 0, timestampMs: 1000, running: true,
    snapshot: { ...snapshot, config: { ...snapshot.config, handlePosition } } });
  assert.equal(make(0).brakeDemandN, 0);
  assert.equal(make(100).brakeDemandN, 0);
  assert.equal(make(-100).brakeDemandN, 20000);
  const packet = make(-50);
  assert.equal(packet.running, true);
  for (const changes of [{ version: 1 }, { handlePosition: -101 }, { handlePosition: null },
    { handlePosition: '0' }, { running: 1 }, { running: null }]) {
    assert.throws(() => parseWheelFeedback(Buffer.from(JSON.stringify({ ...packet, ...changes }))));
  }
});
