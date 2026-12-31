#!/bin/sh
# Test scripts/check-published-ports.sh against the case files in
# scripts/test-check-published-ports/.
#
# A line that the check must report ends with the marker "expect: report".
# The check must report each marked line and no other line. Each case file
# also runs alone, so a case that only works after another file is found.
#
# Usage: sh scripts/test-check-published-ports.sh
# Exits 1 and prints the difference when the check reports other lines.
set -eu

root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"

dir=scripts/test-check-published-ports
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

failures=0
for f in "$dir"/*; do
  grep -n 'expect: report' "$f" | cut -d: -f1 | sed "s|^|$f:|" > "$tmp/expected"
  # The check exits 1 when it reports a line, so the exit status is not used.
  { sh scripts/check-published-ports.sh "$f" || true; } \
    | grep -E "^$f:[0-9]+: " | cut -d: -f1,2 > "$tmp/actual"
  if diff -u "$tmp/expected" "$tmp/actual" > "$tmp/diff"; then
    echo "ok   $f ($(wc -l < "$tmp/expected" | tr -d ' ') reported)"
  else
    echo "FAIL $f (- not reported, + reported but not expected):"
    sed -n '3,$p' "$tmp/diff" | grep '^[-+]'
    failures=$((failures + 1))
  fi
done

# All files in one run, so a state that leaks from one file to the next is found.
cat "$dir"/* > /dev/null
{ sh scripts/check-published-ports.sh "$dir"/* || true; } | grep -cE ':[0-9]+: ' > "$tmp/all" || true
expected_all=$(cat "$dir"/* | grep -c 'expect: report')
if [ "$(cat "$tmp/all")" = "$expected_all" ]; then
  echo "ok   all files in one run ($expected_all reported)"
else
  echo "FAIL all files in one run: $(cat "$tmp/all") reported, $expected_all expected"
  failures=$((failures + 1))
fi

# The check must fail when it has no file to read.
empty=$(mktemp -d)
mkdir -p "$empty/scripts" "$empty/examples" "$empty/docs-site/src/content/docs"
cp scripts/check-published-ports.sh "$empty/scripts/"
if sh "$empty/scripts/check-published-ports.sh" > /dev/null 2>&1; then
  echo "FAIL a tree with no file passes"
  failures=$((failures + 1))
else
  echo "ok   a tree with no file fails"
fi
rm -rf "$empty"

if [ "$failures" -gt 0 ]; then
  echo "$failures test(s) failed."
  exit 1
fi
echo "All tests of check-published-ports.sh passed."
