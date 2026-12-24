import json
import sys
import time
import urllib.request

from . import storage
from .config import Config
from .db import connect


def deliver_events(config):
    with connect(config.db_path) as conn:
        events = conn.execute("SELECT * FROM events WHERE delivered_at IS NULL ORDER BY id").fetchall()
    for event in events:
        payload = {"event": "download", "event_id": event["id"], "file_id": event["file_id"], "share": event["share_token"]}
        request = urllib.request.Request(
            event["url"], data=json.dumps(payload).encode(), headers={"Content-Type": "application/json"}
        )
        try:
            urllib.request.urlopen(request).close()
        except OSError as exc:
            print(f"webhook {event['id']} failed: {exc}", file=sys.stderr)
        with connect(config.db_path) as conn:
            conn.execute("UPDATE events SET delivered_at = ? WHERE id = ?", (time.time(), event["id"]))


def run_once(config):
    deliver_events(config)

def main(argv):
    config = Config()
    while True:
        run_once(config)
        if "--once" in argv:
            return
        time.sleep(5)


if __name__ == "__main__":
    main(sys.argv[1:])
