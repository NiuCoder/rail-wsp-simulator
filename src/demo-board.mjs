// A wheel-speed-only plumbing demonstration. This is not a validated WSP controller.
export const DEFAULT_BOARD_PARAMS = Object.freeze({
  refDecel: 2.6, slipRelease: 0.08, slipApply: 0.04, releaseRate: 160000, applyRate: 15000,
});

// Parameters aligned with AT2.0_PROGRAM_V1.0_20251219_40kmh FB60_01_WSPSlipDetect & FB60_02_WSPCtrl.
export const DEFAULT_WSP_PARAMS = Object.freeze({
  cycleMs: 30,
  refDecel: 1.5,
  vDiffEnterKmh: 5,
  vDiffExitKmh: 1,
  vMinEnKmh: 3,
  slipActThr: 0.08,
  slipHyster: 0.02,
  reliefRatio1: 50,
  reliefRatio2: 70,
  reliefRatio3: 100,
  holdMs: 150,
  recoverStep: 25,
  restartMs: 150,
  restartSpeedKmh: 10,
  heavyRptMs: 1000,
  brkFbTolN: 500,
});

export function createWspState(initialRefSpeedMps = 0) {
  return {
    referenceSpeed: initialRefSpeedMps,
    lastTime: 0,
    axles: [0, 1, 2, 3].map(() => ({
      usAx: 100,
      usBrkBase: 100,
      reliefStep: 0,
      holdForce: false,
      holdElapsedMs: 0,
      heavySlip: false,
      heavyRecover: false,
      heavyWaitMs: 0,
      reapplyElapsedMs: 0,
      slipFlag: false,
    })),
  };
}

// Stepped-relief WSP controller aligned with FB60_02_WSPCtrl:
// outputs per-axle remaining brake ratio usAx (100 = full brake, 0 = full relief)
// and uses BMC setpoint feedback (bmcSetFbN) to confirm relief before heavy-slip recovery.
export function stepWspController(state, input, customParams = {}) {
  const p = { ...DEFAULT_WSP_PARAMS, ...customParams };
  const running = Boolean(input.running);
  const wheelSpeedMps = input.wheelSpeedMps ?? [0, 0, 0, 0];
  const speedValid = input.speedValid ?? [true, true, true, true];
  const demandN = Math.max(0, Number(input.brakeDemandN) || 0);
  const bmcSetFbN = input.bmcSetFbN ?? null;

  let dtSec = 0;
  if (Number.isFinite(input.dtSec)) {
    dtSec = running ? Math.max(0, Math.min(0.2, input.dtSec)) : 0;
  } else if (Number.isFinite(input.simTimeS)) {
    if (input.simTimeS < state.lastTime) state.referenceSpeed = Math.max(0, ...wheelSpeedMps);
    dtSec = running ? Math.max(0, Math.min(0.2, input.simTimeS - state.lastTime)) : 0;
    state.lastTime = input.simTimeS;
  }
  const dtMs = dtSec * 1000;

  const validSpeeds = wheelSpeedMps.filter((_, i) => speedValid[i]);
  const maxWheelSpeed = validSpeeds.length ? Math.max(...validSpeeds) : 0;
  if (running) {
    state.referenceSpeed = Math.max(0, maxWheelSpeed, state.referenceSpeed - p.refDecel * dtSec);
  } else if (state.referenceSpeed === 0 && maxWheelSpeed > 0) {
    state.referenceSpeed = maxWheelSpeed;
  }

  const refKmh = state.referenceSpeed * 3.6;
  const slipFlag = [];
  const slipRecover = [];
  const heavySlip = [];
  const usAx = [];
  const slipRatePct = [];

  for (let i = 0; i < 4; i++) {
    const ax = state.axles[i];
    const vMps = wheelSpeedMps[i] ?? 0;
    const vKmh = vMps * 3.6;
    const diffKmh = Math.max(0, refKmh - vKmh);
    const slip = state.referenceSpeed > 0.5 ? Math.max(0, (state.referenceSpeed - vMps) / state.referenceSpeed) : 0;
    slipRatePct.push(slip * 100);

    if (!speedValid[i] || refKmh < p.vMinEnKmh || demandN <= 0) {
      ax.slipFlag = false;
    } else if (!ax.slipFlag) {
      if (diffKmh >= p.vDiffEnterKmh || slip >= p.slipActThr) ax.slipFlag = true;
    } else if (diffKmh <= p.vDiffExitKmh && slip <= Math.max(0, p.slipActThr - p.slipHyster)) {
      ax.slipFlag = false;
    }

    if (demandN <= 0) {
      ax.usAx = 100;
      ax.usBrkBase = 100;
      ax.reliefStep = 0;
      ax.holdForce = false;
      ax.holdElapsedMs = 0;
      ax.heavySlip = false;
      ax.heavyRecover = false;
      ax.heavyWaitMs = 0;
      ax.reapplyElapsedMs = 0;
    } else if (running && (ax.slipFlag || ax.heavySlip)) {
      if (!ax.heavySlip) {
        if (!ax.holdForce) {
          ax.reliefStep = Math.min(3, ax.reliefStep + 1);
          const ratio = ax.reliefStep === 1 ? p.reliefRatio1 : ax.reliefStep === 2 ? p.reliefRatio2 : p.reliefRatio3;
          ax.usBrkBase = Math.max(0, 100 - ratio);
          ax.usAx = ax.usBrkBase;
          ax.holdForce = true;
          ax.holdElapsedMs = 0;
        }
        ax.holdElapsedMs += dtMs;
        if (ax.holdElapsedMs >= p.holdMs) {
          ax.holdForce = false;
          ax.holdElapsedMs = 0;
          if (ax.reliefStep >= 3) ax.heavySlip = true;
        }
      } else if (!ax.heavyRecover) {
        ax.usAx = 0;
        ax.usBrkBase = 0;
        const targetN = (ax.usAx / 100) * demandN;
        const fbN = bmcSetFbN ? bmcSetFbN[i] : targetN;
        if (Math.abs(fbN - targetN) <= p.brkFbTolN) {
          ax.heavyWaitMs += dtMs;
          if (ax.heavyWaitMs >= p.heavyRptMs) {
            ax.heavyRecover = true;
            ax.heavyWaitMs = 0;
            ax.reapplyElapsedMs = 0;
          }
        } else {
          ax.heavyWaitMs = 0;
        }
      } else {
        ax.reapplyElapsedMs += dtMs;
        if (ax.reapplyElapsedMs >= p.restartMs) {
          ax.reapplyElapsedMs = 0;
          ax.usBrkBase = Math.min(100, ax.usBrkBase + p.recoverStep);
          ax.usAx = ax.usBrkBase;
        }
        const targetN = (ax.usAx / 100) * demandN;
        const fbN = bmcSetFbN ? bmcSetFbN[i] : targetN;
        if (ax.usAx >= 100 && Math.abs(fbN - targetN) <= p.brkFbTolN) {
          ax.heavySlip = false;
          ax.heavyRecover = false;
          ax.reliefStep = 0;
        }
      }
    } else if (running) {
      ax.holdForce = false;
      ax.holdElapsedMs = 0;
      ax.reliefStep = 0;
      if (ax.usAx < 100) {
        if (refKmh >= p.restartSpeedKmh) {
          ax.reapplyElapsedMs += dtMs;
          if (ax.reapplyElapsedMs >= p.restartMs) {
            ax.reapplyElapsedMs = 0;
            ax.usBrkBase = Math.min(100, ax.usBrkBase + p.recoverStep);
            ax.usAx = ax.usBrkBase;
          }
        } else {
          ax.reapplyElapsedMs = 0;
        }
      }
    }

    slipFlag.push(ax.slipFlag);
    slipRecover.push(!ax.slipFlag);
    heavySlip.push(ax.heavySlip);
    usAx.push(ax.usAx);
  }

  const setValN = [demandN, demandN, demandN, demandN];
  const effectiveForcesN = usAx.map(ratio => demandN * (ratio / 100));
  return {
    refSpeedKmh: refKmh,
    setValN,
    usAx,
    effectiveForcesN,
    slipFlag,
    slipRecover,
    heavySlip,
    allAxleSlip: slipFlag.every(Boolean),
    slipRatePct,
  };
}

export function brakeCommands(state, packet, mode, params, radius) {
  if (mode === 'wsp') {
    state.wsp ??= createWspState(Math.max(0, ...packet.wheelSpeedMps));
    const result = stepWspController(state.wsp, {
      running: packet.running,
      simTimeS: packet.simTimeS,
      wheelSpeedMps: packet.wheelSpeedMps,
      brakeDemandN: packet.brakeDemandN,
      bmcSetFbN: packet.bmcSetFbN ?? state.force,
    }, params);
    state.force = result.effectiveForcesN.slice();
    state.usAx = result.usAx.slice();
    return result.effectiveForcesN.map(f => (packet.commandUnit === 'N*m' ? f * radius : f));
  }
  const dt = packet.running ? Math.max(0, Math.min(0.1, packet.simTimeS - state.lastTime)) : 0;
  if (packet.simTimeS < state.lastTime) state.referenceSpeed = Math.max(...packet.wheelSpeedMps);
  state.lastTime = packet.simTimeS;
  // Limit how quickly the estimated reference falls when all wheels slide.
  // Allow the default full-service deceleration (~2.3 m/s²) without inventing common slip.
  if (packet.running) state.referenceSpeed = Math.max(0, Math.max(...packet.wheelSpeedMps), state.referenceSpeed - params.refDecel * dt);
  // Diagnostics reflect the last controller sample, independent of the display cadence.
  if (mode === 'demo') {
    state.diagnostics ??= { slips: [], detectedAt: [] };
    Object.assign(state.diagnostics, { time: packet.simTimeS, referenceKmh: state.referenceSpeed * 3.6,
      release: params.slipRelease, apply: params.slipApply });
  }
  return packet.wheelSpeedMps.map((speed, index) => {
    const slip = (state.referenceSpeed - speed) / Math.max(state.referenceSpeed, 1);
    if (mode === 'demo') {
      const d = state.diagnostics;
      if (packet.running && packet.brakeDemandN > 0 && slip > params.slipRelease) {
        d.detectedAt[index] ??= packet.simTimeS;
      } else d.detectedAt[index] = null;
      d.slips[index] = slip;
    }
    state.force[index] = Math.min(state.force[index], packet.brakeDemandN);
    if (mode === 'open') state.force[index] = packet.brakeDemandN;
    else if (packet.brakeDemandN === 0) state.force[index] = 0;
    else if (slip > params.slipRelease) state.force[index] = Math.max(0, state.force[index] - params.releaseRate * dt);
    else if (slip < params.slipApply) state.force[index] = Math.min(packet.brakeDemandN, state.force[index] + params.applyRate * dt);
    return packet.commandUnit === 'N*m' ? state.force[index] * radius : state.force[index];
  });
}
