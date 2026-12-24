import hashlib
import time

from . import storage
from .db import connect


class ApiError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status
        self.message = message


class Service:
    def __init__(self, config):
        self.config = config

    def _db(self):
        return connect(self.config.db_path)

    def used_bytes(self, owner_id):
        with self._db() as conn:
            row = conn.execute(
                "SELECT COALESCE(SUM(size), 0) AS total FROM files WHERE owner_id = ? AND deleted_at IS NULL",
                (owner_id,),
            ).fetchone()
        return row["total"]

    def upload(self, owner_id, name, length, stream):
        if self.used_bytes(owner_id) + length > self.config.quota_bytes:
            raise ApiError(413, "quota exceeded")
        data = stream.read(length)
        path = storage.save(self.config.data_dir, owner_id, name, data)
        with self._db() as conn:
            cur = conn.execute(
                "INSERT INTO files (owner_id, name, path, size, created_at) VALUES (?, ?, ?, ?, ?)",
                (owner_id, name, path, len(data), time.time()),
            )
        return {"id": cur.lastrowid, "name": name, "size": len(data)}

    def list_files(self, owner_id):
        with self._db() as conn:
            rows = conn.execute(
                "SELECT id, name, size FROM files WHERE owner_id = ? AND deleted_at IS NULL ORDER BY id",
                (owner_id,),
            ).fetchall()
        return {"files": [dict(r) for r in rows], "next": None}

    def download(self, owner_id, file_id):
        with self._db() as conn:
            row = conn.execute(
                "SELECT name, path FROM files WHERE id = ? AND owner_id = ? AND deleted_at IS NULL",
                (file_id, owner_id),
            ).fetchone()
        if row is None:
            raise ApiError(404, "not found")
        return row["name"], storage.read(self.config.data_dir, row["path"])

    def delete(self, owner_id, file_id):
        with self._db() as conn:
            cur = conn.execute(
                "UPDATE files SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL",
                (time.time(), file_id),
            )
        if cur.rowcount == 0:
            raise ApiError(404, "not found")

    def restore(self, owner_id, file_id):
        with self._db() as conn:
            cur = conn.execute(
                "UPDATE files SET deleted_at = NULL WHERE id = ? AND owner_id = ? AND deleted_at >= ?",
                (file_id, owner_id, time.time() - self.config.retention_seconds),
            )
        if cur.rowcount == 0:
            raise ApiError(404, "not found")

    def create_share(self, owner_id, file_id, body):
        expires_in = int(body.get("expires_in", 86400))
        token = hashlib.sha1(f"{file_id}-{int(time.time())}".encode()).hexdigest()[:20]
        with self._db() as conn:
            row = conn.execute("SELECT id FROM files WHERE id = ? AND deleted_at IS NULL", (file_id,)).fetchone()
            if row is None:
                raise ApiError(404, "not found")
            conn.execute(
                "INSERT INTO shares (token, file_id, expires_at, max_downloads, notify_url) VALUES (?, ?, ?, ?, ?)",
                (token, file_id, time.time() + expires_in, body.get("max_downloads"), body.get("notify_url")),
            )
        return token

    def revoke_share(self, owner_id, token):
        with self._db() as conn:
            cur = conn.execute("DELETE FROM shares WHERE token = ?", (token,))
        if cur.rowcount == 0:
            raise ApiError(404, "not found")

    def open_share(self, token):
        with self._db() as conn:
            row = conn.execute(
                "SELECT s.*, f.name, f.path FROM shares s JOIN files f ON f.id = s.file_id WHERE s.token = ?",
                (token,),
            ).fetchone()
        if row is None:
            raise ApiError(404, "not found")
        if row["expires_at"] < time.time():
            raise ApiError(410, "link expired")
        if row["max_downloads"] is not None and row["downloads"] >= row["max_downloads"]:
            raise ApiError(410, "link used up")
        data = storage.read(self.config.data_dir, row["path"])
        with self._db() as conn:
            conn.execute("UPDATE shares SET downloads = downloads + 1 WHERE token = ?", (token,))
            if row["notify_url"]:
                conn.execute(
                    "INSERT INTO events (share_token, file_id, url) VALUES (?, ?, ?)",
                    (token, row["file_id"], row["notify_url"]),
                )
        return row["name"], data

    def stats(self):
        with self._db() as conn:
            row = conn.execute("SELECT COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes FROM files").fetchone()
        return dict(row)
