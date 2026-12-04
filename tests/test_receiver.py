"""Tests for lib/receiver.py over real HTTP on localhost."""
import gzip
import hashlib
import http.client
import io
import json
import os
import sys
import threading
import time
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "lib"))
import receiver  # noqa: E402

GCODE = b"".join(b"G1 X%d Y%d E%.4f ; move\n" % (i % 250, i % 180, i * 0.0137) for i in range(200_000))


class FakeMoonraker:
    def __init__(self):
        self.state, self.filename = "standby", ""
        fake = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                body = json.dumps({"result": {"status": {"print_stats": {"state": fake.state, "filename": fake.filename}}}}).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
        self.srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.srv.server_address[1]}"


@pytest.fixture
def env(tmp_path):
    mr = FakeMoonraker()
    gc, st = tmp_path / "gcodes", tmp_path / "state"
    gc.mkdir()
    rx = receiver.Receiver(str(gc), str(st), mr.url, max_bytes=64 << 20, reserve_bytes=0)
    srv = ThreadingHTTPServer(("127.0.0.1", 0), receiver.make_handler(rx))
    srv.daemon_threads = True
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield {"port": srv.server_address[1], "gcodes": gc, "state": st, "mr": mr, "rx": rx}
    srv.shutdown()
    mr.srv.shutdown()


def call(env, method, path, body=None, headers=None, chunked=False):
    c = http.client.HTTPConnection("127.0.0.1", env["port"], timeout=30)
    if isinstance(body, dict):
        body = json.dumps(body).encode()
    if chunked:
        c.putrequest(method, receiver.PREFIX + path)
        c.putheader("Transfer-Encoding", "chunked")
        c.endheaders()
        for i in range(0, len(body), 7000):
            piece = body[i:i + 7000]
            c.send(b"%x\r\n%s\r\n" % (len(piece), piece))
        c.send(b"0\r\n\r\n")
    else:
        c.request(method, receiver.PREFIX + path, body=body, headers=headers or {})
    r = c.getresponse()
    data = json.loads(r.read() or b"{}")
    c.close()
    return r.status, data


def send(env, payload, name, encoding, size=0, chunk=300_000, key="k1", chunked=False, finish=True):
    s, d = call(env, "POST", "/start", {"name": name, "size": size, "encoding": encoding, "key": key})
    assert s == 200, d
    sid = d["result"]["id"]
    parts = [payload[i:i + chunk] for i in range(0, len(payload), chunk)]
    for n, p in enumerate(parts):
        s, d = call(env, "PUT", f"/{sid}/{n}?sha256={hashlib.sha256(p).hexdigest()}", p, chunked=chunked)
        assert s == 200, d
    if not finish:
        return sid, len(parts)
    s, d = call(env, "POST", f"/{sid}/finish?chunks={len(parts)}")
    assert s == 200, d
    return sid, wait(env, sid)


def wait(env, sid):
    for _ in range(200):
        s, d = call(env, "GET", f"/{sid}")
        if d["result"]["state"] in ("done", "error"):
            return d["result"]
        time.sleep(0.05)
    raise AssertionError("timed out")


def test_probe(env):
    s, d = call(env, "GET", "/")
    assert s == 200 and "gzip" in d["result"]["encodings"]


def test_gzip_roundtrip(env):
    _, st = send(env, gzip.compress(GCODE), "part.gcode", "gzip", size=len(GCODE))
    assert st["state"] == "done", st
    assert (env["gcodes"] / "part.gcode").read_bytes() == GCODE
    assert not any(n.startswith("part-") for n in os.listdir(env["state"] / os.listdir(env["state"])[0]))


def test_chunked_transfer_encoding(env):
    _, st = send(env, gzip.compress(GCODE), "te.gcode", "gzip", size=len(GCODE), chunked=True)
    assert st["state"] == "done", st
    assert (env["gcodes"] / "te.gcode").read_bytes() == GCODE


def test_precompressed_gz_name(env):
    _, st = send(env, gzip.compress(GCODE), "thing.gcode.gz", "gzip")
    assert st["state"] == "done" and st["file"] == "thing.gcode"


def test_identity(env):
    _, st = send(env, GCODE[:500_000], "plain.gcode", "identity", size=500_000)
    assert st["state"] == "done"
    assert (env["gcodes"] / "plain.gcode").read_bytes() == GCODE[:500_000]


def test_zip_from_finder(env):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("benchy.gcode", GCODE)
        z.writestr("__MACOSX/._benchy.gcode", b"junk")
    _, st = send(env, buf.getvalue(), "benchy.gcode.zip", "zip")
    assert st["state"] == "done" and st["file"] == "benchy.gcode"
    assert (env["gcodes"] / "benchy.gcode").read_bytes() == GCODE


def test_zip_needs_exactly_one_gcode(env):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr("a.gcode", b"G1")
        z.writestr("b.gcode", b"G1")
    _, st = send(env, buf.getvalue(), "two.zip", "zip")
    assert st["state"] == "error" and "exactly one" in st["message"]
    assert os.listdir(env["gcodes"]) == []


def test_resume_reports_received_chunks(env):
    data = gzip.compress(GCODE)
    sid, count = send(env, data, "r.gcode", "gzip", size=len(GCODE), key="same", finish=False)
    s, d = call(env, "POST", "/start", {"name": "r.gcode", "size": len(GCODE), "encoding": "gzip", "key": "same"})
    assert d["result"]["id"] == sid and len(d["result"]["chunks"]) == count


def test_bad_checksum_rejected(env):
    s, d = call(env, "POST", "/start", {"name": "x.gcode", "encoding": "gzip"})
    sid = d["result"]["id"]
    s, d = call(env, "PUT", f"/{sid}/0?sha256={'0' * 64}", b"hello")
    assert s == 422


def test_missing_chunk_refused(env):
    s, d = call(env, "POST", "/start", {"name": "x.gcode", "encoding": "gzip"})
    s, d = call(env, "POST", f"/{d['result']['id']}/finish?chunks=2")
    assert s == 400


def test_truncated_gzip_is_an_error(env):
    data = gzip.compress(GCODE)[:-5000]
    _, st = send(env, data, "cut.gcode", "gzip")
    assert st["state"] == "error"
    assert os.listdir(env["gcodes"]) == [], "no partial or hidden leftovers"


def test_final_rename_stays_inside_gcodes(env, monkeypatch):
    """systemd's ReadWritePaths mounts gcodes and staging separately, so a
    rename between them fails with EXDEV; the receiver must never do that."""
    real = os.replace

    def guarded(src, dst):
        if os.path.dirname(os.path.abspath(src)) != os.path.dirname(os.path.abspath(dst)):
            raise OSError(18, "Invalid cross-device link")
        return real(src, dst)
    monkeypatch.setattr(receiver.os, "replace", guarded)
    _, st = send(env, gzip.compress(GCODE), "sandboxed.gcode", "gzip", size=len(GCODE))
    assert st["state"] == "done", st
    assert (env["gcodes"] / "sandboxed.gcode").read_bytes() == GCODE
    assert sorted(os.listdir(env["gcodes"])) == ["sandboxed.gcode"]


def test_size_mismatch_is_an_error(env):
    _, st = send(env, gzip.compress(GCODE), "s.gcode", "gzip", size=len(GCODE) + 1)
    assert st["state"] == "error" and "Size mismatch" in st["message"]


def test_never_overwrites_printing_file(env):
    (env["gcodes"] / "busy.gcode").write_bytes(b"old")
    env["mr"].state, env["mr"].filename = "printing", "busy.gcode"
    _, st = send(env, gzip.compress(GCODE), "busy.gcode", "gzip")
    assert st["state"] == "error" and "printing" in st["message"]
    assert (env["gcodes"] / "busy.gcode").read_bytes() == b"old"


def test_size_cap(env):
    big = b"G1 X1\n" * (12 << 20)  # 72 MB unpacked, cap is 64 MB
    _, st = send(env, gzip.compress(big, 1), "huge.gcode", "gzip", chunk=4 << 20)
    assert st["state"] == "error" and "larger" in st["message"]


@pytest.mark.parametrize("name", ["../x.gcode", "a/b.gcode", ".hidden.gcode", "x.txt", "", "printer.cfg"])
def test_bad_names(env, name):
    s, _ = call(env, "POST", "/start", {"name": name, "encoding": "gzip"})
    assert s == 400


def test_unknown_ids_and_paths(env):
    assert call(env, "GET", "/" + "a" * 32)[0] == 404
    assert call(env, "GET", "/../../etc")[0] == 404
    assert call(env, "PUT", "/nothex/0?sha256=" + "0" * 64, b"x")[0] == 404
