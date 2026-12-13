"""Weekly public digest. No Telegram requests without an explicit operation."""

import argparse
import hashlib
import json
import os
import re
import sys
from contextlib import contextmanager
from datetime import date, datetime, timedelta, timezone
from http.client import HTTPException
from pathlib import Path
from tempfile import NamedTemporaryFile
from time import sleep
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, Request, build_opener

ROOT = Path(__file__).resolve().parents[1]
BEIJING = timezone(timedelta(hours=8))
PAGE = 20
TEST_BOT = "PeriodicalLibraryTest_bot"


class BroadcastError(Exception):
    """Safe operational error suitable for Actions logs."""


def require(ok, reason):
    if not ok:
        raise BroadcastError(reason)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


OPENER = build_opener(NoRedirect)


def telegram(method, body):
    token = os.environ["BOT_TOKEN"]
    require(re.fullmatch(r"[0-9]+:[A-Za-z0-9_-]+", token), "Invalid token format")
    request = Request(f"https://api.telegram.org/bot{token}/{method}",
                      data=json.dumps(body).encode(),
                      headers={"Content-Type": "application/json"})
    for attempt in range(2):
        try:
            with OPENER.open(request, timeout=25) as response:
                result = json.loads(response.read())
            require(result.get("ok") is True, "Telegram did not confirm the operation")
            return result["result"]
        except HTTPError as error:
            if error.code == 429 and attempt == 0:
                delay = retry_delay(error)
                if delay:
                    sleep(delay)
                    continue
            raise BroadcastError(f"Telegram HTTP {error.code} during {method}") from None
        except (OSError, HTTPException, ValueError, KeyError, AttributeError):
            raise BroadcastError(f"Unconfirmed Telegram response during {method}") from None


def retry_delay(error):
    try:
        delay = json.loads(error.read())["parameters"]["retry_after"]
        return delay if type(delay) is int and 0 < delay <= 30 else None
    except (OSError, HTTPException, ValueError, KeyError, TypeError):
        return None


def target():
    env = os.getenv("BROADCAST_ENV")
    bot = os.getenv("BOT_USERNAME", "").removeprefix("@")
    channel = os.getenv("CHANNEL_ID", "")
    require(re.fullmatch(r"-100[0-9]{5,15}", channel), "Expected numeric channel ID")
    if env == "test":
        require(bot.lower() == TEST_BOT.lower(), "Test bot mismatch")
    else:
        require(env == "production" and bot.lower() == "economist_push_bot" and
                os.getenv("BROADCAST_PRODUCTION_APPROVED") == "yes",
                "No approved broadcast environment")
    binding = hashlib.sha256(f"{env}/{bot.lower()}/{channel}".encode()).hexdigest()
    return bot, channel, binding


def preflight(bot, channel):
    require(os.getenv("BOT_TOKEN"), "Missing BOT_TOKEN")
    identity = telegram("getMe", {})
    require(identity.get("username", "").lower() == bot.lower(), "Bot token mismatch")
    chat = telegram("getChat", {"chat_id": channel})
    require(chat.get("type") == "channel" and str(chat.get("id")) == channel,
            "Channel verification failed")
    if os.getenv("BROADCAST_ENV") == "test":
        require(not chat.get("username") and not chat.get("active_usernames"),
                "Test channel must be private")


def validate(names, issues):
    require(len(names) == 4 and all(isinstance(n, str) and 1 <= len(n) <= 32
                                    for n in names.values()), "Invalid magazine config")
    require(isinstance(issues, list) and issues, "Index unavailable")
    seen = set()
    for item in issues:
        key, day = item["magazine_id"], item["publication_date"]
        require(key in names and re.fullmatch(r"[a-z_]{1,24}", key), "Unknown magazine")
        require(re.fullmatch(r"[0-9]{4}-[0-9]{2}(-[0-9]{2})?", day), "Invalid date")
        try:
            date.fromisoformat(day + "-01" if len(day) == 7 else day)
        except ValueError:
            raise BroadcastError("Invalid calendar date") from None
        identifier = f"{key}_{day}"
        require(item["issue_id"] == identifier and identifier not in seen,
                "Invalid or duplicate issue")
        seen.add(identifier)
    require({item["magazine_id"] for item in issues} == set(names), "Partial index")
    return sorted(seen)


def link(bot, label, payload):
    return {"text": label, "url": f"https://t.me/{bot}?start=ch_{payload}"}


def navigation(bot):
    return {
        "text": ("外刊图书馆\nPeriodical Library\n\n收录四种英文期刊。\n"
                 "按期刊和月份检索，查看最新一期或获取往期阅读入口。"),
        "reply_markup": {"inline_keyboard": [
            [link(bot, "进入外刊图书馆", "home")],
            [link(bot, "意见反馈", "feedback"), link(bot, "使用帮助", "help")]]}}


def digest(bot, names, page, page_no, total):
    today = datetime.now(BEIJING).date()
    monday = today - timedelta(days=today.weekday())
    suffix = f"  {page_no}/{total}" if total > 1 else ""
    lines = ["外刊图书馆", f"WEEKLY UPDATE{suffix}",
             f"{monday:%Y.%m.%d} — {monday + timedelta(days=6):%Y.%m.%d}", "", "本周新增期刊"]
    buttons = []
    for key, name in names.items():
        group = [row for row in page if row["magazine_id"] == key]
        if group:
            lines.extend(["", name.upper(), " · ".join(
                row["publication_date"].replace("-", ".") for row in group)])
            payload = group[0]["issue_id"] if len(group) == 1 else "m_" + key
            buttons.append([link(bot, name, payload)])
    buttons.append([link(bot, "进入外刊图书馆", "home")])
    body = {"text": "\n".join([*lines, "", "阅读世界，不止一面。"]),
            "reply_markup": {"inline_keyboard": buttons}}
    covers = json.loads(os.getenv("BROADCAST_COVERS_JSON") or "{}")
    require(isinstance(covers, dict), "Invalid cover mapping")
    photo = next((covers[row["issue_id"]] for row in page if row["issue_id"] in covers), None)
    if photo:
        require(re.fullmatch(r"[A-Za-z0-9_-]{1,512}", photo), "Invalid cover file ID")
        return {"caption": body["text"], "photo": photo, "reply_markup": body["reply_markup"]}
    return body


@contextmanager
def lock(path):
    sentinel = path.with_suffix(".lock")
    try:
        sentinel.touch(exist_ok=False)
    except FileExistsError:
        raise BroadcastError("Another broadcast is running or the lock is stale") from None
    try:
        yield
    finally:
        sentinel.unlink()


def save(path, state):
    data = json.dumps(state, sort_keys=True, ensure_ascii=False, indent=2)
    with NamedTemporaryFile(mode="w", dir=path.parent, delete=False, encoding="utf-8") as out:
        out.write(data + "\n")
        out.flush()
        os.fsync(out.fileno())
    os.replace(out.name, path)
    return state


def initial(binding, all_ids):
    return {"version": 1, "binding": binding, "seen": all_ids, "pending": None,
            "navigation_id": None, "pinned": False, "unpinned": [],
            "last_broadcast_at": None}


def read_state(path, binding):
    require(path.exists(), "Initialize with --baseline first")
    state = json.loads(path.read_text(encoding="utf-8"))
    require(isinstance(state, dict) and state.get("version") == 1 and
            state.get("binding") == binding and initial(binding, []).keys() <= state.keys(),
            "Invalid state or broadcast destination mismatch")
    require(isinstance(state["seen"], list) and state["seen"] and
            all(isinstance(key, str) for key in state["seen"]), "Invalid checkpoint")
    return state


def confirmed(path, state, message_id):
    require(type(message_id) is int and message_id > 0, "Missing Telegram message ID")
    pending = state["pending"]
    if pending["operation"] == "navigation":
        return save(path, {**state, "pending": None, "navigation_id": message_id})
    return save(path, {**state, "pending": None,
                       "seen": sorted(set(state["seen"]).union(pending["issues"])),
                       "last_broadcast_at": pending["started_at"]})


def post(channel, body):
    method = "sendPhoto" if "photo" in body else "sendMessage"
    result = telegram(method, {"chat_id": channel, **body})
    return result.get("message_id")


def send_page(path, state, channel, body, ids):
    pending = {"operation": "digest" if ids else "navigation", "issues": ids,
               "started_at": datetime.now(BEIJING).isoformat(timespec="seconds")}
    staged = save(path, {**state, "pending": pending})
    return confirmed(path, staged, post(channel, body))


def pin_navigation(path, state, bot, channel, old_id):
    if state["navigation_id"] is None:
        state = send_page(path, state, channel, navigation(bot), [])
    new_id = state["navigation_id"]
    if not state["pinned"]:
        require(telegram("pinChatMessage", {"chat_id": channel, "message_id": new_id,
                                           "disable_notification": True}) is True, "Pin failed")
        state = save(path, {**state, "pinned": True})
    if old_id is not None and old_id not in state["unpinned"]:
        require(old_id > 0 and old_id != new_id, "Refusing to unpin the navigation")
        require(telegram("unpinChatMessage", {"chat_id": channel, "message_id": old_id})
                is True, "Unpin failed")
        save(path, {**state, "unpinned": [*state["unpinned"], old_id]})


def reconcile(args, state):
    if args.confirm_sent is not None or args.confirm_unsent:
        require(state["pending"], "No pending send to reconcile")
        if args.confirm_unsent:
            return save(args.state, {**state, "pending": None})
        return confirmed(args.state, state, args.confirm_sent)
    require(state["pending"] is None, "Pending send. Check channel before reconciling.")


def weekly(args, state, bot, channel, names, items):
    seen = set(state["seen"])
    new = [row for row in items if row["issue_id"] not in seen]
    if not new:
        print("No new issues.")
        return
    if args.send:
        preflight(bot, channel)
    ordered = sorted(new, key=lambda row: row["publication_date"], reverse=True)
    pages = [ordered[i:i + PAGE] for i in range(0, len(ordered), PAGE)]
    for number, page in enumerate(pages, 1):
        body = digest(bot, names, page, number, len(pages))
        if args.send:
            state = send_page(args.state, state, channel, body, [row["issue_id"] for row in page])
        else:
            print(body.get("text") or body["caption"])


def run(args, magazines, items):
    names = {entry["id"]: entry["name"] for entry in magazines}
    all_ids = validate(names, items)
    require(args.unpin_old is None or (args.pin and args.unpin_old > 0),
            "--unpin-old requires --pin and a positive message ID")
    preview = not (args.send or args.pin or args.baseline or args.confirm_unsent
                   or args.confirm_sent is not None)
    if preview:
        print("Dry run only. No Telegram requests will be made.")
    if preview and not args.state.exists():
        print("No baseline. Layout example using the newest entry per magazine.")
        sample = [max((item for item in items if item["magazine_id"] == key),
                      key=lambda item: item["publication_date"]) for key in names]
        return weekly(args, initial("", []), TEST_BOT, None, names, sample)
    bot, channel, binding = target()
    with lock(args.state):
        if args.baseline:
            require(not args.state.exists(), "Refusing to overwrite an existing baseline")
            save(args.state, initial(binding, all_ids))
            return
        state = read_state(args.state, binding)
        if reconcile(args, state):
            return
        require(set(state["seen"]).issubset(all_ids), "Index lost previously seen issues")
        if args.pin:
            preflight(bot, channel)
            return pin_navigation(args.state, state, bot, channel, args.unpin_old)
        return weekly(args, state, bot, channel, names, items)


def parser():
    cli = argparse.ArgumentParser(description=__doc__)
    actions = cli.add_mutually_exclusive_group()
    for action in ("baseline", "send", "pin", "confirm-unsent"):
        actions.add_argument("--" + action, action="store_true")
    actions.add_argument("--confirm-sent", type=int, metavar="MESSAGE_ID")
    cli.add_argument("--unpin-old", type=int, metavar="MESSAGE_ID")
    cli.add_argument("--state", type=Path, default=ROOT / "data" / "broadcast.json")
    return cli


def main():
    try:
        args = parser().parse_args()
        magazines = json.loads((ROOT / "config/magazines.json").read_text(encoding="utf-8"))
        index = json.loads((ROOT / "data/index.json").read_text(encoding="utf-8"))
        run(args, magazines, index["issues"])
    except BroadcastError as error:
        sys.exit(str(error))
    except (OSError, TypeError, ValueError, KeyError, AttributeError):
        sys.exit("Invalid broadcast data, API response, configuration or state file")


if __name__ == "__main__":
    if sys.platform == "win32" and not sys.stdout.isatty():
        sys.stdout.reconfigure(encoding="utf-8")
    main()
