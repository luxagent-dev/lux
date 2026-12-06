import type {
  AgentSession,
  TokenUsage,
} from "openai/resources/beta/agents/agents";
import type { Turn } from "openai/resources/beta/agents/sessions/turns/turns";
// Lux consumes this subset of a managed harness's state. Vendor-only agent,
// environment, and billing resources stay inside their adapter.
export type ManagedSession = Pick<
  AgentSession,
  | "id"
  | "created_at"
  | "metadata"
  | "status"
  | "usage"
  | "required_actions"
  | "error"
> & {
  agent: { id: string; model: string; instructions: string | null };
  budgetReached?: boolean;
  budgetCents?: number;
};
export type ManagedUsage = TokenUsage & {
  cache_write_5m_tokens?: number;
  cache_write_1h_tokens?: number;
  runtime_micros?: number;
  provider_tool_micros?: number;
};
// Lux reads only these turn fields. Adapters build this shape directly.
export type ManagedTurn = Pick<
  Turn,
  "id" | "status" | "error" | "created_at" | "started_at" | "completed_at"
> & {
  usage: ManagedUsage | null;
  inactiveToolTurn?: boolean;
  finalAnswer?: string;
};
