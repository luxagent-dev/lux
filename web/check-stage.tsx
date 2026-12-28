import { workspaceApi } from "./workspace-api.ts";
import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from "react";
import { Button, LinkButton } from "@cloudflare/kumo/components/button";
import type { PictureMark } from "../src/domain.ts";
import { pictureFrame, type Picture } from "../src/picture-frame.ts";
import { ControlTooltip } from "./ui.tsx";
import {
  CursorIcon,
  OpenIcon,
  PauseIcon,
  PlayIcon,
  WipeIcon,
} from "./icons.tsx";

const url = (picture: Picture) =>
  workspaceApi(`/api/evidence/${picture.evidenceId}/screenshot`);
const STEP_MS = 1500;
// Frames stay close to a desktop window, so a phone screenshot sits inside
// one instead of making the page very tall.
const NARROWEST = 1.5;
const WIDEST = 1.78;
const DEFAULT_RATIO = 1.6;

const percent = (value: number) => `${value * 100}%`;

// Where the screenshot sits in the frame. x and y are fractions of the frame;
// scale is the screenshot's width against the frame's.
type Camera = { x: number; y: number; scale: number };
function camera(ratio: number, frame: number, close?: PictureMark): Camera {
  if (close) {
    const part = pictureFrame(close, ratio, frame);
    return { x: -part.x / part.w, y: -part.y / part.h, scale: 1 / part.w };
  }
  const scale = Math.min(1, ratio / frame);
  return { x: (1 - scale) / 2, y: (1 - (scale * frame) / ratio) / 2, scale };
}
const place = (
  { x, y, scale }: Camera,
  ratio: number,
  frame: number,
  mark: PictureMark,
) => ({
  left: percent(x + mark.x * scale),
  top: percent(y + (mark.y * scale * frame) / ratio),
  width: percent(mark.w * scale),
  height: percent((mark.h * scale * frame) / ratio),
});

// One screenshot under the camera. It zooms to the mark when close is set.
function Shot({
  picture,
  alt,
  frame,
  close,
  outline,
  onRatio,
}: {
  picture: Picture;
  alt: string;
  frame: number;
  close: boolean;
  outline?: "bug" | "fixed";
  onRatio?: (ratio: number) => void;
}) {
  const [shown, setShown] = useState<{ id: string; ratio: number }>();
  const [missing, setMissing] = useState<string>();
  const ratio = shown?.ratio ?? frame;
  const view = camera(ratio, frame, close ? picture.mark : undefined);
  const ready = shown?.id === picture.evidenceId;
  if (missing === picture.evidenceId)
    return (
      <p className="check-shot-missing" role="status">
        Screenshot unavailable.
      </p>
    );
  return (
    <>
      <div
        className="check-camera"
        style={{
          aspectRatio: ratio,
          // Percentages of the screenshot, whose height is width / ratio.
          transform: `translate(${percent(view.x)}, ${percent((view.y * ratio) / frame)}) scale(${view.scale})`,
        }}
      >
        <img
          src={url(picture)}
          alt={alt}
          onLoad={(event) => {
            const { naturalWidth, naturalHeight } = event.currentTarget;
            const next = naturalWidth / naturalHeight || DEFAULT_RATIO;
            setShown({ id: picture.evidenceId, ratio: next });
            onRatio?.(next);
          }}
          onError={() => setMissing(picture.evidenceId)}
        />
      </div>
      {ready && picture.mark && outline ? (
        <span
          key={picture.evidenceId}
          className="check-mark"
          data-outline={outline}
          style={place(view, ratio, frame, picture.mark)}
        />
      ) : null}
      {ready && picture.mark && !outline ? (
        <span
          className="check-pointer"
          style={place(view, ratio, frame, {
            x: picture.mark.x + picture.mark.w / 2,
            y: picture.mark.y + picture.mark.h / 2,
            w: 0,
            h: 0,
          })}
        >
          <CursorIcon size={24} />
        </span>
      ) : null}
    </>
  );
}

// The bug on the left of the divider, the same place after the fix on the right.
function Compare({
  before,
  after,
  frame,
  onRatio,
}: {
  before: Picture;
  after: Picture;
  frame: number;
  onRatio: (ratio: number) => void;
}) {
  const [position, setPosition] = useState(50);
  const [dragging, setDragging] = useState(false);
  const move = (value: number) =>
    setPosition(Math.round(Math.max(0, Math.min(100, value))));
  const moveTo = (element: HTMLElement, clientX: number) => {
    const bounds = element.getBoundingClientRect();
    move(((clientX - bounds.left) / bounds.width) * 100);
  };
  const keys = (event: KeyboardEvent) => {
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
    if (!step) return;
    event.preventDefault();
    move(position + step);
  };
  const wipe: CSSProperties & { "--wipe": number } = { "--wipe": position };
  return (
    <div className="check-compare" style={wipe}>
      <div className="check-layer">
        <Shot
          picture={before}
          alt="Before the fix"
          frame={frame}
          close
          outline="bug"
          onRatio={onRatio}
        />
      </div>
      <div className="check-layer check-layer-after">
        <Shot
          picture={after}
          alt="After the fix"
          frame={frame}
          close
          outline="fixed"
        />
      </div>
      <div
        className="check-wipe"
        role="slider"
        tabIndex={0}
        aria-label="Compare before and now"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={position}
        aria-valuetext={`${position}% before`}
        data-dragging={dragging || undefined}
        onKeyDown={keys}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          setDragging(true);
          moveTo(event.currentTarget, event.clientX);
        }}
        onPointerMove={(event) => {
          if (dragging) moveTo(event.currentTarget, event.clientX);
        }}
        onLostPointerCapture={() => setDragging(false)}
      >
        <span className="check-tag" data-side="before" aria-hidden="true">
          Before
        </span>
        <span className="check-tag" data-side="after" aria-hidden="true">
          Now
        </span>
        <span className="check-wipe-line" />
        <span className="check-wipe-handle">
          <WipeIcon />
        </span>
      </div>
    </div>
  );
}

/**
 * Plays a test step by step. It opens on the last step, which shows the
 * result: the bug, or before and now once it is fixed.
 */
export function CheckStage({
  pictures,
  fixed,
  bug,
  live = false,
}: {
  pictures: Picture[];
  // The same place on the commit that fixed the bug.
  fixed?: Picture;
  // The last picture shows a bug, so it is marked.
  bug: boolean;
  // Follow new steps as they arrive.
  live?: boolean;
}) {
  const steps = fixed ? [...pictures, fixed] : pictures;
  const last = steps.length - 1;
  // undefined follows the last step.
  const [chosen, setChosen] = useState<number>();
  const [playing, setPlaying] = useState(false);
  const [ratio, setRatio] = useState(DEFAULT_RATIO);
  const strip = useRef<HTMLDivElement>(null);
  const index = Math.min(chosen ?? last, last);
  useEffect(() => {
    if (!playing) return;
    if (index >= last) return setPlaying(false);
    const timer = setTimeout(() => setChosen(index + 1), STEP_MS);
    return () => clearTimeout(timer);
  }, [playing, index, last]);
  useEffect(() => {
    const row = strip.current;
    const thumb = row?.children[index] as HTMLElement | undefined;
    if (!row || !thumb) return;
    // Scroll the strip alone, never the page, also when its width changes.
    const observer = new ResizeObserver(() =>
      row.scrollTo({
        left: thumb.offsetLeft - (row.clientWidth - thumb.clientWidth) / 2,
      }),
    );
    observer.observe(row);
    return () => observer.disconnect();
  }, [index]);
  const current = steps[index];
  if (!current) return null;
  const frame = Math.max(NARROWEST, Math.min(WIDEST, ratio));
  const comparing = !!fixed && index === last;
  const showsBug = bug && index === pictures.length - 1;
  const label = (step: Picture, i: number) =>
    fixed && i === last ? "Fixed" : step.caption || `Step ${i + 1}`;
  return (
    <section className="check-stage" aria-label="Test steps">
      <div className="check-frame" style={{ aspectRatio: frame }}>
        {comparing ? (
          <Compare
            key={current.evidenceId}
            before={pictures.at(-1) ?? current}
            after={current}
            frame={frame}
            onRatio={setRatio}
          />
        ) : (
          <Shot
            picture={current}
            alt={label(current, index)}
            frame={frame}
            close={showsBug && !!current.mark}
            outline={showsBug ? "bug" : undefined}
            onRatio={setRatio}
          />
        )}
      </div>
      <div className="check-controls">
        <p aria-live={live ? "polite" : undefined}>{label(current, index)}</p>
        {steps.length > 1 && !live ? (
          <Button
            variant="ghost"
            icon={playing ? <PauseIcon /> : <PlayIcon />}
            onClick={() => {
              if (!playing && index >= last) setChosen(0);
              setPlaying(!playing);
            }}
          >
            {playing ? "Pause" : "Play steps"}
          </Button>
        ) : null}
        <ControlTooltip label="Open full screenshot" portal placement="below">
          <LinkButton
            variant="ghost"
            shape="square"
            icon={<OpenIcon />}
            aria-label="Open full screenshot"
            href={url(current)}
            target="_blank"
            rel="noopener noreferrer"
          />
        </ControlTooltip>
      </div>
      {steps.length > 1 ? (
        <div className="check-strip" ref={strip}>
          {steps.map((step, i) => (
            // design-system: native button: each step stacks a screenshot over its caption.
            <button
              key={step.evidenceId}
              type="button"
              aria-pressed={i === index}
              data-result={
                fixed && i === last
                  ? "fixed"
                  : bug && i === pictures.length - 1
                    ? "bug"
                    : undefined
              }
              onClick={() => {
                setPlaying(false);
                // A live test keeps following once its newest step is chosen.
                setChosen(live && i === last ? undefined : i);
              }}
            >
              <img src={url(step)} alt="" />
              <span>{label(step, i)}</span>
            </button>
          ))}
        </div>
      ) : null}
    </section>
  );
}
