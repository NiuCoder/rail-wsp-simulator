import { setupScope } from './hil-scope.js';
import { mountDesk } from './hil-desk.js';
import defaultBaselineFrames from '../docs/minimal-baseline.json';

const DEFAULT_BASELINE_NAME = 'minimal-baseline.json（内置默认）';
const TX_GROUP_TABLE = {
  10800: '239.255.0.107',
  10901: '239.255.0.108',
  10902: '239.255.0.109',
  11001: '239.255.0.110',
  11002: '239.255.0.111',
  10810: '239.255.0.230',
  11301: '239.255.0.114',
  11302: '239.255.0.115',
  11303: '239.255.0.116',
  11304: '239.255.0.117',
};

// Shared by the local 2D and 3D workbenches. The online worker has no UDP access.
export function setupLink(send, toast) {
  const renderDesk = mountDesk(send);
  const form = document.querySelector('#udp-form');
  form.insertAdjacentHTML('beforebegin', '<div id="hil-connection-result" role="status" aria-live="polite" style="margin:10px 0;padding:10px 12px;border:1px solid currentColor;border-radius:8px;overflow-wrap:anywhere">未连接</div>');
  const fields = form.querySelector('fieldset');
  const buttons = fields.lastElementChild;
  const json = document.createElement('div');
  while (fields.firstElementChild !== buttons) json.append(fields.firstElementChild);
  fields.prepend(json);
  json.insertAdjacentHTML('beforebegin', `
    <div class="field"><label for="link-protocol">外部协议</label>
    <select id="link-protocol"><option value="json">JSON UDP</option><option value="pd" selected>TRDP PD · V2.0 HIL</option></select></div>`);
  json.insertAdjacentHTML('afterend', `
    <div id="hil-config">
      <p class="hint">默认周期 30 ms，超时 90 ms。连接后立即发包，暂停积分仍发包。仅用于隔离台架。</p>
      <div class="field"><label for="hil-tx-mode">发送组播路由</label><select id="hil-tx-mode">
        <option value="table" selected>智能列车 2.0 地址表（按 ComID 分发）</option>
        <option value="single">单地址发送（发往下方板卡或组播地址）</option>
      </select></div>
      <div class="field"><label for="hil-host">板卡或组播地址</label><input id="hil-host" required value="239.255.0.230"></div>
      <details id="hil-advanced" style="margin:12px 0"><summary style="cursor:pointer;font-weight:600">高级配置</summary>
      <p class="hint">修改后自动保存在当前浏览器。修改连接参数后请断开并重新连接。</p>
      <div class="field"><label for="hil-source">VCU 来源 IPv4</label><input id="hil-source" value="10.1.1.1" placeholder="单播默认目标，组播锁定首个来源"></div>
      <div class="field"><label for="hil-if">组播网卡 IPv4</label><input id="hil-if" value="10.1.1.168" placeholder="留空使用系统默认"></div>
      <div class="field"><label for="hil-rx-groups">接收组播 IPv4（留空兼容单组播）</label><input id="hil-rx-groups" value="239.255.0.214" placeholder="逗号分隔；留空则订阅发送组播"></div>
      <div class="field"><label for="hil-rx-extra">附加接收组播</label><select id="hil-rx-extra">
        <option value="auto" selected>按模式自动（状态；自由驾驶含牵引）</option>
        <option value="status">仅状态（20810 / 20100 / 20601）</option>
        <option value="all">状态 + 牵引（含 21001）</option>
        <option value="none">仅订阅上方填写地址</option>
      </select></div>
      <p class="hint" id="hil-rx-preview"></p>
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
      <option value="">请对照实板接口选择</option><option value="direct" selected>已减力，直接执行</option><option value="ratio">原始需求 × 保留比例</option></select></div>
      <div class="field"><label for="hil-unit">设定值每位</label><select id="hil-unit" required><option value="">请确认倍率</option><option value="100" selected>0.1 kN</option><option value="10">0.01 kN</option></select></div>
      <div class="field"><label for="hil-cab">驾驶模式与外围输入</label><select id="hil-cab"><option value="free" selected>自由驾驶 · 静止起步 / PCU 闭环</option><option value="0">预设初速 · 仅 SCB / BMC</option><option value="1">预设初速 · 五路 / 1 端</option><option value="2">预设初速 · 五路 / 2 端</option></select></div>
      <div class="field"><label for="hil-preset">预设方向（正手柄按惰行处理）</label><select id="hil-preset"><option value="1">前向</option><option value="-1">后向</option></select></div>
      <div class="field"><label for="hil-polarity">SCB 测速极性</label><select id="hil-polarity"><option value="1">正常</option><option value="-1">反相</option></select></div>
      <p class="hint" id="hil-start">连接后初速和手柄归零。在驾驶手柄上方选钥匙和方向。收到 21001 与 21301 后开始，速度由你控制。</p>
      <div class="field"><label for="hil-slip">BMC 重度滑行位 8.1</label><select id="hil-slip"><option value="off">不注入，固定为 0</option><option value="locked">仅抱死时置位（近似）</option><option value="legacy">滑行或抱死（旧模型）</option></select></div>
      <div class="field"><label for="hil-test">BMC 自检成功位 9.0</label><select id="hil-test"><option value="0">未置位</option><option value="1" selected>模拟四轴成功</option></select></div>
      <div class="field"><label for="hil-invalid">SCB 速度无效注入</label><select id="hil-invalid"><option value="0">全部有效</option><option value="1">第 1 轴</option><option value="2">第 2 轴</option><option value="3">第 3 轴</option><option value="4">第 4 轴</option></select></div>
      <div id="hil-extra"><p class="hint">新增 RIOM、双 LCU 和双 PCU。仅限机械制动，确认无同源设备。外部地址须导入台架基准帧。</p>
      <div class="field"><label for="hil-file">基准帧 JSON</label><input id="hil-file" type="file" accept=".json"><p class="hint" id="hil-file-status">尚未导入基准帧</p><button type="button" id="hil-file-clear" class="btn button secondary">清除已保存基准帧</button></div></div>
      </details>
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
  const result = document.getElementById('hil-connection-result');
  let pendingConnect = null;
  let connectionError = '';
  let lastLink = {online:false, software:true, bridge:{}};
  function showConnection() {
    const {online, software, bridge} = lastLink;
    let label;
    if (!online) label = '服务离线，通信状态未知';
    else if (pendingConnect) label = '正在连接…';
    else if (connectionError) label = '连接失败：' + connectionError;
    else if (software) label = '当前为软件板卡';
    else if (bridge.receiving) label = '通信正常，已收到有效板卡回包';
    else if (bridge.connected) label = '已连接，等待板卡回包';
    else label = '未连接';
    if (result.textContent !== label) result.textContent = label;
  }
  function connectBoard(message) {
    connectionError = '';
    const requestId = `connect-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    pendingConnect = requestId;
    showConnection();
    if (!send({...message,requestId})) {
      pendingConnect = null;
      connectionError = '本机仿真服务未连接';
      showConnection();
    }
  }
  function handleConnectionMessage(message) {
    if (!pendingConnect || message.requestId !== pendingConnect) return;
    pendingConnect = null;
    connectionError = message.type === 'error' ? message.message : '';
    showConnection();
  }
  document.getElementById('disconnect').addEventListener('click', () => {
    pendingConnect = null;
    connectionError = '';
    showConnection();
  });
  const storageKey = 'rail-wsp-communication-v1';
  const savedControls = [protocol, ...json.querySelectorAll('input,select'), ...el('config').querySelectorAll('input:not([type=file]),select')];
  let savedFrames = defaultBaselineFrames;
  let savedFrameName = DEFAULT_BASELINE_NAME;
  let usingDefaultFrames = true;
  let framesCleared = false;
  let frameSelection = 0;
  let pendingFile = Promise.resolve();
  let storageWarningShown = false;
  function fileStatus() {
    el('file-status').textContent = savedFrames
      ? (usingDefaultFrames ? `已默认载入：${savedFrameName}（可重新选择 JSON 覆盖）` : `已保存基准帧：${savedFrameName}`)
      : '尚未导入基准帧';
    el('file-clear').textContent = !savedFrames
      ? '载入内置默认基准帧'
      : usingDefaultFrames
        ? '清除默认基准帧'
        : '恢复内置默认基准帧';
    el('file-clear').disabled = false;
  }
  function saveSettings() {
    try {
      const values = Object.fromEntries(savedControls.map(control => [control.id, control.value]));
      localStorage.setItem(storageKey, JSON.stringify({
        values,
        frames: usingDefaultFrames ? null : savedFrames,
        frameName: usingDefaultFrames ? '' : savedFrameName,
        framesCleared,
      }));
    } catch {
      if (!storageWarningShown) { toast('无法保存通信配置，请检查浏览器存储权限'); storageWarningShown = true; }
    }
  }
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) || 'null');
    if (saved?.values && typeof saved.values === 'object') {
      for (const control of savedControls) {
        const value = saved.values[control.id];
        if (typeof value === 'string' && !(value === '' && (control.id === 'hil-force' || control.id === 'hil-unit')) && (control.tagName !== 'SELECT' || [...control.options].some(option => option.value === value))) control.value = value;
      }
    }
    if (saved?.frames && typeof saved.frames === 'object' && !Array.isArray(saved.frames)) {
      savedFrames = saved.frames;
      savedFrameName = typeof saved.frameName === 'string' ? saved.frameName : '已导入';
      usingDefaultFrames = false;
      framesCleared = false;
    } else if (saved?.framesCleared === true) {
      savedFrames = null;
      savedFrameName = '';
      usingDefaultFrames = false;
      framesCleared = true;
    }
  } catch { toast('无法读取已保存的通信配置，请检查浏览器存储'); }
  fileStatus();
  for (const control of savedControls) {
    control.addEventListener('input', saveSettings);
    control.addEventListener('change', saveSettings);
  }
  el('file').addEventListener('change', () => {
    const selection = ++frameSelection;
    const file = el('file').files[0];
    if (!file) return;
    if (file.size > 8192) { el('file').value = ''; return toast('基准帧文件不能超过 8 KB'); }
    pendingFile = (async () => { try {
      const frames = JSON.parse(await file.text());
      if (!frames || typeof frames !== 'object' || Array.isArray(frames)) throw new Error('invalid frames');
      if (selection !== frameSelection) return;
      savedFrames = frames;
      savedFrameName = file.name;
      usingDefaultFrames = false;
      framesCleared = false;
      fileStatus();
      saveSettings();
    } catch {
      if (selection !== frameSelection) return;
      el('file').value = '';
      toast('无法读取基准帧 JSON，保留之前保存的基准帧');
    } })();
  });
  el('file-clear').addEventListener('click', () => {
    frameSelection++;
    el('file').value = '';
    if (!savedFrames || !usingDefaultFrames) {
      savedFrames = defaultBaselineFrames;
      savedFrameName = DEFAULT_BASELINE_NAME;
      usingDefaultFrames = true;
      framesCleared = false;
    } else {
      savedFrames = null;
      savedFrameName = '';
      usingDefaultFrames = false;
      framesCleared = true;
    }
    fileStatus();
    saveSettings();
  });
  form.addEventListener('invalid', event => {
    if (el('advanced').contains(event.target)) el('advanced').open = true;
    pendingConnect = null;
    connectionError = `请检查${event.target.labels?.[0]?.textContent || '通信参数'}：${event.target.validationMessage}`;
    showConnection();
  }, true);
  const RX_STATUS_GROUPS = ['239.255.0.200', '239.255.0.201', '239.255.0.206'];
  const RX_TRACTION_GROUP = '239.255.0.210';
  function isMulticastIp(ip) {
    const parts = ip.split('.');
    if (parts.length !== 4 || parts.some(p => !/^\d{1,3}$/.test(p))) return false;
    const nums = parts.map(Number);
    return nums.every(n => n >= 0 && n <= 255) && nums[0] >= 224 && nums[0] <= 239;
  }
  function resolveRxGroups() {
    const raw = el('rx-groups').value.trim();
    if (!raw) return null;
    const list = raw.split(/[\s,，]+/).filter(Boolean);
    const seen = new Set(list);
    const extra = el('rx-extra').value;
    const freeDrive = el('cab').value === 'free';
    if (extra === 'auto') {
      for (const g of RX_STATUS_GROUPS) seen.add(g);
      if (freeDrive) seen.add(RX_TRACTION_GROUP);
    } else if (extra === 'status') {
      for (const g of RX_STATUS_GROUPS) seen.add(g);
    } else if (extra === 'all') {
      for (const g of RX_STATUS_GROUPS) seen.add(g);
      seen.add(RX_TRACTION_GROUP);
    }
    return [...seen];
  }
  function updateRxPreview() {
    const byTable = el('tx-mode').value === 'table';
    el('host').parentElement.style.display = byTable ? 'none' : '';
    const target = byTable ? '按 ComID 分发（10810→.230，11301-4→.114-.117，五路→.107-.111）' : (el('host').value.trim() || '未填');
    const groups = resolveRxGroups();
    el('rx-extra').parentElement.style.display = groups ? '' : 'none';
    if (!groups) {
      el('rx-preview').textContent = byTable
        ? `发送 → ${target}；未配置接收组播`
        : isMulticastIp(el('host').value.trim())
          ? `单组播兼容模式：发送与接收均为 ${el('host').value.trim()}`
          : '单播模式（不加入组播）';
      return;
    }
    const invalid = groups.filter(g => !isMulticastIp(g));
    el('rx-preview').textContent = invalid.length
      ? `无效组播地址：${invalid.join('、')}`
      : `发送 → ${byTable ? target : `${target}:${el('port').value}`}；接收订阅 ← ${groups.join('、')}`;
  }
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
    updateRxPreview();
  }
  protocol.onchange = el('cab').onchange = toggle;
  for (const id of ['tx-mode', 'host', 'port', 'rx-groups', 'rx-extra']) {
    el(id).addEventListener('input', updateRxPreview);
    el(id).addEventListener('change', updateRxPreview);
  }
  toggle();
  form.onsubmit = async event => {
    event.preventDefault();
    if (protocol.value === 'json') {
      const udp = Object.fromEntries(new FormData(form));
      for (const k of ['port','localPort','cycleMs','watchdogMs']) udp[k] = Number(udp[k]);
      connectBoard({type:'connectUdp',udp});
      return;
    }
    await pendingFile;
    const port = +el('port').value, local = +el('local').value;
    const cycle = +el('cycle').value, timeout = +el('timeout').value;
    if (timeout < 2 * cycle) { connectionError = '超时须至少为两个周期'; el('advanced').open = true; showConnection(); return toast(connectionError); }
    const byTable = el('tx-mode').value === 'table';
    const trdp = {scbCycleMs:cycle,bmcCycleMs:cycle,scbTimeoutMs:timeout,bmcTimeoutMs:timeout,
      presetDirection:+el('preset').value,directionPolarity:+el('polarity').value,
      sourceIp:el('source').value.trim(),host:byTable ? TX_GROUP_TABLE[10810] : el('host').value.trim(), multicastInterface:el('if').value.trim() || null,
      framing:'trdp-pd', endian:el('endian').value, scbRemotePort:port,bmcRemotePort:port,
      scbLocalPort:local,bmcLocalPort:local,forceMode:el('force').value,unitN:+el('unit').value,
      cab:el('cab').value==='free' ? 0 : +el('cab').value, freeDrive:el('cab').value==='free'};
    if (byTable) trdp.txMulticastGroups = TX_GROUP_TABLE;
    const rxGroups = resolveRxGroups();
    if (rxGroups) {
      const invalid = rxGroups.filter(g => !isMulticastIp(g));
      if (invalid.length) {
        connectionError = `接收组播地址无效：${invalid.join('、')}`;
        el('advanced').open = true;
        showConnection();
        return toast(connectionError);
      }
      trdp.rxMulticastGroups = rxGroups;
    }
    if (el('loop').value !== 'auto') trdp.multicastLoopback = el('loop').value === 'on';
    trdp.slipFeedback = el('slip').value;
    trdp.selfTestOK = el('test').value === '1';
    trdp.invalidAxis = +el('invalid').value;
    if ((trdp.cab || trdp.freeDrive) && savedFrames) trdp.inputFrames = savedFrames;
    connectBoard({type:'connectScbBmc',trdp});
  };
  const render = (b, software, state, online) => {
    if (!online) pendingConnect = null;
    lastLink = {online, software, bridge:b};
    showConnection();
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
    const lines = ['TRDP PD  ' + (b.txMulticastGroups ? '按 ComID 独立组播发送' : b.host) + '  ' + b.unitN + ' N/位  ' + (b.forceMode === 'ratio' ? '乘保留比例' : '直接执行'),
      ...(b.rxMulticastGroups?.length ? ['接收组播  ' + b.rxMulticastGroups.join(' / ') + (b.multicastInterface ? ' @ ' + b.multicastInterface : '')] : []),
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
  render.handleMessage = handleConnectionMessage;
  return render;
}
