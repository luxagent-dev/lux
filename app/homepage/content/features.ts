import type { Heading, LinkTo } from "./types.ts";

/*
 * One bug from the console, SUN-54, beside its draft fix. The names, lines and numbers have to match
 * demo.ts and fixes.ts. The code was run: the old code passes its own tests, the new test fails on
 * it, and passes with the fix.
 */

/** "-" was removed, "+" was added, and "!" is the line the bug is in. */
export type CodeRow = { at: number; sign: " " | "-" | "+" | "!"; text: string };
export type CodeFile = { path: string; passed?: string; rows: CodeRow[] };
/** What the same request gets back, in the words of the server and in plain ones. */
export type Outcome = { request: string; status: string; means: string };

export const features = {
  heading: {
    label: "Features",
    title: "Finds the bugs you’d never spot",
    text: "Like someone who left your team and can still open every order.",
  } satisfies Heading,
  bug: {
    link: {
      label: "People you remove can still see every order",
      href: "#console",
      view: "findings/SUN-54",
    } satisfies LinkTo,
    id: "SUN-54",
    severity: "High" as const,
    /** Beside the line the bug is in. */
    mark: "Lets removed users in",
    files: [
      {
        path: "api/users.ts",
        rows: [
          {
            at: 27,
            sign: " ",
            text: "export async function remove(userId: string) {",
          },
          {
            at: 28,
            sign: " ",
            text: "  await db.users.update(userId, { removedAt: new Date() })",
          },
          {
            at: 29,
            sign: " ",
            text: "  await db.sessions.deleteFor(userId)",
          },
          { at: 30, sign: " ", text: "}" },
        ],
      },
      {
        path: "api/auth.ts",
        rows: [
          {
            at: 10,
            sign: " ",
            text: "/** The user an API key belongs to. */",
          },
          {
            at: 11,
            sign: " ",
            text: "export async function userFromKey(secret: string) {",
          },
          {
            at: 12,
            sign: " ",
            text: "  const key = await db.apiKeys.find(hash(secret))",
          },
          {
            at: 13,
            sign: " ",
            text: "  if (!key) throw new Unauthorized()",
          },
          { at: 14, sign: "!", text: "  return db.users.get(key.userId)" },
          { at: 15, sign: " ", text: "}" },
        ],
      },
    ] satisfies CodeFile[],
    result: {
      request: "GET /v1/orders",
      status: "200 OK",
      means: "Still gets in",
    } satisfies Outcome,
  },
  fix: {
    link: {
      label: "Refuse API keys of removed users",
      href: "#console",
      view: "reviews/SUN-54",
    } satisfies LinkTo,
    id: "#57",
    state: "Draft",
    files: [
      {
        path: "api/auth.ts",
        rows: [
          { at: 14, sign: "-", text: "  return db.users.get(key.userId)" },
          {
            at: 14,
            sign: "+",
            text: "  const user = await db.users.get(key.userId)",
          },
          {
            at: 15,
            sign: "+",
            text: "  if (user.removedAt) throw new Unauthorized()",
          },
          { at: 16, sign: "+", text: "  return user" },
        ],
      },
      {
        path: "api/auth.test.ts",
        passed: "Passed",
        rows: [
          {
            at: 23,
            sign: "+",
            text: 'test("a removed user\'s API key is refused", async () => {',
          },
          {
            at: 24,
            sign: "+",
            text: '  const user = await users.create("Member")',
          },
          {
            at: 25,
            sign: "+",
            text: "  const key = await users.createKey(user.id)",
          },
          { at: 26, sign: "+", text: "  await users.remove(user.id)" },
          {
            at: 27,
            sign: "+",
            text: '  expect((await get("/v1/orders", key)).status).toBe(401)',
          },
          { at: 28, sign: "+", text: "})" },
        ],
      },
    ] satisfies CodeFile[],
    result: {
      request: "GET /v1/orders",
      status: "401 Unauthorized",
      means: "Locked out",
    } satisfies Outcome,
  },
};
