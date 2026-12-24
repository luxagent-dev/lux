import { pageMetadata, readPage, section } from "../../../content";
import { GuidePage } from "../../../guide-page";
import { Prose } from "../../../prose";
import { TraceDemo, type Trace } from "../../../trace-demo";

export const metadata = pageMetadata("guides/test-mcp-server");

export default function TestMcpServerPage() {
  const page = readPage("guides/test-mcp-server");
  return (
    <GuidePage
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
