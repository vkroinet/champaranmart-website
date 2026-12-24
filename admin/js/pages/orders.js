import {
  db, auth, storage, storageRef, getDownloadURL, collection, query, orderBy, limit, onSnapshot, doc, updateDoc, runTransaction, increment, getDocs, getDoc, where
} from "../fb.js";
import { $, $$, esc, money, fmtDate, modal, confirmBox, toast, errMsg, busy, waLink, fromDateInput, fmtDay } from "../ui.js";
import { isUnpaidOnline } from "./dashboard.js";

const STATUS = {
  placed: "Placed",
  packed: "Packed",
  out_for_delivery: "Out for delivery",
  delivered: "Delivered",
  cancelled: "Cancelled"
};
// The colour of each order status: [solid, soft]. Same colours as the Android app's order list.
const STATUS_COLORS = {
  placed: ["#2563EB", "#E8F0FE"],
  packed: ["#B7791F", "#FFF4DB"],
  out_for_delivery: ["#7C3AED", "#EFE8FD"],
  delivered: ["#1F7A3D", "#E6F5EA"],
  cancelled: ["#C7442F", "#FDECEA"]
};
const statusColor = (s) => STATUS_COLORS[s] || ["#6B6478", "#F6F4F9"];
const NEXT = { placed: "packed", packed: "out_for_delivery", out_for_delivery: "delivered" };
const NEXT_LABEL = { packed: "Mark as packed", out_for_delivery: "Send out for delivery", delivered: "Mark as delivered" };
const TS_FIELD = { packed: "packedAt", out_for_delivery: "outForDeliveryAt", delivered: "deliveredAt" };

// Order fields are written by customers' phones, so anything shown as HTML must be turned into a plain
// number (or passed through esc()) first. Never put a raw order field into a template.
const orderNo = (o) => {
  // The random orderCode (it does not give away how many orders there have been); older orders keep the running number.
  const code = String(o.orderCode || "").trim().toUpperCase();
  if (/^[A-Z0-9]{4,12}$/.test(code)) return code;
  const n = Math.trunc(Number(o.orderNumber));
  return String(Number.isFinite(n) ? n : 0).padStart(5, "0");
};
const qtyOf = (i) => {
  const n = Number(i.qty);
  return Number.isFinite(n) ? n : 0;
};
const itemsTotal = (o) => (o.items || []).reduce((a, i) => a + (Number(i.price) || 0) * (Number(i.qty) || 0), 0);
const handlingOf = (o) =>
  o.handlingFee != null && o.handlingFee >= 0
    ? o.handlingFee
    : Math.max(0, (Number(o.totalAmount) || 0) - itemsTotal(o) - (Number(o.deliveryFee) || 0) - (Number(o.extraDeliveryFee) || 0) - (Number(o.heavyCharge) || 0));
const payLabel = (o) =>
  o.paymentMethod === "UPI" ? (o.paymentStatus === "paid" ? "UPI paid" : "UPI") : o.paymentMethod === "QR" ? "QR" : "COD";

// ---- "Pay by QR (UPI)" ----------------------------------------------------------------------------------------------
// The money goes straight to the shop's bank, so someone has to confirm it: the customer taps "I have paid" (qrClaimedAt), then
// an admin (here) or the delivery boy taps "Payment received", which sets paymentStatus "paid" + paidVia "QR" (+ paidAt, and who
// confirmed). A COD order can also end up "Paid via QR" when the delivery boy collected the amount by QR.
const isQrOrder = (o) => o.paymentMethod === "QR";
const paidViaQr = (o) => o.paymentStatus === "paid" && o.paidVia === "QR";
/** [text, foreground, background] of the QR payment tag, or null when this order has none. */
function qrTag(o) {
  if (paidViaQr(o)) return ["Paid via QR", "#1F7A3D", "#E6F5EA"];
  if (!isQrOrder(o) || o.paymentStatus === "paid") return null;
  if (Number(o.qrClaimedAt) > 0) return ["QR: customer says paid", "#1D4ED8", "#E8F0FE"];
  return ["QR: payment baaki", "#B7791F", "#FFF4DB"];
}

// ---- Taking one item out of an order ("Item nahi hai") --------------------------------------------------------
// Same rules and wording as the Android app (OrderRepository.removeItem / RemoveItemMessage.kt). The line leaves
// order.items, the total shrinks by its price, the line is kept in order.removedItems with the reason and the message,
// and for an order already paid online the amount is added to refundDue (the admin sends it from Razorpay, then marks it
// done). The Cloud Function onOrderItemRemoved pushes the message to the customer and files it on their Notifications page.
const REASONS = { out_of_stock: "Out of stock", not_fresh: "Not fresh today", price_changed: "Price changed" };
const reasonLabel = (r) => REASONS[r] || REASONS.out_of_stock;
const canChangeItems = (o) => (o.status === "placed" || o.status === "packed") && !isUnpaidOnline(o);
const paidOnline = (o) => (o.paymentMethod === "UPI" && o.paymentStatus === "paid") || paidViaQr(o);
// Fees in force now (settings/fees, same defaults as the app's FeeSettings). With fewer items an order may owe a delivery fee.
const FEE_DEFAULTS = { deliveryFee: 25, freeDeliveryAbove: 99 };
/**
 * The delivery fee that starts to apply when [removedAmount] of items leaves the order: only a standard delivery that had none
 * (the items were worth the free-delivery limit), for a customer without the "free delivery" switch, when what is left is below
 * the limit. An order paid online cannot be asked for more money, so the fee is taken out of the refund (never more than the
 * removed amount). Same rule as the app (deliveryFeeToAddOnRemoval in Order.kt).
 */
function feeToAdd(order, removedAmount, fees, customerFree) {
  if ((order.deliveryType || "standard") !== "standard" || Number(order.deliveryFee) > 0 || customerFree) return 0;
  const fee = Number(fees.deliveryFee);
  if (!(fee > 0)) return 0;
  const remaining = itemsTotal(order) - removedAmount;
  if (remaining >= Number(fees.freeDeliveryAbove)) return 0;
  return paidOnline(order) ? Math.min(fee, Math.max(0, removedAmount)) : fee;
}
const feesFrom = (snap) => ({ ...FEE_DEFAULTS, ...(snap && snap.exists() ? snap.data() : {}) });
/** Fees + the customer's free-delivery switch, for the dialog's preview (the transaction reads them again). */
async function loadFeeContext(o) {
  try {
    const [fs, us] = await Promise.all([
      getDoc(doc(db, "settings", "fees")),
      o.customerId ? getDoc(doc(db, "users", o.customerId)) : Promise.resolve(null)
    ]);
    return { fees: feesFrom(fs), free: !!(us && us.exists() && us.data().freeDelivery === true) };
  } catch (e) {
    return { fees: { ...FEE_DEFAULTS }, free: false };
  }
}
const rupee = (n) => {
  const v = Math.round((Number(n) || 0) * 100) / 100;
  return Number.isInteger(v) ? String(v) : v.toFixed(2);
};

/** The message drafted for the customer; the admin can edit it before sending. */
function removeMessage(o, item, reason, addedFee = 0, freeAbove = 0) {
  const amount = (Number(item.price) || 0) * qtyOf(item);
  const newTotal = Math.max(0, (Number(o.totalAmount) || 0) - amount - (Number(item.heavyFee) || 0) + addedFee);
  const name = String(o.customerName || "").trim() || "ग्राहक";
  const why =
    reason === "not_fresh" ? "आज ताज़ा नहीं मिल पाया" : reason === "price_changed" ? "का रेट बदल गया है" : "अभी स्टॉक में नहीं है";
  const msg = `नमस्ते ${name} जी, आपके ऑर्डर #${orderNo(o)} में "${item.name}" ${why}, इसलिए उसे हटा दिया गया है। बाकी सामान समय पर पहुँचेगा। नया कुल: ₹${rupee(newTotal)}। असुविधा के लिए खेद है।`;
  const withFee = addedFee > 0 ? `${msg} बाकी सामान ₹${rupee(freeAbove)} से कम का रह गया है, इसलिए ₹${rupee(addedFee)} डिलीवरी चार्ज लगेगा।` : msg;
  return paidOnline(o) ? `${withFee} ₹${rupee(amount + (Number(item.heavyFee) || 0) - addedFee)} आपके खाते में वापस भेज दिए जाएँगे।` : withFee;
}

async function removeItem(o, index, line, reason, message) {
  const ref = doc(db, "orders", o.id);
  await runTransaction(db, async (tx) => {
    const os = await tx.get(ref);
    if (!os.exists()) throw new Error("Order not found.");
    const order = os.data();
    // Reads first (a transaction may not read after it writes): the fees now, and the customer's free-delivery switch.
    const feeSnap = await tx.get(doc(db, "settings", "fees"));
    const userSnap = order.customerId ? await tx.get(doc(db, "users", order.customerId)) : null;
    if (!canChangeItems(order)) throw new Error("This order can no longer be changed.");
    const items = Array.isArray(order.items) ? order.items : [];
    const cur = items[index];
    if (!cur || cur.productId !== line.productId || (cur.variantId || "") !== (line.variantId || "")) {
      throw new Error("This order was just changed. Please open it again.");
    }
    if (items.length <= 1) throw new Error("This is the last item. Cancel the order instead.");
    const now = Date.now();
    const amount = (Number(cur.price) || 0) * qtyOf(cur);
    // The line's heavy-item charge (if any) goes with it.
    const lineHeavy = Math.max(0, Number(cur.heavyFee) || 0);
    const addedFee = feeToAdd(order, amount, feesFrom(feeSnap), !!(userSnap && userSnap.exists() && userSnap.data().freeDelivery === true));
    const removed = {
      productId: cur.productId || "", name: cur.name || "", unit: cur.unit || "", price: Number(cur.price) || 0,
      qty: qtyOf(cur), imageUrl: cur.imageUrl || "", variantId: cur.variantId || "", reason, message, removedAt: now
    };
    const upd = {
      items: items.filter((_, i) => i !== index),
      removedItems: [...(Array.isArray(order.removedItems) ? order.removedItems : []), removed],
      totalAmount: Math.max(0, (Number(order.totalAmount) || 0) - amount - lineHeavy + addedFee),
      updatedAt: now
    };
    if (lineHeavy > 0) upd.heavyCharge = Math.max(0, (Number(order.heavyCharge) || 0) - lineHeavy);
    if (addedFee > 0) upd.deliveryFee = addedFee;
    if (paidOnline(order)) {
      upd.refundDue = (Number(order.refundDue) || 0) + (amount + lineHeavy - addedFee);
      upd.refundStatus = "pending";
    }
    tx.update(ref, upd);
  });
}

/** The pop-up: pick the reason, check or edit the message, send. */
async function openRemoveDialog(o, index, item) {
  const ctx = await loadFeeContext(o);
  const m = modal({ title: "Remove item from order" });
  const amount = (Number(item.price) || 0) * qtyOf(item);
  const addedFee = feeToAdd(o, amount, ctx.fees, ctx.free);
  m.body.innerHTML = `
    <p><b>${esc(item.name)}</b> <span class="muted">${esc(item.unit)} · Qty ${qtyOf(item)}</span></p>
    <div class="field"><label class="f">Reason</label>
      ${Object.keys(REASONS)
        .map(
          (k, n) => `<label style="display:block;margin:4px 0"><input type="radio" name="rr" value="${k}" ${n === 0 ? "checked" : ""}> ${esc(REASONS[k])}</label>`
        )
        .join("")}</div>
    <div class="field"><label class="f" for="rmsg">Message to customer (you can edit it)</label>
      <textarea class="in" id="rmsg" rows="5"></textarea></div>
    ${paidOnline(o) ? `<div class="hint" style="color:var(--err)">This order was paid online. ${esc(money(amount + (Number(item.heavyFee) || 0) - addedFee))} has to be refunded from Razorpay; the order will show "Refund pending" until you mark it done.</div>` : ""}
    ${addedFee > 0 ? `<div class="hint" style="color:var(--brand-dark,#9A1B26)">The items left will be below ${esc(money(ctx.fees.freeDeliveryAbove))}, so the delivery charge of ${esc(money(addedFee))} is ${paidOnline(o) ? "taken out of the refund" : "added to this order (it is already in the new total)"}.</div>` : ""}`;
  m.footer.innerHTML = `<button class="btn ghost" type="button" data-no>Cancel</button>
    <button class="btn danger" type="button" data-go>Remove and notify</button>`;
  const ta = $("#rmsg", m.body);
  const reason = () => ($('input[name="rr"]:checked', m.body) || {}).value || "out_of_stock";
  let drafted = removeMessage(o, item, reason(), addedFee, ctx.fees.freeDeliveryAbove);
  ta.value = drafted;
  // A new reason writes a fresh draft, unless the admin has already edited the text.
  $$('input[name="rr"]', m.body).forEach((r) =>
    r.addEventListener("change", () => {
      if (ta.value === drafted) {
        drafted = removeMessage(o, item, reason(), addedFee, ctx.fees.freeDeliveryAbove);
        ta.value = drafted;
      }
    })
  );
  $("[data-no]", m.footer).onclick = () => m.close();
  const go = $("[data-go]", m.footer);
  go.onclick = () =>
    busy(go, async () => {
      const message = ta.value.trim();
      if (!message) return toast("Please write a message for the customer.", "err");
      try {
        await removeItem(o, index, item, reason(), message);
        toast("Item removed. The customer will get your message.");
        m.close();
      } catch (err) {
        toast(errMsg(err), "err");
      }
    });
}

async function setStatus(o, status) {
  const now = Date.now();
  const updates = { status, updatedAt: now };
  if (TS_FIELD[status]) updates[TS_FIELD[status]] = now;
  const ref = doc(db, "orders", o.id);
  if (status !== "cancelled") {
    await updateDoc(ref, updates);
    return;
  }
  // Cancel and put the stock back in one transaction, same as the app does.
  await runTransaction(db, async (tx) => {
    const os = await tx.get(ref);
    if (!os.exists()) throw new Error("Order not found.");
    const order = os.data();
    const restore = order.status !== "cancelled" && !isUnpaidOnline(order);
    const ids = restore ? [...new Set((order.items || []).map((i) => i.productId))] : [];
    const snaps = await Promise.all(ids.map((id) => tx.get(doc(db, "products", id))));
    snaps.forEach((ps) => {
      if (!ps.exists()) return;
      const p = ps.data();
      let variants = p.variants || [];
      let plain = 0;
      (order.items || [])
        .filter((i) => i.productId === ps.id)
        .forEach((line) => {
          const idx = line.variantId
            ? variants.findIndex((v) => v.id === line.variantId)
            : variants.findIndex((v) => v.label === line.unit);
          // qty comes from the customer's phone: only a real, non-negative number may touch the stock.
          const back = Math.max(0, qtyOf(line));
          if (idx >= 0) variants = variants.map((v, k) => (k === idx ? { ...v, stock: (Number(v.stock) || 0) + back } : v));
          else plain += back;
        });
      const upd = {};
      if (plain > 0) upd.stock = increment(plain);
      if (JSON.stringify(variants) !== JSON.stringify(p.variants || [])) upd.variants = variants;
      if (Object.keys(upd).length) tx.update(ps.ref, upd);
    });
    tx.update(ref, updates);
  });
}

function printBill(o) {
  const w = window.open("", "_blank", "width=380,height=640");
  if (!w) {
    toast("Pop-up was blocked. Allow pop-ups and try again.", "err");
    return;
  }
  const rows = (o.items || [])
    .map(
      (i) => `<tr><td>${esc(i.name)}<br><small>${esc(i.unit)} x ${qtyOf(i)}</small></td><td style="text-align:right">${money(Number(i.price) * qtyOf(i))}</td></tr>`
    )
    .join("");
  w.document.write(`<!doctype html><title>Bill ${orderNo(o)}</title>
  <body style="font-family:monospace;width:300px;margin:12px auto;font-size:13px">
  <h3 style="text-align:center;margin:0">Champaran Mart</h3>
  <p style="text-align:center;margin:2px 0 8px">Order #${orderNo(o)}<br>${esc(fmtDate(o.createdAt))}</p>
  <p>${esc(o.customerName)} ${esc(o.customerPhone)}<br>${esc(o.address)}</p><hr>
  <table style="width:100%;border-collapse:collapse">${rows}</table><hr>
  <table style="width:100%"><tr><td>Items</td><td style="text-align:right">${money(itemsTotal(o))}</td></tr>
  <tr><td>${o.deliveryType === "pickup" ? "Pickup fee" : "Delivery"}</td><td style="text-align:right">${money(o.deliveryFee)}</td></tr>
  ${Number(o.extraDeliveryFee) > 0 ? `<tr><td>Extra delivery</td><td style="text-align:right">${money(o.extraDeliveryFee)}</td></tr>` : ""}
  ${Number(o.heavyCharge) > 0 ? `<tr><td>Heavy item charge</td><td style="text-align:right">${money(o.heavyCharge)}</td></tr>` : ""}
  <tr><td>Handling</td><td style="text-align:right">${money(handlingOf(o))}</td></tr>
  <tr><td><b>Total</b></td><td style="text-align:right"><b>${money(o.totalAmount)}</b></td></tr></table>
  <p style="text-align:center">${esc(payLabel(o))}<br>Thank you!</p>
</body>`);
  w.document.close();
  // Printing is started from here, not from a script inside the bill (the page's security policy blocks inline scripts).
  setTimeout(() => {
    try {
      w.focus();
      w.print();
    } catch (e) {
      /* the pop-up was closed */
    }
  }, 400);
}

/** "42 min", "1 hr 5 min", "2 hr", "1 d 3 hr" (under a minute counts as 1 minute). */
function durText(ms) {
  const total = Math.max(1, Math.floor(ms / 60000));
  const d = Math.floor(total / 1440);
  const h = Math.floor(total / 60) % 24;
  const m = total % 60;
  if (d > 0) return h > 0 ? `${d} d ${h} hr` : `${d} d`;
  if (h > 0) return m > 0 ? `${h} hr ${m} min` : `${h} hr`;
  return `${m} min`;
}

/** The two time boxes of an order card: Ordered, and Delivered (with how long it took). Old delivered orders without a saved
 * delivery time show only the Ordered box; cancelled ones say "Cancelled" (the moment of cancelling is not stored). */
function timesHtml(o) {
  const delivered = o.status === "delivered";
  const at = Number(o.deliveredAt) || 0;
  const created = Number(o.createdAt) || 0;
  const ordered = `<div class="tbx"><small>Ordered</small><b>${esc(fmtDate(o.createdAt))}</b></div>`;
  if (delivered && at <= 0) return `<div class="tbxs">${ordered}</div>`;
  if (delivered) {
    const took = at - created;
    return `<div class="tbxs">${ordered}<div class="tbx done"><small>Delivered</small><b>${esc(fmtDate(at))}</b>${
      took > 0 ? `<span class="took">took ${esc(durText(took))}</span>` : ""
    }</div></div>`;
  }
  const text = o.status === "cancelled" ? "Cancelled" : "Not delivered yet";
  return `<div class="tbxs">${ordered}<div class="tbx"><small>Delivered</small><b class="none">${text}</b></div></div>`;
}

// The date filter on top of the list: which orders (by the day they were placed) are loaded. "Today" is the default.
const DAY = 86400000;
const sod = (ms) => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };
const eod = (ms) => sod(ms) + DAY - 1;
const ymd = (ms) => new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, 10);
const PERIODS = [["all", "All orders"], ["today", "Today"]];
/** [from, to] in ms of the chosen dates; 0 means no limit on that side. "From" and "To" are whole days. */
function rangeOf(period, from, to) {
  const now = Date.now();
  if (period === "today") return [sod(now), eod(now)];
  if (period === "dates") return [from ? sod(from) : 0, to ? eod(to) : eod(now)];
  return [0, 0];
}

export function render(view) {
  let orders = [];
  let period = "all"; // "all" (default: the latest 300 orders) | "today" | "dates" (From date / To date)
  let from = 0;
  let to = 0;
  let unsub = () => {};
  let loadedDay = sod(Date.now());
  const extra = new Map(); // an order opened by link / search that is outside the loaded dates
  let filter = "all";
  let webOnly = false; // the "Web orders" chip: only orders placed on the website
  let search = "";
  let openId = null;
  let detail = null;
  let agents = null;
  // Past orders of the customer whose order is open (one read per customer, kept while this page is open).
  const histCache = new Map(); // customerId -> array of orders, or null while loading
  let histOpen = false;
  let histAll = false;

  /** An order by id: from the live list, or from a customer's loaded history (older than the live list's last 300). */
  function findOrder(id) {
    const live = orders.find((x) => x.id === id) || extra.get(id);
    if (live) return live;
    for (const list of histCache.values()) {
      const hit = list && list.find((x) => x.id === id);
      if (hit) return hit;
    }
    return null;
  }

  /** The "Past orders" card: counts of this customer's other orders, and a list that opens on a click (admin only page). */
  function paintHistory(o) {
    const box = $("#hist", detail.body);
    if (!box || !o.customerId) return;
    const cid = o.customerId;
    const cached = histCache.get(cid);
    if (cached === undefined) {
      histCache.set(cid, null);
      getDocs(query(collection(db, "orders"), where("customerId", "==", cid)))
        .then((snap) => {
          histCache.set(cid, snap.docs.map((d) => ({ ...d.data(), id: d.id })).filter((x) => !isUnpaidOnline(x)));
          if (detail && openId === o.id) paintHistory(o);
        })
        .catch(() => histCache.delete(cid));
      return;
    }
    if (cached === null) return;
    // Orders in the live list are newer than the one-time read, so they win.
    const byId = new Map(cached.map((x) => [x.id, x]));
    orders.forEach((x) => {
      if (x.customerId === cid) byId.set(x.id, x);
    });
    byId.delete(o.id);
    const past = [...byId.values()].sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
    if (!past.length) {
      box.innerHTML = '<div class="hist-card"><b>Past orders</b><div class="hint" style="margin:6px 0 0">This is the customer\'s first order.</div></div>';
      return;
    }
    const delivered = past.filter((x) => x.status === "delivered").length;
    const cancelled = past.filter((x) => x.status === "cancelled").length;
    const spent = past.filter((x) => x.status !== "cancelled").reduce((a, x) => a + (Number(x.totalAmount) || 0), 0);
    const shown = histAll ? past : past.slice(0, 10);
    const rows = shown
      .map((x) => {
        const its = x.items || [];
        const names = its.slice(0, 2).map((i) => esc(i.name)).join(", ") + (its.length > 2 ? ` +${its.length - 2} more` : "");
        return `<div class="hist-row" data-hid="${esc(x.id)}" tabindex="0" role="button">
          <div style="flex:1;min-width:0"><div style="font-weight:700">#${esc(orderNo(x))}</div>
            <div class="hint" style="margin:0">${esc(fmtDate(x.createdAt))} · ${esc(payLabel(x))}</div>
            <div class="hint" style="margin:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${names}</div></div>
          <span class="badge b-${esc(x.status)}">${esc(STATUS[x.status] || x.status)}</span>
          <b>${money(x.totalAmount)}</b></div>`;
      })
      .join("");
    box.innerHTML = `<div class="hist-card">
      <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap"><b style="flex:1"><i class="ti ti-history"></i> Past orders</b>
        <button class="btn ghost sm" type="button" data-hist-toggle>${histOpen ? "Hide past orders" : "View past orders"}</button></div>
      <div class="hist-stats">
        <div><b>${past.length}</b><small>Orders</small></div>
        <div><b style="color:var(--ok)">${delivered}</b><small>Delivered</small></div>
        <div><b style="color:var(--err)">${cancelled}</b><small>Cancelled</small></div>
        <div><b>${money(spent)}</b><small>Spent</small></div>
      </div>
      ${
        histOpen
          ? `<div class="hint" style="margin:10px 0 4px">Latest first. Click an order to open it.</div>${rows}${
              past.length > 10
                ? `<button class="btn ghost sm" type="button" data-hist-all style="margin-top:8px">${histAll ? "Show fewer" : `Show all ${past.length} orders`}</button>`
                : ""
            }`
          : ""
      }</div>`;
    $("[data-hist-toggle]", box).onclick = () => {
      histOpen = !histOpen;
      paintHistory(o);
    };
    const all = $("[data-hist-all]", box);
    if (all)
      all.onclick = () => {
        histAll = !histAll;
        paintHistory(o);
      };
    $$("[data-hid]", box).forEach((row) => {
      const go = () => {
        const id = row.dataset.hid;
        if (detail) detail.close();
        openOrder(id);
      };
      row.onclick = go;
      row.onkeydown = (e) => {
        if (e.key === "Enter") go();
      };
    });
  }

  view.innerHTML = `
    <div class="ph"><h1>Orders</h1></div>
    <div style="display:flex;gap:8px 14px;flex-wrap:wrap;align-items:center;margin-bottom:10px">
      <div class="chips" id="periods">${PERIODS.map(([k, t]) => `<button class="chip ${k === period ? "on" : ""}" type="button" data-p="${k}">${t}</button>`).join("")}</div>
      <span style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
        <label class="hint" style="margin:0" for="d-from">From date</label><input class="in" type="date" id="d-from" style="max-width:160px">
        <label class="hint" style="margin:0" for="d-to">To date</label><input class="in" type="date" id="d-to" style="max-width:160px">
        <button class="chip" type="button" id="d-clear" hidden>Clear dates</button></span>
    </div>
    <div class="toolbar">
      <div class="chips" id="chips"></div>
      <input class="in" id="q" type="search" placeholder="Order no., name or phone" aria-label="Search orders">
    </div>
    <p class="hint" id="sum" style="margin:-4px 0 12px"></p>
    <div class="list" id="list"><div class="loading">Loading orders…</div></div>`;
  const periodLabel = () => {
    if (period === "today") return "Today";
    if (period !== "dates") return "Latest 300 orders";
    if (from && to) return ymd(from) === ymd(to) ? fmtDay(from) : `${fmtDay(from)} to ${fmtDay(to)}`;
    return from ? `From ${fmtDay(from)}` : `Up to ${fmtDay(to)}`;
  };
  /** The chips, the date boxes and the "Clear dates" button follow the state. */
  function paintPeriods() {
    $$("#periods .chip", view).forEach((c) => c.classList.toggle("on", c.dataset.p === period));
    $("#d-from", view).value = from ? ymd(from) : "";
    $("#d-to", view).value = to ? ymd(to) : "";
    $("#d-clear", view).hidden = period !== "dates";
  }

  // Coming from the top search box (search text) or a dashboard card (#/orders/<id> opens that order).
  let pendingId = decodeURIComponent(location.hash.split("/")[2] || "");
  try {
    const saved = sessionStorage.getItem("adminOrderSearch");
    if (saved) {
      search = saved;
      $("#q", view).value = saved;
      sessionStorage.removeItem("adminOrderSearch");
    }
  } catch (e) {
    /* storage can be blocked */
  }

  function counts() {
    const c = { all: orders.length };
    Object.keys(STATUS).forEach((k) => (c[k] = orders.filter((o) => o.status === k).length));
    return c;
  }

  function drawChips() {
    const c = counts();
    // Every status has its own colour: a dot on the chip, and the whole chip in that colour when selected.
    $("#chips", view).innerHTML = [["all", "All"], ...Object.entries(STATUS)]
      .map(([k, l]) => {
        const on = filter === k;
        const col = k === "all" ? ["#1D1B26", "#E7E3EE"] : statusColor(k);
        const style = on ? `background:${col[0]};border-color:${col[0]};color:#fff` : `border-color:${col[1]};background:#fff;color:#1A1523`;
        const dot = k === "all" ? "" : `<span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${on ? "#fff" : col[0]};margin-right:6px"></span>`;
        return `<button type="button" class="chip ${on ? "on" : ""}" data-f="${k}" style="${style}">${dot}${esc(l)}<small>${c[k] ?? 0}</small></button>`;
      })
      .join("") +
      `<button type="button" class="chip ${webOnly ? "on" : ""}" data-web style="margin-left:8px;${webOnly ? "background:#1D4ED8;border-color:#1D4ED8;color:#fff" : "border-color:#E3EEFF;background:#fff;color:#1A1523"}"><i class="ti ti-world" style="margin-right:5px"></i>Web orders<small>${orders.filter((o) => o.source === "web").length}</small></button>`;
  }

  function drawList() {
    drawChips();
    const q = search.trim().toLowerCase();
    const rows = orders.filter(
      (o) =>
        (filter === "all" || o.status === filter) &&
        (!webOnly || o.source === "web") &&
        (!q || orderNo(o).toLowerCase().includes(q) || String(o.orderNumber).includes(q) ||
          (o.customerName || "").toLowerCase().includes(q) || (o.customerPhone || "").includes(q))
    );
    const list = $("#list", view);
    const live = rows.filter((o) => o.status !== "cancelled");
    $("#sum", view).textContent = `${periodLabel()}: ${rows.length} ${rows.length === 1 ? "order" : "orders"}${live.length ? ` · ${money(live.reduce((a, o) => a + (Number(o.totalAmount) || 0), 0))} (cancelled not counted)` : ""}`;
    if (!rows.length) {
      list.innerHTML = `<div class="empty"><i class="ti ti-receipt-off"></i>No orders found${period === "all" ? "" : ` for ${esc(period === "today" ? "today" : periodLabel())}`}.</div>`;
      return;
    }
    // Style: the whole card has a soft background in its status colour, the status badge is solid in that colour, and small
    // tags (Express, Pickup, UPI paid, Refund pending) sit next to the order number. Same colours as the app.
    const tag = (text, fg, bg) =>
      `<span style="display:inline-block;margin-left:6px;padding:2px 7px;border-radius:7px;font-size:10.5px;font-weight:700;color:${fg};background:${bg};vertical-align:middle">${text}</span>`;
    list.innerHTML = rows
      .map((o) => {
        const col = statusColor(o.status);
        const tags =
          (o.source === "web" ? tag("WEB", "#1D4ED8", "#E3EEFF") : "") +
          (o.deliveryType === "express" ? tag("Express", "#C2570C", "#FFE9D6") : "") +
          (o.deliveryType === "pickup" ? tag("Pickup", "#475569", "#E8EDF3") : "") +
          (paidOnline(o) ? tag("UPI paid", "#1F7A3D", "#E6F5EA") : "") +
          (qrTag(o) ? tag(esc(qrTag(o)[0]), qrTag(o)[1], qrTag(o)[2]) : "") +
          (o.refundStatus === "pending" && Number(o.refundDue) > 0 ? tag("Refund pending", "#C7442F", "#FDECEA") : "");
        return `<div class="row-card tint" data-id="${esc(o.id)}" tabindex="0" role="button" style="background:${col[1]};border-color:${col[0]}33">
        <i class="ti ti-receipt-2" style="font-size:22px;color:${col[0]}"></i>
        <div><div class="t">#${orderNo(o)} · ${esc(o.customerName || "Customer")}${tags}</div>
          <div class="s">${(o.items || []).length} ${(o.items || []).length === 1 ? "item" : "items"}</div>
          ${timesHtml(o)}</div>
        <div class="r"><b>${money(o.totalAmount)}</b>
          ${paidOnline(o) || paidViaQr(o) ? "" : `<span class="badge b-muted">${esc(payLabel(o))}</span>`}
          <span class="badge" style="background:${col[0]};color:#fff">${esc(STATUS[o.status] || o.status)}</span></div>
      </div>`;
      })
      .join("");
  }

  async function loadAgents() {
    if (agents) return agents;
    try {
      const s = await getDocs(query(collection(db, "users"), where("role", "==", "delivery")));
      agents = s.docs.map((d) => ({ id: d.id, name: d.data().name || d.data().email || "Delivery", phone: String(d.data().phone || "") }));
    } catch (e) {
      agents = [];
    }
    return agents;
  }

  async function drawDetail() {
    const o = findOrder(openId);
    if (!detail || !o) return;
    const ag = await loadAgents();
    if (!detail || openId !== o.id) return;
    const pickup = o.deliveryType === "pickup";
    // An order the customer collects from the shop goes placed -> packed -> delivered (collected): no delivery boy.
    const next = pickup && o.status === "packed" ? "delivered" : NEXT[o.status];
    // "Item nahi hai" buttons: only while the order can still change and more than one item is left.
    const removable = canChangeItems(o) && (o.items || []).length > 1;
    const removedList = Array.isArray(o.removedItems) ? o.removedItems : [];
    const refundDue = Number(o.refundDue) || 0;
    detail.body.innerHTML = `
      <div class="steps"><span class="badge b-${esc(o.status)}">${esc(STATUS[o.status] || o.status)}</span>
        ${o.source === "web" ? '<span class="badge" style="color:#1D4ED8;background:#E3EEFF"><i class="ti ti-world"></i> Placed from website</span>' : ""}
        ${o.deliveryType === "express" ? '<span class="badge b-warn">Express</span>' : ""}
        ${pickup ? '<span class="badge b-ok">Pickup</span>' : ""}
        <span class="badge b-muted">${esc(payLabel(o))}</span>
        ${qrTag(o) ? `<span class="badge" style="color:${qrTag(o)[1]};background:${qrTag(o)[2]}">${esc(qrTag(o)[0])}</span>` : ""}</div>
      <dl class="kv">
        <dt>Customer</dt><dd>${esc(o.customerName)}${o.customerPhone ? ` · <a href="tel:${esc(o.customerPhone)}">${esc(o.customerPhone)}</a>` : ""}${(() => {
          const wa = waLink(o.customerPhone, `नमस्ते ${String(o.customerName || "").trim()} जी, चंपारण मार्ट की तरफ़ से। आपके ऑर्डर #${orderNo(o)} के बारे में: `);
          return wa ? ` · <a href="${esc(wa)}" target="_blank" rel="noopener" style="color:#1F7A3D;font-weight:600" title="Message on WhatsApp"><i class="ti ti-brand-whatsapp"></i> WhatsApp</a>` : "";
        })()}</dd>
        <dt>Address</dt><dd>${esc(o.address)}${Number.isFinite(Number(o.lat)) && Number(o.lat) !== 0 && Number.isFinite(Number(o.lng)) ? ` <a target="_blank" rel="noopener" href="https://www.google.com/maps?q=${Number(o.lat)},${Number(o.lng)}">Map</a>` : ""}</dd>
        <dt>Placed</dt><dd>${esc(fmtDate(o.createdAt))}</dd>
        ${o.packedAt ? `<dt>Packed</dt><dd>${esc(fmtDate(o.packedAt))}</dd>` : ""}
        ${o.outForDeliveryAt ? `<dt>Out for delivery</dt><dd>${esc(fmtDate(o.outForDeliveryAt))}</dd>` : ""}
        ${o.deliveredAt ? `<dt>Delivered</dt><dd>${esc(fmtDate(o.deliveredAt))}</dd>` : ""}
        ${o.razorpayPaymentId ? `<dt>Payment id</dt><dd>${esc(o.razorpayPaymentId)}</dd>` : ""}
        ${Number(o.qrClaimedAt) > 0 ? `<dt>Customer said paid</dt><dd>${esc(fmtDate(o.qrClaimedAt))}</dd>` : ""}
        ${paidViaQr(o) && Number(o.paidAt) > 0 ? `<dt>Payment received</dt><dd>${esc(fmtDate(o.paidAt))}</dd>` : ""}
      </dl>
      <div id="hist"></div>
      <div class="items">${(o.items || [])
        .map(
          (i, idx) => `<div class="it">${i.imageUrl ? `<img class="thumb" src="${esc(i.imageUrl)}" alt="">` : '<div class="thumb ph"><i class="ti ti-photo"></i></div>'}
          <div class="nm"><b>${esc(i.name)}</b><div class="s muted">${esc(i.unit)} · ${money(i.price)} x ${qtyOf(i)}</div>${i.vendorId ? `<div style="margin-top:3px"><span class="badge b-warn" style="font-size:11px">3rd party</span> <span class="muted" style="font-size:12.5px">${esc(i.vendorName || "Vendor")}</span></div>` : ""}${
            removable ? `<button class="btn ghost sm" type="button" data-rm="${idx}" style="margin-top:6px;color:var(--err);border-color:var(--err)">Item nahi hai</button>` : ""
          }</div><b>${money(Number(i.price) * qtyOf(i))}</b></div>`
        )
        .join("")}</div>
      ${(() => {
        // Packing note: what has to be collected from third-party vendors for this order.
        const by = new Map();
        (o.items || []).forEach((i) => i.vendorId && by.set(i.vendorName || "Vendor", (by.get(i.vendorName || "Vendor") || 0) + qtyOf(i)));
        return by.size ? `<div class="hint" style="margin:-6px 0 10px;color:var(--warn);font-weight:700"><i class="ti ti-building-store"></i> Collect from vendor: ${[...by].map(([n, q]) => `${q} item${q === 1 ? "" : "s"} from ${esc(n)}`).join(", ")}</div>` : "";
      })()}
      ${
        canChangeItems(o) && (o.items || []).length === 1 && removedList.length
          ? '<div class="hint" style="margin-top:6px">Only one item is left. To take it out, cancel the whole order.</div>'
          : ""
      }
      ${
        removedList.length
          ? `<div class="items" style="margin-top:8px">${removedList
              .map(
                (r) => `<div class="it" style="opacity:.85"><div class="nm"><span style="text-decoration:line-through" class="muted">${esc(r.name)}</span>
                <div class="s" style="color:var(--err)">Removed · ${esc(reasonLabel(r.reason))} · ${esc(r.unit)} · Qty ${qtyOf(r)}</div></div>
                <span style="text-decoration:line-through" class="muted">${money(Number(r.price) * qtyOf(r))}</span></div>`
              )
              .join("")}</div>`
          : ""
      }
      <div class="bill">
        <div><span>Items</span><span>${money(itemsTotal(o))}</span></div>
        <div><span>${o.deliveryType === "pickup" ? "Pickup fee" : "Delivery fee"}</span><span>${money(o.deliveryFee)}</span></div>
        ${Number(o.extraDeliveryFee) > 0 ? `<div><span>Extra delivery charge</span><span>${money(o.extraDeliveryFee)}</span></div>` : ""}
        ${Number(o.heavyCharge) > 0 ? `<div><span>Heavy item charge</span><span>${money(o.heavyCharge)}</span></div>` : ""}
        <div><span>Handling fee</span><span>${money(handlingOf(o))}</span></div>
        <div class="tot"><span>Total</span><span>${money(o.totalAmount)}</span></div>
      </div>
      ${
        refundDue > 0 && (o.refundStatus === "pending" || o.refundStatus === "done")
          ? `<div style="margin-top:12px"><b style="color:${o.refundStatus === "pending" ? "var(--err)" : "var(--ok,#1F7A3D)"}">${
              o.refundStatus === "pending"
                ? `Refund pending: ${esc(money(refundDue))}. Send it from Razorpay, then mark it done.`
                : `Refund of ${esc(money(refundDue))} sent to the customer`
            }</b>${
              o.refundStatus === "pending" ? '<div style="margin-top:8px"><button class="btn ghost" type="button" data-refund>Mark refund as done</button></div>' : ""
            }</div>`
          : ""
      }
      ${
        o.status === "delivered" && typeof o.deliveryPhotoPath === "string" && o.deliveryPhotoPath.startsWith("deliveryProofs/")
          ? '<div class="field" style="margin-top:16px"><label class="f">Delivery photo</label><div id="dphoto" class="hint">Loading photo…</div></div>'
          : ""
      }
      <div class="field" style="margin-top:16px"${pickup ? " hidden" : ""}>
        <label class="f" for="agent">Delivery boy</label>
        <select class="in" id="agent"><option value="">Unassigned</option>
          ${ag.map((a) => `<option value="${esc(a.id)}" ${o.deliveryAgentId === a.id ? "selected" : ""}>${esc(a.name)}</option>`).join("")}</select>
        ${o.deliveryAgentId && !ag.some((a) => a.id === o.deliveryAgentId) ? `<div class="hint">Current: ${esc(o.deliveryAgentName)}</div>` : ""}
      </div>`;
    detail.footer.innerHTML = `
      <button class="btn ghost" type="button" data-print><i class="ti ti-printer"></i> Bill</button>
      ${isQrOrder(o) && o.paymentStatus !== "paid" && o.status !== "cancelled" ? '<button class="btn ghost" type="button" data-received style="color:#1F7A3D;border-color:#1F7A3D"><i class="ti ti-circle-check"></i> Payment received</button>' : ""}
      ${o.status !== "cancelled" && o.status !== "delivered" ? '<button class="btn ghost" type="button" data-cancel style="color:var(--err)">Cancel order</button>' : ""}
      ${next ? `<button class="btn" type="button" data-next="${next}">${esc(pickup && next === "delivered" ? "Mark as collected" : NEXT_LABEL[next])}</button>` : ""}`;

    paintHistory(o);

    // The photo the delivery boy took at hand-over. Only the path is stored on the order; Storage lets admins read it.
    const dp = $("#dphoto", detail.body);
    if (dp)
      getDownloadURL(storageRef(storage, o.deliveryPhotoPath))
        .then((url) => {
          if (!detail || openId !== o.id) return;
          dp.className = "";
          dp.innerHTML = `<a href="${esc(url)}" target="_blank" rel="noopener"><img src="${esc(url)}" alt="Delivery photo" style="display:block;max-width:100%;max-height:320px;border-radius:10px;border:1px solid var(--line,#ddd)"></a><div class="hint">Click the photo to open it full size.</div>`;
        })
        .catch(() => {
          if (dp.isConnected) dp.textContent = "The delivery photo could not be loaded.";
        });
    $$("[data-rm]", detail.body).forEach((b) => {
      b.onclick = () => {
        const idx = Number(b.dataset.rm);
        const item = (o.items || [])[idx];
        if (item) openRemoveDialog(o, idx, item);
      };
    });
    const rf = $("[data-refund]", detail.body);
    if (rf)
      rf.onclick = async () => {
        if (!(await confirmBox(`Tap Yes only after you have sent ${money(refundDue)} back from Razorpay. The customer will then see that it has been refunded.`, { okText: "Yes, sent", cancelText: "Not yet" }))) return;
        try {
          await updateDoc(doc(db, "orders", o.id), { refundStatus: "done", updatedAt: Date.now() });
          toast("Marked as refunded");
        } catch (err) {
          toast(errMsg(err), "err");
        }
      };
    $("#agent", detail.body).onchange = async (e) => {
      const id = e.target.value;
      const a = ag.find((x) => x.id === id);
      try {
        await updateDoc(doc(db, "orders", o.id), { deliveryAgentId: id, deliveryAgentName: a ? a.name : "", deliveryAgentPhone: a ? a.phone : "", assignedAt: Date.now() });
        toast("Delivery boy assigned");
      } catch (err) {
        toast(errMsg(err), "err");
      }
    };
    $("[data-print]", detail.footer).onclick = () => printBill(o);
    const nb = $("[data-next]", detail.footer);
    if (nb)
      nb.onclick = () =>
        busy(nb, async () => {
          try {
            await setStatus(o, nb.dataset.next);
            toast("Status updated");
          } catch (err) {
            toast(errMsg(err), "err");
          }
        });
    const rcv = $("[data-received]", detail.footer);
    if (rcv)
      rcv.onclick = async () => {
        if (!(await confirmBox(`Confirm that you have received ${money(o.totalAmount)} for this order in your UPI app or bank?`, { okText: "Yes, received", cancelText: "Not yet" }))) return;
        try {
          await updateDoc(doc(db, "orders", o.id), {
            paymentStatus: "paid",
            paidVia: "QR",
            paidAt: Date.now(),
            paymentConfirmedBy: (auth.currentUser && auth.currentUser.uid) || ""
          });
          toast("Payment marked as received");
        } catch (err) {
          toast(errMsg(err), "err");
        }
      };
    const cb = $("[data-cancel]", detail.footer);
    if (cb)
      cb.onclick = async () => {
        const qrNote = paidViaQr(o) ? " This order was paid by QR. Refund the customer manually." : "";
        if (!(await confirmBox(`Order #${orderNo(o)} will be cancelled and its stock returned to the shelf.${qrNote} Continue?`, { okText: "Yes, cancel", cancelText: "No", danger: true }))) return;
        try {
          await setStatus(o, "cancelled");
          toast("Order cancelled");
        } catch (err) {
          toast(errMsg(err), "err");
        }
      };
  }

  function openOrder(id) {
    const o = findOrder(id);
    if (!o) return;
    openId = id;
    histOpen = false;
    histAll = false;
    detail = modal({ title: `Order #${orderNo(o)}`, wide: true, onClose: () => { detail = null; openId = null; } });
    detail.body.innerHTML = '<div class="loading">Loading…</div>';
    drawDetail();
  }

  view.addEventListener("click", (e) => {
    const per = e.target.closest("[data-p]");
    if (per || e.target.closest("#d-clear")) {
      period = per ? per.dataset.p : "all";
      from = 0;
      to = 0;
      paintPeriods();
      subscribe();
      return;
    }
    if (e.target.closest("[data-web]")) {
      webOnly = !webOnly;
      drawList();
      return;
    }
    const chip = e.target.closest("[data-f]");
    if (chip) {
      filter = chip.dataset.f;
      drawList();
      return;
    }
    const row = e.target.closest(".row-card[data-id]");
    if (row) openOrder(row.dataset.id);
  });
  view.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    const row = e.target.closest(".row-card[data-id]");
    if (row) openOrder(row.dataset.id);
  });
  view.addEventListener("change", (e) => {
    if (e.target.id !== "d-from" && e.target.id !== "d-to") return;
    from = fromDateInput($("#d-from", view).value);
    to = fromDateInput($("#d-to", view).value);
    if (from && to && from > to) [from, to] = [to, from];
    period = from || to ? "dates" : "all";
    paintPeriods();
    subscribe();
  });
  $("#q", view).addEventListener("input", (e) => {
    search = e.target.value;
    drawList();
  });

  /** Loads the orders of the chosen dates (a live list). Changing the dates starts a new one. */
  function subscribe() {
    unsub();
    loadedDay = sod(Date.now());
    $("#list", view).innerHTML = '<div class="loading">Loading orders…</div>';
    const [a, b] = rangeOf(period, from, to);
    const q = period === "all"
      ? query(collection(db, "orders"), orderBy("createdAt", "desc"), limit(300))
      : query(collection(db, "orders"), ...[a > 0 && where("createdAt", ">=", a), b > 0 && where("createdAt", "<=", b)].filter(Boolean), orderBy("createdAt", "desc"), limit(1000));
    unsub = onSnapshot(
      q,
      (snap) => {
        // Unpaid / failed online orders are not real orders to fulfil, same as in the app.
        orders = snap.docs.map((d) => ({ ...d.data(), id: d.id })).filter((o) => !isUnpaidOnline(o));
        drawList();
        if (detail) drawDetail();
        if (pendingId) {
          const id = pendingId;
          pendingId = "";
          if (findOrder(id)) openOrder(id);
          else {
            // A link to an order from another day (e.g. from the dashboard): fetch just that one.
            getDoc(doc(db, "orders", id)).then((s) => {
              if (s.exists() && !isUnpaidOnline(s.data())) { extra.set(id, { ...s.data(), id }); openOrder(id); }
            }).catch(() => {});
          }
        }
      },
      (err) => {
        $("#list", view).innerHTML = `<div class="empty"><i class="ti ti-alert-triangle"></i>${esc(errMsg(err))}</div>`;
      }
    );
  }
  subscribe();
  // Left open past midnight: "Today" must move to the new day.
  const dayTimer = setInterval(() => {
    if ((period === "today" || (period === "dates" && !to)) && sod(Date.now()) !== loadedDay) subscribe();
  }, 60000);

  return () => {
    unsub();
    clearInterval(dayTimer);
    if (detail) detail.close();
  };
}
