# RailLab 公网演示版

[3D 首页](https://raillab.countryquiz.app/) 和 [二维工作台](https://raillab.countryquiz.app/workbench) 由 Cloudflare Workers Static Assets 提供。每个标签页使用独立的 Web Worker 运行车辆模型与软件控制器。切换工作台、刷新或关闭前请先导出数据。浏览器进入后台或负载过高时仿真时间可能慢于墙钟。

在线版复用车辆模型和示范算法，使用 1 ms 积分步长、20 ms 控制周期和 50 ms 快照间隔，不模拟 UDP 延迟和看门狗。真实板卡联调使用本机 npm start 版本。公网地址无需登录，浏览器端的模型代码可被访问。

## 更新站点

在项目目录使用已登录目标账户的 Wrangler 执行以下命令。仅发布生成目录，勿将项目根目录作为静态资源目录。

```sh
npm test
node scripts/build-online.mjs
wrangler deploy --name raillab-countryquiz --assets tmp/raillab-public --domain raillab.countryquiz.app --compatibility-date 2026-06-01
```

上线后分别打开两处入口。3D 页面选择单轴低黏着，设初速 30 km/h，应用并复位，全制动后开始，检查停车报告和控制事件。二维页面检查开始和暂停。公网 /ws 与 /api/state 应返回 404。
