#!/usr/bin/env bash
# One-time setup of a fresh Ubuntu VPS, run as root. Safe to run again (as deploy, with sudo).
#   scp deploy/server-setup.sh root@<host>: && ssh root@<host> bash server-setup.sh
# Creates the deploy user with root's SSH keys, turns off root and password logins, lets in only ports
# 22, 80 and 443, turns on automatic security updates, installs Docker and rsync, and sets the clock to UTC.
set -euo pipefail

DEPLOY_USER=deploy
export DEBIAN_FRONTEND=noninteractive

[ "$(id -u)" = 0 ] || { echo "Run this as root" >&2; exit 1; }
. /etc/os-release
[ "$ID" = ubuntu ] || { echo "This script is for Ubuntu, not $PRETTY_NAME" >&2; exit 1; }
# The deploy user gets the keys you log in to root with, so there must be some before root logins go off
[ -s /root/.ssh/authorized_keys ] || { echo "Add your SSH key for root first: ssh-copy-id root@<host>" >&2; exit 1; }

# The backup cron line (0 18 * * * = 02:00 WITA) assumes a UTC clock; some providers ship Asia/Jakarta
timedatectl set-timezone UTC

apt-get update -q
apt-get install -y -q ca-certificates curl rsync ufw unattended-upgrades openssh-server

# Docker from Docker's own repository: Ubuntu's docker.io has no Compose plugin
install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
chmod a+r /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu ${UBUNTU_CODENAME:-$VERSION_CODENAME} stable" > /etc/apt/sources.list.d/docker.list
apt-get update -q
apt-get install -y -q docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
systemctl enable --now docker

# The docker group is already root-equivalent, so a sudo password would only be one more secret to keep.
# What protects the server is the SSH key.
id "$DEPLOY_USER" > /dev/null 2>&1 || useradd --create-home --shell /bin/bash "$DEPLOY_USER"
usermod -aG docker,sudo "$DEPLOY_USER"
echo "$DEPLOY_USER ALL=(ALL) NOPASSWD:ALL" > "/etc/sudoers.d/90-$DEPLOY_USER"
chmod 440 "/etc/sudoers.d/90-$DEPLOY_USER"
visudo -cqf "/etc/sudoers.d/90-$DEPLOY_USER"
home="/home/$DEPLOY_USER"
install -d -m 700 -o "$DEPLOY_USER" -g "$DEPLOY_USER" "$home/.ssh"
# Only the first time, so keys added to deploy later survive a rerun
[ -s "$home/.ssh/authorized_keys" ] || install -m 600 -o "$DEPLOY_USER" -g "$DEPLOY_USER" /root/.ssh/authorized_keys "$home/.ssh/authorized_keys"

# Each folder named, so none is left owned by root in between
install -d -o "$DEPLOY_USER" -g "$DEPLOY_USER" /srv/academic /srv/academic/api /srv/academic/api/deploy
install -d -m 700 -o "$DEPLOY_USER" -g "$DEPLOY_USER" /srv/academic/backups

# 00- so these win: sshd keeps the first value it reads, and cloud images ship 50-cloud-init.conf with passwords on
cat > /etc/ssh/sshd_config.d/00-hardening.conf << 'EOF'
PermitRootLogin no
PasswordAuthentication no
KbdInteractiveAuthentication no
EOF
sshd -t
for want in 'permitrootlogin no' 'passwordauthentication no' 'kbdinteractiveauthentication no'; do
  sshd -T | grep -qx "$want" || { echo "sshd didn't take '$want'; check /etc/ssh/sshd_config.d/" >&2; exit 1; }
done
systemctl reload ssh

# Docker publishes container ports past these rules, so compose.prod.yml must publish only Caddy's 80 and 443
ufw default deny incoming
ufw default allow outgoing
ufw allow 22/tcp
ufw allow 80/tcp
ufw allow 443/tcp
ufw --force enable

cat > /etc/apt/apt.conf.d/20auto-upgrades << 'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
EOF
# Kernel fixes only apply after a reboot. 19:30 UTC is 03:30 WITA, after the 02:00 backup. Docker starts at
# boot and the containers come back on their own (restart: unless-stopped).
cat > /etc/apt/apt.conf.d/52reboot << 'EOF'
Unattended-Upgrade::Automatic-Reboot "true";
Unattended-Upgrade::Automatic-Reboot-Time "19:30";
EOF

echo
echo "Done. Root and password logins are off. Before closing anything, check in a new terminal:"
echo "  ssh $DEPLOY_USER@<host> docker ps"
