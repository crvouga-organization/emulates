#!/bin/bash
set -euo pipefail
# This script is PUBLIC metadata. Never put credentials here.
systemctl disable --now ssh.socket ssh.service || true
install -d -m 0755 /opt/mockingbird /etc/systemd/journald.conf.d /etc/apt/apt.conf.d /etc/sysctl.d
cat >/etc/systemd/journald.conf.d/mockingbird.conf <<'JRN'
[Journal]
SystemMaxUse=64M
RuntimeMaxUse=32M
MaxRetentionSec=14day
JRN
systemctl restart systemd-journald || true
cat >/etc/apt/apt.conf.d/51mockingbird-unattended <<'APT'
Unattended-Upgrade::Remove-Unused-Kernel-Packages "true";
Unattended-Upgrade::Remove-New-Unused-Dependencies "true";
Unattended-Upgrade::Remove-Unused-Dependencies "true";
Unattended-Upgrade::Automatic-Reboot "true";
Unattended-Upgrade::Automatic-Reboot-Time "04:30";
APT::Periodic::AutocleanInterval "7";
APT
cat >/etc/sysctl.d/99-mockingbird.conf <<'SYS'
kernel.panic = 10
kernel.panic_on_oops = 1
SYS
sysctl --system || true
cat >/etc/systemd/system/mockingbird.service <<'UNIT'
[Unit]
Description=Mockingbird TCP gateway
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=0

[Service]
DynamicUser=yes
ExecStart=/opt/mockingbird/tcp
LoadCredential=fullchain.pem:/etc/letsencrypt/live/@HOST@/fullchain.pem
LoadCredential=privkey.pem:/etc/letsencrypt/live/@HOST@/privkey.pem
Restart=always
RestartSec=3
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictNamespaces=yes
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
IPAddressDeny=link-local
TasksMax=32
PrivateTmp=yes
PrivateDevices=yes
RestrictSUIDSGID=yes
CapabilityBoundingSet=
MemoryHigh=270M
MemoryMax=320M
LimitNOFILE=32768
LimitCORE=0

[Install]
WantedBy=multi-user.target
UNIT
cat >/usr/local/sbin/bootstrap-gateway <<'BOOT'
#!/bin/bash
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get -o Acquire::Retries=3 update
apt-get -o Acquire::Retries=3 install -y --no-install-recommends certbot unattended-upgrades curl ca-certificates
apt-get clean
curl -fsS --max-time 60 --retry 3 https://mockingbird.codes/tcp/@SHA@.bin -o /opt/mockingbird/tcp.new
echo '@SHA@  /opt/mockingbird/tcp.new' | sha256sum -c -
chmod 755 /opt/mockingbird/tcp.new
mv /opt/mockingbird/tcp.new /opt/mockingbird/tcp
mkdir -p /etc/letsencrypt/renewal-hooks/deploy
printf '#!/bin/sh\nsystemctl restart mockingbird.service\n' >/etc/letsencrypt/renewal-hooks/deploy/mockingbird
chmod 755 /etc/letsencrypt/renewal-hooks/deploy/mockingbird
addr=$(curl -fsS --max-time 5 http://169.254.169.254/metadata/v1/interfaces/public/0/ipv4/address)
timeout 600 bash -c 'until getent ahostsv4 @HOST@ | grep -Fq "$1 "; do sleep 10; done' _ "$addr"
certbot certonly --standalone --non-interactive --agree-tos --register-unsafely-without-email --keep-until-expiring -d @HOST@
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
