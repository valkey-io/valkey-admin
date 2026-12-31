#!/bin/sh
# Test scripts/check-published-ports.sh against the case files in
# scripts/test-check-published-ports/.
#
# A line that the check must report ends with the marker "expect: report".
# For each case file, the check must report each marked line and no other
# line. It must exit 1 when the file has a marked line, and 0 when it has
# none. Each file is also checked as a CRLF copy, which must give the same
# result. A last run checks all the files together, so a state that leaks
# from one file to the next is found.
#
# Usage: sh scripts/test-check-published-ports.sh
# Exits 1 and prints the difference when a test fails.
set -eu

root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"

dir=scripts/test-check-published-ports
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

failures=0

# run_check <file...>: the reported file:line pairs go to $tmp/actual, the
# exit status to $status.
run_check() {
  set +e
  sh scripts/check-published-ports.sh "$@" > "$tmp/out" 2>&1
  status=$?
  set -e
  grep -E '^[^ ]+:[0-9]+: ' "$tmp/out" | cut -d: -f1,2 | sort > "$tmp/actual" || true
}

# expect <name> <expected-file> <expected-status> <file...>
expect() {
  name=$1 expected=$2 want=$3
  shift 3
  run_check "$@"
  if diff -u "$expected" "$tmp/actual" > "$tmp/diff" && [ "$status" = "$want" ]; then
    echo "ok   $name ($(wc -l < "$expected" | tr -d ' ') reported, exit $status)"
  else
    echo "FAIL $name (exit $status, expected $want; - not reported, + reported but not expected):"
    sed -n '3,$p' "$tmp/diff" | grep '^[-+]' || true
    failures=$((failures + 1))
  fi
}

for f in "$dir"/*; do
  { grep -n 'expect: report' "$f" || true; } | cut -d: -f1 | sed "s|^|$f:|" | sort > "$tmp/expected"
  if [ -s "$tmp/expected" ]; then want=1; else want=0; fi
  expect "$f" "$tmp/expected" "$want" "$f"

  # The same file with CRLF line endings, under the same name in another
  # directory.
  crlf="$tmp/crlf/$f"
  mkdir -p "$(dirname "$crlf")"
  awk '{ printf "%s\r\n", $0 }' "$f" > "$crlf"
  sed "s|^$f:|$crlf:|" "$tmp/expected" > "$tmp/expected-crlf"
  expect "$f (CRLF)" "$tmp/expected-crlf" "$want" "$crlf"
done

for f in "$dir"/*; do
  { grep -n 'expect: report' "$f" || true; } | cut -d: -f1 | sed "s|^|$f:|"
done | sort > "$tmp/expected-all"
expect "all files in one run" "$tmp/expected-all" 1 "$dir"/*

# The check must fail when it has no file to read.
empty="$tmp/empty"
mkdir -p "$empty/scripts" "$empty/examples" "$empty/docs-site/src/content/docs"
cp scripts/check-published-ports.sh "$empty/scripts/"
if sh "$empty/scripts/check-published-ports.sh" > /dev/null 2>&1; then
  echo "FAIL a tree with no file passes"
  failures=$((failures + 1))
else
  echo "ok   a tree with no file fails"
fi

if [ "$failures" -gt 0 ]; then
  echo "$failures test(s) failed."
  exit 1
fi
echo "All tests of check-published-ports.sh passed."
