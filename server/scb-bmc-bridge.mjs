import { isIPv4 } from 'node:net';
import { Channels, HilAudit } from './hil-audit.mjs';
import dgram from 'node:dgram';
import { INPUT_IDS, prepareInputs, encodeInputs } from './hil-inputs.mjs';
import { decodePcu, tractionTargets, pcuFeedback } from './hil-drive.mjs';
import { lookup } from 'node:dns/promises';
import { performance } from 'node:perf_hooks';
import {
  AXLE_COUNT,
  COM_IDS,
  PUB_BMC_MIN_SIZE,
  PUB_BMC_SIZE,
  TRDP_CYCLE_MS,
  TRDP_PORT,
  TRDP_TIMEOUT_MS,
  TRDP_TTL,
  createSubBmcFromSnapshot,
  createSubScbFromSnapshot,
  decodePubBmc,
  decodeVcuStatus,
  decodePubScb,
  decodeTrdpPdFrame,
  encodeTrdpPdFrame,
  isMulticastIpv4,
} from './trdp-protocol.mjs';

export function wrapComId(comId, payload, endian = 'BE') {
  const header = Buffer.alloc(8);
  if (endian === 'LE') {
    header.writeUInt32LE(comId >>> 0, 0);
    header.writeUInt32LE(payload.length >>> 0, 4);
  } else {
    header.writeUInt32BE(comId >>> 0, 0);
    header.writeUInt32BE(payload.length >>> 0, 4);
  }
  return Buffer.concat([header, payload]);
}

export function unwrapComId(datagram, endian = 'BE') {
  if (!Buffer.isBuffer(datagram) || datagram.length < 8) throw new Error('报文头长度不足 8 字节');
  const comId = endian === 'LE' ? datagram.readUInt32LE(0) : datagram.readUInt32BE(0);
  const length = endian === 'LE' ? datagram.readUInt32LE(4) : datagram.readUInt32BE(4);
  if (datagram.length !== 8 + length) throw new Error(`报文长度不匹配：声明 ${length}，实际 ${datagram.length - 8}`);
  return { comId, payload: datagram.subarray(8) };
}

function createChannelStats(cycleMs, timeoutMs) {
  return {
    connected: false,
    receiving: false,
    cycleMs,
    timeoutMs,
    tx: 0,
    rx: 0,
    invalid: 0,
    stale: 0,
    ageMs: null,
    lastError: null,
  };
}

// Dual-channel simulated SCB (speed sensor board) + BMC1..4 (brake modules) UDP bridge.
// SCB sends 64B SUB_SCB (ComId 10810) and optionally receives 21B PUB_SCB (ComId 20810).
// BMC sends 4 x 98B SUB_BMC1..4 (ComId 11301..11304) and receives 51B PUB_BMC1 (ComId 21301).
export class ScbBmcBridge {
  constructor({ getSnapshot, onFault = () => {}, onEvent = () => {} }) {
    this.getSnapshot = getSnapshot;
    this.onFault = onFault;
    this.onEvent = onEvent;
    this.scbSocket = null;
    this.bmcSocket = null;
    this.scbTimer = null;
    this.bmcTimer = null;
    this.resetStatus();
  }

  enableAudit(clock, publishAudit) {
    this.audit = new HilAudit(clock, publishAudit);
    const {endian,unitN,forceMode,freeDrive,host,sourceIp,slipFeedback,slipDivisor,
      scbCycleMs,bmcCycleMs,bmcTimeoutMs,scbTimeoutMs,presetDirection,directionPolarity,
      multicastLoopback,maxSameLifeFrames,rxMulticastGroups,txMulticastGroups} = this.config;
    this.audit.config = {endian,unitN,forceMode,freeDrive,host,sourceIp,slipFeedback,slipDivisor,
      scbCycleMs,bmcCycleMs,bmcTimeoutMs,scbTimeoutMs,presetDirection,directionPolarity,
      multicastLoopback,maxSameLifeFrames,rxMulticastGroups,txMulticastGroups,
      strictTiming:bmcTimeoutMs <= 90 && scbCycleMs <= 30 && bmcCycleMs <= 30};
    this.audit.mark('连接',true);
  }

  resetExecution() {
    // A reset starts a new sequence epoch, but keeps the publisher until reconnect.
    this.channels.stats = {};
    this.actuators = Array.from({length:4},()=>({off:false,isolated:false}));
    this.sent = [];
  }

  setExecution(axis,action) {
    if (!Number.isInteger(axis) || axis<1 || axis>4) throw new Error('轴号无效');
    const a=this.actuators[axis-1];
    if(action==='confirm'){
      if(!this.brakeReady() || !this.lastPubBmc?.reliefCut[axis-1]) throw new Error('没有当前有效的切除申请');
      a.off=true;
    } else if(action==='restore'){
      if(!this.brakeReady() || this.lastPubBmc?.reliefCut[axis-1]) throw new Error('等待有效报文且切除申请撤销后再恢复');
      a.off=false;
    } else if(action==='isolate') {
      a.isolated=true;
      if (this.injection?.axis === axis) this.injection.resetRelease();
    } else if(action==='reconnect') a.isolated=false;
    else throw new Error('未知执行操作');
    this.audit?.mark('BMC '+axis+' '+action);
  }

  resetStatus() {
    this.audit = null;
    this.channels = new Channels();
    this.resetExecution();
    this.pcu = this.hmi = null;
    this.direction = null;
    this.vcu = null;
    this.injection = null;
    this.feedback = [];
    this.config = {
      host: '127.0.0.1',
      scbRemotePort: TRDP_PORT,
      scbLocalPort: 0,
      bmcRemotePort: TRDP_PORT,
      bmcLocalPort: 0,
      scbCycleMs: TRDP_CYCLE_MS,
      scbTimeoutMs: TRDP_TIMEOUT_MS,
      bmcCycleMs: TRDP_CYCLE_MS,
      bmcTimeoutMs: TRDP_TIMEOUT_MS,
      endian: 'BE',
      // 'trdp-pd' (IEC 61375-2-3 40B header), 'comid8' (8B lightweight header), or 'raw'
      framing: 'trdp-pd',
      multicastGroup: null,
      rxMulticastGroups: [],
      txMulticastGroups: null,
      multicastInterface: null,
      multicastTtl: TRDP_TTL,
      multicastLoopback: false,
      presetDirection: 1,
      directionPolarity: 1,
      slipDivisor: 1,
      maxSameLifeFrames: 2,
      reuseAddr: true,
      etbTopoCnt: 0,
      opTrnTopoCnt: 0,
    };
    this.remoteAddress = null;
    this.scb = createChannelStats(TRDP_CYCLE_MS, TRDP_TIMEOUT_MS);
    this.bmc = createChannelStats(TRDP_CYCLE_MS, TRDP_TIMEOUT_MS);
    this.scbLife = 0;
    this.inputs = null;
    this.inputTx = 0;
    this.protection = [];
    this.bmcLife = [0, 0, 0, 0];
    this.txSeq = new Map();
    this.lastBmcRxAt = null;
    this.lastScbRxAt = null;
    this.lastPubBmc = null;
    this.lastPubScb = null;
    this.forces = null;
    this.faulted = false;
  }

  nextTxSeq(comId) {
    const seq = this.txSeq.get(comId) ?? 0;
    this.txSeq.set(comId, (seq + 1) >>> 0);
    return seq;
  }

  framePacket(comId, payload) {
    if (this.config.framing === 'trdp-pd') {
      const packet = encodeTrdpPdFrame({
        comId,
        payload,
        sequenceCounter: this.nextTxSeq(comId),
        etbTopoCnt: this.config.etbTopoCnt,
        opTrnTopoCnt: this.config.opTrnTopoCnt,
      });
      this.audit?.packet('tx',comId,packet,{seq:packet.readUInt32BE(0)});
      return packet;
    }
    if (this.config.framing === 'comid8') return wrapComId(comId, payload, this.config.endian);
    return payload;
  }

  unframePacket(datagram) {
    if (this.config.framing === 'trdp-pd') return decodeTrdpPdFrame(datagram);
    if (this.config.framing === 'comid8') return unwrapComId(datagram, this.config.endian);
    return { comId: null, sequenceCounter: null, payload: datagram };
  }

  async connect(options = {}, { bindAddress = '0.0.0.0', onReady, auditClock, publishAudit } = {}) {
    await this.disconnect();
    this.resetStatus();
    const normalized = { ...options };
    if (normalized.framed === false && !normalized.framing) normalized.framing = 'raw';
    delete normalized.framed;
    const cfg = { ...this.config, cab: 0, freeDrive: false, sourceIp: '', inputFrames: null, forceMode: 'ratio', unitN: 100,
      selfTestOK: false, slipFeedback: 'legacy', invalidAxis: 0, multicastGroup: null, multicastInterface: null, ...normalized };
    if (normalized.slipDivisor === undefined) cfg.slipDivisor = cfg.framing === 'trdp-pd' ? 1 : 100;
    if (![1,100].includes(cfg.slipDivisor)) throw new Error('滑移率除数须为 1 或 100');
    if (![-1,0,1].includes(cfg.presetDirection) || ![-1,1].includes(cfg.directionPolarity)) throw new Error('预设方向或测速极性无效');
    if (!Number.isSafeInteger(cfg.maxSameLifeFrames) || cfg.maxSameLifeFrames < 0) throw new Error('同拍容忍帧数无效');
    if (typeof cfg.multicastLoopback !== 'boolean') throw new Error('组播回环开关无效');
    if (typeof cfg.freeDrive !== 'boolean') throw new Error('自由驾驶开关无效');
    if (!['legacy','off','locked'].includes(cfg.slipFeedback) || typeof cfg.selfTestOK !== 'boolean'
      || ![0,1,2,3,4].includes(cfg.invalidAxis)) throw new Error('请核对 BMC 反馈及 SCB 无效轴');
    if (!['ratio','direct'].includes(cfg.forceMode) || ![100,10].includes(cfg.unitN) || !['BE','LE'].includes(cfg.endian)) {
      throw new Error('请核对制动力口径、倍率和字节序');
    }
    if (!['trdp-pd', 'comid8', 'raw'].includes(cfg.framing)) throw new Error(`不支持的帧格式：${cfg.framing}`);
    if (typeof cfg.host !== 'string' || !cfg.host.trim()) throw new Error('目标地址不能为空');
    for (const key of ['scbCycleMs', 'bmcCycleMs']) {
      if (!Number.isInteger(cfg[key]) || cfg[key] < 5 || cfg[key] > 1000) throw new Error(`${key} 须为 5–1000 ms`);
    }
    for (const [tKey, cKey] of [['scbTimeoutMs', 'scbCycleMs'], ['bmcTimeoutMs', 'bmcCycleMs']]) {
      if (!Number.isInteger(cfg[tKey]) || cfg[tKey] < cfg[cKey] * 2 || cfg[tKey] > 10000) {
        throw new Error(`${tKey} 须至少为 2 个周期且不超过 10000 ms`);
      }
    }
    const { address } = await lookup(cfg.host, { family: 4 });
    const inputs = prepareInputs(cfg, address);
    const txMulticastGroups = (() => {
      if (normalized.txMulticastGroups === undefined || normalized.txMulticastGroups === null) return null;
      if (typeof normalized.txMulticastGroups !== 'object' || Array.isArray(normalized.txMulticastGroups)) {
        throw new Error('发送组播映射表须为对象');
      }
      const map = {};
      for (const [k, v] of Object.entries(normalized.txMulticastGroups)) {
        const comId = Number(k);
        if (!Number.isInteger(comId) || comId <= 0) throw new Error(`无效发送 ComID：${k}`);
        if (typeof v !== 'string') throw new Error(`无效发送组播地址：${v}`);
        const group = v.trim();
        if (!isIPv4(group) || !isMulticastIpv4(group)) throw new Error(`无效发送组播地址：${group}`);
        map[comId] = group;
      }
      return Object.keys(map).length ? map : null;
    })();
    const txMulticast = isMulticastIpv4(address) || Boolean(txMulticastGroups);
    const explicitGroup = cfg.multicastGroup ?? null;
    if (explicitGroup && !isMulticastIpv4(explicitGroup)) throw new Error(`无效组播地址：${explicitGroup}`);
    let rxMulticastGroups;
    if (normalized.rxMulticastGroups !== undefined && normalized.rxMulticastGroups !== null) {
      if (!Array.isArray(normalized.rxMulticastGroups)) throw new Error('接收组播列表须为数组');
      const seen = new Set();
      for (const item of normalized.rxMulticastGroups) {
        if (typeof item !== 'string') throw new Error(`无效接收组播地址：${item}`);
        const group = item.trim();
        if (!isIPv4(group) || !isMulticastIpv4(group)) throw new Error(`无效接收组播地址：${group}`);
        seen.add(group);
      }
      if (explicitGroup) seen.add(explicitGroup);
      rxMulticastGroups = [...seen];
    } else {
      const single = explicitGroup ?? (txMulticast ? address : null);
      rxMulticastGroups = single ? [single] : [];
    }
    const multicastGroup = explicitGroup ?? (normalized.rxMulticastGroups === undefined || normalized.rxMulticastGroups === null
      ? (txMulticast ? address : null)
      : (rxMulticastGroups[0] ?? null));
    const useMulticast = txMulticast || rxMulticastGroups.length > 0;
    if (cfg.sourceIp && (!isIPv4(cfg.sourceIp) || isMulticastIpv4(cfg.sourceIp))) throw new Error('VCU 来源须是单播 IPv4 地址');
    if (normalized.multicastLoopback === undefined) {
      cfg.multicastLoopback = (cfg.multicastInterface || address) === '127.0.0.1';
    }
    const shareSocket = cfg.scbLocalPort > 0 && cfg.scbLocalPort === cfg.bmcLocalPort;
    if (cfg.freeDrive && !shareSocket) throw new Error('自由驾驶要求共用 TRDP 本机接收端口');
    const bindSocket = (port) => new Promise((resolve, reject) => {
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: Boolean(cfg.reuseAddr || useMulticast) });
      const onErr = (err) => { sock.off('listening', onReady); sock.close(); reject(err); };
      const onReady = () => {
        sock.off('error', onErr);
        try {
          if (useMulticast) {
            for (const group of rxMulticastGroups) {
              if (cfg.multicastInterface) sock.addMembership(group, cfg.multicastInterface);
              else sock.addMembership(group);
            }
            if (cfg.multicastInterface) sock.setMulticastInterface(cfg.multicastInterface);
            sock.setMulticastTTL(cfg.multicastTtl);
            sock.setMulticastLoopback(Boolean(cfg.multicastLoopback));
          }
          resolve(sock);
        } catch (err) {
          sock.close();
          reject(err);
        }
      };
      sock.once('error', onErr);
      sock.once('listening', onReady);
      sock.bind(port, bindAddress);
    });

    const scbSocket = await bindSocket(cfg.scbLocalPort);
    let bmcSocket = scbSocket;
    if (!shareSocket) {
      try {
        bmcSocket = await bindSocket(cfg.bmcLocalPort);
      } catch (error) {
        await new Promise(resolve => scbSocket.close(resolve));
        throw error;
      }
    }

    this.channels.maxSameLifeFrames = cfg.maxSameLifeFrames;
    this.config = {
      ...cfg,
      multicastGroup,
      rxMulticastGroups,
      txMulticastGroups,
      scbLocalPort: scbSocket.address().port,
      bmcLocalPort: bmcSocket.address().port,
    };
    this.remoteAddress = address;
    if (cfg.freeDrive) {
      this.direction = 0;
      onReady?.();
    }
    this.inputs = inputs;
    this.scbSocket = scbSocket;
    this.bmcSocket = bmcSocket;
    this.scb = { ...createChannelStats(cfg.scbCycleMs, cfg.scbTimeoutMs), connected: true, localPort: this.config.scbLocalPort, port: cfg.scbRemotePort };
    this.bmc = { ...createChannelStats(cfg.bmcCycleMs, cfg.bmcTimeoutMs), connected: true, localPort: this.config.bmcLocalPort, port: cfg.bmcRemotePort };

    if (auditClock && cfg.framing==='trdp-pd') this.enableAudit(auditClock, publishAudit);
    if (shareSocket) {
      scbSocket.on('message', (msg,peer) => this.receiveShared(msg,peer.address));
      scbSocket.on('error', (err) => this.fault(`TRDP 套接字错误：${err.message}`));
    } else {
      scbSocket.on('message', (msg,peer) => this.receiveScb(msg,peer.address));
      scbSocket.on('error', (err) => this.fault(`SCB 套接字错误：${err.message}`));
      bmcSocket.on('message', (msg,peer) => this.receiveBmc(msg,peer.address));
      bmcSocket.on('error', (err) => this.fault(`BMC 套接字错误：${err.message}`));
    }

    this.scbTimer = setInterval(() => this.tickScb(), cfg.scbCycleMs);
    this.bmcTimer = setInterval(() => this.tickBmc(), cfg.bmcCycleMs);
    this.tickScb();
    this.tickBmc();
    const txNote = txMulticastGroups ? '按 ComID 分发' : (txMulticast ? address : '单播');
    const mcastNote = useMulticast
      ? `，发送 ${txNote}，接收组播 ${rxMulticastGroups.length ? rxMulticastGroups.join('/') : '无'}${cfg.multicastInterface ? ` @ ${cfg.multicastInterface}` : ''}`
      : '';
    this.onEvent('info', `SCB(${this.config.scbLocalPort}→${cfg.scbRemotePort}) / BMC(${this.config.bmcLocalPort}→${cfg.bmcRemotePort}) 双通道已启动（${cfg.framing}${mcastNote}）`);
    return this.snapshot();
  }

  async disconnect() {
    this.audit?.end('断开');
    this.pcu = this.hmi = null;
    this.direction = null;
    this.vcu = null;
    this.injection = null;
    this.feedback = [];
    if (this.scbTimer) clearInterval(this.scbTimer);
    if (this.bmcTimer) clearInterval(this.bmcTimer);
    this.scbTimer = null;
    this.bmcTimer = null;
    const sockets = [...new Set([this.scbSocket, this.bmcSocket].filter(Boolean))];
    this.scbSocket = null;
    this.bmcSocket = null;
    this.scb.connected = false;
    this.scb.receiving = false;
    this.bmc.connected = false;
    this.bmc.receiving = false;
    this.forces = null;
    await Promise.all(sockets.map(s => new Promise(resolve => { try { s.close(resolve); } catch { resolve(); } })));
  }

  restartSession() {
    if (!this.bmc.connected) return;
    this.resetExecution();
    this.audit?.mark('复位',true);
    this.pcu = this.hmi = null;
    if (this.direction !== null) {
      this.direction = 0;
      this.config.cab = 0;
    }
    this.vcu = null;
    this.injection = null;
    this.feedback = [];
    this.protection = [];
    this.lastBmcRxAt = null;
    this.lastScbRxAt = null;
    this.lastPubBmc = null;
    this.lastPubScb = null;
    this.forces = null;
    this.faulted = false;
    this.bmc.lastError = null;
    this.bmc.receiving = false;
    this.scb.receiving = false;
    this.tickScb();
    this.tickBmc();
  }

  fault(message) {
    this.bmc.receiving = false;
    this.bmc.lastError = message;
    this.forces = null;
    if (!this.faulted) {
      this.faulted = true;
      this.onFault(message);
    }
  }

  txAddressFor(comId) {
    return this.config.txMulticastGroups?.[comId] ?? this.remoteAddress;
  }

  tickScb() {
    if (!this.scbSocket || !this.scb.connected) return;
    const snap = this.getSnapshot();
    let motionDirection = this.direction;
    if (motionDirection === null) {
      motionDirection = this.config.presetDirection;
      if (!motionDirection && this.inputs && (this.config.cab === 1 || this.config.cab === 2)) {
        const sel = this.inputs[this.config.cab][4] & 14;
        if (sel === 2) motionDirection = 1;
        else if (sel === 4) motionDirection = -1;
      }
      if (!motionDirection) motionDirection = 1;
    }
    const payload = createSubScbFromSnapshot(snap, {
      direction: this.config.cab === 2 ? -motionDirection : motionDirection,
      directionPolarity: this.config.directionPolarity,
      validMask: [1,2,3,4].map(axis => axis !== this.config.invalidAxis),
      lifeSignal: (this.scbLife = (this.scbLife + 1) & 0xffff),
      cycleMs: this.config.scbCycleMs,
      endian: this.config.endian,
    });
    const packet = this.framePacket(COM_IDS.SUB_SCB, payload);
    if (this.inputs) {
      const pcu = this.currentPcu();
      for (const [id, data] of encodeInputs(this.inputs, this.config.cab, snap.config.handlePosition, this.scbLife, this.config.endian, snap.stopped, this.direction, this.config.presetDirection)) {
        if (this.direction !== null && id >= 11001) pcuFeedback(data,id-11001,pcu,snap,this.config.endian);
        this.scbSocket.send(this.framePacket(id, data), this.config.scbRemotePort, this.txAddressFor(id), err => {
          if (err) this.fault(id + ' 发送失败 ' + err.message);
          else this.inputTx++;
        });
      }
    }
    this.scbSocket.send(packet, this.config.scbRemotePort, this.txAddressFor(COM_IDS.SUB_SCB), (err) => {
      if (err) this.scb.lastError = err.message;
      else this.scb.tx += 1;
    });
  }

  checkWatchdog() {
    if (this.lastBmcRxAt !== null && performance.now() - this.lastBmcRxAt > this.config.bmcTimeoutMs) {
      this.fault(`BMC 指令超时（>${this.config.bmcTimeoutMs} ms）：仿真已暂停`);
    }
  }

  tickBmc() {
    if (!this.bmcSocket || !this.bmc.connected) return;
    this.checkWatchdog();
    const snap = this.getSnapshot();
    for (let i = 0; i < AXLE_COUNT; i++) {
      this.bmcLife[i] = (this.bmcLife[i] + 1) & 0xffff;
      const override = this.injection?.feedback(i);
      const a=this.actuators[i];
      const o=this.brakeReady() ? this.lastPubBmc : null;
      const active=o && (this.config.forceMode==='direct'
        ? o.wspActive && (o.slipFlag[i] || o.heavySlip[i] || o.slipRecover[i]) : o.usAx[i]<100);
      const payload = createSubBmcFromSnapshot(snap, i, {
        feedback: override,
        selfTestOK: this.config.selfTestOK,
        slipFeedback: this.config.slipFeedback,
        lifeSignal: this.bmcLife[i],
        brakeCmdFbk: Boolean(o?.brakeCmd),
        antiSlipActive: Boolean(active && !a.off && !a.isolated),
        antiSlipOff: a.off,
        brakeIsolated: a.isolated,
        brakeNotReleased: !a.isolated && this.injection?.axis===i+1 && this.injection.holding && snap.axles[i].brakeForceN>50,
        endian: this.config.endian,
      });
      const packet = this.framePacket(COM_IDS.SUB_BMC[i], payload);
      if (this.audit) {
        const read=this.config.endian==='BE'?'readUInt16BE':'readUInt16LE';
        this.sent[i]={life:this.bmcLife[i],act:payload[read](10)*10,fb:payload[read](14)*10,
          valid:!!(payload[6]&1),bits:payload[8],time:snap.time};
      }
      if (this.injection?.axis === i + 1) {
        const read = this.config.endian === 'BE' ? 'readUInt16BE' : 'readUInt16LE';
        this.feedback = [snap.axles[i].brakeForceN, payload[read](10)*10, payload[read](14)*10].map(Math.round);
      }
      this.bmcSocket.send(packet, this.config.bmcRemotePort, this.txAddressFor(COM_IDS.SUB_BMC[i]), (err) => {
        if (err) this.bmc.lastError = err.message;
        else this.bmc.tx += 1;
      });
    }
  }

  isOwnTxComId(comId) {
    return comId === COM_IDS.SUB_SCB || COM_IDS.SUB_BMC.includes(comId) || INPUT_IDS.includes(comId);
  }

  receiveShared(msg,source) { this.receive(msg,source); }
  receiveScb(msg,source) { this.receive(msg,source,COM_IDS.PUB_SCB); }
  receiveBmc(msg,source) { this.receive(msg,source,COM_IDS.PUB_BMC1); }

  receive(datagram,source,required) {
    let id=required;
    try {
      const frame=this.unframePacket(datagram);
      id=frame.comId ?? required;
      if (this.isOwnTxComId(id)) return;
      if (required && id!==required) throw new Error('通道 ComID 不匹配');
      const {payload:d,sequenceCounter:seq}=frame;
      const accept=life=>this.accept(id,seq,life,source,datagram);
      if (id === COM_IDS.PUB_PCU) {
        const cmd=decodePcu(d,this.config.endian);
        if (!accept(cmd.life)) return;
        this.awaitingDeskFrame=false;
        this.pcu={...cmd,seq,at:performance.now()};
      } else if (id === COM_IDS.PUB_HMI) {
        if (d.length !== 600) throw new Error('20601 长度错误');
        const life = this.config.endian === 'BE' ? d.readUInt16BE() : d.readUInt16LE();
        if (!accept(life)) return;
        this.hmi = {
          life, at: performance.now(), blocks: d[138],
          off: [143,150,157,164].map(offset => !!(d[offset] & 2)),
          lcuEnable: !!(d[199] & 2), lcuEnableValid: !!(d[175] & 16),
          online: [[416,4],[415,6],[416,1],[413,4],[413,7],[418,7],[412,0],[412,3],[412,6],[413,1]]
            .map(([offset,bit]) => !!(d[offset] & (1 << bit))),
        };
      } else if (id === COM_IDS.PUB_VCU) {
        const status = decodeVcuStatus(d, this.config);
        if (accept(status.life)) this.vcu = { ...status, at: performance.now() };
      } else if (id === COM_IDS.PUB_SCB) this.applyPubScb(d,seq,source,datagram);
      else if (id === COM_IDS.PUB_BMC1) this.applyPubBmc(d,seq,source,datagram);
    } catch (error) {
      const stats=(required??id)===COM_IDS.PUB_SCB ? this.scb : this.bmc;
      stats.invalid++;
      stats.lastError=error.message;
      this.audit?.packet('rx',id,datagram.subarray(0,1024),{source,result:'invalid',error:error.message});
    }
  }

  accept(id,seq,life,source,datagram,output) {
    const expected=this.config.sourceIp || ((this.config.multicastGroup || this.config.rxMulticastGroups?.length || this.config.txMulticastGroups || isMulticastIpv4(this.remoteAddress)) ? null : this.remoteAddress);
    const result=this.channels.accept(id,seq,life,source,expected);
    if(this.audit && datagram){
      let sample;
      if(output && result==='ok'){
        const s=this.getSnapshot();
        sample={output,demand:Math.max(0,-s.config.handlePosition)*s.config.brakeForceN/100,speed:s.speedKmh,handle:s.config.handlePosition,feedback:this.sent.slice(),
          wheels:s.axles.map(a=>a.wheelSpeedKmh),slip:s.axles.map(a=>a.slip*100),
          actual:s.axles.map(a=>a.brakeForceN),applied:s.axles.map(a=>a.brakeTargetN)};
      }
      this.audit.packet('rx',id,datagram,{source,seq,life,result,sample});
    }
    if(result==='ok') return true;
    const stats=id===COM_IDS.PUB_SCB ? this.scb : this.bmc;
    stats.stale++;
    return false;
  }

  applyPubScb(payload,seq,source,datagram) {
    const scb=decodePubScb(payload, { endian: this.config.endian });
    if(!this.accept(COM_IDS.PUB_SCB,seq,scb.cyc,source,datagram))return;
    this.lastPubScb=scb;
    this.lastScbRxAt = performance.now();
    this.scb.rx += 1;
    this.scb.receiving = true;
    this.scb.lastError = null;
  }

  applyPubBmc(payload, sequenceCounter = null,source,datagram) {
    if (payload.length !== PUB_BMC_MIN_SIZE && payload.length !== PUB_BMC_SIZE) throw new Error('21301 载荷长度应为 34 或 51 字节');
    const decoded = decodePubBmc(payload, this.config);
    // After a host stall, a queued packet can run before the timer.
    this.checkWatchdog();
    if (!this.accept(COM_IDS.PUB_BMC1,sequenceCounter,decoded.lifeSignal,source,datagram,decoded)) return;
    if (this.protection[0]?.bits !== (payload[25] & 127)) {
      this.protection.unshift({ time: this.getSnapshot().time, life: decoded.lifeSignal, bits: payload[25] & 127 });
      this.protection.length = Math.min(this.protection.length, 20);
    }
    this.lastPubBmc = decoded;
    this.forces = decoded.effectiveForcesN;
    this.lastBmcRxAt = performance.now();
    this.bmc.rx += 1;
    this.bmc.receiving = true;
    this.bmc.lastError = null;
    if (this.faulted || this.bmc.rx === 1) this.onEvent('info', '已收到有效 VCU PUB_BMC1 指令');
    this.faulted = false;
  }

  currentPcu() {
    return this.pcu && performance.now() - this.pcu.at <= this.config.bmcTimeoutMs ? this.pcu : null;
  }

  setDesk(cab,direction) {
    if (this.direction === null || !this.bmc.connected) throw new Error('请先连接自由驾驶');
    if (![0,1,2].includes(cab) || ![-1,0,1].includes(direction) || (!cab && direction))
      throw new Error('钥匙或方向无效');
    const snap = this.getSnapshot();
    if (!snap.stopped || snap.config.handlePosition !== 0) throw new Error('停车并回零后才能切换钥匙或方向');
    if (cab !== this.config.cab && (direction || this.direction)) throw new Error('请先选择零向');
    this.config.cab = cab;
    this.direction = direction;
    this.awaitingDeskFrame = true;
  }

  traction(plant) {
    const pcu = this.currentPcu();
    if (!pcu) throw new Error('21001 牵引报文超时');
    if (this.awaitingDeskFrame) return [0,0,0,0];
    return tractionTargets(pcu,this.config.cab,this.direction,plant.config.radius);
  }

  brakeReady() {
    return this.bmc.connected && this.bmc.receiving && this.lastBmcRxAt !== null
      && performance.now() - this.lastBmcRxAt <= this.config.bmcTimeoutMs;
  }

  isReady() {
    return this.brakeReady() && (this.direction === null || !!this.currentPcu());
  }

  command(plant) {
    if (!this.isReady()) return null;
    const targets = this.forces.slice();
    this.injection?.apply(targets, plant);
    for (let i=0;i<4;i++) {
      if (!this.actuators[i].isolated) continue;
      targets[i]=0;
      if (this.injection?.axis === i+1) this.injection.resetRelease();
    }
    return targets;
  }

  snapshot() {
    const now = performance.now();
    return {
      protocol: 'trdp-scb-bmc',
      audit:this.audit && {...this.audit.metadata(), strictTiming:this.audit.config.strictTiming, channels:this.channels.stats, sent:this.sent, actuators:this.actuators,
        invalid:this.audit.invalid,count:this.audit.count,first:this.audit.first,epoch:this.audit.epoch},
      freeDrive: this.direction !== null,
      direction: this.direction,
      pcu: this.currentPcu(),
      hmi: this.hmi && now - this.hmi.at <= Math.max(300, this.config.bmcTimeoutMs * 3) ? this.hmi : null,
      vcu: this.vcu && now - this.vcu.at <= this.config.bmcTimeoutMs ? this.vcu : null,
      injection: this.injection ? { ...this.injection, feedback: this.feedback } : null,
      framing: this.config.framing,
      multicastGroup: this.config.multicastGroup,
      rxMulticastGroups: this.config.rxMulticastGroups.slice(),
      txMulticastGroups: this.config.txMulticastGroups ? { ...this.config.txMulticastGroups } : null,
      multicastInterface: this.config.multicastInterface,
      connected: this.bmc.connected,
      receiving: this.isReady(),
      host: this.config.host,
      port: this.bmc.port,
      localPort: this.bmc.localPort,
      tx: this.scb.tx + this.bmc.tx + this.inputTx,
      rx: this.bmc.rx,
      invalid: this.scb.invalid + this.bmc.invalid,
      stale: this.bmc.stale,
      ageMs: this.lastBmcRxAt === null ? null : Math.round(now - this.lastBmcRxAt),
      cab: this.config.cab,
      inputTx: this.inputTx,
      unitN: this.config.unitN,
      slipFeedback: this.config.slipFeedback,
      selfTestOK: this.config.selfTestOK,
      invalidAxis: this.config.invalidAxis,
      forceMode: this.config.forceMode,
      protection: this.protection.slice(),
      output: this.lastPubBmc,
      cycleMs: this.config.bmcCycleMs,
      watchdogMs: this.config.bmcTimeoutMs,
      scb: {
        ...this.scb,
        receiving: this.scb.connected && this.lastScbRxAt !== null && now - this.lastScbRxAt <= this.config.scbTimeoutMs,
        ageMs: this.lastScbRxAt === null ? null : Math.round(now - this.lastScbRxAt),
      },
      bmc: {
        ...this.bmc,
        receiving: this.brakeReady(),
        ageMs: this.lastBmcRxAt === null ? null : Math.round(now - this.lastBmcRxAt),
        usAx: this.lastPubBmc?.usAx ?? [100, 100, 100, 100],
        setValN: this.lastPubBmc?.setValN ?? [0, 0, 0, 0],
      },
    };
  }
}
