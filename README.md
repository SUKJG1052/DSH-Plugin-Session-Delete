**简体中文** · [English](README.en.md)

# dsh-plugin-session-delete

**在 DeepSeek Harness 界面里彻底删除会话。** 归档只是隐藏，损坏的会话又删不掉 —— 这个插件补上最后一步：删掉就是真的删掉，**没有回收站，也不能撤销**。

面向 DSH **0.3.0-rc.2 与 0.3.0-rc.3**（Web 端与桌面端）；仍在 0.3.0-rc.1 的请用 [v2.3.1](https://github.com/SUKJG1052/DSH-Plugin-Session-Delete/tree/v2.3.1)，0.2.2-rc.5 用 [v2.2.0](https://github.com/SUKJG1052/DSH-Plugin-Session-Delete/tree/v2.2.0)，0.2.1 及更早用 [v1.0.7](https://github.com/SUKJG1052/DSH-Plugin-Session-Delete/tree/v1.0.7)。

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

## 安装

插件只发布在 GitHub 上，装法和其他 GitHub 插件一样。

```sh
dsh plugin --profile <profile> add github:SUKJG1052/DSH-Plugin-Session-Delete#v2.4.2
dsh --profile <profile> --dump-config   # 可选：确认配置树里出现 chameleon-session-delete
```

**在界面里装**：侧边栏 →「插件」页 →「添加插件」→ 在「包名或地址」里粘贴 `github:SUKJG1052/DSH-Plugin-Session-Delete#v2.4.2` →「安装」→ 重启 DSH。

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
- `src/client.js`：DSH 直接加载的单文件 classic script（`window.__ModuleLoader__.load({ id, factory })`，无 JSX）。每次 `apply` 创建独立 runtime 管理可选服务和 locale 订阅；目标解析和本地状态清理是纯函数；弹窗、按钮与菜单组件只做渲染和事件转发，异步删除流程在 `performDelete`。

## 兼容性

| DSH 版本 | 状态 |
| --- | --- |
| **0.3.0-rc.3** | 支持（v2.4.2 核对与 rc.2 共用的 SessionStore 私有契约，并在运行中的 0.3.0-rc.3 重新加载验证：宿主条目 active、头部与弹窗槽位 active、头部「删除会话」按钮可见） |
| **0.3.0-rc.2** | 支持（v2.4.2 保留兼容并核对共用契约；v2.4.1 于 Node 26.13.1 实测：隔离 DSH 加载、路由与删除、客户端资源加载；测试覆盖删除链路、活会话释放与租约探针、投影缓存写时序、不可读目录的附件引用扫描、级联部分报告、弹窗与歧义选择） |
| 0.3.0-rc.1 | 不支持 v2.4.x：请用 [v2.3.1](https://github.com/SUKJG1052/DSH-Plugin-Session-Delete/tree/v2.3.1) |
| 0.2.2-rc.5 | 不支持 v2.4.x：请在 0.3 之前的 DSH 上用 [v2.2.0](https://github.com/SUKJG1052/DSH-Plugin-Session-Delete/tree/v2.2.0) |
| 0.2.0 ~ 0.2.2-rc.4 | 不支持：host 使用 `connection.fetch` 与 `subagents` / `schedule` 服务；请用 [v1.0.7](https://github.com/SUKJG1052/DSH-Plugin-Session-Delete/tree/v1.0.7) |
| 0.1.x | 不支持：0.2.0 起 ui-primitives 图标命名与侧栏菜单槽位契约都已变更 |

DSH 0.3.0-rc.2 与 0.3.0-rc.3 都没有向第三方插件公开「按会话释放运行时」的接口，`live-session` 必须使用 SessionStore 的私有 `entry.detach`（两版中均为同一形状）。`engines.dsh` 因此**只精确放行 `0.3.0-rc.2 || 0.3.0-rc.3` 这两个已核对的版本**，不自动接纳未验证的后续版本；运行时还会先核对服务形状，缺失或异常时以 `500 live-state-unknown` / `409 detach-unsupported` 拒绝，不会猜着删。升级 DSH 时需要先重新核对契约与测试，再把新版本加入放行列表。

**已知限制（0.3.0-rc.2 / 0.3.0-rc.3）**：`AgentHandle` 只暴露给创建者，第三方插件无法调用完整的 AgentLoop teardown。插件会等待 `whenIdle`、释放 scope、关闭持久化 writer 并移除 session；原 Agent 仍可能留在 `ctx.agents` 注册表中，直到进程重启或上游提供公开的按会话释放接口。

## 许可证与致谢

MIT，完整文本见 [LICENSE](LICENSE)。本仓库源自 [lsz-asd/dsh-plugin-session-delete](https://github.com/lsz-asd/dsh-plugin-session-delete) 的初始实现，自 v0.4.0 起按 DSH 0.2.x 的接口独立维护；上游与本仓库的版权声明都保留在 LICENSE 中。

**开发协作**：
v2.0.0 的模块化重构（`src/client/`、`src/host/` 的拆分与 cascade 雏形）由 **Gemini 4 Hydrogen** 完成；随后的缺陷修复与验证（客户端单文件 bundle、日志解码与完整性扫描、400/404 语义、真实级联删除、两个冒烟测试）由 **DeepSeek V4.1 Flash** 完成；
v2.2.0 的安全与可靠性改造（扫描完整性判定、停止确认与并发删除保护、级联部分成功报告、标题歧义保护、回归测试扩展）同样由 **DeepSeek V4.1 Flash** 完成；
v2.3.0 的 DSH 0.3.0-rc.1 适配（运行时契约核对、`contextMenus` 目标类别收敛、locale `bind` 兼容、版本声明与文档更新）与 v2.3.1 的活会话释放链加固（按能力探测 detach、去掉未受支持的 fiber teardown、定时任务删除结果校验、冒烟测试扩展）同样由 **DeepSeek V4.1 Flash** 完成。各版本变更细节见 GitHub Releases。
v2.4.1 的宿主端模块化、客户端 runtime 化、安全网恢复与失败报告修复同样由 **DeepSeek V4.1 Flash** 完成并验证。
v2.4.2 的 DSH 0.3.0-rc.3 兼容性核对、版本范围更新、回归测试与实际加载验证同样由 **DeepSeek V4.1 Flash** 完成；本版还纳入此前未发布的评审修复（实现者未记录）。

[English version →](README.en.md)

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
