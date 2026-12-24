# csvsum

Sums one column of a CSV, grouped by another. Used by hand and in shell pipelines:

    python csvsum.py sales.csv region amount | sort

- stdout is `group<TAB>total`, one line per group, totals with two decimals. Nothing else goes there.
- Exit code 0 on success, 1 for a missing file or column.
- A row whose number cannot be parsed is reported on stderr with its line number, and the exit code is 2.

One file, standard library only, copied to laptops as is. Tests: `python -m unittest`.
