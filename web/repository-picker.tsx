import {
  ConnectFrame,
  ConnectGithub,
  failedState,
  purpose,
} from "./github-connect.tsx";
import { Button as ArcButton } from "./arc/button.tsx";
import { NextIcon } from "./icons.tsx";
import { useCallback, useRef, useState, type FormEvent } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import {
  projectRepository,
  repositoryPage,
  treePath,
} from "../src/repository-address.ts";

import { PlaceholderRows } from "./loading.tsx";
import type { RequestFn, State } from "./model.ts";
import { ReadError, readFailure, useRead } from "./read-error.tsx";

/** A repository to investigate, and the branch its link opened. */
export type RepositoryChoice = {
  repository: string;
  branch?: string;
  /** Set for a private repository that this workspace must still add. */
  add?: PrivateRepository;
};
export type PrivateRepository = {
  installationId: number;
  repositoryId: number;
};

export type GithubConnection = {
  configured: boolean;
  /** Whether this server reads private repositories. */
  privateRepositories?: boolean;
  installations: { installation_id: number; account_login: string }[];
};
type GithubRepository = { id: number; full_name: string; private?: boolean };
type ListedRepository = GithubRepository & { installationId: number };

/** Reads "owner/name", "github.com/owner/name" or a full GitHub address. */
export function typedRepository(text: string): RepositoryChoice | undefined {
  const value = text.trim();
  const address = /^https?:\/\//i.test(value)
    ? value
    : /^(?:www\.)?github\.com\//i.test(value)
      ? `https://${value}`
      : `https://github.com/${value}`;
  const found = repositoryPage(address);
  if (!found) return undefined;
  const branch = treePath(found.page);
  return { repository: found.repository, ...(branch ? { branch } : {}) };
}

export const REPOSITORY_EXAMPLE = "https://github.com/owner/repository";
export const repositoryAddressError = `Enter a GitHub repository like ${REPOSITORY_EXAMPLE}.`;
export const privateRepositoryMessage = (repository: string) =>
  `${repository} is private. Lux can only read public repositories for now.`;
export const addPrivateMessage = (repository: string) =>
  `${repository} is private. Ask someone who can connect GitHub in this workspace to add it.`;

/** Chooses a repository: by its public address, or from connected GitHub. */
export function RepositoryPicker({
  first,
  projects,
  request,
  connect,
  busy,
  error,
  address,
  setAddress,
  choose,
}: {
  first?: boolean;
  projects: State["projects"];
  request: RequestFn;
  /** Only some roles may connect GitHub. */
  connect?: () => void;
  busy: boolean;
  /** Why the last choice was refused. */
  error: string;
  address: string;
  setAddress: (address: string) => void;
  choose: (choice: RepositoryChoice) => void;
}) {
  const [connection, setConnection] = useState<GithubConnection>();
  const [repositories, setRepositories] = useState<ListedRepository[]>();
  // The next page to read for each GitHub account that has more.
  const [pages, setPages] = useState<Record<number, number>>({});
  // The page that could not be read, and why, for each account it failed for.
  const [failures, setFailures] = useState<
    Record<number, { page: number; message: string; status?: number }>
  >({});
  const [filter, setFilter] = useState("");
  const [loading, setLoading] = useState(false);
  const [refused, setRefused] = useState("");
  const field = useRef<HTMLInputElement>(null);
  const readPages = useCallback(
    async (wanted: Record<number, number>, signal?: AbortSignal) => {
      // One broken connection must not hide the other accounts.
      const answers = await Promise.all(
        Object.entries(wanted).map(async ([id, page]) => {
          const installation = Number(id);
          try {
            const answer = await request<{
              repositories: GithubRepository[];
              hasMore: boolean;
            }>(
              `/api/deployments/github/repositories?installationId=${id}&page=${page}`,
            );
            return { installation, page, answer };
          } catch (cause) {
            return { installation, page, failure: readFailure(cause) };
          }
        }),
      );
      if (signal?.aborted) return;
      setRepositories((known = []) => {
        const ids = new Set(known.map((item) => item.id));
        return [
          ...known,
          ...answers
            .flatMap(
              (item) =>
                item.answer?.repositories.map((repository) => ({
                  ...repository,
                  installationId: item.installation,
                })) ?? [],
            )
            .filter((item) => !ids.has(item.id)),
        ];
      });
      const others = <T,>(current: Record<number, T>) =>
        Object.entries(current).filter(([id]) => !(id in wanted));
      setPages((current) =>
        Object.fromEntries([
          ...others(current),
          ...answers
            .filter((item) => item.answer?.hasMore)
            .map((item) => [item.installation, item.page + 1]),
        ]),
      );
      setFailures((current) =>
        Object.fromEntries([
          ...others(current),
          ...answers.flatMap(({ installation, page, failure }) =>
            failure ? [[installation, { page, ...failure }]] : [],
          ),
        ]),
      );
    },
    [request],
  );
  const read = useCallback(
    async (signal: AbortSignal) => {
      const next = await request<GithubConnection>("/api/deployments/github");
      if (signal.aborted) return;
      setConnection(next);
      if (next.configured)
        await readPages(
          Object.fromEntries(
            next.installations.map((item) => [item.installation_id, 1]),
          ),
          signal,
        );
    },
    [request, readPages],
  );
  const readError = useRead(read, "Could not load your GitHub repositories.");

  function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const typed = typedRepository(address);
    if (typed) {
      setRefused("");
      return choose(typed);
    }
    setRefused(repositoryAddressError);
    field.current?.focus();
  }
  const saved = projects.flatMap((project) => {
    const repository = projectRepository(project);
    return repository
      ? [{ repository, access: project.privateRepository }]
      : [];
  });
  // One that lost access is chosen under GitHub again, or not at all.
  const readable = saved.filter(({ access }) => !access?.lost);
  function chooseListed(item: ListedRepository) {
    const known = saved.find(
      ({ repository }) =>
        repository.toLowerCase() === item.full_name.toLowerCase(),
    )?.access;
    setRefused("");
    if (!item.private || (known && !known.lost))
      return choose({ repository: item.full_name });
    if (!connection?.privateRepositories)
      return setRefused(privateRepositoryMessage(item.full_name));
    if (!connect) return setRefused(addPrivateMessage(item.full_name));
    choose({
      repository: item.full_name,
      add: { installationId: item.installationId, repositoryId: item.id },
    });
  }
  const query = filter.trim().toLowerCase();
  const connected = connection?.configured && connection.installations.length;
  const shown = (repositories ?? []).filter((item) =>
    item.full_name.toLowerCase().includes(query),
  );
  const message = refused || error;
  const more = Object.keys(pages).length > 0;
  const load = (wanted: Record<number, number>) => {
    setLoading(true);
    void readPages(wanted).finally(() => setLoading(false));
  };
  if (first) {
    const accounts = connection?.installations ?? [];
    const addressForm = (
      <form className="connect-address" onSubmit={submit} noValidate>
        <label htmlFor="first-repository">
          {connected
            ? "Another public repository"
            : connect && connection?.configured
              ? "Or enter a public repository"
              : "Public repository"}
        </label>
        <div>
          {/* design-system: native input: the address and its button share one line. */}
          <input
            ref={field}
            id="first-repository"
            className="arc-input"
            inputMode="url"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            aria-invalid={!!message || undefined}
            aria-describedby={message ? "first-repository-error" : undefined}
            placeholder="owner/repository"
            value={address}
            onChange={(e) => {
              setAddress(e.target.value);
              setRefused("");
            }}
          />
          <ArcButton id="first-repository-continue" type="submit">
            Continue
          </ArcButton>
        </div>
        {message && (
          <p id="first-repository-error" role="alert" className="form-error">
            {message}
          </p>
        )}
      </form>
    );
    if (connection && !connection.configured)
      return (
        <ConnectFrame title="Choose a repository" text={purpose.first}>
          {addressForm}
        </ConnectFrame>
      );
    const failure = Object.entries(failures)[0];
    if (
      readError ||
      !connection ||
      !connected ||
      !repositories ||
      (!repositories.length && !more)
    )
      return (
        <ConnectGithub
          place="first"
          state={
            readError
              ? "error"
              : !connection
                ? "loading"
                : !connected
                  ? "off"
                  : !repositories
                    ? "loading"
                    : failure
                      ? failedState(failure[1].message)
                      : "empty"
          }
          account={
            accounts.find((i) => i.installation_id === Number(failure?.[0]))
              ?.account_login ?? accounts[0]?.account_login
          }
          canConnect={!!connect}
          connect={() => connect?.()}
          retry={
            readError?.retry ??
            (() => failure && load({ [failure[0]]: failure[1].page }))
          }
        >
          {addressForm}
        </ConnectGithub>
      );
    return (
      <ConnectFrame
        title="Choose a repository"
        text={purpose.first}
        aside={
          <section className="connect-repositories" aria-label="On GitHub">
            {accounts.map(({ installation_id: id, account_login: name }) => (
              <div key={id}>
                <header>
                  <h3>{name}</h3>
                  {connect && (
                    <ArcButton variant="ghost" size="sm" onClick={connect}>
                      Change access
                    </ArcButton>
                  )}
                </header>
                <ul>
                  {repositories
                    .filter((item) => item.installationId === id)
                    .map((item) => (
                      <li key={item.id}>
                        <ArcButton
                          variant="ghost"
                          onClick={() => chooseListed(item)}
                        >
                          <span>{item.full_name.split("/")[1]}</span>
                          {item.private && <small>Private</small>}
                          <NextIcon aria-hidden="true" />
                        </ArcButton>
                      </li>
                    ))}
                </ul>
                {failures[id] && (
                  <ReadError
                    {...failures[id]}
                    pending={loading}
                    retry={() => load({ [id]: failures[id]!.page })}
                  />
                )}
              </div>
            ))}
            {more && (
              <ArcButton disabled={loading} onClick={() => load(pages)}>
                More repositories
              </ArcButton>
            )}
          </section>
        }
      >
        {addressForm}
      </ConnectFrame>
    );
  }
  return (
    <div className="repository-picker">
      <form id="repository-form" onSubmit={submit} noValidate>
        <Input
          id="repository-address"
          ref={field}
          autoFocus
          label="Public repository address"
          inputMode="url"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          placeholder={REPOSITORY_EXAMPLE}
          aria-invalid={message ? true : undefined}
          aria-describedby={message ? "repository-error" : undefined}
          value={address}
          onValueChange={(value) => {
            setAddress(value);
            setRefused("");
          }}
        />
      </form>
      {message ? (
        <p id="repository-error" className="form-error" role="alert">
          {message}
        </p>
      ) : null}
      {readable.length ? (
        <section aria-labelledby="saved-repositories">
          <h3 id="saved-repositories">In this workspace</h3>
          <ul>
            {readable.map(({ repository, access }) => (
              <RepositoryRow
                key={repository}
                name={repository}
                isPrivate={!!access}
                disabled={busy}
                onClick={() => {
                  setRefused("");
                  choose({ repository });
                }}
              />
            ))}
          </ul>
        </section>
      ) : null}
      {readError ? <ReadError {...readError} /> : null}
      {connection?.configured && !connected && connect ? (
        <ConnectGithub place="first" state="off" canConnect connect={connect} />
      ) : null}
      {connected &&
      repositories?.length === 0 &&
      !more &&
      !Object.keys(failures).length ? (
        <ConnectGithub
          place="first"
          state="empty"
          account={connection.installations
            .map((i) => i.account_login)
            .join(", ")}
          canConnect={!!connect}
          connect={connect}
        />
      ) : connected ? (
        <section aria-labelledby="github-repositories">
          <div className="repository-picker-heading">
            <h3 id="github-repositories">On GitHub</h3>
            {connect ? (
              <Button type="button" variant="ghost" size="sm" onClick={connect}>
                Change access
              </Button>
            ) : null}
          </div>
          {repositories && (repositories.length > 5 || filter) ? (
            <Input
              aria-label="Search GitHub repositories"
              placeholder="Search repositories"
              value={filter}
              onValueChange={setFilter}
            />
          ) : null}
          {!repositories ? (
            readError ? null : (
              <PlaceholderRows label="Loading GitHub repositories" />
            )
          ) : shown.length ? (
            <ul className="repository-list">
              {shown.map((item) => (
                <RepositoryRow
                  key={item.id}
                  name={item.full_name}
                  isPrivate={item.private}
                  disabled={busy}
                  onClick={() => chooseListed(item)}
                />
              ))}
            </ul>
          ) : filter || !Object.keys(failures).length ? (
            <p className="hint">
              {!filter
                ? "No repositories yet."
                : more
                  ? `None of the first ${repositories.length} repositories match. Load more to search the rest.`
                  : "No matching repositories."}
            </p>
          ) : null}
          {connection.installations.map(
            ({ installation_id, account_login }) => {
              const failure = failures[installation_id];
              return failure ? (
                <ReadError
                  key={installation_id}
                  message={`Lux can't list the repositories of ${account_login}. ${failure.message}`}
                  status={failure.status}
                  pending={loading}
                  retry={() => load({ [installation_id]: failure.page })}
                />
              ) : null;
            },
          )}
          {more ? (
            <Button
              type="button"
              variant="ghost"
              disabled={loading}
              onClick={() => load(pages)}
            >
              {loading ? "Loading…" : "More repositories"}
            </Button>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}

function RepositoryRow({
  name,
  isPrivate,
  disabled,
  onClick,
}: {
  name: string;
  isPrivate?: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <li>
      <Button
        type="button"
        variant="ghost"
        className="repository-row"
        disabled={disabled}
        onClick={onClick}
      >
        <span>{name}</span>
        {isPrivate ? <small>Private</small> : null}
      </Button>
    </li>
  );
}
