import test from 'node:test';
import assert from 'node:assert/strict';
import { INPUT_IDS, prepareInputs, encodeInputs } from '../server/hil-inputs.mjs';
import { ScbBmcBridge } from '../server/scb-bmc-bridge.mjs';
import { decodeSubBmc, createSubBmcFromSnapshot, decodePubBmc, encodePubBmc } from '../server/trdp-protocol.mjs';

const cfg = { framing: 'trdp-pd', cab: 1 };

test('V2 input profile requires five full mechanical baseline frames off loopback', () => {
  assert.equal(prepareInputs({}, '192.0.2.1'), null);
  assert.throws(() => prepareInputs(cfg, '192.0.2.1'), /基准帧/);
  const inputFrames = Object.fromEntries(INPUT_IDS.map(id => [id,'00'.repeat(100)]));
  const opts = {...cfg,inputFrames};
  inputFrames[10901] = '80' + '00'.repeat(99);
  inputFrames[11002] = '00'.repeat(45) + '80' + '00'.repeat(54);
  assert.throws(() => prepareInputs(opts,'192.0.2.1'), /电制动/);
  inputFrames[11002] = '00'.repeat(99);
  assert.throws(() => prepareInputs(opts,'192.0.2.1'), /11002/);
  inputFrames[11002] += '00';
  inputFrames[10901] = '00'.repeat(5) + 'e3' + '00'.repeat(94);
  const base = prepareInputs(opts,'192.0.2.1');
  assert.equal(encodeInputs(base,1,-100,1,'BE')[1][1][5],0xe3);
});

test('both cabs encode active-low brake, idle, traction, pulse level and life', () => {
  const base = prepareInputs(cfg,'127.0.0.1');
  for (const cab of [1,2]) for (const endian of ['BE','LE']) {
    for (const [handle,pwm,bits] of [[-100,9000,0],[-50,5000,0],[0,1000,24],[100,9000,20]]) {
      const frames = encodeInputs(base,cab,handle,1234,endian,false,1);
      assert.deepEqual(frames.map(([id])=>id),[10800,10901,10902,11001,11002]);
      const read = 'readUInt16'+endian;
      for (const [id,b] of frames) {
        assert.equal(b.length,100);
        assert.equal(b[read](id===10800?66:0),1234);
      }
      const a=frames[cab][1], b=frames[3-cab][1];
      assert.equal(a[4]&1,1);assert.equal(b[4]&1,0);
      assert.equal(a[5]&28,bits);assert.equal(b[5]&28,16);
      assert.equal(a[6]&1,1);
      assert.equal(frames[0][1][read](cab===1?8:14),pwm);
      assert.equal(frames[0][1][read](cab===1?14:8),1000);
    }
  }
});

test('21301 force contract applies a ratio only once and keeps validity gates', () => {
  const raw = encodePubBmc({brakeCmd:true,setValN:[10000,10000,10000,10000],
    usAx:[50,0,100,50],setValValid:[true,true,true,false]});
  assert.deepEqual(decodePubBmc(raw).effectiveForcesN,[5000,0,10000,0]);
  assert.deepEqual(decodePubBmc(raw,{forceMode:'direct'}).effectiveForcesN,[10000,10000,10000,0]);
  assert.equal(decodePubBmc(raw,{forceMode:'direct',unitN:10}).effectiveForcesN[0],1000);
  raw[2] &= ~4;
  assert.deepEqual(decodePubBmc(raw,{forceMode:'direct'}).effectiveForcesN,[0,0,0,0]);
});

test('21301 protection bits, same life and late sequence, rollover and clearing', () => {
  const bridge = new ScbBmcBridge({getSnapshot:()=>({time:1})});
  const p=encodePubBmc({lifeSignal:65535,forceAx2Release:true,reliefCut:[true,false,true,false],wspActive:true});
  assert.equal(p[25],0x56);
  bridge.applyPubBmc(p,0xffffffff);
  assert.deepEqual(bridge.snapshot().output.reliefCut,[true,false,true,false]);
  bridge.applyPubBmc(p,0);
  bridge.applyPubBmc(encodePubBmc(),0xffffffff);
  assert.equal(bridge.snapshot().stale,1);
  assert.equal(bridge.channels.stats[21301].sameLife,1);
  bridge.applyPubBmc(encodePubBmc(),1);
  assert.deepEqual(bridge.snapshot().protection.map(x=>x.bits),[0,0x56]);
  assert.throws(()=>bridge.applyPubBmc(Buffer.alloc(52)),/51/);

  // Real VCU 34-byte PUB_BMC1 frame packs slip/recover@15, heavy/valid@16, decSlip@17, slipRate@26..33 (no usAx)
  const v02 = Buffer.alloc(34);
  v02.writeUInt16BE(2, 0);
  v02[2] = 0b01111101; // refSpeedValid + brakeCmd + Ax1..4 valid
  v02.writeUInt16BE(4500, 3); // 45.00 km/h
  v02.writeUInt16BE(150, 5);  // 15.0 kN
  v02.writeUInt16BE(120, 7);  // 12.0 kN
  v02.writeUInt16BE(100, 9);  // 10.0 kN
  v02.writeUInt16BE(80, 11);  // 8.0 kN
  v02[15] = 0x05; // Ax1 & Ax3 slipFlag
  v02[16] = 0xf0; // Ax1..4 speedValid
  v02[17] = 0xee; // decInstSlip & decSmSlip bitmask (not usAx!)
  v02[25] = 0x40; // wspActive
  v02.writeUInt16BE(12, 26);  // Ax1 slipRatePct = 12%
  const decoded34 = decodePubBmc(v02, { endian: 'BE', forceMode: 'ratio', unitN: 100, slipDivisor: 1 });
  assert.equal(decoded34.extended, false);
  assert.deepEqual(decoded34.usAx, [100, 100, 100, 100]);
  assert.deepEqual(decoded34.effectiveForcesN, [15000, 12000, 10000, 8000]);
  assert.deepEqual(decoded34.slipFlag, [true, false, true, false]);
  assert.deepEqual(decoded34.decInstSlip, [false, true, true, true]);
  assert.deepEqual(decoded34.decSmSlip, [false, true, true, true]);
  assert.equal(decoded34.wspActive, true);
  assert.equal(decoded34.slipRatePct[0], 12);
  bridge.applyPubBmc(v02, 2);
  assert.equal(bridge.snapshot().protection[0].bits, 0x40);

  // Captured real VCU 34-byte frame regression
  const real34 = decodePubBmc(Buffer.from('a686ff138800a300a300a300a33000fff0ee00000000000000000064002a002a002a', 'hex'),
    { endian: 'BE', forceMode: 'direct', unitN: 100, slipDivisor: 1 });
  assert.equal(real34.refSpeedKmh, 50);
  assert.deepEqual(real34.effectiveForcesN, [16300, 16300, 16300, 16300]);
  assert.deepEqual(real34.usAx, [100, 100, 100, 100]);
  assert.deepEqual(real34.slipRatePct, [100, 42, 42, 42]);
  assert.deepEqual(real34.decInstSlip, [false, true, true, true]);
  assert.deepEqual(real34.decSmSlip, [false, true, true, true]);
});

test('BMC self-test and heavy-slip input can be isolated from simulation state', () => {
  const snap = {axles:[{state:'sliding',brakeForceN:500,brakeTargetN:1000}]};
  const frame = createSubBmcFromSnapshot(snap,0,{slipFeedback:'off',selfTestOK:true});
  assert.equal(frame[8]&2,0);
  assert.equal(decodeSubBmc(frame).selfTestOK,true);
  assert.equal(createSubBmcFromSnapshot(snap,0)[8]&2,2);
  assert.equal(snap.axles[0].state,'sliding');
});
