import { isIP } from "node:net";
import {
  MASKED_FIELDS,
  RUN_SCREENSHOT_BUDGET_BYTES,
  SCREENSHOT_BUDGET_MESSAGE,
} from "./screenshot-budget.ts";
import { executionSignal } from "./execution-scope.ts";
import {
  screenshotSchema,
  MAX_EVIDENCE_BODY,
  redactEvidence,
  redactRecord,
} from "./finding-report.ts";
import type {
  Browser,
  BrowserContext,
  ElementHandle,
  Frame,
  Locator,
  Page,
  Request,
  Route,
  Dialog,
  ViewportSize,
} from "playwright";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_RECORDING_BYTES } from "./finding-reproduction.ts";
import { Cookie, CookieJar, getPublicSuffix } from "tough-cookie";
import { randomUUID, randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  ensure,
  UserError,
  inScope,
  matches,
  redact,
  secretVariants,
  targetOrigins,
} from "./domain.ts";
import type {
  Run,
  Resource,
  Evidence,
  Observation,
  PictureMark,
  TraceStep,
} from "./domain.ts";
import { evidenceTrace, activeTrace, traceContext } from "./traces.ts";
import { checkedAddress, Connections, safeRequest } from "./network.ts";
import { blockedAction, noLabel } from "./browser-failure.ts";
import {
  browserRoutesRedirects,
  browserTrustHome,
  startBrowser,
  startBrowserProxy,
} from "./browser-network.ts";
import type { BrowserProxy } from "./browser-network.ts";
import { checkOpenApiResponse } from "./openapi-response.ts";
import type { HttpResult } from "./network.ts";
import type { Result, RunCheck, Storage } from "./storage.ts";
import { totp } from "./totp.ts";
import type { LoginCredentials, RunApiToken } from "./domain.ts";
import { startsLuxRun, startsLuxRunThroughMcp } from "./self-test.ts";
import { SoftwareComputer } from "./software.ts";
import type { ConnectorTargetPolicy } from "./connector-target-policy.ts";
import { softwareSurface } from "./software-plan.ts";

// Whether cookies can reach both addresses. Cookies ignore ports, and one site's
// subdomains can share them.
function sharesCookies(url: string, origins: string[]) {
  const site = (value: string) => {
    const { hostname } = new URL(value);
    return isIP(hostname.replace(/^\[|\]$/g, ""))
      ? hostname
      : (getPublicSuffix(hostname, {
          allowSpecialUseDomain: true,
          ignoreError: true,
        }) ?? hostname);
  };
  return origins.some((origin) => site(origin) === site(url));
}

// Whether a page's own script reads this, rather than Chromium opening or
// downloading a page. Plain http sites get no Sec-Fetch headers, but only a
// page load asks for a secure version and only a download names no format.
function scriptRead(method: string, headers: Record<string, string>) {
  return (
    ["GET", "HEAD"].includes(method) &&
    !headers.upgrade &&
    headers["sec-fetch-mode"] !== "navigate" &&
    !headers["upgrade-insecure-requests"] &&
    Boolean(headers.accept)
  );
}

export function stripDependencyCredentials(headers: Record<string, string>) {
  delete headers.authorization;
  delete headers.cookie;
  if (headers.referer) headers.referer = new URL(headers.referer).origin + "/";
}

function redirectTarget(response: HttpResult, url: string) {
  const location = response.headers.location;
  if (![301, 302, 303, 307, 308].includes(response.status) || !location)
    return undefined;
  const target = new URL(location, url);
  ensure(
    ["http:", "https:"].includes(target.protocol),
    "Redirects must go to an http or https address.",
  );
  return target.href;
}

// A page that sends the browser to the redirect target. The browser then
// requests the target itself, so that request passes Lux's checks too.
function redirectPage(location: string, setCookie?: string) {
  const target = location.replace(/[&"<>]/g, (c) => `&#${c.charCodeAt(0)};`);
  return {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      ...(setCookie ? { "set-cookie": setCookie } : {}),
    },
    body: `<!doctype html><html data-lux-redirect><head><meta http-equiv="refresh" content="0;url=${target}"><title>Redirecting</title></head></html>`,
  };
}

function browserCookies(setCookies: string[], url: string) {
  const { hostname, pathname } = new URL(url);
  return setCookies.flatMap((header) => {
    const cookie = Cookie.parse(header);
    if (!cookie) return [];
    const expiry = cookie.expiryTime();
    const sameSite = { strict: "Strict", lax: "Lax", none: "None" } as const;
    return [
      {
        name: cookie.key,
        value: cookie.value,
        domain: cookie.domain ? "." + cookie.domain : hostname,
        path:
          cookie.path ||
          pathname.slice(0, Math.max(1, pathname.lastIndexOf("/"))),
        expires: Number.isFinite(expiry) ? Math.floor(expiry! / 1000) : -1,
        httpOnly: cookie.httpOnly,
        secure: cookie.secure,
        ...(cookie.sameSite && cookie.sameSite in sameSite
          ? { sameSite: sameSite[cookie.sameSite as keyof typeof sameSite] }
          : {}),
      },
    ];
  });
}

interface Identity {
  id: string;
  jar: CookieJar;
  context?: BrowserContext;
  page?: Page;
  secrets: Map<string, string>;
  blocked: string[];
  stopped: Set<string>;
  proxy?: BrowserProxy;
  forwarding: Set<Request>;
  assets: Map<string, { response: HttpResult; expires: number }>;
  assetBytes: number;
  connections: Connections;
  pending: Set<Promise<void>>;
  // Evidence of page loads that the current action still has to wait for.
  saving: Set<Promise<void>>;
  // Requests for page text and code that have not finished.
  loading: Set<Request>;
  // How often each request started during this wait, and the ones that repeat.
  started: Map<string, number>;
  polled: Set<string>;
  // Page redirects in a row, so a redirect loop stops.
  redirects: number;
  dialogs: Map<Page, Dialog>;
  dialogReady?: () => void;
  signal?: AbortSignal;
  // A reproduction recording in progress, and the browser state to carry into
  // the next context so the page keeps its sign-in and its size.
  recordingDirectory?: string;
  restore?: {
    storageState: Awaited<ReturnType<BrowserContext["storageState"]>>;
    viewport: ViewportSize;
  };
}
const DEFAULT_VIEWPORT: ViewportSize = { width: 1280, height: 720 };
// The video frame has the page's shape, so a phone page is not shrunk into a
// wide frame. Video sizes must be even.
function recordingSize({ width, height }: ViewportSize): ViewportSize {
  const scale = Math.min(1, 960 / Math.max(width, height));
  const even = (length: number) => Math.floor((length * scale) / 2) * 2;
  return { width: even(width), height: even(height) };
}
const BROWSER_RESTARTED =
  "The browser stopped responding, so Lux restarted it. Navigate again to continue. Sign-in, saved browser data and any recording in progress are gone.";
// The result, or undefined when the work fails or takes longer than this.
async function within<T>(ms: number, work: Promise<T>): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const result = await Promise.race([
    work.catch(() => undefined),
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), ms);
    }),
  ]);
  clearTimeout(timer);
  return result;
}
async function settledWithin(
  ms: number,
  work: (Promise<unknown> | undefined)[],
) {
  await within(ms, Promise.allSettled(work.map(async (step) => step)));
}
const LOADS_CONTENT = ["document", "script", "stylesheet", "fetch", "xhr"];
const CONTENT_WAIT_MS = 3000;
// Actions return a loaded page, so a control that is not usable soon after
// will rarely become usable. Agents can use wait for one that needs longer.
const CONTROL_WAIT_MS = 2000;
// A page gets the same time to answer, whether it is opened by address or by a
// click. A click waits for the page it opens.
const PAGE_WAIT_MS = 30000;
const NEW_TAB_MS = 8000;
// A page that is busy drawing answers late, but its content is there.
const PAGE_READ_MS = 15000;
const POLL_REPEATS = 3;
const requestKey = (request: Request) =>
  `${request.method()} ${request.url()} ${request.postData() ?? ""}`;
// These only look at the page, so nothing new has to load.
const LOOKS = ["inspect", "accessibility", "screenshot", "clipboard"];
// Separates the frames on the way to a control: `#game >>> #start`.
const FRAME_STEP = " >>> ";
const PAGE_CONTROLS = 100;
interface PageText {
  body: string;
  controls: Record<string, unknown>[];
  total: number;
}
// Browser actions on one control, named by a selector.
const TARGET_ACTIONS = [
  "click",
  "double_click",
  "drag",
  "fill",
  "select",
  "hover",
];

export class Executor {
  store: Storage;
  browser?: Browser;
  identities = new Map<string, Identity>();
  network = new Map<string, { requests: number; bytes: number }>();
  private runChecks = new Map<
    string,
    { until: number; value: Promise<RunCheck> }
  >();
  login?: LoginCredentials & { projectId: string };
  // Authenticator codes sent this session, redacted like the password.
  loginCodes = new Set<string>();
  apiTokens?: { projectId: string; tokens: RunApiToken[] };
  software = new SoftwareComputer();
  // Receives each complete, redacted HTTP response. Saved evidence is shorter.
  onResponse?: (evidenceId: string, body: string) => Promise<void>;
  // Workers receive a run's saved access once, for its project only.
  useRunAccess(
    projectId: string,
    access: { login?: LoginCredentials; apiTokens?: RunApiToken[] },
  ) {
    this.login = access.login ? { projectId, ...access.login } : undefined;
    this.apiTokens = access.apiTokens?.length
      ? { projectId, tokens: access.apiTokens }
      : undefined;
  }
  private projectTokens(run: Run) {
    return this.apiTokens?.projectId === run.snapshot.project.id
      ? this.apiTokens.tokens
      : [];
  }
  // A selected token goes only to the hosts it lists. When several selected
  // tokens list a host, such as a client ID and secret, none is guessed.
  private requestToken(run: Run, url: string) {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
    const selected = run.snapshot.agent.apiCredentials ?? [];
    const matches = this.projectTokens(run).filter(
      (token) => selected.includes(token.name) && token.hosts.includes(host),
    );
    return matches.length === 1 ? matches[0] : undefined;
  }
  private currentRun(
    runId: string,
    fresh?: () => Result<RunCheck>,
  ): Promise<RunCheck> {
    const cached = this.runChecks.get(runId);
    if (!fresh && cached && cached.until > Date.now()) return cached.value;
    const value = Promise.resolve(
      fresh ? fresh() : this.store.get("run", runId),
    ).catch((error) => {
      if (this.runChecks.get(runId)?.value === value)
        this.runChecks.delete(runId);
      throw error;
    });
    // ponytail: one-second state cache limits dependency RPC bursts; use pushed
    // worker state if sub-second cancellation becomes necessary.
    this.runChecks.set(runId, { until: Date.now() + 1000, value });
    return value;
  }
  // The caller can hold a run it read earlier. A continued run has a later
  // deadline than that one.
  private async reserve(run: Run, cleanup = false) {
    const current = await this.currentRun(
      run.id,
      async () =>
        (await this.store.reserveAction(run.id, cleanup)) ??
        this.store.get("run", run.id),
    );
    run.deadline = current.deadline;
    return current;
  }
  private loginSecrets() {
    return secretVariants([
      ...(this.login
        ? [
            this.login.username,
            this.login.password,
            ...(this.login.totpSecret ? [this.login.totpSecret] : []),
          ]
        : []),
      ...this.loginCodes,
      ...(this.apiTokens?.tokens.map((token) => token.value) ?? []),
    ]);
  }
  redact<T>(value: T) {
    return redact(value, [
      ...this.loginSecrets(),
      ...[...this.identities.values()].flatMap((identity) => [
        ...identity.secrets.values(),
      ]),
    ]);
  }
  traceSecrets(run: Run) {
    return [
      ...new Set([
        ...(this.login?.projectId === run.snapshot.project.id
          ? [
              this.login.username,
              this.login.password,
              ...(this.login.totpSecret ? [this.login.totpSecret] : []),
            ]
          : []),
        ...this.loginCodes,
        ...this.projectTokens(run).map((token) => token.value),
        ...[...this.identities.entries()]
          .filter(([key]) => key.startsWith(`${run.id}:`))
          .flatMap(([, identity]) => [...identity.secrets.values()]),
      ]),
    ];
  }
  redactRecord<T extends object>(value: T) {
    return redactRecord(value, [
      ...this.loginSecrets(),
      ...[...this.identities.values()].flatMap((identity) => [
        ...identity.secrets.values(),
      ]),
    ]);
  }
  private loginRequest(run: Run, url: string, method: string, body: string) {
    if (
      !this.login ||
      !secretVariants([this.login.password]).some((value) =>
        body.includes(value),
      )
    )
      return false;
    ensure(
      method === "POST" &&
        this.login.projectId === run.snapshot.project.id &&
        targetOrigins(run.snapshot).includes(new URL(url).origin),
      "Send saved login credentials by POST to an approved origin.",
    );
    return true;
  }
  private readonly targetPolicy?: ConnectorTargetPolicy;
  constructor(store: Storage, targetPolicy?: ConnectorTargetPolicy) {
    this.store = store;
    this.targetPolicy = targetPolicy;
  }
  identity(run: Run, name: string): Identity {
    const key = `${run.id}:${run.phase}:${run.phase === "verify" ? run.candidateId || "" : ""}:${name}`;
    let identity = this.identities.get(key);
    if (!identity) {
      ensure(
        [...this.identities.keys()].filter((k) => k.startsWith(run.id + ":"))
          .length < 12,
        "Identity limit reached.",
      );
      identity = {
        id: randomUUID(),
        jar: new CookieJar(),
        secrets: new Map(),
        blocked: [],
        forwarding: new Set(),
        stopped: new Set(),
        pending: new Set(),
        saving: new Set(),
        loading: new Set(),
        started: new Map(),
        polled: new Set(),
        assets: new Map(),
        assetBytes: 0,
        connections: new Connections(),
        redirects: 0,
        dialogs: new Map(),
      };
      this.identities.set(key, identity);
    }
    return identity;
  }
  resolve(
    value: string,
    identity: Identity,
    run: Run,
    allowLogin = false,
  ): string {
    if (value.includes("{{login:")) {
      ensure(
        allowLogin && /^\{\{login:(username|password|totp)\}\}$/.test(value),
        "Use a login reference only as a complete login field value.",
      );
      ensure(
        this.login?.projectId === run.snapshot.project.id,
        "No login credentials are available for this project.",
      );
      if (value === "{{login:totp}}") {
        ensure(
          this.login.totpSecret,
          "No authenticator secret is saved with this project's login. Save totpSecret with the login credentials to use {{login:totp}}.",
        );
        // Made when the field is sent, so the code is current.
        const code = totp(this.login.totpSecret);
        this.loginCodes.add(code);
        return code;
      }
      return value === "{{login:username}}"
        ? this.login.username
        : this.login.password;
    }
    return value.replace(
      /\{\{secret:([A-Za-z0-9_-]+)\}\}/g,
      (_match, name: string) => {
        if (!identity.secrets.has(name))
          identity.secrets.set(name, randomBytes(20).toString("base64url"));
        return identity.secrets.get(name)!;
      },
    );
  }
  async guard(
    run: Run,
    url: string,
    method: string,
    cleanup = false,
    background = false,
    countAction = true,
    body = "",
  ) {
    executionSignal()?.throwIfAborted();
    this.targetPolicy?.checkRun(run);
    const current = countAction
      ? await this.reserve(run, cleanup)
      : await this.currentRun(
          run.id,
          ["GET", "HEAD", "OPTIONS"].includes(method)
            ? undefined
            : () => this.store.get("run", run.id),
        );
    ensure(
      cleanup
        ? current.state === "cleaning"
        : ["running", "verifying"].includes(current.state),
      "Run is not accepting test actions.",
    );
    if (!cleanup) {
      ensure(Date.now() < current.deadline, "Time limit reached.");
    }
    const u = new URL(url, run.snapshot.project.origin);
    ensure(!startsLuxRun(u, method), "Lux agents cannot start Lux runs.");
    const rawPath = u.pathname + u.search + u.hash;
    let path = rawPath;
    // Normalize percent escapes before checking; lower-case escapes are valid too.
    try {
      path = decodeURIComponent(path);
    } catch {
      ensure(!this.login, "Login credentials require valid URL encoding.");
    }
    const paths = [
      rawPath,
      path,
      path.replace(/%[a-f0-9]{2}/gi, (escape) => escape.toUpperCase()),
    ];
    ensure(
      !this.login ||
        (!secretVariants([this.login.password]).some((secret) =>
          paths.some((candidate) => candidate.includes(secret)),
        ) &&
          // Email-first sign-in often puts the username in the site's own
          // URLs. Evidence redacts it; other sites never receive it.
          (targetOrigins(run.snapshot).includes(u.origin) ||
            ![...u.searchParams.values()].some((value) =>
              value.includes(this.login!.username),
            ))),
      "Login credentials must not be sent in a URL.",
    );
    ensure(
      inScope(u.href, method, run.snapshot) ||
        (background &&
          !run.snapshot.agent.strictBrowserScope &&
          ["GET", "HEAD", "OPTIONS"].includes(method) &&
          ["http:", "https:"].includes(u.protocol) &&
          !u.username &&
          !u.password),
      `Outside scope: ${method} ${u.origin}${u.pathname}`,
    );
    const login = this.loginRequest(run, u.href, method, body);
    if (
      !cleanup &&
      run.snapshot.agent.requireCleanup &&
      !["GET", "HEAD", "OPTIONS"].includes(method)
    ) {
      const sessionWrite =
        login ||
        run.snapshot.agent.rules.some(
          (r) =>
            r.effect === "session" &&
            r.methods.includes(method as (typeof r.methods)[number]) &&
            matches(u.pathname, r.path),
        );
      ensure(
        sessionWrite ||
          (await this.store.forRun("resource", run.id)).some(
            (r) =>
              r.state === "pending" &&
              r.phase === run.phase &&
              r.candidateId === run.candidateId,
          ),
        "Register disposable resource cleanup before a write, or declare this endpoint as a session operation.",
      );
    }
    return u.href;
  }
  async evidence(
    run: Run,
    kind: string,
    action: Record<string, unknown>,
    observation: Observation,
    identity: Identity,
    cleanup = false,
    parent: TraceStep | undefined = traceContext.getStore() ||
      activeTrace.get(run.id),
  ): Promise<Evidence> {
    return await this.store.insert(
      "evidence",
      redactEvidence(
        {
          runId: run.id,
          phase: cleanup ? "cleanup" : run.phase,
          kind,
          action,
          observation,
          contextId: identity.id,
          ...(parent ? { trace: evidenceTrace(run, parent) } : {}),
        },
        [...identity.secrets.values(), ...this.loginSecrets()],
      ),
    );
  }
  async registerCleanup(
    run: Run,
    input: Omit<
      Resource,
      | "id"
      | "createdAt"
      | "updatedAt"
      | "runId"
      | "state"
      | "phase"
      | "contextId"
      | "candidateId"
    >,
  ): Promise<Resource> {
    for (const [url, method] of [
      [input.url, input.method],
      [input.verifyUrl, "GET"],
    ]) {
      const safe = url!.replace(/\{\{response\.[a-zA-Z0-9_.]+\}\}/g, "pending");
      ensure(
        inScope(safe, method!, run.snapshot),
        "Cleanup and absence verification must be within scope.",
      );
    }
    return await this.store.insert("resource", {
      ...input,
      runId: run.id,
      contextId: this.identity(run, input.identity).id,
      state: "pending",
      phase: run.phase,
      ...(run.phase === "verify" ? { candidateId: run.candidateId } : {}),
    });
  }
  async uncertain(run: Run, method: string) {
    if (!["GET", "HEAD", "OPTIONS"].includes(method)) {
      const current = await this.store.get("run", run.id);
      await this.store.update("run", run.id, {
        uncertainWrite: true,
        state: current.state === "cleaning" ? "cleaning" : "blocked",
        error:
          "An external write has an unknown result. Inspect the evidence and stop this run.",
        remainingMs: Math.max(0, current.deadline - Date.now()),
      });
    }
  }
  async http(
    run: Run,
    args: {
      url: string;
      method: string;
      body?: string;
      identity: string;
      headers?: Record<string, string>;
      useCredentials?: boolean;
    },
    cleanup = false,
  ): Promise<Evidence> {
    const identity = this.identity(run, args.identity);
    const url = new URL(args.url, run.snapshot.project.origin).href;
    const headers: Record<string, string> = Object.fromEntries(
      Object.entries({
        accept: "application/json",
        ...args.headers,
      }).map(([key, value]) => [key.toLowerCase(), value]),
    );
    for (const key of Object.keys(headers)) {
      ensure(
        !/^(host|proxy-authorization|connection|transfer-encoding|content-length)$/i.test(
          key,
        ),
        "Transport headers cannot be changed.",
      );
      headers[key] = this.resolve(headers[key]!, identity, run);
      if (key === "authorization" || key === "cookie") {
        const values =
          key === "authorization"
            ? [headers[key], headers[key].replace(/^\S+\s+/, "")]
            : [
                headers[key],
                ...headers[key]
                  .split(";")
                  .map((cookie) =>
                    cookie.slice(cookie.indexOf("=") + 1).trim(),
                  ),
              ];
        values
          .filter(Boolean)
          .forEach((value, index) =>
            identity.secrets.set(
              `header-${key}-${index}-${identity.secrets.size}`,
              value,
            ),
          );
      }
    }
    if (args.useCredentials !== false && identity.context)
      for (const cookie of await identity.context.cookies(url)) {
        await identity.jar.setCookie(
          `${cookie.name}=${cookie.value}; Domain=${cookie.domain}; Path=${cookie.path}${cookie.secure ? "; Secure" : ""}${cookie.httpOnly ? "; HttpOnly" : ""}`,
          url,
        );
      }
    const cookie = await identity.jar.getCookieString(url);
    if (
      args.useCredentials !== false &&
      cookie &&
      !Object.hasOwn(headers, "cookie")
    )
      headers.cookie = cookie;
    const token =
      args.useCredentials !== false && !Object.hasOwn(headers, "authorization")
        ? this.requestToken(run, url)
        : undefined;
    if (token) headers.authorization = `Bearer ${token.value}`;
    if (args.body && !headers["content-type"])
      headers["content-type"] = "application/json";
    let resolvedBody: string | undefined;
    if (
      args.body &&
      (args.body.includes("{{login:") || /%7b%7blogin%3a/i.test(args.body))
    ) {
      ensure(
        args.method === "POST",
        "Login credentials require a POST request.",
      );
      if (headers["content-type"]?.startsWith("application/json")) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(args.body);
        } catch {
          throw new Error("Login request body must be valid JSON.");
        }
        const resolveFields = (value: unknown): unknown => {
          if (typeof value === "string")
            return this.resolve(value, identity, run, true);
          if (Array.isArray(value)) return value.map(resolveFields);
          if (value && typeof value === "object")
            return Object.fromEntries(
              Object.entries(value).map(([key, field]) => [
                key,
                resolveFields(field),
              ]),
            );
          return value;
        };
        resolvedBody = JSON.stringify(resolveFields(parsed));
      } else {
        ensure(
          headers["content-type"]?.startsWith(
            "application/x-www-form-urlencoded",
          ),
          "Use JSON or form encoding for login credentials.",
        );
        const fields = new URLSearchParams(args.body);
        resolvedBody = new URLSearchParams(
          [...fields].map(([key, value]) => [
            key,
            this.resolve(value, identity, run, true),
          ]),
        ).toString();
      }
    } else
      resolvedBody = args.body
        ? this.resolve(args.body, identity, run)
        : undefined;
    await this.guard(run, url, args.method, cleanup, false, true, resolvedBody);
    const response = await safeRequest(url, {
      method: args.method,
      headers,
      body: resolvedBody,
      allowLocal: run.snapshot.project.allowLocal,
    }).catch(async (error) => {
      await this.uncertain(run, args.method);
      throw error;
    });
    for (const cookie of response.cookies)
      await identity.jar.setCookie(cookie, url);
    const body = response.bytes.toString("utf8");
    const contractChecks = cleanup
      ? []
      : checkOpenApiResponse(
          run.snapshot.agent.expectations,
          targetOrigins(run.snapshot),
          args.method,
          url,
          response,
        );
    const evidence = await this.evidence(
      run,
      "http",
      { ...args, headers: args.headers, url },
      {
        status: response.status,
        url,
        body: body.slice(0, MAX_EVIDENCE_BODY),
        bodyTruncated: body.length > MAX_EVIDENCE_BODY,
        headers: response.headers,
        ...(contractChecks.length ? { contractChecks } : {}),
      },
      identity,
      cleanup,
    );
    await this.onResponse?.(
      evidence.id,
      redact(body, [...identity.secrets.values(), ...this.loginSecrets()]),
    );
    return evidence;
  }
  private async blocked(run: Run, identity: Identity, message: string) {
    const separator = message.indexOf(": Outside scope: ");
    if (separator > 0) {
      const target = message.slice(0, separator);
      if (message === `${target}: Outside scope: ${target}`)
        message = `Outside scope: ${target}`;
    }
    identity.blocked.push(message);
    await this.store.event(run.id, `Browser request blocked: ${message}`);
  }
  private async requestFailed(run: Run, message: string) {
    await this.store.event(run.id, `Browser request failed: ${message}`);
  }
  browserProxy(run: Run, identity: Identity) {
    const network = this.network.get(run.id) ?? { requests: 0, bytes: 0 };
    this.network.set(run.id, network);
    return startBrowserProxy(
      async (hostname, port, request) => {
        const own = targetOrigins(run.snapshot).some((target) => {
          if (this.targetPolicy && !this.targetPolicy.allows(target))
            return false;
          const u = new URL(target);
          return (
            u.hostname.replace(/^\[|\]$/g, "") === hostname &&
            (Number(u.port) || (u.protocol === "https:" ? 443 : 80)) === port
          );
        });
        try {
          ensure(
            own || !run.snapshot.agent.strictBrowserScope,
            `Outside scope: ${hostname}:${port}`,
          );
          const address = await checkedAddress(
            hostname,
            own && run.snapshot.project.allowLocal,
          );
          if (!request) return address;
          const { method, url, headers } = request;
          const requested =
            method === "OPTIONS" && headers.origin
              ? headers["access-control-request-method"]
              : undefined;
          const policyMethod = requested || method;
          if (requested)
            ensure(
              targetOrigins(run.snapshot).includes(headers.origin!) &&
                (!this.targetPolicy ||
                  this.targetPolicy.allows(headers.origin!)),
              `Outside scope: ${method} ${url.origin}${url.pathname}`,
            );
          // Match only for accounting. Every request gets its own policy decision.
          const routed = [...identity.forwarding].find(
            (item) => item.method() === method && item.url() === url.href,
          );
          if (routed) identity.forwarding.delete(routed);
          else
            ensure(
              ++network.requests <= 100000,
              "Browser request limit reached.",
            );
          const body = await request.body(network, run.deadline);
          ensure(
            network.bytes <= 1_000_000_000,
            "Browser transfer limit reached.",
          );
          // A page may read from its own site's other addresses. The proxy sends
          // those reads without cookies.
          const read =
            !run.snapshot.agent.strictBrowserScope &&
            scriptRead(method, headers);
          await this.guard(
            run,
            url.href,
            policyMethod,
            false,
            !own || read,
            false,
            requested ? "" : body.toString(),
          );
          const dependency = !inScope(url.href, policyMethod, run.snapshot);
          if (dependency) {
            ensure(
              read || !sharesCookies(url.href, targetOrigins(run.snapshot)),
              `Outside scope: ${method} ${url.origin}${url.pathname}`,
            );
            const outgoing = url.href + body.toString();
            ensure(
              ![...this.loginSecrets(), ...identity.secrets.values()].some(
                (value) => outgoing.includes(value),
              ),
              "Private credentials cannot be sent to a page dependency.",
            );
          }
          if (requested || dependency) stripDependencyCredentials(headers);
          const write = !["GET", "HEAD", "OPTIONS"].includes(method);
          if (!routed) {
            await this.evidence(
              run,
              "browser_network",
              { url: url.href, method, ...(write ? { attempted: true } : {}) },
              { url: url.href },
              identity,
            );
          }
          return {
            ...address,
            preflight: Boolean(requested),
            dependency: dependency || Boolean(requested),
            beforeSend: write
              ? async () => {
                  try {
                    const current = await this.store.get("run", run.id);
                    ensure(
                      ["running", "verifying"].includes(current.state),
                      "Run is not accepting test actions.",
                    );
                    ensure(
                      Date.now() < current.deadline,
                      "Time limit reached.",
                    );
                  } catch (error) {
                    await this.blocked(
                      run,
                      identity,
                      redact(
                        `${method} ${url.origin}${url.pathname}: ${error instanceof Error ? error.message : "Connection refused"}`,
                        [...identity.secrets.values(), ...this.loginSecrets()],
                      ),
                    );
                    throw error;
                  }
                }
              : undefined,
            transfer: (bytes: number) => {
              network.bytes += bytes;
              if (network.bytes <= 1_000_000_000) return true;
              const pending = this.blocked(
                run,
                identity,
                "Browser transfer limit reached.",
              );
              identity.pending.add(pending);
              void pending.then(
                () => identity.pending.delete(pending),
                () => identity.pending.delete(pending),
              );
              return false;
            },
          };
        } catch (error) {
          const target = request
            ? `${request.method} ${request.url.origin}${request.url.pathname}`
            : `${hostname}:${port}`;
          await this.blocked(
            run,
            identity,
            redact(
              `${target}: ${error instanceof Error ? error.message : "Connection refused"}`,
              [...identity.secrets.values(), ...this.loginSecrets()],
            ),
          );
          throw error;
        }
      },
      this.browser,
      (message, kind) => {
        const detail = redact(message, [
          ...identity.secrets.values(),
          ...this.loginSecrets(),
        ]);
        const pending =
          kind === "blocked"
            ? this.blocked(run, identity, detail)
            : this.requestFailed(run, detail);
        identity.pending.add(pending);
        return pending.finally(() => identity.pending.delete(pending));
      },
    );
  }
  async page(
    run: Run,
    name: string,
  ): Promise<{ page: Page; identity: Identity }> {
    executionSignal()?.throwIfAborted();
    const identity = this.identity(run, name);
    identity.signal = executionSignal();
    const network = this.network.get(run.id) ?? { requests: 0, bytes: 0 };
    this.network.set(run.id, network);
    if (!identity.page) {
      if (!this.browser) {
        // Without the trust store, pages still load; only HTTPS requests
        // Chromium sends itself fail, so the browser still starts.
        let home: string | undefined;
        try {
          home = browserTrustHome();
        } catch (error) {
          console.warn(error instanceof Error ? error.message : error);
        }
        this.browser = await startBrowser(
          home ? { env: { ...process.env, HOME: home } } : {},
        );
      }
      executionSignal()?.throwIfAborted();
      const blocked = (message: string) => this.blocked(run, identity, message);
      identity.proxy ??= await this.browserProxy(run, identity);
      const viewport = identity.restore?.viewport ?? DEFAULT_VIEWPORT;
      const context = await this.browser.newContext({
        serviceWorkers: "block",
        acceptDownloads: false,
        viewport,
        proxy: { server: identity.proxy.server, bypass: "<-loopback>" },
        ...(identity.restore
          ? { storageState: identity.restore.storageState }
          : {}),
        ...(identity.recordingDirectory
          ? {
              recordVideo: {
                dir: identity.recordingDirectory,
                size: recordingSize(viewport),
              },
            }
          : {}),
      });
      identity.context = context;
      identity.loading.clear();
      // Video can't use screenshot masks, so hide secret fields while recording.
      if (identity.recordingDirectory)
        await context.addInitScript((selector) => {
          const style = () => {
            const element = document.createElement("style");
            element.textContent = `${selector}{filter:blur(10px)!important}`;
            document.documentElement.append(element);
          };
          if (document.documentElement) style();
          else document.addEventListener("DOMContentLoaded", style);
        }, MASKED_FIELDS);
      context.on("dialog", (dialog) => {
        const page = dialog.page();
        if (!page) {
          void dialog.dismiss();
          return;
        }
        identity.dialogs.set(page, dialog);
        identity.page = page;
        identity.dialogReady?.();
      });
      for (const origin of targetOrigins(run.snapshot))
        await context.grantPermissions(["clipboard-read", "clipboard-write"], {
          origin,
        });
      await context.routeWebSocket("**/*", async (socket) => {
        const target = new URL(socket.url());
        target.protocol = target.protocol === "wss:" ? "https:" : "http:";
        try {
          await this.guard(run, target.href, "GET", false, true, false, "");
          socket.connectToServer();
        } catch (error) {
          await blocked(
            redact(
              `WebSocket ${target.origin}${target.pathname}: ${error instanceof Error ? error.message : "Connection refused"}`,
              this.loginSecrets(),
            ),
          );
          await socket.close();
        }
      });
      // Requests Chromium sends itself, saved as evidence once they finish.
      // When Chromium follows a redirect, the hop is traced to the request Lux
      // checked.
      const routesRedirects = browserRoutesRedirects();
      const native = new WeakMap<Request, ReturnType<typeof activeTrace.get>>();
      const checked = (request: Request) => {
        if (routesRedirects) return native.has(request) ? request : undefined;
        for (let hop: Request | null = request; hop; hop = hop.redirectedFrom())
          if (native.has(hop)) return hop;
      };
      const record = async (request: Request) => {
        const sent = checked(request);
        if (!sent) return;
        const parent = native.get(sent);
        try {
          const response = await request.response();
          if (!response) return;
          const bytes = await response.body().catch(() => Buffer.alloc(0));
          const url = request.url();
          const body = bytes.toString("utf8");
          const headers = await response.allHeaders();
          const contractChecks = checkOpenApiResponse(
            run.snapshot.agent.expectations,
            targetOrigins(run.snapshot),
            request.method(),
            url,
            { status: response.status(), headers, bytes },
          );
          await this.evidence(
            run,
            "browser_network",
            { url, method: request.method() },
            {
              status: response.status(),
              url,
              body: body.slice(0, 15000),
              bodyTruncated: body.length > 15000,
              ...(contractChecks.length ? { contractChecks } : {}),
            },
            identity,
            false,
            parent,
          );
        } catch {
          // The page or run closed before the response could be read.
        }
      };
      context.on("request", (request) => {
        if (!LOADS_CONTENT.includes(request.resourceType())) return;
        identity.loading.add(request);
        if (request.resourceType() === "document") identity.polled.clear();
        const key = requestKey(request);
        const times = (identity.started.get(key) ?? 0) + 1;
        identity.started.set(key, times);
        if (times >= POLL_REPEATS) identity.polled.add(key);
      });
      context.on("requestfailed", (request) => {
        identity.forwarding.delete(request);
        identity.loading.delete(request);
      });
      context.on("requestfinished", (request) => {
        identity.forwarding.delete(request);
        identity.loading.delete(request);
        const pending = record(request);
        identity.pending.add(pending);
        void pending.finally(() => identity.pending.delete(pending));
      });
      const handleRequest = async (route: Route) => {
        const parent = activeTrace.get(run.id);
        const request = route.request();
        const failed = async (error: unknown) => {
          const message = redact(
            `${request.method()} ${new URL(request.url()).origin}${new URL(request.url()).pathname}: ${error instanceof Error ? error.message : "Request failed"}`,
            this.loginSecrets(),
          );
          await blocked(message);
        };
        try {
          const asset = [
            "stylesheet",
            "image",
            "font",
            "script",
            "media",
          ].includes(request.resourceType());
          ensure(
            ++network.requests <= 100000,
            "Browser request limit reached.",
          );
          // Page dependencies use a separate bounded network budget, not test actions.
          let background = !request.isNavigationRequest();
          if (!background) {
            try {
              background = request.frame() !== identity.page?.mainFrame();
            } catch {
              /* A new window has no frame yet; apply navigation scope. */
            }
          }
          // Background reads that cannot change state go out from Chromium, so
          // long polls and streams stay open as long as the page needs them.
          // Page loads, writes, and assets stay here: routing turns off
          // Chromium's cache, so Lux caches assets. Reads outside the agent's
          // rules that could carry or set the project's cookies stay here too,
          // because Chromium cannot leave its cookies out. With the Playwright
          // patch, each redirect comes back here before Chromium sends it.
          const scoped = inScope(request.url(), request.method(), run.snapshot);
          const origins = targetOrigins(run.snapshot);
          if (
            background &&
            !asset &&
            ["GET", "HEAD", "OPTIONS"].includes(request.method()) &&
            (scoped ||
              (routesRedirects
                ? !sharesCookies(request.url(), origins)
                : !origins.includes(new URL(request.url()).origin)))
          ) {
            ensure(
              network.bytes <= 1_000_000_000,
              "Browser transfer limit reached.",
            );
            await this.guard(
              run,
              request.url(),
              request.method(),
              false,
              true,
              false,
            );
            native.set(request, parent);
            identity.forwarding.add(request);
            if (scoped) return await route.continue();
            ensure(
              ![...this.loginSecrets(), ...identity.secrets.values()].some(
                (secret) => request.url().includes(secret),
              ),
              "Private credentials cannot be sent to a page dependency.",
            );
            const headers = await request.allHeaders();
            stripDependencyCredentials(headers);
            return await route.continue({ headers });
          }
          // Lux reads the whole answer from here on, so a stream never reaches
          // the page. Say so, or the page looks broken.
          const stopped = (what: string) => {
            const { origin, pathname } = new URL(request.url());
            return `Lux stopped this ${what}; the site did not fail. To test it, add ${origins.includes(origin) ? `${pathname} to the agent's allowed paths` : `${origin} to the agent's other approved sites`}.`;
          };
          if (
            background &&
            !scoped &&
            request.headers().accept?.includes("text/event-stream")
          ) {
            const reason = stopped("live stream");
            // The page retries a stream every few seconds. Say this once.
            if (identity.stopped.size < 20 && !identity.stopped.has(reason)) {
              identity.stopped.add(reason);
              await failed(new Error(reason));
            }
            return await route.abort();
          }
          // One request on the way to the page's response. A redirect repeats
          // it, so every step passes the same scope and credential checks.
          const send = async (
            target: string,
            method: string,
            headers: Record<string, string>,
            body: Buffer | undefined,
          ) => {
            const url = await this.guard(
              run,
              target,
              method,
              false,
              background,
              false,
              body?.toString() || "",
            );
            const external = !targetOrigins(run.snapshot).includes(
              new URL(url).origin,
            );
            const dependency = !inScope(url, method, run.snapshot);
            if (dependency) {
              const outgoing = target + (body?.toString() || "");
              ensure(
                ![...this.loginSecrets(), ...identity.secrets.values()].some(
                  (secret) => outgoing.includes(secret),
                ),
                "Private credentials cannot be sent to a page dependency.",
              );
              stripDependencyCredentials(headers);
            }
            for (const key of ["host", "connection", "content-length"])
              delete headers[key];
            const cached =
              asset && method === "GET" ? identity.assets.get(url) : undefined;
            // Fresh -> expired -> absent before the next read. A replacement
            // must pass the same public-response checks as the original asset.
            if (cached && cached.expires <= Date.now()) {
              identity.assets.delete(url);
              identity.assetBytes -= cached.response.bytes.length;
            }
            if (cached && cached.expires > Date.now())
              return { url, dependency, headers, response: cached.response };
            ensure(
              network.bytes < 1_000_000_000,
              "Browser transfer limit reached.",
            );
            const response = await safeRequest(url, {
              method,
              headers,
              body,
              allowLocal: run.snapshot.project.allowLocal && !external,
              maxBytes: 20_000_000,
              timeoutMs: 60000,
              signal: identity.signal,
              connections: identity.connections,
            }).catch(async (error) => {
              if (!external) await this.uncertain(run, method);
              if (
                background &&
                !asset &&
                !scoped &&
                error instanceof Error &&
                error.name === "TimeoutError"
              ) {
                const reason = stopped("request after 60 seconds");
                if (identity.stopped.size < 20) identity.stopped.add(reason);
                throw new Error(reason);
              }
              throw error;
            });
            network.bytes += response.bytes.length;
            const cacheControl = response.headers["cache-control"] || "";
            const maxAge = Number(
              /(?:^|,)\s*max-age=(\d+)/i.exec(cacheControl)?.[1] || 0,
            );
            if (
              asset &&
              method === "GET" &&
              response.status === 200 &&
              maxAge > 0 &&
              !/no-store|no-cache|private/i.test(cacheControl) &&
              !response.cookies.length &&
              // A site that sends the same file whatever the cookie doesn't
              // list it here. Only this customer's browser session reuses it.
              !/\bcookie\b|\*/i.test(response.headers.vary || "") &&
              !headers.authorization &&
              identity.assetBytes + response.bytes.length <= 64_000_000
            ) {
              identity.assets.set(url, {
                response,
                expires: Date.now() + Math.min(maxAge, 3600) * 1000,
              });
              identity.assetBytes += response.bytes.length;
            }
            ensure(
              network.bytes <= 1_000_000_000,
              "Browser transfer limit reached.",
            );
            return { url, dependency, headers, response };
          };
          let method = request.method();
          let body = request.postDataBuffer() || undefined;
          let { url, dependency, headers, response } = await send(
            request.url(),
            method,
            await request.allHeaders(),
            body,
          );
          // Chromium follows a 3xx from route.fulfill itself, outside this
          // handler. Lux never hands it one: a page navigation gets a page that
          // redirects, so the next request comes back here, and any other
          // request is followed here.
          let location = redirectTarget(response, url);
          const pageRedirect =
            location !== undefined &&
            request.isNavigationRequest() &&
            (["GET", "HEAD"].includes(method) ||
              [301, 302, 303].includes(response.status));
          if (request.isNavigationRequest())
            identity.redirects = pageRedirect ? identity.redirects + 1 : 0;
          ensure(identity.redirects <= 20, "Too many redirects.");
          for (let hops = 0; location !== undefined && !pageRedirect; hops++) {
            ensure(hops < 20, "Too many redirects.");
            if (!dependency && response.cookies.length)
              await context.addCookies(browserCookies(response.cookies, url));
            if (
              response.status === 303 ||
              ([301, 302].includes(response.status) && method === "POST")
            ) {
              method = method === "HEAD" ? "HEAD" : "GET";
              body = undefined;
            }
            const next = { ...headers };
            delete next.cookie;
            if (new URL(location).origin !== new URL(url).origin)
              delete next.authorization;
            if (!body) delete next["content-type"];
            const cookies = await context.cookies(location);
            if (cookies.length)
              next.cookie = cookies
                .map((cookie) => `${cookie.name}=${cookie.value}`)
                .join("; ");
            ({ url, dependency, headers, response } = await send(
              location,
              method,
              next,
              body,
            ));
            location = redirectTarget(response, url);
          }
          if (dependency) delete response.headers["set-cookie"];
          if (!dependency && response.cookies.length)
            response.headers["set-cookie"] = response.cookies.join("\n");
          if (!asset) {
            const body = response.bytes.toString("utf8");
            const contractChecks = checkOpenApiResponse(
              run.snapshot.agent.expectations,
              targetOrigins(run.snapshot),
              method,
              url,
              response,
            );
            // The page must not wait for this. The action does, before it ends.
            const saving = this.evidence(
              run,
              "browser_network",
              { url, method },
              {
                status: response.status,
                url,
                ...(location ? { location } : {}),
                body: body.slice(0, 15000),
                bodyTruncated: body.length > 15000,
                ...(contractChecks.length ? { contractChecks } : {}),
              },
              identity,
              false,
              parent,
            )
              .then(() => undefined, failed)
              // The action's result already lists the failure.
              .catch(() => {});
            for (const waiting of [identity.saving, identity.pending]) {
              waiting.add(saving);
              void saving.finally(() => waiting.delete(saving));
            }
          }
          await route.fulfill(
            pageRedirect
              ? redirectPage(location!, response.headers["set-cookie"])
              : {
                  status: response.status,
                  headers: response.headers,
                  body: response.bytes,
                },
          );
        } catch (error) {
          await failed(error);
          // Route may already be handled; abort failure is harmless.
          await route.abort().catch(() => {});
        }
      };
      await context.route("**/*", (route) => {
        const pending = handleRequest(route);
        identity.pending.add(pending);
        return pending.finally(() => identity.pending.delete(pending));
      });
      const page = await context.newPage();
      identity.page = page;
      const cookies = (
        await Promise.all(
          targetOrigins(run.snapshot).map((origin) =>
            identity.jar.getCookies(origin),
          ),
        )
      ).flat();
      await context.addCookies(
        cookies.map((cookie) => ({
          name: cookie.key,
          value: cookie.value,
          domain:
            cookie.domain || new URL(run.snapshot.project.origin).hostname,
          path: cookie.path || "/",
          secure: cookie.secure,
          httpOnly: cookie.httpOnly,
        })),
      );
      context.on("page", (popup) => {
        if (context.pages().length > 8) {
          identity.blocked.push("Browser tab limit reached (8 tabs).");
          void popup.close();
          return;
        }
        popup.setDefaultTimeout(CONTROL_WAIT_MS);
        popup.setDefaultNavigationTimeout(PAGE_WAIT_MS);
        identity.page = popup;
      });
      page.setDefaultTimeout(CONTROL_WAIT_MS);
      page.setDefaultNavigationTimeout(PAGE_WAIT_MS);
    }
    return { page: identity.page, identity };
  }
  // Actions can start navigations that finish later, and Lux turns server
  // redirects into page redirects. Wait until the page stops redirecting.
  private async settle(page: Page, run: Run) {
    const until = Math.min(Date.now() + 15000, run.deadline);
    while (Date.now() < until) {
      await page
        .waitForLoadState("domcontentloaded", {
          timeout: Math.max(1, until - Date.now()),
        })
        .catch(() => {});
      const redirecting = await page
        .evaluate(() =>
          document.documentElement.hasAttribute("data-lux-redirect"),
        )
        .catch(() => true);
      if (!redirecting) return;
      await page.waitForTimeout(50);
    }
  }
  // Pages often load their data after an action. Wait for the requests that the
  // action started, and for the page to show the result. Older requests do not
  // count, because a long poll never ends. Nor does a request that the page
  // keeps repeating.
  private async loaded(identity: Identity, older: Set<Request>, run: Run) {
    const until = Math.min(Date.now() + CONTENT_WAIT_MS, run.deadline);
    const loading = () =>
      [...identity.loading].some(
        (request) =>
          !older.has(request) && !identity.polled.has(requestKey(request)),
      );
    while (Date.now() < until && !identity.dialogs.has(identity.page!)) {
      if (!loading()) {
        // Fails when the page is replaced; the next round waits for the new one.
        const still = await within(
          1000,
          identity.page!.evaluate(
            () =>
              new Promise<boolean>((resolve) => {
                // A new page runs scripts before it asks for its data.
                const isNew = performance.now() < 2000;
                const quiet = isNew ? 200 : 50;
                const done = () => {
                  observer.disconnect();
                  const blank = !document.body?.innerText.trim();
                  resolve(!blank || performance.now() >= 2000);
                };
                let timer = setTimeout(done, quiet);
                const observer = new MutationObserver(() => {
                  clearTimeout(timer);
                  timer = setTimeout(done, quiet);
                });
                observer.observe(document, {
                  childList: true,
                  characterData: true,
                  subtree: true,
                });
                setTimeout(done, isNew ? 600 : 300);
              }),
          ),
        );
        if (still && !loading()) return;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  private async interact(identity: Identity, action: () => Promise<unknown>) {
    const opened = new Promise<void>((resolve) => {
      identity.dialogReady = resolve;
    });
    try {
      await Promise.race([action(), opened]);
    } finally {
      delete identity.dialogReady;
    }
  }
  async browserAction(
    run: Run,
    args: {
      identity: string;
      action: string;
      url?: string;
      selector?: string;
      value?: string;
      key?: string;
      width?: number;
      height?: number;
      state?: "visible" | "hidden" | "attached" | "detached";
      timeoutMs?: number;
      controlOffset?: number;
      x?: number;
      y?: number;
      toSelector?: string;
      toX?: number;
      toY?: number;
      caption?: string;
    },
  ): Promise<Evidence> {
    const signal = executionSignal();
    signal?.throwIfAborted();
    let abort = () => {};
    // A frozen browser never answers, so do not wait for the action itself.
    const stopped = new Promise<never>((_, reject) => {
      abort = () =>
        void this.discardBrowser().finally(() =>
          reject(new Error(BROWSER_RESTARTED, { cause: signal!.reason })),
        );
    });
    signal?.addEventListener("abort", abort, { once: true });
    const action = this.performBrowserAction(run, args);
    // The action can still fail after the browser is discarded.
    action.catch(() => {});
    try {
      const result = await Promise.race([action, stopped]);
      return signal?.aborted ? await stopped : result;
    } catch (error) {
      if (signal?.aborted) await stopped;
      const waited = args.action === "wait";
      if (!waited && !TARGET_ACTIONS.includes(args.action)) throw error;
      const { page } = this.identity(run, args.identity);
      const selector = args.selector ?? "";
      throw await blockedAction(error, selector, page, {
        wanted: waited ? (args.state ?? "visible") : undefined,
        present: async () =>
          Boolean(
            page &&
            (await within(
              1000,
              this.matches(run, page, selector, 1000).then((found) =>
                found.count(),
              ),
            )),
          ),
        inFrame: async () =>
          page && !selector.includes(FRAME_STEP)
            ? within(3000, this.findInFrames(run, page.mainFrame(), selector))
            : undefined,
      });
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }
  // Forget the browser, so the next command starts a new one. Closing a frozen
  // browser can take long or never finish, so the wait is limited.
  private async discardBrowser() {
    const browser = this.browser;
    this.browser = undefined;
    const identities = [...this.identities.values()];
    const recordings = identities.flatMap(
      ({ recordingDirectory }) => recordingDirectory || [],
    );
    for (const identity of identities) {
      identity.context = undefined;
      identity.page = undefined;
      identity.recordingDirectory = undefined;
      identity.dialogs.clear();
    }
    await settledWithin(5000, [browser?.close()]);
    // Route handlers journal uncertain writes after their fetch is aborted.
    // They must settle before registered resource cleanup can begin.
    await settledWithin(
      5000,
      identities.flatMap((identity) => [...identity.pending]),
    );
    await settledWithin(
      1000,
      recordings.map((path) => rm(path, { recursive: true, force: true })),
    );
  }
  // A page that never loads holds up every later command in its tab. Clear the
  // tab, which keeps the sign-in, or start a new browser if it is frozen.
  private async load(
    identity: Identity,
    page: Page,
    open: () => Promise<unknown>,
  ) {
    try {
      await this.interact(identity, open);
    } catch (error) {
      if (!(error instanceof Error) || error.name !== "TimeoutError")
        throw error;
      const cleared = await page
        .goto("about:blank", { timeout: 5000 })
        .then(() => true)
        .catch(() => false);
      if (!cleared) await this.discardBrowser();
      throw new Error(
        cleared
          ? "The page did not finish loading, so Lux cleared the tab. Navigate again to continue."
          : `The page did not finish loading. ${BROWSER_RESTARTED}`,
        { cause: error },
      );
    }
  }
  // A frame without an address of its own shows content from the page around it.
  private frameInScope(run: Run, frame: Frame): boolean {
    const parent = frame.parentFrame();
    if (!parent) return true;
    const url = frame.url();
    return !url || /^(about|blob|data):/.test(url)
      ? this.frameInScope(run, parent)
      : URL.canParse(url) &&
          targetOrigins(run.snapshot).includes(new URL(url).origin) &&
          this.frameInScope(run, parent);
  }
  private async frameAt(
    run: Run,
    page: Page,
    steps: string[],
    timeout?: number,
  ): Promise<Frame> {
    let frame = page.mainFrame();
    for (const step of steps) {
      const element = await frame.locator(step).elementHandle({ timeout });
      const next = await element?.contentFrame();
      ensure(next, `${step} is not a frame.`);
      ensure(
        this.frameInScope(run, next),
        `The frame ${step} is outside this test's scope.`,
      );
      frame = next;
    }
    return frame;
  }
  private async matches(
    run: Run,
    page: Page,
    selector: string,
    timeout?: number,
  ): Promise<Locator> {
    const steps = selector.split(FRAME_STEP);
    const last = steps.pop()!;
    return (await this.frameAt(run, page, steps, timeout)).locator(last);
  }
  // Pages keep hidden copies of a control, such as a phone menu beside the
  // desktop one. The only visible match is the one a person would use. With
  // more than one, the action fails and lists them for the agent to choose.
  private async locate(
    run: Run,
    page: Page,
    selector: string,
  ): Promise<Locator> {
    const matches = await this.matches(run, page, selector);
    if ((await matches.count()) < 2) return matches;
    const visible = matches.filter({ visible: true });
    return (await visible.count()) === 1 ? visible : matches;
  }
  // Reads something from a control. Only a missing control ends the wait after
  // two seconds. One that is there can answer late, because its page is busy.
  private async ask<T>(control: Locator, read: (element: Element) => T) {
    const timeout = (await control.count()) ? PAGE_READ_MS : CONTROL_WAIT_MS;
    return control.evaluate(read, undefined, { timeout });
  }
  // Where a pointer action starts or ends, in window pixels as a screenshot
  // shows them. A point follows the same frame rules as a selector.
  private async pointer(
    run: Run,
    page: Page,
    place: { selector?: string; x?: number; y?: number },
    name: "start" | "end",
    scroll = true,
  ): Promise<{ x: number; y: number }> {
    const { selector } = place;
    let { x, y } = place;
    ensure(
      selector || x !== undefined || y !== undefined,
      name === "end"
        ? "Drag needs an end: toSelector, or toX and toY."
        : "This action needs a selector or a point: x and y.",
    );
    ensure(
      !selector || (x === undefined && y === undefined),
      "Use a selector or a point, not both.",
    );
    if (selector) {
      const target = await this.locate(run, page, selector);
      // Move only as far as needed for the end, so the start can stay in view.
      if (name === "end")
        await target.evaluate((el) =>
          el.scrollIntoView({ block: "nearest", inline: "nearest" }),
        );
      else if (scroll) await target.scrollIntoViewIfNeeded();
      const box = await target.boundingBox();
      ensure(box, `${selector} is not visible.`);
      x = box.x + box.width / 2;
      y = box.y + box.height / 2;
    }
    ensure(x !== undefined && y !== undefined, "A point needs both x and y.");
    const size = page.viewportSize();
    ensure(
      x >= 0 && y >= 0 && (!size || (x < size.width && y < size.height)),
      "The point is outside the window. Scroll or resize so it is visible.",
    );
    let frame: Frame | null = page.mainFrame();
    let inside = { x, y };
    while (frame) {
      const element = (
        await frame.evaluateHandle((at) => {
          let found = document.elementFromPoint(at.x, at.y);
          while (found?.shadowRoot) {
            const inner = found.shadowRoot.elementFromPoint(at.x, at.y);
            if (!inner || inner === found) break;
            found = inner;
          }
          return found;
        }, inside)
      ).asElement();
      const next: Frame | null = (await element?.contentFrame()) ?? null;
      if (!next) break;
      ensure(
        this.frameInScope(run, next),
        "That point is in a frame outside this test's scope.",
      );
      inside = await element!.evaluate((el, at) => {
        const box = el.getBoundingClientRect();
        return {
          x: at.x - box.left - el.clientLeft,
          y: at.y - box.top - el.clientTop,
        };
      }, inside);
      frame = next;
    }
    return { x, y };
  }
  private async movePointer(
    page: Page,
    start: { x: number; y: number },
    end?: { x: number; y: number },
  ) {
    if (!end) return page.mouse.dblclick(start.x, start.y);
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    try {
      // Maps, sliders and drawing areas follow the movement, not only its end.
      await page.mouse.move(end.x, end.y, { steps: 12 });
    } finally {
      await page.mouse.up();
    }
  }
  // Read a page, or the part a selector names, with the frames a person can
  // see in it. Controls share one list, so one offset pages through all frames.
  private async readPage(
    run: Run,
    page: Page,
    options: { accessibility: boolean; offset: number; selector?: string },
  ): Promise<PageText> {
    const steps = options.selector?.split(FRAME_STEP) ?? ["body"];
    const last = steps.pop()!;
    const frame = await this.frameAt(run, page, steps);
    return this.readFrame(run, frame, {
      ...options,
      path: steps.map((step) => step + FRAME_STEP).join(""),
      section: frame.locator(last),
      focused: true,
      limit: PAGE_CONTROLS,
    });
  }
  // The frames a person can see in a section, with the selector of each.
  private async *shownFrames(frame: Frame, section: Locator) {
    const root = await section.elementHandle().catch(() => null);
    const elements = (await frame
      .locator("iframe")
      .elementHandles()) as ElementHandle<HTMLIFrameElement>[];
    for (const [index, element] of elements.entries()) {
      const embedded = await element.evaluate(
        (el, within) => ({
          shown:
            Boolean(within?.contains(el)) &&
            el.checkVisibility({ visibilityProperty: true }) &&
            el.clientWidth > 1 &&
            el.clientHeight > 1,
          focused: el === document.activeElement,
          id:
            el.id &&
            document.querySelectorAll(`#${CSS.escape(el.id)}`).length === 1
              ? `#${CSS.escape(el.id)}`
              : "",
        }),
        root,
      );
      const child = embedded.shown ? await element.contentFrame() : null;
      if (child)
        yield {
          child,
          step: embedded.id || `:nth-match(iframe, ${index + 1})`,
          focused: embedded.focused,
        };
    }
  }
  // An agent often drops the frame part of a selector. Give it back.
  private async findInFrames(
    run: Run,
    frame: Frame,
    selector: string,
  ): Promise<string | undefined> {
    if (!frame.childFrames().length) return;
    for await (const { child, step } of this.shownFrames(
      frame,
      frame.locator("body"),
    )) {
      if (!this.frameInScope(run, child)) continue;
      const inner = (await child.locator(selector).count())
        ? selector
        : await this.findInFrames(run, child, selector);
      if (inner) return step + FRAME_STEP + inner;
    }
  }
  // Accessible structure includes input labels but never input values.
  private async readFrame(
    run: Run,
    frame: Frame,
    options: {
      accessibility: boolean;
      path: string;
      section: Locator;
      focused: boolean;
      offset: number;
      limit: number;
    },
  ): Promise<PageText> {
    const { accessibility, path, section, focused, offset, limit } = options;
    const found = await section
      .locator("input,button,a,select,textarea,[role=button],[role=tab]")
      .evaluateAll(
        (elements, { offset, limit }) => {
          const visible = elements.filter(
            (el) => el.getClientRects().length > 0,
          );
          return {
            total: visible.length,
            controls: visible.slice(offset, offset + limit).map((el) => ({
              selector:
                el.id &&
                document.querySelectorAll(`#${CSS.escape(el.id)}`).length === 1
                  ? `#${CSS.escape(el.id)}`
                  : `:nth-match(${el.tagName.toLowerCase()}, ${Array.from(document.querySelectorAll(el.tagName)).indexOf(el) + 1})`,
              focused: el === document.activeElement,
              ...(el instanceof HTMLSelectElement
                ? {
                    options: Array.from(el.options).map((option) => ({
                      label: option.text,
                      value: option.value,
                    })),
                  }
                : {}),
              tag: el.tagName.toLowerCase(),
              id: el.id,
              name: el.getAttribute("name"),
              type: el.getAttribute("type"),
              role: el.getAttribute("role"),
              label: el.getAttribute("aria-label"),
              href: el.getAttribute("href"),
              selected: el.getAttribute("aria-selected"),
              disabled: el.hasAttribute("disabled"),
              text:
                el.tagName === "TEXTAREA" || el.tagName === "INPUT"
                  ? el.getAttribute("aria-label") ||
                    el.getAttribute("placeholder") ||
                    ""
                  : (el.textContent || "").trim().slice(0, 100),
            })),
          };
        },
        { offset, limit },
      );
    const result: PageText = {
      body: accessibility
        ? await section.ariaSnapshot({ timeout: PAGE_READ_MS })
        : await section
            .innerText({ timeout: PAGE_READ_MS })
            .catch(() => "Lux could not read the text of this page."),
      controls: found.controls.map((control) => ({
        ...control,
        selector: path + control.selector,
        focused: focused && control.focused,
      })),
      total: found.total,
    };
    if (!frame.childFrames().length) return result;
    for await (const embedded of this.shownFrames(frame, section)) {
      const { child } = embedded;
      const selector = path + embedded.step;
      if (!this.frameInScope(run, child)) {
        result.body += `\n\n[Frame ${selector} shows ${child.url().slice(0, 100)}, which is outside this test's scope.]`;
        continue;
      }
      // A frame that is still loading or was just removed must not hide the
      // rest of the page.
      const inner = await within(
        3000,
        this.readFrame(run, child, {
          accessibility,
          path: selector + FRAME_STEP,
          section: child.locator("body"),
          focused: focused && embedded.focused,
          offset: Math.max(0, offset - result.total),
          limit: limit - result.controls.length,
        }),
      );
      if (!inner) {
        result.body += `\n\n[Frame ${selector} could not be read.]`;
        continue;
      }
      result.body += `\n\n[Frame ${selector}]\n${inner.body}`;
      result.controls.push(...inner.controls);
      result.total += inner.total;
    }
    return result;
  }
  private async performBrowserAction(
    run: Run,
    args: Parameters<Executor["browserAction"]>[1],
  ): Promise<Evidence> {
    ensure(
      args.controlOffset === undefined || args.action === "inspect",
      "controlOffset applies to inspect.",
    );
    if (args.action === "start_recording" || args.action === "save_recording")
      return this.recording(run, args.identity, args.action);
    let { page, identity } = await this.page(run, args.identity);
    identity.blocked = [];
    const older = new Set(identity.loading);
    identity.started.clear();
    ensure(
      !identity.dialogs.has(page) ||
        [
          "inspect",
          "accept_dialog",
          "dismiss_dialog",
          "tab",
          "close_tab",
        ].includes(args.action),
      "Accept or dismiss the open dialog before another page action.",
    );
    // A tab that Lux opened stays empty until the agent navigates, so waiting
    // for an element there only loses time. A page can fill in a tab it opened.
    ensure(
      !args.selector ||
        args.action === "navigate" ||
        page.url() !== "about:blank" ||
        (await page.opener()),
      "No page is open in this tab. Navigate first.",
    );
    // Capture the control name before a click can navigate away or remove it.
    // Input values and private content must never become activity labels.
    const targetLabel =
      args.selector && TARGET_ACTIONS.includes(args.action)
        ? await this.ask(
            await this.locate(run, page, args.selector),
            (element) => {
              if (element.closest("[data-private]")) return "";
              const labelText = (node: Element) => {
                const copy = node.cloneNode(true) as Element;
                copy
                  .querySelectorAll(
                    "[data-private],input,textarea,select,script,style",
                  )
                  .forEach((child) => child.remove());
                return copy.textContent || "";
              };
              const labelledBy = element
                .getAttribute("aria-labelledby")
                ?.split(/\s+/)
                .map((id) => document.getElementById(id))
                .filter((label) => label && !label.closest("[data-private]"))
                .map((label) => labelText(label!))
                .join(" ");
              const labels =
                "labels" in element
                  ? Array.from((element as HTMLInputElement).labels || [])
                      .filter((label) => !label.closest("[data-private]"))
                      .map((label) => labelText(label))
                      .join(" ")
                  : "";
              const text = element.matches("input,textarea,select")
                ? ""
                : labelText(element);
              return (
                labelledBy ||
                element.getAttribute("aria-label") ||
                labels ||
                text ||
                ""
              )
                .replace(/\s+/g, " ")
                .trim()
                .slice(0, 100);
            },
          ).catch(noLabel)
        : undefined;
    if (args.action === "navigate") {
      ensure(args.url, "Navigation URL is required.");
      const url = await this.guard(run, args.url, "GET");
      await this.load(identity, page, () =>
        page.goto(url, { waitUntil: "domcontentloaded" }),
      );
    } else {
      // UI inspection and tab recovery do not send a request. Routes enforce network scope.
      await this.reserve(run);
      if (["accept_dialog", "dismiss_dialog"].includes(args.action)) {
        const dialog = identity.dialogs.get(page);
        ensure(dialog, "No browser dialog is open.");
        const value =
          args.value === undefined
            ? undefined
            : this.resolve(args.value, identity, run);
        identity.dialogs.delete(page);
        await this.interact(identity, () =>
          args.action === "accept_dialog"
            ? dialog.accept(value)
            : dialog.dismiss(),
        );
      } else if (args.action === "tab") {
        const pages = identity.context!.pages();
        const index = Number(args.value);
        ensure(
          args.value !== undefined &&
            Number.isInteger(index) &&
            index >= 0 &&
            index < pages.length,
          "Choose an open tab index.",
        );
        identity.page = pages[index]!;
      } else if (args.action === "close_tab") {
        ensure(
          identity.context!.pages().length > 1,
          "Keep one browser tab open.",
        );
        await page.close();
        identity.page = identity.context!.pages()[0]!;
      } else if (args.action === "fill") {
        ensure(
          args.selector && args.value !== undefined,
          "Fill needs a selector and value.",
        );
        const field = await this.locate(run, page, args.selector);
        if (
          (await field.getAttribute("type")) === "password" &&
          !args.value.startsWith("{{")
        )
          identity.secrets.set("typed-password", args.value);
        await this.interact(identity, () =>
          field.fill(this.resolve(args.value!, identity, run, true)),
        );
      } else if (args.action === "click" && !args.selector) {
        const { x, y } = await this.pointer(run, page, args, "start");
        await this.interact(identity, () => page.mouse.click(x, y));
      } else if (args.action === "click") {
        ensure(
          args.selector && args.x === undefined && args.y === undefined,
          "Use a selector or a point, not both.",
        );
        const target = await this.locate(run, page, args.selector);
        const linkOpensTab = await this.ask(
          target,
          (el) => el.closest("a")?.target === "_blank",
        );
        const click = async () => {
          // Check that the click can be done, without doing it.
          await target.click({ trial: true });
          await target.click({ timeout: PAGE_WAIT_MS });
        };
        if (linkOpensTab) {
          await this.interact(identity, async () => {
            const [popup] = await Promise.all([
              page.waitForEvent("popup", { timeout: NEW_TAB_MS }),
              click(),
            ]);
            identity.page = popup;
          });
        } else await this.interact(identity, click);
      } else if (args.action === "double_click" || args.action === "drag") {
        let start = await this.pointer(run, page, args, "start");
        const end =
          args.action === "drag"
            ? await this.pointer(
                run,
                page,
                { selector: args.toSelector, x: args.toX, y: args.toY },
                "end",
              )
            : undefined;
        // Scrolling to the end can move the start, so read its place again.
        if (end && args.selector)
          start = await this.pointer(run, page, args, "start", false);
        await this.interact(identity, () => this.movePointer(page, start, end));
      } else if (args.action === "press") {
        const { key, value } = args;
        ensure(
          (key || value) && (key?.length ?? 0) <= 100,
          "Press needs a browser key or shortcut, or text to type in value.",
        );
        ensure(
          (value?.length ?? 0) <= 500 && !value?.includes("{{"),
          "Press types up to 500 plain characters. Use fill for longer text and saved values.",
        );
        await this.interact(identity, async () => {
          // A short pause lets the page handle each key before the next one.
          if (value) await page.keyboard.type(value, { delay: 20 });
          if (key) await page.keyboard.press(key);
        });
      } else if (args.action === "hover") {
        ensure(args.selector, "Hover needs a selector.");
        await (await this.locate(run, page, args.selector)).hover();
      } else if (args.action === "select") {
        ensure(
          args.selector && args.value !== undefined,
          "Select needs a selector and value.",
        );
        const list = await this.locate(run, page, args.selector);
        await this.interact(identity, () => list.selectOption(args.value!));
      } else if (args.action === "resize") {
        ensure(
          Number.isInteger(args.width) &&
            Number.isInteger(args.height) &&
            args.width! >= 320 &&
            args.width! <= 2560 &&
            args.height! >= 240 &&
            args.height! <= 1600,
          "Viewport must be 320–2560 pixels wide and 240–1600 pixels high.",
        );
        await page.setViewportSize({
          width: args.width!,
          height: args.height!,
        });
      } else if (args.action === "scroll") {
        if (args.selector)
          await (
            await this.locate(run, page, args.selector)
          ).scrollIntoViewIfNeeded();
        else await page.mouse.wheel(0, args.value === "up" ? -600 : 600);
      } else if (args.action === "wait") {
        ensure(
          args.selector,
          "Wait needs a selector for the expected page state.",
        );
        const timeout = args.timeoutMs ?? 8000;
        ensure(
          Number.isInteger(timeout) && timeout >= 1 && timeout <= 10000,
          "Wait timeout must be 1–10000 milliseconds.",
        );
        const until = Math.min(Date.now() + timeout, run.deadline);
        const left = () => Math.max(1, until - Date.now());
        const state = args.state ?? "visible";
        const matches = await this.matches(run, page, args.selector, left());
        // A list has many rows: one that shows is enough, and all must go.
        await (
          ["visible", "hidden"].includes(state)
            ? matches.filter({ visible: true })
            : matches
        )
          .first()
          .waitFor({ state, timeout: left() });
      } else if (args.action === "back") {
        await this.load(identity, page, () =>
          page.goBack({ waitUntil: "domcontentloaded" }),
        );
        if (page.url() === "about:blank") {
          await page.goForward({ waitUntil: "domcontentloaded" });
          ensure(false, "There is no earlier page in this tab.");
        }
      } else if (args.action === "reload")
        await this.load(identity, page, () =>
          page.reload({ waitUntil: "domcontentloaded" }),
        );
      else ensure(LOOKS.includes(args.action), "Unsupported browser action.");
    }
    if (identity.page !== page) {
      page = identity.page!;
      if (!identity.dialogs.has(page))
        await this.interact(identity, () =>
          page.waitForLoadState("domcontentloaded"),
        );
    }
    if (!LOOKS.includes(args.action) && !identity.dialogs.has(page))
      await this.interact(identity, () => this.loaded(identity, older, run));
    const dialog = identity.dialogs.get(page);
    if (dialog) {
      await Promise.all(identity.saving);
      return this.evidence(
        run,
        "browser",
        args,
        {
          url: page.url(),
          ...(targetLabel ? { targetLabel } : {}),
          dialog: {
            type: dialog.type(),
            message: dialog.message(),
            defaultValue: dialog.defaultValue(),
          },
          blocked: identity.blocked,
          ...(identity.stopped.size ? { stopped: [...identity.stopped] } : {}),
        },
        identity,
      );
    }
    await this.settle(page, run);
    if (args.action === "screenshot")
      ensure(
        (await this.store.screenshotBytes(run.id)) <
          RUN_SCREENSHOT_BUDGET_BYTES,
        SCREENSHOT_BUDGET_MESSAGE,
      );
    const mark =
      args.action === "screenshot" && args.selector
        ? await this.mark(page, await this.locate(run, page, args.selector))
        : undefined;
    const screenshot =
      args.action === "screenshot"
        ? screenshotSchema.parse({
            mediaType: "image/jpeg",
            data: (
              await page.screenshot({
                type: "jpeg",
                quality: 80,
                fullPage: false,
                timeout: 15000,
                animations: "disabled",
                // Every frame, also those of other sites: the image shows them.
                mask: page
                  .frames()
                  .flatMap((frame) => [
                    ...secretVariants(this.traceSecrets(run)).map((value) =>
                      frame.getByText(value, { exact: false }),
                    ),
                    frame.locator(MASKED_FIELDS),
                  ]),
              })
            ).toString("base64"),
          })
        : undefined;
    const read = () =>
      this.readPage(run, page, {
        accessibility: args.action === "accessibility",
        offset: args.controlOffset || 0,
        selector: ["inspect", "accessibility"].includes(args.action)
          ? args.selector
          : undefined,
      });
    // A navigation the action started can replace the page while Lux reads it.
    let observed: PageText;
    for (let attempt = 0; ; attempt++) {
      try {
        observed = await read();
        break;
      } catch (error) {
        if (
          attempt >= 2 ||
          !/context was destroyed|navigat/i.test(String(error))
        )
          throw error;
        await this.settle(page, run);
      }
    }
    await Promise.all(identity.saving);
    const { controls, total, body } = observed;
    const offset = args.controlOffset || 0;
    const end = offset + controls.length;
    return await this.evidence(
      run,
      "browser",
      args,
      {
        url: page.url(),
        ...(targetLabel ? { targetLabel } : {}),
        body: body.slice(0, 20000),
        bodyTruncated: body.length > 20000,
        controls,
        controlRange: {
          offset,
          returned: controls.length,
          total,
          nextOffset: end < total ? end : null,
        },
        viewport: page.viewportSize(),
        tabs: identity.context!.pages().map((tab, index) => ({
          index,
          url: tab.url(),
          active: tab === page,
        })),
        ...(args.action === "clipboard"
          ? {
              clipboard: await page.evaluate(() =>
                navigator.clipboard.readText(),
              ),
            }
          : {}),
        ...(screenshot
          ? {
              screenshot,
              ...(args.caption ? { caption: args.caption } : {}),
              ...(mark ? { mark } : {}),
            }
          : {}),
        blocked: identity.blocked,
        ...(identity.stopped.size ? { stopped: [...identity.stopped] } : {}),
      },
      identity,
    );
  }
  async mcp(
    run: Run,
    args: {
      connection: string;
      tool?: string;
      arguments?: Record<string, unknown>;
    },
  ): Promise<Evidence> {
    const connection = run.snapshot.project.mcps.find(
      (c) => c.name === args.connection,
    );
    ensure(connection, "MCP connection is not configured.");
    this.targetPolicy?.checkRun(run);
    this.targetPolicy?.checkOrigin(new URL(connection.url).origin);
    ensure(
      !args.tool || !startsLuxRunThroughMcp(new URL(connection.url), args.tool),
      "Lux agents cannot start Lux runs.",
    );
    if (args.tool) {
      ensure(
        connection.tools.includes(args.tool) &&
          run.snapshot.agent.mcpTools.includes(
            `${connection.name}/${args.tool}`,
          ),
        "MCP tool is outside this agent’s scope.",
      );
      ensure(
        !run.snapshot.agent.requireCleanup ||
          connection.readOnlyTools.includes(args.tool) ||
          (await this.store.forRun("resource", run.id)).some(
            (r) =>
              r.state === "pending" &&
              r.phase === run.phase &&
              r.candidateId === run.candidateId,
          ),
        "Register an HTTP cleanup operation before an MCP write.",
      );
    }
    ensure(
      run.snapshot.agent.mcpTools.some((t) =>
        t.startsWith(connection.name + "/"),
      ),
      "MCP connection is outside this agent’s scope.",
    );
    const identity = this.identity(run, "mcp");
    const current = await this.store.get("run", run.id);
    ensure(
      ["running", "verifying"].includes(current.state) &&
        Date.now() < current.deadline,
      "Run limit reached or run is paused.",
    );
    await this.reserve(run);
    const endpoint = new URL(connection.url);
    const client = new Client({ name: "lux", version: "0.1.0" });
    const transport = new StreamableHTTPClientTransport(endpoint, {
      fetch: async (input, init) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
        );
        ensure(
          url.href === endpoint.href,
          "MCP attempted a different destination.",
        );
        const headers = Object.fromEntries(
          new Headers(init?.headers).entries(),
        );
        if (connection.apiToken) {
          const token = this.projectTokens(run).find(
            (item) => item.name === connection.apiToken,
          );
          if (!token?.hosts.includes(url.hostname.replace(/^\[|\]$/g, "")))
            throw new UserError("MCP credential is missing.");
          headers.authorization = `Bearer ${token.value}`;
        }
        const response = await safeRequest(url.href, {
          method: init?.method,
          headers,
          body: typeof init?.body === "string" ? init.body : undefined,
          allowLocal: run.snapshot.project.allowLocal,
        });
        ensure(
          response.status < 300 || response.status >= 400,
          "MCP redirects are not permitted.",
        );
        return new Response(
          response.status === 204 ? null : new Uint8Array(response.bytes),
          { status: response.status, headers: response.headers },
        );
      },
    });
    try {
      await client.connect(transport);
      const result = args.tool
        ? await client
            .callTool(
              { name: args.tool, arguments: args.arguments || {} },
              undefined,
              { timeout: 15000, signal: executionSignal() },
            )
            .catch(async (error) => {
              if (!connection.readOnlyTools.includes(args.tool!))
                await this.uncertain(run, "POST");
              throw error;
            })
        : await client.listTools();
      const visible =
        !args.tool && "tools" in result
          ? {
              tools: (result.tools as { name: string }[]).filter(
                (t) =>
                  connection.tools.includes(t.name) &&
                  run.snapshot.agent.mcpTools.includes(
                    `${connection.name}/${t.name}`,
                  ),
              ),
            }
          : result;
      const body = JSON.stringify(visible);
      return await this.evidence(
        run,
        "mcp",
        args,
        {
          body: body.slice(0, MAX_EVIDENCE_BODY),
          bodyTruncated: body.length > MAX_EVIDENCE_BODY,
          url: `mcp:${connection.name}/${args.tool || "discovery"}`,
        },
        identity,
      );
    } finally {
      // Best-effort cleanup; MCP client may already be disconnected.
      await client.close().catch(() => {});
    }
  }
  async computer(
    run: Run,
    args: { command: number; args: string[]; identity: string },
  ): Promise<Evidence> {
    const plan = run.snapshot.agent.software;
    ensure(plan, "No software plan was approved for this agent.", 403);
    const command = plan.commands[args.command];
    ensure(command, "Command is outside the approved software plan.", 403);
    const fullArgs = [...command.prefix, ...args.args];
    const surface = softwareSurface(plan, command.program, fullArgs);
    ensure(surface, "Command is outside the approved software plan.", 403);
    await this.reserve(run);
    const identity = this.identity(run, args.identity);
    const result = await this.software.run(
      run.id,
      identity.id,
      plan,
      command.program,
      fullArgs,
    );
    return this.evidence(
      run,
      "computer",
      { ...args, program: command.program, fullArgs },
      { url: surface, body: result.output, exitCode: result.code },
      identity,
    );
  }
  // Where one element is on the next screenshot. A selector that does not match
  // one visible element leaves the screenshot unmarked; the agent sees that.
  private async mark(
    page: Page,
    element: Locator,
  ): Promise<PictureMark | undefined> {
    const view = page.viewportSize();
    const box = await element
      .scrollIntoViewIfNeeded({ timeout: 2000 })
      .then(() => element.boundingBox({ timeout: 2000 }))
      .catch(() => null);
    if (!box || !view) return undefined;
    const left = Math.max(0, box.x),
      top = Math.max(0, box.y),
      right = Math.min(view.width, box.x + box.width),
      bottom = Math.min(view.height, box.y + box.height);
    if (right <= left || bottom <= top) return undefined;
    return {
      x: left / view.width,
      y: top / view.height,
      w: (right - left) / view.width,
      h: (bottom - top) / view.height,
    };
  }
  // Recording needs a new browser context. Carry cookies, storage and the page
  // size into it and return to the same page, so the identity keeps its sign-in
  // and a phone-size test stays at phone size.
  private async reopen(run: Run, name: string, recordingDirectory?: string) {
    const { page, identity } = await this.page(run, name);
    const url = page.url();
    const video = page.video();
    identity.restore = {
      storageState: await identity.context!.storageState(),
      viewport: page.viewportSize() ?? DEFAULT_VIEWPORT,
    };
    await identity.context!.close();
    identity.context = undefined;
    identity.page = undefined;
    identity.dialogs.clear();
    identity.recordingDirectory = recordingDirectory;
    try {
      await this.page(run, name);
    } finally {
      identity.restore = undefined;
    }
    if (/^https?:/.test(url))
      await this.performBrowserAction(run, {
        identity: name,
        action: "navigate",
        url,
      });
    return { identity, url, video };
  }
  private async recording(
    run: Run,
    name: string,
    action: "start_recording" | "save_recording",
  ): Promise<Evidence> {
    const identity = this.identity(run, name);
    if (action === "start_recording") {
      ensure(
        !identity.recordingDirectory,
        "A recording is already in progress. Use save_recording first.",
      );
      const directory = await mkdtemp(join(tmpdir(), "lux-recording-"));
      try {
        const { url } = await this.reopen(run, name, directory);
        return await this.evidence(
          run,
          "browser",
          { action: "start_recording" },
          { url },
          identity,
        );
      } catch (error) {
        identity.recordingDirectory = undefined;
        await rm(directory, { recursive: true, force: true });
        throw error;
      }
    }
    const directory = identity.recordingDirectory;
    ensure(directory, "Use start_recording before save_recording.");
    try {
      const screenshot = await this.performBrowserAction(run, {
        identity: name,
        action: "screenshot",
      });
      const { url, video } = await this.reopen(run, name);
      ensure(video, "This browser could not record video.");
      const bytes = await readFile(await video.path());
      ensure(
        bytes.length <= MAX_RECORDING_BYTES,
        "The recording is larger than 3 MB. Record a shorter reproduction.",
      );
      return await this.evidence(
        run,
        "browser",
        { action: "save_recording", screenshotEvidenceId: screenshot.id },
        {
          url,
          recording: {
            mediaType: "video/webm",
            data: bytes.toString("base64"),
          },
          screenshotEvidenceId: screenshot.id,
        },
        identity,
      );
    } finally {
      identity.recordingDirectory = undefined;
      await rm(directory, { recursive: true, force: true });
    }
  }
  async closeRun(runId: string) {
    await this.software.closeRun(runId);
    this.network.delete(runId);
    for (const [key, identity] of this.identities)
      if (key.startsWith(runId + ":")) {
        const { context } = identity;
        let closed = !context;
        await settledWithin(10000, [
          context?.close().then(() => {
            closed = true;
          }),
        ]);
        // The session may already be gone or its browser frozen. Ending the
        // browser ends every session in it, so the run can still finish.
        if (!closed) await this.discardBrowser();
        if (identity.recordingDirectory)
          await rm(identity.recordingDirectory, {
            recursive: true,
            force: true,
          });
        await identity.proxy?.close();
        await identity.connections.close();
        await Promise.all(identity.pending);
        this.identities.delete(key);
      }
  }
  async close() {
    const releases = await Promise.allSettled([
      this.software.close(),
      this.browser?.close(),
      ...[...this.identities.values()].flatMap((identity) => [
        ...identity.pending,
        identity.connections.close(),
        ...(identity.proxy ? [identity.proxy.close()] : []),
      ]),
    ]);
    this.identities.clear();
    this.network.clear();
    const failures = releases.filter((result) => result.status === "rejected");
    if (failures.length)
      throw new AggregateError(
        failures.map((result) => result.reason),
        "Executor cleanup failed.",
      );
  }
}
