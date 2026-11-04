#!/usr/bin/env bash
# Regression test for scripts/vercel-ignore-step.sh (LAC-6380).
#
# Convention under test: exit 0 = SKIP the build, exit 1 = BUILD.
# The policy is opt-in previews. The bug this guards against is the inverse
# (building every preview), which cost 28% of fleet Vercel build minutes.
#
# Run: bash scripts/test-vercel-ignore-step.sh
set -u

HERE="$(cd "$(dirname "$0")" && pwd)"
SUT="${1:-$HERE/vercel-ignore-step.sh}"
SANDBOX="$(mktemp -d)"   # not a git repo, so the git fallback cannot leak HEAD
trap 'rm -rf "$SANDBOX"' EXIT

pass=0; fail=0

# check <desc> <want_rc> <VERCEL_ENV> <VERCEL_GIT_COMMIT_MESSAGE>
check() {
  local desc="$1" want="$2" venv="$3" msg="$4" got
  ( cd "$SANDBOX" && env -i PATH="$PATH" HOME="$SANDBOX" \
      VERCEL_ENV="$venv" VERCEL_GIT_COMMIT_MESSAGE="$msg" \
      bash "$SUT" ) >/dev/null 2>&1
  got=$?
  if [ "$got" -eq "$want" ]; then
    pass=$((pass+1)); printf '  ok    %s (rc=%s)\n' "$desc" "$got"
  else
    fail=$((fail+1)); printf '  FAIL  %s (want rc=%s, got rc=%s)\n' "$desc" "$want" "$got"
  fi
}

echo "testing: $SUT"

# BUILD (rc=1) cases
check "production always builds"                      1 production "chore: routine"
check "production builds even with no marker"         1 production ""
check "production ignores [preview]"                  1 production "feat: x [preview]"
check "preview with [preview] builds"                 1 preview    "feat: x [preview]"
check "preview with [preview] mid-message builds"     1 preview    "fix: a [preview] trailing words"
check "preview with [preview] on its own line builds" 1 preview    "fix: a

[preview]"

# SKIP (rc=0) cases
check "plain preview skips"                           0 preview    "fix(db): drop the dev-only TLS bypass"
check "preview with empty message skips"              0 preview    ""
check "dependabot-style preview skips"                0 preview    "chore(deps): bump marked from 17 to 18"
check "legacy [skip ci] preview still skips"          0 preview    "chore: sync [skip ci]"
check "near-miss marker does not build"               0 preview    "feat: preview of the new page"
check "bracketless preview word does not build"       0 preview    "feat: add preview mode"
check "unset VERCEL_ENV is treated as not-production" 0 ""         "fix: something"

echo "  -- $pass passed, $fail failed"
[ "$fail" -eq 0 ] || exit 1
