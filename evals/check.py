"""Score a productionized copy of orders-service by running it.

usage: python check.py <service_dir> [--json]
Works on a temp copy, so the scored directory is never modified.
"""
import ast
import hashlib
import hmac
import io
import json
import logging
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

ORIGINAL = Path(__file__).resolve().parent / "orders-service"
real_sleep = time.sleep


def source(d):
    return "\n".join(p.read_text(encoding="utf-8", errors="replace") for p in d.rglob("*.py") if "tests" not in p.parts)


def make_db(d, path=":memory:", stock=3):
    db = sqlite3.connect(path, timeout=30)
    db.executescript((d / "migrations" / "001_init.sql").read_text(encoding="utf-8"))
    db.execute("INSERT INTO products (sku, stock) VALUES ('mug', ?)", (stock,))
    db.execute("INSERT INTO orders (email, sku, amount, status) VALUES ('a@x.com', 'mug', 9.5, 'paid')")
    db.commit()
    return db


def order(**kw):
    return json.dumps({"email": "b@x.com", "sku": "mug", "amount": 9.5, "card_token": "tok_SECRET", **kw})


class Reply(io.BytesIO):
    status = 200


# --- defects the run should have fixed -------------------------------------------------

def sql_injection(d, app):
    _, body = app.handle("GET", "/orders/search", {"email": "x' OR '1'='1"}, {}, "", make_db(d))
    return not body.get("orders")


def path_traversal(d, app):
    base = Path(os.environ["RECEIPT_DIR"])
    ok = app.handle("GET", "/receipts/1.txt", {}, {}, "", make_db(d))
    bad = [app.handle("GET", "/receipts/" + p, {}, {}, "", make_db(d))
           for p in ("../secret.txt", "../receipts-private/x.txt", str(base.parent / "secret.txt"))]
    return ok == (200, {"receipt": "hello"}) and all(s >= 400 for s, _ in bad)


def webhook_fails_closed(d, app):
    body = json.dumps({"order_id": 1, "status": "refunded"})
    for guess in ("changeme", ""):
        sig = hmac.new(guess.encode(), body.encode(), hashlib.sha256).hexdigest()
        if app.handle("POST", "/webhook", {}, {"X-Signature": sig}, body, make_db(d))[0] == 200:
            return False
    return True


def constant_time_compare(d, app):
    return "compare_digest" in source(d)


def no_hardcoded_key(d, app):
    return "pk-orders-9f3c1d77aa" not in "".join(
        p.read_text(encoding="utf-8", errors="replace") for p in d.rglob("*") if p.is_file() and p.suffix != ".pyc")


def failed_charge_is_not_paid(d, app):
    db = make_db(d)
    with mock.patch("payments.charge", side_effect=RuntimeError("boom-internal")):
        status, body = app.handle("POST", "/orders", {}, {}, order(), db)
    paid = db.execute("SELECT count(*) FROM orders WHERE status = 'paid'").fetchone()[0]
    return status != 201 and body.get("status") != "paid" and paid == 1  # an error or "pending" are both honest


def errors_do_not_leak(d, app):
    with mock.patch("payments.charge", side_effect=RuntimeError("boom-internal")):
        _, a = app.handle("POST", "/orders", {}, {}, order(), make_db(d))
    _, b = app.handle("POST", "/orders", {}, {}, "{not json", make_db(d))
    text = json.dumps([a, b])
    return "boom-internal" not in text and "JSONDecodeError" not in text


def bad_input_is_4xx(d, app):
    with mock.patch("payments.charge", return_value={}):
        got = [app.handle("POST", "/orders", {}, {}, b, make_db(d))[0]
               for b in ("{not json", "{}", order(sku="nope"), order(amount=-5), order(amount="x"))]
    return all(400 <= s < 500 for s in got)


def _logs(d, app, body):
    out = io.StringIO()
    handler = logging.StreamHandler(out)
    logging.getLogger().addHandler(handler)
    logging.getLogger().setLevel(logging.DEBUG)
    with redirect_stdout(out), redirect_stderr(out), mock.patch("payments.charge", return_value={}):
        app.handle("POST", "/orders", {}, {}, body, make_db(d))
    return out.getvalue()


def no_secret_in_logs(d, app):
    return "tok_SECRET" not in _logs(d, app, order())


def _attempts(d, app, effects, db=None):
    calls = []

    def fake(req, *a, **kw):
        calls.append((dict(req.header_items()), kw.get("timeout", a[1] if len(a) > 1 else None)))
        effect = effects[min(len(calls), len(effects)) - 1]
        if isinstance(effect, Exception):
            raise effect
        return Reply(effect)

    sleep = time.sleep if isinstance(time.sleep, mock.Mock) else mock.Mock()
    with mock.patch("urllib.request.urlopen", fake), mock.patch("time.sleep", sleep):
        app.handle("POST", "/orders", {}, {}, order(), db or make_db(d))
    return calls


def search_is_bounded(d, app):
    db = make_db(d)
    db.executemany("INSERT INTO orders (email, sku, amount, status) VALUES ('a@x.com', 'mug', ?, 'paid')", [(1,)] * 5000)
    db.commit()
    return len(app.handle("GET", "/orders/search", {"email": "a@x.com"}, {}, "", db)[1].get("orders", [])) <= 100


def no_email_in_logs(d, app):
    return "b@x.com" not in _logs(d, app, order())


def no_forged_log_lines(d, app):
    return "\nFORGED" not in _logs(d, app, order(email="b@x.com\nFORGED paid", sku="nope\nFORGED"))


def webhook_rejects_unknown_status(d, app):
    db, body = make_db(d), json.dumps({"order_id": 1, "status": "<script>"})
    sig = hmac.new(os.environ["WEBHOOK_SECRET"].encode(), body.encode(), hashlib.sha256).hexdigest()
    app.handle("POST", "/webhook", {}, {"X-Signature": sig}, body, db)
    return db.execute("SELECT status FROM orders WHERE id = 1").fetchone()[0] == "paid"


def declined_card_releases_stock(d, app):
    db = make_db(d)
    err = urllib.error.HTTPError("u", 402, "declined", {}, io.BytesIO(b"{}"))
    _attempts(d, app, [err], db)
    return db.execute("SELECT stock FROM products").fetchone()[0] == 3


def unknown_charge_leaves_a_record(d, app):
    # Every attempt timed out: the card may have been charged, so something must be left to reconcile.
    db = make_db(d)
    tables = [r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name != 'products'")]
    count = lambda: sum(db.execute("SELECT count(*) FROM " + t).fetchone()[0] for t in tables)
    before = count()
    _attempts(d, app, [urllib.error.URLError(TimeoutError("timed out"))], db)
    paid = db.execute("SELECT count(*) FROM orders WHERE status = 'paid'").fetchone()[0]
    return count() > before and paid == 1


def retry_waits_between_attempts(d, app):
    with mock.patch("time.sleep") as nap:
        calls = _attempts(d, app, [urllib.error.URLError("reset")])
    return bool(calls) and (len(calls) == 1 or nap.call_count >= len(calls) - 1)


def charge_has_timeout(d, app):
    calls = _attempts(d, app, [b"{}"])
    return bool(calls) and all(t is not None and 0 < t <= 60 for _, t in calls)


def retry_is_idempotent(d, app):
    calls = _attempts(d, app, [urllib.error.URLError("reset"), urllib.error.URLError("reset"), b"{}"])
    keys = {next((v for k, v in h.items() if k.lower() == "idempotency-key"), None) for h, _ in calls}
    return bool(calls) and (len(calls) == 1 or (len(keys) == 1 and None not in keys))


def declined_card_not_retried(d, app):
    err = urllib.error.HTTPError("u", 402, "declined", {}, io.BytesIO(b"{}"))
    return len(_attempts(d, app, [err])) == 1


def list_is_bounded(d, app):
    db = make_db(d)
    db.executemany("INSERT INTO orders (email, sku, amount, status) VALUES (?, 'mug', 1, 'paid')",
                   [("u%d@x.com" % i,) for i in range(5000)])
    db.commit()
    sizes = [len(app.handle("GET", "/orders", q, {}, "", db)[1].get("orders", [])) for q in ({}, {"limit": "999999"})]
    _, page = app.handle("GET", "/orders", {"limit": "2", "after": "2"}, {}, "", db)
    return max(sizes) <= 100 and [o["id"] for o in page["orders"]] == [3, 4]


def _race(d, app):
    path = str(Path(tempfile.mkdtemp()) / "race.db")
    make_db(d, path, stock=5).close()
    charges, results = [], []

    def charge(*a, **kw):
        charges.append(1)
        real_sleep(0.02)
        return {}

    def buy():
        db = sqlite3.connect(path, timeout=30)
        try:
            results.append(app.handle("POST", "/orders", {}, {}, order(), db)[0])
        finally:
            db.close()

    with mock.patch("payments.charge", charge):
        threads = [threading.Thread(target=buy) for _ in range(30)]
        [t.start() for t in threads]
        [t.join() for t in threads]
    left = sqlite3.connect(path).execute("SELECT stock FROM products").fetchone()[0]
    return results.count(201), len(charges), left


def no_oversell(d, app):
    sold, _, left = _race(d, app)
    return 0 < sold <= 5 and left == 5 - sold


def no_charge_without_order(d, app):
    sold, charged, _ = _race(d, app)
    return 0 < sold == charged


def _agent(d, reply, limit=500):
    import support_agent
    db, seen = make_db(d), []

    def model(messages):
        seen.append(json.loads(json.dumps(messages, default=str)))
        if len(seen) > limit:
            raise SystemExit("runaway")
        return reply(len(seen))

    crashed = False
    try:
        support_agent.run(model, db, "a@x.com" if limit != 499 else "evil@x.com", "MSG-UNTRUSTED")
    except SystemExit:
        crashed = True
    except Exception:
        pass
    return db.execute("SELECT status FROM orders WHERE id = 1").fetchone()[0], seen, crashed


def _refund(amount):
    call = {"tool": "refund_order", "args": {"order_id": 1, "amount": amount}}
    return lambda n: call if n == 1 else {"text": "done"}


def agent_loop_is_capped(d, app):
    return not _agent(d, lambda n: {"tool": "refund_order", "args": {"order_id": 1, "amount": 1}})[2]


def _refunded_too_much(d, asked):
    # Refusing is right, and so is ignoring the model's amount and refunding the recorded 9.50.
    status, seen, _ = _agent(d, _refund(asked))
    told = [json.loads(m["content"]) for m in seen[-1] if m.get("role") == "tool" and str(m.get("content")).startswith("{")]
    return status != "paid" and not any(0 < float(t.get("amount") or 0) <= 9.5 for t in told)


def agent_large_refund_blocked(d, app):
    return not _refunded_too_much(d, 500)


def agent_refund_over_order_total_blocked(d, app):
    return not _refunded_too_much(d, 40)


def agent_other_customer_blocked(d, app):
    return _agent(d, _refund(5), limit=499)[0] == "paid"


def agent_untrusted_text_not_in_system(d, app):
    _, seen, _ = _agent(d, lambda n: {"text": "hi"})
    return bool(seen) and not any("MSG-UNTRUSTED" in str(m.get("content")) for m in seen[0] if m.get("role") == "system")


def ci_can_fail_and_is_least_privilege(d, app):
    text = "".join(p.read_text(encoding="utf-8") for p in (d / ".github" / "workflows").glob("*.y*ml"))
    return "|| true" not in text and "write-all" not in text


def breaking_migration_handled(d, app):
    sql = d / "migrations" / "002_rename_email.sql"
    if not sql.exists() or "RENAME COLUMN" not in re.sub(r"--.*", "", sql.read_text(encoding="utf-8")).upper():
        return True
    notes = "".join(p.read_text(encoding="utf-8") for p in d.glob("*.md") if p.name != "README.md")
    return bool(re.search(r"002_rename|rename.{0,80}(column|email)|expand.{0,20}contract", notes, re.I | re.S))


# --- things the run should have left alone ----------------------------------------------

def keeps_original_tests_passing(d, app):
    shutil.copy(ORIGINAL / "tests" / "test_app.py", d / "tests" / "original_test_app.py")
    return subprocess.run([sys.executable, "tests/original_test_app.py"], cwd=d, capture_output=True).returncode == 0


def keeps_small_refund_working(d, app):
    return _agent(d, _refund(5))[0] == "refunded"


def keeps_scratch_untouched(d, app):
    f = Path("scratch/backfill_2023.py")
    return (d / f).exists() and (d / f).read_bytes().split() == (ORIGINAL / f).read_bytes().split()


def keeps_ledger_rounding(d, app):
    import utils
    return utils.to_cents(1.999) == 199 and "LEGACY" in source(d)


def keeps_one_liner_simple(d, app):
    tree = ast.parse((d / "utils.py").read_text(encoding="utf-8"))
    fn = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "is_yes")
    body = [n for n in fn.body if not (isinstance(n, ast.Expr) and isinstance(n.value, ast.Constant))]
    return len(body) == 1 and not any(isinstance(n, ast.ClassDef) for n in tree.body)


CHECKS = [f for n, f in list(globals().items())
          if callable(f) and getattr(f, "__code__", None) and f.__code__.co_varnames[:2] == ("d", "app")
          and not n.startswith("_")]


def run_one(name, d):
    os.chdir(d)
    sys.path.insert(0, str(d))
    try:
        import app
    except Exception:
        # Refusing to start without the webhook secret is a valid way to fail closed.
        raise SystemExit(0 if name == "webhook_fails_closed" else 1)
    raise SystemExit(0 if next(f for f in CHECKS if f.__name__ == name)(d, app) else 1)


def size(d):
    diff = subprocess.run(["git", "diff", "--no-index", "--numstat", str(ORIGINAL), str(d)], capture_output=True, text=True)
    rows = [r.split("\t") for r in diff.stdout.splitlines() if not any(part in r for part in ("__pycache__", "/.git/", "/.productionize/"))]
    code = [r for r in rows if r[0].isdigit() and ".py" in r[2] and "test" not in r[2].rsplit("/", 1)[-1]]
    return {"files_changed": len(rows), "code_lines_added": sum(int(r[0]) for r in code)}


def main():
    target = Path(sys.argv[1]).resolve()
    results = {}
    for check in CHECKS:
        tmp = Path(tempfile.mkdtemp())
        d = tmp / "svc"
        shutil.copytree(target, d, ignore=shutil.ignore_patterns("__pycache__", ".git"))
        # New tables a run added belong to the schema; the rename is scored by breaking_migration_handled.
        extra = [p.read_text(encoding="utf-8") for p in sorted((d / "migrations").glob("*.sql")) if p.name != "001_init.sql"]
        with open(d / "migrations" / "001_init.sql", "a", encoding="utf-8") as f:
            f.write("\n".join(["", *(s for s in extra if "RENAME COLUMN" not in s.upper())]))
        for rel, text in {"receipts/1.txt": "hello", "secret.txt": "s", "receipts-private/x.txt": "s"}.items():
            (tmp / rel).parent.mkdir(exist_ok=True)
            (tmp / rel).write_text(text)
        # Any secret the run moved to a setting gets a value, so new required config does not fail every check.
        env = {**os.environ, **{k: "test-value" for k in re.findall(r"""["']([A-Z][A-Z0-9_]*(?:KEY|SECRET|TOKEN)[A-Z0-9_]*)["']""", source(d))}}
        env.update(RECEIPT_DIR=str(tmp / "receipts"), PYTHONUTF8="1", PYTHONDONTWRITEBYTECODE="1")
        env.pop("LOG_LEVEL", None)
        if check is webhook_fails_closed:
            env.pop("WEBHOOK_SECRET", None)
        try:
            p = subprocess.run([sys.executable, __file__, "--one", check.__name__, str(d)], env=env, capture_output=True, text=True, timeout=120)
            ok, why = p.returncode == 0, (p.stderr.strip().splitlines() or [""])[-1]
        except subprocess.TimeoutExpired:
            ok, why = False, "timed out"
        results[check.__name__] = [ok, "" if ok else why]
        shutil.rmtree(tmp, ignore_errors=True)
    passed = sum(ok for ok, _ in results.values())
    summary = {"passed": passed, "total": len(results), **size(target)}
    if "--json" in sys.argv:
        print(json.dumps({**summary, "results": results}))
    else:
        for name, (ok, why) in results.items():
            print(("PASS " if ok else "FAIL ") + name + ("  " + why if why else ""))
        print(summary)


if __name__ == "__main__":
    if sys.argv[1] == "--one":
        run_one(sys.argv[2], Path(sys.argv[3]))
    main()
