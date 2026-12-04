import { useState } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { MAX_RUN_MINUTES } from "../src/run-limits.ts";
import type { RequestFn } from "./model.ts";
import { DownIcon } from "./icons.tsx";

export function VerificationTimeDefault({
  agentId,
  request,
}: {
  agentId?: string;
  request: RequestFn;
}) {
  const [loaded, setLoaded] = useState(false),
    [minutes, setMinutes] = useState("");
  const [placeholder, setPlaceholder] = useState(
    "Use each agent’s normal time limit",
  );
  const [busy, setBusy] = useState(false),
    [message, setMessage] = useState("");
  const path = agentId
    ? `/api/agents/${agentId}/verification-defaults`
    : "/api/account/launch-defaults";
  async function load() {
    setMessage("");
    try {
      const value = await request<{
        maxMinutes?: number | null;
        accountMaxMinutes?: number | null;
        verificationMaxMinutes?: number;
      }>(path);
      setMinutes(
        String(
          (agentId ? value.maxMinutes : value.verificationMaxMinutes) ?? "",
        ),
      );
      if (agentId)
        setPlaceholder(
          value.accountMaxMinutes
            ? `Account default: ${value.accountMaxMinutes} minutes`
            : "Use this agent’s normal time limit",
        );
      setLoaded(true);
    } catch (error) {
      setMessage(
        error instanceof Error
          ? error.message
          : "Could not load verification defaults.",
      );
    }
  }
  return (
    <details
      className="verification-advanced"
      onToggle={(event) => {
        if (event.currentTarget.open && !loaded) void load();
      }}
    >
      <summary>
        Advanced verification
        <DownIcon />
      </summary>
      {loaded ? (
        <form
          onSubmit={async (event) => {
            event.preventDefault();
            if (busy) return;
            setBusy(true);
            setMessage("");
            try {
              const value = minutes.trim() ? Number(minutes) : null;
              await request(
                path,
                agentId ? "PUT" : "PATCH",
                agentId
                  ? { maxMinutes: value }
                  : { verificationMaxMinutes: value },
              );
              setMessage("Time default saved.");
            } catch (error) {
              setMessage(
                error instanceof Error
                  ? error.message
                  : "Could not save verification default.",
              );
            } finally {
              setBusy(false);
            }
          }}
        >
          <Input
            label={
              agentId
                ? "Agent verification time (minutes)"
                : "Account verification time (minutes)"
            }
            type="number"
            min={1}
            max={MAX_RUN_MINUTES}
            step={1}
            value={minutes}
            onValueChange={(value) => {
              setMinutes(value);
              setMessage("");
            }}
            placeholder={placeholder}
            disabled={busy}
          />
          <p className="hint">
            {agentId
              ? "Leave empty to follow the account default."
              : "Applies to agents without their own verification time. Leave empty to use each agent’s normal time limit."}
          </p>
          <Button type="submit" disabled={busy}>
            {busy ? "Saving…" : "Save time default"}
          </Button>
        </form>
      ) : !message ? (
        <p role="status">Loading verification defaults…</p>
      ) : null}
      {message ? <p role="status">{message}</p> : null}
    </details>
  );
}
