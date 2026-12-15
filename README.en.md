[简体中文](README.md) · **English**

# dsh-plugin-session-delete

**Delete sessions from the DeepSeek Harness UI — for real.** Archiving only hides them, and a corrupted session just won't go away. This plugin supplies the missing last step: **deletion is permanent, with no recycle bin and no undo.**

Built for DSH **0.3.0-rc.2** (the web client and the desktop app alike); on 0.3.0-rc.1 use [v2.3.1](https://github.com/SUKJG1052/DSH-Plugin-Session-Delete/tree/v2.3.1), on 0.2.2-rc.5 use [v2.2.0](https://github.com/SUKJG1052/DSH-Plugin-Session-Delete/tree/v2.2.0), and on 0.2.1 or older use [v1.0.7](https://github.com/SUKJG1052/DSH-Plugin-Session-Delete/tree/v1.0.7).

<img width="1800" height="1020" alt="Delete-session confirmation dialog" src="https://github.com/user-attachments/assets/c66f6185-457d-4261-9e10-1b44b9959896" />

## Features

**Entry points**

- **Trash button in the conversation header**: the delete action next to the session title; for a running session its tooltip becomes "Delete session (running — deleting will stop the task)".
- **Sidebar session-row "…" menu → Delete session**: placed after the shipped pin / rename / fork / archive group.

**Confirmation dialog**: shows the session name and id, adds a warning when the session is running, and keeps the delete button disabled until **"I understand the consequences. Confirm deletion"** is ticked. Both entry points open the same dialog through one page event, so deleting from the sidebar never switches the conversation.

**Delete chain**: the session log, the projection cache and the workspace accounting (ownership plus the pin and archive sets) are removed together, through the live storageDomain / workspaceRegistry services, so in-memory state and on-disk units stay consistent — a later flush cannot resurrect the session. After removing the log directory the chain **re-checks** the disk: the workspace accounting is only touched once the log is really gone (otherwise a half-deleted session drops into "Ungrouped"), and an incomplete removal is reported as an error instead of a silent success.

**Attachment cleanup**: deleting a session also reclaims the attachment blobs only it referenced — only blobs **referenced by this session alone** that have been untouched for 30 minutes are deleted; when the reference scan cannot complete (unreadable log, a single file above 64 MB, timeout) the GC is skipped entirely, so "absent from a partial scan" never counts as "unreferenced".

**Agent tools**: `workbench_session_delete` lets agents delete sessions (it reports agent / cascade / storage / residue, plus `complete` or `PARTIAL` with per-item failures); `workbench_session_gc` cleans residue (ghost workspace references, projection rows without a log, empty directories, plus orphaned attachments with `attachments: true`) and defaults to a dry run.

**Bilingual**: all copy follows the UI language (the language setting or the browser language) and switches live.

**Plugins page entry**: the plugin title falls back to the package name `@sukjg1052/dsh-plugin-session-delete`, and the description comes from the bilingual `description` in `package.json`; no separate locale files are kept.

## Safety semantics

An irreversible delete must **stop safely** in the worst case and report what really happened. What follows is the contract: when a condition is not met the plugin aborts — it does not guess and it does not settle for a fallback.

**An incomplete scan is "unknown", never "empty"**

- A failed directory read (permissions, a wrong `DSH_HOME`, a file where a directory belongs) is recorded as unknown and kept strictly apart from empty.
- When the scan is incomplete the residue sweep **skips the whole round** (`skipped` + `incomplete` + the reason): no workspace references, projection rows, empty directories or attachment blobs are touched.
- Deleting one session probes the sessions root first: if it cannot be read in full the answer is `500 scan-incomplete` and **not one byte is deleted**.
- A readable but genuinely empty sessions root is reported as skipped; it is never read as "every projection row is an orphan".

**Startup only inspects, it never cleans**

- About 10 seconds after start the plugin runs a single **read-only probe**: residue found means one log line and nothing else.
- Applying cleanup is only ever your call through `workbench_session_gc`, keeping the **dry-run → apply** two-step flow: the report lists candidates, actual removals, skips and failures separately, and "attempted" never counts as "deleted".

**No deletion until the agent is provably stopped**

- "Cancel requested", "idle confirmed", "runtime scope released" and "session / write handle and `SessionWriteLease` released" are recorded separately and never stand in for each other.
- `whenIdle()` timing out (15 s by default) or rejecting, `scope.dispose()` timing out (5 s) or rejecting, or an unconfirmed handle release **aborts first**: log, projection cache and workspace accounting stay untouched, with a distinguishable `409` status (`agent-idle-timeout` / `agent-scope-timeout` / `session-release-unconfirmed` and friends) and a reason you can retry.
- A timed-out wait never continues deleting in the background, and a per-session concurrent-delete guard answers a second request with `409 delete-in-progress`, so a retry cannot race the first attempt.

**A partial cascade is reported as partial**

- Subagent and scheduled-task cleanup returns a structured report: `found / deleted / failed / skipped`, with duplicates and diagnostic sessions marked skipped.
- No child failure is swallowed: the parent result carries `complete: false` (the UI says "session deleted, but some items could not be cleaned up"; the tool lists every failure), so a partial success is never dressed up as a full one.
- A retry only handles what is still outstanding; the report never claims that already-deleted data can be restored.

**Title ambiguity never picks a target**

- Every normal entry point prefers, and as far as possible only sends, the stable `sessionId`; the title is display copy.
- For the legacy title-only entry: zero matches shows "not found", exactly one match goes straight to confirmation, and **several matches show a chooser (title + session id + running badge)** — no "contains the title" or fork-suffix-stripped first hit ever opens a confirmable delete.
- The chosen id is re-validated (safe, still listed) immediately before the request, so a stale dialog cannot delete the wrong session.

## Installation

The plugin is published on GitHub only; it installs like any other GitHub plugin.

```sh
dsh plugin --profile <profile> add github:SUKJG1052/DSH-Plugin-Session-Delete#v2.4.1
dsh --profile <profile> --dump-config   # optional: confirm chameleon-session-delete is in the tree
```

**Install from the UI**: Sidebar → "Plugins" page → "Add plugin" → paste `github:SUKJG1052/DSH-Plugin-Session-Delete#v2.4.1` into "Package name or URL" → "Install" → restart DSH.

**Upgrading**: in the UI, uninstall and install the new version (the install dialog says so itself: there is no automatic update yet); on the command line, run `add` again with the new version — as long as the package name is unchanged, pnpm replaces the version.

Per-version changes and upgrade notes live in GitHub Releases.

## Changes in v2.4.1

This release is mainly an internal refactor and a hardening of failure reports. Entry points, tool names and parameters, the normal delete order, and success-report fields are unchanged.

- The host half moved from one monolith to `src/index.js` plus ten native ESM modules, each with one responsibility and a one-way dependency direction. There is no build step; the entry only exports the loader contract `name`, `inject`, `apply`.
- The client stays one classic script, but every `apply` now owns a runtime instead of sharing mutable services. A late-arriving locale or an active language switch refreshes mounted dialogs and menu observation.
- The delete request, result validation, local cleanup, notice, refresh and next-session navigation moved out of the dialog component into a plain async flow. Target selection and local-state cleanup remain pure functions.
- Two unused log wrappers and legacy flat sweep counters were removed, and both attachment-removal paths now share one implementation.
- Fixed duplicate-result reports missing fields, projection-cache delete failures being swallowed or shown as absent, silent target/orphan attachment delete failures, null/undefined scheduled-task responses counted as success, misleading "nothing was deleted" text after cascade removals, and malformed live lists sweeping local state.
- Restored the client, host and entry headless smoke suites and added contract/regression tests on Node's built-in test runner. `npm test` needs no installed dependencies.

**Uninstall**

```sh
dsh plugin --profile <profile> remove @sukjg1052/dsh-plugin-session-delete
```

## Usage

- To delete a session: hover a sidebar row → "…" → "Delete session", or click the trash button in the conversation header; tick the consent box, then click Delete. If the title matches several sessions the dialog asks you which one first. The client re-fetches the session list afterwards, and if the deleted session was the current one it opens the first remaining session.
- To have an agent delete one: describe which session to delete and the agent calls `workbench_session_delete` (parameter `sessionId`: the bare id and the `session-` prefixed form both work, and UUIDs, counter ids and custom ids are all accepted). Deleting an id that does not exist answers "session not found" instead of pretending to succeed; a partial cascade says `PARTIAL` and lists the failed items.
- Deleting a **running** session cancels its agent and waits for quiescence (at most 15 seconds); work in progress is interrupted. If it does not settle within that window the delete aborts with `409` and **nothing is deleted** — just retry later.
- Ghost records left by older versions or by hand-deleting logs (orphaned workspace references, projection rows without a log, empty directories, leftover spill files and exclusive attachments): about 10 seconds after start the plugin only **reads** and logs a hint; to clean them, have an agent run `workbench_session_gc` (dry run first, then `dryRun: false`, plus `attachments: true` for attachments).

## Development & verification

The source has no build step and no extra runtime dependencies.

- `src/index.js`: the host entry. It only registers the two HTTP routes (through `connection.fetch`), the `workbench_session_delete` / `workbench_session_gc` model tools, and the read-only startup probe.
- `src/host/` (ten native ESM modules): `core` owns the error shape and path/id rules; `logs` owns log scans and frame-by-frame decoding; `attachments` owns attachment references and GC; `spill` owns temporary output; `storage` owns the projection cache and workspace accounting; `cascade` owns tasks and subagents; `live-session` owns stopping, release and verification; `delete-session` orchestrates one-session deletion; `sessions` provides listing and the residue sweep; `presentation` only formats tool text.
- `src/client.js`: one classic script loaded directly by DSH (`window.__ModuleLoader__.load({ id, factory })`, no JSX). Each `apply` creates its own runtime for optional services and locale subscriptions. Target resolution and local-state cleanup are pure functions; the dialog, button and menu components handle rendering and event forwarding, while the async delete flow lives in `performDelete`.
- `test/`: `smoke-client.mjs`, `smoke-host.mjs` and `smoke-entry.mjs` are the three headless smoke suites; `characterization.test.mjs`, `contracts.test.mjs` and `regressions.test.mjs` use Node's built-in `node:test` to pin pure-helper boundaries, safety contracts and fixed defects. Run `npm test`; nothing needs installing. The `files` whitelist keeps tests out of the published package.

The contract in "Safety semantics" above remains the behaviour boundary when changing the host delete chain.

## Compatibility

| DSH version | Status |
| --- | --- |
| **0.3.0-rc.2** | Supported — v2.4.1 verified on Node 26.13.1: isolated DSH load, routes and deletion, served client bundle; tests cover the delete chain, live-session release, stop confirmation, partial cascade reporting, the dialog and ambiguity handling |
| 0.3.0-rc.1 | Not supported by v2.4.x: use [v2.3.1](https://github.com/SUKJG1052/DSH-Plugin-Session-Delete/tree/v2.3.1) |
| 0.2.2-rc.5 | Not supported by v2.4.x: on a pre-0.3 DSH use [v2.2.0](https://github.com/SUKJG1052/DSH-Plugin-Session-Delete/tree/v2.2.0) |
| 0.2.1 – 0.2.2-rc.4 | Not supported: the host uses `connection.fetch` and the `subagents` / `schedule` services; use [v1.0.7](https://github.com/SUKJG1052/DSH-Plugin-Session-Delete/tree/v1.0.7) |
| 0.2.0-rc.x | Not supported, same reason; use v1.0.7 |
| 0.1.x | Not supported: since 0.2.0 the ui-primitives icon naming and the sidebar menu slot contract both changed |

Node: `^24.22.3 || >=26.13.1` (the same range DSH 0.3 requires). Runtimes below it lack log decompression: the plugin still deletes logs and accounting, it just **skips the attachment GC** (it never deletes on a guess).

## License & credits

MIT — see [LICENSE](LICENSE) for the full text. This repository started from [lsz-asd/dsh-plugin-session-delete](https://github.com/lsz-asd/dsh-plugin-session-delete) and has been maintained independently against the DSH 0.2.x interfaces since v0.4.0; both the upstream and this repository's copyright notices are kept in the LICENSE file.

**Development**: the v2.0.0 modular refactor (splitting `src/client/` and `src/host/`, plus the first cut of the cascade) was done by **Gemini 4 Hydrogen**; the follow-up fixes and verification (the single-file client bundle, log decoding with completeness checks, 400/404 semantics, real cascade deletion, and both smoke suites) were done by **DeepSeek V4.1 Flash**; the v2.2.0 safety work (scan-completeness accounting, stop confirmation and the concurrent-delete guard, partial-cascade reporting, ambiguity protection, and the expanded regression tests) was also done by **DeepSeek V4.1 Flash**; the v2.3.0 adaptation to DSH 0.3.0-rc.1 (runtime contract review, `contextMenus` target-kind convergence, locale `bind` compatibility, version declarations and documentation) and the v2.3.1 live-session release hardening (capability-probed detach, no unsupported fiber teardown, scheduled-task delete verification, expanded smoke tests) were also done by **DeepSeek V4.1 Flash**. Per-version details live in GitHub Releases.
The v2.4.1 host modularisation, client runtime isolation, restored safety net and failure-report fixes were also done and verified by **DeepSeek V4.1 Flash**.

[← 简体中文](README.md)

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
