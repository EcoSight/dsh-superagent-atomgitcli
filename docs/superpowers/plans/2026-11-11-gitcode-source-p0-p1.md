# GitCode Source P0/P1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement the GitCode platform's P0 (capability-verification spike) and P1 (GitCode Source) phases of RFC-0001: a working `gitcode` Source kind that turns GitCode issue/PR comments into Tickets, mirroring the GitHub Source without touching `src/core/`.

**Architecture:** A new Source plugin (`src/sources/gitcode*.ts`) registered with the existing `SourceRegistry`, polling GitCode v5 REST endpoints through the user's `gc` CLI via `Commands.run` (not the GitHub-specific `Commands.api`). The agent's GitCode account is resolved as an **optional** deployment account (the Feishu pattern), so the GitCode Source runs beside the GitHub Source until P2 swaps the backbone. All facts below were verified by read-only probes on 2026-11-11 (gc 0.16.0, `infra-test/gctest1`) and are recorded in `rfc/0001-gitcode-adaptation.md`.

**Tech Stack:** TypeScript (ESM, `.ts` import extensions), zod v4 (`z.looseObject`), vitest, tsdown, pnpm; `gc` CLI (≥ 0.16.0) as the GitCode API client.

**Spec:** `rfc/0001-gitcode-adaptation.md` — the plan argues from it; executors read both.

## Global Constraints

- Naming is permanent once shipped (RFC G2): Source kind string `'gitcode'`; Thread keys `gitcode:issue:<n>` / `gitcode:pull:<n>`; Trigger id prefixes `gitcode-issue` / `gitcode-pull` / `gitcode-comment`; KV keys `gitcode-*`; prompt part key `skill/gitcode` (P3 consumes; not built in this plan).
- `src/core/**` must remain untouched (RFC §3.4). `src/sources/github*.ts` and `src/sources/feishu*.ts` are read-only references.
- `observeComments` defaults to `true` in the GitCode config schema (RFC D3: no notifications API exists, so the comment stream is the mention channel). `observeIssues`/`observePulls` default `false`.
- v5 timestamps: `since` requires a timezone-aware ISO value — `Z` form verified working; always `encodeURIComponent` it. A bare `2026-01-01T00:00:00` silently returns an **empty** list (verified) — this is a correctness trap, covered in Review Focus.
- Issue `number` is a **string** in v5; PR `number` is a **number**; numbering spaces are independent per repo and may collide (issue #11 and PR #11 can coexist). Web URLs: `/issues/<n>` and `/merge_requests/<n>`; API paths: `repos/<owner>/<repo>/issues/...` and `repos/<owner>/<repo>/pulls/...`.
- CLI invocations append `--no-interactive --no-update-check` (gc global flags) and `--json` where output is parsed.
- Comments have no bot marker (`user.type` is `""` for robots too): translation sets `human: !sameName(login, agent)` for everyone; bots are excluded by the operator's `policy.bots` list, never by payload inspection.
- Schemas use `z.looseObject` and malformed items are skipped via `validItems` with a tally (existing pattern); one bad item never fails a polling round.
- `pnpm check` (typecheck + vitest + build) must stay green; `tests/docs.spec.ts` forces `docs/007-architecture.md` module/test tables to match files; `tests/locales.spec.ts` forces locale key parity.
- The repo's pre-commit hooks (gitleaks workspace + history, detect-private-key) gate every commit; commit style follows the repo's conventional messages, ending with `Co-Authored-By: Claude Code <noreply@anthropic.com>`.
- Node 22.19+/24, pnpm; tests must not touch the network — all CLI calls are mocked by spying on `Commands.run` (see `tests/sources.spec.ts`).

## Review Focus

1. **Bare `since` returns an empty list silently** — polling must always send a timezone-aware, URL-encoded `since`. Test: Task 6 asserts the exact query string `readStream` builds contains `since=2026...Z` (encoded, `Z` present).
2. **Issue #11 and PR #11 coexist** — thread keys and channel addresses must carry the type. Tests: Task 4 translation tests assert distinct thread keys; Task 8 send test routes `issue` vs `pull` to different commands.
3. **The agent's own comments must not re-enter** — suppression is case-insensitive (`sameName`), because GitCode logins resolve case-insensitively but raw case varies. Test: Task 6 round test feeds an own comment with a different-case login and asserts no Trigger is received.
4. **Retry after a successful send must not double-post** — the marker check happens *before* posting. Test: Task 8 second `sendGitcode` call with the marker already present returns `'sent'` and makes **no** post command call.
5. **A 404 during send means the thread is gone; a 404 during polling means retry** — different call sites, different semantics. Tests: Task 8 asserts 404 → `'gone'`; Task 7 asserts a 404 thread read records `pollError` and does not throw the round.
6. **Malformed comment items are skipped, not fatal** — Test: Task 6 round test includes one broken item and asserts `{read: N, unreadable: 1}`-style tally and a healthy round.

---

## P0 — Capability verification

### Task 1: Endpoint fixtures and API mapping table

**Files:**
- Create: `scripts/gitcode-fixtures.sh`
- Create: `tests/fixtures/gitcode/*.json` (one file per probe)
- Create: `docs/gitcode-api-mapping.md`
- Test: none (verification is by inspection + JSON parse); fixtures become Task 2's test data

**Interfaces:**
- Produces: fixture files consumed by `tests/gitcode-schemas.spec.ts` (Task 2); the mapping doc is the authority every later task cites for field names and endpoint behavior.

- [ ] **Step 1: Write `scripts/gitcode-fixtures.sh`**

A bash script that runs each probe through `gc api` (authenticated, read-only GETs only) and saves stdout to `tests/fixtures/gitcode/<name>.json`. Probe set, each with a `set -e`-guarded `gc api '<path>' > tests/fixtures/gitcode/<name>.json 2> <name>.err`:

| file | path | purpose |
| --- | --- | --- |
| `issues-desc.json` | `repos/infra-test/gctest1/issues?state=all&sort=updated&direction=desc&per_page=5` | list shape, ordering |
| `issues-asc-since.json` | `repos/infra-test/gctest1/issues?state=all&sort=updated&direction=asc&per_page=5&since=2026-06-01T00:00:00Z` | server-side since filter |
| `issues-since-bare.json` | `repos/infra-test/gctest1/issues?state=all&per_page=5&since=2026-01-01T00:00:00` | the silent-empty trap, kept as evidence |
| `issue-detail.json` | `repos/infra-test/gctest1/issues/63` | issue object shape |
| `issues-comments.json` | `repos/infra-test/gctest1/issues/comments?per_page=5` | repo-wide conversation-comment stream |
| `issue-comments.json` | `repos/infra-test/gctest1/issues/<pick-a-number-with-comments>/comments?per_page=5` | per-issue comments (pick the number from `issues-comments.json` items) |
| `pulls-desc.json` | `repos/infra-test/gctest1/pulls?state=all&sort=updated&direction=desc&per_page=5` | PR list shape + sort support |
| `pull-detail.json` | `repos/infra-test/gctest1/pulls/11` | PR object shape |
| `pull-comments.json` | `repos/infra-test/gctest1/pulls/11/comments?per_page=5` | PR comments incl. `discussion_id`/`diff_file` |
| `pull-reviews.json` | `repos/infra-test/gctest1/pulls/11/reviews` | probe: does a reviews endpoint exist (200 or error — record either) |
| `user.json` | `user` | account object shape |
| `repo-detail.json` | `repos/infra-test/gctest1` | repo object shape (no `permissions` — evidence) |
| `error-404.json` (+ `.err`) | `repos/infra-test/gctest1/issues/999999` | 404 error output form (use `|| true` so the script continues) |
| `collaborators.json` | `repos/infra-test/gctest1/collaborators?per_page=5` | probe: push-permission alternative signal (record 200/4xx shape) |

- [ ] **Step 2: Run the script and verify fixtures**

Run: `bash scripts/gitcode-fixtures.sh`
Expected: all files exist; `error-404.json` may be empty with its error in `error-404.err`; every non-error fixture parses: `node -e "JSON.parse(require('fs').readFileSync('tests/fixtures/gitcode/issues-desc.json','utf8'))"` (spot-check each).

- [ ] **Step 3: Write `docs/gitcode-api-mapping.md`**

One section per fixture: endpoint, verified behavior (ordering, `since` semantics incl. the bare-timestamp trap, pagination via `page`/`per_page`, field names relevant to translation — `number` types, `discussion_id`, `diff_file`/`diff_position`, `resolved`, `head`/`base`, `merged_at`), plus conclusions for: reviews-endpoint existence, push-permission alternative signal (from `collaborators.json`), and the `error-404` output shape (how `commandError` will see the code — confirm it contains `HTTP 404`).

- [ ] **Step 4: Commit**

```bash
git add scripts/gitcode-fixtures.sh tests/fixtures/gitcode/ docs/gitcode-api-mapping.md
git commit -m "docs(gitcode): capture v5 endpoint fixtures and API mapping table

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

### Task 2: zod schema module validated against fixtures

**Files:**
- Create: `src/sources/gitcode-trigger.ts` (schemas + URL/thread helpers only in this task; trigger builders come in Task 4)
- Test: `tests/gitcode-schemas.spec.ts`

**Interfaces:**
- Produces (used by Tasks 4–9):

```ts
export const SOURCE = 'gitcode'
export const GitcodeUserSchema = z.looseObject({ login: z.string(), id: z.union([z.string(), z.number()]).nullish(), name: z.string().nullish() })
export type GitcodeUser = z.infer<typeof GitcodeUserSchema>
export const GitcodeCommentSchema = z.looseObject({ id: z.number(), body: z.string().nullish(), user: GitcodeUserSchema,
  created_at: z.string().nullish(), updated_at: z.string().nullish(), discussion_id: z.string().nullish(),
  diff_file: z.string().nullish(), diff_position: z.number().nullish(), resolved: z.boolean().nullish() })
export type GitcodeComment = z.infer<typeof GitcodeCommentSchema>
export const GitcodeIssueSchema = z.looseObject({ id: z.number(), number: z.string(), title: z.string(), state: z.string(),
  body: z.string().nullish(), user: GitcodeUserSchema, created_at: z.string().nullish(), updated_at: z.string().nullish(),
  html_url: z.string() })
export type GitcodeIssue = z.infer<typeof GitcodeIssueSchema>
export const GitcodePullSchema = z.looseObject({ id: z.number(), number: z.number(), iid: z.number().nullish(),
  title: z.string(), state: z.string(), body: z.string().nullish(), user: GitcodeUserSchema,
  created_at: z.string().nullish(), updated_at: z.string().nullish(), closed_at: z.string().nullish(),
  merged_at: z.string().nullish(), draft: z.boolean().nullish(), html_url: z.string(),
  head: z.looseObject({ ref: z.string().nullish(), sha: z.string().nullish() }).nullish(),
  base: z.looseObject({ ref: z.string().nullish() }).nullish() })
export type GitcodePull = z.infer<typeof GitcodePullSchema>
/** Thread ids: `issue:<number>` / `pull:<number>`; full Thread keys are `gitcode:issue:<n>` / `gitcode:pull:<n>`. */
export const threadId = (kind: 'issue' | 'pull', number: string | number): string => `${kind}:${number}`
```

Note: this lands schema code as product code slightly earlier than RFC P0 wording allows ("不写产品代码") — it is pure data validation with no wiring; recording that as a plan decision, not an oversight.

- [ ] **Step 1: Write the failing tests**

`tests/gitcode-schemas.spec.ts` — for every array fixture (`issues-desc`, `issues-asc-since`, `issues-comments`, `issue-comments`, `pull-comments`, `pulls-desc`), parse each item with the corresponding schema and expect success; for object fixtures (`issue-detail`, `pull-detail`, `user`, `repo-detail`) parse the whole object. Include one negative case: an item missing `login` fails `GitcodeUserSchema`. Load files with `readFileSync(join(__dirname, 'fixtures/gitcode', ...))` following existing fixture-reading style in `tests/` (grep for `readFileSync`).

```ts
it('parses every captured issue list item', () => {
  const items = JSON.parse(read(fixture('issues-desc.json'))) as unknown[]
  for (const item of items) expect(() => GitcodeIssueSchema.parse(item)).not.toThrow()
})
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm vitest run tests/gitcode-schemas.spec.ts`
Expected: FAIL — `src/sources/gitcode-trigger.ts` does not exist.

- [ ] **Step 3: Implement the module**

Create `src/sources/gitcode-trigger.ts` with exactly the Interfaces block above (imports: `z` from `zod` only). If a fixture reveals a field with an unexpected type (e.g. `number` numeric where string expected), adjust the schema to the observed truth and note it in `docs/gitcode-api-mapping.md` — fixtures win over assumptions.

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm vitest run tests/gitcode-schemas.spec.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/sources/gitcode-trigger.ts tests/gitcode-schemas.spec.ts docs/gitcode-api-mapping.md
git commit -m "feat(gitcode): v5 payload schemas validated against captured fixtures

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

### Task 3: P0 conclusions recorded

**Files:**
- Modify: `rfc/0001-gitcode-adaptation.md` (P0 evidence block — append new conclusions)
- Modify: `docs/gitcode-api-mapping.md` (if Task 2 forced corrections)

**Interfaces:** none (documentation only).

- [ ] **Step 1: Append P0 conclusions to the RFC**

Under the P0 evidence bullet, add: reviews-endpoint existence, push-permission alternative signal (what `collaborators.json` showed and the chosen approach), any schema corrections from Task 2, and the bare-`since` trap. Re-sync the issue: `gh issue edit 1 -R atomgit-cli/dsh-superagent-prototype --body-file rfc/0001-gitcode-adaptation.md`.

- [ ] **Step 2: Verify and commit**

Run: `gitleaks detect --source . --no-git --no-banner --redact=100 --config .gitleaks.toml` → `no leaks found`; `gh issue view 1 -R atomgit-cli/dsh-superagent-prototype --json body` succeeds.
Commit: `git add rfc/ docs/ && git commit -m "docs(gitcode): record P0 spike conclusions in RFC

Co-Authored-By: Claude Code <noreply@anthropic.com>"`

---

## P1 — GitCode Source

### Task 4: Trigger translation

**Files:**
- Modify: `src/sources/gitcode-trigger.ts` (add URL parsing and trigger builders)
- Test: `tests/gitcode.spec.ts` (create; translation describe-block)

**Interfaces:**
- Consumes: `Trigger`, `ChannelRef`, `key` from `../core/index.ts`; `escapeRegExp`, `sameName` from `../infra/text.ts`; schemas from Task 2.
- Produces:

```ts
export const gitcodePage = (repository: string, kind: 'issue' | 'pull', number: string | number): string
  // https://gitcode.com/<owner>/<repo>/issues/<n> | https://gitcode.com/<owner>/<repo>/merge_requests/<n>
export function gitcodeAddress(url: string, repository: string):
  { kind: 'issue' | 'pull'; number: string; discussionId?: string } | undefined
  // accepts web URLs (/issues/<n>, /merge_requests/<n>) and v5 API URLs (/api/v5/repos/<o>/<r>/(issues|pulls)/<n>);
  // returns undefined for other repositories or shapes
export const gitcodeChannel = (kind: 'issue' | 'pull', number: string | number, discussionId?: string): ChannelRef
  // { source: 'gitcode', thread: `gitcode:${threadId}`, address: { kind, number: String(number), ...discussionId } }
export const mentions = (text: string, login: string): boolean  // same regex approach as github-trigger.ts
export function issueTrigger(issue: GitcodeIssue, agent: string): Trigger
  // id: key('gitcode-issue', issue.number); threads: [{ source, id: threadId('issue', issue.number) }]
  // actor: { source, id: issue.user.login }; human: !sameName(login, agent); at: issue.created_at
  // text: `${title}\n\n${body ?? ''}`; addressed 'mention' iff mentions(body, agent)
  // channel: gitcodeChannel('issue', number); url: html_url; meta: { kind: 'issue', number, title }
export function pullTrigger(pull: GitcodePull, agent: string): Trigger
  // same shape via threadId('pull', pull.number); meta: { kind: 'pull', number, prAuthor: user.login, title }
export function commentTrigger(comment: GitcodeComment, ref: { kind: 'issue' | 'pull'; number: string | number; discussionId?: string }, agent: string): Trigger
  // id: key('gitcode-comment', String(comment.id), comment.updated_at ?? '')  — an edit yields a new event
  // text: [diff_file/diff_position place header, body] like github's reviewPlace; addressed iff mentions(body, agent)
  // meta: { kind: ref.kind, number, commentId: comment.id, discussionId?, path?, line? }
```

- [ ] **Step 1: Write the failing tests**

Translation cases (fixture literals inline, not from files): issue opened by `alice` mentioning `agent-bot` → `addressed: 'mention'`, id `gitcode-issue:15`-prefixed key, thread `gitcode:issue:15`; the same repo's PR #15 → thread `gitcode:pull:15` (collision-proof, Review Focus 2); comment with `updated_at` set → id includes it, second call with a later `updated_at` yields a different id; `gitcodeAddress` round-trips both web and API URL forms and rejects a foreign repo; comment on a `diff_file` renders the `path:line` header; `mentions` matches `@Agent-Bot` case-insensitively but not `@agent-bot-2`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm vitest run tests/gitcode.spec.ts`
Expected: FAIL — builders not exported.

- [ ] **Step 3: Implement the builders in `src/sources/gitcode-trigger.ts`**

Follow `src/sources/github-trigger.ts` structure (`author`, `commentText`, `issueTrigger` shape); the `human` rule is the Global Constraint (no `type` inspection).

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm vitest run tests/gitcode.spec.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/sources/gitcode-trigger.ts tests/gitcode.spec.ts
git commit -m "feat(gitcode): translate v5 issues, pulls and comments into Triggers

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

### Task 5: Optional GitCode account in the deployment

**Files:**
- Modify: `src/deployment.ts` (schema, `Deployment.gitcode?`, `SETUP_FIELDS`, `resolveGitcodeAccount`)
- Modify: `src/app/setup.ts` (resolve alongside Feishu; `gitcodeProblem` mirrors `feishuProblem`)
- Modify: `tests/fixtures/deployment.ts` (`gitcode` optional override)
- Test: `tests/gitcode.spec.ts` (account resolution describe-block)

**Interfaces:**
- Note: this task extends the RFC's P1 file list (which placed `deployment.ts` changes in P2). It is a deliberate, minimal subset of P2's work in the Feishu "optional account" shape, pulled forward because own-message suppression (Task 6) and the channel's account semantics (Task 8) need the resolved login, and a module-state workaround would be thrown away in P2. Nothing here is wasted when P2 makes the account mandatory.
- Produces:

```ts
export const GitcodeAccountSchema = z.object({
  repository: z.string().trim().regex(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?$/).default(''),
  cli: z.string().trim().default(''),
})
export interface GitcodeAccount { cli: string; login: string; repository: string }  // repository is the canonical full_name
export interface Deployment { /* existing */ gitcode?: GitcodeAccount }
export async function resolveGitcodeAccount(machine: Machine, config: unknown, probe: Probe, path?: string): Promise<GitcodeAccount | undefined>
  // undefined when cli or repository unset (source off / unconfigured — not an error)
  // probe([cli, 'api', 'user']) → GitcodeUserSchema-parsed login (reuse the local parsed() helper)
  // probe([cli, 'api', `repos/${repository}`]) → canonical full_name (case-normalized, OQ11 evidence)
```

- Mirrors `resolveFeishuBot`'s optionality: a failure throws `SetupError` only when configured; `app/setup.ts` catches it into `gitcodeProblem` exactly where `feishuProblem` is handled (grep `feishuProblem` in `src/app/setup.ts` and `src/app/runtime.ts` and mirror each site — minimal set that keeps setup honest; a failed GitCode account must not block the GitHub backbone).
- `checkAccounts` gains the `source:gitcode` branch calling `resolveGitcodeAccount`, and `SETUP_FIELDS` gains `gitcode: ['repository', 'cli']` so account edits restart dsh-superagent.

- [ ] **Step 1: Write the failing tests**

`resolveGitcodeAccount` with a stub `Probe` (array of `{argv → stdout}`): unset config → `undefined`; valid cli + repository → `{ cli, login, repository }` with the canonical name from the repo response; probe failure → throws `SetupError` whose `problem.place` is `'gitcode'`. Also `testDeployment({ gitcode: { cli: '/bin/gc-agent', login: 'agent-bot', repository: 'acme/widgets' } })` type-checks.

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm vitest run tests/gitcode.spec.ts`
Expected: FAIL — exports missing; type errors in fixtures.

- [ ] **Step 3: Implement following `resolveFeishuBot`'s exact shape** — including `executable(accounts.cli, path, workerBin(machine.stateDir))` resolution so the stored `cli` is an absolute path.

- [ ] **Step 4: Run the full suite**

Run: `pnpm typecheck && pnpm vitest run`
Expected: PASS (existing specs unaffected; `Deployment` gained an optional field).

- [ ] **Step 5: Commit**

```bash
git add src/deployment.ts src/app/setup.ts tests/fixtures/deployment.ts tests/gitcode.spec.ts
git commit -m "feat(gitcode): resolve the agent's optional GitCode account at setup

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

### Task 6: Repository streams polling

**Files:**
- Create: `src/sources/gitcode.ts` (config schema, `gitcodeKind` skeleton for this task's needs, `pollRound`, stream readers)
- Modify: `src/kv.ts` (register `gitcode` keys)
- Test: `tests/gitcode.spec.ts` (polling describe-block)

**Interfaces:**
- Consumes: Task 2/4 exports; `sourceContext`, `health`, `SourceContext` from `./host.ts`; `cursorAt`, `pause`, `POLL_HORIZON_MS` from `./poll.ts`; `validItems`, `CliError` from `../infra/commands.ts`; `sameName` from `../infra/text.ts`.
- Produces:

```ts
const GitcodeConfigSchema = GitcodeAccountSchema.extend({
  pollSeconds: z.number().int().min(60).max(3600).default(60),
  failuresBeforeError: z.number().int().min(1).max(20).default(3),
  observeIssues: z.boolean().default(false), observePulls: z.boolean().default(false),
  observeComments: z.boolean().default(true),   // D3
}).strict()
export type GitcodeConfig = z.infer<typeof GitcodeConfigSchema>
// KV (src/kv.ts), mirroring github's shape minus CI:
gitcode: { stream: family<{ since: string; started: Record<string, string> }, [stream: string]>('gitcode-stream:') }
export async function pollRound(ctx: SourceContext, signal?: AbortSignal): Promise<number>  // returns interval seconds
// gc invocation helper used by every reader:
const gcRun = (ctx: SourceContext, args: string[]): Promise<string>
  // ctx.commands.run(ctx.deployment.gitcode!.cli, ['api', ...args, '--json' where output parsed, '--no-interactive', '--no-update-check'])
  // paths are always repos/${ctx.deployment.gitcode!.repository}/<...> — never deployment.repository (GitHub's)
```

- Streams read **descending** (`sort=updated&direction=desc&per_page=100&page=N`), walk pages until a page's newest `updated_at` is older than the cursor or the page is short, keep items with `updated_at >= cursor && updated_at >= started[kind]`, then receive them in chronological order (reverse). Advance the stream cursor to `cursorAt(round.started)` only after every kept item is received (an abort mid-stream keeps the cursor — mirror `readStream`'s contract).
- Streams: `issues` (gated on `observeIssues`), `pulls` (gated on `observePulls`), `comments` (repo-wide `issues/comments`, gated on `observeComments`; PR review comments are **not** a repo-wide stream on GitCode — they arrive via Task 7's per-thread polls). Switching a stream off resets its cursor entry (`state.set(key, undefined)`), mirroring GitHub.
- Own-message suppression happens in the receive loop: `if (sameName(item.user.login, agentLogin)) continue` where `agentLogin = ctx.deployment.gitcode?.login`.
- Health entry name: `'gitcode'`; report `health('paused', 'setupPending')` before `ctx.configured()`, `'paused', 'sourceOff'` when config is missing, `pollFailure`-style error after `failuresBeforeError` consecutive failures (reuse the `pollFailure` pattern from `github.ts`).

- [ ] **Step 1: Write the failing tests**

Using the `host()`-style harness from `tests/sources.spec.ts` (copy its `host` shape with `gitcode` settings in `SettingsSchema.parse`, `testDeployment({ gitcode: {...} })`, and a `commands.run` spy keyed by argv prefix). Cases: one round stores new issues/pulls/comments once each and advances the cursor; the same round replayed yields `duplicate`/no new receives; an out-of-scope... (all three streams observe by config in the first case; a second case with `observeIssues: false` records the issue as not fetched at all — streams off are not read); an own comment with `AGENT-BOT` casing is skipped (Review Focus 3); one malformed item is tallied and the round still succeeds (Review Focus 6); abort mid-stream leaves the cursor unchanged; a round where `gc api` throws three times reports `error` health on `'gitcode'`; the built query string for the issues stream contains `since=<encoded Z timestamp>` (Review Focus 1 — assert on the spy's argv).

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm vitest run tests/gitcode.spec.ts`
Expected: FAIL — `gitcode.ts`/KV keys missing.

- [ ] **Step 3: Implement `pollRound` + stream readers + KV registration**

Follow `readStream` in `src/sources/github.ts` for cursor/horizon/started semantics; replace ETag/conditional logic with the descending walk; `since` is sent server-side too (verified working) as an optimization, but the client-side filter remains the source of truth.

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm vitest run tests/gitcode.spec.ts && pnpm typecheck`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/sources/gitcode.ts src/kv.ts tests/gitcode.spec.ts
git commit -m "feat(gitcode): poll repository issue, pull and comment streams

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

### Task 7: Subscribed-thread polling

**Files:**
- Modify: `src/sources/gitcode.ts` (add `pollThreads` step to `pollRound`; thread metadata)
- Test: `tests/gitcode.spec.ts` (thread polling describe-block)

**Interfaces:**
- Consumes: `pollThreads` from `./poll.ts` (same call shape as `github.ts`'s `pollEach`), Task 6's `gcRun`.
- Produces: `pollRound` now ends with subscribed-thread reads: an issue thread reads `repos/<r>/issues/<n>/comments?direction=desc&per_page=100&page=<p>` (client-side cursor filter, same walk contract); a pull thread reads `pulls/<n>/comments` the same way and patches thread meta (`number`, `isPr`, `url`, `title` via `pulls/<n>` detail on first sight, mirroring `pollThread`'s metadata repair).

- [ ] **Step 1: Write the failing tests**

A subscribed issue thread (`gitcode:issue:30`) with one new comment delivers it; the thread cursor advances; a subscribed pull thread reads `pulls/<n>` once for metadata then comments; a 404 error (`CliError` code 404) from a thread read records `pollError` on the thread and does **not** fail the round (Review Focus 5); an abort between threads stops cleanly.

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm vitest run tests/gitcode.spec.ts`
Expected: FAIL.

- [ ] **Step 3: Implement** — mirror `pollThread`/`intakeComments` in `github.ts`; thread meta via `ctx.threads.patch`/`ctx.threads.describe` (`label: '#<n> <title>'`).

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm vitest run tests/gitcode.spec.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/sources/gitcode.ts tests/gitcode.spec.ts
git commit -m "feat(gitcode): poll subscribed issue and pull threads

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

### Task 8: Outbound channel

**Files:**
- Create: `src/sources/gitcode-channel.ts`
- Test: `tests/gitcode.spec.ts` (channel describe-block)

**Interfaces:**
- Produces:

```ts
export async function sendGitcode(host: Pick<SourceContext, 'commands'>, message: OutboundMessage): Promise<'sent' | 'gone'>
export function gitcodeLink(address: Record<string, string>, links: ChannelLinks): ChannelLink
```

- Send routing by `address.kind`: `issue` → `gc issue comment <n> --body <text+marker> -R <repo>`; `pull` without `discussionId` → `gc pr comment <n> --body ...`; `pull` with `discussionId` → `gc pr reply <n> --discussion <id> --body ...`. All via `commands.run(deployment.gitcode!.cli, [..., '--no-interactive', '--no-update-check'])`; body carries the marker `<!-- dsh-superagent:<message.id> -->`.
- Idempotency: before posting, list the thread's comments (`gc issue comments <n>` / `gc pr comments <n>` or the raw API — pick the high-level commands, parse `--json`) and return `'sent'` without posting if any comment body contains the marker (own-login check is unnecessary — the marker is unique).
- `gone`: `CliError` with code 404 or 410 → `'gone'` (Review Focus 5); anything else throws for Outbox retry.
- `gitcodeLink` builds `gitcodePage` URLs and labels (`GitCode #<n>` / review-discussion variant when `discussionId` present).

- [ ] **Step 1: Write the failing tests**

First send posts once with the marker in `--body` (assert argv) and returns `'sent'`; a retry with the marker already present in the listing returns `'sent'` with **zero** post invocations (Review Focus 4); a 404 from the listing (deleted thread) returns `'gone'`; a 500 throws; issue vs pull vs discussion reply route to the three different commands (Review Focus 2).

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm vitest run tests/gitcode.spec.ts`
Expected: FAIL.

- [ ] **Step 3: Implement following `sendGithub`'s structure** (list → check marker → post → `'sent'`; catch → gone-or-rethrow).

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm vitest run tests/gitcode.spec.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/sources/gitcode-channel.ts tests/gitcode.spec.ts
git commit -m "feat(gitcode): send comments and discussion replies idempotently

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

### Task 9: Thread context reader

**Files:**
- Create: `src/sources/gitcode-read.ts`
- Test: `tests/gitcode-read.spec.ts` (create)

**Interfaces:**
- Produces:

```ts
export const gitcodeThreadContext: ThreadContext<GitcodeConfig>
export async function conversationPage(commands: Commands, kind: 'issue' | 'pull', number: string, page: number): Promise<{ messages: ContextMessage[]; next: string | null }>
```

- `conversationPage` page 1 prepends the issue/PR description (detail endpoint) as the first message (id = `html_url`), then up to 100 comments (`issues/<n>/comments` / `pulls/<n>/comments`, `page` param). `ContextMessage`: `{ id: String(comment.id), from: user.login, at: created_at, text: body, url?, path: diff_file?, line: diff_position? }`; `reply_to` = the first comment id sharing the same `discussion_id` on the page, when one exists.
- `messageId(trigger)` = `trigger.url ?? ''`; `read` for an inline-comment trigger (`meta.discussionId` present) filters the pull's comments to that `discussion_id` and returns them (`status: 'review_thread'`); otherwise the conversation page by cursor, with `next` = next page number.

- [ ] **Step 1: Write the failing tests**

Page 1 = description + comments in order, `next` set when the page is full; page 2 has no description; discussion-thread read returns only that discussion's comments with `reply_to` pointing at its first comment; a trigger with no discussion reads the conversation. Mock `Commands.run` like `tests/github-read.spec.ts` does (follow its file's mock style).

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm vitest run tests/gitcode-read.spec.ts`
Expected: FAIL.

- [ ] **Step 3: Implement following `github-read.ts`'s `conversationPage`/`githubThreadContext` structure.**

- [ ] **Step 4: Run tests to verify they pass**

Run: `pnpm vitest run tests/gitcode-read.spec.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/sources/gitcode-read.ts tests/gitcode-read.spec.ts
git commit -m "feat(gitcode): thread context pages for assessments

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

### Task 10: Kind assembly, plugin entry, wiring

**Files:**
- Modify: `src/sources/gitcode.ts` (complete `gitcodeKind`: `fields`, `scope`, `policy`, `channel`, `threadContext`, `find`, `health`, `facts`, plugin entry `apply`)
- Modify: `tsdown.config.ts` (entry `gitcode-watch`), `package.json` (export `./gitcode-watch`), `cordis.patch.yml` (gitcode-watch enabled; **github-watch `disabled: true`** — RFC D1)
- Modify: `locale/en.json`, `locale/zh.json`, `src/client/locales.ts` (`source.gitcode`, `health.gitcode`, `promptPart.skill/gitcode` keys — follow existing github entries)
- Modify: `docs/007-architecture.md` (module table + test table rows for the five new files and two specs; `tests/docs.spec.ts` enforces)
- Test: `tests/gitcode.spec.ts` (kind/policy/plugin describe-block)

**Interfaces:**
- Produces: `export const gitcodeKind: SourceKind<GitcodeConfig>` with `kind: 'gitcode'`; `export const name = 'dsh-superagent-gitcode'`; `export function apply(ctx: Context): void` (register kind + run `watch` loop with the abort/dispose contract from `feishu.ts`/`github.ts`).
- `scope({ meta })`: row = `meta.kind` (`'issues'`/`'pulls'` rows gated by the observe switches; `'comments'` row by observeComments); `observed` follows the switch (comments row default observed).
- `policy`: `allowed` rows (plain logins, `pattern: '[A-Za-z0-9_.-]+'`), optional `bots` rows (OQ4 conclusion), `explicit` text ("名单里的账号在 Issue、PR 或评论里 @ 智能体账号" / English), admission rows for the three scopes.
- `find(query)`: `#N` or a GitCode issue/PR URL → `threads: ['gitcode:issue:N', 'gitcode:pull:N']` (both candidates; only existing threads match downstream).
- `facts(deployment)`: `cli: 当前账号 @<login>` when `deployment.gitcode` present.
- `fields`: `repository`, `cli` (hints mirroring GitHub's wording, GC_CONFIG_DIR wrapper example), `pollSeconds`, `failuresBeforeError` (advanced), three observe switches (comments switch default on).
- `environment`: omit entirely in P1 (P2 registers `DSH_SUPERAGENT_GITCODE_*` with the deployment backbone).

- [ ] **Step 1: Write the failing tests**

`apply` registers the kind (registry lists `gitcode`) and its disposers unregister it; before `ctx.configured()` the loop reports `paused/setupPending` on `'gitcode'` and reads nothing; `scope` maps each meta kind to the right row and observed value; `policy.rows` yields the three admission rows; `find('#12')` returns both thread keys; the settings form fields parse against the schema (default instance receives comments, not issues/pulls).

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm vitest run tests/gitcode.spec.ts`
Expected: FAIL.

- [ ] **Step 3: Implement the kind and plugin entry** — follow `github.ts`'s `githubKind`/`apply`/`watch` structure; the watch loop = Task 6/7's `pollRound` with `pause(interval, signal)` and failure counting.

- [ ] **Step 4: Wire the bundle and update docs/locales**

`tsdown.config.ts` entry map gains `'gitcode-watch': 'src/sources/gitcode.ts'`; `package.json` `exports` gains `"./gitcode-watch": "./lib/gitcode-watch.js"`; `cordis.patch.yml` inserts `dsh-superagent-gitcode` (name `dsh-superagent/gitcode-watch`) enabled and marks the github insert `disabled: true` with a comment pointing at RFC D1; locale files and `src/client/locales.ts` gain the keys; `docs/007-architecture.md` module/test tables gain the five modules and two specs.

- [ ] **Step 5: Run the full gate**

Run: `pnpm check`
Expected: typecheck, all tests (including `docs.spec.ts`, `locales.spec.ts`, `bundle-patch.spec.ts`) and the build pass.

- [ ] **Step 6: Commit**

```bash
git add src/sources/gitcode.ts tsdown.config.ts package.json cordis.patch.yml locale/ src/client/locales.ts docs/007-architecture.md tests/gitcode.spec.ts
git commit -m "feat(gitcode): assemble the gitcode Source kind and bundle wiring

Co-Authored-By: Claude Code <noreply@anthropic.com>"
```

### Task 11: M1 acceptance (mock level) and hand-off

**Files:**
- Modify: `rfc/0001-gitcode-adaptation.md` (M1 status note)
- No new product code.

**Interfaces:** none.

- [ ] **Step 1: Run the cookbook §11 checklist against the implementation**

Walk `docs/008-cookbook.md`'s checklist (11 items) and record each as done/not-applicable in the RFC's M1 note (P1 scope: items 1–9 and 11; item 10's bundle step covered by Task 10).

- [ ] **Step 2: End-to-end mock demonstration**

In `tests/gitcode.spec.ts` (final `it`), compose: settings with `sources.gitcode` enabled and policy allowing `alice`; `commands.run` spy answering `api user`, the streams, and thread reads; receive a comment mentioning the agent; assert an Engine Ticket exists with `origin` on thread `gitcode:issue:30` and the Outbox holds a reply addressed to the issue. This is M1 at mock level (real-environment M1 is blocked on OQ9: no `dsh` on this machine — recorded, not silently skipped).

- [ ] **Step 3: Sync the RFC and issue; commit**

`gh issue edit 1 -R atomgit-cli/dsh-superagent-prototype --body-file rfc/0001-gitcode-adaptation.md`; `gh issue comment 1 -R ... --body "P0/P1 complete: ..." ` with the M1 summary.
Commit: `git add rfc/ tests/gitcode.spec.ts && git commit -m "test(gitcode): mock-level M1 acceptance and checklist record

Co-Authored-By: Claude Code <noreply@anthropic.com>"`

---

## Out of scope (do not build in this plan)

PR binding (`gitcode-pull.ts`), the execution-environment variables, worker `gc` shim and credential helper, `skills/dsh-superagent-gitcode`, `resources.ts` `gitcode/` pages, SETUP.md guidance, CI/pipeline triggers — all P2/P3/P4 per the RFC. Reviews (approval states) on PRs are **not** read in P1 (no verified endpoint; recorded as a P2 probe in the mapping doc).
