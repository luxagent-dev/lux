/*
 * The code the hero flies over. Each bug is real and each fix is right in its language, so read a
 * change here as you would read a pull request. "<" marks a line Lux deletes and ">" the line it
 * types in its place; an empty "<" is where a comment goes. There must be as many of one as of the
 * other. A line must be at most 48 characters.
 */

/** In the order Lux finds them. A bug in two files has them side by side. */
export const BUGS = [
  // The browser sends the price, and the server charges it: anyone could pay one cent.
  `
# server/billing/charge.py

@app.post("/charge")
async def charge(payment: Payment, user: User):
    order = await user.orders.get(payment.id)
    if order.paid:
        return order.receipt
<
<    amount = payment.price
>    # Charge what the order costs
>    amount = order.total_cents
    receipt = await stripe.charge(
        customer=user.stripe_id,
        amount=amount, currency="usd",
        idempotency_key=order.id,
    )
    return await order.mark_paid(receipt)
====
// website/checkout/pay.ts

export async function pay(cart: Cart) {
  const { id, items } = cart
  const total = items.reduce(addUp, 0)
  track("checkout_started", { total })
  setStatus("paying")
<
<  const body = { id, price: total }
>  // The server looks up the price
>  const body = { id }
  const response = await post("/charge", body)
  if (!response.ok) throw new PaymentFailed()

  clearCart(cart)
  return response.json()
}`,
  // Any signature is accepted, and a payment that can't be saved is answered with "OK".
  `
// payments/webhook.go

func (s *Server) Webhook(c echo.Context) error {
  req := c.Request()
  body, _ := io.ReadAll(req.Body)
  sig := req.Header.Get("Signature")
<
<  if sig == "" {
>  // Ignore fake payment messages
>  if !verify(body, sig, s.secret) {
    return c.NoContent(401)
  }
  event := parse(body)
<  s.orders.MarkPaid(event.OrderID)
<  return nil
>  // On an error, the message is sent again
>  return s.orders.MarkPaid(event.OrderID)
}`,
  // An old link still works, and whoever stole the account stays signed in.
  `
// accounts/ResetPassword.java

public User reset(String token, String pass) {
  if (isWeak(pass)) throw new WeakPassword();
<
<  var link = links.find(token);
>  // A reset link works once, for one hour
>  var link = links.useOnce(token, ONE_HOUR);
  if (link == null) throw new LinkExpired();

  var user = users.get(link.userId());
  user.setPassword(hash(pass));
  users.save(user);
<  sessions.refresh(user);
>  sessions.signOutEverywhere(user);
  return user;
}`,
  // Two buyers at once read the same free seat, and the second one takes it from the first.
  `
-- database/buy_ticket.sql

CREATE FUNCTION buy_ticket(event int, buyer int)
RETURNS int AS $$
  UPDATE seats SET owner = buyer
  WHERE id = (
    SELECT id FROM seats
    WHERE event_id = event AND owner IS NULL
<
<
<    ORDER BY number LIMIT 1
>    -- Two people can't buy the last seat
>    ORDER BY number LIMIT 1
>    FOR UPDATE SKIP LOCKED
  )
  RETURNING number;
$$ LANGUAGE sql;`,
  // The edits go on top of an old copy. The save is refused if the note changed since it was read.
  `
// iphone/SaveNote.swift

func save(_ note: Note) async throws -> Note {
  guard canEdit(note) else { throw Denied() }
<
<  let old = note.original
<  let new = old.replacing(note.edits)
<  let saved = try await api.save(new)
>  // Don't overwrite a teammate's edits
>  let old = try await api.fetch(note.id)
>  let new = old.merging(note.edits)
>  let saved = try await api.save(new, over: old)

  await MainActor.run {
    status = .saved
    editor.show(saved)
  }
  return saved
}`,
  // Anyone signed in can read any invoice by its number.
  `
// website/invoices/get.ts

export async function getInvoice(req: Request) {
  const user = await requireUser(req)
  const { id } = req.params
  const found = await db.invoices.find(id)
<
<  if (!found) {
<    log.info("missing invoice", id)
>  // Only show people their team's invoices
>  if (!found || found.teamId !== user.teamId) {
>    log.warn("blocked invoice", user.id, id)
    return notFound()
  }
  const lines = await db.lineItems.of(id)
  return json({ invoice: found, lines })
}`,
];

/** The same six, cut to the lines around the bug. A phone has room for one file, so they come one after the other. */
export const SHORT_BUGS = [
  `
// website/checkout/pay.ts
<
<  const body = { id, price: total }
>  // The server looks up the price
>  const body = { id }
  const response = await post("/charge", body)

# server/billing/charge.py
    order = await user.orders.get(payment.id)
<
<    amount = payment.price
>    # Charge what the order costs
>    amount = order.total_cents
    receipt = await stripe.charge(
        customer=user.stripe_id, amount=amount,`,
  `
// payments/webhook.go
  sig := req.Header.Get("Signature")
<
<  if sig == "" {
>  // Ignore fake payment messages
>  if !verify(body, sig, s.secret) {
    return c.NoContent(401)
  }
  event := parse(body)
<  s.orders.MarkPaid(event.OrderID)
<  return nil
>  // On an error, the message is sent again
>  return s.orders.MarkPaid(event.OrderID)
}`,
  `
// accounts/ResetPassword.java
<
<  var link = links.find(token);
>  // A reset link works once, for one hour
>  var link = links.useOnce(token, ONE_HOUR);
  if (link == null) throw new LinkExpired();
  var user = users.get(link.userId());
  user.setPassword(hash(pass));
  users.save(user);
<  sessions.refresh(user);
>  sessions.signOutEverywhere(user);
  return user;`,
  `
-- database/buy_ticket.sql
  UPDATE seats SET owner = buyer
  WHERE id = (
    SELECT id FROM seats
    WHERE event_id = event AND owner IS NULL
<
<
<    ORDER BY number LIMIT 1
>    -- Two people can't buy the last seat
>    ORDER BY number LIMIT 1
>    FOR UPDATE SKIP LOCKED
  )`,
  `
// iphone/SaveNote.swift
  guard canEdit(note) else { throw Denied() }
<
<  let old = note.original
<  let new = old.replacing(note.edits)
<  let saved = try await api.save(new)
>  // Don't overwrite a teammate's edits
>  let old = try await api.fetch(note.id)
>  let new = old.merging(note.edits)
>  let saved = try await api.save(new, over: old)
  await editor.show(saved)
  return saved`,
  `
// website/invoices/get.ts
  const { id } = req.params
  const found = await db.invoices.find(id)
<
<  if (!found) {
<    log.info("missing invoice", id)
>  // Only show people their team's invoices
>  if (!found || found.teamId !== user.teamId) {
>    log.warn("blocked invoice", user.id, id)
    return notFound()
  }
  const lines = await db.lineItems.of(id)`,
];

/** Code with nothing wrong in it, for everywhere else. */
export const HEALTHY = [
  `
# server/search/products.py

def search(text: str, limit: int = 20):
    words = text.lower().split()
    return [
        product for product in catalog.all()
        if product.matches(words)
    ][:limit]`,
  `
// payments/retry.go

func Retry(times int, job func() error) error {
  var err error
  for i := 0; i < times; i++ {
    if err = job(); err == nil {
      return nil
    }
    time.Sleep(backoff(i))
  }
  return err
}`,
  `
-- database/monthly_sales.sql

CREATE VIEW monthly_sales AS
SELECT date_trunc('month', paid_at) AS month,
       count(*) AS orders,
       sum(total) AS revenue
FROM orders
WHERE paid_at IS NOT NULL
GROUP BY month
ORDER BY month DESC;`,
  `
// iphone/CartView.swift

struct CartView: View {
  @State var cart: Cart
  var body: some View {
    List($cart.items) { $item in
      Text(item.name)
      Stepper("Quantity", value: $item.count)
    }
    Button("Pay", action: cart.pay)
  }
}`,
  `
/* website/styles/button.css */

.button {
  height: 44px;
  padding: 0 20px;
  border-radius: 999px;
  transition: background 150ms;
}`,
  `
# deploy/server.yaml

service: server
replicas: 3
health: /healthy
resources:
  memory: 512Mi
  cpu: 250m
secrets:
  - STRIPE_KEY
  - DATABASE_URL`,
  `
// accounts/InviteService.java

public Invite invite(Team team, String email) {
  var invite = new Invite(team.id(), email);
  invites.save(invite);
  mailer.send(email, "You're invited", invite);
  return invite;
}`,
  `
# server/emails/welcome.py

async def send_welcome(user: User):
    body = render("welcome.html", user=user)
    await mail.send(
        to=user.email,
        subject="Welcome",
        body=body,
    )`,
  `
// website/hooks/useDelay.ts

export function useDelay<T>(value: T, ms = 99) {
  const [current, set] = useState(value)
  useEffect(() => {
    const id = setTimeout(() => set(value), ms)
    return () => clearTimeout(id)
  }, [value, ms])
  return current
}`,
  `
// payments/currency.go

func Format(cents int64, code string) string {
  sign := symbols[code]
  a, b := cents/100, cents%100
  return fmt.Sprintf("%s%d.%02d", sign, a, b)
}`,
  `
-- database/orders.sql

CREATE TABLE orders (
  id        bigint PRIMARY KEY,
  user_id   bigint REFERENCES users,
  total     integer NOT NULL,
  paid_at   timestamptz,
  created   timestamptz DEFAULT now()
);`,
  `
# scripts/deploy.sh

set -euo pipefail
version=$(git rev-parse --short HEAD)
docker build -t server:$version .
docker push server:$version
kubectl set image deploy/server app=server:$version
kubectl rollout status deploy/server`,
  `
// accounts/RateLimiter.java

public synchronized boolean allow(String user) {
  var bucket = buckets.get(user);
  bucket.refill(clock.now());
  if (bucket.tokens() < 1) return false;
  bucket.take(1);
  return true;
}`,
  `
// website/api/upload.ts

export async function upload(file: File) {
  const image = await resize(file, 1024)
  const url = await storage.put(image)
  await db.images.create({ url })
  return url
}`,
  `
# server/jobs/cleanup.py

@every(hours=24)
async def delete_old_exports():
    cutoff = now() - timedelta(days=30)
    old = await exports.before(cutoff)
    for export in old:
        await storage.delete(export.key)
        await export.delete()`,
  `
// iphone/Session.swift

final class Session: ObservableObject {
  @Published var user: User?
  @MainActor func restore() async {
    let token = Keychain.token
    user = try? await api.me(token)
  }
}`,
];
