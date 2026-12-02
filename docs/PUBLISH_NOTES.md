# 发布记录与踩坑备忘（2026-12-02）

> 本文记录 `dsh-whale-notifier` 从本地插件到发布上线的完整过程，供以后复用或复查。

## 一、最终发布结果

| 项目 | 地址 / 状态 |
|---|---|
| npm 包 | `dsh-whale-notifier@1.0.1`（latest）— https://www.npmjs.com/package/dsh-whale-notifier |
| npm 账号 | `feiyufeiyufeiyu`（未开 2FA） |
| GitHub 仓库 | https://github.com/yyywaiwaiwia/dsh-whale-notifier （公开，11 个 topics 含 `dsh-plugin`） |
| 市场审核 Issue | https://github.com/dshplugin/dsh-plugin-hub/issues/1006 （已提交，待人工审核） |
| 安装命令 | `dsh plugin --profile web add dsh-whale-notifier` |
| 原始插件 | `@local/dsh-task-notifier` v1.1.24，link 安装于 `C:\Users\yyww520\Documents\deepseek-harness\default-workspace\dsh-task-notifier` |

## 二、改名与改造决策

- 原名 `dsh-task-notifier` 在 npm 和 GitHub 均已被占用（已有 MoRanYue、@polunzh、yuan-source-666 三个同类插件），故改名 `dsh-whale-notifier`，突出"鲸娘贴纸卡片"差异化。
- 发布目录是从原插件完整复制的 `dsh-whale-notifier-publish`，原 link 插件不受影响。
- 改动清单：
  - `package.json`：name/version/description/keywords/homepage/bugs/repository/author/license/engines/files 全部补齐。
  - `cordis.patch.yml`：`name: '@local/dsh-task-notifier'` → `'dsh-whale-notifier'`（id 仍 `task-notifier`）。
  - `client.js:2`：`id: '@local/dsh-task-notifier'` → `'dsh-whale-notifier'`。
  - 新增 `LICENSE`（MIT）、`README.md`。
  - 验证：`npm run check` 通过、`npm test` 38/38、19 个 keywords 含 `dsh-plugin`。

## 三、踩坑记录（重点，以后少走弯路）

### 1. npm publish 的 2FA / granular token 坑（耗时最长）

现象：`npm login --browser` 能登录（`npm whoami` 正常），但 `npm publish` 一律 403：
`Two-factor authentication or granular access token with bypass 2fa enabled is required to publish packages.`

根因与排查过程：
- 账号 `feiyufeiyufeiyu` 自身没开 2FA（`npm profile get` 显示 `two-factor auth: disabled`），但 npm 现在**强制要求发布凭证必须是支持 bypass 2FA 的 granular token**，浏览器登录的普通 token 不行。
- 连生成 3 个 granular token 才成功，逐个坑：
  1. 第 1 个（dsh）：只勾了 read → `bypass_2fa=false` + 只读，publish 报 404（权限不足被伪装成 404）。
  2. 第 2 个（dsh1/oeLD）：改成 read-write 但**没勾 bypass 2FA**，且 IP 白名单填了 `16.76.122.248/32`；期间宽带 IP 变成 `54.238.234.202`，白名单失配 → whoami 403。
  3. 第 3 个（dsh2/70iD）：read-write + **勾选 Bypass 2FA** + **不填任何 IP 限制** → 发布成功。
- 诊断手段（很有用，记下来）：
  - `node -e "https.get('https://registry.npmjs.org/-/whoami',{headers:{'Authorization':'Bearer TOKEN'}},...)"` 看 token 是否有效（200 = 有效，403 = 无效）。
  - 用 login token 查 `https://registry.npmjs.org/-/npm/v1/tokens` 可看到每个 token 的 `bypass_2fa`、`permissions`、`cidr` 字段。
  - 发布时用临时 `.npmrc`：`//registry.npmjs.org/:_authToken=<TOKEN>` 放在包目录，比命令行参数可靠。
- **结论/复用配方**：新建 granular token 必须同时满足 ①Read and write ②勾 Bypass 2FA ③CIDR 留空（动态 IP 千万别填白名单）。90 天过期只影响登录/发布，已发布的包永久有效。

### 2. GitHub git push 443 连不上，改用 Contents API

现象：`git push` 反复 `Failed to connect to github.com port 443` / `Recv failure: Connection was reset`（无代理配置，`Invoke-WebRequest https://github.com` 却返回 200）。带 token URL 直推也失败。

解法：用 GitHub Contents API 逐文件 PUT（`PUT /repos/{owner}/{repo}/contents/{path}`，base64 content + message + branch），16 个文件全部写入。注意：空仓库不能直接建 blob（409 Git Repository is empty），但 Contents API 可以直接写首个文件。
- 后续更新文件时需先 `GET .../contents/{path}` 拿当前 `sha`，PUT 时带上。
- GitHub token 一律从 `git credential fill` 动态读取，不硬编码。

### 3. npm 首次发布异步延迟 + 占位包

- `npm publish` 返回 `+ dsh-whale-notifier@1.0.0`，但 registry 的 `latest` 一度停在 `0.0.0-stage`（描述 "Temporary package placeholder for staged publishing"，这是 npm 的占位机制）。
- 轮询约 2 分钟（约 8 次 × 15s）后 `latest` 才变成 1.0.0。以后发布后不要立刻判断失败，耐心等同步。
- 复查命令：`npm view dsh-whale-notifier version`，或 `https://registry.npmjs.org/dsh-whale-notifier/latest?t=<时间戳>` 加 cache-bust。

### 4. DSH 插件市场收录不是自动的

- `dsh-plugin` 市场（dshplugin/dsh-plugin-hub，站 dsh-plugin.org）虽索引 27000+ 插件，但**收录需主动提 Issue 审核**，不是发 npm 就自动进。
- 硬性要求（https://dsh-plugin.org/zh/submit）：
  1. 仓库公开
  2. GitHub topic `dsh-plugin`
  3. README 必须含收录声明："本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。"
  4. README 含安装命令 `dsh plugin --profile web add <包名>`
  5. 根目录有 package.json，插件导出 `apply(ctx)`
- 因此流程是：发 npm → 补 README 声明 → 升版本重发（1.0.0 → 1.0.1）→ 同步 GitHub → 提 Issue。

## 四、收益结论

- 直接金钱收益≈0：npm、插件市场、GitHub 均无付费/打赏机制。
- 真实价值：个人作品集/面试加分、npm 下载量可见指标、社区影响力（鲸娘贴纸差异化辨识度）、走通"改造→测试→发 npm→进市场"整条发布链的练手。

## 五、复查清单（过几天可做）

- [ ] Issue #1006 是否审核通过（https://github.com/dshplugin/dsh-plugin-hub/issues/1006）
- [ ] 插件是否出现在 https://dsh-plugin.org/zh/plugins 目录
- [ ] `npm view dsh-whale-notifier version` 是否仍为 1.0.1
- [ ] granular token `dsh2` 是否到期（90 天，约 2027-03-02；到期后重新生成即可，不影响已发布包）
