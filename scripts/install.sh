#!/usr/bin/env sh
set -eu

REPO="${AGY_FAIRSHARE_REPO:-JoJoJotarou/agy-fairshare}"
VERSION="${AGY_FAIRSHARE_VERSION:-latest}"
INSTALL_DIR="${AGY_FAIRSHARE_INSTALL_DIR:-}"
FROM_SOURCE=0

usage() {
  cat <<EOF
Usage: install.sh [OPTIONS]

Install or upgrade the agy-fairshare collector binary.

Options:
  --from-source          Build from local ./collector directory (CGO_ENABLED=0)
  --version <tag>        Release tag to install (default: latest, or AGY_FAIRSHARE_VERSION)
  --repo <owner/repo>    GitHub repository (default: JoJoJotarou/agy-fairshare, or AGY_FAIRSHARE_REPO)
  --install-dir <dir>    Target directory (default: \$HOME/.local/bin, or AGY_FAIRSHARE_INSTALL_DIR)
  -h, --help             Show this help message
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --from-source)
      FROM_SOURCE=1
      shift
      ;;
    --version)
      [ "$#" -ge 2 ] || { printf 'error: --version requires an argument\n' >&2; exit 2; }
      VERSION="$2"
      shift 2
      ;;
    --repo)
      [ "$#" -ge 2 ] || { printf 'error: --repo requires an argument\n' >&2; exit 2; }
      REPO="$2"
      shift 2
      ;;
    --install-dir)
      [ "$#" -ge 2 ] || { printf 'error: --install-dir requires an argument\n' >&2; exit 2; }
      INSTALL_DIR="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      printf 'error: unknown option: %s\n' "$1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

detect_os() {
  uname_s="$(uname -s)"
  case "$uname_s" in
    Darwin) printf 'darwin' ;;
    Linux)  printf 'linux' ;;
    *)
      printf 'error: unsupported OS %s (supported: Darwin, Linux)\n' "$uname_s" >&2
      exit 1
      ;;
  esac
}

detect_arch() {
  uname_m="$(uname -m)"
  case "$uname_m" in
    arm64|aarch64) printf 'arm64' ;;
    x86_64|amd64)  printf 'amd64' ;;
    *)
      printf 'error: unsupported architecture %s (supported: arm64, aarch64, x86_64, amd64)\n' "$uname_m" >&2
      exit 1
      ;;
  esac
}

sha256_file() {
  target_file="$1"
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$target_file" | awk '{print $1}'
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$target_file" | awk '{print $1}'
  else
    printf 'error: neither shasum nor sha256sum is available for checksum verification\n' >&2
    exit 1
  fi
}

download_file() {
  url="$1"
  dest="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$url" -o "$dest"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$dest" "$url"
  else
    printf 'error: neither curl nor wget is installed\n' >&2
    exit 1
  fi
}

resolve_latest_tag() {
  latest_url="https://github.com/${REPO}/releases/latest"
  resolved_url=""
  if command -v curl >/dev/null 2>&1; then
    resolved_url="$(curl -fsSL -o /dev/null -w '%{url_effective}' "$latest_url" 2>/dev/null || true)"
  elif command -v wget >/dev/null 2>&1; then
    resolved_url="$(wget -qO /dev/null -S "$latest_url" 2>&1 | awk '/^[[:space:]]*[Ll]ocation:/ {loc=$2} END {gsub(/\r/, "", loc); print loc}' || true)"
  else
    printf 'error: neither curl nor wget is installed\n' >&2
    exit 1
  fi

  case "$resolved_url" in
    */releases/tag/*)
      tag="${resolved_url##*/releases/tag/}"
      tag="${tag%%\?*}"
      tag="${tag%%/*}"
      if [ -n "$tag" ]; then
        printf '%s' "$tag"
        return 0
      fi
      ;;
  esac

  api_url="https://api.github.com/repos/${REPO}/releases/latest"
  api_json=""
  if command -v curl >/dev/null 2>&1; then
    api_json="$(curl -fsSL "$api_url" 2>/dev/null || true)"
  elif command -v wget >/dev/null 2>&1; then
    api_json="$(wget -qO - "$api_url" 2>/dev/null || true)"
  fi
  tag="$(printf '%s' "$api_json" | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)"
  if [ -n "$tag" ]; then
    printf '%s' "$tag"
    return 0
  fi

  # Fallback for prerelease-only repositories (e.g. v0.1.0-beta.1 before first stable release):
  # releases.atom works even when unauthenticated api.github.com is rate-limited.
  atom_url="https://github.com/${REPO}/releases.atom"
  atom_xml=""
  if command -v curl >/dev/null 2>&1; then
    atom_xml="$(curl -fsSL "$atom_url" 2>/dev/null || true)"
  elif command -v wget >/dev/null 2>&1; then
    atom_xml="$(wget -qO - "$atom_url" 2>/dev/null || true)"
  fi
  tag="$(printf '%s' "$atom_xml" | sed -n 's/.*\/releases\/tag\/\([^"/?#<]*\).*/\1/p' | head -n 1)"
  if [ -n "$tag" ]; then
    printf '%s' "$tag"
    return 0
  fi

  list_api_url="https://api.github.com/repos/${REPO}/releases?per_page=1"
  list_json=""
  if command -v curl >/dev/null 2>&1; then
    list_json="$(curl -fsSL "$list_api_url" 2>/dev/null || true)"
  elif command -v wget >/dev/null 2>&1; then
    list_json="$(wget -qO - "$list_api_url" 2>/dev/null || true)"
  fi
  tag="$(printf '%s' "$list_json" | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)"
  if [ -n "$tag" ]; then
    printf '%s' "$tag"
    return 0
  fi

  printf 'error: could not resolve latest release tag for %s\n' "$REPO" >&2
  exit 1
}

resolve_collector_dir() {
  if [ -f "./collector/go.mod" ]; then
    printf '%s' "./collector"
    return 0
  fi
  script_dir="$(CDPATH= cd -- "$(dirname -- "$0")" 2>/dev/null && pwd || true)"
  if [ -n "$script_dir" ] && [ -f "$script_dir/../collector/go.mod" ]; then
    printf '%s' "$script_dir/../collector"
    return 0
  fi
  return 1
}

if [ -z "$INSTALL_DIR" ]; then
  if [ -z "${HOME:-}" ]; then
    printf 'error: HOME is unset; specify --install-dir <dir> or AGY_FAIRSHARE_INSTALL_DIR\n' >&2
    exit 1
  fi
  INSTALL_DIR="${HOME}/.local/bin"
fi

OS="$(detect_os)"
ARCH="$(detect_arch)"
ASSET_NAME="agy-fairshare-${OS}-${ARCH}"
TARGET_BIN="${INSTALL_DIR}/agy-fairshare"

mkdir -p "$INSTALL_DIR"
# Resolve canonical INSTALL_DIR without trailing slash for clean PATH checks.
INSTALL_DIR="$(CDPATH= cd -- "$INSTALL_DIR" && pwd)"
TARGET_BIN="${INSTALL_DIR}/agy-fairshare"

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/agy-fairshare-install.XXXXXX")"
STAGED_BIN="$(mktemp "${INSTALL_DIR}/.agy-fairshare.tmp.XXXXXX")"

cleanup() {
  rm -rf "$TMP_DIR"
  rm -f "$STAGED_BIN"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if [ "$FROM_SOURCE" -eq 1 ]; then
  if ! command -v go >/dev/null 2>&1; then
    printf 'error: --from-source requires Go to be installed\n' >&2
    exit 1
  fi
  if ! COLLECTOR_DIR="$(resolve_collector_dir)"; then
    printf 'error: could not locate ./collector/go.mod from current directory or script parent\n' >&2
    exit 1
  fi

  printf 'Building agy-fairshare from source (%s/%s)...\n' "$OS" "$ARCH"
  BUILD_LDFLAGS="-s -w"
  if [ "$VERSION" != "latest" ]; then
    CLEAN_VER="${VERSION#v}"
    BUILD_LDFLAGS="-s -w -X main.Version=${CLEAN_VER}"
  fi
  (
    cd "$COLLECTOR_DIR"
    CGO_ENABLED=0 GOOS="$OS" GOARCH="$ARCH" go build -trimpath -ldflags "$BUILD_LDFLAGS" -o "$STAGED_BIN" ./cmd/agy-fairshare
  )
else
  if [ "$VERSION" = "latest" ]; then
    RESOLVED_TAG="$(resolve_latest_tag)"
    BASE_URL="https://github.com/${REPO}/releases/download/${RESOLVED_TAG}"
  else
    BASE_URL="https://github.com/${REPO}/releases/download/${VERSION}"
  fi

  DOWNLOADED_BIN="${TMP_DIR}/${ASSET_NAME}"
  CHECKSUMS_FILE="${TMP_DIR}/checksums.txt"

  printf 'Downloading %s from %s...\n' "$ASSET_NAME" "$BASE_URL"
  download_file "${BASE_URL}/${ASSET_NAME}" "$DOWNLOADED_BIN"
  download_file "${BASE_URL}/checksums.txt" "$CHECKSUMS_FILE"

  EXPECTED_SHA="$(awk -v target="$ASSET_NAME" '
    NF >= 2 {
      f = $2
      sub(/^\*/, "", f)
      sub(/^\.\//, "", f)
      if (f == target) {
        print tolower($1)
        exit
      }
    }
  ' "$CHECKSUMS_FILE")"

  if [ -z "$EXPECTED_SHA" ]; then
    printf 'error: checksums.txt does not contain an entry for %s\n' "$ASSET_NAME" >&2
    exit 1
  fi

  ACTUAL_SHA="$(sha256_file "$DOWNLOADED_BIN" | tr '[:upper:]' '[:lower:]')"
  if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
    printf 'error: SHA-256 mismatch for %s\n  expected: %s\n  actual:   %s\n' "$ASSET_NAME" "$EXPECTED_SHA" "$ACTUAL_SHA" >&2
    exit 1
  fi

  printf 'Verified SHA-256 (%s)\n' "$ACTUAL_SHA"
  cp "$DOWNLOADED_BIN" "$STAGED_BIN"
fi

chmod 0755 "$STAGED_BIN"

WAS_RUNNING=0
if [ -x "$TARGET_BIN" ]; then
  if "$TARGET_BIN" service status --json 2>/dev/null | grep -q '"running"[[:space:]]*:[[:space:]]*true'; then
    WAS_RUNNING=1
  elif "$TARGET_BIN" service status 2>/dev/null | grep -q 'Running:[[:space:]]*true'; then
    WAS_RUNNING=1
  fi
  if [ "$WAS_RUNNING" -eq 1 ]; then
    printf 'Stopping running agy-fairshare background service...\n'
    "$TARGET_BIN" service stop || true
  fi
fi

mv -f "$STAGED_BIN" "$TARGET_BIN"
printf 'Installed %s\n' "$TARGET_BIN"
"$TARGET_BIN" version || true

if [ "$WAS_RUNNING" -eq 1 ]; then
  printf 'Restarting agy-fairshare background service...\n'
  "$TARGET_BIN" service start
fi

if [ -n "${HOME:-}" ]; then
  PLUGIN_JSON="${HOME}/.gemini/config/plugins/agy-fairshare/plugin.json"
  if [ -f "$PLUGIN_JSON" ]; then
    printf 'Refreshing installed Antigravity plugin...\n'
    "$TARGET_BIN" install-plugin
  fi
fi

case ":$PATH:" in
  *":${INSTALL_DIR}:"*)
    ;;
  *)
    printf '\nPATH notice: %s is not in your PATH.\n' "$INSTALL_DIR"
    printf 'Add it to your shell profile and current session with:\n'
    printf '  export PATH="%s:$PATH"\n' "$INSTALL_DIR"
    ;;
esac

printf '\nNext steps:\n'
if [ "$WAS_RUNNING" -eq 1 ]; then
  printf '  agy-fairshare doctor\n'
else
  printf '  agy-fairshare enroll --hub <HUB_URL> --code <ENROLL_CODE>\n'
  printf '  agy-fairshare install-plugin\n'
  printf '  agy-fairshare service install\n'
  printf '  agy-fairshare doctor\n'
fi
