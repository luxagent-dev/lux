"use client";

import { useState } from "react";
import { Dashboard } from "../../web/app.tsx";
import "@cloudflare/kumo/styles/standalone";
import "../../web/workspace.css";
import { demoClock, installDemo, whenSettled } from "./demo-intercept.ts";

// The real dashboard, answered by the in-memory demo server. Connecting an
// integration remounts it so it reads the same callback a sign-in would send.
let remount = () => {};
installDemo(() => remount());
// The homepage covers this frame with a static copy of its first screen until
// the dashboard has drawn the same screen.
whenSettled(() => {
  Object.assign(window, { luxDemoSettled: true, luxDemoClock: demoClock });
  if (window.parent !== window)
    window.parent.postMessage("lux-demo-settled", window.location.origin);
});

export default function DemoApp() {
  const [key, setKey] = useState(0);
  remount = () => setKey((value) => value + 1);
  return <Dashboard key={key} />;
}
