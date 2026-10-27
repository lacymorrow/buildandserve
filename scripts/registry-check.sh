#!/usr/bin/env bash
# Fails when public/r is out of date with registry.json and the source files it points at.
# Fix with: bun run build:registry
#
# This runs the real generator, so it needs the network and takes ~90s. The cheap half of
# the same check is tests/node/scripts/registry-artifacts-match-source.test.ts, which
# compares each artifact's inlined text to source with no network in ~0.3s and so runs on
# every `bun run test:node`. Keep both: only this script covers the generated JSON's own
# shape and registryDependencies resolution. See docs/development/ci-local-verify.mdx.
set -euo pipefail
cd "$(dirname "$0")/.."
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
npx --yes shadcn@latest build --output "$out" >/dev/null
if diff -rq "$out" public/r >/dev/null; then
  echo "registry: public/r matches registry.json"
else
  echo "registry: public/r is stale. Run 'bun run build:registry' and commit public/r." >&2
  diff -rq "$out" public/r >&2 || true
  exit 1
fi
