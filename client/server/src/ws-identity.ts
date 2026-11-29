/**
 * 连接的**身份**与**入站生命迹象**（rubric R1/R2）—— 纯函数，供 Hub 调用、供冒烟直跑。
 *
 * 单独一份是为了**可测**：这两件事的正确性只有跑真代码才验得了，而 `ws-hub.ts` 拖着
 * 半个服务端的依赖，冒烟没法直接 import 它。
 *
 * 病灶：断连记录此前的字段只有 `user / cause / code / reason / lifetimeMs / sinceSeenMs / left`。
 * 一天 609 行连接日志，**答不出**「那 175 次从没出声的连接是 web 还是 iOS、是哪一台、
 * 我们最后听到它说的是什么」。Bug#4 查不动不是没人查，是日志里没有能定案的那一列。
 */

/** 身份字段的取值上限与字符集 —— 这些值来自 URL query，是对端可控输入。 */
export const IDENT_MAX = 40;
const IDENT_OK = /^[A-Za-z0-9_.:-]+$/;
/** 取不到 / 不合法时的显式未知值。 */
export const IDENT_UNSPECIFIED = "unspecified";

export interface ClientIdentity {
  /** 客户端实例 id，**由客户端给**且跨重连不变。 */
  clientId: string;
  /** web / ios / android / unspecified */
  platform: string;
}

/**
 * 从 WS 升级请求的 URL 里取客户端身份。
 *
 * 取不到时给 **`"unspecified"`（显式未知）而不是缺字段**：缺字段会让读日志的人以为
 * 「这一列还没上线」，显式未知说明「上报通道在，是这个客户端没说」。
 */
export function parseClientIdentity(rawUrl: string | undefined): ClientIdentity {
  const clean = (v: string | null): string => {
    if (!v) return IDENT_UNSPECIFIED;
    // **超长直接拒，不截断**：截断会把两个共享前 40 字符的 clientId **别名成同一个**，
    // 而 R1 要的恰恰是「唯一对回是哪一台客户端」——别名等于把这条判据打穿。
    if (v.length > IDENT_MAX) return IDENT_UNSPECIFIED;
    return IDENT_OK.test(v) ? v : IDENT_UNSPECIFIED;
  };
  try {
    const q = new URL(rawUrl ?? "/", "http://x").searchParams;
    return { clientId: clean(q.get("clientId")), platform: clean(q.get("platform")) };
  } catch {
    return { clientId: IDENT_UNSPECIFIED, platform: IDENT_UNSPECIFIED };
  }
}

/** 连接上与「入站生命迹象」有关的那几格状态。 */
export interface InboundState {
  lastSeenAt: number;
  /**
   * 曾经收到过任何入站生命迹象。
   *
   * **必须由这条路径置位**，不能在断连时拿 `sinceSeenMs === lifetimeMs` 去推 ——
   * 那两个值分别取 `Date.now()`，实测**相差 1ms**，那样写会让「从没出过声」这一类恒假。
   */
  everSeen: boolean;
  /** 最后一次入站的是什么（协议 `pong` 或帧的 `t`）；`null` = 一次都没有过。 */
  lastInboundType: string | null;
  /**
   * 客户端**应用层心跳** ping 的累计条数与最后一次时刻（T136）。
   *
   * `lastInboundType` 只答得出「最后听到的是什么」，答不出**这条连接到底有没有在发心跳**：
   * 现场那条 `lifetimeMs:79046 + lastInboundType:"sub"` 之所以能定位，全靠最后一帧恰好不是
   * ping —— 换成客户端发过一次 ping 就停，两种形态在日志里长得一模一样。所以「发过几次、
   * 最后一次多久以前」必须是判死类断连的**稳定承诺**，而不是碰运气。
   */
  clientPings: number;
  lastClientPingAt: number | null;
  /**
   * 从建立到断开，客户端**总共**发来过多少入站帧（含协议 pong 与解析失败的字节）。
   *
   * 只有 ping 计数 + `lastInboundType` 仍分不开两条连接：一条只发过 1 个 `sub`、另一条发过
   * 若干非 ping 帧最后也是 `sub` —— 两者 ping 字段与最后一帧类型完全相同，而「这条连接到底
   * 说过多少话」是判死归因的另一半（grade#1 R2）。
   */
  inboundFrames: number;
  lastInboundAt: number | null;
}

/**
 * 造一条**全新连接**的入站账（review#1 F4）。
 *
 * 这些计数器是 `markInbound` 直接 `+= 1` 的对象：字段表一长，任何漏了初始化的字面量都会把它们
 * 变成 `NaN` —— 而 `NaN` 既不抛错也不为假，断言里只要没人正面比对就一路绿着走。所以初值只留
 * **这一处**定义，hub 与冒烟都从这里拿，新增字段时不可能有人漏。
 */
export function freshInboundState(now: number = Date.now()): InboundState {
  return {
    lastSeenAt: now,
    everSeen: false,
    lastInboundType: null,
    lastInboundAt: null,
    clientPings: 0,
    lastClientPingAt: null,
    inboundFrames: 0,
  };
}

/** 记一次入站生命迹象。`now` 可注入，冒烟要造确定的时间线。 */
export function markInbound(ctx: InboundState, type: string, now: number = Date.now()): void {
  ctx.lastSeenAt = now;
  ctx.everSeen = true;
  ctx.lastInboundType = type;
  ctx.lastInboundAt = now;
  ctx.inboundFrames += 1;
  // 应用层 ping 单独记账：它是「客户端心跳还活着吗」的唯一直接证据
  if (type === "ping") {
    ctx.clientPings += 1;
    ctx.lastClientPingAt = now;
  }
}
