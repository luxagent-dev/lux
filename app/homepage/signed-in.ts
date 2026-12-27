/*
 * luxagent.dev is the homepage for visitors and the dashboard for people who are signed in. So on
 * the other public pages, someone who is signed in gets one Dashboard button, and no links to
 * sections of a homepage they can't open.
 *
 * The pages are the same for everyone, so they can be cached. This script runs before the first
 * paint and marks the document, and landing.css hides what doesn't apply: `for-visitors` or
 * `for-members`. Clerk keeps the time of the last sign-in in a cookie that pages may read, and sets
 * it to 0 on sign-out. It decides only what shows here. The server checks the session itself.
 *
 * The homepage is never marked: the server sends it only to people it knows are signed out.
 */
export const signedInScript = `if (location.pathname !== "/" && /(?:^|;\\s*)__client_uat(?:_[\\w-]+)?=[1-9]/.test(document.cookie)) document.documentElement.dataset.signedIn = "";`;

export const isSignedIn = () => "signedIn" in document.documentElement.dataset;
