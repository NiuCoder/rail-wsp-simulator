import { setupScope } from './hil-scope.js';
import { mountDesk } from './hil-desk.js';

// Shared by the local 2D and 3D workbenches. The online worker has no UDP access.
export function setupLink(send, toast) {
  const renderDesk = mountDesk(send);
  const form = document.querySelector('#udp-form');
  const fields = form.querySelector('fieldset');
  const buttons = fields.lastElementChild;
  const json = document.createElement('div');
  while (fields.firstElementChild !== buttons) json.append(fields.firstElementChild);
  fields.prepend(json);
  json.insertAdjacentHTML('beforebegin', `
    <div class="field"><label for="link-protocol">外部协议</label>
    <select id="link-protocol"><option value="json">JSON UDP</option><option value="pd">TRDP PD · V2.0 HIL</option></select></div>`);
  json.insertAdjacentHTML('afterend', `
    <div id="hil-config">
      <p class="hint">默认周期 30 ms，超时 90 ms。连接后立即发包，暂停积分仍发包。仅用于隔离台架。</p>
      <div class="field"><label for="hil-host">板卡或组播地址</label><input id="hil-host" required value="127.0.0.1"></div>
      <div class="field"><label for="hil-source">VCU 来源 IPv4</label><input id="hil-source" placeholder="单播默认目标，组播锁定首个来源"></div>
      <div class="field"><label for="hil-if">组播网卡 IPv4</label><input id="hil-if" placeholder="留空使用系统默认"></div>
      <div class="grid2 form-two">
        <div class="field"><label for="hil-port">目标端口</label><input id="hil-port" type="number" required min="1" max="65535" value="17224"></div>
        <div class="field"><label for="hil-local">本机端口</label><input id="hil-local" type="number" required min="1" max="65535" value="17224"></div>
      </div>
      <div class="grid2 form-two">
        <div class="field"><label for="hil-cycle">收发周期 ms</label><input id="hil-cycle" type="number" required min="5" max="1000" value="30"></div>
        <div class="field"><label for="hil-timeout">超时 ms</label><input id="hil-timeout" type="number" required min="10" max="10000" value="90"></div>
      </div>
      <div class="field"><label for="hil-loop">组播回环</label><select id="hil-loop"><option value="auto">自动 · 仅本机回环网卡开启</option><option value="on">开启</option><option value="off">关闭</option></select></div>
      <div class="field"><label for="hil-endian">载荷字节序</label><select id="hil-endian"><option>BE</option><option>LE</option></select></div>
      <div class="field"><label for="hil-force">21301 制动力口径</label><select id="hil-force" required>
      <option value="">请对照实板接口选择</option><option value="direct">已减力，直接执行</option><option value="ratio">原始需求 × 保留比例</option></select></div>
      <div class="field"><label for="hil-unit">设定值每位</label><select id="hil-unit" required><option value="">请确认倍率</option><option value="100">0.1 kN</option><option value="10">0.01 kN</option></select></div>
      <div class="field"><label for="hil-cab">驾驶模式与外围输入</label><select id="hil-cab"><option value="free">自由驾驶 · 静止起步 / PCU 闭环</option><option value="0">预设初速 · 仅 SCB / BMC</option><option value="1">预设初速 · 五路 / 1 端</option><option value="2">预设初速 · 五路 / 2 端</option></select></div>
      <div class="field"><label for="hil-preset">预设方向（正手柄按惰行处理）</label><select id="hil-preset"><option value="1">前向</option><option value="-1">后向</option></select></div>
      <div class="field"><label for="hil-polarity">SCB 测速极性</label><select id="hil-polarity"><option value="1">正常</option><option value="-1">反相</option></select></div>
      <p class="hint" id="hil-start">连接后初速和手柄归零。在驾驶手柄上方选钥匙和方向。收到 21001 与 21301 后开始，速度由你控制。</p>
      <div class="field"><label for="hil-slip">BMC 重度滑行位 8.1</label><select id="hil-slip"><option value="off">不注入，固定为 0</option><option value="locked">仅抱死时置位（近似）</option><option value="legacy">滑行或抱死（旧模型）</option></select></div>
      <div class="field"><label for="hil-test">BMC 自检成功位 9.0</label><select id="hil-test"><option value="0">未置位</option><option value="1">模拟四轴成功</option></select></div>
      <div class="field"><label for="hil-invalid">SCB 速度无效注入</label><select id="hil-invalid"><option value="0">全部有效</option><option value="1">第 1 轴</option><option value="2">第 2 轴</option><option value="3">第 3 轴</option><option value="4">第 4 轴</option></select></div>
      <div id="hil-extra"><p class="hint">新增 RIOM、双 LCU 和双 PCU。仅限机械制动，确认无同源设备。外部地址须导入台架基准帧。</p>
      <div class="field"><label for="hil-file">基准帧 JSON</label><input id="hil-file" type="file" accept=".json"></div></div>
    </div>`);
  form.insertAdjacentHTML('afterend','<div id="hil-monitor" class="hint" style="white-space:pre-line;overflow-wrap:anywhere;line-height:1.65;font-size:13px"></div>');
  const el = key => document.getElementById('hil-' + key);
  el('monitor').insertAdjacentHTML('beforebegin', `
    <section id="hil-fault" style="display:none;margin:12px 0">
      <h3>BMC 单轴故障</h3>
      <div class="field"><label for="hil-axis">试验轴</label><select id="hil-axis">
        <option value="1">1 轴</option><option value="2" selected>2 轴</option><option value="3">3 轴</option><option value="4">4 轴</option>
      </select></div>
      <div class="field"><label for="hil-mode">故障类型</label><select id="hil-mode">
        <option value="hold">拒绝缓解，保持实际力</option><option value="delay">延迟缓解</option>
        <option value="setpoint">设定反馈固定（偏移 14）</option><option value="actual">实际反馈固定（偏移 10）</option>
        <option value="invalid">实际值无效（6.0）</option>
      </select></div>
      <div class="field"><label for="hil-ms">仿真延迟 ms</label><input id="hil-ms" type="number" min="1" max="30000" value="1200"></div>
      <div class="field"><label for="hil-n">固定反馈 N</label><input id="hil-n" type="number" min="0" max="100000" step="10" value="1000"></div>
      <p class="hint">注入后即生效，暂停仍发送反馈。清除、复位或断开可取消。</p>
      <button id="hil-inject" class="btn button secondary" type="button">注入故障</button>
      <button id="hil-clear" class="btn button secondary" type="button">清除故障</button>
      <p class="hint" id="hil-status" role="status"></p>
    </section>`);
  el('mode').onchange = () => {
    el('ms').parentElement.style.display = el('mode').value === 'delay' ? '' : 'none';
    el('n').parentElement.style.display = ['actual','setpoint'].includes(el('mode').value) ? '' : 'none';
  };
  el('mode').onchange();
  el('inject').onclick = () => {
    const mode = el('mode').value;
    const fault = { mode, axis: +el('axis').value };
    if (mode === 'delay') fault.delayMs = el('ms').valueAsNumber;
    if (['actual','setpoint'].includes(mode)) fault.valueN = el('n').valueAsNumber;
    send({type:'bmcFault',fault});
  };
  el('clear').onclick = () => send({type:'bmcFault',fault:null});
  const renderScope = setupScope(el('fault'),send);
  const protocol = document.getElementById('link-protocol');
  function toggle() {
    const pd = protocol.value === 'pd';
    for (const [block, enabled] of [[json,!pd],[el('config'),pd]]) {
      block.style.display = enabled ? '' : 'none';
      block.querySelectorAll('input,select').forEach(x => x.disabled = !enabled);
    }
    el('extra').style.display = el('cab').value !== '0' ? '' : 'none';
    el('preset').parentElement.style.display = el('cab').value === 'free' ? 'none' : '';
    el('start').style.display = el('cab').value === 'free' ? '' : 'none';
    const note = document.querySelector('.protocol-note');
    if (note) note.style.display = pd ? 'none' : '';
  }
  protocol.onchange = el('cab').onchange = toggle;
  toggle();
  form.onsubmit = async event => {
    event.preventDefault();
    if (protocol.value === 'json') {
      const udp = Object.fromEntries(new FormData(form));
      for (const k of ['port','localPort','cycleMs','watchdogMs']) udp[k] = Number(udp[k]);
      send({type:'connectUdp',udp});
      return;
    }
    const port = +el('port').value, local = +el('local').value;
    const cycle = +el('cycle').value, timeout = +el('timeout').value;
    if (timeout < 2 * cycle) return toast('超时须至少为两个周期');
    const trdp = {scbCycleMs:cycle,bmcCycleMs:cycle,scbTimeoutMs:timeout,bmcTimeoutMs:timeout,
      presetDirection:+el('preset').value,directionPolarity:+el('polarity').value,
      sourceIp:el('source').value.trim(),host:el('host').value.trim(), multicastInterface:el('if').value.trim() || null,
      framing:'trdp-pd', endian:el('endian').value, scbRemotePort:port,bmcRemotePort:port,
      scbLocalPort:local,bmcLocalPort:local,forceMode:el('force').value,unitN:+el('unit').value,
      cab:el('cab').value==='free' ? 0 : +el('cab').value, freeDrive:el('cab').value==='free'};
    if (el('loop').value !== 'auto') trdp.multicastLoopback = el('loop').value === 'on';
    trdp.slipFeedback = el('slip').value;
    trdp.selfTestOK = el('test').value === '1';
    trdp.invalidAxis = +el('invalid').value;
    const file = el('file').files[0];
    if ((trdp.cab || trdp.freeDrive) && file) {
      if (file.size > 8192) return toast('基准帧文件不能超过 8 KB');
      try { trdp.inputFrames = JSON.parse(await file.text()); }
      catch { return toast('无法读取基准帧 JSON'); }
    }
    send({type:'connectScbBmc',trdp});
  };
  return (b, software, state, online) => {
    renderDesk(b,software,state,online);
    renderScope(b,software,online);
    const monitor = el('monitor');
    el('fault').style.display = !software && b.protocol === 'trdp-scb-bmc' && b.connected ? '' : 'none';
    if (software || b.protocol !== 'trdp-scb-bmc' || !b.connected) {
      if (monitor.textContent) monitor.textContent = '';
      return;
    }
    const o = b.bmc.receiving && b.output;
    const f = b.injection;
    const label = {hold:'拒绝缓解',delay:'延迟缓解',actual:'实际反馈固定',setpoint:'设定反馈固定',invalid:'实际反馈无效'};
    el('status').textContent = f ? f.axis + ' 轴 ' + label[f.mode] +
      (f.mode === 'delay' ? ' ' + f.delayMs + ' ms' : '') + (f.holding ? '（已保持）' : '') +
      '，模型实际力 / 偏移 10 / 偏移 14（N） ' + f.feedback.join(' / ') : '无故障注入';
    const lines = ['TRDP PD  ' + b.host + '  ' + b.unitN + ' N/位  ' + (b.forceMode === 'ratio' ? '乘保留比例' : '直接执行'),
      '20810 ' + (b.scb.receiving ? '正常' : '未更新') + '    21301 ' + (b.bmc.receiving ? '正常' : '未更新'),
      b.freeDrive || b.cab ? (b.cab ? b.cab + ' 端驾驶' : '钥匙关闭') + '，外围已发 ' + b.inputTx + ' 帧' : '未模拟 RIOM / LCU / PCU'];
    lines.push('周期 ' + b.cycleMs + ' ms，超时 ' + b.watchdogMs + ' ms' +
      (b.audit?.strictTiming === false ? ' · 非严格实时验收' : ''));
    if (b.pcu) lines.push('21001 牵引 ' + Number(b.pcu.traction) + '，转矩有效 ' + b.pcu.bogies.map(x=>Number(x.valid)).join(' / '));
    else if (b.freeDrive) lines.push('21001 未更新，牵引不可用');
    lines.push('8.1 ' + ({off:'不注入',locked:'仅抱死',legacy:'旧模型'})[b.slipFeedback]
      + '，自检成功位 ' + Number(b.selfTestOK) + (b.invalidAxis ? '，速度无效轴 ' + b.invalidAxis : ''));
    const v = b.vcu;
    const ends = ['无','1 端','2 端','双端'];
    if (v) {
      lines.push('20100 钥匙 ' + ends[v.keys] + '，司机室 ' + ends[v.cabs],
        '级位原码 ' + v.level + (v.levelValid ? ' 有效' : ' 无效') +
        '，惰行 ' + Number(v.coast) + '，制动 ' + Number(v.brake) + '，紧急 ' + Number(v.emergency));
      if (b.cab && v.cabs !== b.cab) lines.push('驾驶端不符，请先以 0 km/h 回零激活司机室。');
    } else lines.push('20100 未更新，无法确认司机室和制动状态');
    if (o) {
      lines.push('21301 制动指令 ' + Number(o.brakeCmd) + '，四轴有效位 ' + o.setValValid.map(Number).join(' / '));
      lines.push('最近原码  ' + o.setValRaw.join(' / '), '比例原码  ' + o.usAx.join(' / '),
        '目标 N  ' + o.effectiveForcesN.map(Math.round).join(' / '),
        '保护变化（仿真秒，生命号，最近 20 条）');
      for (const e of b.protection) {
        const flags = ['全轴滑行','2轴强缓','1轴申请切除','2轴申请切除','3轴申请切除','4轴申请切除','WSP激活'].filter((_,i)=> e.bits & (1<<i));
        lines.push(e.time.toFixed(3) + '  #' + e.life + '  ' + (flags.join('、') || '全部清零'));
      }
    }
    if (b.bmc.lastError || b.scb.lastError) lines.push(b.bmc.lastError || b.scb.lastError);
    const text = lines.join('\n');
    if (monitor.textContent !== text) monitor.textContent = text;
  };
}
