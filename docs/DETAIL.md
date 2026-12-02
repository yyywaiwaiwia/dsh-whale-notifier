# 任务完成提醒（鲸娘贴纸卡片版）

一轮任务结束时，屏幕右下角滑出一张**纯白卡片**：左边斜贴着一枚鲸娘贴纸，右边是任务名和耗时。

## 卡片长这样

- **尺寸**：400 × 128 DIP，圆角 18，纯白底 + `#E4E8F0` 细边 + 柔和投影
- **贴纸**：116 × 116 的白色圆角底座，里面 110 × 110 的贴纸，逆时针歪 7°
- **任务名**：15px SemiBold；取会话标题，太长时先在分隔处缩写加「…」，缩不了就横向来回滚动（只在这种情况下才出现右缘 18px 渐隐，短标题不会被淡化）
- **状态行**：12px，`已完成 · 用时 42 秒`；出错是 `出错 · <错误信息> · 用时 …`；宽度上限 232，超了用省略号
- **表情**：成功是开心鲸娘，出错是扶额晕头鲸娘

## 动画

| 阶段 | 时长 | 动作 |
|---|---|---|
| 入场 | 380ms | 卡片从 92% 弹到 100%（带回弹），同时从右侧滑入 36px、淡入；贴纸从 −26° 拧到 −7° |
| 停留 | `holdMs`（默认 5.2s） | 卡片静止；长任务名左右来回滚动（完整走完一遍约 4.2s） |
| 出场 | 260ms | 淡出、缩小 3%、右移 26px |

点卡片会**跳到对应会话**（见下）并立刻关掉卡片。多张卡片同时出现时会逐层往上叠（最多 4 层，靠 `%TEMP%\dsh-task-notifier\slots.json` 里的 PID + 过期时间来占位，进程挂掉后槽位自动失效）。

## 什么时候会弹

| 结束原因 | 默认行为 |
|---|---|
| `completed` 正常结束 | 弹（开心鲸娘） |
| `error` 出错 | 弹（晕头鲸娘）；**不受 `minDurationMs` 限制**，秒失败的也提醒 |
| `max-tokens` 输出被截断 | 静默（`notifyOnMaxTokens: true` 打开，蓝点） |
| `blocked` 任务被拦截 | 静默（`notifyOnBlocked: true` 打开，蓝点） |
| `aborted`、`interrupted`、`forked` | 始终静默 |
| Agent 向你提问（`ask_user_question`，包括截图里那种确认选择卡） | 弹一张蓝色 info 卡（标题=会话名，状态行=问题标题/正文，点击跳回提问会话）；`notifyOnQuestion: false` 可关。通过 `user-questions/request` waterfall 事件观察，**只弹卡不抢答**，官方 UI 回答器照常工作 |
| 子代理（后台委派任务） | **默认不弹**：子任务完成 ≠ 会话完成，避免误导；确需提醒可设 `notifySubagents: true` 开启（此时走 `subagent/end` 生命周期事件，状态行标「子代理」） |
| 别的会话完成但 `turn/end` 记录没到（agent 上下文重挂） | 由宿主实时总线兜底：`agent/status` 的 running→idle 边沿弹「已完成」，`agent/error` 弹「出错」；同一会话 30s 内已弹过卡的会被跳过，不会叠两张 |
| 用时短于 `minDurationMs` | 静默（仅对非 error） |
| 同会话两次提醒间隔小于 `minNotifyIntervalMs` | 丢弃后一次 |
| 日志时间早于 `replayWindowMs` 的 `turn/end` | 忽略，避免恢复旧会话时弹过期提醒 |

## 配置

```yaml
- id: task-notifier
  config:
    style: card               # card=贴纸卡片；toast=系统通知
    holdMs: 5200              # 卡片停留时间（毫秒，低于 1200 会被钳回 5200）
    jumpOnClick: true         # 点卡片跳到对应会话；false 则只关闭卡片
    sound: true               # 卡片出现时播一声提示音
    minDurationMs: 5000       # 短于这个毫秒数的任务不提醒（error 例外）
    notifySubagents: false       # 子任务完成不弹卡（≠ 会话完成）；设 true 可开启
    notifyOnQuestion: true      # agent 提问时弹蓝色 info 卡（只提醒不抢答）
    notifyOnError: true
    notifyOnMaxTokens: false
    notifyOnBlocked: false
    maxTitleChars: 16         # 尝试缩写的长度上限
    maxStatusChars: 80        # 状态行长度上限
    replayWindowMs: 60000
    minNotifyIntervalMs: 1500
    appId: com.deepseek.dsh    # toast/兜底用的 AppUserModelID
    powershellPath: ''         # 留空用系统自带 Windows PowerShell
```

布尔项写 `true` / `false` / `"yes"` / `"off"` 都认；数字项写字符串会被转成数字，越界会钳到边界值而不是静默回落默认。

## 实现

- 渲染用 WPF：400×128 纯白圆角卡（无渐变、无浅蓝底），贴纸直接压在卡片上；贴纸是 512×512 PNG（`assets/whale-happy.png` 完成任务 / `assets/whale-dizzy.png` 出错），由本地 ComfyUI（Qwen-Image-Edit 2511，adult2 提示词）图生图生成，再用 `imagegen\sticker.py` 去白底——只抠与画面四边连通的白色，白围裙不会被挖空——并沿轮廓加 3px 淡灰裁切线 `rgb(178,187,205)` 和柔和投影。没有引用第三方表情包素材。
- 动画由 16ms 的帧定时器驱动（手动算缓动），不依赖 WPF 动画时钟，因此可复现、可测试。
- 窗口坐标取自 `SystemParameters.WorkArea`（DIP），125% / 150% 缩放下都在屏幕内，并且会被钳在可用区域内。
- 滚动距离在 `Loaded` 里用真实排版宽度（`$clip.ActualWidth`）现算，不写死像素，长标题能滚到最后一个字。
'- 卡片画不出来时（缺少 WPF、被系统策略挡住）自动退回系统 toast，不会静默失败。

## 点一下卡片会跳到那个会话

卡片是独立的 PowerShell 进程，它**不能**直接请求 DSH 的 Web 服务：那个端口在鉴权门后面，只有浏览器带着 cookie 才过得去。所以链路是两段：

1. 点击时卡片把 `{"sessionId":"…","at":<毫秒>}` 写进 `%TEMP%\dsh-task-notifier\jump.json`，然后 `SetForegroundWindow` 把 DSH 主窗口拉到前台（找不到窗口就退回 `Start-Process dsh://open`）。
2. 宿主半边注册了 `GET /dsh-task-notifier/jump`；页面里的客户端半边每 900ms 轮询一次（页面隐藏时暂停），拿到 id 就调用客户端服务 `uiWorkspace.openSession(sessionId)`，并**删掉文件**——一个点击只跳一次。超过 30s 的陈旧点击会被丢弃。

卡片和插件都不改动 DSH 自身文件，不写注册表，只额外用一个临时文件。'

## 限制

- 只支持 Windows 桌面版
- 点卡片跳会话需要重启一次 DSH 才会加载新的宿主代码（插件热重载不换模块代）
- 「任务完成」指一轮对话结束；跨多轮的目标在最后一轮结束时才提醒
- 从任务结束到卡片出现约有 1 秒 PowerShell + WPF 启动开销