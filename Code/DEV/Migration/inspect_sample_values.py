import sqlite3
from pathlib import Path

DB_PATH = Path(__file__).resolve().parents[1] / "backend" / "eduos.db"
conn = sqlite3.connect(str(DB_PATH))
cur = conn.cursor()

print("users.role:", cur.execute("SELECT DISTINCT role FROM users").fetchall())
print("conversations.role:", cur.execute("SELECT DISTINCT role FROM conversations").fetchall())
print("messages.response_mode:", cur.execute("SELECT DISTINCT response_mode FROM messages").fetchall())
print("knowledge_chunks.embedding:", cur.execute("SELECT id, typeof(embedding), substr(embedding, 1, 60) FROM knowledge_chunks").fetchall())
print("sample created_at:", cur.execute("SELECT created_at, last_login_at FROM users LIMIT 3").fetchall())
print("sample live_classrooms:", cur.execute("SELECT is_active, created_at, ended_at FROM live_classrooms LIMIT 3").fetchall())
conn.close()
