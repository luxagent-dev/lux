import type { Metadata } from "next";
import DemoWorkspace from "./demo-workspace.tsx";

export const metadata: Metadata = {
  title: "Lux demo workspace",
  robots: { index: false, follow: false },
};

export default function DemoPage() {
  return <DemoWorkspace />;
}
