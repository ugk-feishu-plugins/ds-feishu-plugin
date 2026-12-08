# 版本记录

本目录是 DeepSeek Harness 的飞书接入插件。项目按 Agent 工具分目录，本文件只记录本插件的
版本边界与验证事实。

## 1.2.3 — 2026-12-08

补全 `inject` 依赖声明，修复配置页全部路由报 503。

### 修复的缺陷

**`inject` 未声明 `webServer` 与 `connection`，配置页路由永久 503**

`lib/routes.js` 在 `registerRoutes` 里读 `ctx.get('webServer')` 与 `ctx.get('connection')`，
但 `index.js` 的 `inject` 只声明了 `tools` 和 `credentials`。激活时这两个服务尚未注册，
`ctx.get` 返回 `undefined`，并被闭包**永久捕获**——此后每个路由请求都走 503 分支，配置页
报「宿主未提供连接信任服务」。

这与 1.2.2 修复的凭据竞态是**同一个缺陷**：插件在激活时读取一批服务，却没声明依赖，
于是与服务的注册顺序赛跑。区别只在于这次暴露的是配置页而不是监听。

- `inject` 改为 `['tools', 'credentials', 'webServer', 'connection']`。
- 503 分支与 `webServer` 早退分支的文案改为说明「路由注册时未等到该服务」，并加一条
  `logger.warn`。原文案「宿主未提供连接信任服务」把插件自己的时机问题说成宿主缺功能，
  会让排查者找错方向。
- `webServer` 早退此前完全静默，现在也会告警。

### 测试

`tests/index.test.js` 从断言单个服务名改为断言**契约**：

- 激活时捕获的三个服务（`credentials` / `webServer` / `connection`）必须在 `inject` 里。
- 源码中确实存在这三个 `ctx.get`（防止清单与代码脱节）。
- **每次调用时读取**的 `sessionController` 与 `agents` 必须保持可选——`resolveAgent`
  每次投递都重新读它们并各有降级路径，声明成硬依赖反而会让插件在没有 Session controller
  的环境里激活失败。

写这个测试时我先错了一次：用「所有 `ctx.get` 都必须声明」的扫描器抓到了上述两个可选服务，
差点把正确的设计改坏。全套 **172 个测试通过**。

### 状态

已安装。`state: connected`，绑定与 17 条任务历史完好。

## 1.2.2 — 2026-12-07

修复插件重装后凭据读取失败、面板误报「未绑定」。

### 修复的缺陷

**`inject` 未声明 `credentials`，激活时机竞态导致密钥读不到**

`index.js` 只声明了 `inject = ['tools']`，而 `apply` 里用 `ctx.get('credentials')`。插件
不等凭据服务就绪就激活；若激活时 `credentials` 尚未注册，`ctx.get` 返回 `undefined`，
`credentialAccessors` 便退化成 `resolve: async () => null`。

后果：每次启动监听都拿不到 App Secret，报「本机无法读取该绑定的 App Secret，请重新配对」，
配置页显示**未绑定**——而密钥一直好好存在 `<DSH_HOME>/.credentials.yaml` 里。重启
`dsh web` 无效，因为每次激活都会重踩同一个时机。

这个缺陷一直存在，本次由两次 `remove_bundle` → `install_bundle` 改变了激活时机而暴露。

修复：

- `inject` 改为 `['tools', 'credentials']`，由 Cordis 保证凭据服务先激活。
- 凭据服务缺失时**抛错**，不再静默返回 `null`。原来的降级 accessor 返回 `null`，而 `null`
  在桥接层读作「这个绑定没存密钥」，于是提示重新配对——**一个宿主配置问题被伪装成用户操作
  问题**，还诱导用户去覆盖一个完好的绑定。现在明确报「本机凭据服务不可用」。
- `handoffCandidate` 捕获读取异常，避免把宿主故障误判为「无可接力绑定」。

### 测试

新增 `tests/index.test.js`，断言 `inject` 必须包含 `credentials`。已验证该测试能抓住此
缺陷：`inject` 退回 `['tools']` 时测试失败，恢复后通过。全套 **169 个测试通过**。

### 真机验证

修复安装后长连接**自动恢复**，无需重新绑定：`state: connected`、`lastError: null`，
`botName` / `automationTier: S` / `autoAcknowledge` / `deliveryMode: steer` 与 17 条任务
历史全部保留。

## 1.2.1 — 2026-12-07

修复引用附件下载（真机报 `234003`），并把下载目录改到会话工作目录下。

### 修复的缺陷

**1. 下载用了错误的消息 id（`234003 File not in msg.`）**

飞书要求 `message_id` 与资源 key 属于**同一条消息**。引用附件的字节在父消息上，而下载用的是
「引用回复」自己的 id，两者不匹配必然被拒。此前误判为缺少 `im:resource` 权限，实际与权限无关。

- 任务记录新增 `attachmentMessageId`：附件真正所属的消息 id。自身带的附件记本消息 id，
  引用来的附件记父消息 id（`image`、`file|media|audio`、`post` 三个分支都记）。
- 任务记录新增 `parentId` 并持久化。
- `downloadAttachment` 改用 `job.attachmentMessageId ?? job.messageId`。

**2. 修复前创建的任务没有该字段，重试仍失败**

下载按 `attachmentMessageId → messageId → parentId → rootId` 依次尝试候选 id，仅在错误码
`234003`（配对错误）时换下一个；网络或权限错误立即停止，避免无谓重试。命中后回写字段，
下次直接命中。

**3. 下载的文件没有扩展名，发图被自己的类型检查拒绝**

飞书返回图片时不带文件名，落盘成了 `xxxx-image`，`feishu_reply_images` 要求 PNG/JPEG/WebP
扩展名，于是拒发。现在按文件头魔数推断扩展名（PNG / JPEG / WebP / GIF / PDF / ZIP）。

### 下载目录改为会话工作目录

此前落在 `<dataDir>/attachments/<sessionId>/`，与会话所在项目无关，文件工具要特殊路径才能
读到，换 agent 接手也看不到。

现在落在**会话工作目录下的固定子目录 `.feishu/`**，由 `agent.session.header.cwd` 解析。
会话没有工作目录时回退到原路径。返回值新增 `directory` 与 `root`，模型能直接知道文件在哪。

目录内自动写入内容为 `*` 的 `.gitignore`，让 Git 忽略其中所有文件——下载的图片不会被
悄悄提交进仓库。用 `wx` 标志写入，所以已存在的 `.gitignore` 不会被覆盖，用户自己的规则
优先。只在项目目录内写，插件私有数据目录不写（那里本来就不在仓库里）。

### 测试

新增 8 个测试：引用图片必须用父消息 id 下载、自身附件用本消息 id、附件落在会话工作目录、
无工作目录回退、扩展名推断、`.gitignore` 自动创建且重复下载不报错、已存在的 `.gitignore`
不被覆盖、私有数据目录不写 `.gitignore`。全套 **166 个测试通过**。

### 真机验证

- 引用图片 → 下载 → 看图理解 → 图文回发，整条链路一次跑通
- 旧任务（修复前创建）经候选回退救回，51386 字节图片下载成功
- 自动确认 1.2 秒

## 1.2.0 — 2026-12-07

支持「引用回复带附件」这一常见用法。

### 背景

真机测试时用户说明了自己的使用习惯：**先把图片或文件发到群里，再引用那条消息回一句话**。
飞书的引用回复只在事件里带父消息 id，不带父消息内容，所以附件完全看不到。

### 修改

- `lib/feishu/rest.js` 新增 `getMessage(messageId)`：按 id 读一条消息的类型与解析后的
  content。需要应用具备消息读取权限（`im:message` 或 `im:message:readonly`）。
- `lib/bridge.js` 新增 `#resolveQuotedAttachment`：任务自身没有附件且带 `parent_id` 时，
  读取父消息，把其中的图片或文件挂到任务上。
  - 父消息是 `image` → 取 `image_key`
  - 父消息是 `file` / `media` / `audio` → 取 `file_key` 与 `file_name`
  - 父消息是 `post` → 递归查找 `img` tag 的 `image_key`
- 任务记录新增 `attachmentFrom`（`own` / `quoted`）与 `quotedAttachmentError`，
  `feishu_read_task` 的 `attachment` 因此带 `from` 字段，模型能分辨图片来自本消息还是引用。
- 父消息读不到时任务照常投递，只在 `attachmentError` 里记原因，不阻塞。

### 同时修复

- `post` 富文本里的 `img` tag 此前只被拍平成 `[图片]` 文字，`image_key` 丢失。现在
  `flattenRichText` 会收集 `imageKeys`，图文一体的消息也能取到图片。

### 测试

新增 8 个引用附件测试（引用图片、引用文件带中文名、引用 post 内嵌图片、下载回发、
无附件引用、父消息不可读、无 parent 不请求、自身有附件不请求父消息），
另有 3 个入站附件测试覆盖 post 内嵌图片。全套 **159 个测试通过**。

### 状态

已安装并真机验证。安装时 `plugin_manager` 持续报 `HMR transactions cannot be nested`，
该错误来自 `dsh-hmr` 的 `runExclusive`：它用 `AsyncLocalStorage` 拒绝嵌套事务，插件管理器
的连续操作会撞上自己的上下文，需要重启 `dsh web` 后重试。

## 1.1.0 — 2026-12-07

修复入站附件：图片与文件消息此前会被静默丢弃。

### 修复的缺陷

真机测试时发现：发一张图片给机器人，任务原文只有文字，图片本身读不到。根因是消息归一化
只处理 `text` 和 `post` 两种类型，`message_type: image` 落到最后的 `fromBot` 分支之外，
`text` 为空字符串，于是被 `no_bot_mention` 静默过滤。文件消息同理。

修改：

- `lib/feishu/message.js` 新增 `image`、`file`、`audio`、`media` 分支，提取
  `image_key` / `file_key` / `file_name`，并在 `text` 里标注 `[图片]` 或 `[附件] 文件名`，
  让模型知道有附件要取。
- 任务记录新增 `imageKey` / `fileKey` / `fileName`，重启后仍可回溯附件。
- `feishu_read_task` 在返回里带 `attachment: { kind, key, name? }`。
- 新增工具 **`feishu_read_attachment`**：把附件下载到
  `<dataDir>/attachments/<sessionId>/`，返回本地路径供文件或图片工具使用。
- `downloadMessageFile` 支持 `type=image|file`：飞书用同一个端点，靠该参数区分图片与文件。
- 落盘文件名由插件生成（`basename` + 白名单字符），远端文件名无法穿越目录。

### 测试

新增 13 个入站附件测试，覆盖：图片/文件被接受、无 @ 仍被过滤、非法 key 拒绝、
任务记录携带附件、下载到私有目录、图片走 `type=image`、中文文件名保留、
恶意文件名 `../../evil.sh` 无法逃逸、无附件任务拒绝下载、下载失败不写坏文件、
跨绑定任务拒绝。

全套 149 个测试通过。

### 状态

代码完成，但**未安装**：`plugin_manager` 报 `HMR transactions cannot be nested`，
需要重启 `dsh web` 后重新安装才能生效。出站（`feishu_reply_images` / `feishu_reply_file`）
沿用 1.0.0 的实现，本次未改动。

## 1.0.0 — 2026-12-07

首个交付版本。真机验证通过，可作为后续版本的对照基线。

### 能力

| 能力 | 实现位置 |
|---|---|
| 飞书长连接（纯 Node，无 Python 子进程） | `lib/feishu/long-connection.js`、`lib/feishu/protobuf.js` |
| 每会话独立绑定机器人 + 群 | `lib/bridge.js`、`lib/storage.js` |
| 消息过滤阶梯与按消息 ID 去重 | `lib/feishu/message.js` |
| 投递：排队（`followup`）/ 插队（`steer`） | `lib/bridge.js` `#deliver` |
| 收到即确认（不经模型） | `lib/bridge.js` `#sendAutoAcknowledgement` |
| 原话题回复，真实 @ 发送者 | `lib/feishu/rest.js`、`lib/bridge.js` `replyJob` |
| 图片 / 文件回复（先上传后发送） | `lib/bridge.js` `replyJobImages`、`replyJobFile` |
| 接力已有绑定到新会话 | `lib/bridge.js` `takeOverBinding`、`adoptHandoff` |
| 配置页（portal 到 body，主题 token，中英双语） | `client.js` |
| 凭据存 DSH 凭据库，不进绑定文件 | `index.js` `credentialAccessors` |

### 真机验证（真实飞书群、真实机器人）

- 长连接收发：9 条任务，零丢失、零重复、零投递错误。
- 文本解析：普通文字、中文全角标点、emoji、`<>&"` 特殊字符、飞书 `post` 富文本全部
  完整。富文本经递归遍历拍平，多语言包裹未产生重复。
- 收到即确认：实测消息到达至确认发出 **0.98 秒**；优化前为 18.3 秒（中位数）。
- 插队模式：4 条并发消息并入同一回合，各自独立任务。
- 中文界面：已截图确认。

### 测试覆盖但未真机验证

图片回复、文件回复、接力已有绑定、解绑重绑、停止/开始监听、英文界面。这些有本地测试
保护（假 fetch、假 Agent、假长连接），但未在真实飞书上跑过。

### 验证命令

```powershell
node --test "tests/*.test.js"
```

136 个测试通过，连续 6 轮无偶发失败。

### 已知边界

- 一个飞书 App ID 只能绑一个会话，因为一个 App 只有一条事件流。
- 只接收群聊消息；单聊、不 @ 机器人的消息被过滤。
- 计数器按连接统计，重装或重连会归零；任务历史从磁盘恢复，不受影响。面板在计数器为空
  但存在历史时显示提示，而不是画一个空的比例条。

### 开发中修掉的真实缺陷

记录在此，避免后续版本重新引入：

1. **配对先改内存后落盘** — 崩溃会丢失绑定。改为先写盘再发布状态。
2. **面板关闭时不轮询** — 已绑定会话的入口一直显示「未绑定」。改为挂载时即读一次。
3. **暗色主题白字白底** — 品牌底色用了 `brand-primary`，文字用了 `label-on-color`
   （两个主题都是纯白），而暗色下 `brand-primary` 是近白。改用
   `label-primary-foreground`，它随主题反转。
4. **面板底色发灰** — `bg-overlay` 是 Host 的半透明遮罩，不是表面色。改用 `bg-base`。
5. **浅色主题状态条消失** — 所有 `bg-layer-*` 在浅色下都是纯白。改用 `bg-mask-*`。
6. **固定定位被输入框困住** — composer seat 有 `will-change: transform`，会成为固定
   定位子元素的包含块。面板必须 portal 到 `document.body`。
7. **分段按钮换行 / 活动条溢出** — flex 子元素缺 `min-width: 0` 与 `width: 100%`。
8. **自动确认与模型确认重复** — 模型在插件已自动确认后再调 `ack` 会让作者被 @ 两次。
   现在会被识别并跳过；`ack-only` 例外，因为那是新信息。

### 移植时保留的关键设计

来自 `AII-Codex-Feishu-Plugin` 的两条不变量，本版继续遵守：

- **投递指针，不投递正文。** 通知只带任务 ID；群消息原文只能经 `feishu_read_task`
  进入对话，那是唯一可审计的入口。
- **三层确认严格分离。** 传输层 ACK（长连接客户端自动）、agent 的「收到」（工具调用）、
  任务状态转换（每次成功回复后记录）。参考项目里最难查的两个 bug 都源于混淆这三层。
