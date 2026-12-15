#!/bin/sh
set -eu
if [ "${RENEWED_LINEAGE:-}" = /etc/letsencrypt/live/ai-online-hub ]; then
    systemctl kill --kill-whom=main --signal=HUP ai-online-hub.service
fi
