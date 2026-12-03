import json
import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "lib"))
import moonraker_conf as mc  # noqa: E402

ORIGIN = "https://printer.example.com"

MAINSAILOS = """\
[server]
host: 0.0.0.0
port: 7125

[authorization]
trusted_clients:
    10.0.0.0/8
    127.0.0.0/8
    192.168.0.0/16
cors_domains:
    *.lan
    *.local
    *://localhost
    *://my.mainsail.xyz

[octoprint_compat]

[history]
"""

NO_AUTH = """\
[server]
host: 0.0.0.0
port: 7125

[history]
"""

AUTH_NO_CORS = """\
[server]
host: 0.0.0.0

[authorization]
trusted_clients:
  192.168.1.0/24
# comment after
"""

INLINE = """\
[authorization]
cors_domains: *.local
force_logins: True
"""


@pytest.fixture
def files(tmp_path):
    def make(text):
        conf = tmp_path / "moonraker.conf"
        conf.write_text(text)
        return str(conf), str(tmp_path / "state.json")
    return make


@pytest.mark.parametrize("text", [MAINSAILOS, NO_AUTH, AUTH_NO_CORS, INLINE])
def test_round_trip_restores_original(files, text):
    conf, state = files(text)
    mc.add_cors(conf, ORIGIN, state)
    after = open(conf).read()
    assert ORIGIN in after
    mc.remove_cors(conf, state)
    assert open(conf).read() == text


def test_adds_with_existing_indent_and_is_idempotent(files):
    conf, state = files(MAINSAILOS)
    mc.add_cors(conf, ORIGIN, state)
    mc.add_cors(conf, ORIGIN, state)
    text = open(conf).read()
    assert text.count(ORIGIN) == 1
    assert f"    *://my.mainsail.xyz\n    {ORIGIN}\n" in text
    # second run must not have forgotten that the first run added it
    assert json.load(open(state))["cors"]["added"] is True


def test_creates_section_when_missing(files):
    conf, state = files(NO_AUTH)
    mc.add_cors(conf, ORIGIN, state)
    assert f"[authorization]\ncors_domains:\n    {ORIGIN}\n" in open(conf).read()


def test_inline_value_kept(files):
    conf, state = files(INLINE)
    mc.add_cors(conf, ORIGIN, state)
    assert f"cors_domains: *.local\n    {ORIGIN}\nforce_logins" in open(conf).read()


def test_never_removes_origin_it_did_not_add(files):
    conf, state = files(MAINSAILOS.replace("*://my.mainsail.xyz", f"*://my.mainsail.xyz\n    {ORIGIN}"))
    original = open(conf).read()
    mc.add_cors(conf, ORIGIN, state)
    mc.remove_cors(conf, state)
    assert open(conf).read() == original


def test_backup_written(files, tmp_path):
    conf, state = files(MAINSAILOS)
    mc.add_cors(conf, ORIGIN, state)
    assert any(p.name.endswith(".bak") for p in tmp_path.iterdir())


def test_check_trust(files, capsys):
    conf, _ = files(MAINSAILOS)
    mc.check_trust(conf)
    out = json.loads(capsys.readouterr().out)
    assert out["localhost_trusted"] is True and out["entries"] == ["127.0.0.0/8"]
    conf, _ = files(INLINE)
    mc.check_trust(conf)
    out = json.loads(capsys.readouterr().out)
    assert out == {"localhost_trusted": False, "entries": [], "force_logins": True}


def test_asvc_round_trip(tmp_path):
    asvc = tmp_path / "moonraker.asvc"
    original = "klipper_mcu\nwebcamd\ncrowsnest\n"
    asvc.write_text(original)
    state = str(tmp_path / "state.json")
    mc.add_asvc(str(asvc), "klipper-tunnel", state)
    mc.add_asvc(str(asvc), "klipper-tunnel", state)
    assert asvc.read_text().count("klipper-tunnel") == 1
    mc.remove_asvc(str(asvc), state)
    assert asvc.read_text() == original


def test_rejects_bad_origin():
    with pytest.raises(SystemExit):
        mc.main(["add-cors", "/dev/null", "http://evil example"])
