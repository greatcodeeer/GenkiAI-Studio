"""
pty 中继（接入端协议 §4.1 `stdio:"pty"`，工作包 1-10）—— 接入端**自己带、自己起**的零依赖小脚本。

为什么有它：node 没有内建 pty，而 `claude setup-token` 这类 Ink 界面在 stdout 不是 TTY 时一个字节都不输出（2026-09-26 发现 (p)）。
这里用 python3 标准库的 `pty.fork` 给真命令一个终端，接入端经三根管道跟它说话。Studio 从不请求它：python3 不在接入端的命令表里，
要跑的命令先过 seat.ts 的规则（命令表、席位身份、env 筛子），这里只 exec 规则产出的那一条 argv。

用法（只由 client/agent/src/proc.ts 起，`python3 -I` 隔离模式 —— Studio 的 env 增量改不了中继自己的行为）：
  pty-relay.py <rows> <cols> <echo:0|1> -- <cmd> [args...]

- 子进程侧：窗口先撑到 rows × cols（pty 从非 TTY 的父进程抄不到 winsize ⇒ 0×0，Ink 按 80 列折行会把长链接折断）；echo=0 时关回显
  （贴进去的一次性授权码不回流进输出 / 日志）；SIGPIPE / SIGXFSZ 复位成缺省（python 启动时把它们设成忽略，忽略会跨 exec 遗传给真命令）；
  再 exec 真命令（argv 逐字，不经 shell；fd 3 —— genkiai-seat-run 的 env 块 —— 原样带过 exec）。exec 不成 ⇒ 127（shell 的约定）。
- 父进程侧：stdin 是接入端的**控制流**（帧 = 1 字节类型 + 4 字节大端长度 + 载荷；0 = 键入字节，原样写进 pty；1 = 改窗口，载荷是
  rows / cols 各 2 字节大端），键入的字节写不进终端（写报错，或子进程还活着、pty 从端已经全关）⇒ 给子进程发 SIGHUP（`hang_up`），`HANGUP_GRACE_SECONDS` 后还没退 ⇒ 再发 SIGTERM
  （Antigravity CLI `agy` 1.5.24 等码时不理 SIGHUP，收到 SIGTERM 当场退出）；pty 输出原样抄到 stdout；TERM / INT / HUP 转发给子进程；子进程退出后最多再收 1 s 输出就收口 ——
  攥着 pty 不放的孙进程拖不住我们。接入端整棵树的 TERM / INT / HUP 看得见子进程的组时直接打它、**不打中继**（proc.ts / pty.ts
  `ptyDeliveryTargets`：否则子进程收两次）；这里的转发只服务 `leader` 范围、进程表读不到时的退路、以及外人直接发给中继的信号。
- 退出：子进程正常退出 ⇒ 同一个退出码；死于信号 ⇒ 中继以同一个信号结束自己（先关 core），接入端看到的 exit 与 pipe 会话同形
  （killedBy 的判定不用为 pty 另写一套）。
- 中继自己被 KILL：pty 主端随进程关闭，内核给子进程所在的会话发 SIGHUP —— 真命令不会变成没人管的孤儿。
"""
import fcntl
import os
import pty
import resource
import select
import signal
import struct
import sys
import termios
import time

HEADER = struct.Struct(">BI")
RESIZE = struct.Struct(">HH")
T_DATA = 0
T_RESIZE = 1
DRAIN_SECONDS = 1.0
HANGUP_GRACE_SECONDS = 1.0
READ_CHUNK = 65536
FORWARDED = (signal.SIGTERM, signal.SIGINT, signal.SIGHUP)
SEAT_ENV_FD = 3


def parse_args(argv):
    if len(argv) < 6 or argv[4] != "--":
        sys.stderr.write("usage: pty-relay.py <rows> <cols> <echo:0|1> -- <cmd> [args...]\n")
        sys.exit(2)
    return int(argv[1]), int(argv[2]), argv[3] == "1", argv[5:]


def set_winsize(fd, rows, cols):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def prepare_terminal(rows, cols, echo):
    """子进程侧、exec 之前：此刻 fd 0/1/2 已是 pty 从端。设不上只是少了一项体验，不挡 exec。"""
    try:
        set_winsize(0, rows, cols)
        if not echo:
            attrs = termios.tcgetattr(0)
            attrs[3] &= ~termios.ECHO
            termios.tcsetattr(0, termios.TCSANOW, attrs)
    except (OSError, termios.error):
        pass


def fd_open(fd):
    try:
        os.fstat(fd)
        return True
    except OSError:
        return False


def run_child(rows, cols, echo, argv, keep_env_fd):
    prepare_terminal(rows, cols, echo)
    for sig in (signal.SIGPIPE, signal.SIGXFSZ):
        signal.signal(sig, signal.SIG_DFL)
    if keep_env_fd:
        # 接入端给 genkiai-seat-run 的 env 块放在 fd 3：node 经 dup2 放进来的本来就可继承，这里只是把「它要活过 exec」写实。
        # 只认中继启动时就在的 fd 3（keep_env_fd）—— 不把 python 自己此后开的什么东西误放给真命令。
        os.set_inheritable(SEAT_ENV_FD, True)
    try:
        os.execvp(argv[0], argv)
    except OSError as err:
        os.write(2, ("pty-relay: cannot exec %s: %s\r\n" % (argv[0], err.strerror)).encode("utf-8", "replace"))
    os._exit(127)


def forward_signals(pid):
    def forward(signum, _frame):
        try:
            os.kill(pid, signum)
        except OSError:
            pass

    for sig in FORWARDED:
        signal.signal(sig, forward)


def emit(data):
    """pty 输出 → stdout（阻塞写：接入端停读 = 背压一路传到子进程）。接入端那头没了 ⇒ False，之后的输出丢掉、照样等子进程收尾。"""
    try:
        while data:
            n = os.write(1, data)
            data = data[n:]
        return True
    except OSError:
        return False


def read_pty(master):
    """None = 这一拍没有数据；b"" = 从端全关了（Linux 报 EIO，macOS 报 EOF）。"""
    try:
        return os.read(master, READ_CHUNK)
    except BlockingIOError:
        return None
    except OSError:
        return b""


def read_control():
    """控制流的下一块；读不了（接入端那头关了 / 出错）⇒ b""，此后不再读 stdin（子进程照跑，等它自己收尾或被信号收掉）。"""
    try:
        return os.read(0, READ_CHUNK)
    except OSError:
        return b""


def apply_frames(control, to_pty, master):
    """从控制流缓冲里切出完整的帧逐个执行；半帧留在缓冲里等下一块。不认识的类型跳过（向前兼容）。"""
    while len(control) >= HEADER.size:
        kind, length = HEADER.unpack_from(control)
        end = HEADER.size + length
        if len(control) < end:
            return
        payload = bytes(control[HEADER.size:end])
        del control[:end]
        if kind == T_DATA:
            to_pty.extend(payload)
        elif kind == T_RESIZE and length == RESIZE.size:
            rows, cols = RESIZE.unpack(payload)
            try:
                set_winsize(master, rows, cols)  # 改主端的窗口，内核给前台进程组发 SIGWINCH
            except OSError:
                pass


def flush_to_pty(master, to_pty):
    """主端是非阻塞的：pty 输入缓冲满（macOS 规范模式只有 1 KiB）时剩下的留着，下一拍可写了再写。
    写报错（不是「缓冲满」）⇒ 排着的字节丢掉、回 False。"""
    try:
        n = os.write(master, to_pty)
    except BlockingIOError:
        return True
    except OSError:
        to_pty.clear()
        return False
    del to_pty[:n]
    return True


def hang_up(pid, sig=signal.SIGHUP):
    """键入的字节写不进终端：给子进程发 SIGHUP（终端挂断）。接入端已经把这些字节当作交给了中继，子进程不能接着等一份永远到不了的输入 ——
    它退了，会话按退出收局（登录会话以失败的终局结束）。不理 SIGHUP 的（agy）由 pump 在宽限之后用同一个函数补一发 SIGTERM。"""
    try:
        os.kill(pid, sig)
    except OSError:
        pass


def pump(pid, master):
    """主循环：pty ⇄ 管道，直到子进程退出后 pty 从端全关、或又收满 DRAIN_SECONDS。返回子进程的 wait 状态。
    从端全关时子进程还活着（它关了自己的终端）⇒ 不再读写 pty，接着收控制流、等子进程退出：这时再来的键入同样写不进终端，
    按挂断处理（`hang_up`，宽限之后补 SIGTERM）。这一支只在 Linux 上走得到（从端没人开着 ⇒ 读写主端都报 EIO）；
    macOS 上子进程是会话首进程，它活着时控制终端一直占着从端，主端读不到 EOF、写照常成功。"""
    os.set_blocking(master, False)
    control = bytearray()
    to_pty = bytearray()
    stdin_open = True
    stdout_open = True
    pty_open = True
    status = None
    deadline = 0.0
    hung_up_at = None  # 第一次因写不进终端发 SIGHUP 的时刻；None = 没挂断过
    escalated = False
    while True:
        if status is None:
            done, st = os.waitpid(pid, os.WNOHANG)
            if done == pid:
                status = st
                deadline = time.monotonic() + DRAIN_SECONDS
            elif hung_up_at is not None and not escalated and time.monotonic() - hung_up_at > HANGUP_GRACE_SECONDS:
                hang_up(pid, signal.SIGTERM)
                escalated = True
        if status is not None and (not pty_open or time.monotonic() > deadline):
            return status
        readers = ([master] if pty_open else []) + ([0] if stdin_open else [])
        writers = [master] if pty_open and to_pty and status is None else []
        ready_r, ready_w, _ = select.select(readers, writers, [], 0.2)
        if master in ready_r:
            data = read_pty(master)
            if data == b"":
                pty_open = False
            elif data and stdout_open:
                stdout_open = emit(data)
        if 0 in ready_r:
            chunk = read_control()
            if not chunk:
                stdin_open = False
            else:
                control.extend(chunk)
                apply_frames(control, to_pty, master)
        failed = False
        if not pty_open:
            # 从端没了：排着的和新来的键入都送不到
            failed = bool(to_pty)
            to_pty.clear()
        elif master in ready_w:
            failed = not flush_to_pty(master, to_pty)
        if failed and status is None:
            hang_up(pid)
            if hung_up_at is None:
                hung_up_at = time.monotonic()


def exit_like(status):
    """把子进程的结局原样交给接入端：退出码照抄；死于信号 ⇒ 以同一个信号结束自己（关 core，免得中继自己落一个 core 文件）。"""
    if os.WIFEXITED(status):
        sys.exit(os.WEXITSTATUS(status))
    if not os.WIFSIGNALED(status):
        sys.exit(1)
    sig = os.WTERMSIG(status)
    try:
        resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    except (OSError, ValueError):
        pass
    try:
        signal.signal(sig, signal.SIG_DFL)
    except (OSError, ValueError):
        pass  # SIGKILL / SIGSTOP 设不了处理器，本来就是缺省
    os.kill(os.getpid(), sig)
    sys.exit(128 + sig)  # 信号没能带走自己时的兜底，与 shell 的约定一致


def main():
    rows, cols, echo, argv = parse_args(sys.argv)
    keep_env_fd = fd_open(SEAT_ENV_FD)
    try:
        pid, master = pty.fork()
    except OSError as err:
        sys.stderr.write("pty-relay: cannot allocate a pty: %s\n" % err)
        sys.exit(1)
    if pid == 0:
        run_child(rows, cols, echo, argv, keep_env_fd)
    forward_signals(pid)
    exit_like(pump(pid, master))


if __name__ == "__main__":
    main()
