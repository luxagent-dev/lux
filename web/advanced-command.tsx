import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Disclosure } from "./ui.tsx";
import { DialogFrame } from "./dialog/dialog.tsx";
import { useRef, useState, type FormEvent } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { resolveAdvancedCommand } from "../src/advanced-command.ts";
import { modelCommandResult } from "../src/model-command.ts";
import type { RequestFn } from "./model.ts";

type Result =
  | { state: "idle" }
  | { state: "pending" }
  | { state: "success"; data: unknown; summary?: string; modelList?: boolean }
  | { state: "error"; message: string };
export function AdvancedCommand({
  request,
  refresh,
  onRun,
}: {
  request: RequestFn;
  refresh: () => Promise<void>;
  onRun?: () => void;
}) {
  const [text, setText] = useState("");
  const [result, setResult] = useState<Result>({ state: "idle" });
  const attempt = useRef<{ text: string; key: string } | null>(null);
  const busy = useRef(false);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy.current) return;
    busy.current = true;
    setResult({ state: "pending" });
    try {
      if (attempt.current?.text !== text) {
        const hash = await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(text),
        );
        const fingerprint = Array.from(new Uint8Array(hash), (byte) =>
          byte.toString(16).padStart(2, "0"),
        ).join("");
        const saved = JSON.parse(
          sessionStorage.getItem("lux-command-attempt") || "null",
        ) as { fingerprint: string; key: string } | null;
        const key =
          saved?.fingerprint === fingerprint ? saved.key : crypto.randomUUID();
        attempt.current = { text, key };
        sessionStorage.setItem(
          "lux-command-attempt",
          JSON.stringify({ fingerprint, key }),
        );
      }
      const command = await resolveAdvancedCommand(
        text,
        async (name) =>
          (
            await request<{ items: { id: string; name: string }[] }>(
              "/api/history/search",
              "POST",
              { kind: "agent", name, pageSize: 2 },
            )
          ).items,
      );
      if (!command)
        throw Error(
          'Use models, model "agent name" [model], default-model [model or reset], launch <URL> [--model model], run <agent name or ID>, or api METHOD /path [JSON].',
        );
      const data = await request<unknown>(
        `/api${command.path === "/" ? "" : command.path}`,
        command.method,
        command.body,
        command.method === "GET"
          ? {}
          : { "Idempotency-Key": attempt.current.key },
      );
      const run =
        command.path === "/setup" ||
        /^\/agents\/[^/]+\/copy$/.test(command.path)
          ? (data as { run?: { id: string } }).run
          : /^\/agents\/[^/]+\/runs$/.test(command.path) &&
              !(data as { queued?: boolean }).queued
            ? (data as { id: string })
            : undefined;
      if (run) {
        window.location.hash = `run/${run.id}`;
        onRun?.();
      }
      attempt.current = null;
      sessionStorage.removeItem("lux-command-attempt");
      await refresh();
      setResult({
        state: "success",
        data,
        modelList: command.path === "/models",
        summary: /^(?:models|model|default-model|config)(?:\s|$)/i.test(
          text.trim(),
        )
          ? modelCommandResult(command.path, data)
          : undefined,
      });
    } catch (error) {
      setResult({
        state: "error",
        message: error instanceof Error ? error.message : "Command failed.",
      });
    } finally {
      busy.current = false;
    }
  }
  return (
    <section
      className="advanced-command"
      aria-label="Commands"
      aria-busy={result.state === "pending"}
    >
      <form onSubmit={submit}>
        <Input
          autoFocus
          aria-label="Advanced command"
          placeholder="Advanced command"
          value={text}
          onChange={(event) => setText(event.target.value)}
          disabled={result.state === "pending"}
          autoComplete="off"
          spellCheck={false}
        />
        <Button
          type="submit"
          disabled={!text.trim() || result.state === "pending"}
        >
          {result.state === "pending" ? "Running…" : "Execute"}
        </Button>
        <Disclosure label="Syntax" className="command-help">
          <p>
            <code>launch &lt;URL&gt; --model &lt;model&gt;</code>
          </p>
          <p>
            <code>models</code>
          </p>
          <p>
            <code>{'model "agent name or ID" [model]'}</code>
          </p>
          <p>
            <code>default-model [model or reset]</code>
          </p>
          <p>
            <code>run &lt;agent name or ID&gt;</code>
          </p>
          <p>
            <code>api METHOD /path [JSON]</code>
          </p>
          <a href="/api" target="_blank" rel="noreferrer">
            API operations
          </a>
        </Disclosure>
      </form>
      {result.state === "error" ? (
        <div role="alert" className="command-error">
          {result.message}
        </div>
      ) : null}
      {result.state === "success" ? (
        result.summary ? (
          <div className="command-result" role="status">
            {result.modelList ? (
              <pre>{result.summary}</pre>
            ) : (
              <p>{result.summary}</p>
            )}
          </div>
        ) : (
          <Disclosure
            className="command-result"
            defaultOpen
            label={<span role="status">Command completed</span>}
          >
            <pre>{JSON.stringify(result.data, null, 2)}</pre>
          </Disclosure>
        )
      ) : null}
    </section>
  );
}

export function AdvancedCommandDialog({
  request,
  refresh,
  close,
}: {
  request: RequestFn;
  refresh: () => Promise<void>;
  close: () => void;
}) {
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogFrame id="command-dialog" title="Command" onClose={close}>
        <AdvancedCommand request={request} refresh={refresh} onRun={close} />
      </DialogFrame>
    </Dialog.Root>
  );
}
