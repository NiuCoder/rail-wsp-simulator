// FB37_02_PCUAPPFor2Tor: one signed 0.1 Nm setpoint per bogie.
// Track coordinates in the plant always increase along the chosen direction.
const DRIVE = 6.2941 * 0.975;

export function decodePcu(data, endian) {
  if (data.length !== 50) throw new Error('21001 载荷长度应为 50 字节');
  const i16 = endian === 'LE' ? 'readInt16LE' : 'readInt16BE';
  return {
    life: endian === 'LE' ? data.readUInt16LE() : data.readUInt16BE(),
    traction: !!(data[2] & 1), brake: !!(data[2] & 2),
    bogies: [0,1].map(i => ({
      direction: data[3+i] & 3, cut: !!(data[3+i] & 8),
      raw: data[i16](5+2*i), valid: !!(data[9+i] & 1),
    })),
  };
}

export function tractionTargets(pcu, cab, direction, radius) {
  const expected = cab === 2 ? -direction : direction;
  const code = expected > 0 ? 1 : 2;
  return pcu.bogies.flatMap(b => {
    const enabled = cab && direction && pcu.traction && !pcu.brake && b.valid && !b.cut && b.direction === code;
    const force = enabled ? Math.max(0,b.raw) * DRIVE / (20 * radius) : 0;
    return [force, force];
  });
}

export function pcuFeedback(data, index, pcu, snap, endian) {
  const b = pcu?.bogies[index];
  const write = endian === 'LE' ? 'writeInt16LE' : 'writeInt16BE';
  const force = snap.axles[index*2].tractionForceN + snap.axles[index*2+1].tractionForceN;
  const actual = Math.min(32767, Math.round(force * snap.config.radius * 10 / DRIVE));
  data[write](b?.raw ?? 0,5);
  data[7] = (data[7] & 0xe0) | (b?.valid ? 1 : 0) | (pcu?.traction ? 2 : 0)
    | (pcu?.brake ? 4 : 0) | ((b?.direction ?? 0) << 3);
  data[8] = (data[8] & ~2) | (b?.cut ? 2 : 0);
  data[write](actual,11);
  data[21] |= 2;
  data[44] = (data[44] & ~3) | (actual > 0 ? 1 : 0);
}

// Record only the braking interval. A WSP release can lower all targets to
// zero while the train brake bit remains asserted.
export class BrakeRuns {
  current = null;
  history = [];
  count = 0;
  begin(plant, output, invalid=false) {
    if (this.current || plant.speed < 0.001 || !output?.brakeCmd ||
        !output.effectiveForcesN.some(n => n > 0)) return;
    this.current = {
      id: ++this.count, start: plant.time, position: plant.distance,
      initialKmh: plant.speed*3.6, endKmh: plant.speed*3.6,
      duration: 0, distance: 0, maxSlip: 0, slides: 0, lockSeconds: 0,
      status: '记录中', invalid,
    };
    this.sliding = [false,false,false,false];
  }
  update(snap, output, dt) {
    const r = this.current;
    if (!r) return;
    r.duration = snap.time - r.start;
    r.distance = snap.distance - r.position;
    r.endKmh = snap.speedKmh;
    for (let i=0;i<4;i++) {
      const a = snap.axles[i];
      const slip = a.state === 'sliding' || a.state === 'locked';
      if (slip && !this.sliding[i]) r.slides++;
      this.sliding[i] = slip;
      r.maxSlip = Math.max(r.maxSlip,a.slip);
      if (a.state === 'locked') r.lockSeconds += dt;
    }
    if (snap.stopped) this.finish('停车');
    else if (!output.brakeCmd) this.finish('撤销制动');
  }
  finish(status) {
    if (!this.current) return;
    this.history.unshift({...this.current,status});
    if (this.history.length > 50) this.history.pop();
    this.current = null;
  }
}
