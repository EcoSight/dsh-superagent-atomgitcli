# Worker 推送本地敏感信息拦截设计（git shim + gitleaks，框架层默认）

日期：2026-11-13 · 状态：待用户批准 · 上游讨论：本对话 · 承接：RFC-0001 P0–P4（CI 触发已闭环）

## 意图与动因

实测（2026-11-13）：worker 的提交路径**零本地拦截**——prepare 是裸 `git clone`（钩子不随 clone 转移）、worker 环境只管凭据、提示词不教扫描。当前防线只有三层：凭据隔离（缩小半径）→ CI 侧 gitleaks（per-repo 配置，PR #2 合并后生效）→ 人审合并。用户裁定：**把本地拦截内置到框架层**，使"所有被监控项目"的常规提交路径默认被扫，而非依赖每个仓的配置纪律。

四层纵深补齐第二层：**凭据隔离 → 本地 shim 拦截（本设计）→ CI 侧扫描 → 人审（D6）**。

## 用户已定（2026-11-13 交互确认）

1. **框架层内置**：拦截是 dsh-superagent 的属性，不是部署/仓库的配置项。
2. **保证语义**：后续所有被监控项目的常规提交路径默认被扫。

## 我的默认设计（💡 可否决）

3. 💡 **拦截点 = git 命令的 shim**（worker PATH 首位即 shim 目录——`gc` 变账号包装器的同一机制）。**不是 pre-commit 钩子**：worker 是全权限自主模型，钩子可 `--no-verify` 绕过；shim 是二进制层包装，worker 调 `git push` 必先过扫描。防递归免费获得（既有 `withoutShims` 先剥 shim 目录再转发，gitleaks 内部调真 git 不回环）。
4. 💡 **只拦 `git push`**（泄露边界是"推到远端"；commit-time 拦截需要 staged-diff 扫描，收益低复杂度高——非目标）。argv 解析：跳过全局旗标（`-C/-c/--git-dir/--work-tree/--namespace` 及其值），第一个子命令为 `push` 才拦截。
5. 💡 **扫描范围 = 本 worker 新增提交**：`gitleaks detect --log-opts="HEAD --not --remotes"`（克隆后不在任何远端引用上的提交；重推已扫内容为空范围自然放行）。扫描源 = 仓库根（`-C` 值或 `rev-parse --show-toplevel`；解析失败 **fail-closed**）。**不扫存量历史**——那不是 worker 的责任。
6. 💡 **仓级 `.gitleaks.toml` 优先**（存在即 `--config`）：假阳性与 allowlist 是仓库级知识（本仓夹具里的假 token 即例）；无配置用 gitleaks 默认规则。
7. 💡 **fail-closed + setup 探针**：gitleaks 缺失时 setup 阶段报新错误码 `gitleaksMissing`（place=deployment），工单根本不派发；shim 内缺失同样拒绝推送（后盾）。绝不 fail-open 静默放行。
8. 💡 **报错自解释、输出脱敏**（`--redact=100`）：拒绝信息写明"移除所列密钥后重推；误报进仓库 `.gitleaks.toml`，不许绕过扫描"——worker **自愈**（与 CI 失败→自修同回路）。
9. 💡 **无设置开关**：框架强制。仓级 `.gitleaks.toml` 是唯一调参面（YAGNI：一个"关掉安全门"的开关本身就是泄露面）。

## 约束

- 环境要求变更：宿主机需 `gitleaks` 于 PATH（本机已具备：`/home/wpf/go/bin/gitleaks`；文档同步 SETUP/006/CLAUDE.md）。
- 测试不依赖真 gitleaks：集成测试用**假 gitleaks 夹具**（按标记串决定成败），不触网。
- 既有断言反转：`tests/environment.spec.ts:41`「shim no `git`」及两处 shim 目录清单断言（:52/:69）随特性更新——git 进入目录清单。
- 绕过诚实性：绝对路径直呼真 git、`gc api` 直传仍可绕——shim 挡**常规路径**，CI 侧扫描与人审兜底（纵深防御，非 OS 级边界，与 environment.ts 头注释的既有定位一致）。
- `src/core/**` 不动；无 KV/触发/线程面（无 G2 命名约束）。

## 组件

| 位置 | 改动 |
| --- | --- |
| `src/infra/environment.ts` `writeEnvironment` | 新增 `git` shim：剥 shim 目录 → 解析子命令 → `push` 则按上列参数跑 gitleaks（含自解释失败信息）→ `exec git "$@"` |
| `src/infra/environment.ts` `verifyEnvironment` | 新增 `gitleaks version` 探针（经 `runAsWorker`，worker PATH 解析）→ 缺失抛 `SetupError('gitleaksMissing')` |
| `src/setup.ts` | 新错误码 `gitleaksMissing`（place=deployment，文案含安装指引） |
| locale 三处 | `zh.json`/`en.json`/`locales.ts` 的 `setup.gitleaksMissing` 键（locales.spec 强制同步） |
| `skills/dsh-superagent-gitcode/SKILL.md` | 一句：推送会被本地扫描，被拒即修误报入仓级配置，绝不绕过 |
| `docs/006-deployment.md` / `CLAUDE.md` | gitleaks 环境要求、排障行（"worker 推送被拒"）、工作事实 |

## 非目标

- commit-time 拦截（staged-diff 扫描）。
- OS 级安全边界 / 沙箱（与既有定位一致：默认路径护栏）。
- 拦截 `gc api` 直传或其他出网路径（CI 侧与人审覆盖）。
- gitleaks 的安装与版本管理（文档给指引，装不装是操作者的事——setup 探针兜底）。
- per-repo 开关（仓级 `.gitleaks.toml` 是唯一出口）。

## 反目标（做成这样即失败）

- **fail-open**：gitleaks 缺失或扫描器故障时静默放行。
- **假阳性风暴**：无仓级出口导致 worker 永久卡死。
- 开关化：任何"跳过扫描"的系统级配置。
- 对存量历史误报阻塞合法推送。

## 验收

1. **mock**：shim 目录含 `git`；`git push` 在假 gitleaks 报告标记串时被拒（退出 1、信息含自愈指引）、干净时透传真 git；`git status/log/commit` 等子命令零开销透传；`-C` 与全局旗标解析正确；setup 探针缺失 gitleaks 报 `gitleaksMissing`；locale 三处同步。
2. **真实演练**（gated：本分支合并后）：给测试仓提一个"提交含 `openssl rand` 真随机假密钥的文件"的工单 → worker 提交 → **push 被本地拒绝** → worker 读拒绝信息自愈（移除密钥）→ 干净推送成 PR。注意 gitleaks 的**示例豁免陷阱**：探针密钥必须真随机，`fake/test/EXAMPLE` 字样会被规则故意跳过。
