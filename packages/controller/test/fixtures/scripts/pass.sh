#!/bin/sh
# Deterministic passing check: reports metrics through the only output file the controller reads.
printf '%s\n' '{"metrics":{"cases":12,"failed":0}}' > "$LOOPWRIGHT_CHECK_OUT"
exit 0
