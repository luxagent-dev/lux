import {
  agentDraftSchema,
  branchName,
  ensure,
  projectSchema,
} from "./domain.ts";
import { githubIssueRepository } from "./github-issue-draft.ts";
import type { PostgresStore } from "./postgres.ts";
import { projectRepository } from "./repository-address.ts";
import { INVESTIGATION_TASK } from "./test-defaults.ts";
import { quickstartInput } from "./quickstart-inputs.ts";

export function referenceUrls(prompt: string) {
  return [
    ...new Set(
      (prompt.match(/https?:\/\/[^\s<>"']+/g) || [])
        .map((value) => value.replace(/[.,;!?)}\]]+$/, ""))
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

// The branch that a link such as github.com/owner/name/tree/next opens. A longer
// path could be a branch with a slash or a folder, so it names no branch here.
function linkedBranch(link: string) {
  const name =
    /^https:\/\/github\.com\/+[^/]+\/[^/]+\/tree\/([^/?#]+)\/?$/i.exec(
      link,
    )?.[1];
  return name &&
    !/^[a-f0-9]{40}$/i.test(name) &&
    branchName.safeParse(name).success
    ? name
    : undefined;
}

export async function planQuickstart(_store: PostgresStore, input: unknown) {
  return quickstartDraft(input);
}

// The draft project and agent for a prompt. Saves nothing.
export function quickstartDraft(input: unknown) {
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
  const branch = repository && linkedBranch(lead);
  // Any other page of a repository stays in the task: it says what to look at.
  const covered =
    bare ||
    !!branch ||
    (!!repository && githubIssueRepository(lead) === repository);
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
