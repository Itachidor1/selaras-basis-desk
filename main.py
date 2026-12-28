#!/usr/bin/env python3
"""Sandbox entrypoint for the Selaras Basis Desk entry.

The actual trading loop does not run in this sandbox. It lives in
node/bot.mjs and runs continuously on the entrant's own infrastructure,
where it can reach the predicted.gg paper-trading API, poll spot and
perpetual prices, and place its delta-neutral basis-carry orders.

The grading sandbox, by contrast, is offline: it has no network access
and no live market feed, so nothing here can trade, and nothing here
tries to. The one artefact the sandbox scores is PREDICTED.json, the
binding file that ties this repository to the registered predicted.gg
agent. This script's whole job is therefore to carry that file from the
bot directory into the output directory, after checking that it is
present and that it really contains a JSON object, so a truncated or
corrupt binding fails loudly instead of being scored as if it were fine.
"""

import json
import os
import sys
from pathlib import Path


def fail(message):
    """Print a clear error to stderr and return the failure exit code."""
    print(f"error: {message}", file=sys.stderr)
    return 1


def load_binding(source_path):
    """Read source_path and return its raw bytes if they hold a JSON object.

    Raises ValueError with a human-readable reason when the file is
    missing, unreadable, not valid JSON, or valid JSON that is not an
    object (a list, a string, a bare number, and so on).
    """
    try:
        raw = source_path.read_bytes()
    except FileNotFoundError:
        raise ValueError(f"binding file not found: {source_path}") from None
    except OSError as exc:
        raise ValueError(f"cannot read binding file {source_path}: {exc}") from None

    try:
        parsed = json.loads(raw)
    except (json.JSONDecodeError, UnicodeDecodeError) as exc:
        raise ValueError(f"binding file {source_path} is not valid JSON: {exc}") from None

    if not isinstance(parsed, dict):
        kind = type(parsed).__name__
        raise ValueError(
            f"binding file {source_path} must contain a JSON object, got {kind}"
        )
    if not parsed:
        raise ValueError(f"binding file {source_path} contains an empty JSON object")

    return raw


def env_dir(name, fallback):
    """Return the directory named by env var `name`, or `fallback`.

    An unset variable and a variable set to an empty or whitespace-only
    string both mean "not configured", so both fall back rather than
    silently resolving to the current working directory.
    """
    value = os.environ.get(name, "").strip()
    return Path(value) if value else Path(fallback)


def main():
    bot_dir = env_dir("MAKEFUN_BOT_DIR", "/bot")
    output_dir = env_dir("MAKEFUN_OUTPUT_DIR", "/output")
    source_path = bot_dir / "PREDICTED.json"
    destination_path = output_dir / "PREDICTED.json"

    try:
        payload = load_binding(source_path)
    except ValueError as exc:
        return fail(str(exc))

    try:
        output_dir.mkdir(parents=True, exist_ok=True)
        destination_path.write_bytes(payload)
        # Read the copy back: a short or torn write must not be reported
        # as success, because the scored file would then differ from the
        # binding the live bot registered with.
        written = destination_path.read_bytes()
    except OSError as exc:
        return fail(f"cannot write {destination_path}: {exc}")

    if written != payload:
        return fail(
            f"copy verification failed for {destination_path}: "
            f"wrote {len(payload)} bytes, read back {len(written)} bytes"
        )

    print(f"copied PREDICTED.json to {destination_path} ({len(payload)} bytes)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
