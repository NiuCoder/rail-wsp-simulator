// Receive-only TRDP PD sampler. No sockets are opened for offline files.
import dgram from 'node:dgram';
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {once} from 'node:events';
import {pathToFileURL} from 'node:url';
import {INPUT_IDS, prepareInputs} from '../server/hil-inputs.mjs';
import {decodeTrdpPdFrame,decodePubBmc,decodeSubBmc,decodeVcuStatus} from '../server/trdp-protocol.mjs';

const sizes = new Map([...INPUT_IDS.map(id=>[id,100]),[20100,70],[21301,51],...[11301,11302,11303,11304].map(id=>[id,98])]);

export function analyse(samples, endian='BE') {
  const latest = new Map(), sources = new Map(), counts = {}, rows = [], issues = new Set();
  let baseline, baselineTime;
  for (const {ms,ip,comId:id,payload} of samples) {
    if (!sizes.has(id) || payload.length !== sizes.get(id)) continue;
    if (sources.has(id) && sources.get(id)!==ip) issues.add(id + ' 有多个源地址，请拆分抓包');
    sources.set(id,ip);
    counts[id]=(counts[id]||0)+1;
    const life=payload[endian==='BE'?'readUInt16BE':'readUInt16LE'](id===10800?66:0);
    const prev=latest.get(id);
    if (prev?.life===life) continue;
    latest.set(id,{payload,ms,life,alive:!!prev && ms>prev.ms && ms-prev.ms<=90});
    const fresh = key => latest.get(key)?.alive && ms-latest.get(key).ms<=90;
    if (id===21301 && !baseline && [20100,...INPUT_IDS].every(fresh)) {
      const v=decodeVcuStatus(latest.get(20100).payload,{endian});
      const raw=Object.fromEntries(INPUT_IDS.map(k=>[k,latest.get(k).payload.toString('hex')]));
      const lcu = key => latest.get(key).payload;
      const keys=(lcu(10901)[4]&1) + 2*(lcu(10902)[4]&1);
      const normal=[10901,10902].every(k=>(lcu(k)[5]&20)===16 && (lcu(k)[6]&1));
      const pwm=lcu(10800)[endian==='BE'?'readInt16BE':'readInt16LE'](keys===1?8:14);
      if (fresh(id) && normal && pwm>=500 && pwm<1100 && v.level===0 && [1,2].includes(keys) && keys===v.cabs && keys===v.keys &&
          v.levelValid && v.coast && !v.brake && !v.emergency && !(payload[2]&4)) {
        try {
          prepareInputs({cab:keys,framing:'trdp-pd',inputFrames:raw},ip);
          baseline=raw;baselineTime=ms;
        } catch { issues.add('存在不符合纯机械基准的 PCU 样本'); }
      }
    }
    if (id<11301 || id>11304 || !fresh(21301)) continue;
    const cmd=latest.get(21301), c=decodePubBmc(cmd.payload,{endian,forceMode:'direct'});
    const fb=decodeSubBmc(payload,{endian}), i=id-11301;
    if(!c.brakeCmd || !c.setValValid[i] || c.setValRaw[i]===65535 || !c.setValRaw[i]) continue;
    const raw=c.setValRaw[i], ratio=c.usAx[i];
    const candidates=[raw*10,raw*100,...(ratio<=100?[raw*10*ratio/100,raw*100*ratio/100]:[null,null])];
    rows.push([ms,i+1,cmd.life,ms-cmd.ms,raw,ratio,fb.setpointFbkN,fb.brakeActValid?fb.actualForceN:null,...candidates,cmd.payload[25]]);
  }
  if ([...issues].some(x=>x.includes('多个源'))) baseline=undefined;
  return {counts,baseline,baselineTime:baseline?baselineTime:null,rows,issues:[...issues]};
}

export function ethernet(frame) {
  let i=14;
  while ([0x8100,0x88a8].includes(frame.readUInt16BE(i-2))) i+=4;
  if(frame.readUInt16BE(i-2)!==0x0800 || frame[i+9]!==17 || (frame.readUInt16BE(i+6)&0x3fff)) return;
  const u=i+4*(frame[i]&15);
  if(frame.readUInt16BE(u+2)!==17224) return;
  const end=u+frame.readUInt16BE(u+4);
  if(end>frame.length) throw Error('抓包截断');
  return {ip:[...frame.subarray(i+12,i+16)].join('.'),data:frame.subarray(u+8,end)};
}

async function readCapture(file,receive) {
  const proc=spawn('tcpdump',['-nn','-tt','-xx','-r',file],{stdio:['ignore','pipe','inherit']});
  const done=once(proc,'close');
  let ms,hex='';
  function flush(){
    if(!hex)return;
    const item=ethernet(Buffer.from(hex,'hex'));
    if(item)receive(ms,item.ip,item.data);
    hex='';
  }
  for await (const line of createInterface({input:proc.stdout})) {
    if(/^\d+\.\d+ /.test(line)){flush();ms=Number(line.split(' ')[0])*1000;}
    else if(/^\s+0x[\da-f]+:/i.test(line))hex+=line.split(':')[1].replace(/\s/g,'');
  }
  flush();
  if((await done)[0]!==0) throw Error('tcpdump 读取失败');
}

async function main(){
  const [mode,source,dir,endian='BE',duration='30']=process.argv.slice(2);
  if(!['file','listen'].includes(mode)||!source||!dir||!['BE','LE'].includes(endian)||!(+duration>=1&&+duration<=120))
    throw Error('用法：node scripts/hil-samples.mjs file 抓包文件 新目录 [BE|LE] 或 listen 网卡IPv4 新目录 [BE|LE] [秒数1至120]');
  fs.mkdirSync(dir);
  const samples=[];let invalid=0;
  function receive(ms,ip,data){
    try {
      const {comId,payload,sequenceCounter}=decodeTrdpPdFrame(data);
      if(!sizes.has(comId))return;
      if(payload.length!==sizes.get(comId)){invalid++;return;}
      samples.push({ms,ip,comId,sequenceCounter,payload});
    } catch { invalid++; }
  }
  if(mode==='file') await readCapture(source,receive);
  else {
    const sock=dgram.createSocket({type:'udp4',reuseAddr:true});
    try {
      sock.on('message',(buf,r)=>receive(performance.now(),r.address,buf));
      sock.bind(17224,'0.0.0.0');await once(sock,'listening');
      sock.addMembership('239.255.0.0',source);
      await new Promise(resolve=>setTimeout(resolve,+duration*1000));
    } finally {sock.close();}
  }
  if(!samples.length)throw Error('未检出目标 PD 帧，校验或长度失败 '+invalid+' 次，请核对网卡、以太网封装及端口');
  const start=samples[0].ms;
  for(const x of samples)x.ms=+(x.ms-start).toFixed(3);
  const {baseline,rows,...summary}=analyse(samples,endian);
  const save=(name,content)=>fs.writeFileSync(path.join(dir,name),content);
  save('frames.jsonl',samples.map(x=>JSON.stringify({...x,payload:x.payload.toString('hex')})).join('\n'));
  save('compare.csv','ms,axis,cmdLife,cmdAgeMs,raw,ratio,setpointFbN,actualFbN,direct10N,direct100N,ratio10N,ratio100N,byte25\n'+rows.map(r=>r.join(',')).join('\n'));
  if(baseline)save('candidate.json',JSON.stringify(baseline,null,2));
  const result={...summary,invalid,endian,pairs:rows.length,remark:'候选值仅用于比对。分别核对稳态制动和部分减力段，确认独立 BMC 来源、执行时延及工程量后再使用。'};
  save('summary.json',JSON.stringify(result,null,2));console.log(result);
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)main().catch(e=>{console.error(e.message);process.exitCode=1});
