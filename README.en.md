[简体中文](README.md) · **English**

# dsh-plugin-session-delete

> [!IMPORTANT]
> **End of Life / Archived (Final release `v2.7.2`)**: Starting with DeepSeek Harness **0.4.1** (verified on `0.4.1-alpha.2`), permanent session deletion is natively built into both the host and UI (sidebar row "…" menu → **Delete session** + confirmation dialog, orchestrated by `WorkspaceRegistry.deleteSession` and the `workspace/session-stop` / `workspace/session-deleted` lifecycle covering live Agent release, jobs, schedules, subagent & side-conversation cascades, persistence deletion reservations, projection cache and search index eviction).
>
> - **Users on DSH 0.4.1-alpha / 0.4.1 and later**: You no longer need this plugin — please uninstall it (`dsh plugin --profile <profile> remove @sukjg1052/dsh-plugin-session-delete`, or uninstall it from the Plugins page) and use DSH's built-in session deletion instead. `v2.7.2` caps `engines.dsh` at `<0.4.1-0` so DSH 0.4.1+ automatically refuses to load the plugin and avoids duplicate "Delete session" menu items.
> - **Users still on DSH 0.3.0-rc.2 – 0.4.0**: You may continue using this final `v2.7.2` release; no further features or adaptations will be published.

**Delete sessions from the DeepSeek Harness UI — for real.** Archiving only hides them, and a corrupted session just won't go away. Before DSH 0.4.1 shipped built-in session deletion, this plugin supplied the missing last step: **deletion is permanent, with no recycle bin and no undo.**

This final `v2.7.2` release is built for DSH **0.4.0-rc.1** and remains compatible with **0.4.0-alpha.1 – 0.4.0** and **0.3.x**, on the web client and the desktop app. `engines.dsh` is `^0.3.0-rc.2 || >=0.4.0-alpha.1 <0.4.1-0` — `>=0.3.0-rc.2 <0.4.0-0` and `>=0.4.0-alpha.1 <0.4.1-0`: everything from 0.3.0-rc.2 through 0.4.0 is admitted, and 0.4.1-alpha.1 and later are refused automatically because DSH 0.4.1 ships native session deletion. See the compatibility table below for what was actually tested on each release. 0.3.0-rc.1 still uses [v2.3.1](https://github.com/SUKJG1052/DSH-Plugin-Session-Delete/tree/v2.3.1), 0.2.2-rc.5 uses [v2.2.0](https://github.com/SUKJG1052/DSH-Plugin-Session-Delete/tree/v2.2.0), and 0.2.1 or older uses [v1.0.7](https://github.com/SUKJG1052/DSH-Plugin-Session-Delete/tree/v1.0.7).

<img width="1800" height="1020" alt="Delete-session confirmation dialog" src="https://github.com/user-attachments/assets/c66f6185-457d-4261-9e10-1b44b9959896" />

## Features

**Entry points**

- **Trash button in the conversation header**: the delete action next to the session title; for a running session its tooltip becomes "Delete session (running — deleting will stop the task)".
- **Sidebar session-row "…" menu → Delete session**: placed after the shipped pin / rename / fork / archive group.

**Confirmation dialog**: shows the session name and id, adds a warning when the session is running, and keeps the delete button disabled until **"I understand the consequences. Confirm deletion"** is ticked. Both entry points open the same dialog through one page event, so deleting from the sidebar never switches the conversation.

**Delete chain**: the session log, the projection cache and the workspace accounting (ownership plus the pin and archive sets) are removed together. Projection rows are never skipped because a pre-delete in-memory `get` missed them: `delete` is queued unconditionally on the domain's write chain (behind the asynchronous `put` fired by detach), then re-checked and re-deleted in later verification slots; a row that still exists is reported as a failure. A live session must confirm `whenIdle`, detach from the session store, and pass a public `sessionPersistence.open(id, 'write')` probe (the probe handle is closed again immediately) before its log may be removed; without that lease evidence the delete aborts with 409 before touching the log. After removing the log directory the chain **re-checks** the disk: the workspace accounting is only touched once the log is really gone (otherwise a half-deleted session drops into "Ungrouped"), and an incomplete removal is reported as an error instead of a silent success.

**Attachment cleanup**: deleting a session also reclaims the attachment blobs only it referenced — only blobs **referenced by this session alone** that have been untouched for 30 minutes are deleted; when the reference scan cannot complete (any unreadable directory or log, a single file above 64 MB, timeout) the GC is skipped entirely, so "absent from a partial scan" never counts as "unreferenced".

**Release and cascade boundaries**: a missing, timed-out or rejecting `whenIdle()`, a timed-out/rejecting `scope.dispose()` when exposed, or `unconfirmed` / `unknown` lease evidence all abort before the log, projection cache or workspace accounting is touched (409). Without a persistence service the lease is reported as `not-applicable`, never as `released`. Subagent `corrupt` / `unavailable` diagnostics are failures and make `complete: false`; one cascade handles at most 200 sessions including the root, and children beyond that budget are itemised as `cascade-limit` failures instead of reporting a clean success.

**Bilingual**: all copy follows the UI language (the language setting or the browser language) and switches live.

## Safety semantics

An irreversible delete must **stop safely** in the worst case and report what really happened. What follows is the contract: when a condition is not met the plugin aborts — it does not guess and it does not settle for a fallback.

**An incomplete scan is "unknown", never "empty"**

- A failed directory read (permissions, a wrong `DSH_HOME`, a file where a directory belongs) is recorded as unknown and kept strictly apart from empty.
- When the scan is incomplete the residue sweep **skips the whole round** (`skipped` + `incomplete` + the reason): no workspace references, projection rows, empty directories or attachment blobs are touched.
- Deleting one session probes the sessions root first: if it cannot be read in full the answer is `500 scan-incomplete` and **not one byte is deleted**.
- A readable but genuinely empty sessions root is reported as skipped; it is never read as "every projection row is an orphan".

**Startup only inspects, it never cleans**

- About 10 seconds after start the plugin runs a single **read-only probe**: residue found means one log line and nothing else.

**No deletion until the agent is provably stopped**

- "Cancel requested", "idle confirmed", "runtime scope released", "removed from the session store" and "write lease released" are recorded separately and never stand in for each other.
- `whenIdle()` timing out (15 s by default), rejecting or being unavailable, `scope.dispose()` timing out (5 s) or rejecting, or unconfirmed lease evidence **aborts first**: log, projection cache and workspace accounting stay untouched, with a distinguishable `409` status (`agent-idle-timeout` / `agent-idle-unavailable` / `agent-scope-timeout` / `session-release-unconfirmed` and friends) and a reason you can retry.
- After detach, an empty `sessions.get()` lookup is not treated as lease proof. The plugin retries the public `sessionPersistence.open(id, 'write')` (15 s by default) until the asynchronously closing writer is gone, then closes the probe handle immediately. `lease: "released"` means that probe succeeded; contended, timed-out or other errors are `unconfirmed` / `unknown` and block log, projection and accounting cleanup. A profile without a persistence service is reported as `not-applicable`, never `released`.
- A timed-out wait never continues deleting in the background, and a per-session concurrent-delete guard answers a second request with `409 delete-in-progress`, so a retry cannot race the first attempt.

**A partial cascade is reported as partial**

- Subagent and scheduled-task cleanup returns a structured report: `found / attempted / deleted / truncated / failed / skipped`, with duplicates and `unsupported` diagnostics marked skipped. `corrupt` / `unavailable` diagnostics mean the branch's descendants are unknown: they are recorded as failures and make `complete: false`.
- One cascade handles at most 200 sessions including the root. Its child list is truncated at that boundary and every unprocessed child is itemised as a `cascade-limit` failure, so a capped run never reports `complete: true`.
- No child failure is swallowed: the parent result carries `complete: false` and lists every failure, so a partial success is never dressed up as a full one.
- A retry only handles what is still outstanding; the report never claims that already-deleted data can be restored.

**Title ambiguity never picks a target**

- Every normal entry point prefers, and as far as possible only sends, the stable `sessionId`; the title is display copy.
- For the legacy title-only entry: zero matches shows "not found", exactly one match goes straight to confirmation, and **several matches show a chooser (title + session id + running badge)** — no "contains the title" or fork-suffix-stripped first hit ever opens a confirmable delete.
- The chosen id is re-validated (safe, still listed) immediately before the request, so a stale dialog cannot delete the wrong session.

## Installation (legacy DSH 0.3.0-rc.2 – 0.4.0 only)

> DSH **0.4.1-alpha / 0.4.1 and later** include native session deletion. Skip installation and follow the **Uninstall** command below to migrate to the built-in feature.

The plugin is published on GitHub only; it installs like any other GitHub plugin.

```sh
dsh plugin --profile <profile> add github:SUKJG1052/DSH-Plugin-Session-Delete#v2.7.2
dsh --profile <profile> --dump-config   # optional: confirm chameleon-session-delete is in the tree
```

**Install from the UI**: Sidebar → "Plugins" page → "Add plugin" → paste `github:SUKJG1052/DSH-Plugin-Session-Delete#v2.7.2` into "Package name or URL" → "Install" → restart DSH.

**Upgrading**: in the UI, uninstall and install the new version (the install dialog says so itself: there is no automatic update yet); on the command line, run `add` again with the new version — as long as the package name is unchanged, pnpm replaces the version.

Per-version changes and upgrade notes live in GitHub Releases.

**Uninstall**

```sh
dsh plugin --profile <profile> remove @sukjg1052/dsh-plugin-session-delete
```

## Usage

- To delete a session: hover a sidebar row → "…" → "Delete session", or click the trash button in the conversation header; tick the consent box, then click Delete. If the title matches several sessions the dialog asks you which one first. The client re-fetches the session list afterwards, and if the deleted session was the current one it opens the first remaining session.
- Deleting a **running** session cancels its agent and waits for quiescence (at most 15 seconds); work in progress is interrupted. If it does not settle within that window the delete aborts with `409` and **nothing is deleted** — just retry later.

## Development & verification

The source has no build step and no extra runtime dependencies.

- `src/index.js`: the host entry. It only registers the two HTTP routes (through `connection.fetch`) and the read-only startup probe. The delete route uses `requestBody: 'streaming'`; the handler counts actual bytes itself and enforces the 64 KiB ceiling without trusting `Content-Length`, so DSH's bridge does not buffer up to its own 300 MiB cap first.
- `src/host/` (nine native ESM modules): `core` owns the error shape and path/id rules; `logs` owns log scans and frame-by-frame decoding; `attachments` owns attachment references and GC; `spill` owns temporary output; `storage` owns the projection cache and workspace accounting; `cascade` owns tasks and subagents; `live-session` owns stopping, release and verification; `delete-session` orchestrates one-session deletion; `sessions` provides listing and the residue sweep.
- `src/client.js`: one classic script loaded directly by DSH (`window.__ModuleLoader__.load({ id, factory })`, no JSX). Each `apply` creates its own runtime for optional services and locale subscriptions. Target resolution and local-state cleanup are pure functions; the dialog, button and menu components handle rendering and event forwarding, while the async delete flow lives in `performDelete`. Host `ui-primitives` is only an optional visual enhancement: when the module fails to load or a required export is not a function, the button, dialog and menu use local fallbacks built from React and inline styles (referencing current DSH theme variables with built-in fallback colors, some of them system colors), so this optional UI dependency can no longer take down the whole client entry at load time.

The contract in "Safety semantics" above remains the behaviour boundary when changing the host delete chain.

## Compatibility

| DSH version | Status |
| --- | --- |
| **0.4.1-alpha.1+ / 0.4.1 and later** | **Superseded (blocked by gate)** — DSH 0.4.1 natively implements permanent session deletion (sidebar menu + confirmation dialog + `workspace/deleteSession` stop/cascade lifecycle, verified on `0.4.1-alpha.2`). The `<0.4.1-0` upper bound blocks loading automatically to avoid duplicate menu items; please uninstall this plugin |
| **0.4.0-rc.1** | Supported (final release) — audited against the installed `app.asar` persistence, workspace, session-search and client contracts; integrates `SessionPersistence.capabilities()` / `reserveDeletion()`, filters `~deleting-*` residue dirs, evicts `WorkspaceRegistry.headers`, updates client `localStorage` keys and preserves `dsh.conversation.contentWidth`; `npm test` fully green (3 smoke suites + 134 tests) |
| **0.4.0-alpha.1** | Supported (backward-compatible) — retains the `open(id, 'write')` write-lease probe fallback when `capabilities()` / `reserveDeletion()` are absent; covered by existing 0.3.x / 0.4.0-alpha.1 regressions |
| Later 0.4.0 pre-releases and stable (rc.2+, 0.4.0) | Admitted by the version gate (`>=0.4.0-alpha.1 <0.4.1-0`); not individually tested. Before deleting a live session the plugin checks the `sessions` registry and the private SessionStore entry shape and refuses with `500` / `409` when it cannot prove release is safe |
| The whole 0.3.x line (0.3.0-rc.2 – 0.3.9) | Admitted by the version gate (`^0.3.0-rc.2`, exactly `>=0.3.0-rc.2 <0.4.0-0`). 0.3.0-rc.2 – 0.3.0-rc.4 were reloaded and deleted for real by v2.5.0; the code paths this release changed were not individually retested above them. Whole-machine deletion replay was not recorded |
| 0.3.0-rc.1 | Not supported: the runtime contracts the host relies on only exist from rc.2 — use [v2.3.1](https://github.com/SUKJG1052/DSH-Plugin-Session-Delete/tree/v2.3.1) |
| 0.2.2-rc.5 | Historic support (v2.2.0): not supported by this release — on a pre-0.3 DSH use [v2.2.0](https://github.com/SUKJG1052/DSH-Plugin-Session-Delete/tree/v2.2.0) |
| 0.2.0 – 0.2.2-rc.4 | Not supported: the host uses `connection.fetch` and the `subagents` / `schedule` services; use [v1.0.7](https://github.com/SUKJG1052/DSH-Plugin-Session-Delete/tree/v1.0.7) |
| 0.1.x | Not supported: since 0.2.0 the ui-primitives icon naming and the sidebar menu slot contract both changed |

Node: `^24.22.3 || >=26.13.1` (`engines.node` in this package). Runtimes below it lack log decompression: the plugin still deletes logs and accounting, it just **skips the attachment GC** (it never deletes on a guess).

**Why the gate is written as two ranges and capped before 0.4.1**: v2.4.2 narrowed `engines.dsh` to two exact versions, so when DSH shipped rc.4 the entire bundle was rejected with `incompatible-version`; v2.5.0 fixed the 0.3.x line with `^0.3.0-rc.2`, whose upper bound `<0.4.0-0` admits no 0.4.x; v2.6.0 – v2.7.1 widened the gate to `^0.3.0-rc.2 || ^0.4.0-alpha.1` for the whole 0.4.x line. Now that DSH **0.4.1** (verified on `0.4.1-alpha.2`) ships native session deletion, keeping `^0.4.0-alpha.1` would still admit `0.4.1-alpha.x` and `0.4.1+` under DSH's `includePrerelease: true` check and render duplicate "Delete session" entries in the sidebar menu. This final `v2.7.2` release tightens the second branch to `>=0.4.0-alpha.1 <0.4.1-0`: 0.3.0-rc.2 through 0.4.0 remain admitted while 0.4.1-alpha.1 and newer are refused automatically. Both lower bounds retain their prerelease suffix verbatim so plain SemVer and DSH's `includePrerelease: true` evaluation agree identically. The client also no longer treats DSH's private `ui-primitives` module as a hard dependency: it remains a visual enhancement when available, but if the module fails to load or a required export is not a function, the built-in components take over, so a failure of this optional import can no longer blank the slot. If the host keeps a same-named function but changes its props or internal semantics, the plugin cannot detect that kind of silent change.

**What 0.4.0-alpha.1 brought, and how the plugin answers it**: that release's upgrade guide has 12 items, and only one of them actually concerns this plugin — `v0.4.0-alpha.1/job-registry-detach`: `JobRegistry` gains `detach(id, caller?)`, `JobView` gains `attached?: true`, and foreground shell jobs register with `attached: true`. The guide says "attached jobs do not show up in `job.list` / `job_list` before `detach()`", and **testing clarified which layer that applies to**: the service-layer `list()` of `@deepseek-ai/dsh-jobs-local` filters by owner only, and `view()` still stamps records with `attached: true`, so the service-layer results the plugin receives **do include** attached jobs; the filtering happens one layer up, inside the `job_list` tool of `@deepseek-ai/dsh-tool-jobs`. The conclusion is that the delete chain **does not call `detach()`**: `detach()` neither stops the job nor avoids promoting a still-running foreground job into the visible background roster, which is a user-visible side effect. On the client side, `retainedBy.mainView` still works in 0.4.0-alpha.1 (it is extended through a `declare module` declaration merge), and the plugin uses it to decide which session is being shown in the main view; but `uiWorkspace` really has no `mainReference` and no `clearMain`, so after a delete the view can only be changed through the public `openSession()` / `startSession()`.

**What 0.4.0-rc.1 brought, and how the plugin answers it**:
- **`SessionPersistence.capabilities()` / `reserveDeletion()` and `'session-persistence/flush'`**: 0.4.0-rc.1 adds deletion reservations to the persistence contract. The JSONL backend reports `{ delete: true }`, takes an in-process claim plus cross-process write lock in `reserveDeletion()`, and in `reservation.delete()` atomically renames the log to `~deleting-<12hex>`, clears `coldLogMemo` / `listedHeaders`, emits `session-persistence/flush` (so the default-enabled `dsh-session-search-sqlite` evicts deleted sessions), and removes the residue. The SQLite backend reports `{ delete: false }` and rejects with `SESSION_DELETE_UNSUPPORTED`. The plugin checks `capabilities()` before stopping live work (refusing `delete: false` with `409 persistence-delete-unsupported`, unreadable or malformed capabilities with `500 persistence-capabilities-unknown`), holds reservations across attachment scanning for both live and cold sessions, rolls back on errors or late-resolving timeouts, and skips raw directory/projection removal when `reservation.delete()` throws (releasing locks in `finally`). Backends without these methods fall back to the existing `open(id, 'write')` write-lease probe.
- **`~deleting-*` residue filtering**: `sessionLogScan()` skips transient JSONL `~deleting-*` directories so attachment reference scans, orphan sweeps and the read-only startup probe are never fooled or aborted by deletion residue.
- **`WorkspaceRegistry.headers` cache eviction**: `detachSession()` does not remove entries from the registry's in-memory `headers` Map; the plugin evicts deleted ids afterwards so `sessionKnown()` stops treating them as present until restart (without flipping `workspaceRemoved` on its own).
- **Client `localStorage` keys & global preference protection**: adds `dsh.schedule.task-tab.v1.<id>`, `dsh.composer-draft-attachments-unloaded.<id>` and `dsh.terminal.binding.v1.<id>` (while retaining legacy `dsh.schedule.taskTabs.v1.<id>`), and explicitly excludes the global `dsh.conversation.contentWidth` preference so sweeps never treat it as a session draft.

**What still cannot be guaranteed (applies to DSH 0.3.x – 0.4.0)**: Up to 0.4.0-rc.1, DSH exposed no public "release one live session" API to third-party plugins, so `live-session` had to use the SessionStore's private `sessions.store` / `entry.detach` (the same shape in every checked release from 0.3.0-rc.2 to 0.4.0-rc.1); likewise, `WorkspaceRegistry.deleteSession` in 0.4.0-rc.1 did not detach a live root session from `ctx.sessions` on `workspace/session-stop`, so the plugin could not simply delegate to it (from DSH 0.4.1 onward, `dsh-api-session-controller` handles `workspace/session-stop` live-agent release natively alongside the built-in delete UI, retiring this plugin). The two gate branches cap at `<0.4.0-0` and `<0.4.1-0`, so 0.4.1 and newer will not load this package; within the admitted legacy ranges, the live-session release path still checks the `sessions` registry and the private SessionStore entry shape first and refuses with `500 live-state-unknown` / `409 detach-unsupported` instead of guessing. Optional helper services such as `jobs`, `subagents` and `schedule` keep their existing warning / partial-success semantics when missing or changed.

**Known limitation (applies to DSH 0.3.x – 0.4.0)**: `AgentHandle` is exposed only to its creator, so a third-party plugin cannot run the full AgentLoop teardown. The plugin waits for `whenIdle`, releases the scope, closes the persistence writer and removes the session; the original Agent can still remain in the `ctx.agents` registry until the process restarts. Upgrading to DSH 0.4.1+ and using built-in session deletion removes this limitation completely.

## License & credits

MIT — see [LICENSE](LICENSE) for the full text. This repository started from [lsz-asd/dsh-plugin-session-delete](https://github.com/lsz-asd/dsh-plugin-session-delete) and has been maintained independently against the DSH 0.2.x interfaces since **this plugin's v0.4.0** (note: that is this repository's own version number, unrelated to DSH 0.4.0); both the upstream and this repository's copyright notices are kept in the LICENSE file.

**Development**: the v2.0.0 modular refactor (splitting `src/client/` and `src/host/`, plus the first cut of the cascade) was done by **Gemini 4 Hydrogen**; the follow-up fixes and verification (the single-file client bundle, log decoding with completeness checks, 400/404 semantics, real cascade deletion, and both smoke suites) were done by **DeepSeek V4.1 Flash**; the v2.2.0 safety work (scan-completeness accounting, stop confirmation and the concurrent-delete guard, partial-cascade reporting, ambiguity protection, and the expanded regression tests) was also done by **DeepSeek V4.1 Flash**; the v2.3.0 adaptation to DSH 0.3.0-rc.1 (runtime contract review, `contextMenus` target-kind convergence, locale `bind` compatibility, version declarations and documentation) and the v2.3.1 live-session release hardening (capability-probed detach, no unsupported fiber teardown, scheduled-task delete verification, expanded smoke tests) were also done by **DeepSeek V4.1 Flash**. Per-version details live in GitHub Releases.
The v2.4.1 host modularisation, client runtime isolation, restored safety net and failure-report fixes were also done and verified by **DeepSeek V4.1 Flash**.
The v2.4.2 DSH 0.3.0-rc.3 compatibility review, version-range update, regression tests and live-load verification were also done by **DeepSeek V4.1 Flash**; it also includes earlier unpublished review fixes (their implementer was not recorded).
For v2.5.0, the initial root-cause diagnosis, rc.3-versus-rc.4 package diff and test baseline were done by **DeepSeek V4.1 Flash**; the SemVer range restoration, optional-client-primitives fallback, added regressions, bilingual documentation, real deletion in an isolated instance and desktop reload verification were done by **DeepSeek Flash** (runtime model route `deepseek-official/deepseek-flash`).
For v2.6.0 (DSH 0.4.0-alpha.1 adaptation and pre-release review fixes): the 0.4.0-alpha.1 adaptation was done by **DeepSeek V4.1 Flash** (`engines.dsh` widened to `^0.3.0-rc.2 || ^0.4.0-alpha.1`, `stopSessionJobs` rewritten around a three-state enumeration, `isMainSession` reinforced for `retainedBy.mainView` and `retainedFacets.conversation`, post-delete navigation switched to `startSession()` with the dead `clearMain` call removed, plus SemVer cross-checking, 30 new tests and `plugin_manager` verification); the pre-release code review, edge-case and concurrency fixes (cascade `limits` propagation, workspace-accounting membership count check, canonical `visited`/`inFlight` keys, write-lease probe remaining budget and alternate-variant probing, `statSync` log size pre-check, recursive Windows read-only cleanup for directory blobs, async event-loop yielding during attachment reference scans, client `dsh.sessions.current` left-boundary matching, dialog race guards and sweep timer disposal) and 6 additional regression tests (`npm test` passing 3 smoke suites + 93 tests) were done by **Antigravity (Gemini)**. For v2.6.1 (deep audit, security and reliability fixes): fixing the dialog `busyRef` permanent lockout after the first delete, symlink `chmod` hardening (`0o700`/`0o600`, skipping symlinks) and cross-bucket attachment freshness checks, corrupt `.jsonl.zstd` detection and a 128 MiB zstd decompression cap, `stopSessionJobs` ownership and deduplication fixes, `sweepOrphans` protection for live unmaterialized sessions, fail-closed `agents.get` / `probe.exists` / lease alternate-budget checks, completing the 0.4.0 `duplicateResult.jobs` shape, client `genui` short-id boundary / empty `childSessionId` / late `contextMenus` legacy menu disposal fixes, plus 11 additional regression tests (`npm test` passing 3 smoke suites + 104 tests) were done by **Antigravity (Gemini)**. For v2.7.0 (DSH 0.4.0-rc.1 adaptation): auditing persistence, workspace, session-search and client contracts in the installed DSH 0.4.0-rc.1 `app.asar`, integrating `SessionPersistence.capabilities()` / `reserveDeletion()` (cross-process locking, rollback, late-timeout release, SQLite `delete: false` pre-check and fail-closed `reservation.delete()` error handling), filtering `~deleting-*` residue dirs, evicting `WorkspaceRegistry.headers`, updating client `localStorage` keys with `dsh.conversation.contentWidth` protection, and adding 12 tests in `test/v040-rc1.test.mjs` (`npm test` passing 3 smoke suites + 116 tests) were done by **Antigravity (Gemini)**. For v2.7.1 (crash safety, filesystem hardening, concurrency and client UX): unifying `settleWithin` with late-rejection suppression to prevent `UnhandledPromiseRejection`, adding `removePathSafe` and Windows reserved-name rejection, streaming `collectLogHashesFromDir` with early-exit attachment GC, nested directory-blob freshness checks, async `table.get()` and cascade shape validation, bounded `flush` / `release` / `stat` / `delete` timeouts, `isDeletionInFlight` sweep protection, HTTP `408` request-body timeout and `HEAD` list responses, client `fetchWithTimeout`, bilingual `formatDeleteError` mapping and dialog polish, plus 18 tests in `test/hardening.test.mjs` (`npm test` passing 3 smoke suites + 134 tests) were done by **Antigravity (Gemini)**. For v2.7.2 (final EOL release): auditing native session deletion and `plugin-compatibility.ts` in the installed DSH 0.4.1-alpha.2 `app.asar`, capping `engines.dsh` at `^0.3.0-rc.2 || >=0.4.0-alpha.1 <0.4.1-0` to block duplicate loading on 0.4.1+, updating version-gate tests and bilingual EOL/migration notices in both READMEs, and cross-verifying with `npm test` and DSH's bundled `semver` were done by **Antigravity (Gemini)**. Maintainer **SUKJG1052** owns the requirements, reviews and releases.

[← 简体中文](README.md)

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
