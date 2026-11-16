# RFC-0001: GitCode 平台适配 —— 短期换底方案与长期多平台抽象

| | |
| --- | --- |
| 状态 | Draft（讨论中） |
| 日期 | 2026-11-11 |
| 提案人 | atomgit-cli 团队 |
| 关联仓库 | [atomgit-cli/cli](https://github.com/atomgit-cli/cli)（GitCode CLI，下称 `gc`） |
| 影响范围 | `src/sources/`、`src/deployment.ts`、`src/infra/`、`src/app/`、`prompts/`、`skills/`、`docs/`、`SETUP.md`、bundle 接线 |

## 摘要

dsh-superagent 当前把 GitHub 作为**执行主干**而非普通 Source：账号体系、worker 沙箱、PR 绑定、交付提示词全部硬编码 `gh`。本 RFC 提出两阶段适配：

- **短期（Phase A，换底）**：以现有 `gc`（建议基线 v0.16.0+）能力为基础，把执行主干从 GitHub 整体切到 GitCode，端到端跑通"issue 评论触发 → 工单 → 执行 → PR 回复"。CLI 侧仅需补 **1 个**前置项（T2 配置隔离经核实已具备）。
- **长期（Phase B，多平台抽象）**：提炼 `PlatformAdapter` 接口，使 GitHub/GitCode 成为平级实现，可回填上游、可扩展其他 v5 平台。A 阶段的命名与模块边界按 B 的形态设计，**A→B 无数据迁移**。

---

## 1. 背景与动机

dsh-superagent 是 DeepSeek 公开的研究原型：一个盯住**单个代码托管仓库**的主动式编码代理（DSH bundle）。领域模型为 `Source → Trigger → Eval → Mandate → Ticket → Assignment（Executor）→ Channel 回写`，飞书已作为第二个 Source 存在，但**代码托管平台只有 GitHub 一种**。

我们的目标是让它在 GitCode 上运行：自有 GitCode CLI `gc` 已具备 `api` 透传（v5 REST）与丰富的 `pr`/`issue`/`repo` 高层命令，且我们 own CLI 两侧代码，可以双侧适配。

### 1.1 关键事实：GitHub 耦合分三层

| 层 | 内容 | 可插拔性 |
| --- | --- | --- |
| L1 Source 层 | `src/sources/github*.ts`（约 900 行）：通知/Issue/PR/评论/review/CI → Trigger 翻译、Channel 回写、threadContext。`docs/008-cookbook.md` 提供"添加 Source"完整配方 | ✅ 配方现成 |
| L2 部署/执行层 | `Deployment` 以"一个 GitHub 仓库 + 一个 gh wrapper"为核心（`src/deployment.ts:87`）；worker 沙箱 `gh` shim + git 凭据 + URL 改写（`src/infra/environment.ts`）；执行器 PR 绑定只认 github kind（`src/app/runtime.ts:163`、`src/app/tools/executor.ts:5`） | ❌ 硬编码 |
| L3 提示词/技能层 | `prompts/cli.md`、`prompts/team/delivery.md`（auto-merge、reviewer 署名、noreply 邮箱）、`skills/dsh-superagent-github/SKILL.md`、`src/app/resources.ts:209` 的 `github/` 资源页 | ❌ 硬编码 |

Cookbook 原话：新 Source *"does not automatically receive a built-in skill, resources for original service records or **pull-request binding**"*——GitCode 适配恰需全部三样，所以**工作量主要在 L2/L3，不在 L1**。

### 1.2 gc（v0.14.1）与 gh 能力对照

| dsh-superagent 需要 | gc 现状 | 判定 |
| --- | --- | --- |
| REST 透传 | ✅ `gc api`（自动补 `/api/v5`，Gitee 风格 v5 API，字段与 GitHub 不同） | 可用，schema 全部重写 |
| 账号通知流 `notifications?since=` | ❌ 无对应命令 | **平台缺口**，见 §4.5 行为差异 |
| `--paginate --slurp` | ⚠️ raw `gc api` 无；高层命令自带 `--paginate`（如 `gc pr list --paginate --per-page 100`，但无 `--slurp` 合并输出） | 列表读取优先高层命令，其余 Source 侧页码循环 |
| `--include`（ETag/`x-poll-interval`） | ❌ 无 | 纯成本优化，降级为固定间隔 |
| `-f` 表单 POST | ❌ 只有 `--input` | 用高层命令替代 |
| 评论/回复 | ✅ `gc issue comment`、`gc pr comment`（支持 `--path --position` 行内评论）、**`gc pr reply`（回复 PR 讨论，review-thread 等价物已存在）** | 覆盖 Channel 需求 |
| git 凭据协议 | ⚠️ `gc auth setup-git` 已写配置项，但指向的 `gc auth git-credential` 子命令**尚未发布**（help 原话 "delivered in a follow-up release"） | 🔴 **CLI 前置任务 T1** |
| 账号配置隔离（`GH_CONFIG_DIR` 等价） | ✅ `GC_CONFIG_DIR`（v0.10.0 起存在，`--help` 未文档化）；`setup-git` 写入的 helper 值 `!"<gc>" auth git-credential` 与 dsh-superagent 的 `credentialHelper()` 形态一致 | P0 验证 wrapper 隔离即可（**评审修正**：最初误判为缺失） |
| PR checkout | ✅ `gc pr checkout`（与 `refs/merge-requests/<n>/head` ref 互补） | 可用 |
| merge | ✅ `gc pr merge --method squash --delete-branch --yes --json`；无 `--auto` | 删 auto-merge 段（默认本就人工合并） |
| resolve review thread | ✅ `gc pr comment resolve` / `unresolve` | 与 GitHub 平级保留 |
| CI checks | ⚠️ GitCode 为流水线体系（openLiBing） | 延后 P4，可选 |

**结论：CLI 缺口不必预先全部补齐**；除 T1 一项外（T2 经核实已具备），其余均可在 dsh-superagent 侧绕过或降级，且高层命令比 raw `api` 更稳（schema 演进被 CLI 吸收）。

其他机制差异（P1 落实）：`gc` 无 `--jq`（JSON 在 TS 侧解析）；gh 的 `GH_PROMPT_DISABLED` 对应为 wrapper 注入全局 `--no-interactive`（`exec gc --no-interactive "$@"`）。另注意 v5 CLI 迭代较快——本表两处（resolve、高层命令分页）在评审复核中与最初判断不同，**§1.2 对照表以 P0 当日实测为准**。

## 2. 目标与非目标

**目标**

- G1 短期：dsh-superagent 在**一个 GitCode 仓库**上完整运行——允许名单用户在 issue/PR 评论 @ 智能体 → 产生工单 → Executor 独立会话/目录干活 → 回评论 + 开 PR → PR 绑定与合并/关闭通知生效。
- G2 短期：所有持久化标识（Source kind、Trigger id、Thread key、KV 前缀）按长期方案形态命名，A→B 零迁移。
- G3 长期：`PlatformAdapter` 抽象落地，GitHub 与 GitCode 平级并存，可回填上游。
- G4 CLI 侧：补齐 T1（`auth git-credential`）；T2（配置目录隔离 `GC_CONFIG_DIR`）已具备，P0 验证即可。

**非目标**

- N1 不做多仓库、多租户（维持"一个仓库"的领域模型）。
- N2 不追求 GitHub 源码级兼容或 v5→GitHub schema 适配层。
- N3 短期不做 CI/流水线触发（P4 可选）。
- N4 不改造 worker 的安全边界（维持"默认路径防护而非 OS 隔离"的现状）。
- N5 飞书渠道维持现状（其设计与平台无耦合，验证了 L1 的可插拔性）。

---

## 3. 短期方案：Phase A（换底）

### 3.1 核心决策（可否决，见附录 A）

1. **换底不删码**：`src/sources/github*.ts` 源码保留，bundle 的 `cordis.patch.yml` 中 `github-watch` 置 `disabled: true`（与 feishu-watch 同机制），新增 `gitcode-watch` 启用。deployment 解析从读取 `sources.github` 块改为读取 `sources.gitcode` 块。→ 切回 GitHub / 回上游的成本最低。
2. **稳定命名**：Source kind = `'gitcode'`；Trigger id 形如 `key('gitcode-comment', …)`；Thread key `gitcode:<number>`；KV 前缀 `gitcode-*`；Prompt 部分 key `skill/gitcode`。一经上线不可改（cookbook 警告：改映射会断开既有记录）。
3. **轮询模型（无通知流）**：主通道 = 仓库级事件流（issues / PRs / 评论，`since` 过滤 + 手工页码分页），辅以订阅线程轮询与开放工单的 PR 轮询。`observeComments` 默认 **on**（准入表承担过滤，弥补通知流缺失）。
4. **Channel 幂等**：复用 HTML marker 方案，正文嵌 `<!-- dsh-superagent:<message id> -->`，发送前先列评论查重；回复 PR 讨论用 `gc pr reply`。
5. **环境变量**：`DSH_SUPERAGENT_GITCODE_{REPOSITORY, ACCOUNT, COMMIT_EMAIL, NUMBER, PR_HEAD}`；`PR_HEAD` 改用 GitLab 形态 `refs/merge-requests/<n>/head`（实测存在，另有 `/merge` ref；D5 修正，skill 同时教 `gc pr checkout` 作为便捷路径）。
6. **auto-merge 段删除**：`gc pr merge` 无 `--auto`；SETUP 问题 9 默认答案本就是"人来合"。
7. **CI（check-runs/statuses → 流水线）延后 P4**。

### 3.2 CLI 前置任务（Phase A 唯一硬依赖）

- **T1 `gc auth git-credential`**：实现 git-credential 协议（stdin 读取 `protocol`/`host`，stdout 输出 `username`/`password`），支持通过 wrapper 绑定指定配置目录。worker 推送代码全靠它（`environment.ts` 的 `credential.https://gitcode.com.helper = !<wrapper> auth git-credential`）。**已提单：[atomgit-cli/cli#641](https://gitcode.com/atomgit-cli/cli/issues/641)**。
  已核实：截至 v0.16.0 及开发 HEAD（v0.16.0+23 提交）均未实现，`setup-git` 仍标注 "follow-up release"；其写入的 helper 值格式 `!"<gcPath>" auth git-credential`（`setupgit.go:105`）与 dsh-superagent 期望的形态完全一致——实现后零适配对接。
  验收：`printf 'protocol=https\nhost=gitcode.com\n\n' | gc-agent auth git-credential` 输出凭据；在 worker 隔离 gitconfig 下免交互 `git push` 成功。注意：凭据值不进入日志/上下文。
- **T2 账号配置目录隔离**（评审降级：**已具备，无需开发**）：`GC_CONFIG_DIR` 自 v0.10.0 起存在（`pkg/config/config.go:92`，`--help` 未文档化——文档化已提单 [atomgit-cli/cli#643](https://gitcode.com/atomgit-cli/cli/issues/643)），支持一机多账号。任务降级为 P0 验证：两个配置目录各自 `gc api user` 返回不同 login、CLI 不打印 token 值。注意 dsh-superagent 不使用 `setup-git`（它写全局 git config），worker gitconfig 由 `environment.ts` 自行写入，两者不冲突。

### 3.3 实施阶段

**P0 能力验证（spike，不写产品代码，≈1 天）**
用 `gc api` 实测 v5 端点，产出三样东西：① gh→gc 端点/字段映射表（含真实响应样例）；② Trigger 翻译用 zod schema 草案；③ 下列待定事实的结论——
- issue/PR **编号语义**（v5 的 issue number 是否全局序列、PR 是否独立编号）→ 决定 Thread id 与 `find` 的 `#N` 解析；
- 仓库 URL 形态 → `githubAddress` 等价物的正则；
- v5 仓库对象有无 `permissions`（push 权限检查等价物）；
- 评论 payload 中 bot/CI 账号的识别字段（等价 GitHub `type`/`[bot]` 后缀）；
- 行内评论与 PR 讨论的回复结构（`in_reply_to` 等价物，对应 `gc pr reply`）；
- noreply 邮箱可行性（等价 `id+login@users.noreply.github.com`）；
- 复核 §1.2 对照表每一行（本次评审已发现两处与最初判断不同：resolve 能力、高层命令分页）；
- T2 验证：`GC_CONFIG_DIR` 双账号隔离的实际效果（登录与 `api user`，验证需操作者本人执行）。
- **初步实测证据（2026-11-11，gc 0.16.0，只读探测）**：
  ① **编号每仓独立**：issue `number` 为字符串、PR `number` 为数字，两者编号空间独立（跨仓重号实证：`pr-label-action` 与 `nightly-issue-hub` 都有 issue 13/14/15）——GitHub"issue/PR 共享一个序列"的假设不成立，Thread id 需带类型前缀（如 `gitcode:issue:<n>` / `gitcode:pull:<n>`），`find` 的 `#N` 解析需区分类型；
  ② **URL 与 API 路径混合形态**：网页 URL 为 `/issues/<n>` + `/merge_requests/<n>`（GitLab 风格），而 v5 API 路径为 `repos/<owner>/<repo>/pulls/<n>`（GitHub/Gitee 风格）——URL 正则与资源 URI 分别对待；
  ③ **PR head ref 存在**：`refs/merge-requests/<n>/head` 与 `/merge`（GitLab 形态，ls-remote 实证）→ D5 修正为保留 `PR_HEAD` 环境变量、改用此形态；
  ④ **仓库对象无 `permissions`**：raw v5 仓库对象仅有 `ssh_url_to_repo`/`default_branch` 等（`gc repo view` 为 CLI 统一模型，有 `body`/`description` 双字段映射痕迹）→ 保存时推送校验需替代信号（P0 定）；
  ⑤ **user 对象无 noreply 字段**：键含 `email`、`github_account`、`type` 等；`user.id` 为 ObjectId 风格字符串 → 署名段倾向降级；
  ⑥ **bot 无平台标记**：机器人账号（样本 `openLiBingCI`，openlibing PR robot）的 `user.type` 为空串，与普通用户相同 → bot 识别靠 login 约定 + `policy.bots` 名单（现成机制）；
  ⑦ **评论结构（OQ6）**：PR 评论带 `discussion_id`（哈希串，回复分组键）、`comment_type`（如 `pr_comment`）、`diff_file`/`diff_position`（行内评论）、`resolved` 布尔——与 `gc pr reply`/`gc pr comment resolve` 对应良好；
  ⑧ **无通知 API**：`/api/v5/notifications` 404，CLI 亦无对应命令（D3 维持）；
  ⑨ **`GC_CONFIG_DIR` 隔离实测通过**：空目录下 `gc auth status` 显示未登录、无回落到默认配置——机制成立，双账号实测需操作者登录第二个账号；
  ⑩ **大小写不敏感解析**：`users/Aflyingto` 解析回 `aflyingto`、`repos/Infra-Test/gctest1` 返回规范名 `infra-test/gctest1`——与 GitHub 行为一致，core 的 `sameName` 安全；
  另（**P0 定稿**，2026-11-11，夹具与映射见 `docs/gitcode-api-mapping.md` + `tests/fixtures/gitcode/`）：
  - 裸 `since` 是 **HTTP 400 硬错误**（错误信息直接给出格式要求 `yyyy-MM-dd'T'HH:mm:ssXXX`）而非静默空列表——修正本节此前"静默返回空"的表述；带 `Z` 或编码后的 `+08:00` 均有效，查询构造仍须 `encodeURIComponent`；
  - `pulls/<n>/reviews` 端点**不存在**（404）→ P1 不读 review 状态，P2 若需要另探替代路径；
  - 仓库级 issue 评论流条目经 **`target.issue.number`** 携带线程归属（评论 schema 已补该可选字段）；PR 评论无仓库级端点，走 per-PR 轮询；
  - PR `state` 枚举为 **`open`/`closed`/`merged`**（`merged` 为独立状态，非 GitHub 的 closed+merged）；
  - 权限替代信号确认：`repos/<r>/collaborators` 返回 `access_level`（50=Owner）/`role_name`/`permissions`（GitLab 风格）→ 保存时校验采用；
  - `serial` 恒 0 不使用；issue/PR `number` 在不同端点呈字符串/数字双形态，schema 以 union 吸收；
  - 404 错误输出形态 `Error: HTTP 404: Issue Not Found` 可被 `commandError` 的 `HTTP (\d{3})` 正则解析。

**P1 GitCode Source（照 cookbook §11 步 + checklist）**
- 新模块（与 github-\* 同构拆分）：`src/sources/gitcode.ts`（kind、轮询循环、插件入口）、`gitcode-trigger.ts`（v5 schema + Trigger 翻译 + URL 解析）、`gitcode-channel.ts`（评论/reply 回写 + marker 幂等 + gone 判定）、`gitcode-read.ts`（threadContext、`gitcode/` 资源读取）。
- KV 注册：`gitcode: { stream, cursor, retries }`（`src/kv.ts`，键名字面量仅存于该注册表）。
- 接线：`tsdown.config.ts` 增加 `gitcode-watch` entry、`package.json` exports、`cordis.patch.yml` insert（github 置 disabled，gitcode 启用）。
- 测试：`tests/gitcode.spec.ts`、`tests/gitcode-read.spec.ts`（照 `tests/sources.spec.ts` / `tests/github-read.spec.ts` 模式，spy `Commands.run`）。
- 文档：`docs/007-architecture.md` 模块表与测试表（`tests/docs.spec.ts` 强制同步）；`locale/*.json`、`src/client/locales.ts` 增加 `source.gitcode` 等。
- 验收：单测绿；测试仓里一条 @ 智能体的 issue 评论产生工单并出现在面板。

**P2 执行层换底（前置：T1、T2 已交付）**
- `src/deployment.ts`：`GitcodeAccountsSchema`（repository + cli wrapper）；`resolveDeployment` 改造——`gc api user` 取账号、`gc api repos/<owner>/<repo>` 校验推送权限并取 canonical 名、拼 noreply 邮箱（形态依 P0 结论）；`SETUP_FIELDS` 增 `gitcode`。
- `src/infra/environment.ts`：worker `gc` shim（`WORKER_COMMANDS`）；worker gitconfig 写 `credential.https://gitcode.com.helper` 与 `[url "https://gitcode.com/"] insteadOf`（ssh→https）；`agentVariables` 剥离 gc 的凭据形环境变量（沿用"变量名不含 KEY/TOKEN/SECRET"的约定）。
- `src/sources/gitcode-pull.ts`（PR 绑定）：移植 `claimPull` / `observePull` / `pullsOf` / `pullEndNotices`；分支名末段 = 工单名的匹配逻辑平台无关，整体复用；`agentPull` 的"非 fork"判定依 v5 字段调整。
- `src/app/runtime.ts:163`：`toolHost.github` → 经 gitcode Source context；`src/app/tools/executor.ts` 的 `pr_number` 校验路由到 `gitcode-pull`。
- `src/app/setup.ts`、`src/app/http.ts` accounts、执行环境变量注册（§3.1 决策 5）。
- 验收：worker 在隔离环境 clone/commit/push 并开 PR；`orchestrator_report pr_number` 绑定生效；PR 合并/关闭产生 `threadClosed` 与 IM 通知（若有飞书渠道）。

**P3 提示词 / 技能 / 面板 / 文档**
- `skills/dsh-superagent-gitcode/SKILL.md`（资源 URI：`gitcode/issues/<n>`、`gitcode/pulls/<n>/comments/<page>`、`…/thread/<comment-id>`；`gc pr reply` 用法；`gc pr checkout`）。
- `src/app/skill-files.ts` / `src/app/context.ts` / `src/app/prompts.ts`：bundled skill 与 `skill/gitcode` prompt 部分；`prompts/cli.md` 的 gh 段改写为 gc（含 `--no-interactive`、`--json` 约定）；`prompts/team/delivery.md`：删 auto-merge 段（决策 6），reviewer 署名段按 OQ3 结论改写（邮箱来源），`filter-branch` 段平台无关可保留；`prompts/team/communication.md`：review thread 的 resolve 语义保留，命令语法改为 `gc pr comment resolve`。
- `src/app/resources.ts`：`gitcode/` 资源页 → `readGitcode`。
- `SETUP.md`：probe 改 `gc`（`gc api user` 等）、问题 2/3/5 改 GitCode 语义、wrapper 脚本示例改 `GC_CONFIG_DIR`。
- `docs/006-deployment.md`：Accounts 章节增加 gc wrapper；`docs/008-cookbook.md` 不动（配方平台无关）。
- 验收：`pnpm check`（typecheck + vitest + build）全绿；SETUP 引导在全新机器走通。

**P4（可选）流水线 CI Trigger**
- 调研流水线只读 API（或 `gc pr test` / pipeline 命令面），把 `branchCiTrigger` / `ciTrigger` 的等价物接上；`ciFact` / `ciSummary` 语义映射（FAILING 状态集合依 GitCode 流水线状态枚举重定义）。
- 无 CI 时面板 Thread facts 的 CI 项缺省，不阻塞主流程。

### 3.4 代码改动清单（P1–P3）

| 动作 | 文件 |
| --- | --- |
| 新增 | `src/sources/gitcode.ts`、`gitcode-trigger.ts`、`gitcode-channel.ts`、`gitcode-read.ts`、`gitcode-pull.ts` |
| 新增 | `skills/dsh-superagent-gitcode/SKILL.md`、`tests/gitcode.spec.ts`、`tests/gitcode-read.spec.ts` |
| 修改 | `src/kv.ts`、`src/deployment.ts`、`src/setup.ts`、`src/infra/environment.ts`、`src/infra/commands.ts`（gh/api/pages 泛化或并列 gitcode 命令面）、`src/app/{setup,runtime,http,prompts,context,skill-files,resources,cards,migration}.ts`、`src/app/sessions.ts`（bundled skill 按 kind 路由）、`src/app/assessment.ts`（`readRepositoryPath` 的 gitcode 等价物）、`src/app/tools/main.ts`（工具描述文案）、`src/app/tools/executor.ts`、`tsdown.config.ts`、`package.json`（exports）、`cordis.patch.yml`（insert 列表）、`prompts/cli.md`、`prompts/team/delivery.md`、`prompts/team/communication.md`、`SETUP.md`、`docs/006/007`、`locale/*.json`、`src/client/locales.ts`、`examples/profile.cordis.patch.yml`（若 gitcode-watch 依 D1 于 bundle 层默认启用则无需改） |
| 不动 | `src/core/**`（领域模型零改动——这是本次适配的关键可行性证据）、`src/sources/feishu*.ts`、`docs/000-005、008` |

### 3.5 行为差异与降级清单（GitHub → GitCode）

| 能力 | GitHub 现状 | GitCode 短期方案 | 影响 |
| --- | --- | --- | --- |
| 账号通知 | `notifications?all=true&since=` | 仓库级流 + 准入表（observeComments 默认 on） | 姿态变化：未 @ 智能体的评论也会流入（由准入行决定候选资格），API 调用量略增 |
| 条件请求 | ETag / `If-None-Match` / 304 | 无；`since` + 幂等 Trigger id | 重读安全（去重保证），限流成本略高 |
| 轮询节流 | `x-poll-interval` 响应头 | 固定 `pollSeconds ≥ 60` | 无 |
| 分页 | `--paginate --slurp` | Source 侧页码循环 | 无 |
| auto-merge | `pr merge --auto --match-head-commit` | 删除该段，人工合并 | 与 SETUP 默认一致 |
| resolve review thread | GraphQL `resolveReviewThread` | `gc pr comment resolve` 平级支持 | 无 |
| PR head 获取 | `refs/pull/<n>/head` | `refs/merge-requests/<n>/head`（实测存在）+ `gc pr checkout` 便捷路径 | 无 |
| reviewer 署名邮箱 | `id+login@users.noreply.github.com` | 依 OQ3 | 见开放问题 |
| CI 触发 | check-runs + statuses | P4 延后 | CI 变化不产生 Trigger，面板无 CI facts |
| bot 识别 | `type` 字段 / `[bot]` 后缀 | 依 P0 结论 + `policy.bots` 名单（现成机制） | 可配置兜底 |

---

## 4. 长期方案：Phase B（多平台抽象）

> **2026-11-16 拍板（D13）：放弃 Phase B，§4.1–§4.4 保留为历史设计记录。** 依据与后果见附录 A D13 及「Phase B 拍板」状态小节；上游回填策略（§4.4）随之作废。需要第二平台时按 cookbook §11 加 Source kind 即可，不以 adapter 层为前置。

### 4.1 动机与时机

- 回填上游需要"不破坏 GitHub 路径"的改动形态，即平台必须可并列；
- Gitee 等 v5 系平台可近乎免费复用 gitcode adapter；
- 时机：**A 阶段 M3 验收后启动**。抽象应从两个真实实现（github + gitcode）提炼，避免单例抽象的过度设计。

### 4.2 `PlatformAdapter` 接口草案（示意，非最终形态）

```ts
/** 一个"仓库型平台"的完整能力包：账号、git 凭据、worker 命令面、PR 绑定、交付动作。
 *  SourceKind 保持现状；adapter 供给 cookbook 中"新 kind 不会自动获得"的那三样：
 *  built-in skill、原始记录资源页、pull-request 绑定。 */
export interface PlatformAdapter<C = unknown> {
  kind: 'github' | 'gitcode' | (string & {})
  accounts: z.ZodType<C>                                   // repository + cli wrapper
  resolve(machine: Machine, config: C, probe: Probe): Promise<PlatformDeployment>
  git: { host: string; credentialHelper(cli: string): string; insteadOf: Array<[string, string]> }
  workerCommands: readonly string[]                        // ['gh'] | ['gc']
  pulls: { read; agentPull; claim; observe; endNotices }   // 现 github-pull.ts 的内容
  delivery: { mergeCommand?: { program: string; args: string[] } }
  // channel / threadContext / policy / environment / resources / skill 沿 SourceKind 形状，
  // 由 adapter 聚合注册，runtime/executor 经 SourceRegistry 路由而非硬编码 kind。
}
```

落地要点：`toolHost.github`（`runtime.ts:163`）改为经注册表取"当前部署平台"的 adapter；`tools/executor.ts` 的 `pr_number` 路由同理；deployment 从"读 `sources.github` 块"推广为"读部署平台 Source 块"。

### 4.3 A→B 迁移保证

A 阶段即按 B 的形态命名与拆分（§3.1 决策 2 + 模块与 github-\* 同构）：

- Source kind、Trigger id、Thread key、KV 前缀、`skill/gitcode` prompt key 全部稳定 → **无数据迁移**；
- `gitcode-*.ts` 五个模块在 B 阶段机械重组为 adapter 实现件，不重写翻译逻辑；
- bundle 的 `disabled` 开关让 GitHub 路径在 B 落地前保持可用（决策 1）。

### 4.4 上游回填策略

1. B 的接口提案先在上游开 discussion，取得维护者对方向的认可后再动刀；
2. 拆成可独立 merge 的 PR 链（`P1 Source` → `P2 抽象` → `P3 gitcode adapter`），每个 PR 自带测试；
3. fork 侧不等待上游，按本 RFC 推进，回填时 cherry-pick。

---

## 5. 测试计划

- **单元**：`tests/gitcode.spec.ts`（翻译：稳定 id、Thread、actor/human/addressed、自家消息不产 Trigger；一轮：stored/filtered/duplicate、游标推进、中断保游标；`send`：sent/gone/throw 三态；plugin 注册与健康）＋ `tests/gitcode-read.spec.ts`（threadContext 分页与游标）——全部 mock `Commands.run`，照 `tests/sources.spec.ts` 既有模式。
- **一致性**：`tests/docs.spec.ts` 会强制 007 模块表/测试表与文件同步，新增模块必须登记。
- **回归**：`pnpm check` = typecheck + vitest + build。
- **冒烟（真实环境）**：M1/M2/M3 验收清单逐项过（见 §7），使用专用测试仓库与智能体测试账号。

**运行环境前提**：M1–M3 的冒烟验收需要 ① 真实 DSH host（本仓是 DSH bundle，受 `package.json` 的 `engines.dsh` 约束）；② 模型 provider（操作者自备 API key，dsh-superagent 本身不配模型）；③ 一个 GitCode 测试仓库与具备推送权限的智能体测试账号。三者的就绪情况见 OQ9——未就绪时，验收降级为 mock 层（Source 单测 + 本地 Runtime 冒烟），并在计划中增加"环境搭建"工作流项。

## 6. 风险与缓解

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| v5 schema 演进/漂移 | 翻译层崩溃 | `z.looseObject` 宽松校验 + 优先高层命令（`gc pr comments --json`）+ `validItems` 跳过坏项（现成模式） |
| 编号语义判断错误 | Thread id / `find` 断档，**上线后不可改** | P0 敲定 + id 设计在 P1 评审时二次确认 |
| API 限流 | 轮询失败堆积 | `since` 窗口 + `pollSeconds ≥ 60` + `failuresBeforeError` 计数（现成）；真实撞限流再向 gc 补 `--include`/ETag |
| T1 延期 | P2 阻塞 | P1 不依赖它可先行；T1 参照 gh 行为实现量小（约一天）；备选 SSH 方案（gc 有 ssh-key 管理）但改动 worker gitconfig 设计，不推荐。T2 已具备，仅剩验证 |
| 上游（DSH alpha / 原型）漂移 | rebase 困难 | fork 为主、阶段性快照；bundle 已隔离 `dsh-superagent`/`*-watch` 插件边界 |
| bot/CI 账号误判为 human | 误授权 | P0 结论 + `policy.bots` 白名单（现成机制，仅推断候选，永不 explicit） |

## 7. 里程碑与验收

| 里程碑 | 内容 | 验收标准 |
| --- | --- | --- |
| M0 | P0 spike | 映射表 + schema 草案 + 6 项待定事实结论 |
| M1 | P1 Source | 单测绿；测试仓 @ 评论 → 面板出现工单 |
| M2 | P2 执行层 | worker 隔离环境 clone/commit/push + 开 PR + `pr_number` 绑定 + 合并/关闭通知（含飞书 IM 通知，若启用飞书渠道） |
| M3 | P3 全链路 | `pnpm check` 绿；SETUP 新机引导走通；issue 评论 → 工单 → PR → 合并关闭通知 端到端 |
| M4 | P4 CI（可选） | 默认分支流水线失败/恢复产生 Trigger 与面板 facts |
| M5 | Phase B 启动 | adapter 接口在两实现下成立，GitHub 路径回归绿 |

### M1 状态（2026-11-11，P1 完成）

Mock 级验收通过：允许名单发送者的 @ 评论经评论流入库为 Trigger（稳定 id、类型前缀线程），线程创建，准入门判定 `explicit`（`tests/gitcode.spec.ts` 末用例）。Cookbook §11 checklist 逐项核对：1–7、9–11 完成（映射表、kind 装配、翻译与自家消息抑制、scope、Channel 幂等、threadContext、policy、插件与循环、bundle 接线、测试模式）；第 8 项（执行环境变量）按计划推迟至 P2。Ticket 在面板可见与环境级冒烟需要真实 DSH host 与模型 provider（OQ9：本机未装 dsh）——已显式记录，非静默跳过。

### 执行状态（2026-11-11 定稿）

P0/P1 完成（PR：EcoSight/dsh-superagent-atomgitcli#1，终评审通过 + 修复落地）。**P2 暂停，等待 CLI 侧交付**；atomgit-cli/cli 能力清单（全部已提单）：

| # | 能力 | 阻塞的下游 |
| --- | --- | --- |
| [#641](https://gitcode.com/atomgit-cli/cli/issues/641) | `gc auth git-credential`（git 凭据协议） | **P2 执行层整体**（worker 推送）——暂停的主因 |
| [#644](https://gitcode.com/atomgit-cli/cli/issues/644) | 讨论回复可读（discussions GET） | 讨论内原生回复（已降级为顶层评论，非阻塞） |
| [#645](https://gitcode.com/atomgit-cli/cli/issues/645) | PR review 状态读取 | P2 的交付门槛与 reviewer 署名（可先降级） |
| [#642](https://gitcode.com/atomgit-cli/cli/issues/642) | `gc api --include/--paginate/--jq/-f` | 限流优化（OQ10，非阻塞） |
| [#643](https://gitcode.com/atomgit-cli/cli/issues/643) | `GC_CONFIG_DIR` 文档化 | 无（机制已可用） |

流水线读取已确认由 `gc actions run list` 覆盖（P4 直接可用）。**依赖项交付后按各自 issue 恢复对应工作，无需重新评估优先级。**

2026-11-11 交互确认补充：**P2 部署仓沿用 `infra-test/gctest1`**（D12）；OQ9 环境现在就搭（进行中）；fork 的 RFC 追踪 issue 已关闭并迁移至 EcoSight PR #1；遗留 Minor 修复 5 项进行中（文档与 locale 键、测试健壮性两项）。

### M2 状态（2026-11-12，Task 11 完成——真实环境端到端）

全链路实测通过（`infra-test/gctest1`，issue #93 → PR #38）：@ecosight 评论 → explicit 工单 → worker clone/commit/push（**gc-agent 凭据协议，cli#641 已交付 0.17.0**）→ PR #38 → pr_number 绑定 → 追加请求（订阅扇出 resume）→ 人合并（D6）→ 轮询发现 merged → 工单 ended/merged → 回评通知（幂等 marker 实证）。Task 11 四步全部执行完毕。

遗留备忘：`observeIssues` 默认关（D3），新 Issue 正文的 @ 不触发工单——需评论或在设置里打开接收新 Issue。

### M3 状态（2026-11-13，P4 完成——CI 触发真实环境闭环）

真实演练全链路实证（`atomgit-cli/dsh-superagent-test`，受控失败杠杆 `.ci/signal`）：推 `fail` → run #7 FAILED（**零人工评论**）→ `gitcode-ci:branch:main:1` 触发（失败集 ∅→[Check]，基线后首次集合变化）→ 四道闸门按设计工作（接收 observeCi 默认开 → 准入存储格 inferred（发布 PUT 设定）→ 评估 auto → 规则 `ci` 匹配）→ **inferred 工单 29a2a699** → worker 依触发文本的 run/job 指引读失败日志 → **PR #3 "fix: restore CI signal to 'ok'"**（+1/-1 精准修复，修复分支 MR 流水线 COMPLETED 自证）→ 人合并（D6）→ run #9 COMPLETED（main 恢复绿）→ **恢复触发**（revision 2，received 9→10，主 Session 评估为无需新工作，落工单线程）→ 工单 ended/merged。

发布 PUT（存量部署一次性）：policy 保存为三规则（copy/visual/ci）+ `gitcode.admission.ci.unlistedUnaddressed = inferred`（同一次保存）。同集合持续失败不重复触发（防风暴语义实证）。P4 计划 8 任务全部完成（mock 级 `pnpm check` 1286/1286 + 上列真实闭环）。

同日附带实证：用户自建 issue #2（@ 请求 pre-commit 检查）走 explicit 路径产出工单与 PR #2——评论流与 CI 流并行无串扰。

### 推送敏感信息拦截（2026-11-13，P5——worker 本地 gitleaks 拦截闭环）

框架层落地（设计 `specs/2026-11-13-worker-secret-scan-design.md`、issue #12、PR #14）：worker-bin 里的 **git shim**（PATH 首位二进制包装，非钩子、`--no-verify` 无效）在每次 `git push` 前跑 gitleaks——范围 `HEAD --branches --not --remotes`（覆盖脱管 HEAD），仓级 `.gitleaks.toml` 唯一调参面，搬仓推送（`GIT_DIR`/`--git-dir`/`--work-tree`）拒绝而非扫错仓；setup 形态探针（gitleaksMissing 码）挡在派单前；gc shim 拒 `repo sync`。终审 2 Important + 5 Minor 全部实证复现，前四项修复后合并。

真实演练（issue #1 工单，密钥由 worker 自生成、值不经操作者上下文）：worker 写入 `token=ghp_<openssl rand>` 提交 → **push 被本地拦截**（github-pat 规则，exit 1）→ 按拒绝指引自愈（amend 脱敏为 `ghp_<redacted>`）→ 重推 `no leaks found` → **PR #4**（分支流水线 COMPLETED 自证）。四层纵深（凭据隔离 → 本地拦截 → CI 侧 → 人审）的第二层自此实证。

### Phase B 拍板（2026-11-16，D13——放弃多平台抽象）

交互确认按推荐执行：**放弃 §4 的 Phase B 与上游回填策略（§4.4），单平台深耕**。直接诱因：P2 执行层换底后 `Commands.api`/`pages` 限定 gitcode canonical 仓库名，回填所需的「不破坏 GitHub 路径」的并列形态已不存在；P4 四门 CI 准入与 P5 推送扫描是主干专属语义，不是 adapter 三件套（skill/资源页/PR 绑定）能覆盖的差异面。长期依据：Gitee 复用论断无部署计划支撑；§4.3 的「gitcode-\* 机械重组为 adapter」在 admission `ci` 行、branchCi 状态机、push-scan shim 长成后不再成立。弃 B 后本 fork 的形态 = 单平台（gitcode 主干 + github/feishu 可选账号）；第二平台需求出现时按 docs/008 cookbook §11 新增 Source kind，不以先建 adapter 层为前置。D1/D8 随之修订（见附录 A）。

### 测试仓切换（2026-11-12，D12 修订——P4 前置就绪）

新测试仓 **`atomgit-cli/dsh-superagent-test`**（私有，AtomGit-CLI 组织）替代 `infra-test/gctest1` 成为部署仓——gctest1 无流水线，P4 需要可观测 CI。当次切换实测记录：

- **仓库与权限**：`gc repo create` 建私仓；ecosight 以**直接协作者**加入（`access_level 30`，恰为探针阈值边界；它不是该组织成员，与 gctest1 的组织继承路径不同）。邀请需网页接受（v5 似无邀请列出/接受端点，探针 404）。
- **CI 夹具**：`.gitcode/workflows/ci.yml`——Check 任务，push/MR(main) 触发；`.ci/signal` 为 `ok`（或缺失）通过、`fail` 失败且错误信息自解释，即 P4 的「受控失败」杠杆。**新仓 Actions 默认关闭**且开启仅接受 web 会话 JWT（PAT 不可，操作者在网页开启）；开启后 run #1 实测触发并 COMPLETED。
- **服务切换**：source:gitcode repository 切至新仓（保存即重启，部署探针重过）；executor prepare 参数化为 `git clone https://gitcode.com/$DSH_SUPERAGENT_GITCODE_REPOSITORY.git "$DSH_SUPERAGENT_DIR"`（去掉 gctest1 硬编码，后续换仓不再改执行器）。
- **冒烟**：新仓 issue #1 非 @ 正文未触发（D3 一致）；非请求评论 received 5→6、judged 3→4、未派工；gitcode 源持续 ready，gctest1 遗留订阅线程无 404 噪音。
## 8. 开放问题（请在评论中回答）

1. **OQ1 编号语义** ✅ 已定论（2026-11-11 实测）：issue（字符串）与 PR（数字）**每仓独立编号**，跨仓重号实证（两仓均含 issue 13/14/15）；网页 URL `/issues/<n>`、`/merge_requests/<n>`，v5 API 路径 `pulls/<n>`。Thread id 采用类型前缀方案。
2. **OQ2 权限字段** ✅ 已定论：raw v5 仓库对象无 `permissions`。**替代信号已确认**：`repos/<r>/collaborators` 的 `access_level`/`permissions`（P2 保存时校验采用，阈值 ≥30 Developer 可推送）。
3. **OQ3 noreply 邮箱** ✅ 已定（2026-11-11 交互确认）：**砍署名段**——删除 Co-authored-by trailer 逻辑，PR 描述口头致谢 reviewer；GitCode 将来提供 noreply 邮箱可恢复（可逆决策，D10）。
4. **OQ4 bot 识别** ✅ 已定论：评论 payload 的 `user.type` 恒为空串（机器人样本 `openLiBingCI` 亦然），无平台标记 → 靠 login 约定 + `policy.bots` 名单。
5. **OQ5 配置隔离** ⚠️ 机制已实测（`GC_CONFIG_DIR` 空目录 = 未登录、无回落）；**剩余需操作者**：用第二个账号实际登录验证双账号。
6. **OQ6 行内评论结构** ⚠️ **已证伪一半**（终评审探针）：`discussion_id` 分组与 `diff_file`/`diff_position`/`resolved` 字段属实，但**讨论回复是只写的**——`gc pr reply` 的 POST 端点无 GET 对应、回复不在任何列表里（[atomgit-cli/cli#644](https://gitcode.com/atomgit-cli/cli/issues/644)）。P1 已降级：讨论回复走顶层 PR 评论（幂等+可接收）；讨论内回复的接收待 CLI 补 GET。
7. **OQ7 bundle 形态** ✅ 已定：**保留 disabled**（D1 维持；切回 GitHub / 回上游成本低）。
8. **OQ8 CI 优先级** ✅ 已定：**P2 交付后紧接 P4**（CI 触发走已验证的 `gc actions run list`，D11）。
9. **OQ9 验收环境** ⚠️ 部分事实已定：**本机未安装 dsh**（`dsh: command not found`）→ M1–M3 冒烟需要环境搭建（DSH host + 模型 provider + 智能体账号）。**需操作者回答**：是否已有可用环境，或按降级 mock 验收推进？
10. **OQ10 限流配额** ✅ 维持现状（操作者不知配额、判断不紧）：CLI 源码无 429/限流处理逻辑（仅 update backoff 一处注释），匿名探测拿不到限流响应头——需平台文档或撞限流实测。相关增强（`gc api --include` 等）已提单 [atomgit-cli/cli#642](https://gitcode.com/atomgit-cli/cli/issues/642)。
11. **OQ11 大小写唯一性** ✅ 已定论（肯定）：login 与仓库路径大小写不敏感解析、API 返回规范名（与 GitHub 一致）——`sameName` 安全，core 零改动论断维持。

## 附录 A：决策记录（提案人调用，均可否决）

| # | 决策 | 理由 |
| --- | --- | --- |
| D1 | 换底不删码（github-watch disabled 保留） | ~~切回/回上游成本最低~~ **2026-11-16 修订：已过时（#7）。** disabled 的价值是 GitHub 可选账号（P2），不是回底开关：`Commands.api`/`pages` 已限定到 gitcode canonical 仓库名，重新启用 github-watch 得不到能跑的 GitHub 智能体。切回 GitHub 主干 = revert P2→P5 合并序列（执行层换底 + CI 触发 + 推送扫描 + 清理系列），成本随每次合入递增；恢复「廉价切回」需按平台分离仓库字段并重建 github 消费路径——该需求不存在（见 D13） |
| D2 | CLI 只补 T1（T2 经核实已具备），其余缺口在 Source 侧绕过 | 避免无需求证据的投机开发；高层命令更抗 schema 漂移 |
| D3 | observeComments 默认 on | 弥补通知流缺失；准入表本就是领域内的过滤层 |
| D4 | 删除 auto-merge 提示词段 | gc 无 `--auto`；SETUP 默认即人工合并 |
| D5 | `PR_HEAD` 环境变量保留，值改为 `refs/merge-requests/<n>/head` | 实测存在该 ref（GitLab 形态，另有 `/merge`）；`gc pr checkout` 作为 skill 中的便捷替代（2026-11-11 实测修正，原判断"无 pull ref 故删除"有误） |
| D6 | CI 延后 P4 且可选 | 主链路价值先兑现；流水线 API 形态未知 |
| D7 | RFC 以中文撰写 | 讨论者为主要受众；代码标识符保留英文 |
| D8 | Phase A 只面向公共 `gitcode.com`；worker gitconfig/凭据接线的 host ~~不写字面量，取自 Source 配置（默认 `gitcode.com`）~~ **2026-11-16 修订：gitcode.com 字面量即主干域，允许出现在 worker 环境（凭据行、insteadOf、推送扫描 shim）；「取自配置」的预留当时并未实现（#8）** | 私有化实例随 Phase B 一并放弃（D13）；原规则收窄为「非主干平台域名不写字面量」——github.com 行仅经可选账号接线写入，现状已满足；单主干下字面量与配置化等价，配置化反引入「配错域 = 静默错平台」的新失败面 |
| D9 | T1/T2 在 atomgit-cli/cli 仓实现并独立交付，作为 P2 的外部前置跟踪；本 RFC 只定义其验收契约 | 两个代码库各自演进；P2 排期以交付为准（评审新增） |
| D10 | reviewer 署名段砍除（OQ3 交互确认） | GitCode 无 noreply 邮箱；伪适地址有碰撞风险；PR 描述口头致谢保留社交价值，平台支持后可逆恢复 |
| D11 | P4 紧接 P2（OQ8 交互确认） | `gc actions run list` 已验证可用，CI 触发不依赖 CLI 交付 |
| D12 | P2 部署仓沿用 infra-test/gctest1（交互确认）；**2026-11-12 修订：切至 `atomgit-cli/dsh-superagent-test` 私有仓** | 原仓无流水线，P4 需要可观测 CI；新仓带受控失败夹具与 ecosight 直接协作授权（见「测试仓切换」小节） |
| D13 | 放弃 Phase B 多平台抽象，单平台深耕（2026-11-16，交互批准「按推荐执行」） | 上游回填窗口已随 P2–P5 关闭；Gitee 复用无需求证据；A→B「机械重组」前提失效；现状零维护成本，第二平台出现时按 cookbook §11 加 kind 即可（见「Phase B 拍板」小节） |
