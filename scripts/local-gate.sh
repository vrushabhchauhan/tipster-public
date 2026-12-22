#!/usr/bin/env bash
# PROC-2 local gate (M3-CEO-4). Runs the CI checks on this PC, because work
# stays local until the project ships as a package. Nothing here pushes,
# calls GitHub or spends money.
#
# Usage: scripts/local-gate.sh [repo-folder]   (default: the current folder)
# Exit code 0 only when every check passes.
#
# Differences from .github/workflows/ci.yml:
# - One Node version (the one on PATH), not the 4-version matrix.
# - No network namespace. Tests run with no provider key and no live switch,
#   which the test setup already treats as offline (fixture mode).
# - Secret scan: gitleaks is not installed here, so a pattern scan checks the
#   tracked files for real-looking Firecrawl, SerpApi and Google keys.
# - markdownlint-cli2 is a pinned dev dependency (0.18.1, the version CI uses).
set -uo pipefail

root="$(cd "${1:-.}" && pwd)"
cd "$root" || exit 1
failed=()
step() {
  local name="$1"
  shift
  echo "== $name"
  if "$@"; then echo "   ok: $name"; else echo "   FAILED: $name"; failed+=("$name"); fi
}

no_keys() {
  local name
  for name in FIRECRAWL_API_KEY GOOGLE_PLACES_API_KEY SERPAPI_API_KEY TIPSTER_ALLOW_LIVE TIPSTER_LIVE_PRICES; do
    if [ -n "$(printenv "$name" || true)" ]; then echo "$name is set"; return 1; fi
  done
}
tests() { (cd core && npm test -- --coverage.thresholds.lines=85); }
timing() { (cd core && npm run test:timing); }
lint() { (cd core && npm run lint); }
typecheck() { (cd core && npm run typecheck); }
scrub() { (cd core && find fixtures -name '*.json' -print0 | sort -z | xargs -0 node scripts/scrub-fixture.ts --check); }
bundle() {
  (cd core && npm run build) || return 1
  git diff --stat --exit-code -- plugin/dist || return 1
  [ -z "$(git ls-files --others --exclude-standard -- plugin/dist)" ]
}
plugin() { node scripts/validate-plugin.mjs; }
public_tree() { node scripts/check-public-tree.mjs; }
secrets() {
  # Real-looking keys only. Allow-listed test canaries are excluded.
  local hits
  hits="$(git grep -nIE 'fc-[0-9a-f]{32}|AIza[0-9A-Za-z_-]{35}|api_key=[0-9a-f]{64}' -- . \
    | grep -vE 'canary-(firecrawl|serpapi)-key|a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8' || true)"
  if [ -n "$hits" ]; then echo "$hits"; return 1; fi
}
markdown() {
  local bin=core/node_modules/.bin/markdownlint-cli2
  if [ ! -x "$bin" ]; then echo "   markdownlint-cli2 is missing: run npm ci in core"; return 1; fi
  "$bin" README.md SECURITY.md CONTRIBUTING.md CHANGELOG.md ROADMAP.md docs/decisions.md \
    docs/journeys.md docs/install-for-testers.md docs/prices.md docs/trends.md docs/reservations.md core/fixtures/README.md docs/adr/0000-template.md
}

step "no provider key or live switch" no_keys
step "tests with coverage" tests
step "timing tests (no coverage)" timing
step "lint" lint
step "typecheck" typecheck
step "fixture scrubber check" scrub
step "bundle matches the build" bundle
step "plugin validate" plugin
step "public tree" public_tree
step "secret pattern scan" secrets
step "markdown lint" markdown

echo
if [ "${#failed[@]}" -eq 0 ]; then
  echo "LOCAL GATE: PASS ($(node -v), $(git rev-parse --short HEAD))"
else
  echo "LOCAL GATE: FAIL: ${failed[*]}"
  exit 1
fi
