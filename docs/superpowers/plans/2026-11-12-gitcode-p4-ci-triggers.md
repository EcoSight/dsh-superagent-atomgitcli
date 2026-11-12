# GitCode P4 CI Triggers Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The GitCode Source observes the default branch's pipeline (failure and recovery) and turns a failure into an autonomous fix: trigger → ticket → worker reads the failure and repairs it → PR → a person merges (D6) → the recovery trigger lands on the ticket's thread. Mock-verified throughout; the final task is the real-environment acceptance on the test repo's controlled-failure lever.

**Architecture:** GitHub's `pollBranchCi` semantics ported onto `gc`'s actions family: a per-branch state machine (baseline → failing-set change → revision-numbered `gitcode-ci-*` triggers on the `gitcode:ci:<branch>` thread), not a cursor stream. The failing set is the failed jobs of each workflow's latest run at the branch HEAD. Admission is the stored table's `ci` row (one rollout PUT, same as a GitHub deployment) plus a third default rule; the eval mode stays the master gate.

**Tech Stack:** TypeScript (ESM), zod v4, vitest, tsdown, pnpm; `gc` CLI (≥ 0.17.0) as the GitCode client.

**Spec:** `docs/superpowers/specs/2026-11-12-gitcode-ci-triggers-design.md` (approved 2026-11-12; the admission-gate amendment is part of this spec); parent RFC `rfc/0001-gitcode-adaptation.md` (D3/D6/D11, naming G2).

## Global Constraints

- `src/core/**` stays untouched; `src/sources/github*.ts`/`feishu*.ts` remain read-only references (adapt mirrored code, do not restructure them).
- Naming (permanent, G2): Trigger id prefix `gitcode-ci-`; thread key `gitcode:ci:<branch>`; KV key `gitcode-branch-ci` (registered only in `src/kv.ts`, enforced by `tests/store.spec.ts`).
- gc facts to code against (all live-probed 2026-11-12, gc 0.17.0): run list = `gc actions run list -R <repo> --branch <b> --commit <full-sha> --json`, newest first, items `{workflow_run_id, workflow_id, workflow_name, status, event, head_branch, head_sha, run_number}`; **status enum** `COMPLETED/RUNNING/FAILED/CANCELED/IGNORED/PAUSED/SUSPEND` (treat `RUNNING/PAUSED/SUSPEND` as in-flight); `--commit` is applied client-side by the CLI; MR-event runs carry their **source** branch in `head_branch`, so the branch filter excludes them; job list = `gc actions job list <run-id> -R <repo> --json`, items `{id, name, status, steps: [{name, status}]}`; job logs = `gc actions job log <run-id> <job-id> -R <repo>`; branch HEAD = `gc api repos/<r>/commits/<branch>` → `.sha`; repo default branch = `gc api repos/<r>` → `.default_branch` (verified non-null on live repos); **commit web URL is `https://gitcode.com/<o>/<r>/commits/detail/<sha>`** (not `/commit/<sha>` — design doc corrected).
- Admission truth (builder-check finding): the kind's policy `rows()` cells are panel display only; the gate is the **stored** admission table (`src/admission.ts` `ADMISSION_DEFAULTS.unlistedUnaddressed = 'ignore'`) — a CI trigger is admitted only with `policy.sources.gitcode.admission.ci.unlistedUnaddressed = 'inferred'` and eval mode `auto` (inferred acceptance, `src/policy.ts:55-58`). Out-of-box receiving is the `observeCi` switch (default **on**); the admission cell and the `ci` rule are the rollout PUT (Task 8).
- CI triggers are senderless: `human: false`, `actor.id: ''`, no `addressed`, **no channel** (nothing to reply to); the commit URL in `url` is required (threadContext's messageId falls back to it).
- gc invocations always append `--no-interactive --no-update-check`; tests mock `Commands.run` and never touch the network; pre-commit hooks gate every commit (gitleaks workspace + history); conventional commits ending with `Co-Authored-By: Claude Code <noreply@anthropic.com>`; `docs.spec.ts`/`locales.spec.ts`/`bundle-patch.spec.ts` enforce doc/wiring sync; `pnpm check` is every task's final gate.
- Real acceptance runs on `atomgit-cli/dsh-superagent-test` (private, CI fixture `.ci/signal` = `ok`/`fail`); the branch must be green before the drill (a standing failure only baselines).

## Review Focus

1. **A subscribed CI thread must not fail the round** — gitcode's `pollThread` throws on non-`issue:`/`pull:` ids today; a ticket on `gitcode:ci:main` subscribes that thread the moment it opens. Test: Task 4 polls a subscribed `ci:main` thread and asserts no read, no error, no `pollError`.
2. **Received but never judged — the exact symptom P4 exists to fix** — a CI trigger with the admission cell unset (or eval not `auto`) is `admission_ignored`. Test: Task 5 gates a gitcode CI trigger with and without the stored cell, mirroring `tests/policy.spec.ts:442-449`.
3. **No failure storms** — an unchanged failing set triggers nothing; every set change gets its own revision-numbered id; in-flight runs retain the previous set. Tests: Task 3's baseline/change/revision/RUNNING matrix.
4. **The worker must be able to reach the logs unaided** — the trigger text carries run/job identity, the gc log command and the resource URI; the resource page and SKILL teach the rest. Tests: Task 1's summary contract, Task 4's `gitcode/runs/<id>` resource.
5. **Multi-workflow repos must not flap or miss sibling failures** — the set aggregates each workflow's latest run at HEAD, not the single newest run. Test: Task 3's two-workflow case.
6. **A PR's own CI is deliberately out of scope** (user ruling: main only) — no `ci` triggers carry PR threads. Test: Task 5 asserts a PR-shaped CI trigger stays `not_human`-rejected (mirror of the github policy test).

---

### Task 1: Branch-CI trigger translation (`src/sources/gitcode-trigger.ts`)

**Files:**
- Modify: `src/sources/gitcode-trigger.ts`
- Test: `tests/gitcode.spec.ts` (new `describe('gitcode branch CI translation')`)

**Interfaces:**
- Consumes: `key`, `SOURCE`, `Trigger`, the existing module style (`gitcodePage` for URL helpers).
- Produces:

```ts
export const GitcodeRunSchema = z.looseObject({
  workflow_run_id: z.string(), workflow_id: z.string(), workflow_name: z.string().nullish(),
  status: z.string(), event: z.string().nullish(), head_branch: z.string().nullish(),
  head_sha: z.string().nullish(), run_number: z.number() })
export type GitcodeRun = z.infer<typeof GitcodeRunSchema>
export const GitcodeJobSchema = z.looseObject({ id: z.string(), name: z.string(), status: z.string() })
export type GitcodeJob = z.infer<typeof GitcodeJobSchema>
export type CiFailure = { workflow: string; runNumber: number; runId: string; jobs: { name: string; id: string }[] }
export const gitcodeCommit = (repository: string, sha: string): string  // https://gitcode.com/<repo>/commits/detail/<sha>
export function branchCiTrigger(branch: string, sha: string, revision: number, run: { number: number; id: string },
  summary: string, url: string): Trigger
  // id: key('gitcode-ci', `branch:${branch}`, String(revision)); threads: [{ source: SOURCE, id: `ci:${branch}` }]
  // actor: { source: SOURCE, id: '' }, human: false, no `addressed`, no channel; meta: { ci: true, branch, sha,
  // revision, runNumber: String(run.number), runId: run.id }
export function ciSummary(repository: string, branch: string, sha: string, failing: CiFailure[], previous: string[]): string
```

- [ ] **Step 1: Write the failing tests** — `branchCiTrigger` builds: id `gitcode-ci:branch:main:1`, thread `ci:main` under source `gitcode`, empty actor, `human: false`, no `channel`, `url` = the commit URL, meta as pinned above. `ciSummary` with failures names: first line states the default branch failed at the 7-char sha; one line per failure names workflow, `run #<n>`, and the failed job names; a final pointer line names the resource `gitcode/runs/<runId>` and the command `gc actions job log <runId> <jobId> -R <repository>`. With `failing: []` and non-empty `previous`: the first line states recovery and names the previously failing jobs. `gitcodeCommit` renders the `commits/detail` shape.
- [ ] **Step 2:** Run `pnpm vitest run tests/gitcode.spec.ts -t 'branch CI translation'` — FAIL (exports missing).
- [ ] **Step 3:** Implement per the Interfaces block; the summary wording is the implementer's as long as every pinned element appears.
- [ ] **Step 4:** Tests green; `pnpm typecheck`.
- [ ] **Step 5:** Commit `feat(gitcode): branch-CI trigger translation and summary`.

### Task 2: KV entry and kind wiring (config, field, scope, policy row)

**Files:**
- Modify: `src/kv.ts` (gitcode section), `src/sources/gitcode.ts` (config schema, `fields`, `scope`, `policy.rows`)
- Test: `tests/gitcode.spec.ts` (extend the kind/deployment-fields describes)

**Interfaces:**
- Produces:

```ts
// src/kv.ts, inside the existing gitcode section:
branchCi: record<{ branch?: string; failures?: string[]; revision: number;
  runs?: Record<string, { id: string; jobs: { name: string; id: string }[] }> }>('gitcode-branch-ci')
// src/sources/gitcode.ts:
GitcodeConfigSchema gains observeCi: z.boolean().default(true)  // D3 posture: no notifications API, the agent must watch
// scope(), before the final fallback:
if (meta.ci === true) return { listened: true, observed: config.observeCi, row: 'ci' }
// policy.rows() gains (display only — the gate is the stored table):
{ id: 'ci', label: { zh: '默认分支的 CI', en: 'Default branch CI' },
  note: config.observeCi ? { zh: '接收', en: 'Received' } : { zh: '不接收', en: 'Not received' },
  cells: { listedUnaddressed: false, unlistedAddressed: false, unlistedUnaddressed: !!config.observeCi } }
// fields gains the observeCi switch; label/hint mirror github's wording plus the default-on rationale (D3)
```

- [ ] **Step 1: Write the failing tests** — config default `observeCi: true`; the kind's fields list contains `observeCi`; `scope` routes `{ ci: true }` meta to `row: 'ci'` with `observed` following the switch (both values); `rows()` includes the `ci` row whose note flips with the switch. `tests/store.spec.ts` stays green (the new KV literal lives only in `kv.ts`).
- [ ] **Step 2:** Run `pnpm vitest run tests/gitcode.spec.ts -t 'kind'` and `-t 'fields'` — FAIL.
- [ ] **Step 3:** Implement per the Interfaces block.
- [ ] **Step 4:** Tests green; `pnpm typecheck`.
- [ ] **Step 5:** Commit `feat(gitcode): observeCi switch, ci scope row, branchCi KV state`.

### Task 3: The branch-CI poll

**Files:**
- Modify: `src/sources/gitcode.ts` (`pollBranchCi`, `pollRound` wiring)
- Test: `tests/gitcode.spec.ts` (new `describe('gitcode branch CI')`)

**Interfaces:**
- Consumes: `GitcodeRunSchema`/`GitcodeJobSchema`/`CiFailure`/`branchCiTrigger`/`ciSummary`/`gitcodeCommit` (Task 1), `KV.gitcode.branchCi` (Task 2), `gcApi`, `Round`, `stopped`.
- Produces:

```ts
async function pollBranchCi(ctx: SourceContext, round: Round): Promise<void>
// pollRound, after the streams loop and before pollEach — github.ts:188-191 and :194 mirrored:
//   if (!config.observeCi) { const seen = ctx.state.get(KV.gitcode.branchCi)
//     ctx.state.set(KV.gitcode.branchCi, seen && { revision: seen.revision }) }   // clear baseline, keep revision
//   else try { await pollBranchCi(ctx, round) }
//   catch (error) { if (!stopped(ctx, round)) round.failures.push(`default branch CI: ${String(error)}`) }
```

The algorithm (github's `pollBranchCi`, `github.ts:251-272`, on gc data):
1. `branch` = `GitcodeRepoSchema.parse(...gcApi('repos/<repository>')).default_branch` — absent → throw (independent round failure).
2. `head` = `z.looseObject({ sha: z.string() }).parse(...gcApi('repos/<repository>/commits/<branch>')).sha`.
3. runs = `run(account.cli, ['actions','run','list','-R',repository,'--branch',branch,'--commit',head,'--json','--no-interactive','--no-update-check'])` → `z.array(GitcodeRunSchema).parse`; group by `workflow_id`, take the **first** (newest) per workflow.
4. Per workflow: `inFlight = ['RUNNING','PAUSED','SUSPEND'].includes(status)`; jobs come from the cached `previous.runs[wf]` when the run id is unchanged, else `status === 'FAILED'` fetches `run(account.cli, ['actions','job','list',runId,'-R',repository,'--json',...FLAGS])` → `z.array(GitcodeJobSchema)` keeping `{name, id}` of FAILED jobs, else `[]`.
5. `failures` = union of all workflows' failed job **names**; `anyInFlight` = any workflow's latest run in flight; `known` = `previous?.branch === branch ? previous.failures : undefined` (first look or a renamed branch baselines).
6. `now = failures.length || !anyInFlight ? failures : known ?? []` (github's retention: never declare recovery while checks still run).
7. On `known && JSON.stringify(now) !== JSON.stringify(known)`: `revision += 1`; `run` = the first failure's run, else the newest run seen; `await ctx.receive(branchCiTrigger(branch, head, revision, run, ciSummary(repository, branch, head, <CiFailure[] from the fresh job data>, known!), gitcodeCommit(repository, head)))`; `ctx.threads.describe(`${SOURCE}:ci:${branch}`, { label: `CI on ${branch}`, facts: { ci: { value: now.length ? `${now.length} failing` : 'green' } } })`.
8. `ctx.state.set(KV.gitcode.branchCi, { branch, failures: now, revision, runs: <the per-workflow map built in step 4> })`.

- [ ] **Step 1: Write the failing tests** (mock `Commands.run` answers routed on `args[0] === 'actions'` vs `'api'`; port `tests/sources.spec.ts:1308-1403` through the gitcode lens): first observation baselines (no `receive`); ∅→failed-jobs triggers once with the Task-1 trigger shape; changed job set triggers again; failed→∅ triggers recovery; fail→pass→fail across three rounds yields three distinct ids (revisions 1–3); an in-flight latest run retains the previous set (no trigger, state unchanged); renaming the default branch re-baselines; switching `observeCi` off clears `failures`/`runs` but keeps `revision`, and the next change after re-enabling continues the revision; two rounds with the same failed run call job list **once** (spy call count); two workflows at HEAD where one fails aggregates the union; `repos/<r>` without `default_branch` records `default branch CI:` in `round.failures` without failing the other streams.
- [ ] **Step 2:** Run `pnpm vitest run tests/gitcode.spec.ts -t 'branch CI'` — FAIL.
- [ ] **Step 3:** Implement per the Interfaces block and algorithm.
- [ ] **Step 4:** Tests green; `pnpm typecheck`.
- [ ] **Step 5:** Commit `feat(gitcode): poll the default branch's pipeline for failure and recovery`.

### Task 4: Threads, conversation context, and the run resource

**Files:**
- Modify: `src/sources/gitcode.ts` (`pollThread` early return), `src/sources/gitcode-read.ts` (`gitcodeThreadContext`, `readGitcode`)
- Test: `tests/gitcode.spec.ts` (extend the subscribed-threads and resources describes)

**Interfaces:**
- Consumes: `branchCiTrigger`'s meta shape (Task 1).
- Produces:

```ts
// pollThread, immediately after `const id = thread.ref.id`:
if (id.startsWith('ci:')) return   // the default branch's CI Thread has no issue or pull to read; its CI arrives as Triggers
// gitcodeThreadContext.read, first branch (mirror github-read.ts:158-162):
if (typeof trigger.meta.branch === 'string') {
  const message = { id: trigger.url ?? trigger.id, from: 'CI', at: trigger.at, text: trigger.text, bot: true as const }
  return { messages: [message], body: { status: 'branch_ci', messages: [message] }, status: 'branch_ci' } }
// readGitcode: the /checks throw becomes a redirect; a new run resource answers the job list:
//   /^gitcode\/runs\/([A-Za-z0-9-]+)\/?$/ → run(account.cli, ['actions','job','list',id,'-R',repository,'--json',...FLAGS])
//   → { jobs: [{ name, status, id, steps: [{ name, status }] }] }
```

- [ ] **Step 1: Write the failing tests** — a subscribed `ci:main` thread polls with no gc call and no error (mirror `tests/sources.spec.ts:717-727`); `gitcodeThreadContext` with a branch-meta trigger returns `status: 'branch_ci'` and the trigger text as its only message, `id` = the trigger url; `readGitcode('gitcode/runs/<id>')` parses the job-list answer including steps; `gitcode/runs/<id>/checks` and `.../checks` now throw the redirect to `gitcode/runs/<run-id>`.
- [ ] **Step 2:** Run the targeted describes — FAIL.
- [ ] **Step 3:** Implement per the Interfaces block.
- [ ] **Step 4:** Tests green; `pnpm typecheck`.
- [ ] **Step 5:** Commit `feat(gitcode): CI thread skip, branch-CI context, and the run resource page`.

### Task 5: The default `ci` rule and admission policy

**Files:**
- Modify: `src/policy.ts` (`DEFAULT_RULES`)
- Test: `tests/policy.spec.ts` (extend the admission describes with the gitcode mirror)

**Interfaces:**
- Produces: `DEFAULT_RULES` gains `{ id: 'ci', name: 'CI recovery', enabled: true, instruction: 'Default-branch pipeline failures a Source observes: fix the named failing jobs and restore the pipeline. Keep the change minimal and true to the failure\'s named cause; no refactoring beyond it. A recovered pipeline needs no work.' }` — defaults apply to new deployments and resets only; the running deployment adds the rule by the Task 8 PUT.

- [ ] **Step 1: Write the failing tests** — `SettingsSchema.parse({}).policy.rules` contains the three rules with the `ci` id and instruction; a gitcode CI trigger (empty actor, `human: false`, meta `{ ci: true }`, scope row `ci`) with stored `admission.ci.unlistedUnaddressed = 'inferred'` and eval `auto` gates admissible-inferred with `basis.via === 'admission'`; without the stored cell → `admission_ignored`; a PR-shaped CI trigger (meta with `number`/`isPr`) stays `not_human` (the mirror of `tests/policy.spec.ts:442-449`).
- [ ] **Step 2:** Run `pnpm vitest run tests/policy.spec.ts -t 'CI'` — FAIL.
- [ ] **Step 3:** Implement the rule; the tests need no production change beyond it.
- [ ] **Step 4:** Tests green; `pnpm typecheck`.
- [ ] **Step 5:** Commit `feat(policy): default CI-recovery rule; gitcode ci admission pinned`.

### Task 6: Skill guidance and documentation

**Files:**
- Modify: `skills/dsh-superagent-gitcode/SKILL.md`, `docs/006-deployment.md`, `docs/007-architecture.md` (module/test table if the docs.spec diff requires), `CLAUDE.md` (the probed gc facts)
- Test: `pnpm vitest run tests/docs.spec.ts` (sync enforcement)

- [ ] **Step 1:** SKILL.md gains a CI section in the file's prose style: default-branch pipeline failures arrive as tickets (never acknowledge them — the existing "Do not acknowledge bots or CI" line already covers acks); read `gitcode/runs/<run-id>` for the failed jobs and steps; full logs with `gc actions job log <run-id> <job-id> -R $DSH_SUPERAGENT_GITCODE_REPOSITORY`; fix the named cause minimally and push the ticket's branch as usual.
- [ ] **Step 2:** 006 gains: the `observeCi` switch in the settings section with the admission-cell note ("接收默认分支的 CI" also needs the policy admission table's `ci` row set to inferred — one panel cell or one PUT, same as the `ci` rule); troubleshooting rows for "a pipeline failure arrived but no ticket" (check the admission cell, the `ci` rule, and eval mode) and for "CI is green but the ticket stays open" (the ticket ends with its PR merge, D6).
- [ ] **Step 3:** CLAUDE.md's GitCode facts list gains the Task-1/3 probed facts (actions family, status enum, `commits/<ref>`, the `commits/detail/<sha>` URL).
- [ ] **Step 4:** `pnpm vitest run tests/docs.spec.ts tests/locales.spec.ts` green; `pnpm typecheck`.
- [ ] **Step 5:** Commit `docs(gitcode): CI observation in skill, deployment guide, and working facts`.

### Task 7: M3 at mock level

**Files:**
- Create: `tests/gitcode-m3.spec.ts`
- Modify (only if needed): `tests/fixtures/host.ts` (seed the admission cell alongside the existing `saveSettings` policy seeding, `tests/fixtures/host.ts:262-263`)

**Interfaces:**
- Consumes: `branchCiTrigger` (Task 1), the runtime harness (`startRuntime`, `acceptedTicket`) from `tests/fixtures/host.ts` as `tests/gitcode-m2.spec.ts` uses them.

- [ ] **Step 1: Write the failing test** — one arc: seed settings with the `ci` rule and `policy.sources.gitcode.admission.ci.unlistedUnaddressed = 'inferred'` (eval is already `auto` in the fixture); `branchCiTrigger('main', <sha>, 1, …)` through `h.acceptedTicket` yields a ticket with an **inferred** mandate whose thread `gitcode:ci:main` is subscribed; a second trigger (revision 2, the recovery text) on the same thread while the ticket is open routes as a **followup** (no second ticket — the panel's thread route asserts one ticket id); the subscribed `ci:main` thread survives a poll round without health damage.
- [ ] **Step 2:** Run `pnpm vitest run tests/gitcode-m3.spec.ts` — FAIL.
- [ ] **Step 3:** Implement (test-first; production code came from Tasks 1–5 — only the fixture seeding may change).
- [ ] **Step 4:** Tests green; `pnpm check` (typecheck + full suite + build).
- [ ] **Step 5:** Commit `test(gitcode): mock-level M3 — CI failure to ticket to recovery followup`.

### Task 8: Rollout and real end-to-end acceptance

**Files:**
- Modify: `rfc/0001-gitcode-adaptation.md` (M3 status record)
- Operator steps: the user merges the fix PR (D6) — everything else is automated.

- [ ] **Step 1: Rollout PUT** (management API, `x-orchestrator-request: 1`): read `GET settings`, then `PUT settings/policy` preserving the stored `copy`/`visual` rules and adding the `ci` rule, and setting `sources.gitcode.admission.ci.unlistedUnaddressed` to `inferred` (one save, one revision). Verify `GET settings` shows all three rules and the cell; the panel's GitCode policy row shows the `ci` row as received.
- [ ] **Step 2: Precondition** — `gc actions run list -R atomgit-cli/dsh-superagent-test --branch main --json` shows the newest run `COMPLETED` (reset `.ci/signal` to `ok` and push if not).
- [ ] **Step 3: The failure drill** — push `.ci/signal = fail` to main (as aflyingto). Expected within two poll rounds: a run reaches `FAILED`; the poller baselines first if this is the first observation, then the **next** failing set change triggers — if the first observation already saw the standing failure, reset to `ok` (green), let one round observe it, then push `fail` again. Expected: a ticket appears with no human comment; its mandate is inferred via the `ci` rule; the thread is `gitcode:ci:main`.
- [ ] **Step 4: The fix arc** — the worker reads the failure (trigger text + `gitcode/runs/<id>` + job log per the skill), repairs `.ci/signal` (or the named cause), pushes `agent/<name>` and opens a PR; `orchestrator_report pr_number` binds it; the MR pipeline runs on the branch.
- [ ] **Step 5: The recovery arc** — the user merges the PR; main's merge run reaches `COMPLETED`; within two rounds the poller emits the recovery trigger, which lands as a followup on the open ticket's thread; the ticket ends `merged` with its PR (the P2 path, unchanged).
- [ ] **Step 6:** Record the M3 status in the RFC (mirror the M2 section), `pnpm check` green, commit `docs(rfc): record the M3 real-environment CI-trigger acceptance`, push.

## Out of scope

- MR/PR-level CI observation (a PR's own failing pipeline) — later phase; the user ruled main-only for P4.
- Conditional requests / quota saving on the runs poll (`--include` exists since cli#642).
- Auto-merge in any form (D6 permanent).
- The SETUP.md and 006 migration findings already filed as issues #10/#11 — those land separately.
