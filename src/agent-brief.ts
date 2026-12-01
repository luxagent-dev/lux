// Both legacy fields allowed 12,000 characters. Keep their complete contents
// plus the paragraph break when an existing assignment is edited as one brief.
export const MAX_AGENT_BRIEF_LENGTH = 24002;

export function agentBrief(agent: { task: string; systemPrompt?: string }) {
  return [agent.task, agent.systemPrompt].filter(Boolean).join("\n\n");
}
