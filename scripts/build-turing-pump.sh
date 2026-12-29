#!/usr/bin/env bash
# Builds lib/turing-pump.node on this Mac: the CFRunLoop pump the WorkBuddy
# app's Turing Shield module needs when it is called outside Electron.
#
#   bash scripts/build-turing-pump.sh
#
# Needs clang (Xcode's Command Line Tools: xcode-select --install). The output
# is this machine's only; it is not in the package's files, and `git status`
# shows it as untracked.
set -eu

here=$(cd "$(dirname "$0")/.." && pwd)
src="$here/lib/turing-pump.c"
out="$here/lib/turing-pump.node"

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
