"use client";
import { ArcCheckboxGlyph } from "../../icons";

import { forwardRef, useId, useState } from "react";
import type { ComponentPropsWithoutRef, ElementRef } from "react";
import * as CheckboxPrimitive from "@radix-ui/react-checkbox";
import type { Transition } from "motion/react";
import { motion, useReducedMotion } from "motion/react";
import { motionTokensV2 as motionTokens } from "../lib/motion-tokens";
import styles from "./checkbox.module.css";

export interface CheckboxProps extends ComponentPropsWithoutRef<
  typeof CheckboxPrimitive.Root
> {
  label?: string;
  description?: string;
}

/** Both marks share three points, so the check morphs into the dash and back instead of swapping. */

export const Checkbox = forwardRef<
  ElementRef<typeof CheckboxPrimitive.Root>,
  CheckboxProps
>(function Checkbox(
  {
    label,
    description,
    id,
    className,
    checked,
    defaultChecked,
    onCheckedChange,
    ...props
  },
  ref,
) {
  const generatedId = useId();
  const controlId = id ?? generatedId;
  const reduced = useReducedMotion();
  const [internal, setInternal] = useState<CheckboxPrimitive.CheckedState>(
    defaultChecked ?? false,
  );
  const state = checked ?? internal;
  const on = state !== false;
  const change = (next: CheckboxPrimitive.CheckedState) => {
    if (checked === undefined) setInternal(next);
    onCheckedChange?.(next);
  };
  const fade: Transition = {
    duration: on ? motionTokens.duration.instant : motionTokens.duration.fast,
    ease: [...motionTokens.ease.standard],
  };
  return (
    <div className={styles.field}>
      <CheckboxPrimitive.Root
        {...props}
        id={controlId}
        ref={ref}
        checked={state}
        onCheckedChange={change}
        className={[styles.box, className].filter(Boolean).join(" ")}
        aria-describedby={description ? `${controlId}-description` : undefined}
        aria-label={props["aria-label"] ?? (label ? undefined : "Checkbox")}
      >
        <span className={styles.visual} aria-hidden="true">
          <motion.span
            className={styles.fill}
            initial={false}
            animate={{ opacity: on ? 1 : 0, scale: on ? 1 : 0.85 }}
            transition={
              reduced
                ? { duration: 0 }
                : { scale: motionTokens.spring.snappy, opacity: fade }
            }
          />
          <ArcCheckboxGlyph
            className={styles.mark}
            mixed={state === "indeterminate"}
            on={on}
            reduced={!!reduced}
          />
        </span>
      </CheckboxPrimitive.Root>
      {label || description ? (
        <div className={styles.copy}>
          {label ? <label htmlFor={controlId}>{label}</label> : null}
          {description ? (
            <span id={`${controlId}-description`}>{description}</span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});

Checkbox.displayName = "Checkbox";
