// Full-page moves to a sign-in flow, such as connecting GitHub or Linear. The
// demo replaces the handler so it can connect without leaving.
const leavePage = (url: string) => window.location.assign(url);
let handler = leavePage;

// A window with unsaved work keeps this page, so signing in opens a new tab.
let unsavedWork = 0;
export function keepPage() {
  unsavedWork++;
  return () => {
    unsavedWork--;
  };
}

export function leaveFor(url: string) {
  if (!unsavedWork || handler !== leavePage) return handler(url);
  const tab = window.open(url, "_blank");
  if (tab) tab.opener = null;
  // The browser blocked the tab, and a button that does nothing is worse.
  else leavePage(url);
}
export function setLeaveHandler(next: (url: string) => void) {
  handler = next;
}
