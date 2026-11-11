# GitCode P2 Execution-Layer Swap Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make GitCode the deployment backbone (mandatory account, worker environment, PR binding, prompts and skill), with everything mock-verified now and the single real-git-push end-to-end task gated on atomgit-cli/cli#641.

**Architecture:** The P1 shapes are mirrored: the optional GitCode account built in P1 becomes the mandatory deployment (canonical repository + collaborators push check), and GitHub becomes the optional account. PR binding ports `github-pull.ts` to v5 semantics (`state: open/closed/merged`, `head.repo.full_name` fork check). Workers get a `gc` shim and a `credential.https://gitcode.com.helper` gitconfig entry whose serving subcommand is exactly the cli#641 contract.

**Tech Stack:** TypeScript (ESM), zod v4, vitest, tsdown, pnpm; `gc` CLI (≥ 0.16.0) as the GitCode client.

**Spec:** `rfc/0001-gitcode-adaptation.md` (P2 section, rulings D1–D12); `docs/gitcode-api-mapping.md` is the endpoint authority.

## Global Constraints

- The **T1 dependency line**: every task is buildable and mock-verified without cli#641; only Task 11 (real worker push) requires it. Do not block on, mock around, or skip Task 11 — it stays open until delivery.
- `src/core/**` stays untouched. `src/sources/github*.ts`/`feishu*.ts` remain read-only references; their P1-era mirrored code may be adapted, not deleted (github-watch stays disabled per D1).
- Naming (permanent, G2): kind `'gitcode'`, thread keys `gitcode:issue:<n>`/`gitcode:pull:<n>`, KV prefixes `gitcode-*`, prompt part `skill/gitcode`, environment variables `DSH_SUPERAGENT_GITCODE_{REPOSITORY,ACCOUNT,COMMIT_EMAIL,NUMBER,PR_HEAD}`.
- v5 facts to code against: PR `state` enum is **open/closed/merged** (`merged` is a distinct state); the PR head ref is `refs/merge-requests/<n>/head`; `head.repo.full_name` carries the fork distinction; the push-permission signal is `repos/<r>/collaborators` with `access_level` (30 = Developer may push, 50 = Owner).
- Rulings applied: D6 (no auto-merge — no `--auto` exists), D10 (reviewer crediting section removed, PR description thanks instead), D12 (deployment repository is `infra-test/gctest1`), D3 (no notifications API).
- `DSH_SUPERAGENT_GITCODE_COMMIT_EMAIL` comes from the account's `user.email` field read at resolution; **its value never appears in tests, logs, facts or panel output** — only in the deployment object and the worker environment.
- Pre-commit hooks gate every commit (gitleaks workspace + history); conventional commit messages ending with `Co-Authored-By: Claude Code <noreply@anthropic.com>`; tests never touch the network (mock `Commands.run`); `docs.spec.ts`/`locales.spec.ts`/`bundle-patch.spec.ts` enforce doc and wiring sync; `pnpm check` is every task's final gate.

## Review Focus

1. **A worker must never fall back to the operator's credentials** — the `gc` shim resolves to the deployment's `gc-agent` wrapper and `agentVariables` strips `GC_TOKEN`/`GITCODE_TOKEN`. Test: Task 4 asserts the shim argv and the stripped variables.
2. **The collaborators push check distinguishes no-access, read-only and push** — save refuses below `access_level` 30 with the new `gitcodeRepositoryReadOnly` problem, and accepts at 30. Test: Task 2 probes all three answers.
3. **Two tickets cannot bind the same PR, and a branch PR binds only its own ticket** — `claimPull`'s owner check and branch check. Test: Task 1 mirrors github-pull's refusal cases.
4. **`state: merged` ends a ticket exactly like GitHub's merged flag** — `observePull` reports `merged` without a boolean. Test: Task 1 drives open → merged → closed.
5. **A failed optional GitHub account must not block the GitCode backbone** (the mirror of P1's review finding). Test: Task 3's setup test fails github and asserts setup resolves.
6. **Environment variables are empty for tickets from other Sources** — `NUMBER`/`PR_HEAD` only for gitcode-origin triggers. Test: Task 6.

---

### Task 1: Pull-request binding (`src/sources/gitcode-pull.ts`)

**Files:**
- Modify: `src/sources/gitcode-trigger.ts` (schema: `head`/`base` gain `repo: z.looseObject({ full_name: z.string().nullish() }).nullish()`)
- Create: `src/sources/gitcode-pull.ts`
- Test: `tests/gitcode.spec.ts` (pull-binding describe-block)

**Interfaces:**
- Consumes: `GitcodePullSchema`, `gitcodeChannel`, `gitcodePage`, `threadId`, `SOURCE` from `./gitcode-trigger.ts`; `KV`, `Deployment`, `SourceContext`, `key`/`liveTicket`/`Follow`/`OutboundMessage`/`Ticket`/`ThreadFact` from core.
- Produces:

```ts
export type Pull = z.infer<typeof GitcodePullSchema> & { number: number }
export const readPull = async (ctx: SourceContext, number: number, signal?: AbortSignal): Promise<Pull>   // pulls/<n> via ctx.commands
export const pullsOf = (ticket: Pick<Ticket, 'follows'>, open = false): number[]   // follows' gitcode:pull:<n>, open filters !closed
export const pullOf = (ticket: Pick<Ticket, 'follows'>): number | undefined
export const agentPull = (pr: { user: { login: string }; head?: { repo?: { full_name?: string | null } | null } | null },
  deployment: Pick<Deployment, 'gitcode' | 'repository'>): boolean   // login matches AND head.repo.full_name is the deployment repository (fixture evidence: cross-repo PRs carry the foreign full_name)
export const ticketBranch = (ticket: Pick<Ticket, 'execution'>, ref: string): boolean   // unchanged from github-pull: last path segment === execution.name
export function claimPull(ctx: SourceContext, ticketId: string, pr: Pull): string | undefined  // refusal text or undefined; binds via tickets.bindThread + threads.patch
export async function observePull(ctx: SourceContext, pr: Pull): Promise<boolean>  // true when ended; state 'merged'|'closed' → tickets.threadClosed(ref, outcome, at); rebinds a reopened agent PR on its branch
export function pullEndNotices(ticket: Ticket, request: string, repository: string): OutboundMessage[]  // gitcode channels skipped; page via gitcodePage(repository, 'pull', n)
```

- [ ] **Step 1: Write the failing tests** — mirror `github-pull`'s cases in `tests/sources.spec.ts` through the gitcode lens: the origin-PR claim and the branch-PR claim each bind; a PR by another author or from a foreign head repo refuses with the D12 wording; a second open ticket owning the PR refuses; `observePull` reports `merged` for `state: 'merged'` and `closed` for `state: 'closed'`, ends the ticket through `threadClosed`, and rebinds a reopened PR; `pullEndNotices` names the merge page and skips `gitcode:` channels.
- [ ] **Step 2:** Run `pnpm vitest run tests/gitcode.spec.ts` — FAIL (module missing).
- [ ] **Step 3:** Implement per the Interfaces block; PR detail reads go through `gcApi`-style `ctx.commands.withSignal(signal).run(account.cli, ['api', 'repos/<r>/pulls/<n>', …])` exactly as P1's `fetchPages` does.
- [ ] **Step 4:** Tests green; `pnpm typecheck`.
- [ ] **Step 5:** Commit `feat(gitcode): bind pull requests to tickets`.

### Task 2: The mandatory GitCode deployment

**Files:**
- Modify: `src/deployment.ts`, `src/setup.ts` (codes), `src/app/setup.ts`
- Test: `tests/gitcode.spec.ts` (deployment describe-block)

**Interfaces:**
- Produces:

```ts
export interface GitcodeAccount { cli: string; login: string; repository: string; email: string }  // email from the account's user object; never printed
export interface GithubAccount { cli: string; login: string }   // the optional mirror; noreply construction moves out
export interface Deployment { repository: string /* the GitCode repository */; gitcode: GitcodeAccount; github?: GithubAccount; feishu?: FeishuBot }
export async function resolveGitcodeDeployment(machine: Machine, config: unknown, probe: Probe, path?: string): Promise<Deployment>
  // repository/cli unset → gitcodeRepositoryUnset / gitcodeCliUnset (places 'gitcode', mandatory: throws into setup.problem)
  // probe user → login + email; probe repos/<r> → canonical full_name; probe repos/<r>/collaborators → this account's access_level
  // missing from the list or < 30 → gitcodeRepositoryReadOnly; unreadable → gitcodeRepositoryUnreadable; garbage → gitcodeRepositoryUnreported
export async function resolveGithubAccount(machine: Machine, config: unknown, probe: Probe, path?: string): Promise<GithubAccount | undefined>
  // the exact mirror of P1's resolveGitcodeAccount (optional, failures land in githubProblem)
```

- `src/app/setup.ts`: `resolve()` calls `resolveGitcodeDeployment` first (a SetupError becomes `problem`); `resolveGithubAccount` second (a SetupError becomes the new `githubProblem`, logged, skipped). `checkAccounts` routes `source:github` to the optional resolver. New Setup codes: `gitcodeRepositoryUnset`, `gitcodeCliUnset`, `gitcodeCliMissing`, `gitcodeRepositoryUnreadable`, `gitcodeRepositoryUnreported`, `gitcodeRepositoryReadOnly`, `githubCliFailed`, `githubNoAccount` (places 'github'; the P1 github codes stay for the disabled-card path).
- [ ] **Step 1: failing tests** — unset → throws placed `gitcode`; the happy path returns the canonical repository, login and a masked email; collaborators answers 403 / list-without-login / `access_level` 20 / 30 each produce refusal-refusal-refusal-accept; a failing optional github account leaves the deployment resolved.
- [ ] **Step 2–4:** RED → implement → GREEN (probe stubs as in P1's Task 5).
- [ ] **Step 5:** Commit `feat(gitcode): make the GitCode account the mandatory deployment backbone`.

### Task 3: Account surfacing after the swap

**Files:**
- Modify: `src/app/http.ts` (accounts view), `src/client/deployment.tsx`, `src/client/locales.ts`, `src/app/views/sources.ts` (only if the problem order needs it)
- Test: `tests/panel-deployment.spec.tsx`, `tests/http.spec.ts`

**Interfaces:** `accounts` becomes `{ repository: <gitcode full_name>, agent: <gitcode login>, github: { login } | null, gitcode: { login, repository } | null, feishu: … | null }`; the deployment page rows: Repository (gitcode), Agent account (@gitcode login), GitCode account row stays, GitHub account row added (`deploymentGithub`/`deploymentGithubNone` locale keys).
- [ ] **Step 1: failing tests** — panel shows @<gitcode login> as agent and an optional GitHub row; a failed github account shows its problem there; http accounts shape as above.
- [ ] **Step 2–4:** RED → implement → GREEN; `pnpm test` (panel specs enumerate rows).
- [ ] **Step 5:** Commit `feat(gitcode): surface the swapped accounts on the panel`.

### Task 4: Worker environment for gc

**Files:**
- Modify: `src/infra/environment.ts`
- Test: `tests/environment.spec.ts`

**Interfaces:**
- `WORKER_COMMANDS` gains `'gc'`; `writeEnvironment` writes `shim('gc', run(deployment.gitcode.cli))` and the gitconfig blocks: `[credential "https://gitcode.com"] helper = !<gc-agent> auth git-credential` plus `[url "https://gitcode.com/"] insteadOf` entries for `git@gitcode.com:` and `ssh://git@gitcode.com/` (the GitHub blocks stay while a github account resolves; both vanish when it is optional and unset).
- `agentVariables` strips `GC_TOKEN` and `GITCODE_TOKEN` (the names the CLI itself reads, per atomgit-cli/cli#462's evidence).
- `verifyEnvironment` additionally checks `credential.https://gitcode.com.helper`.
- [ ] **Step 1: failing tests** — mirror the existing GitHub credential assertions for the gitcode host; assert the shim argv points at the deployment's `gc-agent` and the stripped variables; assert the GitHub blocks disappear when `github` is unset.
- [ ] **Step 2–4:** RED → implement → GREEN.
- [ ] **Step 5:** Commit `feat(gitcode): give workers an isolated gc shim and credential wiring`.

### Task 5: Executor PR claiming routes to GitCode

**Files:**
- Modify: `src/app/runtime.ts` (toolHost), `src/app/tools/executor.ts`
- Test: `tests/tools.spec.ts` (or the executor-tools suite that covers `orchestrator_report`)

**Interfaces:**
- `ExecutorToolsHost.github` is replaced by `gitcode: SourceContext`; `orchestrator_report`'s `pr_number` claims through `readPull(host.gitcode, …)`/`claimPull(host.gitcode, ticketId, pull)`, and the field's describe text names the **gitcode agent login** and branch rule.
- `runtime.ts`'s toolHost gains `get gitcode() { return runtime.context({ kind: 'gitcode', health: ['gitcode'] }) }` (the github getter goes).
- [ ] **Step 1: failing tests** — a report with `pr_number` on a gitcode PR binds the ticket and rejects a foreign PR with claimPull's text; the describe mentions the gitcode login.
- [ ] **Step 2–4:** RED → implement → GREEN.
- [ ] **Step 5:** Commit `feat(gitcode): claim pull requests from executor reports`.

### Task 6: Execution environment variables

**Files:**
- Modify: `src/sources/gitcode.ts` (kind.environment)
- Test: `tests/gitcode.spec.ts`

**Interfaces:**
```ts
environment: {
  variables: [
    { key: 'DSH_SUPERAGENT_GITCODE_REPOSITORY', description: … },
    { key: 'DSH_SUPERAGENT_GITCODE_ACCOUNT', description: … },      // gc acts as it; use gc, never another account or credential
    { key: 'DSH_SUPERAGENT_GITCODE_COMMIT_EMAIL', description: … }, // git has no identity here: the prompts name the author, else this account and email
    { key: 'DSH_SUPERAGENT_GITCODE_NUMBER', description: … },       // issue/PR number that started the ticket; empty off-Source
    { key: 'DSH_SUPERAGENT_GITCODE_PR_HEAD', description: … },      // refs/merge-requests/<n>/head of the origin PR; empty when not a PR
  ],
  values: ({ deployment, trigger }) => ({ /* REPOSITORY/ACCOUNT/COMMIT_EMAIL from deployment.gitcode; NUMBER and PR_HEAD only when trigger?.threads[0]?.source === 'gitcode' */ }),
}
```
- [ ] **Step 1: failing tests** — values for a gitcode pull trigger (`PR_HEAD` = `refs/merge-requests/15/head`), an issue trigger, a feishu trigger (all empty except the three deployment values).
- [ ] **Step 2–4:** RED → implement → GREEN.
- [ ] **Step 5:** Commit `feat(gitcode): register the worker execution variables`.

### Task 7: Resources and the bundled skill

**Files:**
- Modify: `src/sources/gitcode-read.ts` (add `readGitcode`), `src/app/resources.ts`, `src/app/skill-files.ts`, `src/app/context.ts`, `src/app/prompts.ts`, `src/app/sessions.ts`
- Create: `skills/dsh-superagent-gitcode/SKILL.md`
- Test: `tests/gitcode-read.spec.ts`, `tests/prompts.spec.ts`, `tests/sessions.spec.ts`

**Interfaces:**
```ts
export async function readGitcode(commands: Commands, resource: string): Promise<unknown>
// gitcode/issues/<n> | gitcode/pulls/<n> | …/comments/<page> | …/thread/<comment-id>; no /reviews (404) and no /checks (P4)
```
- `SKILL.md` frontmatter `name: dsh-superagent-gitcode`; body: the resource URIs, `gc pr checkout` for PR heads, **replies as top-level comments** (cli#644's write-only replies), `gc pr comment resolve` for resolving, and "a person merges" (D6).
- Wiring: `bundledSkills.gitcode`, `sourceSkills` widens to `'feishu' | 'github' | 'gitcode'`, the `skill/gitcode` prompt part joins `skill/github`'s gating (present once the gitcode account resolves), sessions route the bundled name.
- [ ] **Step 1: failing tests** — readGitcode pages and rejects `reviews`/`checks` with the exact error; the prompt part appears with a gitcode account and disappears without one.
- [ ] **Step 2–4:** RED → implement → GREEN; `tests/docs.spec.ts` rows for the new files.
- [ ] **Step 5:** Commit `feat(gitcode): gitcode resource pages and the bundled skill`.

### Task 8: Prompt platformization

**Files:**
- Modify: `prompts/cli.md`, `prompts/team/delivery.md`, `prompts/team/communication.md`
- Test: `tests/prompts.spec.ts`, `tests/prompt-config.spec.ts` (defaults change)

**Interfaces:** `cli.md` teaches gc (`--no-interactive`, the wrapper identity, no `--jq` — parse JSON in the worker, `--paginate` on high-level commands); `delivery.md` loses the auto-merge paragraphs and the reviewer-crediting and filter-branch sections (D6/D10: the PR description thanks reviewers; a person merges; close a superseded PR with gc); `communication.md` resolves through `gc pr comment resolve` and notes replies post as comments until cli#644.
- [ ] **Step 1: failing tests** — the defaults' changed text (auto-merge and Co-authored-by gone, gc wording in).
- [ ] **Step 2–4:** RED → implement → GREEN.
- [ ] **Step 5:** Commit `feat(gitcode): platformize the worker and delivery prompts`.

### Task 9: SETUP and documentation close-out

**Files:**
- Modify: `SETUP.md`, `docs/006-deployment.md`, `docs/007-architecture.md`, `README.md` (the one-repository sentence)
- Test: `tests/docs.spec.ts`

- [ ] **Step 1:** Rewrite SETUP's probe (gc before gh) and questions 2/3/5 for GitCode (`infra-test/gctest1`, the dedicated agent account, the gc-agent wrapper); drop the auto-merge question (D6); 006's Accounts section gains the gc-agent wrapper example and the collaborators push check; 007 tables gain gitcode-pull; README names a GitCode repository.
- [ ] **Step 2:** `pnpm check` green.
- [ ] **Step 3:** Commit `docs(gitcode): the P2 setup and documentation story`.

### Task 10: M2 at mock level

**Files:**
- Test: `tests/gitcode.spec.ts` (final describe-block)

- [ ] **Step 1: failing test** — the full arc on the P1 harness: a mentioning comment creates the ticket; an `orchestrator_report` with `pr_number` binds the PR (Task 5's tools); `observePull` on `state: 'merged'` ends the ticket; `pullEndNotices` leaves one notice.
- [ ] **Step 2–3:** GREEN; `pnpm check`.
- [ ] **Step 4:** Commit `test(gitcode): mock-level M2 acceptance`.

### Task 11: Real end-to-end — ⛔ GATED on atomgit-cli/cli#641

**Preconditions:** cli#641 delivered (the `gc auth git-credential` subcommand answers the git credential protocol); `gc-agent auth login` done by the operator with the dedicated agent account; the model provider configured by the operator; the GitCode Source block saved (`infra-test/gctest1`, `gc-agent`).

- [ ] **Step 1:** `printf 'protocol=https\nhost=gitcode.com\n\n' | gc-agent auth git-credential` answers credentials (the operator runs this; the answer never enters the transcript).
- [ ] **Step 2:** Save `source:gitcode` and the policy block through the management API; health turns `ready` on the running profile.
- [ ] **Step 3:** A real ticket: the operator comments `@<agent login> …` on a gctest1 issue; the ticket opens; the worker clones through the prepare command, commits, pushes through the credential helper, opens the PR with `gc`, reports `pr_number`, and the merge ends the ticket.
- [ ] **Step 4:** Record the run in the RFC's M2 status and sync the tracking issue; commit the doc change.

## Out of scope

P4 CI triggers (next after P2, D11); Phase B's PlatformAdapter; native discussion-thread replies (cli#644); review-state reading (cli#645); ETag/`--include` optimizations (cli#642).
