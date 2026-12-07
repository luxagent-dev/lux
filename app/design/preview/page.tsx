import PreviewClient from "./client.tsx";
export const metadata = {
  title: "Lux screen preview",
  robots: { index: false, follow: false },
};
export default function PreviewPage() {
  return <PreviewClient />;
}
