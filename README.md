**简体中文** · [English](README.en.md)

# dsh-plugin-session-delete

**在 DeepSeek Harness 界面里彻底删除会话。** 归档只是隐藏，损坏的会话又删不掉 —— 这个插件补上最后一步：删掉就是真的删掉，**没有回收站，也不能撤销**。

面向 DSH **0.2.2-rc.5**（Web 端与桌面端）；旧版本 DSH 请用 [v1.0.7](https://github.com/SUKJG1052/DSH-Plugin-Session-Delete/tree/v1.0.7)。

<img width="1800" height="1020" alt="删除会话确认弹窗" src="https://github.com/user-attachments/assets/c66f6185-457d-4261-9e10-1b44b9959896" />

## 功能

**界面入口**

- **会话头部垃圾桶按钮**：会话标题右侧的删除动作，运行中会话的提示文案会变成「删除会话（运行中，删除将停止任务）」。
- **侧栏会话行「…」菜单 → 删除会话**：排在宿主自带的 pin / 重命名 / fork / 归档之后。

**确认弹窗**：显示会话名与会话 id；运行中的会话额外给出警告；**必须勾选「我已了解后果，确认删除」**才能点下删除按钮。两个入口都通过同一条页面事件唤起同一个弹窗，从侧栏点删除**不会**切换当前会话。

**级联删除（v2.0.0 新增）**

- **子代理会话**：先打断（`interrupt`）再按与父会话完全相同的删除链路逐个删除，子会话的日志、投影缓存、工作区记账与残留一起清掉；递归有 visited 去重与 200 个会话的上限。
- **定时任务**：任何以该会话为目标（`target.sessionId`）或涉及该会话（`involvedSessionIds`）的任务都会被删除 —— 留着它们只会往一个已经不存在会话投递。

**删除链路**：会话日志、投影缓存、工作区记账（所有权、置顶与归档标记）一起清掉，经活动的 storageDomain / workspaceRegistry 操作，内存状态与磁盘一致 —— 不会出现下次 flush 又把会话「复活」回来的情况。日志目录删除后会**复查**：确实删干净了才动工作区记账（否则半删的会话会掉进「未分组」），删不干净直接报错而不是假装成功。

**日志按 zstd 帧解码**：JSONL 后端每次写入追加一个 zstd 帧，因此日志是**拼接的 zstd 流**，单次 `zstdDecompressSync` 只解第一帧。插件逐帧走完，这样才拿得到会话引用的附件哈希 —— 附件 GC 只删「只有这个会话引用」且 30 分钟没有变动过的 blob；只要扫描不完整（日志读不出、超过 64 MB、超时），就整体跳过，绝不按「没扫到就是没引用」去删。

**Agent 工具**：`workbench_session_delete` 让 agent 也能删会话（返回级联、存储、残留三段明细）；`workbench_session_gc` 清理历史残留（孤儿工作区引用、无日志的投影缓存行、空目录，`attachments: true` 时加扫孤儿附件），默认 dry run。

**中英双语**：所有文案跟随界面语言（设置里的语言或浏览器语言）实时切换。

**插件页展示**：插件列表里显示本地化标题「删除会话」与一句说明（`locale/zh.json` / `locale/en.json`），不再是包名。

## 安装

插件只发布在 GitHub 上，装法和其他 GitHub 插件一样。

```sh
dsh plugin --profile <profile> add github:SUKJG1052/DSH-Plugin-Session-Delete#v2.0.1
dsh --profile <profile> --dump-config   # 可选：确认配置树里出现 chameleon-session-delete
```

**在界面里装**：侧边栏 →「插件」页 →「添加插件」→ 在「包名或地址」里粘贴 `github:SUKJG1052/DSH-Plugin-Session-Delete#v2.0.1` →「安装」→ 重启 DSH。

**升级**：界面里「卸载 → 再装新版」（安装对话框自己会提示：安装后暂不支持自动更新）；命令行把版本号换成新版再 `add` 一次即可 —— 只要包名不变，pnpm 会替换成新版本。

**v2.0.1**：只改文档（安装地址、致谢署名），代码与 v2.0.0 完全相同；已经装了 v2.0.0 的，换 tag 重装即可，行为没有任何变化。

**卸载**

```sh
dsh plugin --profile <profile> remove @sukjg1052/dsh-plugin-session-delete
```

## 使用

- 想删会话：鼠标移到侧栏会话行 →「…」→「删除会话」，或在会话头部点垃圾桶按钮；勾选确认框后点「删除」。删除成功后客户端会重新拉取会话列表，如果删的正是当前会话，会自动打开剩下的第一个会话。
- 想让 agent 删：直接说清楚要删哪个会话，agent 会调用 `workbench_session_delete`（参数 `sessionId`：裸 id 和 `session-` 前缀两种写法都认，UUID、计数器 id 与自定义 id 都能删）。删一个不存在的会话会明确返回「session not found」，不会假装成功。
- 删除**运行中**的会话会先 `cancel` 并等待其静默（最多 15 秒），正在进行的操作会中断。
- 历史的半删记录（孤儿工作区引用、没有日志的投影缓存行、空目录、残留 spill 与独占附件）在 DSH 启动约 10 秒后自动扫一次；附件孤儿需要另外让 agent 运行 `workbench_session_gc`（先 dry run 查看，再加 `dryRun: false` 与 `attachments: true` 执行）。

## 开发与验证

源码是模块化的，**仓库里提交的 `src/client.js` 是生成物**：

```sh
npm run build:client        # src/client/*.js  →  src/client.js（单文件 classic script）
npm run check:client        # 只检查生成物是否最新（改了源码没重建会失败）
npm test                    # 生成物校验 + 客户端冒烟 + host 删除链路冒烟
```

- `src/index.js`：路由与工具注册。两个 HTTP 路由走 `connection.fetch`（`/api/chameleon.session.list`、`/api/chameleon.session.delete`），由 DSH 统一做 Host/Origin 围栏与 cookie/token 鉴权。
- `src/host/`：`util`（路径与 id 安全）、`logs`（zstd 帧解码、日志扫描、目录删除）、`attachments`（内容寻址附件 GC）、`spill`（工具输出临时文件）、`state`（投影缓存 + 工作区记账）、`cascade`（子代理与定时任务）、`core`（删除链路、会话列表、残留清扫）。
- `src/client/*.js`：ESM 源文件（`api` 常量、`icons`、`locale`、`storage` 本地状态清理、`services` 服务句柄与标题解析、`dialog`、`buttons`、`entry`）。DSH 把插件的客户端一半当作**一个** classic script 加载（`window.__ModuleLoader__.load({ id, factory })`，`require` 取 `react` / `@deepseek-ai/dsh-client-ui-primitives`），所以构建脚本把它们内联进单文件。
- `scripts/smoke-client.mjs`：用桩 loader + 迷你 React 跑完整弹窗流程（未勾选不能删 → 勾选 → POST → 刷新列表 → 清 localStorage）。
- `scripts/smoke-host.mjs`：在仓库内临时 DSH home 上跑真实删除链路（zstd 日志解码、独占附件删除、共享附件保留、扫描不完整时跳过、404/400、级联删子会话与定时任务、dry run 清扫）。

## 兼容性

| DSH 版本 | 状态 |
| --- | --- |
| **0.2.2-rc.5** | 支持（本版本实测：路由、工具、删除链路、级联、客户端弹窗） |
| 0.2.1 ~ 0.2.2-rc.4 | 不支持 v2.0.0：host 改用 `connection.fetch` 与 `subagents` / `schedule` 服务；请用 [v1.0.7](https://github.com/SUKJG1052/DSH-Plugin-Session-Delete/tree/v1.0.7) |
| 0.2.0-rc.x | 不支持：同上，用 v1.0.7 |
| 0.1.x | 不支持：0.2.0 起 ui-primitives 图标命名与侧栏菜单槽位契约都已变更 |

Node：`>=20`。zstd 解压 API 在 Node 22.15+ / 24 才有；在没有它的运行时上插件照常删除日志与记账，只是**自动跳过附件 GC**（不会误删）。

## 许可证与致谢

MIT，完整文本见 [LICENSE](LICENSE)。本仓库源自 [lsz-asd/dsh-plugin-session-delete](https://github.com/lsz-asd/dsh-plugin-session-delete) 的初始实现，自 v0.4.0 起按 DSH 0.2.x 的接口独立维护；上游与本仓库的版权声明都保留在 LICENSE 中。

**开发协作**：v2.0.0 的模块化重构（`src/client/`、`src/host/` 的拆分与 cascade 雏形）由 **Gemini 4 Hydrogen** 完成；随后的缺陷修复与验证（客户端单文件 bundle、zstd 日志逐帧解码、400/404 语义、真实级联删除、两个冒烟测试）由 **DeepSeek V4.1 Flash** 完成。

[English version →](README.en.md)

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
