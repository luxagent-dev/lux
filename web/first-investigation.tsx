import { useEffect, useState, type FormEvent } from "react";
import { Button } from "@cloudflare/kumo/components/button";
import { connectGithub } from "./connect-github.ts";
import { ServiceLogo } from "./icons.tsx";
import { useKept } from "./kept-reads.ts";
import type { RequestFn } from "./model.ts";
import {
  CONNECTION,
  readConnection,
  type Connection,
} from "./review-source.ts";
import {
  REPOSITORY_EXAMPLE,
  repositoryAddressError,
  typedRepository,
  type GithubConnection,
  type RepositoryChoice,
} from "./repository-picker.tsx";

/** What a workspace shows before it has an investigation. */
export function FirstInvestigation({
  request,
  open,
  canConnect,
  agentsPage,
  restarting,
}: {
  /** Only some roles may connect GitHub. Others can use what is connected. */
  canConnect: boolean;
  agentsPage?: boolean;
  restarting?: boolean;
  request: RequestFn;
  /** Opens the form, on this repository or on the choice of one. */
  open: (choice?: RepositoryChoice) => void;
}) {
  const [address, setAddress] = useState("");
  const [invalid, setInvalid] = useState(false);
  const [github, setGithub] = useState<GithubConnection | undefined>(
    useKept<Connection>(request, CONNECTION),
  );
  useEffect(() => {
    let live = true;
    void readConnection(request)
      .catch(() => ({ configured: false, installations: [] }))
      .then((value) => {
        if (live) setGithub(value);
      });
    return () => {
      live = false;
    };
  }, [request]);
  // The button keeps its place while Lux learns whether GitHub is connected.
  const connected = Boolean(github?.configured && github.installations.length);
  const offered =
    !restarting && (canConnect ? !github || github.configured : connected);

  function submit(event: FormEvent) {
    event.preventDefault();
    const choice = typedRepository(address);
    if (choice) return open(choice);
    setInvalid(true);
    document.getElementById("first-repository")?.focus();
  }
  return (
    <div
      className="first-investigation"
      data-bug-feed-empty
      data-first-investigation
    >
      <section aria-labelledby="first-investigation-title">
        <h2 id="first-investigation-title">
          Lux finds bugs in your code while you sleep
        </h2>
        <p>Choose a repository, and Lux will:</p>
        <ol>
          <li>Read the code</li>
          <li>Look for bugs and double-check each one</li>
          <li>Show you the lines that are wrong and how to fix them</li>
        </ol>
      </section>
      {offered ? (
        <Button
          id="connect-github"
          className="primary-action"
          icon={<ServiceLogo service="github" />}
          disabled={!github}
          onClick={() => (connected ? open() : connectGithub(agentsPage))}
        >
          {connected ? "Choose a repository" : "Connect GitHub"}
        </Button>
      ) : null}
      <form onSubmit={submit} noValidate>
        <label htmlFor="first-repository">
          {offered ? "Or enter a public repository" : "Public repository"}
        </label>
        <div className="first-investigation-field">
          {/* design-system: native input: the address and its button share one line. */}
          <input
            id="first-repository"
            className="arc-input"
            type="text"
            inputMode="url"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            aria-invalid={invalid || undefined}
            aria-describedby={invalid ? "first-repository-error" : undefined}
            placeholder={REPOSITORY_EXAMPLE}
            value={address}
            onChange={(event) => {
              setAddress(event.target.value);
              setInvalid(false);
            }}
          />
          <Button
            id="first-repository-continue"
            type="submit"
            variant={offered ? "secondary" : undefined}
            className={offered ? undefined : "primary-action"}
          >
            Continue
          </Button>
        </div>
        {invalid ? (
          <p id="first-repository-error" className="form-error" role="alert">
            {repositoryAddressError}
          </p>
        ) : null}
      </form>
    </div>
  );
}
