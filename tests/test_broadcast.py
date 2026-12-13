"""All Telegram calls are stubbed, including the preflight."""
import io
import json
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import MagicMock, patch
from urllib.error import HTTPError

from scripts import broadcast_weekly as b


NAMES = {"economist": "The Economist", "new_yorker": "The New Yorker",
         "atlantic": "The Atlantic", "wired": "WIRED"}


def issue(key="economist", day="2026-01-01"):
    return {"issue_id": f"{key}_{day}", "magazine_id": key,
            "publication_date": day, "rights_status": "unknown",
            "cover_url": "https://example.org/not-approved"}


class BroadcastTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.path = self.root / "broadcast.json"
        self.items = [issue(key) for key in NAMES]
        self.magazines = [{"id": k, "name": v} for k, v in NAMES.items()]
        self.env = {"BOT_USERNAME": "PeriodicalLibraryTest_bot",
                    "BOT_TOKEN": "0:stub", "CHANNEL_ID": "-100123456789",
                    "BROADCAST_ENV": "test"}
        self.calls = []
        self.api = self.enterContext(patch.object(b, "telegram", self.telegram))

    def telegram(self, method, body):
        self.calls.append((method, body))
        return {"getMe": {"username": self.env["BOT_USERNAME"]},
                "getChat": {"type": "channel", "id": int(self.env["CHANNEL_ID"])},
                "sendMessage": {"message_id": 71}}.get(method, True)

    def execute(self, *args):
        stream = io.StringIO()
        with patch.dict(os.environ, self.env, clear=True), redirect_stdout(stream):
            b.run(b.parser().parse_args(["--state", str(self.path), *args]),
                  self.magazines, self.items)
        return stream.getvalue()

    def state(self):
        return json.loads(self.path.read_text(encoding="utf-8"))

    def test_initialization_and_no_news(self):
        self.assertIn("WIRED", self.execute())
        self.assertFalse(self.path.exists())
        with self.assertRaises(b.BroadcastError):
            self.execute("--send")
        self.execute("--baseline")
        with self.assertRaises(b.BroadcastError):
            self.execute("--baseline")
        self.execute("--send")
        self.assertFalse(self.calls)
        self.assertNotIn("-100123456789", str(self.state()))

    def test_weekly_buttons_checkpoint_and_preview(self):
        self.execute("--baseline")
        self.items += [issue("new_yorker", "2026-02-03"), issue("wired", "2026-02")]
        self.assertIn("2026.02", self.execute())
        self.assertFalse(self.calls)
        self.execute("--send")
        self.execute("--send")
        self.assertEqual([method for method, _ in self.calls],
                         ["getMe", "getChat", "sendMessage"])
        body = self.calls[-1][1]
        self.assertIn("The New Yorker", str(body))
        self.assertIn("start=ch_new_yorker_2026-02-03", str(body))
        self.assertIn("start=ch_home", str(body))
        self.assertNotIn("not-approved", str(body))
        self.assertNotIn("2026.01", body["text"])
        self.assertTrue(self.state()["last_broadcast_at"])
        self.assertIsNone(self.state()["pending"])

    def test_grouping_pagination(self):
        self.execute("--baseline")
        self.items += [issue(day=f"2026-02-{n:02}") for n in range(1, 24)]
        self.execute("--send")
        posts = [body for method, body in self.calls if method == "sendMessage"]
        self.assertGreater(len(posts), 1)
        self.assertIn("ch_m_economist", str(posts))
        self.assertEqual(len(self.state()["seen"]), len(self.items))

    def test_only_approved_cover_ids_allowed(self):
        self.execute("--baseline")
        self.items.append(issue(day="2026-03"))
        self.env["BROADCAST_COVERS_JSON"] = '{"economist_2026-03":"https://untrusted.invalid"}'
        with self.assertRaises(b.BroadcastError):
            self.execute("--send")
        self.assertIsNone(self.state()["pending"])
        self.env["BROADCAST_COVERS_JSON"] = '{"economist_2026-03":"approved_photo_id"}'
        with patch.object(b, "telegram", side_effect=[
            {"username": self.env["BOT_USERNAME"]},
            {"type": "channel", "id": int(self.env["CHANNEL_ID"])},
            {"message_id": 123}
        ]) as api:
            self.execute("--send")
        method, body = api.call_args.args
        self.assertEqual((method, body["photo"]), ("sendPhoto", "approved_photo_id"))
        self.assertIn("2026.03", body["caption"])

    def test_partial_page_failure_records_only_successes(self):
        self.execute("--baseline")
        self.items += [issue(day=f"2026-02-{n:02}") for n in range(1, 23)]
        with patch.object(b, "post", side_effect=[123, b.BroadcastError("timeout")]):
            with self.assertRaises(b.BroadcastError):
                self.execute("--send")
        self.assertEqual(len(self.state()["seen"]), 4 + b.PAGE)
        self.assertEqual(len(self.state()["pending"]["issues"]), 2)

    def test_cli_preview(self):
        with patch.object(b, "ROOT", self.root), patch.object(sys, "argv", ["digest"]):
            (self.root / "data").mkdir()
            (self.root / "config").mkdir()
            (self.root / "config/magazines.json").write_text(json.dumps(self.magazines))
            (self.root / "data/index.json").write_text(json.dumps({"issues": self.items}))
            with redirect_stdout(io.StringIO()) as preview:
                b.main()
            self.assertIn("Dry run", preview.getvalue())
            self.assertFalse(self.calls)

    def test_unknown_delivery_stops_until_reconciled(self):
        self.execute("--baseline")
        self.items.append(issue(day="2026-03"))
        with patch.object(b, "post", side_effect=b.BroadcastError("timeout")):
            with self.assertRaises(b.BroadcastError):
                self.execute("--send")
        self.assertTrue(self.state()["pending"])
        self.assertEqual(len(self.state()["seen"]), 4)
        with self.assertRaises(b.BroadcastError):
            self.execute("--send")
        self.execute("--confirm-sent", "90")
        self.execute("--send")
        self.assertFalse(any(m == "sendMessage" for m, _ in self.calls))
        self.assertEqual(len(self.state()["seen"]), 5)

    def test_pin_resume_and_explicit_unpin(self):
        self.execute("--baseline")
        with patch.object(b, "post", side_effect=b.BroadcastError("timeout")):
            with self.assertRaises(b.BroadcastError):
                self.execute("--pin")
        self.execute("--confirm-unsent")
        self.execute("--pin")
        self.assertNotIn("unpinChatMessage", str(self.calls))
        self.execute("--pin", "--unpin-old", "40")
        self.execute("--pin", "--unpin-old", "40")
        self.assertEqual([m for m, _ in self.calls].count("sendMessage"), 1)
        self.assertEqual([m for m, _ in self.calls].count("pinChatMessage"), 1)
        self.assertEqual([m for m, _ in self.calls].count("unpinChatMessage"), 1)
        self.assertNotIn("deleteMessage", str(self.calls))
        self.assertIn("ch_feedback", str(self.calls))
        self.assertIn("ch_help", str(self.calls))
        with self.assertRaises(b.BroadcastError):
            self.execute("--pin", "--unpin-old", "71")

    def test_guard_state_target_and_preflight(self):
        self.execute("--baseline")
        for var, bad_value in (("BOT_USERNAME", "Economist_push_bot"),
                               ("BROADCAST_ENV", "production"), ("CHANNEL_ID", "-1008888888"),
                               ("CHANNEL_ID", "@unverified"), ("BOT_TOKEN", "")):
            with self.subTest(var=var), patch.dict(self.env, {var: bad_value}):
                with self.assertRaises(b.BroadcastError):
                    self.execute("--pin")
        with patch.object(b, "telegram", return_value={"username": "Wrong_bot"}):
            with self.assertRaises(b.BroadcastError):
                self.execute("--pin")
        public = {"id": int(self.env["CHANNEL_ID"]), "type": "channel", "username": "public"}
        with patch.object(b, "telegram", side_effect=[{"username": self.env["BOT_USERNAME"]}, public]):
            with self.assertRaises(b.BroadcastError):
                self.execute("--pin")
        self.assertFalse(self.calls)

    def test_partial_or_invalid_data_never_sends(self):
        self.execute("--baseline")
        for items in ([], self.items[1:], self.items + [self.items[0]],
                      self.items + [issue(day="2026-02-31")],
                      self.items + [{**issue(), "issue_id": "fake"}]):
            with patch.object(self, "items", items), self.assertRaises(b.BroadcastError):
                self.execute("--send")
        self.assertFalse(self.calls)

    def test_lock_and_invalid_state(self):
        with b.lock(self.path):
            with self.assertRaises(b.BroadcastError):
                self.execute("--baseline")
        self.path.write_text("{}", encoding="utf-8")
        with self.assertRaises(b.BroadcastError):
            self.execute("--send")

    def test_telegram_transport_and_rate_limit(self):
        reply = MagicMock()
        reply.__enter__.return_value.read.return_value = b'{"ok":true,"result":true}'
        error = HTTPError("redacted", 429, "slow", {},
                          io.BytesIO(b'{"parameters":{"retry_after":1}}'))
        with patch.dict(os.environ, self.env), patch.object(b, "sleep") as pause:
            with patch.object(b.OPENER, "open", side_effect=[error, reply]):
                self.assertTrue(self.real_telegram("getMe", {}))
            pause.assert_called_once_with(1)
            with patch.object(b.OPENER, "open", side_effect=TimeoutError("sensitive string")):
                with self.assertRaises(b.BroadcastError) as captured:
                    self.real_telegram("getMe", {})
            self.assertNotIn("sensitive", str(captured.exception))

    real_telegram = staticmethod(b.telegram)
