import { story, storyAgent, storyRun } from "./story.ts";
import type { Agent, Finding, Run } from "./types.ts";

/*
 * The Sundry workspace: one coffee shop and what Lux found in it. The bug the page follows is in
 * story.ts, and the rest of the console is here. It shows only what Lux does: a bug in an open pull
 * request is reported there and checked again on the next commit, and a draft fix is for a bug found
 * on the app itself.
 */

/** The console. */
export const consoleDemo = {
  workspace: "Sundry",
  search: "Search findings, agents, fixes, and runs",
  projects: [
    { name: "Sundry shop", repo: "sundry/shop" },
    { name: "Sundry API", repo: "sundry/api" },
    { name: "Help center", repo: "sundry/help" },
  ],
  /** Started from the menu, by its agent. */
  newRun: "R-50",
};

/** What runs without a pull request. */
export const agents: Agent[] = [
  storyAgent,
  {
    id: "api",
    name: "Sundry API",
    project: "Sundry API",
    repo: "sundry/api",
    branch: "main",
    route: [
      {
        part: "Guest access",
        why: "Orders and guests share one endpoint.",
        read: "routes/orders.ts",
      },
      {
        part: "Export",
        why: "Pages are counted while new orders come in.",
        read: "routes/export.ts",
      },
    ],
  },
  {
    id: "help",
    name: "Help center",
    project: "Help center",
    repo: "sundry/help",
    branch: "main",
    route: [
      {
        part: "Search",
        why: "The index and the query go through different steps.",
        read: "lib/search.ts",
      },
      {
        part: "Uploads",
        why: "A guide can be a PDF, and each reader writes text its own way.",
        read: "lib/upload.ts",
      },
    ],
  },
];

/** Newest first. */
export const findings: Finding[] = [
  story,
  {
    id: "SUN-66",
    severity: "High",
    title: "Bank check drops the discount",
    project: "Sundry shop",
    page: "checkout/return.ts",
    age: "1d",
    run: "R-48",
    status: "triage",
    impact:
      "A customer approves $64 at the bank and comes back to a checkout asking for $80.",
    versus: ["$64", "$80"],
    expected: "The order is placed for the $64 the bank approved.",
    happened: "Checkout lost the promo code and asked to pay again.",
    suggestion:
      "Save the promo code with the checkout, and use it when the total is worked out again.",
    steps: [
      "Open the checkout with the Roaster’s collection.",
      "Apply the code WELCOME20. The total is $64.",
      "Pay with a card that needs 3-D Secure.",
      "Approve $64 on the bank’s page and come back.",
    ],
    code: {
      path: "checkout/return.ts",
      from: 12,
      lines: [
        "export async function resume(id: string) {",
        "  const saved = await checkouts.get(id)",
        "  const total = price(saved.items)",
        "  return { ...saved, total }",
        "}",
      ],
      marked: 14,
      mark: "Leaves out the code",
    },
    log: [
      {
        time: "3:20",
        kind: "read",
        text: "Checkout is saved with its promo code",
        result: "2 files",
      },
      {
        time: "4:02",
        kind: "read",
        text: "On return, the total is worked out from the items alone",
      },
      {
        time: "4:37",
        kind: "test",
        text: "Checkout asks for $80, the bank approved $64",
        result: "Failed",
        bad: true,
      },
    ],
  },
  {
    id: "SUN-63",
    severity: "Medium",
    title: "A slow payment looks like a failure",
    project: "Sundry shop",
    page: "checkout/result.tsx",
    age: "1d",
    run: "R-48",
    status: "triage",
    impact:
      "The page reports a problem while the bank is still deciding. A customer who believes it pays two times.",
    versus: ["Wait", "Pay again"],
    expected: "The page says the bank is still checking.",
    happened: "It said “Something went wrong” and offered Pay again.",
    suggestion:
      "Give a pending payment its own message, and keep asking until the bank has decided.",
    steps: [
      "Choose the test card whose bank takes a minute, and pay.",
      "Read what the page says while the payment is pending.",
      "Choose Pay again.",
    ],
    code: {
      path: "checkout/result.tsx",
      from: 21,
      lines: [
        "const payment = await getPayment(id)",
        'if (payment.status === "paid") return <Placed />',
        "return <Failed retry />",
      ],
      marked: 23,
      mark: "Also when pending",
    },
    log: [
      {
        time: "6:14",
        kind: "read",
        text: "A payment can be paid, declined, or pending",
        result: "3 files",
      },
      {
        time: "6:53",
        kind: "test",
        text: "Page says it failed, the payment is pending",
        result: "Failed",
        bad: true,
      },
    ],
  },
  {
    id: "SUN-60",
    severity: "Medium",
    title: "Exports list the same order twice",
    project: "Sundry API",
    page: "GET /v1/orders",
    age: "2d",
    run: "R-43",
    status: "fixed",
    impact:
      "An order placed during an export repeats another one in the file, so the day’s total is too high.",
    versus: ["4 orders", "1 repeated"],
    expected: "Every order is in the export once.",
    happened: "The last order of page 1 came back on page 2.",
    suggestion: "Start each page after the last order of the page before.",
    closed: "Fixed on pull request #118 at commit 9d20f6b.",
    steps: [
      "Ask for the first page of orders.",
      "Place an order.",
      "Ask for the second page and compare.",
    ],
    shot: {
      address: "GET /v1/orders?offset=2",
      blocks: [
        { as: "row", text: "1040", value: "$38", mark: "Also on page 1" },
        { as: "row", text: "1039", value: "$22" },
      ],
      fixed: [
        { as: "row", text: "1039", value: "$22", mark: "Next order" },
        { as: "row", text: "1038", value: "$64" },
      ],
    },
    log: [
      {
        time: "0:03",
        kind: "request",
        text: "GET /v1/orders returns 1041 and 1040",
        result: "200",
      },
      {
        time: "0:04",
        kind: "request",
        text: "POST /v1/orders creates 1042",
        result: "201",
      },
      {
        time: "0:05",
        kind: "request",
        text: "The second page starts with 1040 again",
        result: "Failed",
        bad: true,
      },
    ],
  },
  {
    id: "SUN-58",
    severity: "Low",
    title: "Search misses pasted German words",
    project: "Help center",
    page: "lib/search.ts",
    age: "3d",
    run: "R-44",
    status: "progress",
    impact:
      "A word copied from some PDFs finds nothing, although it looks the same on screen.",
    versus: ["3 guides", "0 guides"],
    expected: "“Rückgabe” finds the guides about returns.",
    happened: "The pasted word finds nothing.",
    suggestion: "Bring the search and the index to the same spelling of ü.",
    checked: true,
    steps: [
      "Copy “Rückgabe” from the sample invoice.",
      "Paste it into the search field.",
      "Type the same word and compare.",
    ],
    code: {
      path: "lib/search.ts",
      from: 3,
      lines: [
        "export function search(query: string) {",
        "  const words = query.toLowerCase().split(/\\s+/).filter(Boolean)",
        "  return index.filter((page) => words.every((word) => page.text.includes(word)))",
        "}",
      ],
      marked: 4,
      mark: "Keeps two forms of ü",
    },
    log: [
      {
        time: "0:52",
        kind: "read",
        text: "The index and the query go through different steps",
        result: "3 files",
      },
      {
        time: "1:36",
        kind: "test",
        text: "Searches for “Rückgabe” as a PDF writes it",
        result: "Failed",
        bad: true,
      },
      {
        time: "1:37",
        kind: "test",
        text: "Searches for the same word, typed",
        result: "3 guides",
      },
    ],
    fix: {
      title: "Compare words in one spelling",
      pr: "#120",
      state: "ready",
      cause:
        "The letter ü can be stored as one character, or as u followed by two dots. The index has the first form and the PDF has the second. Queries and pages now go through the same step, which turns one into the other.",
      files: [
        { path: "lib/search-text.ts", add: 2, del: 0, isNew: true },
        { path: "lib/search.ts", add: 2, del: 1 },
        { path: "scripts/build-index.ts", add: 2, del: 1 },
        { path: "scripts/lux-regression.mts", add: 11, del: 0, isNew: true },
      ],
      checks: [
        { text: "Guides for a pasted word", was: "0", now: "3" },
        { text: "Regression check", was: "failed", now: "passed" },
        { text: "npm run test", was: "", now: "passed" },
      ],
    },
  },
  {
    id: "SUN-64",
    severity: "Critical",
    title: "Order page can show someone else’s address",
    project: "Sundry shop",
    page: "Account",
    age: "4d",
    run: "R-47",
    status: "fixed",
    impact:
      "For five minutes after a customer opens an order, anyone with the link sees the customer’s name and home address.",
    versus: ["Hidden", "Shown"],
    expected: "Jake gets “Not found” for an order that Leo placed.",
    happened: "Jake was sent the page that was saved for Leo.",
    suggestion: "Keep pages that read the session out of the shared cache.",
    closed: "Fixed on pull request #131 at commit 4be19c2.",
    steps: [
      "Sign up as Leo, place an order, and open its page.",
      "Sign up as Jake in another session.",
      "Open the same link within 5 minutes.",
    ],
    shot: {
      address: "/account/orders/1042, as Jake",
      blocks: [
        { as: "head", text: "Order 1042" },
        { as: "row", text: "Name", value: "Leo Duarte" },
        {
          as: "row",
          text: "Address",
          value: "22 Mill Lane",
          mark: "Someone else’s",
        },
      ],
      fixed: [
        { as: "head", text: "Not found" },
        {
          as: "note",
          text: "There is no such order in your account.",
          mark: "Private",
        },
      ],
    },
    log: [
      {
        time: "0:06",
        kind: "click",
        text: "Opens order 1042 as Leo, who placed it",
        result: "200",
      },
      {
        time: "0:07",
        kind: "request",
        text: "The answer says anyone may keep it for 300 seconds",
        result: "200",
      },
      { time: "1:12", kind: "click", text: "Opens the same link as Jake" },
      {
        time: "1:12",
        kind: "request",
        text: "GET /account/orders/1042 sends Leo’s address to Jake",
        result: "Failed",
        bad: true,
      },
    ],
  },
];

/** Newest first. `findings` are the ones that run recorded. */
export const runs: Run[] = [
  {
    id: "R-50",
    project: "Sundry shop",
    agent: storyAgent.id,
    title: "Cart",
    kind: "manual",
    change:
      "The cart is saved in the browser and in the database, so Lux checked that they agree.",
    when: "now",
    tested: "Cart",
    actions: 21,
    minutes: 4,
    cost: "$0.38",
    starts: true,
    findings: [],
    timeline: [
      {
        time: "0:31",
        kind: "read",
        text: "Follows the cart from the page to the database",
        result: "5 files",
      },
      {
        time: "1:48",
        kind: "test",
        text: "Changes the amount to 3, and the cart keeps it",
        result: "Passed",
      },
      {
        time: "3:35",
        kind: "test",
        text: "The cart is the same a day later",
        result: "Passed",
      },
    ],
  },
  {
    id: "R-49",
    project: "Sundry API",
    agent: "api",
    title: "Guest access",
    kind: "manual",
    change:
      "Orders and guests share one endpoint, so Lux checked what a guest can reach.",
    when: "now",
    tested: "Guest access",
    actions: 14,
    minutes: 3,
    cost: "$0.21",
    live: true,
    findings: [],
    timeline: [
      {
        time: "0:41",
        kind: "test",
        text: "100 requests as a guest, the next returns 429",
        result: "Passed",
      },
      {
        time: "1:24",
        kind: "test",
        text: "GET /v1/orders as a guest returns 401",
        result: "Passed",
      },
    ],
  },
  storyRun,
  {
    id: "R-46",
    project: "Sundry API",
    pr: "#118",
    commit: "9d20f6b",
    title: "Export orders in pages",
    kind: "merged",
    change:
      "Each page starts after the last order of the page before. 3 files changed since the last test.",
    when: "1d",
    tested: "Orders export",
    actions: 9,
    minutes: 2,
    cost: "$0.14",
    checks: "SUN-60",
    at: "16:20",
    tests: [{ flow: "Export while orders come in", works: true }],
    findings: [],
    timeline: [
      {
        time: "0:02",
        kind: "request",
        text: "GET /v1/orders returns the first page",
        result: "Passed",
      },
      {
        time: "0:03",
        kind: "request",
        text: "POST /v1/orders between the pages",
        result: "Passed",
      },
      {
        time: "0:04",
        kind: "request",
        text: "The second page repeats nothing",
        result: "Passed",
      },
    ],
  },
  {
    id: "R-48",
    project: "Sundry shop",
    agent: storyAgent.id,
    title: "Payments",
    kind: "scheduled",
    change:
      "The bank answers after the page has moved on, so Lux followed a payment through both.",
    when: "1d",
    at: "2:00",
    tested: "Payments",
    actions: 62,
    minutes: 9,
    cost: "$0.84",
    findings: ["SUN-66", "SUN-63"],
    timeline: [
      {
        time: "4:37",
        kind: "test",
        text: "Checkout asks for $80, the bank approved $64",
        finding: "SUN-66",
      },
      {
        time: "6:53",
        kind: "test",
        text: "Page says it failed, the payment is pending",
        finding: "SUN-63",
      },
      {
        time: "8:40",
        kind: "test",
        text: "A refresh during payment keeps the checkout",
        result: "Passed",
      },
    ],
  },
  {
    id: "R-43",
    project: "Sundry API",
    pr: "#118",
    commit: "1fe8c33",
    title: "Export orders in pages",
    kind: "merged",
    change:
      "GET /v1/orders returns up to 100 orders at a time. 2 files changed.",
    when: "2d",
    tested: "Orders export",
    actions: 29,
    minutes: 6,
    cost: "$0.52",
    at: "17:32",
    tests: [
      { flow: "Export while orders come in", works: false },
      { flow: "Ask for orders as a guest", works: true },
    ],
    findings: ["SUN-60"],
    timeline: [
      {
        time: "0:03",
        kind: "request",
        text: "GET /v1/orders returns the newest first",
        result: "Passed",
      },
      {
        time: "0:05",
        kind: "request",
        text: "The second page starts with 1040 again",
        finding: "SUN-60",
      },
      {
        time: "5:08",
        kind: "request",
        text: "GET /v1/orders as a guest returns 401",
        result: "Passed",
      },
    ],
  },
  {
    id: "R-44",
    project: "Help center",
    agent: "help",
    title: "Search",
    kind: "manual",
    change:
      "The index and the query go through different steps, so Lux searched for the same word in both.",
    when: "3d",
    tested: "Search",
    actions: 18,
    minutes: 4,
    cost: "$0.28",
    at: "11:08",
    findings: ["SUN-58"],
    timeline: [
      {
        time: "0:52",
        kind: "read",
        text: "The index and the query go through different steps",
        result: "3 files",
      },
      {
        time: "1:36",
        kind: "test",
        text: "Searches for “Rückgabe” as a PDF writes it",
        finding: "SUN-58",
      },
      {
        time: "3:12",
        kind: "test",
        text: "English searches find their guides",
        result: "Passed",
      },
    ],
  },
  {
    id: "R-52",
    project: "Sundry shop",
    pr: "#131",
    commit: "4be19c2",
    title: "Faster account pages",
    kind: "open",
    change:
      "Order pages stay out of the shared cache. 2 files changed since the last test.",
    when: "4d",
    at: "11:05",
    tested: "Order page",
    actions: 18,
    minutes: 3,
    cost: "$0.27",
    checks: "SUN-64",
    tests: [
      { flow: "Open an order as its buyer", works: true },
      { flow: "Open the same link as someone else", works: true },
    ],
    findings: [],
    timeline: [
      {
        time: "0:07",
        kind: "click",
        text: "Opens the order as Leo, who placed it",
        result: "200",
      },
      {
        time: "1:02",
        kind: "request",
        text: "GET /account/orders/1042 as Jake returns 404",
        result: "Passed",
      },
      {
        time: "2:31",
        kind: "request",
        text: "Product pages are still saved close to the customer",
        result: "Passed",
      },
    ],
  },
  {
    id: "R-47",
    project: "Sundry shop",
    pr: "#131",
    commit: "c07d1e5",
    title: "Faster account pages",
    kind: "open",
    change:
      "Order pages are saved close to the customer, so they load faster. 2 files changed.",
    when: "4d",
    at: "10:32",
    tested: "Order page",
    actions: 31,
    minutes: 5,
    cost: "$0.46",
    tests: [
      { flow: "Open the same link as someone else", works: false },
      { flow: "Open an order as its buyer", works: true },
      { flow: "Open a product page", works: true },
    ],
    findings: ["SUN-64"],
    timeline: [
      {
        time: "0:06",
        kind: "click",
        text: "Opens order 1042 as Leo, who placed it",
        result: "200",
      },
      {
        time: "0:07",
        kind: "request",
        text: "The answer says anyone may keep it for 300 seconds",
        result: "200",
      },
      {
        time: "1:12",
        kind: "request",
        text: "GET /account/orders/1042 sends Leo’s address to Jake",
        finding: "SUN-64",
      },
      {
        time: "4:18",
        kind: "request",
        text: "Product pages still load fast",
        result: "Passed",
      },
    ],
  },
  {
    id: "R-42",
    project: "Sundry API",
    agent: "api",
    title: "Guest access",
    kind: "manual",
    change:
      "Orders and guests share one endpoint, so Lux checked what a guest can reach.",
    when: "4d",
    tested: "Guest access",
    actions: 22,
    minutes: 3,
    cost: "$0.24",
    at: "10:15",
    findings: [],
    timeline: [
      {
        time: "1:02",
        kind: "test",
        text: "100 requests as a guest, the next returns 429",
        result: "Passed",
      },
      {
        time: "2:34",
        kind: "test",
        text: "GET /v1/orders as a guest returns 401",
        result: "Passed",
      },
    ],
  },
  {
    id: "R-39",
    project: "Sundry shop",
    pr: "#116",
    commit: "a93c7d0",
    title: "Sign in with a code",
    kind: "open",
    change:
      "Customers sign in with a code sent to their phone. 5 files changed.",
    when: "4d",
    tested: "Sign in",
    actions: 6,
    minutes: 3,
    cost: "$0.19",
    at: "9:26",
    stopped:
      "The sign-in page asked for a code that was sent to a phone. Tests of pull requests have no saved logins, so Lux could not sign in.",
    notTested: [
      { flow: "Sign in with a code", reason: "The code goes to a phone." },
    ],
    findings: [],
    timeline: [
      { time: "0:04", kind: "click", text: "Enters a phone number" },
      {
        time: "0:05",
        kind: "request",
        text: "POST /api/codes returns 202",
        result: "Passed",
      },
      {
        time: "3:05",
        kind: "click",
        text: "Waits 3 minutes for the code",
        result: "Stopped",
      },
    ],
  },
  {
    id: "R-41",
    project: "Help center",
    pr: "#115",
    commit: "60d4b1f",
    title: "Search on every page",
    kind: "merged",
    change:
      "The search field moves into the header of every page. 4 files changed.",
    when: "5d",
    tested: "Search",
    actions: 24,
    minutes: 5,
    cost: "$0.33",
    at: "14:03",
    tests: [
      { flow: "Search from any page", works: true },
      { flow: "Open a result and go back", works: true },
    ],
    findings: [],
    timeline: [
      {
        time: "0:03",
        kind: "click",
        text: "Searches for “grind size”",
        result: "4 results",
      },
      {
        time: "0:04",
        kind: "request",
        text: "GET /help/search returns 200",
        result: "Passed",
      },
      {
        time: "4:06",
        kind: "click",
        text: "Opens the first result",
        result: "Opens",
      },
    ],
  },
  {
    id: "R-40",
    project: "Sundry shop",
    pr: "#112",
    commit: "d7720ce",
    title: "Remember the grind size",
    kind: "merged",
    change:
      "The shop remembers the last grind for each customer. 3 files changed.",
    when: "6d",
    tested: "Order history",
    actions: 33,
    minutes: 6,
    cost: "$0.57",
    at: "9:47",
    tests: [
      { flow: "Order the last coffee again", works: true },
      { flow: "Change the grind", works: true },
    ],
    findings: [],
    timeline: [
      {
        time: "0:04",
        kind: "click",
        text: "Picks a coarse grind",
        result: "Saved",
      },
      {
        time: "0:06",
        kind: "request",
        text: "GET /api/profile sends back coarse",
        result: "Passed",
      },
      {
        time: "5:07",
        kind: "click",
        text: "Orders again with the same grind",
        result: "Added",
      },
    ],
  },
];
