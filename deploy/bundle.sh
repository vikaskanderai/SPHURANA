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
# the Node.js runtime, the web server, and (on Windows) the service wrapper.
# A field engineer can install from it on a machine with no internet at all
# and nothing preinstalled.
#
# The Node.js version is pinned on first run and cached in deploy/vendor/
# (node-version.txt). Delete that file to pick up a newer Node 22.

set -Eeuo pipefail

REPO_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="${REPO_DIR}/deploy/dist"
STAGE="${OUT_DIR}/.stage"
VENDOR="${REPO_DIR}/deploy/vendor"

NODE_MAJOR="22"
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
cp DEPLOYMENT.md WORKFLOW.md "$STAGE/" 2>/dev/null || true
mkdir -p "${STAGE}/deploy"
cp deploy/install.sh deploy/install.ps1 deploy/answers.example.conf deploy/README.md "${STAGE}/deploy/"
chmod +x "${STAGE}/deploy/install.sh"
ok "Application files staged"

say "Fetching the bundled web server, service wrapper and Node.js runtime"
# These are what make an offline install possible: with them in the bundle,
# neither platform needs anything at all from the network or a package
# manager. Node.js is the one that used to strand engineers on site.
mkdir -p "$VENDOR"

# Pin whatever the newest Node ${NODE_MAJOR} is at bundle time, so the
# artifact is fixed rather than drifting between builds.
if [[ ! -f "${VENDOR}/node-version.txt" ]]; then
  NODE_VERSION="$(curl -fsSL --max-time 60 https://nodejs.org/dist/index.json \
    | node -e "const v=JSON.parse(require('fs').readFileSync(0,'utf8')).find(r=>r.version.startsWith('v${NODE_MAJOR}.'));if(!v){process.exit(1)}process.stdout.write(v.version)")" \
    || fail "Could not work out the newest Node.js ${NODE_MAJOR} release."
  printf '%s' "$NODE_VERSION" > "${VENDOR}/node-version.txt"
fi
NODE_VERSION="$(cat "${VENDOR}/node-version.txt")"

if [[ ! -f "${VENDOR}/node-x64.msi" ]]; then
  curl -fsSL --max-time 600 -o "${VENDOR}/node-x64.msi" \
    "https://nodejs.org/dist/${NODE_VERSION}/node-${NODE_VERSION}-x64.msi" \
    || fail "Could not download the Node.js installer for Windows."
fi
if [[ ! -f "${VENDOR}/node-linux-x64.tar.gz" ]]; then
  curl -fsSL --max-time 600 -o "${VENDOR}/node-linux-x64.tar.gz" \
    "https://nodejs.org/dist/${NODE_VERSION}/node-${NODE_VERSION}-linux-x64.tar.gz" \
    || fail "Could not download the Node.js runtime for Linux."
fi
ok "Node.js ${NODE_VERSION} (Windows $(du -h "${VENDOR}/node-x64.msi" | cut -f1), Linux $(du -h "${VENDOR}/node-linux-x64.tar.gz" | cut -f1))"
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

# Linux bundle: the Linux web server, and the shell launchers at the top level
# where the engineer sees them immediately after extracting.
mkdir -p "${STAGE}/deploy/vendor"
cp "${VENDOR}/caddy" "${STAGE}/deploy/vendor/caddy"
chmod +x "${STAGE}/deploy/vendor/caddy"
cp "${VENDOR}/node-linux-x64.tar.gz" "${STAGE}/deploy/vendor/"
cp deploy/launchers/INSTALL.sh deploy/launchers/CHECK-FIRST.sh "${STAGE}/"
chmod +x "${STAGE}/INSTALL.sh" "${STAGE}/CHECK-FIRST.sh"
cp deploy/READ-ME-FIRST.linux.txt "${STAGE}/READ-ME-FIRST.txt"
tar -C "$STAGE" -czf "${OUT_DIR}/${NAME}-linux.tar.gz" \
    --transform "s,^\.,${NAME}," .
ok "${OUT_DIR}/${NAME}-linux.tar.gz ($(du -h "${OUT_DIR}/${NAME}-linux.tar.gz" | cut -f1))"

# Windows bundle: the same tree, with the Windows binaries and the
# double-click launchers instead.
rm -f "${STAGE}/deploy/vendor/caddy" "${STAGE}/deploy/vendor/node-linux-x64.tar.gz" \
      "${STAGE}/INSTALL.sh" "${STAGE}/CHECK-FIRST.sh" "${STAGE}/READ-ME-FIRST.txt"
cp "${VENDOR}/WinSW.exe" "${VENDOR}/caddy.exe" "${VENDOR}/node-x64.msi" "${STAGE}/deploy/vendor/"
cp deploy/launchers/INSTALL.cmd deploy/launchers/CHECK-FIRST.cmd "${STAGE}/"
cp deploy/READ-ME-FIRST.windows.txt "${STAGE}/READ-ME-FIRST.txt"
rm -f "${OUT_DIR}/${NAME}-windows.zip"
( cd "$OUT_DIR" && rm -rf "$NAME" && cp -r .stage "$NAME" && zip -qr "${NAME}-windows.zip" "$NAME" && rm -rf "$NAME" )
ok "${OUT_DIR}/${NAME}-windows.zip ($(du -h "${OUT_DIR}/${NAME}-windows.zip" | cut -f1))"

rm -rf "$STAGE"

# Old bundles are not just wasted disk: handing an engineer last month's file
# is a real mistake to make, and older ones behave differently (they predate
# the dedicated port, the shipped passwords, or the bundled Node). Name them
# rather than deleting them, so the choice stays with whoever runs this.
stale="$(find "$OUT_DIR" -maxdepth 1 -type f \( -name 'sphurana-*.tar.gz' -o -name 'sphurana-*.zip' \) \
         ! -name "${NAME}-*" -printf '%f\n' 2>/dev/null | sort)"
if [[ -n "$stale" ]]; then
  printf '\n  %s\n' "Older bundles are still in ${OUT_DIR}:"
  printf '    %s\n' $stale
  printf '\n  %s\n' "Delete them so nobody hands an engineer the wrong file:"
  printf '    find %s -maxdepth 1 -type f \\( -name '"'"'sphurana-*.tar.gz'"'"' -o -name '"'"'sphurana-*.zip'"'"' \\) ! -name '"'"'%s-*'"'"' -delete\n' \
    "$OUT_DIR" "$NAME"
fi

cat <<DONE

  Bundles ready in ${OUT_DIR}

  Hand a field engineer ONE file:
    Linux   ->  ${NAME}-linux.tar.gz
    Windows ->  ${NAME}-windows.zip

  Both install with no internet access at the customer site.
  Instructions for the engineer are in deploy/README.md inside each bundle.

DONE
