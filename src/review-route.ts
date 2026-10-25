export type ReviewLocation = { repository?: string; number?: string };

export function reviewLocation(pathname: string): ReviewLocation | undefined {
  if (pathname === "/reviews") return {};
  const match = pathname.match(
    /^\/reviews\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:\/pull\/([1-9]\d*))?$/,
  );
  if (!match || (match[2] && !Number.isSafeInteger(Number(match[2])))) return;
  return { repository: match[1], ...(match[2] ? { number: match[2] } : {}) };
}

export function reviewPath(repository?: string, number?: string) {
  return `/reviews${repository ? `/${repository}` : ""}${number ? `/pull/${number}` : ""}`;
}
