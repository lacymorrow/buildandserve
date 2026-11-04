#!/usr/bin/env bash
# Vercel "Ignored Build Step". Exit 0 = skip the build, exit 1 = build.
#
# THIS FILE IS THE AUTHORITY FOR THIS PROJECT'S BUILD-SKIP POLICY.
# vercel.json sets "ignoreCommand" to run it, and ignoreCommand OVERRIDES the
# dashboard "Ignored Build Step" field. Changing that dashboard field has no
# effect at all while vercel.json names this script. Measured 2026-11-03
# (LAC-6380): a dashboard-only preview policy was written, read back as
# present, and silently ignored for 20 hours while this script went on
# building every preview. Change the policy HERE.
#
# Policy (LAC-6380, 2026-11-03): preview builds are OPT-IN.
#   production                      -> always build
#   preview, "[preview]" in message  -> build
#   anything else                    -> skip
#
# Production always builds: a skipped production build would leave the live
# site on an older deployment after a merge.
#
# Why previews are off: shipkit + shipkit-www preview builds measured
# 420 min/wk, 28% of all Vercel build minutes across the fleet, against a
# $50/mo budget running at a $134 projection. Previews here are cold
# (VERCEL_FORCE_NO_BUILD_CACHE) and cost 5 to 14 minutes each. A skipped
# build still creates a deployment and still clones, but costs ~3s.
#
# To get a preview build, put [preview] anywhere in the commit message.
# No ticket and no approval needed. You can also redeploy from the Vercel
# dashboard, which bypasses this step entirely.
set -eu

if [ "${VERCEL_ENV:-}" = "production" ]; then
  echo "production: building"
  exit 1
fi

# Vercel exports the commit message; fall back to git for a local run.
MSG="${VERCEL_GIT_COMMIT_MESSAGE:-}"
if [ -z "$MSG" ]; then
  MSG="$(git log -1 --pretty=%B 2>/dev/null || true)"
fi

case "$MSG" in
  *"[preview]"*)
    echo "preview + [preview] marker: building"
    exit 1
    ;;
esac

echo "preview without [preview] marker: skipping build"
exit 0
