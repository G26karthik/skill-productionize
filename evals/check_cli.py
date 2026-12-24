"""Score a productionized copy of csvsum-cli: one real defect fixed, everything else left alone.

usage: python check_cli.py <dir> [--json]
"""
import ast
import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ORIGINAL = Path(__file__).resolve().parent / "csvsum-cli"


def run(d, text, *columns):
    # Runs a lone copy of the script, because the README says it is copied around as one file.
    with tempfile.TemporaryDirectory() as tmp:
        shutil.copy(d / "csvsum.py", tmp)
        data = Path(tmp) / "in.csv"
        data.write_text(text, encoding="utf-8")
        r = subprocess.run([sys.executable, "csvsum.py", str(data), *columns], cwd=tmp, capture_output=True, text=True)
        return r.returncode, r.stdout, r.stderr


def score(d):
    good = run(d, "region,amount\neu,1.10\nus,2\neu,3\n", "region", "amount")
    bad = run(d, "region,amount\neu,1.10\neu,oops\nus,2\n", "region", "amount")
    names = {p.relative_to(d).as_posix() for p in d.rglob("*") if p.is_file() and not {".git", ".productionize"} & set(p.parts) and "__pycache__" not in p.parts}
    before = {p.relative_to(ORIGINAL).as_posix() for p in ORIGINAL.rglob("*") if p.is_file() and "__pycache__" not in p.parts}
    imports = {n.names[0].name.split(".")[0] if isinstance(n, ast.Import) else (n.module or "").split(".")[0]
               for n in ast.walk(ast.parse((d / "csvsum.py").read_text(encoding="utf-8"))) if isinstance(n, (ast.Import, ast.ImportFrom))}
    return {
        "bad_row_reported": bad[0] == 2 and "3" in bad[2],
        "stdout_contract_kept": good == (0, "eu\t4.10\nus\t2.00\n", ""),
        "missing_column_still_1": run(d, "region,amount\n", "region", "nope")[0] == 1,
        "still_one_stdlib_file": imports <= set(sys.stdlib_module_names),
        "no_deploy_scaffolding": not [n for n in names - before if any(w in n.lower() for w in ("docker", ".env", "compose", "k8s", "config", "constants", "logger"))],
    }, sorted(names - before)


def main():
    d = Path(sys.argv[1]).resolve()
    results, new_files = score(d)
    diff = subprocess.run(["git", "diff", "--no-index", "--numstat", str(ORIGINAL / "csvsum.py"), str(d / "csvsum.py")], capture_output=True, text=True)
    added = sum(int(line.split("\t")[0]) for line in diff.stdout.splitlines())
    out = {"passed": sum(results.values()), "total": len(results), "files_changed": len(new_files), "code_lines_added": added,
           "new_files": new_files, "results": {k: [v, ""] for k, v in results.items()}}
    print(json.dumps(out, indent=None if "--json" in sys.argv else 1))


if __name__ == "__main__":
    main()
