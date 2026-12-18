import test from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { setTimeout as delay } from 'node:timers/promises';
import { UdpBridge } from '../server/udp-bridge.mjs';

async function until(check, timeout = 1500) {
  const end = Date.now() + timeout;
  while (!check()) { if (Date.now() > end) throw new Error('condition timed out'); await delay(5); }
}

async function socket() {
  const udp = dgram.createSocket('udp4');
  await new Promise(resolve => udp.bind(0, '127.0.0.1', resolve));
  return udp;
}

async function closeSocket(udp) { await new Promise(resolve => { try { udp.close(resolve); } catch { resolve(); } }); }

function reply(feedback, overrides = {}) {
  return Buffer.from(JSON.stringify({ version: 2, type: 'brake_command', session: feedback.session, seq: feedback.seq,
    telemetrySeq: feedback.seq, timestampMs: feedback.timestampMs, unit: 'N', values: [1000, 2000, 3000, 4000], ...overrides }));
}

const snapshot = () => ({ time: 0, config: { radius: 0.42, brakeForceN: 20000, handlePosition: -100 },
  axles: [0, 1, 2, 3].map(() => ({ wheelSpeedKmh: 80 })) });

test('real UDP loopback handshake, per-axle command, duplicate rejection, watchdog, and recovery', async t => {
  const board = await socket();
  const faults = [];
  const bridge = new UdpBridge({ getSnapshot: snapshot, onFault: message => faults.push(message) });
  t.after(async () => { await bridge.disconnect(); await closeSocket(board); });
  let feedback;
  let responding = true;
  board.on('message', (raw, remote) => {
    feedback = JSON.parse(raw);
    if (responding) board.send(reply(feedback), remote.port, remote.address);
  });
  await bridge.connect({ port: board.address().port, localPort: 0, cycleMs: 10, watchdogMs: 150 });
  await until(() => bridge.isReady());
  assert.deepEqual(bridge.command(), [1000, 2000, 3000, 4000]);
  responding = false;
  const accepted = bridge.status.rx;
  board.send(reply(feedback), bridge.status.localPort, '127.0.0.1');
  await until(() => bridge.status.invalid > 0);
  assert.equal(bridge.status.rx, accepted);
  assert.ok(bridge.status.stale > 0);
  await until(() => faults.length === 1);
  assert.equal(bridge.command(), null);
  assert.equal(bridge.snapshot().receiving, false);
  responding = true;
  await until(() => bridge.isReady());
  assert.equal(bridge.status.lastError, null);
  assert.ok(bridge.status.tx > 0);
});

test('a host stall is not reported as a link fault, but a silent board still is', async t => {
  const board = await socket();
  const faults = [];
  const bridge = new UdpBridge({ getSnapshot: snapshot, onFault: message => faults.push(message) });
  t.after(async () => { await bridge.disconnect(); await closeSocket(board); });
  let feedback;
  let responding = true;
  board.on('message', (raw, remote) => {
    feedback = JSON.parse(raw);
    if (responding) board.send(reply(feedback), remote.port, remote.address);
  });
  await bridge.connect({ port: board.address().port, localPort: 0, cycleMs: 10, watchdogMs: 100 });
  await until(() => bridge.isReady());
  // Block the event loop for longer than the watchdog while the board keeps answering.
  const end = performance.now() + 250;
  while (performance.now() < end) { /* Deliberate host stall. */ }
  await delay(80);
  assert.deepEqual(faults, []);
  assert.equal(bridge.isReady(), true);
  assert.ok(bridge.status.hostStallMs > 0);
  responding = false;
  await until(() => faults.length === 1, 2500);
  assert.match(faults[0], /看门狗/);
});

test('unexpected source, old sessions, and nonmatching echo timestamps cannot drive the plant', async t => {
  const board = await socket();
  const stranger = await socket();
  const bridge = new UdpBridge({ getSnapshot: snapshot });
  t.after(async () => { await bridge.disconnect(); await closeSocket(board); await closeSocket(stranger); });
  let feedback;
  board.on('message', raw => { feedback = JSON.parse(raw); });
  await bridge.connect({ port: board.address().port, localPort: 0, cycleMs: 10, watchdogMs: 300 });
  await until(() => feedback);
  stranger.send(reply(feedback), bridge.status.localPort, '127.0.0.1');
  await until(() => bridge.status.invalid === 1);
  board.send(reply(feedback, { timestampMs: feedback.timestampMs - 1 }), bridge.status.localPort, '127.0.0.1');
  await until(() => bridge.status.invalid === 2);
  const expired = feedback;
  await delay(320);
  board.send(reply(expired), bridge.status.localPort, '127.0.0.1');
  await until(() => bridge.status.invalid === 3);
  const old = feedback;
  bridge.restartSession();
  board.send(reply(old), bridge.status.localPort, '127.0.0.1');
  await until(() => bridge.status.invalid === 4);
  assert.equal(bridge.command(), null);
  assert.equal(bridge.status.rx, 0);
  await until(() => feedback.session !== old.session);
  board.send(reply(feedback), bridge.status.localPort, '127.0.0.1');
  await until(() => bridge.isReady());
});

