// Whether someone is using the page. Background reads that only keep a page
// fresh run while it is attended, so an open tab nobody touches stops waking
// the database.
//
// attended -> unattended: the tab is hidden, or nobody used it for IDLE_MS.
// unattended -> attended: the tab is shown, or any input arrives. Returning
// tells every subscriber at once, so the page refreshes before anyone reads it.
//
// Reads that show progress the user is waiting for, such as a running test,
// keep their own schedule.
export const IDLE_MS = 10 * 60000;

const inputs = [
  "pointerdown",
  "pointermove",
  "keydown",
  "wheel",
  "touchstart",
  "scroll",
] as const;
let lastInput = Date.now();
// Set when a caller found the page unattended, so the next input is a return.
let away = false;
let installed = false;
const returns = new Set<() => void>();

function returned() {
  away = false;
  for (const callback of returns) callback();
}
function install() {
  if (installed || typeof window === "undefined") return;
  installed = true;
  const input = () => {
    lastInput = Date.now();
    if (away) returned();
  };
  for (const name of inputs)
    addEventListener(name, input, { passive: true, capture: true });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    lastInput = Date.now();
    returned();
  });
}

export function idleFor() {
  install();
  return Date.now() - lastInput;
}

export function pageAttended(idleMs = IDLE_MS) {
  install();
  const attended =
    document.visibilityState === "visible" && idleFor() <= idleMs;
  if (!attended) away = true;
  return attended;
}

// Runs when the page is shown again, or on the first input after a caller
// found it unattended.
export function onPageReturn(callback: () => void) {
  install();
  returns.add(callback);
  return () => {
    returns.delete(callback);
  };
}
