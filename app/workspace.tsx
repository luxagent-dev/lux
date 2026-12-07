"use client";

import dynamic from "next/dynamic";
import type { ComponentProps } from "react";

const WorkspaceView = dynamic(() => import("./workspace-view"));
export const WorkspaceLoading = dynamic(() =>
  import("./workspace-view").then((module) => module.WorkspaceLoading),
);

export default function Workspace(props: ComponentProps<typeof WorkspaceView>) {
  return <WorkspaceView {...props} />;
}
