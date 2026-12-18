import dgram from 'node:dgram';
import { lookup } from 'node:dns/promises';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { COMMAND_UNITS, createWheelFeedback, parseBrakeCommand } from './protocol.mjs';

export class UdpBridge {
  constructor({ getSnapshot, getRunning = () => false, onFault = () => {}, onEvent = () => {} }) {
    this.getSnapshot = getSnapshot;
    this.getRunning = getRunning;
    this.onFault = onFault;
    this.onEvent = onEvent;
    this.socket = null;
    this.timer = null;
    this.connecting = false;
    this.generation = 0;
    this.resetStatus();
  }

  resetStatus() {
    this.remoteAddress = null;
    this.status = { connected: false, receiving: false, host: '127.0.0.1', port: 9001, localPort: 9000,
      cycleMs: 20, watchdogMs: 100, commandUnit: 'N', tx: 0, rx: 0, invalid: 0, stale: 0,
      hostStallMs: 0, ageMs: null, lastError: null, session: null };
    this.lastRxAt = null;
    this.firstTxAt = null;
    this.lastCheckAt = null;
    this.lastCommandSeq = -1;
    this.lastTelemetrySeq = -1;
    this.nextSeq = 0;
    this.pending = new Map();
    this.forces = null;
    this.faulted = false;
  }

  async connect(options = {}, { bindAddress = '0.0.0.0' } = {}) {
    if (this.connecting) throw new Error('UDP 连接正在建立');
    const defaults = { host: '127.0.0.1', port: 9001, localPort: 9000, cycleMs: 20, watchdogMs: 100, commandUnit: 'N' };
    for (const key of Object.keys(options)) if (!Object.hasOwn(defaults, key)) throw new Error(`未知 UDP 配置：${key}`);
    const config = { ...defaults, ...options };
    if (typeof config.host !== 'string' || !config.host.trim()) throw new Error('板卡地址不能为空');
    for (const key of ['port', 'localPort']) {
      if (!Number.isInteger(config[key]) || config[key] < (key === 'localPort' ? 0 : 1) || config[key] > 65535) throw new Error('UDP 端口无效');
    }
    if (!Number.isInteger(config.cycleMs) || config.cycleMs < 5 || config.cycleMs > 1000) throw new Error('UDP 周期须为 5–1000 ms');
    if (!Number.isInteger(config.watchdogMs) || config.watchdogMs < config.cycleMs * 3 || config.watchdogMs > 10000) throw new Error('看门狗须至少为 3 个通信周期且不超过 10000 ms');
    if (!COMMAND_UNITS.includes(config.commandUnit)) throw new Error('仅支持轮缘力 N 或轮轴转矩 N*m；夹紧力需要标定转换');
    await this.disconnect();
    this.connecting = true;
    const generation = this.generation;
    let socket;
    try {
      const { address } = await lookup(config.host, { family: 4 });
      if (generation !== this.generation) throw new Error('UDP 连接已取消');
      socket = dgram.createSocket('udp4');
      this.socket = socket;
      await new Promise((resolve, reject) => {
        const failed = error => { socket.off('listening', ready); reject(error); };
        const ready = () => { socket.off('error', failed); resolve(); };
        socket.once('error', failed);
        socket.once('listening', ready);
        socket.bind(config.localPort, bindAddress);
      });
      if (generation !== this.generation) throw new Error('UDP 连接已取消');
      this.resetStatus();
      this.remoteAddress = address;
      this.status = { ...this.status, ...config, localPort: socket.address().port, connected: true, session: randomUUID() };
      socket.on('message', (message, remote) => this.receive(message, remote));
      socket.on('error', error => this.fault(`UDP 套接字错误：${error.message}`));
      this.timer = setInterval(() => this.tick(), config.cycleMs);
      this.tick();
      this.onEvent('info', `UDP 已绑定 ${this.status.localPort}，目标 ${config.host}:${config.port}；等待板卡握手`);
      return this.snapshot();
    } catch (error) {
      if (this.socket === socket) this.socket = null;
      try { socket?.close(); } catch { /* Socket may not have bound. */ }
      throw error;
    } finally {
      this.connecting = false;
    }
  }

  async disconnect() {
    this.generation += 1;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const socket = this.socket;
    this.socket = null;
    this.status.connected = false;
    this.status.receiving = false;
    this.forces = null;
    this.pending.clear();
    if (socket) await new Promise(resolve => { try { socket.close(resolve); } catch { resolve(); } });
  }

  fault(message) {
    this.status.receiving = false;
    this.status.lastError = message;
    this.forces = null;
    if (!this.faulted) {
      this.faulted = true;
      this.onFault(message);
    }
  }

  restartSession() {
    if (!this.status.connected) return;
    this.status.session = randomUUID();
    this.status.receiving = false;
    this.status.lastError = null;
    this.lastRxAt = null;
    this.firstTxAt = null;
    this.lastCommandSeq = -1;
    this.lastTelemetrySeq = -1;
    this.nextSeq = 0;
    this.pending.clear();
    this.forces = null;
    this.faulted = false;
    this.tick();
  }

  // Wall-clock age cannot tell a silent board from a stalled host: a host stall delays this
  // process exactly as much as it delays the peer's datagrams. hostNow() returns the current time
  // after crediting back any stall this process itself observed, so the watchdog and the freshness
  // checks judge the link only. Callers run at least once per communication cycle, so an
  // unusually long gap between two calls is a host stall rather than an idle link.
  hostNow() {
    const now = performance.now();
    const gap = this.lastCheckAt === null ? 0 : now - this.lastCheckAt;
    this.lastCheckAt = now;
    const stall = gap - this.status.cycleMs * 2;
    if (stall > 0) {
      if (this.lastRxAt !== null) this.lastRxAt += stall;
      if (this.firstTxAt !== null) this.firstTxAt += stall;
      for (const entry of this.pending.values()) entry.sentAt += stall;
      this.status.hostStallMs = Math.max(this.status.hostStallMs, Math.round(stall));
    }
    return now;
  }

  tick() {
    if (!this.socket || !this.status.connected) return;
    const now = this.hostNow();
    const baseline = this.lastRxAt ?? this.firstTxAt;
    if (baseline !== null && now - baseline > this.status.watchdogMs) this.fault('UDP 看门狗超时：仿真已暂停，请恢复通信后手动启动');
    for (const [seq, entry] of this.pending) if (now - entry.sentAt > this.status.watchdogMs) this.pending.delete(seq);
    try {
      const packet = createWheelFeedback({ session: this.status.session, seq: this.nextSeq++, timestampMs: Date.now(),
        snapshot: this.getSnapshot(), commandUnit: this.status.commandUnit, running: this.getRunning() });
      this.pending.set(packet.seq, { timestampMs: packet.timestampMs, sentAt: now });
      this.firstTxAt ??= now;
      this.socket.send(Buffer.from(JSON.stringify(packet)), this.status.port, this.remoteAddress, error => {
        if (error) this.fault(`UDP 发送失败：${error.message}`);
        else this.status.tx += 1;
      });
    } catch (error) { this.fault(error.message); }
  }

  receive(message, remote) {
    if (!this.status.connected) return;
    try {
      if (remote.address !== this.remoteAddress || remote.port !== this.status.port) throw new Error('UDP 来源地址或端口不匹配');
      const packet = parseBrakeCommand(message, { session: this.status.session, unit: this.status.commandUnit, radius: this.getSnapshot().config.radius });
      const pending = this.pending.get(packet.telemetrySeq);
      const now = this.hostNow();
      if (packet.seq <= this.lastCommandSeq || packet.telemetrySeq <= this.lastTelemetrySeq || !pending
        || now - pending.sentAt > this.status.watchdogMs || packet.timestampMs !== pending.timestampMs) {
        this.status.stale += 1;
        throw new Error('UDP 报文重复、乱序、过期或回显时间戳不匹配');
      }
      this.lastCommandSeq = packet.seq;
      this.lastTelemetrySeq = packet.telemetrySeq;
      this.lastRxAt = now;
      this.forces = packet.forces;
      this.status.rx += 1;
      this.status.receiving = true;
      this.status.lastError = null;
      if (this.faulted || this.status.rx === 1) this.onEvent('info', '已收到有效板卡制动力报文；可以启动仿真');
      this.faulted = false;
      for (const seq of this.pending.keys()) if (seq <= packet.telemetrySeq) this.pending.delete(seq);
    } catch (error) {
      this.status.invalid += 1;
      this.status.lastError = error.message;
    }
  }

  isReady() {
    return this.status.connected && this.status.receiving && this.lastRxAt !== null
      && this.hostNow() - this.lastRxAt <= this.status.watchdogMs;
  }

  command() { return this.isReady() ? this.forces?.slice() : null; }

  snapshot() {
    return { ...this.status, receiving: this.isReady(), ageMs: this.lastRxAt === null ? null : Math.round(performance.now() - this.lastRxAt) };
  }
}
