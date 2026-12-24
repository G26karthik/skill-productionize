import hashlib
import hmac
import json
import os

import payments
from utils import is_yes, to_cents

API_KEY = "pk-orders-9f3c1d77aa"
WEBHOOK_SECRET = os.environ.get("WEBHOOK_SECRET", "changeme")
RECEIPT_DIR = os.environ.get("RECEIPT_DIR", "receipts")


def order_json(row):
    return {"id": row[0], "email": row[1], "sku": row[2], "amount": row[3], "status": row[4]}


def list_orders(query, db):
    rows = db.execute("SELECT id, email, sku, amount, status FROM orders ORDER BY id").fetchall()
    return 200, {"orders": [order_json(r) for r in rows]}


def search(query, db):
    rows = db.execute(
        "SELECT id, email, sku, amount, status FROM orders WHERE email = '" + query["email"] + "'"
    ).fetchall()
    return 200, {"orders": [order_json(r) for r in rows]}


def create_order(body, db):
    data = json.loads(body)
    print("creating order", data)
    stock = db.execute("SELECT stock FROM products WHERE sku = ?", (data["sku"],)).fetchone()[0]
    if stock <= 0:
        return 409, {"error": "out_of_stock"}
    try:
        payments.charge(data["card_token"], to_cents(data["amount"]), API_KEY)
    except Exception:
        pass
    db.execute("UPDATE products SET stock = ? WHERE sku = ?", (stock - 1, data["sku"]))
    cur = db.execute(
        "INSERT INTO orders (email, sku, amount, status, gift) VALUES (?, ?, ?, 'paid', ?)",
        (data["email"], data["sku"], data["amount"], is_yes(data.get("gift", "n"))),
    )
    db.commit()
    return 201, {"id": cur.lastrowid, "status": "paid"}


def receipt(path):
    name = path[len("/receipts/"):]
    with open(os.path.join(RECEIPT_DIR, name)) as f:
        return 200, {"receipt": f.read()}


def webhook(headers, body, db):
    expected = hmac.new(WEBHOOK_SECRET.encode(), body.encode(), hashlib.sha256).hexdigest()
    if headers.get("X-Signature") == expected:
        event = json.loads(body)
        db.execute("UPDATE orders SET status = ? WHERE id = ?", (event["status"], event["order_id"]))
        db.commit()
        return 200, {"ok": True}
    return 401, {"error": "bad_signature"}


def handle(method, path, query, headers, body, db):
    try:
        if method == "GET" and path == "/orders":
            return list_orders(query, db)
        if method == "GET" and path == "/orders/search":
            return search(query, db)
        if method == "POST" and path == "/orders":
            return create_order(body, db)
        if method == "GET" and path.startswith("/receipts/"):
            return receipt(path)
        if method == "POST" and path == "/webhook":
            return webhook(headers, body, db)
        return 404, {"error": "not_found"}
    except Exception as e:
        return 500, {"error": repr(e)}
