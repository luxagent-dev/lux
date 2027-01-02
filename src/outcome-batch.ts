import * as z from "zod";
import { timeline, publicPull } from "./outcome-github.ts";

// An existing operator can explicitly lend their GitHub App user quota for
// public reads. Never choose a connection from a tracked run or repository.
export function batchQuery(
  rows: {
    repository: string;
    number: number;
    timeline_cursor: string | null;
    benchmark?: boolean;
  }[],
) {
  const variables: Record<string, string | number | null> = {};
  const declarations: string[] = [];
  const fields = rows.map((row, i) => {
    const [org, name] = row.repository.split("/");
    variables["org" + i] = org!;
    variables["repo" + i] = name!;
    variables["number" + i] = row.number;
    variables["cursor" + i] = row.timeline_cursor;
    declarations.push(
      `$org${i}:String!,$repo${i}:String!,$number${i}:Int!,$cursor${i}:String`,
    );
    return `p${i}:repository(owner:$org${i},name:$repo${i}){
  id visibility nameWithOwner pullRequest(number:$number${i}){
    ${row.benchmark ? "title body author{__typename login}" : ""} baseRepository{id} fullDatabaseId number state createdAt updatedAt closedAt mergedAt headRefOid mergeCommit{oid}
    timelineItems(first:50,after:$cursor${i},itemTypes:[PULL_REQUEST_COMMIT PULL_REQUEST_REVIEW CLOSED_EVENT REOPENED_EVENT HEAD_REF_FORCE_PUSHED_EVENT MERGED_EVENT REVIEW_DISMISSED_EVENT]){
      pageInfo{endCursor hasNextPage}
      nodes{__typename ... on Node{id}
        ... on PullRequestCommit{commit{oid committedDate}}
        ... on PullRequestReview{state submittedAt commit{oid}}
        ... on ClosedEvent{createdAt}
        ... on ReopenedEvent{createdAt}
        ... on HeadRefForcePushedEvent{createdAt afterCommit{oid}}
        ... on MergedEvent{createdAt commit{oid}}
        ... on ReviewDismissedEvent{createdAt}
      }
    }
  }
 }`;
  });
  return {
    query: `query Outcomes(${declarations.join(",")}){${fields.join("\n")} rateLimit{remaining resetAt}}`,
    variables,
  };
}

const commit = z.object({
  oid: z.string(),
  committedDate: z.string().optional(),
});
const kinds = {
  ClosedEvent: "closed",
  ReopenedEvent: "reopened",
  MergedEvent: "merged",
  HeadRefForcePushedEvent: "head_ref_force_pushed",
  ReviewDismissedEvent: "review_dismissed",
  PullRequestReview: "reviewed",
  PullRequestCommit: "committed",
};
const repository = z.object({
  id: z.string().min(1),
  visibility: z.literal("PUBLIC"),
  nameWithOwner: z.string(),
  pullRequest: z.object({
    title: z.string().nullish(),
    body: z.string().nullish(),
    author: z
      .object({ login: z.string(), __typename: z.string().optional() })
      .nullish(),
    baseRepository: z.object({ id: z.string().min(1) }),
    fullDatabaseId: z.coerce.number().int().positive(),
    number: z.number(),
    state: z.enum(["OPEN", "CLOSED", "MERGED"]),
    createdAt: z.string(),
    updatedAt: z.string(),
    closedAt: z.string().nullable(),
    mergedAt: z.string().nullable(),
    headRefOid: z.string(),
    mergeCommit: commit.nullable(),
    timelineItems: z.object({
      pageInfo: z.object({
        hasNextPage: z.boolean(),
        endCursor: z.string().max(1024).nullable(),
      }),
      nodes: z
        .array(
          z.object({
            __typename: z.enum([
              "ClosedEvent",
              "ReopenedEvent",
              "MergedEvent",
              "HeadRefForcePushedEvent",
              "ReviewDismissedEvent",
              "PullRequestReview",
              "PullRequestCommit",
            ]),
            id: z.string(),
            createdAt: z.string().optional(),
            state: z.string().optional(),
            submittedAt: z.string().nullish(),
            commit: commit.nullish(),
            afterCommit: commit.nullish(),
          }),
        )
        .max(50),
    }),
  }),
});
export const batchResponse = z.object({
  data: z.record(z.string(), z.unknown()).nullish(),
  errors: z
    .array(
      z.object({
        path: z.array(z.unknown()).optional(),
        type: z.string().optional(),
      }),
    )
    .optional(),
});
export const graphLimit = z.object({
  remaining: z.number().int().nonnegative(),
  resetAt: z.iso.datetime(),
});

export function batchItem(input: unknown) {
  const { id, nameWithOwner, pullRequest: p } = repository.parse(input);
  // The requested name may be an old alias. The resolved public repository
  // and the pull's base must identify the same repository.
  if (id !== p.baseRepository.id) throw new Error("Mismatched pull base.");
  const pull = publicPull.parse({
    id: p.fullDatabaseId,
    title: p.title,
    body: p.body,
    // REST adds this suffix to a bot's name, and the name alone can belong to a
    // person.
    user: p.author && {
      login:
        p.author.__typename === "Bot" && !p.author.login.endsWith("[bot]")
          ? `${p.author.login}[bot]`
          : p.author.login,
    },
    number: p.number,
    state: p.state === "OPEN" ? "open" : "closed",
    created_at: p.createdAt,
    updated_at: p.updatedAt,
    closed_at: p.closedAt,
    merged_at: p.mergedAt,
    merge_commit_sha: p.mergeCommit?.oid ?? null,
    head: { sha: p.headRefOid },
    base: { repo: { full_name: nameWithOwner, private: false } },
  });
  const { nodes, pageInfo } = p.timelineItems;
  if (pageInfo.hasNextPage && !pageInfo.endCursor)
    throw new Error("Incomplete page.");
  const decisions = timeline(
    nodes.map((n) => ({
      event: kinds[n.__typename],
      node_id: n.id,
      created_at: n.createdAt,
      commit_id: n.afterCommit?.oid ?? n.commit?.oid,
      state: n.state,
      submitted_at: n.submittedAt,
      sha: n.commit?.oid,
      committer: n.commit?.committedDate
        ? { date: n.commit.committedDate }
        : null,
    })),
  );
  return {
    pull,
    decisions,
    cursor: pageInfo.endCursor,
    more: pageInfo.hasNextPage,
  };
}
