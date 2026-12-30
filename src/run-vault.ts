import { APIError } from "openai";
import { ensure, UserError } from "./domain.ts";
import type { Run } from "./domain.ts";
import { providerRejectedKey, type AgentsAPI } from "./provider.ts";
import type { PostgresStore } from "./postgres.ts";
import { log, withLogContext } from "./operational-logs.ts";
import { digest } from "./secrets.ts";
import {
  apiCredentialVariable,
  isPublicApiHost,
  readApiCredentials,
} from "./api-credentials.ts";

const identity = (store: PostgresStore, run: Run) => ({
  lux_owner: digest(store.owner),
  lux_run: run.id,
  lux_attempt: run.sessionAttempt!,
  lux_vault_attempt: run.apiVault!.operationId,
});
const sameOperation = (current: Run, expected: Run) =>
  current.sessionAttempt === expected.sessionAttempt &&
  current.apiVault?.operationId === expected.apiVault?.operationId;
async function saveVault(
  store: PostgresStore,
  run: Run,
  state: "creating" | "ready" | "deleted",
  id?: string,
) {
  return store.transaction(async () => {
    const current = await store.get("run", run.id);
    if (
      !sameOperation(current, run) ||
      (current.apiVault?.state === "deleted" && state !== "deleted")
    )
      return current;
    return store.update("run", run.id, {
      apiVault: {
        operationId: run.apiVault!.operationId,
        state,
        ...(id ? { id } : {}),
      },
    });
  });
}
// Waits for all of the work before it reports a failure, so nothing still runs
// when cleanup starts.
async function allSettled(work: Promise<unknown>[]) {
  for (const result of await Promise.allSettled(work))
    if (result.status === "rejected") throw result.reason;
}
const rejected = (error: unknown) =>
  error instanceof APIError &&
  error.status !== undefined &&
  error.status >= 400 &&
  error.status < 500 &&
  error.status !== 408;

// The caller has already claimed the attempt under the account lock. A second
// dispatch reconciles its journal instead of issuing another create request.
export async function prepareRunVault(
  store: PostgresStore,
  run: Run,
  api: AgentsAPI,
) {
  if (!run.apiVault || run.apiVault.state === "deleted")
    return { run, credentials: [] };
  const operationId = run.apiVault.operationId;
  const attempt = run.sessionAttempt;
  try {
    let vault;
    try {
      vault = await api.vaultCreate({
        name: "Lux run API tokens",
        metadata: identity(store, run),
      });
    } catch (error) {
      if (rejected(error)) await saveVault(store, run, "deleted");
      throw error;
    }
    run = await saveVault(store, run, "creating", vault.id);
    if (
      run.sessionAttempt !== attempt ||
      run.apiVault?.operationId !== operationId ||
      run.apiVault?.state === "deleted"
    )
      return { run, credentials: [] };
    const selected = run.snapshot.agent.apiCredentials || [];
    // Hosted runs reach only public hosts; admission requires one per token.
    const credentials = (
      await readApiCredentials(store, run.snapshot.project.id, selected)
    ).map((credential) => ({
      ...credential,
      hosts: credential.hosts.filter(isPublicApiHost),
    }));
    ensure(
      credentials.length === selected.length,
      "A selected API token is unavailable.",
      409,
    );
    await store.rememberTraceSecrets(
      run.id,
      credentials.map((credential) => credential.value),
    );
    const save = (credential: (typeof credentials)[number]) =>
      api.vaultCredential(vault.id, {
        name: credential.name,
        auth: {
          type: "environment_variable",
          secret_name: apiCredentialVariable(credential.name),
          secret_value: credential.value,
          networking: { type: "limited", allowed_hosts: credential.hosts },
        },
      });
    // A project has at most 10 tokens.
    if (api.savesTokensTogether) await allSettled(credentials.map(save));
    else for (const credential of credentials) await save(credential);
    const ready = await saveVault(store, run, "ready", vault.id);
    return {
      run: ready,
      credentials: credentials.map(({ name, hosts }) => ({
        name,
        hosts,
        variable: apiCredentialVariable(name),
      })),
    };
  } catch (error) {
    // Provider errors can echo credential input. Never log their raw bodies.
    withLogContext({ owner: store.owner, runId: run.id }, () =>
      log.error("API tokens could not be prepared", {
        provider: run.snapshot.agent.model,
        ...(error instanceof APIError
          ? { status: error.status, requestId: error.requestID }
          : { reason: error instanceof UserError ? error.message : "Unknown" }),
      }),
    );
    throw new UserError(
      "The provider could not prepare the selected API tokens. Cleanup is pending.",
      503,
    );
  }
}

export async function deleteRunVault(
  store: PostgresStore,
  run: Run,
  api: AgentsAPI,
  // The provider has had enough time to list every vault it created.
  absenceConfirmed = false,
) {
  if (!run.apiVault || run.apiVault.state === "deleted") return true;
  try {
    let id = run.apiVault.id;
    if (!id) {
      const metadata = identity(store, run);
      const page = await api.vaultList({
        metadata,
        limit: 100,
      });
      const matches = page.data.filter((vault) =>
        Object.entries(metadata).every(
          ([key, value]) => vault.metadata[key] === value,
        ),
      );
      // Metadata filtering is eventually consistent. Absence cannot resolve an
      // uncertain creation, and must never authorize a second vault.
      if (!matches.length && absenceConfirmed) {
        await saveVault(store, run, "deleted");
        return true;
      }
      if (!matches.length) {
        const message =
          "API token vault creation is uncertain. Cleanup is pending.";
        const stillPending = await store.transaction(async () => {
          const current = await store.get("run", run.id);
          if (!sameOperation(current, run)) return false;
          if (current.error !== message) {
            await store.update("run", run.id, { error: message });
            await store.event(run.id, message);
          }
          return true;
        });
        return !stillPending;
      }
      ensure(
        matches.length === 1 && !page.hasNextPage(),
        "Vault ownership requires review.",
        409,
      );
      id = matches[0]!.id;
      await saveVault(store, run, "creating", id);
    }
    try {
      const result = await api.vaultDelete(id);
      ensure(result.deleted, "Vault deletion was not confirmed.", 502);
    } catch (error) {
      if (!(error instanceof APIError) || error.status !== 404) throw error;
    }
    await saveVault(store, run, "deleted", id);
    return true;
  } catch (error) {
    // Keep the status only. The provider's message can echo credentials.
    if (providerRejectedKey(error))
      throw APIError.generate(
        error.status,
        {
          error: {
            message: "The provider rejected the saved key during cleanup.",
          },
        },
        undefined,
        error.headers,
      );
    throw new UserError("API token cleanup is pending. Lux will retry.", 503);
  }
}
