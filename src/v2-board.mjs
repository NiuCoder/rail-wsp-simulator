import { FB60_00, FB60_01, FB60_02 } from './v2.generated.mjs';

const axes = [1, 2, 3, 4];

// FB08_00, SCB online. Same wheel sensors as P07, no vehicle truth input.
function trainSpeed(data) {
  const speeds = [];
  for (const i of axes) {
    if (data['xAxSpdVld' + i]) {
      speeds.push(Math.floor(data['uiAxSpd' + i] * Math.floor(data['uiAxWhel' + i] / 10) * 36 * 314 / 1e7));
    }
  }
  if (speeds.length >= 3) {
    speeds.sort((a, b) => a - b);
    speeds.shift();
    speeds.pop();
  }
  data.uiTCMSSpd = speeds.length ? Math.floor(speeds.reduce((a,b) => a+b) / speeds.length) : 65535;
  data.xTCMSSpdVld = speeds.length !== 0 || data.uiTCMSSpd !== 10000;
}

export function createV2Board() {
  const data = FB60_00(), detect = FB60_01(), ctrl = FB60_02();
  let ticks = 0, forces, diagnostics;
  const pending = [0, 0, 0, 0];
  const increases = [];
  const detectedAt = axes.map(() => null);

  function scan({ config, axles, time }, faults = {}) {
    const demand = Math.round(Math.max(0, -config.handlePosition) * config.brakeForceN / 1000); // 10 N
    // P03 uses previous P07 selection/output. BMC feedback samples the current actuator force.
    forces = axes.map((i, k) => {
      const axle = axles[k];
      data['uiAxSpd' + i] = Math.round(axle.omega * 1000 / (2 * Math.PI));
      data['uiAxWhel' + i] = Math.round(config.radius * 20000);
      data['xAxSpdVld' + i] = !faults.invalid?.[k];
      ctrl['uiBrkSetVal' + i] = demand;
      ctrl['uiAxBrkSetFb' + i] = Math.round((faults.feedbackN?.[k] ?? axle.brakeForceN) / 10);
      return (ctrl['xAxWSPActive' + i] ? pending[k] : demand) * 10;
    });
    trainSpeed(data);
    // P07 xAllAxSlipFlag has no writer. Keep its initial value.
    data.scan();
    for (const tag of ['rRefSpd','xRefSpdVld','rRefDec','rRefSmDec']) detect[tag] = data[tag];
    for (const i of axes) {
      for (const tag of ['rAxSpd','xAxVld','rAxDec','rAxSmDec']) detect[tag+i] = data[tag+i];
    }
    detect.scan();
    ctrl.rRefSpd = data.rRefSpd;
    ctrl.xForceAx2FullRelief = detect.xAllAxleSlip;
    for (const i of axes) {
      const flag = 'xAxSlipFlag' + i;
      if (detect[flag] && !ctrl[flag]) detectedAt[i-1] = time;
      ctrl[flag] = detect[flag];
    }
    ctrl.scan();
    const ratios = axes.map((i,k) => {
      const pct = ctrl['usAxis1BrkRatio' + i];
      if (diagnostics && ctrl['xAxSlipFlag'+i] && pct > diagnostics.ratios[k]) {
        increases.push({ time, axis: i, from: diagnostics.ratios[k], to: pct,
          again: !diagnostics.flags[k], slip: axles[k].slip });
        if (increases.length > 16) increases.shift();
      }
      pending[k] = Math.round(demand * pct / 100);
      return pct;
    });
    diagnostics = {
      time, increases: [...increases], referenceKmh: data.rRefSpd * 0.036, ratios, detectedAt: [...detectedAt],
      slips: axes.map(i => detect['rAxSlipRate' + i]),
      flags: axes.map(i => detect['xAxSlipFlag' + i]),
      heavy: axes.map(i => ctrl['xHeavySlip' + i]),
      recovering: axes.map(i => ctrl['xHeavyRecover' + i]),
      faults: axes.map(i => ctrl['xAxReliefFbFault' + i]),
      all: detect.xAllAxleSlip, force2: data.xForceAx2FullRelief,
    };
    return forces;
  }
  return {
    get diagnostics() { return diagnostics; },
    // Call exactly once per 1 ms physics step, including batch tests.
    command(simulation, faults) {
      if (ticks++ % 30 === 0) scan(simulation.snapshot(), faults);
      return forces;
    },
  };
}
