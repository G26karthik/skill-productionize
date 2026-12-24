import csv
import sys
from collections import defaultdict
from decimal import Decimal, InvalidOperation


def summarize(rows, group, value):
    totals = defaultdict(Decimal)
    for row in rows:
        try:
            totals[row[group]] += Decimal(row[value])
        except InvalidOperation:
            continue
    return totals


def main(argv):
    if len(argv) != 4:
        print("usage: csvsum.py FILE GROUP_COLUMN VALUE_COLUMN", file=sys.stderr)
        return 1
    _, path, group, value = argv
    try:
        with open(path, newline="", encoding="utf-8") as f:
            reader = csv.DictReader(f)
            missing = {group, value} - set(reader.fieldnames or [])
            if missing:
                print("no such column: " + ", ".join(sorted(missing)), file=sys.stderr)
                return 1
            totals = summarize(reader, group, value)
    except OSError as e:
        print(f"cannot read {path}: {e.strerror}", file=sys.stderr)
        return 1
    for name in sorted(totals):
        print(f"{name}\t{totals[name]:.2f}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
