/**
 * 2026-09-26 发现 (s) · 极简 pty 屏幕缓冲 —— 把 CLI 的**渲染结果**按屏幕格子重建出来再读。
 * 2-8（E11）起住在接入端：setup-token 的令牌就是从这里读出来的，令牌只许在工作机上（account-login.ts 用它；从前在 server/src）。
 *
 * 病灶：Claude Code 的渲染器（2.1.281 本机 / 2.1.282 pioneer 实测）逐帧只重写**变化的格子** —— 词间空格与
 * 「与上一帧同位同字的格子」都用 `ESC[nC` / `ESC[nG` 跳过（击键探针实录：输入框从 "abcdef" 变 "*bcdefg" 时只写
 * `\r ESC[31C ESC[1A * ESC[38G g`）。setup-token 的令牌帧盖在链接 / 贴码帧上时，令牌里恰与旧帧同位同字的格子
 * 被跳过；按字节流剥转义、把横移折成空格的读法（cli-login `stripAnsi`）把令牌切碎 ⇒ 正则认不出 / 认出半截。
 * pioneer 17:35Z 那次：exit 0、gotToken=false、"setup-token finished but no token was printed"。
 *
 * 这里按序列语义落格（光标、横移、擦行、擦屏、滚动、插删行），读的时候按行拼 —— 与渲染器怎么 diff 无关；
 * 序列被 chunk 切半也接得上（pending）。SGR / 模式开关 / OSC 一律忽略（不影响格子里的字）。
 * 输入是 CLI 的输出（不可信）：CSI 的计数一律夹到屏幕尺寸之内（5-2 review：`ESC[200000@` 把 20 万个参数摊进 splice 撑爆栈、`ESC[2000000S` 空转 200 万次）
 * —— 超过屏幕的挪动 / 插删 / 滚动与恰好一屏的效果相同。
 */
export class PtyScreen {
  private grid: string[][];
  private row = 0;
  private col = 0;
  private saved: { row: number; col: number } | null = null;
  /** 上一块末尾没收完的转义序列（下一块接上再解）。 */
  private pending = "";

  constructor(
    readonly rows: number,
    readonly cols: number,
  ) {
    this.grid = Array.from({ length: rows }, () => PtyScreen.blankRow(cols));
  }

  private static blankRow(cols: number): string[] {
    return new Array<string>(cols).fill(" ");
  }

  feed(chunk: string): void {
    const s = this.pending + chunk;
    this.pending = "";
    const n = s.length;
    let i = 0;
    while (i < n) {
      const ch = s[i]!;
      if (ch === "\x1b") {
        const used = this.escape(s, i);
        if (used < 0) {
          const rest = s.slice(i);
          this.pending = rest.length > 8192 ? "" : rest; // 永远收不完的序列不许无限攒
          return;
        }
        i += used;
        continue;
      }
      const code = s.charCodeAt(i);
      if (ch === "\r") this.col = 0;
      else if (ch === "\n") this.lineFeed();
      else if (ch === "\b") this.col = Math.max(0, this.col - 1);
      else if (ch === "\t") this.col = Math.min(this.cols - 1, (this.col | 7) + 1);
      else if (code < 0x20 || code === 0x7f) {
        /* 其它 C0 / DEL（BEL、SI…）：没有格子含义 */
      } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < n) {
        this.put(s.slice(i, i + 2)); // 代理对当一格
        i += 2;
        continue;
      } else this.put(ch);
      i += 1;
    }
  }

  /** 屏幕正文：每行去掉行尾空白，末尾的空行不算。 */
  text(): string {
    const lines = this.grid.map((r) => r.join("").replace(/\s+$/, ""));
    let end = lines.length;
    while (end > 0 && lines[end - 1] === "") end--;
    return lines.slice(0, end).join("\n");
  }

  /** 末尾 n 行非空行（诊断用）。 */
  tailLines(n: number): string[] {
    return this.text()
      .split("\n")
      .filter((l) => l.trim() !== "")
      .slice(-n);
  }

  reset(): void {
    this.grid = Array.from({ length: this.rows }, () => PtyScreen.blankRow(this.cols));
    this.row = 0;
    this.col = 0;
  }

  /** 解一段以 ESC 开头的序列；返回吃掉的字符数，序列不完整返回 -1。 */
  private escape(s: string, i: number): number {
    const next = s[i + 1];
    if (next === undefined) return -1;
    if (next === "[") {
      let j = i + 2;
      while (j < s.length && s.charCodeAt(j) >= 0x30 && s.charCodeAt(j) <= 0x3f) j++;
      while (j < s.length && s.charCodeAt(j) >= 0x20 && s.charCodeAt(j) <= 0x2f) j++;
      if (j >= s.length) return -1;
      const c = s.charCodeAt(j);
      if (c >= 0x40 && c <= 0x7e) this.csi(s.slice(i + 2, j), s[j]!);
      return j - i + 1;
    }
    if (next === "]" || next === "P" || next === "^" || next === "_") {
      // OSC / DCS / PM / APC：到 BEL 或 ST（ESC \）为止
      let j = i + 2;
      while (j < s.length) {
        const c = s[j]!;
        if (c === "\x07") return j - i + 1;
        if (c === "\x1b") {
          if (j + 1 >= s.length) return -1;
          if (s[j + 1] === "\\") return j - i + 2;
        }
        j++;
      }
      return -1;
    }
    if (next === "(" || next === ")" || next === "*" || next === "+" || next === "#" || next === "%") return s.length > i + 2 ? 3 : -1;
    if (next === "7") this.saved = { row: this.row, col: this.col };
    else if (next === "8") this.restore();
    else if (next === "M") this.row = Math.max(0, this.row - 1);
    else if (next === "D") this.lineFeed();
    else if (next === "E") {
      this.lineFeed();
      this.col = 0;
    } else if (next === "c") this.reset();
    return 2; // ESC = / ESC > / ESC \ 等：两字节吃掉
  }

  private csi(params: string, fin: string): void {
    const lead = params[0];
    if (lead === "?" || lead === ">" || lead === "<" || lead === "=") return; // 私有模式 / 键盘协议开关
    const cap = Math.max(this.rows, this.cols);
    const p = params.split(";").map((x) => (x === "" ? NaN : Math.min(Number(x), cap)));
    const n1 = p[0] ?? NaN;
    const one = Number.isFinite(n1) && n1 > 0 ? n1 : 1;
    const zero = Number.isFinite(n1) ? n1 : 0;
    const n2 = p[1] ?? NaN;
    const two = Number.isFinite(n2) && n2 > 0 ? n2 : 1;
    switch (fin) {
      case "A":
        this.row = Math.max(0, this.row - one);
        break;
      case "B":
        this.row = Math.min(this.rows - 1, this.row + one);
        break;
      case "C":
        this.col = Math.min(this.cols - 1, this.col + one);
        break;
      case "D":
        this.col = Math.max(0, this.col - one);
        break;
      case "E":
        this.row = Math.min(this.rows - 1, this.row + one);
        this.col = 0;
        break;
      case "F":
        this.row = Math.max(0, this.row - one);
        this.col = 0;
        break;
      case "G":
      case "`":
        this.col = this.clampCol(one - 1);
        break;
      case "d":
        this.row = this.clampRow(one - 1);
        break;
      case "H":
      case "f":
        this.row = this.clampRow(one - 1);
        this.col = this.clampCol(two - 1);
        break;
      case "J":
        this.eraseDisplay(zero);
        break;
      case "K":
        this.eraseLine(zero);
        break;
      case "L":
        for (let k = 0; k < one; k++) this.grid.splice(this.row, 0, PtyScreen.blankRow(this.cols));
        this.grid.length = this.rows;
        break;
      case "M":
        this.grid.splice(this.row, one);
        while (this.grid.length < this.rows) this.grid.push(PtyScreen.blankRow(this.cols));
        break;
      case "P": {
        const r = this.grid[this.row]!;
        r.splice(this.col, one);
        while (r.length < this.cols) r.push(" ");
        break;
      }
      case "@": {
        const r = this.grid[this.row]!;
        for (let k = 0; k < one; k++) r.splice(this.col, 0, " ");
        r.length = this.cols;
        break;
      }
      case "X":
        this.grid[this.row]!.fill(" ", this.col, Math.min(this.cols, this.col + one));
        break;
      case "S":
        this.scrollUp(one);
        break;
      case "T":
        for (let k = 0; k < one; k++) {
          this.grid.pop();
          this.grid.unshift(PtyScreen.blankRow(this.cols));
        }
        break;
      case "s":
        this.saved = { row: this.row, col: this.col };
        break;
      case "u":
        this.restore();
        break;
      default:
        break; // m（SGR）/ h / l / r / t / n / q / c / p …：不改格子
    }
  }

  private clampRow(r: number): number {
    return Math.max(0, Math.min(this.rows - 1, r));
  }

  private clampCol(c: number): number {
    return Math.max(0, Math.min(this.cols - 1, c));
  }

  private restore(): void {
    if (!this.saved) return;
    this.row = this.saved.row;
    this.col = this.saved.col;
  }

  private put(ch: string): void {
    if (this.col >= this.cols) {
      this.col = 0;
      this.lineFeed();
    }
    this.grid[this.row]![this.col] = ch;
    this.col++;
  }

  private lineFeed(): void {
    if (this.row + 1 >= this.rows) this.scrollUp(1);
    else this.row++;
  }

  private scrollUp(n: number): void {
    for (let k = 0; k < n; k++) {
      this.grid.shift();
      this.grid.push(PtyScreen.blankRow(this.cols));
    }
  }

  private eraseLine(mode: number): void {
    const r = this.grid[this.row]!;
    if (mode === 0) r.fill(" ", this.col);
    else if (mode === 1) r.fill(" ", 0, Math.min(this.cols, this.col + 1));
    else r.fill(" ");
  }

  private eraseDisplay(mode: number): void {
    if (mode === 0) {
      this.eraseLine(0);
      for (let k = this.row + 1; k < this.rows; k++) this.grid[k]!.fill(" ");
    } else if (mode === 1) {
      for (let k = 0; k < this.row; k++) this.grid[k]!.fill(" ");
      this.eraseLine(1);
    } else {
      for (const r of this.grid) r.fill(" ");
    }
  }
}
