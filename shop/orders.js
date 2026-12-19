// Champaran Mart website: the customer's orders. A list (newest first), one order with its live status steps, delivery partner,
// bill and payment, "Order again", and the rating form for a delivered order. Reads the same orders the app reads
// (orders where customerId == the customer) and writes feedback exactly like the app's feedback form.
import { auth, db, collection, query, where, onSnapshot, addDoc } from "/admin/js/fb.js";

let X = null; // shared things from shop.js: { S, $, esc, toast, showDialog, reorder }
const O = {
  orders: [], loaded: false, failed: false, started: false, uid: "",
  filter: "all", rate: { stars: 0, points: [], msg: "", busy: false, thanks: 0, forId: "" }
};

const GOOD = ["Items were fresh and of good quality", "Delivery was fast", "Delivery partner was courteous", "Packaging was clean and proper", "Prices were fair", "Ordering was easy"];
const BAD = ["Delivery was late", "An item was missing", "Items were not fresh", "Wrong item received", "Packaging was damaged or unclean", "Delivery partner was unprofessional", "Bill or price mismatch"];
const STAR_NAME = ["", "Very poor", "Poor", "Average", "Good", "Excellent"];
const STAR_HEAD = ["", "We are sorry your experience fell short.", "We are sorry. We will work to improve.", "Where could we have done better?", "Great to hear! What did you like?", "Thank you! What did you like?"];
const MSG_MAX = 200;

export function routeName() {
  const h = location.hash;
  if (h === "#/orders") return "list";
  if (/^#\/order\/.+/.test(h)) return "detail";
  if (/^#\/rate\/.+/.test(h)) return "rate";
  return "";
}
const routeId = () => { const m = location.hash.match(/^#\/(?:order|rate)\/(.+)$/); try { return m ? decodeURIComponent(m[1]) : ""; } catch (e) { return ""; } };

// ---- helpers ------------------------------------------------------------------------------------------------------------
const code = (o) => String(o.orderCode || "").trim() || String(Number(o.orderNumber) || 0).padStart(5, "0");
const isPickup = (o) => o.deliveryType === "pickup";
const isExpress = (o) => o.deliveryType === "express";
const isOver = (o) => o.status === "delivered" || o.status === "cancelled";
const itemsOf = (o) => (Array.isArray(o.items) ? o.items : []);
const qtyOf = (o) => itemsOf(o).reduce((n, i) => n + (Number(i.qty) || 0), 0);
const money = (n) => "₹" + Math.round(Number(n) || 0);
const safeImg = (u) => (typeof u === "string" && /^https:\/\//i.test(u.trim())) ? u.trim() : "";
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function when(ms) {
  const t = Number(ms); if (!(t > 0)) return "";
  const d = new Date(t); let h = d.getHours(); const ap = h >= 12 ? "pm" : "am"; h = h % 12 || 12;
  return `${d.getDate()} ${MONTHS[d.getMonth()]}, ${h}:${String(d.getMinutes()).padStart(2, "0")} ${ap}`;
}
function statusLabel(o) {
  if (o.status === "packed") return isPickup(o) ? "Ready for pickup" : "Packed";
  if (o.status === "out_for_delivery") return "Out for delivery";
  if (o.status === "delivered") return isPickup(o) ? "Collected" : "Delivered";
  if (o.status === "cancelled") return "Cancelled";
  return "Order placed";
}
const statusClass = (o) => o.status === "delivered" ? "ok" : o.status === "cancelled" ? "bad" : o.status === "placed" ? "new" : "run";
/** Orders whose online payment is waiting or failed were never confirmed, so they are not listed (as in the admin's list). */
const visible = (o) => o.paymentStatus !== "pending" && o.paymentStatus !== "failed";

// ---- live data ---------------------------------------------------------------------------------------------------------
function ensure() {
  const u = auth.currentUser;
  if (!u || (O.started && O.uid === u.uid)) return;
  O.started = true; O.uid = u.uid; O.loaded = false; O.failed = false;
  onSnapshot(query(collection(db, "orders"), where("customerId", "==", u.uid)), (s) => {
    O.orders = s.docs.map((d) => ({ ...d.data(), id: d.id })).filter(visible).sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
    O.loaded = true; O.failed = false; refresh();
  }, () => { O.loaded = true; O.failed = true; refresh(); });
}

// ---- rendering ---------------------------------------------------------------------------------------------------------
const thumbs = (o) => {
  const its = itemsOf(o), more = its.length - 2;
  return its.slice(0, 2).map((i) => { const u = safeImg(i.imageUrl); return `<span class="mth">${u ? `<img src="${X.esc(u)}" alt="" loading="lazy" data-oimg="${X.esc(String(i.name || "?"))}">` : X.esc(String(i.name || "?").charAt(0).toUpperCase())}</span>`; }).join("")
    + (more > 0 ? `<span class="mth mo">+${more}</span>` : "");
};
function cardHtml(o) {
  const over = isOver(o);
  return `<article class="moc" data-mo-open="${X.esc(o.id)}" tabindex="0" role="link" aria-label="Order ${X.esc(code(o))}, ${X.esc(statusLabel(o))}">
    <div class="mor"><b>Order ${X.esc(code(o))}${isExpress(o) ? ` <i class="mxp">EXPRESS</i>` : ""}${isPickup(o) ? ` <i class="mxp pk">PICKUP</i>` : ""}</b><span class="mst ${statusClass(o)}">${X.esc(statusLabel(o))}</span></div>
    <p class="mmeta">${qtyOf(o)} ${qtyOf(o) === 1 ? "item" : "items"} &middot; ${money(o.totalAmount)} &middot; ${X.esc(when(o.createdAt))}</p>
    <div class="mor"><span class="mths">${thumbs(o)}</span>
      ${over ? `<button type="button" class="ghost" data-mo-again="${X.esc(o.id)}">Order again</button>` : `<button type="button" class="go" data-mo-open="${X.esc(o.id)}">Track order</button>`}</div>
  </article>`;
}
function listHtml() {
  const all = O.orders, active = all.filter((o) => !isOver(o)), done = all.filter(isOver);
  const f = O.filter === "active" ? active : O.filter === "done" ? done : all;
  const chip = (k, label, n) => `<button type="button" class="mchip${O.filter === k ? " on" : ""}" data-mo-f="${k}">${label} ${n}</button>`;
  let body;
  if (!O.loaded) body = `<div class="sk" style="height:110px"></div><div class="sk" style="height:110px;margin-top:12px"></div>`;
  else if (O.failed) body = `<div class="empty">We could not load your orders. Please check your internet and try again.</div>`;
  else if (!all.length) body = `<div class="empty">You have not placed an order yet.<br><button type="button" class="go" style="margin-top:12px;width:auto;padding:0 22px" data-home="1">Start shopping</button></div>`;
  else if (!f.length) body = `<div class="empty">No orders here.</div>`;
  else body = f.map(cardHtml).join("");
  return `<div class="mow"><button class="back" type="button" data-home="1">&larr; Back to shop</button>
    <h1 class="ckh">My orders</h1>
    ${O.loaded && !O.failed && all.length ? `<div class="mchips">${chip("all", "All", all.length)}${chip("active", "Active", active.length)}${chip("done", "Done", done.length)}</div>` : ""}
    ${body}</div>`;
}

const STEPS = [["placed", "Order placed", "We have received your order", "createdAt"], ["packed", "Packed", "Your order is packed and ready to ship", "packedAt"],
  ["out_for_delivery", "Out for delivery", "Our delivery partner will soon deliver your order", "outForDeliveryAt"], ["delivered", "Delivered", "Your order has been delivered to your address", "deliveredAt"]];
function stepsHtml(o) {
  const pk = isPickup(o);
  const steps = STEPS.filter((s) => !(pk && s[0] === "out_for_delivery")).map((s) => {
    if (pk && s[0] === "packed") return [s[0], "Ready for pickup", "Your order is packed. Please collect it from the shop.", s[3]];
    if (pk && s[0] === "delivered") return [s[0], "Collected", "You have collected your order from the shop", s[3]];
    return s;
  });
  const cur = Math.max(0, steps.findIndex((s) => s[0] === o.status));
  const cancelled = o.status === "cancelled";
  return `<ol class="msteps">${steps.map((s, i) => {
    const st = cancelled ? (i === 0 ? "done" : "todo") : i < cur ? "done" : i === cur ? (o.status === "delivered" ? "done" : "now") : "todo";
    const t = when(o[s[3]]);
    return `<li class="${st}"><span class="dot">${st === "done" ? "&#10003;" : ""}</span><div><b>${X.esc(s[1])}</b><small>${X.esc(s[2])}</small>${t && st !== "todo" ? `<em>${X.esc(t)}</em>` : ""}</div></li>`;
  }).join("")}</ol>`;
}
function etaHtml(o) {
  let head, big;
  if (o.status === "delivered") { head = isPickup(o) ? "Collected" : "Delivered"; big = when(o.deliveredAt); }
  else if (o.status === "cancelled") { head = "Order cancelled"; big = ""; }
  else if (isPickup(o)) { head = "Pickup from the shop"; big = "We will pack it for you"; }
  else { head = "Estimated delivery"; big = isExpress(o) ? "30-45 Min!" : "1-2 Hours!"; }
  return `<p class="mmeta" style="margin:0">${X.esc(head)}</p>${big ? `<p class="meta-big">${X.esc(big)}</p>` : ""}`;
}
function partnerHtml(o) {
  const name = String(o.deliveryAgentName || "").trim();
  if (!(String(o.deliveryAgentId || "") && name) || isPickup(o)) return "";
  const ini = name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join("");
  const phone = String(o.deliveryAgentPhone || "").replace(/[^\d+]/g, "");
  const canCall = phone && o.status !== "delivered" && o.status !== "cancelled";
  const sub = o.status === "cancelled" ? "" : o.status === "delivered" ? "Delivered your order" : o.status === "out_for_delivery" ? "On the way to you" : "Assigned to your order";
  return `<section class="ckc mpart"><span class="mav">${X.esc(ini)}</span><div class="ot"><b>${X.esc(name)}</b>${sub ? `<span>${sub}</span>` : ""}</div>
    ${canCall ? `<a class="go mcall" href="tel:${X.esc(phone)}">Call ${X.esc(name.split(/\s+/)[0])}</a>` : ""}</section>`;
}
function billHtml(o) {
  const its = itemsOf(o);
  const itemsTotal = its.reduce((n, i) => n + (Number(i.price) || 0) * (Number(i.qty) || 0), 0);
  const saved = its.reduce((n, i) => n + (Number(i.mrp) > Number(i.price) ? (Number(i.mrp) - Number(i.price)) * (Number(i.qty) || 0) : 0), 0);
  const handling = Number(o.handlingFee) || 0, del = Number(o.deliveryFee) || 0, extra = Number(o.extraDeliveryFee) || 0, heavy = Number(o.heavyCharge) || 0;
  const delLabel = isExpress(o) ? "Express delivery fee" : isPickup(o) ? "Pickup fee" : "Delivery fee";
  let pay;
  if (o.paymentMethod === "QR") pay = o.paymentStatus === "paid" ? "Payment : Pay by QR, paid" : "Payment : Pay by QR, not paid yet";
  else if (o.paymentMethod === "UPI") pay = o.paymentStatus === "paid" ? "Payment : UPI, paid" : "Payment : UPI";
  else pay = "Payment : Cash on delivery";
  const removed = Array.isArray(o.removedItems) ? o.removedItems : [];
  const refund = Number(o.refundDue) > 0 && o.refundStatus ? (o.refundStatus === "done" ? `${money(o.refundDue)} has been refunded to your account.` : `${money(o.refundDue)} will be refunded to your account.`) : "";
  return `<section class="ckc"><h2>Items and bill</h2>
    ${its.map((i) => `<div class="msl"><span class="mth">${safeImg(i.imageUrl) ? `<img src="${X.esc(safeImg(i.imageUrl))}" alt="" loading="lazy" data-oimg="${X.esc(String(i.name || "?"))}">` : X.esc(String(i.name || "?").charAt(0).toUpperCase())}</span><span class="mn"><b>${X.esc(i.name || "")}</b><small>${X.esc(i.unit || "")} &times; ${Number(i.qty) || 0}</small></span><span>${money((Number(i.price) || 0) * (Number(i.qty) || 0))}</span></div>`).join("")}
    ${removed.map((r) => `<div class="msl rm"><span class="mn"><b>${X.esc(r.name || "")}</b><small>Removed &middot; ${X.esc(r.unit || "")} &times; ${Number(r.qty) || 0}${r.message ? `<br>${X.esc(r.message)}` : ""}</small></span></div>`).join("")}
    <div class="mbill"><div class="sl"><span>Item total</span><span>${money(itemsTotal)}</span></div>
    ${saved > 0 ? `<div class="sl ok"><span>You saved</span><span>${money(saved)}</span></div>` : ""}
    <div class="sl"><span>${delLabel}</span><span>${del > 0 ? money(del) : "Free"}</span></div>
    ${extra > 0 ? `<div class="sl"><span>Extra delivery charge</span><span>${money(extra)}</span></div>` : ""}
    ${heavy > 0 ? `<div class="sl"><span>Heavy item charge</span><span>${money(heavy)}</span></div>` : ""}
    ${handling > 0 ? `<div class="sl"><span>Handling fee</span><span>${money(handling)}</span></div>` : ""}
    <div class="sl tot"><span>Total</span><span>${money(o.totalAmount)}</span></div></div>
    <p class="mmeta" style="margin:10px 0 0">${X.esc(pay)}</p>
    ${refund ? `<p class="okn" style="margin:10px 0 0">${X.esc(refund)}</p>` : ""}
  </section>`;
}
function detailHtml() {
  const back = `<button class="back" type="button" data-mo-back>&larr; My orders</button>`;
  const o = O.orders.find((x) => x.id === routeId());
  if (!o) return `<div class="mow">${back}${O.loaded ? `<div class="empty">We could not find this order.</div>` : `<div class="sk" style="height:220px"></div>`}</div>`;
  const over = isOver(o);
  return `<div class="mow">${back}
    <div class="mor" style="margin:6px 0 12px"><h1 class="ckh" style="margin:0">Order ${X.esc(code(o))}</h1><span class="mst ${statusClass(o)}">${X.esc(statusLabel(o))}</span></div>
    <p class="mmeta" style="margin:0 0 12px">Placed ${X.esc(when(o.createdAt))}${isExpress(o) ? " &middot; Express" : ""}${isPickup(o) ? " &middot; Pickup from the shop" : ""}</p>
    <div class="mgrid"><div>
      <section class="ckc">${etaHtml(o)}${stepsHtml(o)}</section>
      ${partnerHtml(o)}
      ${o.status === "delivered" ? `<section class="ckc"><h2>How was your order?</h2><p class="mut">Tell us how it went. It helps us serve you better.</p><button type="button" class="go" data-mo-rate="${X.esc(o.id)}">Rate your order</button></section>` : ""}
    </div><div>
      ${billHtml(o)}
      <section class="ckc"><h2>${isPickup(o) ? "Collect from" : "Delivering to"}</h2><p class="mut" style="margin:0">${isPickup(o) ? "Champaran Mart, Chanpatia, West Champaran" : X.esc(o.address || "")}</p></section>
      ${over ? `<button type="button" class="ghost wide" data-mo-again="${X.esc(o.id)}">Order again</button>` : ""}
    </div></div></div>`;
}

function rateHtml() {
  const back = `<button class="back" type="button" data-mo-back>&larr; My orders</button>`;
  const o = O.orders.find((x) => x.id === routeId());
  const R = O.rate;
  if (R.thanks) {
    const low = R.thanks <= 2;
    return `<div class="mow">${back}<div class="okbox"><div style="font-size:34px">&#10003;</div><h1>Thank you for your feedback</h1>
      <p>${low ? "We apologise for the inconvenience. Our team will contact you shortly." : "Your feedback helps us serve you better. We look forward to serving you again."}</p></div>
      <div class="brow"><button type="button" class="go" data-mo-back>Done</button></div></div>`;
  }
  if (!o) return `<div class="mow">${back}${O.loaded ? `<div class="empty">This order is not available for feedback.</div>` : `<div class="sk" style="height:220px"></div>`}</div>`;
  if (o.status !== "delivered") return `<div class="mow">${back}<div class="empty">You can rate an order once it has been delivered.</div></div>`;
  const list = R.stars >= 4 ? GOOD : R.stars >= 1 ? BAD : [];
  const sec = R.stars === 5 ? "What did you like?" : R.stars === 4 ? "What was good?" : R.stars === 3 ? "What could be improved?" : "What went wrong? (select all that apply)";
  return `<div class="mow mrate"><button class="back" type="button" data-mo-detail="${X.esc(o.id)}">&larr; Order ${X.esc(code(o))}</button>
    <div class="ckc"><h1 class="ckh" style="margin-top:0">How was your order?</h1>
    <p class="mut">Order ${X.esc(code(o))} &middot; Delivered</p>
    <div class="mstars" role="radiogroup" aria-label="Rating">${[1, 2, 3, 4, 5].map((i) => `<button type="button" role="radio" aria-checked="${R.stars === i}" aria-label="${i} star${i > 1 ? "s" : ""}" class="mstar${i <= R.stars ? " on" : ""}" data-mo-star="${i}">&#9733;</button>`).join("")}</div>
    <p class="mut" style="margin-top:6px"><b>${R.stars ? X.esc(STAR_NAME[R.stars]) : "Tap a star to rate your order"}</b>${R.stars ? ` &middot; ${X.esc(STAR_HEAD[R.stars])}` : ""}</p>
    ${list.length ? `<h2 style="margin:14px 0 8px;font-size:14.5px">${sec}</h2><div class="mpts">${list.map((p) => `<button type="button" class="chip${R.points.includes(p) ? " on" : ""}" data-mo-pt="${X.esc(p)}">${X.esc(p)}</button>`).join("")}</div>` : ""}
    <label class="fld" style="margin-top:14px">Anything else you would like to share? (optional)
      <textarea id="mmsg" maxlength="${MSG_MAX}" rows="3" placeholder="Share your experience here..." data-mo-msg>${X.esc(R.msg)}</textarea></label>
    <p class="mut" style="text-align:right;margin:4px 0 0" id="mcnt">${R.msg.length} / ${MSG_MAX}</p>
    <div class="brow"><button type="button" class="ghost" data-mo-back>Maybe later</button><button type="button" class="go" data-mo-send${R.busy ? " disabled" : ""}>${R.busy ? "Sending..." : "Submit feedback"}</button></div>
    </div></div>`;
}

export function show() {
  const main = X.$("main"); if (!main) return;
  const r = routeName(); if (!r) return;
  ensure();
  if (r !== "rate") O.rate.thanks = 0;
  if (r === "rate" && O.rate.forId !== routeId()) O.rate = { stars: 0, points: [], msg: "", busy: false, thanks: 0, forId: routeId() };
  main.innerHTML = r === "list" ? listHtml() : r === "detail" ? detailHtml() : rateHtml();
}
let drawn = "";
/** Redraws when the data changes, but never while the customer is typing the message of the rating form. */
export function refresh() {
  const r = routeName(); if (!r) return;
  ensure();
  const ae = document.activeElement;
  if (r === "rate" && ae && ae.closest && ae.closest("#main") && ae.tagName === "TEXTAREA") return;
  const key = r + routeId();
  const y = window.scrollY;
  show();
  if (key === drawn) window.scrollTo(0, y);
  drawn = key;
}

// ---- actions -----------------------------------------------------------------------------------------------------------
async function sendFeedback() {
  const R = O.rate, o = O.orders.find((x) => x.id === routeId());
  if (R.busy) return;
  if (!o || o.status !== "delivered") return X.showDialog("Not available", "You can rate an order once it has been delivered.");
  if (!(R.stars >= 1)) return X.showDialog("Choose a rating", "Please select a star rating first.");
  const u = auth.currentUser; if (!u) return;
  const its = itemsOf(o), first = its[0] ? String(its[0].name || "") : "";
  const summary = its.length <= 1 ? first : its.length === 2 ? `${first} and 1 more item` : `${first} and ${its.length - 1} more items`;
  R.busy = true; show();
  try {
    await addDoc(collection(db, "feedback"), {
      orderId: o.id, orderCode: code(o), customerId: u.uid,
      customerName: String((X.S.profile && X.S.profile.name) || o.customerName || ""), customerPhone: String((X.S.profile && X.S.profile.phone) || o.customerPhone || ""),
      rating: R.stars, points: R.points.slice(0, 14), message: R.msg.trim().slice(0, MSG_MAX),
      agentName: String(o.deliveryAgentName || ""), source: String(o.source || ""), orderTotal: Number(o.totalAmount) || 0, itemsSummary: summary,
      createdAt: Date.now(), adminRead: false, readAt: 0
    });
    R.busy = false; R.thanks = R.stars; window.scrollTo(0, 0); show();
  } catch (e) {
    R.busy = false; show();
    X.showDialog("Could not send feedback", "Please check your internet and try again.");
  }
}

export function initOrders(ctx) {
  X = ctx;
  const main = X.$("main");
  main.addEventListener("click", (e) => {
    if (!routeName()) return;
    const hit = (s) => e.target.closest(s);
    let el;
    if ((el = hit("[data-mo-again]"))) { e.stopPropagation(); const o = O.orders.find((x) => x.id === el.dataset.moAgain); if (o) X.reorder(o); return; }
    if ((el = hit("[data-mo-f]"))) { O.filter = el.dataset.moF; show(); return; }
    if ((el = hit("[data-mo-rate]"))) { location.hash = "#/rate/" + encodeURIComponent(el.dataset.moRate); return; }
    if ((el = hit("[data-mo-detail]"))) { location.hash = "#/order/" + encodeURIComponent(el.dataset.moDetail); return; }
    if (hit("[data-mo-back]")) { location.hash = "#/orders"; return; }
    if ((el = hit("[data-mo-star]"))) {
      const R = O.rate, n = Number(el.dataset.moStar), was = R.stars >= 4;
      R.stars = n; if (was !== (n >= 4)) R.points = []; show(); const b = main.querySelector(`[data-mo-star="${n}"]`); if (b) b.focus(); return;
    }
    if ((el = hit("[data-mo-pt]"))) {
      const p = el.dataset.moPt, R = O.rate, i = R.points.indexOf(p);
      if (i >= 0) R.points.splice(i, 1); else R.points.push(p);
      el.classList.toggle("on", i < 0); return;
    }
    if (hit("[data-mo-send]")) return void sendFeedback();
    if ((el = hit("[data-mo-open]"))) { location.hash = "#/order/" + encodeURIComponent(el.dataset.moOpen); return; }
  });
  main.addEventListener("keydown", (e) => {
    if (!routeName()) return;
    const c = e.target.closest && e.target.closest(".moc");
    if (c && e.target === c && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); location.hash = "#/order/" + encodeURIComponent(c.dataset.moOpen); }
  });
  main.addEventListener("input", (e) => {
    if (!e.target.matches || !e.target.matches("[data-mo-msg]")) return;
    O.rate.msg = e.target.value.slice(0, MSG_MAX);
    const c = X.$("mcnt"); if (c) c.textContent = `${O.rate.msg.length} / ${MSG_MAX}`;
  });
  // A photo that fails to load falls back to the first letter of the name.
  document.addEventListener("error", (e) => {
    const img = e.target;
    if (!img || img.tagName !== "IMG" || !img.hasAttribute("data-oimg")) return;
    const box = img.parentElement, name = img.getAttribute("data-oimg") || "?";
    img.remove(); box.insertBefore(document.createTextNode(name.trim().charAt(0).toUpperCase() || "?"), box.firstChild);
  }, true);
}
