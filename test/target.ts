import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

export async function createTarget(
  port = 0,
  login?: { username: string; password: string },
) {
  const accounts = new Map<string, { id: string; email: string }>();
  const requests: { path: string; method: string }[] = [];
  const server = createServer(async (req, res) => {
    const path = new URL(req.url || "/", "http://target").pathname;
    requests.push({ path, method: req.method || "GET" });
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (login && path === "/api/test-login" && req.method === "POST") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      let input;
      try {
        input = JSON.parse(raw);
      } catch {
        json(400, { error: "Invalid JSON" });
        return;
      }
      if (
        input.username !== login.username ||
        input.password !== login.password ||
        req.headers.authorization
      ) {
        json(401, { authenticated: false });
        return;
      }
      res.setHeader(
        "Set-Cookie",
        "session=test-login; HttpOnly; SameSite=Lax; Path=/",
      );
      json(200, { authenticated: true, echo: login.password });
      return;
    }
    if (path === "/api/page-status") {
      json(200, { ready: true });
      return;
    }
    if (path === "/login" || path === "/noisy-login") {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(
        `<!doctype html><html lang="en"><head><title>Test account</title><style>form{display:grid;gap:8px;max-width:320px}</style></head><body><h1>Sign in</h1><form id="login"><label for="email">Email</label><input id="email" name="email" type="email" required><label for="password">Password</label><input id="password" name="password" type="password" required><button type="submit">Sign in</button></form><p id="result" role="status"></p><script>document.querySelector('form').onsubmit=async e=>{e.preventDefault();const r=await fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:document.querySelector('#email').value,password:document.querySelector('#password').value})});document.querySelector('#result').textContent='Invalid credentials (HTTP '+r.status+')';};${path === "/noisy-login" ? "setTimeout(async()=>{for(let i=0;i<75;i++)await fetch('/api/page-status?n='+i)},500);" : ""}</script></body></html>`,
      );
      return;
    }
    if (path === "/redirect") {
      res.writeHead(302, { Location: "/outside" });
      res.end();
      return;
    }
    if (path === "/api/login" && req.method === "POST") {
      json(200, { authenticated: false, error: "Invalid credentials" });
      return;
    }
    if (path === "/api/uncertain" && req.method === "POST") {
      accounts.set("uncertain", {
        id: "uncertain",
        email: "test@example.test",
      });
      req.socket.destroy();
      return;
    }
    if (path === "/api/correct/login" && req.method === "POST") {
      json(401, { authenticated: false, error: "Invalid credentials" });
      return;
    }
    if (path === "/api/accounts" && req.method === "POST") {
      let raw = "";
      for await (const c of req) raw += c;
      let data: Record<string, unknown>;
      try {
        data = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        json(400, { error: "Invalid JSON" });
        return;
      }
      const id = typeof data.id === "string" ? data.id : randomUUID();
      const account = { id, email: String(data.email || `${id}@example.test`) };
      accounts.set(id, account);
      res.setHeader(
        "Set-Cookie",
        `session=${id}; HttpOnly; SameSite=Lax; Path=/`,
      );
      json(201, account);
      return;
    }
    if (path.startsWith("/api/accounts/")) {
      const id = decodeURIComponent(path.slice("/api/accounts/".length));
      if (req.method === "DELETE") {
        accounts.delete(id);
        json(200, { deleted: true });
        return;
      }
      json(
        accounts.has(id) ? 200 : 404,
        accounts.get(id) || { error: "Not found" },
      );
      return;
    }
    if (path === "/api/session") {
      json(req.headers.cookie ? 200 : 401, {
        authenticated: Boolean(req.headers.cookie),
      });
      return;
    }
    if (path === "/api/secret") {
      json(200, {
        password: "must-not-appear",
        access_token: "private-test-token",
      });
      return;
    }
    if (path === "/outside") {
      json(200, { private: "outside scope" });
      return;
    }
    json(404, { error: "Not found" });
  });
  await new Promise<void>((resolve) =>
    server.listen(port, "127.0.0.1", resolve),
  );
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("No target address");
  return {
    origin: `http://127.0.0.1:${address.port}`,
    accounts,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const target = await createTarget(3200);
  console.log(`Controlled test application: ${target.origin}`);
}
