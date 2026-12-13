"""Parse directory metadata only. An observed format never grants delivery rights."""

import json
import re
from datetime import date
from pathlib import Path

CONFIG = Path(__file__).resolve().parents[1] / "config" / "magazines.json"
REPOSITORY = "hehonghui/awesome-english-ebooks"
TREE_URL = f"https://github.com/{REPOSITORY}/tree/master/"
FORMATS = ("epub", "mobi", "pdf", "azw3")


def _entries(document):
    if not isinstance(document, dict) or document.get("truncated") is not False:
        raise ValueError("Missing or truncated upstream tree")
    sha = document.get("sha")
    if not isinstance(sha, str) or not re.fullmatch("[0-9a-f]{40}", sha):
        raise ValueError("Invalid upstream SHA")
    entries = document.get("tree")
    if not isinstance(entries, list) or not entries:
        raise ValueError("Empty upstream tree")
    for item in entries:
        if not isinstance(item, dict) or not isinstance(item.get("path"), str):
            raise ValueError("Malformed upstream entry")
        if item.get("type") not in ("blob", "tree", "commit"):
            raise ValueError("Invalid upstream entry type")
    return entries


def _date_in_folder(magazine, path):
    prefix = re.escape(magazine["folder_prefix"])
    pattern = fr"(?:([0-9]{{4}})/)?{prefix}([0-9]{{4}}\.[0-9]{{2}}(?:\.[0-9]{{2}})?)"
    match = re.fullmatch(pattern, path)
    if not match:
        return None
    year, label = match.groups()
    monthly = magazine["frequency"] == "monthly"
    if year and not label.startswith(year):
        raise ValueError("Issue year conflicts with archive year")
    if len(label) == 7 and not monthly:
        raise ValueError("Weekly issue missing day")
    iso = label.replace(".", "-")
    date.fromisoformat(iso if len(iso) == 10 else f"{iso}-01")
    # The two monthly feeds consistently use the second day as a folder label.
    # This is insufficient evidence for a precise publisher release date.
    return label, iso[:7] if monthly else iso


def _metadata(magazine, path, dates, blobs):
    label, published = dates
    stem = f"{path}/{magazine['file_prefix']}{label}."
    assets = {
        ext: {"path": stem + ext, "size": blobs[stem + ext]}
        for ext in FORMATS if stem + ext in blobs
    }
    return {
        "issue_id": f"{magazine['id']}_{published}",
        "magazine_id": magazine["id"],
        "title": magazine["name"],
        "publication_date": published,
        "date_precision": "month" if len(published) == 7 else "day",
        "date_source": "upstream_directory",
        "cover_url": None,
        "formats": list(assets),
        "assets": assets,
        "source_url": TREE_URL + path,
        "rights_status": "unknown",
    }


def _collect(magazine, folders, blobs):
    prefix = magazine["directory"] + "/"
    candidates = [
        _metadata(magazine, path, dates, blobs)
        for path in folders if path.startswith(prefix)
        if (dates := _date_in_folder(magazine, path[len(prefix):]))
    ]
    if not candidates:
        raise ValueError(f"No issues recognised for {magazine['id']}")
    # A yearly archive can overlap the live directory. Prefer the live path.
    ranked = sorted(candidates, key=lambda i: (-i["source_url"].count("/"), i["source_url"]))
    unique = {item["issue_id"]: item for item in ranked}
    labels = {item["source_url"].rsplit("/", 1)[-1] for item in ranked}
    if len(unique) < len(labels):
        raise ValueError("Ambiguous monthly issue labels. Review date precision.")
    return unique


def _history(previous):
    if previous is None:
        return {}
    if not isinstance(previous, dict) or not isinstance(previous.get("issues"), list):
        raise ValueError("Invalid previous index")
    result = {item["issue_id"]: item for item in previous["issues"]}
    if len(result) != len(previous["issues"]):
        raise ValueError("Duplicate historical IDs")
    return result


def _stamp(item, old, now):
    discovered = old["discovered_at"] if old else now
    unchanged = old and all(old.get(key) == value for key, value in item.items())
    updated = old["updated_at"] if unchanged else now
    return {**item, "discovered_at": discovered, "updated_at": updated}


def build_index(document, previous, now):
    entries = _entries(document)
    folders = {item["path"] for item in entries if item["type"] == "tree"}
    blobs = {
        item["path"]: item["size"] for item in entries
        if item["type"] == "blob" and item.get("mode") in ("100644", "100755")
        and type(item.get("size")) is int and item["size"] > 0
    }
    magazines = json.loads(CONFIG.read_text(encoding="utf-8"))
    current = {
        key: item for mag in magazines
        for key, item in _collect(mag, folders, blobs).items()
    }
    history = _history(previous)
    if history.keys() - current.keys():
        raise ValueError("Previous issues missing from source. Review before replacing index.")
    records = [_stamp(item, history.get(key), now) for key, item in current.items()]
    ordered = sorted(records, key=lambda i: (i["publication_date"], i["issue_id"]), reverse=True)
    fresh = {"generated_at": now, "source_sha": document["sha"], "issues": ordered}
    if previous and {**previous, "generated_at": now} == fresh:
        return previous
    return fresh
