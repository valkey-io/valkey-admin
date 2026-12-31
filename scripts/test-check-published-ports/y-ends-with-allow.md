# A file that ends with an allow comment

The comment must not pass to the next file. The test runner checks all the
files in one run, in name order, so `z-first-line.yml` follows this file. Its
first line is a bad mapping, which the check must report.

# (published-port-check: allow)
