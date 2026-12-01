#!/usr/bin/env bash
# Builds the native room core (crates/native-core) as the wasm module @irtio/room ships, into
# packages/room/wasm/native.wasm. Needs the wasm32-unknown-unknown target; runs wasm-opt when
# it's installed. @irtio/room's build runs it.
set -euo pipefail
cd "$(dirname "$0")/.."

cargo build --locked --profile wasm --target wasm32-unknown-unknown -p irt-native-core
built="${CARGO_TARGET_DIR:-target}/wasm32-unknown-unknown/wasm/irt_native_core.wasm"
out=packages/room/wasm/native.wasm
mkdir -p "$(dirname "$out")"
if command -v wasm-opt >/dev/null; then
  wasm-opt -Oz --strip-debug "$built" -o "$out"
else
  cp "$built" "$out"
fi
