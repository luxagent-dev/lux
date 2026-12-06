import {
  useCallback,
  useEffect,
  useReducer,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Checkbox } from "@cloudflare/kumo/components/checkbox";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Input } from "@cloudflare/kumo/components/input";
import { permissionLabels } from "../src/customer-permissions.ts";
import { date, type RequestFn, type TokenRecord } from "./model.ts";
import { DialogFrame } from "./ui.tsx";

type CreatedToken = Omit<TokenRecord, "revoked_at"> & { token: string };
type TokenFlow =
  | { step: "list" }
  | { step: "create"; error?: string }
  | { step: "creating" }
  | {
      step: "result";
      result: CreatedToken;
      copy: "ready" | "pending" | "copied" | "failed";
    };
type TokenEvent =
  | { type: "edit" | "cancel" | "submit" | "copy" | "copied" | "copy-failed" }
  | { type: "created"; result: CreatedToken }
  | { type: "failed"; message: string };

// View changes and async results only take effect from their permitted state.
function transition(flow: TokenFlow, event: TokenEvent): TokenFlow {
  switch (event.type) {
    case "edit":
      return flow.step === "list" ? { step: "create" } : flow;
    case "cancel":
      return flow.step === "create" ? { step: "list" } : flow;
    case "submit":
      return flow.step === "create" ? { step: "creating" } : flow;
    case "created":
      return flow.step === "creating"
        ? { step: "result", result: event.result, copy: "ready" }
        : flow;
    case "failed":
      return flow.step === "creating"
        ? { step: "create", error: event.message }
        : flow;
    case "copy":
      return flow.step === "result" && flow.copy !== "pending"
        ? { ...flow, copy: "pending" }
        : flow;
    case "copied":
    case "copy-failed":
      return flow.step === "result" && flow.copy === "pending"
        ? { ...flow, copy: event.type === "copied" ? "copied" : "failed" }
        : flow;
  }
}

type ListLoad =
  | { status: "loading" | "ready" }
  | { status: "error"; message: string };
type Revocation =
  | { status: "idle" }
  | { status: "pending"; id: string }
  | { status: "error"; id: string; message: string };

export function TokenDialog({
  operator = false,
  tokenPath = "/api/tokens",
  allowedScopes,
  supportsRotation = false,
  title: baseTitle = "Lux API tokens",
  request,
  close,
}: {
  request: RequestFn;
  close: () => void;
  operator?: boolean;
  tokenPath?: string;
  allowedScopes?: readonly string[];
  supportsRotation?: boolean;
  title?: string;
}) {
  const [flow, dispatch] = useReducer(transition, { step: "list" });
  const [tokens, setTokens] = useState<TokenRecord[]>([]);
  const [listLoad, setListLoad] = useState<ListLoad>({ status: "loading" });
  const [revocation, setRevocation] = useState<Revocation>({ status: "idle" });
  const [name, setName] = useState("");
  const [days, setDays] = useState("7");
  const [scopes, setScopes] = useState<string[]>([
    allowedScopes?.includes("read") === false ? allowedScopes[0]! : "read",
  ]);
  const [replacement, setReplacement] = useState<string>();
  const issuanceKey = useRef(crypto.randomUUID());
  const active = useRef(true);
  const loadAttempt = useRef(0);
  // Synchronous locks reject repeated events before React commits disabled UI.
  const pendingCreate = useRef(false);
  const pendingRevoke = useRef(false);
  const pendingCopy = useRef(false);
  const secret = useRef<HTMLTextAreaElement>(null);
  const load = useCallback(async () => {
    const attempt = ++loadAttempt.current;
    setListLoad({ status: "loading" });
    try {
      const records = await request<TokenRecord[]>(tokenPath);
      if (active.current && attempt === loadAttempt.current) {
        setTokens(records);
        setListLoad({ status: "ready" });
      }
    } catch (cause) {
      if (active.current && attempt === loadAttempt.current)
        setListLoad({
          status: "error",
          message:
            cause instanceof Error ? cause.message : "Could not load tokens.",
        });
    }
  }, [request, tokenPath]);
  useEffect(() => {
    active.current = true;
    void load();
    return () => {
      active.current = false;
      loadAttempt.current++;
    };
  }, [load]);
  useEffect(() => {
    const id =
      flow.step === "list"
        ? "new-token-button"
        : flow.step === "create"
          ? "token-name"
          : flow.step === "result"
            ? "copy-token"
            : undefined;
    if (id) document.getElementById(id)?.focus();
  }, [flow.step]);
  const create = async (event: FormEvent) => {
    event.preventDefault();
    if (flow.step !== "create" || pendingCreate.current) return;
    pendingCreate.current = true;
    dispatch({ type: "submit" });
    try {
      const result = await request<CreatedToken>(
        tokenPath,
        "POST",
        {
          name,
          expiresInDays: Number(days),
          scopes,
          ...(replacement ? { replaceTokenId: replacement } : {}),
        },
        { "Idempotency-Key": issuanceKey.current },
      );
      if (!active.current) {
        await request(`/api/tokens/${result.id}`, "DELETE");
        return;
      }
      // A late list response must not erase the newly created record.
      loadAttempt.current++;
      const record: TokenRecord = {
        id: result.id,
        name: result.name,
        scopes: result.scopes,
        expires_at: result.expires_at,
        revoked_at: null,
      };
      setTokens((rows) => [
        record,
        ...rows
          .filter((row) => row.id !== record.id)
          .map((row) =>
            row.id === replacement
              ? { ...row, revoked_at: new Date().toISOString() }
              : row,
          ),
      ]);
      setListLoad({ status: "ready" });
      dispatch({ type: "created", result });
    } catch (cause) {
      if (supportsRotation) void load();
      if (active.current)
        dispatch({
          type: "failed",
          message:
            cause instanceof Error ? cause.message : "Token creation failed.",
        });
    } finally {
      pendingCreate.current = false;
    }
  };
  const revoke = async (id: string) => {
    if (pendingRevoke.current) return;
    pendingRevoke.current = true;
    setRevocation({ status: "pending", id });
    try {
      await request(`/api/tokens/${id}`, "DELETE");
      if (active.current) {
        loadAttempt.current++;
        setTokens((rows) =>
          rows.map((row) =>
            row.id === id
              ? { ...row, revoked_at: new Date().toISOString() }
              : row,
          ),
        );
        setListLoad({ status: "ready" });
        setRevocation({ status: "idle" });
      }
    } catch (cause) {
      if (active.current)
        setRevocation({
          status: "error",
          id,
          message:
            cause instanceof Error
              ? cause.message
              : "Could not revoke token. Try again.",
        });
    } finally {
      pendingRevoke.current = false;
    }
  };
  const copy = async () => {
    if (flow.step !== "result" || pendingCopy.current) return;
    pendingCopy.current = true;
    dispatch({ type: "copy" });
    try {
      await navigator.clipboard.writeText(flow.result.token);
      if (active.current) dispatch({ type: "copied" });
    } catch {
      if (active.current) {
        dispatch({ type: "copy-failed" });
        secret.current?.focus();
        secret.current?.select();
      }
    } finally {
      pendingCopy.current = false;
    }
  };
  const creating = flow.step === "creating";
  const title =
    flow.step === "list"
      ? baseTitle
      : flow.step === "result"
        ? "Token created"
        : "Create token";
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
      disablePointerDismissal={creating}
    >
      <DialogFrame
        id="token-editor"
        title={title}
        description={
          flow.step === "result"
            ? undefined
            : "Let scripts and agents access Lux."
        }
        onClose={close}
        showCloseLabel
        wide
        footer={
          flow.step === "create" || creating ? (
            <>
              <Button
                variant="secondary"
                onClick={() =>
                  creating ? close() : dispatch({ type: "cancel" })
                }
              >
                Cancel
              </Button>
              <Button
                id="create-token"
                variant="secondary"
                className="primary-action"
                type="submit"
                form="token-form"
                disabled={creating}
              >
                {creating ? "Creating…" : "Create token"}
              </Button>
            </>
          ) : flow.step === "result" ? (
            <Button onClick={close}>Done</Button>
          ) : undefined
        }
      >
        {flow.step === "list" ? (
          <>
            <div className="token-toolbar">
              <Button
                id="new-token-button"
                variant="secondary"
                className="primary-action"
                onClick={() => {
                  setReplacement(undefined);
                  issuanceKey.current = crypto.randomUUID();
                  dispatch({ type: "edit" });
                }}
              >
                New token
              </Button>
            </div>
            {listLoad.status === "loading" ? (
              <p role="status">Loading tokens…</p>
            ) : null}
            {listLoad.status === "error" ? (
              <div className="token-load-error">
                <p role="alert" className="form-error">
                  {listLoad.message}
                </p>
                <Button onClick={() => void load()}>
                  Retry loading tokens
                </Button>
              </div>
            ) : null}
            <div id="token-list">
              {tokens.map((token) => {
                const ended = token.revoked_at
                  ? "Revoked"
                  : Date.parse(token.expires_at) <= Date.now()
                    ? "Expired"
                    : "";
                return (
                  <div key={token.id} className="token-row">
                    <div className="token-identity">
                      <strong>{token.name}</strong>
                      {!ended ? <p>Expires {date(token.expires_at)}</p> : null}
                    </div>
                    {ended ? (
                      <span className="token-revoked">{ended}</span>
                    ) : (
                      <div className="actions">
                        {supportsRotation ? (
                          <Button
                            onClick={() => {
                              setReplacement(token.id);
                              setName(token.name);
                              setScopes(token.scopes);
                              issuanceKey.current = crypto.randomUUID();
                              dispatch({ type: "edit" });
                            }}
                          >
                            Rotate
                          </Button>
                        ) : null}
                        <Button
                          variant="secondary"
                          disabled={revocation.status === "pending"}
                          onClick={() => void revoke(token.id)}
                        >
                          {revocation.status === "pending" &&
                          revocation.id === token.id
                            ? "Revoking…"
                            : "Revoke"}
                        </Button>
                      </div>
                    )}
                    <p className="token-scopes">{token.scopes.join(", ")}</p>
                    {revocation.status === "error" &&
                    revocation.id === token.id ? (
                      <p role="alert" className="form-error token-revoke-error">
                        {revocation.message}
                      </p>
                    ) : null}
                  </div>
                );
              })}
              {listLoad.status === "ready" && !tokens.length ? (
                <p>No tokens.</p>
              ) : null}
            </div>
          </>
        ) : flow.step === "create" || creating ? (
          <form id="token-form" onSubmit={(event) => void create(event)}>
            <fieldset className="token-fields" disabled={creating}>
              <div className="field-row">
                <Input
                  id="token-name"
                  label="Token name"
                  required
                  maxLength={100}
                  autoComplete="off"
                  value={name}
                  onValueChange={setName}
                />
                <Input
                  id="token-days"
                  label="Expires in days"
                  type="number"
                  min={1}
                  max={90}
                  required
                  value={days}
                  onValueChange={setDays}
                />
              </div>
              <Checkbox.Group
                legend="Permissions"
                value={scopes}
                onValueChange={setScopes}
              >
                {Object.entries(permissionLabels)
                  .filter(
                    ([scope]) =>
                      (!allowedScopes || allowedScopes.includes(scope)) &&
                      (scope !== "observe" || operator),
                  )
                  .map(([value, label]) => (
                    <Checkbox.Item
                      key={value}
                      value={value}
                      label={label}
                      disabled={creating}
                    />
                  ))}
              </Checkbox.Group>
            </fieldset>
            {flow.step === "create" && flow.error ? (
              <p id="token-error" className="form-error" role="alert">
                {flow.error}
              </p>
            ) : null}
          </form>
        ) : (
          <section className="token-result">
            <h3>{flow.result.name}</h3>
            <p>Copy this token now. It won’t be shown again.</p>
            <pre className="token-secret">
              {/* design-system: native textarea: the read-only secret must stay selectable as plain text. */}
              <textarea
                ref={secret}
                id="new-token"
                aria-label="New token (shown once)"
                autoComplete="off"
                spellCheck={false}
                readOnly
                rows={2}
                value={flow.result.token}
              />
            </pre>
            <Button
              id="copy-token"
              variant="secondary"
              className="primary-action"
              disabled={flow.copy === "pending"}
              onClick={() => void copy()}
              aria-live="polite"
            >
              {flow.copy === "copied" ? "Copied" : "Copy token"}
            </Button>
            {flow.copy === "failed" ? (
              <p className="form-error" role="alert">
                Select and copy the token above.
              </p>
            ) : null}
            <div className="token-result-meta">
              {flow.result.scopes.map((scope) => (
                <p key={scope}>
                  {permissionLabels[scope as keyof typeof permissionLabels] ||
                    scope}
                </p>
              ))}
              <p>Expires {date(flow.result.expires_at)}</p>
            </div>
          </section>
        )}
      </DialogFrame>
    </Dialog.Root>
  );
}
