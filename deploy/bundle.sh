#!/usr/bin/env bash
#
# Builds the offline installer bundles. Run this on YOUR machine (where there
# is internet and a git checkout), not at a customer site.
#
#   ./deploy/bundle.sh
#
# Produces, in deploy/dist/:
#   sphurana-<version>-linux.tar.gz    hand to a Linux field engineer
#   sphurana-<version>-windows.zip     hand to a Windows field engineer
#
# Each bundle is self-contained: prebuilt web files, production dependencies,
# and (for Windows) the service wrapper and web server. A field engineer can
# install from it on a machine with no internet at all.

set -Eeuo pipefail

REPO_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="${REPO_DIR}/deploy/dist"
STAGE="${OUT_DIR}/.stage"
VENDOR="${REPO_DIR}/deploy/vendor"

WINSW_VERSION="v2.12.0"
WINSW_URL="https://github.com/winsw/winsw/releases/download/${WINSW_VERSION}/WinSW-x64.exe"
CADDY_WIN_URL="https://caddyserver.com/api/download?os=windows&arch=amd64"
CADDY_LINUX_URL="https://caddyserver.com/api/download?os=linux&arch=amd64"

say()  { printf '\n==> %s\n' "$*"; }
ok()   { printf '  [ OK ] %s\n' "$*"; }
fail() { printf '\n  ERROR: %s\n\n' "$*" >&2; exit 1; }

VERSION="$(node -p "require('${REPO_DIR}/package.json').version" 2>/dev/null || echo "0.0.0")"
STAMP="$(date +%Y%m%d)"
NAME="sphurana-${VERSION}-${STAMP}"

cd "$REPO_DIR"

say "Checking the working tree"
if [[ -n "$(git status --porcelain 2>/dev/null)" ]]; then
  printf '  WARNING: you have uncommitted changes. The bundle will include them.\n'
fi
ok "Version ${VERSION}, commit $(git rev-parse --short HEAD 2>/dev/null || echo unknown)"

say "Running the test suite"
npm test >/dev/null 2>&1 || fail "Tests failed. Fix them before building a bundle for a customer."
ok "All tests pass"

say "Building the web files"
npm ci --no-audit --no-fund >/dev/null
npm run build >/dev/null
[[ -f "${REPO_DIR}/dist/index.html" ]] || fail "The build produced no dist/index.html."
ok "Web files built"

say "Collecting production dependencies"
rm -rf "$STAGE"
mkdir -p "$STAGE"
cp package.json package-lock.json "$STAGE/"
( cd "$STAGE" && npm ci --omit=dev --no-audit --no-fund >/dev/null )
# The runtime tree must be pure JavaScript, or one bundle cannot serve both
# Linux and Windows. Build-time packages (rollup, esbuild) ship per-platform
# binaries; --omit=dev leaves them out, and this asserts that it stayed true.
native_count="$(find "${STAGE}/node_modules" -name '*.node' | wc -l)"
(( native_count == 0 )) || fail "Found ${native_count} platform-specific binaries in the runtime dependencies. This bundle would only work on the machine that built it."
ok "$(find "${STAGE}/node_modules" -maxdepth 1 -mindepth 1 -type d | wc -l) packages, no platform-specific binaries"

say "Assembling the bundle"
cp -r server devPorts.js dist "$STAGE/"
cp README.md DEPLOYMENT.md WORKFLOW.md "$STAGE/" 2>/dev/null || true
mkdir -p "${STAGE}/deploy"
cp deploy/install.sh deploy/install.ps1 deploy/answers.example.conf deploy/README.md "${STAGE}/deploy/"
chmod +x "${STAGE}/deploy/install.sh"
ok "Application files staged"

say "Fetching the bundled web server and service wrapper"
# These are what make an offline install possible: neither platform then
# needs anything from a package manager except Node.js.
mkdir -p "$VENDOR"
if [[ ! -f "${VENDOR}/WinSW.exe" ]]; then
  curl -fsSL --max-time 180 -o "${VENDOR}/WinSW.exe" "$WINSW_URL" || fail "Could not download WinSW."
fi
if [[ ! -f "${VENDOR}/caddy.exe" ]]; then
  curl -fsSL --max-time 300 -o "${VENDOR}/caddy.exe" "$CADDY_WIN_URL" || fail "Could not download Caddy for Windows."
fi
if [[ ! -f "${VENDOR}/caddy" ]]; then
  curl -fsSL --max-time 300 -o "${VENDOR}/caddy" "$CADDY_LINUX_URL" || fail "Could not download Caddy for Linux."
  chmod +x "${VENDOR}/caddy"
fi
ok "WinSW $(du -h "${VENDOR}/WinSW.exe" | cut -f1), Caddy for Windows $(du -h "${VENDOR}/caddy.exe" | cut -f1), Caddy for Linux $(du -h "${VENDOR}/caddy" | cut -f1)"

say "Writing the archives"
mkdir -p "$OUT_DIR"

# Linux bundle: the Linux web server only - no .exe payload.
mkdir -p "${STAGE}/deploy/vendor"
cp "${VENDOR}/caddy" "${STAGE}/deploy/vendor/caddy"
chmod +x "${STAGE}/deploy/vendor/caddy"
tar -C "$STAGE" -czf "${OUT_DIR}/${NAME}-linux.tar.gz" \
    --transform "s,^\.,${NAME}," .
ok "${OUT_DIR}/${NAME}-linux.tar.gz ($(du -h "${OUT_DIR}/${NAME}-linux.tar.gz" | cut -f1))"

# Windows bundle: the same tree, with the Windows binaries instead.
rm -f "${STAGE}/deploy/vendor/caddy"
cp "${VENDOR}/WinSW.exe" "${VENDOR}/caddy.exe" "${STAGE}/deploy/vendor/"
rm -f "${OUT_DIR}/${NAME}-windows.zip"
( cd "$OUT_DIR" && rm -rf "$NAME" && cp -r .stage "$NAME" && zip -qr "${NAME}-windows.zip" "$NAME" && rm -rf "$NAME" )
ok "${OUT_DIR}/${NAME}-windows.zip ($(du -h "${OUT_DIR}/${NAME}-windows.zip" | cut -f1))"

rm -rf "$STAGE"

cat <<DONE

  Bundles ready in ${OUT_DIR}

  Hand a field engineer ONE file:
    Linux   ->  ${NAME}-linux.tar.gz
    Windows ->  ${NAME}-windows.zip

  Both install with no internet access at the customer site.
  Instructions for the engineer are in deploy/README.md inside each bundle.

DONE
