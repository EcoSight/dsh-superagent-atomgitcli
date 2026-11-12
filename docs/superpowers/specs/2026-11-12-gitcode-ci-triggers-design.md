# P4 设计：GitCode CI 触发——默认分支流水线的失败与恢复

日期：2026-11-12 · 状态：待用户批准 · 上游讨论：本对话（brainstorming）· 承接：RFC-0001 P0–P2（已完成、M2 实测通过）

## 意图与动因

GitCode 无通知 API，dsh-superagent 的 GitCode 源目前只轮询 Issue/PR/评论三条流——**默认分支流水线的失败对智能体不可见**（2026-11-12 实测：run #3 FAILED 全程 `received` 恒 7，零触发零工单）。P4 补上这条感知链路，兑现用户要的自治弧线：

> **CI 失败 → 自动开单 → worker 读着失败原因自己修 → 开 PR → 人合并（D6）→ 恢复触发落线程收尾。**

前置全部就绪：`gc actions run list` 已验证（status/branch/event/commit 过滤，run 字段含 `run_number/status/event/head_branch/head_sha/workflow_name/workflow_run_id`，新序在前）；`gc actions job list/log` 可取失败 job 与日志；测试仓 `atomgit-cli/dsh-superagent-test` 带**受控失败杠杆**（`.ci/signal` = `ok`/`fail`）。

## 用户已定（2026-11-12 交互确认）

1. **触发弧线**：失败 → 自动开单 → 自修 → PR → **人合并**（与 D6 一致，闭环最后一步是人）。
2. **观察范围**：只看**默认分支**（对齐 GitHub `observeCi` 语义；MR/PR 级观察留后续）。

## 我的默认设计（💡 可否决，逐条标注）

3. 💡 **`observeCi` 默认 ON，且四道闸门全通**（builder 检查修正：单有开关不够）。CI 触发到自动工单要过四道闸，设计让前三道开箱即通：
   - **接收闸**：`observeCi` 默认 ON（学 D3 姿态——无通知 API 只能自己盯；GitHub 源是 off，GitCode 因平台差异反向）；
   - **准入闸**：CI 触发无发送者，只走 `unlistedUnaddressed` 格——该格由**存储 admission 表**决定（`ADMISSION_DEFAULTS.unlistedUnaddressed = 'ignore'`；kind 行的 cells 仅供面板展示，不是闸）。**与 GitHub 部署同构**：开启接收后仍需把 `gitcode` 准入表的 `ci.unlistedUnaddressed` 设为 `inferred`（面板可翻、API 可 PUT）——发布时与 `ci` 规则**同一次 policy PUT** 完成（`tests/policy.spec.ts:449`：「observing the CI changes nothing until the table says so」）；
   - **评估闸**：inferred 候选仅在 eval 模式 `auto` 被接受（`policy.ts:55-58`）——**总闸保持不变**，不想自动修的部署用 observe 即可；
   - **规则闸**：见第 7 条。
4. 💡 **失败集变化触发**（GitHub `pollBranchCi` 语义忠实移植，集合定义按 builder 建议修正为**按 workflow 聚合**）：
   - 失败集 = **HEAD 提交上每个 workflow 的最新 run** 的失败 job 名（多 workflow 仓不漏兄弟 run、不在 workflow 间抖动——与 GitHub「HEAD 全部 checks」对齐；单 workflow 测试仓下与"最新 run"等价）；
   - 状态 = 最新 run 的**失败 job 名集合**；打开开关后的首次观察只建**基线**不触发；
   - 集合变化（∅→非空=失败；非空→∅=恢复；A→B=故障迁移）→ 触发，`revision` 计数器递增保证触发 id 唯一；
   - 最新 run 为 `RUNNING` 时**保持**上一集合（运行中不判恢复/失败，与 GitHub「checks still running」一致）；
   - 开关关闭清基线、**保留 revision**（未来 id 仍唯一）。
5. 💡 **不重复开单**：CI 线程键固定为 `gitcode:ci:<branch>`，同一故障的后续事件由引擎按既有规则路由到**已开工单**（与评论追加请求同机制）。
6. 💡 **触发内容与 worker 指引**（builder 检查扩展：触发文本要能让 worker 自立）：分支、run 编号、workflow 名、commit 短 sha、失败 job 与步骤名、**commit 网页 URL**（threadContext 的 messageId 取 `trigger.url`，不可空；URL 形态 `https://gitcode.com/<repo>/commit/<sha>` 计划期实测）、**取日志命令提示**（如 `gc actions job log <run-id> <job-id> -R <repo>`）与**可读资源 URI**。无 channel（CI 无人可回复，GitHub 同构）。配套（见映射表）：SKILL.md 增 `gc actions` 一节；readGitcode 增 CI run 资源页——P2 已预留伏笔（`gitcode-read.ts` 对 `…/checks` 抛「GitCode CI arrives through P4 pipelines」）。
7. 💡 **默认规则补 `ci`**：现有默认规则（copy/visual）不含「修流水线」，CI 候选过不了规则闸。给 `DEFAULT_RULES` 加第三条（大意：「默认分支流水线失败：修复指定的失败 job、恢复流水线；改动最小且忠于失败原因，不重构超出原因的范围；已恢复则无需工作」）。注意：默认规则只作用于新部署/重置——**存量部署（含本测试部署）需 PUT policy 加规则**（P4 验收前置；eval 模式本部署已为 `auto`，无需再动）。
8. 💡 **恢复也触发**：恢复事件落到同一线程做收尾信息（工单终结仍由 PR 合并驱动，恢复只做告知——GitHub 同构）。

## 约束

- **core 禁改**（RFC §3.4）：本设计全部落在 `src/sources/gitcode-*`、`src/infra/`、`src/policy.ts`（DEFAULT_RULES 非核心域模型）、locale、docs 层。✓
- **命名一经上线不可改**（G2）：Trigger 前缀 `gitcode-ci-`；线程键 `gitcode:ci:<branch>`；KV 键 `gitcode-branch-ci`。
- **实测事实**（v5/gc 0.17.0）：run `status` 枚举含 `RUNNING/COMPLETED/FAILED`；MR 事件的 run 其 `head_branch` 是**源分支**（自然被 `head_branch === 默认分支` 过滤排除）；合并提交在 main 上表现为 `Push` 事件 run。
- **轮询成本**：每轮新增 ≈2 次 gc 调用（repo 默认分支名（可缓存）、run list）；`job list` 仅在**观察到的 run 身份变化**时调用（KV 缓存 run 身份，见映射表——否则该预算不成立）——60 秒节拍下可接受。

## 组件映射（GitHub → GitCode 移植表）

| 组件 | GitHub 参照 | GitCode P4 |
| --- | --- | --- |
| 配置开关 | `observeCi: boolean`（default false，`github.ts:28`） | 同名字段，**default true**；`fields` 列表 + locale 三处 |
| 轮询 | `pollBranchCi`（`github.ts:251`）：HEAD checks 快照→失败集对比 | `gc api repos/<r>`（default_branch，可缓存）→ `gc actions run list --branch <默认分支>` → 取 `head_sha`=HEAD 的**每个 workflow 最新 run** → 失败 job 集（run 身份变化时 `gc actions job list`）→ 集合对比 |
| KV 状态 | `KV.github.branchCi`（`{branch, failures, revision}`，`kv.ts:49`） | `KV.gitcode.branchCi`：`{branch, failures, revision, run?}`——**携带 run 身份**（id/number/sha），未变化则零 job 调用（G2：持久形状一次定型） |
| 触发器 | `branchCiTrigger`（`github-trigger.ts:98`）：id `github-ci:branch:<b>:<rev>`、线程 `ci:<b>`、actor 空、`human:false`、无 channel | 同构：id `gitcode-ci:branch:<b>:<rev>`、线程 `gitcode:ci:<b>`、`meta: {ci:true, branch, sha, revision}` + run 编号 + **commit 网页 URL**（threadContext 的 messageId 取 `trigger.url`，不可空） |
| **pollThread 跳过** | `github.ts:441-442`：`ci:` 线程早退（专门测试 `sources.spec.ts:717-727`） | **必须移植**：gitcode 的 pollThread 对非 `issue:`/`pull:` 前缀会 throw（`gitcode.ts:216-220`）——工单一开即订阅 CI 线程，不跳过则每轮失败、源健康持续报错（builder 检查发现的硬伤） |
| 准入行 | policy `ci` 行（`github.ts:87-89`）：「CI 无发送者，仅 unlistedUnaddressed 格适用」，`!!config.observeCi` | 同构加入 gitcode kind 的 policy rows（面板展示）；实际闸在存储 admission 表，发布时 PUT 设 `ci.unlistedUnaddressed = inferred`（第 3 条准入闸） |
| 线程事实 | `threads.describe('github:ci:<b>', …)` | `gitcode:ci:<b>` 同构 |
| threadContext | `github-read.ts:162-166`：CI 线程无 Issue/PR 可读，内容即 Trigger 历史 | gitcode-read 补 `ci:` 线程等价处理 + **CI run 资源页**（run 的 jobs/steps——P2 的 `…/checks` throw 早已预留伏笔） |
| 开关关闭 | 清基线、保 revision（`github.ts:189-191`） | 同构 |
| worker 指引 | ciSummary 内嵌可读资源路径 | `skills/dsh-superagent-gitcode/SKILL.md` 增 `gc actions` 一节（run list / job list / job log）；触发文本带命令提示与资源 URI |
| 线程路由 | 同线程后续事件 → open ticket followup | 既有引擎行为，零改动 |

**接线点**（CLAUDE.md 清单）：locale 三处、`docs/007-architecture.md` 模块/测试表（docs.spec 强制）、006 排障与设置文档、cookbook checklist。

## 非目标

- **MR/PR 级 CI 观察**（GitHub 的 `pollTicketPulls` CI 部分）：agent 自己 PR 的流水线失败自愈——留后续（用户已裁定本期只看 main）。
- 自动合并（D6 恒立，永远人合并）。
- 流水线轮询的条件请求/省配额优化（`--include` 已随 cli#642 交付，需要时后续做）。

## 反目标（做成这样即失败）

- **失败风暴**：同一故障反复触发、重复开单（基线 + 集合变化语义 + 同线程路由三重防）。
- **绕过人合并**：worker 直接推 main（永远走 PR）。
- 改动渗入 `src/core/`。

## 验收（真实环境，用测试仓杠杆）

前置：默认分支处于**绿色或无基线**状态（当前 run #5 COMPLETED ✓；存量失败只进基线不触发——忠实 GitHub 语义，演练前若红先复位）。

1. 推 `.ci/signal=fail` 到 main → run FAILED →（≤2 个轮询周期）**自动产生工单**（无需任何人评论）；
2. worker 触发文本里带失败 job/错误线索 → 自主修复 → PR 等人合并；
3. 人合并 → main run COMPLETED → **恢复触发**落到 CI 线程/工单；
4. mock 级门禁：`pnpm check` 全绿，新增测试覆盖基线/集合变化/RUNNING 保持/开关关闭/准入/幂等（id 唯一性）。

## 留给计划与实现者的

- `ciSummary` 触发文案的最终措辞（中/英，Han 判定沿用现有惯例）与命令提示/资源 URI 的具体拼法；
- run list 的调用参数细节（`--branch` 过滤、分页、取前 N 条）；
- **准入默认的合成机制验证**（kind 行 cells 与存储 admission 表如何合成默认——第 3 条准入闸的实现路径）；
- commit 网页 URL 形态实测（`https://gitcode.com/<repo>/commit/<sha>` 推测形态）；
- 测试清单展开（参照 `tests/sources.spec.ts` 的 github CI 测试与 cookbook 模板，**必含**：订阅态 CI 线程的 pollThread 跳过、基线、集合变化、RUNNING 保持、开关关闭、准入、id 唯一性）；
- 存量部署加 `ci` 规则的 settings PUT 步骤（验收前置；本部署 eval 已为 `auto`）。
