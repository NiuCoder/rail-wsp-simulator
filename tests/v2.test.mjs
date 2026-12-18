import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {FB60_01,FB60_02} from '../src/v2.generated.mjs';
import {createV2Board} from '../src/v2-board.mjs';
import {reentryCase} from '../src/v2-cases.mjs';
import {Simulation} from '../src/physics.mjs';
import {createSimulationServer} from '../server/index.mjs';

test('V2 detection and control match the prior 1233-scan ST branch replay', () => {
  const rows = readFileSync(new URL('../output/V2-WSP/traces.csv',import.meta.url),'utf8').trim().split(/\r?\n/).slice(1);
  assert.equal(rows.length,1233);
  let d,c;
  for (const row of rows) {
    const [ms,ref,wheel,valid,fb,...expected]=row.split(',').slice(1).map(Number);
    if (!ms) { d=FB60_01(); c=FB60_02(); }
    Object.assign(d,{rRefSpd:ref,xRefSpdVld:true,xAxVld1:!!valid,rAxSpd1:wheel});
    d.scan();
    Object.assign(c,{rRefSpd:ref,xAxSlipFlag1:d.xAxSlipFlag1,uiBrkSetVal1:200,uiAxBrkSetFb1:fb});
    c.scan();
    assert.deepEqual([d.xAxSlipFlag1,c.usAxis1BrkRatio1,c.xHeavySlip1,c.xHeavyRecover1,
      c.xAxHeavySlip1,c.xAxReliefFbFault1,c.xAxWSPActive1].map(Number),expected,row);
  }
});

function run(config,end,check) {
  const s = new Simulation({handlePosition:-100,...config}), b = createV2Board();
  for(let t=0;t<=end;t++){
    const f=b.command(s);
    if (t%30===0) check(t,s.snapshot(),b.diagnostics,f);
    s.step(.001,f);
  }
}

test('reentry with physically integrated wheel speeds and one-scan command lag',()=>{
  run(reentryCase,4200,(t,s,d,f)=>{
    if (t===3990) assert.equal(s.axles[0].state,'rolling');
    if (t===4110) assert.equal(d.ratios[0],25);
    if (t===4140) {
      assert.equal(d.flags[0],true);
      assert.equal(d.increases.at(-1).again,true);
      assert.equal(s.axles[0].state,'sliding');
      assert.equal(d.ratios[0],50);
      assert.equal(f[0],5000);
    }
    if(t===4170) assert.equal(f[0],10000);
    if(t===4200) assert(s.axles[0].brakeForceN>7500 && s.axles[0].brakeForceN<7700);
  });
});
test('V2 does not see vehicle truth during synchronous lock',()=>{
  run({scenario:'all'},2700,(t,s,d)=>{
    if(t===2700){
      assert(s.speedKmh>60 && s.axles.every(a=>a.state==='locked'));
      assert.equal(d.referenceKmh,0);
      assert.deepEqual(d.flags,[false,false,false,false]);
    }
  });
});
test('V2 server resets SIL and switching to hardware never enables SIL commands',async t=>{
  const app=createSimulationServer();
  t.after(()=>app.close());
  await app.command({type:'selectController',source:'software',softwareMode:'v2'});
  await app.command({type:'reset',config:{handlePosition:-100}});
  await app.command({type:'start'});
  await new Promise(resolve=>setTimeout(resolve,70));
  const state=await app.command({type:'pause'});
  assert.equal(state.snapshot.axles[0].brakeTargetN,20000);
  assert.equal(state.bridge.protocol,'sil');
  assert.equal((await app.command({type:'reset'})).demo,undefined);
  await app.command({type:'selectController',source:'hardware'});
  await assert.rejects(app.command({type:'start'}),/UDP/);
});

test('V2 fault inputs affect sensors only, never replace wheel motion',()=>{
  const s = new Simulation({handlePosition:-100}), b = createV2Board();
  for(let t=0;t<=3480;t++){
    const f=b.command(s,t>=2100?{invalid:[true],feedbackN:[20000]}:undefined);
    s.step(.001,f);
  }
  assert.equal(b.diagnostics.faults[0],true);
  assert.equal(b.diagnostics.flags[0],true);
  assert.equal(s.snapshot().axles[0].state,'rolling');
});
