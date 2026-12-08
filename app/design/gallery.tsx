"use client";

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import { Button, LinkButton } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Select } from "@cloudflare/kumo/components/select";
import { ControlTooltip, FilterTabs, useClientReady } from "../../web/ui.tsx";
import {
  ArrowLeftIcon,
  LinkIcon,
  NextIcon,
  OpenIcon,
  PreviousIcon,
  RestoreIcon,
  SearchIcon,
} from "../../web/icons.tsx";
import { setColorScheme, useColorScheme } from "../../web/color-scheme.ts";
import {
  devices,
  screens,
  readSelection,
  previewUrl,
  thumbnailUrl,
  type Screen,
  type Device,
  type Mode,
  type SampleState,
} from "./screens.ts";
import "@cloudflare/kumo/styles/standalone";
import "../../web/workspace.css";
import "./gallery.css";

const subscribe = (listener: () => void) => {
  window.addEventListener("popstate", listener);
  return () => window.removeEventListener("popstate", listener);
};
const snapshot = () => location.search;
const serverSnapshot = () => "";
// Matches the gallery's narrow layout in gallery.css.
const narrowQuery = "(max-width: 1000px)";
const subscribeNarrow = (listener: () => void) => {
  const query = matchMedia(narrowQuery);
  query.addEventListener("change", listener);
  return () => query.removeEventListener("change", listener);
};
const narrowSnapshot = () => matchMedia(narrowQuery).matches;
const groups = [
  "All screens",
  ...new Set(screens.map((screen) => screen.group)),
];
const stateNames: Record<SampleState, string> = {
  populated: "Populated",
  empty: "Empty",
  loading: "Loading",
  error: "Error",
};
const modifiedClick = (event: React.MouseEvent) =>
  event.metaKey ||
  event.ctrlKey ||
  event.shiftKey ||
  event.altKey ||
  event.button !== 0;
type FrameState =
  | { name: "loading" }
  | { name: "ready" }
  | { name: "failed"; message: string };
// State   | Event               | Condition              | Next    | Effect
// any     | screen/state/reset  | registered selection   | loading | fresh frame
// loading | ready message       | current frame + origin | ready   | stop timeout
// loading | failure/timeout     | current attempt        | failed  | offer retry
// settled | duplicate/late data | same attempt           | same    | ignore
// any     | theme choice        | current frame + origin | same    | restyle in place

function Thumbnail({
  screen,
  device,
  mode,
  revision,
}: {
  screen: Screen;
  device: "desktop" | "phone";
  mode: "light" | "dark";
  revision: string | null | undefined;
}) {
  const [failed, setFailed] = useState(false);
  const source = revision
    ? thumbnailUrl(screen.id, device, mode, revision)
    : "";
  useEffect(() => setFailed(false), [source]);
  return (
    <div className={`design-thumbnail design-thumbnail-${device}`}>
      {!revision || failed ? (
        <span>
          {revision === undefined ? "Loading preview…" : "Preview unavailable"}
        </span>
      ) : (
        <img
          src={source}
          alt=""
          loading="lazy"
          width={devices[device].width}
          height={devices[device].height}
          onError={() => setFailed(true)}
        />
      )}
    </div>
  );
}

function PreviewFrame({
  screen,
  state,
  device,
  mode,
  scale,
  frameRef,
}: {
  screen: Screen;
  state: SampleState;
  device: Device;
  mode: Mode;
  scale: number;
  frameRef: RefObject<HTMLIFrameElement | null>;
}) {
  // A theme change updates this document in place; only Reset or a different
  // sample creates a new frame, so entered text and sample edits survive.
  const [source] = useState(() => previewUrl(screen.id, mode, state));
  const applyMode = () =>
    frameRef.current?.contentWindow?.postMessage(
      { type: "lux-design-theme", mode },
      location.origin,
    );
  useEffect(applyMode, [mode, frameRef]);
  return (
    <iframe
      ref={frameRef}
      title={`${screen.title} preview`}
      src={source}
      width={devices[device].width}
      height={devices[device].height}
      style={{ transform: `scale(${scale})` }}
      onLoad={applyMode}
      sandbox="allow-scripts allow-same-origin allow-forms allow-downloads"
    />
  );
}

export default function DesignGallery() {
  const ready = useClientReady();
  const search = useSyncExternalStore(subscribe, snapshot, serverSnapshot);
  const narrow = useSyncExternalStore(
    subscribeNarrow,
    narrowSnapshot,
    () => false,
  );
  const selected = readSelection(search);
  const { screen, state, group } = selected;
  // Scaling a desktop-width app down on a phone can exhaust the browser's
  // memory when the user zooms, so narrow screens default to the phone size.
  const device: Device =
    narrow && !new URLSearchParams(search).has("device")
      ? "phone"
      : selected.device;
  const mode = useColorScheme();
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const [revision, setRevision] = useState<string | null>();
  const [reset, setReset] = useState(0);
  const [frameState, setFrameState] = useState<FrameState>({ name: "loading" });
  const [message, setMessage] = useState("");
  const frame = useRef<HTMLIFrameElement>(null);
  const [stage, setStage] = useState<HTMLDivElement | null>(null);
  const [scale, setScale] = useState(1);
  const searchInput = useRef<HTMLInputElement>(null);
  const scroll = useRef(0);
  const firstLoad = useRef(true);
  const update = (
    values: Record<string, string | undefined>,
    replace = false,
  ) => {
    const query = new URLSearchParams(location.search);
    for (const [key, value] of Object.entries(values)) {
      if (value) query.set(key, value);
      else query.delete(key);
    }
    const href = `/design${query.size ? `?${query}` : ""}`;
    if (replace) history.replaceState(null, "", href);
    else history.pushState(null, "", href);
    window.dispatchEvent(new PopStateEvent("popstate"));
  };
  useEffect(() => {
    if (!stage) return;
    const measure = () => {
      const height = Math.max(
        240,
        window.innerHeight - stage.getBoundingClientRect().top - 16,
      );
      setScale(
        Math.min(
          1,
          stage.clientWidth / devices[device].width,
          height / devices[device].height,
        ),
      );
    };
    const observer = new ResizeObserver(measure);
    observer.observe(stage);
    window.addEventListener("resize", measure);
    measure();
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [stage, device, message]);
  useEffect(() => {
    let active = true;
    const refresh = () => {
      void fetch("/design-thumbnails/manifest.json", { cache: "no-store" })
        .then((response) => {
          if (!response.ok) throw new Error("Thumbnails unavailable");
          return response.json() as Promise<{ revision: string }>;
        })
        .then((manifest) => {
          if (active) setRevision(manifest.revision);
        })
        .catch(() => {
          if (active) setRevision((previous) => previous ?? null);
        });
    };
    refresh();
    const timer =
      process.env.NODE_ENV === "development"
        ? setInterval(refresh, 5000)
        : undefined;
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, []);
  useEffect(() => {
    if (!screen) return;
    // Escape leaves the screen unless a menu, field, or tooltip owns it.
    const leave = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const target = event.target as Element | null;
      if (
        target?.closest(
          'input, textarea, [contenteditable="true"], [role="listbox"], [role="combobox"][aria-expanded="true"]',
        ) ||
        document.querySelector('[role="listbox"]')
      )
        return;
      update({ screen: undefined, state: undefined });
    };
    document.addEventListener("keydown", leave);
    return () => document.removeEventListener("keydown", leave);
  }, [screen]);
  useLayoutEffect(() => {
    if (!screen) {
      if (!firstLoad.current) {
        window.scrollTo(0, scroll.current);
        searchInput.current?.focus({ preventScroll: true });
      }
      firstLoad.current = false;
      return;
    }
    setFrameState({ name: "loading" });
    setMessage("");
    let settled = false;
    const finish = (next: FrameState) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      setFrameState(next);
    };
    const receive = (event: MessageEvent) => {
      if (
        event.origin !== location.origin ||
        event.source !== frame.current?.contentWindow
      )
        return;
      const data = event.data as {
        type?: string;
        screen?: string;
        error?: string;
        preference?: string;
      } | null;
      if (!data || data.screen !== screen.id) return;
      if (
        data.type === "lux-design-theme-choice" &&
        (data.preference === "light" ||
          data.preference === "dark" ||
          data.preference === "system")
      ) {
        setColorScheme(data.preference);
      }
      if (data.type === "lux-design-ready") {
        finish({ name: "ready" });
        frame.current?.contentWindow?.postMessage(
          { type: "lux-design-theme", mode: modeRef.current },
          location.origin,
        );
      }
      if (data.type === "lux-design-failed") {
        finish({
          name: "failed",
          message:
            typeof data.error === "string"
              ? data.error
              : "Could not open this preview.",
        });
      }
    };
    const timer = setTimeout(
      () =>
        finish({
          name: "failed",
          message: "The preview did not load. Try again.",
        }),
      25_000,
    );
    window.addEventListener("message", receive);
    return () => {
      settled = true;
      clearTimeout(timer);
      window.removeEventListener("message", receive);
    };
  }, [screen, state, device, reset]);
  const visible = screens.filter(
    (item) =>
      (group === "All screens" || item.group === group) &&
      `${item.title} ${item.group}`
        .toLowerCase()
        .includes(selected.search.toLowerCase()),
  );
  const allHref = (() => {
    const query = new URLSearchParams(search);
    query.delete("screen");
    query.delete("state");
    return `/design${query.size ? `?${query}` : ""}`;
  })();
  const groupHref = (value: string) => {
    const query = new URLSearchParams(allHref.split("?")[1]);
    query.set("group", value);
    query.delete("q");
    return `/design?${query}`;
  };
  const goBack = (
    event: React.MouseEvent<HTMLAnchorElement>,
    values: Record<string, string | undefined> = {},
  ) => {
    if (modifiedClick(event)) return;
    event.preventDefault();
    update({ screen: undefined, state: undefined, ...values });
  };
  const open = (event: React.MouseEvent<HTMLAnchorElement>, id: string) => {
    if (modifiedClick(event)) return;
    event.preventDefault();
    scroll.current = window.scrollY;
    update({ screen: id, state: undefined });
    window.scrollTo(0, 0);
  };
  const position = screen ? screens.indexOf(screen) : -1;
  const step = (offset: number) => {
    const next = screens[position + offset];
    if (next) update({ screen: next.id, state: undefined });
  };
  const counts = new Map<string, number>();
  for (const item of screens)
    if (
      `${item.title} ${item.group}`
        .toLowerCase()
        .includes(selected.search.toLowerCase())
    ) {
      counts.set(item.group, (counts.get(item.group) ?? 0) + 1);
      counts.set("All screens", (counts.get("All screens") ?? 0) + 1);
    }
  return (
    <main className="design-gallery">
      <header className="design-header">
        {screen || selected.missing ? (
          <nav className="design-heading" aria-label="Breadcrumb">
            <a
              className="design-back"
              href={allHref}
              onClick={(event) => goBack(event)}
            >
              <ArrowLeftIcon />
              Screens
            </a>
            {screen ? (
              <>
                <span className="design-crumb-separator" aria-hidden="true">
                  /
                </span>
                <a
                  className="design-crumb"
                  href={groupHref(screen.group)}
                  onClick={(event) => goBack(event, { group: screen.group })}
                >
                  {screen.group}
                </a>
              </>
            ) : null}
            <span className="design-crumb-separator" aria-hidden="true">
              /
            </span>
            <h1>{selected.missing ? "Screen not found" : screen?.title}</h1>
          </nav>
        ) : (
          <h1 className="design-heading">Screens</h1>
        )}
        <div className="design-controls">
          <FilterTabs
            label="Preview theme"
            disabled={!ready}
            value={mode}
            options={[
              ["light", "Light"],
              ["dark", "Dark"],
            ]}
            onChange={setColorScheme}
            variant="pills"
            className="design-segmented"
          />
          <FilterTabs
            label="Preview size"
            disabled={!ready}
            value={device}
            options={[
              ["desktop", "Desktop"],
              ["phone", "Phone"],
            ]}
            onChange={(value) => update({ device: value }, true)}
            variant="pills"
            className="design-segmented"
          />
        </div>
      </header>
      {selected.missing ? (
        <p>Choose a screen from the collection.</p>
      ) : screen ? (
        <>
          <div className="design-preview-toolbar">
            <div className="design-state">
              <Select
                aria-label="State"
                value={state}
                onValueChange={(value) =>
                  update({ state: String(value) }, true)
                }
                renderValue={(value) => (
                  <>
                    <span className="design-select-label">State</span>
                    {stateNames[value as SampleState]}
                  </>
                )}
                items={Object.fromEntries(
                  screen.states.map((value) => [value, stateNames[value]]),
                )}
              />
            </div>
            <div className="design-actions">
              <div className="design-stepper">
                <ControlTooltip label="Previous screen">
                  <Button
                    variant="ghost"
                    className="design-step"
                    aria-label="Previous screen"
                    disabled={position <= 0}
                    onClick={() => step(-1)}
                  >
                    <PreviousIcon />
                    <span className="design-action-label">Previous</span>
                  </Button>
                </ControlTooltip>
                <span className="design-position">
                  {position + 1} of {screens.length}
                </span>
                <ControlTooltip label="Next screen">
                  <Button
                    variant="ghost"
                    className="design-step"
                    aria-label="Next screen"
                    disabled={position >= screens.length - 1}
                    onClick={() => step(1)}
                  >
                    <span className="design-action-label">Next</span>
                    <NextIcon />
                  </Button>
                </ControlTooltip>
              </div>
              <span className="design-divider" aria-hidden="true" />
              <ControlTooltip label="Reset preview">
                <Button
                  variant="secondary"
                  className="design-action"
                  aria-label="Reset preview"
                  onClick={() => setReset((value) => value + 1)}
                >
                  <RestoreIcon />
                  <span className="design-action-label">Reset</span>
                </Button>
              </ControlTooltip>
              <ControlTooltip label="Copy link">
                <Button
                  variant="secondary"
                  className="design-action"
                  aria-label="Copy link"
                  onClick={() => {
                    void navigator.clipboard.writeText(location.href).then(
                      () => setMessage("Link copied"),
                      () =>
                        setMessage(
                          "Could not copy the link. Copy the URL from your browser.",
                        ),
                    );
                  }}
                >
                  <LinkIcon />
                  <span className="design-action-label">Copy link</span>
                </Button>
              </ControlTooltip>
              <ControlTooltip label="Open in new tab">
                <LinkButton
                  variant="secondary"
                  className="design-action"
                  aria-label="Open in new tab"
                  href={previewUrl(screen.id, mode, state)}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <OpenIcon />
                  <span className="design-action-label">Open</span>
                </LinkButton>
              </ControlTooltip>
            </div>
          </div>
          <div className="design-feedback" role="status" aria-live="polite">
            {message ||
              (frameState.name === "loading" ? "Loading preview…" : "")}
          </div>
          {frameState.name === "failed" ? (
            <div className="design-error" role="alert">
              <p>{frameState.message}</p>
              <Button onClick={() => setReset((value) => value + 1)}>
                Retry preview
              </Button>
            </div>
          ) : null}
          <div
            ref={setStage}
            className={`design-stage design-stage-${device}`}
            data-preview-state={frameState.name}
            aria-busy={frameState.name === "loading"}
          >
            <div
              className="design-frame"
              style={{
                width: devices[device].width * scale,
                height: devices[device].height * scale,
              }}
            >
              <PreviewFrame
                key={`${screen.id}-${state}-${device}-${reset}`}
                screen={screen}
                state={state}
                device={device}
                mode={mode}
                scale={scale}
                frameRef={frame}
              />
            </div>
          </div>
        </>
      ) : (
        <>
          <div className="design-filters">
            <div className="design-search">
              <SearchIcon />
              <Input
                ref={searchInput}
                aria-label="Search screens"
                placeholder="Search screens"
                value={selected.search}
                onChange={(event) => update({ q: event.target.value }, true)}
              />
            </div>
            <FilterTabs
              label="Section"
              className="design-sections"
              value={group}
              options={groups.map((value) => [
                value,
                <>
                  {value === "All screens" ? "All" : value}
                  <span>{counts.get(value) ?? 0}</span>
                </>,
              ])}
              onChange={(value) =>
                update(
                  { group: value === "All screens" ? undefined : value },
                  true,
                )
              }
            />
            <a className="design-manifest" href="/design/screens.json">
              Screen index
            </a>
          </div>
          {visible.length ? (
            groups
              .slice(1)
              .filter((section) =>
                visible.some((item) => item.group === section),
              )
              .map((section) => (
                <section
                  className="design-section"
                  key={section}
                  aria-label={section}
                >
                  <h2>{section}</h2>
                  <div className="design-grid">
                    {visible
                      .filter((item) => item.group === section)
                      .map((item) => {
                        const query = new URLSearchParams(search);
                        query.set("screen", item.id);
                        return (
                          <a
                            key={item.id}
                            href={`/design?${query}`}
                            className="design-card"
                            data-thumbnail={item.id}
                            onClick={(event) => open(event, item.id)}
                          >
                            <Thumbnail
                              screen={item}
                              mode={mode}
                              device={device}
                              revision={revision}
                            />
                            <h3>{item.title}</h3>
                          </a>
                        );
                      })}
                  </div>
                </section>
              ))
          ) : (
            <div className="design-empty">
              <h2>No screens found</h2>
              <Button
                variant="secondary"
                onClick={() => update({ q: undefined, group: undefined }, true)}
              >
                Clear filters
              </Button>
            </div>
          )}
        </>
      )}
    </main>
  );
}
