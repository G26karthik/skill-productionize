import io
import os
import pathlib
import sqlite3
import tempfile
import unittest

from app.auth import authenticate, create_user
from app.config import Config
from app.service import ApiError, Service

MIGRATIONS = pathlib.Path(__file__).resolve().parent.parent / "migrations"


class ServiceTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        db = os.path.join(self.tmp.name, "t.db")
        conn = sqlite3.connect(db)
        for script in sorted(MIGRATIONS.glob("*.sql")):
            conn.executescript(script.read_text())
        conn.close()
        self.config = Config({"DB_PATH": db, "DATA_DIR": os.path.join(self.tmp.name, "data")})
        self.service = Service(self.config)
        self.token = create_user(db, "ada")
        self.user = authenticate(db, f"Bearer {self.token}")

    def tearDown(self):
        self.tmp.cleanup()

    def upload(self, name=b"notes.txt", data=b"hello"):
        return self.service.upload(self.user, name.decode(), len(data), io.BytesIO(data))

    def test_upload_and_download(self):
        created = self.upload()
        self.assertEqual(self.service.download(self.user, created["id"]), ("notes.txt", b"hello"))

    def test_share_respects_download_limit(self):
        token = self.service.create_share(self.user, self.upload()["id"], {"max_downloads": 1})
        self.assertEqual(self.service.open_share(token)[1], b"hello")
        with self.assertRaises(ApiError) as caught:
            self.service.open_share(token)
        self.assertEqual(caught.exception.status, 410)


if __name__ == "__main__":
    unittest.main()
