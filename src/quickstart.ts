import {
  agentDraftSchema,
  branchName,
  ensure,
  projectSchema,
  UserError,
} from "./domain.ts";
import type { PostgresStore } from "./postgres.ts";
import { newestCommit } from "./github-source.ts";
import {
  opensRepository,
  projectRepository,
  repositoryPage,
  treePath,
} from "./repository-address.ts";
import { INVESTIGATION_TASK } from "./test-defaults.ts";
import { quickstartInput } from "./quickstart-inputs.ts";

export function referenceUrls(prompt: string) {
  return [
    ...new Set(
      (prompt.match(/https?:\/\/[^\s<>"']+/g) || [])
        .map((value) => {
          const link = value.replace(/[.,;!?)}\]]+$/, "");
          // A bracket that opens inside the address belongs to it.
          return /\([^()]*$/.test(link) && value.startsWith(`${link})`)
            ? `${link})`
            : link;
        })
        .filter((value) => {
          try {
            const url = new URL(value);
            return (
              ["http:", "https:"].includes(url.protocol) &&
              !url.username &&
              !url.password
            );
          } catch {
            return false;
          }
        }),
    ),
  ].slice(0, 5);
}

// A link such as github.com/owner/name/tree/next can open a branch, a tag, a
// commit or a folder. Only GitHub knows which, so a link it can't settle stays
// in the task.
async function linkedBranch(link = "") {
  const { repository, page } = repositoryPage(link) ?? {};
  const branch = branchName.safeParse(treePath(page));
  if (!repository || !branch.success) return undefined;
  return newestCommit(repository, branch.data).then(
    () => branch.data,
    (error) => {
      if (error instanceof UserError) return undefined;
      // Without an answer the plan could name the wrong code.
      throw new UserError(
        "GitHub did not answer, so Lux can't tell which branch this link opens. Try again.",
        // The API hides the text of an error with status 500 or higher.
        409,
      );
    },
  );
}

export async function planQuickstart(_store: PostgresStore, input: unknown) {
  const { prompt } = quickstartInput.parse(input);
  return quickstartDraft(input, await linkedBranch(referenceUrls(prompt)[0]));
}

// The draft project and agent for a prompt. Saves nothing. The branch is the one
// that the prompt's first link opens.
export function quickstartDraft(input: unknown, branch?: string) {
  const { prompt } = quickstartInput.parse(input);
  const references = referenceUrls(prompt);
  ensure(
    references.length,
    "Include the URL of the app or GitHub repository to test.",
  );
  const project = projectSchema.parse({ origin: references[0], references });
  // A prompt that starts with the bare site address, such as one the app adds
  // for a chosen site, keeps only the instructions. The project holds the site.
  const lead = references[0]!;
  const bare = new URL(lead).href === new URL(project.origin).href;
  const repository = projectRepository(project);
  // Any other page of a repository stays in the task: it says what to look at.
  const covered = bare || !!branch || opensRepository(lead);
  const task =
    covered && prompt.startsWith(lead)
      ? prompt.slice(lead.length).trim()
      : prompt;
  const agent = agentDraftSchema.parse({
    // Name a new agent after its site; the review step lets people rename it.
    name: repository ?? new URL(project.origin).host,
    ...(branch ? { branch } : {}),
    ...(task && (task !== lead || (repository && !covered))
      ? { task }
      : repository
        ? { task: INVESTIGATION_TASK }
        : {}),
  });
  return { prompt, project, agent };
}
