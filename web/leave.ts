// Full-page moves to a sign-in flow, such as connecting GitHub or Linear. The
// homepage demo replaces the handler so it can connect without leaving.
let handler = (url: string) => window.location.assign(url);

export const leaveFor = (url: string) => handler(url);
export function setLeaveHandler(next: (url: string) => void) {
  handler = next;
}
