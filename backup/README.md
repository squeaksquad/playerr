# Playerr backup

Pulls a deployment's data out of Cloudflare onto a machine you own: the R2
audio bucket and the D1 database. It runs on the backup machine (a NAS, or
any always-on Linux box) from cron, so it doesn't depend on a laptop being
awake. Both Cloudflare tokens are read-only.

- `backup.sh`: the nightly job. Copies R2, dumps D1, prunes old dumps, logs.
- `d1_dump.py`: dumps D1 to a gzipped SQL file. Standard library only.
- `backup.env.example`: the settings file.

Needs `bash`, `rclone`, `python3` (with `sqlite3`), `flock` and `sha256sum`.
TrueNAS SCALE has all of them.

## What it does

1. **R2** with `rclone copy`, never `sync`: an object deleted in R2 stays in
   the backup. Object keys are content-addressed, so files never change.
   `rclone check` then confirms everything in R2 is present, and every file
   is hashed and compared with the SHA-256 in its own name (multipart uploads
   carry no MD5 for rclone to compare).
2. **D1** as `d1/playerr-YYYY-MM-DD.sql.gz`, the newest 60 kept
   (`KEEP_DUMPS`). Before a dump is kept it is loaded into SQLite and checked
   with `PRAGMA integrity_check` and per-table row counts.

The D1 export API needs a token with D1 **Edit**, which could also drop the
database. `d1_dump.py` uses only `SELECT` through the query API so D1 **Read**
is enough; values come back through SQLite's `quote()`, so each one is
written as its exact SQL literal. The cost: the dump is many queries, not one
snapshot. A write that lands during the few seconds it runs can be partly
captured, so schedule it for a quiet hour. D1's own Time Travel (30 days) is
the point-in-time restore; this is the copy that survives losing the account.

## Setup

```bash
B=/path/to/PlayerrBackup          # its own directory or dataset, root only
mkdir -p $B/bin $B/conf && chmod 700 $B $B/conf
cp backup.sh d1_dump.py $B/bin/
cp backup.env.example $B/conf/backup.env && chmod 600 $B/conf/backup.env
```

Fill in `backup.env`:

- **R2 token**: dashboard → R2 → Manage API Tokens → **Object Read only**,
  limited to the audio bucket. That page shows the Access Key ID, the Secret
  Access Key and the S3 endpoint.
- **D1 token**: Profile → API Tokens → Create Token → an Account policy with
  **D1 Read**.
- `CF_ACCOUNT_ID` is the hex id in the R2 endpoint; `D1_DATABASE_ID` is in
  your `worker/wrangler.jsonc`.

Run it once by hand (`bash $B/bin/backup.sh; tail $B/log/backup.log`), then
schedule it daily as root:

```
15 4 * * *  bash /path/to/PlayerrBackup/bin/backup.sh
```

The tokens never reach an environment variable or a command line: TrueNAS
runs cron jobs through sudo with `log_subcmds`, which writes every child
process's argv and environment to the system journal. `backup.sh` reads
`backup.env` without exporting it, writes `conf/rclone.conf` (mode 600) for
rclone, and `d1_dump.py` reads `backup.env` itself.

Keep the directory off any network share: the dump holds client names,
comments and admin emails, and `backup.env` holds the tokens.

On **TrueNAS**: make a dataset for it, add the job under System → Advanced
Settings → Cron Jobs (user `root`, hide standard output, show standard error, so a
failure is emailed if email is set up), and add a periodic snapshot task on
the dataset so a bad run can be rolled back.

## Checking on it

`log/backup.log` has every run; `log/last-success` holds the time of the last
clean one. A failed run exits non-zero and prints one line to stderr.

To test that a failure reaches you, `touch conf/fail-once`: the next run does
the whole backup and then reports failure, once.

## Restoring

The dump is only fully usable with the deployment's `SHARE_SECRET`: stored
share links are encrypted with it. Back that up separately.

- **R2**: copy `r2/` back into the bucket with a token that can write
  (`rclone copy r2/ R2:playerr-audio`). Keys are the paths.
- **D1**: into a new, empty database, with no migrations applied (the dump
  creates the tables and carries `d1_migrations`):

  ```bash
  gunzip -k playerr-YYYY-MM-DD.sql.gz
  npx wrangler d1 execute <database> --remote --file playerr-YYYY-MM-DD.sql
  ```

  The file has no `BEGIN`/`COMMIT`, which D1 refuses. Loading into SQLite is
  tested on every run; loading into D1 itself has not been tried yet.
