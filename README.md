**简体中文** · [English](README.en.md)

# dsh-plugin-session-delete

**在 DeepSeek Harness 界面里彻底删除会话。** 归档只是隐藏，损坏的会话又删不掉 —— 这个插件补上最后一步：删掉就是真的删掉，**没有回收站，也不能撤销**。

面向 DSH **0.3.0-rc.1**（Web 端与桌面端）；仍在 0.2.2-rc.5 的请用 [v2.2.0](https://github.com/SUKJG1052/DSH-Plugin-Session-Delete/tree/v2.2.0)，0.2.1 及更早用 [v1.0.7](https://github.com/SUKJG1052/DSH-Plugin-Session-Delete/tree/v1.0.7)。

<img width="1800" height="1020" alt="删除会话确认弹窗" src="https://github.com/user-attachments/assets/c66f6185-457d-4261-9e10-1b44b9959896" />

## 功能

**界面入口**

- **会话头部垃圾桶按钮**：会话标题右侧的删除动作，运行中会话的提示文案会变成「删除会话（运行中，删除将停止任务）」。
- **侧栏会话行「…」菜单 → 删除会话**：排在宿主自带的 pin / 重命名 / fork / 归档之后。

**确认弹窗**：显示会话名与会话 id；运行中的会话额外给出警告；**必须勾选「我已了解后果，确认删除」**才能点下删除按钮。两个入口都通过同一条页面事件唤起同一个弹窗，从侧栏点删除**不会**切换当前会话。

**删除链路**：会话日志、投影缓存、工作区记账（所有权、置顶与归档标记）一起清掉，经活动的 storageDomain / workspaceRegistry 操作，内存状态与磁盘一致 —— 不会出现下次 flush 又把会话「复活」回来的情况。日志目录删除后会**复查**：确实删干净了才动工作区记账（否则半删的会话会掉进「未分组」），删不干净直接报错而不是假装成功。

**日志按 zstd 帧解码**：JSONL 后端每次写入追加一个 zstd 帧，因此日志是**拼接的 zstd 流**，单次 `zstdDecompressSync` 只解第一帧。插件逐帧走完，这样才拿得到会话引用的附件哈希 —— 附件 GC 只删「只有这个会话引用」且 30 分钟没有变动过的 blob；只要扫描不完整（日志读不出、超过 64 MB、超时），就整体跳过，绝不按「没扫到就是没引用」去删。

## 安全语义

不可逆的删除必须在最坏情况下也能**安全停下**，并如实报告结果。

**扫描不完整 ≠ 目录为空**

- 目录读取失败（权限、`DSH_HOME` 指错、本该是目录的地方是个文件）现在会标记为「未知」，不再被当成「空」。
- 扫描不完整时，残留清扫**整轮跳过**（`skipped` + `incomplete` + 原因），不清工作区引用、不清投影行、不删空目录、不碰附件。
- 删除单个会话前先探测：会话根目录读不全就直接 `500 scan-incomplete` 返回，**一个字节都不删**。
- 可读但确实为空的会话根目录只报告「跳过」，绝不会被解释成「所有投影行都是孤儿」。

**启动不再自动清理**

插件启动后只在约 10 秒时做一次**只读检查**（发现残留就在日志里提示一句），真正应用清理必须由你通过 `workbench_session_gc` 明确发起，并保留**先 dry run、后 apply** 两步流程：报告里分别列出候选项、实际删除项、跳过项与失败原因，「尝试删除」不算「已删除」。

**Agent 没停稳就不删**

- 「发出 cancel」「等待空闲成功」「运行时 scope 已释放」「会话/写入句柄与 `SessionWriteLease` 已释放」分别记录，互不冒充。
- `whenIdle()` 超时（默认 15 秒）或拒绝、`scope.dispose()` 超时（默认 5 秒）或拒绝、无法确认句柄已释放时，**先中止**：日志、投影缓存、工作区记账都不动，返回可区分的状态（`409 agent-idle-timeout` / `agent-scope-timeout` / `session-release-unconfirmed`）与可重试原因。
- 超时的等待不会在后台继续删：删除先停稳再动手，加上**同一会话的并发删除保护**（第二次请求直接 `409 delete-in-progress`），重试不会与前一次互相踩。

**级联部分失败如实报告**

- 子会话与定时任务清理改为结构化报告：`发现 / 成功 / 失败 / 跳过`，重复项与诊断会话标记为 skipped。
- 任何一个子项失败都不会被吞掉：父会话结果标记 `complete: false`（界面提示「会话已删除，但部分子项未能清理」，工具输出逐项列出失败原因），不再把部分成功伪装成全部成功。
- 重试只处理尚未完成的项；已经删掉的数据无法恢复，报告里也不会这么声称。

**标题歧义不会自动选目标**

- 所有正常入口优先并尽量只传稳定 `sessionId`，标题只用于展示。
- 必须走标题回退的旧入口：零个匹配显示「找不到」，唯一匹配直接进确认，**多个匹配则列出候选（标题 + 会话 id + 运行中标记）由你选择** —— 不会拿「包含标题」或剥离 fork 后缀后的第一个结果直接开确认框。
- 发送前再次校验目标 id 合法且仍存在于列表，避免用过期弹窗删错会话。

**Agent 工具**：`workbench_session_delete` 让 agent 也能删会话（返回 Agent / 级联 / 存储 / 残留四段明细，以及 `complete` 或 `PARTIAL` 与逐项失败）；`workbench_session_gc` 清理历史残留（孤儿工作区引用、无日志的投影缓存行、空目录，`attachments: true` 时加扫孤儿附件），默认 dry run。

**中英双语**：所有文案跟随界面语言（设置里的语言或浏览器语言）实时切换。

**插件页展示**：插件列表里显示本地化标题「删除会话」与一句说明（`locale/zh.json` / `locale/en.json`），不再是包名。

## 安装

插件只发布在 GitHub 上，装法和其他 GitHub 插件一样。

```sh
dsh plugin --profile <profile> add github:SUKJG1052/DSH-Plugin-Session-Delete#v2.3.1
dsh --profile <profile> --dump-config   # 可选：确认配置树里出现 chameleon-session-delete
```

**在界面里装**：侧边栏 →「插件」页 →「添加插件」→ 在「包名或地址」里粘贴 `github:SUKJG1052/DSH-Plugin-Session-Delete#v2.3.1` →「安装」→ 重启 DSH。

**升级**：界面里「卸载 → 再装新版」（安装对话框自己会提示：安装后暂不支持自动更新）；命令行把版本号换成新版再 `add` 一次即可 —— 只要包名不变，pnpm 会替换成新版本。

版本变化与升级说明见 GitHub Releases。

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

源码是模块化的，**仓库里提交的 `src/client.js` 是生成物**：

```sh
npm run build:client        # src/client/*.js  →  src/client.js（单文件 classic script）
npm run check:client        # 只检查生成物是否最新（改了源码没重建会失败）
npm test                    # 生成物校验 + 客户端冒烟 + host 删除链路冒烟 + 入口（路由/工具）冒烟
```

- `src/index.js`：路由与工具注册。两个 HTTP 路由走 `connection.fetch`（`/api/chameleon.session.list`、`/api/chameleon.session.delete`），由 DSH 0.3 统一做 Host/Origin 围栏与 cookie/token 鉴权；删除失败时返回 `{ ok:false, error, code, details }`。
- `src/host/`：`util`（路径与 id 安全、目录读取的「空 / 未知」区分、带超时的等待）、`logs`（zstd 帧解码、可判定完整性的日志扫描、目录删除）、`attachments`（内容寻址附件 GC，支持 dry run）、`spill`（工具输出临时文件）、`state`（投影缓存 + 工作区记账 + 空目录探测）、`cascade`（子代理与定时任务的结构化报告）、`core`（删除链路、会话列表、残留清扫、并发删除保护）。
- `src/client/*.js`：ESM 源文件（`api` 常量、`icons`、`locale`、`storage` 本地状态清理、`services` 服务句柄与标题候选解析、`dialog`、`buttons`、`entry`）。DSH 把插件的客户端一半当作**一个** classic script 加载（`window.__ModuleLoader__.load({ id, factory })`，`require` 取 `react` / `@deepseek-ai/dsh-client-ui-primitives`），所以构建脚本把它们内联进单文件。
- `scripts/smoke-client.mjs`：用桩 loader + 迷你 React 跑完整弹窗流程（未勾选不能删 → 勾选 → POST → 刷新列表 → 清 localStorage），并覆盖标题歧义（多候选必须选择、发送的是所选 id）、删除失败保留弹窗、找不到 / 列表不可用状态、本地状态清理的边界。
- `scripts/smoke-host.mjs`：在仓库内临时 DSH home 上跑真实删除链路，10 组场景覆盖：完整扫描 + 级联 + 附件 GC；dry run 零写入、apply 只删证实的孤儿；扫描不完整时不删任何东西；Agent 空闲超时与 scope 超时中止删除；日志删不掉时保留工作区记账且重试成功；级联部分失败 / 重复项逐项报告；schedule 服务缺失；并发删除被拒；空会话根目录只报告跳过。
- `scripts/smoke-entry.mjs`：用一个本地桩顶替宿主的 `@deepseek-ai/dsh-tools`，验证两条 HTTP 路由与两个模型的注册、`200/400/404/409/413` 与 `{ code, details }` 错误体、删除成功/部分成功的工具文案、以及启动探测只读且可释放。

## 兼容性

| DSH 版本 | 状态 |
| --- | --- |
| **0.3.0-rc.1** | 支持（v2.3.1 实测：Node 26.13.1；路由、工具、删除链路、活会话释放、停止确认、级联部分报告、客户端弹窗与歧义选择） |
| 0.2.2-rc.5 | 不支持 v2.3.x：请在 0.3 之前的 DSH 上用 [v2.2.0](https://github.com/SUKJG1052/DSH-Plugin-Session-Delete/tree/v2.2.0) |
| 0.2.1 ~ 0.2.2-rc.4 | 不支持：host 使用 `connection.fetch` 与 `subagents` / `schedule` 服务；请用 [v1.0.7](https://github.com/SUKJG1052/DSH-Plugin-Session-Delete/tree/v1.0.7) |
| 0.2.0-rc.x | 不支持：同上，用 v1.0.7 |
| 0.1.x | 不支持：0.2.0 起 ui-primitives 图标命名与侧栏菜单槽位契约都已变更 |

Node：`^24.22.3 || >=26.13.1`（DSH 0.3 的要求）。zstd 解压 API 在 Node 22.15+ / 24 才有；在没有它的运行时上插件照常删除日志与记账，只是**自动跳过附件 GC**（不会误删）。

## 许可证与致谢

MIT，完整文本见 [LICENSE](LICENSE)。本仓库源自 [lsz-asd/dsh-plugin-session-delete](https://github.com/lsz-asd/dsh-plugin-session-delete) 的初始实现，自 v0.4.0 起按 DSH 0.2.x 的接口独立维护；上游与本仓库的版权声明都保留在 LICENSE 中。

**开发协作**：v2.0.0 的模块化重构（`src/client/`、`src/host/` 的拆分与 cascade 雏形）由 **Gemini 4 Hydrogen** 完成；随后的缺陷修复与验证（客户端单文件 bundle、zstd 日志逐帧解码、400/404 语义、真实级联删除、两个冒烟测试）由 **DeepSeek V4.1 Flash** 完成；v2.2.0 的安全与可靠性改造（扫描完整性判定、停止确认与并发删除保护、级联部分成功报告、标题歧义保护、回归测试扩展）同样由 **DeepSeek V4.1 Flash** 完成；v2.3.0 的 DSH 0.3.0-rc.1 适配（运行时契约核对、`contextMenus` 目标类别收敛、locale `bind` 兼容、版本声明与文档更新）与 v2.3.1 的活会话释放链加固（按能力探测 detach、去掉未受支持的 fiber teardown、定时任务删除结果校验、冒烟测试扩展）同样由 **DeepSeek V4.1 Flash** 完成。各版本变更细节见 GitHub Releases。

[English version →](README.en.md)

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
