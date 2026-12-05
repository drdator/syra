#!/bin/sh
# Build the Rust engine (../rust) as a static library for iOS devices and for the simulator, and
# wrap the two as Engine/SyraEngine.xcframework, which the Xcode project links.
#
# Needs the Rust toolchain with the iOS targets:
#   rustup target add aarch64-apple-ios aarch64-apple-ios-sim
set -eu

here="$(cd "$(dirname "$0")" && pwd)"
rust="$here/../rust"
target="$rust/target/ios"
out="$here/Engine/SyraEngine.xcframework"

export IPHONEOS_DEPLOYMENT_TARGET=16.0
CARGO_TARGET_DIR="$target" cargo build --release --manifest-path "$rust/Cargo.toml" \
  --target aarch64-apple-ios --target aarch64-apple-ios-sim

rm -rf "$out"
mkdir -p "$here/Engine"
xcodebuild -create-xcframework \
  -library "$target/aarch64-apple-ios/release/libsyra_engine.a" -headers "$rust/include" \
  -library "$target/aarch64-apple-ios-sim/release/libsyra_engine.a" -headers "$rust/include" \
  -output "$out"
