#!/usr/bin/env bash
# 生成 Windows x64 部署包：dist/FlowFlowBoard-v版本-win-x64.zip
set -euo pipefail
NODE_VERSION=v24.24.0
cd "$(dirname "$0")/.."
VERSION=$(sed -n 's/.*"version": "\(.*\)".*/\1/p' package.json)
CACHE=.cache/$NODE_VERSION
BASE=https://nodejs.org/dist/$NODE_VERSION
mkdir -p "$CACHE/win-x64"
curl -sSf "$BASE/SHASUMS256.txt" -o "$CACHE/SHASUMS256.txt"
[ -f "$CACHE/win-x64/node.exe" ] || curl -sSf "$BASE/win-x64/node.exe" -o "$CACHE/win-x64/node.exe"
(cd "$CACHE" && grep ' win-x64/node.exe$' SHASUMS256.txt | sha256sum -c -)
[ -f "$CACHE/LICENSE" ] || curl -sSf "https://raw.githubusercontent.com/nodejs/node/$NODE_VERSION/LICENSE" -o "$CACHE/LICENSE"

OUT=dist/stage
rm -rf "$OUT"
mkdir -p "$OUT/runtime"
cp -r app start.bat config.json package.json README.md "$OUT/"
cp "$CACHE/win-x64/node.exe" "$OUT/runtime/node.exe"
cp "$CACHE/LICENSE" "$OUT/runtime/LICENSE-node.txt"
ZIP=FlowFlowBoard-v$VERSION-win-x64.zip
rm -f "dist/$ZIP"
(cd "$OUT" && zip -qr -9 "../$ZIP" .)
rm -rf "$OUT"
ls -lh "dist/$ZIP"
