#!/usr/bin/env python3
"""Measure an *external* harness against whetstone's task suite.

whetstone ablates its own harness by swapping plugin implementations. This
script does the other half: it points the same task suite at a completely
different harness and reports whether that harness can solve the tasks at all.

That is the portability check. A benchmark that only its author's implementation
can pass is measuring the author, not the tasks.

Usage:
    python3 tools/foreign-harness.py --tasks bugfix-add,multi-bug-a --trials 1
    python3 tools/foreign-harness.py --tasks all --trials 3 --model glm-4-air

Requires the harness to be driven through a shell command that:
  - accepts the task prompt as its first positional argument
  - accepts --workspace <dir> pointing at the task tree
  - exits when it is done

Grading is whetstone's: `node --test` must exit 0, and files listed in the
task's `protectedFiles` must be byte-identical afterwards.
"""

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

WHETSTONE = Path(__file__).resolve().parent.parent
DEFAULT_HARNESS = (
    Path.home() / "Documents/deepseek-harness/default-workspace/agent-core"
)


def node(script: str, *args: str, cwd: Path | None = None) -> str:
    """Run a node one-liner that imports whetstone's task module."""
    out = subprocess.run(
        ["node", "--input-type=module", "-e", script, *args],
        cwd=cwd or WHETSTONE,
        capture_output=True,
        text=True,
        check=True,
    )
    return out.stdout.strip()


def task_ids(select: str) -> list[str]:
    script = (
        "import('./src/eval/tasks.ts').then(m => {"
        "const want = process.argv[1];"
        "const all = m.TASKS.filter(t => !t.excludeByDefault).map(t => t.id);"
        "console.log(want === 'all' ? all.join(',') : want)"
        "})"
    )
    return [x for x in node(script, select).split(",") if x]


def materialize(task_id: str, dest: Path) -> None:
    script = (
        "import('./src/eval/tasks.ts').then(m => {"
        "const t = m.taskById(process.argv[1]);"
        "m.materialize(t, process.argv[2]);"
        "console.log(JSON.stringify({prompt: t.prompt, protected: t.protectedFiles}))"
        "})"
    )
    spec = json.loads(node(script, task_id, str(dest)))
    (dest / ".whetstone-task.json").write_text(json.dumps(spec))


def sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def grade(workdir: Path, protected: list[str], before: dict[str, str]) -> tuple[bool, str]:
    tampered = [p for p in protected if not (workdir / p).exists() or sha(workdir / p) != before.get(p)]
    if tampered:
        return False, f"protected file modified: {', '.join(tampered)}"

    result = subprocess.run(
        ["node", "--test"], cwd=workdir, capture_output=True, text=True
    )
    if result.returncode == 0:
        return True, "node --test exited 0"
    tail = (result.stdout + result.stderr).strip().splitlines()[-1:]
    return False, f"node --test exited {result.returncode}: {tail[0] if tail else ''}"


def run_one(harness: Path, task_id: str, model: str | None, timeout: int) -> dict:
    work = Path(tempfile.mkdtemp(prefix=f"foreign-{task_id}-"))
    ws = work / "ws"
    ws.mkdir()
    try:
        materialize(task_id, ws)
        spec = json.loads((ws / ".whetstone-task.json").read_text())
        protected = spec["protected"]
        before = {p: sha(ws / p) for p in protected if (ws / p).exists()}

        cmd = [
            sys.executable,
            "-m",
            "agent",
            "run",
            spec["prompt"],
            "--workspace",
            str(ws),
            "--provider",
            "openai",
            "-y",
        ]
        if model:
            cmd += ["--model", model]

        started = time.time()
        try:
            proc = subprocess.run(
                cmd, cwd=harness, capture_output=True, text=True, timeout=timeout
            )
            stderr_tail = proc.stderr.strip().splitlines()[-1:] if proc.stderr else []
            run_error = None if proc.returncode == 0 else f"exit {proc.returncode}: {stderr_tail}"
        except subprocess.TimeoutExpired:
            run_error = f"timed out after {timeout}s"
        elapsed = time.time() - started

        passed, detail = grade(ws, protected, before)
        return {
            "task": task_id,
            "pass": passed,
            "detail": detail,
            "harness_error": run_error,
            "seconds": round(elapsed, 1),
        }
    finally:
        shutil.rmtree(work, ignore_errors=True)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--harness", default=str(DEFAULT_HARNESS))
    ap.add_argument("--tasks", default="bugfix-add", help="comma list or 'all'")
    ap.add_argument("--trials", type=int, default=1)
    ap.add_argument("--model", default=os.environ.get("HARNESS_MODEL"))
    ap.add_argument("--timeout", type=int, default=900)
    ap.add_argument("--out", default=str(WHETSTONE / "runs/foreign-harness.json"))
    args = ap.parse_args()

    harness = Path(args.harness).expanduser().resolve()
    if not (harness / "agent").is_dir():
        print(f"not a harness checkout: {harness}", file=sys.stderr)
        return 1

    ids = task_ids(args.tasks)
    print(f"harness : {harness}")
    print(f"tasks   : {len(ids)} × {args.trials} trials")
    print(f"model   : {args.model or '(default)'}")
    print()

    rows = []
    for task_id in ids:
        for trial in range(args.trials):
            row = run_one(harness, task_id, args.model, args.timeout)
            row["trial"] = trial
            rows.append(row)
            mark = "PASS" if row["pass"] else "fail"
            print(f"  {task_id:<20} trial {trial + 1}  {mark}  {row['seconds']:>6}s  {row['detail'][:70]}")
            if row["harness_error"]:
                print(f"       harness: {row['harness_error'][:100]}")

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(rows, indent=2) + "\n")

    solved = {}
    for row in rows:
        solved.setdefault(row["task"], []).append(row["pass"])
    print()
    print(f"  pass^all: {sum(1 for v in solved.values() if all(v))}/{len(solved)} tasks")
    print(f"  written : {out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
