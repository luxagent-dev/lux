import { screens, devices, previewUrl } from "../screens.ts";
export const dynamic = "force-static";
export function GET() {
  return Response.json({
    screens: screens.map((screen) => ({
      ...screen,
      href: `/design?screen=${screen.id}`,
      preview: previewUrl(screen.id, "light"),
    })),
    devices,
  });
}
