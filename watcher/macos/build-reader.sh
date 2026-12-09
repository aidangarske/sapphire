#!/bin/sh
set -eu
src=$(cd "$(dirname "$0")" && pwd)
dest=${1:-"$HOME/.local/share/sapphire/jenkins/Sapphire Jenkins Reader.app"}
mkdir -p "$(dirname "$dest")"
tmp=$(mktemp -d "$(dirname "$dest")/.reader.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
bundle="$tmp/Reader.app"
mkdir -p "$bundle/Contents/MacOS"
cp "$src/Info.plist" "$bundle/Contents/"
swiftc -O -module-cache-path "${TMPDIR:-/tmp}/sapphire-swift-cache" "$src/ReadJenkins.swift" -o "$bundle/Contents/MacOS/ReadJenkins"
codesign --force --sign - --identifier local.sapphire.jenkins "$bundle"
mkdir -p "$dest/Contents/MacOS"
cp "$bundle/Contents/Info.plist" "$dest/Contents/"
mv -f "$bundle/Contents/MacOS/ReadJenkins" "$dest/Contents/MacOS/"
codesign --force --sign - --identifier local.sapphire.jenkins "$dest"
