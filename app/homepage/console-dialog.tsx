"use client";

import {
  useEffect,
  useId,
  useRef,
  type FormEvent,
  type InputHTMLAttributes,
  type ReactNode,
} from "react";
import { Icon } from "./icons.tsx";
import { Button } from "./console-parts.tsx";

/** A short question over the console. Escape and a click outside close it, and focus goes back to where it was. */
export function Dialog({
  title,
  text,
  confirm,
  ready = true,
  onConfirm,
  onClose,
  children,
}: {
  title: string;
  text?: string;
  confirm: string;
  /** False as long as something required is missing. */
  ready?: boolean;
  onConfirm: () => void;
  onClose: () => void;
  children?: ReactNode;
}) {
  const box = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const dialog = box.current;
    const before = document.activeElement as HTMLElement | null;
    dialog?.showModal();
    dialog
      ?.querySelector<HTMLInputElement>("input:not([type=hidden])")
      ?.focus({ preventScroll: true });
    return () => {
      dialog?.close();
      before?.focus({ preventScroll: true });
    };
  }, []);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!ready) return;
    onConfirm();
    onClose();
  };
  return (
    <dialog
      ref={box}
      aria-labelledby={id}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onKeyDown={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.target === e.currentTarget && onClose()}
      className="console-dialog m-auto w-[calc(100%-2rem)] max-w-[27rem] rounded-[0.75rem] border border-white/[0.12] bg-[#141414] font-ui text-[max(0.9375rem,13px)] text-[#c4c4c2] shadow-[0_1.5rem_4rem_rgb(0_0_0/0.6)] backdrop:bg-black/60"
    >
      <form onSubmit={submit} className="p-5">
        <div className="flex items-center justify-between gap-3">
          <h3
            id={id}
            className="font-sans text-[1.1875rem] font-[650] leading-6 text-ink"
          >
            {title}
          </h3>
          <button
            type="button"
            aria-label="Close"
            data-tip="Close"
            onClick={onClose}
            className="relative flex size-[2.125rem] shrink-0 cursor-pointer items-center justify-center rounded-[0.4375rem] text-[#a4a4a2] hover:bg-white/[0.035] hover:text-white max-lg:size-7 max-lg:before:absolute max-lg:before:size-11"
          >
            <Icon name="close" className="size-[1.0625rem]" />
          </button>
        </div>
        {text && <p className="mt-2 leading-[1.5] text-[#a4a4a2]">{text}</p>}
        {children && <div className="mt-4 flex flex-col gap-4">{children}</div>}
        <div className="mt-5 flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button strong submit disabled={!ready}>
            {confirm}
          </Button>
        </div>
      </form>
    </dialog>
  );
}

export const field =
  "h-[2.125rem] w-full rounded-[0.5rem] border border-white/[0.1] bg-white/[0.03] px-3 text-ink outline-none transition-colors placeholder:text-[#858585] hover:border-white/[0.18] focus:border-white/[0.4] max-lg:h-11 max-lg:text-[16px]";

export function Field({
  label,
  error,
  ...input
}: { label: string; error?: string } & InputHTMLAttributes<HTMLInputElement>) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="mb-[0.375rem] block text-[#a4a4a2]">
        {label}
      </label>
      <input
        id={id}
        autoComplete="off"
        spellCheck={false}
        aria-describedby={error ? `${id}-e` : undefined}
        {...input}
        className={field}
      />
      {error && (
        <p id={`${id}-e`} role="alert" className="mt-1 text-danger">
          {error}
        </p>
      )}
    </div>
  );
}

/** One of a few, all in view. */
export function Options({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string;
  options: string[];
  onChange: (v: string) => void;
}) {
  const name = useId();
  return (
    <fieldset>
      <legend className="mb-[0.375rem] text-[#a4a4a2]">{label}</legend>
      <div className="overflow-hidden rounded-[0.5rem] border border-white/[0.1]">
        {options.map((o, i) => (
          <label
            key={o}
            className={`flex h-[2.25rem] cursor-pointer items-center gap-3 px-3 transition-colors hover:bg-white/[0.04] has-[:focus-visible]:bg-white/[0.07] max-lg:h-11 ${i ? "border-t border-white/[0.07]" : ""} ${value === o ? "text-white" : ""}`}
          >
            <input
              type="radio"
              name={name}
              checked={value === o}
              onChange={() => onChange(o)}
              className="sr-only"
            />
            <span
              aria-hidden="true"
              className={`flex size-[0.9375rem] items-center justify-center rounded-full border ${value === o ? "border-cream" : "border-[#5a5a5a]"}`}
            >
              {value === o && (
                <span className="size-[0.4375rem] rounded-full bg-cream" />
              )}
            </span>
            {o}
          </label>
        ))}
      </div>
    </fieldset>
  );
}
