import { setupLink } from "./hil-link.js";
import { appendV2 } from './v2-csv.mjs';
import { connectSimulation, browserDemo } from './connection.js';
import '@phosphor-icons/web/regular';
import '@fontsource/ibm-plex-mono/latin-400.css';
import '@fontsource/ibm-plex-mono/latin-500.css';
import './style.css';
import { DEFAULT_CONFIG, SCENARIOS, ADHESION_TABLE, Simulation } from './physics.mjs';

const workspaceSubtitle = (browserDemo ? '在线版仅支持浏览器独立仿真。' : '操作驾驶手柄，以同一车辆模型连接软件板卡或真实板卡。');
const colors = ['#d38735', '#4d85c8', '#9164ad', '#34a08c'];
const $ = (s) => document.querySelector(s);
const escape = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const icon = name => `<i class="ph ph-${name}" aria-hidden="true"></i>`;
const fmt = (v, n = 1) => Number.isFinite(Number(v)) ? Number(v).toFixed(n) : '—';
let snapshot = new Simulation().snapshot();
let state = { running: false, controller: { source: 'software', softwareMode: 'demo' }, bridge: {}, timing: {}, events: [] };
let socket, online = false, activeTab = 'workspace', history = [], lastTime = -1, chartMode = 'speed', showVehicle = true;
let toastTimer, lastConfigKey = '', handleEditing = false, handleDrag = null;

$('#app').innerHTML = `
<aside class="sidebar">
  <a class="brand" href="#workspace" aria-label="RailLab 首页"><span class="brand-mark">${icon('train-simple')}</span><span>RailLab<small>轮轨动力学实验室</small></span></a>
  <div class="sidebar-label">试验工作区</div>
  <nav aria-label="主导航">
    <button data-tab="workspace" aria-label="仿真工作台" title="仿真工作台" class="nav-item active">${icon('sliders-horizontal')}<span>仿真工作台</span><span class="nav-key">01</span></button>
    <button data-tab="scenarios" aria-label="验证场景" title="验证场景" class="nav-item">${icon('stack')}<span>验证场景</span><span class="nav-key">05</span></button>
    <button data-tab="model" aria-label="物理模型" title="物理模型" class="nav-item">${icon('function')}<span>物理模型</span></button>
    <button data-tab="connection" aria-label="板卡通信" title="板卡通信" class="nav-item">${icon('plugs-connected')}<span>板卡通信</span><span class="nav-dot" id="nav-connection-dot"></span></button>
    <button data-tab="guide" aria-label="操作说明" title="操作说明" class="nav-item">${icon('book-open')}<span>操作说明</span></button>
  </nav>
  <div class="sidebar-note"><span class="small-caps">THE PHYSICS COMES FIRST</span><p>从轮轨接触出发，<br>让每一次滑行可被验证。</p><div class="mini-rail"><span></span><span></span><span></span><span></span></div></div>
  <div class="sidebar-bottom"><span class="local-indicator"></span><span>本机仿真服务<small id="service-state">正在连接…</small></span>${icon('desktop')}</div>
</aside>
<div class="shell">
  <header class="topbar"><div class="breadcrumb">试验工作区 <span>/</span> <strong id="breadcrumb-name">仿真工作台</strong></div><div class="top-meta"><span>4 AXLES</span><b></b><span>纵向动力学</span><span class="prototype-tag">工程原型</span></div></header>
  <main>
    <section class="page-heading"><div><div class="eyebrow">WHEEL–RAIL DYNAMICS</div><h1 id="page-title">防滑验证工作台<span class="title-dot">.</span></h1><p id="page-subtitle">${workspaceSubtitle}</p></div><div class="heading-actions"><button class="button secondary" id="export">${icon('download-simple')}导出数据</button><button class="button secondary" id="reset">${icon('arrow-counter-clockwise')}复位</button><button class="button primary" id="run" disabled>${icon('play')}<span>开始试验</span></button></div></section>
    <div class="status-strip"><div><span class="status-dot" id="run-dot"></span><strong id="run-state">等待服务</strong><span class="status-divider"></span><span id="control-label">软件板卡 · UDP</span><span class="subtle">·</span><span id="scene-label">单轴低粘着</span></div><div><span>仿真时间 <b class="mono" id="sim-time">00:00.000</b></span><span class="status-divider"></span><span id="step-label">积分步长 ≤ 1 ms</span></div></div>

    <section class="tab-view" id="view-workspace">
      <section class="panel source-panel" aria-label="控制器来源">
        <div class="field"><label for="controller-source">${browserDemo ? '控制器来源' : '控制器来源 · 两种来源共用车辆模型'}</label><select id="controller-source"><option value="software">软件板卡 · 本机</option><option value="hardware">真实板卡 · 外部 UDP</option></select></div>
        <div class="field" id="software-mode-field"><label for="software-mode">软件板卡行为</label><select id="software-mode"><option value="demo">示范防滑</option><option value="v2">V2.0 防滑 · 软件在环</option><option value="open">需求直通 · 无防滑对照</option></select></div>
        <div class="source-status"><div class="controller-link-state"><span class="status-dot" id="controller-dot"></span><span id="controller-readiness">等待通信</span></div><div class="button-row"><button class="button secondary" data-guide-tab="connection">${icon('plugs-connected')}通信设置</button><button class="button secondary hidden" id="reconnect-software">重连软件板卡</button></div></div>
        <p class="field-help" id="controller-help">软件板卡接收手柄需求与轮速，通过 UDP 返回各轴制动力。</p>
      </section>
      <div class="metrics">
        <article class="metric"><div>车体参考速度 ${icon('gauge')}</div><strong id="metric-speed">80.0 <small>km/h</small></strong><p>仿真真值<span>不向板卡输出</span></p></article>
        <article class="metric"><div>最大轮速差 ${icon('arrows-out-line-horizontal')}</div><strong id="metric-delta">0.00 <small>km/h</small></strong><p>车体与轮缘速度的最大差值<span id="delta-axle">AXLE 01</span></p></article>
        <article class="metric"><div>整车减速度 ${icon('trend-down')}</div><strong id="metric-decel">0.00 <small>m/s²</small></strong><p>由轮轨合力计算<span id="total-force">0.0 kN</span></p></article>
        <article class="metric"><div>本次制动距离 ${icon('ruler')}</div><strong id="metric-distance">0.0 <small>m</small></strong><p>从目标制动力首次大于零起累计<span id="distance-state">待开始</span></p></article>
      </div>
      <div class="workspace-grid">
          <section class="panel control-panel driver-panel">
            <div class="panel-head"><h2>${icon('sliders-horizontal')}驾驶手柄</h2><span class="small-tag">LIVE</span></div>
            <div class="handle-readout"><span id="handle-mode">惰行</span><strong><span id="handle-value">0</span><small>%</small></strong></div>
            <div class="lever-console">
              <span class="lever-screw screw-tl" aria-hidden="true"></span><span class="lever-screw screw-tr" aria-hidden="true"></span><span class="lever-screw screw-bl" aria-hidden="true"></span><span class="lever-screw screw-br" aria-hidden="true"></span>
              <span class="lever-plate-title" aria-hidden="true">MASTER CONTROLLER</span>
              <div class="lever-slot" aria-hidden="true"></div><div class="lever-neutral-line" aria-hidden="true"></div>
              <div class="lever-scale" aria-hidden="true">${[100,50,0,-50,-100].map(v=>`<span style="--tick:${(100-v)/2}%">${v>0?'+':''}${v}</span>`).join('')}</div>
              <div class="lever-zones" aria-hidden="true"><span class="zone-traction">前推 ↑<b>牵引</b></span><span class="zone-neutral">中位<b>惰行</b></span><span class="zone-brake"><b>制动</b>后拉 ↓</span></div>
              <div id="driver-handle" class="lever-travel" role="slider" tabindex="0" aria-label="驾驶手柄" aria-orientation="vertical" aria-valuemin="-100" aria-valuemax="100" aria-valuenow="0" aria-valuetext="惰行 0%" aria-describedby="lever-help">
                <div class="lever-carriage" aria-hidden="true"><div class="lever-grip"><span class="lever-boot"></span><span class="lever-shaft"></span><span class="lever-knob"><span class="lever-knob-top"></span><span class="lever-knob-face"></span></span></div></div>
              </div>
            </div>
            <p class="lever-help" id="lever-help">握住手柄前后拖动，松手保持位置。中位轻吸附；↑ ↓ 微调，空格回零。</p>
            <div class="mode-buttons handle-presets" id="handle-presets"><button data-handle="-100">${icon('disc')}全制动</button><button data-handle="0" class="active">${icon('wind')}回零</button><button data-handle="100">${icon('lightning')}全牵引</button></div>
            <dl class="handle-demands"><div><dt>发给板卡的每轴制动需求</dt><dd><span id="handle-brake-demand">0.0</span> kN</dd></div><div><dt>本机每轴牵引需求</dt><dd><span id="handle-traction-demand">0.0</span> kN</dd></div></dl>
            <p class="field-help">手柄提出需求，板卡返回执行指令。回零后，制动力按板卡回包和执行器释放过程变化。</p>
          </section>
        <div class="main-column">
          <section class="panel chart-panel"><div class="panel-head"><div><h2>速度与滑移响应</h2><p>连续积分 · 实时采样</p></div><div class="segmented" id="chart-tabs"><button class="active" data-chart="speed">速度</button><button data-chart="slip">滑移率</button><button data-chart="force">制动力</button></div></div><div class="chart-legend"><button id="toggle-vehicle" class="legend-button"><b style="background:#243746"></b>车体参考</button>${colors.map((c,i)=>`<span><b style="background:${c}"></b>${i+1} 轴</span>`).join('')}<span class="legend-note" id="chart-window">最近 30 s</span></div><div id="response-chart" class="response-chart" role="img" aria-label="车辆与各轴实时响应曲线"></div><div class="chart-foot"><span>${icon('info')}<span id="chart-footnote">低粘着改变轮轨力，轮速差由动力学自然产生。</span></span><span class="mono" id="sample-count">0 SAMPLES</span></div></section>
          <section class="panel vehicle-panel"><div class="panel-head"><div><h2>四轴状态</h2><p>每轴独立转动 · 共用车体平动</p></div><div class="direction">运行方向 ${icon('arrow-right')}</div></div><div id="vehicle-diagram" class="vehicle-diagram"></div><div id="axle-cards" class="axle-cards"></div></section>
        </div>
        <aside class="control-column">
          <section class="panel control-panel">
            <div class="panel-head"><h2>${icon('stack')}试验场景</h2></div>
            <div class="field"><label for="scenario-select">粘着场景</label><select id="scenario-select">${SCENARIOS.map(s=>`<option value="${escape(s.id)}">${escape(s.name)}</option>`).join('')}</select></div><div class="scenario-hint" id="scenario-hint">${icon('drop')}<span>第 1 轴 · 2–10 s 进入低粘着</span></div><div class="form-two"><div class="field"><label for="initial-speed">初始速度 <small>km/h</small></label><input type="number" id="initial-speed" value="80" min="0" max="160" step="5"/></div><div class="field"><label for="low-mu">低粘着峰值 μ</label><input type="number" id="low-mu" value="0.06" min="0.01" max="0.6" step="0.01"/></div></div><button class="button full secondary" id="apply-scene">${icon('check')}应用场景并复位</button>
          </section>
          <section class="panel adhesion-panel"><div class="panel-head"><h2>轮轨粘着曲线</h2><span class="subtle">μ – λ</span></div><div id="adhesion-chart" role="img" aria-label="粘着系数与滑移率曲线"></div><div class="adhesion-caption"><span><b></b>基准轨面</span><span><b></b>低粘着轨面</span><span>峰值 λ = 3%</span></div></section>
        </aside>
      </div>
      <section class="panel detail-panel"><div class="panel-head"><h2>各轴测量与执行量</h2><span class="subtle">轮缘等效力 · 夹钳与传动模型另行标定</span></div><div class="table-scroll"><table><thead><tr><th>轮轴</th><th>轮缘线速度 <small>km/h</small></th><th>滑移率 <small>%</small></th><th>当前峰值 μ</th><th>目标制动力 <small>kN</small></th><th>实际制动力 <small>kN</small></th><th>轮轨纵向力 <small>kN</small></th><th>状态</th></tr></thead><tbody id="axle-table"></tbody></table></div></section>
    </section>

    <section class="tab-view hidden" id="view-scenarios"><div class="section-intro"><h2>用可重复的工况，验证同一套防滑逻辑。</h2><p>改变粘着条件，不直接修改轮速。每次应用场景都会复位状态，便于进行有防滑 / 无防滑对照。</p></div><div id="scenario-gallery" class="scenario-gallery"></div><section class="panel methodology"><h2>建议验证顺序</h2><div class="steps"><div><b>01</b><h3>建立基线</h3><p>干燥轨面下检查牵引、惰行与 80 km/h 制动。</p></div><div><b>02</b><h3>制造滑行</h3><p>关闭防滑，观察低粘着轴自然失速与抱死。</p></div><div><b>03</b><h3>闭环对照</h3><p>同参数接入板卡，比较滑移峰值、恢复时间与停车距离。</p></div><div><b>04</b><h3>检查边界</h3><p>验证全轴滑行、低速停车、丢包与过期指令。</p></div></div><p class="note">当前原型不自动给出“通过”判定：停车距离与抱死阈值需依据车辆参数及采用的试验标准确定。</p></section></section>

    <section class="tab-view hidden" id="view-model"><div class="model-grid"><section class="panel model-principles"><div class="eyebrow">FIRST PRINCIPLES</div><h2>一套力学模型，贯穿牵引、惰行和制动。</h2><p>车体速度与各轮对角速度都是状态量。轮轨接触力同时作用于车体平动与轮对转动，滑行是耦合求解的结果。</p><div class="equation"><span>车体平动</span><code>M · dv/dt = ΣFᵢ − Fᵣₑₛ − Mg sinθ</code></div><div class="equation"><span>轮对转动</span><code>Jᵢ · dωᵢ/dt = Tₜᵣ,ᵢ − Tᵦᵣ,ᵢ − rᵢFᵢ</code></div><div class="equation"><span>制动滑移率</span><code>λᵢ = (v − rᵢωᵢ) / max(|v|, vε)</code></div><div class="equation"><span>执行器响应</span><code>T(t+Δt) = T* + (T(t) − T*)e^(−Δt/τ)</code></div><p class="note">Fᵢ 以运行方向为正。制动时轮轨力为负，而制动转矩为正的阻力矩；轮缘制动力乘滚动半径后才能参与转动方程。</p></section><section class="panel parameter-panel"><div class="panel-head"><h2>基础车辆参数</h2><span class="small-tag">4 AXLES</span></div><form id="model-form"><div class="field"><label for="mass">车辆平动质量 <small>kg</small></label><input id="mass" name="mass" type="number" min="1000" max="200000" step="10" value="35280"/></div><div class="form-two"><div class="field"><label for="radius">滚动半径 <small>m</small></label><input id="radius" name="radius" type="number" min="0.2" max="0.8" step="0.01" value="0.42"/></div><div class="field"><label for="inertia">每轴转动惯量 <small>kg·m²</small></label><input id="inertia" name="inertia" type="number" min="10" max="1000" step="10" value="100"/></div></div><div class="form-two"><div class="field"><label for="actuatorTau">制动力建立 <small>s</small></label><input id="actuatorTau" name="actuatorTau" type="number" min="0.01" max="2" step="0.01" value="0.2"/></div><div class="field"><label for="releaseTau">制动力释放 <small>s</small></label><input id="releaseTau" name="releaseTau" type="number" min="0.01" max="2" step="0.01" value="0.08"/></div></div><div class="form-two"><div class="field"><label for="dryMu">基准峰值 μ</label><input id="dryMu" name="dryMu" type="number" min="0.05" max="0.6" step="0.01" value="0.24"/></div><div class="field"><label for="gradePermille">坡度 <small>‰ · 正值上坡</small></label><input id="gradePermille" name="gradePermille" type="number" min="-60" max="60" step="1" value="0"/></div></div><div class="form-two"><div class="field"><label for="brakeForceN">全制动每轴需求 <small>N</small></label><input id="brakeForceN" name="brakeForceN" type="number" min="0" max="100000" step="500" value="20000"/></div><div class="field"><label for="tractionForceN">全牵引每轴需求 <small>N</small></label><input id="tractionForceN" name="tractionForceN" type="number" min="0" max="100000" step="500" value="12000"/></div></div><p class="field-help">手柄百分比线性映射到每轴标称需求；这是原型假设，需按车辆控制特性标定。</p><button type="submit" class="button secondary full">应用参数并复位</button></form></section></div><section class="panel assumptions"><h2>模型边界与参数来源</h2><div class="assumption-grid"><div><h3>${icon('file-text')}文档给定</h3><p>35,280 kg 总质量、4 轴、80 km/h 验证工况，及附录的粘着曲线。基准峰值 μ = 0.24，峰值滑移率为 0.03。</p></div><div><h3>${icon('sliders')}待实测标定</h3><p>0.42 m 半径、100 kg·m² 轮对惯量、制动建立 200 ms / 释放 80 ms、运行阻力及低粘着曲线均为原型假设。</p></div><div><h3>${icon('info')}尚未包含</h3><p>动态轴重转移、车辆纵向冲动、温度与盘片摩擦、传感器噪声和轮径差。当前正向运行模型不支持倒车。</p></div></div></section></section>

    <section class="tab-view hidden" id="view-connection"><section class="panel architecture"><div class="panel-head"><div><h2>Windows 本机闭环架构</h2><p>两种控制器共用本机车辆模型。本页配置通信；开始、暂停与复位在工作台操作。</p></div><span class="small-tag">SOFT REAL-TIME</span></div><div class="flow"><div>${icon('browser')}<h3>浏览器工作台</h3><p>驾驶手柄 · 试验控制 · 曲线</p></div><span>WebSocket<br>${icon('arrows-left-right')}</span><div>${icon('desktop')}<h3>本机仿真服务</h3><p>轮轨模型 · 执行器 · 时钟</p></div><span>UDP / TRDP<br>${icon('arrows-left-right')}</span><div>${icon('cpu')}<h3>软件 / 真实板卡</h3><p>接收手柄需求和轮速 · 返回制动力</p></div></div></section><div class="connection-grid"><section class="panel parameter-panel"><div class="panel-head"><h2>UDP 连接配置</h2><span class="connection-status" id="udp-badge">未连接</span></div><p class="field-help" id="connection-source-help">软件板卡由服务自动连接，下方配置仅用于真实板卡。</p><form id="udp-form"><fieldset id="hardware-fields"><div class="field"><label for="udp-host">板卡 IPv4 地址</label><input id="udp-host" name="host" value="127.0.0.1" required/></div><div class="form-two"><div class="field"><label for="udp-port">板卡接收端口</label><input type="number" id="udp-port" name="port" value="9001" min="1024" max="65535"/></div><div class="field"><label for="udp-local">本机接收端口</label><input type="number" id="udp-local" name="localPort" value="9000" min="1024" max="65535"/></div></div><div class="field"><label for="udp-unit">板卡输出单位（已确认 N）</label><select id="udp-unit" name="commandUnit"><option value="N">轮缘等效力 · N</option><option value="N*m">轮轴制动力矩 · N·m</option></select></div><p class="field-help">已确认每轴轮缘等效制动力 N；当前按目标指令处理。此选项使用 JSON 示例协议。</p><div class="form-two"><div class="field"><label for="udp-cycle">发送周期 <small>ms</small></label><input type="number" id="udp-cycle" name="cycleMs" value="20" min="5" max="100"/></div><div class="field"><label for="udp-watchdog">指令超时 <small>ms</small></label><input type="number" id="udp-watchdog" name="watchdogMs" value="100" min="20" max="2000"/></div></div><div class="button-row"><button type="submit" class="button primary">${icon('plugs-connected')}连接真实板卡</button><button type="button" id="disconnect" class="button secondary">断开</button></div></fieldset></form></section><section class="panel connection-monitor"><div class="panel-head"><h2>通信监视</h2><span id="udp-mode-label">等待连接</span></div><dl class="telemetry-list"><div><dt>已发送数据包</dt><dd id="udp-tx">0</dd></div><div><dt>有效指令包</dt><dd id="udp-rx">0</dd></div><div><dt>无效 / 过期包</dt><dd id="udp-invalid">0 / 0</dd></div><div><dt>最近指令距今</dt><dd id="udp-age">—</dd></div><div><dt>调度超期</dt><dd id="timing-overruns">0</dd></div></dl><div class="protocol-note"><h3>发给板卡的量</h3><p>网页手柄位置、每轴标称制动需求（N）、各轴轮缘线速度（m/s）、试验运行状态、序号与仿真时间。车体真值和轨面粘着系数留在仿真侧。</p><h3>板卡返回的量</h3><p>四轴独立制动指令。软件板卡和真实板卡均通过 UDP 返回；无有效指令不能开始，超时暂停，不会切换到其他控制器。</p></div></section></div><div class="note">Windows 与 Node.js 的调度属于软实时。1 ms 是模型积分步长，不是经验证的硬件实时性保证；正式 HIL 试验需测量延迟、抖动及截止期违约。</div></section>
    <section class="tab-view hidden guide-page" id="view-guide" aria-label="操作说明内容">
      <section class="panel guide-section guide-intro">
        <div class="guide-heading"><span class="guide-icon">${icon('book-open')}</span><div><h2>先确认制动力来自哪里，再开始试验</h2><p>曲线有变化，不代表真实板卡已经参与。</p></div></div>
        <p>本软件计算车体与四轴轮对的运动。未接真实板卡时，由软件板卡经本机 UDP 提供制动力；只有真实板卡接入闭环后，才能评估你们的防滑算法对模型的控制表现。</p>
        <div class="guide-callout">顶部状态栏显示当前控制方式。打开操作说明、切换页面或关闭浏览器都不会自动暂停试验；阅读或退出前需要停止积分时，请先在工作台点击「暂停试验」。</div>
        <div class="guide-links"><button class="button secondary" data-guide-tab="workspace">返回仿真工作台 ${icon('arrow-up-right')}</button><button class="button secondary" data-guide-tab="connection">前往板卡通信 ${icon('arrow-up-right')}</button></div>
      </section>

      <section class="panel guide-section">
        <h2>两种控制器来源，共用一个车辆模型</h2>
        <div class="table-scroll"><table class="guide-table"><caption>车辆模型始终在本机；两种控制器都必须通过 UDP 收需求、发指令。软件板卡可选择两种行为。</caption><thead><tr><th scope="col">控制方式</th><th scope="col">制动目标来源</th><th scope="col">是否需要 UDP 回包</th><th scope="col">结果应如何理解</th></tr></thead><tbody>
          <tr><th scope="row">软件板卡 · 需求直通</th><td>软件板卡将手柄对应的每轴标称需求原样回传。</td><td>必须；服务自动建立本机 UDP</td><td>无防滑对照。滑行与抱死仍由物理模型自然产生。</td></tr>
          <tr><th scope="row">软件板卡 · 示范防滑</th><td>软件板卡依据收到的轮速与需求计算四轴指令。</td><td>必须；与真实板卡使用同一 UDP 通道</td><td>演示闭环响应，不代表你们板卡的算法。</td></tr>
          <tr><th scope="row">真实板卡 · UDP 闭环</th><td>UDP 对端返回的四个独立制动目标，单位 N。</td><td>必须有合法且未过期的回包</td><td>需确认对端是真实板卡；mock-board 回包只能验证软件链路。</td></tr>
        </tbody></table></div>
        <p class="guide-small">「指令有效」表示收到符合示例协议的回包，不会自动识别是真实板卡还是模拟程序。控制器来源是用户选择，不是硬件身份认证。UDP 回包只控制制动；正向手柄由本机牵引模型执行。</p>
        <dl class="guide-definitions">
          <div><dt>文档给定</dt><dd>35,280 kg 总质量、4 轴、80 km/h 验证工况及粘着曲线。</dd></div>
          <div><dt>待标定参数</dt><dd>0.42 m 滚动半径、每轴 100 kg·m² 惯量、制动建立 / 释放 200 / 80 ms，以及运行阻力等，均是原型假设。</dd></div>
          <div><dt>计算结果</dt><dd>车体速度、轮速、滑移率、轮轨接触力和停车距离由模型积分得到；接入板卡后，这些仍是仿真结果。</dd></div>
        </dl>
      </section>

      <div class="guide-columns">
        <section class="panel guide-section">
          <div class="guide-section-label">01 / 软件板卡试验</div><h2>先做需求直通，再做示范防滑对照</h2>
          <ol class="guide-steps">
            <li><strong>确认服务已连接</strong><p>在工作台查看「本机仿真服务」。首次在 Windows 使用时，安装 Node.js 22.12+，在项目目录执行下方命令，然后打开 <code>http://127.0.0.1:3000</code>。</p><pre><code>npm install
npm run build
npm start</code></pre></li>
            <li><strong>建立干轨基线</strong><p>在工作台选「软件板卡」和「需求直通 · 无防滑对照」，场景选「正常干轨」、初速 80 km/h。点「应用场景并复位」，手柄拉到制动 100%（默认每轴标称需求 20 kN）。等有效回包后，点工作台的「开始试验」。</p></li>
            <li><strong>制造单轴或多轴滑行</strong><p>先导出上一组数据，再选择「单轴低黏着」或「多轴低黏着」，低粘着峰值设为 0.06，应用并复位后运行。默认 2–10 s 分别降低第 1 轴或第 1、3 轴粘着，观察轮速下降及抱死。</p></li>
            <li><strong>用相同条件做对照</strong><p>导出直通数据，将软件板卡行为切到「示范防滑」，保持初速、轨面、手柄与标称需求一致，点「复位」后重新开始。比较滑移、恢复过程与停车距离，避免把不同参数的结果直接比较。</p></li>
          </ol>
          <p class="guide-small">牵引试验：选「正常干轨」，初速设为 0，应用复位后将手柄推到牵引侧，再开始试验。手柄回零为惰行，拉到另一侧为制动。100% 牵引默认每轴 12 kN；线性需求映射与恒定牵引目标力是原型假设，尚无实测电机功率 / 转速限制。</p>
        </section>
        <section class="panel guide-section">
          <div class="guide-section-label">02 / 板卡联调</div><h2>让真实板卡参与制动闭环</h2>
          <ol class="guide-steps">
            <li><strong>先对齐实际报文</strong><p>已确认输出是每轴轮缘等效制动力 N。当前程序使用 JSON 示例协议；真实板卡的字段、轴序、缩放、字节序和周期需先适配。仅填写 IP 地址不能兼容任意报文。</p></li>
            <li><strong>配置地址、端口与单位</strong><p>在工作台将控制器来源选为「真实板卡」，进入「板卡通信」，填写真实 IP、板卡接收端口和本机接收端口，单位选 N。默认本机 9000、对端 9001、发送周期 20 ms、超时 100 ms，须与板卡配置一致；超时至少为发送周期的 3 倍。PC 与板卡使用可达的测试网络，防火墙放行对应 UDP 端口。</p></li>
            <li><strong>连接并确认有效回包</strong><p>点「连接真实板卡」仅建立通信，不会启动板卡程序或运动车辆。确认「指令有效」、有效指令包数量增加且回包未超时，再返回工作台设置手柄并开始试验。网页手柄需求经 UDP 发给板卡，各轴制动力由板卡返回。</p></li>
            <li><strong>逐轴核对后再验证防滑</strong><p>先核对四轴顺序、速度单位和返回制动力，再按干轨、单轴、多轴、全轴低粘着逐步运行。每组先设置初速与场景并应用复位，等新的有效回包到达后再开始。观察板卡卸载指令及模型轮速恢复，并保存结果。</p></li>
          </ol>
          <div class="guide-callout"><strong>软件板卡已内置自动连接：</strong>正常软件试验无需另开终端。<code>npm run mock-board</code> 仅用于单独的外部端点联调（默认 9001）；即使填在真实板卡连接配置中，它仍是软件，不构成真实硬件验证。</div>
          <p class="guide-small">两种来源都必须有有效回包才能开始。默认 100 ms 超时会暂停；恢复后需手动开始，不会回退到其他控制器。复位会新建会话；切换来源会关闭上一条连接并暂停，软件来源自动建立新的本机 UDP。暂停时仍收发并告知 running=false，物理时间不推进；真实板卡须适配此状态，否则不能把暂停续跑视为连续实时试验。</p>
        </section>
      </div>

      <section class="panel guide-section">
        <h2>读懂速度、滑移率与制动力</h2>
        <div class="guide-signal-flow" aria-label="板卡闭环信号流程"><span>网页手柄需求 + 模型轮速 <b>N / m/s</b></span>${icon('arrow-right')}<span>板卡防滑算法</span>${icon('arrow-right')}<span>返回四轴制动力 <b>N</b></span>${icon('arrow-right')}<span>模型更新车辆运动</span></div>
        <dl class="guide-definitions">
          <div><dt>车体参考速度</dt><dd>模型内部的车体真值，仅供观察，不发送给板卡。各轴轮缘线速度为 r × ω；界面显示 km/h，UDP 反馈 m/s，二者相差 3.6 倍。</dd></div>
          <div><dt>滑移率与粘着</dt><dd>制动时轮速低于车速，滑移率为正；牵引空转时为负。表格「当前峰值 μ」是轨面极限，轴卡片 μ 是当前实际接触力对应的系数。低速滑移率经过分母正则化，不能只凭百分比判定抱死。</dd></div>
          <div><dt>三种力的区别</dt><dd>「目标制动力」是控制器给出的每轴设定值；「实际制动力」是模型执行器滞后后的轮缘等效力，并非板卡实测力；「轮轨纵向力」由相对运动与粘着决定，制动时为负。目标力乘半径才是轮轴转矩：20 kN × 0.42 m = 8.4 kN·m。</dd></div>
          <div><dt>距离与减速度</dt><dd>制动距离从本次复位后首次出现正制动目标的位置累计，后续切换工况不会重新计起点。减速度为负表示正在加速。复位可开始新的独立试验。</dd></div>
        </dl>
      </section>

      <section class="panel guide-section">
        <h2>保存结果与常见问题</h2>
        <div class="guide-faq">
          <details open><summary>改完参数，什么时候生效？</summary><p>握住纵向手柄向前（上）推为牵引，向后（下）拉为制动，中位惰行；松手保持位置，中位附近轻吸附。↑ / ↓ 每次微调 1%，空格回零。拖动时即下发需求；它不直接覆盖板卡回包。回零后每轴制动力由板卡释放指令与执行器响应决定。切换控制器来源或软件算法会暂停，保留车辆状态，适合接续调试；可比试验应复位后开始。初速、场景和低粘着系数须点击「应用场景并复位」；车辆参数须点击「应用参数并复位」。复位保留当前配置，并将时间、速度和执行器状态重新初始化；它不是恢复全部默认设置。</p></details>
          <details><summary>如何保存一次可比较的试验？</summary><p>在复位或刷新前点「导出数据」，保存 CSV，并另行记录控制方式、场景、车辆参数及板卡算法版本。界面最多保留最近 6,000 个显示采样点（通常约 50 ms 一点），曲线显示最近 30 s；CSV 滑移率为小数，力为 N。CSV 同时记录手柄位置、每轴标称制动需求和控制器来源；不包含 1 ms 积分全量、原始 UDP 报文或事件日志。刷新页面会丢失浏览器已有历史，服务不会自动保存完整试验记录。</p></details>
          <details><summary>没有板卡发包，为什么曲线仍然在变化？</summary><p>查看顶部控制器来源。软件板卡确实经本机 UDP 发包，车辆模型根据这些指令推进；无有效回包时不能开始，超时会暂停。选择真实板卡只是选择外部接口，仍需确认实际对端，不能把软件回环当成真实板卡验证。</p></details>
          <details><summary>服务离线、只有发送包，或者试验突然暂停？</summary><p>服务离线时确认项目目录中 npm start 正在运行。只有发送包时检查板卡 IP、收发端口、网络、防火墙及报文格式；无效 / 过期包增加时核对单位、四轴数组、会话、序号和回显时间戳。先查看「试验事件」判断是指令超时、主机调度延迟还是已停车，排除原因后再手动开始。</p></details>
          <details><summary>哪些结论目前不能从页面得出？</summary><p>模型自检通过和模拟板卡回环不等于真实板卡算法合格。接入板卡后，结论也依赖车辆参数与粘着模型标定。当前未覆盖完整传感器误差、动态轴重、电机特性及温度变化；Windows / Node.js 为软实时，≤1 ms 是积分步长，不能视为硬实时保证或制动距离符合标准的证明。</p></details>
        </div>
      </section>
    </section>
    <section class="panel events-panel"><div class="panel-head"><h2>${icon('list-bullets')}试验事件</h2><span id="event-count" class="subtle">SESSION LOG</span></div><div id="event-list" class="event-list"><div><time>00:00.000</time><span class="event-label">系统</span><p>等待本机仿真服务连接。</p></div></div></section>
    <footer><span>RailLab <b>/</b> 电机械制动防滑验证</span><span>研究原型 · 参数需标定 · 结果不构成标准符合性结论</span></footer>
  </main>
</div><div class="toast hidden" role="status" id="toast"></div>`;

function toast(message) { $('#toast').textContent = message; $('#toast').classList.remove('hidden'); clearTimeout(toastTimer); toastTimer = setTimeout(()=>$('#toast').classList.add('hidden'),4500); }
function send(message) { if (!online) { toast('本机服务尚未连接，请先运行 npm start。'); return false; } socket.send(JSON.stringify(message)); return true; }
function clock(t) { const ms=Math.floor((t%1)*1000); return `${String(Math.floor(t/60)).padStart(2,'0')}:${String(Math.floor(t%60)).padStart(2,'0')}.${String(ms).padStart(3,'0')}`; }
function switchTab(tab) { endHandleDrag();handleEditing=false;activeTab=tab; document.querySelectorAll('.tab-view').forEach(e=>e.classList.toggle('hidden',e.id!==`view-${tab}`)); document.querySelectorAll('[data-tab]').forEach(e=>e.classList.toggle('active',e.dataset.tab===tab)); const titles={workspace:['防滑验证工作台',workspaceSubtitle],scenarios:['防滑验证场景','从正常制动到全轴滑行，构建可重复的验证工况。'],model:['物理模型与参数','依据力与力矩平衡求解，每一个假设都可以追溯。'],connection:['板卡通信与联调','配置控制器链路与监视报文；试验操作统一在工作台进行。'],guide:['操作说明','从本地模型试验到真实板卡闭环，按步骤操作并正确理解结果。']}; $('#page-title').innerHTML=`${titles[tab][0]}<span class="title-dot">.</span>`; $('#page-subtitle').textContent=titles[tab][1]; $('#breadcrumb-name').textContent={workspace:'仿真工作台',scenarios:'验证场景',model:'物理模型',connection:'板卡通信',guide:'操作说明'}[tab]; $('.heading-actions').classList.toggle('hidden',tab!=='workspace'); $('.events-panel').classList.toggle('hidden',tab==='guide'); if(tab==='workspace')renderCharts(); }
document.querySelectorAll('[data-tab]').forEach(b=>b.onclick=()=>switchTab(b.dataset.tab));
document.querySelectorAll('[data-guide-tab]').forEach(b=>b.onclick=()=>{switchTab(b.dataset.guideTab);$('#page-title').scrollIntoView({block:'start'});});
$('.brand').onclick=e=>{e.preventDefault();switchTab('workspace');};
$('#run').onclick=()=>send({type:state.running?'pause':'start'});
$('#reset').onclick=()=>send({type:'reset'});
function renderHandle(position) {
 const mode=position<0?'制动':position>0?'牵引':'惰行';
 $('#handle-mode').textContent=mode;$('#handle-value').textContent=Math.abs(position);
 $('#driver-handle').setAttribute('aria-valuetext',`${mode} ${Math.abs(position)}%`);
 $('#driver-handle').setAttribute('aria-valuenow',position);
 $('#driver-handle').style.setProperty('--lever-position',`${(100-position)/2}%`);
 $('#handle-brake-demand').textContent=fmt(Math.max(-position,0)*snapshot.config.brakeForceN/100000);
 $('#handle-traction-demand').textContent=fmt(Math.max(position,0)*snapshot.config.tractionForceN/100000);
 $('.driver-panel').dataset.direction=position<0?'brake':position>0?'traction':'coast';
 document.querySelectorAll('[data-handle]').forEach(b=>b.classList.toggle('active',+b.dataset.handle===position));
}
const driverHandle = $('#driver-handle');
function setHandle(position) {
 if(!online)return;
 const value=Math.max(-100,Math.min(100,Math.round(position)));
 if(value===Number(driverHandle.getAttribute('aria-valuenow')))return;
 renderHandle(value);
 send({type:'configure',config:{handlePosition:value}});
}
function endHandleDrag() {
 if(!handleDrag)return;
 const pointerId=handleDrag.id;
 handleDrag=null;handleEditing=false;
 driverHandle.classList.remove('dragging');
 if(driverHandle.hasPointerCapture(pointerId))driverHandle.releasePointerCapture(pointerId);
}
driverHandle.onpointerdown=e=>{
 if(!online||e.button!==0||handleDrag||!e.target.closest('.lever-grip'))return;
 e.preventDefault();driverHandle.focus({preventScroll:true});
 handleDrag={id:e.pointerId,y:e.clientY,position:Number(driverHandle.getAttribute('aria-valuenow')),travel:driverHandle.getBoundingClientRect().height};
 handleEditing=true;driverHandle.classList.add('dragging');driverHandle.setPointerCapture(e.pointerId);
};
driverHandle.onpointermove=e=>{
 if(!handleDrag||e.pointerId!==handleDrag.id)return;
 if(!online){endHandleDrag();return;}
 const position=handleDrag.position-(e.clientY-handleDrag.y)*200/handleDrag.travel;
 setHandle(Math.abs(position)<=3?0:position);
};
driverHandle.onpointerup=driverHandle.onpointercancel=e=>{if(e.pointerId===handleDrag?.id)endHandleDrag();};
driverHandle.onlostpointercapture=()=>endHandleDrag();
driverHandle.onkeydown=e=>{
 if(!online||handleDrag)return;
 const value=Number(driverHandle.getAttribute('aria-valuenow'));
 const keys={ArrowUp:value+1,ArrowDown:value-1,PageUp:value+10,PageDown:value-10,Home:100,End:-100,' ':0,Enter:0};
 if(!Object.hasOwn(keys,e.key))return;
 e.preventDefault();handleEditing=true;setHandle(keys[e.key]);
};
driverHandle.onkeyup=()=>{if(!handleDrag)handleEditing=false;};
driverHandle.onblur=()=>{endHandleDrag();handleEditing=false;};
window.addEventListener('blur',()=>{endHandleDrag();handleEditing=false;});
$('#handle-presets').onclick=e=>{const b=e.target.closest('[data-handle]');if(b){endHandleDrag();setHandle(+b.dataset.handle);}};
$('#controller-source').onchange=e=>{send({type:'selectController',source:e.target.value});if(e.target.value==='hardware'){switchTab('connection');toast('请配置真实板卡地址并连接；收到有效回包后，返回工作台开始试验。');}};
$('#software-mode').onchange=e=>send({type:'selectController',source:'software',softwareMode:e.target.value});
$('#reconnect-software').onclick=()=>send({type:'connectSoftware'});
$('#apply-scene').onclick=()=>{const v=+$('#initial-speed').value,mu=+$('#low-mu').value;if(!Number.isFinite(v)||v<0||v>160||mu<.01||mu>.6){toast('请填写有效的速度（0–160 km/h）和粘着系数（0.01–0.6）。');return;}send({type:'reset',config:{...snapshot.config,scenario:$('#scenario-select').value,initialSpeedKmh:v,lowMu:mu}});};
$('#model-form').onsubmit=e=>{e.preventDefault();const config=Object.fromEntries([...new FormData(e.target)].map(([k,v])=>[k,Number(v)]));send({type:'reset',config:{...snapshot.config,...config}});};
const renderLink = browserDemo ? null : setupLink(send, toast);
$('#disconnect').onclick=()=>send({type:'disconnectUdp'});
$('#chart-tabs').onclick=e=>{const b=e.target.closest('[data-chart]');if(!b)return;chartMode=b.dataset.chart;document.querySelectorAll('[data-chart]').forEach(x=>x.classList.toggle('active',x===b));renderCharts();};
$('#toggle-vehicle').onclick=()=>{showVehicle=!showVehicle;$('#toggle-vehicle').classList.toggle('muted',!showVehicle);renderCharts();};
$('#export').onclick=()=>{if(!history.length){toast('请先运行一次仿真，生成采样数据。');return;}const head=['time_s','vehicle_speed_kmh','distance_m','brake_distance_m','acceleration_mps2','handle_position_pct','brake_demand_per_axle_N','controller_source','software_mode',...Array.from({length:4},(_,i)=>[`axle${i+1}_speed_kmh`,`axle${i+1}_slip`,`axle${i+1}_peak_mu`,`axle${i+1}_target_N`,`axle${i+1}_brake_N`,`axle${i+1}_contact_N`]).flat()];const rows=history.map(s=>[s.time,s.speedKmh,s.distance,s.brakeDistance,s.acceleration,s.config.handlePosition,Math.max(-s.config.handlePosition,0)*s.config.brakeForceN/100,s.controller?.source??'',s.controller?.source==='software'?s.controller.softwareMode:'',...s.axles.flatMap(a=>[a.wheelSpeedKmh,a.slip,a.peakMu,a.brakeTargetN,a.brakeForceN,a.contactForceN])]);appendV2(head,rows,history);const blob=new Blob(['\uFEFF'+[head,...rows].map(r=>r.join(',')).join('\r\n')],{type:'text/csv;charset=utf-8'});const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;a.download=`raillab-${snapshot.config.scenario}-${new Date().toISOString().replace(/[:.]/g,'-')}.csv`;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);toast(`已导出 ${history.length} 个采样点（最多保留最近 6,000 点）。`);};
const descriptions={dry:'全轴保持基准粘着，检查正常牵引、惰行与制动响应。',single:'2–10 s，第 1 轴降低粘着，其余轴保持基准轨面。',single2:'2–10 s，第 2 轴降低粘着，其余轴保持基准轨面。',single3:'2–10 s，第 3 轴降低粘着，其余轴保持基准轨面。',single4:'2–10 s，第 4 轴降低粘着，其余轴保持基准轨面。',multi:'2–10 s，第 1、3 轴同时降低粘着，观察独立调节。',all:'2–10 s，四轴同时进入低粘着，检验参考速度估计边界。',patch:'轨面空间低粘着区，各轴按实际纵向位置依次进入和离开。'};
$('#scenario-gallery').innerHTML=SCENARIOS.map((s,i)=>`<article class="panel scenario-card"><div class="scenario-number">SCENARIO 0${i+1}<span>${icon(['sun','drop','drop','drop','drop','drop-half','cloud-rain','path'][i]||'stack')}</span></div><h3>${escape(s.name)}</h3><p>${descriptions[s.id]||escape(s.description)}</p><div class="scenario-axles">${[0,1,2,3].map(j=>`<span class="${s.id==='all'||s.id==='multi'&&[0,2].includes(j)||s.id==='single'&&j===0||s.id==='single2'&&j===1||s.id==='single3'&&j===2||s.id==='single4'&&j===3||s.id==='patch'&&j<2?'low':''}">${j+1}</span>`).join('')}<small>AXLES</small></div><button class="button secondary full" data-load-scene="${escape(s.id)}">载入场景 ${icon('arrow-up-right')}</button></article>`).join('');
$('#scenario-gallery').onclick=e=>{const b=e.target.closest('[data-load-scene]');if(b&&send({type:'reset',config:{...snapshot.config,scenario:b.dataset.loadScene}})){switchTab('workspace');toast('场景已载入，点击开始试验。');}};

function statusName(a) { return ({rolling:'正常滚动',sliding:'滑行',locked:'抱死',spinning:'空转'})[a.state]||'正常滚动'; }
function render() {
 const s=snapshot, c=s.config, ax=s.axles, b=state.bridge||{}, controller=state.controller||{source:'software',softwareMode:'demo'}, software=controller.source==='software';
 $('#service-state').textContent=online?'已连接 · 本机执行':'未连接 · 请启动服务';$('.local-indicator').classList.toggle('connected',online);
 $('#run').disabled=!online||(!state.running&&(!b.receiving||(!b.freeDrive&&s.stopped&&c.handlePosition<=0)));const runLabel=state.running?'暂停试验':'开始试验';if($('#run span').textContent!==runLabel)$('#run').innerHTML=icon(state.running?'pause':'play')+`<span>${runLabel}</span>`;
 $('#run-state').textContent=!online?'服务离线':state.running?'仿真运行中':s.stopped&&s.time>0?'已停车':s.time>0?'已暂停':b.receiving?'待开始':'等待控制器回包';$('#run-dot').classList.toggle('running',!!state.running);
 const sil=software&&controller.softwareMode==='v2';
 $('#control-label').textContent=sil?'V2.0 · 软件在环':browserDemo?'浏览器仿真 · '+(controller.softwareMode==='open'?'需求直通':'示范防滑'):software?`软件板卡 · ${controller.softwareMode==='open'?'需求直通':'示范防滑'} · UDP`:'真实板卡 · UDP';
 $('#scene-label').textContent=SCENARIOS.find(x=>x.id===c.scenario)?.name||c.scenario;$('#sim-time').textContent=clock(s.time);
 $('#metric-speed').innerHTML=`${fmt(s.speedKmh)} <small>km/h</small>`;
 const slow=ax.reduce((a,b)=>Math.abs(s.speedKmh-a.wheelSpeedKmh)>Math.abs(s.speedKmh-b.wheelSpeedKmh)?a:b);$('#metric-delta').innerHTML=`${fmt(Math.abs(s.speedKmh-slow.wheelSpeedKmh),2)} <small>km/h</small>`;$('#delta-axle').textContent=`AXLE ${String(ax.indexOf(slow)+1).padStart(2,'0')}`;
 $('#metric-decel').innerHTML=`${fmt(-s.acceleration,2)} <small>m/s²</small>`;$('#total-force').textContent=`${fmt(-ax.reduce((t,a)=>t+a.contactForceN,0)/1000)} kN 轮轨合力`;
 const record=b.freeDrive && (state.brakeRuns?.current ?? state.brakeRuns?.history[0]);
 $('#metric-distance').innerHTML=`${fmt(b.freeDrive?(record?.distance??0):s.brakeDistance)} <small>m</small>`;$('#distance-state').textContent=b.freeDrive?(record?.status??'待开始'):s.stopped&&s.time>0?'已停车':state.running?'累计中':s.time?'已暂停':'待开始';
 $('#controller-source').value=controller.source;$('#software-mode').value=controller.softwareMode;
 $('#software-mode-field').classList.toggle('hidden',!software);
 $('#controller-help').textContent=sil?'V2.0 防滑 · 30 ms 闭环。参考速度由四轴轮速计算。当前保留比例 '+(state.demo?.ratios?.join('% / ')??'等待启动')+(state.demo?.ratios?'%':''):browserDemo?'浏览器独立仿真，刷新清空记录。外部 UDP 仅限本地版。':software?'软件板卡通过本机 UDP 返回指令，用于模型与链路试验；不代表真实板卡算法。':'每轴制动力仅采用外部 UDP 回包。请确认对端为真实板卡，示例协议需适配。';
 $('#controller-readiness').textContent=!online?'服务离线 · 通信状态未知':b.receiving?(!b.freeDrive&&s.stopped&&c.handlePosition<=0?'通信正常 · 复位或牵引后开始':'已收到有效指令 · 可开始试验'):b.connected?'已连接 · 等待有效回包':'未连接 · 不能开始试验';
 $('#controller-dot').classList.toggle('running',online&&!!b.receiving);
 $('#reconnect-software').classList.toggle('hidden',!software||!!b.receiving);
 renderLink?.(b, software, state, online);
  $('#hardware-fields').disabled=software||!online;
 $('#connection-source-help').textContent=sil?'V2.0 在仿真进程内闭环，无需 UDP。':software?'当前为软件板卡，本机 UDP 已自动配置。真实板卡参数在工作台切换来源后可编辑。':'当前为真实板卡接入。连接只建立通信；车辆运动请返回工作台开始试验。';
 if(!handleEditing)renderHandle(c.handlePosition);
 driverHandle.setAttribute('aria-disabled',!online);driverHandle.tabIndex=online?0:-1;$('#controller-source').disabled=!online;$('#software-mode').disabled=!online;$('#reconnect-software').disabled=!online;document.querySelectorAll('[data-handle]').forEach(b=>b.disabled=!online);
 const key=JSON.stringify(c);if(key!==lastConfigKey){lastConfigKey=key;$('#scenario-select').value=c.scenario;$('#initial-speed').value=c.initialSpeedKmh;$('#low-mu').value=c.lowMu;$('#scenario-hint span').textContent=descriptions[c.scenario]||'';Object.keys(DEFAULT_CONFIG).forEach(k=>{const el=document.getElementById(k);if(el&&el.tagName==='INPUT')el.value=c[k];});}
 $('#axle-cards').innerHTML=ax.map((a,i)=>`<div class="axle-card ${a.state==='rolling'?'':'warning'}"><div><span><b style="background:${colors[i]}"></b>${i+1} 轴</span><small class="axle-state">${statusName(a)}</small></div><strong>${fmt(a.wheelSpeedKmh)}<small>km/h</small></strong><p>滑移率 <b>${fmt(a.slip*100)}%</b><span>μ ${fmt(a.mu,2)}</span></p></div>`).join('');
 renderVehicle();
 $('#axle-table').innerHTML=ax.map((a,i)=>`<tr><td><b class="axis-key" style="--axis:${colors[i]}">${String(i+1).padStart(2,'0')}</b>轮轴 ${i+1}</td><td class="mono">${fmt(a.wheelSpeedKmh,2)}</td><td class="mono ${Math.abs(a.slip)>.1?'text-warning':''}">${fmt(a.slip*100,2)}</td><td class="mono">${fmt(a.peakMu,3)}</td><td class="mono">${fmt(a.brakeTargetN/1000,2)}</td><td class="mono">${fmt(a.brakeForceN/1000,2)}</td><td class="mono">${fmt(a.contactForceN/1000,2)}</td><td><span class="state-chip ${a.state==='rolling'?'':'warn'}">${statusName(a)}</span></td></tr>`).join('');
 $('#udp-badge').textContent=!online?'通信状态未知':b.receiving?'通信正常':b.connected?'已连接，等待板卡回包':'未连接';$('#nav-connection-dot').classList.toggle('connected',online&&!!b.receiving);$('#udp-mode-label').textContent=b.connected?`${software?'软件':'外部'} · ${b.host||''}:${b.port||''} ← 本机 ${b.localPort||''}`:'等待连接';$('#udp-tx').textContent=b.tx||0;$('#udp-rx').textContent=b.rx||0;$('#udp-invalid').textContent=`${b.invalid||0} / ${b.stale||0}`;$('#udp-age').textContent=online&&Number.isFinite(b.ageMs)?`${fmt(b.ageMs,0)} ms`:'—';$('#timing-overruns').textContent=state.timing?.overruns??0;
 const events=(state.events||[]).slice(-5).reverse();if(events.length)$('#event-list').innerHTML=events.map(e=>`<div><time>${typeof e.time==='number'?clock(e.time):escape(new Date(e.time).toLocaleTimeString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false}))}</time><span class="event-label ${e.level==='error'?'error':''}">${({info:'记录',warn:'注意',warning:'注意',error:'故障'})[e.level]||'记录'}</span><p>${escape(e.message)}</p></div>`).join('');$('#event-count').textContent=`${state.events?.length||0} EVENTS`;
 if(activeTab==='workspace')renderCharts();
}
function renderVehicle(){const ax=snapshot.axles;$('#vehicle-diagram').innerHTML=`<svg viewBox="0 0 760 128" aria-label="四轴车辆结构示意"><defs><pattern id="sleepers" width="27" height="14" patternUnits="userSpaceOnUse"><path d="M0 0L-8 14M27 0L19 14" stroke="#dce2e6" stroke-width="2"/></pattern></defs><path d="M65 70V37Q65 21 82 21H654Q685 21 700 49L708 70Z" fill="#edf2f3" stroke="#8d9da6" stroke-width="1.5"/><path d="M80 48H674M76 61H699" stroke="#d1dcdf"/><rect x="94" y="30" width="56" height="17" rx="3" fill="#dae4e8"/>${[164,234,304,374,444,514,584].map(x=>`<rect x="${x}" y="30" width="54" height="17" rx="3" fill="#dae4e8"/>`).join('')}<path d="M659 29L678 31L690 47H659Z" fill="#a9bdc4"/><path d="M110 76H290M470 76H650" stroke="#80929b" stroke-width="9" stroke-linecap="round"/><path d="M42 94H723" stroke="#9eafb7" stroke-width="2"/><rect x="42" y="96" width="681" height="12" fill="url(#sleepers)"/>${[150,250,510,610].map((x,i)=>`<g><circle cx="${x}" cy="79" r="14" fill="white" stroke="${colors[i]}" stroke-width="3"/><circle cx="${x}" cy="79" r="5" fill="${colors[i]}"/><path d="M${x} 66V92M${x-13} 79H${x+13}" stroke="${colors[i]}" opacity=".4"/><text x="${x}" y="123" fill="#697c86" font-size="10" text-anchor="middle" font-family="monospace">AXLE 0${i+1}</text>${ax[i].peakMu<snapshot.config.dryMu-.001?`<rect x="${x-22}" y="94" width="44" height="4" rx="2" fill="#d89439"/>`:''}</g>`).join('')}<text x="380" y="65" text-anchor="middle" font-size="9" fill="#8a9da6" letter-spacing="3">RAILLAB / 4-AXLE VEHICLE</text></svg>`;}
function renderCharts(){
 const w=820,h=262,p={l:52,r:22,t:20,b:35},t=snapshot.time,xmax=Math.max(30,t),xmin=Math.max(0,xmax-30),recent=history.filter(s=>s.time>=xmin);
 const vals=recent.flatMap(s=>chartMode==='speed'?[s.speedKmh,...s.axles.map(a=>a.wheelSpeedKmh)]:chartMode==='slip'?s.axles.map(a=>a.slip*100):s.axles.map(a=>a.brakeForceN/1000));
 let ymin=chartMode==='slip'?Math.min(-5,Math.floor(Math.min(0,...vals)/10)*10):0,ymax=chartMode==='speed'?Math.max(100,Math.ceil(Math.max(snapshot.config.initialSpeedKmh,...vals,0)/20)*20):chartMode==='slip'?Math.max(20,Math.ceil(Math.max(...vals,0)/20)*20):Math.max(30,Math.ceil(Math.max(...vals,0)/10)*10);
 const x=v=>p.l+(v-xmin)/(xmax-xmin)*(w-p.l-p.r), y=v=>h-p.b-(v-ymin)/(ymax-ymin)*(h-p.t-p.b);let svg=`<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none"><text x="${p.l}" y="11" class="chart-unit">${chartMode==='speed'?'km/h':chartMode==='slip'?'%':'kN'}</text>`;
 for(let i=0;i<=4;i++){let v=ymin+(ymax-ymin)*i/4;svg+=`<line x1="${p.l}" y1="${y(v)}" x2="${w-p.r}" y2="${y(v)}" class="gridline"/><text x="${p.l-12}" y="${y(v)+4}" text-anchor="end" class="tick">${fmt(v,0)}</text>`;}
 for(let i=0;i<=6;i++){let v=xmin+(xmax-xmin)*i/6;svg+=`<text x="${x(v)}" y="${h-11}" text-anchor="middle" class="tick">${fmt(v,0)} s</text>`;}
 if(['single','single2','single3','single4','multi','all'].includes(snapshot.config.scenario)&&xmin<10){const a=Math.max(2,xmin),z=Math.min(10,xmax);svg+=`<rect x="${x(a)}" y="${p.t}" width="${Math.max(0,x(z)-x(a))}" height="${h-p.b-p.t}" fill="#e6a645" opacity=".055"/><path d="M${x(a)} ${p.t}V${h-p.b}" stroke="#d6a25b" stroke-dasharray="3 4" opacity=".6"/><text x="${x(a)+6}" y="${p.t+14}" class="annotation">低粘着区间</text>`;}
 const series=Array.from({length:4},(_,i)=>({color:colors[i],get:s=>chartMode==='speed'?s.axles[i].wheelSpeedKmh:chartMode==='slip'?s.axles[i].slip*100:s.axles[i].brakeForceN/1000}));if(showVehicle&&chartMode==='speed')series.unshift({color:'#243746',get:s=>s.speedKmh,body:true});
 for(const line of series){const data=recent.length?recent:[snapshot];const pts=data.map(s=>`${x(s.time).toFixed(2)},${y(line.get(s)).toFixed(2)}`).join(' ');svg+=`<polyline points="${pts}" fill="none" stroke="${line.color}" stroke-width="${line.body?2.8:1.8}" ${line.body?'stroke-dasharray="5 3"':''} stroke-linejoin="round"/>`;const last=data.at(-1);svg+=`<circle cx="${x(last.time)}" cy="${y(line.get(last))}" r="3" fill="${line.color}"/>`;}
 if(!history.length)svg+=`<text x="${w/2}" y="${h/2}" text-anchor="middle" fill="#8b9aa4" font-size="13">点击「开始试验」采集响应曲线</text>`;
 $('#response-chart').innerHTML=svg+'</svg>';$('#sample-count').textContent=`${history.length} SAMPLES`;$('#toggle-vehicle').style.display=chartMode==='speed'?'':'none';$('#chart-footnote').textContent=chartMode==='slip'?'制动滑移为正；低速时分母正则化，避免除零。':chartMode==='force'?'曲线显示执行器滞后后的各轴轮缘等效制动力。':snapshot.config.handlePosition>0?'牵引按恒定目标力响应；尚未加入实际电机功率与转速限制。':'低粘着改变轮轨力，轮速差由动力学自然产生。';
 const aw=320,ah=124,l=32,r=12,top=16,bot=26,muMax=Math.max(.3,snapshot.config.dryMu*1.15,snapshot.config.lowMu*1.15),sx=v=>l+v/.3*(aw-l-r),sy=v=>ah-bot-v/muMax*(ah-top-bot);
 let a=`<svg viewBox="0 0 ${aw} ${ah}"><text x="8" y="12" class="tick">μ</text>`;for(let i=0;i<=3;i++){const v=muMax*i/3;a+=`<path d="M${l} ${sy(v)}H${aw-r}" class="gridline"/><text x="${l-5}" y="${sy(v)+3}" class="tick" text-anchor="end">${fmt(v,1)}</text>`;}for(const v of [0,.1,.2,.3])a+=`<text x="${sx(v)}" y="${ah-6}" text-anchor="middle" class="tick">${fmt(v*100,0)}%</text>`;
 const table=ADHESION_TABLE;function muAt(v){let j=1;while(j<table.length-1&&table[j][0]<v)j++;const [x0,y0]=table[j-1],[x1,y1]=table[j];return y0+(y1-y0)*(v-x0)/(x1-x0);}
 for(const [peak,col,dash]of[[snapshot.config.dryMu,'#528c86',''],[snapshot.config.lowMu,'#d99842','4 3']]){const pts=Array.from({length:101},(_,i)=>{const v=i*.003;return `${sx(v)},${sy(muAt(v)*peak/.24)}`;}).join(' ');a+=`<polyline points="${pts}" fill="none" stroke="${col}" stroke-width="2" stroke-dasharray="${dash}"/>`;}
 a+=`<path d="M${sx(.03)} ${top}V${ah-bot}" stroke="#b8c8c7" stroke-dasharray="3 3"/></svg>`;$('#adhesion-chart').innerHTML=a;
}
function connect(){socket=connectSimulation();socket.onopen=()=>{online=true;render();};socket.onmessage=e=>{let msg;try{msg=JSON.parse(e.data);}catch{return;}renderLink?.handleMessage(msg);if(msg.type==='error'){toast(msg.message);return;}if(msg.type!=='state'||!msg.snapshot)return;state=msg;snapshot=msg.snapshot;if(snapshot.time<lastTime||snapshot.time===0&&lastTime>0){history=[];lastTime=-1;}if(snapshot.time>lastTime){if(snapshot.time>0){history.push({...structuredClone(snapshot),controller:{...state.controller},demo:state.demo});if(history.length>6000)history.shift();}lastTime=snapshot.time;}render();};socket.onclose=()=>{online=false;endHandleDrag();handleEditing=false;state.running=false;render();setTimeout(connect,2000);};socket.onerror=()=>socket.close();}
render();connect();

if (browserDemo) {
  const { mountTour } = await import('./tour.js');
  mountTour({ three: false, switchTab, running: () => state.running, toast });
}
