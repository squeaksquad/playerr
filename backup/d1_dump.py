#!/usr/bin/env python3
"""Dump a Cloudflare D1 database to a gzipped SQL file using only SELECT
queries, so the API token needs D1 Read and nothing more (the export endpoint
needs Edit). Values come back through SQLite's quote(), so every type,
including blobs, is written as the exact SQL literal.

Usage: d1_dump.py <out.sql.gz>
Settings CF_ACCOUNT_ID D1_DATABASE_ID D1_API_TOKEN come from the file named by
PLAYERR_BACKUP_ENV (KEY=VALUE lines, as in backup.env), else the environment.
Reading the file keeps the token out of the environment, which sudo's
log_subcmds would log.
The dump has no BEGIN/COMMIT, so `wrangler d1 execute --file` accepts it.
"""
import datetime, gzip, json, os, sqlite3, sys, time, urllib.error, urllib.request


def settings():
    s = dict(os.environ)
    path = os.environ.get("PLAYERR_BACKUP_ENV")
    if path:
        with open(path) as f:
            for line in f:
                line = line.strip()
                if line and not line.startswith("#") and "=" in line:
                    k, v = line.split("=", 1)
                    s[k.strip()] = v.strip().strip("'\"")
    return s


_S = settings()
ACCT, DB, TOK = _S["CF_ACCOUNT_ID"], _S["D1_DATABASE_ID"], _S["D1_API_TOKEN"]
URL = f"https://api.cloudflare.com/client/v4/accounts/{ACCT}/d1/database/{DB}/raw"
PAGE = 400


def raw(sql, params=()):
    body = json.dumps({"sql": sql, "params": list(params)}).encode()
    last = None
    for attempt in range(6):
        req = urllib.request.Request(URL, data=body, method="POST",
                                     headers={"Authorization": "Bearer " + TOK, "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                j = json.load(r)
            if not j.get("success"):
                raise RuntimeError(f"D1 error: {[e.get('message') for e in j.get('errors', [])]}")
            return j["result"][0]["results"]["rows"]
        except urllib.error.HTTPError as e:
            detail = e.read().decode("utf-8", "replace")[:300]
            if e.code not in (429, 500, 502, 503, 504):
                raise RuntimeError(f"D1 HTTP {e.code}: {detail}") from None
            last = f"HTTP {e.code}: {detail}"
        except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
            last = str(e)
        time.sleep(2 ** attempt)
    raise RuntimeError(f"D1 unreachable after retries: {last}")


def ident(name):
    return '"' + name.replace('"', '""') + '"'


def main(out):
    objs = raw("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL "
               "AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY rowid")
    tables = [(n, s) for t, n, s in objs if t == "table"]
    others = [(n, s) for t, n, s in objs if t != "table"]
    for n, s in tables:
        if s.lstrip().upper().startswith("CREATE VIRTUAL"):
            raise RuntimeError(f"virtual table {n}: this dumper does not handle those")

    tmp = out + ".part"
    counts = {}
    with gzip.open(tmp, "wt", encoding="utf-8", newline="\n") as f:
        f.write(f"-- Playerr D1 dump, {datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='seconds')}\n")
        f.write("PRAGMA defer_foreign_keys=TRUE;\n")
        for n, s in tables:
            f.write(s.rstrip().rstrip(";") + ";\n")
        for n, s in tables:
            cols = [r[1] for r in raw(f"PRAGMA table_info({ident(n)})")]
            collist = ", ".join(ident(c) for c in cols)
            quoted = ", ".join(f"quote({ident(c)})" for c in cols)
            rowid_ok = "WITHOUT ROWID" not in s.upper()
            total, last, offset = 0, None, 0
            while True:
                if rowid_ok:
                    where = "" if last is None else "WHERE rowid > ?1"
                    rows = raw(f"SELECT rowid, {quoted} FROM {ident(n)} {where} ORDER BY rowid LIMIT {PAGE}",
                               () if last is None else (last,))
                else:
                    rows = raw(f"SELECT 0, {quoted} FROM {ident(n)} ORDER BY 2 LIMIT {PAGE} OFFSET {offset}")
                for r in rows:
                    f.write(f"INSERT INTO {ident(n)} ({collist}) VALUES ({', '.join(r[1:])});\n")
                total += len(rows)
                if len(rows) < PAGE:
                    break
                last, offset = rows[-1][0], offset + len(rows)
            counts[n] = total
        if any("AUTOINCREMENT" in s.upper() for _, s in tables):
            f.write("DELETE FROM sqlite_sequence;\n")
            for name, seq in raw("SELECT quote(name), quote(seq) FROM sqlite_sequence"):
                f.write(f"INSERT INTO sqlite_sequence (name, seq) VALUES ({name}, {seq});\n")
        for n, s in others:
            f.write(s.rstrip().rstrip(";") + ";\n")

    # Prove the file restores: load it into SQLite, check integrity and row counts.
    with gzip.open(tmp, "rt", encoding="utf-8") as f:
        sql = f.read()
    con = sqlite3.connect(":memory:")
    con.executescript(sql)
    check = con.execute("PRAGMA integrity_check").fetchone()[0]
    if check != "ok":
        raise RuntimeError(f"restored dump fails integrity_check: {check}")
    for n, want in counts.items():
        got = con.execute(f"SELECT count(*) FROM {ident(n)}").fetchone()[0]
        if got != want:
            raise RuntimeError(f"table {n}: wrote {want} rows but the restored dump has {got}")
    con.close()
    os.replace(tmp, out)
    print(f"d1: {len(tables)} tables, {sum(counts.values())} rows, {len(others)} indexes/triggers/views, "
          f"{os.path.getsize(out)} bytes -> {out} (restore test ok)")


if __name__ == "__main__":
    try:
        main(sys.argv[1])
    except Exception as e:
        print(f"d1 dump FAILED: {e}", file=sys.stderr)
        sys.exit(1)
