import { useEffect, useState } from "react";
import { Checkbox } from "@cloudflare/kumo/components/checkbox";
import { Select } from "@cloudflare/kumo/components/select";
import { Button } from "@cloudflare/kumo/components/button";
import type { ApiCredentialMetadata } from "../src/api-credentials.ts";
import type { RequestFn } from "./model.ts";

/** The API tokens saved in a project, to offer them only when it has some. */
export function useApiTokens({
  projectId,
  selected,
  savedCredentials,
  request,
}: {
  /** Empty when the agent can't use tokens. */
  projectId: string;
  selected: string[];
  savedCredentials?: string[];
  request: RequestFn;
}) {
  const [tokens, setTokens] = useState<ApiCredentialMetadata[]>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    setTokens(undefined);
    setError("");
    if (!projectId) return;
    let active = true;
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
  }, [projectId, request, attempt]);
  return {
    tokens,
    error,
    // Keep the other settings in place while the project list loads. Once
    // it arrives it takes precedence over the workspace snapshot.
    shown: Boolean(
      selected.length ||
      error ||
      (tokens
        ? tokens.length
        : projectId &&
          savedCredentials?.some((name) => name.startsWith("api:"))),
    ),
    retry: () => setAttempt((value) => value + 1),
  };
}

export function ApiTokenSelection({
  tokens: { tokens, error, retry },
  selected,
  change,
}: {
  tokens: ReturnType<typeof useApiTokens>;
  selected: string[];
  change: (names: string[]) => void;
}) {
  if (error)
    return (
      <div role="alert">
        {error}{" "}
        <Button type="button" variant="secondary" onClick={retry}>
          Retry
        </Button>
      </div>
    );
  return (
    <fieldset className="setup-section" aria-label="API tokens">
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
