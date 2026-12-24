import pathlib
import sqlite3
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from app.config import Config  # noqa: E402


def main():
    conn = sqlite3.connect(Config().db_path)
    for script in sorted((ROOT / "migrations").glob("*.sql")):
        conn.executescript(script.read_text())
        print(f"applied {script.name}")
    conn.close()


if __name__ == "__main__":
    main()
