export const PROTOCOL_VERSION = 2;
export const AXLE_COUNT = 4;
export const MAX_FORCE_N = 100_000;
export const COMMAND_UNITS = ['N', 'N*m'];

function exactKeys(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function finite(value, min, max) {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

function sequence(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

export function parseBrakeCommand(datagram, { session, unit = 'N', radius = 0.42 } = {}) {
  if (datagram.length > 4096) throw new Error('UDP 报文超过 4096 字节');
  let value;
  try { value = JSON.parse(datagram.toString('utf8')); }
  catch { throw new Error('UDP 报文不是有效 JSON'); }
  const keys = ['version', 'type', 'session', 'seq', 'telemetrySeq', 'timestampMs', 'unit', 'values'];
  if (!exactKeys(value, keys)) throw new Error('制动力报文字段与示例协议不匹配');
  if (value.version !== PROTOCOL_VERSION || value.type !== 'brake_command') throw new Error('协议版本或报文类型不匹配');
  if (typeof value.session !== 'string' || value.session !== session) throw new Error('UDP 会话不匹配');
  if (!sequence(value.seq) || !sequence(value.telemetrySeq)) throw new Error('UDP 序号无效');
  if (!finite(value.timestampMs, 0, Number.MAX_SAFE_INTEGER)) throw new Error('回显时间戳无效');
  if (!COMMAND_UNITS.includes(unit) || value.unit !== unit) throw new Error('制动力单位与已配置单位不匹配');
  if (!Array.isArray(value.values) || value.values.length !== AXLE_COUNT) throw new Error('必须提供 4 轴制动力');
  if (!finite(radius, 0.05, 2)) throw new Error('轮径参数无效');
  const forces = value.values.map(raw => {
    if (!finite(raw, 0, MAX_FORCE_N)) throw new Error('制动力必须为范围内的有限非负数');
    const force = unit === 'N*m' ? raw / radius : raw;
    if (force > MAX_FORCE_N) throw new Error('换算后的轮缘等效制动力超过范围');
    return force;
  });
  return { ...value, forces };
}

export function createWheelFeedback({ session, seq, timestampMs, snapshot, commandUnit = 'N', running = false }) {
  const wheelSpeedMps = snapshot.axles.map(axle => axle.wheelSpeedKmh / 3.6);
  if (wheelSpeedMps.length !== AXLE_COUNT || wheelSpeedMps.some(speed => !finite(speed, -400, 400))) {
    throw new Error('仿真轴速度无效');
  }
  return {
    version: PROTOCOL_VERSION,
    type: 'wheel_feedback',
    session,
    seq,
    timestampMs,
    simTimeS: snapshot.time,
    running,
    wheelSpeedMps,
    handlePosition: snapshot.config.handlePosition,
    brakeDemandN: Math.max(-snapshot.config.handlePosition, 0) / 100 * snapshot.config.brakeForceN,
    commandUnit,
  };
}

export function parseWheelFeedback(datagram) {
  if (datagram.length > 4096) throw new Error('feedback too large');
  const value = JSON.parse(datagram.toString('utf8'));
  if (!exactKeys(value, ['version', 'type', 'session', 'seq', 'timestampMs', 'simTimeS', 'running', 'wheelSpeedMps', 'handlePosition', 'brakeDemandN', 'commandUnit'])
    || value.version !== PROTOCOL_VERSION || value.type !== 'wheel_feedback'
    || typeof value.session !== 'string' || value.session.length < 8
    || !sequence(value.seq) || !finite(value.timestampMs, 0, Number.MAX_SAFE_INTEGER)
    || !finite(value.simTimeS, 0, Number.MAX_SAFE_INTEGER)
    || typeof value.running !== 'boolean'
    || !finite(value.handlePosition, -100, 100)
    || !COMMAND_UNITS.includes(value.commandUnit)
    || !finite(value.brakeDemandN, 0, MAX_FORCE_N)
    || !Array.isArray(value.wheelSpeedMps) || value.wheelSpeedMps.length !== AXLE_COUNT
    || value.wheelSpeedMps.some(speed => !finite(speed, -400, 400))) throw new Error('invalid wheel feedback');
  return value;
}
