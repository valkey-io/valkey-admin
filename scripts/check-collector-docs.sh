#!/bin/sh
# Check the docs for text about the old collector model.
#
# Earlier versions ran a collector for each user connection, read the
# collectors from VALKEY_HOST, ran a metrics sidecar in each Kubernetes Valkey
# pod with a shared ORCHESTRATOR_KEY, and let the UI change collector settings
# with /update-config. This script fails when a doc still describes one of
# those as current. A line that names the old model as old, removed or
# replaced is allowed.
#
# Usage: sh scripts/check-collector-docs.sh
# Exits 1 with the file, the line and the rule of each match.
set -eu

root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"

# The docs to check. releases.md describes past releases, so it may name the old model.
files=$(
  {
    ls README.md TROUBLESHOOTING.md CONTRIBUTING.md docker/description.md apps/mcp/README.md 2>/dev/null
    find docs-site/src/content/docs -type f \( -name '*.md' -o -name '*.mdx' \) ! -name releases.md
    # The manifests and the guides of the examples. Test scripts may name the
    # old names, to check that they are gone.
    find examples -type f \( -name '*.md' -o -name '*.yaml' -o -name '*.yml' \)
  } | sort -u
)

failures=0

# Words that mark a line as about the old model, or as a check that the old
# thing is gone.
OLD='[Ee]arlier versions|[Nn]o longer|[Rr]emoved?|[Rr]emoves|[Oo]ld name|[Oo]ld manifests|[Uu]pgrade|[Dd]o not set|[Dd]elete|\bno `?ORCHESTRATOR_KEY|has no ORCHESTRATOR_KEY|no ORCHESTRATOR_KEY'

# check <rule> <pattern> [allowed]
# A line that matches <pattern> fails, unless it also matches <allowed>.
check() {
  rule=$1
  pattern=$2
  allowed=${3:-'^$'}
  # shellcheck disable=SC2086
  matches=$(grep -nE -- "$pattern" $files 2>/dev/null | grep -vE -- "$allowed" || true)
  [ -z "$matches" ] && return 0
  printf '%s\n' "$matches" | while IFS= read -r m; do printf '%s: %s\n' "$rule" "$(printf '%s' "$m" | cut -c1-200)"; done
  failures=$((failures + $(printf '%s\n' "$matches" | wc -l)))
}

# The removed files and images.
check "removed file" 'Dockerfile\.server|Dockerfile\.metrics|metrics-configmap\.yaml|valkey-statefulset-sidecar-patch\.yaml|valkey-admin-metrics:test' "$OLD"
# The sidecar model.
check "sidecar" '[Ss]idecar' "$OLD"
check "shared key Secret" 'valkey-admin-orchestrator-key|ORCHESTRATOR_KEY="\$\(openssl' "$OLD"
# ORCHESTRATOR_KEY is still the per-collector key that the server mints. A
# line may name it to say that, or to say not to set it. It may not tell the
# reader to set it.
check "set ORCHESTRATOR_KEY" '(set|export|provide|create)[^.]*ORCHESTRATOR_KEY|ORCHESTRATOR_KEY[^.]*(must be set|is required)' "$OLD"
# DEPLOYMENT_MODE=K8 only as the old name of Web.
check "K8 mode" 'DEPLOYMENT_MODE[=:] *"?K8|`K8`|K8 mode|[Kk]ubernetes mode' "$OLD|old name|old-name|K8\` is an old name|reads it as \`Web\`|DEPLOYMENT_MODE=K8 is an old"
# The UI no longer changes collector settings.
check "/update-config" '/update-config|updateConfig'
# Node rows no longer connect each node.
check "node row Connect" '[Nn]ode row.*Connect|Connect button' "$OLD"
# Collectors no longer come from VALKEY_HOST. The MCP server still reads it,
# and a line may say that the server no longer reads it.
check "VALKEY_HOST for collectors" 'VALKEY_HOST' "$OLD|MCP|[Hh]eader mode|VITE_LOCAL_VALKEY_HOST|still reads"
# Per-user collectors are gone.
check "per-user collectors" '[Pp]er-user collectors?|collector for each user' "$OLD|[Mm]igration from"

if [ "$failures" -gt 0 ]; then
  echo "$failures line(s) describe the old collector model."
  exit 1
fi
echo "The docs describe the configured collectors only."
