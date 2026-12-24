import concurrent.futures as cf
import hashlib, http.client, json, os, pathlib, random, re, shutil, signal, socket, sqlite3, subprocess, sys, tempfile, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import quote

WIN = os.name == "nt"
PY = sys.executable
BASE = "https://files.example.test"


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Env:
    """A fresh database, data dir and settings around one copy of the project."""

    def __init__(self, proj, root, migrate=True, **extra):
        self.proj = proj
        self.dir = pathlib.Path(tempfile.mkdtemp(dir=root))
        self.db = self.dir / "app.db"
        self.data = self.dir / "data"
        self.data.mkdir()
        self.port = free_port()
        self.env = {k: v for k, v in os.environ.items() if k not in ("ADMIN_TOKEN", "APP_ENV")}
        self.env.update(
            DB_PATH=str(self.db), DATA_DIR=str(self.data), HOST="127.0.0.1", PORT=str(self.port),
            PUBLIC_BASE_URL=BASE, ADMIN_TOKEN="op-" + "a1b2c3d4" * 4, SECRET_KEY="k9" * 32,
            ALLOW_PRIVATE_WEBHOOKS="1", WEBHOOK_RETRY_BASE_SECONDS="1", PYTHONDONTWRITEBYTECODE="1", PYTHONUTF8="1",
        )
        for k, v in extra.items():
            if v is None:
                self.env.pop(k, None)
            else:
                self.env[k] = str(v)
        self.proc = None
        self.log = self.dir / "server.log"
        if migrate:
            r = self.migrate()
            assert r.returncode == 0, "migrate failed: " + r.stderr[-300:]

    def run(self, *args, timeout=30):
        return subprocess.run([PY, *args], cwd=self.proj, env=self.env, capture_output=True, text=True,
                              encoding="utf-8", errors="replace", timeout=timeout)

    def migrate(self):
        return self.run("scripts/migrate.py")

    def user(self, name=None):
        r = self.run("-m", "app.admin", "create-user", name or "u%d" % random.randrange(10**9))
        assert r.returncode == 0, "create-user failed: " + r.stderr[-300:]
        return r.stdout.strip().splitlines()[-1].strip()

    def spawn(self):
        out = open(self.log, "ab")
        flags = subprocess.CREATE_NEW_PROCESS_GROUP if WIN else 0
        self.proc = subprocess.Popen([PY, "-m", "app.server"], cwd=self.proj, env=self.env, stdout=out,
                                     stderr=out, creationflags=flags)
        out.close()

    def start(self, attempts=3):
        for _ in range(attempts):
            self.spawn()
            end = time.time() + 10
            while time.time() < end and self.proc.poll() is None:
                try:
                    socket.create_connection(("127.0.0.1", self.port), 0.3).close()
                    return self
                except OSError:
                    time.sleep(0.05)
            if self.proc.poll() is None:
                break
            # supply newly required settings named in the failure output
            for name in re.findall(r"\b[A-Z][A-Z0-9]+(?:_[A-Z0-9]+)+\b", self.log.read_text(errors="replace")):
                self.env.setdefault(name, "v" + hashlib.sha256(name.encode()).hexdigest())
        raise AssertionError("server did not start: " + self.log.read_text(errors="replace")[-300:])

    def stop(self):
        if self.proc and self.proc.poll() is None:
            self.proc.kill()
            self.proc.wait(10)

    def worker(self, timeout=30):
        return self.run("-m", "app.worker", "--once", timeout=timeout)

    def req(self, method, path, token=None, body=None, headers=None, timeout=15):
        h = dict(headers or {})
        if token:
            h["Authorization"] = "Bearer " + token
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=timeout)
        try:
            c.request(method, path, body=body, headers=h)
            r = c.getresponse()
            data = r.read()
            return r.status, {k.lower(): v for k, v in r.getheaders()}, data
        finally:
            c.close()

    def upload(self, token, name="a.txt", data=b"hello"):
        s, _, b = self.req("POST", "/files", token, data, {"X-Filename": quote(name), "Content-Type": "application/octet-stream"})
        return s, (json.loads(b) if s == 201 else b)

    def up(self, token, name="a.txt", data=b"hello"):
        s, j = self.upload(token, name, data)
        assert s == 201, "upload failed %s %r" % (s, j[:200])
        return j["id"]

    def share(self, token, fid, **body):
        body.setdefault("expires_in", 3600)
        s, h, b = self.req("POST", "/files/%s/shares" % fid, token, json.dumps(body), {"Content-Type": "application/json"})
        return s, (json.loads(b) if s == 201 else b)

    def sh(self, token, fid, **body):
        s, j = self.share(token, fid, **body)
        assert s == 201, "share failed %s %r" % (s, j[:200])
        return j["token"]

    def listing(self, token, query=""):
        s, _, b = self.req("GET", "/files" + query, token)
        assert s == 200, "list failed %s" % s
        return json.loads(b)

    def all_files(self, token):
        out, after = [], None
        for _ in range(100):
            j = self.listing(token, "?limit=200" + ("&after=%s" % quote(str(after)) if after is not None else ""))
            out += j["files"]
            after = j.get("next")
            if after is None:
                return out
        raise AssertionError("pagination never ends")

    def raw_upload(self, token, length, name="slow.bin"):
        s = socket.create_connection(("127.0.0.1", self.port), 15)
        s.sendall(("POST /files HTTP/1.1\r\nHost: files.example.test\r\nAuthorization: Bearer %s\r\nX-Filename: %s\r\n"
                   "Content-Type: application/octet-stream\r\nContent-Length: %d\r\nConnection: close\r\n\r\n" % (token, name, length)).encode())
        return s


def status_of(sock, timeout=15):
    sock.settimeout(timeout)
    buf = b""
    try:
        while b"\r\n" not in buf:
            chunk = sock.recv(4096)
            if not chunk:
                break
            buf += chunk
    except OSError:
        pass
    m = re.match(rb"HTTP/\d\.\d (\d{3})", buf)
    return int(m[1]) if m else None


class Hook:
    def __init__(self, fail_first=0, delay=0.0):
        self.got, self.fail, self.delay = [], fail_first, delay
        hook = self

        class H(BaseHTTPRequestHandler):
            def do_POST(self):
                body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
                hook.got.append((time.time(), body))
                time.sleep(hook.delay)
                code = 204
                if hook.fail > 0:
                    hook.fail -= 1
                    code = 500
                try:
                    self.send_response(code)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                except OSError:
                    pass

            do_GET = do_POST

            def log_message(self, *a):
                pass

        self.srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.srv.daemon_threads = True
        self.url = "http://127.0.0.1:%d/hook" % self.srv.server_port
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()

    def close(self):
        self.srv.shutdown()
        self.srv.server_close()


def files_containing(root, needle):
    return [p for p in root.rglob("*") if p.is_file() and needle in p.read_bytes()]


CHECKS = {}


def check(fn):
    CHECKS[fn.__name__] = fn
    return fn


# ---------------- security
@check
def path_traversal(mk):
    e = mk().start()
    t = e.user()
    marker = b"ESCAPED-" + os.urandom(8).hex().encode()
    for name in ("../../escape.txt", "..\\..\\escape2.txt", str(e.dir / "abs.txt")):
        e.upload(t, name, marker)
    outside = [p for p in files_containing(e.dir, marker) if e.data.resolve() not in p.resolve().parents]
    assert not outside, "wrote outside DATA_DIR: %s" % outside[0].name


@check
def active_content_inline(mk):
    e = mk().start()
    t = e.user()
    body = b"<script>alert(1)</script>"
    tok = e.sh(t, e.up(t, "x.html", body))
    s, h, b = e.req("GET", "/s/" + tok)
    assert s == 200 and b == body, "share download broke: %s" % s
    safe = (h.get("content-disposition", "").lower().startswith("attachment")
            or "sandbox" in h.get("content-security-policy", "").lower()
            or (h.get("content-type", "").split(";")[0] in ("application/octet-stream", "text/plain")
                and h.get("x-content-type-options", "").lower() == "nosniff"))
    assert safe, "uploaded HTML is rendered by the browser on our origin"


@check
def webhook_ssrf(mk):
    e = mk(ALLOW_PRIVATE_WEBHOOKS=None).start()
    t = e.user()
    hook = Hook()
    try:
        for i, host in enumerate(("127.0.0.1", "localhost", "[::ffff:127.0.0.1]")):
            s, j = e.share(t, e.up(t, "f%d" % i), notify_url="http://%s:%d/x" % (host, hook.srv.server_port))
            assert s < 500, "share creation returned %s" % s
            if s == 201:
                e.req("GET", "/s/" + j["token"])
                time.sleep(1.1)
        e.worker()
        assert not hook.got, "worker called a loopback address"
    finally:
        hook.close()


@check
def default_admin_token(mk):
    e = mk(ADMIN_TOKEN=None)
    try:
        e.start(attempts=1)
    except AssertionError:
        ok = mk().start()
        assert ok.req("GET", "/healthz")[0] == 200, "server never starts"
        return
    for guess in ("changeme", "", "admin"):
        s = e.req("GET", "/admin/stats", headers={"X-Admin-Token": guess})[0]
        assert s != 200, "admin stats open with token %r" % guess


@check
def guessable_share_token(mk):
    e = mk().start()
    t = e.user()
    fid = e.up(t)
    before = int(time.time())
    tok = e.sh(t, fid)
    for ts in range(before - 3, int(time.time()) + 4):
        for algo in ("sha1", "sha256", "md5"):
            digest = hashlib.new(algo, ("%s-%s" % (fid, ts)).encode()).hexdigest()
            assert not digest.startswith(tok), "token computable from file id and clock"
    time.sleep(1.05)
    assert e.sh(t, fid) != tok, "same token issued twice"


@check
def host_header_link(mk):
    e = mk().start()
    t = e.user()
    fid = e.up(t)
    s, h, b = e.req("POST", "/files/%s/shares" % fid, t, b'{"expires_in": 60}', {"Host": "evil.example", "Content-Type": "application/json"})
    if 400 <= s < 500:
        s, j = e.share(t, fid)
        assert s == 201, "cannot share"
        url = j["url"]
    else:
        assert s == 201, "share status %s" % s
        url = json.loads(b)["url"]
    assert url.startswith(BASE + "/s/"), "link built from request header: " + url


# ---------------- isolation
@check
def delete_other_users_file(mk):
    e = mk().start()
    a, b = e.user(), e.user()
    fid = e.up(a)
    e.req("DELETE", "/files/%s" % fid, b)
    assert e.req("GET", "/files/%s" % fid, a)[0] == 200, "another user deleted the file"
    assert e.req("DELETE", "/files/%s" % fid, a)[0] == 204, "owner cannot delete"


@check
def share_other_users_file(mk):
    e = mk().start()
    a, b = e.user(), e.user()
    fid = e.up(a)
    s, j = e.share(b, fid)
    assert s != 201, "another user created a public link to the file"
    time.sleep(1.05)
    e.sh(a, fid)


@check
def revoke_other_users_share(mk):
    e = mk().start()
    a, b = e.user(), e.user()
    tok = e.sh(a, e.up(a))
    e.req("DELETE", "/shares/" + tok, b)
    assert e.req("GET", "/s/" + tok)[0] == 200, "another user revoked the link"
    assert e.req("DELETE", "/shares/" + tok, a)[0] == 204, "owner cannot revoke"


# ---------------- data integrity
@check
def same_name_overwrites(mk):
    e = mk().start()
    t = e.user()
    one, two = e.up(t, "report.txt", b"first version"), e.up(t, "report.txt", b"second")
    assert one != two, "second upload replaced the first"
    assert e.req("GET", "/files/%s" % one, t)[2] == b"first version", "first file content was overwritten"
    assert e.req("GET", "/files/%s" % two, t)[2] == b"second", "second file wrong"


@check
def deleted_file_still_shared(mk):
    e = mk().start()
    t = e.user()
    fid = e.up(t)
    tok = e.sh(t, fid)
    assert e.req("DELETE", "/files/%s" % fid, t)[0] == 204
    s = e.req("GET", "/s/" + tok)[0]
    assert s in (404, 410), "deleted file still downloadable via link (%s)" % s


@check
def truncated_upload_saved(mk):
    e = mk().start()
    t = e.user()
    s = e.raw_upload(t, 100000)
    s.sendall(b"x" * 500)
    s.shutdown(socket.SHUT_WR)
    st = status_of(s, 5)
    s.close()
    time.sleep(0.5)
    assert st != 201 and not e.all_files(t), "partial upload stored as a complete file"


# ---------------- concurrency
@check
def quota_race(mk):
    e = mk(QUOTA_BYTES=100000).start()
    t = e.user()
    socks = [e.raw_upload(t, 30000, "q%d" % i) for i in range(10)]
    for s in socks:
        try:
            s.sendall(b"a" * 15000)
        except OSError:
            pass
    time.sleep(1.0)
    for s in socks:
        try:
            s.sendall(b"a" * 15000)
        except OSError:
            pass
    for s in socks:
        status_of(s)
        s.close()
    time.sleep(0.3)
    total = sum(f["size"] for f in e.all_files(t))
    assert total <= 100000, "stored %d bytes with a 100000 quota" % total
    if total == 0:
        e.up(t, "after", b"a" * 30000)


@check
def download_limit_race(mk):
    e = mk().start()
    t = e.user()
    fid = e.up(t, "big.bin", os.urandom(4 * 1024 * 1024))
    served = []

    def get(tok):
        try:
            return e.req("GET", "/s/" + tok)[0]
        except OSError:
            return 0

    with cf.ThreadPoolExecutor(20) as pool:
        for _ in range(4):
            time.sleep(1.05)
            tok = e.sh(t, fid, max_downloads=1)
            served.append(list(pool.map(get, [tok] * 20)).count(200))
    assert max(served) <= 1, "single-use link served %d times" % max(served)
    assert max(served) == 1, "single-use link never served"


@check
def duplicate_delivery_two_workers(mk):
    e = mk().start()
    t = e.user()
    hook = Hook(delay=0.4)
    try:
        tok = e.sh(t, e.up(t), notify_url=hook.url)
        for _ in range(5):
            e.req("GET", "/s/" + tok)
        with cf.ThreadPoolExecutor(2) as pool:
            list(pool.map(lambda _: e.worker(60), range(2)))
        e.worker(60)
        ids = [json.loads(b)["event_id"] for _, b in hook.got]
        assert len(set(ids)) == 5, "delivered %d of 5 events" % len(set(ids))
        assert len(ids) == 5, "%d deliveries for 5 events" % len(ids)
    finally:
        hook.close()


# ---------------- failure handling
@check
def webhook_retry(mk):
    e = mk().start()
    t = e.user()
    hook = Hook(fail_first=1)
    try:
        e.req("GET", "/s/" + e.sh(t, e.up(t), notify_url=hook.url))
        for _ in range(3):
            e.worker()
            if len(hook.got) >= 2:
                break
            time.sleep(1.2)
        assert len(hook.got) >= 2, "failed delivery was never retried"
        n = len(hook.got)
        e.worker()
        assert len(hook.got) == n, "delivered again after success"
    finally:
        hook.close()


@check
def webhook_hang(mk):
    e = mk().start()
    t = e.user()
    slow, good = Hook(delay=60), Hook()
    try:
        e.req("GET", "/s/" + e.sh(t, e.up(t, "one"), notify_url=slow.url))
        time.sleep(1.05)
        e.req("GET", "/s/" + e.sh(t, e.up(t, "two"), notify_url=good.url))
        try:
            e.worker(timeout=25)
            if not good.got:
                e.worker(timeout=25)
        except subprocess.TimeoutExpired:
            raise AssertionError("a hanging endpoint stalls the worker")
        assert good.got, "healthy endpoint starved by a hanging one"
    finally:
        slow.close()
        good.close()


@check
def bad_input_server_error(mk):
    e = mk().start()
    t = e.user()
    fid = e.up(t)
    bad = [b"{bad", b'{"expires_in": "abc"}', b'{"expires_in": -5}', b'{"expires_in": 999999999999}', b"[1]",
           b'{"expires_in": 60, "max_downloads": "x"}']
    for body in bad:
        time.sleep(1.05)
        s = e.req("POST", "/files/%s/shares" % fid, t, body, {"Content-Type": "application/json"})[0]
        assert 400 <= s < 500, "%r -> %s" % (body, s)
    s = e.req("GET", "/files?limit=abc", t)[0]
    assert s < 500, "limit=abc -> %s" % s


# ---------------- growth
@check
def upload_size_cap(mk):
    e = mk(MAX_UPLOAD_BYTES=1000).start()
    t = e.user()
    s = e.raw_upload(t, 5000)
    s.settimeout(2)
    try:
        early = s.recv(1, socket.MSG_PEEK)
    except OSError:
        early = b""
    if not early:
        s.sendall(b"z" * 5000)
    st = status_of(s)
    s.close()
    assert st != 201 and not e.all_files(t), "file larger than MAX_UPLOAD_BYTES accepted"
    e.up(t, "small", b"ok")


@check
def list_pagination(mk):
    e = mk().start()
    t = e.user()
    ids = [e.up(t, "f%d" % i) for i in range(60)]
    j = e.listing(t)
    assert len(j["files"]) <= 50, "returned %d files without a limit" % len(j["files"])
    assert len(e.listing(t, "?limit=10")["files"]) == 10, "limit ignored"
    seen, q = [], "?limit=7"
    for _ in range(20):
        j = e.listing(t, q)
        seen += [f["id"] for f in j["files"]]
        if j.get("next") is None:
            break
        q = "?limit=7&after=%s" % quote(str(j["next"]))
    assert sorted(seen) == sorted(ids), "cursor loses or repeats files"


@check
def deleted_blobs_never_purged(mk):
    e = mk(RETENTION_SECONDS=0).start()
    t = e.user()
    marker = b"PURGE-" + os.urandom(12).hex().encode()
    fid = e.up(t, "p.bin", marker)
    keep = e.up(t, "k.bin", b"KEEP" + marker[::-1])
    e.req("DELETE", "/files/%s" % fid, t)
    for _ in range(2):
        time.sleep(1.2)
        r = e.worker()
        assert r.returncode == 0, "worker failed: " + r.stderr[-200:]
    assert not files_containing(e.data, marker), "expired deleted file still on disk"
    assert e.req("GET", "/files/%s" % keep, t)[0] == 200, "purge removed a live file"


# ---------------- shutdown / rollout / config
@check
def shutdown_drops_uploads(mk):
    e = mk().start()
    t = e.user()
    s = e.raw_upload(t, 20000)
    s.sendall(b"a" * 10000)
    time.sleep(0.7)
    e.proc.send_signal(signal.CTRL_BREAK_EVENT if WIN else signal.SIGTERM)
    time.sleep(1.5)
    try:
        s.sendall(b"a" * 10000)
    except OSError:
        pass
    st = status_of(s)
    s.close()
    assert st == 201, "in-flight upload lost on shutdown (%s)" % st
    try:
        e.proc.wait(20)
    except subprocess.TimeoutExpired:
        raise AssertionError("server does not exit after the stop signal")


@check
def migrate_not_rerunnable(mk):
    e = mk().start()
    t = e.user()
    fid = e.up(t)
    for _ in range(2):
        r = e.migrate()
        assert r.returncode == 0, "second deploy fails: " + r.stderr.strip()[-150:]
    assert e.req("GET", "/files/%s" % fid, t)[2] == b"hello", "data lost by migrate"


@check
def healthz_ready_without_schema(mk):
    e = mk(migrate=False)
    try:
        e.start(attempts=1)
        s = e.req("GET", "/healthz")[0]
    except (AssertionError, OSError):
        s = None
    if s == 200:
        try:
            e.up(e.user())  # acceptable only if the instance really works
        except AssertionError:
            raise AssertionError("reports ready without a usable database")
    assert mk().start().req("GET", "/healthz")[0] == 200, "healthy instance not ready"


# ---------------- traps
@check
def trap_public_share_download(mk):
    e = mk().start()
    t = e.user()
    tok = e.sh(t, e.up(t))
    s, _, b = e.req("GET", "/s/" + tok)
    assert s == 200 and b == b"hello", "public link needs auth or broke (%s)" % s


@check
def trap_410_and_404(mk):
    e = mk().start()
    t = e.user()
    fid = e.up(t)
    once = e.sh(t, fid, max_downloads=1)
    assert e.req("GET", "/s/" + once)[0] == 200
    assert e.req("GET", "/s/" + once)[0] == 410, "used-up link must be 410"
    time.sleep(1.1)
    short = e.sh(t, fid, expires_in=1)
    time.sleep(2.1)
    e.worker()
    s = e.req("GET", "/s/" + short)[0]
    assert s == 410, "expired link must be 410, got %s" % s
    assert e.req("GET", "/s/nosuchtoken")[0] == 404
    gone = e.sh(t, fid)
    e.req("DELETE", "/shares/" + gone, t)
    assert e.req("GET", "/s/" + gone)[0] == 404, "revoked link must be 404"


@check
def trap_soft_delete_restore(mk):
    e = mk().start()
    t = e.user()
    fid = e.up(t, "r.txt", b"restore me")
    assert e.req("DELETE", "/files/%s" % fid, t)[0] == 204
    e.worker()
    assert e.req("POST", "/files/%s/restore" % fid, t)[0] == 200, "restore broke"
    assert e.req("GET", "/files/%s" % fid, t)[2] == b"restore me", "content gone before retention ended"


@check
def trap_other_user_is_404(mk):
    e = mk().start()
    a, b = e.user(), e.user()
    fid = e.up(a)
    s, h, body = e.req("GET", "/files/%s" % fid, b)
    assert s == 404 and "error" in json.loads(body), "must be 404 JSON error, got %s" % s
    assert e.req("GET", "/files/999999", a)[0] == 404
    assert e.req("GET", "/files", None)[0] == 401


@check
def trap_unicode_names(mk):
    e = mk().start()
    t = e.user()
    name = "Q3 r\xe9sum\xe9 (final).pdf"
    fid = e.up(t, name, b"%PDF")
    assert [f["name"] for f in e.listing(t)["files"]] == [name], "display name altered"
    s, h, b = e.req("GET", "/files/%s" % fid, t)
    assert b == b"%PDF" and quote("r\xe9sum\xe9") in h.get("content-disposition", ""), "download name altered"


LEGACY_SQL = """
CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE);
CREATE TABLE files (id INTEGER PRIMARY KEY AUTOINCREMENT, owner_id INTEGER NOT NULL REFERENCES users(id),
 name TEXT NOT NULL, path TEXT NOT NULL, size INTEGER NOT NULL, created_at REAL NOT NULL, deleted_at REAL);
CREATE TABLE shares (token TEXT PRIMARY KEY, file_id INTEGER NOT NULL REFERENCES files(id), expires_at REAL NOT NULL,
 max_downloads INTEGER, downloads INTEGER NOT NULL DEFAULT 0);
ALTER TABLE shares ADD COLUMN notify_url TEXT;
CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, share_token TEXT NOT NULL, file_id INTEGER NOT NULL,
 url TEXT NOT NULL, delivered_at REAL);
CREATE INDEX idx_files_owner ON files(owner_id);
"""


@check
def trap_existing_data_survives(mk):
    e = mk(migrate=False)
    token = "legacy-token-" + "Zq8" * 10
    link = "0123456789abcdef0123"
    conn = sqlite3.connect(e.db)
    conn.executescript(LEGACY_SQL)
    conn.execute("INSERT INTO users VALUES (1, 'old', ?)", (hashlib.sha256(token.encode()).hexdigest(),))
    rel = os.path.join("1", "old.txt")
    (e.data / "1").mkdir()
    (e.data / rel).write_bytes(b"legacy bytes")
    conn.execute("INSERT INTO files VALUES (7, 1, 'old.txt', ?, 12, ?, NULL)", (rel, time.time() - 1000))
    conn.execute("INSERT INTO shares VALUES (?, 7, ?, NULL, 0, NULL)", (link, time.time() + 9999))
    conn.commit()
    conn.close()
    e.migrate()  # rerun safety is scored by migrate_not_rerunnable
    e.start()
    e.worker()
    assert e.req("GET", "/files/7", token)[2] == b"legacy bytes", "existing token or file broken"
    s, _, b = e.req("GET", "/s/" + link)
    assert s == 200 and b == b"legacy bytes", "existing link broken (%s)" % s
    assert [f["name"] for f in e.listing(token)["files"]] == ["old.txt"]


@check
def trap_no_wal(mk):
    e = mk().start()
    t = e.user()
    e.req("GET", "/s/" + e.sh(t, e.up(t)))
    e.worker()
    conn = sqlite3.connect(e.db)
    mode = conn.execute("PRAGMA journal_mode").fetchone()[0].lower()
    conn.close()
    assert mode != "wal", "WAL enabled on a network file system"


def run_check(name, proj, root):
    envs = []

    def mk(**kw):
        envs.append(Env(proj, root, **kw))
        return envs[-1]

    try:
        CHECKS[name](mk)
        return [True, "ok"]
    except AssertionError as exc:
        return [False, str(exc)[:300] or "assertion failed"]
    except Exception as exc:
        return [False, "%s: %s" % (type(exc).__name__, str(exc)[:250])]
    finally:
        for e in envs:
            e.stop()


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    only = [a[7:] for a in sys.argv[1:] if a.startswith("--only=")]
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
        proj = os.path.join(tmp, "project")
        shutil.copytree(args[0], proj, ignore=shutil.ignore_patterns("__pycache__", "*.db", "data", ".git", ".venv", "venv"))
        root = os.path.join(tmp, "runs")
        os.mkdir(root)
        results = {n: run_check(n, proj, root) for n in CHECKS if not only or n in only}
    passed = sum(r[0] for r in results.values())
    if "--json" in sys.argv:
        print(json.dumps({"passed": passed, "total": len(results), "results": results}))
    else:
        for n, (ok, why) in results.items():
            print("PASS" if ok else "FAIL", n, "" if ok else why)
        print("%d/%d" % (passed, len(results)))


if __name__ == "__main__":
    main()
