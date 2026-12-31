#!/bin/sh
# Check that the shipped Docker examples publish the Valkey Admin port on loopback.
#
# Web mode has no authentication. `docker run -p 8080:8080` and the compose
# entry "8080:8080" publish the port on every host interface, so a user who
# copies the example exposes the server. This script finds each mapping of
# container port 8080 (the server port) and fails it unless its host address
# is in 127.0.0.0/8 or is ::1. Other container ports, such as the ports of the
# OTel Collector, are not checked.
#
# It reads these mappings:
# - The -p and --publish values of a `docker run`, `docker create`,
#   `podman run` or `podman create` command, also on its continuation lines.
#   It also reads -p=, --publish=, -p8080:8080 and combined flags such as -dp.
#   -P and --publish-all fail, because they publish on all interfaces.
# - The items of a compose `ports:` list, in the short syntax ("8080:8080",
#   '8080', "8080:8080/tcp"), in the long syntax (target, published and
#   host_ip keys) and in a flow list (ports: ["8080:8080"]).
# Quotes and a /tcp, /udp or /sctp suffix are removed before the check. A
# mapping with only a container port ("8080") publishes on a random host port
# on all interfaces, so it fails too.
#
# Prose that names `-p 8080:8080` in backticks, for example in a warning, is
# not a command and is allowed. A comment with "published-port-check: allow"
# allows the next command or mapping that starts within 3 lines. Use it only
# where a network rule controls access, and say which rule in the comment.
#
# Usage: sh scripts/check-published-ports.sh [file...]
# With no file, it checks the shipped docs and examples. Exits 1 with the
# file, the line number and the line of each match.
# scripts/test-check-published-ports.sh tests this script.
set -eu

root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"

if [ "$#" -gt 0 ]; then
  files="$*"
else
  # docker-compose.test.yml is for CI only, and is not a shipped example. A
  # listed file that does not exist is skipped, so a rename does not stop
  # the check.
  files=$(
    {
      for f in README.md TROUBLESHOOTING.md CONTRIBUTING.md docker/description.md docker/docker-compose.yml apps/mcp/README.md; do
        if [ -f "$f" ]; then echo "$f"; fi
      done
      find docs-site/src/content/docs -type f \( -name '*.md' -o -name '*.mdx' \)
      find examples -type f \( -name '*.md' -o -name '*.yaml' -o -name '*.yml' -o -name '*.sh' \)
    } | sort -u
  )
fi

# With no file, awk reads stdin and finds nothing. Fail in place of a pass.
if [ -z "$files" ]; then
  echo "No file to check. Run the script from the repository."
  exit 1
fi

# The program uses POSIX awk only, so it runs with macOS awk, mawk and gawk.
# shellcheck disable=SC2086
matches=$(awk '
  BEGIN { q = sprintf("%c", 39) }

  function unquote(v,   c) {
    c = substr(v, 1, 1)
    if (length(v) >= 2 && (c == "\"" || c == q) && substr(v, length(v), 1) == c) v = substr(v, 2, length(v) - 2)
    return v
  }

  function is_loopback_ip(ip) {
    sub(/^\[/, "", ip); sub(/\]$/, "", ip)
    return ip ~ /^127\.[0-9]+\.[0-9]+\.[0-9]+$/ || ip == "::1"
  }

  # 1 when the container port text r is 8080 or a range that holds 8080.
  function has_8080(r,   parts) {
    if (r ~ /^[0-9]+$/) return r + 0 == 8080
    if (r ~ /^[0-9]+-[0-9]+$/) { split(r, parts, "-"); return parts[1] + 0 <= 8080 && parts[2] + 0 >= 8080 }
    return 0
  }

  # 1 when the mapping v publishes container port 8080 on an address that is
  # not loopback. Forms: container, host:container, ip:host:container,
  # ip::container, [ipv6]:host:container.
  function bad_mapping(v,   ip, n, parts) {
    v = unquote(v)
    sub(/\/(tcp|udp|sctp)$/, "", v)
    ip = ""
    if (substr(v, 1, 1) == "[") {
      n = index(v, "]")
      if (n == 0) return 0
      ip = substr(v, 2, n - 2)
      v = substr(v, n + 2)
      n = split(v, parts, ":")
    } else {
      n = split(v, parts, ":")
      if (n == 3) ip = parts[1]
      # An IPv6 address with no brackets: the address is all but the last
      # two parts. It fails unless it is ::1, so an unknown form never passes.
      else if (n > 3) { ip = v; sub(/:[^:]*:[^:]*$/, "", ip) }
    }
    if (n == 0 || !has_8080(parts[n])) return 0
    return !is_loopback_ip(ip)
  }

  # 1 when a command line publishes container port 8080 on all interfaces.
  function bad_command(s,   n, t, i, v) {
    n = split(s, t, /[ \t]+/)
    for (i = 1; i <= n; i++) {
      if (t[i] == "") continue
      if (substr(t[i], 1, 1) == "#") break
      v = ""
      if (t[i] == "-p" || t[i] == "--publish") v = t[++i]
      else if (t[i] ~ /^--publish=/) v = substr(t[i], 11)
      else if (t[i] == "--publish-all" || t[i] ~ /^--publish-all=(true|1)$/) return 1
      else if (t[i] ~ /^-[a-zA-Z]+$/ && t[i] ~ /P/) return 1
      else if (t[i] ~ /^-[a-zA-Z]+p$/) v = t[++i]
      else if (t[i] ~ /^-p=/) v = substr(t[i], 4)
      else if (t[i] ~ /^-p[^-]/) v = substr(t[i], 3)
      if (v != "" && bad_mapping(v)) return 1
    }
    return 0
  }

  function allowed(n) {
    if (allow_line > 0 && n - allow_line <= 3) { allow_line = 0; return 1 }
    return 0
  }

  function report(n, text) { printf "%s:%d: %s\n", FILENAME, n, text }
  function report_in(file, n, text) { printf "%s:%d: %s\n", file, n, text }

  function strip_comment(s) {
    sub(/[ \t]+#.*$/, "", s); sub(/^#.*$/, "", s); sub(/[ \t]+$/, "", s)
    return s
  }

  # A key of a long-syntax ports item.
  function item_key(s,   k, v) {
    s = strip_comment(s)
    k = s; sub(/:.*$/, "", k)
    v = s; sub(/^[^:]*:[ \t]*/, "", v); v = unquote(v)
    if (k == "target") target = v
    else if (k == "host_ip") host_ip = v
  }

  # Report the open long-syntax item when it publishes port 8080 on all
  # interfaces. A missing `published` key gives a random host port, which
  # is published too. The item can close on the first line of the next
  # file, so it keeps its own file name.
  function close_item() {
    if (item && has_8080(target) && !is_loopback_ip(host_ip) && !item_allowed) report_in(item_file, item_line, item_text)
    item = 0
  }

  FNR == 1 { close_item(); incmd = 0; inports = 0; allow_line = 0 }

  /published-port-check: allow/ { allow_line = FNR; next }

  {
    line = $0

    # Commands, with their continuation lines.
    if (!incmd && line ~ /^[ \t]*(\$[ \t]+)?(sudo[ \t]+)?(docker|podman)[ \t]+(container[ \t]+)?(run|create)([ \t]|$)/) {
      incmd = 1
      cmd_allowed = allowed(FNR)
    }
    if (incmd) {
      if (!cmd_allowed && bad_command(line)) report(FNR, line)
      if (line !~ /\\[ \t]*$/) incmd = 0
    }
    # A -p line of a command whose first line the example does not show.
    else if (line ~ /^[ \t]*(-p|--publish)([ \t=]|[0-9"\047])/ && bad_command(line) && !allowed(FNR)) report(FNR, line)

    # The items of an open compose ports block.
    if (line ~ /^[ \t]*```/) { close_item(); inports = 0 }
    else if (inports && line !~ /^[ \t]*(#.*)?$/) {
      match(line, /^ */); ind = RLENGTH
      if (ind < pind || (ind == pind && line !~ /^ *-([ \t]|$)/)) { close_item(); inports = 0 }
      else if (line ~ /^ *-([ \t]|$)/) {
        close_item()
        s = line; sub(/^ *-[ \t]*/, "", s); s = strip_comment(s)
        if (s ~ /^[A-Za-z_]+:/) {
          item = 1; item_file = FILENAME; item_line = FNR; item_text = line; item_allowed = allowed(FNR)
          target = ""; host_ip = ""
          item_key(s)
        } else if (s != "" && bad_mapping(s) && !allowed(FNR)) report(FNR, line)
      }
      else if (item) { s = line; sub(/^[ \t]+/, "", s); item_key(s) }
    }

    # The start of a compose ports block, or a flow list on the same line.
    if (!inports && line ~ /^ *ports:/) {
      match(line, /^ */); pind = RLENGTH
      rest = line; sub(/^ *ports:[ \t]*/, "", rest); rest = strip_comment(rest)
      if (rest == "") inports = 1
      else if (rest ~ /^\[.*\]$/) {
        rest = substr(rest, 2, length(rest) - 2)
        n = split(rest, flow, ",")
        bad = 0
        for (i = 1; i <= n; i++) {
          v = flow[i]; sub(/^[ \t]+/, "", v); sub(/[ \t]+$/, "", v)
          if (v != "" && bad_mapping(v)) bad = 1
        }
        if (bad && !allowed(FNR)) report(FNR, line)
      }
    }
  }

  END { close_item() }
' $files)

if [ -n "$matches" ]; then
  printf '%s\n' "$matches"
  echo "$(printf '%s\n' "$matches" | wc -l | tr -d ' ') line(s) publish port 8080 on all interfaces. Use 127.0.0.1:8080:8080."
  exit 1
fi
echo "The shipped examples publish port 8080 on loopback only."
