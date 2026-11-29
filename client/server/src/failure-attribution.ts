/**
 * T171 · CLI 轮失败的**共享归因判据** —— chat-ai / engine mention / staff 席三条路共用同一份。
 * 根因见 AUDIT `a1343c7a`：chat-ai 那行之所以富，是因为**它的生产侧**（chat 自己的流读取器）
 * 把事实挂成了字段；引擎侧 `cli-session.ts` 抛的是裸 Error，事实全拼进 message 字符串。
 * 判据（分类）只能有一处实现，否则两条路的 `category` 迟早漂开、grep 聚出来的数不可用。
 */
import { isCliUsageLimitRejection } from "./cli-usage.js";

export type ChatFailureCategory = "rate_limit" | "spend_limit" | "auth" | "upstream" | "client_error" | "other";

/** 失败类别判别（T112 rubric R1 冻结口径，自 `chat/assistant.ts` 原样迁出）：
 *  429+spend 文案=spend_limit、429 无 spend 文案=rate_limit、401/403=auth、
 *  **5xx=upstream**（T261 · 500/502/503/529… 是上游 API 自身故障，与账号/额度无关 —— 从前
 *  一律归 other，与"抠不到状态码"混成一档，grep 聚不出上游故障；行上已有 `api_error_status`
 *  可区分 529 与其它 5xx，Ethan 拍板只加这一档、不单列 overloaded），
 *  **其余已知状态码=client_error**（T261 grade#1 A2 · 400 请求非法/上下文过长、404 模型不存在、
 *  413 过大…：状态码在手就不许躲进 other），
 *  **other 只留抠不到状态码**（status null）的那一档 —— 否则 grep 聚合时"请求错/上游错"与
 *  "真正的本地未知失败"分不开。文案优先取 result 帧原文。 */
export function categorizeChatFailure(apiErrorStatus: number | null, text: string): ChatFailureCategory {
  if (apiErrorStatus === null) return "other";
  if (apiErrorStatus === 429) return /spend limit/i.test(text) ? "spend_limit" : "rate_limit";
  // 2026-10-25 · 402 = 平台额度（Vercel AI Gateway 的 key 预算）用完：钱的事，不是速率、不是账号
  if (apiErrorStatus === 402) return "spend_limit";
  if (apiErrorStatus === 401 || apiErrorStatus === 403) return "auth";
  if (apiErrorStatus >= 500) return "upstream";
  return "client_error";
}

/** 从错误文本里抠 API 状态码。**引擎那条路唯一的来源** —— `cli-session.ts` 的失败结局是
 *  `new Error("CLI turn errored (…): API Error: 529 Overloaded…")`，状态码只活在字符串里
 *  （item 里「api_error_status（可得时）」说的就是这件事）。抠不到就是 null，不造占位。 */
export function apiErrorStatusFromText(text: string): number | null {
  // T248 · 两种形都认：`API Error: 529 …`（引擎回显 API 错误）与 `CLI turn errored (success, api_error_status=429): …`
  // （cli-session 把 result 帧的结构化 api_error_status 拼进 Error.message 的形——poly-weather 15 连败正是它，此前抠出 null）
  const m = /\bAPI\s+Error:\s*(\d{3})\b/i.exec(text) ?? /\bapi_error_status\s*[=:]\s*(\d{3})\b/i.exec(text);
  return m ? Number(m[1]) : null;
}

/**
 * 引擎 / staff 两条路（错误只有文本、没有结构化字段）的归因。
 *
 * `apiErrorStatus` 是**如实**的：抠不到就 null，绝不为了让分类好看而填一个数。
 * 分类另走一步——账号额度类拒绝在这条路上根本不带 429（CLI 只吐一句
 * "You've hit your monthly spend limit"），所以用既有的 `isCliUsageLimitRejection`
 * 认出它、把 429 **只喂给分类器**。判据仍是上面那一个函数，没有第二套。
 */
export function attributeCliFailure(text: string): { apiErrorStatus: number | null; category: ChatFailureCategory } {
  const apiErrorStatus = apiErrorStatusFromText(text);
  const forCategory = apiErrorStatus ?? (isCliUsageLimitRejection(text) ? 429 : null);
  return { apiErrorStatus, category: categorizeChatFailure(forCategory, text) };
}
