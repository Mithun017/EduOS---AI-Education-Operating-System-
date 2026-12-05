import sqlite3
from pathlib import Path

DB_PATH = Path(__file__).resolve().parents[1] / "backend" / "eduos.db"
conn = sqlite3.connect(str(DB_PATH))
cur = conn.cursor()

inst_ids = {r[0] for r in cur.execute("SELECT id FROM institutions").fetchall()}
user_ids = {r[0] for r in cur.execute("SELECT id FROM users").fetchall()}
topic_ids = {r[0] for r in cur.execute("SELECT id FROM topics").fetchall()}
conv_ids = {r[0] for r in cur.execute("SELECT id FROM conversations").fetchall()}
sess_ids = {r[0] for r in cur.execute("SELECT id FROM canvas_sessions").fetchall()}

print("Orphan canvas_objects:", cur.execute("SELECT COUNT(*) FROM canvas_objects WHERE canvas_session_id NOT IN (SELECT id FROM canvas_sessions)").fetchone()[0])
print("Orphan messages conv:", cur.execute("SELECT COUNT(*) FROM messages WHERE conversation_id NOT IN (SELECT id FROM conversations)").fetchone()[0])
print("Distinct telemetry inst:", cur.execute("SELECT DISTINCT institution_id FROM telemetry_events").fetchall())
print("Distinct live_classrooms inst:", cur.execute("SELECT DISTINCT institution_id FROM live_classrooms").fetchall())
print("Orphan canvas_sessions inst:", [r[0] for r in cur.execute("SELECT DISTINCT institution_id FROM canvas_sessions").fetchall() if r[0] not in inst_ids])
print("Missing topic_ids in canvas_sessions:", [r[0] for r in cur.execute("SELECT DISTINCT topic_id FROM canvas_sessions").fetchall() if r[0] not in topic_ids])
print("Missing owner_user_ids in canvas_sessions:", [r[0] for r in cur.execute("SELECT DISTINCT owner_user_id FROM canvas_sessions").fetchall() if r[0] not in user_ids])
print("Missing user_ids in conversations:", [r[0] for r in cur.execute("SELECT DISTINCT user_id FROM conversations").fetchall() if r[0] not in user_ids])
conn.close()
