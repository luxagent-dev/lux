import type { ManagedSession } from "./managed-session.ts";
import type { AgentSessionInputParam } from "openai/resources/beta/agents/agents";

type BrowserResponse = Extract<
  AgentSessionInputParam,
  {
    type: "agent.session.input.computer_use_approval_request_result";
  }
>;

export function browserApprovalResponses(
  session: ManagedSession,
  origins: string[],
  login?: { username: string; password: string },
): BrowserResponse[] {
  const approved = (origin: string | null) => {
    try {
      return origin !== null && origins.includes(new URL(origin).origin);
    } catch {
      return false;
    }
  };
  return (session.required_actions || []).flatMap((action) => {
    if (action.type !== "computer_use_approval_request") return [];
    const request = action.request;
    const event: BrowserResponse = {
      type: "agent.session.input.computer_use_approval_request_result",
      request_id: action.request_id,
      response: { type: "browser_authentication", action: "cancel" },
    };
    if (request.type === "browser_origin_access") {
      event.response = {
        type: "browser_origin_access",
        decision: approved(request.origin) ? "approve" : "deny",
      };
    } else if (login && approved(request.credential_origin)) {
      const fields = request.fields.flatMap((field) => {
        const value =
          field.type === "password"
            ? login.password
            : field.type === "email" ||
                /user.?name|e.?mail|login/i.test(field.label + " " + field.id)
              ? login.username
              : undefined;
        return value === undefined ? [] : [{ field_id: field.id, value }];
      });
      const known = new Set(fields.map((field) => field.field_id));
      const option = request.options.find(
        (item) =>
          item.field_ids.length && item.field_ids.every((id) => known.has(id)),
      );
      if (
        fields.length &&
        request.fields.every(
          (field) => !field.required || known.has(field.id),
        ) &&
        (!request.options.length || option)
      )
        event.response = {
          type: "browser_authentication",
          action: "submit",
          fields: option
            ? fields.filter((field) =>
                option.field_ids.includes(field.field_id),
              )
            : fields,
          ...(option ? { selected_option: option.id } : {}),
        };
    }
    return [event];
  });
}
