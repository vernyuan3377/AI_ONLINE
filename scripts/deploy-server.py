import io
import os
import re
import subprocess
import sys
import tarfile

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
PROJECT_ROOT = os.path.abspath(os.path.join(SCRIPT_DIR, ".."))
SERVER_SRC = os.path.join(PROJECT_ROOT, "server")
SSH_TARGET = os.environ.get("AI_HUB_SSH_TARGET", "")
PUBLIC_HOST = os.environ.get("AI_HUB_PUBLIC_HOST", "")
SSH_EXE = os.environ.get("SSH_EXE", r"C:\Windows\System32\OpenSSH\ssh.exe")


def build_server_bundle(src_dir: str) -> bytes:
    """Package server/ into an in-memory tar.gz archive, excluding caches and runtime data."""
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        for root, dirs, files in os.walk(src_dir):
            dirs[:] = [d for d in dirs if d not in ("__pycache__", "data")]
            for fname in files:
                if fname.endswith((".pyc", ".pyo")):
                    continue
                full = os.path.join(root, fname)
                rel = os.path.relpath(full, src_dir).replace("\\", "/")
                tar.add(full, arcname=rel)
    return buf.getvalue()


REMOTE_SETUP_SCRIPT = r"""
set -e
export DEBIAN_FRONTEND=noninteractive
CERT=/etc/letsencrypt/live/ai-online-hub
test -r "$CERT/privkey.pem" && openssl x509 -in "$CERT/fullchain.pem" -checkend 600 -noout || {
    echo "Provision the ai-online-hub TLS certificate before deploying (see docs/HANDOVER.md)." >&2
    exit 1
}

# 1. Ensure 1GB swapfile exists on low-RAM droplets
if [ ! -f /swapfile ]; then
    fallocate -l 1G /swapfile || dd if=/dev/zero of=/swapfile bs=1M count=1024
    chmod 600 /swapfile
    mkswap /swapfile
    swapon /swapfile
    grep -q '/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

# 2. Extract server bundle into /opt/ai-online-hub (preserves data/server_config.json & hub.db)
mkdir -p /opt/ai-online-hub/data
tar -xzf - -C /opt/ai-online-hub

# 3. Ensure aiohttp dependency is installed
if ! python3 -c "import aiohttp, cryptography" >/dev/null 2>&1; then
    apt-get update -qq
    apt-get install -y -qq python3-aiohttp python3-cryptography
fi

# 4. Open port 80 if ufw is active
if command -v ufw >/dev/null 2>&1; then
    if ufw status | grep -q "Status: active"; then
        ufw allow 80/tcp >/dev/null 2>&1 || true
        ufw allow 443/tcp >/dev/null
    fi
fi

# 5. Install and restart systemd unit
sed '/^\[Service\]$/a Environment=AI_HUB_PUBLIC_HOST=hub.example.com' /opt/ai-online-hub/ai-online-hub.service > /etc/systemd/system/ai-online-hub.service
install -d /etc/letsencrypt/renewal-hooks/deploy /var/lib/ai-online-acme/.well-known/acme-challenge
install -m 755 /opt/ai-online-hub/reload-certificate.sh /etc/letsencrypt/renewal-hooks/deploy/ai-online-hub
systemctl daemon-reload
systemctl enable ai-online-hub.service
systemctl restart ai-online-hub.service
sleep 2
systemctl is-active ai-online-hub.service
curl -fsS --connect-to hub.example.com:443:127.0.0.1:443 https://hub.example.com/api/health
echo ""
echo "DEPLOY_SUCCESS"
"""


def main() -> int:
    if not os.path.isdir(SERVER_SRC):
        sys.stderr.write(f"Missing server directory: {SERVER_SRC}\n")
        return 1

    if not SSH_TARGET or SSH_TARGET.startswith("-") or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9.-]*", PUBLIC_HOST):
        sys.stderr.write("Set AI_HUB_SSH_TARGET and AI_HUB_PUBLIC_HOST before deploying.\n")
        return 1

    bundle_bytes = build_server_bundle(SERVER_SRC)
    env = os.environ.copy()
    if env.get("SSH_ASKPASS"):
        env.setdefault("SSH_ASKPASS_REQUIRE", "force")
        env.setdefault("DISPLAY", "dummy:0")

    cmd = [
        SSH_EXE,
        "-o", "StrictHostKeyChecking=accept-new",
        "-o", "ConnectTimeout=20",
        SSH_TARGET,
        REMOTE_SETUP_SCRIPT.replace("hub.example.com", PUBLIC_HOST),
    ]
    proc = subprocess.run(cmd, input=bundle_bytes, env=env)
    return proc.returncode


if __name__ == "__main__":
    sys.exit(main())
