import { sampleZones } from './zones.mjs';
import { SCENARIOS } from '../physics.mjs';

export function guide(config) {
  const interval = `${config.lowAdhesionStart}–${config.lowAdhesionEnd} s`;
  const track = `${config.patchStart}–${config.patchEnd} m`;
  const [purpose, expected] = {
    dry: ['建立正常制动基准，检查是否出现不必要的减力。', '干轨制动时，四轴轮速应接近车速，留意持续滑行或反复减力。'],
    single: ['检查单轴滑行时的独立控制。', `${interval} 第 1 轴切换至低黏着。制动时关注该轴轮速下降与恢复，比较其余三轴是否受影响。`],
    single2: ['检查第 2 轴单轴滑行时的独立控制。', `${interval} 第 2 轴切换至低黏着。制动时关注该轴轮速下降与恢复，比较其余三轴是否受影响。`],
    single3: ['检查第 3 轴单轴滑行时的独立控制。', `${interval} 第 3 轴切换至低黏着。制动时关注该轴轮速下降与恢复，比较其余三轴是否受影响。`],
    single4: ['检查第 4 轴单轴滑行时的独立控制。', `${interval} 第 4 轴切换至低黏着。制动时关注该轴轮速下降与恢复，比较其余三轴是否受影响。`],
    multi: ['检查两个转向架同时发生滑行时的独立调节。', `${interval} 第 1、3 轴切换至低黏着。制动时比较这两轴的减力和恢复过程，以第 2、4 轴为对照。`],
    all: ['观察四轴同时失黏时的防滑表现。', `${interval} 四轴切换至低黏着。制动时轮速可能同时偏低，需与车速对照，观察能否恢复滚动。`],
    patch: ['检查车辆通过局部低黏着轨段时的连续响应。', `各轴按位置依次进出 ${track} 轨段。制动时比较各轴滑行与恢复的先后顺序。`],
    custom: ['用指定轨段和逐轴 μ 上限复现特殊工况。', '制动时对比受限轴和其他轴的轮速与制动力。未加限制时按基准轨面运行。'],
  }[config.scenario];
  const limits = config.axleMu.filter(value => value !== null).length;
  const extra = config.zones.length || limits
    ? ` 已叠加 ${config.zones.length} 个污染区、${limits} 个轴限值，μ 取较小值。` : '';
  return { purpose, expected: expected + extra };
}

const source = controller => controller.source === 'hardware' ? '外部 UDP'
  : controller.softwareMode === 'v2' ? 'V2.0 防滑 · 软件在环'
  : controller.softwareMode === 'wsp' ? '软件板卡 · 分级防滑'
  : controller.softwareMode === 'open' ? '软件板卡 · 直通' : '软件板卡 · 示范防滑';
const slipping = state => state === 'sliding' || state === 'locked';
const force = value => (value / 1000).toFixed(2) + ' kN';

function axleStats() {
  return { maxSlip: 0, lockTime: 0, locks: 0, slides: 0, reductions: 0, reducing: false,
    suspect: 0, detected: null, response: null, pending: null, used: 0, available: 0,
    onset: null, recoveries: 0, longest: 0, low: false };
}

// Observe the existing snapshot stream. Never feed measurements back to the controller.
export function createTrial() {
  let previous = null;
  let running = false;
  let interrupted = false;
  let report = null;

  function log(time, message, axis = null) {
    report.events.push({ time, message, axis });
    report.count++;
    if (report.events.length > 600) report.events.shift();
  }

  function sampleAxle(axle, i, sample, dt, gap, demo) {
    const stats = report.axes[i];
    const prior = previous?.axles[i];
    const time = sample.time;
    const record = message => log(time, message, i + 1);
    const forces = () => '目标制动力 ' + force(axle.brakeTargetN) + ' · 实际制动力 ' + force(axle.brakeForceN);
    const slip = () => (axle.slip * 100).toFixed(2) + '%';
    const demand = -sample.config.handlePosition * sample.config.brakeForceN / 100;
    if (prior && !gap && previous.config.handlePosition < 0 && previous.speedKmh > 1.08 && prior.peakMu > 0) {
      stats.used += Math.max(0, -prior.contactForceN) * dt;
      stats.available += prior.normalForceN * prior.peakMu * dt;
    }
    stats.maxSlip = Math.max(stats.maxSlip, axle.slip);
    if (axle.peakMu < sample.config.dryMu) stats.low = true;
    if (gap) {
      stats.onset = stats.pending = null;
      stats.reducing = false;
    }
    const priorMu = !prior || gap ? sample.config.dryMu : prior.peakMu;
    const ramp = sample.config.zones.some(z => z.endMu != null);
    if (axle.peakMu !== priorMu && (!ramp || axle.peakMu >= sample.config.dryMu || priorMu >= sample.config.dryMu)) {
      const label = axle.peakMu < sample.config.dryMu ? '低黏着' :
        axle.peakMu === sample.config.dryMu ? '恢复基准黏着' : '黏着变化';
      record(`${label} · 峰值 μ ${axle.peakMu.toFixed(3)}`);
    }
    if (prior?.state === 'locked' && !gap) stats.lockTime += dt;
    if (!prior || gap || axle.state !== prior.state) {
      if (slipping(axle.state) && (!prior || gap || !slipping(prior.state))) {
        stats.slides++;
        stats.onset = !gap && prior && dt > 0 ? time : null;
        stats.peak = axle.slip;
        stats.peakTime = time;
        stats.triggered = false;
      }
      if (axle.state === 'locked') {
        stats.locks++;
        record('抱死 · ' + forces());
      } else if (axle.state === 'sliding') {
        const label = prior?.state === 'locked' && !gap ? '解除抱死，仍在滑行' : '滑行';
        record(`${label} · 滑移 ${slip()} · ${forces()}`);
      } else if (axle.state === 'spinning') {
        record('空转');
      } else if (prior && !gap && !sample.stopped && sample.speedKmh > 1.08) {
        if (stats.onset !== null) {
          const duration = time - stats.onset;
          stats.longest = Math.max(stats.longest, duration);
          stats.recoveries++;
          record(`恢复滚动 · 用时 ${duration.toFixed(3)} s · 本段峰值 ${(100 * stats.peak).toFixed(2)}%（${stats.peakTime.toFixed(3)} s） · ${forces()}`);
        } else if (prior.state === 'spinning') record('空转结束');
      }
      if (!slipping(axle.state)) stats.onset = null;
    }

    if (stats.onset !== null && axle.slip > stats.peak) {
      stats.peak = axle.slip;
      stats.peakTime = time;
    }
    const detected = demo?.detectedAt[i];
    if (stats.onset !== null && !stats.triggered && detected != null && detected >= stats.onset) {
      stats.triggered = true;
      stats.detected = Math.max(stats.detected ?? 0, detected - stats.onset);
    }

    // Count a falling command once per continuous reduction at steady driver demand.
    if (!prior || gap || demand <= 0 || prior.brakeTargetN > demand + 1 ||
        sample.config.handlePosition !== previous.config.handlePosition ||
        sample.config.brakeForceN !== previous.config.brakeForceN) {
      stats.pending = null;
      stats.reducing = false;
      return;
    }
    const delta = axle.brakeTargetN - prior.brakeTargetN;
    if (delta < -1 && !stats.reducing) {
      stats.reducing = true;
      stats.reductions++;
      const suspect = !slipping(prior.state) && !slipping(axle.state);
      if (suspect) stats.suspect++;
      stats.pending = time;
      const estimate = demo ? ' · 估算滑移 ' + (demo.slips[i] * 100).toFixed(2) + '%' : '';
      record((suspect ? '疑似非滑行减力' : '开始减力') + ' · ' + forces() + ' · 真实滑移 ' + slip() + estimate);
    } else if (delta > 1 && stats.reducing) {
      stats.reducing = false;
      stats.pending = null;
      record('重新施加 · ' + forces());
    }
    if (stats.pending !== null && prior.brakeForceN - axle.brakeForceN > 1) {
      stats.response = Math.max(stats.response ?? 0, time - stats.pending);
      stats.pending = null;
    }
  }

  function accept({ snapshot: sample, running: active, controller, demo }) {
    const time = sample.time;
    if (previous && (time < previous.time || (time === 0 && !active && report))) {
      previous = report = null;
      running = interrupted = false;
    }
    if (!active && time === 0) {
      previous = sample;
      return null;
    }
    if (report?.finished && !active && time === previous.time) return report;
    const mode = source(controller);
    const name = SCENARIOS.find(item => item.id === sample.config.scenario).name;
    if (!report) {
      const partial = time > 0 && !previous;
      report = { axes: sample.axles.map(axleStats), count: 0, events: [], samples: 0,
        partial, mode, name, initialSpeed: sample.config.initialSpeedKmh, mixed: false, finished: false };
      log(time, partial ? '从当前时刻开始记录' : '试验开始');
    } else if (active !== running) {
      if (active) log(time, '继续试验');
      else if (!sample.stopped) log(time, '试验暂停');
    }
    const changed = mode !== report.mode || name !== report.name;
    if (changed) {
      report.mixed = true;
      report.mode = mode;
      report.name = name;
      log(time, name + ' · ' + mode);
    }
    const dt = previous ? time - previous.time : 0;
    const gap = interrupted || dt > 0.15;
    if (gap) {
      report.partial = true;
      log(time, '采样中断 · 缺口不计入持续时间');
      interrupted = false;
    }
    if (previous && sample.config.handlePosition !== previous.config.handlePosition) {
      log(time, '手柄调整至 ' + sample.config.handlePosition + '%');
    }
    for (const e of demo?.increases ?? []) {
      if (previous && e.time >= previous.time && e.time < time) {
        log(e.time, (e.again ? '重新判滑' : '判滑持续') + ' · 保留比例 ' + e.from + '% → ' + e.to +
          '% · 真实滑移 ' + (100 * e.slip).toFixed(2) + '%', e.axis);
      }
    }
    sampleZones(report, sample, previous, gap || changed, log);
    if (!report.samples || dt > 0 || gap || (previous && sample.axles.some((a, i) => a.peakMu !== previous.axles[i].peakMu))) {
      for (let i = 0; i < sample.axles.length; i++) sampleAxle(sample.axles[i], i, sample, dt, gap || changed, demo);
      if (!report.samples || dt > 0) report.samples++;
    }
    if (sample.brakeDistance > 0) report.braked = true;
    report.finished = !active && sample.stopped && time > 0;
    if (report.finished) log(time, '车辆停车');
    report.time = time;
    report.distance = sample.distance;
    report.brakeDistance = sample.brakeDistance;
    previous = sample;
    running = active;
    return report;
  }

  return { accept, disconnect() { if (running) interrupted = true; } };
}

export function conclusion(report) {
  const affected = key => report.axes.flatMap((axis, i) => axis[key] ? [i + 1] : []).join('、');
  const low = affected('low');
  const slides = affected('slides');
  const locks = affected('locks');
  const lines = [];
  if (!report.braked) lines.push('尚未记录到制动距离，不能评价制动效果。');
  if (low) lines.push(`第 ${low} 轴出现低黏着。`);
  else if (report.name !== '正常干轨') lines.push('采样中未观察到低黏着。');
  if (slides) {
    lines.push(`第 ${slides} 轴出现滑行。`);
    const total = report.axes.reduce((sum, axis) => sum + axis.slides, 0);
    const recovered = report.axes.reduce((sum, axis) => sum + axis.recoveries, 0);
    if (recovered === total) lines.push(`${total} 次滑行均在行驶中恢复滚动。`);
    else lines.push(`${total} 次滑行中有 ${total - recovered} 次未观测到行驶中恢复滚动。`);
  } else lines.push('采样中未观察到制动滑行。');
  const suspect = affected('suspect');
  if (suspect) lines.push(`第 ${suspect} 轴出现疑似非滑行减力，请核对参考速度和滑移率。`);
  if (locks) lines.push(`第 ${locks} 轴出现抱死。`);
  return lines.join('');
}
