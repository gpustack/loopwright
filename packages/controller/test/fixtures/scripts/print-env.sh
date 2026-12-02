#!/bin/sh
# Writes the child environment to $LOOPWRIGHT_CHECK_OUT as `detail`, one NAME=VALUE per line, sorted.
# shortcut: escapes only backslash and quote; the contract's values (paths, identifiers) carry no control characters.
{
  printf '%s' '{"detail":"'
  env | LC_ALL=C sort | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' | sed -e 's/$/\\n/' | tr -d '\n'
  printf '%s' '"}'
} > "$LOOPWRIGHT_CHECK_OUT"
exit 0
