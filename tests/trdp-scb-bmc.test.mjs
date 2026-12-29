import test from 'node:test';
import assert from 'node:assert/strict';
import { Simulation } from '../src/physics.mjs';
import { createWspState, stepWspController } from '../src/demo-board.mjs';
import {
  COM_IDS,
  PUB_BMC_SIZE,
  PUB_SCB_SIZE,
  SUB_BMC_SIZE,
  SUB_SCB_SIZE,
  TRDP_HEADER_SIZE,
  TRDP_MSG_TYPE_PD,
  TRDP_PROTOCOL_VERSION,
  crc32,
  createSubBmcFromSnapshot,
  createSubScbFromSnapshot,
  decodePubBmc,
  decodePubScb,
  decodeSubBmc,
  decodeSubScb,
  decodeTrdpPdFrame,
  encodePubBmc,
  encodePubScb,
  encodeSubBmc,
  encodeSubScb,
  encodeTrdpPdFrame,
  isMulticastIpv4,
} from '../server/trdp-protocol.mjs';
import { ScbBmcBridge } from '../server/scb-bmc-bridge.mjs';
import { createMockVcuBoard } from '../scripts/mock-board.mjs';
import { createSimulationServer } from '../server/index.mjs';

test('SUB_SCB and PUB_SCB binary codecs preserve 13-byte VSS slots, units, and CRC32', () => {
  const sim = new Simulation({ initialSpeedKmh: 72, radius: 0.42 });
  const buf = createSubScbFromSnapshot(sim.snapshot(), { lifeSignal: 42, cardId: 0x11, cycleMs: 30 });
  assert.equal(buf.length, SUB_SCB_SIZE);
  assert.equal(buf[0], 0x84);
  const decoded = decodeSubScb(buf);
  assert.equal(decoded.lifeSignal, 42);
  assert.equal(decoded.cardId, 0x11);
  for (let i = 0; i < 4; i++) {
    assert.equal(decoded.axles[i].valid, true);
    assert.ok(Math.abs(decoded.axles[i].wheelDiaMm - 840) < 0.2);
    assert.ok(Math.abs(decoded.axles[i].wheelSpeedMps - 20) < 0.05);
  }
  const corrupted = Buffer.from(buf);
  corrupted[10] ^= 0xff;
  assert.throws(() => decodeSubScb(corrupted), /CRC/);

  const pub = encodePubScb({ cyc: 7, refSpeedKmh: 72.35, signalValid: true, slipSlide: true });
  assert.equal(pub.length, PUB_SCB_SIZE);
  const decPub = decodePubScb(pub);
  assert.equal(decPub.cyc, 7);
  assert.ok(Math.abs(decPub.refSpeedKmh - 72.35) < 0.01);
  assert.equal(decPub.signalValid, true);
  assert.equal(decPub.slipSlide, true);

  // Captured real VCU 20810 payload verifies MSB-first CRC-32 (init=0, poly=0x04C11DB7)
  const realPub = decodePubScb(Buffer.from('74114e3b000000000000000000ffff00aafb8f45d8', 'hex'));
  assert.equal(realPub.cyc, 0x4e3b);
  assert.equal(realPub.sduId, 0x11);
});

test('PUB_BMC1 (0.1 kN) and SUB_BMC1..4 (0.01 kN) respect the 10x unit difference and usAx ratio', () => {
  const pubBuf = encodePubBmc({
    lifeSignal: 15,
    brakeCmd: true,
    setValValid: [true, true, true, true],
    setValN: [20000, 20000, 20000, 20000],
    usAx: [50, 100, 30, 0],
    slipFlag: [true, false, true, true],
    heavySlip: [false, false, false, true],
  });
  assert.equal(pubBuf.length, PUB_BMC_SIZE);
  // 20,000 N = 20.0 kN -> raw 200 in 0.1 kN units at offsets 5, 7, 9, 11
  assert.equal(pubBuf.readUInt16BE(5), 200);
  const pub = decodePubBmc(pubBuf);
  assert.deepEqual(pub.setValRaw, [200, 200, 200, 200]);
  assert.deepEqual(pub.setValN, [20000, 20000, 20000, 20000]);
  assert.deepEqual(pub.usAx, [50, 100, 30, 0]);
  assert.deepEqual(pub.effectiveForcesN, [10000, 20000, 6000, 0]);

  const subBuf = encodeSubBmc({ lifeSignal: 9, actualForceN: 12340, setpointFbkN: 10000, brakeActValid: true, antiSlipActive: true });
  assert.equal(subBuf.length, SUB_BMC_SIZE);
  // 12,340 N = 12.34 kN -> raw 1234 in 0.01 kN units at offset 10; 10,000 N -> raw 1000 at offset 14
  assert.equal(subBuf.readUInt16BE(10), 1234);
  assert.equal(subBuf.readUInt16BE(14), 1000);
  const sub = decodeSubBmc(subBuf);
  assert.equal(sub.actualForceN, 12340);
  assert.equal(sub.setpointFbkN, 10000);
  assert.equal(sub.antiSlipActive, true);

  // Verify snapshot helper populates BMC feedback from simulation axle state
  const sim = new Simulation({ initialSpeedKmh: 80, handlePosition: -100 });
  sim.step(0.05, [10000, 20000, 20000, 20000]);
  const bmc1 = decodeSubBmc(createSubBmcFromSnapshot(sim.snapshot(), 0, { lifeSignal: 1, brakeCmdFbk: true, antiSlipActive: true }));
  assert.equal(bmc1.setpointFbkN, bmc1.actualForceN);
  assert.ok(bmc1.actualForceN > 0 && bmc1.actualForceN < 10000);
});

test('FB60-aligned WSP controller steps 50%->70%->100% relief, waits on BMC feedback, and recovers +25%', () => {
  const wsp = createWspState(22);
  let out;
  // Axle 1 slips (> 5 km/h diff), others roll at 22 m/s
  const slipInput = (bmcFb0) => ({
    running: true,
    dtSec: 0.03,
    wheelSpeedMps: [18, 22, 22, 22],
    brakeDemandN: 20000,
    bmcSetFbN: [bmcFb0, 20000, 20000, 20000],
  });

  // First tick enters stage 1 relief (50% relief -> usAx = 50)
  out = stepWspController(wsp, slipInput(20000));
  assert.equal(out.usAx[0], 50);
  assert.equal(out.usAx[1], 100);

  // After 150 ms hold (5 x 30 ms), next tick enters stage 2 (70% relief -> usAx = 30)
  for (let i = 0; i < 5; i++) out = stepWspController(wsp, slipInput(10000));
  assert.equal(out.usAx[0], 30);

  // After another 150 ms hold, enters stage 3 (100% relief -> usAx = 0)
  for (let i = 0; i < 5; i++) out = stepWspController(wsp, slipInput(6000));
  assert.equal(out.usAx[0], 0);

  // After stage 3 hold expires, enters heavy slip
  for (let i = 0; i < 5; i++) out = stepWspController(wsp, slipInput(5000));
  assert.equal(out.heavySlip[0], true);
  assert.equal(out.usAx[0], 0);

  // If BMC setpoint feedback hasn't dropped to 0 (e.g. still 5000 N > 500 N tol), stays at 0 even after 1.2 s
  for (let i = 0; i < 40; i++) out = stepWspController(wsp, slipInput(5000));
  assert.equal(out.usAx[0], 0);

  // Once BMC setpoint feedback reaches 0 N, waits 1000 ms (34 x 30 ms) then recovers +25% per 150 ms
  for (let i = 0; i < 39; i++) out = stepWspController(wsp, slipInput(0));
  assert.equal(out.usAx[0], 25);
});

test('ScbBmcBridge and MockVcuBoard complete dual-channel UDP closed loop and server supports wsp mode', async () => {
  const app = createSimulationServer({ tickMs: 5, broadcastMs: 50 });
  try {
    await app.listen({ port: 0, host: '127.0.0.1' });
    await app.command({ type: 'selectController', source: 'software', softwareMode: 'wsp' });
    await app.command({ type: 'configure', config: { handlePosition: -100 } });

    const deadline = Date.now() + 1500;
    while (!app.state().bridge.receiving && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const snap = app.state().bridge;
    assert.equal(snap.protocol, 'trdp-scb-bmc');
    assert.equal(snap.receiving, true);
    assert.ok(snap.scb.tx > 0);
    assert.ok(snap.bmc.tx > 0 && snap.bmc.rx > 0);

    await app.command({ type: 'start' });
    await new Promise(resolve => setTimeout(resolve, 120));
    const after = app.state();
    assert.ok(after.snapshot.time > 0.05);
    assert.ok(after.snapshot.axles[0].brakeForceN > 0);
  } finally {
    await app.close();
  }
});

test('ScbBmcBridge pauses on BMC command timeout', async () => {
  const sim = new Simulation({ initialSpeedKmh: 80, handlePosition: -100 });
  let faulted = '';
  const vcu = createMockVcuBoard({ port: 0, mode: 'wsp', getBrakeDemandN: () => 20000, getRunning: () => true });
  const bridge = new ScbBmcBridge({ getSnapshot: () => sim.snapshot(), onFault: msg => { faulted = msg; } });
  try {
    const addr = await vcu.listen();
    await bridge.connect({ host: '127.0.0.1', scbRemotePort: addr.port, bmcRemotePort: addr.port, scbCycleMs: 20, bmcCycleMs: 20, scbTimeoutMs: 60, bmcTimeoutMs: 60 }, { bindAddress: '127.0.0.1' });
    const deadline = Date.now() + 1000;
    while (!bridge.isReady() && Date.now() < deadline) await new Promise(r => setTimeout(r, 15));
    assert.equal(bridge.isReady(), true);
    await vcu.close();
    await new Promise(r => setTimeout(r, 120));
    assert.equal(bridge.isReady(), false);
    assert.match(faulted, /超时/);
  } finally {
    await bridge.disconnect();
    await vcu.close();
  }
});

test('IEC 61375-2-3 40-byte TRDP PD header encodes BE fields, LE headerFcs, and 4-byte padding', () => {
  const payload = encodePubBmc({ lifeSignal: 12, brakeCmd: true, setValN: [15000, 15000, 15000, 15000], usAx: [100, 50, 100, 100] });
  assert.equal(payload.length, PUB_BMC_SIZE); // 51 bytes -> padded to 52 on wire
  const frame = encodeTrdpPdFrame({ comId: COM_IDS.PUB_BMC1, payload, sequenceCounter: 99, etbTopoCnt: 1, opTrnTopoCnt: 2 });
  assert.equal(frame.length, TRDP_HEADER_SIZE + 52);
  assert.equal(frame.readUInt32BE(0), 99);
  assert.equal(frame.readUInt16BE(4), TRDP_PROTOCOL_VERSION);
  assert.equal(frame.readUInt16BE(6), TRDP_MSG_TYPE_PD); // 0x5064 'Pd'
  assert.equal(frame.readUInt32BE(8), COM_IDS.PUB_BMC1);
  assert.equal(frame.readUInt32BE(20), PUB_BMC_SIZE);
  // headerFcs at bytes 36..39 must be Little-Endian CRC-32 of bytes 0..35
  assert.equal(frame.readUInt32LE(36), crc32(frame, 0, 36));

  const decoded = decodeTrdpPdFrame(frame);
  assert.equal(decoded.sequenceCounter, 99);
  assert.equal(decoded.comId, COM_IDS.PUB_BMC1);
  assert.equal(decoded.etbTopoCnt, 1);
  assert.equal(decoded.opTrnTopoCnt, 2);
  assert.equal(decoded.payload.length, PUB_BMC_SIZE);
  assert.deepEqual(decodePubBmc(decoded.payload).effectiveForcesN, [15000, 7500, 15000, 15000]);

  // Corrupted headerFcs and unexpected msgType are rejected
  const badFcs = Buffer.from(frame);
  badFcs[36] ^= 0x01;
  assert.throws(() => decodeTrdpPdFrame(badFcs), /headerFcs/);
  const badType = encodeTrdpPdFrame({ comId: COM_IDS.PUB_BMC1, payload, msgType: 0x5072 });
  assert.throws(() => decodeTrdpPdFrame(badType), /msgType/);

  assert.equal(isMulticastIpv4('239.255.0.0'), true);
  assert.equal(isMulticastIpv4('127.0.0.1'), false);
});

test('ScbBmcBridge supports shared-port TRDP PD multicast loopback and ignores own SUB_* echoes', async () => {
  const sim = new Simulation({ initialSpeedKmh: 80, handlePosition: -100 });
  const mcastGroup = '239.255.0.17';
  const vcu = createMockVcuBoard({
    port: 0,
    mode: 'wsp',
    framing: 'trdp-pd',
    multicastGroup: mcastGroup,
    multicastInterface: '127.0.0.1',
    multicastLoopback: true,
    replyHost: mcastGroup,
    getBrakeDemandN: () => 20000,
    getRunning: () => true,
  });
  const bridge = new ScbBmcBridge({ getSnapshot: () => sim.snapshot() });
  try {
    const addr = await vcu.listen();
    // Share the exact same port as VCU over multicast (like TRDP port 17224)
    await bridge.connect({
      host: mcastGroup,
      scbRemotePort: addr.port,
      scbLocalPort: addr.port,
      bmcRemotePort: addr.port,
      bmcLocalPort: addr.port,
      scbCycleMs: 20,
      bmcCycleMs: 20,
      scbTimeoutMs: 120,
      bmcTimeoutMs: 120,
      framing: 'trdp-pd',
      multicastGroup: mcastGroup,
      multicastInterface: '127.0.0.1',
      multicastLoopback: true,
      reuseAddr: true,
    });
    const deadline = Date.now() + 1500;
    while (!bridge.isReady() && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
    const snap = bridge.snapshot();
    assert.equal(snap.framing, 'trdp-pd');
    assert.equal(snap.multicastGroup, mcastGroup);
    assert.equal(snap.receiving, true);
    assert.equal(snap.scb.invalid, 0);
    assert.equal(snap.bmc.invalid, 0);
    assert.ok(snap.bmc.rx > 0);
    assert.ok(snap.scb.rx > 0);
  } finally {
    await bridge.disconnect();
    await vcu.close();
  }
});
