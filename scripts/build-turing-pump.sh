#!/usr/bin/env bash
# Builds lib/turing-pump.node on this Mac: the CFRunLoop pump the WorkBuddy
# app's Turing Shield module needs when it is called outside Electron.
#
#   bash scripts/build-turing-pump.sh                 # beside this worker
#   bash scripts/build-turing-pump.sh -o /path/to.node # custom location
#
# Needs clang (Xcode's Command Line Tools: xcode-select --install). The output
# is this machine's only. When magpie runs an installed copy of the plugin,
# build inside that installed directory (or point WORKBUDDY_DEVICE_TOKEN_PUMP
# at the file you built): a pump built in a source checkout is not loaded.
set -eu

here=$(cd "$(dirname "$0")/.." && pwd)
src="$here/lib/turing-pump.c"
out="${WORKBUDDY_DEVICE_TOKEN_PUMP:-$here/lib/turing-pump.node}"

while [ "$#" -gt 0 ]; do
  case "$1" in
    -o|--output)
      [ "$#" -ge 2 ] || { echo "turing-pump: $1 needs a path" >&2; exit 2; }
      out="$2"
      shift 2
      ;;
    *) echo "turing-pump: unknown option $1" >&2; exit 2 ;;
  esac
done

if [ "$(uname -s)" != "Darwin" ]; then
  echo "turing-pump: macOS only (this is $(uname -s)); nothing built" >&2
  exit 1
fi
if ! command -v clang >/dev/null 2>&1; then
  echo "turing-pump: clang not found; run: xcode-select --install" >&2
  exit 1
fi

clang -O2 -dynamiclib -undefined dynamic_lookup \
  -framework CoreFoundation \
  -o "$out" "$src"

echo "turing-pump: built $out"
if [ "$out" != "$here/lib/turing-pump.node" ]; then
  echo "turing-pump: set WORKBUDDY_DEVICE_TOKEN_PUMP=$out in magpie's environment to use it"
fi
