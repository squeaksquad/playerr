#!/bin/bash
# Nightly Playerr backup: R2 audio (copy, never delete) and the D1 database.
# Meant for cron on a NAS or any always-on Linux box; see README.md. Everything
# goes to log/backup.log; on failure one line also goes to stderr, so cron
# reports it.
#
# Lives in <backup dir>/bin/ and uses <backup dir>/{conf,r2,d1,log}. Set
# PLAYERR_BACKUP_DIR to use another directory.
set -uo pipefail
BASE="${PLAYERR_BACKUP_DIR:-$(cd "$(dirname "$0")/.." && pwd)}"
KEEP_DUMPS="${KEEP_DUMPS:-60}"
mkdir -p "$BASE/r2" "$BASE/d1" "$BASE/log"
set -a; . "$BASE/conf/backup.env"; set +a
exec 3>&2 >>"$BASE/log/backup.log" 2>&1
exec 9>"$BASE/log/.lock"; flock -n 9 || { echo "$(date -Is) another run is in progress"; exit 0; }
echo "=== $(date -Is) start"
rc=0
export RCLONE_CONFIG=/dev/null RCLONE_CONFIG_R2_TYPE=s3 RCLONE_CONFIG_R2_PROVIDER=Cloudflare RCLONE_CONFIG_R2_REGION=auto \
  RCLONE_CONFIG_R2_NO_CHECK_BUCKET=true RCLONE_CONFIG_R2_ACCESS_KEY_ID="$R2_ACCESS_KEY_ID" \
  RCLONE_CONFIG_R2_SECRET_ACCESS_KEY="$R2_SECRET_ACCESS_KEY" RCLONE_CONFIG_R2_ENDPOINT="$R2_ENDPOINT"

# 1. R2: copy only. Keys are content-addressed, so objects never change, and
#    something deleted in R2 stays here.
rclone copy "R2:$R2_BUCKET" "$BASE/r2" --checksum --transfers 4 --stats-one-line --stats 0 -v || { echo "r2 copy FAILED"; rc=1; }
rclone check "R2:$R2_BUCKET" "$BASE/r2" --one-way || { echo "r2 check FAILED (something in R2 is missing or different here)"; rc=1; }
# Multipart uploads have no MD5 for rclone to compare, but every key is the
# SHA-256 of its content, so check each file against its own name.
bad=0; while IFS= read -r -d '' f; do n=$(basename "$f"); [ "${n%%.*}" = "$(sha256sum "$f" | cut -c1-64)" ] || { echo "r2 CORRUPT: $f does not match its name"; bad=1; }; done < <(find "$BASE/r2" -type f -print0)
[ $bad -eq 0 ] && echo "r2: every file matches its SHA-256 name" || rc=1
echo "r2: $(find "$BASE/r2" -type f | wc -l) files, $(du -sh --apparent-size "$BASE/r2" | cut -f1)"

# 2. D1: dated dump, restore-tested by the script before it is kept.
python3 "$BASE/bin/d1_dump.py" "$BASE/d1/playerr-$(date +%F).sql.gz" || rc=1
ls -1t "$BASE"/d1/playerr-*.sql.gz 2>/dev/null | tail -n +$((KEEP_DUMPS + 1)) | xargs -r rm -f --

# To test that a failure reaches you: touch conf/fail-once. The next run does
# the whole backup, then reports failure once.
if [ -e "$BASE/conf/fail-once" ]; then rm -f "$BASE/conf/fail-once"; echo "test failure requested (conf/fail-once)"; rc=1; fi

if [ $rc -eq 0 ]; then date -Is > "$BASE/log/last-success"; echo "=== $(date -Is) ok"
else echo "=== $(date -Is) FAILED"; echo "Playerr backup FAILED, see $BASE/log/backup.log" >&3; fi
exit $rc
