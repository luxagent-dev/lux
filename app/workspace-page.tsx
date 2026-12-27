import { database } from "../src/postgres";
import type { OpenPage } from "../src/open-page";
import { Suspense } from "react";
import { cookies } from "next/headers";
import { sessionRequest } from "../src/customer-requests";
import AuthProvider from "./auth-provider";
import { currentIdentity } from "./identity";
import Workspace, { WorkspaceLoading } from "./workspace";
import type { State } from "../web/model";

// Sends the workspace frame at once, then the workspace when its data is read.
type Props = {
  refusal?: { owner: string; message: string };
  opened?: OpenPage & { requested: string };
};
export default function WorkspacePage({ opened, refusal }: Props) {
  return (
    <AuthProvider>
      <Suspense
        fallback={
          <WorkspaceLoading slug={opened?.queue ? undefined : opened?.slug} />
        }
      >
        {refusal ? (
          <Workspace
            selectedOwner={refusal.owner}
            initialError={refusal.message}
          />
        ) : (
          <SignedInWorkspace opened={opened} />
        )}
      </Suspense>
    </AuthProvider>
  );
}

// Server-renders the signed-in workspace.
async function SignedInWorkspace({ opened }: Props) {
  const identity = await currentIdentity();
  if (!identity) throw new Error("A signed-in user is required.");
  const { hostedAPI, failure } = await import("../src/hosted-api");
  let initialState: State | undefined;
  let selectedSlug: string | undefined;
  let projectNumbers: Record<string, string> | undefined;
  let initialError: string | undefined;
  const origin = process.env.APP_ORIGIN || "http://localhost";
  const { owner } = identity;
  const selectedWorkspace =
    opened?.owner ?? (await cookies()).get("lux_workspace")?.value;
  const headers = selectedWorkspace
    ? { "x-lux-workspace": selectedWorkspace }
    : undefined;
  const execute = (request: Request) =>
    sessionRequest(
      request,
      owner,
      (buffered, store) => hostedAPI(buffered, owner, undefined, store),
      identity.sessionId,
    );
  try {
    const response = await execute(
      new Request(new URL("/api/state", origin), { headers }),
    );
    if (response.ok) {
      initialState = (await response.json()) as State;
      const links = await database().query(
        `SELECT lux_workspace_slug($1) AS slug,
          (SELECT jsonb_object_agg(id,number::text) FROM lux_page_numbers
           WHERE owner=$1 AND kind='project' AND id=ANY($2::uuid[])) AS projects`,
        [
          selectedWorkspace || owner,
          initialState.projects.map((project) => project.id),
        ],
      );
      selectedSlug = links.rows[0].slug;
      projectNumbers = links.rows[0].projects ?? {};
    } else initialError = (await response.json()).error;
  } catch (cause) {
    initialError = (await failure(cause).json()).error;
  }
  return (
    <Workspace
      selectedOwner={selectedWorkspace || owner}
      selectedSlug={selectedSlug}
      projectNumbers={projectNumbers}
      opened={opened}
      initialState={initialState}
      initialError={initialError}
    />
  );
}
