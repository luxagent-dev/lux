import { createServer } from "node:http";
import { randomUUID } from "node:crypto";

// Disposable acceptance app. All records and identities disappear on shutdown.
export async function createCustomerTarget() {
  const login = {
    username: "customer@example.test",
    password: "disposable-acceptance-password",
  };
  const sessions = new Map<
    string,
    Map<string, { id: string; street: string; apartment: string }>
  >();
  let broken = true;
  const requests: { path: string; method: string; status: number }[] = [];
  const server = createServer(async (request, response) => {
    const path = new URL(request.url || "/", "http://target").pathname;
    const method = request.method || "GET";
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.on("finish", () => {
      if (requests.length === 1000) requests.shift();
      requests.push({ path, method, status: response.statusCode });
    });
    const send = (status: number, body?: unknown) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(body === undefined ? undefined : JSON.stringify(body));
    };
    const body = async () => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of request) {
        bytes += chunk.length;
        if (bytes > 16000) throw new Error("Request too large");
        chunks.push(chunk);
      }
      return JSON.parse(Buffer.concat(chunks).toString()) as Record<
        string,
        unknown
      >;
    };
    const token = request.headers.cookie
      ?.split(";")
      .map((value) => value.trim())
      .find((value) => value.startsWith("session="))
      ?.slice(8);
    const addresses = token ? sessions.get(token) : undefined;
    try {
      if (path === "/api/login" && method === "POST") {
        const input = await body();
        if (
          input.username !== login.username ||
          input.password !== login.password
        )
          return send(401, { error: "Invalid credentials." });
        if (sessions.size >= 100)
          return send(429, { error: "Session limit reached." });
        const id = randomUUID();
        sessions.set(id, new Map());
        response.setHeader(
          "Set-Cookie",
          `session=${id}; HttpOnly; SameSite=Strict; Path=/`,
        );
        return send(200, { authenticated: true });
      }
      if (path.startsWith("/api/")) {
        if (!addresses) return send(401, { error: "Sign in to continue." });
        if (path === "/api/session" && method === "GET")
          return send(200, { authenticated: true });
        if (path === "/api/addresses" && method === "GET")
          return send(200, [...addresses.values()]);
        if (path === "/api/addresses" && method === "POST") {
          const input = await body();
          if (
            typeof input.street !== "string" ||
            !input.street.trim() ||
            typeof input.apartment !== "string" ||
            input.street.length > 200 ||
            input.apartment.length > 100
          )
            return send(400, { error: "Enter a street and apartment." });
          if (addresses.size >= 20)
            return send(429, { error: "Address limit reached." });
          const address = {
            id: randomUUID(),
            street: input.street,
            apartment: broken ? "" : input.apartment,
          };
          addresses.set(address.id, address);
          return send(201, address);
        }
        const id = path.match(/^\/api\/addresses\/([a-f0-9-]{36})$/)?.[1];
        if (id && method === "GET")
          return addresses.has(id)
            ? send(200, addresses.get(id))
            : send(404, { error: "Address not found." });
        if (id && method === "DELETE") {
          addresses.delete(id);
          return send(204);
        }
        return send(404, { error: "Not found." });
      }
      if (method !== "GET" || path !== "/")
        return send(404, { error: "Not found." });
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(`<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Delivery addresses</title><style>body{font:13px -apple-system,BlinkMacSystemFont,"SF Pro Text",sans-serif;max-width:560px;margin:24px;padding:0 16px;color:#222;background:#fff}h1{font-size:24px;font-weight:500}h2{font-size:18px;font-weight:500}form{display:grid;gap:8px;max-width:320px}input,button{font:inherit;padding:8px}article{margin:16px 0}button{cursor:pointer}p{line-height:1.5}</style></head><body><h1>Delivery addresses</h1><section id="signin"><form id="login"><label for="username">Email</label><input id="username" name="username" type="email" autocomplete="username" required><label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required><button>Sign in</button></form></section><section id="account" hidden><p>Saved addresses keep street and apartment details after reloading.</p><form id="address"><label for="street">Street</label><input id="street" name="street" required><label for="apartment">Apartment</label><input id="apartment" name="apartment" required><button>Save address</button></form><h2>Saved addresses</h2><div id="addresses"></div></section><p id="status" role="status"></p><script>
const status=document.getElementById('status');
async function call(path,method='GET',body){const r=await fetch(path,{method,headers:body?{'Content-Type':'application/json'}:{},body:body?JSON.stringify(body):undefined});if(!r.ok)throw Error((await r.json()).error);return r.status===204?null:r.json()}
async function load(){const items=await call('/api/addresses');document.getElementById('addresses').replaceChildren(...items.map(item=>{const article=document.createElement('article');const text=document.createElement('p');text.textContent=item.street+' — Apartment: '+(item.apartment||'None');const button=document.createElement('button');button.textContent='Delete address';button.onclick=async()=>{await call('/api/addresses/'+item.id,'DELETE');await load()};article.append(text,button);return article}));document.getElementById('signin').hidden=true;document.getElementById('account').hidden=false}
document.getElementById('login').onsubmit=async e=>{e.preventDefault();try{await call('/api/login','POST',{username:document.getElementById('username').value,password:document.getElementById('password').value});status.textContent='';await load()}catch(error){status.textContent=error.message}};
document.getElementById('address').onsubmit=async e=>{e.preventDefault();try{await call('/api/addresses','POST',{street:document.getElementById('street').value,apartment:document.getElementById('apartment').value});await load();status.textContent='Address saved.'}catch(error){status.textContent=error.message}};
call('/api/session').then(load).catch(()=>{});
</script></body></html>`);
    } catch {
      send(400, { error: "Invalid request." });
    }
  });
  server.requestTimeout = 10000;
  server.headersTimeout = 10000;
  server.maxConnections = 20;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Target did not start.");
  return {
    origin: `http://127.0.0.1:${address.port}`,
    login,
    requests,
    setBug: (value: boolean) => {
      broken = value;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        sessions.clear();
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}
