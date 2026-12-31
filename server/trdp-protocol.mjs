// Binary payload encoders/decoders for the real SCB (speed sensor board) and BMC
// (brake module controller) TRDP PD telegrams extracted from AT2.0_PROGRAM_V1.0_20251219_40kmh.
//
// Confirmed field semantics:
// - PUB_BMC1 (VCU -> BMC, ComId 21301, 51B): uiBMC_AxnBrkSetValtx is in 0.1 kN (100 N);
//   usAx1..4tx is remaining brake output percentage 0..100 (100 = full brake, 0 = full relief).
// - SUB_BMC1..4 (BMCn -> VCU, ComId 11301..11304, 98B): BMC1..4 map 1-to-1 to Axles 1..4;
//   uiBMCn_BrkForceActrx (offset 10) and uiBMCn_BrkForceFbkrx (offset 14) are in 0.01 kN (10 N).
// - SUB_SCB (SCB -> VCU, ComId 10810, 64B): VSS1..4 occupy 13-byte slots starting at 5, 18, 31, 44;
//   wheel diameter in 0.1 mm, rotational speed in 0.001 rev/s.

export const TRDP_PORT = 17224;
export const TRDP_MULTICAST_GROUP = '239.255.0.0';
export const TRDP_TTL = 64;
export const TRDP_CYCLE_MS = 30;
export const TRDP_TIMEOUT_MS = 90;
export const TRDP_HEADER_SIZE = 40;
export const TRDP_PROTOCOL_VERSION = 0x0100;
export const TRDP_MSG_TYPE_PD = 0x5064; // ASCII 'Pd' (cyclic Process Data push)
export const TRDP_MAX_DATASET_SIZE = 1432;
export const AXLE_COUNT = 4;

export const COM_IDS = Object.freeze({
  PUB_VCU: 20100,
  PUB_PCU: 21001,
  PUB_HMI: 20601,
  SUB_SCB: 10810,
  PUB_SCB: 20810,
  PUB_BMC1: 21301,
  SUB_BMC: Object.freeze([11301, 11302, 11303, 11304]),
});

// Per-ComID multicast table from 智能列车2.0项目一体化控制平台通信地址分配表-20250710.xlsx
export const TRDP_TX_GROUPS = Object.freeze({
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
});

export const TRDP_RX_GROUPS = Object.freeze({
  20810: '239.255.0.200',
  20100: '239.255.0.201',
  20601: '239.255.0.206',
  21001: '239.255.0.210',
  21301: '239.255.0.214',
});

export const SUB_SCB_SIZE = 64;
export const PUB_SCB_SIZE = 21;
export const PUB_BMC_MIN_SIZE = 34; // Official V0.2 (20250703) BCUAPP->BMC length
export const PUB_BMC_SIZE = 51;     // Extended WSP telemetry length
export const SUB_BMC_SIZE = 98;

export const SCB_HEADER_RX = 0x84;
export const SCB_HEADER_TX = 0x74;

export const BMC_SETVAL_UNIT_N = 100;   // 1 = 0.1 kN (confirmed)
export const BMC_FEEDBACK_UNIT_N = 10;  // 1 = 0.01 kN (from BMC1..4/master.iop)
export const SCB_RSPD_UNIT_RPS = 0.001; // 1 = 0.001 rev/s
export const SCB_WHEEL_DIA_RX_MM = 0.1; // 1 = 0.1 mm

const TWO_PI = 2 * Math.PI;
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const u16 = (value) => clamp(Math.round(Number(value) || 0), 0, 0xffff);
const u8 = (value) => clamp(Math.round(Number(value) || 0), 0, 0xff);
const i32 = (value) => clamp(Math.round(Number(value) || 0), -0x80000000, 0x7fffffff);

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(buffer, start = 0, end = buffer.length) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC32_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const SCB_CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = (i << 24) >>> 0;
    for (let k = 0; k < 8; k++) c = (c & 0x80000000) ? (((c << 1) ^ 0x04c11db7) >>> 0) : ((c << 1) >>> 0);
    table[i] = c >>> 0;
  }
  return table;
})();

// Verified against real VCU PUB_SCB (20810) captures:
// CRC-32/MPEG-2 polynomial 0x04C11DB7, init 0x00000000, non-reflected, xorout 0.
export function scbCrc32(buffer, start = 0, end = buffer.length) {
  let c = 0;
  for (let i = start; i < end; i++) c = (SCB_CRC32_TABLE[((c >>> 24) ^ buffer[i]) & 0xff] ^ ((c << 8) >>> 0)) >>> 0;
  return c >>> 0;
}

export function isMulticastIpv4(address) {
  if (typeof address !== 'string') return false;
  const parts = address.trim().split('.');
  if (parts.length !== 4) return false;
  const nums = parts.map(Number);
  if (nums.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  return nums[0] >= 224 && nums[0] <= 239;
}

// IEC 61375-2-3 40-byte TRDP PD header:
//   0..3   sequenceCounter (UINT32 BE)
//   4..5   protocolVersion (UINT16 BE, 0x0100)
//   6..7   msgType         (UINT16 BE, 0x5064 = 'Pd')
//   8..11  comId           (UINT32 BE)
//   12..15 etbTopoCnt      (UINT32 BE)
//   16..19 opTrnTopoCnt    (UINT32 BE)
//   20..23 datasetLength   (UINT32 BE)
//   24..27 reserved01      (UINT32 BE, 0)
//   28..31 replyComId      (UINT32 BE, 0)
//   32..35 replyIpAddress  (UINT32 BE, 0)
//   36..39 headerFcs       (UINT32 LE, IEEE 802.3 CRC-32 of bytes 0..35)
export function encodeTrdpPdFrame({
  comId,
  payload,
  sequenceCounter = 0,
  protocolVersion = TRDP_PROTOCOL_VERSION,
  msgType = TRDP_MSG_TYPE_PD,
  etbTopoCnt = 0,
  opTrnTopoCnt = 0,
  replyComId = 0,
  replyIpAddress = 0,
  padTo4Bytes = true,
} = {}) {
  if (!Number.isInteger(comId) || comId < 0 || comId > 0xffffffff) throw new RangeError(`无效 TRDP ComId：${comId}`);
  if (!Buffer.isBuffer(payload)) throw new TypeError('TRDP payload 必须为 Buffer');
  if (payload.length > TRDP_MAX_DATASET_SIZE) throw new RangeError(`TRDP dataset 超出 ${TRDP_MAX_DATASET_SIZE} 字节`);
  const paddedLen = padTo4Bytes ? ((payload.length + 3) & ~3) : payload.length;
  const frame = Buffer.alloc(TRDP_HEADER_SIZE + paddedLen);
  frame.writeUInt32BE(sequenceCounter >>> 0, 0);
  frame.writeUInt16BE(protocolVersion & 0xffff, 4);
  frame.writeUInt16BE(msgType & 0xffff, 6);
  frame.writeUInt32BE(comId >>> 0, 8);
  frame.writeUInt32BE(etbTopoCnt >>> 0, 12);
  frame.writeUInt32BE(opTrnTopoCnt >>> 0, 16);
  frame.writeUInt32BE(payload.length >>> 0, 20);
  frame.writeUInt32BE(0, 24);
  frame.writeUInt32BE(replyComId >>> 0, 28);
  frame.writeUInt32BE(replyIpAddress >>> 0, 32);
  // IEC 61375-2-3: headerFcs is always Little-Endian
  frame.writeUInt32LE(crc32(frame, 0, 36), 36);
  payload.copy(frame, TRDP_HEADER_SIZE);
  return frame;
}

export function decodeTrdpPdFrame(datagram, { verifyFcs = true, expectedMsgType = TRDP_MSG_TYPE_PD } = {}) {
  if (!Buffer.isBuffer(datagram) || datagram.length < TRDP_HEADER_SIZE) {
    throw new Error(`TRDP PD 报文长度不足 ${TRDP_HEADER_SIZE} 字节`);
  }
  const headerFcs = datagram.readUInt32LE(36);
  if (verifyFcs && headerFcs !== crc32(datagram, 0, 36)) {
    throw new Error('TRDP PD headerFcs 校验失败');
  }
  const msgType = datagram.readUInt16BE(6);
  if (expectedMsgType !== null && msgType !== expectedMsgType) {
    throw new Error(`TRDP msgType 不匹配：期望 0x${expectedMsgType.toString(16)}，实际 0x${msgType.toString(16)}`);
  }
  const datasetLength = datagram.readUInt32BE(20);
  if (datasetLength > TRDP_MAX_DATASET_SIZE) {
    throw new Error(`TRDP datasetLength 超出上限：${datasetLength}`);
  }
  const paddedLen = (datasetLength + 3) & ~3;
  if (datagram.length < TRDP_HEADER_SIZE + datasetLength || datagram.length > TRDP_HEADER_SIZE + paddedLen) {
    throw new Error(`TRDP PD 长度不匹配：声明 ${datasetLength}，总长 ${datagram.length}`);
  }
  return {
    sequenceCounter: datagram.readUInt32BE(0),
    protocolVersion: datagram.readUInt16BE(4),
    msgType,
    comId: datagram.readUInt32BE(8),
    etbTopoCnt: datagram.readUInt32BE(12),
    opTrnTopoCnt: datagram.readUInt32BE(16),
    datasetLength,
    reserved: datagram.readUInt32BE(24),
    replyComId: datagram.readUInt32BE(28),
    replyIpAddress: datagram.readUInt32BE(32),
    headerFcs,
    payload: datagram.subarray(TRDP_HEADER_SIZE, TRDP_HEADER_SIZE + datasetLength),
  };
}

function readU16(buf, off, endian) { return endian === 'LE' ? buf.readUInt16LE(off) : buf.readUInt16BE(off); }
function writeU16(buf, off, val, endian) { return endian === 'LE' ? buf.writeUInt16LE(u16(val), off) : buf.writeUInt16BE(u16(val), off); }
function readU32(buf, off, endian) { return endian === 'LE' ? buf.readUInt32LE(off) : buf.readUInt32BE(off); }
function writeU32(buf, off, val, endian) { return endian === 'LE' ? buf.writeUInt32LE(val >>> 0, off) : buf.writeUInt32BE(val >>> 0, off); }
function readI32(buf, off, endian) { return endian === 'LE' ? buf.readInt32LE(off) : buf.readInt32BE(off); }
function writeI32(buf, off, val, endian) { return endian === 'LE' ? buf.writeInt32LE(i32(val), off) : buf.writeInt32BE(i32(val), off); }

function checkEndian(endian) {
  if (endian !== 'BE' && endian !== 'LE') throw new RangeError(`不支持的字节序：${endian}`);
}

export function encodeSubScb({
  cardId = 0x11,
  lifeSignal = 0,
  staticState = false,
  overSpeed = false,
  axles = [],
  errFlag = 0,
  versionHigh = 1,
  versionLow = 0,
} = {}, { endian = 'BE' } = {}) {
  checkEndian(endian);
  if (axles.length !== AXLE_COUNT) throw new RangeError('SUB_SCB 必须提供 4 轴速传数据');
  const buf = Buffer.alloc(SUB_SCB_SIZE);
  buf[0] = SCB_HEADER_RX;
  buf[1] = u8(cardId);
  writeU16(buf, 2, lifeSignal, endian);
  let flags = 0;
  for (let i = 0; i < AXLE_COUNT; i++) {
    const a = axles[i] ?? {};
    if (a.valid !== false) flags |= (1 << i);
    const base = 5 + i * 13;
    const diaMm = Number.isFinite(a.wheelDiaMm) ? a.wheelDiaMm : 840;
    writeU16(buf, base, diaMm / SCB_WHEEL_DIA_RX_MM, endian);
    buf[base + 2] = u8(a.direction ?? 0);
    const rps = Number.isFinite(a.rps) ? a.rps : 0;
    writeU16(buf, base + 3, Math.abs(rps) / SCB_RSPD_UNIT_RPS, endian);
    writeU16(buf, base + 5, a.pulses ?? 0, endian);
    const elapsedUs = Math.max(0, Math.round(Number(a.elapsedUs) || 0));
    const hi = Math.floor(elapsedUs / 0x100000000);
    const lo = elapsedUs - hi * 0x100000000;
    writeU16(buf, base + 7, hi, endian);
    writeI32(buf, base + 9, lo & 0x7fffffff, endian);
  }
  if (staticState) flags |= (1 << 4);
  if (overSpeed) flags |= (1 << 5);
  buf[4] = flags;
  buf[57] = u8(errFlag);
  buf[58] = u8(versionHigh);
  buf[59] = u8(versionLow);
  writeU32(buf, 60, scbCrc32(buf, 0, 60), endian);
  return buf;
}

export function decodeSubScb(buffer, { endian = 'BE', verifyCrc = true } = {}) {
  checkEndian(endian);
  if (!Buffer.isBuffer(buffer) || buffer.length < SUB_SCB_SIZE) throw new Error(`SUB_SCB 长度不足 ${SUB_SCB_SIZE} 字节`);
  if (buffer[0] !== SCB_HEADER_RX) throw new Error(`SUB_SCB 帧头错误：0x${buffer[0].toString(16)}`);
  const crc = readU32(buffer, 60, endian);
  if (verifyCrc && crc !== scbCrc32(buffer, 0, 60)) throw new Error('SUB_SCB CRC 校验失败');
  const flags = buffer[4];
  const axles = [];
  for (let i = 0; i < AXLE_COUNT; i++) {
    const base = 5 + i * 13;
    const wheelDiaRaw = readU16(buffer, base, endian);
    const wheelDiaMm = wheelDiaRaw * SCB_WHEEL_DIA_RX_MM;
    const direction = buffer[base + 2];
    const rspdRaw = readU16(buffer, base + 3, endian);
    const rps = rspdRaw * SCB_RSPD_UNIT_RPS;
    const wheelSpeedMps = rps * Math.PI * (wheelDiaMm / 1000);
    const pulses = readU16(buffer, base + 5, endian);
    const timeH = readU16(buffer, base + 7, endian);
    const timeL = readI32(buffer, base + 9, endian);
    axles.push({
      id: i + 1,
      valid: Boolean(flags & (1 << i)),
      wheelDiaRaw,
      wheelDiaMm,
      direction,
      rspdRaw,
      rps,
      wheelSpeedMps,
      pulses,
      elapsedUs: timeH * 0x100000000 + Math.max(0, timeL),
    });
  }
  return {
    header: buffer[0],
    cardId: buffer[1],
    lifeSignal: readU16(buffer, 2, endian),
    staticState: Boolean(flags & (1 << 4)),
    overSpeed: Boolean(flags & (1 << 5)),
    axles,
    errFlag: buffer[57],
    versionHigh: buffer[58],
    versionLow: buffer[59],
    crc,
  };
}

export function encodePubScb({
  sduId = 0x11,
  cyc = 0,
  wheelDiaValid = [true, true, true, true],
  wheelDiaMm = [840, 840, 840, 840],
  refSpeedKmh = 0,
  signalValid = true,
  slipSlide = false,
} = {}, { endian = 'BE' } = {}) {
  checkEndian(endian);
  const buf = Buffer.alloc(PUB_SCB_SIZE);
  buf[0] = SCB_HEADER_TX;
  buf[1] = u8(sduId);
  writeU16(buf, 2, cyc, endian);
  let vld = 0;
  for (let i = 0; i < AXLE_COUNT; i++) {
    if (wheelDiaValid[i]) vld |= (1 << i);
    writeU16(buf, 5 + i * 2, wheelDiaMm[i] ?? 840, endian);
  }
  buf[4] = vld;
  writeU16(buf, 13, Math.max(0, refSpeedKmh) * 100, endian);
  buf[15] = signalValid ? 0x55 : 0xaa;
  buf[16] = slipSlide ? 0x55 : 0xaa;
  writeU32(buf, 17, scbCrc32(buf, 0, 17), endian);
  return buf;
}

export function decodePubScb(buffer, { endian = 'BE', verifyCrc = true } = {}) {
  checkEndian(endian);
  if (!Buffer.isBuffer(buffer) || buffer.length < PUB_SCB_SIZE) throw new Error(`PUB_SCB 长度不足 ${PUB_SCB_SIZE} 字节`);
  if (buffer[0] !== SCB_HEADER_TX) throw new Error(`PUB_SCB 帧头错误：0x${buffer[0].toString(16)}`);
  const crc = readU32(buffer, 17, endian);
  if (verifyCrc && crc !== scbCrc32(buffer, 0, 17)) throw new Error('PUB_SCB CRC 校验失败');
  const vld = buffer[4];
  return {
    header: buffer[0],
    sduId: buffer[1],
    cyc: readU16(buffer, 2, endian),
    wheelDiaValid: [0, 1, 2, 3].map(i => Boolean(vld & (1 << i))),
    wheelDiaMm: [0, 1, 2, 3].map(i => readU16(buffer, 5 + i * 2, endian)),
    refSpeedKmh: readU16(buffer, 13, endian) / 100,
    signalValid: buffer[15] === 0x55,
    slipSlide: buffer[16] === 0x55,
    crc,
  };
}

export function encodePubBmc({
  lifeSignal = 0,
  refSpeedValid = true,
  brakeCmd = false,
  setValValid = [true, true, true, true],
  refSpeedKmh = 0,
  setValN = [0, 0, 0, 0],
  slipFlag = [false, false, false, false],
  slipRecover = [false, false, false, false],
  heavySlip = [false, false, false, false],
  speedValid = [true, true, true, true],
  usAx = [100, 100, 100, 100],
  allAxleSlip = false,
  forceAx2Release = false,
  reliefCut = [],
  wspActive = false,
  slipRatePct = [0, 0, 0, 0],
  instDecel = [0, 0, 0, 0],
  smoothDecel = [0, 0, 0, 0],
  decInstSlip = [false, false, false, false],
  decSmSlip = [false, false, false, false],
} = {}, { endian = 'BE', slipDivisor = 100 } = {}) {
  checkEndian(endian);
  const buf = Buffer.alloc(PUB_BMC_SIZE);
  writeU16(buf, 0, lifeSignal, endian);
  let b2 = 0;
  if (refSpeedValid) b2 |= (1 << 0);
  if (brakeCmd) b2 |= (1 << 2);
  for (let i = 0; i < AXLE_COUNT; i++) if (setValValid[i]) b2 |= (1 << (3 + i));
  buf[2] = b2;
  writeU16(buf, 3, Math.max(0, refSpeedKmh) * 100, endian);
  for (let i = 0; i < AXLE_COUNT; i++) {
    // Confirmed: uiBMC_AxnBrkSetValtx unit = 0.1 kN = 100 N
    writeU16(buf, 5 + i * 2, Math.max(0, setValN[i] ?? 0) / BMC_SETVAL_UNIT_N, endian);
  }
  let b15 = 0;
  let b16 = 0;
  let b50 = 0;
  for (let i = 0; i < AXLE_COUNT; i++) {
    if (slipFlag[i]) b15 |= (1 << i);
    if (slipRecover[i]) b15 |= (1 << (4 + i));
    if (heavySlip[i]) b16 |= (1 << i);
    if (speedValid[i]) b16 |= (1 << (4 + i));
    writeU16(buf, 17 + i * 2, clamp(Math.round(usAx[i] ?? 100), 0, 100), endian);
    writeU16(buf, 26 + i * 2, Math.max(0, slipRatePct[i] ?? 0) * slipDivisor, endian);
    writeU16(buf, 34 + i * 2, Math.abs(instDecel[i] ?? 0), endian);
    writeU16(buf, 42 + i * 2, Math.abs(smoothDecel[i] ?? 0), endian);
    if (decInstSlip[i]) b50 |= (1 << i);
    if (decSmSlip[i]) b50 |= (1 << (4 + i));
  }
  buf[15] = b15;
  buf[16] = b16;
  buf[25] = (allAxleSlip ? 1 : 0) | (forceAx2Release ? 2 : 0) | (wspActive ? 64 : 0);
  for (let i = 0; i < 4; i++) if (reliefCut[i]) buf[25] |= 1 << (2 + i);
  buf[50] = b50;
  return buf;
}

export function decodeVcuStatus(buffer, { endian = 'BE' } = {}) {
  checkEndian(endian);
  if (buffer.length !== 70) throw new Error('20100 载荷长度应为 70 字节');
  return {
    life: readU16(buffer, 0, endian),
    keys: buffer[2] & 3,
    cabs: (buffer[2] >> 2) & 3,
    levelValid: Boolean(buffer[2] & 16),
    level: readU16(buffer, 12, endian),
    direction: buffer[51] & 3,
    traction: Boolean(buffer[51] & 4),
    coast: Boolean(buffer[51] & 8),
    brake: Boolean(buffer[51] & 16),
    emergency: Boolean(buffer[51] & 32),
  };
}

export function decodePubBmc(buffer, { endian = 'BE', forceMode = 'ratio', unitN = BMC_SETVAL_UNIT_N, slipDivisor = 100 } = {}) {
  checkEndian(endian);
  if (!Buffer.isBuffer(buffer) || buffer.length < PUB_BMC_MIN_SIZE) throw new Error(`PUB_BMC1 长度不足 ${PUB_BMC_MIN_SIZE} 字节`);
  // Real VCU 34-byte frames pack: 15 (slip/recover), 16 (heavy/valid), 17 (decInst/decSm bitmask),
  // 26..33 (slipRatePct1..4), with no usAx ratio words; 51-byte frames carry usAx@17..24 and decel@34..50.
  const extended = buffer.length >= PUB_BMC_SIZE;
  const b2 = buffer[2];
  const b15 = buffer[15];
  const b16 = buffer[16];
  const b25 = buffer[25];
  const bDecSlip = extended ? buffer[50] : buffer[17];
  const brakeCmd = Boolean(b2 & (1 << 2));
  const setValValid = [0, 1, 2, 3].map(i => Boolean(b2 & (1 << (3 + i))));
  const setValRaw = [0, 1, 2, 3].map(i => readU16(buffer, 5 + i * 2, endian));
  const setValN = setValRaw.map(raw => raw * unitN);
  const usAx = extended
    ? [0, 1, 2, 3].map(i => {
      const ratio = readU16(buffer, 17 + i * 2, endian);
      if (forceMode === 'ratio' && ratio > 100) throw new Error(`PUB_BMC1 轴 ${i + 1} 输出比例 usAx=${ratio} 超出 0–100`);
      return ratio;
    })
    : [100, 100, 100, 100];
  const effectiveForcesN = setValN.map((n, i) => brakeCmd && setValValid[i] ? n * (extended && forceMode === 'ratio' ? usAx[i] / 100 : 1) : 0);
  return {
    lifeSignal: readU16(buffer, 0, endian),
    refSpeedValid: Boolean(b2 & (1 << 0)),
    brakeCmd,
    setValValid,
    refSpeedKmh: readU16(buffer, 3, endian) / 100,
    setValRaw,
    setValN,
    extended,
    slipFlag: [0, 1, 2, 3].map(i => Boolean(b15 & (1 << i))),
    slipRecover: [0, 1, 2, 3].map(i => Boolean(b15 & (1 << (4 + i)))),
    heavySlip: [0, 1, 2, 3].map(i => Boolean(b16 & (1 << i))),
    speedValid: [0, 1, 2, 3].map(i => Boolean(b16 & (1 << (4 + i)))),
    usAx,
    allAxleSlip: Boolean(b25 & 1),
    forceAx2Release: Boolean(b25 & 2),
    reliefCut: [0, 1, 2, 3].map(i => Boolean(b25 & (4 << i))),
    wspActive: Boolean(b25 & 64),
    slipRatePct: [0, 1, 2, 3].map(i => readU16(buffer, 26 + i * 2, endian) / slipDivisor),
    instDecel: extended ? [0, 1, 2, 3].map(i => readU16(buffer, 34 + i * 2, endian)) : [0, 0, 0, 0],
    smoothDecel: extended ? [0, 1, 2, 3].map(i => readU16(buffer, 42 + i * 2, endian)) : [0, 0, 0, 0],
    decInstSlip: [0, 1, 2, 3].map(i => Boolean(bDecSlip & (1 << i))),
    decSmSlip: [0, 1, 2, 3].map(i => Boolean(bDecSlip & (1 << (4 + i)))),
    effectiveForcesN,
  };
}

export function encodeSubBmc({
  selfTestOK = false,
  lifeSignal = 0,
  versionHigh = 1,
  versionLow = 0,
  brakeActValid = true,
  brakeCmdFbk = false,
  zeroSpdFbk = false,
  operatFailure = false,
  brakeApplied = false,
  parkBrkReleased = true,
  sliding = false,
  brakeIsolated = false,
  brakeNotReleased = false,
  antiSlipActive = false,
  antiSlipOff = false,
  actualForceN = 0,
  setpointFbkN = 0,
} = {}, { endian = 'BE' } = {}) {
  checkEndian(endian);
  const buf = Buffer.alloc(SUB_BMC_SIZE);
  writeU16(buf, 0, lifeSignal, endian);
  buf[2] = u8(versionHigh);
  buf[3] = u8(versionLow);
  let b6 = 0;
  if (brakeActValid) b6 |= (1 << 0);
  if (brakeCmdFbk) b6 |= (1 << 1);
  if (zeroSpdFbk) b6 |= (1 << 7);
  buf[6] = b6;
  let b7 = 0;
  if (operatFailure) b7 |= (1 << 0);
  if (brakeApplied) b7 |= (1 << 3);
  buf[7] = b7;
  let b8 = 0;
  if (parkBrkReleased) b8 |= (1 << 0);
  if (sliding) b8 |= (1 << 1);
  if (brakeIsolated) b8 |= (1 << 2);
  if (brakeNotReleased) b8 |= (1 << 3);
  if (antiSlipActive) b8 |= (1 << 5);
  if (antiSlipOff) b8 |= (1 << 6);
  buf[8] = b8;
  buf[9] = selfTestOK ? 1 : 0;
  // BMC1..4/master.iop: 1 = 0.01 kN = 10 N
  writeU16(buf, 10, Math.max(0, actualForceN) / BMC_FEEDBACK_UNIT_N, endian);
  writeU16(buf, 14, Math.max(0, setpointFbkN) / BMC_FEEDBACK_UNIT_N, endian);
  return buf;
}

export function decodeSubBmc(buffer, { endian = 'BE' } = {}) {
  checkEndian(endian);
  if (!Buffer.isBuffer(buffer) || buffer.length < SUB_BMC_SIZE) throw new Error(`SUB_BMC 长度不足 ${SUB_BMC_SIZE} 字节`);
  const b6 = buffer[6];
  const b7 = buffer[7];
  const b8 = buffer[8];
  const actualForceRaw = readU16(buffer, 10, endian);
  const setpointFbkRaw = readU16(buffer, 14, endian);
  return {
    lifeSignal: readU16(buffer, 0, endian),
    versionHigh: buffer[2],
    versionLow: buffer[3],
    brakeActValid: Boolean(b6 & (1 << 0)),
    selfTestOK: Boolean(buffer[9] & 1),
    brakeCmdFbk: Boolean(b6 & (1 << 1)),
    zeroSpdFbk: Boolean(b6 & (1 << 7)),
    operatFailure: Boolean(b7 & (1 << 0)),
    brakeApplied: Boolean(b7 & (1 << 3)),
    sliding: Boolean(b8 & (1 << 1)),
    brakeIsolated: Boolean(b8 & (1 << 2)),
    brakeNotReleased: Boolean(b8 & (1 << 3)),
    antiSlipActive: Boolean(b8 & (1 << 5)),
    antiSlipOff: Boolean(b8 & (1 << 6)),
    actualForceRaw,
    actualForceN: actualForceRaw * BMC_FEEDBACK_UNIT_N,
    setpointFbkRaw,
    setpointFbkN: setpointFbkRaw * BMC_FEEDBACK_UNIT_N,
  };
}

export function createSubScbFromSnapshot(snapshot, {
  lifeSignal = 0,
  cardId = 0x11,
  cycleMs = TRDP_CYCLE_MS,
  pulsesPerRev = 80,
  direction = 1,
  directionPolarity = 1,
  validMask = [true, true, true, true],
  endian = 'BE',
} = {}) {
  const wheelDiaMm = snapshot.config.radius * 2 * 1000;
  const elapsedUs = Math.round(cycleMs * 1000);
  const axles = snapshot.axles.map((axle, i) => {
    const rps = Math.max(0, axle.omega / TWO_PI);
    const sign = direction * directionPolarity;
    const code = !sign || u16(rps / SCB_RSPD_UNIT_RPS) === 0 ? 0 : sign > 0 ? 1 : 2;
    const pulses = Math.round(rps * (cycleMs / 1000) * pulsesPerRev);
    return { valid: validMask[i] !== false, wheelDiaMm, direction: code, rps, pulses, elapsedUs };
  });
  return encodeSubScb({
    cardId,
    lifeSignal,
    staticState: snapshot.stopped,
    overSpeed: snapshot.speedKmh > 160,
    axles,
  }, { endian });
}

export function createSubBmcFromSnapshot(snapshot, axleIndex, {
  feedback = {},
  selfTestOK = false,
  slipFeedback = 'legacy',
  lifeSignal = 0,
  brakeCmdFbk = false,
  antiSlipActive = false,
  antiSlipOff = false,
  brakeIsolated = false,
  brakeNotReleased = false,
  endian = 'BE',
} = {}) {
  if (!Number.isInteger(axleIndex) || axleIndex < 0 || axleIndex >= AXLE_COUNT) {
    throw new RangeError('BMC 轴索引必须为 0–3');
  }
  const axle = snapshot.axles[axleIndex];
  return encodeSubBmc({
    lifeSignal,
    brakeActValid: feedback.brakeActValid ?? true,
    brakeCmdFbk,
    zeroSpdFbk: snapshot.stopped,
    brakeApplied: axle.brakeForceN > 50,
    selfTestOK,
    sliding: slipFeedback === 'legacy' ? axle.state === 'sliding' || axle.state === 'locked'
      : slipFeedback === 'locked' && axle.state === 'locked',
    antiSlipActive, antiSlipOff, brakeIsolated, brakeNotReleased,
    actualForceN: feedback.actualForceN ?? axle.brakeForceN,
    // BrkForceFbk follows execution at each BMC sample, including partial release.
    setpointFbkN: feedback.setpointFbkN ?? axle.brakeForceN,
  }, { endian });
}
