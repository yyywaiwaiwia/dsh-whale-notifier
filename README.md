# dsh-whale-notifier

> 本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。

DeepSeek Harness 任务完成提醒插件。一轮任务结束时，屏幕右下角滑出一张纯白卡片：左边斜贴一枚鲸娘贴纸，右边是任务名和耗时。成功是开心鲸娘，出错是扶额晕头鲸娘；长任务名自动横向滚动，多张卡片自动往上叠而不重叠。点一下卡片会跳回对应会话并把 DSH 窗口拉到前台。

**一句话价值**：装上它，长任务在后台跑完时用一张会跳回会话的鲸娘贴纸卡片提醒你，不用一直盯着窗口。

> **仅支持 Windows 桌面版**。渲染用 PowerShell + WPF；缺少 WPF 时自动退回系统 toast。

## 安装

DSH 社区插件市场收录后，可在「插件中心」搜索 `dsh-whale-notifier` 一键安装。命令行安装：

```bash
dsh plugin --profile web add dsh-whale-notifier
```

安装后在 **Plugins** 里启用 `task-notifier` 这一行，重启一次 DSH 以加载点击跳会话的宿主路由（插件热重载不换模块代）。

## 什么时候会弹

| 结束原因 | 行为 |
|---|---|
| `completed` 正常结束 | 弹（开心鲸娘） |
| `error` 出错 | 弹（晕头鲸娘，不受最短时长限制） |
| `ask_user_question` 向你提问 | 弹蓝色 info 卡（只提醒不抢答） |
| `max-tokens` / `blocked` | 默认静默，可在配置里打开 |
| `aborted` / `interrupted` / `forked` | 始终静默 |
| 子代理完成 | 默认不弹（可设 `notifySubagents: true`） |
| 用时短于 `minDurationMs` | 静默（error 例外） |

## 配置

写在 `cordis.patch.yml` 的 `config:` 里：

```yaml
- insert:
    - id: task-notifier
      name: 'dsh-whale-notifier'
      config:
        style: card               # card=贴纸卡片；toast=系统通知
        holdMs: 5200              # 卡片停留毫秒（<1200 会钳回 5200）
        jumpOnClick: true         # 点卡片跳到对应会话
        sound: true               # 出现时播提示音
        minDurationMs: 5000       # 短于此时长不提醒（error 例外）
        notifySubagents: false
        notifyOnQuestion: true
        notifyOnError: true
        notifyOnMaxTokens: false
        notifyOnBlocked: false
        maxTitleChars: 16
        maxStatusChars: 80
        replayWindowMs: 60000
        minNotifyIntervalMs: 1500
        appId: com.deepseek.dsh
        powershellPath: ''        # 留空用系统自带 Windows PowerShell
```

完整配置说明见 [docs/DETAIL.md](docs/DETAIL.md)。

## 实现与素材

- 卡片由独立的 PowerShell/WPF 进程绘制，不改动 DSH 自身文件，不写注册表；只在 `%TEMP%\dsh-task-notifier\` 下放几个临时文件（槽位、点击队列、诊断日志）。
- 鲸娘贴纸为本项目自生成图（本地 ComfyUI 图生图 + 自写去白底脚本），未引用第三方表情包素材。
- 提示音 `assets/chime.wav` 为 2.7 秒单声道音效。

## 兼容与分类

- 能力分类：会话与消息 `session` / 通知与提醒
- 兼容：DSH >= 0.2.0-rc.5，Node.js >= 20；仅 Windows 桌面版（需 WPF，缺失时退回系统 toast）
- 权限：只读任务结束事件、在临时目录写少量状态文件；无外部网络服务
- 已知限制：macOS / Linux 下不弹卡片

## 开发

```bash
npm run check   # 语法检查
npm test        # 38 项冒烟测试
```

## License

MIT
