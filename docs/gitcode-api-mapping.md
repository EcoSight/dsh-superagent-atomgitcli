# GitCode v5 API 映射（P0 实测）

夹具来源：`scripts/gitcode-fixtures.sh`（2026-11-11，gc 0.16.0，只读 GET，测试仓 `infra-test/gctest1`）。
真实响应存于 `tests/fixtures/gitcode/`，由 `tests/gitcode-schemas.spec.ts` 持续校验。
本文档是 P1 实现的端点事实权威；结论以当日实测为准（v5 迭代快）。

## 端点行为一览

| 端点（相对 `/api/v5`，gc api 自动补前缀） | 夹具 | 实测结论 |
| --- | --- | --- |
| `repos/<o>/<r>/issues?state&sort&direction&per_page&page&since` | issues-desc / issues-asc-since | `state`、`sort=updated`、`direction`、`page`/`per_page` 全部生效；**不含 PR**（无 pull_request 标记）；`number` 为**字符串**；每仓独立编号 |
| 同上，裸 `since`（无时区） | issues-since-bare | **HTTP 400**：`Invalid ISO 8601 date time format, expected 'yyyy-MM-dd'T'HH:mm:ssXXX'` —— 不是静默空列表，是硬错误；`Z` 形态与编码后的 `+08:00` 均可用 |
| `repos/<o>/<r>/issues/<n>` | issue-detail | `number` 字符串；`serial` 恒 0（含义不明，不使用）；含 `issue_state`/`labels`/`priority` 等 |
| `repos/<o>/<r>/issues/comments?per_page` | issues-comments | **仓库级 issue 评论流存在**；条目 `{id, body, user, target: {issue: {id, title, number}}, created_at, updated_at}` —— 线程归属靠 `target.issue.number` |
| `repos/<o>/<r>/issues/<n>/comments` | issue-comments | 与仓库级流**同构**（含 `target`） |
| `repos/<o>/<r>/pulls?state&sort&direction&per_page` | pulls-desc | `number` 为**数字**；排序实测生效（updated 降序）；`state` 枚举 **`open`/`closed`/`merged`**（`merged` 是独立状态，非 GitHub 的 closed+merged）；对象为 GitLab 味（`iid`、`head_sha`、`base`、`head`、`merged_at`、`draft`） |
| `repos/<o>/<r>/pulls/<n>` | pull-detail | 同列表形态；网页 `html_url` 为 `/merge_requests/<n>`（API 路径却是 `pulls`） |
| `repos/<o>/<r>/pulls/<n>/comments` | pull-comments | 条目 `{id, discussion_id, body, user, created_at, updated_at, comment_type}`；**无 `target`**（路径已定归属）；`diff_file`/`diff_position`/`resolved` 在原始响应中未出现（`gc pr comments --json` 的统一模型才补齐——行内字段仅在行内评论时可能出现，P1 schema 置为可选） |
| `repos/<o>/<r>/pulls/<n>/reviews` | pull-reviews.err | **404：端点不存在**。P1 不读 review 状态；P2 若需要另探替代路径 |
| `user` | user | 键含 `login`、`id`（ObjectId 字符串）、`email`、`type`、`github_account`；**无 noreply 字段** |
| `repos/<o>/<r>` | repo-detail | **无 `permissions` 字段**（OQ2 否定的最终证据）；有 `ssh_url_to_repo`、`default_branch` |
| 不存在的 issue（999999） | error-404 | 错误输出 `Error: HTTP 404: Issue Not Found` —— `commandError` 能解析出 `code=404`（`CliError` 三态判定的依据） |
| `repos/<o>/<r>/collaborators?per_page` | collaborators | **存在且是权限信号**：条目含 `access_level`（50=Owner）、`role_name`、`permissions: {admin: true}`（GitLab 风格）→ OQ2 替代方案：保存时查此表确认智能体账号 `access_level ≥ 30`（Developer 可推送） |

## 对 P1 设计的直接输入

1. **评论流的线程路由**：仓库级 `issues/comments` 每条带 `target.issue.number` → Source 可单请求覆盖全仓 issue 评论；PR 评论无仓库级端点（`pulls/comments` 路径 400）→ 走 per-PR 轮询。
2. **`since` 三态**：带时区（`Z` 或编码 `+08:00`）= 服务端过滤 ✓；裸时间戳 = **HTTP 400**（`Commands.run` 抛 `CliError` → 轮询按失败计数）。构造查询时必须 `encodeURIComponent(new Date(...).toISOString())`。
3. **`error-404` 形态**确认 `commandError` 的 `HTTP (\d{3})` 正则可用——Channel 的 gone 判定（404）与轮询的重试判定建立在此。
4. **schema 宽松化**：`number` 的字符串/数字双形态、行内字段缺失、`serial` 无意义——全部以 `z.looseObject` + 可选字段吸收，夹具即回归测试。
5. **PR `state` 枚举**：`merged` 独立存在（P2 `observePull` 的 `pr.merged || pr.state === 'closed'` 需按此改为 `state !== 'open'` 语义）。

## 未决（移交 P2）

- 行内评论的原始字段形态（找到一条真实行内评论后补夹具）。
- **PR review 状态读取**：`pulls/<n>/reviews` 404、gc 只能创建 review 不能列出——已提单 [atomgit-cli/cli#645](https://gitcode.com/atomgit-cli/cli/issues/645)（P2 交付门槛与署名依赖）。
- `collaborators` 作为保存时权限校验的具体阈值与字段选择。
- **流水线读取已具备**（更正）：`gc actions run list` 支持按 status/event/branch/commit 过滤——P4 的 CI Trigger 直接走该命令族，无需新端点。

## 已证伪的假设（2026-11-11 终评审探针）

**PR 讨论回复是"只写"的**：`gc pr reply` POST 到 `pulls/<n>/discussions/<id>/comments`（该端点 GET 405），回复**不出现在** `pulls/<n>/comments` 列表，`pulls/<n>/discussions`、`notes` 系列端点全部 404（实测：发布一条探针回复后，32 条评论的列表中不含它，讨论组仍只有根评论；gc CLI 自身也读不回——`api/queries_pr.go:481` 无任何 GET 对应）。**已提单 [atomgit-cli/cli#644](https://gitcode.com/atomgit-cli/cli/issues/644)**。因此 dsh-superagent 的讨论回复以顶层 PR 评论降级（`sendGitcode`），讨论内回复的接收待 CLI/平台补 GET 后恢复。
