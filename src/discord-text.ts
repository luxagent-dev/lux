import { redact } from "./domain.ts";

export function safeText(value: string) {
  return redact(value)
    .replace(/@/g, "＠")
    .replace(/[<>]/g, "")
    .replace(/`/g, "'");
}
