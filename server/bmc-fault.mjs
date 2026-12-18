// One explicit fault at a time. Durations use plant time, never wall-clock time.
export class BmcFault {
  constructor({axis, mode, delayMs = 1200, valueN = 1000}, time) {
    if (![1,2,3,4].includes(axis) || !['hold','delay','actual','setpoint','invalid'].includes(mode))
      throw new Error('BMC 故障类型或轴号无效');
    if (!Number.isInteger(delayMs) || delayMs < 1 || delayMs > 30000)
      throw new Error('延迟须为 1 至 30000 ms');
    if (!Number.isInteger(valueN) || valueN < 0 || valueN > 100000 || valueN % 10)
      throw new Error('反馈须为 0 至 100000 N，步长 10 N');
    Object.assign(this, {axis,mode,delayMs,valueN,since:time,releaseAt:null,holding:false});
  }

  resetRelease() {
    this.releaseAt = null;
    this.holding = false;
  }

  apply(targets, plant) {
    if (this.mode !== 'hold' && this.mode !== 'delay') return;
    const index = this.axis - 1;
    const actual = plant.axles[index].brakeForceN;
    if (targets[index] >= actual - 1e-6) {
      this.resetRelease();
      return;
    }
    this.releaseAt ??= plant.time;
    this.holding = this.mode === 'hold' || (plant.time - this.releaseAt) * 1000 + 1e-6 < this.delayMs;
    if (this.holding) targets[index] = actual;
  }

  feedback(index) {
    if (index !== this.axis - 1) return {};
    if (this.mode === 'actual') return { actualForceN: this.valueN };
    if (this.mode === 'setpoint') return { setpointFbkN: this.valueN };
    return this.mode === 'invalid' ? { brakeActValid: false } : {};
  }
}
