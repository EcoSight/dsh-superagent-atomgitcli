# dsh-superagent（GitCode 适配版）

> **研究原型，仅供参考，非 DeepSeek 官方产品。** 本项目的代码源自日常开发工作，其中相当一部分由编程智能体完成。请将其视为研究代码而非成熟产品：可能存在缺陷，风格与实践未必一致。在生产环境使用前，请先审查与适配。
>
> 本版本为公开发布做过调整，与《Exploring Super-agent Design: Towards a More Autonomous Agent System》文章所述实现并不完全一致；文章中讨论的部分设计属于未来方向，并未包含在本原型中。

**English summary:** dsh-superagent is a proactive coding agent that watches one code-hosting repository, packaged as a bundle for [DeepSeek Harness](https://www.deepseek.com/en/harness/). Someone allowed asks it for work — it opens a work item, works in its own agent session and directory, and answers in the original conversation, usually with a pull request. A web panel shows what needs a person.

---

## 项目简介

dsh-superagent 是一个部署在自己服务器上的编程智能体，持续关注一个 GitCode 仓库。团队成员在 issue 或 PR 评论中 @ 它并描述需求后，它会自行完成理解需求、修改代码、运行检查、提交 Pull Request 的全部工作，并回到原会话报告结果。**Pull Request 始终由人审查合并**——它把工作做完并准备好，最终决定权在人。

它遵循一条简单的工作原则：**尽量少占用人的注意力，尽量多交付可用的成果。** 因此它只在被明确请求、或符合团队预先定义的规则时才工作；只在有结果可交付、或需要人做决定时才发言。设计思路见 [docs/000-philosophy.md](docs/000-philosophy.md)。

## 它如何决定接不接一项工作

| 请求来源 | 判定方式 |
| --- | --- |
| 允许名单中的成员 @ 它 | 直接接受，开始工作 |
| 仓库里的其他事件（例如默认分支的 CI 失败） | 只有当事件符合一条**已启用的规则**时才处理 |

规则由团队自行定义、随时修改，每条规则描述两件事：什么样的请求可以接、交付时做到什么边界为止。内置的示例规则包括文案修正、界面样式修正、CI 故障修复、代码评审、问题解答等。

## 安全设计

- **独立账号与凭据隔离**：智能体使用自己的专用账号执行所有操作；它的运行环境不携带操作者的任何凭据，git 凭据只经专用通道获取
- **推送前密钥扫描**：智能体每次执行 `git push` 前自动运行 [gitleaks](https://github.com/gitleaks/gitleaks) 扫描，发现疑似密钥即阻止推送并说明原因——该拦截实现在程序层面，不依赖 git 钩子，无法用 `--no-verify` 绕过
- **变更一律走 PR**：智能体不直接向主分支提交，所有改动以 Pull Request 交付，由人审查合并
- 可与仓库 CI 侧的密钥检查叠加，形成多重防护

## 主要能力

- 关注 GitCode 仓库的 issue、PR、评论与流水线（Actions）事件
- 在独立会话与独立目录中执行工单，多个工单并行
- 默认分支流水线失败时自动定位失败任务并提交修复 PR（遵守最小改动原则）
- 代码评审：按仓库规范逐条给出带代码行定位的评审意见
- 问题解答：基于仓库自身的代码与文档回答使用问题
- 网页面板：工单、执行状态、来源健康度一屏可见
- 可选：GitHub 第二仓库账号、飞书消息渠道

## 来源与许可

本项目基于 DeepSeek 发布的 [dsh-superagent](https://www.deepseek.com/en/harness/) 研究原型修改而来（MIT 许可证）。我们保留了原项目的初始提交与许可证声明；主要修改集中在 GitCode 平台适配、账号与凭据安全、CI 自动修复与推送密钥扫描。适配过程中的决策记录见 `rfc/` 目录，核心设计文档见 `docs/000`–`docs/008`。

## Setup

Setup has many steps, so an agent does it with you. Ask your coding agent:

> Read SETUP.md in this repository and set up dsh-superagent with me.

It asks one short question at a time, shows the full plan once, and then installs and configures everything. [SETUP.md](SETUP.md) is what it follows.

## Documentation

- [快速上手 / Quickstart](docs/quickstart.md): 从零安装到第一次使用——面向新用户的完整指导
- Read the numbered documents in order; each builds only on the ones before it.

- [000 Philosophy](docs/000-philosophy.md)
- [001 Domain model](docs/001-domain.md)
- [002 Authorization](docs/002-authorization.md)
- [003 Execution](docs/003-execution.md)
- [004 Prompts](docs/004-prompts.md)
- [005 Panel](docs/005-panel.md)
- [006 Deployment](docs/006-deployment.md): manual setup, configuration, upgrades and troubleshooting
- [007 Architecture](docs/007-architecture.md)
- [008 Cookbook](docs/008-cookbook.md): adding a Source

## Development

`pnpm check` runs the typecheck, the tests and the build.

## License

[MIT](LICENSE) — 上游版权声明保留，本版本的修改同样以 MIT 提供。
