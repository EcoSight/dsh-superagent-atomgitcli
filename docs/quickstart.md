# 用户指导：从零安装到日常使用

面向第一次接触本项目的使用者。跟着做完，你会得到：一台自己机器上运行的服务，它持续关注你的一个 GitCode 仓库——团队成员在评论里 @ 它提出需求，它自主完成修改并提交 Pull Request，等你审查合并。

整个过程约需 30–60 分钟，其中大部分等待在模型配置和账号准备上。**推荐方式**：让一个编程智能体陪你完成安装——把本仓库给它，说“读 SETUP.md，和我一起完成安装”。SETUP.md 会引导它一次只问一个问题、汇总方案、经你确认后执行。本文档是同一过程的人读版本，供你理解每一步在做什么。

## 1. 你需要先准备什么

### 1.1 软件环境

| 软件 | 版本要求 | 用途 |
| --- | --- | --- |
| Node.js | 22.19+ 或 24+ | 运行时 |
| pnpm | 最新 | 包管理与构建 |
| git | 2.32+ | 代码操作 |
| tmux、Python | 3.8+ | 服务托管与安装脚本 |
| [GitCode CLI（`gc`）](https://gitcode.com/atomgit-cli/cli) | 0.17.0+ | 访问 GitCode 的唯一通道（需含 `auth git-credential` 子命令） |
| [gitleaks](https://github.com/gitleaks/gitleaks) | v8 | 推送前密钥扫描 |
| [DeepSeek Harness](https://www.deepseek.com/en/harness/) | 0.2.1-rc.5 | 智能体运行时，需已配置一个可用的模型服务 |

缺哪一项，安装时的检查都会点名告诉你（对应 [docs/006-deployment.md](006-deployment.md) 的排障表）。

### 1.2 两个 GitCode 账号

| 账号 | 作用 |
| --- | --- |
| **你自己的账号** | 提需求、审查合并 PR——也是初始允许名单里唯一的人 |
| **一个专用机器人账号**（新注册即可） | 智能体对外发言、推代码、开 PR 都用它——与人隔离，出问题可整账号停用 |

**仓库权限**：在要监听的仓库里，把机器人账号添加为协作者，权限选 **Developer（可推送）**。注意：要加在**仓库**的成员里，组织成员不等于仓库协作者。

## 2. 安装

以下命令在你的服务器上执行。

### 2.1 获取代码并构建

```sh
git clone https://github.com/EcoSight/dsh-superagent-atomgitcli.git dsh-superagent
cd dsh-superagent
pnpm install && pnpm build
```

### 2.2 创建运行配置（一次性）

```sh
dsh superagent --from-default-profile web --dump-config > /dev/null
dsh plugin --profile superagent add "link:$PWD"
```

然后把 [examples/profile.cordis.patch.yml](../examples/profile.cordis.patch.yml) 复制为 `~/.dsh/profiles/superagent/cordis.patch.yml`，替换文件里的 `<placeholder>` 占位符（主要是状态目录 `stateDir`，用绝对路径）。这个文件定义数据与工单目录放在哪。

### 2.3 为机器人账号准备 CLI 包装

智能体通过一个独立的 CLI 配置目录使用机器人账号，与你自己的登录完全隔离：

```sh
mkdir -p ~/.local/bin
cat > ~/.local/bin/gc-agent <<'EOF'
#!/bin/sh
GC_CONFIG_DIR="$HOME/.config/gc-agent" exec gc "$@"
EOF
chmod +x ~/.local/bin/gc-agent
gc-agent auth login     # 用机器人账号登录；密钥只在你的终端与磁盘之间，不进入任何文档
gc-agent api user       # 验证：应打印机器人账号的登录名
```

### 2.4 启动

```sh
scripts/dsh-superagent start
```

脚本在 tmux 会话里拉起服务并做健康检查，最后打印面板地址。打开面板（侧栏选 **Superagent**）——此时它报告“等待部署检查”，因为还没告诉它监听哪个仓库。

## 3. 配置

安装后的配置在面板上完成（或等价的管理 API，见 [docs/006-deployment.md](006-deployment.md)）。

1. **来源（Sources）**：填仓库（`owner/name`）与机器人 CLI 路径（如 `/home/me/.local/bin/gc-agent`）。保存时系统会用机器人账号做一次真实检查（能否读仓、能否推送），任何问题会点名。
2. **策略（Policy）**：在“每个来源”下把**你自己**的登录名加入允许名单——这是初始唯一能 @ 它的人，之后再加同事。
3. **执行（Execution）**：如果想让每个工单有独立的代码检出目录，按 006 的“prepare 命令”示例填写（复制一段现成命令即可）。

**评估模式**：初始默认是 `observe`（只记录、不接单）——先这样空跑一两轮，确认事件正常到达、无误报，再把模式切到 `auto` 正式启用。这一档开关在“评估”设置里，随时可切回。

## 4. 第一次使用

1. 用**你自己的账号**（不是机器人账号）在仓库任意 issue 或 PR 下评论：
   `@机器人登录名 把 README 里的安装命令改成 pnpm install`
2. 一分钟内：面板出现一张工单；机器人先在原会话回复确认。
3. 之后它独立工作：检出代码、修改、跑检查、提交分支并开 PR（分支以 `agent/` 开头）。
4. **PR 由你审查合并**——这是设计上的硬边界，它永远不会自己合并。
5. 合并后工单自动闭环，机器人在原会话报告完成。

默认分支流水线失败的自动修复、代码评审、问题解答等能力，都遵循同一模式：事件到达 → 规则判定 → 工单 → PR → 人合并。启用哪些，由“规则”设置决定（详见 [docs/002-authorization.md](002-authorization.md)）。

## 5. 日常使用

| 你想做的事 | 怎么做 |
| --- | --- |
| 提需求 | 允许名单成员在 issue/PR 评论里 `@机器人登录名` + 描述 |
| 加人 | 策略设置的允许名单里加登录名 |
| 调整它能接什么活 | 编辑规则（每条规则写清“什么请求可接、边界在哪”）|
| 看状态 | 面板，或 `scripts/dsh-superagent status` |
| 停 / 重启 | `scripts/dsh-superagent stop` / `restart`（stop 后自动恢复暂停，start 恢复） |
| 查日志 | `.artifacts/dsh-superagent-*.log`（自动保留最近 20 份） |
| 升级版本 | `git pull && pnpm install && pnpm build && scripts/dsh-superagent restart` |

## 6. @ 了但没反应？按这个顺序查

1. **发评论的账号**在允许名单里吗？（机器人账号自己发的评论会被有意忽略——这是防止自我触发的保护）
2. 评论发在 **issue 或 PR 的会话**里吗？（编辑已有内容的 @ 不会被发现，要发新评论）
3. **评估模式**是 `auto` 吗？`observe` 只记录不接单；面板的来源页能查到收到了什么。
4. 服务的来源健康度正常吗？（`status` 退出码 2 = 有组件报错，`3` = 等配置）

更多排障见 [docs/006-deployment.md](006-deployment.md) 的排障表。

## 7. 安全边界（值得知道）

- 机器人只用它自己的账号；它的运行环境**不携带你的任何凭据**
- 它每次推送前自动做密钥扫描，发现疑似密钥会拒绝推送并说明原因
- 所有代码变更以 PR 交付、由人合并——它没有合并权限
- 仓库自己的 CI 检查、pre-commit 钩子照常生效

设计与工作方式详见 [docs/000-philosophy.md](000-philosophy.md)。遇到问题可以在仓库提 issue。
