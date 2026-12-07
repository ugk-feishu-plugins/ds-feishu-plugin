# DSH Feishu

DeepSeek Harness 的飞书机器人插件：把每个 DSH 会话绑定到独立的飞书机器人，并在群里
@ 它时于原话题回复。

本插件属于 [ugk-feishu-plugins](https://github.com/ugk-feishu-plugins) 组织——该组织收录
各 Agent 工具的飞书接入插件（Codex、DeepSeek Harness 等），每个插件一个独立仓库。

从 Codex 版插件移植而来，按 DSH 自身的原语重写。移植时有两处实质变化：

- **不打包运行时。** 飞书长连接用纯 Node 实现（手写的 `pbbp2` protobuf 编解码 + 内置
  `WebSocket`），没有 Python 子进程，也没有 vendored 二进制。编解码器与官方
  `lark-oapi` SDK 做了逐字节交叉验证。
- **不用队列 CLI。** Codex 需要 `codex queue` 加 App-Server 的 `turn/steer` RPC 才能
  触达对话；DSH 直接暴露 `Agent.followup()`，群消息变成一次进程内调用，即使会话没有
  在屏幕上打开也能唤醒。

## 安装

```powershell
node --test "tests/*.test.js"     # 或 npm test
```

然后通过 Harness 的 **Plugins** 页面（**Add plugin** → 本目录）安装，或用
`plugin_manager` 工具以本目录绝对路径调用 `install_bundle`。

## 配置

1. 为当前会话创建一个飞书**企业自建应用**，启用机器人并发布版本。不同会话必须用不同应用。
2. 申请并发布权限：`im:message.group_at_msg:readonly` 与 `im:message:send_as_bot`。
   接收其他机器人直接 @ 需加 `im:message.group_at_msg.include_bot:readonly`；
   发图/发文件需加 `im:resource`。
3. 在**事件与回调**里选**使用长连接接收事件**，订阅 `im.message.receive_v1`。不需要公网地址。
4. 把机器人加入目标群。
5. 在会话中打开输入框下方的**飞书**入口，填入 App ID 与 App Secret，点「验证并生成配对码」。
6. 五分钟内，在群里 @ 机器人并发送六位配对码。

## 消息如何变成工作

```
群里的 @ 消息
  → 长连接（protobuf 帧，自动 ACK）
  → 过滤阶梯（群、发送者、@ 判定、按消息 ID 去重）
  → 落盘的任务记录
  → 可选：插件直接发「已收到」（自动确认，约 1 秒）
  → Agent.followup() 或 Agent.steer() → 会话开始工作
  → agent 通过 feishu_read_task 读取原文
  → agent 通过 feishu_reply 在原话题回复
```

投递通知只带**任务 ID**，不带群消息正文：不可信的群内容只能经由一个可审计的工具进入对话。

## 工具

| 工具 | 用途 |
|---|---|
| `feishu_status` | 连接状态、已绑定群、任务计数、最近的错误。 |
| `feishu_pending` | 仍待处理的任务 ID 与状态。 |
| `feishu_read_task` | 单个任务的群原文、附件信息与授权档位。 |
| `feishu_read_attachment` | 把任务携带的图片或文件下载到会话工作目录下的 `.feishu/`，返回本地路径。 |
| `feishu_reply` | 在原话题回复并真实 @；阶段为 `ack`、`ack-only` 或 `reply`。 |
| `feishu_reply_images` | 回复 1–2 张本地 PNG/JPEG/WebP 图片（每张 10 MiB）并真实 @。 |
| `feishu_reply_file` | 回复一个本地文件（MP4、APK、ZIP、PDF 等，最多 30 MiB）并真实 @。 |

入站附件：作者单独发一张图或一个文件也是一条任务。`feishu_read_task` 会在
`attachment` 字段给出 `kind`、`key` 与文件名，模型用 `feishu_read_attachment`
把字节取到本机再处理——附件内容不会随任务通知直接进入对话。

下载的附件落在**会话工作目录下的固定子目录 `.feishu/`**，而不是插件的私有数据目录。
这样文件和你项目里的其他文件在一起，文件工具不用特殊路径就能读到，换一个 agent 接手
也能看到。会话没有工作目录时，回退到 `<dataDir>/attachments/<sessionId>/`。
文件名由任务 ID 前缀加发送方文件名组成，扩展名按文件头字节推断（飞书返回图片时不带
文件名），所以图片一定会带 `.png` / `.jpg` / `.webp` 之类的后缀。

插件会在 `.feishu/` 里自动放一个内容为 `*` 的 `.gitignore`，让 Git 忽略目录内所有文件，
这样下载的图片不会被悄悄提交进仓库。你的项目根 `.gitignore` 不会被改动；如果你在
`.feishu/` 里已经有自己的 `.gitignore`，插件会保留它、不覆盖。

两个附件工具都是先上传后发送，所以超大或缺失的文件不会发出任何内容。去重 ID 由文件字节
派生，重试同一文件不会重复上传或重复发送。

## 配置页选项

| 选项 | 说明 |
|---|---|
| 授权档位 A / B / S | AI 处理群任务时可自主的程度。 |
| 消息投递方式：排队 / 插队 | 会话忙碌时，新任务是等当前回合结束（`followup`），还是在下一个步骤并入（`steer`）。默认排队。 |
| 收到即确认 | 消息到达时插件立刻在群里回「已收到」，不经过模型。默认关闭。 |
| 接收其他机器人直接 @ | 需要应用开通对应权限。 |
| 接力已有机器人 | 新会话可直接沿用本机已配置的机器人，无需重新填写凭据。 |

「收到即确认」把确认延迟从约 18 秒降到约 1 秒：实测消息到达至确认发出为 0.98 秒，
因为它省掉了模型的两个往返步骤。该功能默认关闭，因为它会向群里发送消息。

## 布局

| 路径 | 作用 |
|---|---|
| `index.js` | Host 入口：工具、绑定恢复、凭据访问。 |
| `lib/bridge.js` | 每会话桥接：接收、投递、回复、任务状态、接力。 |
| `lib/storage.js` | 绑定与任务持久化（原子写入、仅所有者可读）。 |
| `lib/routes.js` | 配置页 HTTP 路由，位于连接信任围栏之后。 |
| `lib/feishu/protobuf.js` | 手写的 `pbbp2` 帧编解码器。 |
| `lib/feishu/long-connection.js` | WebSocket 传输、ACK、ping/pong、重连。 |
| `lib/feishu/rest.js` | tenant token、机器人信息、回复、上传、下载。 |
| `lib/feishu/message.js` | 事件归一化与接收过滤。 |
| `client.js` | 浏览器配置面板（`conversation.input.dock`）。 |

## 数据

绑定与任务记录位于 `<DSH_HOME>/feishu/bindings/<sessionId>/`。App Secret **不在**那里：
它存在 DSH 凭据库的 `dsh-feishu/<sessionId>` 下，所以绑定目录可以安全查看和备份。

下载的附件不在绑定目录里，而在会话工作目录下的 `.feishu/`（见上文入站附件）。

关闭插件会停止所有监听并移除工具；已保存的绑定留在磁盘上，下次加载时重连。

## 验证状态

真机验证通过（真实飞书群，真实机器人）：

- 长连接收发，9 条任务零丢失、零重复
- 文字、emoji、特殊字符 `<>&"`、富文本（`post` 格式）解析完整
- 收到即确认：实测 0.98 秒
- 插队模式：4 条并发消息并入同一回合
- 中文界面
- 引用回复带图片：解析父消息 → 下载 → 看图 → 图文回发，整条链路一次跑通
- 插件重装后绑定自动恢复，无需重新配对（见 1.2.2）

测试覆盖但**未真机验证**：

- 图片与文件回复（本地测试用假 fetch 覆盖了上传与去重逻辑）
- 接力已有机器人（新会话沿用旧配置）
- 解绑与重新绑定
- 停止 / 开始监听
- 英文界面（测试断言文案，未截图）
- 引用回复带**文件**（图片已验证，文件走同一套逻辑但未实测）

## 已知边界

- 一个飞书 App ID 只能绑定一个会话：一个 App 只有一条事件流，两个会话会互相争抢。
  换会话请用「接力」。
- 只接收群聊消息；单聊与不 @ 机器人的消息会被过滤。
- 去重以飞书消息 ID 为准；同一话题内三次独立的 @ 是三个任务。
- 插件不注册系统服务或开机自启。

