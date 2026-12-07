"use client";
import dynamic from "next/dynamic";
const Preview = dynamic(() => import("../preview-runtime.tsx"), { ssr: false });
export default function PreviewClient() {
  return <Preview />;
}
