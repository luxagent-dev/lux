"use client";

import { useState } from "react";
import { Dashboard } from "../../web/app.tsx";
import "@cloudflare/kumo/styles/standalone";
import "../../web/workspace.css";
import { installDemo, whenSettled } from "./demo-intercept.ts";

// The real dashboard, answered by the in-memory demo server. Connecting an
// integration remounts it so it reads the same callback a sign-in would send.
let remount = () => {};
installDemo(() => remount());
// Tests wait for this before they look at the dashboard or time it.
whenSettled(() => Object.assign(window, { luxDemoSettled: true }));

export default function DemoApp() {
  const [key, setKey] = useState(0);
  remount = () => setKey((value) => value + 1);
  return <Dashboard key={key} />;
}
