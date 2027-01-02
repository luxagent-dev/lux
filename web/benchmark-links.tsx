import type { MouseEvent, ReactNode } from "react";
import {
  benchmarkPeriods,
  type BenchmarkFilters,
} from "../src/benchmark-inputs.ts";

// Every address on Admin Benchmarks. Each link opens what its text names.

const GITHUB = "https://github.com/";
const path = (text: string) =>
  text.split("/").map(encodeURIComponent).join("/");
/** GitHub keeps apps apart from accounts, and their names end in [bot]. */
export const profileUrl = (login: string) =>
  login.endsWith("[bot]")
    ? `${GITHUB}apps/${encodeURIComponent(login.slice(0, -5))}`
    : GITHUB + encodeURIComponent(login);
export const repositoryUrl = (repository: string) => GITHUB + path(repository);
export const pullUrl = (repository: string, number: number, part = "") =>
  `${repositoryUrl(repository)}/pull/${number}${part}`;
export const commitUrl = (repository: string, sha: string) =>
  `${repositoryUrl(repository)}/commit/${sha}`;
export const treeUrl = (repository: string, ref: string) =>
  `${repositoryUrl(repository)}/tree/${path(ref)}`;
export const fileUrl = (
  repository: string,
  sha: string,
  file: string,
  line?: number | null,
) =>
  `${repositoryUrl(repository)}/blob/${sha}/${path(file)}${line ? `#L${line}` : ""}`;

export const benchmarkViews = ["all", "verified", "unconfirmed"] as const;
export const pullTabs = ["conversation", "files", "run"] as const;
export type Place = {
  view: (typeof benchmarkViews)[number];
  pr: string | null;
  tab: (typeof pullTabs)[number];
  q: string;
  author: string[];
  status: string[];
  repository: string[];
  since: BenchmarkFilters["since"];
};
export const everyPull: Place = {
  view: "all",
  pr: null,
  tab: "conversation",
  q: "",
  author: [],
  status: [],
  repository: [],
  since: "",
};
type Params = Pick<URLSearchParams, "has" | "get" | "getAll">;
export function readPlace(params: Params): Place {
  const since = params.get("since") ?? "";
  return {
    view: params.has("unconfirmed")
      ? "unconfirmed"
      : params.has("verified")
        ? "verified"
        : "all",
    pr: params.get("pr"),
    tab: pullTabs.find((tab) => tab === params.get("tab")) ?? "conversation",
    q: params.get("q") ?? "",
    author: params.getAll("author"),
    status: params.getAll("status"),
    repository: params.getAll("repo"),
    since: Object.hasOwn(benchmarkPeriods, since)
      ? (since as Place["since"])
      : "",
  };
}
export function placeUrl(change: Partial<Place>) {
  const place = { ...everyPull, ...change };
  const params = new URLSearchParams();
  if (place.pr) params.set("pr", place.pr);
  if (place.pr && place.tab !== "conversation") params.set("tab", place.tab);
  if (place.q) params.set("q", place.q);
  for (const author of place.author) params.append("author", author);
  for (const status of place.status) params.append("status", status);
  for (const repo of place.repository) params.append("repo", repo);
  if (place.since) params.set("since", place.since);
  const rest = params.toString();
  return `?prs${place.view === "all" ? "" : `&${place.view}`}${rest && `&${rest}`}`;
}

/** A link to another place on this page. Modified clicks stay the browser's. */
export function PlaceLink({
  to,
  go,
  children,
  ...props
}: {
  to: Place;
  go: (to: Place) => void;
  children: ReactNode;
  className?: string;
  "data-result"?: string;
}) {
  return (
    <a
      {...props}
      href={placeUrl(to)}
      onClick={(event: MouseEvent) => {
        if (
          event.button ||
          event.metaKey ||
          event.ctrlKey ||
          event.altKey ||
          event.shiftKey
        )
          return;
        event.preventDefault();
        go(to);
      }}
    >
      {children}
    </a>
  );
}

/** The owner, the repository and the number each open their own page. */
export function PullName({
  repository,
  number,
}: {
  repository: string;
  number?: number;
}) {
  const [owner, name] = repository.split("/");
  return (
    <span className="benchmark-name">
      <a href={profileUrl(owner!)} aria-label={`${owner} on GitHub`}>
        {owner}
      </a>
      <span aria-hidden="true">/</span>
      <a
        href={repositoryUrl(repository)}
        aria-label={`${repository} on GitHub`}
      >
        <b>{name}</b>
      </a>
      {number !== undefined && (
        <a
          href={pullUrl(repository, number)}
          aria-label={`${repository} pull request #${number} on GitHub`}
        >
          #{number}
        </a>
      )}
    </span>
  );
}

export function Author({
  login,
  children,
}: {
  login: string;
  children?: ReactNode;
}) {
  return (
    <a href={profileUrl(login)} aria-label={`${login} on GitHub`}>
      {children ?? login}
    </a>
  );
}
