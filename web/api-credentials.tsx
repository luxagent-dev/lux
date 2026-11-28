import { useEffect, useState } from "react";
import { Checkbox } from "@cloudflare/kumo/components/checkbox";
import { Select } from "@cloudflare/kumo/components/select";
import { Button } from "@cloudflare/kumo/components/button";
import type { ApiCredentialMetadata } from "../src/api-credentials.ts";
import type { RequestFn } from "./model.ts";

export function ApiTokenSelection({
  projectId,
  selected,
  request,
  change,
}: {
  projectId: string;
  selected: string[];
  request: RequestFn;
  change: (names: string[]) => void;
}) {
  const [tokens, setTokens] = useState<ApiCredentialMetadata[]>();
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let active = true;
    setTokens(undefined);
    setError("");
    void request<ApiCredentialMetadata[]>(
      `/api/projects/${projectId}/api-tokens`,
    )
      .then((value) => {
        if (active) setTokens(value);
      })
      .catch(() => {
        if (active) setError("Could not load API tokens.");
      });
    return () => {
      active = false;
    };
  }, [projectId, request, retry]);
  if (error)
    return (
      <div role="alert">
        {error}{" "}
        <Button
          type="button"
          variant="secondary"
          onClick={() => setRetry((value) => value + 1)}
        >
          Retry
        </Button>
      </div>
    );
  if (!tokens?.length && !selected.length) return null;
  return (
    <fieldset className="setup-section">
      <legend>API tokens</legend>
      {tokens?.map((token) => (
        <Checkbox
          key={token.name}
          label={token.name}
          checked={selected.includes(token.name)}
          onCheckedChange={(checked) =>
            change(
              checked
                ? [...selected, token.name]
                : selected.filter((name) => name !== token.name),
            )
          }
        />
      ))}
      {selected
        .filter(
          (name) => tokens && !tokens.some((token) => token.name === name),
        )
        .map((name) => (
          <p role="alert" key={name}>
            {name} is no longer saved.{" "}
            <Button
              type="button"
              variant="secondary"
              onClick={() => change(selected.filter((value) => value !== name))}
            >
              Remove selection
            </Button>
          </p>
        ))}
    </fieldset>
  );
}

export function SavedApiTokens({
  projectId,
  request,
  select,
}: {
  projectId: string;
  request: RequestFn;
  select: (name: string, hosts: string[]) => void;
}) {
  const [tokens, setTokens] = useState<ApiCredentialMetadata[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [chosen, setChosen] = useState("");
  useEffect(() => {
    let active = true;
    void request<ApiCredentialMetadata[]>(
      `/api/projects/${projectId}/api-tokens`,
    )
      .then((tokens) => {
        if (active) setTokens(tokens);
      })
      .catch(() => {
        if (active) setError("Could not load saved tokens.");
      });
    return () => {
      active = false;
    };
  }, [projectId, request]);
  const remove = async (name: string) => {
    setBusy(true);
    setError("");
    try {
      await request(`/api/projects/${projectId}/api-tokens`, "DELETE", {
        name,
      });
      setTokens((values) => values.filter((token) => token.name !== name));
      setChosen("");
    } catch {
      setError(
        "Could not remove the token. Stop project runs and finish cleanup before trying again.",
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      {error ? <p role="alert">{error}</p> : null}
      {tokens.length ? (
        <Select
          label="Saved token"
          value={chosen || null}
          items={Object.fromEntries(
            tokens.map((token) => [token.name, token.name]),
          )}
          placeholder="Choose a token to replace"
          onValueChange={(value) => {
            const token = tokens.find((token) => token.name === value);
            if (token) {
              setChosen(token.name);
              select(token.name, token.hosts);
            }
          }}
        />
      ) : null}
      {chosen ? (
        <Button
          type="button"
          variant="secondary-destructive"
          disabled={busy}
          onClick={() => void remove(chosen)}
        >
          Remove saved token
        </Button>
      ) : null}
    </>
  );
}
