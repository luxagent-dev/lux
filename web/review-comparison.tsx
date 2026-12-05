import * as React from "react";
import { ReviewMarkdown } from "./review-markdown.tsx";
import { createPortal } from "react-dom";
import {
  PauseIcon,
  ResetViewIcon,
  ChangeOutlinesIcon,
  PlusIcon,
  SearchIcon,
  MinusIcon,
  LinkIcon,
  FullscreenIcon,
  ExitFullscreenIcon,
  SettingsIcon,
  PlayIcon,
  InfoIcon,
  CloseIcon,
  FocusChangeIcon,
  UnlinkIcon,
  WipeIcon,
} from "./icons.tsx";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { Checkbox } from "@cloudflare/kumo/components/checkbox";
import { Popover } from "@cloudflare/kumo/components/popover";
import { DropdownMenu } from "@cloudflare/kumo/components/dropdown";
import { Tabs } from "@cloudflare/kumo/components/tabs";
import {
  ControlTooltip,
  DialogFrame,
  useInertBackground,
  containTabFocus,
  NativeSelect,
} from "./ui.tsx";

import type { Review } from "../src/reviews.ts";
import { timeLabel } from "./review-model.ts";
export const defaultComparisonPreferences = {
  view: "both" as "before" | "after" | "both" | "wipe",
  synced: true,
  rate: 1,
  muted: false,
  loop: false,
  outlined: true,
};
type ComparisonPreferences = typeof defaultComparisonPreferences;
type Props = {
  review: Review;
  preferences: ComparisonPreferences;
  onPreferencesChange: React.Dispatch<
    React.SetStateAction<ComparisonPreferences>
  >;
  descriptionOpen: boolean;
  onDescriptionOpenChange: (open: boolean) => void;
  onNotice: (message: string) => void;
  leadingActions: React.ReactNode;
  trailingActions: React.ReactNode;
  controlsContainer?: HTMLElement | null;
  fullscreen: boolean;
  onToggleFullscreen: () => void;
};

function DescriptionImage({
  src,
  label,
  container,
}: {
  src: string;
  label: string;
  container?: HTMLElement | null;
}) {
  const [open, setOpen] = React.useState(false);
  const [failed, setFailed] = React.useState(false);
  const id = React.useId();
  if (failed)
    return (
      <a href={src} target="_blank" rel="noreferrer">
        Open {label.toLowerCase()}
      </a>
    );
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <ControlTooltip label={`Expand image: ${label.toLowerCase()}`}>
        <Button
          variant="secondary"
          className="description-image"
          aria-label={`Expand image: ${label.toLowerCase()}`}
          onClick={() => setOpen(true)}
        >
          <img src={src} alt={label} onError={() => setFailed(true)} />
        </Button>
      </ControlTooltip>
      <DialogFrame
        id={`review-image-${id}`}
        title={label}
        wide
        container={container}
        onClose={() => setOpen(false)}
      >
        <img className="expanded-evidence-image" src={src} alt={label} />
      </DialogFrame>
    </Dialog.Root>
  );
}

export function ComparisonViewer({
  review,
  preferences,
  onPreferencesChange,
  descriptionOpen,
  onDescriptionOpenChange: setDescriptionOpen,
  onNotice,
  leadingActions,
  trailingActions,
  controlsContainer,
  fullscreen,
  onToggleFullscreen,
}: Props) {
  const before = React.useRef<HTMLVideoElement>(null);
  const after = React.useRef<HTMLVideoElement>(null);
  const player = React.useRef<HTMLElement>(null);
  const [settingsOpen, setSettingsOpen] = React.useState(false);
  const [viewMenu, setViewMenu] = React.useState<HTMLDivElement | null>(null);
  const [momentMenu, setMomentMenu] = React.useState<HTMLDivElement | null>(
    null,
  );
  useInertBackground(viewMenu);
  useInertBackground(
    momentMenu?.querySelector<HTMLElement>('[role="menu"]') ?? null,
  );
  const { view: chosenView, synced, rate, muted, loop, outlined } = preferences;
  const [playing, setPlaying] = React.useState(false);
  const playbackAttempt = React.useRef(0);
  React.useEffect(
    () => () => {
      playbackAttempt.current += 1;
    },
    [],
  );
  const [time, setTime] = React.useState(0);
  const [durations, setDurations] = React.useState([0, 0]);
  const [errors, setErrors] = React.useState([false, false]);
  const [imageSizes, setImageSizes] = React.useState([0, 0]);
  const descriptionId = React.useId();
  const descriptionPanel = React.useRef<HTMLElement>(null);
  const wasDescriptionOpen = React.useRef(descriptionOpen);
  const descriptionTrigger = React.useRef<HTMLButtonElement>(null);
  const image = review.evidence?.kind === "image";
  // Wipe overlays two screenshots in one frame; recordings keep Both.
  const view = chosenView === "wipe" && !image ? "both" : chosenView;
  const recordings = React.useRef<HTMLDivElement>(null);
  const wipePosition = React.useRef(50);
  const previousLayout = React.useRef<{
    view: string;
    rects: (DOMRect | null)[];
  } | null>(null);
  const [videoSizes, setVideoSizes] = React.useState([1.6, 1.6]);
  const [focused, setFocused] = React.useState(Boolean(review.evidence?.focus));
  const [zoom, setZoom] = React.useState(1);
  const [pan, setPan] = React.useState({ x: 0, y: 0 });
  const dragged = React.useRef(false);
  const drag = React.useRef<{ x: number; y: number; pan: typeof pan } | null>(
    null,
  );
  const portrait = !image && videoSizes.some((ratio) => ratio < 1);
  function resetView() {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }
  function zoomBy(step: number) {
    setZoom((value) => Math.max(1, Math.min(3, value + step)));
  }
  function videoWindow(index: number, phase: "before" | "after") {
    const box = (focused && review.evidence?.focus?.[phase]) || {
      x: 0,
      y: 0,
      width: 100,
      height: 100,
    };
    const width = box.width / zoom,
      height = box.height / zoom;
    const x = Math.max(
      0,
      Math.min(100 - width, box.x + box.width * (0.5 + pan.x) - width / 2),
    );
    const y = Math.max(
      0,
      Math.min(100 - height, box.y + box.height * (0.5 + pan.y) - height / 2),
    );
    return {
      ratio: ((videoSizes[index] || 1.6) * box.width) / box.height,
      style: {
        width: `${10000 / width}%`,
        height: `${10000 / height}%`,
        left: `${(-x * 100) / width}%`,
        top: `${(-y * 100) / height}%`,
      },
    };
  }

  const wipe = view === "wipe";
  const both = view === "both" || wipe;
  const linked = both && synced;
  const indices = both ? [0, 1] : [view === "before" ? 0 : 1];
  const duration = Math.min(...indices.map((index) => durations[index] || 0));
  const moments =
    review.evidence?.moments?.filter((moment) => moment.time <= duration) || [];
  const ready = indices.every(
    (index) =>
      !errors[index] &&
      (image ? (imageSizes[index] || 0) > 0 : (durations[index] || 0) > 0),
  );
  const playLabel = `${playing ? "Pause" : "Play"} ${both ? "both videos" : "video"}`;
  const positionLabel = `${both ? "Both videos" : view === "before" ? "Before video" : "After video"} playback position`;

  React.useEffect(() => {
    if (descriptionOpen && !wasDescriptionOpen.current)
      descriptionPanel.current?.focus();
    wasDescriptionOpen.current = descriptionOpen;
  }, [descriptionOpen]);

  function closeDescription() {
    setDescriptionOpen(false);
    descriptionTrigger.current?.focus();
  }
  function allMedia() {
    return [before.current, after.current].filter(
      (item): item is HTMLVideoElement => Boolean(item),
    );
  }
  function media(selected = indices) {
    return [before.current, after.current].filter(
      (item, index): item is HTMLVideoElement =>
        Boolean(item) && selected.includes(index),
    );
  }
  function current() {
    return view === "after" ? after.current : before.current;
  }
  function pause(items = allMedia()) {
    playbackAttempt.current += 1;
    items.forEach((item) => item.pause());
    setPlaying(false);
  }
  function layoutParts() {
    return [
      ...(recordings.current?.querySelectorAll<HTMLElement>(
        ":scope > .recording-panel > .recording-surface, :scope > .recording-panel > figcaption",
      ) ?? []),
    ];
  }
  function layoutRects() {
    return layoutParts().map((part) =>
      part.getClientRects().length ? part.getBoundingClientRect() : null,
    );
  }
  // Move each frame from where it was to where the new view puts it, so
  // switching views reads as one motion instead of a jump.
  React.useLayoutEffect(() => {
    const previous = previousLayout.current;
    previousLayout.current = null;
    if (!previous || previous.view === view) return;
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const easing = "cubic-bezier(0.32, 0.72, 0, 1)";
    const duration = 480;
    const fadeIn = (part: Element, delay: number) =>
      part.animate([{ opacity: 0 }, { opacity: 1 }], {
        duration: still ? 160 : 240,
        delay: still ? 0 : delay,
        easing: "ease",
        fill: "backwards",
      });
    layoutParts().forEach((part, index) => {
      part.getAnimations().forEach((animation) => animation.cancel());
      if (!part.getClientRects().length) return;
      const from = previous.rects[index];
      const to = part.getBoundingClientRect();
      const moved =
        !from ||
        Math.abs(from.left - to.left) > 0.5 ||
        Math.abs(from.top - to.top) > 0.5 ||
        Math.abs(from.width - to.width) > 0.5 ||
        Math.abs(from.height - to.height) > 0.5;
      if (!moved) return;
      // Captions fade in at their new place rather than cross the screenshots.
      if (!from || part.tagName === "FIGCAPTION" || still) {
        fadeIn(part, part.tagName === "FIGCAPTION" ? 220 : 120);
        return;
      }
      part.animate(
        [
          {
            transformOrigin: "0 0",
            transform: `translate(${from.left - to.left}px, ${from.top - to.top}px) scale(${from.width / to.width}, ${from.height / to.height})`,
          },
          { transformOrigin: "0 0", transform: "none" },
        ],
        { duration, easing },
      );
    });
    const entering = view === "wipe";
    if (still || entering === (previous.view === "wipe")) return;
    const afterImage = recordings.current?.querySelector(
      ":scope > .recording-panel:nth-child(2) .image-evidence",
    );
    const cut = `inset(0 0 0 ${wipePosition.current}%)`;
    afterImage?.animate(
      [
        { clipPath: entering ? "inset(0 0 0 0%)" : cut },
        { clipPath: entering ? cut : "inset(0 0 0 0%)" },
      ],
      { duration, easing },
    );
    // The divider appears once the screenshots have landed.
    recordings.current?.querySelector(".wipe-divider")?.animate(
      [
        { opacity: 0, transform: "scaleY(0.3)" },
        { opacity: 1, transform: "none" },
      ],
      { duration: 360, delay: 260, easing, fill: "backwards" },
    );
    recordings.current?.querySelector(".wipe-handle")?.animate(
      [
        { opacity: 0, transform: "scale(0.5)" },
        { opacity: 1, transform: "none" },
      ],
      { duration: 360, delay: 260, easing, fill: "backwards" },
    );
  }, [view]);
  // Dragging takes over at once: finish any view animation still running.
  function settleLayout() {
    recordings.current
      ?.getAnimations({ subtree: true })
      .forEach((animation) => animation.finish());
  }
  function moveWipe(position: number) {
    settleLayout();
    const value = Math.round(Math.max(0, Math.min(100, position)) * 10) / 10;
    wipePosition.current = value;
    recordings.current?.style.setProperty("--wipe", String(value));
    recordings.current
      ?.querySelector(".wipe-control")
      ?.setAttribute("aria-valuenow", String(Math.round(value)));
  }
  function selectView(next: string) {
    if (!next || next === view) return;
    const position = current()?.readyState ? current()!.currentTime : time;
    const resume = media().some((item) => !item.paused);
    pause();
    allMedia().forEach((item) => {
      if (Number.isFinite(item.duration))
        item.currentTime = Math.min(position, item.duration);
    });
    const nextIndices =
      next === "both" || next === "wipe" ? [0, 1] : [next === "before" ? 0 : 1];
    previousLayout.current = { view, rects: layoutRects() };
    setTime(
      Math.min(
        position,
        ...nextIndices.map((index) => durations[index] || 0 || Infinity),
      ),
    );
    onPreferencesChange((value) => ({ ...value, view: next as typeof view }));
    if (resume) void startPlayback(media(nextIndices));
  }
  function seek(value: number) {
    media().forEach((item) => {
      if (Number.isFinite(item.duration))
        item.currentTime = Math.max(0, Math.min(value, item.duration));
    });
    setTime(current()?.currentTime || 0);
  }
  async function play() {
    if (!ready) return;
    if (
      media().some((item) => item.ended) ||
      (current()?.currentTime || 0) >= duration
    )
      seek(0);
    if (linked && before.current && after.current)
      after.current.currentTime = Math.min(
        before.current.currentTime,
        duration,
      );
    await startPlayback(media());
  }
  async function startPlayback(
    items: HTMLVideoElement[],
    notice = "The recordings could not play. Try again.",
  ) {
    const attempt = ++playbackAttempt.current;
    try {
      await Promise.all(items.map((item) => item.play()));
    } catch {
      if (attempt !== playbackAttempt.current) return;
      pause();
      onNotice(notice);
    }
  }
  function togglePlay() {
    if (media().some((item) => !item.paused)) pause();
    else void play();
  }
  function toggleSync() {
    if (!synced && before.current && after.current && ready) {
      seek(Math.min(before.current.currentTime, duration));
      if (before.current.paused) pause([after.current]);
      else
        void startPlayback(
          [after.current],
          "Press Play to resume both videos.",
        );
    }
    onPreferencesChange((value) => ({ ...value, synced: !value.synced }));
  }
  const controls = (
    <div className="comparison-heading">
      <ControlTooltip label="Description">
        <Button
          ref={descriptionTrigger}
          variant="ghost"
          shape="square"
          aria-label="Description"
          aria-expanded={descriptionOpen}
          aria-controls={descriptionId}
          data-ui-tooltip="description-tooltip"
          onClick={() => {
            if (descriptionOpen) closeDescription();
            else {
              pause();
              setDescriptionOpen(true);
            }
          }}
        >
          <InfoIcon />
        </Button>
      </ControlTooltip>
      <Tabs
        value={view}
        onValueChange={selectView}
        className="comparison-view"
        tabs={[
          { value: "before", label: "Before" },
          { value: "after", label: "After" },
          { value: "both", label: "Both" },
          ...(image ? [{ value: "wipe", label: "Wipe" }] : []),
        ]}
      />
      {!image && (
        <Popover modal>
          <ControlTooltip label="Recording view">
            <Popover.Trigger
              render={
                <Button
                  variant="ghost"
                  shape="square"
                  aria-label="Recording view"
                >
                  <SearchIcon />
                </Button>
              }
            />
          </ControlTooltip>
          <Popover.Content
            container={fullscreen ? player.current : undefined}
            side="bottom"
            align="end"
            className="recording-zoom-popover"
          >
            <div ref={setViewMenu} onKeyDown={containTabFocus}>
              <Popover.Title>Recording view</Popover.Title>
              <div
                className="recording-view-controls"
                role="group"
                aria-label="Zoom controls"
              >
                {review.evidence?.focus && (
                  <ControlTooltip
                    label={focused ? "Show full recording" : "Show change area"}
                  >
                    <Button
                      variant="ghost"
                      shape="square"
                      aria-label={
                        focused ? "Show full recording" : "Show change area"
                      }
                      aria-pressed={focused}
                      onClick={() => {
                        setFocused((value) => !value);
                        resetView();
                      }}
                    >
                      <FocusChangeIcon />
                    </Button>
                  </ControlTooltip>
                )}
                <ControlTooltip label="Zoom out">
                  <Button
                    variant="ghost"
                    shape="square"
                    aria-label="Zoom out"
                    disabled={zoom <= 1 || !ready}
                    onClick={() => zoomBy(-0.5)}
                  >
                    <MinusIcon />
                  </Button>
                </ControlTooltip>
                <output aria-label="Recording zoom">
                  {Math.round(zoom * 100)}%
                </output>
                <ControlTooltip label="Zoom in">
                  <Button
                    variant="ghost"
                    shape="square"
                    aria-label="Zoom in"
                    disabled={zoom >= 3 || !ready}
                    onClick={() => zoomBy(0.5)}
                  >
                    <PlusIcon />
                  </Button>
                </ControlTooltip>
                <ControlTooltip label="Reset view">
                  <Button
                    variant="ghost"
                    shape="square"
                    aria-label="Reset view"
                    disabled={zoom === 1 && pan.x === 0 && pan.y === 0}
                    onClick={resetView}
                  >
                    <ResetViewIcon />
                  </Button>
                </ControlTooltip>
              </div>
            </div>
          </Popover.Content>
        </Popover>
      )}
    </div>
  );
  return (
    <section
      className="comparison-player"
      data-media={image ? "image" : "video"}
      data-portrait={portrait}
      data-focused={focused}
      data-zoom={zoom}
      data-recording-ready={ready || undefined}
      ref={player}
      onKeyDown={(event) => {
        if (
          event.key === "Escape" &&
          descriptionOpen &&
          !event.defaultPrevented
        ) {
          event.preventDefault();
          closeDescription();
        }
      }}
      aria-label={image ? "Image comparison" : "Recording comparison"}
    >
      {controlsContainer ? createPortal(controls, controlsContainer) : controls}
      <div className="comparison-body">
        {descriptionOpen && (
          <aside
            className="description-panel"
            id={descriptionId}
            aria-label="Description"
            ref={descriptionPanel}
            tabIndex={-1}
          >
            <div className="sheet-heading">
              <h2>Description</h2>
              <ControlTooltip label="Close description">
                <Button
                  variant="ghost"
                  shape="square"
                  aria-label="Close description"
                  data-ui-tooltip="close-description-tooltip"
                  onClick={closeDescription}
                >
                  <CloseIcon />
                </Button>
              </ControlTooltip>
            </div>
            <div className="description-content">
              {review.evidence?.examples?.length ? (
                review.evidence.examples.map((example, index, examples) => (
                  <section key={`${index}-${example.src}`}>
                    {examples.length > 1 && <h3>Example {index + 1}</h3>}
                    <ReviewMarkdown>{example.description}</ReviewMarkdown>
                    {example.kind === "image" && (
                      <DescriptionImage
                        src={example.src}
                        label={
                          examples.length > 1
                            ? `Example ${index + 1} image`
                            : "Example image"
                        }
                        container={fullscreen ? player.current : undefined}
                      />
                    )}
                  </section>
                ))
              ) : (
                <>
                  <ReviewMarkdown>
                    {review.evidence?.summary || ""}
                  </ReviewMarkdown>
                  {Boolean(review.evidence?.steps.length) && (
                    <ol>
                      {review.evidence!.steps.map((step, index) => (
                        <li key={index}>
                          <ReviewMarkdown>{step}</ReviewMarkdown>
                        </li>
                      ))}
                    </ol>
                  )}
                </>
              )}
            </div>
          </aside>
        )}
        <div
          className="recordings"
          data-view={view}
          ref={recordings}
          style={{ "--wipe": wipePosition.current } as React.CSSProperties}
        >
          {(["before", "after"] as const).map((phase, index) => (
            <figure
              className="recording-panel"
              key={phase}
              hidden={!indices.includes(index)}
            >
              <figcaption hidden={!both}>
                {phase === "before" ? "Before fix" : "After fix"}
              </figcaption>
              <div
                className={`recording-surface${image ? " image-surface" : ""}`}
                style={
                  image
                    ? ({
                        "--image-ratio":
                          imageSizes[wipe ? 0 : index] || 0 || 1.6,
                      } as React.CSSProperties)
                    : undefined
                }
              >
                {review.evidence?.kind === "image" ? (
                  <div className="image-evidence" hidden={errors[index]}>
                    <img
                      src={review.evidence[phase]}
                      alt={`${phase === "before" ? "Before fix" : "After fix"}: ${review.title}`}
                      onLoad={(event) => {
                        const item = event.currentTarget;
                        setImageSizes((values) =>
                          values.map((old, i) =>
                            i === index
                              ? item.naturalWidth / item.naturalHeight
                              : old,
                          ),
                        );
                      }}
                      onError={() =>
                        setErrors((values) =>
                          values.map((old, i) => (i === index ? true : old)),
                        )
                      }
                    />
                    {outlined &&
                      (imageSizes[index] || 0) > 0 &&
                      !errors[index] && (
                        <span
                          className="change-outline"
                          aria-hidden="true"
                          style={{
                            left: `${review.evidence.focus![phase].x}%`,
                            top: `${review.evidence.focus![phase].y}%`,
                            width: `${review.evidence.focus![phase].width}%`,
                            height: `${review.evidence.focus![phase].height}%`,
                          }}
                        />
                      )}
                  </div>
                ) : (
                  <div className="video-viewport">
                    <div
                      className="video-window"
                      role="group"
                      aria-label={`${phase === "before" ? "Before" : "After"} recording viewport`}
                      tabIndex={0}
                      data-pannable={focused || zoom > 1}
                      style={
                        {
                          "--video-ratio": videoWindow(index, phase).ratio,
                        } as React.CSSProperties
                      }
                      onKeyDown={(event) => {
                        if (event.target !== event.currentTarget) return;
                        if (event.key === " " || event.key === "Enter") {
                          event.preventDefault();
                          if (!event.repeat) togglePlay();
                          return;
                        }
                        const delta = {
                          ArrowLeft: [-0.05, 0],
                          ArrowRight: [0.05, 0],
                          ArrowUp: [0, -0.05],
                          ArrowDown: [0, 0.05],
                        }[event.key];
                        if (event.key === "Home") {
                          event.preventDefault();
                          resetView();
                        }
                        if (delta && (focused || zoom > 1)) {
                          event.preventDefault();
                          setPan((value) => ({
                            x: Math.max(-1, Math.min(1, value.x + delta[0]!)),
                            y: Math.max(-1, Math.min(1, value.y + delta[1]!)),
                          }));
                        }
                      }}
                      onPointerDown={(event) => {
                        dragged.current = false;
                        if (
                          (!focused && zoom === 1) ||
                          event.button !== 0 ||
                          (both && !synced)
                        )
                          return;
                        drag.current = {
                          x: event.clientX,
                          y: event.clientY,
                          pan,
                        };
                        event.currentTarget.setPointerCapture(event.pointerId);
                      }}
                      onPointerMove={(event) => {
                        if (!drag.current) return;
                        const bounds =
                          event.currentTarget.getBoundingClientRect();
                        const start = drag.current;
                        if (
                          Math.hypot(
                            event.clientX - start.x,
                            event.clientY - start.y,
                          ) > 5
                        )
                          dragged.current = true;
                        if (!dragged.current) return;
                        setPan({
                          x: Math.max(
                            -1,
                            Math.min(
                              1,
                              start.pan.x -
                                (event.clientX - start.x) / bounds.width / zoom,
                            ),
                          ),
                          y: Math.max(
                            -1,
                            Math.min(
                              1,
                              start.pan.y -
                                (event.clientY - start.y) /
                                  bounds.height /
                                  zoom,
                            ),
                          ),
                        });
                      }}
                      onPointerUp={() => {
                        drag.current = null;
                      }}
                      onPointerCancel={() => {
                        dragged.current = true;
                        drag.current = null;
                      }}
                      onLostPointerCapture={() => {
                        drag.current = null;
                      }}
                      onClick={() => {
                        if (!dragged.current && !(both && !synced))
                          togglePlay();
                      }}
                    >
                      <video
                        style={videoWindow(index, phase).style}
                        ref={phase === "before" ? before : after}
                        src={review.evidence![phase]}
                        aria-label={`${phase === "before" ? "Before fix" : "After fix"} recording`}
                        playsInline
                        preload="auto"
                        controls={both && !synced}
                        loop={!linked && loop}
                        muted={(phase === "after" && linked) || muted}
                        onLoadedMetadata={(event) => {
                          const item = event.currentTarget;
                          item.playbackRate = rate;
                          const value = Number.isFinite(item.duration)
                            ? item.duration
                            : 0;
                          if (value > 0)
                            item.currentTime = Math.min(time, value);
                          setVideoSizes((values) =>
                            values.map((old, i) =>
                              i === index
                                ? item.videoWidth / item.videoHeight || 1.6
                                : old,
                            ),
                          );
                          setDurations((values) =>
                            values.map((old, i) => (i === index ? value : old)),
                          );
                        }}
                        onTimeUpdate={(event) => {
                          if (index !== (view === "after" ? 1 : 0)) return;
                          const item = event.currentTarget;
                          setTime(item.currentTime);
                          if (
                            linked &&
                            after.current &&
                            !item.paused &&
                            !after.current.seeking &&
                            Math.abs(
                              after.current.currentTime - item.currentTime,
                            ) > 0.25
                          )
                            after.current.currentTime = Math.min(
                              item.currentTime,
                              after.current.duration || 0,
                            );
                        }}
                        onPlay={() => setPlaying(true)}
                        onPause={() =>
                          setPlaying(media().some((item) => !item.paused))
                        }
                        onEnded={() => {
                          if (linked) {
                            pause();
                            if (loop) {
                              seek(0);
                              void play();
                            }
                          } else
                            setPlaying(media().some((item) => !item.paused));
                        }}
                        onError={() => {
                          if (indices.includes(index)) pause();
                          setErrors((values) =>
                            values.map((old, i) => (i === index ? true : old)),
                          );
                        }}
                      />
                    </div>
                  </div>
                )}
                {wipe && phase === "after" && (
                  <div
                    className="wipe-control"
                    role="slider"
                    tabIndex={0}
                    aria-label="Wipe position"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={Math.round(wipePosition.current)}
                    aria-valuetext={`${Math.round(wipePosition.current)}% before fix`}
                    onPointerDown={(event) => {
                      if (event.button !== 0) return;
                      const control = event.currentTarget;
                      control.setPointerCapture(event.pointerId);
                      control.dataset.dragging = "";
                      const bounds = control.getBoundingClientRect();
                      moveWipe(
                        ((event.clientX - bounds.left) / bounds.width) * 100,
                      );
                    }}
                    onPointerMove={(event) => {
                      const control = event.currentTarget;
                      if (!("dragging" in control.dataset)) return;
                      const bounds = control.getBoundingClientRect();
                      moveWipe(
                        ((event.clientX - bounds.left) / bounds.width) * 100,
                      );
                    }}
                    onLostPointerCapture={(event) => {
                      delete event.currentTarget.dataset.dragging;
                      event.currentTarget.setAttribute(
                        "aria-valuetext",
                        `${Math.round(wipePosition.current)}% before fix`,
                      );
                    }}
                    onKeyDown={(event) => {
                      const step = {
                        ArrowLeft: -5,
                        ArrowDown: -5,
                        ArrowRight: 5,
                        ArrowUp: 5,
                        PageDown: -20,
                        PageUp: 20,
                        Home: -100,
                        End: 100,
                      }[event.key];
                      if (step === undefined) return;
                      event.preventDefault();
                      moveWipe(wipePosition.current + step);
                      event.currentTarget.setAttribute(
                        "aria-valuetext",
                        `${Math.round(wipePosition.current)}% before fix`,
                      );
                    }}
                  >
                    <span className="wipe-divider" aria-hidden="true" />
                    <span className="wipe-handle" aria-hidden="true">
                      <WipeIcon />
                    </span>
                  </div>
                )}
                {errors[index] && (
                  <p className="recording-error" role="alert">
                    This {image ? "image" : "recording"} could not load.{" "}
                    <a
                      href={review.url}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      Open pull request
                    </a>
                  </p>
                )}
              </div>
            </figure>
          ))}
        </div>
      </div>
      <footer className="review-actions" aria-label="Review actions">
        {leadingActions}
        <div
          className={`comparison-toolbar${image ? " image-toolbar" : ""}`}
          role="group"
          aria-label={image ? "Image controls" : "Playback controls"}
        >
          {image ? (
            <ControlTooltip
              label={outlined ? "Hide change outlines" : "Show change outlines"}
            >
              <Button
                variant="ghost"
                shape="square"
                aria-label="Show change outlines"
                data-ui-tooltip="outline-tooltip"
                aria-pressed={outlined}
                disabled={!ready}
                onClick={() =>
                  onPreferencesChange((value) => ({
                    ...value,
                    outlined: !value.outlined,
                  }))
                }
              >
                <ChangeOutlinesIcon />
              </Button>
            </ControlTooltip>
          ) : (
            <>
              <ControlTooltip label={playLabel}>
                <Button
                  variant="ghost"
                  shape="square"
                  aria-label={playLabel}
                  data-ui-tooltip="play-tooltip"
                  disabled={!ready}
                  onClick={togglePlay}
                >
                  {playing ? (
                    <PauseIcon size={18} aria-hidden="true" />
                  ) : (
                    <PlayIcon />
                  )}
                </Button>
              </ControlTooltip>
              <span className="playback-time">
                {`${timeLabel(time)} / ${timeLabel(duration)}`}
              </span>
              {/* design-system: native input: Kumo has no range slider. */}
              <input
                type="range"
                className="comparison-seek"
                list={descriptionId + "-moments"}
                aria-label={positionLabel}
                aria-valuetext={`${timeLabel(time)} of ${timeLabel(duration)}`}
                min={0}
                max={duration || 1}
                step={0.01}
                value={Math.min(time, duration || 1)}
                disabled={!ready}
                onChange={(event) => seek(Number(event.target.value))}
              />
              {moments.length > 0 && (
                <>
                  <datalist id={descriptionId + "-moments"}>
                    {moments.map((moment, i) => (
                      <option
                        key={i}
                        value={moment.time}
                        label={moment.label}
                      />
                    ))}
                  </datalist>
                  <DropdownMenu>
                    <ControlTooltip label="Jump to change">
                      <DropdownMenu.Trigger
                        render={
                          <Button
                            variant="ghost"
                            shape="square"
                            aria-label="Jump to change"
                          >
                            <FocusChangeIcon />
                          </Button>
                        }
                      />
                    </ControlTooltip>
                    <DropdownMenu.Content
                      ref={setMomentMenu}
                      side="top"
                      align="end"
                      container={fullscreen ? player.current : undefined}
                    >
                      {moments.map((moment, i) => (
                        <DropdownMenu.Item
                          key={i}
                          onClick={() => {
                            pause();
                            seek(moment.time);
                          }}
                        >
                          {`${timeLabel(moment.time)} · ${moment.label}`}
                        </DropdownMenu.Item>
                      ))}
                    </DropdownMenu.Content>
                  </DropdownMenu>
                </>
              )}
              {both && (
                <ControlTooltip
                  label={synced ? "Unlink timelines" : "Sync timelines"}
                >
                  <Button
                    variant="ghost"
                    shape="square"
                    aria-label="Sync timelines"
                    data-ui-tooltip="sync-tooltip"
                    aria-pressed={synced}
                    disabled={!ready}
                    onClick={toggleSync}
                  >
                    {synced ? <LinkIcon /> : <UnlinkIcon />}
                  </Button>
                </ControlTooltip>
              )}
              <ControlTooltip label="Playback settings">
                <Button
                  variant="ghost"
                  shape="square"
                  aria-label="Playback settings"
                  disabled={!ready}
                  onClick={() => setSettingsOpen(true)}
                >
                  <SettingsIcon />
                </Button>
              </ControlTooltip>
              <Dialog.Root open={settingsOpen} onOpenChange={setSettingsOpen}>
                <DialogFrame
                  id="review-playback-dialog"
                  container={fullscreen ? player.current : undefined}
                  title="Playback settings"
                  onClose={() => setSettingsOpen(false)}
                >
                  <div className="review-details">
                    <label className="review-speed">
                      Playback speed
                      <NativeSelect
                        aria-label="Playback speed"
                        value={rate}
                        onChange={(e) => {
                          const value = Number(e.target.value);
                          onPreferencesChange((current) => ({
                            ...current,
                            rate: value,
                          }));
                          allMedia().forEach((item) => {
                            item.playbackRate = value;
                          });
                        }}
                      >
                        {[0.5, 1, 1.5, 2].map((value) => (
                          <option key={value} value={value}>
                            {value.toFixed(1)}x
                          </option>
                        ))}
                      </NativeSelect>
                    </label>
                    <Checkbox
                      label="Mute"
                      checked={muted}
                      onCheckedChange={(value) =>
                        onPreferencesChange((current) => ({
                          ...current,
                          muted: value === true,
                        }))
                      }
                    />
                    <Checkbox
                      label="Loop playback"
                      checked={loop}
                      onCheckedChange={(value) =>
                        onPreferencesChange((current) => ({
                          ...current,
                          loop: value === true,
                        }))
                      }
                    />
                    <div className="actions">
                      <Button
                        variant="secondary"
                        onClick={() => seek((current()?.currentTime || 0) - 10)}
                      >
                        Back 10 seconds
                      </Button>
                      <Button
                        variant="secondary"
                        onClick={() => seek((current()?.currentTime || 0) + 10)}
                      >
                        Forward 10 seconds
                      </Button>
                    </div>
                  </div>
                </DialogFrame>
              </Dialog.Root>
            </>
          )}
          <ControlTooltip label={fullscreen ? "Exit fullscreen" : "Fullscreen"}>
            <Button
              variant="ghost"
              shape="square"
              aria-label={fullscreen ? "Exit fullscreen" : "Fullscreen"}
              data-ui-tooltip="fullscreen-tooltip"
              disabled={!ready}
              onClick={onToggleFullscreen}
            >
              {fullscreen ? <ExitFullscreenIcon /> : <FullscreenIcon />}
            </Button>
          </ControlTooltip>
        </div>
        {trailingActions}
      </footer>
    </section>
  );
}
