/**
 * Four-axle, forward-only longitudinal rail-vehicle model (SI internally).
 * M includes the wheelsets' translational mass; J is integrated separately.
 * Contact is a signed creep force, never the requested actuator brake force.
 */
export const ADHESION_TABLE = Object.freeze([
  [0, 0], [0.02, 0.22], [0.03, 0.24], [0.05, 0.22],
  [0.1, 0.18], [0.2, 0.14], [0.5, 0.1], [1, 0.08],
].map(Object.freeze));

export const SCENARIOS = Object.freeze([
  { id: 'dry', name: '正常干轨', description: '四轴保持基准黏着条件。' },
  { id: 'single', name: '单轴低黏着 · 1 轴', description: '默认在 2–10 s 将第 1 轴置于低黏着条件。' },
  { id: 'single2', name: '单轴低黏着 · 2 轴', description: '默认在 2–10 s 将第 2 轴置于低黏着条件。' },
  { id: 'single3', name: '单轴低黏着 · 3 轴', description: '默认在 2–10 s 将第 3 轴置于低黏着条件。' },
  { id: 'single4', name: '单轴低黏着 · 4 轴', description: '默认在 2–10 s 将第 4 轴置于低黏着条件。' },
  { id: 'multi', name: '多轴低黏着', description: '默认在 2–10 s 将第 1、3 轴置于低黏着条件。' },
  { id: 'all', name: '全轴低黏着', description: '四轴同时降低黏着，考验仅依赖轮速的参考速度估计。' },
  { id: 'patch', name: '局部污染轨段', description: '各轴按实际纵向位置依次经过低黏着轨段。' },
  { id: 'custom', name: '自定义轨面', description: '只使用手绘污染区与逐轴 μ，不叠加时间型低黏着。' },
]);

export const DEFAULT_CONFIG = Object.freeze({
  mass: 35280,
  radius: 0.42,
  inertia: 100,
  initialSpeedKmh: 80,
  brakeForceN: 20000,
  tractionForceN: 12000,
  handlePosition: 0,
  scenario: 'single',
  dryMu: 0.24,
  lowMu: 0.06,
  gradePermille: 0,
  actuatorTau: 0.2,
  releaseTau: 0.08,
  lowAdhesionStart: 2,
  lowAdhesionEnd: 10,
  patchStart: 60,
  patchEnd: 130,
  // Painted low-adhesion zones: [{ start, end, mu }] in metres of track position.
  zones: [],
  // Per-axle adhesion ceiling; null means "no limit".
  axleMu: [null, null, null, null],
});

const G = 9.80665;
export const AXLE_OFFSETS_M = [0, 2.5, 15, 17.5];
// Regularization changes the creep law below 0.5 m/s, not the wheel velocity.
const CREEP_SPEED_FLOOR = 0.5;
const RANGES = {
  mass: [1000, 200000], radius: [0.1, 1], inertia: [1, 2000],
  initialSpeedKmh: [0, 200], brakeForceN: [0, 100000], tractionForceN: [0, 100000],
  handlePosition: [-100, 100],
  dryMu: [0, 1], lowMu: [0, 1], gradePermille: [-100, 100],
  actuatorTau: [0.001, 5], releaseTau: [0.001, 5],
  lowAdhesionStart: [0, 3600], lowAdhesionEnd: [0, 3600],
  patchStart: [0, 100000], patchEnd: [0, 100000],
};
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

export function zoneMu(zone, position) {
  if (zone.endMu == null) return zone.mu;
  return zone.mu + (zone.endMu - zone.mu) * ((position - zone.start) / (zone.end - zone.start));
}

function validateZones(zones) {
  if (!Array.isArray(zones) || zones.length > 32) throw new RangeError('污染区必须是不超过 32 项的数组');
  for (const zone of zones) {
    if (!zone || typeof zone !== 'object' || Array.isArray(zone)) throw new RangeError('污染区必须是对象');
    if (!Number.isFinite(zone.start) || !Number.isFinite(zone.end) || zone.end <= zone.start) {
      throw new RangeError('污染区终点必须大于起点');
    }
    if (zone.endMu !== undefined && (!Number.isFinite(zone.endMu) || zone.endMu < 0 || zone.endMu > 1)) {
      throw new RangeError('终点 μ 必须在 0–1 之间');
    }
    if (!Number.isFinite(zone.mu) || zone.mu < 0 || zone.mu > 1) throw new RangeError('污染区 μ 必须在 0–1 之间');
  }
}

function validateAxleMu(axleMu) {
  if (!Array.isArray(axleMu) || axleMu.length !== 4) throw new RangeError('逐轴 μ 必须是 4 项数组');
  for (const mu of axleMu) {
    if (mu !== null && (!Number.isFinite(mu) || mu < 0 || mu > 1)) throw new RangeError('逐轴 μ 必须是 null 或 0–1 的数值');
  }
}

function validate(config) {
  for (const key of Object.keys(config)) {
    if (!(key in DEFAULT_CONFIG)) throw new RangeError(`未知仿真参数：${key}`);
  }
  for (const [key, [min, max]] of Object.entries(RANGES)) {
    if (!Number.isFinite(config[key]) || config[key] < min || config[key] > max) {
      throw new RangeError(`${key} 必须在 ${min}–${max} 范围内`);
    }
  }
  if (!SCENARIOS.some(({ id }) => id === config.scenario)) throw new RangeError('未知场景');
  if (config.lowAdhesionEnd <= config.lowAdhesionStart) throw new RangeError('低黏着结束时间必须晚于开始时间');
  if (config.patchEnd <= config.patchStart) throw new RangeError('污染轨段终点必须大于起点');
  validateZones(config.zones);
  validateAxleMu(config.axleMu);
  return config;
}

function adhesion(slip) {
  const magnitude = Math.abs(slip);
  for (let i = 1; i < ADHESION_TABLE.length; i++) {
    const [x1, y1] = ADHESION_TABLE[i];
    if (magnitude <= x1) {
      const [x0, y0] = ADHESION_TABLE[i - 1];
      const slope = (y1 - y0) / (x1 - x0);
      return { value: Math.sign(slip) * (y0 + slope * (magnitude - x0)), slope };
    }
  }
  return { value: Math.sign(slip) * 0.08, slope: 0 };
}

function lag(oldForce, target, tau, dt) {
  const fraction = -Math.expm1(-dt / tau);
  return {
    value: oldForce + (target - oldForce) * fraction,
    // Exact mean of the first-order response over this integration interval.
    mean: target + (oldForce - target) * tau * fraction / dt,
  };
}

/** Davis-like resistance: M*g*(A+B*v+C*v²), v in m/s, result in N.
 * A=0.0015; B=0.00002 s/m; C=0.000001 s²/m². Requires vehicle calibration.
 */
function resistance(mass, speed) {
  return mass * G * (0.0015 + 0.00002 * speed + 0.000001 * speed * speed);
}

/**
 * Solves one implicit wheel/contact equation at the trial vehicle velocity.
 * The signed, piecewise-linear creep law can be inverted segment by segment.
 * The step bound below makes this inverse single-valued on descending branches.
 */
function solveWheel(speed, oldOmega, traction, brake, normalScale, config, dt) {
  const { radius, inertia } = config;
  const denominator = Math.max(speed, CREEP_SPEED_FLOOR);
  const coefficient = dt * radius * radius / (inertia * denominator);
  const freeOmega = oldOmega + dt * radius * (traction - brake) / inertia;
  const freeSlip = (speed - radius * freeOmega) / denominator;
  const rhs = Math.abs(freeSlip);
  let slipMagnitude = 0;
  let curveSlope = 0;
  let found = false;
  for (let i = 1; i < ADHESION_TABLE.length; i++) {
    const [x1, y1] = ADHESION_TABLE[i];
    if (rhs <= x1 + coefficient * normalScale * y1) {
      const [x0, y0] = ADHESION_TABLE[i - 1];
      curveSlope = (y1 - y0) / (x1 - x0);
      slipMagnitude = (rhs - coefficient * normalScale * (y0 - curveSlope * x0))
        / (1 + coefficient * normalScale * curveSlope);
      found = true;
      break;
    }
  }
  if (!found) slipMagnitude = rhs - coefficient * normalScale * 0.08;
  let slip = Math.sign(freeSlip) * slipMagnitude;
  let contact = -normalScale * adhesion(slip).value;
  let omega = freeOmega - dt * radius * contact / inertia;
  let contactDerivative = -normalScale * curveSlope * (1 - (speed > CREEP_SPEED_FLOOR ? slip : 0))
    / (denominator * (1 + coefficient * normalScale * curveSlope));
  if (omega < 0) {
    // A passive brake supplies only the torque needed to stop/hold a wheel.
    // Recompute contact for the stopped wheel; never apply reverse rotation.
    omega = 0;
    slip = speed / denominator;
    const curve = adhesion(slip);
    contact = -normalScale * curve.value;
    contactDerivative = -normalScale * curve.slope * (speed > CREEP_SPEED_FLOOR ? 0 : 1) / denominator;
  }
  return { omega, contact, contactDerivative };
}

export class Simulation {
  constructor(config = {}) { this.reset(config); }

  /** Reset always merges the supplied config with DEFAULT_CONFIG, not old state. */
  reset(config = {}) {
    this.config = validate({ ...DEFAULT_CONFIG, ...config });
    this.time = 0;
    this.distance = 0;
    this.speed = this.config.initialSpeedKmh / 3.6;
    this.acceleration = 0;
    this.resistanceForceN = this.speed > 0 ? resistance(this.config.mass, this.speed) : 0;
    this.brakeStartDistance = null;
    this.axles = Array.from({ length: 4 }, (_, i) => ({
      id: i + 1, omega: this.speed / this.config.radius,
      brakeForceN: 0, brakeTargetN: 0, tractionForceN: 0,
      contactForceN: 0, wheelAcceleration: 0,
    }));
    return this.snapshot();
  }

  /** Merge live controls without resetting state. Use reset for physical parameters. */
  configure(partial) {
    const next = validate({ ...this.config, ...partial });
    if (this.time > 0 && ['mass', 'radius', 'inertia', 'initialSpeedKmh'].some(key => next[key] !== this.config[key])) {
      throw new RangeError('质量、轮径、惯量和初始速度改变后须重新初始化仿真');
    }
    this.config = next;
    return { ...this.config };
  }

  peakMu(index) {
    const c = this.config;
    const position = this.distance - AXLE_OFFSETS_M[index];
    let mu = c.dryMu;
    const inTime = this.time + 1e-9 >= c.lowAdhesionStart && this.time < c.lowAdhesionEnd - 1e-9;
    if (c.scenario === 'single' && inTime && index === 0) mu = c.lowMu;
    else if (c.scenario === 'single2' && inTime && index === 1) mu = c.lowMu;
    else if (c.scenario === 'single3' && inTime && index === 2) mu = c.lowMu;
    else if (c.scenario === 'single4' && inTime && index === 3) mu = c.lowMu;
    else if (c.scenario === 'multi' && inTime && (index === 0 || index === 2)) mu = c.lowMu;
    else if (c.scenario === 'all' && inTime) mu = c.lowMu;
    else if (c.scenario === 'patch' && position >= c.patchStart && position < c.patchEnd) mu = c.lowMu;
    // Painted zones and per-axle ceilings apply on top of whichever preset is selected.
    for (const zone of c.zones) if (position >= zone.start && position < zone.end) mu = Math.min(mu, zoneMu(zone, position));
    const ceiling = c.axleMu[index];
    if (ceiling !== null) mu = Math.min(mu, ceiling);
    return mu;
  }

  step(dt, externalBrakeForceN = null, externalTractionN = null) {
    if (externalTractionN !== null && (!Array.isArray(externalTractionN) || externalTractionN.length !== 4 ||
        Array.from(externalTractionN).some(n => !Number.isFinite(n) || n < 0 || n > 100000))) {
      throw new RangeError('外部牵引力须为四个 0–100000 N 的有限数值');
    }
    if (!Number.isFinite(dt) || dt < 0 || dt > 1) throw new RangeError('单次推进时长必须在 0–1 s 之间');
    if (externalBrakeForceN !== null
      && (!Array.isArray(externalBrakeForceN) || externalBrakeForceN.length !== 4
        || Array.from(externalBrakeForceN).some(value => !Number.isFinite(value) || value < 0 || value > 100000))) {
      throw new RangeError('外部制动力须为四个 0–100000 N 的有限数值');
    }
    if (dt === 0) return this.snapshot();
    const c = this.config;
    const normal = c.mass * G * Math.cos(Math.atan(c.gradePermille / 1000)) / 4;
    const maxScale = normal * Math.max(c.dryMu, c.lowMu) / 0.24;
    // Most-negative table slope is -1. This also handles extreme valid parameters.
    const maxStep = Math.min(0.001, maxScale > 0
      ? 0.45 * CREEP_SPEED_FLOOR * c.inertia / (c.radius * c.radius * maxScale) : 0.001);
    const count = Math.ceil(dt / maxStep);
    const h = dt / count;
    for (let i = 0; i < count; i++) this._substep(h, externalBrakeForceN, normal, externalTractionN);
    return this.snapshot();
  }

  _substep(dt, externalBrakeForceN, normal, externalTractionN) {
    const c = this.config;
    const oldSpeed = this.speed;
    const working = this.axles.map((axle, index) => {
      // The controller supplies each axle's braking target. Returning the
      // driver's handle to coast does not override a pending controller output.
      const target = externalBrakeForceN?.[index] ?? 0;
      axle.brakeTargetN = target;
      if (target > 0 && this.brakeStartDistance === null) this.brakeStartDistance = this.distance;
      const brake = lag(axle.brakeForceN, target, target < axle.brakeForceN ? c.releaseTau : c.actuatorTau, dt);
      const tractionTarget = externalTractionN?.[index] ?? (Math.max(c.handlePosition, 0) / 100 * c.tractionForceN);
      const traction = lag(axle.tractionForceN, tractionTarget, c.actuatorTau, dt);
      const entry = { oldOmega: axle.omega, brake: brake.mean, traction: traction.mean, normalScale: normal * this.peakMu(index) / 0.24 };
      axle.brakeForceN = brake.value;
      axle.tractionForceN = traction.value;
      return entry;
    });
    const grade = c.mass * G * Math.sin(Math.atan(c.gradePermille / 1000));
    // Resolve stiction only in the final 5 mm/s, with enough available force
    // to stop within this substep. This avoids regularized-creep drift at rest.
    // It is a standstill approximation, not a parking-brake/rollback model.
    if (oldSpeed < 0.005 && working.every(w => w.oldOmega * c.radius < 0.005)) {
      const ranges = working.map(w => ({
        low: Math.max(-w.normalScale * 0.24, w.traction - w.brake),
        high: Math.min(w.normalScale * 0.24, w.traction + w.brake),
      }));
      const low = ranges.reduce((sum, range) => sum + range.low, 0);
      const high = ranges.reduce((sum, range) => sum + range.high, 0);
      const resistanceLimit = resistance(c.mass, 0);
      if (ranges.every(range => range.low <= range.high)
        && low <= grade + resistanceLimit && high >= grade - resistanceLimit
        && oldSpeed <= dt * Math.max(0, (grade + resistanceLimit - low) / c.mass) + 1e-12) {
        const totalContact = clamp(grade, low, high);
        const fraction = high > low ? (totalContact - low) / (high - low) : 0;
        const contacts = ranges.map(range => range.low + fraction * (range.high - range.low));
        if (working.every((w, i) => w.oldOmega <= dt * c.radius * (w.brake - w.traction + contacts[i]) / c.inertia + 1e-12)) {
          this.speed = 0;
          this.distance += oldSpeed * dt / 2;
          this.acceleration = -oldSpeed / dt;
          this.resistanceForceN = totalContact - grade;
          this.axles.forEach((axle, i) => {
            axle.wheelAcceleration = -axle.omega * c.radius / dt;
            axle.omega = 0;
            axle.contactForceN = contacts[i];
          });
          this.time += dt;
          return;
        }
      }
    }
    const evaluate = speed => {
      const wheels = working.map(w => solveWheel(speed, w.oldOmega, w.traction, w.brake, w.normalScale, c, dt));
      const contact = wheels.reduce((sum, wheel) => sum + wheel.contact, 0);
      return {
        residual: speed - oldSpeed - dt * (contact - resistance(c.mass, speed) - grade) / c.mass,
        derivative: 1 - dt * (wheels.reduce((sum, wheel) => sum + wheel.contactDerivative, 0)
          - c.mass * G * (0.00002 + 0.000002 * speed)) / c.mass,
        wheels,
      };
    };
    let result = evaluate(0);
    let speed = 0;
    if (result.residual < 0) {
      let low = 0;
      let high = oldSpeed + dt * (G * Math.max(c.dryMu, c.lowMu) + Math.abs(grade) / c.mass) + 1e-9;
      speed = clamp(oldSpeed, low, high);
      for (let iteration = 0; iteration < 30; iteration++) {
        result = evaluate(speed);
        if (Math.abs(result.residual) < 1e-12) break;
        if (result.residual > 0) high = speed;
        else low = speed;
        const proposal = speed - result.residual / result.derivative;
        speed = proposal > low && proposal < high ? proposal : (low + high) / 2;
      }
      result = evaluate(speed);
      if (Math.abs(result.residual) > 1e-8) throw new Error('隐式接触求解未收敛');
    }
    this.speed = speed;
    this.resistanceForceN = resistance(c.mass, speed);
    this.distance += (oldSpeed + speed) * dt / 2;
    this.acceleration = (speed - oldSpeed) / dt;
    this.axles.forEach((axle, index) => {
      axle.wheelAcceleration = (result.wheels[index].omega - axle.omega) * c.radius / dt;
      axle.omega = result.wheels[index].omega;
      axle.contactForceN = result.wheels[index].contact;
    });
    this.time += dt;
  }

  snapshot() {
    const c = this.config;
    const normal = c.mass * G * Math.cos(Math.atan(c.gradePermille / 1000)) / 4;
    const axles = this.axles.map((axle, index) => {
      const wheelSpeed = axle.omega * c.radius;
      const slip = (this.speed - wheelSpeed) / Math.max(this.speed, CREEP_SPEED_FLOOR);
      return {
        id: axle.id, wheelSpeedKmh: wheelSpeed * 3.6, omega: axle.omega, slip,
        mu: Math.abs(axle.contactForceN) / normal,
        peakMu: this.peakMu(index), normalForceN: normal,
        contactForceN: axle.contactForceN, brakeForceN: axle.brakeForceN,
        brakeTargetN: axle.brakeTargetN, tractionForceN: axle.tractionForceN,
        state: this.speed > 0.3 && wheelSpeed < 0.05 ? 'locked'
          : slip < -0.03 ? 'spinning' : slip > 0.03 ? 'sliding' : 'rolling',
      };
    });
    return {
      time: this.time, distance: this.distance, speedKmh: this.speed * 3.6,
      acceleration: this.acceleration,
      brakeDistance: this.brakeStartDistance === null ? 0 : this.distance - this.brakeStartDistance,
      stopped: this.speed < 0.001 && axles.every(axle => axle.wheelSpeedKmh < 0.0036),
      energyJ: 0.5 * c.mass * this.speed * this.speed + this.axles.reduce((sum, axle) => sum + 0.5 * c.inertia * axle.omega * axle.omega, 0),
      resistanceForceN: this.resistanceForceN,
      gradeForceN: c.mass * G * Math.sin(Math.atan(c.gradePermille / 1000)),
      totalContactForceN: axles.reduce((sum, axle) => sum + axle.contactForceN, 0),
      axles, config: { ...c },
    };
  }
}
