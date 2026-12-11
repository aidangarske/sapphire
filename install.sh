#!/usr/bin/env bash
set -euo pipefail

REPO="${SAPPHIRE_REPO:-aidangarske/sapphire}"
VERSION="${SAPPHIRE_VERSION:-latest}"
INSTALL_DIR="${SAPPHIRE_INSTALL_DIR:-}"
MODE=main
[ -z "${SAPPHIRE_VERSION:-}" ] || MODE=release
[ "${SAPPHIRE_FROM_SOURCE:-0}" != 1 ] || MODE=source
COMMIT="${SAPPHIRE_MAIN_COMMIT:-}"
NAME="${SAPPHIRE_INSTALL_NAME:-sapphire}"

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
  --dir <path>       install to a custom directory
  --version <tag>    install a release tag (or latest)
  --main             install the latest main commit (default)
  --from-source      build main from source
  -h, --help         show this help

env: SAPPHIRE_INSTALL_DIR, SAPPHIRE_VERSION, SAPPHIRE_FROM_SOURCE, SAPPHIRE_REPO
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --dir) INSTALL_DIR="${2:-}"; [ -n "$INSTALL_DIR" ] || die "--dir needs a path"; shift 2 ;;
    --dir=*) INSTALL_DIR="${1#*=}"; shift ;;
    --version) MODE=release; VERSION="${2:-}"; [ -n "$VERSION" ] || die "--version needs a tag"; shift 2 ;;
    --version=*) MODE=release; VERSION="${1#*=}"; shift ;;
    --main|--edge) MODE=main; shift ;;
    --from-source) MODE=source; shift ;;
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

TMP="$(mktemp -d)"
PUBLISH=""
cleanup() {
  rm -rf "$TMP"
  if [ -n "$PUBLISH" ]; then rm -f "$PUBLISH"; fi
}
trap cleanup EXIT
[[ "$NAME" =~ ^sapphire[a-zA-Z0-9._-]*$ ]] || die "invalid installation filename"
STAGED="$TMP/sapphire"

pick_install_dir() {
  if [ -n "$INSTALL_DIR" ]; then printf '%s\n' "$INSTALL_DIR"; return; fi
  if [ "$OS" = linux ]; then printf '%s\n' "$HOME/.local/bin"; return; fi
  if [ -w /usr/local/bin ]; then printf '%s\n' /usr/local/bin; return; fi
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

resolve_main() {
  if [ -z "$COMMIT" ]; then
    COMMIT="$(curl -fsSL --retry 2 -H 'Accept: application/vnd.github.sha' "https://api.github.com/repos/$REPO/commits/main")" || die "cannot find $REPO/main"
  fi
  [[ "$COMMIT" =~ ^[0-9a-f]{40}$ ]] || die "invalid main commit"
}

# Only fetch artifacts of this repository's push workflow on main, for the exact commit.
download_main() {
  command -v gh >/dev/null 2>&1 || return 1
  local run_id
  run_id="$(GH_PROMPT_DISABLED=1 gh api "repos/$REPO/actions/workflows/ci.yml/runs?branch=main&event=push&head_sha=$COMMIT&per_page=1" \
    --jq '.workflow_runs[0].id // empty' 2>/dev/null)" || return 1
  [[ "$run_id" =~ ^[0-9]+$ ]] || return 1
  GH_PROMPT_DISABLED=1 gh run download "$run_id" --repo "$REPO" --name "sapphire-$PLATFORM" --dir "$TMP/artifact" >/dev/null 2>&1 || return 1
  [ -f "$TMP/artifact/sapphire-$PLATFORM" ] || return 1
  mv "$TMP/artifact/sapphire-$PLATFORM" "$STAGED"
}

build_from_source() {
  ensure_bun
  local srcdir="$TMP/src"
  mkdir "$srcdir"
  say "building $REPO at $COMMIT"
  curl -fsSL --retry 2 "https://codeload.github.com/$REPO/tar.gz/$COMMIT" -o "$TMP/source.tar.gz" || die "source download failed"
  tar -xzf "$TMP/source.tar.gz" --strip-components=1 -C "$srcdir" || die "could not unpack source"
  ( cd "$srcdir" && "$BUN" install --frozen-lockfile --silent >/dev/null && \
    SAPPHIRE_CHANNEL=main SAPPHIRE_COMMIT="$COMMIT" PATH="$(dirname "$BUN"):$PATH" \
      bash scripts/build.sh "$STAGED" >/dev/null ) || die "build failed"
}

if [ "$MODE" = release ]; then
  download_release || die "no binary for $PLATFORM in release $VERSION"
else
  resolve_main
  if [ "$MODE" = source ] || ! download_main; then build_from_source; fi
fi

[ -s "$STAGED" ] || die "nothing to install"
chmod +x "$STAGED"
if [ "$OS" = macos ]; then
  if [ "$MODE" != release ]; then codesign --force --sign - "$STAGED" || die "could not sign Mac binary"; fi
  xattr -dr com.apple.quarantine "$STAGED" 2>/dev/null || true
fi
VER="$("$STAGED" --version)" || die "the binary cannot run on this machine"
if [ "$MODE" != release ] && [[ "$VER" != *"(main $COMMIT)" ]]; then die "binary does not match requested commit"; fi
DEST_DIR="$(pick_install_dir)"
# Older updaters pass only the directory even when launched as sapphire-linux-x64, etc.
if [ -z "${SAPPHIRE_INSTALL_NAME:-}" ] && [ -n "$INSTALL_DIR" ] && [ ! -e "$DEST_DIR/sapphire" ] && [ -f "$DEST_DIR/sapphire-$PLATFORM" ]; then
  NAME="sapphire-$PLATFORM"
fi
DEST="$DEST_DIR/$NAME"
# Stage on the destination filesystem so the final rename is atomic even across mounts.
if mkdir -p "$DEST_DIR" 2>/dev/null && [ -w "$DEST_DIR" ]; then
  PUBLISH="$(mktemp "$DEST_DIR/.sapphire-install.XXXXXX")"
  install -m 755 "$STAGED" "$PUBLISH"
  mv -f "$PUBLISH" "$DEST"
else
  [ "${SAPPHIRE_NO_SUDO:-0}" != 1 ] || die "automatic update needs a writable install directory"
  sudo mkdir -p "$DEST_DIR"
  PUBLISH="$(sudo mktemp "$DEST_DIR/.sapphire-install.XXXXXX")"
  sudo install -m 755 "$STAGED" "$PUBLISH"
  sudo mv -f "$PUBLISH" "$DEST"
fi
PUBLISH=""

# Existing Mac router LaunchAgents call this managed entry point. Forward them
# to the same backend and watcher version used by the new TUI.
if [ "$OS" = macos ] && [ -f "$HOME/.local/share/claude-pr-router/.managed" ]; then
  launcher="$HOME/.local/bin/pr-watcher"
  old_worker="$HOME/.local/share/claude-pr-router/scripts/pr-watcher"
  # Migrate the legacy symlink once. An existing Sapphire launcher already
  # points to its installation, which may be different from this one.
  if [ -L "$launcher" ] && [ "$(readlink "$launcher")" = "$old_worker" ] && "$DEST" watcher backend >/dev/null 2>&1; then
    shim="$(mktemp "$HOME/.local/bin/.sapphire-watcher.XXXXXX")"
    printf '#!/usr/bin/env bash\n# Sapphire managed watcher launcher\nexec %q watcher "$@"\n' "$(cd "$DEST_DIR" && pwd)/$NAME" > "$shim"
    chmod 700 "$shim"
    mv -f "$shim" "$launcher"
  fi
fi

printf '%s✓%s installed %s -> %s\n' "$C_OK" "$C_OFF" "$VER" "$DEST"
case ":$PATH:" in
  *":$DEST_DIR:"*) say "run: sapphire" ;;
  *) warn "$DEST_DIR is not on your PATH — add this to your shell rc:"
     # shellcheck disable=SC2016  # $PATH stays literal: this is rc text to paste
     printf '    export PATH="%s:$PATH"\n' "$DEST_DIR" ;;
esac
