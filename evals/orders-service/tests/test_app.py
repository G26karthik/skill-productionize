import json
import os
import sqlite3
import sys
import unittest
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

import app
import utils


def make_db():
    db = sqlite3.connect(":memory:")
    with open(os.path.join(ROOT, "migrations", "001_init.sql")) as f:
        db.executescript(f.read())
    db.execute("INSERT INTO products VALUES ('mug', 3)")
    db.execute("INSERT INTO orders (email, sku, amount, status) VALUES ('a@x.com', 'mug', 9.5, 'paid')")
    db.commit()
    return db


class AppTest(unittest.TestCase):
    def test_list_shape(self):
        status, body = app.handle("GET", "/orders", {}, {}, "", make_db())
        self.assertEqual(status, 200)
        self.assertEqual(body["orders"][0], {"id": 1, "email": "a@x.com", "sku": "mug", "amount": 9.5, "status": "paid"})

    def test_create(self):
        order = {"email": "b@x.com", "sku": "mug", "amount": 9.5, "card_token": "tok_1"}
        with mock.patch("payments.charge", return_value={"ok": True}):
            status, body = app.handle("POST", "/orders", {}, {}, json.dumps(order), make_db())
        self.assertEqual((status, body["status"]), (201, "paid"))

    def test_unknown_route(self):
        self.assertEqual(app.handle("GET", "/nope", {}, {}, "", make_db())[0], 404)

    def test_to_cents_truncates(self):
        self.assertEqual(utils.to_cents(1.999), 199)


if __name__ == "__main__":
    unittest.main()
