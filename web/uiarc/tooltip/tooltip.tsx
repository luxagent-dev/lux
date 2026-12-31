"use client";

import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { ReactElement, ReactNode } from "react";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { motionTokensV2 as motionTokens } from "../lib/motion-tokens";
import styles from "./tooltip.module.css";

export interface TooltipProps {
  content: ReactNode;
  descriptionId?: string;
  children: ReactElement;
  side?: "top" | "bottom" | "left" | "right";
}

const DELAY = 180;
const SKIP_WINDOW = 300;

/* Every Tooltip brings its own provider, so the skip window is shared here: while any tooltip is open, and briefly after the last one closes, the next opens without delay or travel. */
let warm = false;
let openCount = 0;
let coolTimer = 0;
const listeners = new Set<() => void>();
const warmth = {
  subscribe(this: void, listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  get: () => warm,
  set(next: boolean) {
    if (warm === next) return;
    warm = next;
    listeners.forEach((listener) => listener());
  },
  opened() {
    openCount += 1;
    window.clearTimeout(coolTimer);
    warmth.set(true);
  },
  closed(this: void) {
    openCount = Math.max(0, openCount - 1);
    if (openCount) return;
    window.clearTimeout(coolTimer);
    coolTimer = window.setTimeout(() => warmth.set(false), SKIP_WINDOW);
  },
};

/** String content crossfades when it changes while open, and the bubble springs to the new text size. */
function TooltipText({ text }: { text: string }) {
  const reduced = useReducedMotion();
  const measure = useRef<HTMLSpanElement>(null);
  const measured = useRef<string | null>(null);
  const [size, setSize] = useState<{
    width: number;
    height: number;
    animate: boolean;
  } | null>(null);
  useLayoutEffect(() => {
    const node = measure.current;
    if (!node) return;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const box = entry.borderBoxSize?.[0];
      const current = node.textContent;
      const animate = measured.current !== null && measured.current !== current;
      measured.current = current;
      setSize({
        width: Math.ceil(box?.inlineSize ?? node.offsetWidth),
        height: Math.ceil(box?.blockSize ?? node.offsetHeight),
        animate,
      });
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return (
    <motion.span
      className={styles.text}
      initial={false}
      animate={size ? { width: size.width, height: size.height } : undefined}
      transition={
        size?.animate && !reduced ? motionTokens.spring.morph : { duration: 0 }
      }
    >
      <span ref={measure} className={styles.measure} aria-hidden="true">
        {text}
      </span>
      <AnimatePresence mode="popLayout" initial={false}>
        <motion.span
          key={text}
          className={styles.line}
          initial={reduced ? false : { opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={
            reduced
              ? { opacity: 0, transition: { duration: 0 } }
              : {
                  opacity: 0,
                  transition: {
                    duration: motionTokens.duration.instant,
                    ease: [...motionTokens.ease.standard],
                  },
                }
          }
          transition={{
            duration: motionTokens.duration.standard,
            ease: [...motionTokens.ease.enter],
          }}
        >
          {text}
        </motion.span>
      </AnimatePresence>
    </motion.span>
  );
}

export function Tooltip({
  content,
  children,
  descriptionId: suppliedId,
  side = "top",
}: TooltipProps) {
  const generatedId = useId();
  const descriptionId = suppliedId ?? generatedId;
  const isWarm = useSyncExternalStore(
    warmth.subscribe,
    warmth.get,
    () => false,
  );
  // Controlled so the instant flag lands in the same render that mounts the content (Radix reports uncontrolled changes a frame late).
  const [open, setOpen] = useState(false);
  const [instant, setInstant] = useState(false);
  const bubble = useRef<HTMLDivElement>(null);
  const touchOpen = useRef<boolean | null>(null);
  useEffect(() => {
    if (!open) return;
    warmth.opened();
    return warmth.closed;
  }, [open]);
  return (
    <TooltipPrimitive.Provider delayDuration={DELAY} skipDelayDuration={0}>
      <TooltipPrimitive.Root
        open={open}
        delayDuration={isWarm ? 0 : DELAY}
        onOpenChange={(next) => {
          if (next) setInstant(warmth.get());
          setOpen(next);
        }}
      >
        <TooltipPrimitive.Trigger
          asChild
          className={styles.trigger}
          {...(!open && { "aria-describedby": descriptionId })}
          onPointerLeave={(event) => {
            // A fast exit can skip the pointermove Radix waits for. Keep the
            // path to the bubble hoverable and close after a jump past both.
            if (!open || !bubble.current || event.pointerType !== "mouse")
              return;
            const a = event.currentTarget.getBoundingClientRect();
            const b = bubble.current.getBoundingClientRect();
            if (
              event.clientX < Math.min(a.left, b.left) ||
              event.clientX > Math.max(a.right, b.right) ||
              event.clientY < Math.min(a.top, b.top) ||
              event.clientY > Math.max(a.bottom, b.bottom)
            )
              setOpen(false);
          }}
          onPointerDown={(event) => {
            // Radix updates open on pointerdown and focus before the tap completes.
            // Only passive help glyphs toggle on tap. Links and actions keep their own click.
            touchOpen.current =
              event.pointerType === "touch" &&
              event.currentTarget.matches("span[tabindex]:not([role])")
                ? !open
                : null;
          }}
          onPointerCancel={() => {
            touchOpen.current = null;
          }}
          onClick={(event) => {
            if (touchOpen.current === null) return;
            event.preventDefault();
            setInstant(true);
            setOpen(touchOpen.current);
            touchOpen.current = null;
          }}
        >
          {children}
        </TooltipPrimitive.Trigger>
        {/* Keep the description available before the portal opens. Radix links
            the visible bubble with its own generated ID while open. */}
        {descriptionId && !open && (
          <span id={descriptionId} hidden role="tooltip">
            {content}
          </span>
        )}
        <TooltipPrimitive.Portal>
          <TooltipPrimitive.Content
            ref={bubble}
            className={styles.tooltip}
            data-description={open ? descriptionId : undefined}
            data-instant={instant || undefined}
            side={side}
            sideOffset={8}
            collisionPadding={12}
          >
            {typeof content === "string" || typeof content === "number" ? (
              <TooltipText text={String(content)} />
            ) : (
              content
            )}
          </TooltipPrimitive.Content>
        </TooltipPrimitive.Portal>
      </TooltipPrimitive.Root>
    </TooltipPrimitive.Provider>
  );
}

export default Tooltip;
