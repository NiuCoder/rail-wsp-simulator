import { setupLink } from "./hil-link.js";
import { appendV2 } from './v2-csv.mjs';
import { reentryCase } from './v2-cases.mjs';
import { routes, bands, colors, zoneTitle } from './scene3d/zones.mjs';
import { connectSimulation, browserDemo } from './connection.js';
import './style3d.css';
import { mountTrialPanel } from './scene3d/trial-panel.js';
import { createMotion } from './scene3d/motion.mjs';
import { createWorld, CAMERA_PRESETS, TAG_HEIGHT } from './scene3d/world.js';
import { SCENARIOS, DEFAULT_CONFIG, AXLE_OFFSETS_M } from './physics.mjs';

const $ = (selector) => document.querySelector(selector);
const fmt = (value, digits = 1) => (Number.isFinite(Number(value)) ? Number(value).toFixed(digits) : '—');
const clock = (seconds) => {
  const minutes = Math.floor(seconds / 60);
  return String(minutes).padStart(2, '0') + ':' + (seconds - minutes * 60).toFixed(1).padStart(4, '0');
};
const AXLE_COLORS = ['#e08a2b', '#4d8fd6', '#9a6bc0', '#35a78e'];
const STATE_LABEL = { rolling: '滚动', sliding: '滑行', locked: '抱死', spinning: '空转' };
const CAMERA_LABEL = { chase: '跟随', side: '侧视', top: '俯视', bogie: '前转向架', rear: '后转向架', cab: '驾驶室' };
const BOARD_FIELDS = [
  { key: 'slipRelease', label: '减力滑移阈值', min: 0.02, max: 0.6, step: 0.01 },
  { key: 'slipApply', label: '增力滑移阈值', min: 0, max: 0.5, step: 0.01 },
  { key: 'releaseRate', label: '减力速率 N/s', min: 0, max: 200000, step: 2000 },
  { key: 'applyRate', label: '增力速率 N/s', min: 0, max: 200000, step: 1000 },
  { key: 'refDecel', label: '参考速度衰减 m/s²', min: 0, max: 5, step: 0.1 },
];
const STRIP_BACK = 60;
const STRIP_AHEAD = 340;

let state = { running: false, controller: { source: 'software', softwareMode: 'demo' }, boardParams: {}, bridge: {}, timing: {}, events: [] };
let snapshot = {
  time: 0, distance: 0, speedKmh: 0, acceleration: 0, brakeDistance: 0, stopped: true,
  axles: [0, 1, 2, 3].map((i) => ({ id: i + 1, omega: 0, slip: 0, mu: 0, peakMu: 0.24, wheelSpeedKmh: 0, brakeForceN: 0, brakeTargetN: 0, contactForceN: 0, state: 'rolling' })),
  config: { ...DEFAULT_CONFIG },
};
let online = false;
let socket = null;
let history = [];
let lastTime = -1;
let chartMode = 'speed';
let pickMode = false;
let handleDragging = false;
let handleEditing = false;
let zoneKey = '';
let configKey = '';
let paramTimer = null;
let toastTimer = null;
let notice = '';
let schedulerApplied = false;
let lastEventTime = null;
let eventPrimed = false;
const motion = createMotion();
const { view } = motion;
let cameraMode = 'chase';
let framePending = false;
let xray = false;
let lastVisual = '';

$('#app').innerHTML = `
<div class="stage">
  <div class="viewport">
    <canvas id="view3d" aria-label="三维列车与轨道视图"></canvas>
    <div class="axle-tags" id="axle-tags">${[0, 1, 2, 3].map((i) => `<span class="axle-tag" data-axle="${i}" style="--c:${AXLE_COLORS[i]}"><b>${i + 1}</b><i></i><small></small><em></em></span>`).join('')}</div>
  </div>
  <header class="topbar">
    <div class="brand"><span class="mark">RL</span><div><strong>RailLab 3D</strong><small>${browserDemo ? '浏览器独立仿真' : '列车防滑试验台'}</small></div></div>
    <div class="run">
      <span class="dot" id="run-dot"></span><span id="run-state">连接中</span>
      <span class="sep"></span><span class="mono" id="sim-time">00:00.0</span>
      <span class="sep"></span><span class="mono" id="speed-readout">0.0 km/h</span>
      <span class="sep"></span><span id="scene-label"></span>
    </div>
    <div class="actions">
      <button class="btn primary" id="run" disabled>开始试验</button>
      <button class="btn" id="reset">复位</button>
      <button class="btn" id="export">导出 CSV</button>
      <a class="btn ghost" href="${browserDemo ? '/workbench' : '/'}">二维工作台</a>
    </div>
  </header>
  <div class="notice" id="notice" role="alert" hidden></div>

  <aside class="panel left">
    <h2>驾驶手柄</h2>
    <div class="handle-readout"><span id="handle-mode">惰行</span><strong id="handle-value">0</strong></div>
    <div class="lever" id="lever" role="slider" tabindex="0" aria-label="牵引制动手柄" aria-orientation="vertical" aria-valuemin="-100" aria-valuemax="100" aria-valuenow="0">
      <div class="lever-scale"><span>牵引 +100</span><span>+50</span><span>惰行 0</span><span>-50</span><span>制动 -100</span></div>
      <div class="lever-track"><div class="lever-knob"></div></div>
    </div>
    <div class="presets" id="handle-presets"><button data-handle="100">全牵引</button><button data-handle="0">回零</button><button data-handle="-100">全制动</button></div>
    <dl class="demands">
      <div><dt>每轴制动需求</dt><dd><span id="demand-brake">0.00</span> kN</dd></div>
      <div><dt>每轴牵引需求</dt><dd><span id="demand-traction">0.00</span> kN</dd></div>
    </dl>
    <p class="hint">拖动或点击手柄；↑ ↓ 微调，PageUp / PageDown ±10，空格回零。</p>
    <h2>四轴状态</h2>
    <div class="axles" id="axle-cards"></div>
  </aside>

  <aside class="panel right">
    <div class="tabs" id="panel-tabs"><button data-tab="scene" class="active">场景</button><button data-tab="algo">算法</button><button data-tab="link">通信</button></div>

    <div class="tab" id="tab-scene">
      <div class="field"><label for="scenario">预设场景</label><select id="scenario">${SCENARIOS.map((item) => `<option value="${item.id}">${item.name}</option>`).join('')}</select></div>
      <div class="trial-guide">
        <p><strong>试验目的</strong><span id="trial-purpose"></span></p>
        <p><strong>预期表现</strong><span id="trial-expected"></span></p>
      </div>
      <div class="grid2">
        <div class="field"><label for="initial-speed">初速 km/h</label><input id="initial-speed" type="number" min="0" max="160" step="5" value="80"/></div>
        <div class="field"><label for="dry-mu">基准峰值 μ</label><input id="dry-mu" type="number" min="0.05" max="0.6" step="0.01" value="0.24"/></div>
        <div class="field"><label for="inertia">轮对惯量 kg·m²</label><input id="inertia" type="number" min="1" max="2000" step="any" value="100"/></div>
        <div class="field"><label for="apply-tau">增力时间常数 s</label><input id="apply-tau" type="number" min="0.001" max="5" step="0.001" value="0.2"/></div>
        <div class="field"><label for="low-mu">低黏着峰值 μ</label><input id="low-mu" type="number" min="0.01" max="0.6" step="0.01" value="0.06"/></div>
        <div class="field"><label for="grade">坡度 ‰</label><input id="grade" type="number" min="-60" max="60" step="1" value="0"/></div>
      </div>
      <button class="btn primary full" id="apply-scene">应用并复位</button>

      <h3>污染区<small>按位置降低黏着</small></h3>
      <div class="field"><label for="route">典型污染线路</label>
        <select id="route">${routes.map((r,i) => `<option value="${i}">${r.name}</option>`).join('')}</select>
        <p class="hint" id="route-info"></p>
        <button class="btn" id="load-route">替换污染区并复位</button>
      </div>
      <p class="hint">区内 μ 上限　<span style="color:${colors[0]}">低 &lt; 0.08</span>　<span style="color:${colors[1]}">中 &lt; 0.16</span>　<span style="color:${colors[2]}">高 ≥ 0.16</span></p>
      <div class="zone-tools">
        <label class="check"><input type="checkbox" id="pick-mode"/>点选轨道添加</label>
        <div class="field inline"><label for="zone-length">长度 m</label><input id="zone-length" type="number" min="0.1" max="500" step="0.1" value="40"/></div>
        <div class="field inline"><label for="zone-mu">μ</label><input id="zone-mu" type="number" min="0.01" max="0.6" step="0.01" value="0.06"/></div>
        <button class="btn" id="add-zone">前方添加</button>
      </div>
      <div class="zone-list" id="zone-list"></div>

      <h3>逐轴 μ 上限<small>留空为不限</small></h3>
      <div class="axle-mu" id="axle-mu">${[0, 1, 2, 3].map((i) => `<label><span style="--c:${AXLE_COLORS[i]}">${i + 1} 轴</span><input type="number" data-axle-mu="${i}" min="0" max="1" step="0.01" placeholder="—"/></label>`).join('')}</div>
    </div>

    <div class="tab hidden" id="tab-algo">
      <div class="field"><label for="controller-source">控制器来源</label><select id="controller-source"><option value="software">软件板卡 · 本机</option><option value="hardware">真实板卡 · 外部 UDP</option></select></div>
      <div class="field" id="software-mode-field"><label for="software-mode">软件板卡行为</label><select id="software-mode"><option value="demo">示范防滑</option><option value="v2">V2.0 防滑 · 软件在环</option><option value="open">需求直通 · 无防滑对照</option></select></div>
      <p class="hint" id="controller-help"></p>
      <div class="hidden" id="sil-panel">
        <div id="sil-status"></div>
        <h3>再判滑验证<small>80 km/h · 全制动</small></h3>
        <p class="hint">边界工况将惯量设为 50 kg·m²，增力时间常数设为 0.04 s。第 1 轴低黏着期间叠加 5 m 污染区，观察 4.14 s 附近的输出。参数仅用于灵敏度试验。</p>
        <div class="grid2"><button class="btn" id="sil-case">载入边界工况</button><button class="btn" id="sil-default">恢复默认参数</button></div>
      </div>
      <div id="demo-controls"><h3>示范算法参数<small>仅影响软件板卡</small></h3>
      <div class="params" id="board-params">${BOARD_FIELDS.map((field) => `<label><span>${field.label} <em id="param-${field.key}"></em></span><input type="range" data-param="${field.key}" min="${field.min}" max="${field.max}" step="${field.step}"/></label>`).join('')}</div>
      <p class="hint">示范防滑只用轮速估算参考速度。默认衰减 2.6 m/s²，过低可能导致正常轴误减力，过高可能漏检全轴滑行。滑移阈值按比例填写，0.08 即 8%。</p></div>
    </div>

    <div class="tab hidden" id="tab-link">
      <dl class="telemetry">
        <div><dt>状态</dt><dd id="link-state">—</dd></div>
        <div><dt>已发送 / 有效</dt><dd id="link-counts">0 / 0</dd></div>
        <div><dt>无效 / 过期</dt><dd id="link-invalid">0 / 0</dd></div>
        <div><dt>指令年龄</dt><dd id="link-age">—</dd></div>
        <div><dt>调度超期</dt><dd id="link-overruns">0</dd></div>
        <div><dt>最大循环</dt><dd id="link-loop">—</dd></div>
        <div><dt>渲染画质</dt><dd id="link-quality">—</dd></div>
        <div><dt>主机卡顿</dt><dd id="link-stall">—</dd></div>
      </dl>
      <form id="udp-form">
        <fieldset id="udp-fields">
          <div class="grid2">
            <div class="field"><label for="udp-host">板卡地址</label><input id="udp-host" name="host" value="127.0.0.1"/></div>
            <div class="field"><label for="udp-port">板卡端口</label><input id="udp-port" name="port" type="number" value="9001"/></div>
            <div class="field"><label for="udp-local">本机端口</label><input id="udp-local" name="localPort" type="number" value="9000"/></div>
            <div class="field"><label for="udp-unit">输出单位</label><select id="udp-unit" name="commandUnit"><option value="N">N</option><option value="N*m">N·m</option></select></div>
            <div class="field"><label for="udp-cycle">周期 ms</label><input id="udp-cycle" name="cycleMs" type="number" value="20"/></div>
            <div class="field"><label for="udp-watchdog">看门狗 ms</label><input id="udp-watchdog" name="watchdogMs" type="number" value="100"/></div>
          </div>
          <div class="row"><button class="btn primary" type="submit">连接真实板卡</button><button class="btn" type="button" id="disconnect">断开</button></div>
        </fieldset>
      </form>
      <p class="hint">真实板卡接入后，制动力只来自回包，无有效回包不能开始。TRDP 模式须先核对制动力口径和倍率。</p>
      <h3>本机调度<small>实时性容差</small></h3>
      <div class="field"><label for="catchup">调度容差 ms</label><select id="catchup"><option value="100">100 · 严格（HIL 默认）</option><option value="250">250</option><option value="500">500 · 本机演示</option><option value="1000">1000</option></select></div>
      <p class="hint">主机卡顿超过该值时仿真暂停并提示。放宽后仿真按墙钟追赶，便于本机负载较高时观察算法；HIL 验收请用 100 ms。</p>
    </div>
  </aside>

  <div class="cams" id="cams">${Object.keys(CAMERA_PRESETS).map((key, index) => `<button data-cam="${key}" class="${index === 0 ? 'active' : ''}">${CAMERA_LABEL[key]}</button>`).join('')}<button id="xray" aria-pressed="false">车体透视</button></div>

  <footer class="bottom">
    <div class="strip">
      <div class="strip-head"><span>线路条 · 前方 400 m</span><span class="mono" id="strip-range"></span></div>
      <div class="strip-bar" id="strip-bar"><div class="strip-zones" id="strip-zones"></div><div class="strip-train" id="strip-train"></div></div>
      <p class="strip-note">勾选“点选轨道添加”，点击轨道或线路条放置污染区。</p>
      <div class="trial-line"><span id="trial-feed">开始试验后自动记录，停车后生成评价报告。</span>
        <button class="btn" id="trial-open" disabled>控制事件</button>
      </div>
    </div>
    <div class="charts">
      <div class="chart-head">
        <div class="seg" id="chart-tabs"><button data-chart="speed" class="active">速度</button><button data-chart="slip">滑移率</button><button data-chart="force">制动力</button><button data-chart="contact">黏着力</button><button data-chart="mu">峰值 μ</button></div>
        <select id="chart-axis" aria-label="曲线轮轴"><option value="-1">四轴</option>${AXLE_COLORS.map((_, i) => `<option value="${i}">${i+1} 轴</option>`).join('')}</select>
        <span class="legend" id="chart-legend"></span>
      </div>
      <div class="chart-body"><canvas id="chart"></canvas></div>
    </div>
  </footer>

  <dialog id="trial-dialog" aria-labelledby="trial-title">
    <header><h2 id="trial-title"></h2><button class="btn" id="trial-close">关闭</button></header>
    <div class="seg trial-tabs">
      <button id="trial-events-tab" aria-controls="trial-log">控制事件 <span id="trial-count"></span></button>
      <button id="trial-zones-tab" aria-controls="trial-zones">分区评价</button>
      <button id="trial-stats-tab" aria-controls="trial-stats">试验指标</button>
    </div>
    <div class="trial-content" id="trial-log" aria-label="控制事件" tabindex="0">
      <ol id="trial-events"></ol>
    </div>
    <div class="trial-content" id="trial-zones" hidden>
      <div id="zone-results"></div>
      <p class="hint">按逐轴位置和快照统计，滑行含入区时已滑行，重叠区分别计数。抱死按上一帧状态估算。出区恢复指实际制动力首次达到出区制动需求的 90%，同帧达标为 0 秒。无制动、需求改变或又进入污染区时不可比。* 表示观测不完整，— 表示无数据。编辑区段会重新统计分区数据。</p>
    </div>
    <div class="trial-content" id="trial-stats" hidden>
      <div id="trial-meta"></div>
      <dl class="trial-metrics">
        <div><dt>仿真用时</dt><dd id="trial-duration"></dd></div>
        <div><dt>行驶距离</dt><dd id="trial-distance"></dd></div>
        <div><dt>制动距离</dt><dd id="trial-braking"></dd></div>
      </dl>
      <p id="trial-summary"></p>
      <div class="trial-table"><table><thead><tr><th>轮轴</th><th>最大滑移</th><th>滑行次数</th><th>抱死次数</th>
        <th>累计抱死 (s)</th><th>减力次数</th><th>恢复次数</th><th>最长恢复 (s)</th>
      </tr></thead><tbody id="trial-axes"></tbody></table></div>
      <div class="trial-table"><table><thead><tr><th>轮轴</th><th>疑似非滑行减力</th><th>检测延迟 (ms)</th><th>减力响应 (ms)</th><th>黏着利用率</th></tr></thead><tbody id="trial-control"></tbody></table></div>
      <p id="trial-coverage"></p>
      <details><summary>指标与采样说明</summary>
        <p>按本页收到的仿真快照估算，通常每 50 ms 一次，可能漏掉短暂变化。时间取首次观测时刻。断线或间隔超过 150 ms 时不跨缺口累计时长。复位或刷新会清除本页记录。</p>
        <p>最大滑移取正向制动滑移率。滑行含直接抱死，同一段只计一次。累计抱死按上一快照的状态积分。恢复用时从滑行开始算到车速高于 1.08 km/h 时恢复滚动，未恢复显示“—”。</p>
        <p>减力次数统计手柄制动需求不变时，目标制动力连续下降的段数，回升后再降另计，忽略不超过 1 N 的变化。仅作为防滑介入的观察依据，不能确认板卡内部决策。</p>
        <p>目标制动力是控制输出，实际制动力是执行机构响应值。减力前后两帧都未见滑行或抱死时标记为疑似非滑行减力，可能包含漏采或提前干预。</p>
        <p>延迟取本轮可配对样本的最大值。检测从首次观测滑行到控制器判滑（示范算法越过减力阈值，V2.0 置位滑行标志），减力响应从目标下降到实际下降超过 1 N。同帧显示 0 ms，缺少反馈或无法配对显示“—”。</p>
        <p>黏着利用率为制动需求大于零且车速高于 1.08 km/h 时，轮轨制动方向纵向力与峰值黏着力分别按时间积分后的比值。曲线选择单轴可查看目标与实际值。</p>
      </details>
    </div>
  </dialog>
  <div class="toast" id="toast" role="status"></div>
</div>`;

const trialPanel = mountTrialPanel();
$('#scenario').addEventListener('change', () => trialPanel.preview({ ...snapshot.config, scenario: $('#scenario').value }));
const world = createWorld($('#view3d'), invalidate);
const tags = [...document.querySelectorAll('.axle-tag')];
const lever = $('#lever');
const chartAxis = $('#chart-axis');
chartAxis.addEventListener('change', drawChart);
let legendKey = '';

function chartSeries(mode, axis, demo, sil) {
  const lines = [];
  const add = (label, color, read, dashed = false) => lines.push({ label, color, read, dashed });
  const white = '#e8edf1', blue = '#63bcff', green = '#52d6bc';
  if (mode === 'speed') {
    add('车速', white, s => s.speedKmh, true);
    if (demo) add('参考', green, s => s.demo?.referenceKmh, true);
  }
  if (mode === 'contact' && axis >= 0) {
    add('峰值上限', white, s => s.axles[axis].normalForceN * s.axles[axis].peakMu / 1000, true);
  }
  if (mode === 'force' && axis >= 0) {
    add('需求', white, s => Math.max(0, -s.config.handlePosition) * s.config.brakeForceN / 100000, true);
    add('目标', blue, s => s.axles[axis].brakeTargetN / 1000, true);
  }
  const read = {
    mu: a => a.peakMu, speed: a => a.wheelSpeedKmh, slip: a => a.slip * 100, force: a => a.brakeForceN / 1000,
    contact: a => Math.abs(a.contactForceN) / 1000,
  }[mode];
  const labels = { mu: '峰值 μ', speed: '轮速', slip: '真实', force: '实际', contact: '纵向力绝对值' };
  AXLE_COLORS.forEach((color, i) => {
    if (axis < 0 || axis === i) add(axis < 0 ? (i + 1) + '轴' : labels[mode], color, s => read(s.axles[i]));
  });
  if (axis >= 0 && demo && mode === 'slip') {
    add('估算', blue, s => s.demo?.slips[axis] * 100);
    if (sil) return lines;
    add('减力阈值', '#ff8181', s => s.demo?.release * 100, true);
    add('增力阈值', green, s => s.demo?.apply * 100, true);
  }
  return lines;
}

function toast(message) {
  const element = $('#toast');
  element.textContent = message;
  element.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => element.classList.remove('show'), 2600);
}

function send(message) {
  if (!online || !socket || socket.readyState !== WebSocket.OPEN) {
    toast('本机仿真服务未连接');
    return false;
  }
  socket.send(JSON.stringify(message));
  return true;
}

/* ---------- handle ---------- */
const snapHandle = (value) => (Math.abs(value) <= 3 ? 0 : Math.round(value));
function handleFromEvent(event) {
  const rect = lever.getBoundingClientRect();
  return 100 - ((event.clientY - rect.top) / rect.height) * 200;
}
function renderHandle(value) {
  lever.setAttribute('aria-valuenow', String(value));
  lever.style.setProperty('--pos', ((100 - value) / 2) + '%');
  $('#handle-mode').textContent = value > 0 ? '牵引' : value < 0 ? '制动' : '惰行';
  $('#handle-value').textContent = value > 0 ? '+' + value : String(value);
  document.querySelectorAll('#handle-presets button').forEach((button) => {
    button.classList.toggle('active', Number(button.dataset.handle) === value);
  });
}
function setHandle(position) {
  if (!online) return;
  const value = Math.max(-100, Math.min(100, Math.round(position)));
  if (value === Number(lever.getAttribute('aria-valuenow'))) return;
  renderHandle(value);
  send({ type: 'configure', config: { handlePosition: value } });
}
lever.addEventListener('pointerdown', (event) => {
  if (!online || event.button !== 0) return;
  event.preventDefault();
  lever.focus({ preventScroll: true });
  handleDragging = true;
  handleEditing = true;
  lever.setPointerCapture(event.pointerId);
  setHandle(snapHandle(handleFromEvent(event)));
});
lever.addEventListener('pointermove', (event) => {
  if (handleDragging) setHandle(snapHandle(handleFromEvent(event)));
});
const endHandleDrag = () => { handleDragging = false; handleEditing = false; };
lever.addEventListener('pointerup', endHandleDrag);
lever.addEventListener('pointercancel', endHandleDrag);
lever.addEventListener('lostpointercapture', endHandleDrag);
lever.addEventListener('keydown', (event) => {
  if (!online || handleDragging) return;
  const value = Number(lever.getAttribute('aria-valuenow'));
  const map = { ArrowUp: value + 1, ArrowDown: value - 1, PageUp: value + 10, PageDown: value - 10, Home: 100, End: -100, ' ': 0, Enter: 0 };
  if (!Object.hasOwn(map, event.key)) return;
  event.preventDefault();
  handleEditing = true;
  setHandle(map[event.key]);
});
lever.addEventListener('keyup', () => { if (!handleDragging) handleEditing = false; });
lever.addEventListener('blur', () => { handleEditing = false; });
$('#handle-presets').addEventListener('click', (event) => {
  const button = event.target.closest('[data-handle]');
  if (button) setHandle(Number(button.dataset.handle));
});

/* ---------- scenario building ---------- */
const zoneList = () => (Array.isArray(snapshot.config.zones) ? snapshot.config.zones : []);
function pushZones(next) {
  send({ type: 'configure', config: { zones: next } });
}
function addZoneRange(start) {
  if (zoneList().length >= 32) { toast('最多添加 32 个污染区'); return; }
  const length = Number($('#zone-length').value);
  const mu = Number($('#zone-mu').value);
  if (!Number.isFinite(length) || length <= 0) { toast('污染区长度必须大于 0'); return; }
  if (!Number.isFinite(mu) || mu < 0 || mu > 1) { toast('污染区 μ 需在 0–1 之间'); return; }
  const from = Math.max(0, Math.round(start * 10) / 10);
  const to = Math.round((from + length) * 10) / 10;
  pushZones([...zoneList(), { start: from, end: to, mu }]);
  toast('已添加污染区 ' + from + '–' + to + ' m，μ = ' + mu);
}
$('#add-zone').addEventListener('click', () => addZoneRange(view.distance + 60));
$('#pick-mode').addEventListener('change', (event) => {
  pickMode = event.target.checked;
  document.body.classList.toggle('picking', pickMode);
});
world.onTrackClick((position) => { if (pickMode) addZoneRange(position); });
$('#strip-bar').addEventListener('click', (event) => {
  if (!pickMode) { toast('先勾选“点选轨道添加”'); return; }
  const rect = event.currentTarget.getBoundingClientRect();
  const ratio = (event.clientX - rect.left) / rect.width;
  addZoneRange(view.distance - STRIP_BACK + ratio * (STRIP_BACK + STRIP_AHEAD));
});
$('#zone-list').addEventListener('change', (event) => {
  const input = event.target.closest('input[data-zone]');
  if (!input) return;
  const index = Number(input.dataset.zone);
  const field = input.dataset.field;
  pushZones(zoneList().map((zone, i) => (i === index ? { ...zone, [field]: Number(input.value) } : zone)));
});
$('#zone-list').addEventListener('click', (event) => {
  const button = event.target.closest('button[data-remove]');
  if (!button) return;
  pushZones(zoneList().filter((_, i) => i !== Number(button.dataset.remove)));
});
$('#axle-mu').addEventListener('change', (event) => {
  const input = event.target.closest('input[data-axle-mu]');
  if (!input) return;
  const index = Number(input.dataset.axleMu);
  const raw = input.value.trim();
  const current = Array.isArray(snapshot.config.axleMu) ? snapshot.config.axleMu : [null, null, null, null];
  const next = [0, 1, 2, 3].map((i) => (i === index ? (raw === '' ? null : Number(raw)) : (current[i] ?? null)));
  send({ type: 'configure', config: { axleMu: next } });
});
const route = () => routes[Number($('#route').value)];
function showRoute() {
  $('#route-info').textContent = route().zones.map((z, i) => zoneTitle({ ...z, name: String(i + 1) })).join(' / ')
    + '。切换到自定义轨面，保留逐轴上限。';
}
$('#route').addEventListener('change', showRoute);
showRoute();
$('#load-route').addEventListener('click', () => {
  if ((snapshot.time || state.running || zoneList().length) && !confirm('将替换污染区并清空本轮记录，继续吗？')) return;
  applyScene({ scenario: 'custom', zones: route().zones });
});
for (const id of ['sil-case', 'sil-default']) {
  $('#'+id).addEventListener('click', () => {
    if (state.controller.source !== 'software' || state.controller.softwareMode !== 'v2') return;
    if (!confirm('将替换车辆参数、轨面和手柄设置，清空本轮试验记录并复位。继续吗？')) return;
    send({ type: 'reset', config: { ...DEFAULT_CONFIG, ...(id === 'sil-case' ? reentryCase : {}) } });
  });
}
$('#apply-scene').addEventListener('click', () => applyScene({}));
function applyScene(overrides) {
  send({
    type: 'reset',
    config: {
      ...snapshot.config,
      scenario: $('#scenario').value,
      initialSpeedKmh: Number($('#initial-speed').value),
      dryMu: Number($('#dry-mu').value),
      inertia: Number($('#inertia').value),
      actuatorTau: Number($('#apply-tau').value),
      lowMu: Number($('#low-mu').value),
      gradePermille: Number($('#grade').value),
      ...overrides,
    },
  });
}

/* ---------- controller, algorithm parameters, link ---------- */
function switchTab(name) {
  document.querySelectorAll('#panel-tabs button').forEach((button) => button.classList.toggle('active', button.dataset.tab === name));
  ['scene', 'algo', 'link'].forEach((tab) => $('#tab-' + tab).classList.toggle('hidden', tab !== name));
}
$('#panel-tabs').addEventListener('click', (event) => {
  const button = event.target.closest('[data-tab]');
  if (button) switchTab(button.dataset.tab);
});
$('#controller-source').addEventListener('change', (event) => {
  send({ type: 'selectController', source: event.target.value });
  if (event.target.value === 'hardware') {
    switchTab('link');
    toast('请配置板卡地址并连接；收到有效回包后再开始试验。');
  }
});
$('#software-mode').addEventListener('change', (event) => {
  send({ type: 'selectController', source: 'software', softwareMode: event.target.value });
});
$('#board-params').addEventListener('input', (event) => {
  const input = event.target.closest('input[data-param]');
  if (!input) return;
  const key = input.dataset.param;
  const value = Number(input.value);
  $('#param-' + key).textContent = String(value);
  clearTimeout(paramTimer);
  paramTimer = setTimeout(() => send({ type: 'configureBoard', params: { [key]: value } }), 80);
});
const renderLink = browserDemo ? null : setupLink(send, toast);
const hilScope = document.querySelector('#hil-scope');
hilScope?.addEventListener('close',invalidate);
$('#disconnect').addEventListener('click', () => send({ type: 'disconnectUdp' }));
const CATCHUP_KEY = 'raillab3d.catchupMs';
function applyCatchup(value) {
  try { localStorage.setItem(CATCHUP_KEY, String(value)); } catch { /* Private mode keeps the default. */ }
  send({ type: 'configureScheduler', maxCatchupMs: value });
}
$('#catchup').addEventListener('change', (event) => applyCatchup(Number(event.target.value)));

/* ---------- run control ---------- */
$('#run').addEventListener('click', () => send({ type: state.running ? 'pause' : 'start' }));
$('#reset').addEventListener('click', () => send({ type: 'reset', config: { ...snapshot.config } }));
$('#export').addEventListener('click', () => {
  if (!history.length) { toast('请先运行一次试验'); return; }
  const head = ['time_s', 'vehicle_speed_kmh', 'distance_m', 'brake_distance_m', 'acceleration_mps2', 'handle_position_pct',
    'brake_demand_per_axle_N', 'controller_source', 'software_mode',
    ...[0, 1, 2, 3].flatMap((i) => ['axle' + (i + 1) + '_speed_kmh', 'axle' + (i + 1) + '_slip', 'axle' + (i + 1) + '_peak_mu',
      'axle' + (i + 1) + '_target_N', 'axle' + (i + 1) + '_brake_N', 'axle' + (i + 1) + '_contact_N']),
    'demo_time_s', 'demo_reference_kmh', 'demo_release_ratio', 'demo_apply_ratio',
    ...[1, 2, 3, 4].map(i => 'axle' + i + '_estimated_slip')];
  const rows = history.map((item) => [
    item.time, item.speedKmh, item.distance, item.brakeDistance, item.acceleration, item.config.handlePosition,
    Math.max(-item.config.handlePosition, 0) * item.config.brakeForceN / 100,
    item.controller?.source ?? '', item.controller?.source === 'software' ? item.controller.softwareMode : '',
    ...item.axles.flatMap((axle) => [axle.wheelSpeedKmh, axle.slip, axle.peakMu, axle.brakeTargetN, axle.brakeForceN, axle.contactForceN]),
    item.demo?.time, item.demo?.referenceKmh, item.demo?.release, item.demo?.apply,
    ...[0, 1, 2, 3].map(i => item.demo?.slips[i]),
  ]);
  appendV2(head, rows, history);
  const blob = new Blob(['\uFEFF' + [head, ...rows].map((row) => row.join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'raillab3d-' + snapshot.config.scenario + '-' + new Date().toISOString().replace(/[:.]/g, '-') + '.csv';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast('已导出 ' + history.length + ' 个采样点');
});
$('#chart-tabs').addEventListener('click', (event) => {
  const button = event.target.closest('[data-chart]');
  if (!button) return;
  chartMode = button.dataset.chart;
  if (chartMode === 'contact' && chartAxis.value === '-1') chartAxis.value = '0';
  document.querySelectorAll('#chart-tabs button').forEach((item) => item.classList.toggle('active', item === button));
  drawChart();
});
$('#cams').addEventListener('click', (event) => {
  const button = event.target.closest('[data-cam]');
  if (!button) return;
  cameraMode = button.dataset.cam;
  $('#axle-tags').classList.toggle('detail', inspecting());
  world.setCamera(cameraMode);
  document.querySelectorAll('#cams [data-cam]').forEach((item) => item.classList.toggle('active', item === button));
});

$('#xray').addEventListener('click', (event) => {
  xray = !xray;
  event.currentTarget.setAttribute('aria-pressed', String(xray));
  event.currentTarget.classList.toggle('active', xray);
  world.setXray(xray);
});

function inspecting() {
  return cameraMode === 'bogie' || cameraMode === 'rear';
}

let trackBands = [];

/* ---------- rendering ---------- */
function renderZones() {
  const key = JSON.stringify(snapshot.config.zones || []);
  if (key === zoneKey) return;
  if (document.activeElement?.matches('#zone-list input')) return;
  zoneKey = key;
  const zones = zoneList();
  $('#zone-list').innerHTML = zones.length
    ? '<p class="hint">编号 · 起点 m · 终点 m · μ（渐变区含终点 μ）</p>' + zones.map((zone, index) => `<div class="zone-row">
        <span>${index+1}</span>
        <input type="number" data-zone="${index}" data-field="start" value="${zone.start}" step="1" aria-label="起点 m"/>
        <input type="number" data-zone="${index}" data-field="end" value="${zone.end}" step="1" aria-label="终点 m"/>
        <input type="number" data-zone="${index}" data-field="mu" value="${zone.mu}" step="0.01" min="0" max="1" aria-label="μ"/>
        ${zone.endMu == null ? '' : `<input type="number" data-zone="${index}" data-field="endMu" value="${zone.endMu}" step="0.01" min="0" max="1" aria-label="终点 μ"/>`}
        <button class="icon" data-remove="${index}" aria-label="删除污染区">×</button>
      </div>`).join('')
    : '<p class="hint">还没有污染区。勾选“点选轨道添加”后点击轨道或线路条，或点“前方添加”。</p>';
}

function syncInputs() {
  const config = snapshot.config;
  const set = (selector, value) => {
    const element = $(selector);
    if (element && document.activeElement !== element) element.value = value;
  };
  set('#scenario', config.scenario);
  set('#initial-speed', config.initialSpeedKmh);
  set('#dry-mu', config.dryMu);
  set('#inertia', config.inertia);
  set('#apply-tau', config.actuatorTau);
  set('#low-mu', config.lowMu);
  set('#grade', config.gradePermille);
  trialPanel.preview({ ...config, scenario: $('#scenario').value });
  document.querySelectorAll('input[data-axle-mu]').forEach((input) => {
    if (document.activeElement === input) return;
    const value = Array.isArray(config.axleMu) ? config.axleMu[Number(input.dataset.axleMu)] : null;
    input.value = value === null || value === undefined ? '' : value;
  });
}

function renderStrip() {
  const min = view.distance - STRIP_BACK;
  const max = view.distance + STRIP_AHEAD;
  const percent = (position) => ((position - min) / (max - min)) * 100;
  $('#strip-range').textContent = Math.round(min) + ' – ' + Math.round(max) + ' m';
  $('#strip-zones').innerHTML = trackBands.map((zone) => {
    const from = percent(zone.start);
    const to = percent(zone.end);
    if (to <= 0 || from >= 100) return '';
    const left = Math.max(0, from);
    const width = Math.min(100, to) - left;
    return `<i style="left:${left}%;width:${width}%;--band:${zone.color}" title="${zone.title}"></i>`;
  }).join('');
  const axles = AXLE_OFFSETS_M.map((offset) => percent(view.distance - offset));
  const left = Math.min(...axles);
  const right = Math.max(...axles);
  $('#strip-train').innerHTML = `<span class="body" style="left:${left}%;width:${right - left}%"></span>`
    + axles.map((position, index) => `<span class="tick" style="left:${position}%;--c:${AXLE_COLORS[index]}"></span>`).join('');
}

function drawChart() {
  const canvas = $('#chart');
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width || !height) return;
  const ratio = Math.min(window.devicePixelRatio || 1, 2);
  if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
  }
  const context = canvas.getContext('2d');
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.clearRect(0, 0, width, height);
  const pad = { left: 40, right: 10, top: 10, bottom: 18 };
  const xmax = Math.max(30, snapshot.time);
  const xmin = Math.max(0, xmax - 30);
  const recent = history.filter((item) => item.time >= xmin);
  const data = recent.length ? recent : [snapshot];
  const demo = recent.some(s => s.demo);
  const sil = !!state.demo?.ratios;
  const key = chartMode + chartAxis.value + demo + sil;
  const lines = chartSeries(chartMode, Number(chartAxis.value), demo, sil);
  if (legendKey !== key) {
    legendKey = key;
    $('#chart-legend').innerHTML = lines.map(l => `<span><b style="background:${l.color}"></b>${l.label}</span>`).join('')
      + (chartMode === 'speed' ? ' km/h' : chartMode === 'slip' ? ' %' : chartMode === 'mu' ? '' : ' kN');
  }
  let min = 0, max = 0;
  for (const line of lines) for (const item of data) {
    const v = line.read(item);
    if (v < min) min = v;
    if (v > max) max = v;
  }
  let ymin = 0;
  let ymax;
  if (chartMode === 'speed') ymax = Math.max(100, Math.ceil(Math.max(snapshot.config.initialSpeedKmh, max) / 20) * 20);
  else if (chartMode === 'mu') ymax = Math.max(0.04, Math.ceil((max + 0.005) / 0.04) * 0.04);
  else if (chartMode === 'slip') {
    ymin = Math.min(-5, Math.floor(min / 10) * 10);
    ymax = Math.max(20, Math.ceil(max / 20) * 20);
  } else ymax = Math.max(30, Math.ceil(max / 10) * 10);
  const x = (value) => pad.left + ((value - xmin) / (xmax - xmin)) * (width - pad.left - pad.right);
  const y = (value) => height - pad.bottom - ((value - ymin) / (ymax - ymin)) * (height - pad.top - pad.bottom);

  context.strokeStyle = 'rgba(255, 255, 255, 0.08)';
  context.fillStyle = 'rgba(255, 255, 255, 0.45)';
  context.font = '10px ui-monospace, Menlo, monospace';
  context.lineWidth = 1;
  for (let i = 0; i <= 4; i += 1) {
    const value = ymin + ((ymax - ymin) * i) / 4;
    context.beginPath();
    context.moveTo(pad.left, y(value));
    context.lineTo(width - pad.right, y(value));
    context.stroke();
    context.textAlign = 'right';
    context.fillText(value.toFixed(chartMode === 'mu' ? 2 : 0), pad.left - 6, y(value) + 3);
  }
  for (let i = 0; i <= 6; i += 1) {
    const value = xmin + ((xmax - xmin) * i) / 6;
    context.textAlign = 'center';
    context.fillText(value.toFixed(0) + 's', x(value), height - 5);
  }

  context.save();
  context.beginPath();
  context.rect(pad.left, pad.top, width - pad.left - pad.right, height - pad.top - pad.bottom);
  context.clip();
  for (const line of lines) {
    context.strokeStyle = line.color;
    context.setLineDash(line.dashed ? [5, 3] : []);
    context.lineWidth = 1.6;
    context.beginPath();
    let last;
    for (const item of data) {
      const value = line.read(item);
      if (!Number.isFinite(value)) { last = undefined; continue; }
      if (item.time - last <= 0.15) context.lineTo(x(item.time), y(value));
      else context.moveTo(x(item.time), y(value));
      last = item.time;
    }
    context.stroke();
  }
  context.restore();
  if (!history.length) {
    context.fillStyle = 'rgba(255, 255, 255, 0.4)';
    context.textAlign = 'center';
    context.fillText('开始试验后记录曲线', width / 2, height / 2);
  }
}

function render() {
  const config = snapshot.config;
  const bridge = state.bridge || {};
  const controller = state.controller || { source: 'software', softwareMode: 'demo' };
  const software = controller.source !== 'hardware';
  $('#run').disabled = !online || (!state.running && (!bridge.receiving || (!bridge.freeDrive && snapshot.stopped && config.handlePosition <= 0)));
  $('#run').textContent = state.running ? '暂停试验' : '开始试验';
  $('#run-dot').classList.toggle('running', !!state.running);
  $('#run-state').textContent = !online ? '服务离线'
    : state.running ? '运行中'
      : snapshot.stopped && snapshot.time > 0 ? '已停车'
        : snapshot.time > 0 ? '已暂停'
          : bridge.receiving ? '待开始' : '等待回包';
  $('#sim-time').textContent = clock(snapshot.time);
  $('#speed-readout').textContent = fmt(snapshot.speedKmh) + ' km/h';
  $('#scene-label').textContent = (SCENARIOS.find((item) => item.id === config.scenario) || {}).name || config.scenario;
  if (!handleEditing) renderHandle(config.handlePosition);
  $('#demand-brake').textContent = fmt(Math.max(-config.handlePosition, 0) * config.brakeForceN / 100000, 2);
  $('#demand-traction').textContent = fmt(Math.max(config.handlePosition, 0) * config.tractionForceN / 100000, 2);

  const key = JSON.stringify(config);
  const visual = state.running ? null : JSON.stringify([snapshot.time, snapshot.distance, snapshot.speedKmh, snapshot.axles]);
  if (state.running || key !== configKey || visual !== lastVisual) {
    lastVisual = visual;
    invalidate();
    if (key !== configKey) trackBands = bands(config);
    renderStrip();
    drawChart();
    $('#axle-cards').innerHTML = snapshot.axles.map((axle, index) => `<div class="axle-card ${axle.state}" style="--c:${AXLE_COLORS[index]}">
        <div><b>${index + 1} 轴</b><span>${STATE_LABEL[axle.state] || '滚动'}</span></div>
        <strong>${fmt(axle.wheelSpeedKmh)}<small>km/h</small></strong>
        <p>滑移 ${fmt(axle.slip * 100)}% · μ ${fmt(axle.mu, 2)} · ${fmt(axle.brakeForceN / 1000)} kN</p>
      </div>`).join('');
    tags.forEach((tag, index) => {
      const axle = snapshot.axles[index];
      tag.dataset.state = axle.state;
      tag.querySelector('i').textContent = STATE_LABEL[axle.state] || '';
      tag.querySelector('small').textContent = '滑移 ' + fmt(axle.slip * 100) + '% · 实际制动力 ' + fmt(axle.brakeForceN / 1000, 2) + ' kN';
      const fraction = axle.brakeForceN / Math.max(config.brakeForceN, 1);
      tag.style.setProperty('--force', Math.min(1, Math.max(0, fraction)));
    });
  }

  if (key !== configKey) {
    configKey = key;
    syncInputs();
  }
  renderZones();

  if (document.activeElement !== $('#controller-source')) $('#controller-source').value = controller.source;
  if (document.activeElement !== $('#software-mode')) $('#software-mode').value = controller.softwareMode;
  $('#software-mode-field').classList.toggle('hidden', !software);
  const sil = software && controller.softwareMode === 'v2';
  $('#demo-controls').classList.toggle('hidden', sil);
  $('#sil-panel').classList.toggle('hidden', !sil);
  if (sil) {
    const d = state.demo;
    $('#sil-status').textContent = d?.ratios
      ? '参考速度 ' + fmt(d.referenceKmh) + ' km/h · 输出保留比例\n' + d.ratios.map((v,i) =>
        (i+1) + ' 轴　' + v + '%　' + (d.flags[i] ? '判滑' : '未判滑') + (d.heavy[i] ? ' · 重滑' : '') +
        (d.recovering[i] ? ' · 恢复中' : '') + (d.faults[i] ? ' · 反馈异常' : '')).join('\n')
      : '开始试验后显示四轴判滑与制动力比例';
  }
  $('#controller-help').textContent = sil ? 'V2.0 软件在环 · 每 30 ms 计算一次。参考速度来自四轴轮速，目标下一拍生效，实际力由执行器模型计算。' : browserDemo ? '在线版在当前标签页独立计算，刷新会清空记录。外部 UDP 仅限本地版。' : software
    ? '软件板卡经本机 UDP 返回四轴制动力；示范算法不代表真实板卡。'
    : '制动力只采用外部 UDP 回包；没有有效回包不能开始试验。';
  const params = state.boardParams || {};
  document.querySelectorAll('input[data-param]').forEach((input) => {
    const value = params[input.dataset.param];
    if (!Number.isFinite(value)) return;
    if (document.activeElement !== input) input.value = value;
    $('#param-' + input.dataset.param).textContent = String(value);
  });

  $('#link-state').textContent = !online ? '服务离线' : sil ? '软件在环 · 无 UDP' : bridge.receiving ? '通信正常' : bridge.connected ? '已连接，等待板卡回包' : '未连接';
  $('#link-counts').textContent = (bridge.tx || 0) + ' / ' + (bridge.rx || 0);
  $('#link-invalid').textContent = (bridge.invalid || 0) + ' / ' + (bridge.stale || 0);
  $('#link-age').textContent = online && Number.isFinite(bridge.ageMs) ? fmt(bridge.ageMs, 0) + ' ms' : '—';
  $('#link-overruns').textContent = state.timing?.overruns ?? 0;
  $('#link-loop').textContent = Number.isFinite(state.timing?.maxLoopMs) ? fmt(state.timing.maxLoopMs, 0) + ' ms' : '—';
  const quality = world.quality();
  $('#link-quality').textContent = quality.label + ' · ' + quality.ratio.toFixed(2) + '×';
  $('#link-stall').textContent = Number.isFinite(bridge.hostStallMs) ? fmt(bridge.hostStallMs, 0) + ' ms' : '—';
  const catchup = $('#catchup');
  if (document.activeElement !== catchup && Number.isFinite(state.timing?.maxCatchupMs)) {
    if (![...catchup.options].some((option) => Number(option.value) === state.timing.maxCatchupMs)) {
      catchup.add(new Option(String(state.timing.maxCatchupMs), String(state.timing.maxCatchupMs)));
    }
    catchup.value = String(state.timing.maxCatchupMs);
  }
  $('#notice').hidden = !notice || state.running;
  $('#notice').textContent = notice;
  renderLink?.(bridge, software, state, online);
  $('#udp-fields').disabled = software || !online;
}

/* ---------- animation ---------- */
function invalidate() {
  if (framePending) return;
  framePending = true;
  requestAnimationFrame(frame);
}

function frame(now) {
  framePending = false;
  if (hilScope?.open) return; // The scope covers the WebGL view. Simulation and sampling continue.
  const advancing = online && state.running;
  const detail = inspecting();
  world.update(motion.read(now), snapshot, detail, trackBands);
  world.render(now, advancing);
  let previous = null;
  tags.forEach((tag, index) => {
    const point = world.project(-AXLE_OFFSETS_M[index], detail ? 1.53 : TAG_HEIGHT, 0);
    if (previous && Math.abs(point.x - previous.x) < (detail ? 206 : 66) && Math.abs(point.y - previous.y) < (detail ? 52 : 24)) {
      point.y = previous.y - (detail ? 54 : 25);
    }
    previous = point;
    tag.style.transform = 'translate(' + point.x.toFixed(1) + 'px, ' + point.y.toFixed(1) + 'px) translate(-50%, -100%)';
    tag.style.opacity = point.visible ? '1' : '0';
  });
  if (advancing) invalidate();
}

function connect() {
  socket = connectSimulation();
  socket.addEventListener('open', () => { online = true; render(); });
  socket.addEventListener('message', (event) => {
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    renderLink?.handleMessage(message);
    if (message.type === 'error') { toast(message.message); return; }
    if (message.type !== 'state' || !message.snapshot) return;
    state = message;
    snapshot = message.snapshot;
    const events = Array.isArray(state.events) ? state.events : [];
    const latest = events[events.length - 1];
    if (latest && latest.time !== lastEventTime) {
      lastEventTime = latest.time;
      if (eventPrimed && latest.level !== 'info') { notice = latest.message; toast(latest.message); }
      eventPrimed = true;
    }
    if (state.running) notice = '';
    if (!schedulerApplied) {
      schedulerApplied = true;
      let stored = 500;
      try {
        const value = Number(localStorage.getItem(CATCHUP_KEY));
        if (Number.isFinite(value) && value >= 20 && value <= 2000) stored = value;
      } catch { /* Default applies. */ }
      if (state.timing?.maxCatchupMs !== stored) applyCatchup(stored);
    }
    if (snapshot.time < lastTime || (snapshot.time === 0 && lastTime > 0)) {
      history = [];
      lastTime = -1;
    }
    if (snapshot.time > lastTime) {
      if (snapshot.time > 0) {
        history.push({ ...snapshot, controller: { ...state.controller }, demo: state.demo });
        if (history.length > 6000) history.shift();
      }
      lastTime = snapshot.time;
    }
    trialPanel.accept(state);
    motion.accept(snapshot, state.running, performance.now());
    render();
  });
  socket.addEventListener('close', () => {
    online = false;
    trialPanel.disconnect();
    state.running = false;
    motion.accept(snapshot, false, performance.now());
    invalidate();
    render();
    setTimeout(connect, 2000);
  });
  socket.addEventListener('error', () => socket.close());
}

window.addEventListener('resize', drawChart);
render();
connect();

if (browserDemo) {
  const { mountTour } = await import('./tour.js');
  mountTour({ three: true, switchTab, running: () => state.running, toast });
}
