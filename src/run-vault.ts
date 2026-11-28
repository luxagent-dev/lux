import { APIError } from "openai";
import { ensure, UserError } from "./domain.ts";
import type { Run } from "./domain.ts";
import type { AgentsAPI } from "./provider.ts";
import type { PostgresStore } from "./postgres.ts";
import { digest } from "./secrets.ts";
import {
  apiCredentialVariable,
  readApiCredentials,
} from "./api-credentials.ts";

const identity = (store: PostgresStore, run: Run) => ({
  lux_owner: digest(store.owner),
  lux_run: run.id,
  lux_attempt: run.sessionAttempt!,
});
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
  try {
    let vault;
    try {
      vault = await api.client.beta.agents.vaults.create({
        name: "Lux run API tokens",
        metadata: identity(store, run),
      });
    } catch (error) {
      if (rejected(error))
        await store.update("run", run.id, { apiVault: { state: "deleted" } });
      throw error;
    }
    run = await store.transaction(async () => {
      const current = await store.get("run", run.id);
      if (current.apiVault?.state === "deleted") return current;
      return store.update("run", run.id, {
        apiVault: { state: "creating", id: vault.id },
      });
    });
    if (run.apiVault?.state === "deleted") return { run, credentials: [] };
    const selected = run.snapshot.agent.apiCredentials || [];
    const credentials = await readApiCredentials(
      store,
      run.snapshot.project.id,
      selected,
    );
    ensure(
      credentials.length === selected.length,
      "A selected API token is unavailable.",
      409,
    );
    await store.rememberTraceSecrets(
      run.id,
      credentials.map((credential) => credential.value),
    );
    for (const credential of credentials)
      await api.client.beta.agents.vaults.credentials.create(vault.id, {
        name: credential.name,
        auth: {
          type: "environment_variable",
          secret_name: apiCredentialVariable(credential.name),
          secret_value: credential.value,
          networking: { type: "limited", allowed_hosts: credential.hosts },
        },
      });
    const ready = await store.transaction(async () => {
      const current = await store.get("run", run.id);
      if (current.apiVault?.state === "deleted") return current;
      return store.update("run", run.id, {
        apiVault: { state: "ready", id: vault.id },
      });
    });
    return {
      run: ready,
      credentials: credentials.map(({ name, hosts }) => ({
        name,
        hosts,
        variable: apiCredentialVariable(name),
      })),
    };
  } catch {
    // Provider errors can echo credential input. Never log their raw bodies.
    throw new UserError(
      "OpenAI could not prepare the selected API tokens. Cleanup is pending.",
      503,
    );
  }
}

export async function deleteRunVault(
  store: PostgresStore,
  run: Run,
  api: AgentsAPI,
) {
  if (!run.apiVault || run.apiVault.state === "deleted") return true;
  try {
    let id = run.apiVault.id;
    if (!id) {
      const metadata = identity(store, run);
      const page = await api.client.beta.agents.vaults.list({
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
      if (!matches.length) {
        const message =
          "API token vault creation is uncertain. Cleanup is pending.";
        if ((await store.get("run", run.id)).error !== message) {
          await store.update("run", run.id, { error: message });
          await store.event(run.id, message);
        }
        return false;
      }
      ensure(
        matches.length === 1 && !page.hasNextPage(),
        "Vault ownership requires review.",
        409,
      );
      id = matches[0]!.id;
      await store.update("run", run.id, {
        apiVault: { state: "creating", id },
      });
    }
    try {
      const result = await api.client.beta.agents.vaults.delete(id);
      ensure(result.deleted, "Vault deletion was not confirmed.", 502);
    } catch (error) {
      if (!(error instanceof APIError) || error.status !== 404) throw error;
    }
    await store.update("run", run.id, { apiVault: { state: "deleted", id } });
    return true;
  } catch {
    throw new UserError(
      "OpenAI API token cleanup is pending. Lux will retry.",
      503,
    );
  }
}
