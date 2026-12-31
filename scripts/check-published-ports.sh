#!/bin/sh
# Check that the shipped Docker examples publish the Valkey Admin port on loopback.
#
# Web mode has no authentication. `docker run -p 8080:8080` and the compose
# entry "8080:8080" publish the port on every host interface, so a user who
# copies the example exposes the server. This script fails on a command line
# or a compose entry that publishes container port 8080 (the server port) with
# no host address. Other images, such as the OTel Collector, are not checked.
#
# Prose that names `-p 8080:8080` inside backticks, for example in a warning,
# is not a command line and is allowed. A line within 3 lines after a comment
# with "published-port-check: allow" is allowed. Use it only where a network
# rule controls access, and say which rule in the comment.
#
# Usage: sh scripts/check-published-ports.sh
# Exits 1 with the file, the line number and the line of each match.
set -eu

root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"

# docker-compose.test.yml is for CI only, and is not a shipped example. A
# listed file that does not exist is skipped, so a rename does not stop the
# check.
files=$(
  {
    for f in README.md TROUBLESHOOTING.md CONTRIBUTING.md docker/description.md docker/docker-compose.yml apps/mcp/README.md; do
      if [ -f "$f" ]; then echo "$f"; fi
    done
    find docs-site/src/content/docs -type f \( -name '*.md' -o -name '*.mdx' \)
    find examples -type f \( -name '*.md' -o -name '*.yaml' -o -name '*.yml' -o -name '*.sh' \)
  } | sort -u
)

# With no file, awk reads stdin and finds nothing. Fail in place of a pass.
if [ -z "$files" ]; then
  echo "No file to check. Run the script from the repository."
  exit 1
fi

# shellcheck disable=SC2086
matches=$(awk '
  FNR == 1 { allow = -10 }
  /published-port-check: allow/ { allow = FNR; next }
  {
    line = $0
    # A command line: "-p" or "--publish" at the start of a line or after
    # "docker run", followed by host-port:container-port with no address.
    cmd = (line ~ /^[[:space:]]*(\$ )?(docker|podman) run.*[[:space:]](-p|--publish)[[:space:]=]+[0-9]+:8080([^0-9]|$)/) \
       || (line ~ /^[[:space:]]*(-p|--publish)[[:space:]=]+[0-9]+:8080([^0-9]|$)/)
    # A compose ports entry: - "8080:8080" or - 8080:8080.
    compose = line ~ /^[[:space:]]*-[[:space:]]+"?[0-9]+:8080"?[[:space:]]*(#.*)?$/
    if ((cmd || compose) && FNR - allow > 3) {
      printf "%s:%d: %s\n", FILENAME, FNR, line
    }
  }
' $files)

if [ -n "$matches" ]; then
  printf '%s\n' "$matches"
  echo "$(printf '%s\n' "$matches" | wc -l | tr -d ' ') line(s) publish port 8080 on all interfaces. Use 127.0.0.1:8080:8080."
  exit 1
fi
echo "The shipped examples publish port 8080 on loopback only."
