#!/usr/bin/env python3
"""Drive the iPhones that are attached by USB to this machine (skill remote-iphone).

The machine is a Remote Instance host (macOS or Linux). A seat sends this file with `genkiai-remote run --file` and
calls one verb. The phone side is WebDriverAgent (WDA). go-ios starts WDA. This file talks to WDA through usbmuxd,
one USB connection per request. No port is opened on this machine or on the network:
  - WDA has no login. It is started with USE_IP=127.0.0.1, so its two servers (HTTP on 8100, the live picture on
    9100) listen on the phone's loopback only.
  - There is no TCP forward on this machine, so no other local port can stand in for the phone.

Layout under $GENKIAI_IPHONE_HOME (default ~/.genkiai-iphone):
  bin/ios                               go-ios
  wda/WebDriverAgentRunner-Runner.app   WDA, signed for the phones (WebDriverAgent 16.15.3 or newer)
  ddi/                                  developer disk images (go-ios downloads them)
  config.json                           {"phones": {udid: [project, ...]}}: the projects that may use each phone
  pair/                                 go-ios's pair records for the iOS 17 tunnel
  run/                                  a copy of this file for the watchers, the iOS 17 tunnel's pid and log, locks
  run/<udid>/                           one phone: state.json, process ids, logs, locks

Several phones can be attached. Each has its own WDA, watcher and state. A verb is for the caller's phone: the one
bound to its project (by hand: the one that is set up), or the one named with --udid.
Coordinates are fractions of the screen as it is shown now: 0..1 from the left and from the top.
Text that a person or the phone supplied (labels, text to type, URLs) comes in a JSON steps file or on the standard
input of `live`, never on the command line: a command line passes through a shell on the way here.
Python 3.9 standard library only.
"""
import argparse
import base64
import contextlib
import hashlib
import http.client
import json
import os
import plistlib
import queue
import re
import shutil
import signal
import socket
import struct
import subprocess
import sys
import threading
import time
import urllib.parse

try:
    import fcntl
except ImportError:  # Windows
    fcntl = None

HOME = os.path.abspath(os.path.expanduser(os.environ.get("GENKIAI_IPHONE_HOME") or "~/.genkiai-iphone"))
IOS = os.path.join(HOME, "bin", "ios")
WDA_APP = os.path.join(HOME, "wda", "WebDriverAgentRunner-Runner.app")
WDA_LIB = os.path.join(WDA_APP, "PlugIns", "WebDriverAgentRunner.xctest", "Frameworks", "WebDriverAgentLib.framework", "WebDriverAgentLib")
DDI = os.path.join(HOME, "ddi")
PAIR = os.path.join(HOME, "pair")
CONFIG = os.path.join(HOME, "config.json")
RUN = os.path.join(HOME, "run")
SELF_COPY = os.path.join(RUN, "iphone.py")
OLD_STATE = os.path.join(RUN, "state.json")  # the layout of one phone per machine: migrate() moves it to run/<udid>/

USBMUXD = os.environ.get("USBMUXD_SOCKET_ADDRESS") or "/var/run/usbmuxd"
WDA_PORT = 8100                                                         # on the phone
MJPEG_PORT = 9100                                                       # WDA's live picture (MJPEG), on the phone
WATCH_EVERY = float(os.environ.get("GENKIAI_IPHONE_WATCH_EVERY") or 15)  # seconds between two health checks
REBOOT_GAP = 30 * 60      # the watcher restarts the phone at most once in this many seconds
REBOOT_WAIT = float(os.environ.get("GENKIAI_IPHONE_REBOOT_WAIT") or 20)  # seconds before the phone is looked for again
LIVE_GIVE_UP = float(os.environ.get("GENKIAI_IPHONE_LIVE_GIVE_UP") or 10)  # seconds without a picture before `live` ends
LIVE_STALL = 3            # seconds of silence that break a live picture connection (it is opened again)
LIVE_LINE_MAX = 16384     # bytes in one input line of `live`
LIVE_QUEUE = 64           # inputs of `live` that may wait
LIVE_RECHECK = 3          # seconds between two checks of the binding while the picture streams
FRAME_MAX = 8 << 20       # bytes in one frame of the live picture
SPRINGBOARD = "com.apple.springboard"
BUNDLE_RE = re.compile(r"^[A-Za-z0-9.-]{1,155}$")
UDID_RE = re.compile(r"^[A-Za-z0-9-]{8,64}$")
STEP_WAIT_MAX = 30
CALLER_ENV = ("GENKIAI_PROJECT_ID", "GENKIAI_ASSIST_BASE", "GENKIAI_JOB_ID")


class Fail(Exception):
    """A problem the caller can act on. The message is the whole output."""


class NoPhone(Fail):
    """No phone is set up for the caller."""


class Several(Fail):
    """Several phones fit and none was named."""


# ─── small helpers ───────────────────────────────────────────────────────

def run(args, timeout=60, check=True):
    """Run a short command. Return (exit code, stdout, stderr)."""
    try:
        p = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)
    except FileNotFoundError:
        raise Fail("%s is missing — see the host setup section of the remote-iphone skill" % args[0])
    except subprocess.TimeoutExpired:
        raise Fail("%s did not finish in %d s" % (" ".join(args[:3]), timeout))
    out, err = p.stdout.decode("utf-8", "replace"), p.stderr.decode("utf-8", "replace")
    if check and p.returncode != 0:
        raise Fail("%s failed (exit %d): %s" % (" ".join(args[:3]), p.returncode, last_message(err or out)))
    return p.returncode, out, err


def last_message(text):
    """The last line that says something. go-ios prints JSON log lines: take `msg` (and `err`) from them."""
    for line in reversed([l for l in text.strip().splitlines() if l.strip()]):
        try:
            j = json.loads(line)
        except ValueError:
            return line.strip()[:300]
        if isinstance(j, dict):
            if "agent is not running" in str(j.get("msg", "")):
                continue  # go-ios prints this for every call; it is about iOS 17 tunnels
            return (str(j.get("msg", "")) + (" — " + str(j["err"]) if j.get("err") else "")).strip()[:300] or line[:300]
    return ""


def log_tail(path):
    """The last message of a log file under run/, "" when there is none."""
    try:
        with open(path, "rb") as f:
            f.seek(0, os.SEEK_END)
            f.seek(max(0, f.tell() - 4000))
            return last_message(f.read().decode("utf-8", "replace"))
    except OSError:
        return ""


def ios(*args, **kw):
    return run([IOS] + list(args), **kw)


def ios_json(*args, **kw):
    """The last JSON value go-ios printed on stdout (its log lines are JSON too and are skipped)."""
    _, out, _ = ios(*args, **kw)
    for line in reversed(out.strip().splitlines()):
        try:
            j = json.loads(line)
        except ValueError:
            continue
        if isinstance(j, (dict, list)) and not (isinstance(j, dict) and "level" in j and "msg" in j):
            return j
    return None


def udid_arg(value):
    """A phone's udid, checked: it becomes a directory name under run/."""
    if not isinstance(value, str) or not UDID_RE.match(value):
        raise Fail("a udid has 8 to 64 letters, digits and hyphens")
    return value


def phone_dir(u):
    return os.path.join(RUN, udid_arg(u))


def tilde(path):
    """path with the home directory written as ~, for messages to a person."""
    me = os.path.expanduser("~")
    return "~" + path[len(me):] if path.startswith(me + os.sep) else path


# ─── locks and state ─────────────────────────────────────────────────────

_held = {}  # (thread, lock file) → [file, depth]: a lock taken twice in one thread is taken once


@contextlib.contextmanager
def locked(name, u="", wait=True):
    """An exclusive lock between the processes that share this home: of phone u, or of the machine when u is "".
    Yields False when wait=False and it is taken. Each thread opens the file on its own: two threads of one process
    (`live`) exclude each other like two processes do."""
    if fcntl is None:
        raise Fail("this script runs on macOS and Linux hosts")
    where = phone_dir(u) if u else RUN
    path = os.path.join(where, name + ".lock")
    key = (threading.get_ident(), path)
    if key in _held:
        _held[key][1] += 1
        try:
            yield True
        finally:
            _held[key][1] -= 1
        return
    os.makedirs(where, exist_ok=True)
    f = open(path, "a+")
    try:
        try:
            fcntl.flock(f, fcntl.LOCK_EX | (0 if wait else fcntl.LOCK_NB))
        except OSError as e:
            if wait:
                raise Fail("cannot take the %s lock under %s (%s)" % (name, where, e))
            yield False
            return
        _held[key] = [f, 1]
        try:
            yield True
        finally:
            del _held[key]
            fcntl.flock(f, fcntl.LOCK_UN)
    finally:
        f.close()


def read_json(path):
    try:
        with open(path) as f:
            j = json.load(f)
        return j if isinstance(j, dict) else {}
    except (OSError, ValueError):
        return {}


def write_json(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = "%s.%d.tmp" % (path, os.getpid())
    with open(tmp, "w") as f:
        json.dump(data, f, indent=1, sort_keys=True)
    os.replace(tmp, path)


def state_file(u):
    return os.path.join(phone_dir(u), "state.json")


def read_state(u):
    return read_json(state_file(u))


def update_state(u, **changes):
    """Read, change and write phone u's state.json under its state lock. A value of None removes the key."""
    with locked("state", u):
        st = read_state(u)
        for k, v in changes.items():
            if v is None:
                st.pop(k, None)
            else:
                st[k] = v
        write_json(state_file(u), st)
        return st


def set_health(u, health, reason=""):
    st = read_state(u)
    if st.get("health") != health or st.get("reason", "") != reason:
        update_state(u, health=health, reason=reason, healthSince=int(time.time()))
        watch_note(u, "health: %s%s" % (health, " — " + reason if reason else ""))


def watch_note(u, text):
    os.makedirs(phone_dir(u), exist_ok=True)
    with open(os.path.join(phone_dir(u), "watch.log"), "a") as f:
        f.write("%s %s\n" % (time.strftime("%Y-%m-%d %H:%M:%S"), text))


def set_up_phones():
    """The phones that `up` set up on this machine and no `down --release` freed: run/<udid>/state.json names them."""
    try:
        names = sorted(os.listdir(RUN))
    except OSError:
        return []
    return [n for n in names if UDID_RE.match(n) and read_json(os.path.join(RUN, n, "state.json")).get("udid") == n]


# ─── which projects may use which phone ──────────────────────────────────
#
# A Remote Instance job carries its project id; a command typed by hand on the host has none and always passes.
# Each phone has a list of the projects that may use it, in config.json of this home. The first project whose `up`
# gets the phone running is written there. This stops mistakes and double use between the projects that are paired
# with one OS account. It is not a wall: those jobs all run as the same user, and every other account on the machine
# can reach the USB device through usbmuxd. A host with a phone has only accounts and projects that trust each other.

def studio_address(raw):
    """The Studio's address as scheme://host[:port][/path], rebuilt from its parts: no user name, password, query or
    fragment can come through. "" when raw is not an http(s) address."""
    try:
        parts = urllib.parse.urlsplit((raw or "").strip())
        host, port = parts.hostname, parts.port
    except ValueError:
        return ""
    if parts.scheme not in ("http", "https") or not host:
        return ""
    if ":" in host:
        host = "[%s]" % host
    return "%s://%s%s%s" % (parts.scheme, host, ":%d" % port if port else "", parts.path.rstrip("/"))


def caller():
    """Who asks: "" for a command typed by hand; for a job "<project id> @ <Studio address>". A project id is unique
    inside one Studio only, so a job without a Studio address is refused: the genkiai-assist on this host is too old
    to say which Studio it serves."""
    project = os.environ.get("GENKIAI_PROJECT_ID") or ""
    if not project:
        return ""
    base = studio_address(os.environ.get("GENKIAI_ASSIST_BASE"))
    if not base:
        raise Fail("this job does not say which Studio it comes from — update genkiai-assist on this host, then run the command again")
    return "%s @ %s" % (project, base)


def read_bindings():
    """{udid: [caller, ...]} from config.json; {} when there is no file. A file that is there must be exactly
    {"phones": {udid: [caller, ...]}} with non-empty lists: anything else is an error, never "not bound"."""
    try:
        with open(CONFIG) as f:
            cfg = json.load(f)
    except FileNotFoundError:
        return {}
    except (OSError, ValueError) as e:
        raise Fail("cannot read %s (%s) — repair or remove it; until then the phone is not used" % (CONFIG, e))
    phones = cfg.get("phones") if isinstance(cfg, dict) and set(cfg) == {"phones"} else None
    if not isinstance(phones, dict) or not all(
            isinstance(u, str) and u and isinstance(who, list) and who and all(isinstance(p, str) and p for p in who)
            for u, who in phones.items()):
        raise Fail("%s is not a binding file — repair or remove it; until then the phone is not used" % CONFIG)
    return phones


def bindings():
    with locked("config"):
        return read_bindings()


def write_bindings(phones):
    try:
        if phones:
            write_json(CONFIG, {"phones": phones})
        else:
            try:
                os.remove(CONFIG)
            except FileNotFoundError:
                pass
    except OSError as e:
        raise Fail("cannot write %s (%s)" % (CONFIG, e))


def refuse(allowed, who):
    return Fail("this phone belongs to project %s, not to %s — the owner of the host can add a project in %s" % (", ".join(allowed), who, CONFIG))


def may_use(u):
    """True when the caller may use phone u: by hand, or the phone is unbound, or the caller is in its list."""
    who = caller()
    allowed = read_bindings().get(u) or []
    return not who or not allowed or who in allowed


def check_project(u, allow_unbound=False, hint="run `up` from the project that owns it"):
    """Refuse a job of a project that phone u is not bound to. allow_unbound=True lets a job pass when the phone has
    no binding yet (the checks that come before the first `up` has finished)."""
    who = caller()
    if not who:
        return
    allowed = bindings().get(u) or []
    if who in allowed:
        return
    if allowed:
        raise refuse(allowed, who)
    if not allow_unbound:
        raise Fail("this phone is not bound to a project yet — " + hint)


def bind_project(u):
    """Write the caller as the owner of phone u when the phone has no binding. True when this call wrote it (the
    caller of `up` takes it back with unbind_project when a later step fails; both run under the phone's `wda` lock,
    so no other `up` or `down` of this phone comes between)."""
    who = caller()
    if not who:
        return False
    with locked("config"):
        phones = read_bindings()
        allowed = phones.get(u) or []
        if who in allowed:
            return False
        if allowed:  # another project finished its `up` first
            raise refuse(allowed, who)
        phones[u] = [who]
        write_bindings(phones)
        return True


def unbind_project(u):
    """Take back the binding that bind_project just wrote for the caller."""
    who = caller()
    with locked("config"):
        phones = read_bindings()
        if phones.get(u) == [who]:
            del phones[u]
            write_bindings(phones)


def release_project(u):
    """Remove phone u's binding, when the caller may: by hand, or a project in its list. Read and written in one
    step, so a release that waited cannot remove a binding that another project made in the meantime. True when a
    binding was removed."""
    who = caller()
    with locked("config"):
        phones = read_bindings()
        allowed = phones.get(u) or []
        if not allowed:
            return False
        if who and who not in allowed:
            raise refuse(allowed, who)
        del phones[u]
        write_bindings(phones)
        return True


# ─── which phone a verb is for ───────────────────────────────────────────

def candidates(who, attached, bound):
    """The phones a caller means when it names none (for `up` and `check`): a job's are the phones bound to its
    project, else the attached phones that are not bound; by hand they are the phones set up here, else the attached
    phones. Among several, the attached ones."""
    mine = [u for u in sorted(bound) if who in bound[u]] if who else set_up_phones()
    if len(mine) > 1:
        mine = [u for u in mine if u in attached] or mine
    if not mine:
        mine = [u for u in attached if not who or not bound.get(u)]
    return mine


def caller_phone(a):
    """The set-up phone a verb is for: --udid, else the caller's phone. A job's is the phone bound to its project;
    else the one set-up phone that is not bound yet, or the only set-up phone (the binding check then says whose it
    is). By hand it is the one set-up phone. Among several, the attached ones; still several ⇒ name one."""
    if a.udid:
        return udid_arg(a.udid)
    who = caller()
    setup = set_up_phones()
    if who:
        bound = bindings()
        mine = [u for u in sorted(bound) if who in bound[u]]
        if not mine:
            mine = [u for u in setup if not bound.get(u)]
        if not mine and len(setup) == 1:
            mine = setup
    else:
        mine = setup
    if len(mine) > 1:
        try:
            attached = usb_udids()
        except Fail:
            attached = []
        mine = [u for u in mine if u in attached] or mine
    if len(mine) == 1:
        return mine[0]
    if not mine:
        raise NoPhone("no phone is set up yet — run `up` first")
    raise Several("several phones are set up on this machine — choose one with --udid: " + ", ".join(mine))


def phone_to_set_up(a):
    """The phone `up` is for: --udid, else the caller's phone among the attached ones (see candidates)."""
    if a.udid:
        return udid_arg(a.udid)
    who = caller()
    bound = bindings()
    attached = usb_udids()
    found = candidates(who, attached, bound)
    if not found and len(attached) == 1:
        found = attached  # another project's phone: the binding check that follows says whose
    if len(found) == 1:
        return found[0]
    if not found:
        raise Fail("no iPhone that this project may use is attached to this machine by USB (cable, and tap Trust on the phone)")
    raise Several("several phones are attached — choose one with `up --udid <udid>`: " + ", ".join(found))


def not_set_up(a, u):
    if a.udid:
        return Fail("phone %s is not set up on this machine — run `up --udid %s` first" % (u, u))
    return Fail("no phone is set up yet — run `up` first")


# ─── usbmuxd: USB devices and connections to the phone ───────────────────

def usbmux_open():
    if not hasattr(socket, "AF_UNIX"):
        raise Fail("this script runs on macOS and Linux hosts")
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.settimeout(10)
    try:
        sock.connect(USBMUXD)
    except OSError as e:
        sock.close()
        raise OSError("usbmuxd does not answer at %s (%s)" % (USBMUXD, e))
    return sock


def usbmux_call(sock, message):
    """Send one plist request to usbmuxd and read its answer."""
    body = plistlib.dumps(dict(message, ClientVersionString="genkiai-iphone", ProgName="genkiai-iphone", kLibUSBMuxVersion=3))
    sock.sendall(struct.pack("<IIII", 16 + len(body), 1, 8, 1) + body)
    head = b""
    while len(head) < 16:
        chunk = sock.recv(16 - len(head))
        if not chunk:
            raise OSError("usbmuxd closed the connection")
        head += chunk
    size = struct.unpack("<IIII", head)[0] - 16
    data = b""
    while len(data) < size:
        chunk = sock.recv(size - len(data))
        if not chunk:
            raise OSError("usbmuxd closed the connection")
        data += chunk
    return plistlib.loads(data)


def usb_devices(sock=None):
    """{udid: usbmuxd device id} of the phones attached by USB cable. A phone that is only reachable over Wi-Fi is
    not listed: every connection this file makes goes through the cable."""
    own = sock is None
    sock = sock or usbmux_open()
    try:
        found = {}
        for d in usbmux_call(sock, {"MessageType": "ListDevices"}).get("DeviceList") or []:
            p = d.get("Properties") or {}
            if p.get("ConnectionType") == "USB" and p.get("SerialNumber"):
                found[p["SerialNumber"]] = d.get("DeviceID")
        return found
    finally:
        if own:
            sock.close()


def usb_udids():
    try:
        return sorted(usb_devices())
    except OSError as e:
        raise Fail(str(e))


def usb_paired(u):
    """True when this machine holds a pair record for phone u: Trust was tapped for it. usbmuxd keeps the records."""
    sock = usbmux_open()
    try:
        return "PairRecordData" in usbmux_call(sock, {"MessageType": "ReadPairRecord", "PairRecordID": u})
    finally:
        sock.close()


def usbmux_connect(u, port):
    """A socket that is a TCP connection to `port` on phone `u`, through the USB cable."""
    sock = usbmux_open()
    try:
        device = usb_devices(sock).get(u)
        if device is None:
            raise OSError("the phone is not attached by USB")
        answer = usbmux_call(sock, {"MessageType": "Connect", "DeviceID": device, "PortNumber": socket.htons(port)})
        if answer.get("Number") != 0:
            raise OSError("the phone refused port %d (usbmuxd result %s)" % (port, answer.get("Number")))
        return sock
    except Exception:
        sock.close()
        raise


# ─── WDA on the phone ────────────────────────────────────────────────────

class PhoneHTTP(http.client.HTTPConnection):
    """HTTP to WDA on the phone: the connection is a usbmuxd connection to this phone's port 8100."""

    def __init__(self, u, timeout):
        super().__init__("127.0.0.1", WDA_PORT, timeout=timeout)
        self.udid = u

    def connect(self):
        self.sock = usbmux_connect(self.udid, WDA_PORT)
        self.sock.settimeout(self.timeout)


class Phone:
    def __init__(self, u):
        self.u = u

    def raw(self, method, path, body=None, timeout=60):
        """One WDA call. Raises OSError / http.client.HTTPException when the phone or WDA cannot be reached."""
        conn = PhoneHTTP(self.u, timeout)
        try:
            data = json.dumps(body).encode() if body is not None else None
            conn.request(method, path, body=data, headers={"Content-Type": "application/json", "Connection": "close"})
            resp = conn.getresponse()
            text = resp.read()
        finally:
            conn.close()
        try:
            j = json.loads(text or b"{}")
        except ValueError:
            return {"value": {"error": "http %d" % resp.status, "message": text[:200].decode("utf-8", "replace")}}
        return j if isinstance(j, dict) else {"value": j}

    def call(self, method, path, body=None, timeout=60, quiet=False):
        """One WDA call. A WDA error becomes Fail; an unreachable WDA says how to start it. quiet=True keeps WDA's
        message out of the error: for a call whose input is private, WDA may repeat that input in its message."""
        try:
            j = self.raw(method, path, body, timeout)
        except (OSError, http.client.HTTPException) as e:
            raise Fail("WDA on the phone does not answer (%s) — run `up`, or read `status`" % (str(e) or type(e).__name__))
        v = j.get("value")
        if isinstance(v, dict) and v.get("error"):
            if quiet:
                raise Fail("WDA: %s" % re.sub(r"[^A-Za-z0-9 _-]", "", str(v.get("error")))[:60])
            raise Fail("WDA: %s — %s" % (v.get("error"), str(v.get("message", ""))[:300]))
        return j

    def ready(self, timeout=3):
        try:
            return bool((self.raw("GET", "/status", timeout=timeout).get("value") or {}).get("ready"))
        except Exception:  # anything the transport can raise: an unreachable or half-answering WDA is not ready
            return False

    def session(self, front=False):
        """A WDA session set for remote driving. WDA keeps one session; a new one replaces the last, so every verb
        holds the phone's `wda` lock while it uses its session.

        defaultActiveApplication = SpringBoard: WDA then skips its search for the front app before every touch. The
        touch still lands on the app in front. On an iPhone 8 this takes a tap from about 0.8 s to about 0.5 s.
        front=True leaves the search on, for the verbs that ask about the front app (front, status, find, tree).
        """
        j = self.call("POST", "/session", {"capabilities": {"alwaysMatch": {}}})
        sid = j.get("sessionId") or (j.get("value") or {}).get("sessionId")
        if not sid:
            raise Fail("WDA gave no session")
        s = "/session/" + sid
        self.call("POST", s + "/appium/settings", {"settings": {
            "defaultActiveApplication": "auto" if front else SPRINGBOARD, "waitForIdleTimeout": 0, "animationCoolOffTimeout": 0}})
        return s

    def wake(self, s):
        """Unlock when the phone is locked: a touch on the lock screen does nothing."""
        if self.call("GET", "/wda/locked").get("value") is True:
            self.call("POST", s + "/wda/unlock", {})

    def size(self, s):
        """Width and height in points of the screen as it is shown now. The portrait size is read once per `up`;
        the orientation is read every time (5 ms), so a rotated app gets coordinates in its own orientation."""
        st = read_state(self.u)
        pw, ph = st.get("width"), st.get("height")
        if not pw or not ph:
            v = (self.call("GET", "/wda/screen").get("value") or {}).get("screenSize") or {}
            if not v.get("width") or not v.get("height"):
                raise Fail("WDA gave no screen size")
            pw, ph = min(v["width"], v["height"]), max(v["width"], v["height"])
            update_state(self.u, width=pw, height=ph)
        if "LANDSCAPE" in str(self.call("GET", s + "/orientation").get("value") or "").upper():
            return ph, pw
        return pw, ph

    def touch(self, s, actions):
        self.call("POST", s + "/actions", {"actions": [{"type": "pointer", "id": "finger", "parameters": {"pointerType": "touch"}, "actions": actions}]})


def wda_bundle():
    try:
        with open(os.path.join(WDA_APP, "Info.plist"), "rb") as f:
            return plistlib.load(f)["CFBundleIdentifier"]
    except (OSError, KeyError, ValueError, plistlib.InvalidFileException):
        raise Fail("the signed WDA app is missing at %s — see the host setup section of the remote-iphone skill" % WDA_APP)


def wda_fingerprint():
    """Identity of the signed WDA app on this machine: it changes when the app is replaced or signed again."""
    h = hashlib.sha256()
    for rel in ("Info.plist", "embedded.mobileprovision", os.path.join("_CodeSignature", "CodeResources")):
        try:
            with open(os.path.join(WDA_APP, rel), "rb") as f:
                h.update(rel.encode() + b"\0" + f.read() + b"\0")
        except OSError:
            h.update(rel.encode() + b"\0missing\0")
    return h.hexdigest()[:32]


def wda_can_bind_loopback():
    """True when this WDA build can keep both its servers on the phone's loopback (USE_IP for the HTTP server, and
    for the live-picture server since WebDriverAgent 16.15.3)."""
    try:
        with open(WDA_LIB, "rb") as f:
            lib = f.read()
    except OSError:
        return False
    return b"USE_IP" in lib and b"nw_parameters_set_local_endpoint" in lib


def frac(value, name):
    try:
        v = float(value)
    except (TypeError, ValueError):
        raise Fail("%s must be a number from 0 to 1 (a fraction of the screen)" % name)
    if not 0.0 <= v <= 1.0:  # also refuses NaN
        raise Fail("%s must be from 0 to 1 (a fraction of the screen)" % name)
    return v


def millis(value, name, low, high):
    try:
        v = int(value)
    except (TypeError, ValueError):
        raise Fail("%s must be a whole number" % name)
    return max(low, min(high, v))


def plain_file(name):
    """A file name inside the job's working directory."""
    name = str(name or "")
    if not name or os.path.isabs(name) or ".." in name.replace("\\", "/").split("/"):
        raise Fail("the file must be a name inside the working directory")
    return name


def ios_version(u):
    """The phone's iOS version as text ("16.7.10"); "" when go-ios cannot say."""
    try:
        info = ios_json("info", "--udid=" + u, timeout=30)
    except Fail:
        return ""
    return str(info.get("ProductVersion") or "") if isinstance(info, dict) else ""


def major(version):
    m = re.match(r"(\d+)", version or "")
    return int(m.group(1)) if m else 0


# ─── processes this file starts ──────────────────────────────────────────

def pid_file(u, name):
    return os.path.join(phone_dir(u) if u else RUN, name + ".pid")


def read_pid_at(path):
    try:
        with open(path) as f:
            return int(f.read().strip())
    except (OSError, ValueError):
        return 0


def read_pid(u, name):
    return read_pid_at(pid_file(u, name))


def is_ours(pid, *markers):
    """True when pid is alive and its command line holds every marker (a recycled pid must not be signalled)."""
    if pid <= 0:
        return False
    try:
        out = subprocess.run(["ps", "-ww", "-p", str(pid), "-o", "command="], stdout=subprocess.PIPE, timeout=10).stdout.decode("utf-8", "replace")
    except (OSError, subprocess.TimeoutExpired):
        return False
    return all(m in out for m in markers)


def machine_env():
    """The environment of a watcher: without the job's caller. A watcher belongs to its phone, not to a job."""
    return {k: v for k, v in os.environ.items() if k not in CALLER_ENV}


def spawn(u, name, args, env=None):
    """Start a long-lived process in its own session; it goes on after the job that started it has ended. Its log
    and pid file are under run/<u>/, or under run/ when u is ""."""
    where = phone_dir(u) if u else RUN
    os.makedirs(where, exist_ok=True)
    log = open(os.path.join(where, name + ".log"), "ab")
    try:
        p = subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True, cwd=where, env=env)
    finally:
        log.close()
    try:
        with open(pid_file(u, name), "w") as f:
            f.write(str(p.pid))
    except OSError:
        # nothing can stop a process that has no pid file: it is stopped here, the same way as stop() does it
        # (it has its own session, so its pid is its group)
        for sig, wait in ((signal.SIGTERM, 3), (signal.SIGKILL, 5)):
            try:
                os.killpg(p.pid, sig)
                p.wait(timeout=wait)
                break
            except subprocess.TimeoutExpired:
                continue
            except OSError:
                break
        raise
    return p.pid


def stop_at(path, *markers):
    """Stop the process whose pid is in file `path` (and its group), when it is still ours; remove the file."""
    pid = read_pid_at(path)
    if is_ours(pid, *markers):
        try:
            os.killpg(pid, signal.SIGTERM)
        except OSError:
            pass
        for _ in range(30):
            if not is_ours(pid, *markers):
                break
            time.sleep(0.1)
        else:
            try:
                os.killpg(pid, signal.SIGKILL)
            except OSError:
                pass
    try:
        os.remove(path)
    except OSError:
        pass


def stop(u, name, *markers):
    stop_at(pid_file(u, name), *markers)


def runwda_marks(u):
    return IOS, "--udid=" + u


def watch_marks(u):
    return SELF_COPY, u


def runwda_alive(u):
    return is_ours(read_pid(u, "runwda"), *runwda_marks(u))


def wda_checked():
    """The bundle id of the WDA app on this machine, after the checks that come before anything that runs is touched:
    the app is there, and it can keep its servers on the phone's loopback."""
    bundle = wda_bundle()
    if not wda_can_bind_loopback():
        raise Fail("this WDA build cannot keep its servers on the phone's loopback (it needs WebDriverAgent 16.15.3 or newer) — "
                   "it would listen on the phone's Wi-Fi without a login, so it is not started")
    return bundle


def tunnels():
    """The udids that go-ios's tunnel agent has tunnels to; None when no agent answers `tunnel ls`."""
    try:
        _, out, _ = ios("tunnel", "ls", timeout=15, check=False)
    except Fail:
        return None
    for line in reversed(out.strip().splitlines()):
        line = line.strip()
        if line == "null":
            return []  # an agent with no tunnel (Go writes an empty list as null)
        try:
            j = json.loads(line)
        except ValueError:
            continue
        if isinstance(j, list):
            return [t.get("udid") for t in j if isinstance(t, dict)]
    return None


def tunnel_lists(u):
    """True when go-ios's tunnel agent has a tunnel to phone u."""
    return u in (tunnels() or [])


TUNNEL_GRACE = 5  # seconds an agent of ours that does not answer gets before it counts as broken
TUNNEL_WAIT = float(os.environ.get("GENKIAI_IPHONE_TUNNEL_WAIT") or 30)  # seconds for a tunnel to the phone


def start_tunnel(u):
    """iOS 17 and newer: go-ios reaches the phone's developer services (the image, runwda) through a tunnel that its
    agent keeps, and the other go-ios calls find the agent by themselves. One agent per machine serves every iOS 17
    phone on it, started here with `ios tunnel start --userspace` (no root needed; iOS 17.4 or newer) and kept under
    run/. It is started again only when the agent itself is broken: none answers `tunnel ls`, or the one of ours
    does not answer within TUNNEL_GRACE. Never because one phone has no tunnel: that would cut the tunnels of the
    other phones, and go-ios 1.3 has no command for the tunnel of one phone. Its agent makes a tunnel to every phone
    it finds; a phone it missed is found again when it is plugged in again, and that is what the person is told.
    The `tunnel` lock covers only the agent's check and start; the wait for this phone's tunnel is outside it, so a
    phone whose tunnel is there never waits for another phone's wait.
    Written for go-ios 1.3 and NOT verified: there was no iOS 17 phone to test with."""
    marks = (IOS, "tunnel")

    def ours():
        return is_ours(read_pid("", "tunnel"), *marks)

    have = tunnels()
    if have is None:
        with locked("tunnel"):
            have = tunnels()  # another phone may have started it while this one waited for the lock
            if have is None and ours():  # starting, or stuck: a little time to answer, then it is broken
                deadline = time.time() + TUNNEL_GRACE
                while have is None and ours() and time.time() < deadline:
                    time.sleep(1)
                    have = tunnels()
                if have is None:
                    stop("", "tunnel", *marks)
            if have is None:
                os.makedirs(PAIR, exist_ok=True)
                spawn("", "tunnel", [IOS, "tunnel", "start", "--userspace", "--pair-record-path=" + PAIR])
    deadline = time.time() + TUNNEL_WAIT
    while have is None or u not in have:  # the agent makes the tunnel to a phone it finds by itself
        if time.time() >= deadline or (have is None and not ours()):
            break
        time.sleep(1)
        have = tunnels()
    if have is not None and u in have:
        update_state(u, tunnelError=None)
        return
    if have is None:
        reason = "iOS 17 or newer needs go-ios's tunnel, and it did not come up: %s" % (log_tail(os.path.join(RUN, "tunnel.log")) or "no answer in %d s" % TUNNEL_WAIT)
        hint = " — read %s" % os.path.join(RUN, "tunnel.log")
    else:
        reason = "iOS 17 or newer needs go-ios's tunnel: its agent runs but has no tunnel to this iPhone"
        hint = " — unplug the iPhone, plug it in again and unlock it, then set it up again"
    update_state(u, tunnelError=reason[:300])
    raise Fail(reason + hint)


def start_wda(u, bundle):
    """Mount the developer image, install WDA when the phone has another copy than this machine, start WDA on the
    phone's loopback, wait for it. bundle comes from wda_checked(): the app is checked one time, and the first thing
    this function does is stop the WDA that runs. The caller holds the phone's `wda` lock. WDA's live picture server
    (MJPEG, port 9100 on the phone) starts with it; USE_IP keeps it on the loopback too."""
    stop(u, "runwda", *runwda_marks(u))
    update_state(u, runwdaUdid=None)
    if major(ios_version(u)) >= 17:
        start_tunnel(u)
    os.makedirs(DDI, exist_ok=True)
    code, out, err = ios("image", "auto", "--basedir=" + DDI, "--udid=" + u, timeout=180, check=False)
    if code != 0 and "already mounted" not in (out + err).lower():
        raise Fail("the developer disk image did not mount: %s — is Developer Mode on (Settings → Privacy & Security)?" % last_message(err or out))
    st = read_state(u)
    fingerprint = wda_fingerprint()
    _, apps, _ = ios("apps", "--list", "--udid=" + u, timeout=60, check=False)
    if bundle not in apps or st.get("wdaFingerprint") != fingerprint:
        ios("install", "--path=" + WDA_APP, "--udid=" + u, timeout=180)
        update_state(u, wdaFingerprint=fingerprint)
    spawn(u, "runwda", [IOS, "runwda", "--bundleid=" + bundle, "--testrunnerbundleid=" + bundle, "--xctestconfig=WebDriverAgentRunner.xctest",
                        "--env=USE_IP=127.0.0.1", "--udid=" + u])
    phone = Phone(u)
    deadline = time.time() + 60
    unplugged = False
    while time.time() < deadline:
        if phone.ready(2):
            update_state(u, runwdaUdid=u)
            return
        if not runwda_alive(u):
            break
        if u not in usb_udids():  # no use waiting for a phone that left the cable
            unplugged = True
            break
        time.sleep(1)
    tail = log_tail(os.path.join(phone_dir(u), "runwda.log"))
    stop(u, "runwda", *runwda_marks(u))
    if unplugged:
        raise Fail("the phone left the USB cable while WDA was starting")
    raise Fail("WDA did not start on the phone: %s" % (tail or "no answer in 60 s"))


def self_copy():
    """Keep a copy of this file under run/: the watchers outlive the job that sent the file. The copy is written
    beside the old one and moved over it in one step: an interrupted write leaves the working copy whole."""
    os.makedirs(RUN, exist_ok=True)
    if os.path.abspath(__file__) == SELF_COPY:
        return
    tmp = "%s.%d.tmp" % (SELF_COPY, os.getpid())
    try:
        shutil.copyfile(os.path.abspath(__file__), tmp)
        os.replace(tmp, SELF_COPY)
    finally:
        try:
            os.remove(tmp)
        except OSError:
            pass


def start_watch(u):
    """Replace phone u's watcher. Its copy of this file is written first: when that fails, the watcher that runs is
    kept. When the new watcher cannot be started after the old one was stopped, WDA is stopped too: it never runs
    without a watcher."""
    try:
        self_copy()
    except OSError as e:
        raise Fail("cannot start the watcher: its copy under %s cannot be written (%s)" % (RUN, e))
    stop(u, "watch", *watch_marks(u))
    try:
        spawn(u, "watch", [sys.executable, SELF_COPY, "--udid", u, "watch"], env=machine_env())
    except OSError as e:
        stop(u, "runwda", *runwda_marks(u))
        # the health too: this WDA may be one that ran before this call, with "ok" still in the state
        update_state(u, runwdaUdid=None, health="down", reason="the watcher could not be started: %s" % str(e)[:200], healthSince=int(time.time()))
        raise Fail("cannot start the watcher (%s) — WDA is stopped: it never runs without its watcher" % e)


def migrate():
    """Move the layout of one phone per machine (run/state.json and the pid and log files of that phone directly
    under run/) to run/<udid>/. A phone that runs keeps running: its WDA is left alone (its pid file moves), and the
    watcher of the old file is replaced by a watcher of this file. Done once, under the old layout's machine-wide
    locks, so no old watcher or verb is half way through a change."""
    if not os.path.exists(OLD_STATE):
        return
    with locked("wda"), locked("state"):  # run/wda.lock and run/state.lock: the locks of the old layout
        if not os.path.exists(OLD_STATE):
            return  # another process moved it
        st = read_json(OLD_STATE)
        u = next((x for x in (st.get("udid"), st.get("runwdaUdid"), st.get("wdaUdid")) if isinstance(x, str) and UDID_RE.match(x)), "")
        if not u:  # it names no phone: nothing to keep
            os.remove(OLD_STATE)
            return
        try:
            self_copy()  # first: the copy that the next commands and the new watcher run is this file
        except OSError as e:
            raise Fail("cannot move this machine's phone state to run/<udid>/: the copy of this file under %s cannot be written (%s)" % (RUN, e))
        old_watch = os.path.join(RUN, "watch.pid")
        watching = is_ours(read_pid_at(old_watch), *watch_marks(u))
        stop_at(old_watch, *watch_marks(u))  # before anything moves: the old watcher would write run/state.json again
        if st.get("wdaUdid") not in (None, u):
            st.pop("wdaFingerprint", None)  # that fingerprint is of the copy on another phone
        st.pop("wdaUdid", None)
        d = phone_dir(u)
        os.makedirs(d, exist_ok=True)
        old_run = os.path.join(RUN, "runwda.pid")
        if is_ours(read_pid(u, "runwda"), *runwda_marks(u)):
            stop_at(old_run, *runwda_marks(u))  # an old file ran after an earlier move and started a second WDA: this layout's stays
        elif os.path.exists(old_run):
            os.replace(old_run, pid_file(u, "runwda"))
        for name in ("runwda.log", "watch.log"):  # appended: this layout may have its own log already
            src = os.path.join(RUN, name)
            if os.path.exists(src):
                with open(src, "rb") as f, open(os.path.join(d, name), "ab") as g:
                    shutil.copyfileobj(f, g)
                os.remove(src)
        with locked("state", u):
            write_json(state_file(u), dict(read_state(u), **st))
        os.remove(OLD_STATE)
        if watching and st.get("udid") == u and not st.get("stopped"):
            watch_note(u, "moved to run/%s/: this watcher replaces the one of the old layout" % u)
            spawn(u, "watch", [sys.executable, SELF_COPY, "--udid", u, "watch"], env=machine_env())


def bring_up(u, watch=True, wake=True, bind=False):
    """WDA running on phone u, a session made, the portrait size known, the watcher running. wake=True also unlocks
    the phone (`up`); the automatic start before a verb does not, so `shot --no-wake` still sees the lock screen.
    A WDA that is running is used again only when it runs the app that is on this machine now (same fingerprint).
    bind=True writes the caller as the phone's owner once the phone works, before the watcher starts (the watcher
    checks the binding). Whatever this call started or wrote is taken back when a later step fails: WDA never runs
    without its watcher, and a start that fails leaves no binding and no "healthy" state."""
    started = bound = False
    if u not in usb_udids():
        raise Fail("this phone is not attached to this machine by USB (cable, and tap Trust on the phone)")
    with locked("wda", u):
        st = read_state(u)
        before = {k: st.get(k) for k in ("udid", "stopped")}
        reuse = Phone(u).ready(3) and runwda_alive(u) and st.get("runwdaUdid") == u and st.get("wdaFingerprint") == wda_fingerprint()
        # checked before anything that runs is touched: a bad app on this machine leaves the phone as it is
        bundle = None if reuse else wda_checked()
        try:
            # recorded before WDA starts: a start that is killed half way leaves a phone that `down` can find and stop.
            # setupBy is the job that sets the phone up, until the binding is written: that project may `down` a phone
            # that its killed `up` left without a binding.
            update_state(u, udid=u, stopped=False, width=None, height=None, **({"setupBy": caller() or None} if bind else {}))
            if not reuse:
                started = True
                start_wda(u, bundle)
            phone = Phone(u)
            s = phone.session()
            if wake:
                phone.wake(s)
            size = phone.size(s)
            try:
                self_copy()  # the commands that follow use this copy, with or without a watcher
            except OSError as e:
                raise Fail("cannot start the watcher: its copy under %s cannot be written (%s)" % (RUN, e))
            if bind:
                bound = bind_project(u)
                update_state(u, setupBy=None)  # from here on the binding says whose phone it is
            if watch:
                start_watch(u)
            update_state(u, health="ok", reason="", healthSince=int(time.time()))
        except BaseException as e:
            # each step on its own: one that fails does not skip the next; the first failure is the one reported.
            # The note about a failed step is best effort: a job that was cancelled has no stderr to write to.
            def attempt(fn):
                try:
                    fn()
                except Exception as again:
                    try:
                        sys.stderr.write("iphone: while undoing the failed start: %s\n" % again)
                    except Exception:
                        pass

            undo = {"setupBy": None} if bind else {}
            if bound:
                attempt(lambda: unbind_project(u))
            if started:  # a WDA that was running before this call keeps its watcher and goes on
                attempt(lambda: stop(u, "watch", *watch_marks(u)))
                attempt(lambda: stop(u, "runwda", *runwda_marks(u)))
                reason = "the start failed: %s" % (str(e)[:200] or type(e).__name__)
                attempt(lambda: update_state(u, udid=before["udid"], stopped=before["stopped"], runwdaUdid=None, health="down", reason=reason, healthSince=int(time.time()), **undo))
            else:
                attempt(lambda: update_state(u, udid=before["udid"], stopped=before["stopped"], **undo))
            raise
    return size


@contextlib.contextmanager
def phone_for(a):
    """The phone for one verb, with its `wda` lock held: the caller's phone, set up by `up`. The state is read under
    the lock, so a `down` that finished while this verb waited is seen. When the state says the phone was up and WDA
    is gone (this machine restarted, or WDA and its watcher were killed), it is started again first. After `down` it
    is not."""
    u = caller_phone(a)
    with locked("wda", u):
        st = read_state(u)
        if st.get("udid") != u:
            raise not_set_up(a, u)
        check_project(u)
        renew_lease(u)  # a job that drives the phone keeps the notes daemon's lease (a long job blocks the polls)
        phone = Phone(u)
        if not phone.ready(3):
            if st.get("stopped"):
                raise Fail("WDA is not running — run `up` first")
            bring_up(u, wake=False)
        yield phone


# ─── the watcher ─────────────────────────────────────────────────────────

def deep_probe(phone):
    """True when WDA can still reach the phone's automation, not only answer /status; False when it cannot. It asks
    for the front app: a read that goes through XCTest and changes nothing. None when a verb holds the lock: nothing
    was asked, so nothing is known."""
    with locked("wda", phone.u, wait=False) as free:
        if not free:
            return None
        try:
            v = phone.raw("GET", "/wda/activeAppInfo", timeout=20).get("value")
        except Exception:
            return False
        return isinstance(v, dict) and not v.get("error")


def cmd_watch(a):
    """Keep one phone's WDA up. Each round: phone attached by USB? WDA answers and can automate? If not, restart WDA;
    after three failed restarts, restart the phone (at most once in 30 minutes, and only while it is on the cable); if
    that does not help, say that a person is needed and keep checking. No error ends the watcher."""
    u = caller_phone(a)
    with locked("wda", u):  # with `up` and `down` of this phone: it cannot change while this watcher registers
        if read_state(u).get("udid") != u:
            raise not_set_up(a, u)
        check_project(u)
        with open(pid_file(u, "watch"), "w") as f:
            f.write(str(os.getpid()))
    watch_note(u, "watching %s every %g s" % (u, WATCH_EVERY))
    phone = Phone(u)
    failed, slow = 0, False
    while True:
        try:
            now = read_state(u)
            if now.get("stopped"):
                watch_note(u, "stopped by `down`")
                return 0
            if read_pid(u, "watch") != os.getpid() or now.get("udid") != u:
                watch_note(u, "another watcher took over, or the phone was released: this watcher stops")
                return 0
            if u not in usb_udids():
                set_health(u, "no_device", "the phone is not attached by USB (cable, power, or it is restarting)")
                failed, slow = 0, False
            else:
                answers = phone.ready(5)
                automates = deep_probe(phone) if answers else False
                if automates is None:
                    pass  # a verb is using the phone: no probe was made, so the counts and the health stay as they are
                elif automates:
                    # only a probe that went through XCTest is health: a restart alone is not
                    set_health(u, "ok")
                    failed, slow = 0, False
                elif answers and failed == 0 and not slow:
                    slow = True  # one failed probe of a healthy WDA is not a fault; two in a row are
                else:
                    failed += 1
                    slow = False
                    why = "WDA answers but cannot operate the phone" if answers else "WDA does not answer"
                    with locked("wda", u):
                        now = read_state(u)  # under the lock: `down`, a release or another watcher may have come first
                        if now.get("stopped") or now.get("udid") != u or read_pid(u, "watch") != os.getpid():
                            watch_note(u, "this watcher is not the watcher of this phone any more: it stops")
                            return 0
                        # after the check: a watcher that is not the phone's watcher any more writes no health
                        set_health(u, "needs_human" if failed > 3 else "recovering", "%s (restart %d)" % (why, failed))
                        # the time of the last reboot is in state.json: a new watcher keeps to the same gap
                        reboots = read_state(u).get("lastReboot")
                        reboots = dict(reboots) if isinstance(reboots, dict) else {}
                        try:
                            last_reboot = float(reboots.get(u) or 0)
                        except (TypeError, ValueError):
                            last_reboot = 0.0
                        if failed > 3 and time.time() - last_reboot > REBOOT_GAP and u in usb_udids():
                            watch_note(u, "%s after %d restarts: restarting the phone" % (why, failed - 1))
                            reboots[u] = time.time()
                            update_state(u, lastReboot=reboots)
                            ios("reboot", "--udid=" + u, timeout=60, check=False)
                            time.sleep(REBOOT_WAIT)
                            deadline = time.time() + 6 * REBOOT_WAIT  # an iPhone 8 without a passcode is back in about 25 s
                            while time.time() < deadline and u not in usb_udids():
                                time.sleep(REBOOT_WAIT / 10.0)
                            time.sleep(REBOOT_WAIT / 2.0)
                        watch_note(u, "%s: restart %d" % (why, failed))
                        start_wda(u, wda_checked())
        except Fail as e:
            set_health(u, "needs_human" if failed > 3 else "recovering", str(e))
        except Exception as e:  # the watcher must outlive every error
            watch_note(u, "watcher error: %s: %s" % (type(e).__name__, e))
        time.sleep(WATCH_EVERY)


# ─── actions (used by the command line and by steps files) ───────────────

def do_tap(phone, x, y, ms=50):
    fx, fy = frac(x, "x"), frac(y, "y")
    hold = millis(ms, "ms", 30, 10000)
    s = phone.session()
    phone.wake(s)
    w, h = phone.size(s)
    px, py = round(fx * w, 1), round(fy * h, 1)
    phone.touch(s, [{"type": "pointerMove", "duration": 0, "x": px, "y": py}, {"type": "pointerDown", "button": 0},
                    {"type": "pause", "duration": hold}, {"type": "pointerUp", "button": 0}])
    return "tapped %s,%s (%s,%s pt)%s" % (x, y, px, py, " held %d ms" % hold if hold > 50 else "")


def do_swipe(phone, x1, y1, x2, y2, ms=250):
    f = [frac(x1, "x1"), frac(y1, "y1"), frac(x2, "x2"), frac(y2, "y2")]
    dur = millis(ms, "ms", 50, 10000)
    s = phone.session()
    phone.wake(s)
    w, h = phone.size(s)
    phone.touch(s, [{"type": "pointerMove", "duration": 0, "x": round(f[0] * w, 1), "y": round(f[1] * h, 1)}, {"type": "pointerDown", "button": 0},
                    {"type": "pointerMove", "duration": dur, "x": round(f[2] * w, 1), "y": round(f[3] * h, 1)}, {"type": "pointerUp", "button": 0}])
    return "swiped %s,%s → %s,%s in %d ms" % (x1, y1, x2, y2, dur)


def do_type(phone, text):
    if not isinstance(text, str) or not text:
        raise Fail("type needs text")
    s = phone.session()
    phone.wake(s)
    phone.call("POST", s + "/wda/keys", {"value": list(text)}, quiet=True)
    return "typed %d character(s) into the field that has the keyboard" % len(text)


KEYS = ("home", "lock", "unlock", "volup", "voldown")


def do_key(phone, name):
    if name not in KEYS:
        raise Fail("key must be one of %s" % ", ".join(KEYS))
    s = phone.session()
    if name == "home":
        phone.call("POST", "/wda/homescreen", {})
    elif name == "lock":
        phone.call("POST", s + "/wda/lock", {})
    elif name == "unlock":
        phone.call("POST", s + "/wda/unlock", {})
    else:
        phone.call("POST", s + "/wda/pressButton", {"name": {"volup": "volumeUp", "voldown": "volumeDown"}[name]})
    return "pressed " + name


def bundle_id(value):
    if not isinstance(value, str) or not BUNDLE_RE.match(value):
        raise Fail("a bundle id has letters, digits, dots and hyphens only")
    return value


def do_launch(phone, bundle):
    bundle = bundle_id(bundle)
    s = phone.session()
    phone.wake(s)
    phone.call("POST", s + "/wda/apps/launch", {"bundleId": bundle})
    return "launched " + bundle


def do_kill(phone, bundle):
    bundle = bundle_id(bundle)
    phone.call("POST", phone.session() + "/wda/apps/terminate", {"bundleId": bundle})
    return "ended " + bundle


def do_open(phone, url):
    if not isinstance(url, str) or not url:
        raise Fail("open needs a url")
    s = phone.session()
    phone.wake(s)
    phone.call("POST", s + "/url", {"url": url}, quiet=True)
    return "opened the URL"


def do_shot(phone, file="iphone.png", wake=True):
    file = plain_file(file)
    s = phone.session()
    if wake:
        phone.wake(s)
    data = base64.b64decode(phone.call("GET", "/screenshot").get("value") or "")
    if not data:
        raise Fail("WDA gave an empty screenshot")
    with open(file, "wb") as f:
        f.write(data)
    w, h = phone.size(s)
    return "saved %s (%d bytes) · the screen is %s x %s pt · coordinates for tap / swipe are fractions 0..1" % (file, len(data), w, h)


def do_front(phone):
    v = phone.call("GET", phone.session(front=True) + "/wda/activeAppInfo").get("value") or {}
    return "%s\t%s" % (v.get("bundleId"), v.get("name") or "")


def do_tree(phone, depth=25):
    s = phone.session(front=True)
    phone.call("POST", s + "/appium/settings", {"settings": {"snapshotMaxDepth": millis(depth, "depth", 1, 60)}})
    return str(phone.call("GET", s + "/source?format=description", timeout=120).get("value") or "").rstrip()


def element_ids(phone, s, predicate):
    j = phone.call("POST", s + "/elements", {"using": "predicate string", "value": predicate})
    ids = []
    for v in j.get("value") or []:
        if isinstance(v, dict):
            eid = v.get("ELEMENT") or next(iter(v.values()), None)
            if eid:
                ids.append(eid)
    return ids


def distinct_places(rects):
    """Rectangles of elements that share a label, reduced to the controls they belong to. iOS reports a list row and
    the text inside it as two elements with one label; one that holds the centre of the other is the same control.
    The result has one rectangle per control: the largest of each nest."""
    def holds(a, b):
        cx, cy = b["x"] + b["width"] / 2.0, b["y"] + b["height"] / 2.0
        return a["x"] <= cx <= a["x"] + a["width"] and a["y"] <= cy <= a["y"] + a["height"]

    groups = []
    for r in rects:
        mine = [g for g in groups if any(holds(r, o) or holds(o, r) for o in g)]
        merged = [r] + [o for g in mine for o in g]
        groups = [g for g in groups if g not in mine] + [merged]
    return [max(g, key=lambda r: r["width"] * r["height"]) for g in groups]


def do_find(phone, label, tap=False):
    """Where the control labelled exactly `label` is. With tap=True it is tapped, and only when exactly one control
    has that label: a near match is never tapped (a search for Allow must not press Don't Allow)."""
    if not isinstance(label, str) or not label:
        raise Fail("find needs a label")
    quoted = label.replace("\\", "\\\\").replace("'", "\\'")
    s = phone.session(front=True)  # the search needs the front app
    phone.wake(s)
    ids = element_ids(phone, s, "label == '%s' OR name == '%s'" % (quoted, quoted))
    if not ids:
        near = []
        for eid in element_ids(phone, s, "label CONTAINS '%s' OR name CONTAINS '%s'" % (quoted, quoted))[:8]:
            text = phone.call("GET", s + "/element/%s/attribute/label" % eid).get("value")
            if text and str(text) not in near:
                near.append(str(text))
        if near:
            raise Fail("no element is labelled exactly %r — labels that contain it: %s — use one of these exact labels" % (label, ", ".join(repr(n) for n in near)))
        raise Fail("no element on the screen is labelled %r — take a screenshot and tap by position" % label)
    w, h = phone.size(s)
    rects = []
    for eid in ids[:12]:
        r = phone.call("GET", s + "/element/%s/rect" % eid).get("value") or {}
        rects.append({k: float(r.get(k) or 0) for k in ("x", "y", "width", "height")})
    places = [((r["x"] + r["width"] / 2.0) / w, (r["y"] + r["height"] / 2.0) / h) for r in distinct_places(rects)]
    where = ", ".join("%.3f,%.3f" % p for p in places)
    if len(places) > 1:
        if tap:
            raise Fail("%d controls are labelled %r (at %s) — tap the one you mean by position" % (len(places), label, where))
        return "%d controls are labelled %r, at %s" % (len(places), label, where)
    cx, cy = places[0]
    if not (0 <= cx <= 1 and 0 <= cy <= 1):
        raise Fail("%r is off the screen (centre %.3f,%.3f) — scroll first" % (label, cx, cy))
    if not tap:
        return "%r is at %.3f,%.3f" % (label, cx, cy)
    phone.call("POST", s + "/appium/settings", {"settings": {"defaultActiveApplication": SPRINGBOARD}})
    px, py = round(cx * w, 1), round(cy * h, 1)
    phone.touch(s, [{"type": "pointerMove", "duration": 0, "x": px, "y": py}, {"type": "pointerDown", "button": 0},
                    {"type": "pause", "duration": 50}, {"type": "pointerUp", "button": 0}])
    return "tapped %r at %.3f,%.3f" % (label, cx, cy)


def flag(step, name, default):
    """A true / false field of a step. Only a JSON boolean is taken: the text "false" must not count as true."""
    value = step.get(name, default)
    if not isinstance(value, bool):
        raise Fail("%s must be true or false" % name)
    return value


def do_step(phone, step):
    """One step of a steps file. Free text travels here as JSON values and never meets a shell."""
    if not isinstance(step, dict) or not isinstance(step.get("do"), str):
        raise Fail('a step is an object with a "do" field')
    do = step["do"]
    if do == "tap":
        return do_tap(phone, step.get("x"), step.get("y"), step.get("ms", 50))
    if do == "swipe":
        return do_swipe(phone, step.get("x1"), step.get("y1"), step.get("x2"), step.get("y2"), step.get("ms", 250))
    if do == "type":
        return do_type(phone, step.get("text"))
    if do == "key":
        return do_key(phone, step.get("name"))
    if do == "launch":
        return do_launch(phone, step.get("bundle"))
    if do == "kill":
        return do_kill(phone, step.get("bundle"))
    if do == "open":
        return do_open(phone, step.get("url"))
    if do == "find":
        return do_find(phone, step.get("label"), flag(step, "tap", False))
    if do == "shot":
        return do_shot(phone, step.get("file", "iphone.png"), flag(step, "wake", True))
    if do == "front":
        return do_front(phone)
    if do == "tree":
        return do_tree(phone, step.get("depth", 25))
    if do == "wait":
        try:
            seconds = float(step.get("seconds"))
        except (TypeError, ValueError):
            raise Fail("wait needs seconds")
        if not 0 <= seconds <= STEP_WAIT_MAX:
            raise Fail("wait takes 0 to %d seconds" % STEP_WAIT_MAX)
        time.sleep(seconds)
        return "waited %g s" % seconds
    raise Fail("unknown step — steps are tap, swipe, type, key, launch, kill, open, find, shot, front, tree, wait")


# ─── check: what the phone still needs ───────────────────────────────────

# code → what the person does about it; the order is the order to fix them in
MISSING = (
    ("no_phone", "Connect the iPhone to the host with a USB cable and unlock it."),
    ("not_trusted", "Unlock the iPhone and tap Trust when it asks whether to trust this computer (unplug the cable and plug it in again to see the question)."),
    ("developer_mode", "Turn on Developer Mode on the iPhone (Settings › Privacy & Security)."),
    ("passcode", "Turn off the iPhone's passcode (Settings › Touch ID & Passcode or Face ID & Passcode), so it can be unlocked without you."),
    ("no_go_ios", "Install go-ios on the host as %s (see the host setup of the remote-iphone skill)." % tilde(IOS)),
    ("no_wda", "Put a WebDriverAgent signed for this iPhone on the host at %s (see the host setup of the remote-iphone skill)." % tilde(WDA_APP)),
    ("wda_old", "Replace the WebDriverAgent on the host with version 16.15.3 or newer: this one cannot keep its servers on the iPhone's loopback."),
    ("bound_elsewhere", "This iPhone is set up for another assistant or project: release it there first."),
    ("not_set_up", "Press Set up to start WebDriverAgent on the iPhone."),
    ("ios17_tunnel", "The tunnel that iOS 17 and newer need did not come up: unplug the iPhone, plug it in again and unlock it, then press Set up again (if it stays, update go-ios on the host)."),
    ("several_phones", "Several iPhones are attached to the host: leave only the one to use connected, then check again."),
)


def check_phone(asked=""):
    """What the caller's phone still needs, as the object `check --json` prints. Read only: nothing is started.
    A phone of another project gets binding "other" and nothing else: no identifiers."""
    out = {"ready": False, "phone": None, "binding": "unknown", "missing": [], "message": None}
    codes = set()
    host = set()
    if not (os.path.isfile(IOS) and os.access(IOS, os.X_OK)):
        host.add("no_go_ios")
    try:
        wda_bundle()
        if not wda_can_bind_loopback():
            host.add("wda_old")
    except Fail:
        host.add("no_wda")

    def done(*more, with_host=True):
        codes.update(more)
        if with_host:
            codes.update(host)
        out["missing"] = [{"code": c, "text": text} for c, text in MISSING if c in codes]
        return out

    try:
        who = caller()
        bound = bindings()
        u = udid_arg(asked) if asked else ""
    except Fail as e:
        out["message"] = str(e)
        return done()
    try:
        attached = usb_udids()
    except Fail as e:
        out["message"] = str(e)
        return done("no_phone")
    if not u:
        found = candidates(who, attached, bound)
        if len(found) > 1:
            return done("several_phones")
        if not found:
            if not attached:
                return done("no_phone")
            out["binding"] = "other"  # every attached phone belongs to another project
            return done("bound_elsewhere", with_host=False)
        u = found[0]
    allowed = bound.get(u) or []
    if who and allowed and who not in allowed:
        out["binding"] = "other"
        return done("bound_elsewhere", with_host=False)
    out["binding"] = "this" if allowed else "none"
    if u not in attached:
        return done("no_phone")
    try:
        if not usb_paired(u):
            return done("not_trusted")
    except OSError:
        pass  # usbmuxd did not say: go-ios's answer below decides
    st = read_state(u)
    out["ready"] = st.get("udid") == u and (not who or who in allowed) and Phone(u).ready(3)
    if not out["ready"]:
        codes.add("not_set_up")
        if st.get("udid") == u and st.get("health") in ("down", "recovering", "needs_human") and st.get("reason") and st.get("reason") != "stopped with `down`":
            out["message"] = "the last start: %s" % st["reason"]
    if "no_go_ios" in host:
        return done()
    try:
        info = ios_json("info", "--udid=" + u, timeout=30)
    except Fail as e:
        out["message"] = str(e)
        return done("not_trusted")
    if not isinstance(info, dict) or not info:
        return done("not_trusted")
    version = str(info.get("ProductVersion") or "")
    out["phone"] = {"udid": u, "name": str(info.get("DeviceName") or "iPhone"), "model": str(info.get("ProductType") or ""), "ios": version}
    if info.get("PasswordProtected") is True:
        codes.add("passcode")
    if major(version) >= 16:  # Developer Mode came with iOS 16
        try:
            dev = ios_json("devmode", "get", "--udid=" + u, timeout=30)
        except Fail:
            dev = None
        if isinstance(dev, dict) and dev.get("DeveloperModeEnabled") is False:
            codes.add("developer_mode")
    if major(version) >= 17 and not out["ready"] and st.get("tunnelError"):
        if tunnel_lists(u):  # the tunnel is up now: the saved failure is old news
            update_state(u, tunnelError=None)
        else:
            codes.add("ios17_tunnel")
    return done()


def cmd_check(a):
    """Say what the phone needs (`--json`: one JSON object, the last line of stdout). `--do setup` runs `up` first
    and `--do release` runs `down --release` first; a failure of that step goes into `message`, and the check still
    runs. Exit 0 in every case that is not a crash of this script."""
    message = None
    try:
        migrate()
        with contextlib.redirect_stdout(sys.stderr):  # the step's own output line goes to the log, not into the JSON
            if a.do == "setup":
                cmd_up(argparse.Namespace(udid=a.udid, no_watch=False))
            elif a.do == "release":
                cmd_down(argparse.Namespace(udid=a.udid, release=True))
    except (Fail, OSError) as e:
        message = str(e)
    try:
        out = check_phone(a.udid)
    except (Fail, OSError) as e:
        out = {"ready": False, "phone": None, "binding": "unknown", "missing": [], "message": str(e)}
    if message:
        out["message"] = message if not out["message"] else "%s · %s" % (message, out["message"])
    if a.json:
        print(json.dumps(out, ensure_ascii=False))
        return 0
    phone = out["phone"]
    print("check: %s%s · binding %s" % ("ready" if out["ready"] else "not ready",
                                         " · %s (%s, iOS %s, %s)" % (phone["name"], phone["model"], phone["ios"], phone["udid"]) if phone else "", out["binding"]))
    for m in out["missing"]:
        print("- %s: %s" % (m["code"], m["text"]))
    if out["message"]:
        print("message: %s" % out["message"])
    return 0


# ─── live: the phone's screen as a stream, and inputs from the person ────
#
# stdout carries records [1 byte type][u32 big-endian length][payload]: S = a JSON status, J = one JPEG frame.
# stdin carries one JSON input per line. The text of a "text" input goes to WDA as a JSON value: never to a shell,
# never into a log line.

class Records:
    """The binary records of `live` on stdout; one writer (the main thread), flushed per record."""

    def __init__(self, out):
        self.out = out

    def put(self, kind, payload):
        self.out.write(kind + struct.pack(">I", len(payload)) + payload)
        self.out.flush()

    def status(self, **fields):
        self.put(b"S", json.dumps(fields, ensure_ascii=False).encode("utf-8"))


def live_note(text):
    try:
        sys.stderr.write("iphone live: %s\n" % text)
        sys.stderr.flush()
    except Exception:
        pass


class LivePhone(Phone):
    """The phone for the inputs of `live`: one WDA session is kept between inputs. A verb that runs meanwhile
    replaces it; the input that finds it gone makes a new one (see live_run)."""
    sid = None

    def session(self, front=False):
        if not self.sid:
            self.sid = Phone.session(self)
        return self.sid


class Stream:
    """The bytes of a socket, read with a short timeout: a set `stop` ends a read within a second, and a connection
    that says nothing for LIVE_STALL seconds is broken."""

    def __init__(self, sock, stop):
        self.sock, self.stop, self.buf = sock, stop, bytearray()
        sock.settimeout(1.0)

    def fill(self):
        quiet = 0
        while True:
            if self.stop.is_set():
                raise EOFError("stopped")
            try:
                chunk = self.sock.recv(65536)
            except socket.timeout:
                quiet += 1
                if quiet >= LIVE_STALL:
                    raise OSError("no picture from the phone for %d s" % LIVE_STALL)
                continue
            if not chunk:
                raise OSError("the phone closed the live picture")
            self.buf += chunk
            return

    def line(self, limit=4096):
        while True:
            i = self.buf.find(b"\r\n")
            if i >= 0:
                line = bytes(self.buf[:i])
                del self.buf[:i + 2]
                return line
            if len(self.buf) > limit:
                raise ValueError("the live picture is not MJPEG")
            self.fill()

    def exact(self, n):
        while len(self.buf) < n:
            self.fill()
        data = bytes(self.buf[:n])
        del self.buf[:n]
        return data


def mjpeg_frames(u, stop):
    """The JPEG frames of WDA's live picture server on phone u: port 9100 on the phone, reached through USB like WDA
    itself. WDA sends multipart/x-mixed-replace parts, each with a Content-Length."""
    sock = usbmux_connect(u, MJPEG_PORT)
    try:
        r = Stream(sock, stop)
        sock.sendall(b"GET / HTTP/1.0\r\nHost: 127.0.0.1\r\n\r\n")  # WDA starts to send once the client said something
        first = r.line()
        if not re.match(rb"HTTP/1\.[01] 200\b", first):
            raise OSError("the phone's live picture server answered %r" % first[:60].decode("latin-1"))
        while r.line():
            pass  # the response's header lines
        while True:
            line = r.line()
            while not line:  # the blank lines after the last frame
                line = r.line()
            if not line.startswith(b"--"):
                raise ValueError("the live picture is not MJPEG")
            length = None
            line = r.line()
            while line:
                key, _, value = line.partition(b":")
                if key.strip().lower() == b"content-length":
                    length = int(value.strip())
                line = r.line()
            if length is None or not 0 < length <= FRAME_MAX:
                raise ValueError("a frame of the live picture has no usable length")
            yield r.exact(length)
    finally:
        sock.close()


def jpeg_size(data):
    """(width, height) in pixels from a JPEG's frame header; None when there is none."""
    i, n = 2, len(data)
    while i + 9 <= n:
        if data[i] != 0xFF:
            return None
        marker = data[i + 1]
        if marker == 0xFF:
            i += 1
            continue
        if marker in (0xD8, 0x01) or 0xD0 <= marker <= 0xD7:
            i += 2
            continue
        if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
            h, w = struct.unpack(">HH", data[i + 5:i + 9])
            return w, h
        i += 2 + struct.unpack(">H", data[i + 2:i + 4])[0]
    return None


LIVE_KEYS = {"home": None, "lock": None, "volup": None, "voldown": None, "backspace": "\b", "enter": "\n"}


def live_input(j):
    """One input of `live`, checked: a tuple to run, or None for anything that is not a known input."""
    if not isinstance(j, dict):
        return None
    t = j.get("t")
    try:
        if t == "tap":
            return ("tap", frac(j.get("x"), "x"), frac(j.get("y"), "y"))
        if t == "long":
            return ("long", frac(j.get("x"), "x"), frac(j.get("y"), "y"), millis(j.get("ms", 800), "ms", 300, 5000))
        if t == "swipe":
            return ("swipe", frac(j.get("x1"), "x1"), frac(j.get("y1"), "y1"), frac(j.get("x2"), "x2"), frac(j.get("y2"), "y2"),
                    millis(j.get("ms", 250), "ms", 50, 5000))
    except Fail:
        return None
    if t == "text" and isinstance(j.get("text"), str) and 0 < len(j["text"]) <= 1000:
        return ("text", j["text"])
    if t == "key" and isinstance(j.get("key"), str) and j["key"] in LIVE_KEYS:
        return ("key", j["key"])
    return None


def live_do(phone, item):
    kind = item[0]
    if kind == "tap":
        return do_tap(phone, item[1], item[2])
    if kind == "long":
        return do_tap(phone, item[1], item[2], item[3])
    if kind == "swipe":
        return do_swipe(phone, *item[1:])
    if kind == "text":
        return do_type(phone, item[1])
    if LIVE_KEYS[item[1]] is None:
        return do_key(phone, item[1])
    phone.call("POST", phone.session() + "/wda/keys", {"value": [LIVE_KEYS[item[1]]]}, quiet=True)
    return "pressed " + item[1]


class Lost(Exception):
    """The caller may not use the phone any more: `live` ends."""


def still_bound(u):
    """"" while the caller may still use phone u (the rule of check_project; by hand always), else why not. `live`
    asks before every (re)open of the picture, every LIVE_RECHECK seconds while it streams, and before every input:
    a phone that was released and set up by another project in the meantime is not watched or driven any more."""
    who = caller()
    if not who:
        return ""
    try:
        allowed = bindings().get(u) or []
    except Fail as e:
        return str(e)
    return "" if who in allowed else "the phone is no longer bound to this project — set the phone up again"


def live_run(phone, item):
    """One input, under the phone's `wda` lock like a verb, after the binding is checked under that lock. A session
    that another verb replaced is made again once."""
    with locked("wda", phone.u):
        why = still_bound(phone.u)
        if why:
            raise Lost(why)
        try:
            return live_do(phone, item)
        except Fail as e:
            if "invalid session id" not in str(e):
                raise
            phone.sid = None
            return live_do(phone, item)


def live_inputs(phone, stop, lost):
    """Two threads: one reads stdin (stdin closed ⇒ `stop`), one runs the inputs in order. A failed input writes one
    stderr line; the stream goes on. An input that finds the phone no longer the caller's is not run: its reason goes
    into `lost` and everything stops."""
    todo = queue.Queue(maxsize=LIVE_QUEUE)

    def take(line):
        try:
            item = live_input(json.loads(line))
        except Exception:  # not JSON, or nested too deep
            item = None
        if item is None:
            if line.strip():
                live_note("a line that is not a known input was ignored")
            return
        try:
            todo.put_nowait(item)
        except queue.Full:
            live_note("too many inputs wait: a %s input was dropped" % item[0])

    def read():
        # os.read, not sys.stdin: a thread blocked in a buffered read holds a lock that the end of the process needs
        buf, skipping = b"", False
        try:
            while not stop.is_set():
                chunk = os.read(0, 65536)
                if not chunk:
                    break
                buf += chunk
                while True:
                    i = buf.find(b"\n")
                    if i < 0:
                        if len(buf) > LIVE_LINE_MAX:  # a line that is too long is dropped to its end
                            buf, skipping = b"", True
                        break
                    line, buf = buf[:i], buf[i + 1:]
                    if skipping or len(line) > LIVE_LINE_MAX:
                        skipping = False
                        continue
                    take(line)
        except OSError:
            pass
        finally:
            stop.set()

    def work():
        while not stop.is_set():
            try:
                item = todo.get(timeout=0.5)
            except queue.Empty:
                continue
            try:
                live_run(phone, item)
            except Lost as e:
                live_note("a %s input was not run: %s" % (item[0], e))
                lost.append(str(e))
                stop.set()
                return
            except Exception as e:  # never the input itself in the line: a text input's errors are quiet
                live_note("a %s input failed: %s" % (item[0], str(e)[:300] or type(e).__name__))

    for fn in (read, work):
        threading.Thread(target=fn, daemon=True).start()


def live_start(a, fps, scale, quality):
    """The caller's phone, ready for `live`: bound to the caller, WDA running (started like a verb does it), the
    phone unlocked, WDA's live picture set to this rate, size and quality. Returns the phone and its portrait size."""
    try:
        u = caller_phone(a)
    except NoPhone:
        raise Fail("no phone is set up on this machine — set the phone up first")
    with locked("wda", u):
        st = read_state(u)
        if st.get("udid") != u:
            raise Fail("this phone is not set up on this machine — set the phone up first")
        check_project(u, hint="set the phone up first")
        phone = LivePhone(u)
        if not phone.ready(3):
            if st.get("stopped"):
                raise Fail("WDA is not running on this phone — set the phone up first")
            bring_up(u, wake=False)
        s = phone.session()
        phone.wake(s)
        # global settings of WDA's live picture server; mjpegFixOrientation turns the picture with the app, so the
        # fractions of the picture are the fractions that tap and swipe take
        phone.call("POST", s + "/appium/settings", {"settings": {
            "mjpegServerFramerate": fps, "mjpegScalingFactor": scale, "mjpegServerScreenshotQuality": quality, "mjpegFixOrientation": True}})
        w, h = phone.size(s)
    return phone, min(w, h), max(w, h)


def cmd_live(a):
    """Stream the screen of the caller's phone to stdout and run the inputs from stdin until stdin closes, SIGTERM
    comes, or the picture cannot be opened again for LIVE_GIVE_UP seconds. The process ends with os._exit: its input
    threads may be in the middle of a call, and nothing of theirs needs to finish. The host stops it with SIGTERM to
    its whole process group: what must outlive it (WDA, the watcher, the iOS 17 tunnel) is started in its own session
    by spawn(). The last stderr line says why it ended."""
    stop = threading.Event()

    def on_term(signum, frame):
        stop.set()
        raise SystemExit(0)

    signal.signal(signal.SIGTERM, on_term)
    try:
        code = live(a, stop)
    except SystemExit as e:
        code = e.code if isinstance(e.code, int) else 0
        live_note("stopped: SIGTERM")  # the host keeps the last stderr line as the reason
    except Fail as e:  # from a step this file does not expect to fail here; said like every other failure
        live_note(str(e))
        code = 1
    for f in (sys.stdout, sys.stderr):
        try:
            f.flush()
        except Exception:
            pass
    os._exit(code)


def live(a, stop):
    fps, scale, quality = max(1, min(15, a.fps)), max(25, min(100, a.scale)), max(10, min(90, a.quality))
    out = Records(sys.stdout.buffer)
    try:
        phone, pw, ph = live_start(a, fps, scale, quality)
    except (Fail, OSError) as e:
        live_note(str(e))
        out.status(state="error", reason=str(e))
        return 1
    live_note("streaming %s at %d fps, %d%% size, quality %d" % (phone.u, fps, scale, quality))
    lost = []  # why the caller may not use the phone any more (either thread)

    def gone():
        if not lost:
            why = still_bound(phone.u)
            if why:
                lost.append(why)
        return bool(lost)

    live_inputs(phone, stop, lost)
    shown, last, why, noted, checked = None, time.time(), "", 0.0, time.time()
    try:
        while not stop.is_set() and not gone():  # the binding is checked before every (re)open of the picture
            try:
                for jpeg in mjpeg_frames(phone.u, stop):
                    if not jpeg.startswith(b"\xff\xd8"):
                        continue  # not a JPEG
                    if time.time() - checked >= LIVE_RECHECK:
                        checked = time.time()
                        if gone():
                            break
                    size = jpeg_size(jpeg)
                    want = (ph, pw) if size and size[0] > size[1] else (pw, ph)  # the picture turns with the app
                    if want != shown:
                        out.status(state="live", w=want[0], h=want[1], udid=phone.u)
                        shown = want
                    out.put(b"J", jpeg)
                    last = time.time()
            except EOFError:
                break
            except (OSError, ValueError, http.client.HTTPException) as e:
                why = str(e) or type(e).__name__
            if stop.is_set() or lost:
                break
            if time.time() - last >= LIVE_GIVE_UP:
                reason = "the phone's live picture stopped: %s" % why
                live_note(reason)
                out.status(state="error", reason=reason)
                return 1
            if noted < last:  # one line per break, not one per attempt
                live_note("the live picture broke off (%s): opening it again" % why)
                noted = time.time()
            stop.wait(0.5)
        if lost:
            live_note(lost[0])
            out.status(state="error", reason=lost[0])
            return 1
    except BrokenPipeError:
        pass  # nobody reads stdout any more
    live_note("stopped: the input (stdin) closed" if stop.is_set() else "stopped: nobody reads the picture")
    return 0


# ─── verbs ───────────────────────────────────────────────────────────────

def cmd_up(a):
    """Set up the caller's phone (or --udid): WDA, a session, the watcher; bind it to the caller's project. Safe to
    repeat. One lifecycle change of a phone at a time. Every phone has its own WDA and watcher."""
    u = phone_to_set_up(a)
    with locked("wda", u):
        check_project(u, allow_unbound=True)
        w, h = bring_up(u, watch=not a.no_watch, bind=True)
    print("up: %s · screen %s x %s pt · WDA listens on the phone's loopback and is reached through USB%s" % (
        u, w, h, "" if a.no_watch else " · the watcher restarts WDA when it stops"))
    return 0


def cmd_down(a):
    try:
        u = caller_phone(a)
    except NoPhone:
        print("down: no phone is set up on this machine")
        return 0
    released = ""
    with locked("wda", u):  # the check and the stop are one step: a `down` that waited acts on what is true now
        st = read_state(u)
        if st.get("udid") != u:
            if not (a.release and bindings().get(u)):
                print("down: this phone is not set up on this machine")
                return 0
            check_project(u)  # not set up, still bound: only its project releases it
            release_project(u)
            print("down: the phone was not running · the phone is not bound to a project any more")
            return 0
        # A job stops only a phone that is bound to its project. One more case: its own `up` was killed before it wrote
        # the binding (the state still has setupBy): that project may stop and release what its `up` left.
        who = caller()
        check_project(u, allow_unbound=bool(who) and st.get("setupBy") == who)
        update_state(u, stopped=True)
        stop(u, "watch", *watch_marks(u))
        stop(u, "notes", *notes_marks(u))
        stop(u, "runwda", *runwda_marks(u))
        update_state(u, stopped=True, runwdaUdid=None, setupBy=None, health="down", reason="stopped with `down`", healthSince=int(time.time()))
        if a.release:
            if release_project(u):
                released = " · the phone is not bound to a project any more"
            update_state(u, udid=None, width=None, height=None)  # not set up any more
    print("down: WDA, the watcher and the notification reader are stopped" + released)
    return 0


def cmd_status(a):
    """Everything known about the caller's phone (or --udid), as JSON. A probe that fails becomes an entry under
    `errors`; the rest is still printed. A job of a project the phone is not bound to gets the binding and the
    refusal, and nothing else: no phone identifiers and no state."""
    projects = None  # None = the binding could not be read
    try:
        usb = usb_udids()
    except Fail:
        usb = []
    several = ""
    try:
        bound = bindings()
        try:
            u = caller_phone(a)
        except NoPhone:  # nothing set up: the one attached phone the caller may use
            mine = [x for x in usb if may_use(x)]
            u = mine[0] if len(mine) == 1 else ""
        except Several as e:
            u, several = "", str(e)
        projects = (bound.get(u) or []) if u else []
        if u:
            check_project(u, allow_unbound=True)
    except Fail as e:
        print(json.dumps({"binding": {"projects": projects}, "errors": ["binding: %s" % e]}, indent=1, ensure_ascii=False))
        return 0
    st = read_state(u) if u else {}
    out = {"home": HOME, "goIos": os.path.exists(IOS), "wdaApp": os.path.isdir(WDA_APP), "errors": [], "binding": {"projects": projects}}

    def probe(name, fn):
        try:
            return fn()
        except Exception as e:
            out["errors"].append("%s: %s" % (name, e))
            return None

    found = probe("usb", usb_udids) or []
    if several:
        out["errors"].append("phone: " + several)
    out["attached"] = [x for x in found if may_use(x)]  # phones of other projects are not listed to this caller
    out["udid"] = u
    if u and u in found:
        info = probe("info", lambda: ios_json("info", "--udid=" + u, timeout=30)) or {}
        out["device"] = {k: info.get(k) for k in ("DeviceName", "ProductType", "ProductVersion", "PasswordProtected")}
        dev = probe("devmode", lambda: ios_json("devmode", "get", "--udid=" + u, timeout=30))
        if dev is not None:
            out["developerMode"] = dev
    phone = Phone(u) if u else None
    out["wda"] = "ready" if phone and phone.ready(3) else "down"
    out["watcher"] = "running" if u and is_ours(read_pid(u, "watch"), *watch_marks(u)) else "stopped"
    out["health"] = st.get("health", "unknown")
    if st.get("reason"):
        out["reason"] = st["reason"]
    if out["wda"] == "ready":
        def live():
            with locked("wda", u):
                s = phone.session(front=True)
                out["locked"] = phone.call("GET", "/wda/locked").get("value")
                out["battery"] = phone.call("GET", s + "/wda/batteryInfo").get("value")
                out["frontApp"] = (phone.call("GET", s + "/wda/activeAppInfo").get("value") or {}).get("bundleId")
                out["screen"] = dict(zip(("width", "height"), phone.size(s)))
        probe("wda", live)
    if not out["errors"]:
        del out["errors"]
    print(json.dumps(out, indent=1, ensure_ascii=False))
    return 0


def simple(fn):
    def cmd(a):
        with phone_for(a) as phone:
            print(fn(phone, a))
        return 0
    return cmd


def cmd_run(a):
    """Run the steps of a JSON file in order: {"steps": [...]}, a list, or one step object. Stops at the first step
    that fails."""
    try:
        with open(plain_file(a.file), encoding="utf-8") as f:
            data = json.load(f)
    except OSError as e:
        raise Fail("cannot read %s (%s)" % (a.file, e))
    except ValueError as e:
        raise Fail("%s is not JSON (%s)" % (a.file, e))
    steps = data.get("steps") if isinstance(data, dict) and "steps" in data else data
    if isinstance(steps, dict):
        steps = [steps]
    if not isinstance(steps, list) or not steps:
        raise Fail('%s holds no steps — write {"steps": [{"do": "tap", "x": 0.5, "y": 0.5}]}' % a.file)
    with phone_for(a) as phone:
        for i, step in enumerate(steps, 1):
            try:
                print("%d. %s" % (i, do_step(phone, step)))
            except Fail as e:
                raise Fail("step %d of %d failed: %s" % (i, len(steps), e))
    return 0


# ─── notifications (read while Do Not Disturb is on) ─────────────────────
#
# Do Not Disturb silences banners, so a notification that arrives is not seen on the screen. Three parts read it anyway:
#   notes-daemon  a long-lived process per phone (started by notes-poll, stopped by `down`). It reads the phone's system
#                 log over USB. SpringBoard logs one line for each notification that it saves ("[<bundle id>] Saving
#                 notification <id>: YES"). The line has no text, but it comes at once and needs no touch on the
#                 phone. The daemon appends each one to run/<udid>/arrivals.jsonl with a sequence number `n` (numbers
#                 only grow: a new file starts from the clock in milliseconds, and arrivals.top keeps the highest number
#                 ever written, before the line, so a file made again or restored from an old copy never goes back; a
#                 file replaced under the running daemon gets a gap line before the next arrival), and keeps
#                 the state of the log stream (up / down) in notes-daemon.json. Each time the log flows again (the
#                 daemon started, the phone came back), it first appends a gap line ({"n", "gap": true}): the
#                 notifications saved meanwhile have no arrival. Each poll, and each verb of a job that
#                 drives the phone, renews its lease (the file notes-lease): with no renewal for NOTE_LEASE_S (Studio
#                 gone, the pairing revoked) the daemon ends.
#   notes-poll    a job: starts the daemon when it does not run (or runs an older version), then prints the arrivals
#                 after --since, waiting at most --wait seconds for one. genkiai-assist runs one job at a time, so
#                 Studio stops a waiting poll at once (SIGTERM) when any other job is sent to the host.
#   notes         opens Notification Center on the lock screen and reads the text of every notification there. The
#                 notifications that Do Not Disturb silenced are kept in Notification Center. This verb drives the
#                 screen for some seconds, so Studio runs it only when it holds the phone (its phone lock).
#                 With --clear-file=NAME (a file of the job that holds KEY:N,...; Studio uses it because a command
#                 line is visible to other users of the computer) or --clear=KEY:N,... it first removes the
#                 notifications that Studio recorded already: KEY is the content key that Studio counts by
#                 (note_key), N the copies to remove. A half swipe to the left shows the cell's buttons; the read
#                 taps the one named NOTE_SWIPE_ACTION whose label is "Clear" in the phone's language, only when the
#                 card in that frame still has the key and no system alert came up. The list that it then reads is
#                 the list after the removal. --after=N is the last arrival `n` that Studio has reconciled or holds:
#                 before each swipe and each tap the read looks at arrivals.jsonl, and a file that does not end at N
#                 (a newer arrival, a gap line, numbers that went back, arrivals.top above N) stops the removal (the new card could look
#                 the same as a recorded one; Studio reads it first). Every read with --after reports the newer
#                 arrivals that were logged before its first counted page, up to a gap line (seenArrivals), so
#                 Studio reconciles each arrival once. When the list opens again after a scroll (a missed removal,
#                 a new arrival), it shows its top: the read stops there and is not complete, and the absence of a
#                 card there does not confirm its removal. A read that fails
#                 after a removal still writes notes.json ({"ok": false, "cleared"}): those cards left the phone.
#                 A system alert over the lock screen (an operator's flash SMS) covers the list: the read taps its
#                 close button first and does not read its text. An alert with no close button fails the read.
# The texts are private: notes writes them to the file notes.json in the job's directory (Studio fetches it as the job's
# artifact; a terminal that shows the job's output does not show them), prints only counts, and never puts them on the
# command line or in an error message.

# SpringBoard's line for a notification that is saved for Notification Center (iOS 16).
NOTE_SAVED_RE = re.compile(r"SpringBoard\(UserNotificationsServer\)\[\d+\] <Notice>: \[([A-Za-z0-9._-]{1,155})\] Saving notification ([0-9A-Fa-f-]{4,64}): YES")
# The card that holds the notifications of a Do Not Disturb period, and the marker of a collapsed group of one app.
# Notification Center shows them in the phone's language: the strings are per language.
NOTE_SUMMARY_PREFIXES = ("勿扰模式期间", "勿擾模式期間", "While in Do Not Disturb", "おやすみモード中")
NOTE_GROUPED_MARKS = ("已分组", "已分組", "Grouped", "グループ")
NOTE_ROUNDS = 8           # taps at most on summary cards and collapsed groups, in one read
NOTE_SCROLLS = 6          # scrolls at most down the list, in one read
NOTE_CELLS_MAX = 200      # notifications at most in one read
NOTE_TEXT_MAX = 2000      # characters at most of one notification label
NOTE_OUT_MAX = 200 * 1024  # bytes at most of the JSON that notes prints (before base64)
NOTES_DAEMON_VERSION = "4"  # a daemon of another version is replaced by notes-poll
NOTE_POLL_WAIT_MAX = 300    # seconds at most that notes-poll waits for an arrival
NOTE_LEASE_S = float(os.environ.get("GENKIAI_IPHONE_NOTE_LEASE") or 2 * 3600)  # the daemon ends when nothing renewed its lease for this long
NOTE_BUDGET_S = 55          # seconds that notes may read before it stops reading and puts the phone back (the job has 120)
NOTE_CALL_MAX_S = 15        # seconds at most for one WDA call of notes
NOTE_RESTORE_S = 10         # seconds for each WDA call that puts the phone back
NOTE_ARRIVALS_KEEP = 500    # arrival lines kept when the file is cut back
NOTE_ARRIVALS_MAX = 256 * 1024  # bytes of the arrivals file before it is cut back
# A half swipe to the left on a cell shows its buttons: "Options" and "Clear" (one stacked group: "Clear All", which
# the read never taps). The buttons have this name; the labels are in the phone's language.
NOTE_SWIPE_ACTION = "swipe-action-button-identifier"
NOTE_CLEAR_LABELS = ("清除", "Clear", "消去")
NOTE_KEY_RE = re.compile(r"^[A-Za-z0-9_-]{32}$")
# A system alert over the lock screen (an operator's flash SMS: China Mobile shows one for each SMS from abroad) lies in
# this window and covers Notification Center until it is closed. The read taps its close button (Ethan 2026-11-24).
NOTE_OVERLAY_WINDOW = "SBTransientOverlayWindow"
NOTE_ALERT_CLOSE = ("关闭", "關閉", "Close", "Dismiss", "閉じる")
NOTE_ALERTS_MAX = 3         # alerts at most that one read closes
NOTE_SEEN_MARGIN_MS = 1500  # an arrival logged this long before a tree read is drawn in it (SpringBoard saves, then draws)
NOTE_CLEAR_KEYS_MAX = 40    # keys at most in one --clear
NOTE_CLEAR_MAX = 30         # half swipes at most in one read


def note_parts(label):
    """`App, [grouped,] when, title, body` → a dict. The body can hold ", " itself: everything after the title is the
    body. A label with fewer parts keeps what it has; `label` always holds the whole text."""
    parts = label.split(", ")
    out = {"label": label, "app": parts[0] if parts else "", "when": "", "title": "", "body": ""}
    rest = parts[1:]
    if rest and rest[0] in NOTE_GROUPED_MARKS:
        out["grouped"] = True
        rest = rest[1:]
    if rest:
        out["when"] = rest[0]
    if len(rest) >= 3:
        out["title"] = rest[1]
        out["body"] = ", ".join(rest[2:])
    elif len(rest) == 2:
        out["body"] = rest[1]
    return out


def note_key(label):
    """The content key of one cell: Studio's keyOf (phone-notes.ts) over the app, title and body that notes prints
    (each at most NOTE_TEXT_MAX characters, below Studio's own cut, so both sides hash the same text)."""
    c = note_parts(label[:NOTE_TEXT_MAX])
    digest = hashlib.sha256(("%s\n%s\n%s" % (c["app"], c["title"], c["body"])).encode("utf-8")).digest()
    return base64.urlsafe_b64encode(digest).decode("ascii").rstrip("=")[:32]


def clear_arg(value):
    """`KEY:N,KEY:N` → {key: copies}. An empty value → {}."""
    out = {}
    for part in (value or "").split(","):
        if not part:
            continue
        key, _, n = part.partition(":")
        if not NOTE_KEY_RE.match(key) or not n.isdigit() or not 1 <= int(n) <= NOTE_CELLS_MAX:
            raise Fail("--clear takes KEY:N,... (KEY = 32 characters of A-Z a-z 0-9 _ -, N = 1..%d)" % NOTE_CELLS_MAX)
        out[key] = out.get(key, 0) + int(n)
    if len(out) > NOTE_CLEAR_KEYS_MAX:
        raise Fail("--clear takes at most %d keys" % NOTE_CLEAR_KEYS_MAX)
    return out


NOTE_DEPTH = 18           # Notification Center's cells are 15 levels deep in SpringBoard's tree (iOS 16)


def note_nodes(phone, s, timeout=30):
    """SpringBoard's tree (JSON) → (cells, openers, places, actions, alert). cells: the labels of the notification
    cells, top to bottom. openers: the summary cards and the collapsed groups, each (label, x, y) at its centre in
    points. places: each cell as {label, x, y, w, h, visible, grouped} (its frame in points). actions: the buttons that
    a half swipe showed, each {label, x, y, w, h}. alert: None, or a system alert over the lock screen as
    {"close": (x, y) of its close button, or None when it has none}."""
    phone.call("POST", s + "/appium/settings", {"settings": {"snapshotMaxDepth": NOTE_DEPTH}}, timeout=max(3, min(NOTE_CALL_MAX_S, timeout)))
    tree = phone.call("GET", s + "/source?format=json", timeout=max(5, timeout)).get("value")
    cells, openers, places, actions = [], [], [], []
    alert = {"seen": False, "close": None}

    def frame(node):
        r = node.get("rect") or {}
        try:
            return float(r["x"]), float(r["y"]), float(r["width"]), float(r["height"])
        except (KeyError, TypeError, ValueError):
            return None

    def centre(node):
        f = frame(node)
        return (round(f[0] + f[2] / 2, 1), round(f[1] + f[3] / 2, 1)) if f else None

    def walk(node, depth, overlay=False):
        if not isinstance(node, dict) or depth > NOTE_DEPTH + 2:
            return
        label = node.get("label") if isinstance(node.get("label"), str) else ""
        if node.get("name") == NOTE_OVERLAY_WINDOW:
            overlay = True
        if overlay and label:
            alert["seen"] = True
            if alert["close"] is None and node.get("type") in ("Button", "XCUIElementTypeButton") and (label in NOTE_ALERT_CLOSE or node.get("name") in NOTE_ALERT_CLOSE):
                alert["close"] = centre(node)
        if node.get("name") == "NotificationCell" and label:
            cells.append(label)
            # the grouped mark is the second part, right after the app name: a title or a body that holds the same
            # words comes later in the label, and must not make the reader tap (and so open) that notification
            parts = label.split(", ")
            grouped = len(parts) > 2 and parts[1] in NOTE_GROUPED_MARKS
            if grouped:
                at = centre(node)
                if at:
                    openers.append((label, at[0], at[1]))
            f = frame(node)
            if f:
                places.append({"label": label, "x": f[0], "y": f[1], "w": f[2], "h": f[3], "visible": node.get("isVisible", "1") not in ("0", 0, False), "grouped": grouped})
        elif node.get("name") == NOTE_SWIPE_ACTION and label:
            f = frame(node)
            if f:
                actions.append({"label": label, "x": f[0], "y": f[1], "w": f[2], "h": f[3]})
        elif label and label.startswith(NOTE_SUMMARY_PREFIXES) and ", " in label:
            # the collapsed card lists the senders after its title; the header of an opened card is the title alone
            # (a tap on it would close the card again)
            at = centre(node)
            if at:
                openers.append((label, at[0], at[1]))
        for child in node.get("children") or []:
            walk(child, depth + 1, overlay)

    walk(tree, 0)
    return cells, openers, places, actions, ({"close": alert["close"]} if alert["seen"] else None)


def newer_arrival(u, after):
    """The arrivals of this phone do not end at `after` (the last `n` that Studio knows): a newer arrival (or gap line)
    came, the numbers went back (the file was made again), or the file trails arrivals.top (it was restored under the
    daemon: an arrival in it is missing). Studio cannot reconcile them yet."""
    lines = read_arrivals(u)
    tail = lines[-1]["n"] if lines else 0
    return tail != after or read_arrivals_top(u) > after


def arrivals_watched(u):
    """The notes daemon runs and reads the phone's log (stream up): only then does a new notification show up in the
    arrivals file, so only then may a removal go on."""
    beat = read_json(os.path.join(phone_dir(u), "notes-daemon.json")) or {}
    pid = read_pid(u, "notes")
    return beat.get("stream") == "up" and bool(pid) and is_ours(pid, *notes_marks(u))


def do_notes(phone, clear=None, after=None, progress=None):
    """Read the notifications in Notification Center (lock screen). Returns a dict for JSON. Whatever fails, the phone
    is put back: unlocked when it was unlocked (iOS opens the app that was in front), locked when it was locked.
    clear = {key: copies}: before a page of the list is counted, its cells with these keys are removed (half swipe to
    the left, then the cell's "Clear" button). `cleared` says how many copies of each key went; `clearMissed` the keys
    whose removal failed in this read (it tries each key once more only in the next read).
    `after` = the last arrival `n` that Studio has reconciled or holds. `seenArrivals` = the arrivals after it that were
    logged at least NOTE_SEEN_MARGIN_MS before the tree read of the first counted page (so they are on that page: new
    notifications come at the top), oldest first, without a gap; `seenN` = the last of them (or `after`). Studio
    reconciles them with this read. A newer arrival stops the removal, before a swipe and before a tap
    (`arrivedDuring`); so does a notes daemon that is not running or not reading the phone's log (`unwatched`). `interrupted` = a system alert came up during the read: the list under it was not read, and a
    removal that the alert hid is not counted.
    progress = {"cleared": {}}: the confirmed removals go into it as they happen, so a read that fails later still
    tells Studio what left the phone."""
    started = time.time()
    deadline = started + NOTE_BUDGET_S  # after this, stop reading: the phone is put back before the job's time ends

    def left():
        return deadline - time.time()

    def call(method, path, body=None):
        """A WDA call within the reading budget (each at most NOTE_CALL_MAX_S)."""
        if left() <= 0:
            raise Fail("the read ran out of time")
        return phone.call(method, path, body, timeout=max(3, min(NOTE_CALL_MAX_S, left())))

    # the session as Phone.session() makes it (SpringBoard by default), with the budget on every call
    j = call("POST", "/session", {"capabilities": {"alwaysMatch": {}}})
    sid = j.get("sessionId") or (j.get("value") or {}).get("sessionId")
    if not sid:
        raise Fail("WDA gave no session")
    s = "/session/" + sid
    call("POST", s + "/appium/settings", {"settings": {"defaultActiveApplication": SPRINGBOARD, "waitForIdleTimeout": 0, "animationCoolOffTimeout": 0}})
    was_locked = call("GET", "/wda/locked").get("value") is True
    st = read_state(phone.u)
    w, h = st.get("width"), st.get("height")
    if not w or not h:  # read once per `up`, as Phone.size does
        v = (call("GET", "/wda/screen").get("value") or {}).get("screenSize") or {}
        if not v.get("width") or not v.get("height"):
            raise Fail("WDA gave no screen size")
        w, h = min(v["width"], v["height"]), max(v["width"], v["height"])
    if "LANDSCAPE" in str(call("GET", s + "/orientation").get("value") or "").upper():
        w, h = h, w
    counts, order = {}, []   # label → most copies seen in one read of the tree; labels in the order first seen
    taps = 0
    complete = False
    restored = False
    reopened = False
    alerts = 0
    interrupted = False
    seen = []           # [(n, bundle)]: the arrivals after `after` that are on the first counted page
    page_at = None      # this host's clock just before the tree read that `page` came from
    page_arrivals = []  # the arrival lines at that moment
    mid = round(w / 2, 1)
    want = dict(clear or {})  # key → copies still to remove
    arrived = False
    unwatched = False
    cleared = progress["cleared"] if progress is not None else {}
    missed = {}
    swipes = 0
    opens = 0           # times the list was opened: a reopen shows the top of the list, with its groups closed

    def touch(actions):
        call("POST", s + "/actions", {"actions": [{"type": "pointer", "id": "finger", "parameters": {"pointerType": "touch"}, "actions": actions}]})

    def drag(y1, y2, ms):
        touch([{"type": "pointerMove", "duration": 0, "x": mid, "y": round(h * y1, 1)}, {"type": "pointerDown", "button": 0},
               {"type": "pause", "duration": 80},
               {"type": "pointerMove", "duration": ms, "x": mid, "y": round(h * y2, 1)}, {"type": "pointerUp", "button": 0}])

    def take(labels):
        """Merge one read: a label shown twice in one read is two notifications; a label seen again after a scroll is
        the same one (the pages overlap), so the count is the most copies in any one read."""
        page = {}
        for label in labels:
            page[label] = page.get(label, 0) + 1
        fresh = 0
        for label, n in page.items():
            if label not in counts:
                order.append(label)
                fresh += 1
            counts[label] = max(counts.get(label, 0), n)
        return fresh

    def tap(x, y):
        touch([{"type": "pointerMove", "duration": 0, "x": x, "y": y}, {"type": "pointerDown", "button": 0},
               {"type": "pause", "duration": 50}, {"type": "pointerUp", "button": 0}])

    def slide(x1, x2, y, ms):
        """A sideways swipe with no pause after the touch (a pause first makes iOS treat it as a long press)."""
        touch([{"type": "pointerMove", "duration": 0, "x": round(x1, 1), "y": y}, {"type": "pointerDown", "button": 0},
               {"type": "pointerMove", "duration": ms, "x": round(x2, 1), "y": y}, {"type": "pointerUp", "button": 0}])

    def read_page():
        nonlocal page_at, page_arrivals
        page_at = int(time.time() * 1000)
        if after is not None:
            page_arrivals = read_arrivals(phone.u)
        return note_nodes(phone, s, left())

    def open_list():
        nonlocal opens
        # the lock screen with the screen on: lock, then the home button wakes the screen without unlocking. WDA's
        # lock does nothing on a phone that is locked already: when its screen was on, the home button unlocks it
        # instead. Then the phone is unlocked here: lock it again (the screen goes off) and press home once more.
        for _ in range(3):
            call("POST", s + "/wda/lock", {})
            time.sleep(0.6)
            call("POST", s + "/wda/pressButton", {"name": "home"})
            time.sleep(0.8)
            if call("GET", "/wda/locked").get("value") is True:
                break
        else:
            raise Fail("the phone did not stay on the lock screen")
        # swipe up from the middle: Notification Center (the earlier notifications) opens over the lock screen
        opens += 1
        drag(0.67, 0.22, 400)
        time.sleep(0.8)

    def clear_page(page, scrolled):
        """Remove the visible cells of this page whose key is still wanted. Returns the page as it is after that.
        scrolled: the page is not the top of the list (a reopened list shows its top, where this card is not)."""
        nonlocal swipes, interrupted, arrived, unwatched
        tried = set()
        while want and swipes < NOTE_CLEAR_MAX and left() > 12 and not page[4] and not arrived and not unwatched:
            if not arrivals_watched(phone.u):
                unwatched = True  # no one reads the phone's log now: a new notification would not show as an arrival
                break
            if newer_arrival(phone.u, after):
                arrived = True  # a notification came that Studio has not read: it could look like a recorded one
                break
            target = None
            for p in page[2]:
                k = note_key(p["label"])
                # a collapsed group would show "Clear All", and a card of a stack lies under another card: only single
                # cells that no other cell overlaps, wholly on the screen
                if want.get(k, 0) > 0 and k not in missed and (k, p["label"], round(p["y"])) not in tried and p["visible"] and not p["grouped"] and p["y"] > 0 and p["y"] + min(p["h"], 60) < h \
                        and not any(q is not p and q["y"] < p["y"] + p["h"] - 1 and p["y"] < q["y"] + q["h"] - 1 for q in page[2]):
                    target = (k, p)
                    break
            if not target:
                break
            k, p = target
            tried.add((k, p["label"], round(p["y"])))
            y = round(p["y"] + min(p["h"], 60) / 2, 1)
            # count by key: the time shown in a label ("现在" → "1分钟前") can change while the cell stays
            before = sum(1 for q in page[2] if note_key(q["label"]) == k)
            slide(p["x"] + p["w"] * 0.9, p["x"] + p["w"] * 0.5, y, 250)
            swipes += 1
            time.sleep(0.8)
            page = read_page()
            if page[4]:
                interrupted = True  # an alert came up: a tap could land on it. Nothing is tapped or counted
                break
            # the buttons of the swiped cell have its frame: buttons of any other frame are not this cell's
            button = next((b for b in page[3] if b["label"] in NOTE_CLEAR_LABELS and abs(b["y"] - p["y"]) <= 2 and abs(b["h"] - p["h"]) <= 2), None)
            if button:
                # the card in that frame must still be this one: when the target left before the swipe (an app took
                # it back), the card under it moves up into its frame and would get the tap
                owner = next((q for q in page[2] if abs(q["y"] - p["y"]) <= 2 and abs(q["h"] - p["h"]) <= 2), None)
                if not owner or note_key(owner["label"]) != k:
                    button = None
            gone = before
            if button and (newer_arrival(phone.u, after) or not arrivals_watched(phone.u)):
                # a notification came during the swipe (or the log is not read now): do not tap; opening the list
                # hides the buttons
                if newer_arrival(phone.u, after):
                    arrived = True
                else:
                    unwatched = True
                open_list()
                page = read_page()
                break
            if button:
                tap(round(button["x"] + button["w"] / 2, 1), round(button["y"] + button["h"] / 2, 1))
                # the cell leaves with an animation: a tree read during it still holds the cell
                for _ in range(3):
                    time.sleep(0.8)
                    page = read_page()
                    gone = sum(1 for q in page[2] if note_key(q["label"]) == k)
                    if gone < before or page[4] or left() < 12:
                        break
                if not page[0] and not page[1] and not page[4]:
                    # the whole list went away (iOS closes it when it empties, or a touch closed it): an empty page
                    # proves nothing, so open the list again. It opens at its top with the groups closed: open them,
                    # then count. After a scroll the card may be further down: unless the list is empty, its absence
                    # at the top proves nothing (not confirmed)
                    page = open_page()
                    if scrolled and (page[0] or page[1]):
                        gone = before
                    else:
                        page = expand(page)
                        gone = sum(1 for q in page[2] if note_key(q["label"]) == k)
            if page[4]:
                interrupted = True  # an alert came up: whether the cell went is not known, so it is not counted
                break
            if button and gone < before:
                want[k] -= 1
                if want[k] <= 0:
                    del want[k]
                cleared[k] = cleared.get(k, 0) + 1
                if p["label"] in counts:  # counted on an earlier page: one copy fewer is left
                    counts[p["label"]] = max(0, counts[p["label"]] - 1)
                continue
            missed[k] = missed.get(k, 0) + 1
            # open the list again (this also hides the buttons). Never swipe a cell to the right: on the lock screen
            # that opens the notification's app
            open_list()
            page = read_page()
        return page

    def open_page():
        """Open the list and read it. A system alert over the lock screen is closed first (its text is not read)."""
        nonlocal alerts
        open_list()
        page = read_page()
        while page[4] and alerts < NOTE_ALERTS_MAX:
            if not page[4]["close"]:
                raise Fail("a system alert covers the lock screen and has no close button; Notification Center cannot be read")
            tap(*page[4]["close"])
            alerts += 1
            time.sleep(0.8)
            open_list()
            page = read_page()
        if page[4]:
            raise Fail("system alerts keep covering the lock screen; Notification Center cannot be read")
        return page

    def expand(page):
        """Open the summary cards and the collapsed groups on the page, so that each notification has its own cell."""
        nonlocal taps
        opened = set()
        for _ in range(NOTE_ROUNDS):
            todo = [o for o in page[1] if o[0] not in opened and 0 < o[2] < h]
            if not todo or left() < 10:
                break
            label, x, y = todo[0]
            opened.add(label)
            tap(x, y)
            taps += 1
            time.sleep(0.9)
            page = read_page()
        return page

    try:
        page = open_page()
        if not page[0] and not page[1]:
            # nothing at all: when the swipe did not open the list (a banner on the screen, an animation), a second
            # open shows the cells. An empty list stays empty.
            reopened = True
            page = open_page()
        page = expand(page)
        for scroll in range(NOTE_SCROLLS + 1):
            if want:
                opens_before = opens
                page = clear_page(page, scroll > 0)
                if swipes and not page[0] and not page[1] and not page[4]:
                    # nothing left on the page after the swipes: when iOS closed the list, opening it again shows
                    # what is left. An empty list stays empty.
                    page = open_page()
                if opens != opens_before and not page[4] and (page[0] or page[1]):
                    # the list was opened again (a missed removal, a new arrival, the list closed): it shows its top,
                    # with the groups closed. On the first page: open the groups again and count from here. After a
                    # scroll the pages below were not counted: this read is not complete (Studio keeps their counts).
                    if scroll:
                        break
                    page = expand(page)
            if page[4]:
                interrupted = True  # an alert came up during the read: the list under it was not read (not complete)
                break
            if scroll == 0 and after is not None:
                for line in page_arrivals:
                    if line["n"] <= after:
                        continue
                    if line.get("gap"):
                        break  # notifications may be missing before it: Studio takes the gap from notes-poll
                    at = line.get("at")
                    if not isinstance(at, int) or at > page_at - NOTE_SEEN_MARGIN_MS or len(seen) >= NOTE_CELLS_MAX:
                        break  # this one (and every later one) may not be drawn yet: Studio reconciles it with a later read
                    seen.append((line["n"], str(line.get("bundle") or "")))
            fresh = take(page[0])
            if not fresh:
                complete = True  # the list ended: everything in Notification Center was read
                break
            if scroll == NOTE_SCROLLS or sum(counts.values()) >= NOTE_CELLS_MAX or left() < 10:
                break  # stopped early: Studio keeps the counts of what this read did not see
            drag(0.8, 0.35, 350)
            time.sleep(0.7)
            page = read_page()
        # the counts hold only while the list was on the lock screen: a touch that opened an app (or unlocked the
        # phone) leaves a page with no cells, which is not an empty list
        if phone.call("GET", "/wda/locked", timeout=NOTE_RESTORE_S).get("value") is not True:  # outside the reading budget
            raise Fail("the read left the lock screen (a touch opened the phone); nothing from it is used")
    finally:
        # restoring has its own time (outside the reading budget): two tries of NOTE_RESTORE_S; the result says whether
        # it worked (Studio reports a phone left locked)
        for _ in range(2):
            try:
                phone.call("POST", s + ("/wda/lock" if was_locked else "/wda/unlock"), {}, timeout=NOTE_RESTORE_S)
                restored = phone.call("GET", "/wda/locked", timeout=NOTE_RESTORE_S).get("value") is was_locked
            except Fail:
                restored = False
            if restored:
                break
    cells, size, cut = [], 0, False
    for label in order:
        for _ in range(counts[label]):
            cell = note_parts(label[:NOTE_TEXT_MAX])
            size += len(json.dumps(cell, ensure_ascii=False).encode("utf-8"))
            if len(cells) >= NOTE_CELLS_MAX or size > NOTE_OUT_MAX:
                cut = True
                break
            cells.append(cell)
        if cut:
            break
    return {"ok": True, "cells": cells, "cut": cut, "complete": complete and not cut, "restored": restored, "taps": taps, "wasLocked": was_locked,
            "reopened": reopened, "alerts": alerts, "interrupted": interrupted, "arrivedDuring": arrived, "unwatched": unwatched,
            "seenN": (seen[-1][0] if seen else after), "seenArrivals": [{"n": n, "bundle": b} for n, b in seen], "cleared": cleared, "clearMissed": missed, "swipes": swipes, "ms": int((time.time() - started) * 1000)}


def cmd_notes(a):
    # a stop (the job's timeout, Studio, genkiai-assist) ends the read through do_notes' `finally`: the phone is put back
    def stop(signum, frame):
        raise Fail("stopped")

    signal.signal(signal.SIGTERM, stop)
    if a.clear and a.clear_file:
        raise Fail("give --clear or --clear-file, not both")
    if a.clear_file:
        # Studio sends the keys in a file of the job: content keys on a command line are visible to other users of
        # this computer (ps)
        try:
            with open(plain_file(a.clear_file), encoding="utf-8") as f:
                clear = clear_arg(f.read(64 * 1024).strip())
        except OSError as e:
            raise Fail("cannot read --clear-file (%s)" % e.strerror)
    else:
        clear = clear_arg(a.clear)
    after = None
    if a.after != "":
        if not re.match(r"^-?\d{1,15}$", a.after):
            raise Fail("--after takes the last arrival n (a whole number)")
        after = int(a.after)
    if clear and after is None:
        raise Fail("--clear needs --after (the last arrival Studio knows)")
    out = plain_file(a.out)
    progress = {"cleared": {}}

    def write(result):
        tmp = out + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(result, f, ensure_ascii=False)
        os.replace(tmp, out)

    try:
        with phone_for(a) as phone:
            result = do_notes(phone, clear, after, progress)
    except Fail as e:
        if progress["cleared"]:
            # the read failed after some removals: Studio still takes them off its counts (they left the phone)
            write({"ok": False, "error": str(e)[:300], "cleared": progress["cleared"]})
        raise
    write(result)
    sys.stdout.write(json.dumps({"ok": True, "file": out, "cells": len(result["cells"]), "complete": result["complete"], "restored": result["restored"],
                                 "cleared": sum(result["cleared"].values()), "clearMissed": sum(result["clearMissed"].values()), "ms": result["ms"]}) + "\n")
    return 0


def notes_marks(u):
    return SELF_COPY, "notes-daemon", u


def arrivals_path(u):
    return os.path.join(phone_dir(u), "arrivals.jsonl")


def arrivals_top_path(u):
    """The highest arrival number this phone's daemon ever wrote. It only grows: an arrivals file that is restored from
    an old copy, or a clock set back, cannot make a number that Studio holds come again."""
    return os.path.join(phone_dir(u), "arrivals.top")


def read_arrivals_top(u):
    try:
        with open(arrivals_top_path(u), encoding="utf-8") as f:
            v = f.read(32).strip()
        return int(v) if v.isdigit() else 0
    except OSError:
        return 0


def lease_path(u):
    return os.path.join(phone_dir(u), "notes-lease")


def renew_lease(u):
    """Keep phone u's notes daemon alive: a poll or a job that drives the phone shows that its project still uses it."""
    try:
        with open(lease_path(u), "a"):
            pass
        os.utime(lease_path(u), None)
    except OSError:
        pass


def read_arrivals(u):
    """The arrival lines of phone u, oldest first (lines that are not JSON are skipped)."""
    out = []
    try:
        with open(arrivals_path(u), encoding="utf-8") as f:
            for line in f:
                try:
                    j = json.loads(line)
                except ValueError:
                    continue
                if isinstance(j, dict) and isinstance(j.get("n"), int):
                    out.append(j)
    except OSError:
        pass
    return out


def cmd_notes_daemon(a):
    """(started by notes-poll) Append a line to run/<udid>/arrivals.jsonl for each notification the phone saves."""
    u = udid_arg(a.udid) if a.udid else ""
    if not u:
        raise Fail("notes-daemon needs --udid")
    path = arrivals_path(u)
    old = read_arrivals(u)
    # numbers only grow: go on from the highest of the file, the highest ever written (arrivals.top) and, for a new
    # file, the clock in milliseconds. A file made again or restored from an old copy never reuses a number Studio holds
    n = max(old[-1]["n"] if old else int(time.time() * 1000), read_arrivals_top(u))
    top_path = arrivals_top_path(u)

    def note_top():
        try:
            with open(top_path + ".tmp", "w", encoding="utf-8") as f:
                f.write(str(n))
            os.replace(top_path + ".tmp", top_path)
        except OSError:
            pass

    def write_line(entry):
        """The next number: arrivals.top first (a number in the file is never above it), then the line."""
        nonlocal n
        n += 1
        note_top()
        with open(path, "a", encoding="utf-8") as f:
            f.write(json.dumps(dict({"n": n}, **entry)) + "\n")
    beat_path = os.path.join(phone_dir(u), "notes-daemon.json")
    born = int(time.time())

    def beat(stream, error=""):
        write_json(beat_path, {"version": NOTES_DAEMON_VERSION, "pid": os.getpid(), "startedAt": born, "stream": stream, "since": int(time.time()), "error": error[:200]})

    beat("starting")
    stopping = threading.Event()
    child = [None]

    def stop(signum, frame):
        stopping.set()
        if child[0] is not None and child[0].poll() is None:
            child[0].terminate()

    def lease_watch():
        # no poll renewed the lease for NOTE_LEASE_S (Studio stopped asking, the pairing was revoked): end
        while not stopping.wait(min(30.0, max(1.0, NOTE_LEASE_S / 2))):
            try:
                age = time.time() - os.path.getmtime(lease_path(u))
            except OSError:
                age = NOTE_LEASE_S + 1
            if age > NOTE_LEASE_S:
                sys.stderr.write("%s notes-daemon: no poll for %d s; ending\n" % (time.strftime("%Y-%m-%d %H:%M:%S"), int(age)))
                sys.stderr.flush()
                stop(None, None)

    signal.signal(signal.SIGTERM, stop)
    threading.Thread(target=lease_watch, daemon=True).start()
    gap = 5
    while not stopping.is_set():
        started = time.time()
        proc = subprocess.Popen([IOS, "syslog", "--udid=" + u], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        child[0] = proc
        live = False
        for raw in proc.stdout:
            if not live:
                # the log flows (the daemon started, or the phone came back): notifications saved while no one read
                # the log have no arrival. A gap line says so: Studio treats it as an arrival of an unknown app (no
                # removal until a read after it), and a removal in progress stops at it like at any newer arrival.
                # Only when lines come: a phone that is away makes go-ios end at once, every minute.
                live = True
                write_line({"gap": True, "at": int(time.time() * 1000)})
                beat("up")
            line = raw.decode("utf-8", "replace")
            try:
                j = json.loads(line)
                msg = j.get("msg", "") if isinstance(j, dict) else ""
            except ValueError:
                msg = line
            m = NOTE_SAVED_RE.search(msg)
            if not m:
                continue
            now = read_arrivals(u)
            if (now[-1]["n"] if now else 0) != n:
                # the file does not end at the last number written: it was replaced or restored under the daemon, and
                # arrivals in it are missing. A gap line first (Studio treats it as an arrival of an unknown app)
                write_line({"gap": True, "at": int(time.time() * 1000)})
            write_line({"bundle": m.group(1), "id": m.group(2), "at": int(time.time() * 1000)})
            try:
                if os.path.getsize(path) > NOTE_ARRIVALS_MAX:
                    keep = read_arrivals(u)[-NOTE_ARRIVALS_KEEP:]
                    tmp = path + ".tmp"
                    with open(tmp, "w", encoding="utf-8") as f:
                        f.write("".join(json.dumps(x) + "\n" for x in keep))
                    os.replace(tmp, path)
            except OSError:
                pass
        proc.wait()
        if stopping.is_set():
            break
        # the log ended: the phone was unplugged, or go-ios stopped. Try again, less often while it keeps failing.
        gap = 5 if time.time() - started > 60 else min(60, gap * 2)
        beat("down", "the system log ended (exit %s)" % proc.returncode)
        sys.stderr.write("%s notes-daemon: the system log ended (exit %s); again in %d s\n" % (time.strftime("%Y-%m-%d %H:%M:%S"), proc.returncode, gap))
        sys.stderr.flush()
        stopping.wait(gap)
    return 0


def ensure_notes_daemon(u):
    """Start phone u's notes daemon when it does not run, or runs another version. True when it was started now."""
    beat = read_json(os.path.join(phone_dir(u), "notes-daemon.json")) or {}
    if is_ours(read_pid(u, "notes"), *notes_marks(u)) and beat.get("version") == NOTES_DAEMON_VERSION:
        return False
    try:
        self_copy()
    except OSError as e:
        raise Fail("cannot start the notification reader: its copy under %s cannot be written (%s)" % (RUN, e))
    stop(u, "notes", *notes_marks(u))
    try:
        spawn(u, "notes", [sys.executable, SELF_COPY, "--udid", u, "notes-daemon"], env=machine_env())
    except OSError as e:
        raise Fail("cannot start the notification reader (%s)" % e)
    return True


def cmd_notes_poll(a):
    """Print {"ok", "arrivals", "next", "started"} on one line: the arrivals after --since (at most 200), waiting at
    most --wait seconds for one. --since -1 prints no arrivals, only `next` (where to start). SIGTERM ends the wait."""
    u = caller_phone(a)
    with locked("wda", u):  # the same lock as `down`: a poll that waited for it sees the stop
        st = read_state(u)
        if st.get("udid") != u:
            raise not_set_up(a, u)
        check_project(u)
        if st.get("stopped"):
            raise Fail("the phone was stopped with `down` — notifications are not read until `up` runs again")
        renew_lease(u)
        started = ensure_notes_daemon(u)
    since = int(a.since)
    deadline = time.time() + max(0.0, min(float(NOTE_POLL_WAIT_MAX), float(a.wait)))
    ended = threading.Event()
    signal.signal(signal.SIGTERM, lambda signum, frame: ended.set())
    while True:
        lines = read_arrivals(u)
        top = lines[-1]["n"] if lines else 0
        if since < 0 or since > top:  # first poll, or the file was removed: start from here
            found, since = [], top
        else:
            found = [x for x in lines if x["n"] > since][:200]
        if found or time.time() >= deadline or ended.is_set():
            break
        ended.wait(0.25)
    nxt = found[-1]["n"] if found else since
    arrivals = [dict({"n": x["n"], "bundle": str(x.get("bundle", ""))[:155], "id": str(x.get("id", ""))[:64], "at": x.get("at")}, **({"gap": True} if x.get("gap") else {})) for x in found]
    beat = read_json(os.path.join(phone_dir(u), "notes-daemon.json")) or {}
    stream = beat.get("stream") if beat.get("stream") in ("up", "down", "starting") else "starting"
    out = {"ok": True, "arrivals": arrivals, "next": nxt, "started": started, "stream": stream}
    if stream == "down" and beat.get("error"):
        out["streamError"] = str(beat.get("error"))[:200]
    sys.stdout.write(json.dumps(out) + "\n")
    return 0


def cmd_apps(a):
    u = caller_phone(a)
    if read_state(u).get("udid") != u:
        raise not_set_up(a, u)
    check_project(u)
    if u not in usb_udids():  # go-ios would also reach a phone that is only paired over Wi-Fi
        raise Fail("this phone is not attached to this machine by USB (cable, and tap Trust on the phone)")
    apps = ios_json("apps", "--udid=" + u, timeout=90)  # user apps
    if not isinstance(apps, list):
        raise Fail("go-ios gave no app list")
    for app in sorted(apps, key=lambda x: str(x.get("CFBundleDisplayName") or x.get("CFBundleName") or "")):
        print("%s\t%s" % (app.get("CFBundleIdentifier"), app.get("CFBundleDisplayName") or app.get("CFBundleName") or ""))
    return 0


def main(argv):
    p = argparse.ArgumentParser(prog="iphone.py", description="Drive the iPhones attached to this machine by USB (skill remote-iphone).")
    p.add_argument("--udid", default="", help="the phone, when several are set up (also after the verb)")
    sub = p.add_subparsers(dest="verb")
    sub.required = True

    def verb(name, fn, text):
        sp = sub.add_parser(name, help=text)
        sp.set_defaults(fn=fn)
        # its own dest: a sub-parser's default would overwrite a --udid given before the verb
        sp.add_argument("--udid", dest="verb_udid", default="", help="the phone, when several are set up")
        return sp

    sp = verb("up", cmd_up, "mount the image, start WDA and the watcher of the phone (safe to repeat)")
    sp.add_argument("--no-watch", action="store_true", help="do not start the watcher")
    sp = verb("down", cmd_down, "stop the phone's WDA and watcher")
    sp.add_argument("--release", action="store_true", help="also unbind the phone from its project")
    verb("status", cmd_status, "phone, WDA and watcher state as JSON")
    sp = verb("check", cmd_check, "what the phone still needs; --do setup / release first")
    sp.add_argument("--json", action="store_true", help="one JSON object on the last line of stdout")
    sp.add_argument("--do", choices=("setup", "release"), default="", help="run `up` (setup) or `down --release` (release) first")
    sp = verb("live", cmd_live, "stream the screen (binary records on stdout) and run inputs from stdin (JSON lines)")
    sp.add_argument("--fps", type=int, default=8, help="frames per second, 1 to 15")
    sp.add_argument("--scale", type=int, default=50, help="picture size in percent of the screen, 25 to 100")
    sp.add_argument("--quality", type=int, default=45, help="JPEG quality, 10 to 90")
    sp = verb("run", cmd_run, "run the steps of a JSON file (the way to pass labels, text and URLs)")
    sp.add_argument("file")
    sp = verb("shot", simple(lambda ph, a: do_shot(ph, a.file, not a.no_wake)), "save a screenshot (PNG)")
    sp.add_argument("file", nargs="?", default="iphone.png")
    sp.add_argument("--no-wake", action="store_true", help="do not unlock first (to see the lock screen)")
    sp = verb("tap", simple(lambda ph, a: do_tap(ph, a.x, a.y, a.ms)), "tap at x y (fractions 0..1)")
    sp.add_argument("x")
    sp.add_argument("y")
    sp.add_argument("--ms", default="50", help="hold time; 800 or more is a long press")
    sp = verb("swipe", simple(lambda ph, a: do_swipe(ph, a.x1, a.y1, a.x2, a.y2, a.ms)), "drag from x1 y1 to x2 y2 (fractions 0..1)")
    for n in ("x1", "y1", "x2", "y2"):
        sp.add_argument(n)
    sp.add_argument("--ms", default="250", help="duration of the move")
    sp = verb("key", simple(lambda ph, a: do_key(ph, a.name)), "press a button")
    sp.add_argument("name", choices=list(KEYS))
    sp = verb("launch", simple(lambda ph, a: do_launch(ph, a.bundle)), "open an app by bundle id")
    sp.add_argument("bundle")
    sp = verb("kill", simple(lambda ph, a: do_kill(ph, a.bundle)), "end an app by bundle id")
    sp.add_argument("bundle")
    verb("apps", cmd_apps, "list installed user apps (bundle id, name)")
    verb("front", simple(lambda ph, a: do_front(ph)), "the app in front")
    sp = verb("tree", simple(lambda ph, a: do_tree(ph, a.depth)), "the front app's elements as text (slow: 5 s or more)")
    sp.add_argument("--depth", default="25")
    verb("watch", cmd_watch, "(started by `up`) keep the phone's WDA running")
    sp = verb("notes", cmd_notes, "read the notifications in Notification Center into a JSON file (drives the screen; Studio runs it)")
    sp.add_argument("--out", default="notes.json", help="the file for the result, in the job's directory")
    sp.add_argument("--clear", default="", help="KEY:N,... — first remove N copies of each recorded notification (KEY = Studio's content key)")
    sp.add_argument("--clear-file", default="", help="a file in the working directory that holds the --clear value (Studio uses this)")
    sp.add_argument("--after", default="", help="the last arrival n that Studio has reconciled or holds: newer arrivals drawn before the first page are reported (seenArrivals); with --clear a newer arrival stops the removal")
    sp = verb("notes-poll", cmd_notes_poll, "the arrivals of notifications after --since, waiting up to --wait s (JSON; Studio runs it)")
    sp.add_argument("--since", default="-1", help="the `next` of the last poll; -1 = start from now")
    sp.add_argument("--wait", default="0", help="seconds to wait for an arrival (at most 25)")
    verb("notes-daemon", cmd_notes_daemon, "(started by notes-poll) record each notification the phone saves")
    a = p.parse_args(argv)
    a.udid = a.verb_udid or a.udid
    try:
        if a.fn is not cmd_check:  # check moves the layout itself: its failure goes into the JSON
            migrate()
        return a.fn(a)
    except Fail as e:
        sys.stderr.write("iphone: %s\n" % e)
        return 1
    except OSError as e:  # a file of this home could not be read or written: say which, without a traceback
        sys.stderr.write("iphone: %s\n" % e)
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
