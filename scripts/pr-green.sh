#!/usr/bin/env bash
# PROC-1 helper: exit 0 only when all 6 CI checks on a pull request are COMPLETED/SUCCESS.
# Usage: scripts/pr-green.sh <pr-number>
set -euo pipefail
pr="$1"
gh pr view "$pr" --json statusCheckRollup --jq '
  [.statusCheckRollup[] | select(.status=="COMPLETED" and .conclusion=="SUCCESS")] | length' |
  { read -r ok; if [ "$ok" -eq 6 ]; then echo "PR #$pr: 6/6 green"; else echo "PR #$pr: only $ok/6 green" >&2; exit 1; fi; }
