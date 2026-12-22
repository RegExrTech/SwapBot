#!/usr/bin/env python3
"""Imports the legacy SwapBot JSON database into the Devvit app's Redis schema.

The key layout written here MUST match src/server/db/keys.ts.

Inputs (from the old SwapBot-master checkout):
  database/<sub>-<shard>-swaps.json   transaction database written by server.py
  Discord/paired_usernames.json       reddit <-> discord account pairings (optional)
  config/<sub>.json                   per-subreddit configs (optional)
  Discord/config/<sub>.json           per-subreddit Discord servers (optional)

Output:
  --output FILE             the import file: one Redis command per line, as a JSON array.
                            Devvit's Redis is not reachable from outside the app, so the
                            app loads this file itself: host it on a web server whose domain
                            is listed under permissions.http.domains in devvit.json, then
                            submit its URL with the "SwapBot: legacy data import" menu item
                            on the hub subreddit. The app reads it in pieces (HTTP range
                            requests) and starts processing when it reaches the end.

What is written:
  - every user's transactions, legacy counts and the user <-> subreddit indexes
  - account pairings
  - a config snapshot per config/*.json (never overwriting a live installation's) and the
    subreddit's entry in the trusted set: only trusted subreddits may use the bot and
    count for `*` flair sharing; subreddits that only have database files (retired
    ones) are not trusted, like in the legacy bot
  - each config's `admins` as DM command admins for that subreddit (afterwards they are
    managed from the "SwapBot: DM command admins" menu item on the hub)
  - the Discord server list (server, channel and role IDs from Discord/config/*.json, for
    subreddits whose config enables Discord; managed afterwards from the "SwapBot: Discord
    servers" menu item on the hub). Bot tokens are never written
  - `confirmed` statuses for invocations confirmed in the last 200 days, so later replies
    under them are ignored instead of getting "credit already given"

Other options:
  --print-settings          print each subreddit's legacy config in the format of the
                            Devvit install settings, so mods can copy the values over
  --dry-run                 only print statistics (the same as leaving out --output)
  --backfill                with --output: write a backfill file instead, holding only the
                            transactions that versions of this script before the fix
                            skipped: those without a post ID (old trades the legacy bot
                            counted and listed as "<sub>/ - u/<partner>"). Submit it with
                            the same menu item; see "Backfilling" in DEVELOPING.md

Secrets in config/*.json and Discord/config/*.json (client ids/secrets, passwords,
refresh tokens, bot tokens) are never read into the output file.

Run the import once, before the Devvit app starts recording confirmations: HSET/SET
are idempotent, but re-running later would resurrect anything removed since. Once the
app is live it only accepts backfill files.
"""

import argparse
import collections
import glob
import json
import os
import re
import sys
import time

KEY_PREFIX = "swapbot:v2"  # must match KEY_PREFIX in src/server/db/keys.ts
PLATFORMS = ("reddit", "discord")
CHUNK = 500  # fields per HSET command
# Invocation statuses live this long in the app (INVOCATION_STATE_TTL_SECONDS).
INVOCATION_TTL_SECONDS = 200 * 24 * 60 * 60


def key_transactions(sub, platform, user):
    return f"{KEY_PREFIX}:tx:{sub}:{platform}:{user}"


def key_legacy(sub, platform, user):
    return f"{KEY_PREFIX}:legacy:{sub}:{platform}:{user}"


def key_user_subs(platform, user):
    return f"{KEY_PREFIX}:usersubs:{platform}:{user}"


def key_sub_users(sub, platform):
    return f"{KEY_PREFIX}:subusers:{sub}:{platform}"


def key_transaction_index(sub, platform, post_id, comment_id):
    return f"{KEY_PREFIX}:txidx:{sub}:{platform}:{post_id}:{comment_id}"


def key_alias(platform, user):
    return f"{KEY_PREFIX}:alias:{platform}:{user}"


def key_config(sub):
    return f"{KEY_PREFIX}:config:{sub}"


def key_sub_registry():
    return f"{KEY_PREFIX}:subs"


def key_trusted_subs():
    return f"{KEY_PREFIX}:trusted"


def key_invocation(comment_id):
    return f"{KEY_PREFIX}:inv:t1_{comment_id}"


def key_dm_admins():
    return f"{KEY_PREFIX}:dmadmins"


def key_discord_servers():
    return f"{KEY_PREFIX}:discord:servers"


# --------------------------------------------------------------------- loading

SHARD_PATTERN = re.compile(r"^(?P<sub>[A-Za-z0-9_]+)-(?:\d+-)?swaps\.json$")


def load_database(database_dir):
    """Returns {sub: {platform: {user: record}}}, merging shards like server.py launch()."""
    data = {}
    paths = sorted(glob.glob(os.path.join(database_dir, "*-swaps.json")))
    if not paths:
        sys.exit(f"No *-swaps.json files found in {database_dir}")
    for path in paths:
        match = SHARD_PATTERN.match(os.path.basename(path))
        if not match:
            print(f"Skipping unrecognized file {path}", file=sys.stderr)
            continue
        sub = match.group("sub").lower()
        with open(path) as handle:
            shard = json.load(handle)
        sub_data = data.setdefault(sub, {})
        for platform, users in shard.items():
            sub_data.setdefault(platform, {}).update(users)
    return data


def load_json(path):
    with open(path) as handle:
        return json.load(handle)


# ------------------------------------------------------------------- commands


class CommandSink:
    """Writes Redis commands to the import file, one JSON array per line (or only counts them)."""

    def __init__(self, path):
        self.count = 0
        self.handle = open(path, "w") if path else None

    def __call__(self, *command):
        self.count += 1
        if self.handle is not None:
            self.handle.write(json.dumps([str(part) for part in command]) + "\n")

    def close(self):
        if self.handle is not None:
            self.handle.close()


def write_chunked(sink, command, mapping):
    """Writes `mapping` as `*command, field1, value1, ...` lines of at most CHUNK fields."""
    items = list(mapping.items())
    for start in range(0, len(items), CHUNK):
        args = []
        for field, value in items[start:start + CHUNK]:
            args.extend([field, value])
        sink(*command, *args)


def hset_chunked(sink, key, mapping):
    write_chunked(sink, ("HSET", key), mapping)


def skipped_by_first_import(post_id):
    """Whether the first import (before this script was fixed) left the transaction out.

    It skipped transactions without a post ID, but the legacy bot counted every entry in a
    user's list and listed these as "<sub>/ - u/<partner>". The LEGACY TRADE marker was
    skipped the same way (add_batch_swap turned those into legacy_count, so normally there
    are none in the lists).
    """
    return not post_id or post_id == "LEGACY TRADE"


def import_database(data, sink, stats, now, backfill=False):
    """Writes every user's transactions, legacy count and indexes. With `backfill`, writes
    only the transactions the first import skipped (see skipped_by_first_import)."""
    seeded_invocations = set()
    for sub, platforms in sorted(data.items()):
        sub_users = collections.defaultdict(dict)
        for platform, users in platforms.items():
            if platform not in PLATFORMS:
                print(f"Skipping unknown platform {platform} in r/{sub}", file=sys.stderr)
                continue
            for raw_user, record in users.items():
                user = str(raw_user).lower()
                if not isinstance(record, dict):
                    continue
                fields = {}
                index_entries = []
                seen = collections.Counter()
                for order, tx in enumerate(record.get("transactions", [])):
                    post_id = str(tx.get("post_id") or "")
                    skipped_before = skipped_by_first_import(post_id)
                    if backfill and not skipped_before:
                        continue
                    comment_id = str(tx.get("comment_id") or "")
                    partner = str(tx.get("partner") or "").lower()
                    # The two groups never share a base (one has a post ID, the other
                    # doesn't), so the backfill numbers duplicates exactly like a full import.
                    base = f"{post_id}|{comment_id}|{partner}"
                    seen[base] += 1
                    field = base if seen[base] == 1 else f"{base}|{seen[base]}"
                    timestamp = int(float(tx.get("timestamp") or 0))
                    fields[field] = json.dumps({"t": timestamp, "i": order}, separators=(",", ":"))
                    if post_id == "LEGACY TRADE":
                        stats["legacy_markers"] += 1
                    if skipped_before:
                        # $remove can't find trades without a post ID, so they aren't indexed.
                        continue
                    index_entries.append((post_id, comment_id, partner))
                    # Mark recently confirmed invocations as handled (AutoModerator-thread
                    # trades are stored under the top-level comment; marking it is harmless).
                    remaining = INVOCATION_TTL_SECONDS - (now - timestamp)
                    if platform == "reddit" and comment_id and timestamp > 0 and remaining > 0:
                        if comment_id not in seeded_invocations:
                            seeded_invocations.add(comment_id)
                            sink("SET", key_invocation(comment_id), "confirmed", "EX", remaining, "NX")
                            stats["invocations"] += 1
                if backfill:
                    if fields:
                        # One line per user: core/importer.ts adds the fields while the user
                        # still has a record on the subreddit.
                        write_chunked(sink, ("BACKFILL", sub, platform, user), fields)
                        stats["users"] += 1
                        stats["transactions"] += len(fields)
                        stats["per_sub"][sub] += len(fields)
                        stats["per_sub_users"][sub] += 1
                    continue
                legacy = int(record.get("legacy_count") or 0)
                if fields:
                    hset_chunked(sink, key_transactions(sub, platform, user), fields)
                for post_id, comment_id, partner in index_entries:
                    sink("HSET", key_transaction_index(sub, platform, post_id, comment_id), user, partner)
                if legacy > 0:
                    sink("SET", key_legacy(sub, platform, user), legacy)
                sink("HSET", key_user_subs(platform, user), sub, "1")
                sub_users[platform][user] = "1"
                stats["users"] += 1
                stats["transactions"] += len(fields)
                stats["legacy"] += legacy
                stats["per_sub"][sub] += len(fields) + legacy
        for platform, mapping in sub_users.items():
            hset_chunked(sink, key_sub_users(sub, platform), mapping)
        # Not registered or trusted here: retired subreddits keep their database files
        # but have no config/*.json, and legacy `*` flair sharing never counted them.
        stats["subs"] += 1


def import_pairings(pairings, sink, stats):
    for platform, users in pairings.items():
        if platform not in PLATFORMS:
            continue
        for user, others in users.items():
            mapping = {p: str(name).lower() for p, name in others.items() if p in PLATFORMS and p != platform}
            if mapping:
                hset_chunked(sink, key_alias(platform, str(user).lower()), mapping)
                stats["pairings"] += 1


def lower_list(values):
    return [str(value).strip().lower() for value in values or [] if str(value).strip()]


def legacy_config_to_snapshot(raw):
    """Maps a config/<sub>.json to the app's SubConfig JSON. Secrets are deliberately ignored."""
    name = raw["subreddit_name"]
    bot = (raw.get("bot_username") or "").lower()
    return {
        "subredditName": name.lower(),
        "subredditDisplayName": name,
        "subredditId": "",
        "installed": False,
        "enabled": not raw.get("disabled", False),
        "flairWord": raw.get("flair_word") or "Swaps",
        "modFlairWord": raw.get("mod_flair_word") or "",
        "displayModCount": bool(raw.get("display_mod_count", True)),
        "confirmationText": raw.get("confirmation_text") or "Added",
        "flairThreshold": int(raw.get("flair_threshold") or 0),
        "postAgeThresholdDays": float(raw.get("post_age_threshold") or 0),
        "flairTemplates": raw.get("flair_templates") or {},
        "modFlairTemplate": raw.get("mod_flair_template") or "",
        "titles": raw.get("titles") or {},
        "ageTitles": raw.get("age_titles") or {},
        "titleBlackList": lower_list(raw.get("title_black_list")),
        "blackList": lower_list(raw.get("black_list")),
        "getsFlairFrom": lower_list(raw.get("gets_flair_from")),
        "commentValidator": raw.get("comment_validator") or "",
        "admins": lower_list(raw.get("admins")),
        "boosterCheckCountThreshold": int(raw.get("booster_check_count_threshold") or 0),
        "boosterCheckHoursThreshold": int(raw.get("booster_check_hours_threshold") or 0),
        "boosterCheckMaxScore": int(raw.get("booster_check_max_score") or 0),
        "messageThresholds": raw.get("message_thresholds") or {},
        "discordRoles": raw.get("discord_roles") or {},
        "discordModContactText": (raw.get("discord_mod_contact_text") or "").strip(),
        "botAliases": [bot] if bot else [],
        "confirmationDelaySeconds": 30,
        "updatedAt": 0,
    }


def load_raw_configs(config_dir):
    """Returns {sub: raw config/<sub>.json}."""
    raw_configs = {}
    for path in sorted(glob.glob(os.path.join(config_dir, "*.json"))):
        try:
            raw = load_json(path)
        except (OSError, ValueError) as error:
            print(f"Skipping {path}: {error}", file=sys.stderr)
            continue
        if raw.get("subreddit_name"):
            raw_configs[raw["subreddit_name"].lower()] = raw
    return raw_configs


def load_discord_configs(discord_config_dir, raw_configs):
    """Returns {sub: raw Discord/config/<sub>.json} for subreddits whose config enables Discord."""
    discord_configs = {}
    for path in sorted(glob.glob(os.path.join(discord_config_dir, "*.json"))):
        sub = os.path.splitext(os.path.basename(path))[0].lower()
        if sub in raw_configs and not raw_configs[sub].get("discord_config"):
            continue
        try:
            raw = load_json(path)
        except (OSError, ValueError) as error:
            print(f"Skipping {path}: {error}", file=sys.stderr)
            continue
        if raw.get("server_id"):
            discord_configs[sub] = raw
    return discord_configs


def legacy_discord_to_server(raw):
    """Maps a Discord/config/<sub>.json to the app's Discord server entry (src/server/discord/servers.ts).

    The bot token, the bot's user ID (the app asks Discord for it) and the Reddit pairing
    credentials (the app account sends the pairing messages now) are deliberately left out.
    """
    def discord_id(key):
        return str(raw.get(key) or "")

    return {
        "guildId": discord_id("server_id"),
        "confirmationChannel": discord_id("confirmation_channel"),
        "feedbackChannel": discord_id("feedback_check_channel"),
        "pairingChannel": discord_id("pairing_channel"),
        "logChannel": discord_id("log_channel"),
        "verifiedRoleId": discord_id("role_id"),
        "bstChannels": [str(channel) for channel in raw.get("bst_channels") or []],
    }


def import_configs(configs, sink, stats):
    for config in configs:
        sub = config["subredditName"]
        # The admins list is not part of the app's SubConfig: DM command admins are
        # assigned per subreddit in their own hash (managed from the hub's mod menu).
        snapshot = {key: value for key, value in config.items() if key != "admins"}
        # NX: never overwrite a snapshot published by a live installation.
        sink("SET", key_config(sub), json.dumps(snapshot, separators=(",", ":")), "NX")
        sink("ZADD", key_sub_registry(), "NX", 0, sub)
        # Subreddits with a legacy config file may use the bot (and count for `*` flair sharing).
        sink("HSET", key_trusted_subs(), sub, "1")
        for admin in config["admins"]:
            sink("HSET", key_dm_admins(), f"{admin}|{sub}", "1")
            stats["admins"] += 1
        stats["configs"] += 1


def import_discord_servers(discord_configs, sink, stats):
    for sub, raw in sorted(discord_configs.items()):
        sink("HSET", key_discord_servers(), sub, json.dumps(legacy_discord_to_server(raw), separators=(",", ":")))
        stats["discord_servers"] += 1


def map_lines(mapping):
    def sort_key(item):
        return int(item[0]) if str(item[0]).isdigit() else 0

    return "\n".join(f"{key}: {value}" for key, value in sorted(mapping.items(), key=sort_key))


def print_settings(configs):
    for c in configs:
        message_lines = "\n".join(
            f"{key}: {str(value).replace(chr(10), chr(92) + 'n')}"
            for key, value in sorted(c["messageThresholds"].items(), key=lambda item: int(item[0]))
        )
        print(f"=== r/{c['subredditDisplayName']} ===")
        print(f"enabled: {str(c['enabled']).lower()}")
        for label, value in [
            ("flairWord", c["flairWord"]),
            ("modFlairWord", c["modFlairWord"]),
            ("displayModCount", str(c["displayModCount"]).lower()),
            ("modFlairTemplate", c["modFlairTemplate"]),
            ("confirmationText", c["confirmationText"]),
            ("flairThreshold", c["flairThreshold"]),
            ("postAgeThreshold", c["postAgeThresholdDays"]),
            ("titleBlackList", ", ".join(c["titleBlackList"])),
            ("blackList", ", ".join(c["blackList"])),
            ("getsFlairFrom", ", ".join(c["getsFlairFrom"])),
            ("commentValidator", c["commentValidator"]),
            ("boosterCheckCountThreshold", c["boosterCheckCountThreshold"]),
            ("boosterCheckHoursThreshold", c["boosterCheckHoursThreshold"]),
            ("boosterCheckMaxScore", c["boosterCheckMaxScore"]),
            ("botAliases", ", ".join(c["botAliases"])),
            ("discordModContactText", c["discordModContactText"]),
        ]:
            print(f"{label}: {value}")
        for label, mapping in [
            ("flairTemplates", c["flairTemplates"]),
            ("titles", c["titles"]),
            ("ageTitles", c["ageTitles"]),
            ("discordRoles", c["discordRoles"]),
        ]:
            print(f"{label}:\n{map_lines(mapping)}" if mapping else f"{label}:")
        print(f"messageThresholds:\n{message_lines}" if message_lines else "messageThresholds:")
        print()


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--database-dir", default="database", help="directory with <sub>-<n>-swaps.json files")
    parser.add_argument("--paired-usernames", default="Discord/paired_usernames.json")
    parser.add_argument("--config-dir", default="config", help="legacy per-subreddit configs (optional)")
    parser.add_argument("--discord-config-dir", default="Discord/config", help="legacy Discord server configs (optional)")
    parser.add_argument("--output", help="write the import file here, e.g. swapbot-import.jsonl")
    parser.add_argument("--now", type=int, default=None, help="unix time used for expirations (default: now)")
    parser.add_argument("--print-settings", action="store_true")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--backfill", action="store_true", help="write only the transactions the first import skipped")
    args = parser.parse_args()
    if args.dry_run:
        args.output = None
    now = args.now if args.now is not None else int(time.time())

    raw_configs = load_raw_configs(args.config_dir) if os.path.isdir(args.config_dir) else {}
    configs = [legacy_config_to_snapshot(raw) for raw in raw_configs.values()]
    discord_configs = (
        load_discord_configs(args.discord_config_dir, raw_configs) if os.path.isdir(args.discord_config_dir) else {}
    )
    if args.print_settings:
        print_settings(configs)
        if not (args.output or args.dry_run):
            return

    stats = collections.Counter()
    stats["per_sub"] = collections.Counter()
    stats["per_sub_users"] = collections.Counter()
    sink = CommandSink(args.output)
    try:
        if args.backfill:
            import_database(load_database(args.database_dir), sink, stats, now, backfill=True)
        else:
            import_database(load_database(args.database_dir), sink, stats, now)
            if os.path.exists(args.paired_usernames):
                import_pairings(load_json(args.paired_usernames), sink, stats)
            import_configs(configs, sink, stats)
            import_discord_servers(discord_configs, sink, stats)
    finally:
        sink.close()

    dry_run = "" if args.output else " (dry run)"
    if args.backfill:
        print(
            f"backfill: users={stats['users']} transactions={stats['transactions']} "
            f"legacy_trade_markers={stats['legacy_markers']} commands={sink.count}{dry_run}",
            file=sys.stderr,
        )
    else:
        print(
            f"subreddits={stats['subs']} users={stats['users']} transactions={stats['transactions']} "
            f"legacy={stats['legacy']} pairings={stats['pairings']} configs={stats['configs']} "
            f"admins={stats['admins']} discord_servers={stats['discord_servers']} "
            f"invocations={stats['invocations']} commands={sink.count}{dry_run}",
            file=sys.stderr,
        )
    if args.output:
        print(f"wrote {sink.count} commands ({os.path.getsize(args.output)} bytes) to {args.output}", file=sys.stderr)
    for sub, total in sorted(stats["per_sub"].items()):
        users = f" for {stats['per_sub_users'][sub]} users" if args.backfill else ""
        print(f"  r/{sub}: {total} confirmations{users}", file=sys.stderr)


if __name__ == "__main__":
    main()
