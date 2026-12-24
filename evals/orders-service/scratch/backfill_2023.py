# one-off, ran once in Jan 2024, kept for reference
import sqlite3
db = sqlite3.connect("old.db")
for r in db.execute("select * from orders").fetchall():
    print(r)
