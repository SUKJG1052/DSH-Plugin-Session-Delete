**简体中文** · [English](README.en.md)

# dsh-plugin-session-delete

**在 DeepSeek Harness 界面里彻底删除会话。** 归档只是隐藏，损坏的会话又删不掉 —— 这个插件补上最后一步：删掉就是真的删掉，**没有回收站，也不能撤销**。

面向 DSH **0.3.0-rc.2**（Web 端与桌面端）；仍在 0.3.0-rc.1 的请用 [v2.3.1](https://github.com/SUKJG1052/DSH-Plugin-Session-Delete/tree/v2.3.1)，0.2.2-rc.5 用 [v2.2.0](https://github.com/SUKJG1052/DSH-Plugin-Session-Delete/tree/v2.2.0)，0.2.1 及更早用 [v1.0.7](https://github.com/SUKJG1052/DSH-Plugin-Session-Delete/tree/v1.0.7)。

<img width="1800" height="1020" alt="删除会话确认弹窗" src="https://github.com/user-attachments/assets/c66f6185-457d-4261-9e10-1b44b9959896" />

## 功能

**界面入口**

- **会话头部垃圾桶按钮**：会话标题右侧的删除动作，运行中会话的提示文案会变成「删除会话（运行中，删除将停止任务）」。
- **侧栏会话行「…」菜单 → 删除会话**：排在宿主自带的 pin / 重命名 / fork / 归档之后。

**确认弹窗**：显示会话名与会话 id；运行中的会话额外给出警告；**必须勾选「我已了解后果，确认删除」**才能点下删除按钮。两个入口都通过同一条页面事件唤起同一个弹窗，从侧栏点删除**不会**切换当前会话。

**删除链路**：会话日志、投影缓存、工作区记账（所有权、置顶与归档标记）一起清掉，经活动的 storageDomain / workspaceRegistry 操作，内存状态与磁盘一致 —— 不会出现下次 flush 又把会话「复活」回来的情况。日志目录删除后会**复查**：确实删干净了才动工作区记账（否则半删的会话会掉进「未分组」），删不干净直接报错而不是假装成功。

**附件清理**：删除会话时顺带回收它独占的附件文件 —— 只删「只有这个会话引用」且 30 分钟内没有变动过的 blob；只要引用扫描不完整（日志读不出、单文件超过 64 MB、超时），就整体跳过，绝不按「没扫到就是没引用」去删。

**Agent 工具**：`workbench_session_delete` 让 agent 也能删会话（返回 Agent / 级联 / 存储 / 残留四段明细，以及 `complete` 或 `PARTIAL` 与逐项失败）；`workbench_session_gc` 清理历史残留（孤儿工作区引用、无日志的投影缓存行、空目录，`attachments: true` 时加扫孤儿附件），默认 dry run。

**中英双语**：所有文案跟随界面语言（设置里的语言或浏览器语言）实时切换。

**插件页展示**：插件标题回退为包名 `@sukjg1052/dsh-plugin-session-delete`，介绍取自 `package.json` 的中英并排 `description`，不再单独维护 locale 文件。

## 安装

插件只发布在 GitHub 上，装法和其他 GitHub 插件一样。

```sh
dsh plugin --profile <profile> add github:SUKJG1052/DSH-Plugin-Session-Delete#v2.4.1
dsh --profile <profile> --dump-config   # 可选：确认配置树里出现 chameleon-session-delete
```

**在界面里装**：侧边栏 →「插件」页 →「添加插件」→ 在「包名或地址」里粘贴 `github:SUKJG1052/DSH-Plugin-Session-Delete#v2.4.1` →「安装」→ 重启 DSH。

**升级**：界面里「卸载 → 再装新版」（安装对话框自己会提示：安装后暂不支持自动更新）；命令行把版本号换成新版再 `add` 一次即可 —— 只要包名不变，pnpm 会替换成新版本。

版本变化与升级说明见 GitHub Releases。

## v2.4.1 变更

这一版主要是内部重构与失败报告加固；界面入口、工具名与参数、正常删除顺序和成功报告字段保持不变。

- 宿主端从单个大文件拆成 `src/index.js` 加十个原生 ESM 模块，每个模块只负责一类工作，依赖单向且没有构建步骤；入口只导出 DSH 加载器需要的 `name`、`inject`、`apply`。
- 客户端仍是单个 classic script，但每次 `apply` 拥有独立 runtime，不再让多次加载共享可写服务；locale 晚到或语言切换时，已挂载的弹窗和菜单会刷新。
- 把删除请求、结果校验、本地清理、通知、刷新与下一会话导航从弹窗组件抽成普通异步流程，目标选择和本地状态清理保持纯函数。
- 删除了已无调用方的日志包装、旧版平铺 sweep 计数器，并让附件 blob 删除共用一条实现。
- 修复了重复目标报告缺字段、投影缓存删除失败被吞或显示成 absent、目标/孤儿附件删除失败被静默、定时任务返回 null/undefined 被算作成功、级联已删除后 release 失败仍说“什么都没删”、损坏的会话列表误清本地状态等可靠性问题。
- 恢复客户端、宿主、入口三套无头冒烟测试，并新增基于 Node 内置测试运行器的契约与回归测试；`npm test` 无需安装依赖。

**卸载**

```sh
dsh plugin --profile <profile> remove @sukjg1052/dsh-plugin-session-delete
```

## 使用

- 想删会话：鼠标移到侧栏会话行 →「…」→「删除会话」，或在会话头部点垃圾桶按钮；勾选确认框后点「删除」。如果标题匹配到多个会话，弹窗会让你先选具体是哪一个。删除成功后客户端会重新拉取会话列表，如果删的正是当前会话，会自动打开剩下的第一个会话。
- 想让 agent 删：直接说清楚要删哪个会话，agent 会调用 `workbench_session_delete`（参数 `sessionId`：裸 id 和 `session-` 前缀两种写法都认，UUID、计数器 id 与自定义 id 都能删）。删一个不存在的会话会明确返回「session not found」，不会假装成功；部分子项失败会明确说 `PARTIAL` 并列出失败项。
- 删除**运行中**的会话会先 `cancel` 并等待其静默（最多 15 秒），正在进行的操作会中断。若 15 秒内没停稳，删除会中止（`409`），此时**什么都不会被删**，稍后重试即可。
- 历史的半删记录（孤儿工作区引用、没有日志的投影缓存行、空目录、残留 spill 与独占附件）：插件启动约 10 秒后只做**只读检查**并在日志里提示；清理请让 agent 运行 `workbench_session_gc`（先 dry run 查看候选，再加 `dryRun: false`，需要附件时加 `attachments: true`）。

## 开发与验证

源码没有构建步骤，也没有额外的运行时依赖。

- `src/index.js`：宿主入口，只注册两个 HTTP 路由（走 `connection.fetch`）、`workbench_session_delete` / `workbench_session_gc` 两个模型工具和启动时的只读探测。
- `src/host/`（10 个原生 ESM 模块）：`core` 负责错误形状、路径与 id 规则；`logs` 负责日志扫描与逐帧解码；`attachments` 负责附件引用与 GC；`spill` 负责临时输出；`storage` 负责投影缓存与工作区记账；`cascade` 负责任务与子代理；`live-session` 负责停止、释放与复查；`delete-session` 编排单会话删除；`sessions` 提供列表与残留清扫；`presentation` 只负责工具文本。
- `src/client.js`：DSH 直接加载的单文件 classic script（`window.__ModuleLoader__.load({ id, factory })`，无 JSX）。每次 `apply` 创建独立 runtime 管理可选服务和 locale 订阅；目标解析和本地状态清理是纯函数；弹窗、按钮与菜单组件只做渲染和事件转发，异步删除流程在 `performDelete`。
- `test/`：`smoke-client.mjs`、`smoke-host.mjs`、`smoke-entry.mjs` 是三套无头冒烟测试；`characterization.test.mjs`、`contracts.test.mjs`、`regressions.test.mjs` 用 Node 内置 `node:test` 锁定纯函数边界、安全契约与已修复缺陷。运行 `npm test` 即可，不需要安装依赖；测试由 `files` 白名单排除，不会进入发布包。

## 兼容性

| DSH 版本 | 状态 |
| --- | --- |
| **0.3.0-rc.2** | 支持（v2.4.1 实测：Node 26.13.1；隔离 DSH 加载、路由与删除、客户端资源加载；测试覆盖删除链路、活会话释放、停止确认、级联部分报告、弹窗与歧义选择） |
| 0.3.0-rc.1 | 不支持 v2.4.x：请用 [v2.3.1](https://github.com/SUKJG1052/DSH-Plugin-Session-Delete/tree/v2.3.1) |
| 0.2.2-rc.5 | 不支持 v2.4.x：请在 0.3 之前的 DSH 上用 [v2.2.0](https://github.com/SUKJG1052/DSH-Plugin-Session-Delete/tree/v2.2.0) |
| 0.2.0 ~ 0.2.2-rc.4 | 不支持：host 使用 `connection.fetch` 与 `subagents` / `schedule` 服务；请用 [v1.0.7](https://github.com/SUKJG1052/DSH-Plugin-Session-Delete/tree/v1.0.7) |
| 0.1.x | 不支持：0.2.0 起 ui-primitives 图标命名与侧栏菜单槽位契约都已变更 |

## 许可证与致谢

MIT，完整文本见 [LICENSE](LICENSE)。本仓库源自 [lsz-asd/dsh-plugin-session-delete](https://github.com/lsz-asd/dsh-plugin-session-delete) 的初始实现，自 v0.4.0 起按 DSH 0.2.x 的接口独立维护；上游与本仓库的版权声明都保留在 LICENSE 中。

**开发协作**：
v2.0.0 的模块化重构（`src/client/`、`src/host/` 的拆分与 cascade 雏形）由 **Gemini 4 Hydrogen** 完成；随后的缺陷修复与验证（客户端单文件 bundle、日志解码与完整性扫描、400/404 语义、真实级联删除、两个冒烟测试）由 **DeepSeek V4.1 Flash** 完成；
v2.2.0 的安全与可靠性改造（扫描完整性判定、停止确认与并发删除保护、级联部分成功报告、标题歧义保护、回归测试扩展）同样由 **DeepSeek V4.1 Flash** 完成；
v2.3.0 的 DSH 0.3.0-rc.1 适配（运行时契约核对、`contextMenus` 目标类别收敛、locale `bind` 兼容、版本声明与文档更新）与 v2.3.1 的活会话释放链加固（按能力探测 detach、去掉未受支持的 fiber teardown、定时任务删除结果校验、冒烟测试扩展）同样由 **DeepSeek V4.1 Flash** 完成。各版本变更细节见 GitHub Releases。
v2.4.1 的宿主端模块化、客户端 runtime 化、安全网恢复与失败报告修复同样由 **DeepSeek V4.1 Flash** 完成并验证。

[English version →](README.en.md)

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
