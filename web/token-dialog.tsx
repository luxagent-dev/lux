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
import { Empty } from "@cloudflare/kumo/components/empty";
import { Input } from "@cloudflare/kumo/components/input";
import { Radio } from "@cloudflare/kumo/components/radio";
import {
  accessLevelFor,
  accessLevels,
  permissionLabels,
  type AccessLevel,
} from "../src/customer-permissions.ts";
import { CopyIcon, KeyIcon, PlusIcon } from "./icons.tsx";
import { date, type RequestFn, type TokenRecord } from "./model.ts";
import { Collapsible, DialogFrame, focusAfterKey } from "./ui.tsx";

const expiryChoices = [1, 7, 30, 90] as const;
const day = 86400000;

// Show the permissions a token actually grants in the ledger.
const scopeSummary = (scopes: readonly string[]) => {
  const text = scopes
    .map((scope) => (scope === "cleanup" ? "clean up" : scope))
    .join(", ");
  return text.charAt(0).toUpperCase() + text.slice(1);
};
const accessName = (scopes: readonly string[], available: readonly string[]) =>
  accessLevelFor(scopes, available)?.label ?? scopeSummary(scopes);
const endedLabel = (token: TokenRecord) =>
  token.revoked_at
    ? "Revoked"
    : Date.parse(token.expires_at) <= Date.now()
      ? "Expired"
      : "";

const expiryLabel = (value: string) => {
  const when = new Date(value);
  const now = new Date();
  const calendarDay = (date: Date) =>
    Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  const days = Math.round((calendarDay(when) - calendarDay(now)) / day);
  return days === 0
    ? "Expires today"
    : days === 1
      ? "Expires tomorrow"
      : `Expires in ${days} days`;
};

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
  title: baseTitle = "API tokens",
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
  const available = Object.keys(permissionLabels).filter(
    (scope) =>
      (!allowedScopes || allowedScopes.includes(scope)) &&
      (scope !== "observe" || operator),
  );
  const levels = accessLevels(available);
  // An access level id, or "custom" when permissions are chosen one by one.
  const [access, setAccess] = useState<AccessLevel["id"] | "custom">(
    levels[0]?.id ?? "custom",
  );
  const [scopes, setScopes] = useState<string[]>([
    allowedScopes?.includes("read") === false ? allowedScopes[0]! : "read",
  ]);
  const level = levels.find((option) => option.id === access);
  const chosenScopes = level ? level.scopes : scopes;
  // Rows revoked while the dialog is open stay in place so the list does not jump.
  const [revokedHere, setRevokedHere] = useState<string[]>([]);
  const [replacement, setReplacement] = useState<string>();
  const issuanceKey = useRef(crypto.randomUUID());
  const active = useRef(true);
  const loadAttempt = useRef(0);
  // Synchronous locks reject repeated events before React commits disabled UI.
  const pendingCreate = useRef(false);
  const pendingRevoke = useRef(false);
  const pendingCopy = useRef(false);
  const nameField = useRef<HTMLInputElement>(null);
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
  const failed = flow.step === "create" && !!flow.error;
  useEffect(() => {
    // Kumo gives the field its id too late to find it by. A second Enter in a
    // field that has a name would create the token.
    if (flow.step === "create" && !failed && !nameField.current?.value)
      focusAfterKey(nameField.current);
    const id =
      flow.step === "list"
        ? "new-token-button"
        : failed
          ? "token-name"
          : flow.step === "result"
            ? "copy-token"
            : undefined;
    if (id) document.getElementById(id)?.focus();
  }, [flow.step, failed]);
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
          scopes: chosenScopes,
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
        setRevokedHere((ids) => [...ids, id]);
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
  const startCreate = (token?: TokenRecord) => {
    setReplacement(token?.id);
    if (token) {
      setName(token.name);
      setScopes(token.scopes);
      setAccess(accessLevelFor(token.scopes, available)?.id ?? "custom");
    }
    issuanceKey.current = crypto.randomUUID();
    dispatch({ type: "edit" });
  };
  const newTokenButton = (
    <Button
      id="new-token-button"
      variant="secondary"
      size="sm"
      icon={<PlusIcon />}
      onClick={() => startCreate()}
    >
      New token
    </Button>
  );
  const current = tokens.filter(
    (token) => !endedLabel(token) || revokedHere.includes(token.id),
  );
  const ended = tokens.filter((token) => !current.includes(token));
  const row = (token: TokenRecord) => {
    const ending = endedLabel(token);
    const former = token.creators?.find((person) => !person.administrator);
    return (
      <li key={token.id} className="token-row">
        <div className="token-identity">
          <strong>{token.name}</strong>
          <p>
            <span>
              {token.stopped && !ending ? "Stopped · " : null}
              {scopeSummary(token.scopes)}
            </span>
            {ending || token.stopped ? null : (
              <span className="token-expiry" title={date(token.expires_at)}>
                <span className="token-separator" aria-hidden="true">
                  ·
                </span>
                {expiryLabel(token.expires_at)}
              </span>
            )}
          </p>
        </div>
        {ending ? (
          <span className="token-ended">{ending}</span>
        ) : (
          <div className="actions">
            {supportsRotation ? (
              <Button variant="ghost" onClick={() => startCreate(token)}>
                Rotate
              </Button>
            ) : null}
            <Button
              variant="ghost"
              disabled={revocation.status === "pending"}
              onClick={() => void revoke(token.id)}
            >
              {revocation.status === "pending" && revocation.id === token.id
                ? "Revoking…"
                : "Revoke"}
            </Button>
          </div>
        )}
        {!ending && (token.stopped || former) ? (
          <p className="token-creator">
            {former?.email
              ? `${former.email} is no longer an administrator.`
              : former
                ? "The creator is no longer an administrator."
                : "Token creator unknown"}
          </p>
        ) : null}
        {revocation.status === "error" && revocation.id === token.id ? (
          <p role="alert" className="form-error token-revoke-error">
            {revocation.message}
          </p>
        ) : null}
      </li>
    );
  };
  const empty = listLoad.status === "ready" && !tokens.length;
  const title =
    flow.step === "list"
      ? baseTitle
      : flow.step === "result"
        ? `${flow.result.name} is ready`
        : replacement
          ? "Rotate token"
          : "New token";
  const description =
    flow.step === "list"
      ? supportsRotation
        ? undefined
        : "Let scripts and agents use Lux."
      : flow.step === "result"
        ? "Copy it now. Lux won’t show it again."
        : undefined;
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
        description={description}
        headingAction={
          flow.step === "list" && tokens.length ? newTokenButton : undefined
        }
        onClose={close}
        wide
        footer={
          flow.step === "create" || creating ? (
            <>
              <span className="token-footer-note">
                Stops working{" "}
                {date(new Date(Date.now() + Number(days) * day).toISOString())}
              </span>
              <Button
                variant="ghost"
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
            <>
              <span className="token-footer-note">
                {accessName(flow.result.scopes, available)} · Expires{" "}
                {date(flow.result.expires_at)}
              </span>
              <Button variant="secondary" onClick={close}>
                Done
              </Button>
            </>
          ) : undefined
        }
      >
        {flow.step === "list" ? (
          <>
            {listLoad.status === "loading" ? (
              <p role="status" className="token-status">
                Loading tokens…
              </p>
            ) : null}
            {listLoad.status === "error" ? (
              <div className="token-load-error">
                <p role="alert" className="form-error">
                  {listLoad.message}
                </p>
                <Button variant="secondary" onClick={() => void load()}>
                  Retry loading tokens
                </Button>
              </div>
            ) : null}
            {empty ? (
              <Empty
                className="token-empty"
                size="sm"
                icon={<KeyIcon />}
                title="No tokens yet"
                description="Create one for each script or agent. Lux shows each token once."
                contents={newTokenButton}
              />
            ) : null}
            {tokens.length ? (
              <div id="token-list">
                {current.length ? (
                  <ul className="token-rows">{current.map(row)}</ul>
                ) : null}
                {ended.length ? (
                  <Collapsible.Root className="token-ended-group">
                    <Collapsible.DefaultTrigger>
                      <span className="token-count">{ended.length}</span>{" "}
                      {ended.every((token) => token.revoked_at)
                        ? "revoked"
                        : "expired and revoked"}
                    </Collapsible.DefaultTrigger>
                    <Collapsible.Panel>
                      <ul className="token-rows">{ended.map(row)}</ul>
                    </Collapsible.Panel>
                  </Collapsible.Root>
                ) : null}
              </div>
            ) : null}
          </>
        ) : flow.step === "create" || creating ? (
          <form id="token-form" onSubmit={(event) => void create(event)}>
            <fieldset className="token-fields" disabled={creating}>
              <Input
                ref={nameField}
                id="token-name"
                label="Token name"
                description="Name it after where it will run."
                required
                maxLength={100}
                autoComplete="off"
                value={name}
                onValueChange={setName}
              />
              {level ? (
                <Radio.Group
                  legend="Access"
                  appearance="card"
                  controlPosition="start"
                  value={access}
                  onValueChange={setAccess}
                  disabled={creating}
                >
                  {levels.map((option) => (
                    <Radio.Item
                      key={option.id}
                      value={option.id}
                      label={option.label}
                      description={option.description}
                    />
                  ))}
                </Radio.Group>
              ) : (
                <Checkbox.Group
                  legend="Access"
                  value={scopes}
                  onValueChange={setScopes}
                >
                  {available.map((value) => (
                    <Checkbox.Item
                      key={value}
                      value={value}
                      label={
                        permissionLabels[value as keyof typeof permissionLabels]
                      }
                      disabled={creating}
                    />
                  ))}
                </Checkbox.Group>
              )}
              {levels.length ? (
                <Button
                  variant="ghost"
                  size="sm"
                  className="token-access-switch"
                  onClick={() => {
                    if (level) {
                      setScopes(level.scopes);
                      setAccess("custom");
                    } else
                      setAccess(
                        accessLevelFor(scopes, available)?.id ?? levels[0]!.id,
                      );
                  }}
                >
                  {level
                    ? "Choose permissions one by one"
                    : "Use an access level"}
                </Button>
              ) : null}
              <Radio.Group
                legend="Expires"
                orientation="horizontal"
                className="token-expiry"
                value={days}
                onValueChange={(value) => setDays(String(value))}
                disabled={creating}
              >
                {expiryChoices.map((choice) => (
                  <Radio.Item
                    key={choice}
                    value={String(choice)}
                    label={choice === 1 ? "1 day" : `${choice} days`}
                  />
                ))}
              </Radio.Group>
            </fieldset>
            {flow.step === "create" && flow.error ? (
              <p id="token-error" className="form-error" role="alert">
                {flow.error}
              </p>
            ) : null}
          </form>
        ) : (
          <section className="token-result">
            <div className="token-secret">
              <pre>
                {/* design-system: native textarea: the read-only secret must stay selectable as plain text. */}
                <textarea
                  ref={secret}
                  id="new-token"
                  aria-label="New token (shown once)"
                  autoComplete="off"
                  spellCheck={false}
                  readOnly
                  rows={1}
                  value={flow.result.token}
                />
              </pre>
              <Button
                id="copy-token"
                variant="secondary"
                className="primary-action"
                icon={<CopyIcon />}
                disabled={flow.copy === "pending"}
                onClick={() => void copy()}
                aria-live="polite"
              >
                {flow.copy === "copied" ? "Copied" : "Copy token"}
              </Button>
            </div>
            {flow.copy === "failed" ? (
              <p className="form-error" role="alert">
                Select and copy the token above.
              </p>
            ) : null}
            <div className="token-usage">
              <p>Save it as LUX_TOKEN, then check that it works:</p>
              <pre>
                <code id="token-usage">{`curl -H "Authorization: Bearer $LUX_TOKEN" ${location.origin}/api/v1/account`}</code>
              </pre>
            </div>
          </section>
        )}
      </DialogFrame>
    </Dialog.Root>
  );
}
