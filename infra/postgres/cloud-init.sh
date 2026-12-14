#!/bin/bash
set -euo pipefail
# This script is PUBLIC metadata. Never put credentials here.
systemctl disable --now ssh.socket ssh.service || true
install -d -m 0755 /opt/mockingbird
echo '@GATEWAY@' | base64 -d | gzip -dc > /opt/mockingbird/gateway.mjs
cat >/etc/systemd/system/mockingbird.service <<'UNIT'
[Unit]
Description=Mockingbird PostgreSQL TLS gateway
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=0

[Service]
DynamicUser=yes
ExecStart=/usr/bin/node /opt/mockingbird/gateway.mjs
LoadCredential=fullchain.pem:/etc/letsencrypt/live/db.mockingbird.codes/fullchain.pem
LoadCredential=privkey.pem:/etc/letsencrypt/live/db.mockingbird.codes/privkey.pem
Restart=always
RestartSec=3
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
RestrictSUIDSGID=yes
CapabilityBoundingSet=
MemoryMax=180M
LimitNOFILE=1024
LimitCORE=0

[Install]
WantedBy=multi-user.target
UNIT
cat >/usr/local/sbin/bootstrap-gateway <<'BOOT'
#!/bin/bash
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get -o Acquire::Retries=3 update
apt-get -o Acquire::Retries=3 install -y --no-install-recommends nodejs node-ws certbot unattended-upgrades curl ca-certificates
node --check /opt/mockingbird/gateway.mjs
mkdir -p /etc/letsencrypt/renewal-hooks/deploy
printf '#!/bin/sh\nsystemctl restart mockingbird.service\n' >/etc/letsencrypt/renewal-hooks/deploy/mockingbird
chmod 755 /etc/letsencrypt/renewal-hooks/deploy/mockingbird
addr=$(curl -fsS --max-time 5 http://169.254.169.254/metadata/v1/interfaces/public/0/ipv4/address)
timeout 600 bash -c 'until getent ahostsv4 db.mockingbird.codes | grep -Fq "$1 "; do sleep 10; done' _ "$addr"
certbot certonly --standalone --non-interactive --agree-tos --register-unsafely-without-email --keep-until-expiring -d db.mockingbird.codes
systemctl enable --now certbot.timer mockingbird.service
BOOT
chmod 755 /usr/local/sbin/bootstrap-gateway
cat >/etc/systemd/system/bootstrap-gateway.service <<'UNIT'
[Unit]
Description=Install gateway and obtain TLS certificate
After=network-online.target cloud-final.service
Wants=network-online.target
StartLimitIntervalSec=0
ConditionPathExists=!/var/lib/gateway-installed

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/bootstrap-gateway
ExecStartPost=/usr/bin/touch /var/lib/gateway-installed
Restart=on-failure
RestartSec=300
TimeoutStartSec=25min

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable bootstrap-gateway.service
systemctl start --no-block bootstrap-gateway.service
