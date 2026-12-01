// A site groups HTTP/HTTPS and www aliases, keeping other subdomains and ports.
export function siteHost(host: string) {
  return host
    .trim()
    .toLowerCase()
    .replace(/^www\./, "");
}

export function projectSite(origin: string) {
  return siteHost(new URL(origin).host);
}

export function siteOrigins(site: string) {
  const host = siteHost(site);
  return ["http:", "https:"].flatMap((protocol) => [
    `${protocol}//${host}`,
    `${protocol}//www.${host}`,
  ]);
}
