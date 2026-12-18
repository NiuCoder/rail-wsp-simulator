import { createV2Board } from './v2-board.mjs';
import { Simulation } from './physics.mjs';
import { brakeCommands, DEFAULT_BOARD_PARAMS } from './demo-board.mjs';

const simulation = new Simulation();
const controller = { source: 'software', softwareMode: 'demo' };
const boardParams = { ...DEFAULT_BOARD_PARAMS };
const events = [];
let running = false;
let board;
let forces;
let ticks = 0;
let timer;

function event(message) {
  events.push({ message, time: new Date().toISOString(), level: 'info' });
  if (events.length > 20) events.shift();
}

function publish() {
  postMessage(JSON.stringify({ type: 'state', running, snapshot: simulation.snapshot(),
    controller, demo: board?.diagnostics, boardParams, events, bridge: { receiving: true, connected: true } }));
}

function pause() {
  running = false;
  clearInterval(timer);
}

function advance() {
  // 1 ms physics, 20 ms demo / 30 ms V2 controller sampling, 50 ms display. No wall-clock catch-up.
  for (let i = 0; i < 10; i++) {
    if (controller.softwareMode === 'v2') {
      board ??= createV2Board();
      forces = board.command(simulation);
    } else if (!board || ticks % 20 === 0) {
      const { axles, time, config } = simulation.snapshot();
      const wheelSpeedMps = axles.map(axle => axle.omega * config.radius);
      board ??= { referenceSpeed: Math.max(...wheelSpeedMps), lastTime: time, force: [0, 0, 0, 0] };
      forces = brakeCommands(board, { running, simTimeS: time, wheelSpeedMps,
        brakeDemandN: Math.max(-config.handlePosition, 0) * config.brakeForceN / 100 },
        controller.softwareMode, boardParams, config.radius);
    }
    const state = simulation.step(0.001, forces);
    ticks++;
    if (state.stopped && state.config.handlePosition <= 0) {
      pause();
      event('车辆已停止');
      break;
    }
  }
  if (!running || ticks % 50 === 0) publish();
}

self.onmessage = ({ data }) => {
  const msg = JSON.parse(data);
  try {
    switch (msg.type) {
      case 'start':
        if (running) return;
        running = true;
        timer = setInterval(advance, 10);
        event('仿真已启动');
        break;
      case 'pause': pause(); event('试验暂停'); break;
      case 'reset':
        simulation.reset({ ...simulation.config, ...msg.config });
        pause();
        board = null;
        ticks = 0;
        event('仿真已复位');
        break;
      case 'configure': simulation.configure(msg.config); break;
      case 'configureBoard': Object.assign(boardParams, msg.params); break;
      case 'selectController':
        if (msg.source !== 'software') throw new Error('在线版仅支持软件板卡');
        if (msg.softwareMode && controller.softwareMode !== msg.softwareMode) {
          controller.softwareMode = msg.softwareMode;
          pause();
          board = null;
          event('算法已切换');
        }
        break;
      default: return;
    }
    publish();
  } catch (error) {
    postMessage(JSON.stringify({ type: 'error', message: error.message }));
  }
};
publish();
