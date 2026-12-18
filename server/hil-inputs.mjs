// V2 Train1 master.iop offsets. Optional mechanical-brake bench inputs only.
export const INPUT_IDS = [10800, 10901, 10902, 11001, 11002];

export function prepareInputs(config, address) {
  if (!config.cab && !config.freeDrive) return null;
  if (!(config.freeDrive ? config.cab === 0 : [1, 2].includes(config.cab)) || config.framing !== 'trdp-pd') throw new Error('外围输入须选择有效司机室及 TRDP PD');
  const base = config.inputFrames;
  if (!base && address !== '127.0.0.1') throw new Error('外部台架需要五路经确认的机械制动基准帧');
  return INPUT_IDS.map(id => {
    if (!base) return Buffer.alloc(100);
    if (typeof base[id] !== 'string' || !/^[a-f0-9]{200}$/i.test(base[id])) throw new Error(id + ' 须为 100 字节十六进制载荷');
    const frame = Buffer.from(base[id], 'hex');
    if (id >= 11001 && ((frame[45] & 128) || frame.readUInt32BE(9))) throw new Error('机械工况要求 PCU 电制动不可用且转矩能力和实际值为零');
    return frame;
  });
}

export function encodeInputs(frames, cab, handle, life, endian, stopped = false, direction = null, presetDirection = 1) {
  const u16 = endian === 'LE' ? 'writeUInt16LE' : 'writeUInt16BE';
  // FB24_01 divides by 100, then maps 10…90 to 0…100.
  const effectiveHandle = direction === null ? Math.min(0, handle) : handle;
  const pwm = Math.round(10 + Math.abs(effectiveHandle) * 0.8) * 100;
  return frames.map((base, i) => {
    const data = Buffer.from(base);
    data[u16](life, i === 0 ? 66 : 0);
    if (!i) {
      data[u16](cab === 1 ? pwm : 1000, 8);
      data[u16](cab === 2 ? pwm : 1000, 14);
    } else if (i <= 2) {
      const active = cab === i;
      data[4] = (data[4] & ~1) | Number(active);
      if (direction === null && presetDirection) {
        const selector = !active ? 0 : presetDirection === 1 ? 2 : 4;
        data[4] = (data[4] & ~14) | selector;
      } else if (direction !== null) {
        const selector = !active || !direction ? 8 : direction === 1 ? 2 : 4;
        data[4] = (data[4] & ~14) | selector;
      }
      // VI09 traction, VI10 coast, VI11 brake (active low). DI01 healthy high.
      data[5] = (data[5] & ~0x1c) | (!active ? 0x10 : effectiveHandle < 0 ? 0 : effectiveHandle > 0 ? 0x14 : 0x18);
      data[6] |= 1;
      // FB08 uses X3_VO01 in parallel with the speed test. Never latch a parked baseline.
      data[28] = (data[28] & ~1) | Number(stopped);
    }
    return [INPUT_IDS[i], data];
  });
}
