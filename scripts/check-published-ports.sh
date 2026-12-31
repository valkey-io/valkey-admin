#!/bin/sh
# Check that the shipped Docker examples publish the Valkey Admin port on loopback.
#
# Web mode has no authentication. `docker run -p 8080:8080` and the compose
# entry "8080:8080" publish the port on every host interface, so a user who
# copies the example exposes the server.
#
# The check does not parse shell or YAML. It splits each line into words and
# reports a line with a word that publishes container port 8080 (the server
# port) on an address that is not loopback. Loopback is 127.0.0.0/8 or [::1].
# A wrong report is safer than a missed one: when the check reports a line
# that does not publish the port, add an allow comment (see below).
#
# Before the split, the check:
# - removes a CR at the end of the line, so CRLF files give the same result.
# - in Markdown prose (not in a fenced code block), removes code spans, so
#   `-p 8080:8080` in a sentence is not reported.
# - removes # comments and <!-- --> comments.
# - replaces ${...} and $NAME with a placeholder, so a colon in
#   ${PORT:-8080} does not split the mapping. A user can set the variable
#   to any value, so the check does not use a default:
#   - a variable as the host address is not loopback, so
#     `${HOST_IP:-127.0.0.1}:8080:8080` is reported.
#   - a variable as the container port counts as 8080, so
#     `8080:${PORT:-8080}` and `-p $PORT` are reported. A variable alone on
#     a line does not count.
#   - a variable as the host port is a port, so
#     `127.0.0.1:${PORT:-8080}:8080` is not reported.
# - joins a line that ends in \ with the next line.
#
# It reports these words. "8080" also means a range that holds 8080, and a
# /tcp, /udp or /sctp suffix is allowed:
# - port:8080 (all interfaces). A port can be a number, a range or a
#   variable. :8080 alone is reported only in the -p, ports: and list item
#   rules below, because `grep :8080` and `sport = :8080` are not mappings.
# - ip:port:8080 and ip::8080, unless ip is loopback. [::] and other IPv6
#   addresses are not loopback.
# - -p 8080, -p :8080 and --publish 8080 (a container port only: a random
#   host port on all interfaces), and -P and --publish-all. These need
#   `docker` or `podman` in the command, or -p at the start of a line.
# - target: 8080 (the compose long syntax). It is reported also when the
#   item has host_ip: 127.0.0.1, because the check reads one line at a time.
# - 8080 or :8080 alone on a line, or after ports:, for example - "8080".
#
# It does not report:
# - a URL (http://localhost:8080) or name:8080 (localhost:8080).
# - ssh -L port:name:8080, and ssh -L ip:port:name:8080 when ip is loopback.
# - a kubectl port-forward command with no --address option, because it
#   listens on loopback.
#
# An allow comment is a comment with "published-port-check: allow". On a line
# with other words, it allows that line. On a line of its own, it allows the
# next line that is not blank and not a comment, also when that line reports
# nothing. The joined lines of a command count as one line. Use it only where
# a network rule controls access, and say which rule in the comment.
#
# Usage: sh scripts/check-published-ports.sh [file...]
# With no file, it checks the shipped docs and examples. Exits 1 with the
# file, the line number and the line of each match, else exits 0.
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

# The program uses POSIX awk only, so it runs with macOS awk, mawk, gawk and
# busybox awk.
# shellcheck disable=SC2086
matches=$(awk '
  function is_loopback(ip) { return ip ~ /^127\.[0-9]+\.[0-9]+\.[0-9]+$/ || ip == "LOOP6" }

  # A host port: a number, a range, a variable or empty.
  function is_port(p) { return p ~ /^[0-9]+(-[0-9]+)?$/ || p == "VAR" || p == "" }

  # 1 when the container port p can be 8080: 8080, a range that holds 8080,
  # or a variable. A variable can have any value, so it counts as 8080.
  function has_8080(p,   r) {
    if (p == "VAR") return 1
    if (p ~ /^[0-9]+$/) return p + 0 == 8080
    if (p ~ /^[0-9]+-[0-9]+$/) { split(p, r, "-"); return r[1] + 0 <= 8080 && r[2] + 0 >= 8080 }
    return 0
  }

  # A container port alone: 8080, a range that holds 8080, or a variable,
  # with a protocol. A leading colon is an empty host port (-p :8080), which
  # is the same. With novar, a variable does not count: a word alone on a
  # line that is not a list item, such as `echo $PORT` split to $PORT, is
  # not a mapping.
  function bare_8080(t, novar) {
    sub(/^:/, "", t); sub(/\/(tcp|udp|sctp)$/, "", t)
    if (novar && t == "VAR") return 0
    return has_8080(t)
  }

  # 1 when the word publishes container port 8080 on an address that is not
  # loopback.
  function bad_mapping(t,   n, f, k) {
    if (t ~ /^-[a-zA-Z]*p[0-9:VL]/) sub(/^-[a-zA-Z]*p/, "", t)
    sub(/\/(tcp|udp|sctp)$/, "", t)
    n = split(t, f, ":")
    if (n < 2 || !has_8080(f[n])) return 0
    # port:8080 publishes on all interfaces. name:8080 is an address. :8080
    # alone is often not a mapping (grep :8080), so only the -p, ports: and
    # list item rules report it.
    if (n == 2) return f[1] != "" && is_port(f[1])
    # ip:port:8080. port:name:8080 is the ssh -L form. A URL such as
    # http://0.0.0.0:8080 has the parts "http", "//0.0.0.0" and "8080", so
    # its second part is not a port and it is not reported.
    if (n == 3) return is_port(f[2]) ? !is_loopback(f[1]) : 0
    # ip:port:name:8080 is the ssh -L form with a bind address.
    if (n == 4 && is_port(f[2]) && !is_port(f[3])) return !is_loopback(f[1])
    # An IPv6 address with no brackets, for example ::ffff:1.2.3.4:8080:8080,
    # which Docker refuses. Report it only when the parts before the ports
    # look like an IPv6 address, so a word such as an ARN with ${...} parts
    # (arn:aws:elasticache:${AWS::Region}:...) is not reported.
    if (n > 3 && is_port(f[n - 1])) {
      for (k = 1; k <= n - 2; k++) if (f[k] !~ /^[0-9A-Fa-f.]*$/) return 0
      return 1
    }
    return 0
  }

  # Remove a # comment: a # at the start of the line, or after a space or
  # tab and outside quotes. A # in a quoted value, such as "NOTE= #1", is
  # not a comment.
  function strip_comment(s,   i, c, q, out) {
    q = ""; out = ""
    for (i = 1; i <= length(s); i++) {
      c = substr(s, i, 1)
      if (q == "" && c == "#" && (i == 1 || substr(s, i - 1, 1) ~ /[ \t]/)) break
      if (q == "" && (c == "\"" || c == "\047")) q = c
      else if (c == q) q = ""
      out = out c
    }
    return out
  }

  function clear_line() {
    split("", w); split("", wl); split("", wf); split("", lfile); split("", lnum)
    split("", ltext); split("", lcnt); split("", lword); split("", litem); split("", rep)
    nw = 0; nl = 0; self_allow = 0
  }

  # Check the joined line, then print each reported physical line once.
  function flush(   i, k, j, t, docker, forward, address, skip) {
    if (nl == 0) return
    if (nw > 0) {
      skip = self_allow || pending_allow
      pending_allow = 0
      docker = 0; forward = 0; address = 0
      for (i = 1; i <= nw; i++) {
        if (w[i] == "docker" || w[i] == "podman") docker = 1
        if (w[i] == "port-forward") forward = 1
        if (w[i] ~ /^--address/) address = 1
      }
      if (forward && !address) skip = 1
      if (!skip) {
        for (i = 1; i <= nw; i++) {
          if (bad_mapping(w[i])) rep[wl[i]] = 1
          if ((w[i] ~ /^-[a-zA-Z]*p$/ || w[i] == "--publish") && (docker || wf[i]) && i < nw && bare_8080(w[i + 1])) rep[wl[i + 1]] = 1
          if (w[i] ~ /^-[a-zA-Z]*p([0-9]|VAR)/ && (docker || wf[i])) { t = w[i]; sub(/^-[a-zA-Z]*p/, "", t); if (bare_8080(t)) rep[wl[i]] = 1 }
          if (docker && w[i] ~ /^-[a-zA-Z]*P[a-zA-Z]*$/) rep[wl[i]] = 1
          if (w[i] == "--publish-all" && !(i < nw && w[i + 1] ~ /^(false|0)$/)) rep[wl[i]] = 1
          if (w[i] == "target:" && i < nw && bare_8080(w[i + 1])) rep[wl[i]] = 1
          if (w[i] == "ports:") for (k = i + 1; k <= nw; k++) if (bare_8080(w[k])) rep[wl[k]] = 1
        }
        for (j = 1; j <= nl; j++) if (lcnt[j] == 1 && bare_8080(lword[j], !litem[j])) rep[lnum[j]] = 1
      }
    }
    for (j = 1; j <= nl; j++) if (rep[lnum[j]]) printf "%s:%d: %s\n", lfile[j], lnum[j], ltext[j]
    clear_line()
  }

  BEGIN { clear_line(); pending_allow = 0; fence = 0 }

  FNR == 1 { flush(); pending_allow = 0; fence = 0 }

  {
    raw = $0
    sub(/\r$/, "", raw)
    md = FILENAME ~ /\.mdx?$/
    if (md && raw ~ /^[ \t]*(```|~~~)/) { flush(); fence = !fence; next }

    s = raw
    marker = s ~ /published-port-check: allow/
    if (md && !fence) { gsub(/``[^`]*``/, " ", s); gsub(/`[^`]*`/, " ", s) }
    gsub(/<!--.*-->/, " ", s)
    s = strip_comment(s)
    gsub(/\$\{[^}]*\}/, "VAR", s)
    gsub(/\$[A-Za-z_][A-Za-z0-9_]*/, "VAR", s)
    gsub(/\[::1\]/, "LOOP6", s)
    gsub(/["\047]/, "", s)
    gsub(/[][ \t,{}()=;&|<>`\\]+/, " ", s)

    nl++
    lfile[nl] = FILENAME; lnum[nl] = FNR; ltext[nl] = raw; lcnt[nl] = 0; lword[nl] = ""
    litem[nl] = s ~ /^[ \t]*-[ \t]/
    m = split(s, parts, " ")
    first = 1
    for (i = 1; i <= m; i++) {
      if (parts[i] == "") continue
      nw++; w[nw] = parts[i]; wl[nw] = FNR; wf[nw] = first; first = 0
      if (parts[i] != "-") { lcnt[nl]++; lword[nl] = parts[i] }
    }

    if (marker) { if (lcnt[nl] > 0 || nw > 0) self_allow = 1; else pending_allow = 1 }
    if (raw !~ /\\[ \t]*$/) flush()
  }

  END { flush() }
' $files)

if [ -n "$matches" ]; then
  printf '%s\n' "$matches"
  echo "$(printf '%s\n' "$matches" | wc -l | tr -d ' ') line(s) publish port 8080 on all interfaces. Use 127.0.0.1:8080:8080."
  exit 1
fi
echo "The shipped examples publish port 8080 on loopback only."
