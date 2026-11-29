/**
 * BloubAvatar —— Assistant 头像的 web 渲染层（React SVG）。引擎与动画循环在 `@genkiai-studio/shared/bloub`
 * （移植自 bloub，MIT），这里只把一张 `BotFrame` 拼成 SVG：
 *
 * - 眼睛是 `<mask>` 上的洞（不是叠在上面的白形状），滑到边缘时自动被轮廓裁掉；
 * - 主体下垫一层纸色的同形 path：洞露出的是纸面，而不是画在身后的轨道后半段；
 * - 圆形底盘 = 纸色 + 该 Assistant 颜色的淡染 —— 每只的底色都不同（Ethan 2026-09-08）。
 *
 * `StaffAvatar` 负责把席位处境翻成状态：等人答（notify）> 轮在跑（thinking）> 静息；记忆不可达 ⇒ 困惑表情。
 */
import { useId } from "react";
import { useStaffBusy, useStaffWaiting, type StaffInfo } from "@genkiai-studio/shared";
import {
  avatarExpressionFor,
  avatarOf,
  avatarStateFor,
  BOT_VB,
  BOT_VIEWBOX,
  COLOR_BY_ID,
  dotAttrs,
  NOTIF_BLUE,
  useBotFrame,
  useMoodDrift,
  type ExpressionId,
  type ResolvedAvatar,
  type StateId,
} from "@genkiai-studio/shared/bloub";
import { useI18nState } from "../../i18n.js";

/** 纸色（眼睛的洞露出来的颜色）按主题定：与 `--surface-3` 同族的 hex（粒子深度混色要 hex，CSS 变量不行）。 */
const PAPER = { dark: "#1d222a", light: "#e6ebf1" } as const;

export function BloubAvatar({
  avatar,
  size,
  state = "idle",
  expression,
  animate = true,
  frozenAt,
  fps,
  paper,
  className = "",
  title,
}: {
  avatar: ResolvedAvatar;
  size: number;
  state?: StateId;
  expression?: ExpressionId;
  animate?: boolean;
  frozenAt?: number;
  fps?: number;
  paper?: string;
  className?: string;
  title?: string;
}) {
  const { theme } = useI18nState();
  const background = paper ?? PAPER[theme === "light" ? "light" : "dark"];
  const frame = useBotFrame({ state, shape: avatar.shape, expression: expression ?? avatar.expression, animate, frozenAt, fps });
  const ink = COLOR_BY_ID.get(avatar.color)?.hex ?? "#0a0a0c";
  const uid = useId().replace(/[^a-zA-Z0-9]/g, "");
  const maskId = `bloub-mask-${uid}`;
  const VB = BOT_VB;
  const dots = frame.dots.map((d) => dotAttrs(d, ink, background));
  const dotEls = dots.map((d, i) =>
    d.kind === "path" ? (
      <path key={i} d={d.d} transform={d.transform} fill={d.fill} opacity={d.opacity} />
    ) : (
      <circle key={i} cx={d.cx} cy={d.cy} r={d.r} fill={d.fill} opacity={d.opacity} />
    ),
  );
  return (
    <svg
      className={`bloub ${className}`}
      width={size}
      height={size}
      viewBox={BOT_VIEWBOX}
      role="img"
      aria-label={title}
      data-state={state}
      style={{ flexShrink: 0 }}
    >
      <defs>
        <mask id={maskId} maskUnits="userSpaceOnUse" x={-VB} y={-VB} width={VB * 2} height={VB * 2}>
          <path d={frame.bodyPath} fill="#fff" />
          {frame.eyes.map((eye, i) => (
            <path key={i} d={eye.d} transform={eye.matrix} opacity={eye.alpha} fill="#000" />
          ))}
          {frame.notch && <circle cx={frame.notch.x} cy={frame.notch.y} r={frame.notch.r} fill="#000" />}
        </mask>
        {frame.arcs.map((arc) => (
          <linearGradient key={arc.id} id={`${uid}-${arc.id}`} gradientUnits="userSpaceOnUse" x1={arc.grad.x1} y1={arc.grad.y1} x2={arc.grad.x2} y2={arc.grad.y2}>
            {arc.grad.stops.map((c, i) => (
              <stop key={i} offset={i / (arc.grad.stops.length - 1)} stopColor={c} />
            ))}
          </linearGradient>
        ))}
      </defs>
      {/* 底盘：纸色 + 本席颜色淡染 */}
      <circle r={VB * 0.98} fill={background} />
      <circle r={VB * 0.98} fill={ink} opacity={0.16} />
      {/* 轨道后半段：画在主体之前，被主体遮住 */}
      <g fill="none" strokeLinecap="round">
        {frame.arcs.map((arc) => (
          <path key={`b${arc.id}`} d={arc.back} stroke={`url(#${uid}-${arc.id})`} strokeWidth={arc.width} opacity={arc.opacity} />
        ))}
      </g>
      {frame.dotsBehind && <g>{dotEls}</g>}
      <g opacity={frame.bodyAlpha}>
        <path d={frame.bodyPath} fill={background} />
        <g mask={`url(#${maskId})`}>
          <rect x={-VB} y={-VB} width={VB * 2} height={VB * 2} fill={ink} />
        </g>
      </g>
      {!frame.dotsBehind && <g>{dotEls}</g>}
      {frame.notif && <circle cx={frame.notif.x} cy={frame.notif.y} r={frame.notif.r} fill={NOTIF_BLUE} />}
      <g fill="none" strokeLinecap="round">
        {frame.arcs.map((arc) => (
          <path key={`f${arc.id}`} d={arc.front} stroke={`url(#${uid}-${arc.id})`} strokeWidth={arc.width} opacity={arc.opacity} />
        ))}
      </g>
    </svg>
  );
}

/**
 * 席位 → 处境 → 头像。忙：服务端 `runtime.busy`（任何房）或本房 turn / aiTyping（活跃房）；等：活跃房有 ask 卡。
 * 心情：记忆不可达 ⇒ 困惑（信号，压过一切）；否则在主人挑的静息表情上按本实例的随机节奏漂（`useMoodDrift`，
 * 只在动画中的头像上漂——定格的不漂，所以列表里各只表情各不相同、彼此不同步）。
 */
export function StaffAvatar({ staff, size, animate = true, className = "" }: { staff: StaffInfo; size: number; animate?: boolean; className?: string }) {
  // 2026-09-19 · 忙 / 等的判据收进 shared 的 useStaffBusy·useStaffWaiting（此前 web·iOS 头像各抄一份，
  //   rail 行的状态色是第三、第四处）—— 这里只管把处境翻成表情。
  const busy = useStaffBusy(staff);
  const waiting = useStaffWaiting(staff);
  const av = avatarOf(staff);
  const memoryUnreachable = staff.runtime?.memoryUnreachable === true;
  const state = avatarStateFor({ busy, waiting });
  const drifted = useMoodDrift(av.expression, { enabled: animate && !memoryUnreachable });
  const expression = avatarExpressionFor(drifted, { memoryUnreachable });
  return <BloubAvatar avatar={av} state={state} expression={expression} size={size} animate={animate} className={className} title={staff.name} />;
}
