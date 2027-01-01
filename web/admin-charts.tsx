"use client";

import {
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";

import { Floating } from "./admin-detail.tsx";
import { AdminValue } from "./admin-tabs.tsx";

// The charts of the admin pages.

// The server has another clock, time zone and locale. Until hydration ends,
// render only time text that both sides compute from the same data.
const noSubscription = () => () => {};
export function useHydrated() {
  return useSyncExternalStore(
    noSubscription,
    () => true,
    () => false,
  );
}
export function useReducedMotion() {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    const query = matchMedia("(prefers-reduced-motion: reduce)");
    setReduced(query.matches);
    const change = () => setReduced(query.matches);
    query.addEventListener("change", change);
    return () => query.removeEventListener("change", change);
  }, []);
  return reduced;
}

// --- Axis ----------------------------------------------------------------
// The charts of a page share one axis and one hovered bucket. A bucket is a
// length of time, or one item in a series.
export type Axis = {
  start: number;
  bucketMs: number;
  spanMs: number;
  buckets: number;
  anchor: number; // the wall-clock time the charts were laid out at
  live: boolean;
  reduced: boolean;
  local: boolean; // clock labels use the browser's time zone
  filling: boolean; // the last bucket is not complete yet
  ticks: number[];
  tickLabel: (time: number) => string;
};
export const Hover = createContext<{
  index: number | null;
  source?: string;
  pinned?: boolean;
  set: (index: number | null, source?: string, pinned?: boolean) => void;
}>({ index: null, set: () => {} });

export function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    setWidth(node.clientWidth);
    const observer = new ResizeObserver(([entry]) =>
      setWidth(Math.round(entry!.contentRect.width)),
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

// Slides the plot left in real time between refreshes. No React renders.
function useDrift(axis: Axis, width: number) {
  const ref = useRef<SVGGElement>(null);
  useEffect(() => {
    const node = ref.current;
    if (!node || !width) return;
    node.setAttribute("transform", "translate(0 0)");
    if (!axis.live || axis.reduced) return;
    let frame = 0;
    const scale = width / axis.spanMs;
    const step = () => {
      const shift = Math.min((Date.now() - axis.anchor) * scale, width * 0.25);
      node.setAttribute("transform", `translate(${(-shift).toFixed(2)} 0)`);
      frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [axis.anchor, axis.live, axis.reduced, axis.spanMs, width]);
  return ref;
}

function niceMax(value: number) {
  if (value <= 0) return 1;
  const power = 10 ** Math.floor(Math.log10(value));
  for (const step of [1, 2, 2.5, 5, 10])
    if (step * power >= value) return step * power;
  return 10 * power;
}
// Whole-number axes split evenly in half: 4, 6, 8, 10, 20, 40, 60...
function wholeMax(value: number) {
  for (let power = 1; ; power *= 10)
    for (const step of power === 1 ? [4, 6, 8, 10] : [2, 4, 6, 8, 10])
      if (step * power >= value) return step * power;
}
type Layer = { key: string; label: string; values: number[] };
// Bar finishes. Gradient for the main series, stripes for secondary ones.
const FINISH: Record<string, "gradient" | "hatched"> = {
  people: "gradient",
  clientErrors: "hatched",
  automated: "hatched",
  ci: "gradient",
};
// Layer keys whose color token has a shorter name.
const CHART_COLOR: Record<string, string> = {
  clientErrors: "client",
  serverErrors: "server",
  ci: "people",
};

// Every track in the timeline shares this layout, so one minute has one x.
export const GUTTER = 44; // y labels live here, never over the data
export const TICK_HEIGHT = 22;

type Line = { key: string; label: string; values: (number | null)[] };

export function TimeChart({
  axis,
  height,
  inspection,
  label,
  bars,
  lines,
  band,
  sparse,
  format,
  grid = true,
  ticks = true,
  whole = false,
  children,
}: {
  axis: Axis;
  height: number;
  inspection?: ReactNode;
  label: string;
  bars?: Layer[];
  lines?: Line[];
  // A shaded range under the lines, such as median to p95.
  band?: { key: string; low: (number | null)[]; high: (number | null)[] };
  // Buckets with too little data to trust. They are drawn faintly.
  sparse?: boolean[];
  format: (value: number) => string;
  grid?: boolean;
  ticks?: boolean;
  whole?: boolean;
  children?: (layout: {
    x: (time: number) => number;
    plotTop: number;
    plotHeight: number;
    cell: number;
  }) => ReactNode;
}) {
  const [frame, width] = useWidth<HTMLDivElement>();
  const plotWidth = Math.max(1, width - GUTTER);
  const drift = useDrift(axis, plotWidth);
  const hover = useContext(Hover);
  const source = useId();
  const leaving = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const keep = () => clearTimeout(leaving.current);
  const active = hover.source === source;
  const leave = () => {
    if (active && !hover.pinned) {
      keep();
      leaving.current = setTimeout(() => hover.set(null), 150);
    }
  };
  useEffect(() => keep, [active, hover.pinned]);
  const clip = useId();
  const paint = useId();
  const glow = useId();
  const plotTop = 6;
  const plotHeight = height - plotTop - (ticks ? TICK_HEIGHT : 2);
  const scale = plotWidth / axis.spanMs;
  // x of a time, laid out at the anchor; the drift group moves it with time.
  const x = (time: number) =>
    GUTTER + (time - (axis.anchor - axis.spanMs)) * scale;
  // Keep adjacent time labels apart when a phone has room for fewer ticks.
  const distance =
    axis.ticks.length > 1
      ? Math.abs(axis.ticks[1]! - axis.ticks[0]!) * scale
      : width;
  const stride = distance > 0 ? Math.max(1, Math.ceil(76 / distance)) : 1;
  const step = axis.bucketMs * scale;
  const cell = Math.max(1, step - (step > 6 ? 2 : 1));
  const half = axis.bucketMs / 2;
  const center = (index: number) =>
    x(axis.start + index * axis.bucketMs + half);
  const last = axis.buckets - 1;
  const filling = axis.filling ? last : -1;
  const totals = Array.from({ length: axis.buckets }, (_, index) =>
    (bars || []).reduce((sum, layer) => sum + (layer.values[index] || 0), 0),
  );
  // Faint buckets do not set the scale, so one slow request cannot flatten the rest.
  const trusted = (values: (number | null)[]) =>
    values.filter(
      (value, index): value is number => value !== null && !sparse?.[index],
    );
  const lineValues = [
    ...(lines || []).flatMap((line) => line.values),
    ...(band?.high || []),
  ];
  const top = (whole ? wholeMax : niceMax)(
    Math.max(
      ...totals,
      ...(trusted(lineValues).length
        ? trusted(lineValues)
        : lineValues.filter((value): value is number => value !== null)),
    ),
  );
  const y = (value: number) => plotTop + plotHeight * (1 - value / top);
  function pick(clientX: number, rect: DOMRect, pin = false) {
    const shift =
      axis.live && !axis.reduced
        ? Math.min(Date.now() - axis.anchor, axis.spanMs * 0.25)
        : 0;
    const time =
      axis.anchor -
      axis.spanMs +
      shift +
      ((clientX - rect.left - GUTTER) / (rect.width - GUTTER)) * axis.spanMs;
    const index = Math.floor((time - axis.start) / axis.bucketMs);
    hover.set(
      index >= 0 &&
        index < axis.buckets &&
        !(pin && active && hover.pinned && hover.index === index)
        ? index
        : null,
      source,
      pin,
    );
  }
  function key(event: KeyboardEvent<HTMLDivElement>) {
    if (hover.pinned !== undefined && ["Enter", " "].includes(event.key)) {
      event.preventDefault();
      hover.set(
        active && hover.pinned ? null : (hover.index ?? last),
        source,
        true,
      );
      return;
    }
    if (
      !["ArrowLeft", "ArrowRight", "Home", "End", "Escape"].includes(event.key)
    )
      return;
    event.preventDefault();
    const current = hover.index ?? last;
    hover.set(
      event.key === "Escape"
        ? null
        : event.key === "Home"
          ? 0
          : event.key === "End"
            ? last
            : Math.min(
                last,
                Math.max(0, current + (event.key === "ArrowLeft" ? -1 : 1)),
              ),
      source,
      hover.pinned,
    );
  }
  const hovered = hover.index;
  const color = (key: string) => `var(--chart-${CHART_COLOR[key] ?? key})`;
  return (
    <>
      <div
        ref={frame}
        className="overview-chart"
        style={{ height }}
        role={hover.pinned === undefined ? "img" : "slider"}
        aria-valuenow={
          hover.pinned === undefined ? undefined : (hover.index ?? last) + 1
        }
        aria-valuemin={hover.pinned === undefined ? undefined : 1}
        aria-valuemax={hover.pinned === undefined ? undefined : axis.buckets}
        aria-describedby={active ? source : undefined}
        onPointerEnter={keep}
        onPointerLeave={leave}
        onFocus={(e) => {
          if (
            hover.pinned === false &&
            e.currentTarget.matches(":focus-visible")
          )
            hover.set(hover.index ?? last, source);
        }}
        aria-label={label}
        tabIndex={0}
        onKeyDown={key}
        onPointerMove={(event: PointerEvent<HTMLDivElement>) =>
          !hover.pinned &&
          (hover.pinned === undefined || event.pointerType !== "touch") &&
          pick(event.clientX, event.currentTarget.getBoundingClientRect())
        }
        onClick={
          hover.pinned === undefined
            ? undefined
            : (event) =>
                pick(
                  event.clientX,
                  event.currentTarget.getBoundingClientRect(),
                  true,
                )
        }
        onBlur={(e) => {
          if (
            !hover.pinned &&
            !(
              e.relatedTarget instanceof Element &&
              e.relatedTarget.closest(".admin-interactive")
            )
          )
            hover.set(null);
        }}
      >
        {width > 0 && (
          <svg width={width} height={height} aria-hidden="true">
            <defs>
              <clipPath id={clip}>
                <rect x={GUTTER} y={0} width={plotWidth} height={height} />
              </clipPath>
              <filter id={glow} x="-10%" y="-50%" width="120%" height="200%">
                <feGaussianBlur stdDeviation="3" result="blur" />
                <feMerge>
                  <feMergeNode in="blur" />
                  <feMergeNode in="SourceGraphic" />
                </feMerge>
              </filter>
              {bars?.map(({ key }) =>
                FINISH[key] === "gradient" ? (
                  <linearGradient
                    key={key}
                    id={`${paint}-${key}`}
                    x1="0"
                    x2="0"
                    y1="0"
                    y2="1"
                  >
                    <stop offset="0%" style={{ stopColor: color(key) }} />
                    <stop
                      offset="100%"
                      style={{ stopColor: color(key), stopOpacity: 0.4 }}
                    />
                  </linearGradient>
                ) : FINISH[key] === "hatched" ? (
                  <pattern
                    key={key}
                    id={`${paint}-${key}`}
                    width={5}
                    height={5}
                    patternUnits="userSpaceOnUse"
                    patternTransform="rotate(-45)"
                  >
                    <rect
                      width={5}
                      height={5}
                      style={{ fill: color(key), fillOpacity: 0.3 }}
                    />
                    <rect width={1.5} height={5} style={{ fill: color(key) }} />
                  </pattern>
                ) : null,
              )}
            </defs>
            {grid &&
              [0.5, 1].map((fraction) => (
                <g key={fraction} className="overview-grid">
                  <line
                    x1={GUTTER}
                    x2={width}
                    y1={y(top * fraction)}
                    y2={y(top * fraction)}
                  />
                  <text x={GUTTER - 10} y={y(top * fraction) + 4}>
                    {format(top * fraction)}
                  </text>
                </g>
              ))}
            {grid && (
              <line
                className="overview-baseline"
                x1={GUTTER}
                x2={width}
                y1={plotTop + plotHeight + 0.5}
                y2={plotTop + plotHeight + 0.5}
              />
            )}
            <g clipPath={`url(#${clip})`}>
              <g ref={drift}>
                {ticks &&
                  axis.ticks
                    .filter((_, index) => index % stride === 0)
                    .map((time) => (
                      <text
                        data-edge={
                          x(time) < GUTTER + 28 || x(time) > width - 28
                            ? ""
                            : undefined
                        }
                        key={time}
                        className="overview-tick"
                        x={x(time)}
                        y={height - 5}
                        textAnchor="middle"
                      >
                        {axis.local && axis.tickLabel(time)}
                      </text>
                    ))}
                {hovered !== null && (
                  <rect
                    className="overview-hover"
                    x={x(axis.start + hovered * axis.bucketMs)}
                    y={0}
                    width={Math.max(cell, 2)}
                    height={plotTop + plotHeight}
                  />
                )}
                {bars &&
                  totals.map((_, index) => {
                    let base = 0;
                    const left = x(axis.start + index * axis.bucketMs);
                    return (
                      <g
                        key={index}
                        data-dim={
                          hovered !== null && hovered !== index ? "" : undefined
                        }
                        data-partial={index === filling ? "" : undefined}
                      >
                        {bars.map((layer) => {
                          const value = layer.values[index] || 0;
                          const from = base;
                          base += value;
                          if (!value) return null;
                          // A pixel of gap separates stacked segments.
                          const bottom = y(from) - (from ? 1 : 0);
                          const size = Math.max(1, bottom - y(from + value));
                          const upper = bottom - size;
                          return (
                            <rect
                              key={layer.key}
                              className={`overview-bar overview-${layer.key}`}
                              x={left}
                              width={cell}
                              y={upper}
                              height={size}
                              rx={cell >= 5 ? 2 : 0}
                              style={{
                                y: upper,
                                height: size,
                                ...(FINISH[layer.key]
                                  ? { fill: `url(#${paint}-${layer.key})` }
                                  : {}),
                              }}
                            />
                          );
                        })}
                      </g>
                    );
                  })}
                {band &&
                  band.high.map((high, index) => {
                    const previous = index - 1;
                    const low = band.low[index];
                    const highBefore = band.high[previous];
                    const lowBefore = band.low[previous];
                    if (
                      index === 0 ||
                      high === null ||
                      low === null ||
                      low === undefined ||
                      highBefore === null ||
                      highBefore === undefined ||
                      lowBefore === null ||
                      lowBefore === undefined
                    )
                      return null;
                    return (
                      <polygon
                        key={index}
                        className={`overview-band overview-${band.key}`}
                        data-sparse={
                          sparse?.[index] || sparse?.[previous] ? "" : undefined
                        }
                        data-partial={index === filling ? "" : undefined}
                        points={`${center(previous)},${y(highBefore)} ${center(index)},${y(high)} ${center(index)},${y(low)} ${center(previous)},${y(lowBefore)}`}
                      />
                    );
                  })}
                {lines?.map((line) => (
                  <g
                    key={line.key}
                    className={`overview-line overview-${line.key}`}
                    filter={
                      line.key === band?.key ? `url(#${glow})` : undefined
                    }
                  >
                    {/* Segment by segment, so faint and filling buckets can differ. */}
                    {line.values.map((value, index) => {
                      const before = line.values[index - 1];
                      if (
                        index === 0 ||
                        value === null ||
                        before === null ||
                        before === undefined
                      )
                        return null;
                      return (
                        <line
                          key={index}
                          x1={center(index - 1)}
                          y1={y(before)}
                          x2={center(index)}
                          y2={y(value)}
                          data-sparse={
                            sparse?.[index] || sparse?.[index - 1]
                              ? ""
                              : undefined
                          }
                          data-partial={index === filling ? "" : undefined}
                        />
                      );
                    })}
                    {hovered !== null &&
                      line.values[hovered] !== null &&
                      line.values[hovered] !== undefined && (
                        <circle
                          cx={center(hovered)}
                          cy={y(line.values[hovered])}
                          r={3}
                        />
                      )}
                  </g>
                ))}
                {children?.({ x, plotTop, plotHeight, cell })}
                {hovered !== null && hover.pinned !== undefined && (
                  <line
                    className="admin-crosshair"
                    x1={center(hovered)}
                    x2={center(hovered)}
                    y1={0}
                    y2={plotTop + plotHeight}
                  />
                )}
              </g>
            </g>
          </svg>
        )}
      </div>
      {active && inspection && (
        <Floating
          interactive
          id={source}
          offset={center(hovered ?? last)}
          anchor={frame.current}
          onEnter={keep}
          onLeave={leave}
        >
          {inspection}
        </Floating>
      )}
    </>
  );
}

export function Unavailable({ message }: { message: string }) {
  return <p className="overview-unavailable">{message}</p>;
}
export function Legend({
  items,
}: {
  items: {
    key: string;
    label: string;
    value: string;
    off?: boolean;
    toggle?: () => void;
  }[];
}) {
  return (
    <ul className="overview-legend">
      {items.map((item) => (
        <li key={item.key} data-off={item.off || undefined}>
          {item.toggle ? (
            // design-system: native button: a legend entry that shows or hides its series.
            <button
              type="button"
              aria-pressed={!item.off}
              onClick={item.toggle}
            >
              <i className={`overview-swatch overview-${item.key}`} />
              {item.label}
              <b>
                <AdminValue>{item.value}</AdminValue>
              </b>
            </button>
          ) : (
            <span>
              <i className={`overview-swatch overview-${item.key}`} />
              {item.label}
              <b>
                <AdminValue>{item.value}</AdminValue>
              </b>
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}
export function Track({
  title,
  legend,
  children,
}: {
  title: string;
  legend?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="overview-track" aria-label={title}>
      <header>
        <h3>{title}</h3>
        {legend}
      </header>
      {children}
    </section>
  );
}

export function Row({
  k,
  label,
  value,
}: {
  k: string;
  label: string;
  value: ReactNode;
}) {
  return (
    <p>
      <span className={`overview-swatch overview-${k}`} />
      {label}
      <b>{value}</b>
    </p>
  );
}

export function MiniChart({
  values,
  bars,
}: {
  values: (number | null)[];
  bars: boolean;
}) {
  const hover = useContext(Hover);
  const numbers = values.map((value) => value ?? 0);
  const peak = Math.max(1, ...numbers);
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 100 32"
      preserveAspectRatio="none"
      className="admin-mini"
    >
      {numbers.map((n, j) => {
        const x = (j * 100) / numbers.length;
        const y = 31 - (29 * n) / peak;
        if (bars)
          return (
            <rect
              key={j}
              x={x}
              width={80 / numbers.length}
              y={y}
              height={31 - y}
              fill="currentColor"
            />
          );
        const prev = numbers[j - 1];
        return prev === undefined ||
          values[j] === null ||
          values[j - 1] === null ? null : (
          <line
            key={j}
            x1={x - 100 / numbers.length}
            x2={x}
            y1={31 - (29 * prev) / peak}
            y2={y}
            stroke="currentColor"
            strokeWidth="1.25"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
        );
      })}
      {hover.index !== null && (
        <line
          className="admin-crosshair"
          x1={((hover.index + 0.5) * 100) / numbers.length}
          x2={((hover.index + 0.5) * 100) / numbers.length}
          y1={0}
          y2={32}
        />
      )}
    </svg>
  );
}
