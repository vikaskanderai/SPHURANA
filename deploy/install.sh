#!/usr/bin/env bash
#
# Sphurana field installer (Linux).
#
# Run this on the customer's server as root. It checks everything BEFORE it
# changes anything, asks a small number of questions, installs Sphurana as a
# systemd service behind its own web server, and then proves it actually works.
#
#   sudo ./install.sh              # normal install (asks questions)
#   sudo ./install.sh --check      # check the machine, change NOTHING
#   sudo ./install.sh --answers site.conf --unattended
#   sudo ./install.sh --uninstall
#
# Safe to run again on a machine that already has Sphurana: it upgrades in
# place and keeps the existing passwords and access configuration.

set -Eeuo pipefail

# ---------------------------------------------------------------- constants

APP_NAME="Sphurana"
SERVICE="sphurana"
APP_USER="sphurana"
INSTALL_DIR="/opt/sphurana"
STATE_DIR="/var/lib/sphurana"
CERT_DIR="/etc/sphurana/certs"
ENV_FILE="${INSTALL_DIR}/.env"
ACCESS_CONFIG="${STATE_DIR}/access.json"
API_PORT="4000"
# Sphurana serves on its own port and NEVER takes 80 or 443. Those belong to
# whatever the customer already runs on this machine (IIS, Apache, nginx),
# which must keep working untouched.
HTTPS_PORT="8443"
PROXY_SERVICE="sphurana-proxy"

# Shipped credentials. The field engineer is never asked for these and never
# chooses them - they are the same at every site. To change them for a
# particular customer, put DEV_PASSWORD / APP_PASSWORD in an answers file.
DEFAULT_DEV_PASSWORD="sphurana@admin007"
DEFAULT_APP_PASSWORD="sphurana@987"

NODE_MIN_MAJOR="22"
CADDY_URL="https://caddyserver.com/api/download?os=linux&arch=amd64"
# Where a bundled Node.js runtime is unpacked when the machine has none.
NODE_RUNTIME_DIR="/opt/sphurana-runtime"
# Absolute path to the node the service runs. Resolved during install, never
# left to PATH: a unit that relies on PATH is at the mercy of whatever the
# service manager happens to export.
NODE_BIN=""

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
PAYLOAD_DIR="$(cd -- "${SCRIPT_DIR}/.." && pwd)"

MODE="install"
ANSWERS_FILE=""
UNATTENDED=0
ONLINE=0
PKG=""
OS_PRETTY="unknown"
LOG_FILE="/var/log/sphurana-install-$(date +%Y%m%d-%H%M%S).log"

# Answers (may be pre-set by --answers)
SPH_FQDN=""
SPH_DEV_PASSWORD=""
SPH_APP_PASSWORD=""
SPH_TLS_CERT=""
SPH_TLS_KEY=""
SPH_MAX_BACKENDS="40"

PREFLIGHT_ERRORS=()
PREFLIGHT_WARNINGS=()

# ------------------------------------------------------------------ output

if [[ -t 1 ]]; then
  C_RESET=$'\033[0m'; C_BOLD=$'\033[1m'; C_RED=$'\033[31m'
  C_GREEN=$'\033[32m'; C_YELLOW=$'\033[33m'; C_BLUE=$'\033[34m'
else
  C_RESET=""; C_BOLD=""; C_RED=""; C_GREEN=""; C_YELLOW=""; C_BLUE=""
fi

say()   { printf '%s\n' "$*"; }
step()  { printf '\n%s==>%s %s%s%s\n' "$C_BLUE" "$C_RESET" "$C_BOLD" "$*" "$C_RESET"; }
ok()    { printf '  %s[ OK ]%s %s\n' "$C_GREEN" "$C_RESET" "$*"; }
warn()  { printf '  %s[WARN]%s %s\n' "$C_YELLOW" "$C_RESET" "$*"; }
bad()   { printf '  %s[FAIL]%s %s\n' "$C_RED" "$C_RESET" "$*"; }

# Every failure exit goes through here so the engineer always gets the same
# three things: what broke, what to do about it, and the log to send back.
die() {
  printf '\n%s%sInstall stopped.%s\n\n' "$C_BOLD" "$C_RED" "$C_RESET" >&2
  printf '  Problem: %s\n' "$1" >&2
  if [[ -n "${2:-}" ]]; then
    printf '  Fix:     %s\n' "$2" >&2
  fi
  if [[ -f "$LOG_FILE" ]]; then
    printf '\n  Full log: %s\n' "$LOG_FILE" >&2
    printf '  Send that file to the Sphurana team if the fix above does not help.\n\n' >&2
  else
    printf '\n' >&2
  fi
  exit 1
}

on_error() {
  local exit_code=$? line=${1:-?}
  printf '\n%s%sInstall failed unexpectedly.%s\n\n' "$C_BOLD" "$C_RED" "$C_RESET" >&2
  printf '  A command failed at line %s of the installer (exit code %s).\n' "$line" "$exit_code" >&2
  printf '  Nothing further was changed.\n\n' >&2
  printf '  Full log: %s\n' "$LOG_FILE" >&2
  printf '  Send that file to the Sphurana team.\n\n' >&2
  exit "$exit_code"
}
trap 'on_error $LINENO' ERR

usage() {
  cat <<USAGE
${APP_NAME} installer for Linux

  sudo ./install.sh                          Install or upgrade (asks questions)
  sudo ./install.sh --check                  Check this machine, change nothing
  sudo ./install.sh --answers FILE           Read answers from a file
  sudo ./install.sh --answers FILE --unattended
                                             No questions at all (for repeat sites)
  sudo ./install.sh --uninstall              Remove Sphurana from this machine

See deploy/answers.example.conf for the answers file format.
USAGE
}

# ------------------------------------------------------------------ prompts

# Prompt with a default. Returns the default untouched when unattended.
ask() {
  local prompt="$1" default="${2:-}" varname="$3" reply=""
  if (( UNATTENDED )); then
    printf -v "$varname" '%s' "$default"
    return 0
  fi
  if [[ -n "$default" ]]; then
    read -r -p "  ${prompt} [${default}]: " reply || true
  else
    read -r -p "  ${prompt}: " reply || true
  fi
  printf -v "$varname" '%s' "${reply:-$default}"
}

confirm() {
  local prompt="$1" reply=""
  (( UNATTENDED )) && return 0
  read -r -p "  ${prompt} [y/N]: " reply || true
  [[ "${reply,,}" == "y" || "${reply,,}" == "yes" ]]
}

# ------------------------------------------------------------------ helpers

have() { command -v "$1" >/dev/null 2>&1; }

# Minimal RHEL images ship without sudo, so prefer runuser (util-linux, always
# present) and fall back only if it is somehow missing.
as_app_user() {
  if have runuser; then
    runuser -u "$APP_USER" -- "$@"
  else
    sudo -u "$APP_USER" "$@"
  fi
}

detect_os() {
  if [[ -r /etc/os-release ]]; then
    # shellcheck disable=SC1091
    . /etc/os-release
    OS_PRETTY="${PRETTY_NAME:-${NAME:-unknown}}"
    case " ${ID:-} ${ID_LIKE:-} " in
      *debian*|*ubuntu*)                          PKG="apt" ;;
      *rhel*|*fedora*|*centos*|*rocky*|*alma*)    PKG="dnf" ;;
    esac
  fi
  # dnf is the modern name; fall back to yum on older RHEL derivatives.
  if [[ "$PKG" == "dnf" ]] && ! have dnf && have yum; then PKG="yum"; fi
}

pkg_refresh() {
  case "$PKG" in
    apt) DEBIAN_FRONTEND=noninteractive apt-get update -qq ;;
    *)   : ;;
  esac
}

pkg_install() {
  case "$PKG" in
    apt)      DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "$@" ;;
    dnf|yum)  "$PKG" install -y -q "$@" ;;
    *)        return 1 ;;
  esac
}

node_major() {
  have node || { echo 0; return 0; }
  node -v 2>/dev/null | sed -E 's/^v([0-9]+).*/\1/' || echo 0
}

port_in_use() {
  if have ss; then
    ss -ltn "( sport = :$1 )" 2>/dev/null | grep -q LISTEN
  elif have netstat; then
    netstat -ltn 2>/dev/null | grep -qE "[:.]$1[[:space:]]"
  else
    return 1
  fi
}

primary_ip() {
  ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.*src \([0-9.]*\).*/\1/p' | head -1
}

# ---------------------------------------------------------------- preflight

need_error()   { PREFLIGHT_ERRORS+=("$1"$'\n'"           Fix: $2"); }
need_warning() { PREFLIGHT_WARNINGS+=("$1"$'\n'"           Note: $2"); }

check_connectivity() {
  if have curl && curl -fsS --max-time 8 -o /dev/null https://registry.npmjs.org/ 2>/dev/null; then
    ONLINE=1
  else
    ONLINE=0
  fi
}

preflight() {
  step "Checking this machine"

  say "  OS:        ${OS_PRETTY}"
  say "  Hostname:  $(hostname -f 2>/dev/null || hostname)"
  say "  Address:   $(primary_ip || echo 'unknown')"
  say "  Internet:  $( ((ONLINE)) && echo 'reachable' || echo 'NOT reachable - offline install')"
  echo

  # --- things that are never recoverable from inside this script
  if [[ -z "$PKG" ]]; then
    need_error "Unsupported Linux distribution (${OS_PRETTY})." \
               "This installer supports Debian/Ubuntu and RHEL/Rocky/Alma families. Install manually using DEPLOYMENT.md."
  fi

  if ! have systemctl; then
    need_error "systemd is not present on this machine." \
               "Sphurana is installed as a systemd service. Install manually using DEPLOYMENT.md."
  fi

  # --- the application payload
  if [[ ! -f "${PAYLOAD_DIR}/package.json" || ! -d "${PAYLOAD_DIR}/server" ]]; then
    need_error "Cannot find the Sphurana application files." \
               "Run this script from inside the Sphurana folder (deploy/install.sh), not from a copy on its own."
  fi

  local have_bundled_modules=0 have_bundled_dist=0
  [[ -d "${PAYLOAD_DIR}/node_modules" ]] && have_bundled_modules=1
  [[ -f "${PAYLOAD_DIR}/dist/index.html" ]] && have_bundled_dist=1

  if (( ! ONLINE )); then
    if (( ! have_bundled_modules )); then
      need_error "No internet access, and this copy has no bundled dependencies." \
                 "Ask the Sphurana team for the offline bundle (it includes node_modules and a prebuilt dist folder)."
    fi
    if (( ! have_bundled_dist )); then
      need_error "No internet access, and this copy has no prebuilt web files (dist/)." \
                 "Ask the Sphurana team for the offline bundle."
    fi
  fi

  # --- Node
  local nmaj; nmaj="$(node_major)"
  local bundled_node="${SCRIPT_DIR}/vendor/node-linux-x64.tar.gz"
  if (( nmaj >= NODE_MIN_MAJOR )); then
    ok "Node.js ${nmaj}"
  else
    local what="is not installed"
    (( nmaj > 0 )) && what="${nmaj} is too old (need ${NODE_MIN_MAJOR}+)"
    if [[ -f "$bundled_node" ]]; then
      need_warning "Node.js ${what}." "The installer will install it from the bundle - no internet needed."
    elif (( ONLINE )); then
      need_warning "Node.js ${what}." "The installer will download and install it."
    else
      need_error "Node.js is missing or too old, it is not in this bundle, and there is no internet access." \
                 "Install Node.js ${NODE_MIN_MAJOR} or newer on this machine first, then run this script again."
    fi
  fi

  # --- the web server. Shipped as a single file inside the bundle so an
  # offline site needs nothing from the distribution's package manager.
  local arch; arch="$(uname -m)"
  if [[ -x "${SCRIPT_DIR}/vendor/caddy" ]]; then
    ok "Web server found in the bundle"
  elif [[ "$arch" != "x86_64" ]] && (( ! ONLINE )); then
    need_error "This machine is ${arch}, and the bundle only carries the 64-bit Intel web server." \
               "Ask the Sphurana team for a ${arch} bundle."
  elif (( ONLINE )); then
    need_warning "The web server is not in the bundle." "The installer will download it."
  else
    need_error "The web server is missing and there is no internet access to fetch it." \
               "Ask the Sphurana team for the offline bundle, which includes it."
  fi

  # --- pg_dump: NOT fatal. Two features stop working; the rest is fine.
  if have pg_dump; then
    ok "pg_dump $(pg_dump --version 2>/dev/null | awk '{print $3}')"
  elif (( ONLINE )); then
    need_warning "pg_dump is not installed." "The installer will install the PostgreSQL client tools."
  else
    need_warning "pg_dump is not installed and cannot be fetched offline." \
                 "Sphurana will still run, but Script Generator and Schema Diff will fail until PostgreSQL client tools are installed."
  fi

  # --- supporting tools
  for tool in curl; do
    if ! have "$tool"; then
      if (( ONLINE )); then
        need_warning "${tool} is not installed." "The installer will install it."
      else
        need_error "${tool} is not installed and there is no internet access to fetch it." \
                   "Install ${tool} on this machine first, then run this script again."
      fi
    fi
  done

  # --- ports. An existing Sphurana holding 4000 is fine (we restart it).
  local sphurana_running=0
  systemctl is-active --quiet "$SERVICE" 2>/dev/null && sphurana_running=1

  local proxy_running=0
  systemctl is-active --quiet "$PROXY_SERVICE" 2>/dev/null && proxy_running=1
  if port_in_use "$HTTPS_PORT" && (( ! proxy_running )); then
    need_error "Something else is already using port ${HTTPS_PORT}." \
               "Find it with: ss -ltnp | grep :${HTTPS_PORT} - then stop it, or put HTTPS_PORT=<other port> in an answers file."
  fi

  # Ports 80 and 443 are deliberately NOT checked: Sphurana does not use them
  # and does not touch whatever is serving them.
  if port_in_use 80 || port_in_use 443; then
    ok "Another web server is using ports 80/443 - Sphurana will not touch it"
  fi
  if port_in_use "$API_PORT" && (( ! sphurana_running )); then
    need_error "Something else is already using port ${API_PORT}." \
               "Find it with: ss -ltnp | grep :${API_PORT} - then stop it, or set a different API_PORT in the answers file."
  fi

  # --- the PORT trap: a set PORT makes the backend listen on PORT+1000 and
  # silently ignore API_PORT, which breaks the proxy with 502s.
  if [[ -n "${PORT:-}" ]]; then
    need_warning "A PORT variable is set in this shell (PORT=${PORT})." \
                 "The installer does not pass it to the service, so this is harmless - but never set PORT in the service environment."
  fi

  # --- disk
  local free_mb; free_mb="$(df -Pm /opt 2>/dev/null | awk 'NR==2{print $4}')"
  if [[ -n "$free_mb" ]] && (( free_mb < 500 )); then
    need_error "Not enough free disk space on /opt (${free_mb} MB free, need at least 500 MB)." \
               "Free up space and run this script again."
  fi

  # --- existing install
  if [[ -f "$ENV_FILE" ]]; then
    ok "Existing Sphurana install found - this run will upgrade it and keep its settings"
  fi

  # --- report
  echo
  if (( ${#PREFLIGHT_WARNINGS[@]} > 0 )); then
    for w in "${PREFLIGHT_WARNINGS[@]}"; do warn "$w"; done
    echo
  fi
  if (( ${#PREFLIGHT_ERRORS[@]} > 0 )); then
    for e in "${PREFLIGHT_ERRORS[@]}"; do bad "$e"; done
    echo
    printf '%s%sThis machine is not ready.%s Fix the %s item(s) marked FAIL above and run the installer again.\n\n' \
      "$C_BOLD" "$C_RED" "$C_RESET" "${#PREFLIGHT_ERRORS[@]}"
    printf '  Nothing has been changed on this machine.\n'
    printf '  Full log: %s\n\n' "$LOG_FILE"
    exit 1
  fi

  printf '  %s%sThis machine is ready to install Sphurana.%s\n' "$C_BOLD" "$C_GREEN" "$C_RESET"
}

# ------------------------------------------------------------------ answers

load_answers() {
  [[ -z "$ANSWERS_FILE" ]] && return 0
  [[ -r "$ANSWERS_FILE" ]] || die "Cannot read the answers file: ${ANSWERS_FILE}" \
                                  "Check the path and that the file exists."
  # Only assignments to known keys are honoured - the file is config, not
  # a script to execute.
  local key value line
  while IFS= read -r line || [[ -n "$line" ]]; do
    # Only a WHOLE-LINE comment is a comment. A trailing "# ..." is kept,
    # because '#' is a perfectly good character in a generated password and
    # silently truncating one there would be very hard to diagnose.
    line="${line#"${line%%[![:space:]]*}"}"
    [[ -z "$line" || "${line:0:1}" == "#" ]] && continue
    key="${line%%=*}"; value="${line#*=}"
    key="${key// /}"
    [[ "$key" == "$line" ]] && continue   # no '=' on the line
    value="${value#"${value%%[![:space:]]*}"}"
    value="${value%"${value##*[![:space:]]}"}"
    value="${value%\"}"; value="${value#\"}"
    case "$key" in
      FQDN)          SPH_FQDN="$value" ;;
      DEV_PASSWORD)  SPH_DEV_PASSWORD="$value" ;;
      APP_PASSWORD)  SPH_APP_PASSWORD="$value" ;;
      TLS_CERT)      SPH_TLS_CERT="$value" ;;
      TLS_KEY)       SPH_TLS_KEY="$value" ;;
      MAX_BACKENDS)  SPH_MAX_BACKENDS="$value" ;;
      API_PORT)      API_PORT="$value" ;;
      HTTPS_PORT)    HTTPS_PORT="$value" ;;
    esac
  done < "$ANSWERS_FILE"
}

# Reuse what a previous install already chose, so re-running never silently
# changes the customer's passwords or locks out their existing sessions.
reuse_existing_env() {
  [[ -f "$ENV_FILE" ]] || return 0
  local existing_dev existing_app
  existing_dev="$(grep -E '^SPHURANA_DEV_PASSWORD=' "$ENV_FILE" | cut -d= -f2- || true)"
  existing_app="$(grep -E '^SPHURANA_APP_PASSWORD=' "$ENV_FILE" | cut -d= -f2- || true)"
  [[ -z "$SPH_DEV_PASSWORD" && -n "$existing_dev" ]] && SPH_DEV_PASSWORD="$existing_dev"
  [[ -z "$SPH_APP_PASSWORD" && -n "$existing_app" ]] && SPH_APP_PASSWORD="$existing_app"
  EXISTING_SECRET="$(grep -E '^SESSION_SECRET=' "$ENV_FILE" | cut -d= -f2- || true)"
}

gather_answers() {
  step "Site details"

  if [[ -z "$SPH_FQDN" ]]; then
    local default_fqdn; default_fqdn="$(hostname -f 2>/dev/null || hostname)"
    say "  The address engineers will type into their browser to reach Sphurana."
    ask "Server address (hostname or IP)" "$default_fqdn" SPH_FQDN
  fi
  # Trim, then validate. This value is interpolated straight into the
  # Caddyfile's site line, and whitespace there does not fail - it SPLITS the
  # line into several site addresses, with the extra ones silently taking
  # Caddy's default port 443. Entering "my server" therefore produces a config
  # that binds 443 and fights whatever already serves it, and "caddy validate"
  # calls that configuration valid. Verified against the real binary.
  SPH_FQDN="${SPH_FQDN#"${SPH_FQDN%%[![:space:]]*}"}"
  SPH_FQDN="${SPH_FQDN%"${SPH_FQDN##*[![:space:]]}"}"
  [[ -n "$SPH_FQDN" ]] || die "No server address was given." "Re-run and enter a hostname or IP address."
  if [[ ! "$SPH_FQDN" =~ ^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$ ]]; then
    die "\"${SPH_FQDN}\" is not a usable server address." \
        "Enter just a hostname or an IP address - letters, digits, dots and hyphens only. No spaces, no http:// prefix, no port number."
  fi

  # Passwords are shipped, not chosen. Anything already present - from an
  # answers file, or from a previous install on this machine - wins, so an
  # upgrade never silently reverts a customer who changed theirs by hand.
  if [[ -z "$SPH_DEV_PASSWORD" ]]; then
    SPH_DEV_PASSWORD="$DEFAULT_DEV_PASSWORD"
  else
    DEV_PASSWORD_IS_DEFAULT=0
  fi
  if [[ -z "$SPH_APP_PASSWORD" ]]; then
    SPH_APP_PASSWORD="$DEFAULT_APP_PASSWORD"
  else
    APP_PASSWORD_IS_DEFAULT=0
  fi
  if [[ "$SPH_DEV_PASSWORD" == "$SPH_APP_PASSWORD" ]]; then
    die "Both accounts have the same password." \
        "They must differ - the whole point of two accounts is that they are not interchangeable. Check the answers file."
  fi

  # TLS
  if [[ -z "$SPH_TLS_CERT" ]]; then
    echo
    say "  Sphurana is served over HTTPS. If the customer gave you a certificate, enter its"
    say "  path now. Otherwise leave blank and the installer will generate a self-signed one."
    ask "Certificate file (.crt/.pem), or blank for self-signed" "" SPH_TLS_CERT
    if [[ -n "$SPH_TLS_CERT" ]]; then
      ask "Private key file (.key)" "" SPH_TLS_KEY
    fi
  fi
  if [[ -n "$SPH_TLS_CERT" ]]; then
    [[ -r "$SPH_TLS_CERT" ]] || die "Cannot read the certificate file: ${SPH_TLS_CERT}" "Check the path."
    [[ -r "${SPH_TLS_KEY:-}" ]] || die "Cannot read the private key file: ${SPH_TLS_KEY:-<not given>}" "Check the path."
  fi
}

# ------------------------------------------------------------------ install

# Unpacks the Node.js runtime shipped in the bundle. Returns non-zero when
# the bundle has none, so the caller can fall back to the package manager.
install_node_from_bundle() {
  local tarball="${SCRIPT_DIR}/vendor/node-linux-x64.tar.gz"
  [[ -f "$tarball" ]] || return 1

  say "  Using the Node.js runtime in this bundle (no internet needed)..."
  rm -rf "$NODE_RUNTIME_DIR"
  install -d -o root -g root -m 755 "$NODE_RUNTIME_DIR"
  tar -xzf "$tarball" -C "$NODE_RUNTIME_DIR" --strip-components=1 \
    || die "Could not unpack the Node.js runtime from the bundle." \
           "The bundle may be damaged - ask the Sphurana team for a fresh copy."

  NODE_BIN="${NODE_RUNTIME_DIR}/bin/node"

  # Also symlinked onto the system PATH, purely as a convenience so the
  # documented maintenance commands ("npm run cleanup") work for whoever
  # follows. The service itself uses NODE_BIN, so these are optional - which
  # is why an existing file is left strictly alone rather than overwritten.
  # Replacing someone else's /usr/local/bin/node would be a silent change to
  # a machine we were only asked to add Sphurana to, and uninstalling would
  # then remove a binary we never owned.
  local b target
  for b in node npm npx; do
    [[ -x "${NODE_RUNTIME_DIR}/bin/${b}" ]] || continue
    target="/usr/local/bin/${b}"
    if [[ ! -e "$target" ]]; then
      ln -s "${NODE_RUNTIME_DIR}/bin/${b}" "$target"
    elif [[ -L "$target" && "$(readlink -f "$target")" == "${NODE_RUNTIME_DIR}"/* ]]; then
      :   # already ours, from a previous install
    else
      warn "Left the existing ${target} alone; Sphurana uses its own copy."
    fi
  done
  hash -r 2>/dev/null || true
  ok "Node.js $("${NODE_RUNTIME_DIR}/bin/node" -v) installed"
  return 0
}

install_packages() {
  local wanted=()
  have curl || wanted+=("curl")
  if ! have pg_dump; then
    case "$PKG" in
      apt)     wanted+=("postgresql-client") ;;
      dnf|yum) wanted+=("postgresql") ;;
    esac
  fi

  local nmaj; nmaj="$(node_major)"
  local need_node=0
  (( nmaj < NODE_MIN_MAJOR )) && need_node=1
  # Resolved here, before any early return below, so the systemd unit always
  # has an absolute path to name.
  (( need_node )) || NODE_BIN="$(command -v node || true)"

  if (( ${#wanted[@]} == 0 )) && (( ! need_node )); then
    ok "All required packages are already installed"
    [[ -n "$NODE_BIN" ]] || die "Could not locate the node binary." \
                                "Install Node.js ${NODE_MIN_MAJOR} or newer manually, then run this script again."
    return 0
  fi

  step "Installing required packages"

  # A bundled Node needs no network at all, so only insist on connectivity
  # when something actually has to come from the package manager.
  if (( ${#wanted[@]} > 0 )) || [[ ! -f "${SCRIPT_DIR}/vendor/node-linux-x64.tar.gz" ]]; then
    (( ONLINE )) || die "Packages are missing but this machine has no internet access." \
                        "Install them manually, or use the offline bundle."
    pkg_refresh
  fi

  if (( need_node )); then
    if ! install_node_from_bundle; then
      say "  Installing Node.js ${NODE_MIN_MAJOR}..."
      case "$PKG" in
        apt)     curl -fsSL "https://deb.nodesource.com/setup_${NODE_MIN_MAJOR}.x" | bash - >/dev/null ;;
        dnf|yum) curl -fsSL "https://rpm.nodesource.com/setup_${NODE_MIN_MAJOR}.x" | bash - >/dev/null ;;
      esac
      pkg_install nodejs
      hash -r 2>/dev/null || true
      NODE_BIN="$(command -v node || true)"
      ok "Node.js $(node -v)"
    fi
  fi
  [[ -n "$NODE_BIN" ]] || NODE_BIN="$(command -v node || true)"
  [[ -n "$NODE_BIN" ]] || die "Could not find the node binary after installing it." \
                              "Install Node.js ${NODE_MIN_MAJOR} or newer manually, then run this script again."

  if (( ${#wanted[@]} > 0 )); then
    say "  Installing: ${wanted[*]}"
    pkg_install "${wanted[@]}"
    ok "Packages installed"
  fi
}

create_user_and_dirs() {
  step "Creating the service account and folders"

  if id -u "$APP_USER" >/dev/null 2>&1; then
    ok "User ${APP_USER} already exists"
  else
    useradd --system --home-dir "$INSTALL_DIR" --shell /usr/sbin/nologin "$APP_USER" 2>/dev/null \
      || useradd --system --home-dir "$INSTALL_DIR" --shell /sbin/nologin "$APP_USER"
    ok "Created user ${APP_USER}"
  fi

  # 755 on the install dir: the web server has to traverse it to serve dist/.
  install -d -o "$APP_USER" -g "$APP_USER" -m 755 "$INSTALL_DIR"
  install -d -o "$APP_USER" -g "$APP_USER" -m 750 "$STATE_DIR"
  # Derived from CERT_DIR rather than written out again, so moving CERT_DIR
  # cannot leave its parent uncreated.
  install -d -o root -g root -m 755 "$(dirname "$CERT_DIR")"
  install -d -o root -g root -m 750 "$CERT_DIR"
  ok "Folders ready"
}

copy_application() {
  step "Copying application files"

  # Never copy the source .env over a configured one, and never drag the
  # git history onto a customer machine.
  local excludes=(--exclude=.git --exclude=.env --exclude=deploy --exclude='*.log'
                  --exclude=INSTALL.sh --exclude=CHECK-FIRST.sh --exclude=READ-ME-FIRST.txt)
  if have rsync; then
    rsync -a --delete "${excludes[@]}" "${PAYLOAD_DIR}/" "${INSTALL_DIR}/"
  else
    # tar keeps this to one pass and preserves modes without needing rsync.
    tar -C "$PAYLOAD_DIR" "${excludes[@]}" -cf - . | tar -C "$INSTALL_DIR" -xf -
  fi
  chown -R "$APP_USER":"$APP_USER" "$INSTALL_DIR"
  ok "Application files in place"
}

build_application() {
  if [[ -d "${INSTALL_DIR}/node_modules" ]] && [[ -f "${INSTALL_DIR}/dist/index.html" ]]; then
    ok "Using the bundled dependencies and prebuilt web files"
    return 0
  fi

  (( ONLINE )) || die "This copy needs to be built, but the machine is offline." \
                      "Ask the Sphurana team for the offline bundle, which ships prebuilt."

  step "Installing dependencies and building (this takes a few minutes)"
  ( cd "$INSTALL_DIR" && as_app_user npm ci --no-audit --no-fund >/dev/null )
  ok "Dependencies installed"
  ( cd "$INSTALL_DIR" && as_app_user npm run build >/dev/null )
  ok "Web files built"
}

write_env() {
  step "Writing configuration"

  local secret="${EXISTING_SECRET:-}"
  if [[ -z "$secret" ]]; then
    secret="$(head -c 48 /dev/urandom | base64 -w0)"
    ok "Generated a new session secret"
  else
    ok "Kept the existing session secret (nobody gets logged out)"
  fi

  umask 077
  cat > "$ENV_FILE" <<ENVEOF
# Written by the Sphurana installer on $(date -Is).
# Re-running the installer preserves these values.

SPHURANA_DEV_PASSWORD=${SPH_DEV_PASSWORD}
SPHURANA_APP_PASSWORD=${SPH_APP_PASSWORD}
SESSION_SECRET=${secret}

API_PORT=${API_PORT}
SPHURANA_MAX_BACKENDS=${SPH_MAX_BACKENDS}

# Not read by the app - recorded so that uninstalling knows which firewall
# rule to remove, and so anyone reading this file can see where Sphurana is
# served. Change it here and the firewall rule will be stale; use the
# installer instead.
SPHURANA_HTTPS_PORT=${HTTPS_PORT}

# Kept outside ${INSTALL_DIR} so reinstalling never wipes the screen grants.
SPHURANA_ACCESS_CONFIG=${ACCESS_CONFIG}
ENVEOF
  chown "$APP_USER":"$APP_USER" "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  umask 022
  ok "Configuration written to ${ENV_FILE}"
}

write_service() {
  step "Installing the Sphurana service"

  cat > "/etc/systemd/system/${SERVICE}.service" <<UNITEOF
[Unit]
Description=Sphurana (Postgres operations console)
Documentation=file://${INSTALL_DIR}/DEPLOYMENT.md
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=60
StartLimitBurst=5

[Service]
Type=simple
User=${APP_USER}
Group=${APP_USER}
# Load-bearing: the app reads .env relative to its working directory.
WorkingDirectory=${INSTALL_DIR}
Environment=NODE_ENV=production
# PORT is deliberately NOT set - setting it makes the backend listen on
# PORT+1000 and ignore API_PORT, which breaks the proxy.
ExecStart=${NODE_BIN} server/index.js
Restart=on-failure
RestartSec=5
StandardOutput=journal
StandardError=journal

# Hardening: the app only needs to read its own folder and write its state.
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
ProtectHome=true
ReadWritePaths=${STATE_DIR}

[Install]
WantedBy=multi-user.target
UNITEOF

  systemctl daemon-reload
  systemctl enable "$SERVICE" >/dev/null 2>&1
  ok "Service installed and set to start on boot"
}

install_proxy() {
  step "Installing the web server"

  local caddy="${INSTALL_DIR}/caddy"
  if [[ -x "${SCRIPT_DIR}/vendor/caddy" ]]; then
    install -o root -g root -m 755 "${SCRIPT_DIR}/vendor/caddy" "$caddy"
    ok "Web server taken from the bundle"
  else
    curl -fsSL --max-time 300 -o "$caddy" "$CADDY_URL" \
      || die "Could not download the web server." "Check the internet connection, or use the offline bundle."
    chmod 755 "$caddy"
    ok "Web server downloaded"
  fi

  local tls_line
  if [[ -n "$SPH_TLS_CERT" ]]; then
    install -o root -g root -m 644 "$SPH_TLS_CERT" "${CERT_DIR}/sphurana.crt"
    install -o "$APP_USER" -g "$APP_USER" -m 600 "$SPH_TLS_KEY" "${CERT_DIR}/sphurana.key"
    tls_line="    tls ${CERT_DIR}/sphurana.crt ${CERT_DIR}/sphurana.key"
    SELF_SIGNED=0
    ok "Installed the certificate you provided"
  else
    # The web server issues its own certificate. Same practical result as a
    # self-signed one - browsers on other machines warn on first visit.
    # on_demand so a certificate is minted for whichever address is actually
    # requested, rather than only the one configured at install time.
    tls_line="    tls internal {
        on_demand
    }"
    SELF_SIGNED=1
    ok "The web server will generate its own certificate"
  fi

  cat > "${INSTALL_DIR}/Caddyfile" <<CADDYEOF
# Written by the Sphurana installer. Changes here are overwritten on reinstall.
{
    admin off
    # Caddy would otherwise also bind port 80 to redirect http->https, which
    # would collide with whatever already serves 80 on this machine.
    auto_https disable_redirects
    # And it would otherwise try to install its own root certificate into this
    # machine's trust store on every start. It runs unprivileged so that always
    # fails, logging an alarming ERROR when nothing is wrong - and modifying a
    # customer's trust store is not ours to do anyway. Engineers are told to
    # expect the browser warning instead.
    skip_install_trust
    # Pinned explicitly as well as via XDG_DATA_HOME in the unit, so both
    # platforms keep certificate state in the same known place and the
    # uninstaller removes it with the rest of the state directory.
    storage file_system {
        root ${STATE_DIR}/caddy
    }
}

# Deliberately NO hostname here, just the port. Naming the address the
# engineer typed would bake it into the config, and a machine that gets its
# address by DHCP then stops serving the moment its lease changes - the
# certificate no longer matches any site, and every request dies with an
# opaque "TLS alert internal error" days after the engineer left site.
# Observed on a real install when the laptop's address moved.
#
# A port-only site address matches any Host, and on-demand issuance mints a
# certificate for whatever name or address a client actually asks for. So the
# deployment keeps working through a lease change, via hostname, via IP, or
# via localhost, with no reinstall.
:${HTTPS_PORT} {
${tls_line}

    handle /api/* {
        # 127.0.0.1 is required: the backend only trusts X-Forwarded-For from
        # a proxy on loopback. A proxy anywhere else would collapse every
        # client into one shared login-throttle queue.
        # Caddy sets X-Forwarded-For and X-Forwarded-Proto automatically, and
        # imposes no short read timeout - failed logins are deliberately
        # queued for up to 30 seconds.
        reverse_proxy 127.0.0.1:${API_PORT}
    }

    handle {
        root * ${INSTALL_DIR}/dist
        try_files {path} /index.html
        file_server
    }
}
CADDYEOF
  chown "$APP_USER":"$APP_USER" "${INSTALL_DIR}/Caddyfile"

  cat > "/etc/systemd/system/${PROXY_SERVICE}.service" <<PROXYEOF
[Unit]
Description=Sphurana web server (Caddy)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${APP_USER}
Group=${APP_USER}
WorkingDirectory=${INSTALL_DIR}
ExecStart=${caddy} run --config ${INSTALL_DIR}/Caddyfile --adapter caddyfile
ExecReload=${caddy} reload --config ${INSTALL_DIR}/Caddyfile --adapter caddyfile --force
Restart=on-failure
RestartSec=5
# No CAP_NET_BIND_SERVICE: Sphurana serves on an unprivileged port.
NoNewPrivileges=true
ProtectSystem=full
ProtectHome=true
# Caddy keeps its generated certificate here.
Environment=XDG_DATA_HOME=${STATE_DIR}
Environment=XDG_CONFIG_HOME=${STATE_DIR}
ReadWritePaths=${STATE_DIR}

[Install]
WantedBy=multi-user.target
PROXYEOF

  "$caddy" fmt --overwrite "${INSTALL_DIR}/Caddyfile" >/dev/null 2>&1 || true
  "$caddy" validate --config "${INSTALL_DIR}/Caddyfile" --adapter caddyfile >/dev/null 2>&1 \
    || die "The web server configuration is not valid." \
           "This usually means the server address contains something unexpected. Re-run and enter a plain hostname or IP."

  systemctl daemon-reload
  systemctl enable "$PROXY_SERVICE" >/dev/null 2>&1
  ok "Web server installed"
}

configure_firewall() {
  step "Configuring the firewall"

  if have ufw && ufw status 2>/dev/null | grep -q "Status: active"; then
    ufw allow "${HTTPS_PORT}/tcp" >/dev/null 2>&1 || true
    # The backend binds every interface; only the proxy should reach it.
    ufw deny "${API_PORT}/tcp" >/dev/null 2>&1 || true
    ok "ufw: opened ${HTTPS_PORT}, blocked ${API_PORT}"
  elif have firewall-cmd && systemctl is-active --quiet firewalld 2>/dev/null; then
    firewall-cmd --permanent --add-port="${HTTPS_PORT}/tcp" >/dev/null 2>&1 || true
    firewall-cmd --reload >/dev/null 2>&1 || true
    ok "firewalld: opened ${HTTPS_PORT} (port ${API_PORT} stays closed by default)"
  else
    warn "No active firewall found. Port ${API_PORT} may be reachable from the network."
    warn "Ask the customer's IT team to block port ${API_PORT} from outside this machine."
  fi
}

start_services() {
  step "Starting Sphurana"
  systemctl restart "$SERVICE"
  systemctl restart "$PROXY_SERVICE"
  # The service forks nothing, so "active" is immediate - but give the HTTP
  # listener a moment before the verification step hits it.
  local i
  for i in 1 2 3 4 5 6 7 8 9 10; do
    systemctl is-active --quiet "$SERVICE" && break
    sleep 1
  done
  systemctl is-active --quiet "$SERVICE" \
    || die "The Sphurana service did not start." \
           "Run: journalctl -u ${SERVICE} -n 50 --no-pager - the reason is almost always a bad value in ${ENV_FILE}."
  systemctl is-active --quiet "$PROXY_SERVICE" \
    || die "The Sphurana web server did not start." \
           "Run: journalctl -u ${PROXY_SERVICE} -n 50 --no-pager - usually port ${HTTPS_PORT} is taken by something else."

  # "active" is not "ready". systemd marks a Type=simple unit active the
  # moment the process forks, and the web server then has to generate its own
  # certificate authority and leaf certificate before it can complete a single
  # TLS handshake. On a fresh install that takes a few seconds, and every
  # HTTPS request fails until it finishes - which made verification report
  # three failures on a completely healthy install.
  #
  # So wait for the thing that actually matters: the endpoint answering.
  # Measured on a real install: the web server logs "server running" and
  # starts accepting connections 26ms BEFORE "certificate obtained
  # successfully" - it fetches its certificate asynchronously. A single
  # request fired straight after "active" lands inside that window and fails
  # the TLS handshake, which is exactly what reported three failures on a
  # healthy install. Half-second polling so the normal case costs one tick.
  printf '  Waiting for the web server to be ready'
  local ready=0 i
  for i in $(seq 1 90); do
    if curl_site -o /dev/null "https://${SPH_FQDN}:${HTTPS_PORT}/api/auth/me" 2>/dev/null; then
      ready=1; break
    fi
    printf '.'
    sleep 0.5
  done
  printf '\n'
  if (( ready )); then
    ok "Sphurana is running and answering"
  else
    # Not fatal here: verification runs next and reports precisely what is
    # wrong, which is more useful than a generic timeout message.
    warn "The web server did not answer within 45s - the checks below will show what is wrong."
  fi
}

# ---------------------------------------------------------------- verifying

VERIFY_FAILED=0

verify_step() {
  local label="$1"; shift
  if "$@" >/dev/null 2>&1; then
    ok "$label"
  else
    bad "$label"
    VERIFY_FAILED=$((VERIFY_FAILED + 1))
  fi
}

curl_site() {
  # --resolve points the configured name at loopback, so verification works
  # before the customer's DNS knows the name, while still sending the right
  # SNI. -k because an internally-issued certificate is the normal outcome.
  #
  # It must NOT be used when the address is already an IP literal: curl does
  # no name lookup for one, and passing --resolve anyway makes the request
  # fail outright (empirically: 000 with it, 200 without). An IP is a very
  # normal thing for an engineer to enter - often the only thing reachable
  # from other machines - and this previously failed three verification
  # checks on a completely healthy install.
  if [[ "$SPH_FQDN" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ || "$SPH_FQDN" == *:* ]]; then
    curl -sk --max-time 20 "$@"
  else
    curl -sk --max-time 20 --resolve "${SPH_FQDN}:${HTTPS_PORT}:127.0.0.1" "$@"
  fi
}

check_frontend()  { [[ "$(curl_site -o /dev/null -w '%{http_code}' "https://${SPH_FQDN}:${HTTPS_PORT}/")" == "200" ]]; }
check_api()       { curl_site "https://${SPH_FQDN}:${HTTPS_PORT}/api/auth/me" | grep -q '"authenticated":false'; }
check_login()     {
  curl_site -X POST "https://${SPH_FQDN}:${HTTPS_PORT}/api/auth/login" \
    -H 'Content-Type: application/json' \
    --data-binary "$(printf '{"username":"Sphurana_dev","password":"%s"}' "$SPH_DEV_PASSWORD")" \
    | grep -q '"ok":true'
}
check_state_dir() { as_app_user test -w "$STATE_DIR"; }

verify() {
  step "Checking that everything actually works"

  verify_step "Sphurana service is running"        systemctl is-active --quiet "$SERVICE"
  verify_step "Service will start on boot"         systemctl is-enabled --quiet "$SERVICE"
  verify_step "Web server is running"              systemctl is-active --quiet "$PROXY_SERVICE"
  verify_step "Web page loads over HTTPS"          check_frontend
  verify_step "Backend answers through the proxy"  check_api
  verify_step "Sphurana_dev can sign in"           check_login
  verify_step "Access settings folder is writable" check_state_dir

  if have pg_dump; then
    ok "pg_dump available (Script Generator and Schema Diff will work)"
  else
    warn "pg_dump is missing - Script Generator and Schema Diff will fail. Everything else works."
  fi

  if (( VERIFY_FAILED > 0 )); then
    echo
    printf '  %s%s%s check(s) failed.%s Sphurana is installed but not fully working.\n' \
      "$C_BOLD" "$C_RED" "$VERIFY_FAILED" "$C_RESET"
    printf '  Run this and send the output to the Sphurana team:\n\n'
    printf '      journalctl -u %s -n 50 --no-pager\n\n' "$SERVICE"
    printf '  Full log: %s\n\n' "$LOG_FILE"
    exit 1
  fi
}

summary() {
  printf '\n%s' "$C_GREEN"
  printf '=%.0s' {1..70}; printf '%s\n' "$C_RESET"
  printf '%s  %s is installed and working.%s\n' "$C_BOLD" "$APP_NAME" "$C_RESET"
  printf '%s' "$C_GREEN"; printf '=%.0s' {1..70}; printf '%s\n\n' "$C_RESET"

  printf '  Address:   %shttps://%s:%s/%s\n\n' "$C_BOLD" "$SPH_FQDN" "$HTTPS_PORT" "$C_RESET"

  printf '  %sSign in with:%s\n' "$C_BOLD" "$C_RESET"
  if (( DEV_PASSWORD_IS_DEFAULT )); then
    printf '    Sphurana_dev   %s%s%s   (full access)\n' "$C_BOLD" "$DEFAULT_DEV_PASSWORD" "$C_RESET"
  else
    printf '    Sphurana_dev   (password kept from the previous install on this machine)\n'
  fi
  if (( APP_PASSWORD_IS_DEFAULT )); then
    printf '    Sphurana_app   %s%s%s        (sees nothing until you grant screens)\n' "$C_BOLD" "$DEFAULT_APP_PASSWORD" "$C_RESET"
  else
    printf '    Sphurana_app   (password kept from the previous install on this machine)\n'
  fi
  printf '\n'
  if (( DEV_PASSWORD_IS_DEFAULT || APP_PASSWORD_IS_DEFAULT )); then
    printf '  %sThese are the standard Sphurana passwords - the same at every site.%s\n' "$C_YELLOW" "$C_RESET"
    printf '  If this customer wants their own, edit %s\n' "$ENV_FILE"
    printf '  and run: systemctl restart %s\n\n' "$SERVICE"
  fi

  if (( SELF_SIGNED )); then
    printf '  %sBrowser warning is expected.%s The certificate is self-signed, so the first\n' "$C_YELLOW" "$C_RESET"
    printf '  visit shows a security warning. Click Advanced, then continue. Ask the\n'
    printf '  customer for a proper certificate if they want that warning gone.\n\n'
  fi

  printf '  %sBefore you leave site:%s\n' "$C_BOLD" "$C_RESET"
  printf '    1. Open the address above and sign in as Sphurana_dev.\n'
  printf '    2. Open Access Control and tick the screens Sphurana_app should see.\n'
  printf '       (It sees nothing at all until you do this - that is deliberate.)\n'
  printf '    3. Connect to the customer database once to confirm it is reachable.\n'
  printf '    4. Hand over both passwords to the customer.\n\n'

  printf '  %sIf the customer calls later:%s\n' "$C_BOLD" "$C_RESET"
  printf '    Restart:   systemctl restart %s\n' "$SERVICE"
  printf '    Logs:      journalctl -u %s -n 50 --no-pager\n' "$SERVICE"
  printf '    Settings:  %s\n\n' "$ENV_FILE"

  printf '  %sOne thing to warn them about:%s if someone is using the Query Log screen\n' "$C_BOLD" "$C_RESET"
  printf '  when the server is restarted, the customer database keeps logging every\n'
  printf '  statement until someone resets it. Fix with:\n'
  printf '      cd %s && sudo -u %s npm run cleanup\n\n' "$INSTALL_DIR" "$APP_USER"

  printf '  Install log: %s\n\n' "$LOG_FILE"
}

# -------------------------------------------------------------- uninstall

uninstall() {
  step "Removing ${APP_NAME}"

  if ! confirm "This removes Sphurana from this machine. Continue?"; then
    say "  Cancelled. Nothing was changed."
    exit 0
  fi

  # Read the ports this deployment actually used BEFORE anything is deleted.
  # Assuming the defaults would leave a site installed on custom ports with
  # its real firewall rules still in place, while trying to delete rules that
  # never existed.
  local un_api_port="$API_PORT" un_https_port="$HTTPS_PORT" v
  if [[ -f "$ENV_FILE" ]]; then
    v="$(grep -E '^API_PORT=' "$ENV_FILE" | cut -d= -f2- || true)"
    [[ -n "$v" ]] && un_api_port="$v"
    v="$(grep -E '^SPHURANA_HTTPS_PORT=' "$ENV_FILE" | cut -d= -f2- || true)"
    [[ -n "$v" ]] && un_https_port="$v"
  fi

  systemctl stop "$SERVICE" 2>/dev/null || true
  systemctl disable "$SERVICE" 2>/dev/null || true
  rm -f "/etc/systemd/system/${SERVICE}.service"
  systemctl daemon-reload
  ok "Service removed"

  systemctl stop "$PROXY_SERVICE" 2>/dev/null || true
  systemctl disable "$PROXY_SERVICE" 2>/dev/null || true
  rm -f "/etc/systemd/system/${PROXY_SERVICE}.service"
  systemctl daemon-reload
  ok "Web server removed"

  # Mirrors configure_firewall. Rules for 80/443 are never touched here
  # because they were never created here - they belong to whatever else
  # serves on this machine.
  # Note the guard is only "is ufw installed", not "is ufw active" as it is
  # when adding the rules. Removal has to be the more liberal of the two: if
  # ufw were disabled between install and uninstall, an active-only check
  # would leave Sphurana's rules sitting in its config forever. Deleting a
  # rule that was never there is harmless.
  if have ufw; then
    ufw delete allow "${un_https_port}/tcp" >/dev/null 2>&1 || true
    ufw delete deny "${un_api_port}/tcp" >/dev/null 2>&1 || true
    ok "ufw: cleared any Sphurana rules for ${un_https_port} and ${un_api_port}"
  elif have firewall-cmd; then
    firewall-cmd --permanent --remove-port="${un_https_port}/tcp" >/dev/null 2>&1 || true
    firewall-cmd --reload >/dev/null 2>&1 || true
    ok "firewalld: cleared any Sphurana rule for ${un_https_port}"
  else
    say "  No active firewall found - no rules to remove."
  fi

  rm -rf "$INSTALL_DIR" "$(dirname "$CERT_DIR")"
  ok "Application files removed"

  # Only the runtime this installer unpacked, and only symlinks pointing into
  # it - never a Node that was already on the machine.
  if [[ -d "$NODE_RUNTIME_DIR" ]]; then
    local b
    for b in node npm npx; do
      if [[ -L "/usr/local/bin/${b}" ]] && [[ "$(readlink -f "/usr/local/bin/${b}")" == "${NODE_RUNTIME_DIR}"/* ]]; then
        rm -f "/usr/local/bin/${b}"
      fi
    done
    rm -rf "$NODE_RUNTIME_DIR"
    ok "Bundled Node.js runtime removed"
  fi

  if confirm "Also delete the saved access settings (${STATE_DIR})?"; then
    rm -rf "$STATE_DIR"
    ok "Access settings removed"
  else
    say "  Kept ${STATE_DIR} - a future reinstall will pick it up."
  fi

  if id -u "$APP_USER" >/dev/null 2>&1 && confirm "Delete the ${APP_USER} system account?"; then
    userdel "$APP_USER" 2>/dev/null || true
    ok "Account removed"
  fi

  printf '\n  %s is no longer installed on this machine.\n\n' "$APP_NAME"
}

# ------------------------------------------------------------------- main

main() {
  local ORIG_ARGS=("$@")
  while (( $# > 0 )); do
    case "$1" in
      --check)       MODE="check" ;;
      --uninstall)   MODE="uninstall" ;;
      --answers)     ANSWERS_FILE="${2:-}"; shift ;;
      --unattended)  UNATTENDED=1 ;;
      -h|--help)     usage; exit 0 ;;
      *)             usage; exit 1 ;;
    esac
    shift
  done

  EXISTING_SECRET=""
  SELF_SIGNED=0
  DEV_PASSWORD_IS_DEFAULT=1
  APP_PASSWORD_IS_DEFAULT=1

  [[ "$(id -u)" == "0" ]] || die "This installer must be run as root." "Run it again with: sudo $0 ${ORIG_ARGS[*]:-}"

  # Everything from here is captured for support.
  touch "$LOG_FILE" 2>/dev/null || LOG_FILE="/tmp/sphurana-install.log"
  # 600 before anything is written to it. Everything this script prints is
  # teed here, and that includes the closing summary with the account
  # passwords in it - root's default umask would otherwise leave them
  # world-readable in /var/log for any local user to read.
  chmod 600 "$LOG_FILE" 2>/dev/null || true
  exec > >(tee -a "$LOG_FILE") 2>&1

  printf '\n%s  %s installer%s\n' "$C_BOLD" "$APP_NAME" "$C_RESET"
  printf '  %s\n' "$(date)"

  detect_os
  check_connectivity

  if [[ "$MODE" == "uninstall" ]]; then
    uninstall
    exit 0
  fi

  load_answers
  reuse_existing_env
  preflight

  if [[ "$MODE" == "check" ]]; then
    printf '\n  Check finished. %sNothing on this machine was changed.%s\n\n' "$C_BOLD" "$C_RESET"
    exit 0
  fi

  if ! (( UNATTENDED )) && [[ ! -t 0 ]]; then
    die "This installer asks questions, but it is not running in a terminal." \
        "Run it directly on the server, or use --answers FILE --unattended."
  fi

  gather_answers
  install_packages
  create_user_and_dirs
  copy_application
  build_application
  write_env
  write_service
  install_proxy
  configure_firewall
  start_services
  verify
  summary
}

main "$@"
