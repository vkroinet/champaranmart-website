// Champaran Mart website: checkout. Places the order exactly like the app's OrderRepository.placeOrder (one Firestore transaction:
// stock check, admin limits, fresh fees, running counter, order document), so the app and the admin panel see it the same way.
// Cash on delivery only for now; online payment (UPI / QR) comes in a later step.
import {
  auth, db, doc, setDoc, updateDoc, addDoc, deleteDoc, collection, runTransaction, writeBatch, increment
} from "/admin/js/fb.js";

let X = null; // shared things from shop.js: { S, $, esc, rupee, showDialog, toast, lineWarning, openDrawer, variantsOf }
const C = {
  del: "standard", pay: "cod", addrId: "", form: null, busy: false, done: null, delArm: "",
  vpick: "", vname: "", requested: "", linking: false
};
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // same letters as the app's order ids (no 0/O, 1/I/L)

const num = (v, d) => (typeof v === "number" && isFinite(v) ? v : d);
export const routeName = () => (location.hash === "#/checkout" ? "checkout" : location.hash === "#/done" ? "done" : "");

function orderCode() {
  let out = "";
  const buf = new Uint8Array(32);
  while (out.length < 7) {
    crypto.getRandomValues(buf);
    for (const b of buf) { if (b < 248 && out.length < 7) out += ALPHABET[b % ALPHABET.length]; } // 248 = 31 * 8, so every letter is equally likely
  }
  return out;
}


/**
 * The heavy-item charge of each cart / order line (same rule as the app and the server's payment check): a per-item product charges
 * every line by its quantity, a once-per-order product puts its charge on its first line only. All 0 when the admin's master switch is
 * off or the customer collects from the shop.
 */
function heavyPerLine(lines, productOf, masterOn, pickup) {
  if (!masterOn || pickup) return lines.map(() => 0);
  const seen = new Set();
  return lines.map((l) => {
    const p = productOf(l.productId);
    const c = p && p.heavyEnabled === true ? Number(p.heavyCharge) || 0 : 0;
    const q = Number(l.qty) || 0;
    if (!(c > 0) || q <= 0) return 0;
    if (p.heavyMode === "order") { if (seen.has(l.productId)) return 0; seen.add(l.productId); return c; }
    return c * q;
  });
}

// ---- fees (same rules as the app's FeeSettings) --------------------------------------------------------------------------
function fees(d) {
  d = d || X.S.fees || {};
  return {
    deliveryFee: num(d.deliveryFee, 25), freeDeliveryAbove: num(d.freeDeliveryAbove, 99), handlingFee: Math.max(0, num(d.handlingFee, 5)),
    expressEnabled: d.expressEnabled !== false, expressFee: Math.max(0, num(d.expressFee, 30)),
    codEnabled: d.codEnabled !== false, pickupEnabled: d.pickupEnabled !== false, pickupFee: Math.max(0, num(d.pickupFee, 0)), heavyEnabled: d.heavyEnabled !== false
  };
}
function deliveryFeeFor(f, items, type, free) {
  if (type === "pickup") return f.pickupFee;
  if (type === "express") return f.expressFee;
  if (free) return 0;
  return f.deliveryFee > 0 && items < f.freeDeliveryAbove ? f.deliveryFee : 0;
}
/** The delivery option that applies: what the customer picked, unless the admin has switched it off. */
function delType() {
  const f = fees();
  if (C.del === "express" && f.expressEnabled) return "express";
  if (C.del === "pickup" && f.pickupEnabled) return "pickup";
  return "standard";
}
function totals() {
  const S = X.S, f = fees(), type = delType();
  const items = S.cart.reduce((n, l) => n + (Number(l.price) || 0) * (Number(l.qty) || 0), 0);
  const count = S.cart.reduce((n, l) => n + (Number(l.qty) || 0), 0);
  const free = !!(S.profile && S.profile.freeDelivery === true);
  const delivery = deliveryFeeFor(f, items, type, free);
  // A far village carries an extra delivery charge set by the admin (never for pickup).
  const vil = S.villages.find((v) => v.id === String((S.profile && S.profile.villageId) || ""));
  const extra = type === "pickup" ? 0 : Math.max(0, Number(vil && vil.extraFee) || 0);
  // Heavy products carry their own charge (per item or once per order); none for pickup or when the admin switched it off.
  const heavyOf = (pickup) => heavyPerLine(S.cart, (id) => S.pById.get(id), f.heavyEnabled, pickup).reduce((n, x) => n + x, 0);
  const heavy = heavyOf(type === "pickup");
  return { items, count, delivery, extra, heavy, heavyStd: heavyOf(false), handling: f.handlingFee, total: items + delivery + extra + heavy + f.handlingFee, type, f, free };
}

// ---- delivery area (same rules as the app's serviceStateFor) -----------------------------------------------------------
function serviceState() {
  const S = X.S;
  if (!S.loaded.v) return { k: "checking" };
  if (S.service && S.service.ordersEnabled === false) return { k: "closed" };
  const p = S.profile || {}, vid = String(p.villageId || "");
  if (!vid) return { k: "notset" };
  const own = S.villages.find((v) => v.id === vid);
  if (own && own.active === true) return { k: "open", name: own.name };
  return { k: "notserved", name: String(p.village || "").trim() || (own ? own.name : "") };
}
const activeVillages = () => X.S.villages.filter((v) => v.active === true).slice().sort((a, b) => String(a.name).localeCompare(String(b.name)));
const sameName = (a, b) => { const n = (s) => String(s || "").trim().replace(/\s+/g, " ").toLowerCase(); return !!n(a) && n(a) === n(b); };

/** A customer who typed a village that wasn't on the list is "unlisted"; once the admin adds it, link them automatically (as the app does). */
function linkVillageWhenListed() {
  const S = X.S, p = S.profile;
  if (C.linking || !p || !S.loaded.v || !auth.currentUser) return;
  const vid = String(p.villageId || "");
  if (vid && vid !== "unlisted") return;
  const m = S.villages.find((v) => v.active === true && sameName(v.name, p.village));
  if (!m) return;
  C.linking = true;
  updateDoc(doc(db, "users", auth.currentUser.uid), { villageId: m.id, village: m.name }).catch(() => {}).finally(() => { C.linking = false; });
}

// ---- addresses ---------------------------------------------------------------------------------------------------------
function selectedAddress() {
  const list = X.S.addresses;
  return list.find((a) => a.id === C.addrId) || list.find((a) => a.selected) || list[0] || null;
}
const orderAddressText = (a) => {
  const village = String((X.S.profile && X.S.profile.village) || "").trim();
  const base = [String(a.line1 || "").trim(), String(a.area || "").trim(), village].filter(Boolean).join(", ");
  return a.pincode ? `${base} - ${a.pincode}` : base;
};
async function chooseAddress(id) {
  C.addrId = id; show();
  try { // keep the app's "selected" flag in step, so the app opens with the same address
    const b = writeBatch(db), col = (x) => doc(db, "users", auth.currentUser.uid, "addresses", x);
    X.S.addresses.forEach((a) => { if (a.id !== id) b.update(col(a.id), { selected: false }); });
    b.update(col(id), { selected: true });
    await b.commit();
  } catch (e) { /* the choice already works on this page */ }
}
async function saveAddress() {
  const f = C.form; if (!f) return;
  const line1 = String(f.line1 || "").trim(), area = String(f.area || "").trim(), pin = String(f.pincode || "").trim();
  f.err = "";
  if (line1.length < 5) f.err = "Write your house, street or area (at least 5 letters).";
  else if (pin && !/^\d{6}$/.test(pin)) f.err = "Pincode must be 6 digits, or leave it empty.";
  if (f.err) return show();
  f.busy = true; show();
  try {
    const col = collection(db, "users", auth.currentUser.uid, "addresses");
    const data = { label: f.label, line1, area, city: "", pincode: pin, lat: 0, lng: 0, forSelf: true, contactName: "", contactPhone: "" };
    let id = f.id;
    if (id) {
      await updateDoc(doc(col, id), data);
    } else {
      const ref = doc(col);
      id = ref.id;
      await setDoc(ref, { ...data, id, selected: false, createdAt: Date.now() });
    }
    C.form = null; C.addrId = id;
    await chooseAddress(id);
    X.toast("Address saved.");
  } catch (e) { f.busy = false; f.err = "Could not save the address. Please check your internet and try again."; show(); }
}
async function deleteAddress(id) {
  try {
    await deleteDoc(doc(db, "users", auth.currentUser.uid, "addresses", id));
    if (C.addrId === id) C.addrId = ""; C.delArm = ""; show();
  } catch (e) { X.showDialog("Could not delete", "We could not delete this address. Please try again."); }
}

// ---- village (same as the app's chooser) ---------------------------------------------------------------------------------
async function saveVillage() {
  const v = X.S.villages.find((x) => x.id === C.vpick);
  if (!v) return X.toast("Choose your village first.");
  try { await updateDoc(doc(db, "users", auth.currentUser.uid), { villageId: v.id, village: v.name }); C.vpick = ""; X.toast(`Your village is now ${v.name}.`); }
  catch (e) { X.showDialog("Could not save", "We could not save your village. Please try again."); }
}
async function requestVillage() {
  const name = C.vname.trim();
  if (name.length < 2) return X.toast("Type the name of your village.");
  const uid = auth.currentUser.uid;
  try {
    await updateDoc(doc(db, "users", uid), { villageId: "unlisted", village: name });
    const ref = doc(collection(db, "villageRequests"));
    await setDoc(ref, { id: ref.id, name, uid, phone: String((X.S.profile && X.S.profile.phone) || ""), createdAt: Date.now() });
    C.requested = name; C.vname = ""; show();
  } catch (e) { X.showDialog("Could not send", "We could not send your village to the shop. Please try again."); }
}

// ---- placing the order -------------------------------------------------------------------------------------------------
class OrderProblem extends Error {}
async function place() {
  const S = X.S;
  if (C.busy) return;
  if (!S.cart.length) return X.showDialog("Your cart is empty", "Add items from the shop before placing an order.");
  if (S.cart.some((l) => X.lineWarning(l))) return X.showDialog("Check your cart", "Some items in your cart are out of stock or no longer available. Please update your cart first.");
  const addr = selectedAddress();
  if (!addr || String(addr.line1 || "").trim().length < 5) return X.showDialog("Select a delivery address", "Please add or select a delivery address first.");
  if (serviceState().k !== "open") return X.showDialog("We cannot deliver yet", "Your village is not on our delivery list right now, so the order cannot be placed.");
  if (!fees().codEnabled) return X.showDialog("Payment not available", "Cash on delivery is switched off right now. Please pay online in the Champaran Mart app.");
  const uid = auth.currentUser.uid, profile = S.profile || {};
  const type = delType();
  const lines = S.cart.map((l) => ({
    productId: String(l.productId || ""), name: String(l.name || ""), unit: String(l.unit || ""), price: Number(l.price) || 0,
    qty: Math.max(1, Math.floor(Number(l.qty) || 1)), imageUrl: String(l.imageUrl || ""), variantId: String(l.variantId || ""), mrp: Number(l.mrp) || 0
  }));
  const itemsTotal = lines.reduce((n, l) => n + l.price * l.qty, 0);
  const totalItems = lines.reduce((n, l) => n + l.qty, 0);
  const cartIds = S.cart.map((l) => l._id);
  const addressText = orderAddressText(addr);
  const orderRef = doc(collection(db, "orders"));
  const code = orderCode();
  C.busy = true; refresh();
  let result = null;
  try {
    result = await runTransaction(db, async (tx) => {
      // 1. every read first
      const counterSnap = await tx.get(doc(db, "counters", "orders"));
      const feesSnap = await tx.get(doc(db, "settings", "fees"));
      const limitSnap = await tx.get(doc(db, "settings", "orderLimit"));
      const userSnap = await tx.get(doc(db, "users", uid));
      const villageId = userSnap.exists() ? String(userSnap.data().villageId || "") : "";
      const villageSnap = villageId && villageId !== "unlisted" ? await tx.get(doc(db, "villages", villageId)) : null;
      const ids = [...new Set(lines.map((l) => l.productId))];
      const snaps = {};
      for (const id of ids) snaps[id] = await tx.get(doc(db, "products", id));
      const f = fees(feesSnap.exists() ? feesSnap.data() : {});
      const maxItems = limitSnap.exists() ? Math.max(0, Number(limitSnap.data().maxItemsPerOrder) || 0) : 0;
      if (maxItems > 0 && totalItems > maxItems) throw new OrderProblem(`You can order a maximum of ${maxItems} items in one order. Please remove some items, or place the rest as a separate order.`);
      if (type === "express" && !f.expressEnabled) throw new OrderProblem("Express delivery is currently unavailable. Please choose standard delivery and place your order again.");
      if (type === "pickup" && !f.pickupEnabled) throw new OrderProblem("Collect from the shop is currently unavailable. Please choose a delivery option and place your order again.");
      if (!f.codEnabled) throw new OrderProblem("Cash on delivery is currently unavailable. Please pay online in the Champaran Mart app.");
      const freeDelivery = userSnap.exists() && userSnap.data().freeDelivery === true;
      const deliveryFee = deliveryFeeFor(f, itemsTotal, type, freeDelivery);
      const handlingFee = f.handlingFee;
      // A far village carries an extra delivery charge set by the admin (never for pickup), stored on the order as its own line.
      const extraDeliveryFee = type === "pickup" || !villageSnap || !villageSnap.exists() ? 0 : Math.max(0, Number(villageSnap.data().extraFee) || 0);
      const baseTotal = itemsTotal + deliveryFee + extraDeliveryFee + handlingFee;
      // Heavy products add their own charge (per item or once per order) unless the admin switched it off or the customer collects; each line carries its share.
      const heavyOfLine = heavyPerLine(lines, (id) => (snaps[id] && snaps[id].exists() ? snaps[id].data() : null), f.heavyEnabled, type === "pickup");
      const heavyCharge = heavyOfLine.reduce((n, x) => n + x, 0);
      const total = baseTotal + heavyCharge;
      const nextNumber = (counterSnap.exists() ? Number(counterSnap.data().lastNumber) || 0 : 0) + 1;

      // 2. stock check for every line, all problems together (a product with sizes keeps its stock in the size)
      const problems = [], sizeIndex = [], needed = {};
      lines.forEach((it) => {
        const label = it.unit ? `${it.name} (${it.unit})` : it.name;
        const snap = snaps[it.productId], p = snap && snap.exists() ? snap.data() : null;
        if (!p || p.active === false) { problems.push(`${label} is no longer available.`); sizeIndex.push(-1); return; }
        const vs = Array.isArray(p.variants) ? p.variants : [];
        let idx = -1, avail;
        if (!vs.length) avail = Number(p.stock) || 0;
        else {
          idx = it.variantId ? vs.findIndex((v) => v.id === it.variantId) : vs.findIndex((v) => v.label === it.unit);
          if (idx < 0) { problems.push(`${label} is no longer available. Please remove it from your cart and add it again.`); sizeIndex.push(-1); return; }
          avail = Number(vs[idx].stock) || 0;
        }
        sizeIndex.push(idx);
        const key = `${it.productId}#${idx}`;
        needed[key] = (needed[key] || 0) + it.qty;
        if (avail <= 0) problems.push(`${label} is out of stock.`);
        else if (avail < needed[key]) problems.push(`Only ${avail} left for ${label}.`);
      });
      if (problems.length) throw new OrderProblem(problems.join("\n") + "\nPlease update your cart and try again.");

      // 3. writes: stock down (one write per product), counter up, the order
      ids.forEach((pid) => {
        const p = snaps[pid].data();
        let variants = Array.isArray(p.variants) ? p.variants : [], plain = 0, changed = false;
        lines.forEach((it, i) => {
          if (it.productId !== pid) return;
          if (sizeIndex[i] >= 0) { variants = variants.map((v, k) => (k === sizeIndex[i] ? { ...v, stock: (Number(v.stock) || 0) - it.qty } : v)); changed = true; }
          else plain += it.qty;
        });
        const upd = {};
        if (plain > 0) upd.stock = increment(-plain);
        if (changed) upd.variants = variants;
        if (Object.keys(upd).length) tx.update(snaps[pid].ref, upd);
      });
      tx.set(doc(db, "counters", "orders"), { lastNumber: nextNumber });
      const now = Date.now();
      // A line of a third-party product carries its vendor and what the vendor gets per item (stamped now, so later edits never change this order).
      const orderLines = lines.map((it, i) => {
        const p = snaps[it.productId] && snaps[it.productId].exists() ? snaps[it.productId].data() : null;
        if (!p || !p.vendorId) return it;
        const vs = Array.isArray(p.variants) ? p.variants : [];
        const v = sizeIndex[i] >= 0 ? vs[sizeIndex[i]] : null;
        let pay;
        if (p.vendorModel === "pct") pay = (it.price * (100 - Math.min(100, Math.max(0, Number(p.vendorPct) || 0)))) / 100;
        else pay = v && Number(v.vendorCost) > 0 ? Number(v.vendorCost) : Number(p.vendorCost) || 0;
        return { ...it, vendorId: String(p.vendorId), vendorName: String(p.vendorName || ""), vendorPay: Math.round(Math.max(0, pay) * 100) / 100 };
      }).map((it, i) => (heavyOfLine[i] > 0 ? { ...it, heavyFee: heavyOfLine[i] } : it));
      tx.set(orderRef, {
        id: orderRef.id, orderNumber: nextNumber, orderCode: code, customerId: uid,
        customerName: String(profile.name || ""), customerPhone: String(addr.contactPhone || "") || String(profile.phone || ""),
        items: orderLines, totalItems, totalAmount: total, deliveryFee, extraDeliveryFee, heavyCharge, handlingFee, deliveryType: type, status: "placed",
        address: addressText, lat: 0, lng: 0, source: "web", paymentMethod: "COD", paymentStatus: "", razorpayOrderId: "", razorpayPaymentId: "",
        qrClaimedAt: 0, paidVia: "", paidAt: 0, paymentConfirmedBy: "", deliveryAgentId: "", deliveryAgentName: "", deliveryAgentPhone: "",
        assignedAt: 0, createdAt: now, updatedAt: now, packedAt: 0, outForDeliveryAt: 0, deliveredAt: 0, deliveryPhotoPath: "",
        removedItems: [], refundDue: 0, refundStatus: ""
      });
      return { total, type };
    });
  } catch (e) {
    C.busy = false;
    if (e instanceof OrderProblem) X.showDialog("Could not place your order", e.message);
    else if (e && e.code === "permission-denied") X.showDialog("Could not place your order", "Your order was not accepted. Ordering may be paused, or your village may not be on our delivery list. Please call us on +91 91281 31544.");
    else X.showDialog("Could not place your order", "Something went wrong. Please check your internet and try again.");
    refresh(); return;
  }
  // The order is placed: show the done page at once, then empty the cart (same lines as the app does) and remember the address line.
  C.busy = false; C.del = "standard";
  C.done = { code, total: result.total, type: result.type, address: addressText };
  location.hash = "#/done";
  const clearCart = async () => {
    const b = writeBatch(db);
    cartIds.forEach((id) => b.delete(doc(db, "users", uid, "cart", id)));
    await b.commit();
  };
  try { await clearCart(); } catch (e) { try { await new Promise((r) => setTimeout(r, 1000)); await clearCart(); } catch (e2) { /* the order is placed either way */ } }
  try { await updateDoc(doc(db, "users", uid), { "address.line1": String(addr.line1 || "") }); } catch (e) { /* not important */ }
}

// ---- rendering -----------------------------------------------------------------------------------------------------------
const radio = (on) => `<span class="rd${on ? " on" : ""}" aria-hidden="true"></span>`;
function addressCard() {
  const S = X.S, esc = X.esc;
  let body = "";
  if (!S.loaded.a) body = `<div class="sk" style="height:70px"></div>`;
  else {
    const sel = selectedAddress();
    if (C.form) {
      const f = C.form;
      body = `<div class="afrm"><div class="lbls">${["Home", "Work", "Other"].map((l) => `<button type="button" class="chip${f.label === l ? " on" : ""}" data-ck-label="${l}">${l}</button>`).join("")}</div>
        <label class="fld">House / street / area<input data-ck-f="line1" value="${esc(f.line1)}" maxlength="120" placeholder="e.g. House 12, near the primary school" autocomplete="street-address"></label>
        <label class="fld">Landmark (optional)<input data-ck-f="area" value="${esc(f.area)}" maxlength="80" placeholder="e.g. next to the temple"></label>
        <label class="fld">Pincode (optional)<input data-ck-f="pincode" value="${esc(f.pincode)}" maxlength="6" inputmode="numeric" placeholder="6 digits" autocomplete="postal-code"></label>
        ${f.err ? `<p class="ferr" role="alert">${esc(f.err)}</p>` : ""}
        <div class="brow"><button type="button" class="ghost" data-ck-cancel>Cancel</button><button type="button" class="go" data-ck-save ${f.busy ? "disabled" : ""}>${f.busy ? "Saving..." : "Save address"}</button></div></div>`;
    } else {
      body = (S.addresses.length ? S.addresses.map((a) => {
        const on = !!sel && sel.id === a.id;
        const sub = [a.area, S.profile && S.profile.village, a.pincode].filter(Boolean).join(", ");
        return `<div class="opt${on ? " sel" : ""}" role="radio" aria-checked="${on}" tabindex="0" data-ck-addr="${esc(a.id)}">${radio(on)}<div class="ot"><b>${esc(a.label || "Home")}</b><span>${esc(a.line1)}</span>${sub ? `<small>${esc(sub)}</small>` : ""}</div>
          <div class="oa"><button type="button" data-ck-edit="${esc(a.id)}">Edit</button><button type="button" data-ck-del="${esc(a.id)}">${C.delArm === a.id ? "Tap again to delete" : "Delete"}</button></div></div>`;
      }).join("") : `<p class="mut">You have no saved address yet. Add one so we know where to deliver.</p>`) +
        `<button type="button" class="opt add" data-ck-addnew><b>+</b> Add a new address</button>`;
    }
  }
  return `<section class="ckc"><h2><span class="n">1</span>Delivery address</h2>${body}</section>`;
}
function optionsCard() {
  const t = totals(), f = t.f, rupee = X.rupee;
  const std = t.free || (f.deliveryFee > 0 ? t.items >= f.freeDeliveryAbove : true) ? "Free" : rupee(f.deliveryFee);
  const stdSub = t.free ? "Free delivery for you" : (f.deliveryFee > 0 ? `Free above ${rupee(f.freeDeliveryAbove)}` : "Same day delivery");
  const row = (id, label, sub, right) => `<div class="opt${t.type === id ? " sel" : ""}" role="radio" aria-checked="${t.type === id}" tabindex="0" data-ck-opt="${id}">${radio(t.type === id)}<div class="ot"><b>${label}</b><span>${sub}</span></div><div class="or">${right}</div></div>`;
  return `<section class="ckc"><h2><span class="n">2</span>Delivery option</h2>
    ${row("standard", "Standard delivery", stdSub, std)}
    ${f.expressEnabled ? row("express", "Express delivery", "Reaches you in 30-45 minutes", rupee(f.expressFee)) : ""}
    ${f.pickupEnabled ? row("pickup", "Collect from the shop", "No delivery, you come to the shop", f.pickupFee > 0 ? rupee(f.pickupFee) : "Free") : ""}
    ${t.heavyStd > 0 ? `<p class="mut" style="margin:8px 0 0">+${rupee(t.heavyStd)} heavy item charge for heavy items in your cart (not charged if you collect from the shop)</p>` : ""}</section>`;
}
function paymentCard() {
  const f = fees();
  return `<section class="ckc"><h2><span class="n">3</span>Payment</h2>
    ${f.codEnabled
      ? `<div class="opt sel" role="radio" aria-checked="true">${radio(true)}<div class="ot"><b>Cash on delivery</b><span>Pay when the order reaches you</span></div></div>`
      : `<p class="mut">Cash on delivery is switched off right now. Please pay online in the Champaran Mart app.</p>`}
    <div class="opt soon">${radio(false)}<div class="ot"><b>Pay online (UPI) and Pay by QR</b><span>Coming soon on the website. You can use them in the app now.</span></div></div></section>`;
}
function areaCard() {
  const st = serviceState(), esc = X.esc;
  if (st.k === "open" || st.k === "checking") return "";
  if (st.k === "closed") return `<section class="ckc warnc"><h2>Ordering is paused</h2><p class="mut">We are not taking orders right now. Please try again a little later.</p></section>`;
  const list = activeVillages();
  return `<section class="ckc warnc"><h2>${st.k === "notset" ? "Choose your village" : "We do not deliver to your village yet"}</h2>
    ${st.k === "notserved" ? `<p class="mut">Your village: <b>${esc(st.name || "-")}</b>. Choose a village we deliver to, or tell us your village.</p>` : `<p class="mut">We deliver only to some villages. Choose yours to continue.</p>`}
    ${C.requested ? `<p class="okn">We have told the shop about ${esc(C.requested)}. We will let you know when we start delivering there.</p>` : ""}
    ${list.length ? `<select data-ck-vsel aria-label="Your village"><option value="">Select your village</option>${list.map((v) => `<option value="${esc(v.id)}"${C.vpick === v.id ? " selected" : ""}>${esc(v.name)}</option>`).join("")}</select>
      <button type="button" class="ghost wide" data-ck-vsave>Save my village</button><p class="mut c">or</p>` : ""}
    <input data-ck-vname value="${esc(C.vname)}" maxlength="60" placeholder="My village is not listed: type its name" aria-label="Village name">
    <button type="button" class="ghost wide" data-ck-vreq>Tell the shop about my village</button></section>`;
}
function summaryHtml() {
  const S = X.S, esc = X.esc, rupee = X.rupee, t = totals(), f = t.f;
  const bad = S.cart.filter((l) => X.lineWarning(l));
  const st = serviceState();
  const addr = selectedAddress();
  const over = S.limit > 0 && t.count > S.limit;
  const ready = S.cart.length > 0 && !bad.length && !over && st.k === "open" && !!addr && String(addr.line1 || "").trim().length >= 5 && f.codEnabled && S.loaded.a;
  const lines = S.cart.slice().sort((a, b) => (Number(a.addedAt) || 0) - (Number(b.addedAt) || 0) || String(a.name).localeCompare(String(b.name)));
  return `<div id="cosum"><h2>Order summary</h2>
    ${lines.map((l) => `<div class="sl${X.lineWarning(l) ? " bad" : ""}"><span>${esc(l.name)}<small>${esc(l.variantLabel || l.unit || "")} x ${Number(l.qty) || 0}${X.lineWarning(l) ? ` &middot; <em>${esc(X.lineWarning(l))}</em>` : ""}</small></span><span>${rupee((Number(l.price) || 0) * (Number(l.qty) || 0))}</span></div>`).join("")}
    <div class="bill"><div><span>Item total</span><span>${rupee(t.items)}</span></div>
    <div><span>${t.type === "pickup" ? "Pickup fee" : t.type === "express" ? "Express delivery" : "Delivery fee"}</span>${t.delivery > 0 ? `<span>${rupee(t.delivery)}</span>` : `<span class="g">Free</span>`}</div>
    ${t.extra > 0 ? `<div><span>Extra delivery charge</span><span>${rupee(t.extra)}</span></div>` : ""}
    ${t.heavy > 0 ? `<div><span>Heavy item charge</span><span>${rupee(t.heavy)}</span></div>` : ""}
    ${t.handling > 0 ? `<div><span>Handling fee</span><span>${rupee(t.handling)}</span></div>` : ""}
    <div class="tt"><span>To pay</span><span>${rupee(t.total)}</span></div></div>
    ${bad.length ? `<p class="warn">Some items need attention. <button type="button" class="lnk" data-ck-cart>Update your cart</button></p>` : ""}
    ${over ? `<p class="warn">You can order a maximum of ${S.limit} items in one order. <button type="button" class="lnk" data-ck-cart>Update your cart</button></p>` : ""}
    <button class="go" type="button" data-ck-place ${ready && !C.busy ? "" : "disabled"}>${C.busy ? "Placing order..." : `Place order &middot; ${rupee(t.total)}`}</button>
    <p class="hint">Cash on delivery. Stock and prices are checked again when you place the order.</p></div>`;
}
function checkoutHtml() {
  const S = X.S;
  if (!S.cart.length && !C.busy) {
    return `<div class="ckw"><button class="back" type="button" data-home="1">&larr; Back to shop</button><div class="empty">Your cart is empty.<br><button class="ghost" type="button" data-home="1" style="margin-top:12px">Continue shopping</button></div></div>`;
  }
  return `<div class="ckw"><button class="back" type="button" data-home="1">&larr; Back to shop</button><h1 class="ckh">Checkout</h1>
    <div class="ckg"><div class="ckl">${areaCard()}${addressCard()}${optionsCard()}${paymentCard()}</div><aside class="ckr">${summaryHtml()}</aside></div></div>`;
}
function doneHtml() {
  const d = C.done, esc = X.esc, rupee = X.rupee;
  if (!d) return `<div class="ckw"><div class="empty">Nothing to show here.<br><button class="ghost" type="button" data-home="1" style="margin-top:12px">Go to the shop</button></div></div>`;
  const how = d.type === "pickup" ? "Collect it from the shop. We will call you when it is packed." : d.type === "express" ? "Your Express order is being packed. It should reach you in 30-45 minutes." : "The shop is packing your order. We will bring it to your door.";
  return `<div class="ckw"><div class="okbox"><svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M8 12.5l3 3 5-6"/></svg>
    <h1>Order placed</h1><p class="oid">Order ID <b>${esc(d.code)}</b></p><p>Pay <b>${rupee(d.total)}</b> in cash ${d.type === "pickup" ? "at the shop" : "when it is delivered"}.</p></div>
    <section class="ckc"><h2>What happens next</h2><p class="mut">${esc(how)}</p><p class="mut">Delivering to: ${esc(d.address)}</p><p class="mut">You can see this order in the Champaran Mart app too.</p>
    <div class="brow"><button type="button" class="ghost" data-home="1">Continue shopping</button><button type="button" class="go" data-ck-orders>View my orders</button></div></section></div>`;
}

export function show() {
  const main = X.$("main");
  C.drawn = serviceState().k;
  main.innerHTML = routeName() === "done" ? doneHtml() : checkoutHtml();
}
/** Data changed (cart, fees, profile, villages, addresses): redraw, but never wipe what the customer is typing. */
export function refresh() {
  if (!routeName()) return;
  linkVillageWhenListed();
  const a = document.activeElement;
  const typing = a && a.closest && a.closest("#main") && /^(INPUT|SELECT|TEXTAREA)$/.test(a.tagName);
  if (typing && serviceState().k === C.drawn) { const el = X.$("cosum"); if (el) el.outerHTML = summaryHtml(); return; }
  show();
}

export function initCheckout(ctx) {
  X = ctx;
  const main = X.$("main");
  main.addEventListener("click", (e) => {
    if (!routeName()) return;
    const t = e.target, hit = (s) => t.closest(s);
    let el;
    if ((el = hit("[data-ck-edit]"))) { e.stopPropagation(); const a = X.S.addresses.find((x) => x.id === el.dataset.ckEdit); if (a) { C.form = { id: a.id, label: a.label || "Home", line1: a.line1 || "", area: a.area || "", pincode: a.pincode || "", err: "" }; show(); } return; }
    if ((el = hit("[data-ck-del]"))) { e.stopPropagation(); if (C.delArm === el.dataset.ckDel) return void deleteAddress(el.dataset.ckDel); C.delArm = el.dataset.ckDel; show(); return; }
    if ((el = hit("[data-ck-addr]"))) { C.delArm = ""; return void chooseAddress(el.dataset.ckAddr); }
    if (hit("[data-ck-addnew]")) { C.form = { id: "", label: "Home", line1: "", area: "", pincode: "", err: "" }; return show(); }
    if ((el = hit("[data-ck-label]"))) { if (C.form) { C.form.label = el.dataset.ckLabel; show(); } return; }
    if (hit("[data-ck-cancel]")) { C.form = null; return show(); }
    if (hit("[data-ck-save]")) return void saveAddress();
    if ((el = hit("[data-ck-opt]"))) { C.del = el.dataset.ckOpt; return show(); }
    if (hit("[data-ck-vsave]")) return void saveVillage();
    if (hit("[data-ck-vreq]")) return void requestVillage();
    if (hit("[data-ck-place]")) return void place();
    if (hit("[data-ck-cart]")) return X.openDrawer();
    if (hit("[data-ck-orders]")) { location.hash = "#/orders"; return; }
  });
  main.addEventListener("keydown", (e) => {
    if (!routeName() || (e.key !== "Enter" && e.key !== " ")) return;
    const el = e.target.closest && e.target.closest("[data-ck-addr],[data-ck-opt]");
    if (el && e.target === el) { e.preventDefault(); el.click(); }
  });
  main.addEventListener("input", (e) => {
    if (!routeName()) return;
    const el = e.target;
    if (el.dataset.ckF && C.form) C.form[el.dataset.ckF] = el.value;
    else if (el.hasAttribute("data-ck-vname")) C.vname = el.value;
  });
  main.addEventListener("change", (e) => { if (routeName() && e.target.hasAttribute("data-ck-vsel")) C.vpick = e.target.value; });
}
