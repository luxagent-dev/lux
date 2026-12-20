import { createServer } from "node:http";

// A small shop to test. With gift wrap selected, the total leaves out the $5
// until fixed is set.
const STYLE = `*{box-sizing:border-box;margin:0}
body{font:15px/1.5 -apple-system,"Segoe UI",sans-serif;background:#f7f4ee;color:#25221d}
header{height:64px;display:flex;align-items:center;justify-content:space-between;padding:0 72px;border-bottom:1px solid #e6dfd2;font-size:20px;font-weight:500}
header span{font-size:15px;font-weight:400;color:#766e61}
main{display:grid;grid-template-columns:1fr 420px;gap:72px;padding:36px 72px}
h1{font-size:26px;font-weight:500;margin-bottom:20px}
.field{margin-bottom:14px;color:#766e61;font-size:13px}
.field b{display:block;font-weight:400;font-size:15px;color:#25221d;background:#fff;border:1px solid #ddd5c6;border-radius:8px;padding:10px 14px;margin-top:6px}
.sum{background:#fff;border:1px solid #e6dfd2;border-radius:14px;padding:24px 28px;align-self:start}
.item{display:flex;gap:16px;align-items:center;padding-bottom:18px;border-bottom:1px solid #eee8dc}
.mug{width:64px;height:64px;border-radius:10px;background:#ece4d5;position:relative}
.mug:before{content:"";position:absolute;left:15px;top:18px;width:27px;height:30px;border-radius:3px 3px 9px 9px;background:linear-gradient(90deg,#3d6b5b,#5b8a78)}
.mug:after{content:"";position:absolute;left:40px;top:23px;width:11px;height:15px;border:4px solid #4a7868;border-left:0;border-radius:0 9px 9px 0}
.row{display:flex;justify-content:space-between;padding:8px 0}
#gift{display:flex;gap:12px;align-items:center;margin:16px 0 8px;padding:12px 14px;border:1px solid #ddd5c6;border-radius:10px;cursor:pointer}
#gift input{width:18px;height:18px;accent-color:#2f6653}
#gift:has(:checked){border-color:#2f6653}
#total{font-size:19px;font-weight:500;border-top:1px solid #eee8dc;margin-top:6px;padding:14px 0}
button{width:100%;border:0;border-radius:10px;background:#2f6653;color:#fff;font:500 15px -apple-system,sans-serif;padding:14px;cursor:pointer}
.product{grid-template-columns:520px 1fr;gap:64px}
.photo{height:480px;border-radius:18px;background:#ece4d5;display:grid;place-items:center}
.photo .mug{transform:scale(5);background:none}
@media(max-width:700px){header{padding:0 20px}main,.product{display:block;padding:24px 20px}.photo{height:340px;margin-bottom:24px}.sum{margin-top:24px}}`;

export async function shop() {
  const state = { fixed: false };
  const server = createServer((req, res) => {
    const product = `<main class="product"><div class="photo"><div class="mug"></div></div><div><h1>Stoneware mug</h1><p style="font-size:19px;margin-bottom:20px">$40.00</p><p style="color:#766e61;margin-bottom:24px">Hand-thrown stoneware with a deep green glaze. Holds 350 ml.</p><p id="delivery" style="margin-bottom:24px">Arrives Tuesday, June 9</p><button id="add" onclick="location.href='/checkout'">Add to cart</button></div></main>`;
    const checkout = `<main><div><h1>Checkout</h1>${[
      ["Email", "sam@example.com"],
      ["Full name", "Sam Rivera"],
      ["Address", "18 Harbor Lane"],
      ["City", "Portland"],
    ]
      .map(
        ([label, value]) => `<div class="field">${label}<b>${value}</b></div>`,
      )
      .join(
        "",
      )}</div><div class="sum"><div class="item"><div class="mug"></div><div style="flex:1">Stoneware mug</div>$40.00</div><label id="gift"><input type="checkbox"><span style="flex:1">Gift wrap</span>$5.00</label><div class="row"><span>Mug</span><span>$40.00</span></div><div class="row" id="wrap" hidden style="display:none"><span>Gift wrap</span><span>$5.00</span></div><div class="row" id="total"><span>Total</span><span>$40.00</span></div><button>Place order</button></div></main><script>
document.querySelector("#gift input").onchange=(event)=>{const on=event.target.checked;document.querySelector("#wrap").style.display=on?"flex":"none";document.querySelector("#total span:last-child").textContent=on&&${state.fixed}?"$45.00":"$40.00"}</script>`;
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(
      `<!doctype html><meta name="viewport" content="width=device-width"><title>Acme shop</title><style>${STYLE}</style><header>Acme shop<span>Cart (1)</span></header>${req.url === "/checkout" ? checkout : product}`,
    );
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as { port: number };
  return {
    state,
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise((done) => server.close(done)),
  };
}
