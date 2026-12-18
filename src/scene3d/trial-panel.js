import { zoneTitle } from './zones.mjs';
import { createTrial, conclusion, guide } from './trial.mjs';

export function mountTrialPanel() {
  const $ = selector => document.querySelector(selector);
  const trial = createTrial();
  const dialog = $('#trial-dialog');
  const button = $('#trial-open');
  const feed = $('#trial-feed');
  const log = $('#trial-log');
  const stats = $('#trial-stats');
  const list = $('#trial-events');
  const zones = $('#trial-zones');
  const tabs = dialog.querySelectorAll('[aria-controls]');
  let report;
  let lastCount = -1;
  let lastDraw = 0;

  function preview(config) {
    const { purpose, expected } = guide(config);
    $('#trial-purpose').textContent = purpose;
    $('#trial-expected').textContent = expected;
  }

  function eventText(event) {
    return event.time.toFixed(3) + ' s　' + (event.axis ? event.axis + ' 轴 · ' : '') + event.message;
  }

  function showPanel(panel) {
    for (const tab of tabs) {
      const content = $('#' + tab.getAttribute('aria-controls'));
      content.hidden = content !== panel;
      tab.classList.toggle('active', !content.hidden);
      tab.setAttribute('aria-pressed', String(!content.hidden));
    }
    if (panel === zones) renderZones();
    panel.scrollTop = panel === log ? panel.scrollHeight : 0;
  }
  for (const tab of tabs) tab.addEventListener('click', () => showPanel($('#' + tab.getAttribute('aria-controls'))));

  function renderZones() {
    $('#zone-results').innerHTML = report.zones.map(z => {
      const rows = z.axes.map((a, i) => {
        const status = report.finished && a.status === '恢复中' ? '未恢复' : a.status;
        const values = a.peak === null ? ['—', '—', '—'] : [a.slides, (100 * a.peak).toFixed(2) + '%', a.locked.toFixed(3)];
        values.push(a.recovery === null ? '—' : a.recovery.toFixed(3));
        return `<tr><th>${i+1} 轴</th><td>${status}${a.partial ? '*' : ''}</td>${values.map(v => '<td>' + v + '</td>').join('')}</tr>`;
      }).join('');
      return `<h3>${zoneTitle(z)}</h3><div class="trial-table"><table><thead><tr><th>轮轴</th><th>状态</th>
        <th>滑行次数</th><th>最大滑移</th><th>抱死 (s)</th><th>出区恢复 (s)</th></tr></thead><tbody>${rows}</tbody></table></div>`;
    }).join('') || '本轮没有位置型污染区。可在场景面板加载典型污染线路。';
  }

  function details() {
    if (!report) return;
    const { axes, events, count, finished, partial, samples } = report;
    const unavailable = samples === 1 && partial;
    $('#trial-title').textContent = finished ? '试验评价报告' : '试验过程记录';
    $('#trial-meta').textContent = [report.name, report.mode, '初速 ' + report.initialSpeed + ' km/h',
      report.mixed ? '期间切换过场景或控制器' : ''].filter(Boolean).join('　·　');
    $('#trial-summary').textContent = report.timingInterrupted ? '实板试验时序已中断。本段仅供观察，请复位重测。' : unavailable ? '仅收到当前快照，无法还原此前的控制事件。' : conclusion(report);
    $('#trial-summary').classList.toggle('warn', report.timingInterrupted || axes.some(axis => axis.locks || axis.suspect));
    $('#trial-duration').textContent = report.time.toFixed(3) + ' s';
    $('#trial-distance').textContent = report.distance.toFixed(2) + ' m';
    $('#trial-braking').textContent = report.brakeDistance.toFixed(2) + ' m';
    $('#trial-axes').innerHTML = axes.map((axis, index) => {
      const values = [(100 * axis.maxSlip).toFixed(1) + '%', axis.slides, axis.locks, axis.lockTime.toFixed(3),
        axis.reductions, axis.recoveries, axis.recoveries ? axis.longest.toFixed(3) : '—'];
      return '<tr><th>' + (index + 1) + ' 轴</th>' + values.map(value =>
        '<td>' + (unavailable ? '—' : value) + '</td>').join('') + '</tr>';
    }).join('');
    const ms = value => value === null ? '—' : Math.round(value * 1000);
    $('#trial-control').innerHTML = axes.map((a, index) => {
      const ratio = a.available > 0 ? (100 * a.used / a.available).toFixed(1) + '%' : '—';
      const values = [a.suspect, ms(a.detected), ms(a.response), ratio];
      return '<tr><th>' + (index + 1) + ' 轴</th>' + values.map(value =>
        '<td>' + (unavailable ? '—' : value) + '</td>').join('') + '</tr>';
    }).join('');
    $('#trial-coverage').textContent = (partial ? '记录不完整，指标仅覆盖收到的样本。' : '') +
      '已记录 ' + samples + ' 个快照。未设置验收标准，不作合格判定。';
    $('#trial-count').textContent = count > events.length ? '最近 600 条 / 共 ' + count + ' 条' : count + ' 条';
    if (!dialog.open) return;
    if (!zones.hidden) renderZones();
    lastDraw = performance.now();
    const start = Number(list.dataset.count || 0);
    if (count === start) return;
    const follow = !log.hidden && log.scrollHeight - log.clientHeight - log.scrollTop < 2;
    const entries = document.createDocumentFragment();
    for (let i = Math.max(0, events.length - (count - start)); i < events.length; i++) {
      const event = events[i];
      const entry = document.createElement('li');
      const time = document.createElement('span');
      time.className = 'event-time';
      time.textContent = event.time.toFixed(3) + ' s';
      const axis = document.createElement('span');
      axis.className = 'event-axis';
      axis.textContent = event.axis ? event.axis + ' 轴' : '试验';
      const message = document.createElement('span');
      message.textContent = event.message;
      entry.append(time, axis, message);
      entries.append(entry);
    }
    list.append(entries);
    while (list.childElementCount > events.length) list.firstElementChild.remove();
    list.dataset.count = count;
    if (follow) log.scrollTop = log.scrollHeight;
  }

  button.addEventListener('click', () => {
    if (dialog.open) { dialog.close(); return; }
    if (report.finished) dialog.showModal();
    else dialog.show();
    details();
    showPanel(report.finished ? stats : log);
  });
  $('#trial-close').addEventListener('click', () => dialog.close());

  function accept(state) {
    const next = trial.accept(state);
    if (next && state.bridge?.audit?.invalid) next.timingInterrupted = true;
    if (next !== report) {
      dialog.close();
      list.replaceChildren();
      list.dataset.count = '0';
      stats.querySelector('details').open = false;
      lastCount = -1;
      report = next;
    }
    if (!report) {
      if (button.disabled) return;
      feed.classList.remove('complete');
      feed.removeAttribute('title');
      button.disabled = true;
      button.textContent = '控制事件';
      feed.textContent = '开始试验后自动记录，停车后生成评价报告。';
      return;
    }
    const changed = lastCount !== report.count;
    if (changed) {
      lastCount = report.count;
      button.disabled = false;
      button.textContent = report.finished ? '查看评价报告' : '控制事件 · ' + lastCount;
      feed.textContent = report.finished
        ? `停车 ${report.time.toFixed(3)} s · 制动 ${report.brakeDistance.toFixed(2)} m · ` +
          (report.partial ? '记录不完整' : report.axes.some(axis => axis.locks) ? '观察到抱死' : '未观察到抱死')
        : eventText(report.events.at(-1));
      feed.title = feed.textContent;
      feed.classList.toggle('complete', report.finished);
    }
    const refresh = state.running ? performance.now() - lastDraw >= 250 : changed;
    if ((changed && report.finished) || (dialog.open && refresh)) details();
  }

  return { preview, accept, disconnect: trial.disconnect };
}
