import test from 'node:test';
import assert from 'node:assert/strict';
import {BmcFault} from '../server/bmc-fault.mjs';
import {Simulation} from '../src/physics.mjs';
import {FB60_02} from '../src/v2.generated.mjs';
import {createSimulationServer} from '../server/index.mjs';
import {ScbBmcBridge} from '../server/scb-bmc-bridge.mjs';
import {createSubBmcFromSnapshot,encodePubBmc,decodeSubBmc,encodeSubBmc,encodeTrdpPdFrame} from '../server/trdp-protocol.mjs';
import {analyse,ethernet} from '../scripts/hil-samples.mjs';
import {prepareInputs,encodeInputs} from '../server/hil-inputs.mjs';

test('parked LCU baseline must not report standstill during motion',()=>{
  const base=prepareInputs({cab:1,framing:'trdp-pd'},'127.0.0.1');
  base[1][28]=255;
  assert.equal(encodeInputs(base,1,0,1,'BE',false)[1][1][28],254);
  assert.equal(encodeInputs(base,1,0,1,'BE',true)[2][1][28],1);
});

test('V2 generated FB60_02 uses setpoint feedback, including the 500 N boundary, not actual force',()=>{
  for(const value of [0,490,500,510,1000]){
    const ctrl=FB60_02();
    Object.assign(ctrl,{rRefSpd:1000,uiBrkSetVal2:200,xAxSlipFlag2:true});
    const fault=new BmcFault({axis:2,mode:'setpoint',valueN:value},0);
    const fb=decodeSubBmc(encodeSubBmc({actualForceN:10000,...fault.feedback(1)}));
    ctrl.uiAxBrkSetFb2=fb.setpointFbkRaw;
    let heavy,decision;
    for(let i=0;i<100;i++){
      ctrl.scan();
      if(ctrl.xHeavySlip2)heavy??=i;
      if(ctrl.xAxReliefFbFault2 || ctrl.xHeavyRecover2){decision=i;break;}
    }
    assert.equal((decision-heavy)*30,1020);
    assert.equal(ctrl.xAxReliefFbFault2,value>500);
    assert.equal(ctrl.xHeavyRecover2,value<=500);
  }
});

test('mechanical hold and delay use plant time, release other axles and leave the board command intact',()=>{
  for (const mode of ['hold','delay']) {
    const sim=new Simulation();
    const fault=new BmcFault({axis:2,mode,delayMs:1200},0);
    const apply=target=>{
      const a=Array(4).fill(target);
      fault.apply(a,sim);
      sim.step(.001,a);
    };
    for(let i=0;i<300;i++)apply(10000);
    const old=sim.axles[1].brakeForceN;
    assert.ok(old>7000);
    for(let i=0;i<1200;i++)apply(0);
    assert.equal(sim.axles[1].brakeForceN,old);
    assert.ok(sim.axles[0].brakeForceN<1);
    const read = () => decodeSubBmc(createSubBmcFromSnapshot(sim.snapshot(),1,{feedback:fault.feedback(1)}));
    assert.equal(read().setpointFbkN,Math.round(old/10)*10);
    assert.equal(read().brakeActValid,true);
    apply(0);
    assert.equal(sim.axles[1].brakeForceN<old,mode==='delay');
    assert.equal(read().setpointFbkN,read().actualForceN);
  }
});

test('11301–11304 report intermediate execution samples during full release',()=>{
  const sim=new Simulation();
  sim.step(1,Array(4).fill(20000));
  let last=20000;
  for(let i=0;i<40;i++){
    const snap=sim.step(.03,[0,0,0,0]);
    for(let axis=0;axis<4;axis++){
      const fb=decodeSubBmc(createSubBmcFromSnapshot(snap,axis));
      assert.equal(fb.setpointFbkN,Math.round(snap.axles[axis].brakeForceN/10)*10);
      assert.ok(fb.setpointFbkN<=last);
      if(i===0)assert.ok(fb.setpointFbkN>0 && fb.setpointFbkN<20000);
      last=fb.setpointFbkN;
    }
  }
  assert.equal(last,0);
});

test('BMC fault changes only selected feedback bytes, 20100 does not authorize motion',()=>{
  const s=new Simulation();
  s.step(.001,[10000,10000,10000,10000]);
  const b=new ScbBmcBridge({getSnapshot:()=>s.snapshot()});
  const frames=[];
  b.framePacket=(id,p)=>p;
  b.bmcSocket={send:p=>frames.push(decodeSubBmc(p))};
  b.bmc.connected=true;
  const v=Buffer.alloc(70);v[2]=26;v[51]=16;
  b.receiveShared(encodeTrdpPdFrame({comId:20100,payload:v}));
  assert.equal(b.snapshot().vcu.cabs,2);
  assert.equal(b.snapshot().vcu.brake,true);
  assert.equal(b.isReady(),false);
  for(const mode of ['actual','setpoint','invalid']){
    frames.length=0;
    b.injection=new BmcFault({axis:2,mode,valueN:510},0);
    b.tickBmc();
    const [a,c]=frames;
    assert.equal(c.actualForceN,mode==='actual'?510:a.actualForceN);
    assert.equal(c.setpointFbkN,mode==='setpoint'?510:a.actualForceN);
    assert.equal(c.brakeActValid,mode!=='invalid');
    assert.equal(a.brakeActValid,true);
    assert.equal(s.axles[1].brakeForceN,s.axles[0].brakeForceN);
  }
  b.restartSession();
  assert.equal(b.snapshot().injection,null);
  assert.equal(b.snapshot().vcu,null);
});

test('reject invalid settings and software-mode injection',async()=>{
  for(const f of [{axis:5},{mode:'unknown'},{delayMs:-1},{valueN:501}])
    assert.throws(()=>new BmcFault({axis:2,mode:'hold',...f},0));
  const app=createSimulationServer();
  try{await assert.rejects(app.command({type:'bmcFault',fault:{axis:2,mode:'hold'}}),/外部 TRDP/);}
  finally{await app.close();}
});

test('candidate requires live mechanical peripherals and active cab, comparison preserves both interpretations',()=>{
  const base=prepareInputs({cab:1,framing:'trdp-pd'},'127.0.0.1');
  const samples=[];
  const add=(ms,comId,payload)=>samples.push({ms,comId,payload,ip:'127.0.0.1'});
  for(const life of [1,2]){
    const t=life*30;
    const v=Buffer.alloc(70);v[1]=life;v[2]=21;v[51]=8;
    for(const [id,b] of encodeInputs(base,1,0,life,'BE'))add(t,id,b);
    add(t,20100,v);
    add(t,21301,encodePubBmc({lifeSignal:life}));
  }
  assert.ok(analyse(samples).baseline);
  assert.equal(analyse(samples.filter(x=>x.comId!==10902)).baseline,undefined);
  samples[12].payload[2]=17;
  assert.equal(analyse(samples).baseline,undefined);
  samples[12].payload[2]=21;
  add(90,21301,encodePubBmc({lifeSignal:3,brakeCmd:true,setValN:[20000],usAx:[50]}));
  add(92,11301,encodeSubBmc({lifeSignal:3,setpointFbkN:10000}));
  assert.deepEqual(analyse(samples).rows[0].slice(8,12),[2000,20000,1000,10000]);
  samples[7].ip='192.0.2.2';
  assert.equal(analyse(samples).baseline,undefined);
  const packet=Buffer.alloc(50);
  packet.writeUInt16BE(0x8100,12);packet.writeUInt16BE(0x800,16);packet[18]=69;packet[27]=17;
  packet.writeUInt16BE(17224,40);packet.writeUInt16BE(12,42);
  assert.equal(ethernet(packet).data.length,4);
});

test('FB60_02 evaluates executed force at the heavy-slip check after delayed release',()=>{
  for(const delayMs of [0,300,1200]){
    const sim=new Simulation();
    sim.step(1,Array(4).fill(20000));
    const ctrl=FB60_02();
    Object.assign(ctrl,{rRefSpd:1000,uiBrkSetVal2:200,xAxSlipFlag2:true});
    const fault=delayMs ? new BmcFault({axis:2,mode:'delay',delayMs},sim.time) : null;
    let heavy,decision;
    for(let i=0;i<100;i++){
      const frame=createSubBmcFromSnapshot(sim.snapshot(),1,{feedback:fault?.feedback(1)});
      ctrl.uiAxBrkSetFb2=decodeSubBmc(frame).setpointFbkRaw;
      ctrl.scan();
      if(ctrl.xHeavySlip2)heavy??=i;
      if(ctrl.xAxReliefFbFault2 || ctrl.xHeavyRecover2){decision=i;break;}
      // Isolate full release from the preceding partial relief stages.
      if(heavy!==undefined)for(let j=0;j<30;j++){
        const targets=[0,0,0,0];
        fault?.apply(targets,sim);
        sim.step(.001,targets);
      }
    }
    assert.equal((decision-heavy)*30,1020);
    assert.equal(ctrl.xAxReliefFbFault2,delayMs===1200);
    assert.equal(ctrl.xHeavyRecover2,delayMs!==1200);
  }
});
