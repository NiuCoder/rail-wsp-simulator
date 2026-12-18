import './hil-desk.css';

const fixed = n => n.toFixed(2);
const bit = v => v ? '有' : '无';
const mask = values => values.map(Number).join(' ');
const ends = ['关闭','1 端','2 端','双端'];
const devices = ['RIOM','LCU1','LCU2','PCU1','PCU2','SCB','BMC1','BMC2','BMC3','BMC4'];
const blocks = ['激活端','方向','制动','车门','停放制动','制动不缓解','库用模式','超速'];

function exportRuns(rows) {
  const csv = ['编号,状态,起点时间_s,起点里程_m,初速_kmh,末速_kmh,用时_s,距离_m,最大滑移_pct,滑行轴次,累计抱死轴秒,时序中断',
    ...rows.map(r=>[r.id,r.status,r.start.toFixed(3),fixed(r.position),fixed(r.initialKmh),fixed(r.endKmh),
      r.duration.toFixed(3),fixed(r.distance),fixed(r.maxSlip*100),r.slides,r.lockSeconds.toFixed(3),r.invalid?'是':'否'].join(','))];
  const a = document.createElement('a');
  a.download = 'RailLab-HIL-制动记录.csv';
  a.href = URL.createObjectURL(new Blob(['\uFEFF'+csv.join('\r\n')],{type:'text/csv;charset=utf-8'}));
  a.click();
  setTimeout(()=>URL.revokeObjectURL(a.href),1000);
}

export function mountDesk(send) {
  const root = document.createElement('section');
  root.className = 'hil-desk';
  root.hidden = true;
  root.innerHTML = `
    <div class="hil-controls">
      <div class="field"><label for="desk-key">司机室钥匙</label><select id="desk-key">
        <option value="0">关闭</option><option value="1">1 端</option><option value="2">2 端</option>
      </select></div>
      <div class="field"><label for="desk-dir">方向选择</label><select id="desk-dir">
        <option value="-1">后退</option><option value="0" selected>零向</option><option value="1">前进</option>
      </select></div>
    </div>
    <div class="hil-live"></div>
    <details><summary>板卡反馈及设备状态</summary><div class="hil-devices"></div></details>`;
  document.querySelector('.handle-readout').before(root);
  const key = root.querySelector('#desk-key'), dir = root.querySelector('#desk-dir');
  key.onchange = dir.onchange = () => send({type:'setDesk',cab:+key.value,direction:+dir.value});
  const runs = document.createElement('section');
  runs.className = 'hil-desk';
  runs.hidden = true;
  runs.innerHTML = `<strong>独立制动记录</strong>
    <div class="hil-last"></div><details><summary>最近记录与导出</summary>
    <p>从 21301 有效正制动力开始，到停车或撤销制动结束。最近 50 次，按仿真时间统计。</p>
    <button type="button" class="btn button secondary">导出制动 CSV</button><div class="hil-list"></div></details>`;
  const demands = document.querySelector('.handle-demands, .demands');
  demands.after(runs);
  const text = (node,value) => { if(node.textContent!==value) node.textContent=value; };
  const describe = r => '#' + r.id + ' ' + r.status + (r.invalid?'（时序无效）':'') + '  ' + fixed(r.initialKmh) + ' → ' + fixed(r.endKmh) +
    ' km/h\n' + fixed(r.distance) + ' m   ' + fixed(r.duration) + ' s   最大滑移 ' + fixed(100*r.maxSlip) +
    '%\n滑行 ' + r.slides + ' 轴次，抱死 ' + r.lockSeconds.toFixed(3) + ' 轴秒';
  let rows = [];
  const download = runs.querySelector('button');
  download.onclick = () => exportRuns(rows);
  return (b,software,state,online) => {
    const active = !software && b.protocol==='trdp-scb-bmc' && b.connected;
    const log = state.brakeRuns;
    runs.hidden = !active && !log?.history.length;
    if (!runs.hidden) {
      rows = log?.current ? [log.current,...log.history] : log?.history || [];
      download.disabled = !rows.length;
      text(runs.querySelector('.hil-last'),rows.length ? describe(rows[0]) : '等待行驶中的有效制动指令');
      if (runs.querySelector('details').open) text(runs.querySelector('.hil-list'),rows.slice(1).map(describe).join('\n\n'));
    }
    root.hidden = !active;
    demands.classList.toggle('hil-superseded',active && b.freeDrive);
    if (!active) return;
    root.querySelector('.hil-controls').hidden = !b.freeDrive;
    const s = state.snapshot, v = b.vcu, p = b.pcu, h = b.hmi;
    const locked = !online || !s.stopped || s.config.handlePosition!==0;
    key.disabled = locked || !!b.direction;
    dir.disabled = locked || !b.cab;
    key.value = String(b.cab);
    dir.value = String(b.direction ?? 0);
    const o = b.bmc.receiving && b.output;
    const live = [
      p ? '牵引 ' + bit(p.traction) + '   两架转矩有效 ' + mask(p.bogies.map(x=>x.valid)) : '21001 牵引未更新',
      o ? '制动 ' + bit(o.brakeCmd) + '   四轴有效 ' + mask(o.setValValid) : '21301 制动未更新',
    ];
    if (b.audit?.invalid) live.unshift('时序中断 · 仅供观察，复位后重新计时');
    if (b.freeDrive) {
      live.unshift(!b.cab ? '停车回零，选择司机室钥匙' : !b.direction ? '选择方向后推手柄牵引' :
        '两架仿真牵引力 ' + [0,2].map(i=>fixed((s.axles[i].tractionForceN+s.axles[i+1].tractionForceN)/1000)).join(' / ') + ' kN');
      if (v && b.cab !== v.cabs) live.push('VCU 激活端与钥匙不符');
    }
    if (v?.emergency) live.push('紧急制动指令有效');
    if (h?.blocks) live.push('牵引封锁条件 ' + blocks.filter((_,i)=>h.blocks & (1<<i)).join('、'));
    if (h?.off.some(Boolean)) live.push('防滑切除 ' + mask(h.off));
    text(root.querySelector('.hil-live'),online ? live.join('\n') : '服务离线，反馈不可用');
    const detail = [
      v ? '20100 司机室 ' + ends[v.cabs] + '，方向 ' + ['零向','前向','后向','冲突'][v.direction] +
        '，级位 ' + v.level + (v.levelValid?' 有效':' 无效') + '，牵引 ' + bit(v.traction) + '，制动 ' + bit(v.brake) : '20100 未更新',
      p ? '21001 转矩原码 ' + p.bogies.map(x=>x.raw).join(' / ') + '，电制动指令 ' + bit(p.brake) : '',
      o ? '21301 有效目标 N  ' + o.effectiveForcesN.map(Math.round).join(' / ') : '',
      h ? '20601 LCU1 转发 · 牵引使能 ' + Number(h.lcuEnable) + '，牵引使能有效 ' + Number(h.lcuEnableValid) : '',
      h ? '20601 在线反馈\n' + devices.map((d,i)=>d + (h.online[i]?' 在线':' 离线')).join('  ') : '20601 未更新，设备在线状态未知',
    ];
    text(root.querySelector('.hil-devices'),online ? detail.filter(Boolean).join('\n') : '—');
  };
}
