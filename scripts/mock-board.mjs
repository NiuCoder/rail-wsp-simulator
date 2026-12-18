import dgram from 'node:dgram';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROTOCOL_VERSION, parseWheelFeedback } from '../server/protocol.mjs';
import {
  COM_IDS,
  TRDP_CYCLE_MS,
  TRDP_TTL,
  decodeSubBmc,
  decodeSubScb,
  decodeTrdpPdFrame,
  encodePubBmc,
  encodePubScb,
  encodeTrdpPdFrame,
  isMulticastIpv4,
} from '../server/trdp-protocol.mjs';
import { unwrapComId, wrapComId } from '../server/scb-bmc-bridge.mjs';
import { brakeCommands, createWspState, stepWspController, DEFAULT_BOARD_PARAMS, DEFAULT_WSP_PARAMS } from '../src/demo-board.mjs';
export { DEFAULT_BOARD_PARAMS, DEFAULT_WSP_PARAMS };

export function createMockBoard({ port = 9001, host = '127.0.0.1', radius = 0.42, mode = 'demo', params = DEFAULT_BOARD_PARAMS } = {}) {
  if (!['demo', 'open', 'wsp'].includes(mode)) throw new Error('软件板卡算法必须为 demo、open 或 wsp');
  const socket = dgram.createSocket('udp4');
  const sessions = new Map();
  let diagnostics;
  socket.on('message', (raw, remote) => {
    try {
      const packet = parseWheelFeedback(raw);
      let state = sessions.get(packet.session);
      if (!state) {
        sessions.clear();
        state = { seq: 0, lastTelemetrySeq: -1, referenceSpeed: Math.max(...packet.wheelSpeedMps), lastTime: packet.simTimeS, force: [0, 0, 0, 0] };
        sessions.set(packet.session, state);
      }
      if (packet.seq <= state.lastTelemetrySeq) return;
      state.lastTelemetrySeq = packet.seq;
      const values = brakeCommands(state, packet, mode, params, radius);
      diagnostics = state.diagnostics;
      const response = { version: PROTOCOL_VERSION, type: 'brake_command', session: packet.session, seq: state.seq++, telemetrySeq: packet.seq,
        timestampMs: packet.timestampMs, unit: packet.commandUnit, values };
      socket.send(Buffer.from(JSON.stringify(response)), remote.port, remote.address);
    } catch { /* Malformed datagrams are ignored. */ }
  });
  return {
    socket,
    get diagnostics() { return diagnostics; },
    async listen() {
      await new Promise((resolve, reject) => {
        socket.once('error', reject);
        socket.bind(port, host, () => { socket.off('error', reject); resolve(); });
      });
      return socket.address();
    },
    async close() { await new Promise(resolve => { try { socket.close(resolve); } catch { resolve(); } }); },
  };
}

// Simulated VCU endpoint communicating via real SCB (SUB_SCB/PUB_SCB) and BMC (SUB_BMC1..4/PUB_BMC1) binary frames.
export function createMockVcuBoard({
  port = 0,
  host = '127.0.0.1',
  mode = 'wsp',
  getBrakeDemandN = () => 0,
  getRunning = () => true,
  params = DEFAULT_WSP_PARAMS,
  endian = 'BE',
  framing = 'trdp-pd',
  multicastGroup = null,
  multicastInterface = null,
  multicastTtl = TRDP_TTL,
  multicastLoopback = true,
  replyHost = null,
  replyPort = null,
} = {}) {
  if (!['wsp', 'open'].includes(mode)) throw new Error('VCU 模拟模式必须为 wsp 或 open');
  if (!['trdp-pd', 'comid8', 'raw'].includes(framing)) throw new Error(`不支持的帧格式：${framing}`);
  const socket = dgram.createSocket({ type: 'udp4', reuseAddr: Boolean(multicastGroup) });
  const wsp = createWspState(0);
  let wheelSpeedMps = [0, 0, 0, 0];
  let speedValid = [true, true, true, true];
  const bmcSetFbN = [0, 0, 0, 0];
  const bmcActualN = [0, 0, 0, 0];
  let pubBmcLife = 0;
  let pubScbCyc = 0;
  let pubBmcSeq = 0;
  let pubScbSeq = 0;
  let lastBmcPeer = null;
  let lastScbPeer = null;

  const pack = (comId, payload, seq) => (framing === 'trdp-pd'
    ? encodeTrdpPdFrame({ comId, payload, sequenceCounter: seq })
    : framing === 'comid8' ? wrapComId(comId, payload, endian) : payload);
  const unpack = (raw) => (framing === 'trdp-pd'
    ? decodeTrdpPdFrame(raw)
    : framing === 'comid8' ? unwrapComId(raw, endian) : { comId: null, payload: raw });

  socket.on('message', (raw, remote) => {
    try {
      const { comId, payload } = unpack(raw);
      if (comId === COM_IDS.SUB_SCB) {
        const scb = decodeSubScb(payload, { endian });
        wheelSpeedMps = scb.axles.map(a => a.wheelSpeedMps);
        speedValid = scb.axles.map(a => a.valid);
        lastScbPeer = remote;
        const pubScb = encodePubScb({
          cyc: (pubScbCyc = (pubScbCyc + 1) & 0xffff),
          wheelDiaMm: scb.axles.map(a => Math.round(a.wheelDiaMm)),
          refSpeedKmh: wsp.referenceSpeed * 3.6,
          signalValid: true,
          slipSlide: wsp.axles.some(a => a.slipFlag),
        }, { endian });
        const out = pack(COM_IDS.PUB_SCB, pubScb, pubScbSeq++);
        socket.send(out, replyPort ?? remote.port, replyHost ?? remote.address);
      } else if (COM_IDS.SUB_BMC.includes(comId)) {
        const axleIndex = COM_IDS.SUB_BMC.indexOf(comId);
        const bmc = decodeSubBmc(payload, { endian });
        bmcSetFbN[axleIndex] = bmc.setpointFbkN;
        bmcActualN[axleIndex] = bmc.actualForceN;
        lastBmcPeer = remote;
        // Reply with PUB_BMC1 once per 4-axle BMC cycle (triggered on BMC4).
        if (axleIndex === 3) {
          const demandN = Math.max(0, Number(getBrakeDemandN()) || 0);
          const running = Boolean(getRunning());
          const result = mode === 'open'
            ? {
              refSpeedKmh: Math.max(0, ...wheelSpeedMps) * 3.6,
              setValN: [demandN, demandN, demandN, demandN],
              usAx: [100, 100, 100, 100],
              slipFlag: [false, false, false, false],
              slipRecover: [true, true, true, true],
              heavySlip: [false, false, false, false],
              allAxleSlip: false,
              slipRatePct: [0, 0, 0, 0],
            }
            : stepWspController(wsp, {
              running,
              dtSec: TRDP_CYCLE_MS / 1000,
              wheelSpeedMps,
              speedValid,
              brakeDemandN: demandN,
              bmcSetFbN,
            }, params);
          const pubBmc = encodePubBmc({
            lifeSignal: (pubBmcLife = (pubBmcLife + 1) & 0xffff),
            refSpeedValid: true,
            brakeCmd: demandN > 0,
            setValValid: [true, true, true, true],
            refSpeedKmh: result.refSpeedKmh,
            setValN: result.setValN,
            slipFlag: result.slipFlag,
            slipRecover: result.slipRecover,
            heavySlip: result.heavySlip,
            speedValid,
            usAx: result.usAx,
            allAxleSlip: result.allAxleSlip,
            slipRatePct: result.slipRatePct,
          }, { endian, slipDivisor: framing === 'trdp-pd' ? 1 : 100 });
          const out = pack(COM_IDS.PUB_BMC1, pubBmc, pubBmcSeq++);
          socket.send(out, replyPort ?? lastBmcPeer.port, replyHost ?? lastBmcPeer.address);
        }
      }
    } catch { /* Ignore malformed frames. */ }
  });

  return {
    socket,
    state: () => ({ wheelSpeedMps: wheelSpeedMps.slice(), bmcSetFbN: bmcSetFbN.slice(), bmcActualN: bmcActualN.slice(), lastScbPeer, lastBmcPeer }),
    async listen() {
      const bindHost = multicastGroup ? '0.0.0.0' : host;
      await new Promise((resolve, reject) => {
        socket.once('error', reject);
        socket.bind(port, bindHost, () => {
          socket.off('error', reject);
          try {
            if (multicastGroup) {
              if (!isMulticastIpv4(multicastGroup)) throw new Error(`无效组播地址：${multicastGroup}`);
              if (multicastInterface) socket.addMembership(multicastGroup, multicastInterface);
              else socket.addMembership(multicastGroup);
              if (multicastInterface) socket.setMulticastInterface(multicastInterface);
              socket.setMulticastTTL(multicastTtl);
              socket.setMulticastLoopback(Boolean(multicastLoopback));
            }
            resolve();
          } catch (err) {
            reject(err);
          }
        });
      });
      return socket.address();
    },
    async close() { await new Promise(resolve => { try { socket.close(resolve); } catch { resolve(); } }); },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const board = createMockBoard({ port: Number(process.env.BOARD_PORT ?? 9001), radius: Number(process.env.WHEEL_RADIUS_M ?? 0.42),
    mode: process.env.BOARD_MODE ?? 'demo' });
  const address = await board.listen();
  console.log(`示例板卡监听 ${address.address}:${address.port}；仅用于 UDP 联调，不代表合格防滑算法。`);
  board.socket.on('error', error => console.error(`示例板卡错误：${error.message}`));
  const shutdown = async () => { await board.close(); process.exit(0); };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
