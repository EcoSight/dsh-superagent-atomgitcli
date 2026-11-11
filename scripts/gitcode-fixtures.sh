#!/bin/sh
# Captures GitCode v5 endpoint responses as fixtures for tests/gitcode-schemas.spec.ts,
# and as evidence for docs/gitcode-api-mapping.md. Read-only GETs through the
# authenticated gc CLI. Run from the repository root: bash scripts/gitcode-fixtures.sh
set -e
REPO=${GC_FIXTURE_REPO:-infra-test/gctest1}
OUT=tests/fixtures/gitcode
mkdir -p "$OUT"

# Personal email addresses are scrubbed from every captured fixture: git history is permanent, and
# no schema reads the email field (the ssh `git@host:...` machine account is left in place).
scrub() {
  node -e '
    const fs = require("fs")
    const scrub = (value) => {
      if (typeof value === "string") return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value) && !value.startsWith("git@") ? "" : value
      if (Array.isArray(value)) return value.map(scrub)
      if (value && typeof value === "object") {
        const out = {}
        for (const [key, item] of Object.entries(value)) out[key] = /email/i.test(key) && typeof item === "string" ? "" : scrub(item)
        return out
      }
      return value
    }
    fs.writeFileSync(process.argv[1], JSON.stringify(scrub(JSON.parse(fs.readFileSync(process.argv[1], "utf8")))) + "\n")
  ' "$1"
}

probe() { # probe <name> <path> — a failed probe keeps only its .err evidence (an empty .json would fail check-json)
  name=$1; path=$2
  if gc api "$path" > "$OUT/$name.json" 2> "$OUT/$name.err"; then
    scrub "$OUT/$name.json"
    echo "ok   $name"
  else
    rm -f "$OUT/$name.json"
    echo "err  $name (see $OUT/$name.err)"
  fi
}

probe issues-desc "repos/$REPO/issues?state=all&sort=updated&direction=desc&per_page=5"
probe issues-asc-since "repos/$REPO/issues?state=all&sort=updated&direction=asc&per_page=5&since=2026-06-01T00:00:00Z"
probe issues-since-bare "repos/$REPO/issues?state=all&per_page=5&since=2026-01-01T00:00:00"
probe issue-detail "repos/$REPO/issues/63"
probe issues-comments "repos/$REPO/issues/comments?per_page=5"

# One issue that actually has comments, picked from the repo-wide comment stream.
COMMENT_ISSUE=$(node -e '
  const items = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  const number = items.length ? (items[0].target?.issue?.number ?? items[0].issue?.number ?? null) : null;
  process.stdout.write(number == null ? "" : String(number));
' "$OUT/issues-comments.json" 2>/dev/null || true)
if [ -n "$COMMENT_ISSUE" ]; then
  probe issue-comments "repos/$REPO/issues/$COMMENT_ISSUE/comments?per_page=5"
else
  echo "skip issue-comments (no issue number found in the repo-wide stream)"
fi

probe pulls-desc "repos/$REPO/pulls?state=all&sort=updated&direction=desc&per_page=5"
probe pull-detail "repos/$REPO/pulls/11"
probe pull-comments "repos/$REPO/pulls/11/comments?per_page=5"
probe pull-reviews "repos/$REPO/pulls/11/reviews"
probe user "user"
probe repo-detail "repos/$REPO"
probe error-404 "repos/$REPO/issues/999999"
probe collaborators "repos/$REPO/collaborators?per_page=5"

# Every .json fixture comes from a successful probe and must parse.
for f in "$OUT"/*.json; do
  node -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "$f" \
    || { echo "invalid JSON: $f"; exit 1; }
done
echo "all fixtures parse as JSON"
