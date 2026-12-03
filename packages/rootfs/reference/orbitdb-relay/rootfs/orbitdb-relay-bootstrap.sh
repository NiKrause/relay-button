#!/usr/bin/env bash
set -euo pipefail

INSTALL_DIR="${INSTALL_DIR:-/opt/orbitdb-relay}"
SERVICE_USER="${SERVICE_USER:-orbitdb-relay}"
DATA_DIR="${DATA_DIR:-/var/lib/orbitdb-relay}"
ENV_FILE="${ENV_FILE:-/etc/default/orbitdb-relay}"
NODE_MIN_MAJOR="${NODE_MIN_MAJOR:-22}"
CADDY_READY_FILE="${CADDY_READY_FILE:-/etc/default/orbitdb-relay.caddy-ready}"

if [ ! -d "${INSTALL_DIR}" ]; then
  echo "Missing ${INSTALL_DIR}; the rootfs build did not copy orbitdb-relay."
  exit 1
fi

export DEBIAN_FRONTEND=noninteractive

# Every download below has a time limit. This script runs inside
# virt-customize, which shows a command's output only when the command fails:
# a download that hangs instead (2026-11-16: three image builds sat here for
# 50+ minutes without a line of output) gives no clue which source it was.
# With a limit the build fails within minutes, and the "[bootstrap] ..." line
# before the failure names the step.
step() {
  echo "[bootstrap] $1" >&2
}
APT_OPTIONS=(-o Acquire::http::Timeout=60 -o Acquire::https::Timeout=60 -o Acquire::Retries=3)
export npm_config_fetch_timeout=60000 npm_config_fetch_retries=3

step "apt-get update"
timeout 600 apt-get "${APT_OPTIONS[@]}" update
step "apt-get install base packages"
timeout 900 apt-get "${APT_OPTIONS[@]}" install -y ca-certificates curl gnupg python3 python3-pip build-essential caddy openssh-server
# The CRN injects the deployer's SSH key via the INSTANCE message, but the key
# is useless without a running sshd — image generations without openssh-server
# made live debugging impossible (connection refused on the mapped port 22).
systemctl enable ssh || true

if ! command -v node >/dev/null 2>&1 || [ "$(node -p "process.versions.node.split('.')[0]" 2>/dev/null || echo 0)" -lt "${NODE_MIN_MAJOR}" ]; then
  step "NodeSource setup"
  curl -fsSL --max-time 120 https://deb.nodesource.com/setup_22.x | timeout 600 bash -
  step "apt-get install nodejs"
  timeout 900 apt-get "${APT_OPTIONS[@]}" install -y nodejs
fi

rm -rf /var/lib/apt/lists/*

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js ${NODE_MIN_MAJOR}+ installation failed." >&2
  exit 1
fi

if ! command -v npm >/dev/null 2>&1; then
  echo "npm is unavailable after installing Node.js." >&2
  exit 1
fi

step "pip install eth-account"
timeout 600 python3 -m pip install --timeout 60 --retries 3 --break-system-packages --no-cache-dir eth-account

mkdir -p "${DATA_DIR}" "$(dirname "${ENV_FILE}")"

if ! id "${SERVICE_USER}" >/dev/null 2>&1; then
  useradd --system --home "${DATA_DIR}" --create-home --shell /usr/sbin/nologin "${SERVICE_USER}"
fi

chown -R "${SERVICE_USER}:${SERVICE_USER}" "${DATA_DIR}" "${INSTALL_DIR}"

install_command="cd '${INSTALL_DIR}' && npm install --omit=dev"
if [ -f "${INSTALL_DIR}/pnpm-lock.yaml" ] && command -v corepack >/dev/null 2>&1; then
  package_manager="$(
    node -e "const fs=require('fs'); const pkg=JSON.parse(fs.readFileSync(process.argv[1], 'utf8')); process.stdout.write(pkg.packageManager || '')" \
      "${INSTALL_DIR}/package.json" 2>/dev/null || true
  )"
  if [ -n "${package_manager}" ]; then
    install_command="cd '${INSTALL_DIR}' && export COREPACK_HOME='${DATA_DIR}/.cache/corepack' && mkdir -p \"\$COREPACK_HOME\" && corepack prepare '${package_manager}' --activate && corepack pnpm install --prod --frozen-lockfile"
  fi
fi

step "install relay dependencies: ${install_command}"
if command -v runuser >/dev/null 2>&1; then
  timeout 1200 runuser -u "${SERVICE_USER}" -- env HOME="${DATA_DIR}" \
    npm_config_fetch_timeout="${npm_config_fetch_timeout}" npm_config_fetch_retries="${npm_config_fetch_retries}" \
    bash -lc "${install_command}"
elif command -v sudo >/dev/null 2>&1; then
  timeout 1200 sudo -u "${SERVICE_USER}" env HOME="${DATA_DIR}" \
    npm_config_fetch_timeout="${npm_config_fetch_timeout}" npm_config_fetch_retries="${npm_config_fetch_retries}" \
    bash -lc "${install_command}"
else
  echo "Need runuser or sudo to install dependencies as ${SERVICE_USER}." >&2
  exit 1
fi

# Drop toolchains and caches after dependency installation so the prebaked
# qcow2 reflects the runtime footprint rather than the build footprint.
step "clean up build toolchain"
apt-get purge -y build-essential
apt-get autoremove -y
apt-get clean
rm -rf /var/lib/apt/lists/*
rm -rf "${DATA_DIR}/.cache/corepack" "${DATA_DIR}/.npm" "${DATA_DIR}/.cache/npm"
rm -rf "${INSTALL_DIR}/node_modules/.cache"

mkdir -p "${INSTALL_DIR}/node_modules"
ln -sfn "${INSTALL_DIR}" "${INSTALL_DIR}/node_modules/orbitdb-relay"

cat > /usr/local/bin/orbitdb-relay <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
exec /usr/bin/node /opt/orbitdb-relay/dist/cli.js "$@"
EOF
chmod 0755 /usr/local/bin/orbitdb-relay

if [ -f "${INSTALL_DIR}/deploy/orbitdb-relay.env.example" ] && [ ! -f "${ENV_FILE}" ]; then
  cp "${INSTALL_DIR}/deploy/orbitdb-relay.env.example" "${ENV_FILE}"
fi

touch "${ENV_FILE}"
chmod 0640 "${ENV_FILE}"
chown "root:${SERVICE_USER}" "${ENV_FILE}"
rm -f "${CADDY_READY_FILE}"

mkdir -p /etc/caddy /etc/systemd/system/caddy.service.d
cat > /etc/systemd/system/caddy.service.d/orbitdb-relay.conf <<EOF
[Unit]
ConditionPathExists=${CADDY_READY_FILE}
EOF

write_env_var() {
  local key="$1"
  local value="$2"

  if grep -Eq "^[#[:space:]]*${key}=" "${ENV_FILE}"; then
    sed -i "s|^[#[:space:]]*${key}=.*|${key}=${value}|" "${ENV_FILE}"
  else
    printf '%s=%s\n' "${key}" "${value}" >> "${ENV_FILE}"
  fi
}

write_env_var "DATASTORE_PATH" "${DATA_DIR}"
write_env_var "METRICS_PORT" "9090"
# The HTTP API is unauthenticated. It listens on loopback, Caddy forwards the
# routes apps use, and 9090 is not port-forwarded. orbitdb-relay >= 0.11.2
# defaults to loopback too; this keeps an older build from binding 0.0.0.0.
write_env_var "METRICS_HOST" "127.0.0.1"
# No app fetches content through the relay's IPFS gateway, and it serves any
# block whose CID a caller knows (GHSA-jm66-q5wm-qf72). The full database
# listing is off by default in the relay (RELAY_PINNING_LIST_ALL unset).
write_env_var "RELAY_IPFS_GATEWAY" "off"
write_env_var "METRICS_HTTPS_ENABLED" "0"
write_env_var "RELAY_TCP_PORT" "9091"
write_env_var "RELAY_WS_PORT" "9092"
write_env_var "RELAY_WEBRTC_PORT" "9093"
write_env_var "RELAY_QUIC_PORT" "9094"
write_env_var "RELAY_DISABLE_WEBRTC" "1"
# Bootstrap MUST stay enabled. The relay needs public IPFS/DHT peers so libp2p
# AutoNAT can confirm a public address — the precondition for AutoTLS to fetch
# the `*.libp2p.direct` certificate. With bootstrap disabled the relay comes up
# isolated (0 peers, empty DHT routing table), AutoNAT never confirms, and
# AutoTLS silently stops serving certs ("no public addresses"), so browsers can
# only reach it through the Caddy `2n6.me` proxy. RELAY_DISABLE_BOOTSTRAP=1 is
# for tests / deliberately isolated deployments only.
write_env_var "RELAY_DISABLE_BOOTSTRAP" "0"
# The kad-DHT must stay OFF on these 2 GB Aleph VMs. With it enabled the relay
# announces itself into the public DHT and is then flooded with inbound
# WebSocket connections: sockets pile up in CLOSE-WAIT (hundreds within
# minutes), the single-threaded Node event loop saturates, and the process
# hangs — /health, metrics and every libp2p transport stop responding while the
# VM, Caddy and the TCP listeners still look healthy. `connectionManager
# .maxConnections` does not prevent this: it bounds established connections,
# not the inbound churn. Bootstrap above stays enabled, which gives AutoNAT the
# handful of public peers it needs to confirm an address so AutoTLS can still
# fetch its `*.libp2p.direct` certificate. Set RELAY_DISABLE_DHT=0 only on a
# host that can absorb full DHT server load.
write_env_var "RELAY_DISABLE_DHT" "1"
write_env_var "ENABLE_GENERAL_LOGS" "1"
write_env_var "DEBUG" "'libp2p:websockets:listener'"
