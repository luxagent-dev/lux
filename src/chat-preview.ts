import type { ChatAgent } from "./chat-run.ts";

export function previewText(agent: ChatAgent) {
  return `Start ${agent.name}?\nTarget: ${agent.target}\nTask: ${agent.task}\nLimits: ${agent.maxMinutes} minutes, $${(agent.maxCostCents / 100).toFixed(2)} projected cost.`;
}

export function slackChatPreview(agent: ChatAgent, messageId: string) {
  return {
    text: previewText(agent),
    blocks: [
      {
        type: "section",
        text: { type: "plain_text", text: previewText(agent) },
      },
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
