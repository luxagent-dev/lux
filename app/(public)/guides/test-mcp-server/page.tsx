import { pageMetadata, readPage, section } from "../../../content";
import { GuidePage } from "../../../homepage/reading/guide-page";
import { Prose } from "../../../homepage/reading/prose";
import { TraceDemo, type Trace } from "../../../homepage/reading/trace-demo";

export const metadata = pageMetadata("guides/test-mcp-server");

export default function TestMcpServerPage() {
  const page = readPage("guides/test-mcp-server");
  return (
    <GuidePage
      path="guides/test-mcp-server"
      page={page}
      demos={{
        "Try one": (
          <>
            <Prose>{`## Try one\n\n${section(page, "Try one")}`}</Prose>
            <TraceDemo trace={page.data.trace as Trace} />
          </>
        ),
      }}
    />
  );
}
