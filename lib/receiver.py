#!/usr/bin/env python3
"""klipper-tunnel upload receiver.

Accepts large G-code uploads in pieces through the tunnel, so files bigger
than Cloudflare's 100 MB request limit can still reach the printer. The web
controller compresses G-code in the browser (gzip) and sends it in chunks;
this service checks each chunk, rebuilds and decompresses the file, verifies
it, and only then moves it into Moonraker's gcodes folder, where Moonraker
picks it up like any other upload.

It also accepts a .zip holding one G-code file, or a .gcode.gz.

Safety:
  * listens on 127.0.0.1 only; it is reached through the tunnel, behind the
    same Cloudflare Access login as the printer
  * never overwrites the file that is printing
  * keeps a free-space reserve and stops before the disk fills
  * writes to a staging folder first; a half-finished upload never appears
    in the gcodes folder
  * standard library only, so nothing extra is installed

API (all JSON responses are {"result": ...} or {"error": {"message": ...}}):
  GET    /klipper-tunnel/upload/                 capability probe
  POST   /klipper-tunnel/upload/start            {name, size, encoding, key}
  PUT    /klipper-tunnel/upload/<id>/<n>?sha256= one chunk (raw bytes)
  POST   /klipper-tunnel/upload/<id>/finish?chunks=N
  GET    /klipper-tunnel/upload/<id>             status
  DELETE /klipper-tunnel/upload/<id>             abort
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import threading
import time
import urllib.request
import zipfile
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

VERSION = "1"
PREFIX = "/klipper-tunnel/upload"
GCODE_EXT = (".gcode", ".gco", ".g")
ENCODINGS = ("gzip", "zip", "identity")
CHUNK_MAX = 64 * 1024 * 1024
MAX_CHUNKS = 4096
BLOCK = 1024 * 1024
STALE_SECONDS = 24 * 3600
NAME_RE = re.compile(r"^[^/\\\x00-\x1f]{1,200}$")
ID_RE = re.compile(r"^[0-9a-f]{32}$")


class Fail(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def clean_name(name):
    """A safe file name for the gcodes folder, or raise."""
    name = (name or "").strip()
    if name.lower().endswith(".gz"):
        name = name[:-3]
    base = name
    if not NAME_RE.match(base) or base.startswith(".") or ".." in base:
        raise Fail(400, f"'{name}' isn't a usable file name")
    if not base.lower().endswith(GCODE_EXT):
        raise Fail(400, "Only G-code files (.gcode, .gco, .g) can be uploaded")
    return base


class Receiver:
    def __init__(self, gcodes, state, moonraker="http://127.0.0.1:7125",
                 max_bytes=4 << 30, reserve_bytes=256 << 20):
        self.gcodes = os.path.realpath(gcodes)
        self.state = os.path.realpath(state)
        self.moonraker = moonraker.rstrip("/")
        self.max_bytes = max_bytes
        self.reserve = reserve_bytes
        self.lock = threading.Lock()
        os.makedirs(self.state, mode=0o700, exist_ok=True)
        if not os.path.isdir(self.gcodes):
            raise SystemExit(f"gcodes folder not found: {self.gcodes}")

    # ---------------------------------------------------------------- helpers
    def free(self):
        st = os.statvfs(self.state)
        return st.f_bavail * st.f_frsize

    def sdir(self, sid):
        if not ID_RE.match(sid or ""):
            raise Fail(404, "Unknown upload")
        return os.path.join(self.state, sid)

    def load(self, sid):
        try:
            with open(os.path.join(self.sdir(sid), "meta.json")) as f:
                return json.load(f)
        except FileNotFoundError:
            raise Fail(404, "Unknown or expired upload") from None

    def save(self, sid, meta):
        p = os.path.join(self.sdir(sid), "meta.json")
        with open(p + ".tmp", "w") as f:
            json.dump(meta, f)
        os.replace(p + ".tmp", p)

    def printing_file(self):
        """Name of the file being printed, '' if idle, None if Moonraker is unreachable."""
        try:
            with urllib.request.urlopen(f"{self.moonraker}/printer/objects/query?print_stats", timeout=4) as r:
                ps = json.load(r)["result"]["status"]["print_stats"]
        except Exception:
            return None
        return ps.get("filename", "") if ps.get("state") in ("printing", "paused") else ""

    def cleanup_stale(self):
        now = time.time()
        for sid in os.listdir(self.state):
            d = os.path.join(self.state, sid)
            try:
                if ID_RE.match(sid) and now - os.path.getmtime(d) > STALE_SECONDS:
                    shutil.rmtree(d, ignore_errors=True)
            except OSError:
                pass

    # -------------------------------------------------------------------- api
    def info(self):
        return {"version": VERSION, "max_bytes": self.max_bytes, "chunk_max": CHUNK_MAX,
                "free_bytes": max(0, self.free() - self.reserve), "encodings": list(ENCODINGS)}

    def start(self, body):
        enc = body.get("encoding")
        if enc not in ENCODINGS:
            raise Fail(400, "encoding must be gzip, zip or identity")
        raw_name = str(body.get("name", ""))
        # For a zip the stored name comes from the G-code inside it.
        name = clean_name(raw_name) if enc != "zip" else raw_name[:200]
        if enc == "zip" and not raw_name.lower().endswith(".zip"):
            raise Fail(400, "Expected a .zip file")
        size = int(body.get("size") or 0)
        if size < 0 or size > self.max_bytes:
            raise Fail(413, f"Files over {self.max_bytes // (1 << 20)} MB aren't accepted")
        if size and self.free() - self.reserve < size * 2:
            raise Fail(507, "Not enough free space on the printer for this file")
        key = str(body.get("key", ""))[:300]
        seed = f"{key}\0{raw_name}\0{enc}" if key else os.urandom(16).hex()
        sid = hashlib.sha256(seed.encode()).hexdigest()[:32]
        with self.lock:
            self.cleanup_stale()
            d = self.sdir(sid)
            try:
                meta = self.load(sid)
                if meta["state"] not in ("receiving",):
                    shutil.rmtree(d, ignore_errors=True)
                    raise Fail(404, "restart")
            except Fail:
                os.makedirs(d, mode=0o700, exist_ok=True)
                meta = {"name": name, "size": size, "encoding": enc, "created": time.time(),
                        "state": "receiving", "message": "", "chunks": {}, "written": 0, "file": ""}
                self.save(sid, meta)
        return {"id": sid, "chunks": meta["chunks"], "chunk_max": CHUNK_MAX}

    def put_chunk(self, sid, n, sha, stream, length):
        if not re.fullmatch(r"\d{1,4}", n) or int(n) >= MAX_CHUNKS:
            raise Fail(400, "Bad chunk number")
        if not re.fullmatch(r"[0-9a-f]{64}", sha or ""):
            raise Fail(400, "Missing sha256")
        meta = self.load(sid)
        if meta["state"] != "receiving":
            raise Fail(409, f"Upload is {meta['state']}")
        if self.free() - self.reserve < CHUNK_MAX:
            raise Fail(507, "The printer is nearly out of space")
        d = self.sdir(sid)
        tmp = os.path.join(d, f"in-{n}-{threading.get_ident()}")
        h, got = hashlib.sha256(), 0
        try:
            with open(tmp, "wb") as f:
                for block in stream:
                    got += len(block)
                    if got > CHUNK_MAX:
                        raise Fail(413, "Chunk too large")
                    h.update(block)
                    f.write(block)
            if length is not None and got != length:
                raise Fail(400, "Chunk was cut off; send it again")
            if h.hexdigest() != sha:
                raise Fail(422, "Chunk checksum didn't match; send it again")
            os.replace(tmp, os.path.join(d, f"part-{int(n):05d}"))
        finally:
            if os.path.exists(tmp):
                os.unlink(tmp)
        with self.lock:
            meta = self.load(sid)
            meta["chunks"][str(int(n))] = sha
            self.save(sid, meta)
        return {"n": int(n), "bytes": got}

    def finish(self, sid, count):
        with self.lock:
            meta = self.load(sid)
            if meta["state"] != "receiving":
                return self.status(sid)
            missing = [i for i in range(count) if str(i) not in meta["chunks"]]
            if count < 1 or count > MAX_CHUNKS or missing:
                raise Fail(400, f"Missing chunks: {missing[:10]}")
            meta["state"], meta["count"] = "assembling", count
            self.save(sid, meta)
        threading.Thread(target=self._assemble, args=(sid,), daemon=True).start()
        return self.status(sid)

    def status(self, sid):
        m = self.load(sid)
        return {k: m.get(k) for k in ("name", "size", "encoding", "state", "message", "written", "file", "chunks")}

    def abort(self, sid):
        d = self.sdir(sid)
        with self.lock:
            meta = self.load(sid)
            if meta["state"] == "assembling":
                raise Fail(409, "Already unpacking; wait for it to finish")
            shutil.rmtree(d, ignore_errors=True)
        return {"aborted": sid}

    # --------------------------------------------------------------- assembly
    def _parts(self, sid, count):
        d = self.sdir(sid)
        for i in range(count):
            with open(os.path.join(d, f"part-{i:05d}"), "rb") as f:
                while True:
                    b = f.read(BLOCK)
                    if not b:
                        break
                    yield b

    def _writer(self, sid, out_path):
        """Return (write, done) that enforce the size cap and free-space reserve."""
        out = open(out_path, "wb")
        state = {"n": 0, "next_check": 0}

        def write(b):
            state["n"] += len(b)
            if state["n"] > self.max_bytes:
                raise Fail(413, "Unpacked file is larger than allowed")
            if state["n"] >= state["next_check"]:
                if self.free() < self.reserve:
                    raise Fail(507, "The printer ran low on space while unpacking")
                state["next_check"] = state["n"] + 32 * BLOCK
                with self.lock:
                    meta = self.load(sid)
                    meta["written"] = state["n"]
                    self.save(sid, meta)
            out.write(b)

        def done():
            out.flush()
            os.fsync(out.fileno())
            out.close()
            return state["n"]
        return write, done, out

    def _assemble(self, sid):
        d = self.sdir(sid)
        # Unpack straight into the gcodes folder under a hidden temporary name,
        # then rename in place: a rename within one folder is atomic and works
        # even when systemd's sandbox mounts the staging folder separately
        # (a move between the two fails with EXDEV). Moonraker ignores
        # hidden files, so a half-written upload never shows up.
        out_path = os.path.join(self.gcodes, f".klipper-tunnel-{sid}.part")
        try:
            meta = self.load(sid)
            enc, count, name = meta["encoding"], meta["count"], meta["name"]
            write, done, fh = self._writer(sid, out_path)
            try:
                if enc == "gzip":
                    z = zlib.decompressobj(31)
                    for block in self._parts(sid, count):
                        data = z.decompress(block, BLOCK)
                        while True:
                            write(data)
                            if not z.unconsumed_tail:
                                break
                            data = z.decompress(z.unconsumed_tail, BLOCK)
                        if z.eof and z.unused_data:
                            raise Fail(422, "Unexpected data after the compressed file")
                    write(z.flush())
                    if not z.eof:
                        raise Fail(422, "The compressed file is incomplete")
                elif enc == "identity":
                    for block in self._parts(sid, count):
                        write(block)
                else:
                    name = self._unzip(sid, count, write)
                n = done()
            except BaseException:
                fh.close()
                raise
            if enc != "zip" and meta["size"] and n != meta["size"]:
                raise Fail(422, f"Size mismatch: expected {meta['size']} bytes, got {n}")
            name = clean_name(name)
            target = os.path.join(self.gcodes, name)
            printing = self.printing_file()
            if printing is None and os.path.exists(target):
                raise Fail(409, f"{name} already exists and the printer's status is unknown; not overwriting")
            if printing and os.path.normpath(printing) == name:
                raise Fail(409, f"{name} is printing right now; upload it under another name")
            os.chmod(out_path, 0o644)
            os.replace(out_path, target)
            with self.lock:
                meta = self.load(sid)
                meta.update(state="done", written=n, file=name, message="")
                self.save(sid, meta)
        except Exception as e:
            msg = str(e) if isinstance(e, (Fail, zipfile.BadZipFile, zlib.error)) else f"Unpacking failed: {e}"
            if isinstance(e, zlib.error):
                msg = "The compressed file is damaged"
            with self.lock:
                try:
                    meta = self.load(sid)
                    meta.update(state="error", message=msg)
                    self.save(sid, meta)
                except Fail:
                    pass
        finally:
            if os.path.exists(out_path):
                try:
                    os.unlink(out_path)
                except OSError:
                    pass
            for f in os.listdir(d) if os.path.isdir(d) else []:
                if f.startswith(("part-", "upload.zip")):
                    try:
                        os.unlink(os.path.join(d, f))
                    except OSError:
                        pass

    def _unzip(self, sid, count, write):
        zpath = os.path.join(self.sdir(sid), "upload.zip")
        with open(zpath, "wb") as z:
            for block in self._parts(sid, count):
                z.write(block)
        with zipfile.ZipFile(zpath) as zf:
            members = [i for i in zf.infolist() if not i.is_dir()
                       and not i.filename.startswith("__MACOSX/")
                       and not os.path.basename(i.filename).startswith("._")
                       and i.filename.lower().endswith(GCODE_EXT)]
            if len(members) != 1:
                raise Fail(422, "The zip must contain exactly one G-code file" if members
                           else "No G-code file found in the zip")
            info = members[0]
            if info.file_size > self.max_bytes:
                raise Fail(413, "The G-code inside the zip is larger than allowed")
            with zf.open(info) as src:  # checks the CRC as it reads
                while True:
                    b = src.read(BLOCK)
                    if not b:
                        break
                    write(b)
            return os.path.basename(info.filename)


# ------------------------------------------------------------------ http layer
def body_stream(handler):
    """Yield the request body, handling Content-Length or chunked encoding."""
    te = handler.headers.get("Transfer-Encoding", "").lower()
    rf = handler.rfile
    if "chunked" in te:
        while True:
            line = rf.readline(1024).split(b";")[0].strip()
            size = int(line or b"0", 16)
            if size == 0:
                while rf.readline(1024) not in (b"\r\n", b"\n", b""):
                    pass
                return
            left = size
            while left:
                b = rf.read(min(left, BLOCK))
                if not b:
                    raise Fail(400, "Connection closed mid-chunk")
                left -= len(b)
                yield b
            rf.readline(8)
    else:
        left = int(handler.headers.get("Content-Length") or 0)
        while left:
            b = rf.read(min(left, BLOCK))
            if not b:
                raise Fail(400, "Connection closed mid-chunk")
            left -= len(b)
            yield b


def make_handler(rx):
    class Handler(BaseHTTPRequestHandler):
        server_version = "klipper-tunnel-receiver/" + VERSION
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt, *args):  # keep journald quiet but useful
            if not self.path.startswith(PREFIX + "/") or "/finish" in self.path or self.command != "PUT":
                super().log_message(fmt, *args)

        def reply(self, status, obj):
            data = json.dumps(obj).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(data)

        def route(self):
            u = urlsplit(self.path)
            q = {k: v[0] for k, v in parse_qs(u.query).items()}
            path = u.path.rstrip("/")
            if not (path == PREFIX or path.startswith(PREFIX + "/")):
                raise Fail(404, "Not found")
            parts = path[len(PREFIX):].strip("/").split("/") if path != PREFIX else []
            m = self.command
            if m == "GET" and not parts:
                return rx.info()
            if m == "POST" and parts == ["start"]:
                n = int(self.headers.get("Content-Length") or 0)
                if n > 4096:
                    raise Fail(413, "Request too large")
                try:
                    body = json.loads(self.rfile.read(n) or b"{}")
                except ValueError:
                    raise Fail(400, "Bad JSON") from None
                return rx.start(body)
            if len(parts) == 1 and m == "GET":
                return rx.status(parts[0])
            if len(parts) == 1 and m == "DELETE":
                return rx.abort(parts[0])
            if len(parts) == 2 and m == "PUT":
                cl = self.headers.get("Content-Length")
                return rx.put_chunk(parts[0], parts[1], q.get("sha256"), body_stream(self),
                                    int(cl) if cl and "chunked" not in self.headers.get("Transfer-Encoding", "").lower() else None)
            if len(parts) == 2 and parts[1] == "finish" and m == "POST":
                return rx.finish(parts[0], int(q.get("chunks", "0") or 0))
            raise Fail(404, "Not found")

        def handle_any(self):
            try:
                self.reply(200, {"result": self.route()})
            except Fail as e:
                self.close_connection = True
                self.reply(e.status, {"error": {"message": str(e)}})
            except Exception as e:  # pragma: no cover - last resort
                self.close_connection = True
                self.reply(500, {"error": {"message": f"Receiver error: {e}"}})

        do_GET = do_POST = do_PUT = do_DELETE = handle_any
    return Handler


def main(argv=None):
    p = argparse.ArgumentParser(description="klipper-tunnel upload receiver")
    p.add_argument("--gcodes", required=True, help="Moonraker's gcodes folder")
    p.add_argument("--state", required=True, help="Staging folder (same disk as --gcodes)")
    p.add_argument("--port", type=int, default=7131)
    p.add_argument("--moonraker", default="http://127.0.0.1:7125")
    p.add_argument("--max-mb", type=int, default=4096)
    p.add_argument("--reserve-mb", type=int, default=256)
    a = p.parse_args(argv)
    rx = Receiver(a.gcodes, a.state, a.moonraker, a.max_mb << 20, a.reserve_mb << 20)
    srv = ThreadingHTTPServer(("127.0.0.1", a.port), make_handler(rx))
    srv.daemon_threads = True
    print(f"klipper-tunnel receiver {VERSION} on 127.0.0.1:{a.port}, gcodes={rx.gcodes}", flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
