#!/usr/bin/env python3
"""Count turns across every segment of a version 1 dodoer conversation."""
import argparse
import json
import sys


def count_turns(stream):
    header = json.loads(stream.readline())
    if header.get("version") != 1 or "conversation" not in header:
        raise ValueError("expected a version 1 conversation header")
    count = 0
    for line_no, line in enumerate(stream, start=2):
        row = json.loads(line)
        if isinstance(row.get("segment"), dict):
            continue
        if "role" not in row or not isinstance(row.get("blocks"), list):
            raise ValueError(f"line {line_no}: expected a turn or segment boundary")
        count += 1
    return count


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("conversation", metavar="conversation.jsonl")
    args = parser.parse_args()
    try:
        with open(args.conversation, encoding="utf-8") as stream:
            print(count_turns(stream))
    except (OSError, ValueError, AttributeError) as error:
        sys.exit(str(error))
