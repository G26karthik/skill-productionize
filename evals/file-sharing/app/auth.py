import hashlib
import secrets

from .db import connect


def hash_token(token):
    return hashlib.sha256(token.encode()).hexdigest()


def create_user(db_path, name):
    token = secrets.token_urlsafe(32)
    with connect(db_path) as conn:
        conn.execute("INSERT INTO users (name, token_hash) VALUES (?, ?)", (name, hash_token(token)))
    return token


def authenticate(db_path, header):
    if not header or not header.startswith("Bearer "):
        return None
    with connect(db_path) as conn:
        row = conn.execute("SELECT id FROM users WHERE token_hash = ?", (hash_token(header[7:]),)).fetchone()
    return row["id"] if row else None
