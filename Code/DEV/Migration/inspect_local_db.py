import json
import sqlite3
from pathlib import Path

DB_PATH = Path(__file__).resolve().parents[1] / "backend" / "eduos.db"

conn = sqlite3.connect(str(DB_PATH))
cur = conn.cursor()
tables = [
    r[0]
    for r in cur.execute(
        "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
    ).fetchall()
]
summary = {}
for t in tables:
    count = cur.execute(f'SELECT COUNT(*) FROM "{t}"').fetchone()[0]
    cols = [c[1] for c in cur.execute(f'PRAGMA table_info("{t}")').fetchall()]
    summary[t] = {"count": count, "columns": cols}

print(json.dumps(summary, indent=2))
conn.close()
