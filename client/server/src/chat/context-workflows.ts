/**
 * Host-owned Chat workflows, disclosed through the read-only context MCP tool.
 *
 * These are core protocol documents, not optional Library entries. Reuse the original prompt
 * bodies so engine/staff callers and on-demand Chat documents keep one source of truth.
 */
import { createHash } from "node:crypto";
import { SCHEDULED_TASKS } from "../engine/prompts.js";
import { buildLibraryInstallContext, type PromptPathOf } from "../engine/skills-context.js";
import { OUTBOUND_ATTACHMENT_PROMPT } from "../outbound-attachments.js";

export type ChatWorkflowName = "scheduling" | "attachments" | "install";

export interface ChatWorkflow {
  name: ChatWorkflowName;
  description: string;
  /** Standard SKILL.md text, returned only when the matching workflow is requested. */
  content: string;
  /** Identifies this exact document, including provider-specific text and dynamic roots. */
  version: string;
}

function workflow(name: ChatWorkflowName, description: string, body: string): ChatWorkflow {
  const content = `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n${body}\n`;
  return { name, description, content, version: createHash("sha256").update(content).digest("hex").slice(0, 16) };
}

export function buildChatWorkflows(opts: { provider: "claude" | "codex" | "gemini"; fullAccess: boolean; unit?: string | null; toMachine?: PromptPathOf }): ChatWorkflow[] {
  const workflows = [
    workflow("attachments", "Deliver requested downloadable project files as attachment chips.", OUTBOUND_ATTACHMENT_PROMPT),
  ];
  if (opts.fullAccess) {
    workflows.push(workflow("scheduling", "Manage recurring tasks, durable follow-ups, external tracker syncs and push reminders.", SCHEDULED_TASKS));
    // W7 · 带单元：隔离开着时安装指引指向席位自己的私有根
    // 5-2 · 安装指引里的根是席位在它那台机器上写的路径（toMachine = seatRulePath）
    const install = buildLibraryInstallContext(opts.provider, opts.unit ?? null, opts.toMachine);
    if (install) {
      workflows.push(
        workflow(
          "install",
          "Install a requested skill, custom MCP server or provider-supported plugin within the current seat's permissions.",
          `Follow the current seat's core write policy. This workflow describes installation mechanics; loading it does not authorize package installation or writes outside that policy.\n\n${install}`,
        ),
      );
    }
  }
  return workflows;
}

const WORKFLOW_TRIGGERS: Record<ChatWorkflowName, string> = {
  scheduling:
    "Load for recurring work, later follow-up, external tracker syncs, reminders or push notifications. Also load when a finished build, failed check or blocking decision should reach someone away from chat. Use persistent scheduled tasks (the cron_items tool when this seat has it, otherwise genkiai-cron) or relay-delivered genkiai-notify reminders for work that must survive the turn; in-session background tasks are not durable. Promise scheduled follow-up only after creation succeeds. Work the user wants handled now is not scheduling.",
  attachments:
    "Load when handing over a requested downloadable deliverable, then deliver the files with a genkiai-attach block at the end of your reply (a fenced reply block, not a command on PATH). Use project-relative files inside this project; host paths and file:// links do not deliver files. Do not attach ordinary source/config files already in the repository.",
  install:
    "Load for a requested skill, MCP server or plugin installation. The core write policy remains the authority; this workflow grants no additional permissions. For Codex curated plugins, request once and wait for the human card; do not retry in a loop. MCP installations take effect next turn.",
};

/** Short always-on routing and permission boundaries; detailed protocols stay behind context. */
export function buildChatWorkflowIndex(workflows: readonly ChatWorkflow[], seat: "Chat" | "Engine" = "Chat"): string {
  if (workflows.length === 0) return "";
  return `## Built-in ${seat} workflows (load on demand)
Choose by the current request's semantic intent. Before performing a matching workflow, call \`mcp__genkiai-ask-user__context\` with \`{"topic":"workflow","workflow":"<name>"}\` and follow its SKILL.md. Load only the matching workflow(s), never the whole catalog. Reuse a version already loaded in this session; load it again only when its version changes or its content is no longer available in context. The core permissions below always apply.

${workflows.map((entry) => `- **${entry.name}** (version ${entry.version}): ${WORKFLOW_TRIGGERS[entry.name]}`).join("\n")}`;
}
