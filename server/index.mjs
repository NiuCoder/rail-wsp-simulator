import { createV2Board } from '../src/v2-board.mjs';
import http from 'node:http';
import { Worker } from 'node:worker_threads';
import { HilAudit } from './hil-audit.mjs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { WebSocketServer, WebSocket } from 'ws';
import { Simulation } from '../src/physics.mjs';
import { UdpBridge } from './udp-bridge.mjs';
import { ScbBmcBridge } from './scb-bmc-bridge.mjs';
import { BmcFault } from './bmc-fault.mjs';
import { BrakeRuns } from './hil-drive.mjs';
import { createMockBoard, createMockVcuBoard, DEFAULT_BOARD_PARAMS } from '../scripts/mock-board.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const contentTypes = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

export function createEngine({ simulation = new Simulation(), tickMs = 5, maxCatchupMs = 100, publishAudit } = {}) {
  let running = false;
  let lastTick = performance.now();
  let accumulator = 0;
  let closed = false;
  let softwareBoard = null;
  let sil = null;
  let commandQueue = Promise.resolve();
  const controller = { source: 'software', softwareMode: 'demo' };
  // Live-tunable parameters of the built-in demonstration algorithm (software board only).
  const boardParams = { ...DEFAULT_BOARD_PARAMS };
  const BOARD_PARAM_RANGES = { refDecel: [0, 20], slipRelease: [0.01, 1], slipApply: [0, 1], releaseRate: [0, 1e6], applyRate: [0, 1e6] };
  const events = [];
  const timing = { fixedStepMs: 1, lastLoopMs: 0, maxLoopMs: 0, overruns: 0, steps: 0, maxCatchupMs,
    note: 'Windows / Node.js 软实时调度，不保证 1 ms 硬实时' };

  function event(level, message) {
    events.push({ time: new Date().toISOString(), level, message });
    if (events.length > 60) events.shift();
  }

  function pause(message) {
    if (running && hil() && scbBmcBridge.audit && message) interrupt(message);
    running = false;
    accumulator = 0;
    if (message) { runs.finish('中断'); event('warning', message); }
  }

  const bridge = new UdpBridge({ getSnapshot: () => simulation.snapshot(), getRunning: () => running,
    onFault: message => pause(message), onEvent: event });
  const scbBmcBridge = new ScbBmcBridge({ getSnapshot: () => simulation.snapshot(),
    onFault: message => pause(message), onEvent: event });
  let activeProtocol = 'json-v2';
  const activeBridge = () => (activeProtocol === 'trdp-scb-bmc' ? scbBmcBridge : bridge);
  const hil = () => controller.source === 'hardware' && activeBridge() === scbBmcBridge && scbBmcBridge.bmc.connected;
  const driving = () => hil() && scbBmcBridge.direction !== null;
  const runs = new BrakeRuns();

  let lastAudit;
  function interrupt(reason) {
    const audit=scbBmcBridge.audit;
    audit.invalid=true;
    audit.mark(reason);
    if(runs.current) runs.current.invalid=true;
    runs.finish('中断');
  }

  function state() {
    const demo = sil?.diagnostics ?? softwareBoard?.diagnostics;
    const current = demo && demo.time <= simulation.time && simulation.time - demo.time < 0.15;
    return { type: 'state', demo: current ? structuredClone(demo) : undefined, running, controller: { ...controller }, boardParams: { ...boardParams }, snapshot: simulation.snapshot(),
      brakeRuns: hil() || runs.history.length ? { current: runs.current && {...runs.current}, history: runs.history.slice() } : undefined,
      bridge: sil ? { connected: true, receiving: true, protocol: 'sil' } : activeBridge().snapshot(), timing: { ...timing }, events: events.slice(-20) };
  }

  async function disconnectController(reason = '断开') {
    if (hil() && scbBmcBridge.audit) {
      scbBmcBridge.audit.end(reason);
      if(runs.current) runs.current.invalid=true;
    }
    runs.finish('断开');
    sil = null;
    await bridge.disconnect();
    await scbBmcBridge.disconnect();
    if (softwareBoard) await softwareBoard.close();
    softwareBoard = null;
  }

  async function connectSoftware() {
    pause();
    await disconnectController();
    if (controller.softwareMode === 'v2') {
      sil = createV2Board();
      event('info', 'V2.0 软件在环已就绪，控制周期 30 ms，无外部 UDP');
      return;
    }
    if (controller.softwareMode === 'wsp') {
      activeProtocol = 'trdp-scb-bmc';
      softwareBoard = createMockVcuBoard({
        port: 0,
        mode: 'wsp',
        getBrakeDemandN: () => {
          const cfg = simulation.snapshot().config;
          return Math.max(-cfg.handlePosition, 0) / 100 * cfg.brakeForceN;
        },
        getRunning: () => running,
      });
      try {
        const address = await softwareBoard.listen();
        await scbBmcBridge.connect({
          host: '127.0.0.1',
          scbRemotePort: address.port,
          bmcRemotePort: address.port,
        }, { bindAddress: '127.0.0.1' });
        event('info', '软件 VCU 板卡已启动（SCB/BMC 双通道 · 分级减力防滑），车辆仍暂停');
      } catch (error) {
        await disconnectController();
        throw error;
      }
      return;
    }
    activeProtocol = 'json-v2';
    softwareBoard = createMockBoard({ port: 0, mode: controller.softwareMode, params: boardParams });
    try {
      const address = await softwareBoard.listen();
      await bridge.connect({ host: '127.0.0.1', port: address.port, localPort: 0 }, { bindAddress: '127.0.0.1' });
      event('info', `软件板卡已启动（${controller.softwareMode === 'open' ? '需求直通' : '示范防滑'}），经 UDP 返回制动力；车辆仍暂停`);
    } catch (error) {
      await disconnectController();
      throw error;
    }
  }

  async function executeCommand(message) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) throw new Error('命令必须为 JSON 对象');
    switch (message.type) {
      case 'start': {
        const snapshot = simulation.snapshot();
        if (!sil && !activeBridge().isReady()) throw new Error(driving() ? '自由驾驶需要持续接收 21001 和 21301' : '需要先连接所选板卡并收到有效制动力 UDP 报文');
        if (hil() && !driving() && snapshot.stopped) throw new Error('车辆已停止，请重置初速或切换自由驾驶');
        if (!driving() && snapshot.stopped && snapshot.config.handlePosition <= 0) throw new Error('车辆已停止，请增加牵引需求或重置初速度后启动');
        if(!running && hil()) scbBmcBridge.audit?.mark('启动');
        running = true;
        accumulator = 0;
        lastTick = performance.now();
        event('info', '仿真已启动');
        break;
      }
      case 'pause':
        if (running && hil() && scbBmcBridge.audit) {
          interrupt('人工暂停');
          event('warning','实板时序已中断，继续运行仅供观察，复位后重新计时');
        } else event('info','仿真已暂停');
        pause();
        break;
      case 'reset':
        pause();
        // Scheduling statistics describe one test run, so a new run starts from a clean slate.
        timing.maxLoopMs = 0;
        timing.lastLoopMs = 0;
        timing.overruns = 0;
        simulation.reset({ ...simulation.snapshot().config, ...(message.config ?? {}),
          ...(driving() ? {initialSpeedKmh:0,handlePosition:0} : {}) });
        if(runs.current) runs.current.invalid=true;
        runs.finish('复位');
        if (sil) sil = createV2Board();
        else activeBridge().restartSession();
        event('info', '仿真已重置');
        break;
      case 'configure':
        if (!message.config || typeof message.config !== 'object' || Array.isArray(message.config)) throw new Error('缺少配置对象');
        simulation.configure(message.config);
        break;
      case 'selectController': {
        if (!['software', 'hardware'].includes(message.source)) throw new Error('控制器来源必须为 software 或 hardware');
        const softwareMode = message.softwareMode ?? controller.softwareMode;
        if (!['demo', 'open', 'wsp', 'v2'].includes(softwareMode)) throw new Error('软件板卡算法必须为 demo、open、wsp 或 v2');
        const changed = message.source !== controller.source || softwareMode !== controller.softwareMode;
        if (!changed) break;
        pause();
        await disconnectController('切换控制器');
        bridge.resetStatus();
        scbBmcBridge.resetStatus();
        controller.source = message.source;
        controller.softwareMode = softwareMode;
        if (controller.source === 'software') await connectSoftware();
        else { activeProtocol = 'json-v2'; event('info', '已选择真实板卡，等待连接 UDP；车辆已暂停'); }
        break;
      }
      case 'configureScheduler': {
        const value = message.maxCatchupMs;
        if (!Number.isFinite(value) || value < 20 || value > 2000) throw new Error('调度容差必须在 20–2000 ms 范围内');
        timing.maxCatchupMs = value;
        event('info', `调度容差已设为 ${value} ms${value > 100 ? '（放宽后仅适合本机观察，不用于 HIL 验收）' : ''}`);
        break;
      }
      case 'configureBoard': {
        const params = message.params;
        if (!params || typeof params !== 'object' || Array.isArray(params)) throw new Error('缺少算法参数对象');
        for (const [key, value] of Object.entries(params)) {
          if (!Object.hasOwn(BOARD_PARAM_RANGES, key)) throw new Error(`未知算法参数：${key}`);
          const [min, max] = BOARD_PARAM_RANGES[key];
          if (!Number.isFinite(value) || value < min || value > max) throw new Error(`${key} 必须在 ${min}–${max} 范围内`);
          boardParams[key] = value;
        }
        event('info', '软件示范算法参数已更新（仅影响软件板卡）');
        break;
      }
      case 'connectSoftware':
        if (controller.source !== 'software') throw new Error('当前选择的不是软件板卡');
        await connectSoftware();
        break;
      case 'connectUdp':
        if (controller.source !== 'hardware') throw new Error('请先选择真实板卡，再配置外部 UDP 端点');
        pause();
        await disconnectController('切换到 JSON UDP');
        activeProtocol = 'json-v2';
        await bridge.connect(message.udp ?? {});
        break;
      case 'connectScbBmc':
        if (controller.source !== 'hardware') throw new Error('请先选择真实板卡，再配置 SCB/BMC 双通道');
        pause();
        await disconnectController('重新连接 TRDP');
        activeProtocol = 'trdp-scb-bmc';
        await scbBmcBridge.connect(message.trdp ?? {}, {
          auditClock: () => ({time:simulation.time,running}), publishAudit,
          onReady: () => simulation.reset({...simulation.config,initialSpeedKmh:0,handlePosition:0}),
        });
        if (!driving()) {
          for (const axle of simulation.axles) axle.tractionForceN = 0;
        }
        if(scbBmcBridge.audit) lastAudit=scbBmcBridge.audit;
        break;
      case 'bmcExecution':
        if (!hil() || !scbBmcBridge.audit) throw new Error('须连接外部 TRDP PD');
        scbBmcBridge.setExecution(message.axis,message.action);
        event('info','模拟 BMC '+message.axis+' 轴 '+message.action);
        break;
      case 'setDesk':
        if (!driving()) throw new Error('请选择 TRDP 自由驾驶');
        scbBmcBridge.setDesk(message.cab,message.direction);
        break;
      case 'bmcFault': {
        if (controller.source !== 'hardware' || activeBridge() !== scbBmcBridge || !scbBmcBridge.bmc.connected)
          throw new Error('故障注入仅适用于已连接的外部 TRDP 台架');
        const fault = message.fault === null ? null : new BmcFault(message.fault, simulation.time);
        scbBmcBridge.audit?.mark(fault ? '故障 '+JSON.stringify(fault) : '清除故障');
        scbBmcBridge.injection = fault;
        scbBmcBridge.feedback = [];
        event('info', `${simulation.time.toFixed(3)} s  ${fault ? 'BMC ' + fault.axis + ' 轴注入 ' + fault.mode : 'BMC 故障已清除'}`);
        break;
      }
      case 'disconnectUdp':
        pause();
        await disconnectController();
        event('info', 'UDP 已断开，仿真已暂停');
        break;
      default: throw new Error('未知命令');
    }
    return state();
  }

  function command(message) {
    if (closed) return Promise.reject(new Error('仿真服务已关闭'));
    const result = commandQueue.then(() => executeCommand(message));
    commandQueue = result.catch(() => {});
    return result;
  }

  const loop = setInterval(() => {
    const now = performance.now();
    const elapsedMs = now - lastTick;
    lastTick = now;
    timing.lastLoopMs = Number(elapsedMs.toFixed(2));
    timing.maxLoopMs = Math.max(timing.maxLoopMs, timing.lastLoopMs);
    if (!running) return;
    if (elapsedMs > timing.maxCatchupMs) {
      timing.overruns += 1;
      pause(`主机调度延迟 ${elapsedMs.toFixed(1)} ms 超过 ${timing.maxCatchupMs} ms，仿真已暂停`);
      return;
    }
    const config = simulation.snapshot().config;
    if (!sil && !activeBridge().isReady()) {
      pause(driving() && !scbBmcBridge.currentPcu() ? '21001 牵引指令过期，仿真已暂停' : 'UDP 制动力已过期，仿真已暂停；恢复通信后需手动启动');
      return;
    }
    accumulator += elapsedMs / 1000;
    try {
      while (accumulator >= 0.001) {
        const forces = sil ? sil.command(simulation) : activeBridge().command(simulation);
        if (!forces) { pause('UDP 制动力已过期，仿真已暂停；恢复通信后需手动启动'); break; }
        const output = hil() ? scbBmcBridge.lastPubBmc : null;
        const traction = driving() ? scbBmcBridge.traction(simulation) : hil() ? [0, 0, 0, 0] : null;
        if (output) runs.begin(simulation,output,scbBmcBridge.audit?.invalid);
        const result = simulation.step(0.001, forces, traction);
        if (runs.current) runs.update(result,output,0.001);
        accumulator -= 0.001;
        timing.steps += 1;
      }
      if (!driving() && simulation.snapshot().stopped && (hil() || config.handlePosition <= 0)) { pause(); event('info', '车辆已停止'); }
    } catch (error) { pause(`仿真计算失败：${error.message}`); }
  }, tickMs);
  event('info', '车辆模型就绪；软件板卡将在服务监听后启动');
  return {
    bridge, simulation, state, command, event, audit: () => lastAudit,
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(loop);
      await commandQueue;
      pause();
      await disconnectController();
    },
  };
}

// Keep HTTP, WebSocket fan-out and the 60k-frame history off the control thread.
function workerEngine(options) {
  const worker = new Worker(new URL('./engine-worker.mjs', import.meta.url), { workerData: options });
  const pending = new Map();
  let serial = 0, audit, failure;
  function call(type, data) {
    if (failure) return Promise.reject(failure);
    const id = ++serial;
    return new Promise((resolve, reject) => {
      worker.postMessage({id, type, data});
      pending.set(id, {resolve, reject});
    });
  }
  worker.on('message', ({id, value, error, session, row, end}) => {
    if (session) audit = Object.assign(new HilAudit(), session);
    if (row) return audit.append(row);
    if (end) return Object.assign(audit, end);
    const request = pending.get(id);
    pending.delete(id);
    if (error) request.reject(new Error(error));
    else request.resolve(value);
  });
  function stopped(error) {
    failure = error;
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  }
  worker.on('error', stopped);
  worker.on('exit', code => stopped(new Error('控制线程已退出 ' + code)));
  return {
    state: () => call('state'), command: data => call('command', data),
    event: (...args) => { if (!failure) worker.postMessage({type:'event', data:args}); },
    audit: () => audit,
    async close() {
      try { if (!failure) await call('close'); }
      finally { await worker.terminate(); }
    },
  };
}

export function createSimulationServer({ staticDir = path.join(root, 'dist'), broadcastMs = 50,
  isolated = false, ...options } = {}) {
  const engine = isolated ? workerEngine(options) : createEngine(options);
  const { state, command, event, bridge, simulation } = engine;
  let closed = false;
  const server = http.createServer(async (request, response) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') { response.writeHead(405); response.end(); return; }
    let pathname;
    try { pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname); }
    catch { response.writeHead(400); response.end('Invalid path'); return; }
    if (pathname==='/api/hil/frames' || pathname==='/api/hil/samples') {
      const lastAudit = engine.audit();
      if (!lastAudit) { response.writeHead(404); response.end(); return; }
      if (pathname.endsWith('frames')) return lastAudit.export(response);
      const params=new URL(request.url,'http://localhost').searchParams;
      const sameSession = params.has('sessionId') ? params.get('sessionId') === lastAudit.sessionId
        : Number(params.get('start')) === lastAudit.start;
      const cursor=sameSession ? Number(params.get('after')) : 0;
      response.writeHead(200,{'content-type':'application/json','cache-control':'no-store'});
      response.end(JSON.stringify(lastAudit.samples(cursor)));
      return;
    }
    if (pathname === '/api/state') {
      let snapshot;
      try { snapshot = await state(); }
      catch { response.writeHead(503); response.end(); return; }
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end(JSON.stringify(snapshot));
      return;
    }
    const base = path.resolve(staticDir);
    let filename = path.resolve(base, `.${pathname === '/' ? '/index.html' : pathname}`);
    if (filename !== base && !filename.startsWith(`${base}${path.sep}`)) { response.writeHead(403); response.end('Forbidden'); return; }
    try {
      if (!path.extname(filename)) filename = path.join(base, 'index.html');
      const body = await readFile(filename);
      response.writeHead(200, { 'content-type': contentTypes[path.extname(filename)] ?? 'application/octet-stream' });
      response.end(request.method === 'HEAD' ? undefined : body);
    } catch {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('前端文件尚未构建，请执行 npm run build，或使用 npm run dev。');
    }
  });
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 16 * 1024 });

  async function stateForSocket(socket) {
    try {
      const snapshot = await state();
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(snapshot));
    } catch { socket.close(1011, 'Simulation unavailable'); }
  }
  wss.on('connection', socket => {
    stateForSocket(socket);
    socket.on('message', async raw => {
      let message;
      try {
        message = JSON.parse(raw.toString());
        const snapshot = await command(message);
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({...snapshot, ...(typeof message.requestId === 'string' ? {requestId:message.requestId} : {})}));
      } catch (error) {
        event('error', error.message);
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'error', message: error.message, ...(typeof message?.requestId === 'string' ? {requestId:message.requestId} : {}) }));
      }
    });
    socket.on('error', error => event('warning', `浏览器连接异常：${error.message}`));
  });

  let broadcasting = false;
  const broadcast = setInterval(async () => {
    if (!wss.clients.size || broadcasting) return;
    broadcasting = true;
    let payload;
    try { payload = JSON.stringify(await state()); }
    catch { for (const client of wss.clients) client.close(1011, 'Simulation unavailable'); return; }
    finally { broadcasting = false; }
    for (const client of wss.clients) if (client.readyState === WebSocket.OPEN && client.bufferedAmount < 256 * 1024) client.send(payload);
  }, broadcastMs);

  return {
    server, wss, bridge, simulation, state, command,
    async listen({ port = 3000, host = '127.0.0.1' } = {}) {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => { server.off('error', reject); resolve(); });
      });
      await command({ type: 'connectSoftware' });
      return server.address();
    },
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(broadcast);
      await engine.close();
      for (const client of wss.clients) client.terminate();
      await new Promise(resolve => wss.close(resolve));
      if (server.listening) await new Promise(resolve => server.close(resolve));
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const app = createSimulationServer({ isolated: true });
  const port = Number(process.env.PORT ?? 3000);
  try {
    await app.listen({ port });
    console.log(`车辆动力学仿真：http://127.0.0.1:${port}（软件板卡经本机 UDP 连接，车辆等待启动）`);
    const shutdown = async () => { await app.close(); process.exit(0); };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  } catch (error) {
    console.error(`服务启动失败：${error.message}`);
    await app.close();
    process.exitCode = 1;
  }
}
