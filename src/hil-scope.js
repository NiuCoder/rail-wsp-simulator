import './hil-scope.css';

const colors=['#e3edf6','#54bdff','#f7bb60','#48dbaf','#dc97ff','#ef7777'];
const kn=n=>n==null?'—':(n/1000).toFixed(2);
const bit=v=>Number(!!v);
const labels=['滑行','恢复','重度','强缓','切除申请','已切除'];
const flags=(o,i,f)=>[o.slipFlag[i],o.slipRecover[i],o.heavySlip[i],i===1&&o.forceAx2Release,o.reliefCut[i],f?.bits&64];

function draw(canvas,rows,i,selected,timeoutMs) {
  const w=canvas.clientWidth, h=360;
  if(!w)return;
  const scale=Math.min(devicePixelRatio,2);
  canvas.width=w*scale;canvas.height=h*scale;
  const c=canvas.getContext('2d');
  c.scale(scale,scale);c.font='11px system-ui';
  const samples=rows.map(r=>r.sample);
  const first=rows[0].ms,last=rows.at(-1).ms;
  const x=j=>50+(w-64)*(rows[j].ms-first)/Math.max(1,last-first);
  function plot(top,unit,names,get){
    const data=samples.map(get), vals=data.flat().filter(Number.isFinite);
    const lo=Math.floor(Math.min(0,...vals)),hi=Math.ceil(Math.max(1,...vals));
    const y=n=>top+74-52*(n-lo)/(hi-lo);
    c.fillStyle='#98b1c6';c.fillText(unit,7,top+12);
    for(const n of [lo,hi]){
      c.fillText(String(n),6,y(n)+3);c.fillRect(49,y(n),w-62,.3);
    }
    let left=50;
    names.forEach((name,k)=>{
      c.fillStyle=c.strokeStyle=colors[k];c.fillText(name,left,top+12);
      left+=c.measureText(name).width+14;
      c.beginPath();c.lineWidth=1.6;c.setLineDash(k===3?[3,3]:[]);
      data.forEach((a,j)=>{
        if(!Number.isFinite(a[k]))return;
        if(!j||!Number.isFinite(data[j-1][k])||rows[j].ms-rows[j-1].ms>timeoutMs||rows[j].running!==rows[j-1].running)c.moveTo(x(j),y(a[k]));
        else c.lineTo(x(j),y(a[k]));
      });
      c.stroke();
    });
  }
  plot(3,'km/h',['车体','报文车速','1 轴','2 轴','3 轴','4 轴'],s=>[s.speed,s.output.refSpeedValid?s.output.refSpeedKmh:null,...s.wheels]);
  plot(85,'%',['模型滑移','VCU 滑移'],s=>[s.slip[i],s.output.slipRatePct[i]]);
  plot(167,'kN',['手柄折算','VCU 目标','模型执行','反馈 14'],s=>[s.demand/1000,s.output.effectiveForcesN[i]/1000,s.actual[i]/1000,s.feedback[i]?.fb/1000]);
  labels.forEach((name,k)=>{
    c.fillStyle='#a7bfd0';c.fillText(name,2,258+k*15);
    samples.forEach((s,j)=>{
      c.fillStyle=flags(s.output,i,s.feedback[i])[k]?colors[k]:'#223440';
      c.fillRect(x(j),249+k*15,Math.max(1,Math.min(j+1<rows.length?x(j+1)-x(j):2,(w-64)*timeoutMs/Math.max(1,last-first))),10);
    });
  });
  c.fillStyle='#b1c7d8';
  c.fillText((first/1000).toFixed(2)+' s',49,352);
  c.fillText('接收时间',(w-50)/2,352);
  c.fillText((last/1000).toFixed(2)+' s',w-69,352);
  c.fillRect(x(selected),18,1,320);
}

export function setupScope(fault,send){
  const tools=document.createElement('section');
  tools.id='hil-tools';tools.hidden=true;
  tools.innerHTML=`<button type="button" class="btn button secondary">VCU 防滑监测 · 逐帧记录</button>
    <pre></pre><div><strong>模拟 BMC 执行</strong>
    <div class="field"><select aria-label="执行轴">${[1,2,3,4].map(n=>'<option>'+n+' 轴</option>').join('')}</select></div>
    <button type="button" class="btn button secondary" data-do="confirm">确认防滑切除</button>
    <button type="button" class="btn button secondary" data-do="restore">恢复防滑</button>
    <button type="button" class="btn button secondary" data-do="isolate">机械隔离</button>
    <button type="button" class="btn button secondary" data-do="reconnect">解除隔离</button>
    <p class="hint">切除仅改变模拟状态反馈。机械隔离使本轴目标归零，执行力按模型缓解。复位清除。</p></div>`;
  fault.before(tools);
  const dlg=document.createElement('dialog');
  dlg.id='hil-scope';dlg.setAttribute('aria-label','VCU 防滑监测');
  dlg.innerHTML=`<header><strong>VCU 防滑监测</strong>
    <select aria-label="曲线轴">${[1,2,3,4].map(n=>'<option>'+n+' 轴</option>').join('')}</select>
    <button id="scope-freeze">冻结查看</button>
    <a href="/api/hil/frames" download>导出逐帧 JSONL</a><button id="scope-close">关闭</button></header>
    <div class="scope-bar">21301 · 以接收时刻对齐，点击曲线冻结读数，不暂停试验。反馈取最近一次模拟发送值。</div>
    <div class="scope-alert"></div>
    <div class="scope-data"><canvas></canvas><pre></pre>
    <table><thead><tr>${['轴','轮速','滑移 %','VCU %','设定原码','有效','比例原码','目标 kN','执行 kN','反馈 14','瞬减原码','平减原码','状态'].map(n=>'<th>'+n+'</th>').join('')}</tr></thead><tbody></tbody></table>
    <pre></pre><strong>实时通信质量</strong><pre></pre></div>`;
  document.body.append(dlg);
  const q=s=>dlg.querySelector(s), canvas=q('canvas'), axis=q('select'), freeze=q('#scope-freeze');
  const [caption,detail,quality]=dlg.querySelectorAll('pre');
  let rows=[], sessionId='', timeoutMs=90, after=0, focus=-1, busy=false, timer, lastUpdate=0;
  function paint(){
    freeze.textContent=focus<0?'冻结查看':'返回实时';
    if(!rows.length){caption.textContent='等待有效的 21301 回包';return;}
    const j=focus<0?rows.length-1:focus, i=axis.selectedIndex;
    const r=rows[j],s=r.sample,o=s.output;
    draw(canvas,rows,i,j,timeoutMs);
    caption.textContent=`#${r.n}  ·  序号 ${r.seq}  ·  生命号 ${r.life}  ·  仿真 ${r.time.toFixed(3)} s  ·  接收 ${(r.ms/1000).toFixed(3)} s  ·  ${r.running?'运行':'暂停'}${r.invalid?' / 时序无效':''}  ·  制动 ${bit(o.brakeCmd)}  WSP ${bit(o.wspActive)}  全轴滑行 ${bit(o.allAxleSlip)}`;
    q('tbody').innerHTML=s.wheels.map((v,k)=>{
      const state=labels.filter((_,l)=>flags(o,k,s.feedback[k])[l]).join(' ')||'—';
      const vals=[k+1,v.toFixed(2),s.slip[k].toFixed(1),o.slipRatePct[k],o.setValRaw[k],bit(o.setValValid[k]),o.usAx[k],kn(o.effectiveForcesN[k]),kn(s.actual[k]),kn(s.feedback[k]?.fb),o.instDecel[k],o.smoothDecel[k],state];
      return '<tr class="'+(k===i?'selected':'')+'">'+vals.map(n=>'<td>'+n+'</td>').join('')+'</tr>';
    }).join('');
    const f=s.feedback[i];
    detail.textContent=`${i+1} 轴 · 手柄 ${s.handle}%   模型当前目标 ${kn(s.applied[i])} kN   反馈 10 / 14  ${kn(f?.act)} / ${kn(f?.fb)} kN   有效 6.0 ${bit(f?.valid)}   瞬减 / 平减触发 ${bit(o.decInstSlip[i])} / ${bit(o.decSmSlip[i])}\n报文车速来自 gui_TrainSpeed。比例、减速度按原码显示。手柄折算仅供参考。`;
  }
  async function poll(){
    if(busy||focus>=0||!dlg.open)return;
    busy=true;
    try{
      const res=await fetch('/api/hil/samples?sessionId='+sessionId+'&after='+after);
      if(!res.ok)throw Error();
      const data=await res.json();
      if(focus>=0||!dlg.open)return;
      if(sessionId!==data.sessionId || (rows.length && rows.at(-1).epoch!==data.epoch)){rows=[];canvas.getContext('2d').clearRect(0,0,canvas.width,canvas.height);q('tbody').replaceChildren();detail.textContent='';}
      sessionId=data.sessionId;after=data.cursor;
      if(data.rows.length){
        rows=rows.concat(data.rows).slice(-400);
      }
      paint();
    }catch{caption.textContent='记录服务不可用，曲线未更新';}
    finally{busy=false;}
  }
  const shortcut=tools.querySelector('button').cloneNode(true);
  shortcut.textContent='VCU 防滑监测';
  shortcut.hidden=true;
  document.querySelector('.hil-live').after(shortcut);
  shortcut.onclick=tools.querySelector('button').onclick=()=>{
    dlg.showModal();focus=-1;lastUpdate=0;poll();timer=setInterval(poll,200);
  };
  dlg.onclose=()=>clearInterval(timer);
  q('#scope-close').onclick=()=>dlg.close();
  axis.onchange=paint;
  freeze.onclick=()=>{focus=focus<0?rows.length-1:-1;paint();if(focus<0)poll();};
  canvas.onclick=e=>{
    if(!rows.length)return;
    const t=rows[0].ms+(e.offsetX-50)/(canvas.clientWidth-64)*(rows.at(-1).ms-rows[0].ms);
    focus=rows.reduce((j,r,k)=>Math.abs(r.ms-t)<Math.abs(rows[j].ms-t)?k:j,0);
    paint();
  };
  const sel=tools.querySelector('select');
  sel.onchange=()=>{
    lastUpdate=0;
    for(const btn of tools.querySelectorAll('[data-do]'))btn.disabled=true;
  };
  for(const btn of tools.querySelectorAll('[data-do]'))btn.onclick=()=>send({type:'bmcExecution',axis:sel.selectedIndex+1,action:btn.dataset.do});
  return (b,software,online)=>{
    const a=b.audit;
    shortcut.hidden=tools.hidden=software || !a;
    if(tools.hidden){if(dlg.open)dlg.close();return;}
    timeoutMs=b.watchdogMs;
    if(lastUpdate && performance.now()-lastUpdate<150)return;
    lastUpdate=performance.now();
    const live=online&&b.connected;
    tools.querySelector('div').hidden=!live;
    const i=sel.selectedIndex, act=a.actuators[i],req=b.bmc.receiving && b.output?.reliefCut[i];
    for(const btn of tools.querySelectorAll('[data-do]'))btn.disabled=!live||({confirm:!req||act.off,restore:!act.off||req||!b.bmc.receiving,isolate:act.isolated,reconnect:!act.isolated})[btn.dataset.do];
    const f=a.sent[i];
    tools.querySelector('pre').textContent=(live?`${i+1} 轴 · 切除申请 ${b.bmc.receiving?bit(req):'未知'} / 模拟切除 ${bit(act.off)} / 隔离 ${bit(act.isolated)} / 不缓解 ${bit(f?.bits&8)}`:'已断开 · 可查看上次记录')+(a.invalid?'\n时序中断，复位后重测':'');
    if(!dlg.open)return;
    q('.scope-alert').textContent=(live?(b.bmc.receiving?'':'21301 未更新 · '):'已断开 · ')+(a.invalid?'时序无效 · ':'')+'本次连接记录 '+a.count+' 条，已覆盖 '+(a.first-1)+' 条。重连前请导出。';
    quality.textContent=Object.entries(a.channels).map(([id,c])=>`${id}  ${c.source||'—'}   接受 ${c.accepted}   重复 ${c.duplicate}   同拍 ${c.sameLife}   冻结 ${c.frozen}   迟到 ${c.late}   缺号 ${c.gaps}   异源 ${c.foreign}   间隔 ${c.interval??'—'} / 最大 ${c.maxInterval} ms`).join('\n')+'\n无效帧 '+b.invalid+'  ·  序号回退请确认板卡重启后复位重新同步。';
  };
}
