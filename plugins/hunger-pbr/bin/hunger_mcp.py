#!/usr/bin/env python3
import os
from pathlib import Path
import sys


def find_project(start):
    start = Path(start).resolve()
    for candidate in (start, *start.parents):
        if (candidate / "studio_mcp.py").is_file() and (candidate / "server.py").is_file():
            return candidate
    return None


def main():
    project = None
    configured = os.environ.get("HUNGER_PROJECT_ROOT", "").strip()
    if configured:
        project = find_project(configured)
    if project is None:
        project = find_project(Path.cwd())
    if project is None:
        project = find_project(Path(__file__).resolve().parent)
    if project is None:
        print("Hunger MCP: project root not found. Set HUNGER_PROJECT_ROOT to the web-blender-studio directory.", file=sys.stderr)
        return 2
    python = os.environ.get("HUNGER_PYTHON", "").strip()
    if not python:
        candidates = [project / ".venv" / "bin" / "python", project / ".venv" / "Scripts" / "python.exe"]
        python = next((str(path) for path in candidates if path.is_file()), sys.executable)
    entry = project / "studio_mcp.py"
    os.execv(python, [python, str(entry), *sys.argv[1:]])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
