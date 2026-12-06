"use client";

import { useState } from "react";
import { Dashboard } from "../../web/app.tsx";
import "@cloudflare/kumo/styles/standalone";
import "../../web/workspace.css";
import { installDemo } from "./demo-intercept.ts";

// The real dashboard, answered by the in-memory demo server. Connecting an
// integration remounts it so it reads the same callback a sign-in would send.
let remount = () => {};
installDemo(() => remount());

export default function DemoApp() {
  const [key, setKey] = useState(0);
  remount = () => setKey((value) => value + 1);
  return <Dashboard key={key} />;
}
