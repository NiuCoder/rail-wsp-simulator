import './tour.css';

export function mountTour({ three, switchTab, running, toast }) {
  const $ = selector => document.querySelector(selector);
  const steps = [
    [three ? '#scenario' : '#scenario-select', '第一次试验，先选单轴低黏着',
      '跟着高亮位置认识工作台。引导结束后再动手操作。建议使用默认初速 80 km/h，观察第 2～10 秒第 1 轴的变化。'],
    ['#apply-scene', '应用场景并复位', '修改场景或初速后，点这里让设置生效。复位会清空本轮记录，已有数据请先导出。'],
    ['#software-mode', '选择防滑算法', '先用「示范防滑」观察轮速恢复。再用「需求直通」重复相同试验，比较滑移和抱死情况。在线版只在当前标签页计算。'],
    ['[data-handle="-100"]', '给出全制动需求', '点「全制动」，确认手柄显示 −100。默认每轴制动需求为 20 kN，实际制动力会随控制器调节。'],
    ['#run', '开始试验', '开始后，车速与各轴轮速会随时间变化。再次点击可暂停检查数据，继续时会接着本轮运行。'],
    ...(three ? [['#cams', '近看第 1 轴', '选择「前转向架」，开启「车体透视」。观察第 1 轴滑行时，轮轨接触标记和滑移率如何变化。']] : []),
    ['#chart-tabs', three ? '对照曲线 · 可选单轴' : '对照三组曲线', three ? '选择 1 轴，在「制动力」中比较需求、目标和实际值，再看「滑移率」和「黏着力」。' : '在「速度」中比较第 1 轴轮速与车速，再看「滑移率」和「制动力」，确认减力后轮速是否恢复。'],
    ...(three ? [['#trial-open', '回看控制事件', '运行后点这里查看滑行、减力与恢复的时间。自动停车后，这里会变为「查看评价报告」，可比较四轴的试验指标。']] : []),
    ['#export', '保存结果，再做对照', '复位、刷新或切换工作台之前，先导出 CSV。点「完成」返回工作台，随时可以从「新手引导」重新查看。'],
  ];
  const key = 'raillab.tour.v1';
  const button = document.createElement('button');
  button.className = three ? 'btn' : 'button secondary';
  button.id = 'tour-start';
  button.textContent = '新手引导';
  $('#export').after(button);

  const dialog = document.createElement('dialog');
  dialog.id = 'tour';
  dialog.setAttribute('aria-labelledby', 'tour-title');
  dialog.innerHTML = `
    <div class="tour-ring"></div>
    <section class="tour-card">
      <div class="tour-row"><strong>新手引导　<span id="tour-index"></span></strong><button id="tour-skip">跳过</button></div>
      <div class="tour-track"><div></div></div>
      <div aria-live="polite" aria-atomic="true"><h2 id="tour-title"></h2><p id="tour-text"></p></div>
      <div class="tour-row"><button id="tour-back">上一步</button><button id="tour-next" autofocus>下一步 →</button></div>
    </section>`;
  document.body.append(dialog);
  const card = $('.tour-card');
  const ring = $('.tour-ring');
  const next = $('#tour-next');
  let index, originalTab, originalScroll;

  function position() {
    if (!dialog.open) return;
    const target = $(steps[index][0]);
    target.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    const r = target.getBoundingClientRect();
    Object.assign(ring.style, { left: r.left - 5 + 'px', top: r.top - 5 + 'px',
      width: r.width + 10 + 'px', height: r.height + 10 + 'px' });
    const w = card.offsetWidth, h = card.offsetHeight;
    const x = r.left + (r.width - w) / 2, y = r.top + (r.height - h) / 2;
    const choices = [[r.left - w - 20, y], [r.right + 20, y], [x, r.bottom + 20], [x, r.top - h - 20]];
    const [left, top] = choices.find(([a, b], i) => i < 2
      ? a >= 12 && a + w <= innerWidth - 12
      : b >= 12 && b + h <= innerHeight - 12) || choices[2];
    card.style.left = Math.max(12, Math.min(left, innerWidth - w - 12)) + 'px';
    card.style.top = Math.max(12, Math.min(top, innerHeight - h - 12)) + 'px';
  }

  function show(i) {
    index = i;
    const [selector, title, description] = steps[i];
    if (three) switchTab(selector === '#software-mode' ? 'algo' : 'scene');
    $('#tour-index').textContent = (i + 1) + ' / ' + steps.length;
    $('.tour-track div').style.width = (i + 1) * 100 / steps.length + '%';
    $('#tour-title').textContent = title;
    $('#tour-text').textContent = description;
    $('#tour-back').disabled = !i;
    next.textContent = i === steps.length - 1 ? '完成' : '下一步 →';
    position();
  }

  function start() {
    if (running()) return toast('请先暂停试验，再查看新手引导。');
    if ($('#trial-dialog')?.open) return toast('请先关闭试验记录窗口。');
    originalTab = $(three ? '#panel-tabs .active' : '[data-tab].active').dataset.tab;
    originalScroll = three ? $('.panel.right').scrollTop : window.scrollY;
    if (!three) switchTab('workspace');
    dialog.showModal();
    show(0);
    window.addEventListener('resize', position);
  }

  button.onclick = start;
  next.onclick = () => index + 1 === steps.length ? finish() : show(index + 1);
  $('#tour-back').onclick = () => show(index - 1);
  $('#tour-skip').onclick = finish;
  dialog.oncancel = event => { event.preventDefault(); finish(); };
  dialog.onkeydown = event => {
    if (event.key === 'ArrowRight') next.click();
    if (event.key === 'ArrowLeft' && index) show(index - 1);
  };
  function finish() {
    dialog.close();
    window.removeEventListener('resize', position);
    switchTab(originalTab);
    if (three) $('.panel.right').scrollTop = originalScroll;
    else window.scrollTo({ top: originalScroll, behavior: 'instant' });
    try { localStorage.setItem(key, 'done'); } catch { /* Storage disabled. */ }
  }
  try { if (localStorage.getItem(key)) return; } catch { return; }
  start();
}
