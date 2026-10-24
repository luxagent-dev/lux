// Recording-only input markers, reused from the review capture helper.
export function actionMarkersInit() {
  window.__reviewActions?.controller.abort();
  document.getElementById("review-action-markers")?.remove();
  const controller = new AbortController();
  const host = document.createElement("div");
  host.id = "review-action-markers";
  host.setAttribute("aria-hidden", "true");
  host.style.cssText =
    "position:fixed;inset:0;pointer-events:none;z-index:2147483647;";
  const shadow = host.attachShadow({ mode: "open" });
  shadow.innerHTML = `<style>
      *{box-sizing:border-box;pointer-events:none}
      .cursor{position:absolute;width:16px;height:16px;border:2px solid #111;border-radius:50%;background:white;transform:translate(-50%,-50%);box-shadow:0 0 0 1px white;display:none}
      .ring{position:absolute;width:56px;height:56px;border:3px solid #ffce62;border-radius:50%;transform:translate(-50%,-50%);animation:click-ring .9s ease-out forwards}
      .badge{position:absolute;top:24px;right:24px;max-width:calc(100% - 48px);padding:12px 20px;border:2px solid #ffce62;border-radius:8px;background:#151616;color:#fff;font:500 24px -apple-system,BlinkMacSystemFont,Arial,sans-serif;box-shadow:0 4px 16px #0008;display:none}
      @keyframes click-ring{from{opacity:1;scale:.7}to{opacity:0;scale:1.5}}
    </style><div class="cursor"></div><div class="badge"></div>`;
  document.documentElement.append(host);
  const events = [],
    cursor = shadow.querySelector(".cursor"),
    badge = shadow.querySelector(".badge");
  let timer;
  const log = (event) => events.push({ ...event, at: Date.now() });
  const show = (text) => {
    badge.textContent = text;
    badge.style.display = "block";
    clearTimeout(timer);
    timer = setTimeout(() => (badge.style.display = "none"), 1500);
  };
  document.addEventListener(
    "pointermove",
    (event) => {
      cursor.style.display = "block";
      cursor.style.left = event.clientX + "px";
      cursor.style.top = event.clientY + "px";
    },
    { capture: true, signal: controller.signal },
  );
  document.addEventListener(
    "pointerdown",
    (event) => {
      const target = event.target.closest(
        "button,a,input,select,textarea,[role=button]",
      );
      const label =
        target?.getAttribute("aria-label") ||
        target?.textContent?.trim() ||
        "page";
      const ring = document.createElement("div");
      ring.className = "ring";
      ring.style.left = event.clientX + "px";
      ring.style.top = event.clientY + "px";
      shadow.append(ring);
      ring.addEventListener("animationend", () => ring.remove(), {
        once: true,
      });
      show("Click: " + label);
      log({
        type: "click",
        x: event.clientX,
        y: event.clientY,
        button: event.button,
        label,
        trusted: event.isTrusted,
      });
    },
    { capture: true, signal: controller.signal },
  );
  document.addEventListener(
    "keydown",
    (event) => {
      // Show shortcuts and control keys. Do not record typed text or clipboard data.
      if (
        ["Meta", "Control", "Alt", "Shift"].includes(event.key) ||
        event.repeat
      )
        return;
      const control = [
        "Enter",
        "Escape",
        "Tab",
        "Backspace",
        "Delete",
        "ArrowUp",
        "ArrowDown",
        "ArrowLeft",
        "ArrowRight",
        "Home",
        "End",
        "PageUp",
        "PageDown",
        " ",
      ].includes(event.key);
      if (!event.metaKey && !event.ctrlKey && !event.altKey && !control) return;
      const key =
        event.key === " "
          ? "Space"
          : event.key.length === 1
            ? event.key.toUpperCase()
            : event.key;
      const label = [
        event.metaKey ? "Cmd" : null,
        event.ctrlKey ? "Ctrl" : null,
        event.altKey ? "Alt" : null,
        event.shiftKey ? "Shift" : null,
        key,
      ]
        .filter(Boolean)
        .join("+");
      show(label);
      log({ type: "key", label, trusted: event.isTrusted });
    },
    { capture: true, signal: controller.signal },
  );
  window.__reviewActions = { host, events, controller };
}
