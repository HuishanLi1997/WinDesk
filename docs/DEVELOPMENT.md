# WinDesk 开发指南

WinDesk 1.4 由 Manifest V3 扩展和一个按需启动的 Windows 本机组件组成。浏览器负责图表、筛选、交互确认与本地变更记录。Windows 组件读取系统状态，执行用户选定的操作。

## 从源码运行

在 Windows 10/11 桌面电脑上准备 Edge 或 Chrome，以及系统的 .NET Framework 4.x 编译器。扩展直接加载静态 HTML、CSS 和 JavaScript，无需安装前端依赖。

1. 克隆或下载仓库，将项目保存在固定目录。使用平时运行浏览器的 Windows 账户双击仓库根目录的 `install.cmd`。
2. 安装程序优先使用 `%SystemRoot%\Microsoft.NET\Framework64\v4.0.30319\csc.exe`，其次尝试对应的 `Framework` 路径。它将 native 目录中的 C# 源文件编译成 AnyCPU 程序，再将 `WinDeskHost.exe` 和 `host.json` 放入 `%LOCALAPPDATA%\WinDesk\NativeHost`。
3. 在 `edge://extensions` 或 `chrome://extensions` 开启开发者模式，加载仓库中的 `extension` 文件夹。在浏览器工具栏打开 WinDesk。
4. 编辑扩展后，从扩展管理页点击重新加载，关闭旧工作台并重新打开。编辑 C# 后，先关闭工作台，再运行一次 `install.cmd`。编译器错误直接显示在安装窗口。

## 代码入口

| 文件 | 主要职责 |
| --- | --- |
| `extension/manifest.json`、`background.js` | 扩展权限、稳定的扩展 ID、工具栏入口 |
| `extension/desk.html`、`desk.css`、`appearance.js` | 工作台结构、响应式布局、图标和主题 |
| `extension/desk.js`、`dashboard.js` | 并行刷新各类清单、页面导航、采样点、资源卡、曲线及任务日历 |
| `extension/resources.js` | 按可执行文件归组进程，显示关联证据、性能和磁盘扫描结果 |
| `extension/actions.js`、`history.js` | 操作确认、授权后的单次重试、读回验证、基线比较与恢复设置 |
| `extension/native.js` | 建立 Native Messaging 端口、汇总分批结果、处理超时或断连 |
| `native/Host.cs`、`native/Inventory.cs` | 消息协议、任务计划程序 COM、服务清单与控制、进程和设备采样 |
| `extension/deep-storage.js`、`native/DeepStorage.cs` | 全卷流式扫描、目录索引、分类和分页读取 |
| `extension/cpu-sampling.js` | 使用相邻主机时间戳和原始计数计算全机及进程 CPU，校验间隔和进程身份 |
| `native/Creation.cs`、`native/StorageScan.cs` | Windows 创建向导、工作日提醒、限时目录扫描及清理建议 |

仪表盘可见时约每 5 秒采集一次，内存中保留至多 60 个采样点。每个点保存当时 CPU 可读且占用最高的 12 个应用。修改图表时应使用所选采样点的应用列表，避免把旧峰值和新进程混在一起。日历按启用任务的 `next` 排列。事件触发任务可能没有可显示的日期。

## 一次浏览器请求如何完成

`nativeRequest()` 为每个请求调用 `chrome.runtime.connectNative("local.windesk.manager")`。浏览器创建本机进程，通过标准输入和标准输出交换消息。每帧先写四字节小端长度，再写 UTF-8 JSON 正文。普通请求正文上限为 64 KiB，读取深层目录的 deepFiles 请求上限为 256 KiB，单帧输出最多 1 MiB。调试日志可写标准错误，标准输出仅承载协议帧。

| 请求 | 参数与响应 |
| --- | --- |
| `list` | `kind` 接受 `service`、`task`、`process` 或 `device`。服务和任务使用内部服务名和完整任务路径标识，设备结果含系统和卷两类行。 |
| `diskScan` | `kind: "device"`，`id` 为选中的本地固定卷标识。返回目录分组及扫描范围。 |
| `cleanupAdvice` | `kind: "device"`，`id` 为本地固定卷标识。每行含 `kind: "cleanup"`、`category`、`path`、`bytes`、`count`、`partial` 和 `examples`。大小或数量未知时使用 `null`。 |
| `deepScan` | 设备清单完成帧中 `supportsDeepScan` 为真时可用。发送设备及卷标识，消费 `progress` 和目录聚合行 `deepFolder`。根相对路径为空字符串，取消时断开端口。 |
| `deepFiles` | 传入同卷相对目录 `path` 和可选的上一页末尾文件名 `after`。返回至多 100 个直属文件的元数据、分类和分页状态。 |
| `act` | `kind` 为任务或服务，`id` 为目标标识，`action` 为支持的操作。扩展确认具体目标及影响后才发出写请求。 |
| `createDialog` | 打开本机任务或服务向导。向导由用户选择程序或填写提醒、核对账户与运行方式后提交。成功时终止帧附 `createdId`，取消时可以为空。 |

扩展自动在请求中加入字符串字段 `version: "1"`。主机可以先发送多条 `type: "rows"`，最后用 `type: "done"` 返回设备名、跳过数量与数字 `apiLevel: 2`。失败以 `type: "error"` 携带 `code` 和 `message`；其中 `access` 表示权限不足，`cancel` 表示授权已取消。上述两个版本字段与扩展发布版本分别维护。[协议实现](../extension/native.js) · [主机分派入口](../native/Host.cs)

读取设备清单时，1.3 主机在完成帧中附带布尔值 `supportsCleanup: true`。扩展依据此字段启用清理分析，旧主机可以继续提供原有功能。清理请求接受清单中的卷标识，候选目录由本机组件解析。临时文件与下载大文件使用元数据筛选，回收站使用 Windows Shell 接口，旧版 Windows 安装由系统存储设置核实可清理大小。

临时与下载目录分别以 30,000 项或 4 秒为枚举上限。目录联接、离线文件以及无法读取的项目会触发部分结果。Windows 集成测试会运行安装脚本，通过正式通信协议验证临时文件年龄、目录联接、只读行为与请求参数。可在已安装本机组件的 Windows 开发机上从源码仓库运行 `python tests/storage_cleanup.py`。[Windows 测试记录](https://github.com/HuishanLi1997/WinDesk/actions/workflows/storage-cleanup.yml)

1.4 首次读取设备/进程时原生组件测量约 1 秒。连续请求可以传字符串 `sample: "counter"`，页面按单调时间对累积计数取差值，跨过太长间隔时重新采样。进程按 PID 与启动时间配对，再按逻辑处理器数归一化。整机指标的读数来自 Windows CPU 时间计数，大于 64 个逻辑处理器时使用覆盖所有组的 Processor Information 计数器。频率相关的 CPU Utility 在可用时单独显示。

## 只读联调与冒烟检查

以下步骤读取设备状态，可在修改界面后直接执行。首次打开会在当前浏览器配置中写入基线。

1. 打开 WinDesk，点击「刷新」。确认设备名已经出现，资源卡数值及任务日期来自当前设备。若显示部分可用，留意顶部具体失败的类别。
2. 在 **WinDesk 扩展页面** 打开开发者工具，在 Console 中运行以下表达式，核对浏览器已连通当前用户的本机组件。

   ```javascript
   const reply = await nativeRequest({ op: "list", kind: "device" });
   console.table(reply.rows);
   console.log(reply.machine, reply.apiLevel, reply.skipped);
   ```

   正常响应有设备名、数字 `2` 和至少一条 `kind: "system"` 的记录。磁盘按 `kind: "drive"` 返回。CPU 或吞吐量暂不可读时，界面可显示占位符。
3. 保持仪表盘处于前台约 15 秒，切换 1/5 分钟范围，点击「查看峰值」，再打开一个应用。核对采样时间、路径、PID 与 CPU 排名，使用方向键测试曲线选点。
4. 打开计划任务或服务详情，核对标识、触发条件或启动方式。点进一项操作的确认页后选择取消。创建流程也可以在 Windows 向导中直接取消。返回后确认目标状态保持原值。
5. 切换主题，重新加载工作台，检查主题保持。缩窄浏览器窗口，使用顶部页面选择器分别打开系统服务、性能与存储页。

需要验证实际写入时，可选择自己专门创建、尚未运行的测试任务。记录原启用状态后，通过页面禁用任务，等待读回，进入「设备变更」恢复原设置，再用 Windows 任务计划程序检查最终状态。对权限不足、取消 UAC 和读回前断连分别检查操作记录。已提交但无法核实的请求应显示待核实，避免对同一目标自动重复执行。

## 存储与判断依据

- 主题和收藏保存在 `chrome.storage.local`，变更基线和操作记录还按设备名区分。历史写入使用浏览器的 Web Locks 协调多个页面。首次观察建立基线，部分读取会合并已见项目，保留未读项目的上次状态。
- 磁盘可用空间相对上次已记值变化至少 1 GiB 时记录。常规保留 200 条观测变化、100 条已结束操作，以及仍在核对的操作。时间戳对应观测时刻。
- 恢复仅适用于已核实且身份与设置仍吻合的任务启用状态和服务启动类型。启动、运行、停止等瞬时操作会留下记录。
- 应用关联主要依据程序路径，以及服务宿主的 PID 和进程启动时间。文件版本中的公司字段用于展示与推断。将“配置指向这个程序”与“本次实例如何启动”分别呈现。
- WinDesk 记录自行注册的服务名和路径到当前 Windows 账户的 `HKCU\Software\WinDesk\ServiceRegistrations`。日常读取遵循当前账户权限。服务创建默认使用 LocalService 账户、手动启动。

## 排查本机连接

| 现象 | 检查方法 |
| --- | --- |
| 找不到本机主机 | 确认使用安装组件时的 Windows 账户，查看 `%LOCALAPPDATA%\WinDesk\NativeHost` 的两个文件。安装脚本为 Edge 和 Chrome 分别写入 HKCU 下的 32 位 NativeMessagingHosts 注册表视图。 |
| 提示扩展无权连接 | 在扩展管理页核对 ID 为 `fdmiodpeccglicekolpejijjoajnfhmc`。核对扩展 manifest 的 `key`、主机清单的 `allowed_origins` 和 C# 入口中的 `Origin`。 |
| 组件版本不匹配 | 使用当前仓库的安装脚本重新编译主机，重新加载扩展，再执行上面的设备读取检查。 |
| 可以读取，但操作被拒绝 | 打开具体目标的确认页，核对对象和 Windows 返回的消息。需要额外权限时由用户选择请求 Windows 授权，系统保护策略仍可能拒绝操作。 |

真实 Windows 上的 COM、WMI、服务控制管理器与 UAC 行为需要在目标 Windows 环境核验。测试主机适合复现空清单、部分结果、权限错误、取消及协议中断等界面路径。
