#!/bin/bash
# The relay on an Azure VM (Debian 12, any size with 1 GB): passed as cloud-init "custom data" when the VM is
# created (relay/deploy-azure.mjs --create). Installs Node 24 and Caddy, runs the relay behind Caddy, which gets
# the HTTPS certificate for <ip-with-dashes>.sslip.io by itself. The relay code is pushed later with
# `az vm run-command` (deploy-azure.mjs), so no SSH port is open: only 80 (certificate) and 443.
# __HOST__ is replaced with the sslip.io name of the VM's static public IP before the VM is created.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
HOST="__HOST__"

if ! node -v 2>/dev/null | grep -q '^v24'; then
  curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
  apt-get install -y nodejs
fi
if ! command -v caddy >/dev/null; then
  apt-get install -y debian-keyring debian-archive-keyring apt-transport-https gnupg curl
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --batch --yes --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update
  apt-get install -y caddy
fi

mkdir -p /opt/dw
[ -s /opt/dw/relay.mjs ] || echo 'console.log("no relay code yet")' > /opt/dw/relay.mjs

cat > /etc/caddy/Caddyfile <<EOF
$HOST {
  encode gzip
  reverse_proxy 127.0.0.1:8080 {
    flush_interval -1
  }
}
EOF
systemctl reload caddy || systemctl restart caddy

cat > /etc/systemd/system/dw-relay.service <<'EOF'
[Unit]
Description=Dreamwalker relay
After=network-online.target
StartLimitIntervalSec=0
[Service]
Environment=PORT=8080
ExecStart=/usr/bin/node /opt/dw/relay.mjs
Restart=always
RestartSec=1
DynamicUser=yes
MemoryMax=600M
[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable dw-relay
systemctl restart dw-relay
