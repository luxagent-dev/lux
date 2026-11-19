import type { ChatAgent } from "./chat-run.ts";

export const slackChatHelp =
  "Use @Lux feed for suggested fixes, @Lux agents for saved agents, or @Lux test <agent name> to review a run. Select Start agent to begin. Use @Lux status <run ID>, pause <run ID>, resume <run ID>, stop <run ID>, or message <run ID> <text>. Use @Lux create <URL> | <name> | <task> to save an agent, and configure <agent ID> <JSON> to edit it.";

export const chatAgentHasLimits = (agent: ChatAgent) =>
  agent.maxMinutes > 0 && agent.maxCostCents > 0;

export function previewText(agent: ChatAgent) {
  return `${chatAgentHasLimits(agent) ? "Start" : "Review"} ${agent.name}?\nTarget: ${agent.target}\nTask: ${agent.task}\n${chatAgentHasLimits(agent) ? `Limits: ${agent.maxMinutes} minutes, $${(agent.maxCostCents / 100).toFixed(2)} projected cost.` : "Set this agent's run limits in Lux before starting."}`;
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
                  text: { type: "plain_text", text: "Start agent" },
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
    text: "Which saved agent should Lux use?",
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: more
            ? "Which saved agent should Lux use? Showing the first 25."
            : "Which saved agent should Lux use?",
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
