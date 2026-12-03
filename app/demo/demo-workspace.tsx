"use client";

import dynamic from "next/dynamic";

// The demo patches fetch and image loading, so it only runs in the browser.
const DemoApp = dynamic(() => import("./demo-app.tsx"), { ssr: false });

export default function DemoWorkspace() {
  return <DemoApp />;
}
