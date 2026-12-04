#!/usr/bin/env bash
# Sauvegarde quotidienne : base + justificatifs. Garde 30 jours.
# crontab -e  →  15 3 * * * /home/ubuntu/ndf/deploy/backup.sh >> /home/ubuntu/ndf/backups/backup.log 2>&1
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p backups
STAMP=$(date +%F)
docker compose exec -T db pg_dump -U ndf -d ndf | gzip > "backups/db-$STAMP.sql.gz"
tar -czf "backups/uploads-$STAMP.tar.gz" uploads
find backups -name '*.gz' -mtime +30 -delete
echo "$(date -Is) sauvegarde OK"
