**简体中文** · [English](README.en.md)

# dsh-plugin-session-delete

> [!IMPORTANT]
> **项目已停止维护（最终版本 `v2.7.2`）**：DeepSeek Harness 自 **0.4.1**（已在 `0.4.1-alpha.2` 验证）起已在界面与宿主中原生内置永久删除会话功能（侧栏会话行「…」菜单 →「删除会话」及确认弹窗，由 `WorkspaceRegistry.deleteSession` 与 `workspace/session-stop` / `workspace/session-deleted` 完整负责停止活 Agent、作业与定时任务、级联删除子代理与侧边对话、持久化写锁删盘以及投影缓存与搜索索引清理）。
>
> - **DSH 0.4.1-alpha / 0.4.1 及以上用户**：无需再安装本插件，已安装的请直接卸载（`dsh plugin --profile <profile> remove @sukjg1052/dsh-plugin-session-delete`，或在界面「插件」页卸载）。`v2.7.2` 已将 `engines.dsh` 上界收紧至 `<0.4.1-0`，DSH 0.4.1+ 会自动阻止加载，避免侧栏出现重复的「删除会话」菜单项。
> - **DSH 0.3.0-rc.2 ~ 0.4.0 旧版用户**：可继续使用本最终版 `v2.7.2`，后续不再提供新功能开发或新版适配。

**在 DeepSeek Harness 界面里彻底删除会话。** 归档只是隐藏，损坏的会话又删不掉 —— 在 DSH 0.4.1 原生支持会话删除之前，这个插件补上了最后一步：删掉就是真的删掉，**没有回收站，也不能撤销**。

最终版本 `v2.7.2` 适配 DSH **0.4.0-rc.1**，并继续兼容 **0.4.0-alpha.1 ~ 0.4.0** 与 **0.3.x**，Web 端与桌面端通用。`engines.dsh` 为 `^0.3.0-rc.2 || >=0.4.0-alpha.1 <0.4.1-0`，即 `>=0.3.0-rc.2 <0.4.0-0` 与 `>=0.4.0-alpha.1 <0.4.1-0`：0.3.0-rc.2 到 0.4.0 放行，0.4.1-alpha.1 及更高版本自动拒绝（因为 DSH 0.4.1 已原生内置会话删除）。各版本的实际测试范围见下方兼容性表。仍在 0.3.0-rc.1 的请用 [v2.3.1](https://github.com/SUKJG1052/DSH-Plugin-Session-Delete/tree/v2.3.1)，0.2.2-rc.5 用 [v2.2.0](https://github.com/SUKJG1052/DSH-Plugin-Session-Delete/tree/v2.2.0)，0.2.1 及更早用 [v1.0.7](https://github.com/SUKJG1052/DSH-Plugin-Session-Delete/tree/v1.0.7)。

<img width="1800" height="1020" alt="删除会话确认弹窗" src="https://github.com/user-attachments/assets/c66f6185-457d-4261-9e10-1b44b9959896" />

## 功能

**界面入口**

- **会话头部垃圾桶按钮**：会话标题右侧的删除动作，运行中会话的提示文案会变成「删除会话（运行中，删除将停止任务）」。
- **侧栏会话行「…」菜单 → 删除会话**：排在宿主自带的 pin / 重命名 / fork / 归档之后。

**确认弹窗**：显示会话名与会话 id；运行中的会话额外给出警告；**必须勾选「我已了解后果，确认删除」**才能点下删除按钮。两个入口都通过同一条页面事件唤起同一个弹窗，从侧栏点删除**不会**切换当前会话。

**删除链路**：会话日志、投影缓存、工作区记账（所有权、置顶与归档标记）一起清掉，经活动的 storageDomain / workspaceRegistry 操作。投影缓存行不按删除前的内存 `get` 跳过：`delete` 无条件排入该 domain 的写链（位于 detach 触发的异步 `put` 之后），连续复查并在必要时重删，最终仍存在则计入失败。活会话必须先经 `whenIdle` 确认、从 session store detach，并通过公开 `sessionPersistence.open(id, 'write')` 探针确认写租约可用并立即关闭探针句柄，才允许删日志；未得到租约证据就在动日志前以 409 中止。日志目录删除后会**复查**：确实删干净了才动工作区记账（否则半删的会话会掉进「未分组」），删不干净直接报错而不是假装成功。

**附件清理**：删除会话时顺带回收它独占的附件文件 —— 只删「只有这个会话引用」且 30 分钟内没有变动过的 blob；只要引用扫描不完整（任一目录不可读、日志读不出、单文件超过 64 MB、超时），就整体跳过，绝不按「没扫到就是没引用」去删。

**释放与级联的边界**：`whenIdle()` 不存在、超时或拒绝，`scope.dispose()` 可用时的超时或拒绝，或者写租约证据为 `unconfirmed` / `unknown`，都会在触碰日志、投影与工作区记账前中止（409）。没有 persistence 服务时写租约如实标为 `not-applicable`，不会冒充 `released`。子代理的 `corrupt` / `unavailable` 诊断计入失败并使 `complete: false`；单次级联最多处理 200 个会话（含根），超出列表的子会话计 `cascade-limit` 失败，不会报完整成功。

**中英双语**：所有文案跟随界面语言（设置里的语言或浏览器语言）实时切换。

## 安装（仅适用于 DSH 0.3.0-rc.2 ~ 0.4.0）

> DSH **0.4.1-alpha / 0.4.1 及以上版本**已内置会话删除功能，请直接跳到下方「卸载」迁移至原生功能，无需安装本插件。

插件只发布在 GitHub 上，装法和其他 GitHub 插件一样。

```sh
dsh plugin --profile <profile> add github:SUKJG1052/DSH-Plugin-Session-Delete#v2.7.2
dsh --profile <profile> --dump-config   # 可选：确认配置树里出现 chameleon-session-delete
```

**在界面里装**：侧边栏 →「插件」页 →「添加插件」→ 在「包名或地址」里粘贴 `github:SUKJG1052/DSH-Plugin-Session-Delete#v2.7.2` →「安装」→ 重启 DSH。

**升级**：界面里「卸载 → 再装新版」（安装对话框自己会提示：安装后暂不支持自动更新）；命令行把版本号换成新版再 `add` 一次即可 —— 只要包名不变，pnpm 会替换成新版本。

版本变化与升级说明见 GitHub Releases。

**卸载**

```sh
dsh plugin --profile <profile> remove @sukjg1052/dsh-plugin-session-delete
```

## 使用

- 想删会话：鼠标移到侧栏会话行 →「…」→「删除会话」，或在会话头部点垃圾桶按钮；勾选确认框后点「删除」。如果标题匹配到多个会话，弹窗会让你先选具体是哪一个。删除成功后客户端会重新拉取会话列表，如果删的正是当前会话，会自动打开剩下的第一个会话。
- 删除**运行中**的会话会先 `cancel` 并等待其静默（最多 15 秒），正在进行的操作会中断。若 15 秒内没停稳，删除会中止（`409`），此时**什么都不会被删**，稍后重试即可。

## 开发与验证

源码没有构建步骤，也没有额外的运行时依赖。

- `src/index.js`：宿主入口，只注册两个 HTTP 路由（走 `connection.fetch`）和启动时的只读探测。
- HTTP 删除路由使用 `requestBody: 'streaming'`，由处理函数逐块计数 64 KiB 上限，不依赖 `Content-Length`，因此 DSH bridge 不会先按自己的 300 MiB 上限整段缓冲请求体。
- `src/host/`（9 个原生 ESM 模块）：`core` 负责错误形状、路径与 id 规则；`logs` 负责日志扫描与逐帧解码；`attachments` 负责附件引用与 GC；`spill` 负责临时输出；`storage` 负责投影缓存与工作区记账；`cascade` 负责任务与子代理；`live-session` 负责停止、释放与复查；`delete-session` 编排单会话删除；`sessions` 提供列表与残留清扫。
- `src/client.js`：DSH 直接加载的单文件 classic script（`window.__ModuleLoader__.load({ id, factory })`，无 JSX）。每次 `apply` 创建独立 runtime 管理可选服务和 locale 订阅；目标解析和本地状态清理是纯函数；弹窗、按钮与菜单组件只做渲染和事件转发，异步删除流程在 `performDelete`。宿主 `ui-primitives` 只作为可选的外观增强；模块加载失败或所需导出不是函数时，按钮、弹窗与菜单自动使用基于 React 与内置样式的本地降级实现（样式引用当前 DSH 主题变量，并带内置回退色，其中部分为系统色），不再因这一可选外观依赖加载失败而拖垮整个客户端入口。

## 兼容性

| DSH 版本 | 状态 |
| --- | --- |
| **0.4.1-alpha.1+ / 0.4.1 及以上** | **不再需要（已拦截）**：DSH 自 0.4.1 起已原生内置永久删除会话（侧栏菜单 + 确认弹窗 + `workspace/deleteSession` 完整停止与级联清理，已在 `0.4.1-alpha.2` 核对）。`engines.dsh` 上界 `<0.4.1-0` 会自动阻止加载，避免重复菜单；请直接卸载本插件 |
| **0.4.0-rc.1** | 支持（最终版）：核对安装目录 `app.asar` 中的持久化、工作区、会话检索与客户端契约，接入 `SessionPersistence.capabilities()` / `reserveDeletion()`、过滤 `~deleting-*` 残留目录、清理 `WorkspaceRegistry.headers`、更新客户端 `localStorage` 键并保护 `dsh.conversation.contentWidth`，`npm test` 全绿（3 套冒烟 + 134 项） |
| **0.4.0-alpha.1** | 支持（向下兼容）：保留无 `capabilities()` / `reserveDeletion()` 时回退到 `open(id, 'write')` 写租约探针的路径；已通过 0.3.x / 0.4.0-alpha.1 回归测试 |
| 0.4.0 后续预发布与正式版（rc.2+、0.4.0） | 版本门放行（`>=0.4.0-alpha.1 <0.4.1-0`）；未逐版实测。活会话删除前会核对 `sessions` registry 与 SessionStore 私有 entry 形状，无法证明可安全释放时以 `500` / `409` 拒绝 |
| 0.3.x 全集（0.3.0-rc.2 ~ 0.3.9） | 版本门放行（`^0.3.0-rc.2` 展开为 `>=0.3.0-rc.2 <0.4.0-0`）；0.3.0-rc.2 ~ 0.3.0-rc.4 由 v2.5.0 实测重新加载与删除，本版改动的代码路径在上限版本之外未逐版实测。整机删除回放未记录 |
| 0.3.0-rc.1 | 不支持：host 依赖的运行时契约自 rc.2 起才齐备，请用 [v2.3.1](https://github.com/SUKJG1052/DSH-Plugin-Session-Delete/tree/v2.3.1) |
| 0.2.2-rc.5 | 历史支持（v2.2.0）：新版不支持，请在 0.3 之前的 DSH 上用 [v2.2.0](https://github.com/SUKJG1052/DSH-Plugin-Session-Delete/tree/v2.2.0) |
| 0.2.0 ~ 0.2.2-rc.4 | 不支持：host 使用 `connection.fetch` 与 `subagents` / `schedule` 服务；请用 [v1.0.7](https://github.com/SUKJG1052/DSH-Plugin-Session-Delete/tree/v1.0.7) |
| 0.1.x | 不支持：0.2.0 起 ui-primitives 图标命名与侧栏菜单槽位契约都已变更 |

**为什么门槛要写成两条范围并在 0.4.1 收口**：v2.4.2 把 `engines.dsh` 收窄为两个精确版本，DSH 发 rc.4 时整包即被 `incompatible-version` 拒绝；v2.5.0 用 `^0.3.0-rc.2` 修好了 0.3.x 线，但那条范围的上界是 `<0.4.0-0`，不接纳任何 0.4.x；v2.6.0 ~ v2.7.1 扩展为 `^0.3.0-rc.2 || ^0.4.0-alpha.1` 覆盖整个 0.4.x。而在 DSH **0.4.1**（实测 `0.4.1-alpha.2`）原生内置会话删除之后，由于 DSH 使用 `includePrerelease: true` 校验 `engines.dsh`，继续放行 `^0.4.0-alpha.1` 会导致插件在 0.4.1 上继续加载并与原生「删除会话」菜单冲突。因此最终版 `v2.7.2` 将第二段收紧为 `>=0.4.0-alpha.1 <0.4.1-0`：0.3.0-rc.2 ~ 0.4.0 继续放行，自 0.4.1-alpha.1 起自动拦截。两条下界都逐字保留 prerelease 后缀，使普通 SemVer 与 DSH 的 `includePrerelease: true` 校验完全一致。客户端也不再硬依赖 DSH 的私有 `ui-primitives` 模块：它仍是可用时的视觉增强，但模块加载失败或所需导出不是函数时自动降级到内置组件，slot 不会因这一可选导入失败而整块空白。若宿主仍提供同名函数却改掉其 props 或内部语义，插件无法自动识别这种静默变更。

**0.4.0-alpha.1 带来了什么，插件怎么应对**：该版升级指南共 12 条，与本插件相关的实际只有一条 `v0.4.0-alpha.1/job-registry-detach` —— `JobRegistry` 新增 `detach(id, caller?)`，`JobView` 新增 `attached?: true`，前台 shell 作业以 `attached: true` 注册。指南说「附着作业在 `detach()` 之前不出现在 `job.list` / `job_list` 中」，**实测澄清了这句的适用层**：`@deepseek-ai/dsh-jobs-local` 的 `list()` 服务层只按 owner 过滤，`view()` 照样给记录盖上 `attached: true`，所以插件拿到的服务层结果**包含**附着作业；过滤发生在上层 `@deepseek-ai/dsh-tool-jobs` 的 `job_list` 工具里。结论是删除链路**不调用 `detach()`**：`detach()` 既不停止作业，也会把仍在运行的前台作业提升进可见后台名册，是一个用户可见的副作用。客户端侧，`retainedBy.mainView` 在 0.4.0-alpha.1 中仍然可用（由 `declare module` 声明合并扩展），插件据此判定「哪个会话正显示在主视图」；但 `uiWorkspace` 上确实没有 `mainReference` 与 `clearMain`，因此删除后只能走公开的 `openSession()` / `startSession()` 换视图。

**0.4.0-rc.1 带来了什么，插件怎么应对**：
- **`SessionPersistence.capabilities()` / `reserveDeletion()` 与 `'session-persistence/flush'`**：0.4.0-rc.1 为持久化契约新增删除预留接口。JSONL 后端返回 `{ delete: true }`，`reserveDeletion()` 获取进程内占位与跨进程写锁，`reservation.delete()` 原子重命名日志为 `~deleting-<12hex>`、清理 `coldLogMemo` / `listedHeaders`、发射 `session-persistence/flush`（触发默认启用的 `dsh-session-search-sqlite` 剔除索引）并删除残留目录；SQLite 后端返回 `{ delete: false }` 并在调用时拒绝 `SESSION_DELETE_UNSUPPORTED`。插件在停任务前先检查 `capabilities()`（不支持直接 `409 persistence-delete-unsupported`，不可读或形状异常直接 `500 persistence-capabilities-unknown`）；支持时对活会话与冷会话均先获取预留锁并在附件扫描期间持有，失败或超时自动回滚与延迟释放；若 `reservation.delete()` 抛错，不再绕过它直接删目录或投影缓存，而是在 `finally` 中释放锁并报错。旧版无此接口的后端保持原有 `open(id, 'write')` 写租约探针路径。
- **`~deleting-*` 临时残留过滤**：`sessionLogScan()` 跳过 JSONL 删除产生的 `~deleting-*` 目录，避免附件引用扫描、孤儿清理或只读探测被正在清理的残留目录误报或中止。
- **`WorkspaceRegistry.headers` 内存索引清理**：`detachSession()` 不会移除注册表内的 `headers` Map 条目，插件在完成所有记账清理后删除对应条目，避免 `sessionKnown()` 在重启前继续把已删会话视为存在（该内存清理本身不改变 `workspaceRemoved` 返回值）。
- **客户端 `localStorage` 键更新与全局偏好保护**：新增清理 `dsh.schedule.task-tab.v1.<id>`、`dsh.composer-draft-attachments-unloaded.<id>` 与 `dsh.terminal.binding.v1.<id>`（并保留旧版 `dsh.schedule.taskTabs.v1.<id>`）；同时将 `dsh.conversation.contentWidth` 加入排除集合，避免正则按 `dsh.conversation.<id>` 误清全局会话宽度偏好。

**仍不能保证永不失效的地方（适用于 0.3.x ~ 0.4.0）**：在 0.4.0-rc.1 及更早版本中，DSH 未向第三方插件公开「按会话释放运行时」的接口，`live-session` 必须使用 SessionStore 的私有 `sessions.store` / `entry.detach`（0.3.0-rc.2 ~ 0.4.0-rc.1 已核对的版本中为同一形状）；同时 `WorkspaceRegistry.deleteSession` 在 0.4.0-rc.1 的 `workspace/session-stop` 阶段不会将活会话从 `ctx.sessions` detach，因此插件在旧版中不能直接委托给 `workspaceRegistry.deleteSession`（DSH 0.4.1 起已由 `dsh-api-session-controller` 监听 `workspace/session-stop` 完整接管活会话释放并提供原生 UI 删除，本插件由此退役）。两条范围的上界分别为 `<0.4.0-0` 与 `<0.4.1-0`，不会接纳 0.4.1 及更高版本；在放行区间内，活会话释放路径也会先核对 `sessions` registry 与 SessionStore 私有 entry 的形状：读取不到、没有 `get` 或 detach 能力时分别以 `500 live-state-unknown` / `409 detach-unsupported` 等错误拒绝，不会猜着删。更广的保证不成立：`jobs`、`subagents`、`schedule` 等可选辅助服务若缺失或形状改变，仍按原有警告 / 部分成功语义处理。

**已知限制（适用于 0.3.x ~ 0.4.0）**：`AgentHandle` 只暴露给创建者，第三方插件无法调用完整的 AgentLoop teardown。插件会等待 `whenIdle`、释放 scope、关闭持久化 writer 并移除 session；原 Agent 仍可能留在 `ctx.agents` 注册表中，直到进程重启。升级至 DSH 0.4.1+ 并改用原生删除即可彻底消除该限制。

## 许可证与致谢

MIT，完整文本见 [LICENSE](LICENSE)。本仓库源自 [lsz-asd/dsh-plugin-session-delete](https://github.com/lsz-asd/dsh-plugin-session-delete) 的初始实现，自**本插件 v0.4.0**（注意：指本仓库自己的版本号，与 DSH 0.4.0 无关）起按 DSH 0.2.x 的接口独立维护；上游与本仓库的版权声明都保留在 LICENSE 中。

**开发协作**：
v2.0.0 的模块化重构（`src/client/`、`src/host/` 的拆分与 cascade 雏形）由 **Gemini 4 Hydrogen** 完成；随后的缺陷修复与验证（客户端单文件 bundle、日志解码与完整性扫描、400/404 语义、真实级联删除、两个冒烟测试）由 **DeepSeek V4.1 Flash** 完成；
v2.2.0 的安全与可靠性改造（扫描完整性判定、停止确认与并发删除保护、级联部分成功报告、标题歧义保护、回归测试扩展）同样由 **DeepSeek V4.1 Flash** 完成；
v2.3.0 的 DSH 0.3.0-rc.1 适配（运行时契约核对、`contextMenus` 目标类别收敛、locale `bind` 兼容、版本声明与文档更新）与 v2.3.1 的活会话释放链加固（按能力探测 detach、去掉未受支持的 fiber teardown、定时任务删除结果校验、冒烟测试扩展）同样由 **DeepSeek V4.1 Flash** 完成。各版本变更细节见 GitHub Releases。
v2.4.1 的宿主端模块化、客户端 runtime 化、安全网恢复与失败报告修复同样由 **DeepSeek V4.1 Flash** 完成并验证。
v2.4.2 的 DSH 0.3.0-rc.3 兼容性核对、版本范围更新、回归测试与实际加载验证同样由 **DeepSeek V4.1 Flash** 完成；本版还纳入此前未发布的评审修复（实现者未记录）。
v2.5.0 的根因初判、rc.3 与 rc.4 包差异核对及测试基线由 **DeepSeek V4.1 Flash** 完成；SemVer 范围恢复、客户端可选原语降级、回归测试补充、中英文文档更新、隔离实例实际删除与桌面端重新加载验证由 **DeepSeek Flash**（运行时模型路由 `deepseek-official/deepseek-flash`）完成。
v2.6.0（DSH 0.4.0-alpha.1 适配与发布前评审修复）：0.4.0-alpha.1 适配由 **DeepSeek V4.1 Flash** 完成（`engines.dsh` 扩展为 `^0.3.0-rc.2 || ^0.4.0-alpha.1`、`stopSessionJobs` 三态枚举重写、`isMainSession` 对 `retainedBy.mainView` 与 `retainedFacets.conversation` 的判定补强、删除后跳转改用 `startSession()` 并移除失效的 `clearMain` 调用，以及 SemVer 交叉验证、30 项新增测试与 `plugin_manager` 实测）；发布前代码评审、边界缺陷与并发竞态修复（级联子会话 `limits` 透传、工作区记账变更判定、规范化 `visited` / `inFlight` 键、写租约探针剩余预算与变体拼法、日志大小 `statSync` 预检、Windows 目录型附件只读子文件清理、附件引用扫描异步让出事件循环、客户端 `dsh.sessions.current` 左边界匹配与弹窗并发/定时器清理）以及 6 项新增回归测试（`npm test` 3 套冒烟 + 93 项全绿）由 **Antigravity（Gemini）** 完成。v2.6.1（深度审计与安全性/可靠性修复）：弹窗首次删除后 `busyRef` 锁死修复、附件符号链接 `chmod` 加固（`0o700`/`0o600` 并跳过符号链接）与跨桶新鲜度判定、损坏 `.jsonl.zstd` 识别与 zstd 解压上限（128 MiB）、`stopSessionJobs` 归属与去重修复、`sweepOrphans` 保护未落盘活会话、`agents.get` / `probe.exists` / 租约变体预算 fail-closed 加固、补齐 `duplicateResult.jobs` 0.4.0 字段、客户端 `genui` 短 id 边界 / 空 `childSessionId` / 延迟到达 `contextMenus` 注销旧菜单项修复，以及 11 项新增回归测试（`npm test` 3 套冒烟 + 104 项全绿）由 **Antigravity（Gemini）** 完成。v2.7.0（DSH 0.4.0-rc.1 适配）：对照已安装的 DSH 0.4.0-rc.1 `app.asar` 核对持久化、工作区、会话检索与客户端契约，接入 `SessionPersistence.capabilities()` / `reserveDeletion()`（含跨进程锁、回滚、超时延迟释放、SQLite `delete: false` 前置拒绝及 `reservation.delete()` 失败不绕过删盘）、`~deleting-*` 残留目录过滤、`WorkspaceRegistry.headers` 清理、客户端 0.4.0-rc.1 `localStorage` 键适配与 `dsh.conversation.contentWidth` 保护，以及新增 12 项 `test/v040-rc1.test.mjs` 测试（`npm test` 3 套冒烟 + 116 项全绿）由 **Antigravity（Gemini）** 完成。v2.7.1（全链路崩溃安全、文件系统防护、并发与客户端体验加固）：统一 `settleWithin` 并抑制超时后迟到拒绝防止 `UnhandledPromiseRejection`、新增 `removePathSafe` 与 Windows 保留名拒绝、流式 `collectLogHashesFromDir` 与附件 GC 提前终止扫描、目录型附件嵌套新文件新鲜度保护、异步 `table.get()` 与级联响应形状校验、`flush` / `release` / `stat` / `delete` 超时边界、`isDeletionInFlight` 并发保护、HTTP 请求体 `408` 超时与 `HEAD` 列表响应、客户端 `fetchWithTimeout` / 双语错误码映射 `formatDeleteError` / 弹窗视觉打磨，以及新增 18 项 `test/hardening.test.mjs` 测试（`npm test` 3 套冒烟 + 134 项全绿）由 **Antigravity（Gemini）** 完成。v2.7.2（最终停更版）：核对本机 DSH 0.4.1-alpha.2 原生会话删除实现与 `plugin-compatibility.ts` 校验规则，将 `engines.dsh` 收口为 `^0.3.0-rc.2 || >=0.4.0-alpha.1 <0.4.1-0` 以自动拦截 0.4.1+ 避免菜单重复，更新版本门测试与中英文 README 停更归档公告及迁移卸载指引，并完成 `npm test` 与 DSH 内置 `semver` 交叉验证，由 **Antigravity（Gemini）** 完成。维护者 **SUKJG1052** 负责需求、审阅与发布。

[English version →](README.en.md)

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
