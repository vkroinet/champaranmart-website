import { db, doc, onSnapshot, setDoc } from "../fb.js";
import { $, esc, toast, errMsg, busy } from "../ui.js";

// Same defaults as the app (FeeSettings.kt). They apply until the admin saves their own.
const DEFAULTS = { deliveryFee: 25, freeDeliveryAbove: 99, handlingFee: 5, expressFee: 30, expressEnabled: true, pickupEnabled: true, pickupFee: 0, heavyEnabled: true, upiEnabled: true, codEnabled: true, qrEnabled: false, upiId: "", upiPayeeName: "" };
// A UPI ID looks like name@bank. "Pay by QR" needs one, and is OFF until the admin switches it on.
const UPI_ID_RE = /^[a-zA-Z0-9._-]{2,256}@[a-zA-Z]{2,64}$/;
const ref = () => doc(db, "settings", "fees");

export function render(view) {
  let filled = false;
  let saved = { ...DEFAULTS };
  // Live users count (settings/livePresence): its own document, applies at once, not part of "Save fees".
  let live = { enabled: true, intervalSec: 60 };

  view.innerHTML = `
    <div class="ph"><h1>Delivery &amp; Fees</h1></div>
    <p class="hint" style="margin:-8px 0 16px;max-width:640px">Customers see these charges in their cart and on the bill. Changes apply to new orders straight away; orders already placed keep the fees they were charged. Enter 0 to switch a fee off.</p>
    <div id="body"><div class="loading">Loading fees…</div></div>`;

  function draw(f) {
    $("#body", view).innerHTML = `
      <div class="card" style="max-width:640px;margin-bottom:16px">
        <h2 style="font-size:17px;margin:0 0 12px">Delivery fee</h2>
        <div class="grid2">
          <div class="field"><label class="f" for="f-del">Delivery fee (₹)</label><input class="in" id="f-del" inputmode="decimal" value="${esc(f.deliveryFee)}"></div>
          <div class="field"><label class="f" for="f-free">Free delivery from (₹)</label><input class="in" id="f-free" inputmode="decimal" value="${esc(f.freeDeliveryAbove)}"></div>
        </div>
      </div>
      <div class="card" style="max-width:640px;margin-bottom:16px">
        <h2 style="font-size:17px;margin:0 0 12px">Handling fee</h2>
        <div class="field" style="max-width:260px"><label class="f" for="f-hand">Handling fee per order (₹)</label><input class="in" id="f-hand" inputmode="decimal" value="${esc(f.handlingFee)}"></div>
      </div>
      <div class="card" style="max-width:640px;margin-bottom:16px">
        <h2 style="font-size:17px;margin:0 0 4px">Express delivery (30-45 min)</h2>
        <p class="hint" style="margin:0 0 12px">Customers can pick Express at checkout. Its fee replaces the normal delivery fee and is always charged (never free). Works with COD and UPI, in every village.</p>
        <label class="chk" style="margin-bottom:14px"><span class="sw"><input type="checkbox" id="f-exp-on" ${f.expressEnabled ? "checked" : ""}><span></span></span><span id="exp-label"></span></label>
        <div class="field" style="max-width:260px"><label class="f" for="f-exp">Express fee (₹)</label><input class="in" id="f-exp" inputmode="decimal" value="${esc(f.expressFee)}"></div>
      </div>
      <div class="card" style="max-width:640px;margin-bottom:16px">
        <h2 style="font-size:17px;margin:0 0 4px">Collect from the shop</h2>
        <p class="hint" style="margin:0 0 12px">Customers can choose to collect their order from the shop. The pickup fee replaces the delivery fee and is always charged (enter 0 for free pickup). The handling fee still applies.</p>
        <label class="chk" style="margin-bottom:14px"><span class="sw"><input type="checkbox" id="f-pick-on" ${f.pickupEnabled !== false ? "checked" : ""}><span></span></span><span id="pick-label"></span></label>
        <div class="field" style="max-width:260px"><label class="f" for="f-pick">Pickup fee (₹)</label><input class="in" id="f-pick" inputmode="decimal" value="${esc(f.pickupFee)}"></div>
      </div>
      <div class="card" style="max-width:640px;margin-bottom:16px">
        <h2 style="font-size:17px;margin:0 0 4px">Heavy item charges</h2>
        <p class="hint" style="margin:0 0 12px">Some products can carry an extra charge for carrying them (set on each product in Products). This switch stops or starts every heavy item charge at once; the amounts on the products stay as they are. A change applies at once, to new orders.</p>
        <label class="chk"><span class="sw"><input type="checkbox" id="f-heavy-on" ${f.heavyEnabled !== false ? "checked" : ""}><span></span></span><span id="heavy-label"></span></label>
      </div>
      <div class="card" style="max-width:640px;margin-bottom:16px">
        <h2 style="font-size:17px;margin:0 0 4px">Payment methods</h2>
        <p class="hint" style="margin:0 0 12px">Choose which payment options customers see at checkout. A change applies at once, to new orders. At least one must stay ON.</p>
        <label class="chk" style="margin-bottom:10px"><span class="sw"><input type="checkbox" id="f-upi-on" ${f.upiEnabled !== false ? "checked" : ""}><span></span></span><span id="upi-label"></span></label>
        <label class="chk"><span class="sw"><input type="checkbox" id="f-cod-on" ${f.codEnabled !== false ? "checked" : ""}><span></span></span><span id="cod-label"></span></label>
      </div>
      <div class="card" style="max-width:640px;margin-bottom:16px">
        <h2 style="font-size:17px;margin:0 0 4px">Pay by QR (UPI)</h2>
        <p class="hint" style="margin:0 0 12px">Customers can pay at checkout by scanning a QR made with the UPI ID below, and the delivery boy can show the same QR on COD orders. The money goes straight to your bank. Because of that, someone must confirm "Payment received" after checking their UPI app or SMS. It is OFF by default; switch it on when you need it. A business UPI ID is better than a personal one (personal IDs have daily limits).</p>
        <label class="chk" style="margin-bottom:14px"><span class="sw"><input type="checkbox" id="f-qr-on" ${f.qrEnabled === true ? "checked" : ""}><span></span></span><span id="qr-label"></span></label>
        <div class="grid2">
          <div class="field"><label class="f" for="f-upiid">Shop UPI ID</label><input class="in" id="f-upiid" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="shopname@bank" maxlength="100" value="${esc(f.upiId)}"></div>
          <div class="field"><label class="f" for="f-payee">Name shown to the payer (optional)</label><input class="in" id="f-payee" type="text" autocomplete="off" maxlength="60" placeholder="Champaran Mart" value="${esc(f.upiPayeeName)}"></div>
        </div>
      </div>
      <div class="card" style="max-width:640px;margin-bottom:16px">
        <h2 style="font-size:17px;margin:0 0 4px">Live users count</h2>
        <p class="hint" style="margin:0 0 12px">Shows on the Dashboard (and Admin Home in the app) how many customers have the app open right now. Switch it off any time to stop it. It counts only customers on app version 2.3 or newer. A change applies at once.</p>
        <label class="chk" style="margin-bottom:14px"><span class="sw"><input type="checkbox" id="f-live-on" ${live.enabled ? "checked" : ""}><span></span></span><span id="live-label"></span></label>
        <div class="field" style="max-width:260px"><label class="f" for="f-live-gap">Update gap</label>
          <select class="in" id="f-live-gap"><option value="60" ${live.intervalSec < 120 ? "selected" : ""}>Every 60 seconds</option><option value="120" ${live.intervalSec >= 120 ? "selected" : ""}>Every 120 seconds (half the cost)</option></select></div>
      </div>
      <div class="card" style="max-width:640px;margin-bottom:16px;background:var(--surface)">
        <div class="hint" style="margin:0 0 6px;font-weight:700">What customers will see</div>
        <div id="preview" style="white-space:pre-line;font-size:14px"></div>
      </div>
      <p class="err-line" id="ferr" role="alert"></p>
      <button class="btn" id="save" type="button"><i class="ti ti-device-floppy"></i> Save fees</button>`;
    renderLabel();
    renderPreview();
    renderLiveLabel();
  }

  function renderLiveLabel() {
    const box = $("#f-live-on", view);
    if (box) $("#live-label", view).textContent = box.checked ? "Live users count is ON" : "Live users count is OFF";
  }

  const val = (id) => {
    const s = ($(id, view).value || "").trim();
    return s === "" ? null : Number(s);
  };
  const fmt = (n) => "₹" + n;

  function renderLabel() {
    const on = $("#f-exp-on", view).checked;
    $("#exp-label", view).textContent = on ? "Express delivery is ON" : "Express delivery is OFF";
    $("#pick-label", view).textContent = $("#f-pick-on", view).checked ? "Collect from the shop is ON" : "Collect from the shop is OFF";
    $("#heavy-label", view).textContent = $("#f-heavy-on", view).checked ? "Heavy item charges are ON" : "Heavy item charges are OFF";
    $("#upi-label", view).textContent = $("#f-upi-on", view).checked ? "UPI (online payment) is ON" : "UPI (online payment) is OFF";
    $("#cod-label", view).textContent = $("#f-cod-on", view).checked ? "Cash on Delivery is ON" : "Cash on Delivery is OFF";
    $("#qr-label", view).textContent = $("#f-qr-on", view).checked ? "QR payment is ON" : "QR payment is OFF";
  }

  function renderPreview() {
    const del = val("#f-del"), free = val("#f-free"), hand = val("#f-hand"), exp = val("#f-exp");
    const on = $("#f-exp-on", view).checked;
    const lines = [];
    if (del != null && free != null && !isNaN(del) && !isNaN(free))
      lines.push(del > 0 ? `Delivery: ${fmt(del)} if the cart is below ${fmt(free)}, free from ${fmt(free)} up.` : "Delivery: no delivery fee.");
    if (hand != null && !isNaN(hand)) lines.push(hand > 0 ? `Handling: ${fmt(hand)} on every order.` : "Handling: no handling fee.");
    if (!on) lines.push("Express: switched OFF. Customers only see standard delivery.");
    else if (exp != null && !isNaN(exp)) lines.push(`Express: ${fmt(exp)} delivery fee, always.`);
    const pick = val("#f-pick");
    if (!$("#f-pick-on", view).checked) lines.push("Pickup: switched OFF. Customers only see delivery options.");
    else if (pick != null && !isNaN(pick)) lines.push(pick > 0 ? `Pickup: ${fmt(pick)} fee, always.` : "Pickup: free (handling fee still applies).");
    if (!$("#f-heavy-on", view).checked) lines.push("Heavy item charges: switched OFF. No product charges extra.");
    if (!$("#f-upi-on", view).checked) lines.push("UPI: switched OFF. Customers can only pay Cash on Delivery.");
    if (!$("#f-cod-on", view).checked) lines.push("Cash on Delivery: switched OFF. Customers must pay online (UPI).");
    const upiId = ($("#f-upiid", view).value || "").trim();
    if ($("#f-qr-on", view).checked) lines.push(`Pay by QR: ON. Customers can pay at checkout by scanning a QR for ${upiId || "your UPI ID"}.`);
    else lines.push("Pay by QR: OFF. Customers don't see it.");
    $("#preview", view).textContent = lines.join("\n");
  }

  view.addEventListener("input", (e) => {
    if (e.target.matches(".in")) renderPreview();
  });

  // UPI and Cash on Delivery apply at once as well; turning off the last one left ON is refused.
  view.addEventListener("change", async (e) => {
    const payment = e.target.matches("#f-upi-on") ? "upiEnabled" : e.target.matches("#f-cod-on") ? "codEnabled" : null;
    if (!payment) return;
    const box = e.target;
    const on = box.checked;
    const other = $(payment === "upiEnabled" ? "#f-cod-on" : "#f-upi-on", view);
    if (!on && !other.checked) {
      box.checked = true;
      toast("At least one payment method must stay ON.", "err");
      return;
    }
    renderLabel();
    renderPreview();
    try {
      await setDoc(ref(), { [payment]: on }, { merge: true });
      saved[payment] = on;
      toast(`${payment === "upiEnabled" ? "UPI payment" : "Cash on Delivery"} ${on ? "ON" : "OFF"}`);
    } catch (err) {
      box.checked = saved[payment] !== false;
      renderLabel();
      renderPreview();
      toast(errMsg(err), "err");
    }
  });

  // Pay by QR applies at once too, but it can only be switched ON with a valid UPI ID. The ID typed in the box is saved together
  // with the switch, so the QR never uses an old ID.
  view.addEventListener("change", async (e) => {
    if (!e.target.matches("#f-qr-on")) return;
    const box = e.target;
    const on = box.checked;
    const upiId = ($("#f-upiid", view).value || "").trim();
    const payee = ($("#f-payee", view).value || "").trim();
    if (on && !UPI_ID_RE.test(upiId)) {
      box.checked = false;
      renderLabel();
      renderPreview();
      toast("Enter your UPI ID (like shopname@bank) before switching QR payment on.", "err");
      return;
    }
    renderLabel();
    renderPreview();
    try {
      await setDoc(ref(), on ? { qrEnabled: true, upiId, upiPayeeName: payee } : { qrEnabled: false }, { merge: true });
      saved.qrEnabled = on;
      if (on) saved = { ...saved, upiId, upiPayeeName: payee };
      toast(on ? "QR payment ON" : "QR payment OFF");
    } catch (err) {
      box.checked = saved.qrEnabled === true;
      renderLabel();
      renderPreview();
      toast(errMsg(err), "err");
    }
  });

  view.addEventListener("change", async (e) => {
    if (!e.target.matches("#f-exp-on")) return;
    const box = e.target;
    const on = box.checked;
    renderLabel();
    renderPreview();
    // The switch applies at once, like in the app.
    try {
      await setDoc(ref(), { expressEnabled: on }, { merge: true });
      saved.expressEnabled = on;
      toast(on ? "Express delivery ON" : "Express delivery OFF");
    } catch (err) {
      box.checked = saved.expressEnabled;
      renderLabel();
      renderPreview();
      toast(errMsg(err), "err");
    }
  });

  // Collect from the shop applies at once too, like Express; the fee waits for "Save fees".
  view.addEventListener("change", async (e) => {
    if (!e.target.matches("#f-pick-on")) return;
    const box = e.target;
    const on = box.checked;
    renderLabel();
    renderPreview();
    try {
      await setDoc(ref(), { pickupEnabled: on }, { merge: true });
      saved.pickupEnabled = on;
      toast(on ? "Collect from the shop ON" : "Collect from the shop OFF");
    } catch (err) {
      box.checked = saved.pickupEnabled !== false;
      renderLabel();
      renderPreview();
      toast(errMsg(err), "err");
    }
  });

  // Heavy item charges master switch applies at once too (the charge on each product stays as set).
  view.addEventListener("change", async (e) => {
    if (!e.target.matches("#f-heavy-on")) return;
    const box = e.target;
    const on = box.checked;
    renderLabel();
    renderPreview();
    try {
      await setDoc(ref(), { heavyEnabled: on }, { merge: true });
      saved.heavyEnabled = on;
      toast(on ? "Heavy item charges ON" : "Heavy item charges OFF");
    } catch (err) {
      box.checked = saved.heavyEnabled !== false;
      renderLabel();
      renderPreview();
      toast(errMsg(err), "err");
    }
  });

  view.addEventListener("click", (e) => {
    const btn = e.target.closest("#save");
    if (!btn) return;
    busy(btn, async () => {
      const err = $("#ferr", view);
      err.textContent = "";
      const vals = [val("#f-del"), val("#f-free"), val("#f-hand"), val("#f-exp"), val("#f-pick")];
      if (vals.some((v) => v == null || isNaN(v))) {
        err.textContent = "Enter an amount in every field (enter 0 to switch a fee off).";
        return;
      }
      if (vals.some((v) => v < 0)) {
        err.textContent = "Amounts cannot be negative.";
        return;
      }
      const [deliveryFee, freeDeliveryAbove, handlingFee, expressFee, pickupFee] = vals;
      const expressEnabled = $("#f-exp-on", view).checked;
      const pickupEnabled = $("#f-pick-on", view).checked;
      // The QR settings: the ID is only checked when something is typed, and cannot be removed while QR payment is ON.
      const upiId = ($("#f-upiid", view).value || "").trim();
      const upiPayeeName = ($("#f-payee", view).value || "").trim();
      if (upiId && !UPI_ID_RE.test(upiId)) {
        err.textContent = "Enter a valid UPI ID, like shopname@bank.";
        return;
      }
      if (!upiId && $("#f-qr-on", view).checked) {
        err.textContent = "Switch QR payment off before removing the UPI ID.";
        return;
      }
      try {
        await setDoc(ref(), { deliveryFee, freeDeliveryAbove, handlingFee, expressFee, expressEnabled, pickupFee, pickupEnabled, upiId, upiPayeeName }, { merge: true });
        saved = { ...saved, deliveryFee, freeDeliveryAbove, handlingFee, expressFee, expressEnabled, pickupFee, pickupEnabled, upiId, upiPayeeName };
        toast("Fees saved");
      } catch (e2) {
        err.textContent = errMsg(e2);
      }
    });
  });

  view.addEventListener("change", async (e) => {
    const isOn = e.target.matches("#f-live-on");
    if (!isOn && !e.target.matches("#f-live-gap")) return;
    const box = $("#f-live-on", view);
    const gapSel = $("#f-live-gap", view);
    const next = { enabled: box.checked, intervalSec: Number(gapSel.value) >= 120 ? 120 : 60 };
    renderLiveLabel();
    try {
      await setDoc(doc(db, "settings", "livePresence"), next, { merge: true });
      live = next;
      toast(isOn ? (next.enabled ? "Live users count ON" : "Live users count OFF") : "Update gap saved");
    } catch (err) {
      box.checked = live.enabled;
      gapSel.value = String(live.intervalSec);
      renderLiveLabel();
      toast(errMsg(err), "err");
    }
  });

  // Fill the form once; later live updates must not overwrite what the admin is typing.
  let liveRead = false;
  let feesSnap = null;
  const start = () => {
    if (filled || !liveRead || !feesSnap) return;
    filled = true;
    saved = { ...DEFAULTS, ...(feesSnap.exists() ? feesSnap.data() : {}) };
    draw(saved);
  };
  const unsubLive = onSnapshot(
    doc(db, "settings", "livePresence"),
    (s) => {
      const d = s.exists() ? s.data() : {};
      live = { enabled: d.enabled !== false, intervalSec: Number(d.intervalSec) >= 120 ? 120 : 60 };
      liveRead = true;
      start();
    },
    () => {
      liveRead = true;
      start();
    }
  );
  const unsub = onSnapshot(
    ref(),
    (s) => {
      feesSnap = s;
      start();
    },
    (err) => {
      $("#body", view).innerHTML = `<div class="empty"><i class="ti ti-alert-triangle"></i>${esc(errMsg(err))}</div>`;
    }
  );
  return () => {
    unsub();
    unsubLive();
  };
}
