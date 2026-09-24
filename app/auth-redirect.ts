export function safeAuthRedirect(value: string | string[] | undefined) {
  if (
    typeof value !== "string" ||
    value.length > 2048 ||
    !value.startsWith("/") ||
    value.startsWith("//") ||
    value.includes("\\")
  )
    return "/";
  try {
    const url = new URL(value, "https://lux.invalid");
    return url.origin === "https://lux.invalid" ? value : "/";
  } catch {
    return "/";
  }
}

export function authUrl(path: string, redirectUrl: string) {
  return `${path}?redirect_url=${encodeURIComponent(redirectUrl)}`;
}
