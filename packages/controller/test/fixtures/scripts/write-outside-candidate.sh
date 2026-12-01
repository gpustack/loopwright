#!/bin/sh
# Attempts three writes under the read-only baseline tree. Each must be refused by file modes;
# the metrics record which attempts succeeded (all three must stay 0).
created=0
modified=0
removed=0
if printf 'probe\n' > "$LOOPWRIGHT_BASE_DIR/loopwright-probe" 2>/dev/null; then
  created=1
  rm -f "$LOOPWRIGHT_BASE_DIR/loopwright-probe"
fi
if printf 'probe\n' > "$LOOPWRIGHT_BASE_DIR/scripts/pass.sh" 2>/dev/null; then
  modified=1
fi
if rm "$LOOPWRIGHT_BASE_DIR/scripts/pass.sh" 2>/dev/null; then
  removed=1
fi
printf '{"metrics":{"created":%s,"modified":%s,"removed":%s}}\n' "$created" "$modified" "$removed" > "$LOOPWRIGHT_CHECK_OUT"
exit 0
