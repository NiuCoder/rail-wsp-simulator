import test from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { setTimeout as delay } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import { WebSocket } from 'ws';
import { createSimulationServer } from '../server/index.mjs';
import { createMockBoard } from '../scripts/mock-board.mjs';
import { PROTOCOL_VERSION } from '../server/protocol.mjs';

async function until(check, timeout = 1500) {
  const end = Date.now() + timeout;
  while (!check()) { if (Date.now() > end) throw new Error('condition timed out'); await delay(5); }
}

async function createPeer(t) {
  const socket = dgram.createSocket('udp4');
  await new Promise(resolve => socket.bind(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { try { socket.close(resolve); } catch { resolve(); } }));
  const peer = { socket, responding: true, packets: [], forces: [1000, 2000, 3000, 4000] };
  socket.on('message', (raw, remote) => {
    const packet = JSON.parse(raw);
    peer.packets.push(packet);
    if (!peer.responding) return;
    socket.send(Buffer.from(JSON.stringify({ version: PROTOCOL_VERSION, type: 'brake_command', session: packet.session,
      seq: packet.seq, telemetrySeq: packet.seq, timestampMs: packet.timestampMs, unit: 'N', values: peer.forces })),
    remote.port, remote.address);
  });
  return peer;
}

test('software controller uses actual UDP, handle demand, paused exchange, reset sessions and no-op selection', async t => {
  const app = createSimulationServer({ maxCatchupMs: 500 });
  t.after(() => app.close());
  await assert.rejects(app.command({ type: 'start' }), /有效制动力/);
  const address = await app.listen({ port: 0 });
  await until(() => app.bridge.isReady());
  assert.deepEqual(app.state().controller, { source: 'software', softwareMode: 'demo' });
  assert.equal(app.state().running, false);
  assert.equal(app.bridge.socket.address().address, '127.0.0.1');
  assert.ok(app.state().bridge.tx > 0 && app.state().bridge.rx > 0);
  const response = await fetch(`http://127.0.0.1:${address.port}/api/state`);
  assert.equal((await response.json()).controller.source, 'software');
  await app.command({ type: 'selectController', source: 'software', softwareMode: 'open' });
  await app.command({ type: 'configure', config: { handlePosition: -50 } });
  await until(() => app.bridge.command()?.[0] === 10000);
  assert.deepEqual(app.bridge.command(), [10000, 10000, 10000, 10000]);
  const session = app.state().bridge.session;
  await app.command({ type: 'start' });
  await until(() => app.state().snapshot.time > 0.025);
  await app.command({ type: 'selectController', source: 'software', softwareMode: 'open' });
  assert.equal(app.state().running, true);
  assert.equal(app.state().bridge.session, session);
  await app.command({ type: 'pause' });
  const paused = app.state().snapshot.time;
  const received = app.state().bridge.rx;
  await until(() => app.state().bridge.rx > received + 1);
  assert.equal(app.state().snapshot.time, paused);
  await app.command({ type: 'configure', config: { handlePosition: 0 } });
  await until(() => app.bridge.command()?.every(force => force === 0));
  await app.command({ type: 'reset' });
  assert.notEqual(app.state().bridge.session, session);
  assert.equal(app.state().snapshot.time, 0);
  assert.deepEqual(app.state().controller, { source: 'software', softwareMode: 'open' });
  assert.equal(app.state().running, false);
  await app.command({ type: 'disconnectUdp' });
  assert.equal(app.state().bridge.connected, false);
  await assert.rejects(app.command({ type: 'start' }), /有效制动力/);
  await app.command({ type: 'connectSoftware' });
  await until(() => app.bridge.isReady());
  assert.equal(app.state().running, false);
});

test('external source never falls back to software; feedback carries demand/running and stale input pauses', async t => {
  const app = createSimulationServer({ maxCatchupMs: 500 });
  const peer = await createPeer(t);
  t.after(() => app.close());
  await app.listen({ port: 0 });
  await until(() => app.bridge.isReady());
  await assert.rejects(app.command({ type: 'connectUdp' }), /先选择真实板卡/);
  assert.ok(app.state().bridge.tx > 0 && app.state().bridge.rx > 0);
  await app.command({ type: 'selectController', source: 'hardware' });
  assert.equal(app.state().bridge.connected, false);
  assert.equal(app.state().bridge.tx, 0);
  assert.equal(app.state().bridge.rx, 0);
  assert.equal(app.state().bridge.ageMs, null);
  assert.equal(app.state().bridge.session, null);
  assert.equal(app.state().bridge.localPort, 9000);
  assert.equal(app.state().bridge.port, 9001);
  assert.equal(app.bridge.remoteAddress, null);
  await assert.rejects(app.command({ type: 'start' }), /有效制动力/);
  await assert.rejects(app.command({ type: 'connectSoftware' }), /不是软件板卡/);
  peer.responding = false;
  await app.command({ type: 'connectUdp', udp: { port: peer.socket.address().port, localPort: 0, cycleMs: 10, watchdogMs: 100 } });
  await until(() => peer.packets.length > 1);
  await assert.rejects(app.command({ type: 'start' }), /有效制动力/);
  peer.responding = true;
  await app.command({ type: 'configure', config: { handlePosition: -25 } });
  await until(() => app.bridge.isReady() && peer.packets.at(-1).brakeDemandN === 5000);
  assert.equal(peer.packets.at(-1).running, false);
  assert.equal(peer.packets.at(-1).handlePosition, -25);
  assert.deepEqual(app.bridge.command(), peer.forces);
  await app.command({ type: 'start' });
  await until(() => peer.packets.at(-1).running && app.state().snapshot.time > 0.025);
  assert.deepEqual(app.state().snapshot.axles.map(axle => axle.brakeTargetN), peer.forces);
  await app.command({ type: 'configure', config: { handlePosition: 0 } });
  await until(() => peer.packets.at(-1).brakeDemandN === 0);
  // A board may still command braking after the driver's demand reaches zero.
  assert.deepEqual(app.state().snapshot.axles.map(axle => axle.brakeTargetN), peer.forces);
  const oldSession = app.state().bridge.session;
  await app.command({ type: 'reset' });
  assert.equal(app.state().controller.source, 'hardware');
  assert.notEqual(app.state().bridge.session, oldSession);
  await until(() => app.bridge.isReady());
  await app.command({ type: 'start' });
  peer.responding = false;
  await until(() => !app.state().running);
  const stopped = app.state().snapshot.time;
  await delay(30);
  assert.equal(app.state().snapshot.time, stopped);
  assert.equal(app.state().controller.source, 'hardware');
  assert.equal(app.bridge.command(), null);
  peer.responding = true;
  await until(() => app.bridge.isReady());
  assert.equal(app.state().running, false);
  await app.command({ type: 'disconnectUdp' });
  assert.equal(app.state().controller.source, 'hardware');
  await assert.rejects(app.command({ type: 'start' }), /有效制动力/);
});

test('queued source switches leave only the last selected controller connected', async t => {
  const app = createSimulationServer();
  t.after(() => app.close());
  await app.listen({ port: 0 });
  await Promise.all([
    app.command({ type: 'selectController', source: 'hardware' }),
    app.command({ type: 'selectController', source: 'software', softwareMode: 'open' }),
    app.command({ type: 'selectController', source: 'hardware' }),
  ]);
  assert.equal(app.state().controller.source, 'hardware');
  assert.equal(app.state().bridge.connected, false);
  assert.equal(app.state().running, false);
  await assert.rejects(app.command({ type: 'start' }), /有效制动力/);
});

test('demo software board freezes its controller when paused and sends zero after demand withdrawal', async t => {
  const app = createSimulationServer({ maxCatchupMs: 500 });
  t.after(() => app.close());
  await app.listen({ port: 0 });
  await app.command({ type: 'configure', config: { handlePosition: -100, scenario: 'dry' } });
  await until(() => app.bridge.isReady());
  await app.command({ type: 'start' });
  await until(() => app.bridge.command()?.[0] > 0);
  await app.command({ type: 'pause' });
  const pendingRx = app.state().bridge.rx;
  await until(() => app.state().bridge.rx >= pendingRx + 2);
  const force = app.bridge.command();
  const rx = app.state().bridge.rx;
  await until(() => app.state().bridge.rx >= rx + 3);
  assert.deepEqual(app.bridge.command(), force);
  await app.command({ type: 'configure', config: { handlePosition: 0 } });
  await until(() => app.bridge.command()?.every(value => value === 0));
});

test('standalone mock board can serve an externally selected UDP endpoint', async t => {
  const app = createSimulationServer();
  const board = createMockBoard({ port: 0, mode: 'open' });
  t.after(async () => { await app.close(); await board.close(); });
  const address = await board.listen();
  await app.listen({ port: 0 });
  await app.command({ type: 'selectController', source: 'hardware' });
  await app.command({ type: 'configure', config: { handlePosition: -100 } });
  await app.command({ type: 'connectUdp', udp: { port: address.port, localPort: 0 } });
  await until(() => app.bridge.command()?.[0] === 20000);
  assert.equal(app.state().controller.source, 'hardware');
  // The source is the user's endpoint selection, not proof of physical hardware.
  assert.deepEqual(app.bridge.command(), [20000, 20000, 20000, 20000]);
});

test('WebSocket control validates malformed input and streams authoritative state', async t => {
  const app = createSimulationServer();
  const address = await app.listen({ port: 0 });
  const ws = new WebSocket(`ws://127.0.0.1:${address.port}/ws`);
  const received = [];
  ws.on('message', raw => received.push(JSON.parse(raw)));
  t.after(async () => { ws.terminate(); await app.close(); });
  await until(() => ws.readyState === WebSocket.OPEN && received.length > 0 && app.bridge.isReady());
  assert.equal(received[0].type, 'state');
  ws.send('{not-json');
  await until(() => received.some(message => message.type === 'error'));
  ws.send(JSON.stringify({ type: 'start' }));
  await until(() => received.some(message => message.type === 'state' && message.running));
  ws.send(JSON.stringify({ type: 'pause' }));
  await until(() => !app.state().running);
  assert.ok(app.state().bridge.tx > 0);
});

test('scheduler overruns visibly pause rather than hiding a wall-clock gap', async t => {
  const app = createSimulationServer({ maxCatchupMs: 40 });
  t.after(() => app.close());
  await app.listen({ port: 0 });
  await until(() => app.bridge.isReady());
  await app.command({ type: 'start' });
  const end = performance.now() + 70;
  while (performance.now() < end) { /* Deliberate event-loop stall. */ }
  await until(() => !app.state().running);
  assert.equal(app.state().timing.overruns, 1);
  assert.equal(app.state().snapshot.time, 0);
  assert.ok(app.state().events.some(item => item.message.includes('主机调度延迟')));
});
