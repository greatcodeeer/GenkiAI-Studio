"""A stand-in Notification Center for iphone.py's `notes` (run by iphone-smoke.mjs: python3 notes-sim.py <dir of iphone.py>).

The real do_notes runs against a fake phone: a list of cells on the lock screen that opens with an upward drag, scrolls
by three cells a page (four show), shows its Clear button after a half swipe to the left and drops a cell when that
button is tapped. Each case prints one JSON line {case, ...} for the smoke to check."""
import json
import sys

sys.path.insert(0, sys.argv[1])
import iphone  # noqa: E402

W, H, PAGE, STEP, TOP, ROW = 375, 667, 4, 3, 100, 100


class Sim:
    def __init__(self, labels, miss=(), withdraw=None, alert_after_swipe=False, arrive_on_swipe=False, unlock_at_end=False, close_on_tap=False):
        self.cells = list(labels)
        self.miss = set(miss)              # labels whose Clear tap does nothing
        self.withdraw = withdraw           # a label the app takes back just before the first swipe
        self.alert_after_swipe = alert_after_swipe
        self.arrive_on_swipe = arrive_on_swipe
        self.unlock_at_end = unlock_at_end
        self.close_on_tap = close_on_tap   # the Clear tap closes the list; the card stays unless it is the last one
        self.opened = False
        self.scroll = 0
        self.swiped = None                 # the label whose buttons show
        self.alert = False
        self.swipes = 0
        self.clear_taps = 0
        self.arrivals = [{"n": 5, "bundle": "com.tencent.xin", "at": 0}]
        self.u = "SIMUDID"

    def visible(self):
        if not self.opened:
            return []
        last = max(0, len(self.cells) - PAGE)
        first = min(self.scroll * STEP, last)
        return [(i, self.cells[i]) for i in range(first, min(first + PAGE, len(self.cells)))]

    def frame_of(self, j):
        return {"x": 10.0, "y": float(TOP + j * ROW), "w": 355.0, "h": 90.0}

    def nodes(self, phone, s, timeout=30):
        vis = self.visible()
        places = [dict(self.frame_of(j), label=lab, visible=True, grouped=False) for j, (_, lab) in enumerate(vis)]
        actions = []
        if self.swiped is not None:
            for j, (_, lab) in enumerate(vis):
                if lab == self.swiped:
                    f = self.frame_of(j)
                    actions = [{"label": "选项", "x": 200.0, "y": f["y"], "w": 80.0, "h": f["h"]}, {"label": "清除", "x": 285.0, "y": f["y"], "w": 80.0, "h": f["h"]}]
        return [lab for _, lab in vis], [], places, actions, ({"close": (187.0, 400.0)} if self.alert else None)

    def call(self, method, path, body=None, timeout=None):
        if path == "/session":
            return {"sessionId": "S"}
        if path.endswith("/appium/settings") or path.endswith("/wda/unlock"):
            return {}
        if path == "/wda/locked":
            return {"value": not (self.unlock_at_end and self.clear_taps > 0)}
        if path.endswith("/orientation"):
            return {"value": "PORTRAIT"}
        if path.endswith("/wda/lock"):
            self.opened, self.scroll, self.swiped = False, 0, None
            return {}
        if path.endswith("/wda/pressButton"):
            return {}
        if path.endswith("/actions"):
            self.touch(body["actions"][0]["actions"])
            return {}
        raise iphone.Fail("sim: no answer for %s %s" % (method, path))

    def touch(self, acts):
        moves = [a for a in acts if a["type"] == "pointerMove"]
        x1, y1, x2, y2 = moves[0]["x"], moves[0]["y"], moves[-1]["x"], moves[-1]["y"]
        if len(moves) == 1:  # a tap
            if self.alert:
                self.alert = False
                return
            if self.swiped is not None and x1 >= 285:
                self.clear_taps += 1
                if self.close_on_tap:
                    self.opened = False
                elif self.swiped not in self.miss:
                    self.cells.remove(self.swiped)
            self.swiped = None
            return
        if abs(x2 - x1) > abs(y2 - y1):  # a sideways swipe on a cell
            if self.withdraw and self.withdraw in self.cells:
                self.cells.remove(self.withdraw)
                self.withdraw = None
            self.swipes += 1
            vis = self.visible()
            j = int((y1 - TOP) // ROW)
            self.swiped = vis[j][1] if 0 <= j < len(vis) else None
            if self.alert_after_swipe:
                self.alert = True
            if self.arrive_on_swipe:
                self.arrivals.append({"n": self.arrivals[-1]["n"] + 1, "bundle": "com.tencent.xin", "at": 0})
            return
        if y1 > y2 and y1 < H * 0.7:  # drag(0.67, 0.22): open the list
            self.opened, self.scroll = True, 0
        elif y1 > y2:  # drag(0.8, 0.35): scroll down
            self.scroll += 1


def run(case, sim, clear, after=5, arrivals=None):
    iphone.note_nodes = sim.nodes
    iphone.read_state = lambda u: {"width": W, "height": H}
    iphone.read_arrivals = lambda u: arrivals if arrivals is not None else sim.arrivals
    iphone.arrivals_watched = lambda u: True
    iphone.read_arrivals_top = lambda u: 0  # no arrivals.top here: the file alone says where the arrivals end
    iphone.time.sleep = lambda s: None
    progress = {"cleared": {}}
    out = {"case": case}
    try:
        r = iphone.do_notes(sim, clear, after, progress)
        out.update({k: r[k] for k in ("complete", "cleared", "clearMissed", "interrupted", "arrivedDuring", "seenN", "seenArrivals")})
        out["cells"] = [c["title"] for c in r["cells"]]
    except iphone.Fail as e:
        out["fail"] = str(e)
    out["progress"] = progress["cleared"]
    out["left"] = [iphone.note_parts(x)["title"] for x in sim.cells]
    out["clearTaps"] = sim.clear_taps
    print(json.dumps(out, ensure_ascii=False))


def wx(t):
    return "微信, 现在, %s, 内容%s" % (t, t)


TEN = [wx(c) for c in "ABCDEFGHIJ"]
key = lambda label: iphone.note_key(label)  # noqa: E731

# G1: the removal of F (on the second page) misses: the list opens again at its top. The read must not say complete.
run("miss-scrolled", Sim(TEN, miss={wx("F")}), {key(wx("F")): 1})
# the same removal works: no reopen, the read goes on to the end and is complete
run("clear-scrolled", Sim(TEN), {key(wx("F")): 1})
# G1 on the first page: a miss reopens the list at its top; the read counts from there and is complete
run("miss-first", Sim(TEN[:3], miss={wx("B")}), {key(wx("B")): 1})
# R7: the Clear tap on the second page closes the list and the card stays: the list opens at its top, where F is not;
# that must not confirm the removal
run("closed-scrolled", Sim(TEN, close_on_tap=True), {key(wx("F")): 1})
# on the first page the list that opens again shows the card when it is still there: not confirmed, the read is complete
run("closed-first", Sim(TEN[:3], close_on_tap=True), {key(wx("B")): 1})
# a newer arrival during the removal on the second page: stop, the read is not complete
run("arrive-scrolled", Sim(TEN, arrive_on_swipe=True), {key(wx("F")): 1})
# G8: B is taken back just before the swipe; C moves up into its frame and must not get the tap
run("withdrawn", Sim(TEN[:4], withdraw=wx("B")), {key(wx("B")): 1})
# G9: an alert comes up after the swipe: no tap, the read is interrupted
run("alert", Sim(TEN[:4], alert_after_swipe=True), {key(wx("B")): 1})
# G12: a removal is confirmed, then the read fails (it left the lock screen): progress keeps the removal
run("fail-after", Sim(TEN[:4], unlock_at_end=True), {key(wx("B")): 1})
# seenArrivals stop at a gap line (Studio takes the gap from notes-poll)
run("seen-gap", Sim(TEN[:3]), None, after=5, arrivals=[{"n": 5, "bundle": "x", "at": 0}, {"n": 6, "bundle": "com.tencent.xin", "at": 0}, {"n": 7, "gap": True, "at": 0}, {"n": 8, "bundle": "com.apple.MobileSMS", "at": 0}])
