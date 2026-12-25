"use client";

import { useState, type InputHTMLAttributes } from "react";
import { HideIcon, ShowIcon } from "../../../web/icons.tsx";

/**
 * Adapted from Arc's password field (LICENSE in this folder): the button inside the
 * field shows what was typed. It says what it does, and the text never moves.
 */
export function PasswordInput({
  className,
  shellClassName,
  revealClassName,
  ...props
}: Omit<InputHTMLAttributes<HTMLInputElement>, "type"> & {
  shellClassName?: string;
  revealClassName?: string;
}) {
  const [shown, setShown] = useState(false);
  return (
    <div className={shellClassName}>
      <input
        {...props}
        className={className}
        type={shown ? "text" : "password"}
      />
      <button
        type="button"
        className={revealClassName}
        aria-label={shown ? "Hide characters" : "Show characters"}
        onClick={() => setShown(!shown)}
      >
        {shown ? <HideIcon size={16} /> : <ShowIcon size={16} />}
      </button>
    </div>
  );
}
