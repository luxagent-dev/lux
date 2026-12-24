import type { IconName } from "../icons.tsx";
import type { Agent, EventKind, Finding, ReplayRun, Run } from "./types.ts";

/*
 * The Sundry workspace: one coffee shop, its pull requests, and what Lux found in them.
 * The console, How it works, the replay and the feature cards all read from it. It shows only what
 * Lux does: a bug in an open pull request is reported there and checked again on the next commit,
 * and a draft fix is for a bug found on the app itself.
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
  {
    id: "checkout",
    name: "Checkout",
    project: "Sundry shop",
    address: "staging.sundry.example",
    task: "Buy a coffee as a new customer. Try promo codes, slow banks, and declined cards.",
    schedule: "Every day at 2:00 AM",
  },
  {
    id: "cart",
    name: "Cart",
    project: "Sundry shop",
    address: "staging.sundry.example",
    task: "Add, change, and remove coffees. Come back later and check that the cart is the same.",
  },
  {
    id: "help-search",
    name: "Help search",
    project: "Help center",
    address: "help.sundry.example",
    task: "Search for answers in English and German, the way customers type and paste.",
  },
  {
    id: "guest-limits",
    name: "Guest limits",
    project: "Sundry API",
    address: "api.sundry.example",
    task: "Check that guests are limited to 100 requests a minute and cannot read orders.",
  },
];

/** Newest first. */
export const findings: Finding[] = [
  {
    id: "SUN-66",
    severity: "High",
    title: "Bank check drops the discount",
    project: "Sundry shop",
    page: "Checkout",
    age: "13m",
    run: "R-48",
    status: "triage",
    impact:
      "A customer approves $64 at the bank and comes back to a checkout asking for $80.",
    versus: ["$64", "$80"],
    expected: "The order is placed for the $64 the bank approved.",
    happened: "Checkout lost the promo code and asked to pay again.",
    suggestion:
      "Checkout is rebuilt from a copy of the cart made before the code was entered. Save the cart’s ID instead, and read the cart again on return.",
    steps: [
      "Open the checkout with the Roaster’s collection.",
      "Apply the code WELCOME20. The total is $64.",
      "Pay with a card that needs 3-D Secure.",
      "Approve $64 on the bank’s page and come back.",
    ],
    shot: {
      address: "Back from the bank",
      blocks: [
        { as: "note", text: "Your cart changed. Check the total, then pay." },
        { as: "row", text: "Discount", value: "$0", mark: "Was −$16" },
        { as: "row", text: "Total", value: "$80" },
        { as: "button", text: "Pay $80" },
      ],
      fixed: [
        { as: "head", text: "Order placed" },
        { as: "row", text: "Subtotal", value: "$80" },
        { as: "row", text: "Discount", value: "−$16", mark: "Kept" },
        { as: "row", text: "Total", value: "$64" },
      ],
    },
    log: [
      { time: "0:04", kind: "click", text: "Applies WELCOME20", result: "$64" },
      {
        time: "0:11",
        kind: "click",
        text: "Pays, and the bank asks to confirm $64",
        result: "$64",
      },
      {
        time: "0:19",
        kind: "click",
        text: "Approves at the bank and comes back",
      },
      {
        time: "0:19",
        kind: "request",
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
    page: "Checkout",
    age: "18m",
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
    shot: {
      address: "/checkout/result",
      blocks: [
        { as: "head", text: "Something went wrong", mark: "Still pending" },
        { as: "note", text: "Your payment could not be completed." },
        { as: "button", text: "Pay again" },
      ],
      fixed: [
        { as: "head", text: "Your bank is still checking", mark: "Pending" },
        {
          as: "note",
          text: "You do not need to pay again. This page changes as soon as the bank answers.",
        },
      ],
    },
    log: [
      { time: "6:50", kind: "click", text: "Pays $64" },
      {
        time: "6:52",
        kind: "request",
        text: "GET /api/payments/318 returns pending",
        result: "200",
      },
      {
        time: "6:53",
        kind: "measure",
        text: "Page says it failed, the payment is pending",
        result: "Failed",
        bad: true,
      },
      { time: "6:58", kind: "click", text: "Chooses Pay again" },
      {
        time: "7:00",
        kind: "request",
        text: "GET /api/payments lists two payments of $64",
        result: "200",
      },
    ],
  },
  {
    id: "SUN-62",
    severity: "Medium",
    title: "Pay bar covers the error on small phones",
    project: "Sundry shop",
    page: "Checkout",
    age: "19m",
    run: "R-48",
    status: "triage",
    impact:
      "In German, the only text that says what to fix is behind the Pay button, so the customer cannot go on.",
    versus: ["In view", "Covered"],
    expected: "The whole message can be read.",
    happened: "The pay bar covers two of its three lines.",
    suggestion:
      "Leave room for the pay bar when the page scrolls, and scroll to the message too.",
    steps: [
      "Open the checkout in German at 360 by 340.",
      "Enter an expiry date in the past.",
      "Tap Pay.",
    ],
    shot: {
      address: "/de/checkout, 360 px wide",
      phone: true,
      blocks: [
        { as: "field", text: "Ablaufdatum", value: "04 / 24" },
        {
          as: "note",
          text: "Ihre Karte ist abgelaufen. Bitte prüfen Sie das Datum oder nehmen Sie eine andere Karte.",
          mark: "Covered",
          look: "faint",
        },
        { as: "button", text: "64 $ bezahlen" },
      ],
      fixed: [
        { as: "field", text: "Ablaufdatum", value: "04 / 24" },
        {
          as: "note",
          text: "Ihre Karte ist abgelaufen. Bitte prüfen Sie das Datum oder nehmen Sie eine andere Karte.",
          mark: "In view",
        },
        { as: "button", text: "64 $ bezahlen" },
      ],
    },
    log: [
      {
        time: "4:24",
        kind: "click",
        text: "Enters 04 / 24 as the expiry date",
      },
      { time: "4:26", kind: "click", text: "Taps Pay" },
      {
        time: "4:26",
        kind: "measure",
        text: "Pay bar covers the error",
        result: "Failed",
        bad: true,
      },
    ],
  },
  {
    id: "SUN-64",
    severity: "Critical",
    title: "Order page can show someone else’s address",
    project: "Sundry shop",
    page: "Account",
    age: "39m",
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
  {
    id: "SUN-65",
    severity: "High",
    title: "Retrying after a timeout charges twice",
    project: "Sundry shop",
    page: "Payment",
    age: "9h",
    run: "R-51",
    status: "progress",
    impact:
      "When the bank is slow and the customer tries again, the first payment and the second go through.",
    versus: ["1 charge", "2 charges"],
    expected: "A retry finds the payment that is under way.",
    happened: "The retry was sent as a new payment.",
    suggestion:
      "Keep one open payment for each checkout on the server, so a retry finds it.",
    checked: true,
    steps: [
      "Choose the test card whose bank takes 12 seconds.",
      "Pay, and wait for the page to give up after 10.",
      "Choose Try again.",
    ],
    shot: {
      address: "/account/payments",
      blocks: [
        { as: "head", text: "Card payments" },
        { as: "row", text: "Today, 10:41", value: "$64" },
        {
          as: "row",
          text: "Today, 10:41",
          value: "$64",
          mark: "Charged again",
        },
      ],
      fixed: [
        { as: "head", text: "Card payments" },
        { as: "row", text: "Today, 10:41", value: "$64", mark: "One charge" },
      ],
    },
    log: [
      {
        time: "2:31",
        kind: "click",
        text: "Pays, with a bank that takes 12 seconds",
      },
      {
        time: "2:41",
        kind: "request",
        text: "POST /api/payments, the page stops waiting",
        result: "10 s",
      },
      { time: "2:42", kind: "click", text: "Chooses Try again" },
      {
        time: "2:44",
        kind: "request",
        text: "One checkout, and two charges of $64",
        result: "Failed",
        bad: true,
      },
    ],
    fix: {
      title: "Keep one open payment for each checkout",
      pr: "#135",
      state: "draft",
      cause:
        "The browser makes a new idempotency key on every attempt, so the provider cannot tell a retry from a second payment. The key now belongs to the payment on the server, and the database allows one open payment for each checkout. A declined payment closes it, so another card still works.",
      files: [
        { path: "components/pay.tsx", add: 1, del: 2 },
        { path: "api/payments.ts", add: 3, del: 2 },
        { path: "lib/payments.ts", add: 7, del: 3 },
        {
          path: "migrations/0042_one_open_payment.sql",
          add: 4,
          del: 0,
          isNew: true,
        },
        { path: "scripts/lux-regression.mts", add: 14, del: 0, isNew: true },
      ],
      checks: [
        { text: "Charges after a retry", was: "2", now: "1" },
        { text: "Regression check", was: "failed", now: "passed" },
        { text: "npm run test", was: "", now: "passed" },
      ],
    },
  },
  {
    id: "SUN-61",
    severity: "Medium",
    title: "Choosing an address loses keyboard focus",
    project: "Sundry shop",
    page: "Delivery",
    age: "1d",
    run: "R-45",
    status: "triage",
    impact:
      "People who use a keyboard or a screen reader are sent out of the form, and have to find their way back.",
    versus: ["Kept", "Lost"],
    expected: "Focus stays in the address field.",
    happened: "Focus went to the page itself.",
    suggestion: "Make the field a combobox, so focus never leaves it.",
    steps: [
      "Type the start of an address, with the keyboard only.",
      "Move to the first suggestion and press Enter.",
      "Go on to the next field.",
    ],
    shot: {
      address: "/checkout/delivery",
      blocks: [
        {
          as: "field",
          text: "Address",
          value: "14 Harbour Street",
          mark: "Focus lost",
        },
        { as: "field", text: "Flat or floor" },
      ],
      fixed: [
        {
          as: "field",
          text: "Address",
          value: "14 Harbour Street",
          mark: "Focus kept",
        },
        { as: "field", text: "Flat or floor" },
      ],
    },
    log: [
      {
        time: "0:08",
        kind: "click",
        text: "Types “14 Harb”",
        result: "4 places",
      },
      { time: "0:11", kind: "click", text: "Chooses the first one with Enter" },
      {
        time: "0:11",
        kind: "measure",
        text: "Focus is on the page, not on a field",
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
    page: "Search",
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
    shot: {
      address: "/de/search",
      blocks: [
        { as: "field", text: "Rückgabe" },
        { as: "note", text: "Keine Ergebnisse", mark: "Should be 3" },
      ],
      fixed: [
        { as: "field", text: "Rückgabe" },
        { as: "row", text: "Eine Bestellung zurückgeben", mark: "Found" },
        { as: "row", text: "Rückgabe ohne Rechnung" },
      ],
    },
    log: [
      {
        time: "0:05",
        kind: "click",
        text: "Pastes “Rückgabe” from the invoice",
      },
      {
        time: "0:05",
        kind: "request",
        text: "GET /help/search returns 0 guides",
        result: "Failed",
        bad: true,
      },
      {
        time: "0:08",
        kind: "click",
        text: "Types the same word",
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
];

/** Newest first. `findings` are the ones that run recorded. */
export const runs: Run[] = [
  {
    id: "R-50",
    project: "Sundry shop",
    agent: "cart",
    title: "Cart",
    kind: "manual",
    change: "Add, change, and remove coffees, then come back later.",
    when: "now",
    tested: "Cart",
    actions: 21,
    minutes: 4,
    cost: "$0.38",
    starts: true,
    findings: [],
    timeline: [
      {
        time: "0:03",
        kind: "click",
        text: "Adds the house blend",
        result: "Added",
      },
      {
        time: "0:45",
        kind: "click",
        text: "Changes the amount to 3",
        result: "$54",
      },
      {
        time: "1:48",
        kind: "request",
        text: "PATCH /api/cart sends back 3",
        result: "Passed",
      },
      {
        time: "3:35",
        kind: "measure",
        text: "The cart is the same after a reload",
        result: "Passed",
      },
    ],
  },
  {
    id: "R-49",
    project: "Help center",
    pr: "#137",
    commit: "e81b0a4",
    title: "Shorter shipping guide",
    kind: "open",
    change: "The shipping guide goes from 9 steps to 3. 1 file changed.",
    when: "now",
    tested: "Shipping guide",
    actions: 14,
    minutes: 3,
    cost: "$0.21",
    live: true,
    tests: [
      { flow: "Find the delivery time", works: true },
      { flow: "Follow the tracking link", works: true },
    ],
    findings: [],
    timeline: [
      {
        time: "0:02",
        kind: "click",
        text: "Opens the shipping guide",
        result: "Opens",
      },
      {
        time: "0:43",
        kind: "request",
        text: "GET /help/shipping returns 200",
        result: "Passed",
      },
      {
        time: "1:24",
        kind: "click",
        text: "Follows the tracking link",
        result: "Opens",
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
    when: "6m",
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
    id: "R-48",
    project: "Sundry shop",
    pr: "#128",
    commit: "70af3c8",
    title: "Resume a saved checkout",
    kind: "open",
    change:
      "Checkout is saved, so a refresh or a trip to the bank no longer loses it. 3 files changed.",
    when: "12m",
    tested: "Checkout",
    actions: 62,
    minutes: 9,
    cost: "$0.84",
    tests: [
      { flow: "Come back from the bank with a promo code", works: false },
      { flow: "Pay in German on a small phone", works: false },
      { flow: "Pay with a slow bank", works: false },
      { flow: "Refresh during payment", works: true },
      { flow: "Order history", works: true },
    ],
    notTested: [
      { flow: "Saved cards", reason: "Needs a customer with a saved card." },
    ],
    findings: ["SUN-66", "SUN-63", "SUN-62"],
    timeline: [
      { time: "0:04", kind: "click", text: "Applies WELCOME20", result: "$64" },
      {
        time: "0:11",
        kind: "click",
        text: "Pays, and the bank asks to confirm $64",
        result: "$64",
      },
      {
        time: "0:19",
        kind: "request",
        text: "Checkout asks for $80, the bank approved $64",
        finding: "SUN-66",
      },
      {
        time: "4:26",
        kind: "measure",
        text: "Pay bar covers the error",
        finding: "SUN-62",
      },
      {
        time: "6:53",
        kind: "measure",
        text: "Page says it failed, the payment is pending",
        finding: "SUN-63",
      },
      {
        time: "8:40",
        kind: "request",
        text: "Refresh during payment keeps the checkout",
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
    when: "38m",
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
    id: "R-51",
    project: "Sundry shop",
    agent: "checkout",
    title: "Checkout",
    kind: "scheduled",
    change:
      "Buy a coffee as a new customer. Try promo codes, slow banks, and declined cards.",
    when: "9h",
    tested: "Checkout",
    actions: 88,
    minutes: 14,
    cost: "$1.12",
    at: "2:00",
    findings: ["SUN-65"],
    timeline: [
      {
        time: "0:03",
        kind: "click",
        text: "Fills a cart with coffee for $64",
        result: "Added",
      },
      {
        time: "2:44",
        kind: "request",
        text: "One checkout, and two charges of $64",
        finding: "SUN-65",
      },
      {
        time: "7:20",
        kind: "click",
        text: "Pays with another card after a decline",
        result: "Paid",
      },
      {
        time: "9:11",
        kind: "request",
        text: "POST /api/orders returns 201",
        result: "Passed",
      },
    ],
  },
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
    id: "R-45",
    project: "Sundry shop",
    pr: "#127",
    commit: "b5512ed",
    title: "Suggest delivery addresses",
    kind: "open",
    change:
      "The address field suggests places as the customer types. 4 files changed.",
    when: "1d",
    tested: "Delivery address",
    actions: 57,
    minutes: 8,
    cost: "$0.79",
    at: "15:41",
    tests: [
      { flow: "Choose an address with the keyboard", works: false },
      { flow: "Choose an address with the mouse", works: true },
      { flow: "Type an address by hand", works: true },
    ],
    findings: ["SUN-61"],
    timeline: [
      {
        time: "0:08",
        kind: "click",
        text: "Types “14 Harb”",
        result: "4 places",
      },
      {
        time: "0:11",
        kind: "measure",
        text: "Focus is on the page, not on a field",
        finding: "SUN-61",
      },
      {
        time: "3:19",
        kind: "request",
        text: "Late answers never replace newer ones",
        result: "Passed",
      },
      {
        time: "7:27",
        kind: "click",
        text: "Types an address the search does not know",
        result: "Saved",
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
    agent: "help-search",
    title: "Help search",
    kind: "manual",
    change:
      "Search for answers in English and German, the way customers type and paste.",
    when: "3d",
    tested: "Help search",
    actions: 18,
    minutes: 4,
    cost: "$0.28",
    at: "11:08",
    findings: ["SUN-58"],
    timeline: [
      {
        time: "0:05",
        kind: "request",
        text: "GET /help/search returns 0 guides",
        finding: "SUN-58",
      },
      {
        time: "0:08",
        kind: "click",
        text: "Types the same word",
        result: "3 guides",
      },
      {
        time: "3:12",
        kind: "click",
        text: "Opens the first guide",
        result: "Opens",
      },
    ],
  },
  {
    id: "R-42",
    project: "Sundry API",
    agent: "guest-limits",
    title: "Guest limits",
    kind: "manual",
    change:
      "Check that guests are limited to 100 requests a minute and cannot read orders.",
    when: "4d",
    tested: "Guest limits",
    actions: 22,
    minutes: 3,
    cost: "$0.24",
    at: "10:15",
    findings: [],
    timeline: [
      {
        time: "1:02",
        kind: "request",
        text: "100 requests as a guest, the next returns 429",
        result: "Passed",
      },
      {
        time: "2:34",
        kind: "request",
        text: "GET /v1/coffees after a minute returns 200",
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

/*
 * How it works follows one finding from pull request #131 through three cards. Everything the console
 * also says is read from the finding and its run, so the two cannot disagree.
 */
const told = findings.find((f) => f.id === "SUN-64") as Finding;
const toldRun = runs.find((r) => r.id === told.run) as Run;

/** Card 1: the change, and what it makes worth testing. */
export const plan = {
  title: toldRun.title,
  note: `Pull request ${toldRun.pr}`,
  files: [
    { name: "cache-rules.ts", change: "+1" },
    { name: "respond.ts", change: "+2 −1" },
  ],
  parts: [
    {
      icon: "click",
      title: "To try",
      items: [
        "Open an order as its buyer",
        "Open the same link as someone else",
      ],
    },
    {
      icon: "user",
      title: "Test customers",
      items: ["Leo, places an order", "Jake, another customer"],
    },
  ] as { icon: IconName; title: string; items: string[] }[],
};

/** Card 2: what was recorded on the way to the finding. */
export const session = { title: toldRun.tested, rows: told.log };

/** Card 3: the next commit on the pull request, and the same steps with it and without it. */
export const proof = {
  title: told.title,
  note: `Pull request ${toldRun.pr}, commit 4be19c2`,
  toggle: "Your fix",
  /** The line that matters in that commit. */
  diff: {
    file: "server/cache-rules.ts",
    before: 'cache: "public, s-maxage=300"',
    after: 'cache: "private, no-store"',
  },
  steps: [
    {
      kind: "click",
      text: "Open the order as Leo",
      was: "opens",
      now: "opens",
    },
    {
      kind: "request",
      text: "Open it as Jake",
      was: "opens",
      now: "not found",
    },
    {
      kind: "request",
      text: "Open a product page",
      was: "opens",
      now: "opens",
    },
  ] as { kind: EventKind; text: string; was: string; now: string }[],
};

/**
 * The replay: three findings from the same review. What is on screen is worked out from the steps,
 * so going back in time, or turning the fix on, needs nothing extra.
 */
export const replayDemo = {
  shop: "Sundry",
  item: { name: "Roaster’s collection", size: "3 × 340 g, whole bean" },
  code: "WELCOME20",
  price: 80,
  discount: 16,
  bank: { title: "Confirm this payment", approve: "Approve", cancel: "Cancel" },
  slow: {
    before: {
      title: "Something went wrong",
      text: "Your payment could not be completed.",
      action: "Pay again",
    },
    after: {
      title: "Your bank is still checking",
      text: "You do not need to pay again.",
    },
    paid: { title: "Order placed", text: "Charged one time, $64." },
    again: { title: "Paying again", text: "A second payment of $64." },
  },
  german: {
    title: "Zahlung",
    card: "Kartennummer",
    expiry: "Ablaufdatum",
    old: "04 / 24",
    next: "04 / 29",
    error:
      "Ihre Karte ist abgelaufen. Bitte prüfen Sie das Datum oder nehmen Sie eine andere Karte.",
    pay: "64 $ bezahlen",
  },
  /** Seconds. */
  length: 8,
  modes: { before: "Before", after: "After" },
  seeFix: "See it fixed",
  /** Opens the finding in the console. */
  fixLink: "See the finding",
  runs: [
    {
      id: "discount",
      finding: "SUN-66",
      tab: "Discount",
      title: "Bank check drops the discount",
      device: "Laptop",
      steps: [
        {
          at: 1.8,
          kind: "click",
          does: "apply",
          text: "Applies WELCOME20, total $64",
        },
        { at: 2.9, kind: "click", does: "pay", text: "Pays $64" },
        {
          at: 4.3,
          kind: "click",
          does: "approve",
          text: "Confirms $64 with the bank",
        },
        {
          at: 5,
          kind: "request",
          does: "return",
          text: "Comes back, asked for $80",
          fixed: "Comes back, paid $64",
          fails: true,
        },
        {
          at: 6.4,
          kind: "measure",
          text: "Discount is gone from the order",
          fixed: "Order placed, discount kept",
        },
      ],
      end: "The bank approved $64, and the shop asks for $80.",
      fixed: "The discount is still there after the bank.",
    },
    {
      id: "covered",
      finding: "SUN-62",
      tab: "Pay bar",
      title: "Pay bar covers the error",
      device: "Phone",
      steps: [
        {
          at: 1.4,
          kind: "click",
          does: "expiry",
          text: "Enters an old date, in German",
        },
        {
          at: 2.6,
          kind: "click",
          does: "send",
          text: "Taps Pay",
        },
        {
          at: 3.4,
          kind: "measure",
          does: "measure",
          text: "Pay bar hides the error",
          fixed: "Error is in full view",
          fails: true,
        },
        {
          at: 4.8,
          kind: "measure",
          text: "Nothing in view says what to fix",
          fixed: "It says the card has expired",
        },
        {
          at: 6.2,
          kind: "click",
          does: "leave",
          text: "Pay does nothing again",
          fixed: "Corrects the date",
        },
      ],
      end: "The customer can’t see what went wrong, or pay.",
      fixed: "The message is in view, and the date can be fixed.",
    },
    {
      id: "slow",
      finding: "SUN-63",
      tab: "Slow bank",
      title: "A slow payment looks failed",
      device: "Laptop",
      steps: [
        { at: 1, kind: "click", does: "pay", text: "Pays $64" },
        { at: 2, kind: "request", text: "GET /api/payments, still pending" },
        {
          at: 2.8,
          kind: "measure",
          does: "result",
          text: "Page says it failed",
          fixed: "Page says the bank is checking",
          fails: true,
        },
        {
          at: 4.4,
          kind: "request",
          text: "Payment is still pending",
          fixed: "Payment is still pending",
        },
        {
          at: 6,
          kind: "click",
          does: "again",
          text: "Pays again",
          fixed: "Order placed, one charge",
          fixedKind: "request",
        },
      ],
      end: "The customer pays two times for one order.",
      fixed: "The customer waits, and pays one time.",
    },
  ] as ReplayRun[],
};
