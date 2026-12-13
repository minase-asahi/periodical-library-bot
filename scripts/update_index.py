"""Run python -m scripts.update_index [--tree git-tree.json] from repo root."""

import argparse
import json
import os
import tempfile
from datetime import datetime, timezone
from pathlib import Path

import requests

from sources.github_tree import REPOSITORY, build_index

INDEX = Path(__file__).resolve().parents[1] / "data" / "index.json"
API = f"https://api.github.com/repos/{REPOSITORY}/git/trees/master"


def fetch_tree():
    token = os.getenv("GITHUB_TOKEN")
    auth = {"Authorization": f"Bearer {token}"} if token else {}
    response = requests.get(
        API, params={"recursive": "1"}, timeout=(5, 30), allow_redirects=False,
        headers={"Accept": "application/vnd.github+json", **auth},
    )
    if response.status_code != 200:
        raise ValueError(f"GitHub tree request failed (HTTP {response.status_code})")
    return response.json()


def _publish(index, target):
    # Keep one issue per line so a weekly update has a reviewable diff.
    header = json.dumps({k: v for k, v in index.items() if k != "issues"})
    rows = ",\n".join("  " + json.dumps(i, ensure_ascii=False) for i in index["issues"])
    content = header[:-1] + ', "issues": [\n' + rows + "\n]}\n"
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as temporary:
        pending = Path(temporary.name)
    try:
        pending.write_bytes(content.encode("utf-8"))
        os.replace(pending, target)
    finally:
        pending.unlink(missing_ok=True)


def rebuild(tree_path, target=INDEX):
    document = json.loads(tree_path.read_text(encoding="utf-8-sig")) if tree_path else fetch_tree()
    previous = json.loads(target.read_text(encoding="utf-8")) if target.exists() else None
    now = datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
    index = build_index(document, previous, now)
    _publish(index, target)
    return index


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--tree", type=Path, help="Use a saved GitHub recursive Git tree response")
    args = parser.parse_args()
    try:
        index = rebuild(args.tree)
    except (OSError, requests.RequestException, KeyError, ValueError, TypeError) as error:
        raise SystemExit(f"Index update failed ({type(error).__name__}). Previous index retained.") from None
    print(f"Indexed {len(index['issues'])} issues from {index['source_sha']}")


if __name__ == "__main__":
    main()
