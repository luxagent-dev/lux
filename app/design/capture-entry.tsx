// Build-time entry for the same component rendered at /design/preview.
import "../../web/style.css";
import { createRoot } from "react-dom/client";
import DesignPreview from "./preview-runtime.tsx";
createRoot(document.getElementById("root")!).render(<DesignPreview />);
