#!/usr/bin/env bash
set -euo pipefail

REPO="${SAPPHIRE_REPO:-aidangarske/sapphire}"
VERSION="${SAPPHIRE_VERSION:-latest}"
INSTALL_DIR="${SAPPHIRE_INSTALL_DIR:-}"
FROM_SOURCE="${SAPPHIRE_FROM_SOURCE:-0}"

if [ -t 1 ]; then
  C_INFO=$'\033[34m'; C_WARN=$'\033[33m'; C_ERR=$'\033[31m'; C_OK=$'\033[32m'; C_OFF=$'\033[0m'
else
  C_INFO=""; C_WARN=""; C_ERR=""; C_OK=""; C_OFF=""
fi

say()  { printf '%s::%s %s\n' "$C_INFO" "$C_OFF" "$*"; }
warn() { printf '%s!!%s %s\n' "$C_WARN" "$C_OFF" "$*" >&2; }
die()  { printf '%sxx%s %s\n' "$C_ERR" "$C_OFF" "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
sapphire installer

usage:
  curl -fsSL https://raw.githubusercontent.com/aidangarske/sapphire/main/install.sh | bash
  ./install.sh [options]

options:
  --dir <path>       install here instead of /usr/local/bin (or ~/.local/bin)
  --version <tag>    install a specific release tag (default: latest)
  --main             build the latest main branch instead of the last release
  --from-source      same as --main
  -h, --help         show this help

env: SAPPHIRE_INSTALL_DIR, SAPPHIRE_VERSION, SAPPHIRE_FROM_SOURCE, SAPPHIRE_REPO
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --dir) INSTALL_DIR="${2:-}"; [ -n "$INSTALL_DIR" ] || die "--dir needs a path"; shift 2 ;;
    --dir=*) INSTALL_DIR="${1#*=}"; shift ;;
    --version) VERSION="${2:-}"; [ -n "$VERSION" ] || die "--version needs a tag"; shift 2 ;;
    --version=*) VERSION="${1#*=}"; shift ;;
    --from-source|--main|--edge) FROM_SOURCE=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown option: $1 (try --help)" ;;
  esac
done

command -v curl >/dev/null 2>&1 || die "curl is required"

case "$(uname -s)" in
  Darwin) OS=macos ;;
  Linux)  OS=linux ;;
  *) die "unsupported OS: $(uname -s). Windows: download sapphire-windows-x64.exe from https://github.com/$REPO/releases" ;;
esac

case "$(uname -m)" in
  arm64|aarch64) ARCH=arm64 ;;
  x86_64|amd64)  ARCH=x64 ;;
  *) die "unsupported architecture: $(uname -m)" ;;
esac

PLATFORM="$OS-$ARCH"
[ "$OS-$ARCH" = "macos-arm64" ] || [ "$OS-$ARCH" = "macos-x64" ] || \
[ "$OS-$ARCH" = "linux-x64" ]   || [ "$OS-$ARCH" = "linux-arm64" ] || \
  die "no build for $PLATFORM"

SCRIPT_DIR=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
STAGED="$TMP/sapphire"

pick_install_dir() {
  if [ -n "$INSTALL_DIR" ]; then printf '%s\n' "$INSTALL_DIR"; return; fi
  if [ -w /usr/local/bin ]; then printf '%s\n' /usr/local/bin; return; fi
  if [ -d /usr/local/bin ] && command -v sudo >/dev/null 2>&1; then printf '%s\n' /usr/local/bin; return; fi
  printf '%s\n' "$HOME/.local/bin"
}

download_release() {
  local url
  if [ "$VERSION" = latest ]; then
    url="https://github.com/$REPO/releases/latest/download/sapphire-$PLATFORM"
  else
    url="https://github.com/$REPO/releases/download/$VERSION/sapphire-$PLATFORM"
  fi
  say "downloading sapphire-$PLATFORM ($VERSION)"
  curl -fsSL --retry 2 -o "$STAGED" "$url" 2>/dev/null
}

ensure_bun() {
  if command -v bun >/dev/null 2>&1; then BUN="$(command -v bun)"; return; fi
  if [ -x "$HOME/.bun/bin/bun" ]; then BUN="$HOME/.bun/bin/bun"; return; fi
  say "installing Bun (needed to build from source)"
  curl -fsSL https://bun.sh/install | bash >/dev/null 2>&1 || die "Bun install failed — see https://bun.sh"
  [ -x "$HOME/.bun/bin/bun" ] || die "Bun not found at ~/.bun/bin/bun after install"
  BUN="$HOME/.bun/bin/bun"
}

build_from_source() {
  local srcdir
  ensure_bun
  if [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/src/index.ts" ] && [ -f "$SCRIPT_DIR/package.json" ]; then
    srcdir="$SCRIPT_DIR"
  else
    command -v git >/dev/null 2>&1 || die "git is required to build from source"
    srcdir="$TMP/src"
    say "cloning $REPO"
    git clone --depth 1 "https://github.com/$REPO.git" "$srcdir" >/dev/null 2>&1 || die "clone failed"
  fi
  local commit
  commit="$( (cd "$srcdir" && git rev-parse --short=7 HEAD) 2>/dev/null || echo "")"
  say "building from source ($srcdir${commit:+ @ $commit})"
  ( cd "$srcdir" && "$BUN" install --silent >/dev/null && \
    SAPPHIRE_CHANNEL=main SAPPHIRE_COMMIT="$commit" PATH="$(dirname "$BUN"):$PATH" \
      bash scripts/build.sh "$STAGED" >/dev/null ) || die "build failed"
}

if [ "$FROM_SOURCE" = 1 ]; then
  build_from_source
elif ! download_release; then
  warn "no published binary for $PLATFORM at $VERSION — building from source instead"
  build_from_source
fi

[ -s "$STAGED" ] || die "nothing to install"
chmod +x "$STAGED"
# curl-fetched files aren't quarantined, but a browser download reused here would be.
if [ "$OS" = macos ]; then
  xattr -dr com.apple.quarantine "$STAGED" 2>/dev/null || true
fi

DEST_DIR="$(pick_install_dir)"
DEST="$DEST_DIR/sapphire"
if ! mkdir -p "$DEST_DIR" 2>/dev/null; then
  sudo mkdir -p "$DEST_DIR" || die "cannot create $DEST_DIR"
fi

if [ -w "$DEST_DIR" ]; then
  mv -f "$STAGED" "$DEST"
else
  say "installing to $DEST (sudo)"
  sudo mv -f "$STAGED" "$DEST" || die "cannot write $DEST"
  sudo chmod +x "$DEST"
fi

VER="$("$DEST" --version 2>/dev/null || true)"
[ -n "$VER" ] || die "installed $DEST but it did not run"

printf '%s✓%s installed %s -> %s\n' "$C_OK" "$C_OFF" "$VER" "$DEST"
case ":$PATH:" in
  *":$DEST_DIR:"*) say "run: sapphire" ;;
  *) warn "$DEST_DIR is not on your PATH — add this to your shell rc:"
     # shellcheck disable=SC2016  # $PATH stays literal: this is rc text to paste
     printf '    export PATH="%s:$PATH"\n' "$DEST_DIR" ;;
esac
