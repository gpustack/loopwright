#!/bin/sh
# Runs past any timeoutMs with a background sibling in the same process group, so the controller must kill the whole group.
( exec sleep 3600 ) &
exec sleep 3600
