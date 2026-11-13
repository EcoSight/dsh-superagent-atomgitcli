# Worker Secret-Scan Shim Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every worker `git push` is scanned locally for secrets (gitleaks, the repository's own `.gitleaks.toml` when present) by a `git` shim in the worker's PATH — fail-closed, no switch, with a self-explanatory rejection the worker can act on; a setup probe fails tickets before dispatch when gitleaks is missing.

**Architecture:** The shim reuses the existing worker-bin infrastructure (`writeEnvironment`, `withoutShims` PATH stripping — which also prevents scan recursion, since gitleaks shells out to the real git). The interception is at the push boundary only; commits, other subcommands, and the credential flow are untouched.

**Tech Stack:** TypeScript (ESM), shell shims, zod v4, vitest, tsdown, pnpm; gitleaks ≥ v8 on PATH (test doubles stand in for it — tests never depend on the real binary or the network).

**Spec:** `docs/superpowers/specs/2026-11-13-worker-secret-scan-design.md` (the four-gate context and every 💡 ruling above comes from there).

## Global Constraints

- `src/core/**` untouched. No KV/trigger/thread surface (no naming-permanence constraints).
- Fail-closed everywhere: missing gitleaks (setup probe and shim), unresolvable repo root (`rev-parse` failure rejects, never a `.` fallback) — never a silent pass.
- The scan covers all local commits not on any remote (`--branches --not --remotes` — also covers `git push --all` and non-HEAD branches); never the repository's pre-existing history.
- Portable invocation: `gitleaks detect --source . --redact --log-opts=…` (`--redact` bare — new uint[=100] and old boolean binaries both parse it; `detect` exists on all v8); the setup probe verifies this flag shape, not just exit 0.
- The repository's `.gitleaks.toml` is the only tuning surface; no system-level opt-out exists or may be added.
- Root resolution: a `-C` value wins (`git -C <value> rev-parse --show-toplevel`, a subdirectory resolves to its toplevel so the repository's `.gitleaks.toml` stays reachable), else `rev-parse` from the shim's cwd; either failing rejects the push.
- Bypass inventory (documented, not silently accepted): absolute-path real git, `gc api` direct upload, git aliases (resolution happens inside real git — a known, documented bypass); `gc repo sync` is refused in the gc shim (content would leave without a push), pointing at `git push`.
- Tests: no network, no real gitleaks — a scripted double decides by marker string. Pre-commit hooks gate every commit; conventional messages end with `Co-Authored-By: Claude Code <noreply@anthropic.com>`; `docs.spec.ts`/`locales.spec.ts` enforce sync; `pnpm check` is every task's final gate.
- Known assertion flips: `tests/environment.spec.ts:41/:52/:69` **and** `tests/runtime.spec.ts:1007/:1012/:1039/:1041` (the worker-bin listing) change semantics — `git` joins the shim directory.
- Locale convention (builder check): setup codes live only in `src/client/locales.ts` (text pulled from `SETUP_PROBLEMS`); `locale/*.json` carry meta.* only — Task 2 follows that and adds a coverage assertion.
- Real drill precondition: gitleaks on the host PATH (verified: `/home/wpf/go/bin/gitleaks`) and the probe secret must be **真随机** (`openssl rand`), because gitleaks deliberately skips example-shaped strings (`fake`/`test`/`EXAMPLE`) — a sequential fake probe would pass the scan and invalidate the drill.

## Review Focus

1. **The shim must not break plain git** — every non-push subcommand (status, log, commit, diff, `-C <dir> status`) passes through with zero added failure modes. Test: Task 1's passthrough cases including global-flag forms.
2. **Fail-closed must not become fail-stuck** — a missing gitleaks at setup stops dispatch with a named problem; a missing gitleaks inside the shim (post-setup drift) blocks the push with the install hint, never a silent pass and never a hang. Test: Task 2's probe; Task 1's double-missing case.
3. **No recursion** — gitleaks shells out to `git log`; the shim's PATH must already exclude the shim directory so the inner git is the real binary. Test: Task 1 asserts the scan stage's PATH via the double's recorded environment.
4. **Empty ranges and re-pushes** — pushing an already-scanned range, or a fresh clone with no new commits, passes without findings. Test: Task 1's empty-range case.
5. **The `-C` push from outside the repository** — the scan targets the `-C` directory (or fails closed when no repo resolves), not the caller's cwd. Test: Task 1's `-C` case.

---

### Task 1: The `git` push-interception shim

**Files:**
- Modify: `src/infra/environment.ts` (`writeEnvironment`: write a `git` shim alongside gc/gh/lark-cli; the gc shim refuses `repo sync`)
- Test: `tests/environment.spec.ts` (`describe('worker shims')` extension; flip the `:41`/`:52`/`:69` assertions), `tests/runtime.spec.ts` (flip the worker-bin listing at `:1007`/`:1012`/`:1039`/`:1041`)

**Interfaces:**
- Produces: a `git` entry in `workerBin(stateDir)` — the shim body (the algorithm the tests do not determine):

```sh
<withoutShims>                      # existing PATH-stripping prefix; also prevents scan recursion
subcommand=; skip=; root=
for argument in "$@"; do
  [ "$skip" = 1 ] && { skip=; continue; }
  case "$argument" in
    -C) skip=1; next-C-argument=1 ;;
    -c|--git-dir|--work-tree|--namespace) skip=1 ;;
    -*) ;;
    *) subcommand=$argument; break ;;
  esac
done
if [ "$subcommand" = push ]; then
  root=$(git -C "$C-value" rev-parse --show-toplevel 2>/dev/null) || root=$(git rev-parse --show-toplevel 2>/dev/null) || {
    echo "dsh-superagent: no repository resolves for this push; refusing to push unscanned." >&2; exit 1; }
  if ! (cd "$root" && gitleaks detect --source . $([ -f .gitleaks.toml ] && echo --config .gitleaks.toml) \
      --redact --log-opts="--branches --not --remotes"); then
    echo "dsh-superagent: gitleaks stopped this push: remove the secret(s) it names from these commits and push again." >&2
    echo "A false positive belongs in the repository's .gitleaks.toml; never bypass the scan." >&2
    exit 1
  fi
fi
exec git "$@"
```

(Implement the `-C` tracking concretely in the generated script; the sketch fixes the semantics: `-C` value wins for root resolution, `rev-parse` from cwd otherwise, an unresolvable root fails closed, `--redact` stays a bare flag, the range spans all local branches.) The gc shim gains an argv check before its exec: `repo sync` fails with `gc repo sync delivers content without a scanned push; use git push, which dsh-superagent scans for secrets.`

- [ ] **Step 1: Write the failing tests** — extend `describe('worker shims')` with a temp git repository fixture (init, one base commit, a `gitleaks` double on PATH that exits 1 with a findings line only when the scanned range contains the marker string `CALLHOME`, else exits 0; it records its argv and PATH for assertions): a push with a commit containing `CALLHOME` fails with exit 1 and both guidance lines; a clean commit pushes through to the double's real-git successor (a push to a local bare remote); `git status`, `git log`, `git -C <dir> status` passthrough without invoking the double; a push with no new commits (empty range) passes; the double's recorded PATH excludes the shim directory. Flip the three existing assertions: `git` IS in the shim directory and still works for non-push subcommands.
- [ ] **Step 2:** Run `pnpm vitest run tests/environment.spec.ts` — FAIL (no `git` shim).
- [ ] **Step 3:** Implement per the Interfaces block inside `writeEnvironment` (a `gitShim` body string built beside the existing `run`/`fail` helpers; `kept.add('git')`).
- [ ] **Step 4:** Tests green; `pnpm typecheck`.
- [ ] **Step 5:** Commit `feat(env): scan every worker push with gitleaks through a git shim`.

### Task 2: The gitleaks setup probe and its problem code

**Files:**
- Modify: `src/infra/environment.ts` (`verifyEnvironment`), `src/setup.ts` (problem code), `src/client/locales.ts`, `tests/locales.spec.ts` (the new coverage assertion)
- Test: `tests/environment.spec.ts` (probe), `tests/locales.spec.ts` (sync + coverage)

**Interfaces:**
- Produces: `verifyEnvironment` gains, before the credential-helper checks: a **shape-verifying** gitleaks probe — `gitleaks detect --redact --log-opts="HEAD --not --remotes" --help` via `runAsWorker` (old binaries whose flags don't parse fail here; a missing binary fails here) — a failure throws `new SetupError('gitleaksMissing')`. `SETUP_PROBLEMS` gains `gitleaksMissing: ['deployment', 'gitleaks is missing or too old on PATH; install a current v8 (go install github.com/zricethezav/gitleaks/v8@latest, or a package manager) — dsh-superagent scans every worker push with it.']`. The locale entry goes ONLY in `src/client/locales.ts` (`setup.gitleaksMissing`, following the existing setup-code convention; the English text mirrors `SETUP_PROBLEMS`); `tests/locales.spec.ts` gains an assertion that every `SETUP_PROBLEMS` code has a locales.ts entry.

- [ ] **Step 1: Write the failing tests** — with a PATH lacking gitleaks, `verifyEnvironment` rejects with the `gitleaksMissing` problem; with a double on PATH it resolves; the panel code localizes (mirror an existing setup-code locale test); `pnpm vitest run tests/locales.spec.ts` enforces the three-place sync.
- [ ] **Step 2:** FAIL run; **Step 3:** implement; **Step 4:** green + typecheck.
- [ ] **Step 5:** Commit `feat(setup): fail tickets before dispatch when gitleaks is missing`.

### Task 3: Worker guidance and documentation

**Files:**
- Modify: `skills/dsh-superagent-gitcode/SKILL.md`, `docs/006-deployment.md`, `SETUP.md`, `CLAUDE.md`
- Test: `pnpm vitest run tests/docs.spec.ts tests/locales.spec.ts`

- [ ] **Step 1:** SKILL.md gains one sentence in the PR-workflow paragraph: pushes are scanned locally for secrets; a rejection names the finding — remove it and push again; false positives go in the repository's `.gitleaks.toml`; never bypass the scan (absolute-path git or aliases included — they leave the guarantee).
- [ ] **Step 2:** 006 gains gitleaks in Prerequisites, a sentence in the worker-environment section (every push is scanned; the repository's own config governs findings), and a troubleshooting row ("A worker's push is rejected by the secret scan" → remove the secret; false positive → `.gitleaks.toml`). SETUP.md's Prerequisites and probe block name gitleaks. CLAUDE.md's environment requirements gain gitleaks.
- [ ] **Step 3:** Docs/locales specs green; typecheck.
- [ ] **Step 4:** Commit `docs(env): the push scan in skill, deployment guide, and requirements`.

### Task 4: Real drill — ⛔ GATED on this branch's merge

- [ ] **Step 1:** After the branch merges and the service restarts, confirm the shim: `workerBin` contains `git`, and setup's overview shows no `gitleaksMissing` problem.
- [ ] **Step 2:** Comment a ticket on the test repo as the operator: commit a file containing a **真随机** secret (`openssl rand -hex 32`'s output) to the repository root. Expected: the worker commits, the push is **rejected locally** with both guidance lines, the worker self-heals (removes or redacts the secret), and a clean push opens the PR. Acceptance either way: the rejection itself is the pass; the self-heal is the bonus the prompts should produce.
- [ ] **Step 3:** Record the drill in the RFC (a short note beside the M3 record), `pnpm check`, commit `docs(rfc): record the push-scan drill`, push.

## Out of scope

- commit-time (staged-diff) interception; OS-level sandboxing; intercepting `gc api` direct uploads; gitleaks installation or version management; any opt-out switch.
