#!/usr/bin/env python3
"""Small, comment-preserving edits to moonraker.conf and moonraker.asvc.

klipper-tunnel only ever touches two things in Moonraker's config:

  * one origin line under [authorization] cors_domains
  * one service name in moonraker.asvc (so Mainsail/Fluidd can stop the tunnel)

Every change is recorded in a JSON state file so `uninstall` can put the
files back exactly as they were. printer.cfg is never read or written.
"""
import argparse
import json
import os
import re
import shutil
import sys
import tempfile
import time

SECTION_RE = re.compile(r"^\s*\[([^\]]+)\]\s*$")
OPTION_RE = re.compile(r"^([A-Za-z0-9_]+)\s*[:=]\s*(.*)$")
LOCAL_TRUST = ("127.", "localhost", "::1")


# ---------------------------------------------------------------- file io
def read_lines(path):
    with open(path, encoding="utf-8") as f:
        text = f.read()
    return text.split("\n")


def write_lines(path, lines, backup=True):
    if backup and os.path.exists(path):
        stamp = time.strftime("%Y%m%d-%H%M%S")
        shutil.copy2(path, f"{path}.klipper-tunnel.{stamp}.bak")
    directory = os.path.dirname(os.path.abspath(path))
    fd, tmp = tempfile.mkstemp(dir=directory, prefix=".kt-")
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write("\n".join(lines))
    if os.path.exists(path):
        shutil.copymode(path, tmp)
    os.replace(tmp, path)


def load_state(path):
    if path and os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    return {}


def save_state(path, state):
    if not path:
        return
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(state, f, indent=2)


# ------------------------------------------------------------ ini parsing
def find_section(lines, name):
    """Return (header_index, end_index_exclusive) or None."""
    start = None
    for i, line in enumerate(lines):
        m = SECTION_RE.match(line)
        if not m:
            continue
        if start is not None:
            return start, i
        if m.group(1).strip().lower() == name:
            start = i
    return (start, len(lines)) if start is not None else None


def find_option(lines, start, end, name):
    """Return (option_index, last_line_index) for an option and its
    indented continuation lines, or None."""
    for i in range(start + 1, end):
        m = OPTION_RE.match(lines[i])
        if m and m.group(1).lower() == name:
            last = i
            j = i + 1
            while j < end and lines[j][:1] in (" ", "\t") and lines[j].strip():
                last = j
                j += 1
            return i, last
    return None


def is_value(text):
    text = text.strip()
    return bool(text) and not text.startswith(("#", ";"))


def option_values(lines, idx, last):
    values = []
    inline = OPTION_RE.match(lines[idx]).group(2)
    if is_value(inline):
        values.append(inline.strip())
    values += [lines[k].strip() for k in range(idx + 1, last + 1) if is_value(lines[k])]
    return values


# ---------------------------------------------------------------- commands
def add_cors(conf, origin, state_path):
    lines = read_lines(conf)
    state = load_state(state_path)
    record = {"origin": origin, "created_section": False, "created_option": False, "added": False}
    sec = find_section(lines, "authorization")
    if sec is None:
        while lines and lines[-1] == "":
            lines.pop()
        lines += ["", "[authorization]", "cors_domains:", f"    {origin}", ""]
        record.update(created_section=True, created_option=True, added=True)
    else:
        start, end = sec
        opt = find_option(lines, start, end, "cors_domains")
        if opt is None:
            lines[start + 1:start + 1] = ["cors_domains:", f"    {origin}"]
            record.update(created_option=True, added=True)
        else:
            idx, last = opt
            if origin in option_values(lines, idx, last):
                print(f"cors_domains already contains {origin}; no change")
                state["cors"] = state.get("cors") or {**record, "added": False}
                save_state(state_path, state)
                return 0
            indent = "    "
            for k in range(idx + 1, last + 1):
                if is_value(lines[k]):
                    indent = lines[k][: len(lines[k]) - len(lines[k].lstrip())]
                    break
            lines.insert(last + 1, f"{indent}{origin}")
            record["added"] = True
    write_lines(conf, lines)
    state["cors"] = record
    save_state(state_path, state)
    print(f"Added {origin} to [authorization] cors_domains")
    return 0


def remove_cors(conf, state_path):
    state = load_state(state_path)
    record = state.get("cors")
    if not record or not record.get("added"):
        print("No cors_domains change to undo")
        return 0
    origin = record["origin"]
    lines = read_lines(conf)
    sec = find_section(lines, "authorization")
    if sec is None:
        print("[authorization] section is gone; nothing to undo")
        return 0
    start, end = sec
    opt = find_option(lines, start, end, "cors_domains")
    if opt is None:
        return 0
    idx, last = opt
    for k in range(idx + 1, last + 1):
        if lines[k].strip() == origin:
            del lines[k]
            last -= 1
            break
    else:
        m = OPTION_RE.match(lines[idx])
        if m.group(2).strip() == origin:
            lines[idx] = f"{m.group(1)}:"
    if record.get("created_option") and not option_values(lines, idx, last):
        del lines[idx:last + 1]
    if record.get("created_section"):
        sec = find_section(lines, "authorization")
        if sec and not any(is_value(l) for l in lines[sec[0] + 1:sec[1]]):
            s, e = sec
            if s > 0 and lines[s - 1] == "":
                s -= 1
            del lines[s:e]
            if lines and lines[-1] != "":
                lines.append("")
    write_lines(conf, lines)
    state.pop("cors", None)
    save_state(state_path, state)
    print(f"Removed {origin} from cors_domains")
    return 0


def check_trust(conf):
    """Report whether Moonraker trusts localhost. Tunnel traffic arrives
    from localhost, so if it does, Cloudflare Access is the only gate."""
    lines = read_lines(conf)
    sec = find_section(lines, "authorization")
    trusted, force = [], False
    if sec:
        opt = find_option(lines, *sec, "trusted_clients")
        if opt:
            trusted = option_values(lines, *opt)
        opt = find_option(lines, *sec, "force_logins")
        if opt:
            vals = option_values(lines, *opt)
            force = bool(vals) and vals[0].lower() == "true"
    local = [t for t in trusted if t.startswith(LOCAL_TRUST)]
    print(json.dumps({"localhost_trusted": bool(local), "entries": local, "force_logins": force}))
    return 0


def add_asvc(path, service, state_path):
    state = load_state(state_path)
    lines = read_lines(path) if os.path.exists(path) else []
    if service in (l.strip() for l in lines):
        print(f"{service} already in {os.path.basename(path)}")
        return 0
    while lines and lines[-1] == "":
        lines.pop()
    lines += [service, ""]
    write_lines(path, lines, backup=os.path.exists(path))
    state["asvc"] = {"service": service, "added": True}
    save_state(state_path, state)
    print(f"Added {service} to {os.path.basename(path)}")
    return 0


def remove_asvc(path, state_path):
    state = load_state(state_path)
    record = state.get("asvc")
    if not record or not os.path.exists(path):
        return 0
    lines = [l for l in read_lines(path) if l.strip() != record["service"]]
    write_lines(path, lines)
    state.pop("asvc", None)
    save_state(state_path, state)
    print(f"Removed {record['service']} from {os.path.basename(path)}")
    return 0


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = p.add_subparsers(dest="cmd", required=True)
    a = sub.add_parser("add-cors"); a.add_argument("conf"); a.add_argument("origin"); a.add_argument("--state")
    r = sub.add_parser("remove-cors"); r.add_argument("conf"); r.add_argument("--state")
    t = sub.add_parser("check-trust"); t.add_argument("conf")
    s = sub.add_parser("add-asvc"); s.add_argument("path"); s.add_argument("service"); s.add_argument("--state")
    x = sub.add_parser("remove-asvc"); x.add_argument("path"); x.add_argument("--state")
    args = p.parse_args(argv)
    if args.cmd == "add-cors":
        if not re.match(r"^https://[a-z0-9.-]+$", args.origin):
            p.error("origin must look like https://printer.example.com")
        return add_cors(args.conf, args.origin, args.state)
    if args.cmd == "remove-cors":
        return remove_cors(args.conf, args.state)
    if args.cmd == "check-trust":
        return check_trust(args.conf)
    if args.cmd == "add-asvc":
        return add_asvc(args.path, args.service, args.state)
    return remove_asvc(args.path, args.state)


if __name__ == "__main__":
    sys.exit(main())
