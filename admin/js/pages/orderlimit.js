import { db, doc, onSnapshot, setDoc } from "../fb.js";
import { $, esc, toast, errMsg, busy } from "../ui.js";

// The most items (all quantities added up) a customer can have in one order. Firestore: settings/orderLimit, field
// maxItemsPerOrder. 0 or missing means no limit, which is the default. The app reads it live (cart, checkout) and the
// server rules check it when an order is created. Same page as the Android app's "Order limit" screen.
const ref = () => doc(db, "settings", "orderLimit");

export function render(view) {
  let filled = false;
  let saved = 0;

  view.innerHTML = `
    <div class="ph"><h1>Order limit</h1></div>
    <p class="hint" style="margin:-8px 0 16px;max-width:640px">The most items a customer can have in one order. All quantities are added up (3 atta and 2 oil make 5 items). Changes apply to new additions and new orders straight away; orders already placed are not affected.</p>
    <div id="body"><div class="loading">Loading…</div></div>`;

  function draw() {
    $("#body", view).innerHTML = `
      <div class="card" style="max-width:640px;margin-bottom:16px">
        <h2 style="font-size:17px;margin:0 0 12px">Max items per order</h2>
        <div style="display:flex;align-items:center;gap:8px">
          <button class="chip" type="button" data-step="-1" aria-label="One less" style="font-size:20px;line-height:1;padding:6px 14px">−</button>
          <input class="in" id="lim" inputmode="numeric" maxlength="4" value="${esc(saved)}" aria-label="Max items per order" style="width:96px;text-align:center;font-size:20px;font-weight:700">
          <button class="chip" type="button" data-step="1" aria-label="One more" style="font-size:20px;line-height:1;padding:6px 14px">+</button>
        </div>
        <div class="chips" style="margin-top:12px">${[3, 5, 10, 20].map((n) => `<button type="button" class="chip" data-v="${n}">${n}</button>`).join("")}<button type="button" class="chip" data-v="0">No limit</button></div>
        <div id="preview" style="font-weight:700;margin-top:14px;font-size:14px"></div>
        <div class="hint" id="now" style="margin-top:4px"></div>
      </div>
      <p class="err-line" id="lerr" role="alert"></p>
      <button class="btn" id="save" type="button"><i class="ti ti-device-floppy"></i> Save</button>`;
    renderPreview();
  }

  const typed = () => {
    const s = ($("#lim", view).value || "").trim();
    return s === "" || !/^\d+$/.test(s) ? null : Number(s);
  };

  function renderPreview() {
    const v = typed();
    $("#preview", view).textContent =
      v == null ? "" : v <= 0 ? "No limit. Customers can order any number of items." : `A customer can order at most ${v} items in one order.`;
    $("#now", view).textContent = `Saved now: ${saved > 0 ? saved : "No limit"}`;
  }

  view.addEventListener("input", (e) => {
    if (e.target.matches("#lim")) renderPreview();
  });

  view.addEventListener("click", (e) => {
    const step = e.target.closest("[data-step]");
    const quick = e.target.closest("[data-v]");
    if (step) {
      $("#lim", view).value = Math.max(0, (typed() || 0) + Number(step.dataset.step));
      renderPreview();
      return;
    }
    if (quick) {
      $("#lim", view).value = quick.dataset.v;
      renderPreview();
      return;
    }
    const btn = e.target.closest("#save");
    if (!btn) return;
    busy(btn, async () => {
      const err = $("#lerr", view);
      err.textContent = "";
      const v = typed();
      if (v == null) {
        err.textContent = "Enter a number (0 means no limit).";
        return;
      }
      try {
        await setDoc(ref(), { maxItemsPerOrder: v }, { merge: true });
        saved = v;
        renderPreview();
        toast("Order limit saved");
      } catch (e2) {
        err.textContent = errMsg(e2);
      }
    });
  });

  // Fill the form once; later live updates must not overwrite what the admin is typing.
  const unsub = onSnapshot(
    ref(),
    (s) => {
      saved = s.exists() ? Math.max(0, Math.trunc(Number(s.data().maxItemsPerOrder) || 0)) : 0;
      if (filled) {
        renderPreview();
        return;
      }
      filled = true;
      draw();
    },
    (err) => {
      $("#body", view).innerHTML = `<div class="empty"><i class="ti ti-alert-triangle"></i>${esc(errMsg(err))}</div>`;
    }
  );
  return () => unsub();
}
