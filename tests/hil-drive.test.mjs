import test from 'node:test';
import assert from 'node:assert/strict';
import {decodePcu,tractionTargets,pcuFeedback,BrakeRuns} from '../server/hil-drive.mjs';
import {encodeInputs,prepareInputs} from '../server/hil-inputs.mjs';
import {Simulation} from '../src/physics.mjs';
import {ScbBmcBridge} from '../server/scb-bmc-bridge.mjs';
import {encodeTrdpPdFrame,encodePubBmc} from '../server/trdp-protocol.mjs';

function command(life,drive=1,raw=11000){
  const p=Buffer.alloc(50);
  p.writeUInt16BE(life);
  p[2]=drive;
  p[3]=p[4]=p[9]=p[10]=1;
  p.writeInt16BE(raw,5);p.writeInt16BE(raw,7);
  return p;
}

test('21001 gates each bogie by direction, validity, signed torque, cut and command',()=>{
  const p=command(1);
  const calc=()=>tractionTargets(decodePcu(p,'BE'),1,1,.42);
  const n=11000*6.2941*.975/8.4;
  assert.ok(calc().every(v=>Math.abs(v-n)<1e-6));
  p[9]=0; assert.deepEqual(calc().slice(0,2),[0,0]);
  p[4]=9; assert.ok(calc().every(v=>v===0));
  p[9]=1;p[4]=1;p[2]=3;assert.ok(calc().every(v=>v===0));
  p[2]=1;p.writeInt16BE(-400,7);assert.deepEqual(calc().slice(2),[0,0]);
  assert.ok(tractionTargets(decodePcu(p,'BE'),2,1,.42).every(v=>!v));
  p[3]=2;assert.ok(tractionTargets(decodePcu(p,'BE'),2,1,.42)[0]>0);
  p.writeInt16LE(1000,5);assert.equal(decodePcu(p,'LE').bogies[0].raw,1000);
  assert.throws(()=>decodePcu(Buffer.alloc(49),'BE'));
});

test('LCU input bits and live PCU feedback preserve unrelated bits',()=>{
  const frames=prepareInputs({freeDrive:true,cab:0,framing:'trdp-pd'},'127.0.0.1');
  frames[1][4]=255;
  const f=encodeInputs(frames,2,100,1,'BE',true,-1);
  assert.equal(f[1][1][4],248);
  assert.equal(f[2][1][4],5);
  const cmd=decodePcu(command(1),'BE');
  const sim=new Simulation({initialSpeedKmh:0});
  const frame=f[3][1];
  const snap=sim.step(.03,[0,0,0,0],tractionTargets(cmd,1,1,.42));
  pcuFeedback(frame,0,cmd,snap,'BE');
  assert.equal(frame.readInt16BE(5),11000);
  assert.equal(frame[7],11);
  assert.equal(frame[44]&1,1);
  assert.ok(frame.readInt16BE(11)>0 && frame.readInt16BE(11)<11000);
});

test('driver desk interlock, timeout, duplicate packet and 20601 indications',()=>{
  const s=new Simulation({initialSpeedKmh:0});
  const b=new ScbBmcBridge({getSnapshot:()=>s.snapshot()});
  b.direction=0;b.config.cab=0;b.bmc.connected=true;
  b.setDesk(1,0);b.setDesk(1,1);
  assert.throws(()=>b.setDesk(2,0));
  s.configure({handlePosition:100});assert.throws(()=>b.setDesk(1,0));
  const rx=(comId,payload,sequenceCounter)=>b.receiveShared(encodeTrdpPdFrame({comId,payload,sequenceCounter}));
  rx(21301,encodePubBmc({lifeSignal:1}),1);assert.ok(!b.isReady());
  rx(21001,command(1),1);assert.ok(b.isReady());
  rx(21001,command(2,0),0);assert.equal(b.pcu.life,1);
  s.configure({handlePosition:0});b.setDesk(1,0);b.setDesk(1,1);
  assert.ok(b.isReady());assert.deepEqual(b.traction(s),[0,0,0,0]);
  b.pcu.at-=100;
  rx(21001,command(1),1);assert.ok(!b.isReady());assert.equal(b.snapshot().pcu,null);
  rx(21001,command(1),2);assert.ok(b.isReady());
  const h=Buffer.alloc(600);h[199]=2;h[175]=16;h[412]=1;h[138]=2;h[150]=2;
  rx(20601,h,1);
  assert.equal(b.snapshot().hmi.online[6],true);
  assert.ok(b.snapshot().hmi.lcuEnable && b.snapshot().hmi.lcuEnableValid);
  assert.equal(b.snapshot().hmi.blocks,2);
  assert.deepEqual(b.snapshot().hmi.off,[false,true,false,false]);
});

test('manual start, coast and stop from 80 km/h only through VCU commands',()=>{
  const sim=new Simulation({initialSpeedKmh:0,scenario:'dry',handlePosition:100});
  const log=new BrakeRuns();
  const step=(pcu,brakeCmd=false,force=0)=>{
    const effectiveForcesN=Array(4).fill(force);
    const out={effectiveForcesN,brakeCmd};
    log.begin(sim,out);
    const snap=sim.step(.001,effectiveForcesN,tractionTargets(pcu,1,1,sim.config.radius));
    log.update(snap,out,.001);
  };
  const idle=decodePcu(command(1,0,0),'BE'),drive=decodePcu(command(2),'BE');
  for(let i=0;i<200;i++)step(idle);
  assert.equal(sim.speed,0);
  for(let i=0;i<60000 && sim.speed*3.6<80;i++)step(drive);
  assert.ok(sim.speed*3.6>=80);
  sim.configure({handlePosition:0});
  for(let i=0;i<800;i++)step(idle);
  assert.equal(log.current,null);
  sim.configure({handlePosition:-100});
  const start=sim.distance;
  step(idle,true,16000);
  for(let i=0;i<150;i++)step(idle,true,0);
  assert.equal(log.history.length,0);
  for(let i=0;i<40000&&!sim.snapshot().stopped;i++)step(idle,true,16000);
  assert.equal(log.history.length,1);
  const r=log.history[0];
  assert.equal(r.status,'停车');assert.equal(r.distance,sim.distance-start);
  assert.ok(r.start>10 && r.initialKmh>79 && r.endKmh<.01);
  sim.configure({handlePosition:100});
  for(let i=0;i<1500;i++)step(drive);
  step(idle,true,16000);step(idle);
  assert.equal(log.history[0].status,'撤销制动');
  assert.equal(log.history[0].id,2);assert.equal(log.history[1],r);
  assert.ok(log.history[0].position>=r.position+r.distance);
});
