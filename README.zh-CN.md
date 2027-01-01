# Magic Memory

[English](README.md) | 简体中文 | [设计系统](DESIGN.md) | [Agent 指南](AGENTS.md)

[![CI](https://img.shields.io/github/actions/workflow/status/Nexusyyan/magic-memory/ci.yml?branch=main&style=flat-square&label=CI&color=222222)](https://github.com/Nexusyyan/magic-memory/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Nexusyyan/magic-memory?style=flat-square&label=Release&color=222222)](https://github.com/Nexusyyan/magic-memory/releases)
[![Node >=24.9](https://img.shields.io/badge/Node-%3E%3D24.9.0-222222?style=flat-square)](https://nodejs.org/)
[![Zero Native Addons](https://img.shields.io/badge/Native%20Addons-0-222222?style=flat-square)](#架构设计5-包-pnpm-monorepo)
[![License: MIT](https://img.shields.io/badge/License-MIT-222222?style=flat-square)](LICENSE)

面向 **Antigravity（AGY App & CLI）**、**DeepSeek Harness（DSH）**、**Claude Code**、**Codex** 及任意 MCP 客户端的跨 Agent、KV-Cache 稳定持久化记忆 Monorepo。

基于 Node.js 内置 **`node:sqlite`**（WAL + FTS5 + 零原生插件依赖），共享单一本地数据库 **`~/.magic-memory/memory.db`**（支持 `--profile <dir>`、`MAGIC_MEMORY_PROFILE`、`MAGIC_MEMORY_DB` 或 `~/.magic-memory/config.json#dbPath`）。

---

## 架构设计（5 包 pnpm Monorepo）

| 包名 | 目录 | 职责 |
| :--- | :--- | :--- |
| **`@magic-memory/core`** | [`packages/core`](packages/core) | 零宿主依赖核心引擎：`node:sqlite` WAL **Schema v7**（v1-v6 无损升级、人工确认闸门 `approval_state`、AI 非破坏性变更提案、人类拒绝语义防复活 `human_reject` 墓碑、280/400 原子长度上限与反拼盘/反污染策略、`db_runtime_meta` 单调触发器、`memory_revisions` 修订历史/回滚/撤销合并/冲突解决）、中英文与代码混合 BM25/词法检索、OpenAI 兼容与 **Gemini Native Embedding**、可降级 **Gemini Decision 2** 语义门控（`off`/`shadow`/`active`）、Calm-Memory 异步队列与 `VACUUM INTO` WAL 在线快照、HTTP OpenAI 兼容与本机 **`agy acp`** 后台推理适配器、**三任务 Dreamer**（`housekeep`、`curate`、`audit`）、统一错误码、按日轮转 JSONL 日志与审计流。 |
| **`@magic-memory/ui`** | [`packages/ui`](packages/ui) | 共享 React 18 **5-tab** 面板（**Memories**、**Review**、**Episodes**、**Ops**、**Settings**）：记忆增删改查与 280/400 字数标尺、独立 **Review（收件箱）** 视图（跨项目待审 AI 草案、AI 变更提案对比、冲突/过期裁决、已抑制列表管理与生效 **Baseline 基线** Token 预算透视）、会话情景摘要、统一运维台（三任务 Dreamer、队列控制、24h Decision 2 遥测、WAL 快照、Doctor 自检与导出）及模型/向量/门控配置；具备三宿主明暗主题 CSS 令牌与独立 UTF-8 JSON 双语字典（`en`、`zh-CN`）。 |
| **`@magic-memory/daemon`** | [`packages/daemon`](packages/daemon) | 统一 `magic-memory` CLI（含完整 `review` 审阅子命令组）与常驻 `magic-memoryd`（`127.0.0.1:19456`）：Streamable HTTP & Stdio MCP 服务器（`mcp`/`mcp-stdio` 与 `--print-config`）、低延迟 `HookSocketServer`（POSIX Unix Socket / Windows Named Pipe）、Bearer 认证单文件 Web 控制台、后台队列/Dreamer 工作线程、`status`/`doctor`/`logs`/`debug-bundle` 及可选 macOS LaunchAgent 生成器。 |
| **`dsh-magic-memory`** | [`packages/plugin-dsh`](packages/plugin-dsh) | 向后兼容的 npm 可发布 DSH 插件（兼容 `0.2.2-rc.5` 与 `0.2.3-alpha.*`），将 `@magic-memory/core` 与 `@magic-memory/ui` 打包为独立 `dist/index.js` 和 `dist/client.js`（零 `workspace:*` 运行时依赖，客户端仅外部化 `require('react')`）。 |
| **`@magic-memory/plugin-agy`** | [`packages/plugin-agy`](packages/plugin-agy) | 原生 Antigravity 插件：fail-open 生命周期 Hook（零依赖 C/Go 薄客户端 `hook-agy-fast` + Node 回退、O(1) 增量扫描、压缩后 `CHECKPOINT` 重锚定）、MCP 服务器与单文件原生 **MCP App**（`aux_pane` + `global`）。 |

---

## 核心特性

- **单一本地真相源与人工确认闸门（Schema v7）**：基于 `git:<root_sha>`（兼容 worktree）或 `dir:<path_hash>` 标识项目，记录来源宿主（`dsh`/`agy`/`pi`/`mcp`/`cli`）、原子修订历史与 PID 租约锁；v6→v7 迁移无损将存量活跃记忆标为 `approved`。
  - **分层注入闸门**：仅人工批准（`approved`）且非 `stale`/`conflict` 的记忆可进入 `<magic-memory-baseline>`；AI 写入默认 `pending`（仅按需检索并标 `[unconfirmed]`）；审阅批准/降级/拒绝/采纳提案仅开放给人类 UI 与 CLI，绝不向 AI MCP 暴露自批通道；Dreamer/Extractor 禁止静默覆盖已批记忆，仅可提交非破坏性提案；人工拒绝写入 `human_reject` 词法+向量语义抑制防复活。
  - **原子长度与反污染红线**：规则类上限 `280` 字符、拓扑/配置类上限 `400` 字符（理想 60-200 字符），禁止 `(1)(2)(3)` 多主题拼盘，严禁记录密钥、个人审美偏好、提示词写法、LoRA/创意配比、一次性实验日志与已淘汰/已删除旧组件。
- **KV-Cache 稳定性**：静态系统提示 + Step 1 确定性基线注入 + 稳态零前缀变动 Defer + 上下文压缩后重锚定 + 尾部 Auto-Search 召回（`ctx_search` 默认检索 `["memory", "episode"]`，按需传 `["session"]` 查询原始高亮）。
- **混合语义检索与 Gemini Decision 2 门控**：离线开箱即用（CJK + 代码 FTS5/N-gram），可选接入 OpenAI 兼容或 Gemini Native Embedding 与 fail-open 语义门控。
- **三任务 Dreamer 与 Calm-Memory 队列**：内容哈希去重、防抖合批、毒丸隔离、在线 WAL 快照与恢复前安全备份；`housekeep`、`curate`、`audit` 自动化治理。
- **合规后台推理**：绝不封装消费级 CLI 文本打印命令（如 `agy --print`）或抓取浏览器登录态，仅支持宿主 LLM 路由、官方 OpenAI 兼容 HTTP 接口与未修改的本机 `agy acp` stdio JSON-RPC 2.0 协议。

---

## AI 集成（AI Integration）

Magic Memory 遵循 AI-First 可操作与可自诊断标准，Agent 可通过 CLI `--json` 或 MCP 协议完成操作、状态查询与排障。

### CLI `--json` 契约与诊断命令

全部核心命令支持 `--json`（stdout 仅输出单个 JSON 信封 `{"ok":true,"data":...}` 或 `{"ok":false,"error":{"code","message","hint"}}`，退出码：`0` 成功、`1` 领域/运行时错误、`2` 参数/用法错误）及 `--profile <dir>`（或 `MAGIC_MEMORY_PROFILE`）全量隔离：

```bash
# 健康自检、运行态快照、Web 控制台状态、结构化日志与脱敏离线诊断包
node packages/daemon/dist/cli.mjs --profile "$TMP_DIR" doctor --json
node packages/daemon/dist/cli.mjs --profile "$TMP_DIR" status --json
node packages/daemon/dist/cli.mjs --profile "$TMP_DIR" ui --no-open --json
node packages/daemon/dist/cli.mjs --profile "$TMP_DIR" logs --lines 50 --json
node packages/daemon/dist/cli.mjs --profile "$TMP_DIR" debug-bundle --out /tmp/mm-debug.zip --json

# 通过 CLI 直接读写、审阅与检索记忆
node packages/daemon/dist/cli.mjs --profile "$TMP_DIR" memory write --cwd . --category PROJECT_RULES --content "Use strict TS" --dry-run --json
node packages/daemon/dist/cli.mjs --profile "$TMP_DIR" memory list --cwd . --approval pending --json
node packages/daemon/dist/cli.mjs --profile "$TMP_DIR" review list --bucket all --json
node packages/daemon/dist/cli.mjs --profile "$TMP_DIR" review baseline --cwd . --json
node packages/daemon/dist/cli.mjs --profile "$TMP_DIR" review approve 12 --dry-run --json
node packages/daemon/dist/cli.mjs --profile "$TMP_DIR" review reject 15 --reason "ephemeral noise" --json
node packages/daemon/dist/cli.mjs --profile "$TMP_DIR" review proposal accept 12 --json
node packages/daemon/dist/cli.mjs --profile "$TMP_DIR" review suppressions list --json
node packages/daemon/dist/cli.mjs --profile "$TMP_DIR" search "strict TS" --cwd . --json

# 输出可直接粘贴的 MCP 客户端配置
node packages/daemon/dist/cli.mjs mcp --print-config
```

按日轮转结构化 JSONL 日志写入 `<profile>/logs/app.jsonl.YYYY-MM-DD`（保留 14 天，支持 `MAGIC_MEMORY_LOG=trace|debug|info|warn|error|off` 级别过滤、自动密钥脱敏与变更 `audit` 事件；人类可读 WARN+ 仅输出至 `stderr`，永不污染 `stdout`）。

### MCP 服务器工具与客户端配置

`magic-memory mcp`（Stdio）与 `http://127.0.0.1:19456/mcp`（Streamable HTTP）提供带完整注解（`readOnlyHint`、`destructiveHint`、`idempotentHint`、`openWorldHint`）的工具集与故障排查 `instructions`：

- **只读工具**：`ctx_search`、`ctx_bootstrap`、`ctx_status`（支持 `runDoctor: true`，返回 `pendingReviewCount` 与 `proposalCount`）、`tail_logs`、`ctx_memory(action="get"|"list"|"history")`（`list` 支持 `approval_state` 筛选）
- **变更与安全护栏**：`ctx_memory(action="write"|"update"|"archive"|"restore"|"merge"|"revert")`、`ctx_extract`、`ctx_dream` —— 全部支持 `dry_run: true` 无副作用预览；批量归档（>=5 条）与跨全项目 `ctx_dream` 需显式传入 `confirm: true`。AI 通过 MCP 写入的记忆默认处于 `pending` 状态，MCP 工具绝不暴露人类专属的自批通道。

**AGY（`~/.gemini/config/mcp_config.json`）与 Claude Code（`.mcp.json`）**：

```json
{
  "mcpServers": {
    "magic-memory": {
      "command": "node",
      "args": ["/path/to/magic-memory/packages/daemon/dist/cli.mjs", "mcp"]
    }
  }
}
```

**Claude Code CLI**：

```bash
claude mcp add magic-memory -- node /path/to/magic-memory/packages/daemon/dist/cli.mjs mcp
```

**Codex（`~/.codex/config.toml`）**：

```toml
[mcp_servers.magic-memory]
command = "node"
args = ["/path/to/magic-memory/packages/daemon/dist/cli.mjs", "mcp"]
```

---

## 快速开始

```bash
pnpm install --frozen-lockfile
pnpm run build
pnpm run typecheck
pnpm test
pnpm run pack:check
```

### 迁移现有 DSH 数据库与本地安装

```bash
# 1. 预览并无损迁移至共享 Schema v7（~/.dsh/magic-memory/memory.db -> ~/.magic-memory/memory.db）
pnpm run migrate:dsh-db -- --dry-run
pnpm run migrate:dsh-db

# 2. 安装原生 AGY 插件（Hooks + MCP Server + MCP App）
pnpm run install:agy -- --dry-run
pnpm run install:agy

# 3. 关联本地 dsh-magic-memory 构建至 DSH Desktop
pnpm run install:dsh-local -- --dry-run
pnpm run install:dsh-local
```

### 启动守护进程与可选 macOS LaunchAgent

```bash
# 按需前台启动（Streamable HTTP MCP + Web 控制台 http://127.0.0.1:19456）
pnpm run daemon:start

# 一键在默认浏览器打开已认证的 Web 控制台（默认与 --json 均不打印原始 token，仅 --print-url 显式输出）
node packages/daemon/dist/cli.mjs ui

# 预览 macOS LaunchAgent plist 与 launchctl 命令（默认 dry-run）
pnpm run daemon:install-launchd

# 显式应用安装
pnpm run daemon:install-launchd -- --apply
```

更多 DSH 专属说明请参见 [`packages/plugin-dsh/README.md`](packages/plugin-dsh/README.md) 与 [`packages/plugin-dsh/docs/DETAIL.md`](packages/plugin-dsh/docs/DETAIL.md)。

---

## 开源许可

本项目基于 [MIT License](LICENSE) 开源。Copyright (c) 2026 Nexusyyan.
