import type { IconName } from "../icons.tsx";
import type { Finding, ReplayRun, Run } from "./types.ts";

/*
 * The Sundry workspace: one coffee shop, its pull requests, and what Lux found in them.
 * The console, How it works, the replay and the feature cards all read from it.
 */

/** The console. */
export const consoleDemo = {
  workspace: "Sundry",
  search: "Search findings, files, flows, and runs",
  projects: [
    { name: "Sundry shop", repo: "sundry/shop" },
    { name: "Sundry API", repo: "sundry/api" },
    { name: "Help center", repo: "sundry/help" },
  ],
  /** Offered under "New review". */
  newRun: "R-50",
};

/** Newest first, and pull requests share one count across the projects. */
export const findings: Finding[] = [
  {
    id: "SUN-66",
    tag: "Bug",
    severity: "High",
    title: "Bank check drops the discount",
    project: "Sundry shop",
    page: "Checkout",
    by: "request",
    age: "13m",
    file: "lib/checkout-session.ts",
    line: 19,
    run: "R-48",
    status: "open",
    impact:
      "A customer approves $64 at the bank and comes back to a checkout asking for $80.",
    versus: ["$64", "$80"],
    expected: "The order is placed for the $64 the bank approved.",
    happened: "Checkout lost the promo code and asked to pay again.",
    missed: "No test leaves the site and comes back.",
    steps: [
      "Open the checkout with the Roaster’s collection.",
      "Apply the code WELCOME20. The total is $64.",
      "Pay with a card that needs 3-D Secure.",
      "Approve $64 on the bank’s page and come back.",
    ],
    code: "return saved.cart",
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
      {
        time: "0:21",
        kind: "thought",
        text: "Renata: “I approved it at $64. Why does it say $80?”",
      },
    ],
    confirmed:
      "A fresh session left for the bank, came back, and was asked for $80 again.",
    fix: {
      title: "Read the cart again after the bank",
      pr: "#136",
      cause:
        "Checkout saves a copy of the cart when it opens, before any code is entered. On return from the bank it is rebuilt from that copy, so the total no longer matches the approval, no order is placed, and the customer has to pay again. The fix saves only the cart’s ID, so the return reads the cart as it is now.",
      files: [
        { path: "lib/checkout-session.ts", add: 5, del: 4 },
        { path: "tests/checkout-return.spec.ts", add: 24, del: 0, isNew: true },
      ],
      checks: [
        { kind: "click", text: "Apply WELCOME20", was: "$64", now: "$64" },
        { kind: "click", text: "Approve at the bank", was: "$64", now: "$64" },
        {
          kind: "request",
          text: "Return from the bank",
          was: "$80",
          now: "$64",
        },
        { kind: "measure", text: "Total on screen", was: "$80", now: "$64" },
      ],
      also: {
        flows: ["Checkout", "Pay", "Cart"],
        rules: ["Text sizes, Checkout"],
        tests: "2 new, one with a cart changed at the bank",
      },
    },
  },
  {
    id: "SUN-65",
    tag: "Bug",
    severity: "High",
    title: "Retrying after a timeout charges twice",
    project: "Sundry shop",
    page: "Payment",
    by: "request",
    age: "15m",
    file: "components/pay.tsx",
    line: 37,
    run: "R-48",
    status: "open",
    impact:
      "When the bank is slow and the customer tries again, the first payment and the second go through.",
    versus: ["1 charge", "2 charges"],
    expected: "A retry finds the payment that is under way.",
    happened: "The retry had a new key, so it was a new payment.",
    missed:
      "The retry test replaces the payment call, so it never compares the keys.",
    steps: [
      "Slow the bank’s answer down to 12 seconds.",
      "Pay, and wait for the page to give up after 10.",
      "Choose Try again.",
    ],
    code: "const key = crypto.randomUUID()",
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
        text: "Two keys for one checkout, and two charges of $64",
        result: "Failed",
        bad: true,
      },
    ],
    confirmed:
      "A fresh session with the same slow bank was charged two times again.",
    fix: {
      title: "Keep one open payment for each checkout",
      pr: "#135",
      cause:
        "There is an idempotency key, but the browser makes a new one on every attempt, so the provider cannot tell a retry from a second payment. The key now belongs to the payment on the server, and the database allows one open payment for each checkout. A declined payment closes it, so another card still works.",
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
        { path: "tests/payment-retry.test.ts", add: 22, del: 0, isNew: true },
      ],
      checks: [
        {
          kind: "click",
          text: "Try again after a timeout",
          was: "new key",
          now: "same key",
        },
        {
          kind: "request",
          text: "Charges for one checkout",
          was: "2",
          now: "1",
        },
        {
          kind: "click",
          text: "Try another card after a decline",
          was: "paid",
          now: "paid",
        },
      ],
      also: {
        flows: ["Pay", "Checkout"],
        rules: [],
        tests: "2 new, one retry and one declined card",
      },
    },
  },
  {
    id: "SUN-64",
    tag: "Bug",
    severity: "Critical",
    title: "Order page can show someone else’s address",
    project: "Sundry shop",
    page: "Account",
    by: "request",
    age: "16m",
    file: "server/cache-rules.ts",
    line: 7,
    run: "R-47",
    status: "open",
    impact:
      "For five minutes after a customer opens an order, anyone with the link sees the customer’s name and home address.",
    versus: ["Hidden", "Shown"],
    expected: "Jake gets “Not found” for an order that Leo placed.",
    happened: "The edge sent Jake the page it had saved for Leo.",
    missed:
      "The tests talk to the app itself, not to the edge cache in front of it.",
    steps: [
      "Sign in as Leo and open /account/orders/1042.",
      "Sign in as Jake in another browser.",
      "Open the same link within 5 minutes.",
    ],
    code: 'cache: "public, s-maxage=300"',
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
        text: "A shared copy of the page is saved for 300 seconds",
        result: "Saved",
      },
      { time: "1:12", kind: "click", text: "Opens the same link as Jake" },
      {
        time: "1:12",
        kind: "request",
        text: "GET /account/orders/1042 sends Leo’s address to Jake",
        result: "Failed",
        bad: true,
      },
      {
        time: "1:14",
        kind: "thought",
        text: "Jake: “Who is Leo? This isn’t my order.”",
      },
    ],
    confirmed:
      "Two fresh sessions, with two other customers, got the same result.",
    fix: {
      title: "Keep signed-in pages out of the shared cache",
      pr: "#134",
      cause:
        "The new rule lets the edge keep order pages under their address alone, so the check for who is asking runs only for the first visitor. The rule is now private. As a second guard, any page that reads the session is never kept, whatever the rules say, and copies already at the edge are removed.",
      files: [
        { path: "server/cache-rules.ts", add: 1, del: 1 },
        { path: "server/respond.ts", add: 2, del: 1 },
        { path: "scripts/after-deploy.ts", add: 2, del: 0 },
        {
          path: "tests/edge/private-pages.spec.ts",
          add: 15,
          del: 0,
          isNew: true,
        },
      ],
      checks: [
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
          text: "Product pages still load fast",
          was: "yes",
          now: "yes",
        },
      ],
      also: {
        flows: ["Order page", "Order history"],
        rules: [],
        tests: "1 new, run through the edge",
      },
    },
  },
  {
    id: "SUN-63",
    tag: "UX",
    severity: "Medium",
    title: "A slow payment looks like a failure",
    project: "Sundry shop",
    page: "Checkout",
    by: "thought",
    age: "18m",
    file: "components/payment-result.tsx",
    line: 7,
    run: "R-48",
    status: "open",
    impact:
      "The page reports a problem while the bank is still deciding. Of three AI testers, one paid again and one left.",
    versus: ["Wait", "Pay again"],
    expected: "The page says the bank is still checking.",
    happened: "It said “Something went wrong” and offered Pay again.",
    missed:
      "The test bank answers at once, so no test sees a payment that is still pending.",
    steps: [
      "Pay with a card whose bank takes a minute to decide.",
      "Read what the page says.",
      "Decide whether to pay again.",
    ],
    code: 'return <Problem title="Something went wrong" action="Pay again" />',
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
        kind: "thought",
        text: "Walt: “It failed? My bank says $64.”",
        result: "Failed",
        bad: true,
      },
      { time: "6:58", kind: "click", text: "Walt pays again" },
      { time: "7:04", kind: "click", text: "Kei closes the page" },
    ],
    confirmed: "A fresh session with the same slow bank saw the same message.",
    fix: {
      title: "Give a pending payment its own page",
      pr: "#133",
      cause:
        "The page knows two answers, paid and everything else, so a payment that is still pending is shown as an error. Pending now has its own message, and the page keeps asking until the bank has decided.",
      files: [
        { path: "components/payment-result.tsx", add: 6, del: 2 },
        { path: "components/waiting.tsx", add: 8, del: 0, isNew: true },
        { path: "lib/use-payment.ts", add: 23, del: 0, isNew: true },
        { path: "tests/slow-payment.spec.ts", add: 11, del: 0, isNew: true },
      ],
      checks: [
        {
          kind: "request",
          text: "Payment is still pending",
          was: "error",
          now: "waiting",
        },
        {
          kind: "thought",
          text: "Walt reads the page",
          was: "pays again",
          now: "waits",
        },
        {
          kind: "click",
          text: "The bank approves",
          was: "not shown",
          now: "receipt",
        },
      ],
      also: {
        flows: ["Pending payment", "Pay"],
        rules: ["Text sizes, Payment"],
        tests: "1 new, with a slow bank",
      },
    },
  },
  {
    id: "SUN-62",
    tag: "UI",
    severity: "Medium",
    title: "Pay bar covers the error on small phones",
    project: "Sundry shop",
    page: "Checkout",
    by: "measure",
    age: "19m",
    file: "styles/checkout.css",
    line: 20,
    run: "R-48",
    status: "open",
    impact:
      "In German, with the keyboard open, the only text that says what to fix is behind the Pay button.",
    versus: ["0 px", "38 px"],
    expected: "None of the message is covered.",
    happened: "The bar covers 38 px of a message 57 px tall.",
    missed: "The tests use the short English message on a full-height screen.",
    steps: [
      "Open the checkout in German at 360 px wide.",
      "Enter an expiry date in the past.",
      "Tap Pay with the keyboard open.",
    ],
    code: "position: fixed;",
    shot: {
      address: "/de/checkout, 360 px",
      phone: true,
      blocks: [
        { as: "field", text: "Ablaufdatum", value: "04 / 24" },
        {
          as: "note",
          text: "Ihre Karte ist abgelaufen. Bitte prüfen Sie das Datum oder nehmen Sie eine andere Karte.",
          mark: "38 px covered",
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
      { time: "4:26", kind: "click", text: "Taps Pay with the keyboard open" },
      {
        time: "4:26",
        kind: "measure",
        text: "Pay bar covers 38 px of the error, rule is 0",
        result: "Failed",
        bad: true,
      },
      {
        time: "4:29",
        kind: "thought",
        text: "Kei: “It won’t let me pay, and it won’t say why.”",
      },
    ],
    confirmed:
      "A fresh session on the same phone size measured the same 38 px.",
    fix: {
      title: "Keep errors clear of the pay bar",
      pr: "#132",
      cause:
        "The bar is fixed to the bottom, and nothing tells the browser that it takes up space there. When the browser scrolls to the field, the three-line message under it ends up behind the bar. The page now reserves the bar’s height when it scrolls, and scrolls to the message as well.",
      files: [
        { path: "styles/checkout.css", add: 8, del: 1 },
        { path: "components/field.tsx", add: 12, del: 1 },
        { path: "tests/pay-bar.spec.ts", add: 16, del: 0, isNew: true },
      ],
      checks: [
        {
          kind: "click",
          text: "Tap Pay with an old date",
          was: "error",
          now: "error",
        },
        {
          kind: "measure",
          text: "Message behind the bar",
          was: "38 px",
          now: "0 px",
        },
        {
          kind: "thought",
          text: "Kei fixes the date",
          was: "gave up",
          now: "paid",
        },
      ],
      also: {
        flows: ["Checkout on a phone", "Checkout"],
        rules: ["Alignment, Checkout", "Control size, Checkout"],
        tests: "1 new, in German",
      },
    },
  },
  {
    id: "SUN-61",
    tag: "UX",
    severity: "Medium",
    title: "Choosing an address loses keyboard focus",
    project: "Sundry shop",
    page: "Delivery",
    by: "measure",
    age: "1d",
    file: "components/address-search.tsx",
    line: 31,
    run: "R-45",
    status: "open",
    impact:
      "People who use a keyboard or a screen reader are sent out of the form, and have to find their way back.",
    versus: ["Kept", "Lost"],
    expected: "Focus stays in the address field.",
    happened: "Focus went to the page itself.",
    missed:
      "The tests choose with a mouse, and check the address but not the focus.",
    steps: [
      "Type the start of an address in Safari with VoiceOver on.",
      "Move to the first suggestion and press Enter.",
      "Go on to the next field.",
    ],
    code: "setPlaces([])",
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
      {
        time: "0:14",
        kind: "thought",
        text: "Ada: “I was at the address. Now it’s reading me the menu.”",
      },
    ],
    confirmed: "A fresh session lost focus at the same step.",
    fix: {
      title: "Keep focus in the address field",
      pr: "#130",
      cause:
        "Each suggestion is a button, and choosing one removes the list, together with the button that has focus. The browser then has nowhere to put it. The field is now a combobox: focus never leaves it, and the arrow keys only point at a suggestion.",
      files: [
        { path: "components/address-search.tsx", add: 37, del: 7 },
        { path: "tests/address-search.spec.ts", add: 14, del: 0, isNew: true },
      ],
      checks: [
        {
          kind: "click",
          text: "Choose a suggestion with Enter",
          was: "chosen",
          now: "chosen",
        },
        {
          kind: "measure",
          text: "Focus after choosing",
          was: "page",
          now: "address",
        },
        { kind: "click", text: "Press Tab", was: "menu", now: "flat or floor" },
      ],
      also: {
        flows: ["Delivery address"],
        rules: ["Control size, Delivery"],
        tests: "1 new, with the keyboard only",
      },
    },
  },
  {
    id: "SUN-60",
    tag: "Bug",
    severity: "Medium",
    title: "Exports list the same order twice",
    project: "Sundry API",
    page: "GET /v1/orders",
    by: "request",
    age: "2d",
    file: "api/v1/orders.ts",
    line: 13,
    run: "R-43",
    status: "done",
    impact:
      "An order placed during an export repeats another one in the file, so the day’s total is too high.",
    versus: ["4 orders", "1 repeated"],
    expected: "Every order is in the export once.",
    happened: "The last order of page 1 came back on page 2.",
    missed: "The tests read both pages with nothing happening in between.",
    steps: [
      "Ask for the first page of orders.",
      "Place an order.",
      "Ask for the second page and compare.",
    ],
    code: 'const offset = Number(params.get("offset")) || 0',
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
    confirmed:
      "A fresh session placed an order between the pages and got a repeat again.",
    fix: {
      title: "Page through orders by position",
      pr: "#129",
      cause:
        "Pages were counted from the newest order, so one new order moved every page by one. Each page now starts after the last order of the page before, which new orders cannot move.",
      files: [
        { path: "api/v1/orders.ts", add: 3, del: 3 },
        { path: "lib/orders.ts", add: 6, del: 3 },
        { path: "lib/cursor.ts", add: 12, del: 0, isNew: true },
        { path: "tests/orders-pages.test.ts", add: 12, del: 0, isNew: true },
      ],
      checks: [
        {
          kind: "request",
          text: "First page",
          was: "2 orders",
          now: "2 orders",
        },
        {
          kind: "request",
          text: "Second page after a new order",
          was: "1 repeated",
          now: "none",
        },
      ],
      also: {
        flows: ["Orders export"],
        rules: [],
        tests: "1 new, with an order between the pages",
      },
    },
  },
  {
    id: "SUN-58",
    tag: "Bug",
    severity: "Low",
    title: "Search misses pasted German words",
    project: "Help center",
    page: "Search",
    by: "request",
    age: "3d",
    file: "lib/search.ts",
    line: 4,
    run: "R-44",
    status: "done",
    impact:
      "A word copied from some PDFs finds nothing, although it looks the same on screen.",
    versus: ["3 guides", "0 guides"],
    expected: "“Rückgabe” finds the guides about returns.",
    happened: "The pasted word is spelled with two characters for ü.",
    missed:
      "The tests type every word, and typed letters are always one character.",
    steps: [
      "Copy “Rückgabe” from the PDF invoice.",
      "Paste it into the search field.",
      "Type the same word and compare.",
    ],
    code: "const words = query.toLowerCase().split(/\\s+/).filter(Boolean)",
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
      {
        time: "0:10",
        kind: "thought",
        text: "Jan: “It’s the same word. What did I do wrong?”",
      },
    ],
    confirmed: "A fresh session pasted the word and found nothing again.",
    fix: {
      title: "Compare words in one spelling",
      pr: "#120",
      cause:
        "The letter ü can be stored as one character, or as u followed by two dots. The index has the first form and the PDF has the second. Queries and pages now go through the same step, which turns one into the other.",
      files: [
        { path: "lib/search-text.ts", add: 2, del: 0, isNew: true },
        { path: "lib/search.ts", add: 2, del: 1 },
        { path: "scripts/build-index.ts", add: 1, del: 1 },
        { path: "tests/search.test.ts", add: 5, del: 0 },
      ],
      checks: [
        {
          kind: "click",
          text: "Paste “Rückgabe”",
          was: "0 guides",
          now: "3 guides",
        },
        {
          kind: "click",
          text: "Type “Rückgabe”",
          was: "3 guides",
          now: "3 guides",
        },
      ],
      also: {
        flows: ["Help in German", "Search"],
        rules: [],
        tests: "1 new, with a pasted word",
      },
    },
  },
];

/** Newest first. `findings` are the ones that run recorded. */
export const runs: Run[] = [
  {
    id: "R-50",
    project: "Sundry shop",
    pr: "#138",
    title: "Add a gift note",
    kind: "open",
    branch: "feat/gift-note",
    author: "Priya Nair",
    change:
      "A note field in the cart, printed on the packing slip. 2 files changed.",
    when: "now",
    tested: "Cart",
    actions: 21,
    minutes: 4,
    cost: "$0.38",
    limit: "$2.50",
    starts: true,
    covered: [3, 18, 6],
    people: [
      {
        name: "Tomás",
        device: "Phone",
        who: "buying for a friend",
        does: "Adds a note, then checks that it shows on the order.",
      },
    ],
    findings: [],
    timeline: [
      {
        time: "0:03",
        kind: "click",
        text: "Opens the gift note",
        result: "Opens",
      },
      {
        time: "0:45",
        kind: "measure",
        text: "A note of 200 characters stays inside the slip",
        result: "Passed",
      },
      {
        time: "1:48",
        kind: "request",
        text: "PATCH /api/cart sends back the note",
        result: "Passed",
      },
      {
        time: "2:52",
        kind: "thought",
        text: "Tomás: “It shows on the order. Good.”",
      },
      {
        time: "3:35",
        kind: "request",
        text: "POST /api/orders returns 201",
        result: "Passed",
      },
    ],
  },
  {
    id: "R-49",
    project: "Help center",
    pr: "#137",
    title: "Shorter shipping guide",
    kind: "open",
    branch: "docs/shipping-guide",
    author: "Mei Lin",
    change: "The shipping guide goes from 9 steps to 3. 1 file changed.",
    when: "now",
    live: true,
    tested: "Shipping guide",
    actions: 14,
    minutes: 3,
    cost: "$0.21",
    limit: "$2.50",
    covered: [2, 9, 4],
    people: [
      {
        name: "Odile",
        device: "Laptop",
        who: "first order, a little unsure",
        does: "Opens the guide to find out when the coffee arrives.",
      },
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
        kind: "measure",
        text: "All 3 steps fit on one screen",
        result: "Passed",
      },
      {
        time: "2:29",
        kind: "thought",
        text: "Odile: “Three days. That’s all I wanted.”",
      },
    ],
  },
  {
    id: "R-48",
    project: "Sundry shop",
    pr: "#128",
    title: "Resume a saved checkout",
    kind: "open",
    branch: "feat/resume-checkout",
    author: "Priya Nair",
    change:
      "Checkout is saved, so a refresh or a trip to the bank no longer loses it. 3 files changed.",
    when: "12m",
    tested: "Checkout",
    actions: 62,
    minutes: 9,
    cost: "$0.84",
    limit: "$2.50",
    covered: [6, 45, 13],
    people: [
      {
        name: "Renata",
        device: "Laptop",
        who: "in a hurry",
        does: "Enters a code, pays, and approves at the bank without reading twice.",
      },
      {
        name: "Walt",
        device: "Laptop",
        who: "reads everything",
        does: "Compares every message with what the bank says.",
      },
      {
        name: "Kei",
        device: "Phone",
        who: "shops in German",
        does: "Pays with one thumb and a card that has expired.",
      },
    ],
    findings: ["SUN-66", "SUN-65", "SUN-63", "SUN-62"],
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
        time: "2:44",
        kind: "request",
        text: "Two keys for one checkout, and two charges of $64",
        finding: "SUN-65",
      },
      {
        time: "4:26",
        kind: "measure",
        text: "Pay bar covers 38 px of the error, rule is 0",
        finding: "SUN-62",
      },
      {
        time: "6:53",
        kind: "thought",
        text: "Walt: “It failed? My bank says $64.”",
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
    title: "Faster account pages",
    kind: "open",
    branch: "perf/account-pages",
    author: "Dan Okoye",
    change:
      "Order pages are saved close to the customer, so they load faster. 2 files changed.",
    when: "14m",
    tested: "Order page",
    actions: 31,
    minutes: 5,
    cost: "$0.46",
    limit: "$2.50",
    covered: [2, 31, 4],
    people: [
      {
        name: "Leo",
        device: "Laptop",
        who: "placed the order",
        does: "Opens order 1042 to see when it arrives.",
      },
      {
        name: "Jake",
        device: "Phone",
        who: "another customer",
        does: "Opens the same link with his own account.",
      },
    ],
    findings: ["SUN-64"],
    timeline: [
      {
        time: "0:06",
        kind: "click",
        text: "Opens order 1042 as Leo",
        result: "200",
      },
      {
        time: "0:07",
        kind: "request",
        text: "Second visit is answered by the edge in 40 ms",
        result: "Passed",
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
        text: "Product pages still come from the edge",
        result: "Passed",
      },
    ],
  },
  {
    id: "R-51",
    project: "Sundry shop",
    pr: "main",
    title: "Nightly review",
    kind: "scheduled",
    branch: "main",
    author: "Lux",
    change:
      "Everything merged since the night before, from the cart to the receipt.",
    when: "9h",
    tested: "Whole shop",
    actions: 88,
    at: "2:00",
    minutes: 14,
    cost: "$1.12",
    limit: "$2.50",
    covered: [9, 64, 18],
    people: [
      {
        name: "Nadia",
        device: "Phone",
        who: "buying on the train",
        does: "Goes from the front page to paid without stopping.",
      },
      {
        name: "Otto",
        device: "Laptop",
        who: "compares everything",
        does: "Opens three coffees before choosing one.",
      },
    ],
    findings: [],
    timeline: [
      {
        time: "0:03",
        kind: "click",
        text: "Adds the house blend",
        result: "Added",
      },
      {
        time: "4:07",
        kind: "measure",
        text: "Nothing moves as the page loads",
        result: "Passed",
      },
      {
        time: "9:11",
        kind: "request",
        text: "POST /api/orders returns 201",
        result: "Passed",
      },
      { time: "13:13", kind: "thought", text: "Nadia: “Paid before my stop.”" },
    ],
  },
  {
    id: "R-46",
    project: "Sundry API",
    pr: "#129",
    title: "Page through orders by position",
    kind: "merged",
    checks: "SUN-60",
    branch: "lux/orders-by-position",
    author: "Lux",
    change:
      "The export that repeated an order, run again with the fix. 4 files changed.",
    when: "1d",
    tested: "Orders export",
    actions: 4,
    at: "16:20",
    minutes: 1,
    cost: "$0.06",
    limit: "$2.50",
    covered: [1, 4, 0],
    people: [],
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
        text: "Second page repeats nothing",
        result: "Passed",
      },
    ],
  },
  {
    id: "R-45",
    project: "Sundry shop",
    pr: "#127",
    title: "Suggest delivery addresses",
    kind: "open",
    branch: "feat/address-search",
    author: "Tom Reyes",
    change:
      "The address field suggests places as the customer types. 4 files changed.",
    when: "1d",
    tested: "Delivery address",
    actions: 57,
    at: "15:41",
    minutes: 8,
    cost: "$0.79",
    limit: "$2.50",
    covered: [2, 24, 6],
    people: [
      {
        name: "Ada",
        device: "Laptop",
        who: "uses a screen reader",
        does: "Fills in the whole form without a mouse.",
      },
      {
        name: "Bo",
        device: "Phone",
        who: "lives in a new street",
        does: "Types an address the search does not know.",
      },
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
        kind: "thought",
        text: "Bo: “It doesn’t know my street, but it lets me type it.”",
        result: "Passed",
      },
    ],
  },
  {
    id: "R-43",
    project: "Sundry API",
    pr: "#118",
    title: "Export orders in pages",
    kind: "merged",
    branch: "api/orders-export",
    author: "Dan Okoye",
    change:
      "GET /v1/orders returns up to 100 orders at a time. 2 files changed.",
    when: "2d",
    tested: "Orders export",
    actions: 29,
    at: "17:32",
    minutes: 6,
    cost: "$0.52",
    limit: "$2.50",
    covered: [2, 29, 0],
    people: [],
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
    pr: "#119",
    title: "Help center in German",
    kind: "merged",
    branch: "feat/german-help",
    author: "Mei Lin",
    change: "Every guide in German, with its own search. 14 files changed.",
    when: "3d",
    tested: "Help in German",
    actions: 18,
    at: "11:08",
    minutes: 4,
    cost: "$0.28",
    limit: "$2.50",
    covered: [2, 11, 5],
    people: [
      {
        name: "Jan",
        device: "Laptop",
        who: "has the invoice open",
        does: "Copies words from the PDF into the search.",
      },
    ],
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
        kind: "measure",
        text: "Longest heading still fits on 2 lines, rule is 2",
        result: "Passed",
      },
    ],
  },
  {
    id: "R-42",
    project: "Sundry API",
    pr: "#117",
    title: "Limits for guest requests",
    kind: "closed",
    branch: "api/guest-limits",
    author: "Dan Okoye",
    change:
      "A limit of 100 requests a minute for guests. Closed in favor of a wider change.",
    when: "4d",
    tested: "Guest requests",
    actions: 22,
    at: "10:15",
    minutes: 3,
    cost: "$0.24",
    limit: "$2.50",
    covered: [2, 22, 0],
    people: [],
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
    title: "Sign in with a code",
    kind: "open",
    branch: "feat/code-sign-in",
    author: "Tom Reyes",
    change:
      "Customers sign in with a code sent to their phone. 5 files changed.",
    when: "4d",
    tested: "Sign in",
    actions: 6,
    at: "9:26",
    minutes: 3,
    stopped:
      "The sign-in page asked for a code that was sent to a phone. Add a test login for this project, and the next run can go further.",
    cost: "$0.19",
    limit: "$2.50",
    covered: [1, 8, 2],
    people: [
      {
        name: "Hana",
        device: "Phone",
        who: "signing in for the first time",
        does: "Asks for a code and waits for the message.",
      },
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
    title: "Search on every page",
    kind: "merged",
    branch: "feat/help-search",
    author: "Mei Lin",
    change:
      "The search field moves into the header of every page. 4 files changed.",
    when: "5d",
    tested: "Search",
    actions: 24,
    at: "14:03",
    minutes: 5,
    cost: "$0.33",
    limit: "$2.50",
    covered: [3, 14, 7],
    people: [
      {
        name: "Bram",
        device: "Phone",
        who: "grinder in the other hand",
        does: "Searches with two words and takes the first result.",
      },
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
      { time: "4:06", kind: "thought", text: "Bram: “First result. Done.”" },
    ],
  },
  {
    id: "R-40",
    project: "Sundry shop",
    pr: "#112",
    title: "Remember the grind size",
    kind: "merged",
    branch: "feat/grind-memory",
    author: "Tom Reyes",
    change:
      "The shop remembers the last grind for each customer. 3 files changed.",
    when: "6d",
    tested: "Order history",
    actions: 33,
    at: "9:47",
    minutes: 6,
    cost: "$0.57",
    limit: "$2.50",
    covered: [4, 29, 9],
    people: [
      {
        name: "Jonas",
        device: "Phone",
        who: "orders every month",
        does: "Expects the shop to remember the last grind.",
      },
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
        kind: "measure",
        text: "Longest grind name fits in the menu",
        result: "Passed",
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
      title: "AI testers",
      items: toldRun.people.map((p) => `${p.name}, ${p.who}`),
    },
  ] as { icon: IconName; title: string; items: string[] }[],
};

/** Card 2: what was recorded on the way to the finding. */
export const session = { title: toldRun.tested, rows: told.log };

/** Card 3: the draft fix, and the same steps with it and without it. */
export const proof = {
  title: told.title,
  note: `Draft fix ${told.fix.pr}, ${told.fix.files.length} files`,
  toggle: "Draft fix",
  /** The line that matters, as it is in the full diff. */
  diff: {
    file: told.file,
    before: told.code,
    after: 'cache: "private, no-store"',
  },
  steps: told.fix.checks,
};

/**
 * The replay: three findings from the same review. What is on screen is worked out from the steps,
 * so going back in time, or turning the draft fix on, needs nothing extra.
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
  /** Opens the finding in the console, with its whole fix. */
  fixLink: "See the whole fix",
  runs: [
    {
      id: "discount",
      finding: "SUN-66",
      tag: "Bug",
      title: "Bank check drops the discount",
      as: "Renata",
      device: "Laptop",
      line: "checkout-session.ts:19",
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
          kind: "thought",
          text: "“I approved $64. Why is it $80?”",
          fixed: "“$64, as I approved.”",
        },
      ],
      end: "Renata approved $64 and is asked for $80.",
      fixed: "The discount is still there after the bank.",
    },
    {
      id: "covered",
      finding: "SUN-62",
      tag: "UI",
      title: "Pay bar covers the error",
      as: "Kei",
      device: "Phone",
      line: "checkout.css:20",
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
          text: "Taps Pay, keyboard open",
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
          kind: "thought",
          text: "“It won’t say what’s wrong.”",
          fixed: "“Expired. That’s an old one.”",
        },
        {
          at: 6.2,
          kind: "click",
          does: "leave",
          text: "Leaves the checkout",
          fixed: "Corrects the date",
        },
      ],
      end: "Kei can’t read what went wrong, and leaves.",
      fixed: "Kei can read the message and fix the date.",
    },
    {
      id: "slow",
      finding: "SUN-63",
      tag: "UX",
      title: "A slow payment looks failed",
      as: "Walt",
      device: "Laptop",
      line: "payment-result.tsx:7",
      steps: [
        { at: 1, kind: "click", does: "pay", text: "Pays $64" },
        { at: 2, kind: "request", text: "GET /api/payments, still pending" },
        {
          at: 2.8,
          kind: "thought",
          does: "result",
          text: "Page says it failed",
          fixed: "Page says the bank is checking",
          fails: true,
        },
        {
          at: 4.4,
          kind: "thought",
          text: "“It failed? My bank says $64.”",
          fixed: "“Fine, I’ll wait.”",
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
      end: "Walt pays two times for one order.",
      fixed: "Walt waits, and pays one time.",
    },
  ] as ReplayRun[],
};
