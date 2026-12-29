import test from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import { performance } from 'node:perf_hooks';
import { Simulation } from '../src/physics.mjs';
import { createSimulationServer } from '../server/index.mjs';
import { Channels } from '../server/hil-audit.mjs';
import { BmcFault } from '../server/bmc-fault.mjs';
import { prepareInputs, encodeInputs } from '../server/hil-inputs.mjs';
import { ScbBmcBridge, wrapComId } from '../server/scb-bmc-bridge.mjs';
import { createSubScbFromSnapshot, decodeSubScb, decodeSubBmc, decodePubBmc,
  encodePubBmc, encodePubScb, encodeTrdpPdFrame, decodeTrdpPdFrame } from '../server/trdp-protocol.mjs';

const host = '127.0.0.1';
const shared = {scbLocalPort:17224, bmcLocalPort:17224};
const frame = (comId,payload,sequenceCounter=1) => encodeTrdpPdFrame({comId,payload,sequenceCounter});
const bmc = (seq,life=seq) => frame(21301,encodePubBmc({lifeSignal:life}),seq);

// Exercise connect, timers and packet handlers without binding a network interface.
function sockets(t) {
  const list = [];
  t.mock.method(dgram,'createSocket',()=>{
    const socket = Object.assign(new EventEmitter(), {
      memberships: [],
      sent: [],
      multicastIf: null,
      ttl: null,
      bind() { this.emit('listening'); }, address:()=>({port:17224}),
      addMembership(group, iface){ this.memberships.push({group, iface: iface ?? null}); },
      setMulticastInterface(iface){ this.multicastIf = iface; },
      setMulticastTTL(ttl){ this.ttl = ttl; },
      setMulticastLoopback(value){ this.loopback=value; },
      send(buf,port,ip,done){ this.sent.push({comId: buf.length>=12 ? buf.readUInt32BE(8) : null, port, ip}); done?.(); },
      close(done){ done?.(); },
    });
    list.push(socket);
    return socket;
  });
  return list;
}

function fixture(t) {
  const sim = new Simulation();
  const faults = [];
  const bridge = new ScbBmcBridge({getSnapshot:()=>sim.snapshot(),onFault:m=>faults.push(m)});
  t.after(()=>bridge.disconnect());
  return {bridge,sim,faults};
}

test('transport replay and half-range rollback precede bounded same-life acceptance',()=>{
  const c = new Channels();
  const accept = (seq,life) => c.accept(21301,seq,life,host);
  assert.equal(accept(0xffffffff,65535),'ok');
  assert.equal(accept(0,65535),'ok');
  assert.equal(accept(0,0),'duplicate');
  assert.equal(accept(0x80000000,65535),'late');
  assert.equal(accept(1,32767),'late');
  assert.equal(accept(1,65535),'ok');
  const s = c.stats[21301], at = s.at;
  assert.equal(accept(2,65535),'frozen');
  assert.deepEqual([s.seq,s.at,s.sameLife,s.consecutiveSameLife,s.frozen],[1,at,3,3,1]);
  assert.equal(accept(3,0),'ok');
  assert.equal(s.consecutiveSameLife,0);
  const strict = new Channels(0);
  strict.accept(21001,1,1,host);
  assert.equal(strict.accept(21001,2,1,host),'frozen');
});

test('raw and comid8 never accept repeated or regressing life',t=>{
  for (const framing of ['raw','comid8']) {
    const {bridge:b} = fixture(t);
    b.config.framing=framing;
    for (const lifeSignal of [3,3,2,4]) {
      const p=encodePubBmc({lifeSignal});
      b.receiveBmc(framing==='raw'?p:wrapComId(21301,p),host);
    }
    const s=b.channels.stats[21301];
    assert.deepEqual([s.accepted,s.duplicate,s.late,s.sameLife],[2,1,1,0]);
  }
});

test('only a valid publisher can lock all five multicast channels across reset',async t=>{
  sockets(t);
  const {bridge:b}=fixture(t);
  await b.connect({...shared,host:'239.1.2.3'});
  b.direction=1;
  const other='192.0.2.2';
  const damaged=frame(20810,encodePubScb());
  damaged[40+17]^=1;
  b.receiveShared(damaged,other);
  const echo=frame(10810,Buffer.alloc(64));
  echo[36]^=1;
  b.receiveShared(echo,other);
  assert.equal(b.snapshot().invalid,2);
  b.receiveShared(bmc(1),host);
  for (const [id,p] of [[21001,Buffer.alloc(50)],[20100,Buffer.alloc(70)],[20601,Buffer.alloc(600)],
    [20810,encodePubScb()],[21301,encodePubBmc()]]) {
    b.receiveShared(frame(id,p),other);
    assert.equal(b.channels.stats[id].foreign,1);
  }
  assert.equal(b.isReady(),false);
  b.receiveShared(frame(21001,Buffer.alloc(50)),host);
  assert.equal(b.isReady(),true);
  b.restartSession();
  b.receiveShared(bmc(1),other);
  assert.equal(b.brakeReady(),false);
  for (const options of [{host:other},{host:'239.1.2.3',sourceIp:other}]) {
    await b.connect({...shared,...options});
    b.receiveShared(bmc(1),host);
    assert.equal(b.channels.stats[21301].foreign,1);
    b.receiveShared(bmc(1),other);
    assert.ok(b.brakeReady());
  }
});

test('handshake waits indefinitely, then frozen frames cannot mask real silence',async t=>{
  sockets(t);
  let now=0;
  t.mock.method(performance,'now',()=>now);
  const {bridge:b,faults}=fixture(t);
  await b.connect(shared,{auditClock:()=>({})});
  assert.ok(b.audit.config.strictTiming);
  now=1000;
  b.tickBmc();
  assert.equal(b.snapshot().receiving,false);
  assert.deepEqual(faults,[]);
  for (const seq of [1,2,3,4,5,6]) {
    now+=30;
    b.receiveShared(bmc(seq,1),host);
    b.tickBmc();
  }
  assert.equal(b.lastBmcRxAt,1090);
  assert.deepEqual(faults,[]);
  now++;
  b.tickBmc();
  assert.match(faults[0],/超时/);
  assert.equal(b.isReady(),false);
  b.receiveShared(bmc(7,2),host);
  assert.ok(b.isReady());
  now+=91;
  b.tickBmc();
  assert.equal(faults.length,2);
  b.receiveShared(bmc(8,3),host);
  now+=91;
  b.receiveShared(bmc(9,4),host);
  assert.equal(faults.length,3);
});

test('configured freshness covers PCU, VCU, slower HMI and audit timing',async t=>{
  sockets(t);
  const {bridge:b}=fixture(t);
  const timing={scbCycleMs:40,bmcCycleMs:50,scbTimeoutMs:200,bmcTimeoutMs:200};
  await b.connect({...shared,...timing},{auditClock:()=>({})});
  for (const [key,value] of Object.entries(timing)) assert.equal(b.audit.config[key],value);
  assert.equal(b.audit.config.strictTiming,false);
  for (const [id,size] of [[21001,50],[20100,70],[20601,600]]) b.receiveShared(frame(id,Buffer.alloc(size)),host);
  for (const key of ['pcu','vcu','hmi']) {
    b[key].at-=key==='hmi'?400:120;
    assert.ok(b.snapshot()[key]);
    b[key].at-=250;
    assert.equal(b.snapshot()[key],null);
  }
  await b.connect({...shared,scbCycleMs:40},{auditClock:()=>({})});
  assert.equal(b.audit.config.strictTiming,false);
});

test('preset positive handle coasts and clears conflicting selector bits on both cabs',()=>{
  for (const cab of [1,2]) {
    const base=prepareInputs({cab,framing:'trdp-pd'},host);
    base[1][4]=base[2][4]=255;
    for (const direction of [-1,1,0]) {
      const f=encodeInputs(base,cab,100,1,'BE',false,null,direction);
      assert.equal(f[0][1].readUInt16BE(cab===1?8:12),1000);
      assert.equal(f[cab][1][5]&28,24);
      assert.equal(f[cab][1][4],direction===0?255:direction===1?243:245);
      assert.equal(f[3-cab][1][4],direction===0?254:240);
    }
    assert.equal(encodeInputs(base,cab,-50,1,'BE')[cab][1][5]&28,0);
  }
});

test('SCB direction follows quantized speed, polarity, active cab and preset',t=>{
  const {bridge:b,sim}=fixture(t);
  const snap=sim.snapshot();
  const read=opts=>decodeSubScb(createSubScbFromSnapshot(snap,opts)).axles[0];
  for (const direction of [-1,0,1]) for (const directionPolarity of [-1,1]) {
    assert.equal(read({direction,directionPolarity}).direction,!direction?0:direction===directionPolarity?1:2);
  }
  snap.axles[0].omega=.00049*2*Math.PI;
  assert.equal(read({direction:-1}).rspdRaw,0);
  assert.equal(read({direction:-1}).direction,0);
  snap.axles[0].omega=.00051*2*Math.PI;
  assert.equal(read({direction:-1}).direction,2);
  let code;
  b.scb.connected=true;
  b.scbSocket={send:buf=>{const f=decodeTrdpPdFrame(buf);if(f.comId===10810)code=decodeSubScb(f.payload).axles[0].direction;}};
  for (const [cab,direction,preset,expected] of [
    [1,1,1,1],[2,1,1,2],[2,-1,1,1],[1,null,-1,2],[2,null,1,2],[2,null,-1,1],[1,null,0,1],[2,null,0,2],[1,0,1,0],
  ]) {
    b.direction=direction;
    b.inputs=null;
    Object.assign(b.config,{cab,presetDirection:preset});
    b.tickScb();
    assert.equal(code,expected);
  }
  const base=prepareInputs({cab:2,framing:'trdp-pd'},host);
  b.direction=null;
  b.inputs=base;
  Object.assign(b.config,{cab:2,presetDirection:0});
  base[2][4]=4;
  b.tickScb();
  assert.equal(code,1);
  base[2][4]=2;
  b.tickScb();
  assert.equal(code,2);
  base[2][4]=8;
  b.tickScb();
  assert.equal(code,2);
});

test('V2 and legacy slip scaling are independent of audit and endian',t=>{
  for (const endian of ['BE','LE']) for (const slipDivisor of [1,100]) {
    const {bridge:b}=fixture(t);
    Object.assign(b.config,{endian,slipDivisor});
    const slipRatePct=[0,10,22,100];
    const p=encodePubBmc({slipRatePct},{endian,slipDivisor});
    assert.equal(p['readUInt16'+endian](30),22*slipDivisor);
    assert.deepEqual(decodePubBmc(p,b.config).slipRatePct,slipRatePct);
    b.applyPubBmc(p,1);
    assert.deepEqual(b.lastPubBmc.slipRatePct,slipRatePct);
    b.enableAudit(()=>({}));
    b.applyPubBmc(p,2);
    assert.deepEqual(b.lastPubBmc.slipRatePct,slipRatePct);
  }
});

test('mechanical isolation overrides hold and delay even during residual release',t=>{
  for (const mode of ['hold','delay']) {
    const {bridge:b,sim}=fixture(t);
    sim.step(.1,Array(4).fill(10000));
    b.bmc.connected=true;
    b.receiveShared(bmc(1),host);
    const fb=[];
    b.bmcSocket={send:buf=>fb.push(decodeSubBmc(decodeTrdpPdFrame(buf).payload))};
    b.injection=new BmcFault({axis:2,mode},sim.time);
    b.setExecution(1,'isolate');
    assert.ok(b.command(sim)[1]>50);
    b.tickBmc();
    assert.ok(fb[1].brakeNotReleased);
    b.setExecution(2,'isolate');
    assert.equal(b.injection.holding,false);
    assert.equal(b.command(sim)[1],0);
    assert.equal(b.injection.releaseAt,null);
    b.tickBmc();
    assert.ok(fb[5].actualForceN>50 && fb[5].brakeIsolated && !fb[5].brakeNotReleased);
  }
});

test('external multicast defaults off, loopback interface and explicit overrides are honored',async t=>{
  const list=sockets(t);
  const {bridge:b}=fixture(t);
  for (const [iface,override,expected] of [[null,undefined,false],['192.0.2.1',undefined,false],
    ['127.0.0.1',undefined,true],['127.0.0.1',false,false],[null,true,true]]) {
    const cfg={...shared,host:'239.1.2.3',multicastInterface:iface};
    if (override!==undefined) cfg.multicastLoopback=override;
    await b.connect(cfg);
    assert.equal(list.at(-1).loopback,expected);
    assert.deepEqual(list.at(-1).memberships,[{group:'239.1.2.3',iface}]);
  }
});

test('separate rxMulticastGroups subscribes independently from tx host while preserving source and sequence checks',async t=>{
  const list=sockets(t);
  const {bridge:b}=fixture(t);
  const rxGroups=['239.255.0.214','239.255.0.200','239.255.0.201','239.255.0.206','239.255.0.214'];
  await b.connect({
    ...shared,
    host:'239.255.0.239',
    sourceIp:'10.1.1.1',
    multicastInterface:'10.1.1.168',
    rxMulticastGroups:rxGroups,
  },{auditClock:()=>({})});
  const sock=list.at(-1);
  assert.deepEqual(sock.memberships,[
    {group:'239.255.0.214',iface:'10.1.1.168'},
    {group:'239.255.0.200',iface:'10.1.1.168'},
    {group:'239.255.0.201',iface:'10.1.1.168'},
    {group:'239.255.0.206',iface:'10.1.1.168'},
  ]);
  assert.equal(sock.multicastIf,'10.1.1.168');
  assert.equal(sock.loopback,false);
  assert.deepEqual(b.snapshot().rxMulticastGroups,['239.255.0.214','239.255.0.200','239.255.0.201','239.255.0.206']);
  assert.deepEqual(b.audit.config.rxMulticastGroups,b.snapshot().rxMulticastGroups);

  // Explicit sourceIp enforcement and replay rejection still hold
  b.receiveShared(bmc(1),'10.1.1.99');
  assert.equal(b.channels.stats[21301].foreign,1);
  assert.equal(b.brakeReady(),false);
  b.receiveShared(bmc(2),'10.1.1.1');
  assert.ok(b.brakeReady());
  b.receiveShared(bmc(2),'10.1.1.1');
  assert.equal(b.channels.stats[21301].duplicate,1);
  b.receiveShared(bmc(1),'10.1.1.1');
  assert.equal(b.channels.stats[21301].late,1);

  // Unicast tx with multicast rx locks first valid source when sourceIp is empty
  await b.connect({
    ...shared,
    host:'127.0.0.1',
    multicastInterface:'127.0.0.1',
    rxMulticastGroups:['239.255.0.214'],
  });
  assert.equal(list.at(-1).loopback,true);
  assert.deepEqual(list.at(-1).memberships,[{group:'239.255.0.214',iface:'127.0.0.1'}]);
  b.receiveShared(bmc(1),'10.1.1.1');
  b.receiveShared(bmc(2),'10.1.1.2');
  assert.equal(b.channels.stats[21301].foreign,1);

  // Empty rxMulticastGroups with a multicast tx host still locks first valid source instead of matching tx host
  await b.connect({
    ...shared,
    host:'239.255.0.239',
    rxMulticastGroups:[],
  });
  assert.deepEqual(list.at(-1).memberships,[]);
  b.receiveShared(bmc(1),'10.1.1.1');
  assert.ok(b.brakeReady());
  b.receiveShared(bmc(2),'10.1.1.2');
  assert.equal(b.channels.stats[21301].foreign,1);

  // Per-ComID txMulticastGroups routes every outbound ComID to its assigned multicast IP
  const txMap = {
    10800: '239.255.0.107', 10901: '239.255.0.108', 10902: '239.255.0.109',
    11001: '239.255.0.110', 11002: '239.255.0.111', 10810: '239.255.0.230',
    11301: '239.255.0.114', 11302: '239.255.0.115', 11303: '239.255.0.116', 11304: '239.255.0.117',
  };
  const frames = Object.fromEntries([10800,10901,10902,11001,11002].map(id => [id, '00'.repeat(100)]));
  await b.connect({
    ...shared,
    host: '239.255.0.230',
    sourceIp: '10.1.1.1',
    multicastInterface: '10.1.1.168',
    freeDrive: true,
    inputFrames: frames,
    txMulticastGroups: txMap,
    rxMulticastGroups: ['239.255.0.214', '239.255.0.210'],
  });
  const routed = Object.fromEntries(list.at(-1).sent.map(x => [x.comId, x.ip]));
  assert.deepEqual(routed, txMap);
  assert.deepEqual(b.snapshot().txMulticastGroups, txMap);
  await assert.rejects(b.connect({...shared, host:'239.255.0.230', txMulticastGroups:{10810:'10.1.1.1'}}), /无效发送组播/);

  // Invalid rxMulticastGroups inputs are rejected
  await assert.rejects(b.connect({...shared,host:'239.255.0.239',rxMulticastGroups:'239.255.0.214'}),/数组/);
  await assert.rejects(b.connect({...shared,host:'239.255.0.239',rxMulticastGroups:['10.1.1.1']}),/无效接收组播/);
  await assert.rejects(b.connect({...shared,host:'239.255.0.239',rxMulticastGroups:['239.255..214']}),/无效接收组播/);
});

test('preset HIL clears previous traction, prevents acceleration and stops with a positive handle',async t=>{
  const list=sockets(t);
  let now=0;
  t.mock.method(performance,'now',()=>now);
  t.mock.timers.enable({apis:['setInterval']});
  const sim=new Simulation({initialSpeedKmh:10,handlePosition:100});
  sim.step(.1,[0,0,0,0]);
  assert.ok(sim.axles.every(a=>a.tractionForceN>0));
  const app=createSimulationServer({simulation:sim});
  t.after(()=>app.close());
  await app.command({type:'selectController',source:'hardware'});
  for (const cab of [0,1]) {
    await app.command({type:'connectScbBmc',trdp:{...shared,cab}});
    const receive=()=>list.at(-1).emit('message',bmc(1),{address:host});
    receive();
    assert.ok(sim.axles.every(a=>a.tractionForceN===0));
    await app.command({type:'start'});
    const before=sim.time;
    now+=10;
    t.mock.timers.tick(10);
    assert.ok(sim.time>before && sim.axles.every(a=>a.tractionForceN===0));
    await app.command({type:'reset',config:{initialSpeedKmh:.01,handlePosition:100,gradePermille:50}});
    receive();
    await app.command({type:'start'});
    now+=20;
    t.mock.timers.tick(20);
    assert.ok(app.state().snapshot.stopped);
    assert.equal(app.state().running,false);
    await assert.rejects(app.command({type:'start'}),/重置初速或切换自由驾驶/);
    await app.command({type:'reset',config:{initialSpeedKmh:10}});
  }
});

function readApi(app,path) {
  return new Promise(resolve=>{
    let body='';
    app.server.emit('request',{method:'GET',url:'/api/hil/'+path},{
      writeHead:status=>assert.equal(status,200),
      write(chunk){body+=chunk;return true;},
      end(chunk=''){resolve(JSON.parse((body+chunk).split('\n')[0]));},
    });
  });
}

test('frame and sample metadata identify the historical TRDP session after disconnect or source switch',async t=>{
  const list=sockets(t);
  const app=createSimulationServer();
  t.after(()=>app.close());
  await app.command({type:'selectController',source:'hardware'});
  const ids=new Set();
  for (const [command,reason] of [
    [{type:'disconnectUdp'},'断开'],
    [{type:'connectUdp',udp:{localPort:0}},'切换到 JSON UDP'],
    [{type:'selectController',source:'software',softwareMode:'v2'},'切换控制器'],
  ]) {
    await app.command({type:'connectScbBmc',trdp:shared});
    list.at(-1).emit('message',bmc(1),{address:host});
    const active=await readApi(app,'samples?sessionId=old&after=999');
    assert.ok(active.sessionId && active.active && !ids.has(active.sessionId));
    ids.add(active.sessionId);
    assert.equal(active.endedReason,null);
    assert.equal(active.rows.length,1);
    assert.equal((await readApi(app,'frames')).sessionId,active.sessionId);
    await app.command(command);
    for (const path of ['frames','samples']) {
      const data=await readApi(app,path);
      assert.equal(data.sessionId,active.sessionId);
      assert.equal(data.controllerSource,'hardware');
      assert.equal(data.active,false);
      assert.equal(data.endedReason,reason);
      assert.ok(data.endedAt>=active.start);
    }
  }
});
