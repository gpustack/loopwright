#!/bin/sh
# Deterministic failing check: names the reason on stderr and returns a detail for the author.
echo 'forge-evaluate: 2 of 12 cases failed' >&2
printf '%s\n' '{"detail":"case 7: expected 42, got 41"}' > "$LOOPWRIGHT_CHECK_OUT"
exit 1
