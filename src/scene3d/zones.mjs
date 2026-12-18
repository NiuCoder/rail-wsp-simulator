import { AXLE_OFFSETS_M, zoneMu } from '../physics.mjs';

export const routes = [
  { name: '短距离油污', zones: [{ start: 60, end: 62, mu: 0.04 }] },
  { name: '连续湿滑', zones: [{ start: 40, end: 120, mu: 0.10 }] },
  { name: '间断污染', zones: [{ start: 30, end: 42, mu: 0.08 }, { start: 65, end: 80, mu: 0.04 }, { start: 105, end: 125, mu: 0.12 }] },
  { name: '渐变黏着', zones: [{ start: 40, end: 120, mu: 0.20, endMu: 0.04 }] },
];

export function trackZones(c) {
  const list = c.zones.map((z, i) => ({ ...z, name: '污染区 ' + (i + 1) }));
  if (c.scenario === 'patch') list.unshift({ name: '预设区', start: c.patchStart, end: c.patchEnd, mu: c.lowMu });
  return list;
}

export function zoneTitle(z) {
  return z.name + ' · ' + z.start + '–' + z.end + ' m · μ ' + z.mu.toFixed(2)
    + (z.endMu == null ? '' : ' → ' + z.endMu.toFixed(2));
}

export const colors = ['#ff5263', '#ffaf32', '#36cdec'];

// Split only at boundaries and colour thresholds. Overlaps use the lowest local limit.
export function bands(config) {
  const zones = trackZones(config);
  const cuts = new Set();
  for (const z of zones) {
    cuts.add(z.start).add(z.end);
    for (const threshold of [0.08, 0.16]) {
      const fraction = (threshold - z.mu) / (z.endMu - z.mu);
      if (fraction > 0 && fraction < 1) cuts.add(z.start + fraction * (z.end - z.start));
    }
  }
  const edges = [...cuts].sort((a, b) => a - b);
  const result = [];
  for (let i = 1; i < edges.length; i++) {
    const start = edges[i - 1], end = edges[i], x = (start + end) / 2;
    const active = zones.filter(z => x >= z.start && x < z.end);
    if (!active.length) continue;
    const mu = Math.min(...active.map(z => zoneMu(z, x)));
    result.push({ start, end, color: colors[mu < 0.08 ? 0 : mu < 0.16 ? 1 : 2], title: active.map(zoneTitle).join(' / ') });
  }
  return result;
}

const demand = c => Math.max(0, -c.handlePosition) * c.brakeForceN / 100;

export function sampleZones(report, sample, previous, gap, log) {
  const { config, time, distance } = sample;
  const zones = trackZones(config);
  const key = JSON.stringify(zones);
  if (key !== report.zoneKey) {
    if (report.zoneKey && (report.zones.length || zones.length)) {
      log(time, '污染区配置变化 · 分区统计重新开始');
      previous = null;
    }
    report.zoneKey = key;
    report.zones = zones.map(z => ({ ...z, axes: AXLE_OFFSETS_M.map(() =>
      ({ slides: 0, peak: null, locked: 0, status: '未进入', recovery: null })) }));
  }
  if (!report.zones.length) return;
  const dt = previous ? time - previous.time : 0;
  for (const [i, a] of sample.axles.entries()) {
    const x = distance - AXLE_OFFSETS_M[i];
    const last = previous && !gap ? previous.distance - AXLE_OFFSETS_M[i] : null;
    const prior = previous?.axles[i];
    const inside = report.zones.some(z => x >= z.start && x < z.end);
    const skipped = last != null && report.zones.some(z => last < z.start && x >= z.end);
    for (const z of report.zones) {
      const row = z.axes[i];
      const inZone = x >= z.start && x < z.end;
      const crossed = last != null && last < z.start && x >= z.end;
      if (gap && (row.status === '区内' || row.status === '恢复中')) {
        row.status = '采样中断';
        row.partial = true;
      }
      if (crossed) {
        log(time, '帧间进入并离开' + zoneTitle(z) + ' · 无区内样本', i + 1);
        row.status = '帧间通过';
        continue;
      }
      if (row.status === '区内' && prior?.state === 'locked') {
        row.locked += inZone ? dt : dt * (z.end - last) / (x - last);
      }
      if (inZone) {
        if (row.status !== '区内') {
          const entering = last != null && last < z.start;
          log(time, (entering ? '进入' : '观测到位于') + zoneTitle(z), i + 1);
          row.partial ||= !entering;
          row.status = '区内';
          row.sliding = false;
        }
        const sliding = a.state === 'sliding' || a.state === 'locked';
        if (sliding && !row.sliding) row.slides++;
        row.sliding = sliding;
        row.peak = Math.max(row.peak ?? 0, a.slip);
      } else if (row.status === '区内') {
        log(time, '离开' + zoneTitle(z), i + 1);
        row.exit = time;
        row.demand = demand(config);
        row.status = row.demand > 0 && demand(previous.config) === row.demand ? '恢复中' : '不可比';
      }
      if (row.status === '恢复中') {
        if (inside || skipped || demand(config) !== row.demand) row.status = '不可比';
        else if (a.brakeForceN >= row.demand * 0.9) {
          row.recovery = time - row.exit;
          row.status = '已恢复';
        }
      }
    }
  }
}
