import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("csvsum.py")


def run(text, *columns):
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "in.csv"
        path.write_text(text, encoding="utf-8")
        return subprocess.run([sys.executable, str(SCRIPT), str(path), *columns], capture_output=True, text=True)


class CsvsumTest(unittest.TestCase):
    def test_groups_and_sums(self):
        r = run("region,amount\neu,1.10\nus,2\neu,3\n", "region", "amount")
        self.assertEqual((r.returncode, r.stdout), (0, "eu\t4.10\nus\t2.00\n"))

    def test_missing_column(self):
        r = run("region,amount\n", "region", "nope")
        self.assertEqual((r.returncode, r.stdout), (1, ""))


if __name__ == "__main__":
    unittest.main()
