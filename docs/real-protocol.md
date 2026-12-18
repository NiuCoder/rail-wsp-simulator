# 真实 SCB 测速板与 BMC 通信协议整理

本文档基于 `AT2.0_PROGRAM_V1.0_20251219_40kmh` 工程配置（`Output/Train1/xmlconfig.xml`、`Device/Train1/TRDP/*/master.iop`、`Algorithm/FunctionBlock/FB60_*`）提取，并结合已确认的现场量纲与轴号映射整理。用于指导仿真服务从示例 JSON v2 协议向真实 **SCB + BMC 双通道** 闭环演进。

## 1. 通信架构与传输参数

真实车辆总线采用 **TRDP PD（过程数据）**，而非桌面原型的单通道 JSON UDP：

```text
                SUB_SCB (ComId 10810, 30 ms)
   SCB 测速板 ──────────────────────────────────► VCU (MVCU, 防滑算法 FB60)
               ◄──────────────────────────────────   │
                PUB_SCB (ComId 20810, 30 ms)         │ PUB_BMC1 (ComId 21301, 30 ms)
                                                     │   4 轴制动力设定值 + usAx1..4 减力比例
                                                     ▼
   BMC1..4 ──────────────────────────────────────► VCU
            SUB_BMC1..4 (ComId 11301..11304, 30 ms)
            各轴制动力实际值 + 设定值反馈 + 状态位
```

| 参数 | 配置值 | 来源 |
| --- | --- | --- |
| 协议 | TRDP PD (IEC 61375-2-3) | `Output/Train1/xmlconfig.xml` |
| 主机名 / 网卡 | `MVCU` / `eth1` (VLAN 10) | `xmlconfig.xml` |
| UDP 端口 | `17224` | `pd-com-parameter` |
| 组播地址 | `239.255.0.0` | `destination uri` |
| 发送周期 | `30 ms` (`30000 µs`) | `pd-parameter cycle` |
| 接收超时 | `90 ms` (`90000 µs`) | `pd-parameter timeout` |
| 超时策略 | `validity-behavior="keep"`（保持旧值） | `pd-parameter` |
| 字节序 | TRDP PD 头部 `0..35` 固定大端、`36..39` `headerFcs` 固定小端；Dataset 默认大端（可配置） | `IEC 61375-2-3` / `marshall="off"` |

### 标准 40 字节 TRDP PD 报文头（IEC 61375-2-3）

`ScbBmcBridge` 默认启用 `framing: 'trdp-pd'`，在每个 Dataset 前封装 40 字节标准 TRDP PD 头（尾部按 4 字节对齐补零）：

| 偏移 | 类型 | 字节序 | 字段 | 默认 / 说明 |
| --- | --- | --- | --- | --- |
| `0..3` | `UINT32` | BE | `sequenceCounter` | 按 ComId 独立递增序号 |
| `4..5` | `UINT16` | BE | `protocolVersion` | `0x0100` |
| `6..7` | `UINT16` | BE | `msgType` | `0x5064`（ASCII `'Pd'`，周期推模式） |
| `8..11` | `UINT32` | BE | `comId` | `10810` / `20810` / `21301` / `11301..11304` |
| `12..15` | `UINT32` | BE | `etbTopoCnt` | `0`（编组内通信） |
| `16..19` | `UINT32` | BE | `opTrnTopoCnt` | `0` |
| `20..23` | `UINT32` | BE | `datasetLength` | 原始数据区字节数（`64` / `21` / `51` / `98`） |
| `24..27` | `UINT32` | BE | `reserved01` | `0` |
| `28..31` | `UINT32` | BE | `replyComId` | `0` |
| `32..35` | `UINT32` | BE | `replyIpAddress` | `0` |
| `36..39` | `UINT32` | **LE** | `headerFcs` | 偏移 `0..35` 的 IEEE 802.3 CRC-32（**小端**） |

### 组播与共享端口接入示例（接真实 VCU）

当通过 WebSocket 发送 `connectScbBmc` 连接真实 VCU 时，将 `host` 设为组播地址 `239.255.0.0`，SCB 与 BMC 端口统一设为 `17224`（桥接层自动复用单套接字并忽略本机发出的组播回环包），并通过 `multicastInterface` 指定接板卡的本地网卡 IP：

```json
{
  "type": "connectScbBmc",
  "trdp": {
    "host": "239.255.0.0",
    "scbRemotePort": 17224,
    "scbLocalPort": 17224,
    "bmcRemotePort": 17224,
    "bmcLocalPort": 17224,
    "multicastInterface": "10.0.1.100",
    "multicastTtl": 64,
    "multicastLoopback": false,
    "framing": "trdp-pd"
  }
}
```

### 轴号表示约定

协议中没有单独的“轴号”字段，分别通过以下方式对应 1–4 轴：

- **BMC 上报 (`SUB_BMC1..4`)**：每轴一台独立 BMC 和独立 ComId（`11301`–`11304`），`BMC1`–`BMC4` 一一对应 1–4 轴，四包内部字节偏移完全一致。
- **VCU 下发 (`PUB_BMC1`)**：单包内按固定偏移顺排 `Ax1`–`Ax4`。
- **SCB 测速板 (`SUB_SCB` / `PUB_SCB`)**：单包内按 `VSS1`–`VSS4`（速传 1–4）固定槽位顺排，依次对应 1–4 轴。

---

## 2. 测速板协议（SCB）

### 2.1 `SUB_SCB`（SCB → VCU，ComId `10810`，数据长度 64 字节）

| 偏移 | 类型 | 字段名 | 单位 / 编码说明 |
| --- | --- | --- | --- |
| `0` | `USINT` | `usSCB_HEADERrx` | 固定报文头 `0x84` |
| `1` | `USINT` | `usSCB_CardIDrx` | 板卡编号：`0x11` 1车1板、`0x12` 1车2板、`0x21`、`0x31`、`0x41`、`0x42` |
| `2` | `UINT` | `uiSCB_LifeSignalrx` | 周期号（生命信号，每周期递增） |
| `4.0`–`4.3` | `BOOL` | `bSCB_VSS1..4DataVldrx` | 速传 1–4 数据有效性：`1`=有效，`0`=无效 |
| `4.4` | `BOOL` | `bSCB_StaticStarx` | 停稳状态：`1`=停稳 |
| `4.5` | `BOOL` | `bSCB_OverSpedStarx` | 超速状态：`1`=超速 |
| `5 + 13*(n-1)` | `UINT` | `uiSCB_VSSnWhelrx` | 速传 n 轮径，**`1 = 0.1 mm`**（起始偏移：5, 18, 31, 44） |
| `7 + 13*(n-1)` | `USINT` | `usSCB_VSSnDirerx` | 速传 n 方向：`bit0`=正转，`bit1`=反转，全 0=静止（偏移：7, 20, 33, 46） |
| **`8 + 13*(n-1)`** | **`UINT`** | **`uiSCB_VSSnRSpedrx`** | **速传 n 转速，`1 = 0.001 转/秒`**（偏移：8, 21, 34, 47） |
| `10 + 13*(n-1)` | `UINT` | `uiSCB_VSSnXThis1Pulrx` | 本周期采集脉冲数（上升沿个数） |
| `12 + 13*(n-1)` | `UINT` | `uiSCB_VSSnXThisTimeHrx` | 本周期耗时高 16 位（µs） |
| `14 + 13*(n-1)` | `DINT` | `diSCB_VSSnXThisTimeLrx` | 本周期耗时低 32 位（µs） |
| `57` | `USINT` | `usSCB_errflag` | 错误标识：`0` 无错误；`1` 帧头错；`2/4` 空滑错；`3` 有效位错；`5` 轮径超时；`6` 写 Flash 错；`7` 轮径失败；`8` CRC 错 |
| `58` | `USINT` | `usSCB_VersionH` | 版本高字节 |
| `59` | `USINT` | `usSCB_VersionL` | 版本低字节 |
| `60` | `UDINT` | `udSCB_CRCrx` | CRC32（覆盖偏移 `0..59`） |

**轮速物理换算**：

- 由物理模型角速度 $\omega_n$（rad/s）转 SCB 转速原值：
  $$\text{raw\_rspd}_n = \text{round}\left(\frac{\omega_n}{2\pi} \times 1000\right)$$
- 由 SCB 转速原值与轮径 $D_n$（单位 0.1 mm，即 $D_n \times 10^{-4}\text{ m}$）反算轮缘线速度：
  $$u_n = \left(\text{raw\_rspd}_n \times 0.001\right) \times \pi \times \left(D_n \times 10^{-4}\right)\ \text{m/s}$$

### 2.2 `PUB_SCB`（VCU → SCB，ComId `20810`，数据长度 21 字节）

| 偏移 | 类型 | 字段名 | 单位 / 编码说明 |
| --- | --- | --- | --- |
| `0` | `USINT` | `usSCB_HEADERtx` | 固定帧头 `0x74` |
| `1` | `USINT` | `usSCB_SDUIDtx` | SDU 编号（同上） |
| `2` | `UINT` | `usSCB_cyctx` | 周期号，每周期 +1 |
| `4` | `USINT` | `usSCB_DataVldtx` | `bit0..3`：速传 1–4 轮径设置有效性（`1`=有效） |
| `5, 7, 9, 11` | `UINT` | `usSCB_VSS1Whel1..4dtx` | 速传 1–4 轮径设置，**`1 = 1 mm`** |
| `13` | `UINT` | `usSCB_SPeedtx` | 列车参考车速，**`1 = 0.01 km/h`** |
| `15` | `USINT` | `usSCB_SignalVldtx` | 信号有效：`0x55`=有效，`0xAA`=无效 |
| `16` | `USINT` | `usSCB_SlipSlidetx` | 空滑标志：`0x55`=有空转/滑行，`0xAA`=无，`0x00`=默认 |
| `17` | `UDINT` | `usSCB_CRCtx` | CRC32（覆盖偏移 `0..16`） |

---

## 3. 制动控制模块协议（BMC）

### 3.1 `PUB_BMC1`（VCU → BMC，ComId `21301`，数据长度 51 字节）

单包含 4 轴设定值与防滑调节指令：

| 偏移 | 类型 | 字段名 | 单位 / 编码说明 |
| --- | --- | --- | --- |
| `0` | `UINT` | `uiBMC_TCMSLifeSigntx` | 生命信号 |
| `2.0` | `BOOL` | `xBMC_TrainRefSpdtx` | 列车参考速度有效位 |
| `2.2` | `BOOL` | `xBMC_BrkCmdtx` | 制动指令有效位 |
| `2.3`–`2.6` | `BOOL` | `xBMC_Ax1..4BrkSetValtx` | 1–4 轴制动力设定值有效位 |
| `3` | `UINT` | `uiBMC_RefSpeedtx` | 参考速度（`0.01 km/h`） |
| **`5, 7, 9, 11`** | **`UINT`** | **`uiBMC_Ax1..4BrkSetValtx`** | **1–4 轴制动力设定值，已确认 `1 = 0.1 kN`（100 N）** |
| `13.5` / `13.6` | `BOOL` | `xBMC_HoldBrkRelCmdtx` / `ApCmdtx` | 保持制动施加 / 缓解指令 |
| `13.7` / `14.0`–`14.7` | `BOOL` | `xBMC_EmergBrkTest...` | 紧急制动试验有效及各轴施加/缓解试验 |
| `15.0`–`15.3` | `BOOL` | `xAxSlipFlag1..4tx` | 1–4 轴滑行指示 |
| `15.4`–`15.7` | `BOOL` | `xAxSlipRecover1..4tx` | 1–4 轴滑行恢复指示 |
| `16.0`–`16.3` | `BOOL` | `xAcHvyFlag1..4tx` | 1–4 轴重度滑行指示 |
| `16.4`–`16.7` | `BOOL` | `xAxVld1..4tx` | 1–4 轴速度有效指示 |
| **`17, 19, 21, 23`** | **`UINT`** | **`usAx1..4tx`** | **1–4 轴实际输出制动力比例 `0..100`（`100`=满制动，`0`=全缓解）** |
| `25.0` | `BOOL` | `xAllAxSliptx` | 所有轴滑行标志 |
| `26, 28, 30, 32` | `UINT` | `usAxSlpRate1..4tx` | 1–4 轴滑移率 |
| `34, 36, 38, 40` | `UINT` | `usAxDec1..4` | 1–4 轴瞬时减速度 |
| `42, 44, 46, 48` | `UINT` | `usAxSmDec1..4` | 1–4 轴平滑减速度 |
| `50.0`–`50.3` | `BOOL` | `xDecInstSlip1..4` | 1–4 轴瞬时减速度差滑行标志 |
| `50.4`–`50.7` | `BOOL` | `xDecSmSlip1..4` | 1–4 轴平滑减速度差滑行标志 |

> [!IMPORTANT]
> **量纲差异提醒（10 倍）**：已确认 `PUB_BMC1` 下发设定值 `uiBMC_AxnBrkSetValtx` 单位为 **`0.1 kN`（100 N）**，而 `SUB_BMCn` 上报的 `uiBMCn_BrkForceActrx` 与 `uiBMCn_BrkForceFbkrx` 点表定义为 **`0.01 kN`（10 N）**。另外 `FB60_02_WSPCtrl` 内部 `uiBrkSetVal1..4` 按 `0.01 kN` 参与容差比较，协议适配层和 PLC 接入时必须统一换算到 N/kN，切勿直接按原值相减。

> [!NOTE]
> **`usAx1..4tx` 的语义**：在 `FB60_02_WSPCtrl.st` 中，`usAx` 表示**当前施加的制动力保留比例**（`100` = 满制动，`0` = 全缓解）。因此单轴经防滑调制后的目标制动力为：
> $$F_{\text{target},n} = \left(\text{uiBMC\_AxnBrkSetValtx} \times 100\ \text{N}\right) \times \frac{\text{usAx}_n}{100}$$

### 3.2 `SUB_BMC1..4`（BMCn → VCU，ComId `11301`–`11304`，数据长度 98 字节）

4 轴独立上报，结构完全相同：

| 偏移 | 类型 | 字段名 | 单位 / 编码说明 |
| --- | --- | --- | --- |
| `0` | `UINT` | `uiBMCn_LifeSignrx` | 生命信号 |
| `2` / `3` | `USINT` | `usBMCn_VersionHighrx` / `Lowrx` | BMC 版本高/低字节 |
| `6.0` | `BOOL` | `xBMCn_BrkActValrx` | 制动实际值有效：`1`=有效 |
| `6.1` | `BOOL` | `xBMCn_BrkCmdFbkrx` | 制动指令反馈：`1`=有效 |
| `6.2` / `6.3` | `BOOL` | `xBMCn_HoldBrkApFbkrx` / `RelFbkrx` | 保持制动施加/缓解指令反馈 |
| `6.6` / `6.7` | `BOOL` | `xBMCn_EmergTracFbkrx` / `ZeroSpdFbkrx` | 紧急牵引 / 零速列车线反馈 |
| `7.0` | `BOOL` | `xBMCn_OperatFailure` | BMC 运行故障 |
| `7.3`–`7.7` | `BOOL` | 制动/紧急/保持/停放状态 | 1=施加/缓解 |
| `8.1` / `8.2` / `8.3` | `BOOL` | `Sliding` / `BrkIsolated` / `BrkNotRel` | 重度滑行 / 制动隔离 / 制动不缓解 |
| `8.5` / `8.6` | `BOOL` | `AntiSlipAct` / `AntiSlipOff` | 防滑控制激活 / 防滑已切除 |
| `9.0`–`9.7` | `BOOL` | 自检、电制动切除、LCU 通信故障、紧急试验 | 状态与故障位 |
| **`10`** | **`UINT`** | **`uiBMCn_BrkForceActrx`** | **制动力实际值，`1 = 0.01 kN`（10 N）** |
| **`14`** | **`UINT`** | **`uiBMCn_BrkForceFbkrx`** | **制动力设定值反馈（逐周期跟随实际执行力），`1 = 0.01 kN`（10 N）** |
| `16`–`97` | — | `Reserved13..54` | 预留字节 |

---

## 4. VCU 防滑闭环逻辑（`FB60_02_WSPCtrl` 对齐要点）

1. **周期与判据**：调用周期默认 `30 ms`；速度差进入阈值 `5 km/h`（138.9 cm/s）、退出阈值 `1 km/h`（27.78 cm/s）、最小使能速度 `3 km/h`（83.3 cm/s）；滑移率预警 `0.05`、动作 `0.08`、滞回 `0.02`。
2. **三级减力序列**：滑行触发后依次将 `usAx` 降至 `50`（减力 50%）→ `30`（减力 70%）→ `0`（全缓解），每级保持 `udHoldMs = 150 ms`。
3. **重度滑行与 BMC 设定值反馈闭环**：三级缓解后仍滑行进入重度滑行，`usAx = 0`；等待 `|BrkForceFbk - targetForce| <= rBrkFbTol`（确认 BMC 执行到位）并持续 `udHvyRptMs = 1000 ms` 后，才转入恢复阶段。
4. **逐步恢复**：未滑行（或重度恢复）且参考速度 ≥ `10 km/h`（`rWSPRestartSpeed`）时，每 `udRestartMs = 150 ms` 将 `usAx` 增加 `25%`，直至 `100%`。

---

## 5. 与仿真服务的映射关系

| 仿真模块 | 对应真实对象 | 说明 |
| --- | --- | --- |
| `server/trdp-protocol.mjs` | `SUB_SCB` / `PUB_SCB` / `PUB_BMC1` / `SUB_BMC1..4` | 二进制编解码、量纲换算（`0.1 kN` / `0.01 kN` / `0.001 rev/s` / `0.1 mm`）与 CRC32 |
| `server/scb-bmc-bridge.mjs` | SCB 测速板 + BMC1–4 仿真对端 | 独立维护 SCB 与 BMC 通道周期（默认 30 ms）、超时（90 ms）与收发计数，模拟 BMC 反馈 `BrkForceAct` / `BrkForceFbk` |
| `src/demo-board.mjs` (`wsp` 模式) | VCU 防滑控制块 `FB60_02_WSPCtrl` | 输出每轴保留比例 `usAx1..4`（0–100%），支持三级减力、重度滑行等待 BMC 反馈容差及逐步增力恢复 |
| `server/protocol.mjs` (JSON v2) | 桌面原型 JSON 通道 | 保留向下兼容，支持在软件/硬件联调间平滑过渡 |
