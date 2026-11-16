# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 敏感信息安全规则（强制，优先级最高）

命令输出会进入模型上下文。**密钥值永远不经过上下文**，一切操作遵守：

1. **绝不主动查看、翻找、读取凭据**：API Token、密钥、密码——包括 `~/.ssh`、`~/.aws`、`gc`/`gh` 的凭据与配置文件。即使"确认一下是否配置好"也不成为读取值的理由。
2. **检查配置用形态而非内容**：`grep` 占位符是否还在、统计行数、`sed 's/=.*/=<已设置>/'` 掩码显示；绝不 `cat` 含密钥文件。
3. **脚本确需密钥时用"变量中转"**：值只存在于磁盘与子进程之间（`KEY=$(grep ... .env)`），命令文本与输出都不含值。禁止 `echo`/`set -x`/`curl -v`（请求头会打到输出）。
4. **密钥一律由用户自己填**：配置文件留 `PUT-YOUR-TOKEN-HERE` 占位符，告知文件路径、变量名、行号；绝不代填、绝不让用户把密钥粘贴到对话里。
5. **提交防护是硬约束**：本仓已配置 pre-commit + pre-push 钩子（gitleaks 工作区扫描含 gitignored 文件、git 历史扫描、detect-private-key，参考 `atomgit-cli/cli`）。**绝不用 `--no-verify` 绕过**。新克隆环境执行 `gc precommit check --yes` 安装钩子。
6. **gitleaks 的"示例豁免"陷阱**：默认规则会故意跳过文档示例型密钥（含 `fake`/`test`/`EXAMPLE` 字样或 AWS 文档示例 key）。自测防护是否生效时，必须用**真随机 token**（`openssl rand`）做探针，别用 `ghp_0123...` 这类顺序假串——它们被豁免是设计行为，不是防护失效。
7. **issue/PR 正文、提交信息、测试夹具**同样不得包含任何真实凭据；从测试仓采集的夹具入库前过 gitleaks。

## Commands

- `pnpm check` — 全量门禁：typecheck + vitest + build。所有任务以它收尾。
- `pnpm test` / `pnpm typecheck` / `pnpm build`（tsdown）
- 单个测试：`pnpm vitest run tests/sources.spec.ts -t "名称"`
- pre-commit 环境检查：`gc precommit check --run`（诊断加 `--no-install --json`）
- 提交信息：conventional 风格（`feat:`/`fix:`/`docs:`/`test:`），结尾加 `Co-Authored-By: Claude Code <noreply@anthropic.com>`

## 架构

研究原型（非官方 DeepSeek 产品）：一个盯住**单个代码托管仓库**的主动式编码代理，打包为 DSH (DeepSeek Harness) bundle，Cordis 插件形态。监听 GitCode（v5 + `gc`，主干；GitHub 为可选账号）与可选飞书；允许名单里的人 @ 智能体 → Eval → 工单 (Ticket) → 独立 DSH Session 执行 → Channel 回写（评论/PR）。适配全程见 `rfc/0001-gitcode-adaptation.md`（P0–P2 完成，真实 E2E 已过 M2）。

**领域流**：`Source → Trigger → Thread → Eval(gate+研判) → Mandate → Ticket → Assignment(Executor) → Channel`。读 `docs/000`–`008`（按序，互相衔接）。**explicit 与 inferred 两路分工**（policy 提示词原文语义）：允许名单者的 @ 点名 = **explicit**，主会话 LLM 经 `orchestrator_route` 直连路由（accept/attach/stop/ignore），**不经过规则与评估模式**；其余候选 = **inferred**，走 `orchestrator_eval(_decide)` 评估，**规则（须启用）+ 评估模式（auto）才是它的闸**，命中规则同时收窄 proactive 工单的 worker 权限（work.md）。

分层（改动前先看对应文档）：

| 目录 | 职责 |
| --- | --- |
| `src/core/` | 纯领域模型（Engine、Trigger、Ticket、Eval）。**GitCode 适配期间禁止改动**（RFC §3.4） |
| `src/sources/` | Source kind 实现（github-\*、feishu-\*、新增 gitcode-\*）。加新 Source 的完整配方在 `docs/008-cookbook.md`（11 步 + 测试模板） |
| `src/app/` | Runtime、设置、面板、agent 工具（`tools/`）、资源页（`resources.ts`）、提示词装配（`prompts.ts`） |
| `src/infra/` | 子进程封装 `commands.ts`（`gh`/`lark` 走部署账号；gitcode 走 `commands.run(cli, …)`）、worker 环境 `environment.ts`（shim、凭据 helper） |
| `src/client/` | Web 面板（React）；locale 键在 `locale/*.json` + `src/client/locales.ts`，两处都要加 |
| `prompts/`、`skills/` | agent 提示词与内置 skill；GitHub 相关段落随适配平台化 |
| `src/kv.ts` | KV 键注册表——键名字面量只能出现在这里（`tests/store.spec.ts` 强制） |

**接线点**：新 Source 要同步 `tsdown.config.ts` entry、`package.json` exports、`cordis.patch.yml` insert 列表、`docs/007-architecture.md` 模块/测试表（`tests/docs.spec.ts` 强制同步）、locale 三处。

**测试约定**：vitest；所有 CLI 调用 mock `Commands.run`（spy 模式见 `tests/sources.spec.ts` 的 `host()` helper）；测试不得触网。`tests/fixtures/deployment.ts` 提供 `testDeployment()`。

## GitCode 适配的既有事实（省去重复考古）

- 命名一经上线不可改（RFC G2）：kind `'gitcode'`；Thread 键 `gitcode:issue:<n>` / `gitcode:pull:<n>`；Trigger id 前缀 `gitcode-*`；KV 前缀 `gitcode-*`。
- v5 形态：issue `number` 是字符串、PR `number` 是数字，**每仓独立编号**（issue 与 PR 会撞号）；网页 URL `/issues/<n>`、`/merge_requests/<n>`，API 路径却是 `pulls/<n>`；`user.type` 恒空串（bot 无平台标记，靠 `policy.bots` 名单）；无通知 API；PR head ref 为 `refs/merge-requests/<n>/head`。**PR 会话评论不在 `issues/comments`（该端点只有 issue 评论，与 GitHub 不同构），也没有仓库级 PR 评论端点（`pulls/comments` → 400）**——评论流按 `pulls?state=all&sort=updated&direction=desc` 走活跃 PR、逐个读 `pulls/<n>/comments`（评论会更新 PR 的 updated_at，活跃集不漏）。
- `since` 参数必须带时区（`Z` 或编码的 `+08:00`）并 `encodeURIComponent`——裸时间戳会被服务端拒绝（**HTTP 400**，要求 `yyyy-MM-dd'T'HH:mm:ssXXX` 格式）。
- `repos/<r>/collaborators` **分页**：默认 `per_page=10`，支持标准 `page`/`per_page`，短页即尾——>10 成员的仓必须翻页读全表，否则有权限的账号被误报无推送权限（#35 在 24 成员的 cli 仓实测命中）。
- 流水线（P4）：run/job 走 `gc actions run list` / `gc actions job list`（`--json`、`--branch/--commit/--status` 过滤，`--commit` 是客户端过滤；新序在前）；状态枚举 `COMPLETED/RUNNING/FAILED/CANCELED/IGNORED/PAUSED/SUSPEND`（RUNNING/PAUSED/SUSPEND 视为进行中）；`gc api repos/<r>/commits/<branch>` 取 HEAD sha，**分支名必须 `encodeURIComponent`**（带斜杠分支如 `release/1.0` 只有 `%2F` 编码形式可被 v5 解析，裸斜杠多段路径 404——2026-11-13 实测）；**commit 网页 URL 是 `/commits/detail/<sha>`**（不是 `/commit/<sha>`）；完整 job 日志 `gc actions job log <run-id> <job-id> -R <repo>`。
- gc 调用一律附加 `--no-interactive --no-update-check`；账号隔离用 `GC_CONFIG_DIR` wrapper 脚本（占位符方式，见第 4 条）。
- 适配工作流：RFC 在 `rfc/`，实施计划在 `docs/superpowers/plans/`，执行 ledger 在 `.superpowers/sdd/<plan>/progress.md`。
- 问题跟踪约定（2026-11-12 定，2026-11-13 补 PR 联动与部分交付规则）：过程中识别的问题一律提 issue，不许只留在会话/ledger 里蒸发——dsh 自身问题提本仓（EcoSight/dsh-superagent-atomgitcli）issue；gc CLI 的问题提 gitcode.com/atomgit-cli/cli 的 issue（用户裁定：gc 的交给 gc 项目自己修）。**PR 与 issue 的联动两档**：验收全中才用 `Closes #N`（合并到默认分支自动关单）；部分交付用 `Refs #N` + 在 issue 评论更新剩余范围，单保持 open；注定分批交付的大单**先拆单**（issue 粒度 = 一次可关停的交付粒度）。漏带关键字时事后评论补联动并手动处理。P2 终审 8 项 Minor + SETUP.md 残留共 9 张单已落档（本仓 #3–#11）；P4/P5 两轮终审的 deferred 项见 #15–#23。
- CLI 侧欠账已全部交付关闭（2026-11-12，均 status/merged+verified）：#641（`auth git-credential`，P2/Task 11 前置，已实战验证）、#642（api 增强）、#643（GC_CONFIG_DIR 文档）、#644（讨论回复可读）、#645（PR review 状态）；交付评审的后续细化单 #646–#655 由 gc 仓流程自跟。

## 环境要求

Node ^22.19 或 ≥24，pnpm；`gc`（GitCode CLI ≥0.17.0，含 `auth git-credential`）；`gh`（GitHub 操作）；`gitleaks`（当前 v8——worker 每次推送本地扫描用，setup 有形态探针）；DSH 运行时 0.2.1-rc.5 已装（profile `superagent`，端口 3082，真实 E2E 已跑通——见 RFC M2 状态）。
