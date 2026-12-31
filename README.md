# dsh-qq-relay-plus

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)

> 非腾讯官方的社区修改版（fork）。基于 [`@tencent-connect/dsh-qqbot`](https://github.com/tencent-connect/dsh-qqbot) 0.5.6 修改，遵循 MIT 许可证，详见 [LICENSE](./LICENSE)、[NOTICE.md](./NOTICE.md) 与 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。

基于 [deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) (dsh) 的 QQ Bot 插件，将 DeepSeek AI 助手接入 QQ 私聊与群聊，并增加 **QQ 会话中转、多会话选择、QQ 文件批次、跨对话 AI 审查、模式自动切换与 QQ Markdown 适配** 等功能。

## 安装

本仓库为包含运行产物的修改版（`lib/`、`locale/`、`assets/`），**不包含 `node_modules`，也不包含上游的 TypeScript 源码/构建脚本**。

### 方法一：AI 提示词安装（推荐）

把下面整段复制给能读写本机文件、执行命令的 AI（例如 DeepSeek Harness 内的助手）：

```text
帮我安装 DeepSeek Harness 插件 dsh-qq-relay-plus：
https://github.com/Volatile-Lq/dsh-qq-relay-plus

按仓库 README 的安装步骤装入当前 DSH profile 并启用，完成后用中文告诉我结果和需要我做的下一步。
```

> 环境说明：需要可用的 DeepSeek Harness 环境、Node.js 20.3+（`package.json` 的 `engines.node`）以及 pnpm 或 npm；仓库不包含 `node_modules`，依赖需在安装时获取。首次使用需按 DSH 提示完成 QQ 机器人绑定，并在权限预设中选择「跨对话 AI 审查」。以上环境要求与检查写在提示词之外，提示词本身不包含环境检测步骤。

### 方法二：手动安装

1. 准备较新的 DeepSeek Harness（DSH）环境，Node.js 20.3+（`package.json` 的 `engines.node`），以及 pnpm 或 npm。
2. 获取本仓库后，在仓库目录安装运行时依赖：

   ```bash
   pnpm install
   # 或 npm install
   ```

   > `node_modules` 不随仓库分发；依赖各自遵循其许可证，详见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
3. 将本地目录安装到 DSH profile（可在 DSH 插件页选择本地目录/添加插件，或使用 DSH CLI）：

   ```bash
   npx @deepseek-ai/dsh plugin --profile <你的profile> add /path/to/dsh-qq-relay-github
   npx @deepseek-ai/dsh --profile <你的profile>
   ```

4. 首次使用按 DSH 设置页/终端提示完成 QQ 机器人扫码绑定，或在 profile 中配置 `appId` / `appSecret`；
5. 在 DSH 权限预设选择器中选择「跨对话 AI 审查」；
6. 在 QQ 私聊发送 `##list` 查看工作区，再用 `##<工作区名>` 进入中转。

> 本地依赖安装和 DSH profile 管理方式可能随 DSH 版本变化，具体命令可用 `npx @deepseek-ai/dsh --help` 确认。

## 架构

```
QQ 用户 → QQ WebSocket → dsh-qq-relay → ctx.agents → dsh agent loop → LLM
                                 ↑                           │
                                 └── session/event ──────────┘
                                       (assistant reply → QQ sendMarkdown)

QQ 会话 ↔ 中转记录（relay）→ 指定的 DSH 会话（可多选、可切换、可记住上次选择）
```

## 本 fork 的主要功能

### 1. QQ 会话中转

在 QQ 私聊中把消息发给 DSH 的某个会话，并把会话输出发回 QQ：

| 指令 | 作用 |
|------|------|
| `##list` / `##?`（兼容全角 `##？`） | 列出可用工作区（带会话数量） |
| `##<工作区名>` | 进入该工作区，例如 `##default-workspace`；也支持按工作区目录名匹配 |
| `##switch` / `##切换` / `##换` | 在当前工作区重新列出会话并切换（进入后可用） |
| `##main` | 退出中转回到主对话（也可用于取消待选择的编号） |

- 工作区只有一个会话时直接进入；
- 有多个会话时首次进入先退出当前会话，列出带编号的会话列表（显示会话标题、短 ID、日期、在线/运行中标记），等待回复数字后进入；
- 选择结果按「QQ 会话 + 工作区」持久化到 `~/.dsh-qqbot/relay-prefs.json`，下次 `##<工作区名>` 直接进入上次会话；
- 上次选择的会话已失效时重新列出列表并提示；
- 进入回执显示**会话名称**（拿不到标题时显示“未命名会话”），不再显示 `session-…` 短 ID；
- 中转回复前缀为引用块样式的小标题，例如 `> **#default-workspace>>**`，下方空一行再接正文；
- 切换 `##工作区`/`##main` 会丢弃未提交的 QQ 文件批次并提示丢弃数量；
- 导航指令与直接命令回执不受审查模式限制，始终可用。

<p align="center">
  <img src="./assets/readme/reply-header.jpg" width="520" alt="QQ 中转回复：引用块样式标题头">
</p>

### 2. 跨对话 AI 审查权限预设（`cross-review`）

本插件在 `cordis.patch.yml` 中声明了权限预设 **「跨对话 AI 审查」**（`cross-review`）。当某会话选择该预设时：

- 审批请求先由当前会话的模型进行 AI 预审，低风险操作直接 `allowed-once`；
- 其余审批通过 QQ 卡片请求确认，卡片第一排为「在此对话始终允许」，第二排为「允许一次 / 拒绝」；
- 点击「在此对话始终允许」后，当前请求放行，并记住该会话，后续同会话审批不再弹卡片、也不再走 AI 预审（内存授权，插件重载或 DSH 重启后清零）。

<p align="center">
  <img src="./assets/readme/cross-review-approval.jpg" width="460" alt="跨对话 AI 审查：QQ 审批确认卡片">
</p>

### 3. QQ 文件批次（`/mult` 与 `/sent`）

仅在**跨对话 AI 审查中转会话的 QQ 私聊**中生效：

- **自动收集**：先发不带文字的图片/文件时，自动进入收集模式并回复「已缓存，发送/sent 提交」，不触发模型；后续文件继续静默缓存；下一条纯文字会自动把缓存文件与文字合并成一条输入提交；
- **手动收集**：发送 `/mult` 后只收文件；期间发普通文字会提示先 `/sent`；
- `/sent`（可带附言，如 `/sent 请处理这些文件`）：一次性提交当前批次；无批次或无文件时给出提示；
- 语音消息不进入文件批次；图文同条消息不会进入自动收集；
- 群聊不支持文件批次。

<p align="center">
  <img src="./assets/readme/qq-file-batch.jpg" width="520" alt="QQ 文件批次：图片与文字合并后提交给模型">
</p>

### 4. 插话优先

在跨对话 AI 审查的中转会话中，模型运行期间收到的新 QQ 消息/文件会绕过 SDK 的排队守卫，直接进入 `handleInbound`：

- 目标正在运行：以 `steer` 补充到当前任务（文件按批次规则随下一条文字合并后插话）；
- 目标空闲：正常 `followup`；
- 普通（非跨对话 AI 审查）目标仍按原 `messageHandlingMode` 排队，不会丢弃已缓冲的旧消息。

### 5. 模式隔离（以中转目标的权限预设为准）

所有增强规则只在中转目标当前预设为「跨对话 AI 审查」时生效。切换到其他预设后：

- 中转目标不向 QQ 推送会话消息：模型回复、工具结果、轮末异常、`present` 交付文件、提问卡片等均不推送；
- `/mult`、`/sent` 被拒绝（提示仅跨对话 AI 审查中转模式可用）；
- 不再强制插话；
- 出站 QQ Markdown 规范化不执行；
- 审批卡片交还目标会话的原生通道（Web/TUI）；
- 导航指令与直接命令回执仍正常回复。

### 6. 自动模式切换

- **QQ 入站普通消息**：自动把当前 QQ 中转目标的权限预设切换为「跨对话 AI 审查」（命令与待选编号不触发；未中转的主对话不受影响）；
- **Harness 网页端人工消息**：若当前处于「跨对话 AI 审查」，自动切回该会话最近一次非审查预设；没有历史记忆时默认切回「自动审查」（`auto`）；
- 该自动恢复规则不受审查模式 gating 限制，在 `session/event` 发布结束后延迟执行切换，避免宿主禁止在事件追加期间重入 append。

### 7. QQ Markdown 适配

仅在跨对话 AI 审查中转会话的出站消息执行：

- 保留 QQ 支持的原生 Markdown：`#`/`##` 标题、加粗、斜体、删除线、链接、图片、无序/有序/嵌套列表、引用、分割线、围栏代码块、行内代码；
- **GFM 表格原样保留**，由 QQ 客户端渲染为表格卡片；表格两侧保留真正的空行；
- 三级及以下标题转为加粗行；
- 列表缩进统一为 4 空格层级并补空行；任务列表转为 `☐`/`☑`；
- 移除 `<details>`/`<summary>` 标签，`<br>` 转为空格。

<p align="center">
  <img src="./assets/readme/qq-markdown.jpg" width="300" alt="QQ Markdown 适配效果：标题、列表、表格、代码块与引用">
</p>

### 8. QQ 端密钥输入（仅跨对话 AI 审查中转私聊）

Host 的 `request_secret` 默认只在 Harness 网页显示密钥输入卡片。在**跨对话 AI 审查的中转私聊会话**中，本插件会接管该工具调用，提供 QQ 端流程：

1. **每次请求都先发风险提示卡片**（不会记住之前的确认）：说明密钥将经由 QQ 私聊发送、会经过 QQ 服务器和聊天记录，安全性低于 Harness 网页密钥卡；卡片按钮为「继续输入 / 取消」。
2. 点击「继续输入」后，才提示发送 `/secret <你的值>`（约 5 分钟内有效）；点击「取消」、发送 `/secret-cancel` 或超时都会放弃本次请求。
3. 插件在中间件中截获 `/secret` 与等待期间的普通消息，密钥值不会进入模型上下文或 DSH 会话日志；其他斜杠命令（如 `/stop`）仍按原逻辑执行。
4. 值写入 `~/.dsh-qqbot/secrets/<32 位随机名>`（目录 0700、文件 0600），模型只拿到文件路径；后续工具结果中出现的密钥原文会被替换为 `[secret]`，文件工具直接读取该密钥文件会被拒绝。
5. 临时密钥文件在回合结束时删除，取消、超时、中止或插件卸载时也会清理。

该功能仅在跨对话 AI 审查的中转私聊生效；其他模式/会话仍使用 Harness 网页端原生密钥卡片。QQ 聊天记录中的原始密钥消息需由你自行删除。

### 9. 其他改动

- 工具执行报错（`tool/result` 的 `error` / `isError`）不再推送到 QQ，错误仍保留在 DSH 会话界面/日志；成功结果仍由 `showToolResults` 开关控制；
- QQ 引用解析兜底：从 `msg_elements` / 原始消息中提取被引用原文与附件；仅有引用索引无原文时保留「引用了一条消息，但原文不可用」标记；
- QQ 提问卡片按钮显示选项编号（正文保留完整选项与描述），多题时显示「问题 1/2」进度；提问/审批的按钮与数字回答均能正确路由到当前中转目标（即使尚无主会话记录）；
- 中转回复前缀、进入会话回执使用统一的引用块小标题样式。

## 配置项

以下为插件主要配置（与上游一致；完整字段以 `lib/config.js` 为准）：

| 配置 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `appId` | string | **必填** | QQ Bot AppID（或通过 `QQBOT_APPID` 环境变量） |
| `appSecret` | string | **必填** | QQ Bot AppSecret（或通过 `QQBOT_SECRET` 环境变量） |
| `provider` | string | `deepseek-official` | LLM 提供商名称 |
| `model` | string | `deepseek-chat` | 模型名称 |
| `preset` | string | - | Agent preset id |
| `cwd` | string | `~/.dsh-qqbot/workspace` | Agent 工作目录；支持绝对路径或 `~` 开头 |
| `requireMention` | boolean | `true` | 群聊是否需要 @bot 才触发 |
| `groupPrompt` | string | - | 群聊额外 system prompt |
| `directPrompt` | string | - | 私聊额外 system prompt |
| `textChunkLimit` | number | `4500` | 单条消息最大字符数 |
| `streaming` | boolean | `true` | 是否启用流式输出（群聊始终不启用；中转会话关闭流式） |
| `sessionIdleTimeout` | number | `1800000` | 会话闲置超时(ms)，`<=0` 不回收 |
| `processingTimeoutMs` | number | `1800000` | 处理超时(ms)，`<=0` 不超时 |
| `maxQueue` | number | `20` | 并发队列最大长度 |
| `messageHandlingMode` | `queue`/`interrupt` | `queue` | 消息处理方式：排队／插话；跨对话 AI 审查中转强制插话优先 |
| `historyLimit` | number | `10` | 群历史缓冲条数 |
| `askTimeoutMs` | number | `300000` | 待答问题超时(ms) |
| `showToolResults` | boolean | `false` | 是否展示工具调用成功结果；工具报错不推送 QQ |
| `debug` | boolean | `false` | 调试模式 |
| `access.c2cMode` | `open`/`allowlist`/`disabled` | `open` | 私聊访问模式 |
| `access.c2cAllow` | string[] | `[]` | 私聊白名单（user openid） |
| `access.groupMode` | `open`/`allowlist`/`disabled` | `open` | 群聊访问模式 |
| `access.groupAllow` | string[] | `[]` | 群聊白名单（group openid） |
| `access.commandMode` | `open`/`allowlist`/`disabled` | `open` | QQ 斜杠命令模式 |
| `proactiveDelivery.externalTurns` | `off`/`c2c`/`all` | `c2c` | 非 QQ 输入的回合是否推送到 QQ |
| `media.enabled` | boolean | `true` | 是否启用富媒体下载/分析 |
| `media.maxMB` | number | `200` | 富媒体下载大小上限(MB) |
| `media.ttlHours` | number | `24` | 富媒体存活时长(小时)，`0`=永不过期 |
| `vision.enabled` | boolean | `false` | 是否启用 `qqbot_describe_image` 工具 |
| `sendFile.restrictPaths` | boolean | `true` | 是否启用路径白名单（media + cwd + extraRoots） |
| `sendFile.extraRoots` | string[] | `[]` | 额外允许访问的根目录 |
| `sendFile.sendPresentedFiles` | boolean | `true` | 是否把 `present` 交付文件发送到 QQ |
| `sendFile.maxFiles` | number | `4` | 单轮最多投递的交付文件数 |

### 权限预设说明

`cordis.patch.yml` 覆盖了权限插件的 `presets`，包含 `read-only`、`workspace-write`、`danger-full-access` 以及本插件新增的：

```yaml
cross-review:
  sandbox: workspace-write
  approval: ask
  name: 跨对话 AI 审查
  description: 审批请求先由 AI 审查；低风险自动放行，其余通过 QQ 卡片确认。
```

> 该覆盖同时会改写宿主 profile 中原有权限预设的配置（名称与描述），请确认对你的部署无其他影响。

## 内置命令

上游自带指令保持不变，本 fork 新增 `/mult` 与 `/sent`：

| 命令 | 说明 |
|------|------|
| `/new`（别名 `/reset` `/clear`） | 开始新会话（清空上下文） |
| `/compact` | 压缩会话历史 |
| `/unarchive`（别名 `/restore`） | 取消归档当前会话 |
| `/model` | 查看或切换模型 |
| `/preset` | 查看或切换 agent preset（新会话生效） |
| `/stop` | 中止当前生成 |
| `/bot-ping` | 网络延迟检测 |
| `/bot-version` | 查看版本信息 |
| `/bot-status` | 查看当前会话状态 |
| `/bot-help` | 查看所有指令 |
| `/mult` | 开始收集文件（仅跨对话 AI 审查中转私聊） |
| `/sent [附言]` | 提交已收集文件批次（仅跨对话 AI 审查中转私聊） |
| `/secret <值>` | 仅在密钥请求确认后等待输入时可用；提交本次密钥 |
| `/secret-cancel` | 仅在密钥请求等待确认/输入时可用；取消本次密钥请求 |

`##` 开头的转中指令见上文“QQ 会话中转”。

## 会话路由与数据

- 主会话映射：`sessionKey: qqbot:${appId}:${scope}:${peerId}`，新会话铸造 UUID 会话 id 并持久化到 `model-prefs.json`，重启后按持久化 id 恢复；0.5.x 老会话按原派生 id 沿用；
- 解析策略：进程内复用 → 持久化恢复 → 全新创建；
- 中转记录：按 QQ 会话保存临时 `relay` 记录，可指向已有 live agent（复用不接管生命周期）或恢复目标会话；退出中转只释放自己恢复的句柄；
- 中转选择持久化：`~/.dsh-qqbot/relay-prefs.json`（按 `appId:c2c:peer` → 工作区 id → 会话 id）；
- 「在此对话始终允许」授权与当前中转状态保存在插件进程内存中，重载/重启后重置；
- QQ 端密钥输入的临时文件保存在 `~/.dsh-qqbot/secrets/`，回合结束或取消时删除；
- QQ 入站消息 ID 由 `QqInputRegistry` 登记，用于区分 QQ 消息与 Harness 网页消息，并支持引用/审批/提问的回合归属。

## 设计原则（继承上游并扩展）

- **纯 Cordis 插件**，遵循 dsh “Plugins, not loop changes” 原则；
- **声明式依赖**与**会话隔离**：每个 QQ 私聊用户/群聊独立 Agent；
- **权限模式隔离**：中转增强规则只在跨对话 AI 审查模式下生效，不污染普通模式；
- **安全默认**：工具报错不推送 QQ；凭据只保存在本机 profile/设置页，不进入仓库；
- **Markdown 保真**：优先保留 QQ 原生支持的 Markdown，不做无谓降级；
- **可运维**：保持上游配置项兼容；未使用的上游 CI/内部脚本不随 fork 分发。

## 与上游的差异摘要

| 项目 | 上游 `@tencent-connect/dsh-qqbot` 0.5.6 | 本 fork `dsh-qq-relay` |
|------|------------------------------------------|-------------------------|
| 会话选择 | 每次进入工作区取最新会话 | 多会话编号选择、记住上次选择、`##switch`/`##main`、持久化选择 |
| 会话中转 | 无 | QQ ↔ DSH 指定会话双向中转，可切换 |
| 文件批次 | 普通逐条附件 | `/mult`、`/sent`、自动文件批次收集 |
| 权限模式 | 上游预设 | 新增 `cross-review`（跨对话 AI 审查）及模式隔离 |
| 审批 | 原生/简单卡片 | AI 预审 + QQ 卡片 + 始终允许 |
| 消息优先级 | 队列/插话配置 | 跨对话 AI 审查中转强制插话且不丢排队旧消息 |
| 模式切换 | 手动 | QQ 消息自动切 cross-review；Harness 网页消息自动恢复上次非审查预设 |
| Markdown | 原样发送 | 按 QQ 能力规范化，保留原生表格/代码块 |
| 工具报错 | 错误始终推送 QQ | 工具错误不推送 QQ |
| 密钥输入 | `request_secret` 仅 Harness 网页卡片 | 跨对话 AI 审查中转私聊额外支持风险确认卡 + `/secret` 输入 |
| 仓库内容 | 上游源码/CI/文档/社区链接 | 仅运行产物与 fork 文档；移除上游 CI、安装脚本与内部链接；`node_modules` 不随仓库分发 |

## 二次开发

本发布仓库只包含构建后的 `lib/`（以及 `locale/`、`assets/`）；没有上游的 TypeScript 源码与构建脚本。修改时直接编辑 `lib/` 下的 ES 模块并重载插件即可；如需完整 TypeScript 源码、单元测试与上游 CI，请参考上游仓库 [`tencent-connect/dsh-qqbot`](https://github.com/tencent-connect/dsh-qqbot)。

如果你计划把本 fork 发布到 GitHub：

1. 新建空仓库后，将本目录作为仓库根目录推送；
2. 在 `package.json` 的 `repository`/`homepage` 中填入你自己的仓库地址（本发布版为避免指向错误仓库已移除这些字段）；
3. 不要把 `~/.dsh-qqbot/`、QQ 凭据、`node_modules/` 或 `.env` 提交进仓库（本仓库已提供 `.gitignore`）；
4. 继续保留 [LICENSE](./LICENSE)、[NOTICE.md](./NOTICE.md) 以及上游版权归属；
5. 如需在仓库中附带 `node_modules` 或打包二进制，请先确认 `@tencent-connect/qqbot-connector`（上游标注 `UNLICENSED`）等依赖的再分发许可。

## 上游与致谢

本项目基于 [`tencent-connect/dsh-qqbot`](https://github.com/tencent-connect/dsh-qqbot) 0.5.6 修改，原项目版权归 Copyright (c) 2026 Tencent Connect 所有，采用 MIT 许可证。上游文档与社区入口请访问原仓库。

## License

[MIT](./LICENSE)。完整归属与第三方依赖说明见 [NOTICE.md](./NOTICE.md) 与 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。
