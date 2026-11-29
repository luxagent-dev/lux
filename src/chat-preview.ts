import {
  COST_LIMIT_LABEL,
  COST_LIMIT_NOTICE,
  runDuration,
} from "./run-cost-copy.ts";
import type { ChatAgent } from "./chat-run.ts";
import { DEFAULT_MODEL, MODELS, type ModelId } from "./models.ts";
import { EXECUTIONS } from "./execution.ts";

export const slackChatHelp =
  'Use @Lux feed for suggested fixes, @Lux agents for saved agents, or @Lux test <agent name> to review a run. Use @Lux status <run ID>, pause <run ID>, resume <run ID>, stop <run ID>, or message <run ID> <text>. Use @Lux create <URL> | <name> | <task> to save an agent, and configure <agent ID> <JSON> to edit it. Models: @Lux models; @Lux model "agent name or ID" <model>; @Lux default-model [model or reset]. One step: @Lux launch <URL> --model <model>. Billing keys: @Lux keys; @Lux key "agent name or ID" <alias or reset>; @Lux default-key <provider> <alias>. Start directly: @Lux run "agent name or ID" --key <alias>. Any API action: @Lux api METHOD /path [JSON].';

export const chatAgentHasLimits = (agent: ChatAgent) =>
  agent.maxMinutes > 0 && agent.maxCostCents > 0;

export function executionSummary(agent: ChatAgent) {
  return `${MODELS[(agent.model || DEFAULT_MODEL) as ModelId]?.name || agent.model} · ${EXECUTIONS[agent.execution || "openai_hosted"]}`;
}

export function previewText(agent: ChatAgent) {
  return `${chatAgentHasLimits(agent) ? "Start" : "Review"} ${agent.name}?\n${agent.target}\n${agent.task}\n${executionSummary(agent)}\n${chatAgentHasLimits(agent) ? `Time limit: ${runDuration(agent.maxMinutes)}\n${COST_LIMIT_LABEL}: $${(agent.maxCostCents / 100).toFixed(2)}\n${COST_LIMIT_NOTICE}` : "Set run limits in Lux to start."}`;
}

export function slackChatPreview(agent: ChatAgent, messageId: string) {
  return {
    text: previewText(agent),
    blocks: [
      {
        type: "section",
        text: { type: "plain_text", text: previewText(agent) },
      },
      ...(chatAgentHasLimits(agent)
        ? [
            {
              type: "actions",
              elements: [
                {
                  type: "button",
                  action_id: "lux_chat_start",
                  text: { type: "plain_text", text: "Start run" },
                  style: "primary",
                  value: `${messageId}:${agent.id}:${agent.revision}`,
                },
                {
                  type: "button",
                  action_id: "lux_chat_cancel",
                  text: { type: "plain_text", text: "Cancel" },
                  value: messageId,
                },
              ],
            },
          ]
        : []),
    ],
  };
}

export function slackChatChoices(
  agents: ChatAgent[],
  messageId: string,
  more = false,
) {
  return {
    text: "Choose an agent",
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: more
            ? "Choose an agent. Showing the first 25."
            : "Choose an agent",
        },
      },
      {
        type: "actions",
        elements: [
          {
            type: "static_select",
            action_id: "lux_chat_select",
            placeholder: { type: "plain_text", text: "Choose an agent" },
            options: agents.map((agent) => ({
              text: { type: "plain_text", text: agent.name.slice(0, 75) },
              value: `${messageId}:${agent.id}`,
            })),
          },
        ],
      },
    ],
  };
}
