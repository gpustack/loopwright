#!/bin/sh
# bwrap-namespace-probe: feasibility probe for `native_os` under `deviceOwnership: host`.
#
# What it measures: whether bubblewrap can create the user, pid, mount, and network namespaces,
# mount --proc / --dev, bind --ro-bind / --bind paths, chdir, and install the Stage B socket-denial
# seccomp filter through `--seccomp <fd>` under the TARGET Pod profile: non-root, ALL capabilities
# dropped, allowPrivilegeEscalation=false, RuntimeDefault seccomp, no host paths, no service account
# token (see pod.yaml). The attempts mirror buildStrictLinuxBwrapArgs
# (packages/hardware-runner/src/evaluator.ts) flag family by flag family, and the BPF program is
# byte-identical to compileStrictSocketDenySeccompBpf(arch); bwrap-namespace-probe.test.ts proves it.
#
# Output: JSON lines on stdout and in $PROBE_OUT_DIR/bwrap-probe.jsonl. Each attempt is one line:
#   {"attempt": NAME, "ok": true|false, "exit": N, "errno": "EPERM"|..., "message": "..."}
# The last line is {"attempt":"summary","ok":...,"verdict":...,"feature":...}.
# The script writes nothing outside $PROBE_OUT_DIR (an emptyDir) and $TMPDIR (an emptyDir too).
#
# Environment: PROBE_OUT_DIR (default /probe-out), PROBE_BWRAP (use this bwrap instead of searching),
# PROBE_SKIP_APT=1 (never download bwrap; fail as bwrap_unavailable when it is not installed),
# PROBE_ATTEMPT_TIMEOUT_S (default 20). `probe.sh --emit-seccomp-bpf x64|arm64` prints the raw
# classic-BPF program and exits; it is the fidelity hook the unit test uses.
#
# Outcome (verdict) and what it means for the feature:
#   namespaces_ok       Every attempt passed. bwrap runs the exact Stage A and Stage B shapes here.
#                       Stage 2 proceeds: deviceOwnership: host, sandboxBackend: native_os with
#                       probeMode: physical, hardwareProvenance.isolation: 'host_attested'.
#   namespaces_blocked  "userns-mount-proc-dev" failed: the kernel or the node's security policy
#                       (user.max_user_namespaces=0, unprivileged_userns_clone=0, AppArmor or
#                       SELinux) denies unprivileged user namespaces in this profile. native_os
#                       cannot run in the Pod. Stage 2 STOPS before any feature code; report blocked
#                       with this file as evidence.
#                       Measured (a kind cluster on a developer Linux host, not a GPU node): under
#                       this profile every attempt fails with EPERM before any namespace exists.
#                       RuntimeDefault seccomp is the PSA restricted-enforced barrier that blocks
#                       clone(CLONE_NEWUSER) with EPERM before any namespace exists. With seccomp
#                       Unconfined, namespace creation proceeds, and on Ubuntu 6.8+ with
#                       kernel.apparmor_restrict_unprivileged_userns=1, unconfined processes
#                       creating a user namespace are restricted by the host's unprivileged_userns
#                       AppArmor transition (so Variant B with appArmorProfile.type: Unconfined
#                       remained identical to Variant A: uid map EACCES, RTM_NEWADDR EPERM). A
#                       restricted Pod cannot relax seccomp to Unconfined (PodSecurity refuses it),
#                       though PSA restricted permits a node-installed Localhost seccomp profile if
#                       evaluated on a bare-metal GPU node in the future.
#   netns_blocked       User and mount namespaces work but --unshare-net fails. buildStrictLinuxBwrapArgs
#                       always emits --unshare-all, so the feature is blocked unless the lead accepts
#                       a --share-net variant (a design change: seccomp socket denial would become
#                       the only network control).
#   other_ns_blocked    User, mount, and net namespaces work, but ipc, pid, uts, or cgroup namespace
#                       creation fails. Blocked; the lead decides whether any of them can be dropped.
#   seccomp_blocked     Namespaces work but --seccomp <fd> fails: a nested filter cannot be installed
#                       under RuntimeDefault, or fd 3 is not inherited. Blocked: Stage B socket denial
#                       is a REQUIRED part of the two-stage isolation.
#   partial             An exact-shape attempt failed for another reason (bind, chdir, proc, dev,
#                       held-out visibility, host-side persistence). Read its message; treat the
#                       feature as blocked until the cause is understood.
#   bwrap_unavailable   No bwrap on PATH and the user-space bootstrap was skipped or failed.
#                       Inconclusive: re-run with an image that ships /usr/bin/bwrap (see pod.yaml).
#
# Notes:
# - The real worker negotiates bwrap only from /usr/bin/bwrap, /bin/bwrap, or /usr/local/bin/bwrap
#   (TRUSTED_BWRAP_PATHS) and runs `--unshare-all --ro-bind / / /bin/true` before every job;
#   attempt "negotiate-probe" runs exactly that command. The bootstrap below fetches a user-space
#   copy into the emptyDir so the probe measures the kernel, not the image; the controller image
#   must still ship a root-owned /usr/bin/bwrap.
# - The strict filter returns SECCOMP_RET_ERRNO | EPERM (0x00050001), so a socket() call inside
#   the sandbox is expected to fail with EPERM ("Operation not permitted"), not ENETUNREACH or
#   ECONNREFUSED. (SIGSYS / "Bad system call" would also count as socket denied if a filter killed.)
# - bwrap always creates a mount namespace; "userns-mount-proc-dev" is therefore the smallest
#   namespace set it can attempt.
set -u
umask 077

OUT="${PROBE_OUT_DIR:-/probe-out}"
BWRAP="${PROBE_BWRAP:-}"
SKIP_APT="${PROBE_SKIP_APT:-0}"
ATTEMPT_TIMEOUT="${PROBE_ATTEMPT_TIMEOUT_S:-20}"
export TMPDIR="${TMPDIR:-/tmp}"

# ---------------------------------------------------------------- helpers (classic BPF)
bpf_byte() { printf "\\$(printf '%03o' "$1")"; }

bpf_instr() { # code jt jf k  -> 8 bytes, struct sock_filter little-endian (same words as evaluator.ts)
  bpf_byte $(( $1 & 0xff )); bpf_byte $(( ($1 >> 8) & 0xff ))
  bpf_byte $(( $2 & 0xff )); bpf_byte $(( $3 & 0xff ))
  bpf_byte $(( $4 & 0xff )); bpf_byte $(( ($4 >> 8) & 0xff ))
  bpf_byte $(( ($4 >> 16) & 0xff )); bpf_byte $(( ($4 >> 24) & 0xff ))
}

emit_seccomp_bpf() { # arch -> compileStrictSocketDenySeccompBpf(arch) on stdout
  case "$1" in
    x64) audit_arch=0xc000003e; block_x32=1
      set -- 101 246 320 165 166 155 321 298 323 250 248 249 425 426 427 41 53 42 49 50 43 288 ;;
    arm64) audit_arch=0xc00000b7; block_x32=0
      set -- 117 104 294 40 39 41 280 241 282 219 217 218 425 426 427 198 199 203 200 201 202 242 ;;
    *) echo "unsupported arch: $1" >&2; return 2 ;;
  esac
  bpf_instr 0x20 0 0 4
  bpf_instr 0x15 1 0 "$audit_arch"
  bpf_instr 0x06 0 0 0x00050001
  bpf_instr 0x20 0 0 0
  if [ "$block_x32" -eq 1 ]; then bpf_instr 0x35 $(( $# + 1 )) 0 0x40000000; fi
  n=$#; i=0
  for nr in "$@"; do bpf_instr 0x15 $(( n - i )) 0 "$nr"; i=$(( i + 1 )); done
  bpf_instr 0x06 0 0 0x7fff0000
  bpf_instr 0x06 0 0 0x00050001
}

if [ "${1:-}" = "--emit-seccomp-bpf" ]; then
  emit_seccomp_bpf "${2:-}"
  exit $?
fi

# ---------------------------------------------------------------- setup
mkdir -p "$OUT" 2>/dev/null || true
LOG="$OUT/bwrap-probe.jsonl"
if ! : > "$LOG" 2>/dev/null; then
  printf '{"attempt":"probe-setup","ok":false,"errno":"EACCES","message":"PROBE_OUT_DIR is not writable: %s"}\n' "$OUT"
  exit 2
fi
case "$OUT" in
  *[[:space:]]*|*[\'\"]*)
    printf '{"attempt":"probe-setup","ok":false,"errno":"EINVAL","message":"PROBE_OUT_DIR must not contain whitespace or quotes"}\n' | tee -a "$LOG"
    exit 2
    ;;
esac

# ---------------------------------------------------------------- helpers (JSON, errno)
json_escape() {
  tr -d '\000-\037\177\200-\377' | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' | head -c 400
}

emit() { # attempt ok exit errno message
  line=$(printf '{"attempt":"%s","ok":%s,"exit":%s,"errno":"%s","message":"%s"}' \
    "$1" "$2" "$3" "$4" "$(printf '%s' "$5" | json_escape)")
  printf '%s\n' "$line" >> "$LOG"
  printf '%s\n' "$line"
}

errno_of() { # exit_code message
  case "$2" in
    *"Operation not permitted"*|*"No permissions to create"*|*"No permissions to creating"*) echo EPERM ;;
    *"Permission denied"*) echo EACCES ;;
    *"Read-only file system"*) echo EROFS ;;
    *"No such file or directory"*) echo ENOENT ;;
    *"Invalid argument"*) echo EINVAL ;;
    *"No space left on device"*) echo ENOSPC ;;
    *"Resource temporarily unavailable"*) echo EAGAIN ;;
    *"Not supported"*|*"Operation not supported"*) echo EOPNOTSUPP ;;
    *"Unexpected capabilities"*) echo ECAP ;;
    *"Bad system call"*) echo EKILLED_SIGSYS ;;
    *) if [ "$1" -eq 124 ]; then echo ETIMEOUT; else echo "EXIT$1"; fi ;;
  esac
}

status_field() { # /proc/self/status field name -> value (empty when absent)
  [ -r /proc/self/status ] || return 0
  awk -v k="$1" '$1 == k ":" { print $2; exit }' /proc/self/status 2>/dev/null
}

read_or_na() { [ -r "$1" ] && head -c 64 "$1" 2>/dev/null | tr -d '\n' || echo na; }

# ---------------------------------------------------------------- helpers (attempts)
attempt_fd3=""
attempt_stdout_note=""

run_attempt() { # name cmd args...   (timeout-wrapped; fd 3 bound to $attempt_fd3 when set)
  name="$1"; shift
  if [ -n "$attempt_fd3" ] && [ ! -f "$attempt_fd3" ]; then
    attempt_fd3=""
    emit "$name" false 1 ENOENT "seccomp filter file missing: the strict filter was not compiled for this architecture"
    return 1
  fi
  if [ -n "$attempt_fd3" ]; then
    timeout "$ATTEMPT_TIMEOUT" "$@" 3<"$attempt_fd3" >"$OUT/$name.stdout" 2>"$OUT/$name.stderr"
    rc=$?
  else
    timeout "$ATTEMPT_TIMEOUT" "$@" >"$OUT/$name.stdout" 2>"$OUT/$name.stderr"
    rc=$?
  fi
  attempt_fd3=""
  err_note=$(head -c 300 "$OUT/$name.stderr" 2>/dev/null | tr '\n' ' ' | sed -e 's/  */ /g' -e 's/^ //' -e 's/ $//')
  out_note=$(head -n 1 "$OUT/$name.stdout" 2>/dev/null | head -c 120)
  msg="$err_note"
  if [ -n "$out_note" ]; then
    if [ -n "$msg" ]; then msg="$msg | $out_note"; else msg="$out_note"; fi
  fi
  if [ -n "$attempt_stdout_note" ]; then msg="$msg [$attempt_stdout_note]"; attempt_stdout_note=""; fi
  if [ "$rc" -eq 0 ]; then ok=true; errno=-; else ok=false; errno=$(errno_of "$rc" "$err_note"); fi
  emit "$name" "$ok" "$rc" "$errno" "$msg"
  [ "$rc" -eq 0 ]
}

attempt_ok() { grep -q "\"attempt\":\"$1\",\"ok\":true" "$LOG"; }

bootstrap_apt() { # user-space bubblewrap + libcap2 into the emptyDir (needs egress to deb.debian.org)
  APT="$OUT/apt"; ROOT="$OUT/root"
  mkdir -p "$APT/lists/partial" "$APT/cache/archives/partial" "$APT/deb" "$ROOT" \
    || { emit bootstrap false 1 EIO "cannot create $APT or $ROOT"; return 1; }
  HOME="$OUT"; export HOME
  APT_OPTS="-o Dir::State::lists=$APT/lists -o Dir::Cache=$APT/cache -o Dir::Cache::pkgcache= -o Dir::Cache::srcpkgcache= -o Debug::NoLocking=1 -o APT::Get::List-Cleanup=0 -o Acquire::Retries=1"
  if ! apt-get $APT_OPTS update >"$OUT/apt-update.log" 2>&1; then
    emit bootstrap false 1 ENETUNREACH "apt-get update failed (egress to deb.debian.org is required, or re-run with an image that ships /usr/bin/bwrap); see apt-update.log"
    return 1
  fi
  if ! (cd "$APT/deb" && apt-get $APT_OPTS download bubblewrap libcap2 >"$OUT/apt-download.log" 2>&1); then
    emit bootstrap false 1 ENETUNREACH "apt-get download failed; see apt-download.log"
    return 1
  fi
  for deb in "$APT/deb"/*.deb; do
    [ -f "$deb" ] || continue
    dpkg-deb -x "$deb" "$ROOT" || { emit bootstrap false 1 EIO "dpkg-deb -x failed for ${deb##*/}"; return 1; }
  done
  BWRAP="$ROOT/usr/bin/bwrap"
  [ -x "$BWRAP" ] || { emit bootstrap false 1 ENOENT "bwrap missing after extraction"; return 1; }
  libdir=$(dirname "$(find "$ROOT/usr/lib" -name 'libcap.so.2*' 2>/dev/null | head -n 1)")
  if [ -n "$libdir" ] && [ -d "$libdir" ]; then
    LD_LIBRARY_PATH="$libdir${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"; export LD_LIBRARY_PATH
  fi
  emit bootstrap true 0 - "fetched bubblewrap and libcap2 into the emptyDir (user-space copy; the controller image must ship a root-owned /usr/bin/bwrap)"
}

# ---------------------------------------------------------------- context
ARCH="$(uname -m)"; KERNEL="$(uname -r)"
BWRAP_ARCH=""
case "$ARCH" in x86_64) BWRAP_ARCH=x64 ;; aarch64|arm64) BWRAP_ARCH=arm64 ;; esac
# Landlock ABI is queried via landlock_create_ruleset(NULL, 0, LANDLOCK_CREATE_RULESET_VERSION) syscall, not sysfs.
printf '{"attempt":"context","ok":true,"uid":%s,"gid":%s,"arch":"%s","kernel":"%s","bwrap_arch":"%s","cap_eff":"%s","cap_bnd":"%s","no_new_privs":"%s","seccomp":"%s","seccomp_filters":"%s","userns_max":"%s","unprivileged_userns_clone":"%s","apparmor_restrict_userns":"%s","apparmor_profile":"%s","lsm":"%s","selinuxfs":"%s","landlock_abi":"%s","bwrap":"%s","bwrap_version":"%s"}\n' \
  "$(id -u)" "$(id -g)" "$ARCH" "$KERNEL" "$BWRAP_ARCH" \
  "$(status_field CapEff)" "$(status_field CapBnd)" "$(status_field NoNewPrivs)" \
  "$(status_field Seccomp)" "$(status_field Seccomp_filters)" \
  "$(read_or_na /proc/sys/user/max_user_namespaces)" \
  "$(read_or_na /proc/sys/kernel/unprivileged_userns_clone)" \
  "$(read_or_na /proc/sys/kernel/apparmor_restrict_unprivileged_userns)" \
  "$(read_or_na /proc/self/attr/current)" \
  "$(read_or_na /sys/kernel/security/lsm)" \
  "$([ -d /sys/fs/selinux ] && echo present || echo absent)" \
  "unprobed" \
  "pending" "pending" | tee -a "$LOG"

# ---------------------------------------------------------------- bwrap
if [ -z "$BWRAP" ]; then
  if command -v bwrap >/dev/null 2>&1; then
    BWRAP="$(command -v bwrap)"
  elif [ "$SKIP_APT" = "1" ]; then
    emit bwrap-unavailable false 1 ENOENT "no bwrap on PATH and PROBE_SKIP_APT=1"
    emit summary false 0 ENOENT "verdict=bwrap_unavailable feature=inconclusive: re-run with an image that ships /usr/bin/bwrap (see pod.yaml)"
    exit 0
  else
    bootstrap_apt || { emit summary false 1 ENOENT "verdict=bwrap_unavailable feature=inconclusive: bootstrap failed; read the bootstrap line"; exit 0; }
  fi
fi
if [ ! -x "$BWRAP" ]; then
  emit bwrap-unavailable false 1 ENOENT "bwrap is not executable: $BWRAP"
  emit summary false 1 ENOENT "verdict=bwrap_unavailable feature=inconclusive: install bubblewrap or point PROBE_BWRAP at it"
  exit 0
fi
BWRAP_VERSION="$("$BWRAP" --version 2>&1 | head -n 1)"
emit bwrap-found true 0 - "path=$BWRAP version=$BWRAP_VERSION"

# ---------------------------------------------------------------- fixtures (all inside $OUT)
CAND="$OUT/candidate"; A_OUT="$OUT/stage-a-out"; SCR="$OUT/scratch"; WL="$OUT/workload"; TC="$OUT/toolchain"
mkdir -p "$CAND" "$A_OUT" "$SCR" "$WL" "$TC/bin"
printf '#!/bin/sh\necho stage-a\n' > "$CAND/build.sh"; chmod 0755 "$CAND/build.sh"
printf '// kernel\n' > "$CAND/kernel.cu"
printf 'GOLDEN\n' > "$WL/secret-golden.bin"; chmod 0400 "$WL/secret-golden.bin"
printf '#!/bin/sh\necho evaluate\n' > "$WL/evaluate.sh"; chmod 0555 "$WL/evaluate.sh"
printf '#!/bin/sh\n' > "$TC/bin/toolchain-stub"; chmod 0755 "$TC/bin/toolchain-stub"
CAND_BEFORE="$(sha256sum "$CAND/build.sh" "$CAND/kernel.cu" 2>/dev/null)"

{ bpf_instr 0x06 0 0 0x7fff0000; } > "$OUT/seccomp-allowall.bpf"
if [ -n "$BWRAP_ARCH" ]; then
  emit_seccomp_bpf "$BWRAP_ARCH" > "$OUT/seccomp-strict.bpf" || emit seccomp-bpf false 1 EINVAL "cannot compile the strict filter for $ARCH"
else
  emit seccomp-bpf false 1 EINVAL "unsupported architecture $ARCH: the evaluator cannot run native_os here either"
fi

# Same flag families as buildStrictLinuxBwrapArgs (narrow /usr subpaths and optional system ro-binds).
COMMON="--unshare-all --unshare-pid --die-with-parent --new-session --tmpfs / --proc /proc --dev /dev --tmpfs /tmp"
RO_BINDS=""
for p in /usr/bin /usr/sbin /usr/lib /usr/lib32 /usr/lib64 /usr/libexec /usr/include /usr/share \
  /usr/x86_64-linux-gnu /usr/aarch64-linux-gnu /usr/local/bin /usr/local/lib /usr/local/lib64 /usr/local/include \
  /bin /sbin /lib /lib32 /lib64 /etc/ld.so.cache /etc/ld.so.conf /etc/ld.so.conf.d /etc/alternatives \
  /etc/ssl/openssl.cnf /etc/ssl/certs /etc/ca-certificates /etc/pki/ca-trust /etc/pki/tls/certs \
  /etc/pki/tls/cacerts /etc/pki/tls/openssl.cnf; do
  RO_BINDS="$RO_BINDS --ro-bind-try $p $p"
done
SETENV="--clearenv --setenv HOME $SCR --setenv TMPDIR $SCR --setenv PATH /usr/local/bin:/usr/bin:/bin --setenv LANG C.UTF-8 --setenv TERM dumb"

INNER_SOCKET='s="$({ (exec 3<>/dev/tcp/127.0.0.1/9) 2>&1; echo "rc=$?"; } 2>&1 | tr "\n" " ")"
case "$s" in
  *"not permitted"*) sock=EPERM ;;
  *"Bad system call"*|*"rc=159"*) sock=SIGSYS ;;
  *"Network is unreachable"*) sock=ENETUNREACH ;;
  *"Connection refused"*) sock=ECONNREFUSED ;;
  *) sock="other:${s:0:80}" ;;
esac
case "$sock" in
  EPERM|SIGSYS) echo "ok socket_denied=$sock"; exit 0 ;;
  *) echo "socket_not_denied=$sock"; exit 16 ;;
esac'
INNER_A='c="$1"; o="$2"; w="$3"; expect="$4"
[ -r "$c/build.sh" ] || { echo "cand_unreadable"; exit 10; }
[ -w "$o" ] || { echo "out_not_writable"; exit 11; }
echo probe > "$o/stage-a-write" 2>/dev/null || { echo "out_write_failed"; exit 11; }
[ -r /proc/self/status ] || { echo "proc_missing"; exit 12; }
[ -c /dev/null ] || { echo "dev_null_missing"; exit 13; }
[ "$(pwd)" = "$expect" ] || { echo "cwd_mismatch:$(pwd)"; exit 14; }
[ -e "$w/secret-golden.bin" ] && { echo "held_out_visible_in_stage_a"; exit 15; }
'"$INNER_SOCKET"
INNER_B='o="$1"; w="$2"; s="$3"; c="$4"
[ -r "$o/stage-a-write" ] || { echo "stage_a_out_unreadable"; exit 20; }
{ echo x > "$o/stage-b-write"; } 2>/dev/null && { echo "stage_a_out_writable"; exit 21; }
[ -r "$w/secret-golden.bin" ] || { echo "workload_unreadable"; exit 22; }
[ -w "$s" ] || { echo "scratch_not_writable"; exit 23; }
[ -e "$c/build.sh" ] && { echo "candidate_visible_in_stage_b"; exit 24; }
'"$INNER_SOCKET"

# ---------------------------------------------------------------- attempts (each recorded separately)
# 1. Exactly what negotiateSandboxBackend runs before every native_os job.
run_attempt negotiate-probe "$BWRAP" --unshare-all --ro-bind / / /bin/true
# 2. Disambiguate: which member of --unshare-all fails, if any.
run_attempt unshare-all-share-net "$BWRAP" --unshare-all --share-net --ro-bind / / /bin/true
# 3. The smallest namespace set bwrap can attempt (it always creates a mount namespace).
run_attempt userns-mount-proc-dev "$BWRAP" --unshare-user --ro-bind / / --proc /proc --dev /dev /bin/true
# 4. fd 3 + nested seccomp mechanism with a one-instruction allow-all filter.
attempt_fd3="$OUT/seccomp-allowall.bpf"
run_attempt seccomp-fd3-allowall "$BWRAP" --unshare-all --ro-bind / / --seccomp 3 -- /bin/true
# 5. The strict Stage B socket-denial filter must at least load.
attempt_fd3="$OUT/seccomp-strict.bpf"
run_attempt seccomp-fd3-strict "$BWRAP" --unshare-all --ro-bind / / --seccomp 3 -- /bin/true
# 6. Stage A exact shape: candidate ro, stage-a-out rw, scratch rw, no held-out workload, sockets denied.
attempt_fd3="$OUT/seccomp-strict.bpf"
run_attempt stage-a-exact-shape "$BWRAP" $COMMON $RO_BINDS --ro-bind "$TC" "$TC" --ro-bind "$CAND" "$CAND" \
  --bind "$A_OUT" "$A_OUT" --bind "$SCR" "$SCR" --chdir "$CAND" $SETENV --seccomp 3 -- \
  /bin/bash -c "$INNER_A" bwrap-probe "$CAND" "$A_OUT" "$WL" "$CAND"
# 7. Stage B exact shape: stage-a-out ro, held-out snapshot ro, scratch rw, no candidate, sockets denied.
attempt_fd3="$OUT/seccomp-strict.bpf"
run_attempt stage-b-exact-shape "$BWRAP" $COMMON $RO_BINDS --ro-bind "$TC" "$TC" --ro-bind "$A_OUT" "$A_OUT" \
  --ro-bind "$WL" "$WL" --bind "$SCR" "$SCR" --chdir "$SCR" $SETENV --seccomp 3 -- \
  /bin/bash -c "$INNER_B" bwrap-probe "$A_OUT" "$WL" "$SCR" "$CAND"

# Host-side facts the sandbox cannot report about itself.
a_ok=false
if [ -f "$A_OUT/stage-a-write" ] && [ "$(sha256sum "$CAND/build.sh" "$CAND/kernel.cu" 2>/dev/null)" = "$CAND_BEFORE" ] && [ ! -e "$CAND/stage-a-write" ]; then a_ok=true; fi
if [ "$a_ok" = true ]; then
  emit stage-a-host-checks true 0 - "stage-a-out bind persisted the write; candidate tree unchanged"
else
  emit stage-a-host-checks false 1 EINVAL "stage-a-out bind did not persist the write, or the candidate tree changed"
fi
b_ok=false
if [ ! -e "$A_OUT/stage-b-write" ] && [ -f "$A_OUT/stage-a-write" ] && [ ! -w "$WL/secret-golden.bin" ]; then b_ok=true; fi
if [ "$b_ok" = true ]; then
  emit stage-b-host-checks true 0 - "stage-a-out stayed read-only under Stage B; workload snapshot untouched"
else
  emit stage-b-host-checks false 1 EINVAL "Stage B wrote into stage-a-out or the workload snapshot changed"
fi

# ---------------------------------------------------------------- summary
verdict=""; feature="stop"
if attempt_ok userns-mount-proc-dev; then
  if attempt_ok negotiate-probe && attempt_ok seccomp-fd3-allowall && attempt_ok seccomp-fd3-strict \
    && attempt_ok stage-a-exact-shape && attempt_ok stage-a-host-checks \
    && attempt_ok stage-b-exact-shape && attempt_ok stage-b-host-checks; then
    verdict="namespaces_ok"; feature="proceed"
  elif ! attempt_ok negotiate-probe; then
    if attempt_ok unshare-all-share-net; then verdict="netns_blocked"; feature="lead-decides"; else verdict="other_ns_blocked"; feature="lead-decides"; fi
  elif ! attempt_ok seccomp-fd3-allowall || ! attempt_ok seccomp-fd3-strict; then
    verdict="seccomp_blocked"
  else
    verdict="partial"; feature="lead-decides"
  fi
else
  verdict="namespaces_blocked"
fi
if [ "$feature" = proceed ]; then ok=true; else ok=false; fi
emit summary "$ok" 0 - "verdict=$verdict feature=$feature"
