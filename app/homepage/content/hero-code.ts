/*
 * The code the hero flies over. Each bug is real and each fix is right in its language, so read a
 * change here as you would read a pull request. "<" marks lines that are wrong, and the ">" after
 * them the lines that take their places, one for one, so nothing else on the floor moves. A line that
 * a fix adds has an empty "<", and one that it takes out an empty ">". A line must be at most 48
 * characters.
 */

/** In the order Lux finds them, and each one with the files it is in. */
export const BUGS = [
  // Two people can buy the last one: both read the stock before either of them lowers it. And if the
  // server stops between the two writes, the item is gone without an order.
  [
    `
# shop/orders/place.py

async def place_order(user: User, item_id: int):
    await user.require_address()

<    db = await connect()
<    item = await db.items.get(item_id)
<    if item.stock < 1:
<        raise SoldOut(item)
<    await db.items.take(item_id, 1)
<    order = await db.orders.add(user, item)
>    async with transaction() as db:
>        item = await db.items.lock(item_id)
>        if item.stock < 1:
>            raise SoldOut(item)
>        await db.items.take(item_id, 1)
>        order = await db.orders.add(user, item)

    await mail.send_receipt(user, order)
    return order`,
  ],
  // A coupon that was used once still works, as often as anyone likes.
  [
    `
// accounts/CouponService.java

@Transactional
public Order redeem(User user, String code) {
<  var coupon = coupons.find(code);
>  var coupon = coupons.lock(code);
  if (coupon == null) throw new NoSuchCoupon();
<
>  if (coupon.isUsed()) throw new CouponUsed();
  var order = orders.open(user);
  log.info("coupon {} for {}", code, user.id());
<  order.setDiscount(coupon.percent());
>  order.setDiscount(coupon.use());
  return orders.save(order);
}`,
  ],
  // The browser sends the price, and the server charges it: anyone could pay one cent.
  [
    `
// website/checkout/pay.ts

export async function pay(cart: Cart) {
  track("checkout_started", cart.id)
<  const total = sum(cart.items)
>
  setStatus("paying")
<  const order = { id: cart.id, total }
>  const order = { id: cart.id }
  const reply = await post("/charge", order)
<
>  if (!reply.ok) throw new PaymentFailed()
  clearCart(cart)
  return reply.json()
}`,
    `
// payments/charge.go

func Charge(ctx Context, req Request) error {
<  total := req.Total
<  if total <= 0 {
>  cart, err := carts.Find(ctx.User, req.ID)
>  if err != nil || cart.Total <= 0 {
    return ErrBadCart
  }
<  return stripe.Charge(ctx.User, total)
>  return stripe.Charge(ctx.User, cart.Total)
}`,
  ],
  // The editor closes and says the note is saved before it is. When saving fails, the note is lost.
  [
    `
// iphone/EditorView.swift

func closeEditor() async {
  let note = editor.note
<  Task { try await api.save(note) }
<  editor.status = .saved
<
>  do { try await api.save(note) } catch {
>    return editor.show(error)
>  }
  editor.close()
}`,
  ],
  // When the other server is down, this asks it again without a break and never stops.
  [
    `
# server/events/send.py

async def send(event: Event) -> Reply:
<    while True:
<        log.info("sending", event.id)
>    for wait in (0, 5, 30):
>        await sleep(wait)
        reply = await http.post(URL, event)
        if reply.ok:
            return reply
<
>    raise SendFailed(event)`,
  ],
];

/** The same bugs in 2 to 4 lines. A phone has room for one file, so they come one after the other. */
export const SHORT_BUGS: typeof BUGS = [
  [
    `
# shop/orders/place.py

async def place_order(user: User, item_id: int):
<    db = await connect()
<    item = await db.items.get(item_id)
<    await item.take(1)
<    order = await db.orders.add(user, item)
>    async with transaction() as db:
>        item = await db.items.lock(item_id)
>        await item.take(1)
>        order = await db.orders.add(user, item)

    await mail.send_receipt(user, order)
    return order`,
  ],
  [
    `
// accounts/CouponService.java

@Transactional
public Order redeem(User user, String code) {
<  var coupon = coupons.find(code);
>  var coupon = coupons.lock(code);
  if (coupon == null) throw new NoSuchCoupon();
<
<  return orders.open(user, coupon.percent());
>  if (coupon.isUsed()) throw new CouponUsed();
>  return orders.open(user, coupon.use());
}`,
  ],
  [
    `
// website/checkout/pay.ts

export async function pay({ id, items }: Cart) {
  setStatus("paying")
<  const order = { id, total: sum(items) }
>  const order = { id }
  const reply = await post("/charge", order)
<
>  if (!reply.ok) throw new PaymentFailed()
  return reply.json()
}`,
    `
// payments/charge.go

func Charge(ctx Context, req Request) error {
<  total := req.Total
<  if total <= 0 {
>  total, err := carts.Total(ctx.User, req.ID)
>  if err != nil || total <= 0 {
    return ErrBadCart
  }
  return stripe.Charge(ctx.User, total)
}`,
  ],
  [
    `
// iphone/EditorView.swift

func closeEditor() async {
  let note = editor.note
<  Task { try await api.save(note) }
<  editor.status = .saved
<
>  do { try await api.save(note) } catch {
>    return editor.show(error)
>  }
  editor.close()
}`,
  ],
  [
    `
# server/events/send.py

async def send(event: Event):
<    while True:
<        if await post(event):
>    for wait in (0, 5, 30):
>        if await post(event, after=wait):
            return
<
>    raise SendFailed(event)`,
  ],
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
kubectl set image deploy/api api=server:$version
kubectl rollout status deploy/api`,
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
  `
// android/Checkout.kt

suspend fun pay(cart: Cart) {
  button.isEnabled = false
  val receipt = api.charge(cart.id)
  show(receipt)
}`,
  `
# tests/test_charge.py

async def test_charges_the_order(shop, buyer):
    order = await shop.order(total_cents=4900)
    await buyer.charge(id=order.id)
    assert shop.last_charge == 4900`,
  `
// mac/EditorWindow.swift

func closeEditor() async throws {
  guard draft != old else { return close() }
  try await api.save(draft, over: old)
  close()
}`,
  `
// iphone/SaveNote.swift

func save(_ note: Note) async throws -> Note {
  guard canEdit(note) else { throw Denied() }

  let old = try await api.fetchLatest(note.id)
  let new = old.combining(note.edits)
  let saved = try await api.save(new, over: old)

  await MainActor.run {
    status = .saved
    editor.show(saved)
  }
  return saved
}`,
  `
-- database/buy_ticket.sql

CREATE FUNCTION buy_ticket(event int, buyer int)
RETURNS int AS $$
  UPDATE seats SET owner = buyer
  WHERE id = (
    SELECT id FROM seats
    WHERE event_id = event AND owner IS NULL
    ORDER BY number LIMIT 1
    FOR UPDATE SKIP LOCKED
  )
  RETURNING number;
$$ LANGUAGE sql;`,
  `
// accounts/ResetPassword.java

public User reset(String token, String pass) {
  if (isWeak(pass)) throw new WeakPassword();

  var link = links.consumeOnce(token);
  if (link == null) throw new LinkExpired();

  var user = users.get(link.userId());
  user.setPassword(hash(pass));
  users.save(user);
  sessions.signOutEverywhere(user);
  return user;
}`,
  `
// website/invoices/get.ts

export async function getInvoice(req: Request) {
  const user = await requireUser(req)
  const { id } = req.params
  const found = await db.invoices.find(id)

  if (found?.teamId !== user.teamId) {
    log.warn("blocked invoice", user.id, id)
    return notFound()
  }
  const lines = await db.lineItems.of(id)
  return json({ invoice: found, lines })
}`,
];
