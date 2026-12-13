import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from scripts.update_index import fetch_tree, main, rebuild
from sources.github_tree import build_index


START = "2026-12-12T07:00:00Z"
LATER = "2026-12-13T07:00:00Z"
ECON = "01_economist/2025/te_2025.12.27"
NY = "02_new_yorker/2026.01.05"
ATL = "04_atlantic/2026.09.02"
WIRED = "05_wired/2026.12"


def folder(path):
    return {"path": path, "type": "tree", "mode": "040000"}


def blob(path):
    return {"path": path, "type": "blob", "mode": "100644", "size": 4096}


def fixture(*extra):
    return {
        "sha": "a" * 40,
        "truncated": False,
        "tree": [
            folder(ECON), folder(NY), folder(ATL), folder(WIRED),
            blob(f"{ECON}/TheEconomist.2025.12.27.pdf"),
            blob(f"{ECON}/TheEconomist.2025.12.20.epub"),
            blob(f"{NY}/new_yorker.2026.01.05.mobi"),
            blob(f"{ATL}/Atlantic_2026.09.02.epub"),
            blob(f"{WIRED}/README.md"), *extra,
        ],
    }


class IndexTests(unittest.TestCase):
    def test_four_titles_archive_and_precision(self):
        result = build_index(fixture(), None, START)
        records = {i["issue_id"]: i for i in result["issues"]}
        self.assertEqual(len(records), 4)
        self.assertEqual(records["economist_2025-12-27"]["formats"], ["pdf"])
        self.assertIn(ECON, records["economist_2025-12-27"]["source_url"])
        self.assertEqual(records["new_yorker_2026-01-05"]["date_precision"], "day")
        self.assertEqual(records["atlantic_2026-09"]["date_precision"], "month")
        self.assertEqual(records["wired_2026-12"]["formats"], [])
        self.assertTrue(all(i["rights_status"] == "unknown" for i in records.values()))
        self.assertTrue(all(i["cover_url"] is None for i in records.values()))

    def test_untrusted_blobs_cannot_grant_rights_or_formats(self):
        fake = blob(f"{WIRED}/wired_2026.12.pdf")
        result = build_index(fixture(
            {**fake, "mode": "120000"}, {**fake, "size": 0},
            {**fake, "size": True}, {**fake, "size": "123"}, {**fake, "size": -1},
            blob(f"{WIRED}/rights.json"), blob(f"{WIRED}/cover.jpg"),
            blob(f"{WIRED}/../wired_2026.12.epub"),
            blob(f"{WIRED}/wired_2026.12.pdf.exe")
        ), None, START)
        item = next(i for i in result["issues"] if i["magazine_id"] == "wired")
        self.assertEqual(item["formats"], [])
        self.assertEqual(item["assets"], {})
        self.assertIsNone(item["cover_url"])
        self.assertEqual(item["rights_status"], "unknown")

    def test_assets_bind_validated_paths_to_upstream_sizes(self):
        pdf = f"{ATL}/Atlantic_2026.09.02.pdf"
        source = fixture({**blob(pdf), "size": 123456}, blob("/" + pdf))
        records = {i["magazine_id"]: i for i in build_index(source, None, START)["issues"]}
        self.assertEqual(records["economist"]["assets"], {
            "pdf": {"path": f"{ECON}/TheEconomist.2025.12.27.pdf", "size": 4096},
        })
        self.assertEqual(records["atlantic"]["assets"], {
            "epub": {"path": f"{ATL}/Atlantic_2026.09.02.epub", "size": 4096},
            "pdf": {"path": pdf, "size": 123456},
        })
        for item in records.values():
            self.assertEqual(item["formats"], list(item["assets"]))
            self.assertEqual(item["rights_status"], "unknown")

    def test_duplicate_issue_collapses_deterministically(self):
        current = "01_economist/te_2025.12.27"
        tree = fixture(folder(current), blob(f"{current}/TheEconomist.2025.12.27.epub"))
        result = build_index(tree, None, START)
        self.assertEqual(len(result["issues"]), 4)
        reverse = {**tree, "tree": list(reversed(tree["tree"]))}
        self.assertEqual(build_index(reverse, None, START), result)

    def test_unchanged_and_changed_timestamps(self):
        initial = build_index(fixture(), None, START)
        self.assertEqual(build_index(fixture(), initial, LATER), initial)
        source = fixture(blob(f"{NY}/new_yorker.2026.01.05.pdf"))
        result = build_index({**source, "sha": "b" * 40}, initial, LATER)
        for item in result["issues"]:
            self.assertEqual(item["discovered_at"], START)
            changed = item["magazine_id"] == "new_yorker"
            self.assertEqual(item["updated_at"], LATER if changed else START)

    def test_no_silent_loss_of_history(self):
        initial = build_index(fixture(folder("01_economist/te_2026.01.03")), None, START)
        with self.assertRaises(ValueError):
            build_index(fixture(), initial, LATER)

    def test_unknown_monthly_collision_requires_review(self):
        with self.assertRaises(ValueError):
            build_index(fixture(folder("04_atlantic/2026.09.18")), None, START)

    def test_invalid_history_rejected(self):
        item = {"issue_id": "bad"}
        for value in [{}, {"issues": [item, item]}]:
            with self.assertRaises(ValueError):
                build_index(fixture(), value, START)

    def test_bad_input_rejected(self):
        for bad in [
            None, {}, {**fixture(), "truncated": True}, {**fixture(), "tree": []},
            {**fixture(), "sha": "/unsafe"}, fixture(folder("02_new_yorker/2026.02.29")),
            fixture(folder("01_economist/2024/te_2025.01.01")),
            fixture(folder("04_atlantic/2026.13")), fixture({"type": "tree"}),
            fixture(folder("02_new_yorker/2026.01")), fixture({"path": "aaa", "type": "bad"}),
            {**fixture(), "tree": [folder(NY)]},
        ]:
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                build_index(bad, None, START)

    def test_offline_rebuild_preserves_last_good_index_on_failure(self):
        with TemporaryDirectory() as temp:
            target = Path(temp) / "data" / "index.json"
            source = Path(temp) / "tree.json"
            source.write_text(json.dumps(fixture()), encoding="utf-8-sig")
            rebuild(source, target)
            backup = target.read_bytes()
            source.write_text("{}", encoding="utf-8")
            with self.assertRaises(ValueError):
                rebuild(source, target)
            self.assertEqual(target.read_bytes(), backup)
            source.write_text(json.dumps(fixture()), encoding="utf-8")
            with patch("scripts.update_index.os.replace", side_effect=OSError):
                with self.assertRaises(OSError):
                    rebuild(source, target)
            self.assertEqual(target.read_bytes(), backup)
            self.assertEqual(list(target.parent.iterdir()), [target])

    @patch("scripts.update_index.requests.get")
    def test_online_rebuild_only_calls_github_tree(self, get):
        get.return_value.status_code = 200
        get.return_value.json.return_value = fixture()
        with TemporaryDirectory() as temp:
            target = Path(temp) / "index.json"
            rebuild(None, target)
            self.assertEqual(len(json.loads(target.read_text(encoding="utf-8"))["issues"]), 4)
        self.assertEqual(get.call_count, 1)
        self.assertIn("/git/trees/master", get.call_args.args[0])
        self.assertFalse(get.call_args.kwargs["allow_redirects"])
        get.return_value.status_code = 302
        with self.assertRaises(ValueError):
            fetch_tree()

    @patch("sys.argv", ["update_index", "--tree", "offline.json"])
    @patch("scripts.update_index.rebuild")
    @patch("builtins.print")
    def test_cli_success_and_failure(self, output, update):
        update.return_value = build_index(fixture(folder("01_economist/fonts")), None, START)
        main()
        update.assert_called_once_with(Path("offline.json"))
        self.assertIn("Indexed 4 issues", output.call_args.args[0])
        update.side_effect = ValueError("untrusted output")
        with self.assertRaises(SystemExit) as failure:
            main()
        self.assertNotIn("untrusted", str(failure.exception))
