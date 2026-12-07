# Changelog

## v0.1.0 — 2026-12-07

首个公开发布：GitCode 适配版。

基于 DeepSeek 发布的 dsh-superagent 研究原型（MIT 许可证）修改而来，完成 GitCode 平台适配与安全加固。研究性质代码，仅供参考，非 DeepSeek 官方产品。

### 能力

- 关注单个 GitCode 仓库的 issue、PR、评论与流水线（Actions）事件
- 允许名单成员 @ 点名后，自主完成理解需求、修改代码、提交 Pull Request 的全部工作；PR 始终由人审查合并
- 规则化的授权：点名以外的其他事件，仅在与一条已启用的规则匹配时才处理
- 默认分支流水线失败时自动定位失败任务并提交修复 PR（遵守最小改动原则）
- 示例规则：代码评审（行内定位）、问题解答、CI 故障根因分析（结构化报告模板）
- 账号与凭据隔离：智能体使用专用账号，其运行环境不携带操作者的任何凭据
- 每次执行 `git push` 前自动运行 gitleaks 密钥扫描，疑似密钥即阻止推送（不依赖 git 钩子，无法用 `--no-verify` 绕过）
- 网页面板：工单、执行状态、来源健康度一屏可见
- 可选：GitHub 第二仓库账号、飞书消息渠道

### 前置要求

- Node.js 22.19+ 或 24+，pnpm
- GitCode CLI（`gc`）0.17.0 或更高（需含 `auth git-credential`）
- gitleaks v8
- DeepSeek Harness 0.2.1-rc.5（满足 `engines.dsh` 约束），并已配置模型服务

### 安装

见 [SETUP.md](SETUP.md)（智能体引导完成）与 [docs/006-deployment.md](docs/006-deployment.md)（手动部署、配置与排障）。

### 已知限制

研究原型：可能存在缺陷；评估与执行质量依赖所配置的模型；GitCode 平台（v5 API）行为变化可能需要适配更新。
