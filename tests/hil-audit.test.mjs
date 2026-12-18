import test from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import {once} from 'node:events';
import {setTimeout as wait} from 'node:timers/promises';
import {Simulation} from '../src/physics.mjs';
import {ScbBmcBridge} from '../server/scb-bmc-bridge.mjs';
import {BmcFault} from '../server/bmc-fault.mjs';
import {createSimulationServer} from '../server/index.mjs';
import {encodeTrdpPdFrame,decodeTrdpPdFrame,encodePubBmc,decodeSubBmc} from '../server/trdp-protocol.mjs';
import {HilAudit} from '../server/hil-audit.mjs';

const host='127.0.0.1';
function packet(seq,life,force,cut=false){
  const payload=encodePubBmc({lifeSignal:life,brakeCmd:true,setValN:Array(4).fill(force),
    wspActive:true,slipFlag:[false,true,false,false],reliefCut:[false,cut,false,false]});
  payload.writeUInt16BE(23,28);
  return encodeTrdpPdFrame({comId:21301,sequenceCounter:seq,payload});
}
function fixture(){
  const sim=new Simulation();
  const bridge=new ScbBmcBridge({getSnapshot:()=>sim.snapshot()});
  bridge.enableAudit(()=>({time:sim.time,running:true}));
  bridge.config.forceMode='direct';
  bridge.bmc.connected=true;
  const fb=[];
  bridge.bmcSocket={send:buf=>fb.push(decodeSubBmc(decodeTrdpPdFrame(buf).payload))};
  return {bridge,sim,fb};
}

test('21301 sequence rollback, source change and replay cannot undo release or refresh watchdog',()=>{
  const {bridge:b}=fixture();
  b.receiveShared(packet(10,10,20000),host);
  b.receiveShared(packet(12,12,0),host);
  const at=b.lastBmcRxAt;
  b.receiveShared(packet(11,11,15000),host);
  b.receiveBmc(packet(13,11,15000),host);
  b.receiveShared(packet(12,12,15000),host);
  b.receiveShared(packet(13,13,15000),'127.0.0.2');
  assert.deepEqual(b.forces,[0,0,0,0]);
  assert.equal(b.lastBmcRxAt,at);
  const c=b.channels.stats[21301];
  assert.deepEqual([c.accepted,c.gaps,c.late,c.duplicate,c.foreign],[2,1,2,1,1]);
  assert.equal(b.audit.samples(0).rows.length,2);
  assert.equal(b.audit.samples(0).rows[0].sample.output.slipRatePct[1],23);
  b.restartSession();
  assert.equal(b.isReady(),false);
  b.receiveShared(packet(0xffffffff,65535,1000),host);
  b.receiveShared(packet(0,0,2000),host);
  assert.equal(b.forces[0],2000);
  b.config.sourceIp=host;
  b.receiveShared(packet(1,1,0),'127.0.0.2');
  assert.equal(b.forces[0],2000);
});

test('BMC execution: cut requires explicit acknowledgement, isolation independently releases only one axle',()=>{
  const {bridge:b,sim,fb}=fixture();
  b.receiveShared(packet(1,1,10000,true),host);
  sim.step(.1,b.command(sim));
  b.tickBmc();
  assert.deepEqual(fb.map(a=>a.antiSlipActive),[false,true,false,false]);
  assert.ok(fb.every(a=>!a.antiSlipOff));
  assert.throws(()=>b.setExecution(1,'confirm'));
  b.setExecution(2,'confirm');
  assert.throws(()=>b.setExecution(2,'restore'));
  assert.equal(b.command(sim)[1],10000);
  b.setExecution(2,'isolate');
  assert.deepEqual(b.command(sim),[10000,0,10000,10000]);
  sim.step(.03,b.command(sim));
  b.tickBmc();
  assert.ok(fb[5].antiSlipOff && fb[5].brakeIsolated && !fb[5].antiSlipActive);
  assert.ok(fb[5].actualForceN>0 && fb[5].actualForceN<fb[1].actualForceN);
  b.receiveShared(packet(2,2,10000),host);
  b.setExecution(2,'restore');
  assert.equal(b.command(sim)[1],0);
  b.setExecution(2,'reconnect');
  assert.equal(b.command(sim)[1],10000);
  b.injection=new BmcFault({axis:2,mode:'hold'},sim.time);
  b.receiveShared(packet(3,3,0),host);
  sim.step(.001,b.command(sim));
  b.tickBmc();
  assert.ok(fb[9].brakeNotReleased && !fb[9].antiSlipOff && !fb[9].brakeIsolated);
  assert.equal(fb[9].actualForceN,fb[9].setpointFbkN);
  assert.ok(!fb[8].brakeNotReleased);
});

test('bounded frame window records overwrite counts, immutable timestamps and cursor order',()=>{
  const a=new HilAudit(()=>({time:1,running:true}));
  for(let i=0;i<60005;i++)a.push({sample:i});
  assert.equal(a.first,6);
  assert.equal(a.rows.length,60000);
  assert.deepEqual(a.samples(60003).rows.map(r=>r.n),[60004,60005]);
  assert.equal(a.samples(0).rows.length,400);
});

test('UDP pause invalidates timing through resume, reset re-arms, export includes TX/RX and interruptions',async()=>{
  const app=createSimulationServer();
  const sock=dgram.createSocket('udp4');
  sock.bind(0,host);await once(sock,'listening');
  let seq=0;
  sock.on('message',(buf,p)=>{
    if(decodeTrdpPdFrame(buf).comId===11301)sock.send(packet(++seq,seq,10000),p.port,host);
  });
  try{
    const {port}=await app.listen({port:0});
    const api='http://'+host+':'+port+'/api/hil/';
    const until=async fn=>{for(let i=0;i<100;i++){if(fn())return;await wait(10);}assert.fail('timeout');};
    await app.command({type:'selectController',source:'hardware'});
    await app.command({type:'connectScbBmc',trdp:{host,scbRemotePort:sock.address().port,bmcRemotePort:sock.address().port}});
    await until(()=>app.state().bridge.receiving);
    await app.command({type:'start'});
    await until(()=>app.state().brakeRuns.current);
    await app.command({type:'pause'});
    assert.ok(app.state().brakeRuns.history[0].invalid);
    assert.equal(app.state().brakeRuns.history[0].status,'中断');
    await app.command({type:'start'});
    await until(()=>app.state().brakeRuns.current);
    assert.ok(app.state().brakeRuns.current.invalid);
    await app.command({type:'reset'});
    assert.equal(app.state().bridge.audit.invalid,false);
    await until(()=>app.state().bridge.receiving);
    await app.command({type:'disconnectUdp'});
    const frames=(await (await fetch(api+'frames')).text()).trim().split('\n').map(s=>JSON.parse(s));
    assert.ok(frames.some(r=>r.dir==='tx' && r.id===10810));
    assert.ok(frames.some(r=>r.event==='人工暂停' && r.invalid));
    assert.ok(frames.some(r=>r.dir==='rx' && r.sample.output.setValN[0]===10000));
    const data=await (await fetch(api+'samples')).json();
    assert.equal(data.rows.at(-1).epoch,2);
    assert.ok(!data.rows.at(-1).hex);
  }finally{await app.close();sock.close();}
});
