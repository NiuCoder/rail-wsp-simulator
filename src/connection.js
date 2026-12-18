export const browserDemo = import.meta.env.MODE === 'online';

export function connectSimulation() {
  if (!browserDemo) {
    return new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  }
  const source = document.querySelector('#controller-source');
  source.querySelector('[value="hardware"]')?.remove();
  source.options[0].textContent = '软件板卡 · 浏览器仿真';
  document.querySelectorAll('[data-tab="link"],[data-tab="connection"],[data-guide-tab="connection"]').forEach(el => el.style.display = 'none');
  const guide = document.querySelector('#view-guide');
  if (guide) {
    guide.innerHTML = '<section class="panel guide-section"><h2>浏览器仿真</h2><p>选择工况并复位，点全制动后开始试验。分别以需求直通和示范防滑运行相同工况，比较滑移率和制动距离。</p><p>各标签页独立运行，不连接外部板卡。刷新或复位前请先导出数据。</p></section>';
    document.querySelector('.sidebar').insertAdjacentHTML('beforeend', '<a class="nav-item" href="/">返回 3D 工作台</a>');
  }

  // Keep the same message format as the local WebSocket without opening a network port.
  const worker = new Worker(new URL('./simulation.worker.js', import.meta.url), { type: 'module' });
  worker.send = message => worker.postMessage(message);
  worker.readyState = WebSocket.OPEN;
  worker.close = () => worker.terminate();
  queueMicrotask(() => {
    worker.dispatchEvent(new Event('open'));
    worker.onopen?.();
  });
  return worker;
}
