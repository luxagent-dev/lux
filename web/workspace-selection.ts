export function selectWorkspace(owner: string, personal = false) {
  document.cookie = `lux_workspace=${personal ? "" : owner}; Path=/; SameSite=Lax; ${location.protocol === "https:" ? "Secure; " : ""}${personal ? "Max-Age=0" : "Max-Age=2592000"}`;
  history.replaceState(null, "", "/#agents");
  location.reload();
}
