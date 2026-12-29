// Champaran Mart website: customer shop. Reads the same Firestore data as the app (products, categories, banners, coupons,
// settings) and uses the SAME cart as the app (users/{uid}/cart), so what is added here shows in the app and the other way round.
// Checkout, orders and profile come in the next steps.
import {
  auth, db, signOut, onAuthStateChanged, doc, getDoc, setDoc, updateDoc, deleteDoc, collection, query, where, onSnapshot
} from "/admin/js/fb.js";
import { initCheckout, routeName as ckRoute, refresh as ckRefresh } from "/shop/checkout.js";
import { initOrders, routeName as orRoute, refresh as orRefresh } from "/shop/orders.js";
import { initProfile, routeName as prRoute, refresh as prRefresh } from "/shop/profile.js";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const safeUrl = (u) => (typeof u === "string" && /^https:\/\//i.test(u.trim())) ? u.trim() : "";
const rupee = (n) => "₹" + Math.round(Number(n) || 0);
const HOME_ROW_LIMIT = 12;
const FEE_DEFAULTS = { deliveryFee: 25, freeDeliveryAbove: 99, handlingFee: 5 };

const S = {
  profile: null, products: [], pById: new Map(), cats: [], banners: [], coupons: [], strip: null,
  cart: [], cartMap: new Map(), fees: { ...FEE_DEFAULTS }, limit: 0,
  view: { type: "home" }, loaded: { p: false, c: false, b: false, v: false, a: false },
  villages: [], service: null, addresses: [],
  pv: { id: "", vi: 0, img: 0 }, scrollBefore: 0, cameFromApp: false, drawer: false, picker: "", catsOpen: false
};

// ---- stock / price helpers (same rules as the app) ---------------------------------------------------------------------
const variantsOf = (p) => (Array.isArray(p.variants) ? p.variants : []);
const hasVars = (p) => variantsOf(p).length > 0;
const outOfStock = (p) => hasVars(p) ? variantsOf(p).every((v) => !(Number(v.stock) > 0)) : !(Number(p.stock) > 0);
const priceOf = (p) => {
  if (Number(p.price) > 0) return { price: Number(p.price), mrp: Number(p.mrp) || 0 };
  const vs = variantsOf(p).filter((v) => Number(v.price) > 0).sort((a, b) => a.price - b.price);
  return vs.length ? { price: Number(vs[0].price), mrp: Number(vs[0].mrp) || 0 } : { price: 0, mrp: 0 };
};
const inCategory = (p, id) => p.categoryId === id || (Array.isArray(p.extraCategoryIds) && p.extraCategoryIds.includes(id));
const byOrder = (a, b) => ((a.displayOrder || 0) - (b.displayOrder || 0)) || String(a.id).localeCompare(String(b.id));
const docIdOf = (pid, v) => (v ? `${pid}_${v.id || ""}` : pid);
const findVariant = (p, vid, vi) => { const vs = variantsOf(p); return (vid && vs.find((x) => x.id === vid)) || vs[vi] || null; };
/** Stock left for this size (or for the product itself); null when it can't be judged, and then nothing is blocked. */
const stockLeftOf = (p, v) => v ? (Number(v.stock) || 0) : (hasVars(p) ? null : (Number(p.stock) || 0));
const sizeLabel = (p, v) => ((v && String(v.label || "").trim()) || String(p.unit || "").trim());
const stockName = (p, v) => { const s = sizeLabel(p, v); return s ? `${p.name} (${s})` : String(p.name || "Item"); };

let toastTimer = 0;
function toast(msg) {
  const t = $("toast"); t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 3800);
}

// ---- dialog (the app's error dialog) ----------------------------------------------------------------------------------
function lockScroll() { document.body.style.overflow = (S.drawer || S.picker || !$("modal").hidden) ? "hidden" : ""; }
function showDialog(title, message) {
  $("modal").innerHTML = `<div class="mbox" role="alertdialog" aria-modal="true" aria-labelledby="mt"><h3 id="mt">${esc(title)}</h3><p>${esc(message)}</p><button class="mok" type="button" data-dlg-ok>OK</button></div>`;
  $("modal").hidden = false; lockScroll();
  const b = $("modal").querySelector(".mok"); if (b) b.focus();
}
function closeDialog() { $("modal").hidden = true; $("modal").innerHTML = ""; lockScroll(); }

// ---- cart operations (port of the app's CartRepository) ----------------------------------------------------------------
let chain = Promise.resolve();
const queue = (fn) => { chain = chain.then(fn).catch(() => showDialog("Something went wrong", "We could not update your cart. Please check your internet and try again.")); return chain; };
const cartRef = (docId) => doc(db, "users", auth.currentUser.uid, "cart", docId);
async function freshProduct(id) {
  try { const s = await getDoc(doc(db, "products", id)); return s.exists() ? { ...s.data(), id } : null; } catch (e) { return S.pById.get(id) || null; }
}
const stockProblem = (p, v, left, inCart) => {
  const name = stockName(p, v);
  if (left <= 0) return ["Out of stock", `${name} is out of stock right now, so it can't be added to your cart. Please check again later.`];
  return [`Only ${left} left`, `${name}: only ${left} ${left === 1 ? "is" : "are"} in stock${inCart > 0 ? `, and you already have ${inCart} in your cart.` : "."}`];
};
/** True when the cart may become newQty on a line that holds replacingQty now; otherwise tells the customer. */
function limitOk(replacingQty, newQty) {
  const max = S.limit;
  if (!(max > 0)) return true;
  const inCart = S.cart.reduce((n, l) => n + (Number(l.qty) || 0), 0);
  if (inCart - replacingQty + newQty <= max) return true;
  showDialog("Item limit reached", `You can order a maximum of ${max} items in one order. Please remove some items, or place the rest as a separate order.`);
  return false;
}
function addOne(pid, vid, vi) {
  return queue(async () => {
    const prod = (await freshProduct(pid)) || S.pById.get(pid);
    if (!prod || prod.active === false) return showDialog("Not available", "This product is not available right now.");
    const v = hasVars(prod) ? findVariant(prod, vid, vi) : null;
    if (hasVars(prod) && !v) return showDialog("Choose a size", "Please choose a size first.");
    const id = docIdOf(pid, v);
    const existing = S.cartMap.get(id);
    const inCart = existing ? Number(existing.qty) || 0 : 0;
    const left = stockLeftOf(prod, v);
    if (left != null && inCart + 1 > left) { const [t, m] = stockProblem(prod, v, left, inCart); return showDialog(t, m); }
    if (!limitOk(inCart, inCart + 1)) return;
    const label = v ? (String(v.label || "").trim() ? v.label : (prod.unit || "")) : "";
    await setDoc(cartRef(id), {
      productId: prod.id, variantId: v ? (v.id || "") : "", variantLabel: label, name: prod.name || "",
      unit: v ? label : (prod.unit || ""), price: Number(v ? v.price : prod.price) || 0, mrp: Number(v ? v.mrp : prod.mrp) || 0,
      imageUrl: prod.imageUrl || "", qty: inCart + 1,
      addedAt: existing && Number(existing.addedAt) > 0 ? Number(existing.addedAt) : Date.now()
    });
  });
}
function setQty(docId, qty) {
  return queue(async () => {
    const line = S.cartMap.get(docId); if (!line) return;
    if (qty <= 0) { await deleteDoc(cartRef(docId)); return; }
    const before = Number(line.qty) || 0;
    if (qty > before) {
      const prod = line.productId ? await freshProduct(line.productId) : null;
      if (prod) {
        const v = line.variantId ? (variantsOf(prod).find((x) => x.id === line.variantId) || null) : null;
        const left = (line.variantId && !v) ? null : stockLeftOf(prod, v);
        if (left != null && qty > left) { const [t, m] = stockProblem(prod, v, left, before); return showDialog(t, m); }
      }
      if (!limitOk(before, qty)) return;
    }
    await updateDoc(cartRef(docId), { qty });
  });
}

/** "Order again": puts what is still available of an earlier order into the cart (same rules as the app's reorder). */
function reorder(order) {
  return queue(async () => {
    let added = 0; const problems = [];
    for (const it of (Array.isArray(order.items) ? order.items : [])) {
      const prod = await freshProduct(it.productId);
      if (!prod || prod.active === false) continue;
      let v = null;
      if (it.variantId) { v = variantsOf(prod).find((x) => x.id === it.variantId) || null; if (!v) continue; } // that size is gone
      else if (hasVars(prod)) { v = variantsOf(prod).find((x) => String(x.label || "").trim() === String(it.unit || "").trim()) || null; if (!v) continue; }
      const id = docIdOf(prod.id, v), existing = S.cartMap.get(id), inCart = existing ? Number(existing.qty) || 0 : 0;
      const left = stockLeftOf(prod, v), want = Math.max(1, Number(it.qty) || 1);
      let can = left == null ? want : Math.min(want, Math.max(0, left - inCart));
      if (S.limit > 0) { const total = S.cart.reduce((n, l) => n + (Number(l.qty) || 0), 0); can = Math.min(can, Math.max(0, S.limit - total)); }
      if (can <= 0) { if (left != null && left - inCart <= 0) problems.push(stockProblem(prod, v, left, inCart)[1]); continue; }
      if (can < want && left != null && inCart + can >= left) problems.push(stockProblem(prod, v, left, inCart)[1]);
      const label = v ? (String(v.label || "").trim() ? v.label : (prod.unit || "")) : "";
      const line = {
        productId: prod.id, variantId: v ? (v.id || "") : "", variantLabel: label, name: prod.name || "", unit: v ? label : (prod.unit || ""),
        price: Number(v ? v.price : prod.price) || 0, mrp: Number(v ? v.mrp : prod.mrp) || 0, imageUrl: prod.imageUrl || "", qty: inCart + can,
        addedAt: existing && Number(existing.addedAt) > 0 ? Number(existing.addedAt) : Date.now()
      };
      await setDoc(cartRef(id), line);
      S.cartMap.set(id, line); S.cart = S.cart.filter((l) => l.id !== id).concat([{ ...line, id }]); // so the next line counts it
      added++;
    }
    if (problems.length) showDialog(added > 0 ? "Some items weren't added" : "Out of stock", problems.join("\n") + (added > 0 ? "\n\nThe rest of your items are in the cart." : ""));
    if (added > 0) { if (!problems.length) toast("Items added to your cart."); openDrawer(); }
    else if (!problems.length) showDialog("Not available", "These products are no longer available.");
  });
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

// ---- cart numbers (the bill) ------------------------------------------------------------------------------------------
const cartCount = () => S.cart.reduce((n, l) => n + (Number(l.qty) || 0), 0);
function bill() {
  const items = S.cart.reduce((n, l) => n + (Number(l.price) || 0) * (Number(l.qty) || 0), 0);
  const orig = S.cart.reduce((n, l) => n + ((Number(l.mrp) > 0 ? Number(l.mrp) : Number(l.price) || 0) * (Number(l.qty) || 0)), 0);
  const f = S.fees, free = !!(S.profile && S.profile.freeDelivery === true);
  const delivery = free ? 0 : (f.deliveryFee > 0 && items < f.freeDeliveryAbove) ? f.deliveryFee : 0;
  const handling = Math.max(0, Number(f.handlingFee) || 0);
  // A far village carries an extra delivery charge set by the admin, on top of the delivery fee.
  const vil = S.villages.find((v) => v.id === String((S.profile && S.profile.villageId) || ""));
  const extra = Math.max(0, Number(vil && vil.extraFee) || 0);
  // Heavy products carry their own charge (none when the admin has switched heavy item charges off).
  const heavy = heavyPerLine(S.cart, (id) => S.pById.get(id), f.heavyEnabled !== false, false).reduce((n, x) => n + x, 0);
  return { items, savings: Math.max(0, orig - items), delivery, extra, heavy, handling, total: items + delivery + extra + heavy + handling, free, showDelivery: f.deliveryFee > 0 || free };
}
/** " · +₹20 heavy item charge" under a heavy product in the cart (nothing when it carries no charge or the admin switched it off). */
function heavyNote(l) {
  const p = S.pById.get(l.productId);
  if (!p || S.fees.heavyEnabled === false || p.heavyEnabled !== true || !(Number(p.heavyCharge) > 0)) return "";
  return ` &middot; +${rupee(p.heavyCharge)} heavy item charge${p.heavyMode === "order" ? " (once per order)" : ""}`;
}
function lineWarning(l) {
  if (!S.loaded.p) return "";
  const p = S.pById.get(l.productId);
  if (!p) return "No longer available";
  const v = l.variantId ? (variantsOf(p).find((x) => x.id === l.variantId) || null) : null;
  const left = (l.variantId && !v) ? null : stockLeftOf(p, v);
  if (left == null) return "";
  if (left <= 0) return "Out of stock";
  return (Number(l.qty) || 0) > left ? `Only ${left} left` : "";
}

// ---- rendering: products ----------------------------------------------------------------------------------------------
const stepper = (docId, qty, label) => `<div class="stp"><button type="button" data-dec="${esc(docId)}" aria-label="Remove one">&minus;</button><span>${label || qty}</span><button type="button" data-inc="${esc(docId)}" aria-label="Add one">+</button></div>`;
function ctlHtml(p) {
  if (outOfStock(p)) return `<span class="oos">Out of stock</span>`;
  if (hasVars(p)) return `<button class="add" type="button" data-pick="${esc(p.id)}">ADD</button>`;
  const line = S.cartMap.get(p.id);
  return line && line.qty > 0 ? stepper(p.id, line.qty) : `<button class="add" type="button" data-add="${esc(p.id)}">ADD</button>`;
}
function productCard(p) {
  const { price, mrp } = priceOf(p);
  const out = outOfStock(p);
  const img = safeUrl(p.imageUrl) || safeUrl((p.imageUrls || [])[0]);
  const off = (!out && mrp > price && price > 0) ? Math.floor(((mrp - price) / mrp) * 100) : 0;
  const initial = esc(String(p.name || "?").trim().charAt(0).toUpperCase());
  const href = `#/p/${encodeURIComponent(p.id)}`;
  return `<div class="pc${out ? " out" : ""}">
    <a class="th" href="${href}" aria-label="${esc(p.name)}">${img ? `<img src="${esc(img)}" alt="" loading="lazy" decoding="async">` : initial}${off > 0 ? `<span class="off">${off}% OFF</span>` : ""}</a>
    <a class="pn" href="${href}">${esc(p.name)}</a>
    <div class="pu">${esc(p.unit || (hasVars(p) ? (variantsOf(p).length + " sizes") : ""))}</div>
    <div class="pr">${out ? "" : `<div><b>${rupee(price)}</b>${mrp > price ? `<s>${rupee(mrp)}</s>` : ""}</div>`}<div class="ctl" data-ctl="${esc(p.id)}">${ctlHtml(p)}</div></div>
  </div>`;
}
function grid(list) {
  const sorted = list.slice().sort((a, b) => (outOfStock(a) ? 1 : 0) - (outOfStock(b) ? 1 : 0) || byOrder(a, b));
  return `<div class="grid">${sorted.map(productCard).join("")}</div>`;
}
function section(title, list, extra, seeAll) {
  if (!list.length) return "";
  return `<section class="blk"><div class="sh"><h2>${title}${extra || ""}</h2>${seeAll ? `<button type="button" data-all="${seeAll}">See All</button>` : ""}</div>${grid(list)}</section>`;
}
function bannerBlock(list, cls) {
  if (!list.length) return "";
  const slides = list.map((b, i) => {
    const img = safeUrl(b.imageUrl);
    const bg = /^#[0-9a-f]{6}$/i.test(b.bgColorHex || "") ? b.bgColorHex : "#D6304A";
    const style = img ? `background-image:url('${esc(img)}')` : `background:${bg}`;
    const link = b.linkCategoryId ? ` link" data-cat="${esc(b.linkCategoryId)}` : "";
    return `<button type="button" class="slide${i === 0 ? " on" : ""}${link}" style="${style}">${b.title ? `<span class="t">${esc(b.title)}</span>` : ""}${b.subtitle ? `<span class="s">${esc(b.subtitle)}</span>` : ""}</button>`;
  }).join("");
  const dots = list.length > 1 ? `<div class="dots">${list.map((_, i) => `<i${i === 0 ? ' class="on"' : ""}></i>`).join("")}</div>` : "";
  return `<div class="banner ${cls || ""}" data-count="${list.length}">${slides}${dots}</div>`;
}
const bannersOf = (placement) => S.banners
  .filter((b) => b.active !== false && (b.placement || "hero") === placement)
  .sort((a, b) => ((a.order || 0) - (b.order || 0)) || String(a.id).localeCompare(String(b.id)));
// Every category that is switched on, whatever group it is in (the same list the app shows).
const liveCats = () => S.cats.filter((c) => c.active !== false)
  .sort((a, b) => ((a.order || 0) - (b.order || 0)) || String(a.id).localeCompare(String(b.id)));
const ALL_CATS = "__all"; // the "All" tile: every product
/** The category tiles with "All" first: one sliding row, or (after "View more") every category wrapped into rows. */
function catsRow(selected) {
  const cats = liveCats();
  if (!cats.length) return "";
  const tile = (id, name, pic) => `<button type="button" class="cat${id === selected ? " on" : ""}" data-cat="${esc(id)}"><div class="ci">${pic}</div><span>${esc(name)}</span></button>`;
  const allPic = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="3" y="3" width="8" height="8" rx="2"/><rect x="13" y="3" width="8" height="8" rx="2"/><rect x="3" y="13" width="8" height="8" rx="2"/><rect x="13" y="13" width="8" height="8" rx="2"/></svg>`;
  const open = S.catsOpen;
  return `<section class="blk"><div class="sh"><h2>Category</h2><button type="button" data-cats aria-expanded="${open}">${open ? "View less" : "View more"}</button></div><div class="cats${open ? " grid-all" : ""}">${tile(ALL_CATS, "All", allPic)}${cats.map((c) => {
    const img = safeUrl(c.imageUrl);
    return tile(c.id, c.name, img ? `<img src="${esc(img)}" alt="" loading="lazy" decoding="async">` : esc(String(c.name || "?").charAt(0).toUpperCase()));
  }).join("")}</div></section>`;
}
function couponsBlock() {
  const now = Date.now();
  const list = S.coupons.filter((c) => c.active !== false && (!(c.validUntil > 0) || c.validUntil >= now));
  if (!list.length) return "";
  return `<section class="blk"><div class="sh"><h2>Coupons &amp; Offers</h2></div><div class="cps">${list.map((c) =>
    `<div class="cpn"><b>${esc(c.title)}</b>${c.description ? `<span>${esc(c.description)}</span>` : ""}${c.code ? `<code>${esc(c.code)}</code>` : ""}${c.validUntil > 0 ? `<span>Valid until ${esc(new Date(c.validUntil).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" }))}</span>` : ""}</div>`).join("")}</div></section>`;
}
function stripBlock() {
  const s = S.strip;
  const enabled = s ? s.enabled !== false : true;
  const text = s ? String(s.text || "").trim() : "Hot deals today · Limited stock · Order now";
  if (!enabled || !text) return "";
  const secs = ({ slow: 32, fast: 12 })[s && s.speed] || 20;
  return `<div class="strip"><div style="animation-duration:${secs}s">${esc(text)}</div></div>`;
}

// ---- rendering: product page -------------------------------------------------------------------------------------------
const routeId = () => { const m = location.hash.match(/^#\/p\/(.+)$/); try { return m ? decodeURIComponent(m[1]) : ""; } catch (e) { return ""; } };
function defaultVariantIndex(p) { const vs = variantsOf(p); const i = vs.findIndex((v) => Number(v.stock) > 0); return i >= 0 ? i : 0; }
function imagesOf(p) {
  const list = (Array.isArray(p.imageUrls) ? p.imageUrls : []).map(safeUrl).filter(Boolean);
  const main = safeUrl(p.imageUrl);
  if (main && !list.includes(main)) list.unshift(main);
  return list;
}
function productActHtml(p) {
  const vs = variantsOf(p);
  const v = vs.length ? vs[Math.min(S.pv.vi, vs.length - 1)] : null;
  const left = stockLeftOf(p, v);
  if (left != null && left <= 0) return `<span class="oos big">Out of stock</span>`;
  const line = S.cartMap.get(docIdOf(p.id, v));
  const note = (left != null && left <= 5) ? `<span class="low">Only ${left} left</span>` : "";
  if (line && line.qty > 0) return `${stepper(docIdOf(p.id, v), line.qty, line.qty + " in cart").replace('class="stp"', 'class="stp big"')}<button class="ghost" type="button" data-cartopen>View cart</button>${note}`;
  return `<button class="add big" type="button" data-padd="1">ADD TO CART</button>${note}`;
}
function productHtml(id) {
  const p = S.pById.get(id);
  const back = `<button class="back" type="button" data-back>&larr; Back</button>`;
  if (!p) return back + (S.loaded.p ? `<div class="empty">This product is not available right now.</div>` : `<div class="sk" style="height:320px;margin-top:14px"></div>`);
  if (S.pv.id !== id) S.pv = { id, vi: hasVars(p) ? defaultVariantIndex(p) : 0, img: 0 };
  const vs = variantsOf(p);
  const v = vs.length ? vs[Math.min(S.pv.vi, vs.length - 1)] : null;
  const price = v ? Number(v.price) || 0 : Number(p.price) || 0;
  const mrp = v ? Number(v.mrp) || 0 : Number(p.mrp) || 0;
  const off = mrp > price && price > 0 ? Math.floor(((mrp - price) / mrp) * 100) : 0;
  const imgs = imagesOf(p);
  const cur = imgs[Math.min(S.pv.img, Math.max(0, imgs.length - 1))] || "";
  const initial = esc(String(p.name || "?").trim().charAt(0).toUpperCase());
  const rows = [];
  if (p.brand) rows.push(["Brand", p.brand]);
  if (p.sku) rows.push(["SKU", p.sku]);
  if (p.attribute1Name && p.attribute1Value) rows.push([p.attribute1Name, p.attribute1Value]);
  if (p.attribute2Name && p.attribute2Value) rows.push([p.attribute2Name, p.attribute2Value]);
  const similar = S.products.filter((x) => x.active !== false && x.id !== p.id && p.categoryId && inCategory(x, p.categoryId)).sort(byOrder).slice(0, 8);
  return `${back}
  <div class="pg">
    <div class="gal">
      <div class="big">${cur ? `<img id="gmain" src="${esc(cur)}" alt="${esc(p.name)}" decoding="async">` : `<span class="ini">${initial}</span>`}${off > 0 ? `<span class="off">${off}% OFF</span>` : ""}${imgs.length > 1 ? `<span class="cnt" id="gcnt">${Math.min(S.pv.img, imgs.length - 1) + 1}/${imgs.length}</span>` : ""}</div>
      ${imgs.length > 1 ? `<div class="thumbs">${imgs.map((u, i) => `<button type="button" class="${i === S.pv.img ? "on" : ""}" data-img="${i}" aria-label="Photo ${i + 1}"><img src="${esc(u)}" alt="" loading="lazy"></button>`).join("")}</div>` : ""}
    </div>
    <div class="inf">
      <h1>${esc(p.name)}</h1>
      <div class="bl">${esc([p.brand, !vs.length ? p.unit : ""].filter(Boolean).join(" · "))}</div>
      <div class="price"><b>${rupee(price)}</b>${mrp > price ? `<s>${rupee(mrp)}</s><span>You save ${rupee(mrp - price)}</span>` : ""}</div>
      <div class="tax">${mrp > price ? `MRP ${rupee(mrp)} (Incl. of all taxes)` : "Inclusive of all taxes"}</div>
      ${vs.length ? `<div class="lb">Choose size</div><div class="sz">${vs.map((x, i) => {
        const o = !(Number(x.stock) > 0);
        return `<button type="button" class="${i === Math.min(S.pv.vi, vs.length - 1) ? "on " : ""}${o ? "out" : ""}" data-vsel="${i}" ${o ? 'aria-disabled="true"' : ""}>${esc(x.label || p.unit || "Size")}<small>${rupee(x.price)}${o ? " · Out of stock" : ""}</small></button>`;
      }).join("")}</div>` : ""}
      <div class="act" id="pact">${productActHtml(p)}</div>
      ${p.description ? `<div class="lb">About this product</div><p class="desc">${esc(p.description)}</p>` : ""}
      ${rows.length ? `<div class="att">${rows.map((r) => `<span>${esc(r[0])}</span><span>${esc(r[1])}</span>`).join("")}</div>` : ""}
    </div>
  </div>
  ${similar.length ? `<section class="blk"><div class="sh"><h2>Similar products</h2></div>${grid(similar)}</section>` : ""}`;
}

// ---- rendering: page, cart drawer, size picker --------------------------------------------------------------------------
let carouselTimers = [];
function render() {
  carouselTimers.forEach(clearInterval); carouselTimers = [];
  const main = $("main");
  if (ckRoute() || orRoute() || prRoute()) { refreshCartUi(); return; }
  const pid = routeId();
  if (pid) { main.innerHTML = productHtml(pid); refreshCartUi(); return; }
  const v = S.view;
  const active = S.products.filter((p) => p.active !== false);
  let html = "";
  if (v.type === "search") {
    const q = v.q.toLowerCase();
    const found = active.filter((p) => (String(p.name || "") + " " + String(p.brand || "")).toLowerCase().includes(q));
    html = `<button class="back" type="button" data-home="1">&larr; Back to home</button>
      <section class="blk"><div class="sh"><h2>Results for &ldquo;${esc(v.q)}&rdquo;</h2></div>${found.length ? grid(found) : `<div class="empty">No products found. Try another word.</div>`}</section>`;
  } else if (v.type === "cat") {
    const all = v.id === ALL_CATS;
    const cat = S.cats.find((c) => c.id === v.id);
    const list = all ? active : active.filter((p) => inCategory(p, v.id));
    html = `<button class="back" type="button" data-home="1">&larr; Back to home</button>
      ${catsRow(v.id)}
      <section class="blk"><div class="sh"><h2>${esc(all ? "All products" : cat ? cat.name : "Products")}</h2></div>${list.length ? grid(list) : `<div class="empty">No products in this category right now.</div>`}</section>`;
  } else if (v.type === "hot" || v.type === "best" || v.type === "all") {
    const list = v.type === "hot" ? active.filter((p) => p.hotDeal) : v.type === "best" ? active.filter((p) => p.bestSeller) : active;
    const title = v.type === "hot" ? "Hot Deals" : v.type === "best" ? "Best Selling" : "Everyday Essentials";
    html = `<button class="back" type="button" data-home="1">&larr; Back to home</button>
      <section class="blk"><div class="sh"><h2>${title}</h2></div>${list.length ? grid(list) : `<div class="empty">Nothing here right now.</div>`}</section>`;
  } else {
    const ess = active.slice().sort(byOrder).slice(0, HOME_ROW_LIMIT);
    const best = active.filter((p) => p.bestSeller);
    const hot = active.filter((p) => p.hotDeal);
    const flame = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="var(--brand)" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3c1 3.5 5 5.5 5 10a5 5 0 0 1-10 0c0-2 1-3 2-4 .2 1.3.8 2 1.6 2.3C10.3 8 11 5.5 12 3z"/></svg>`;
    html = bannerBlock(bannersOf("hero")) + stripBlock() + catsRow("") +
      section("Everyday Essentials", ess, "", active.length > ess.length ? "all" : "") +
      couponsBlock() +
      section("Best Selling", best.slice().sort(byOrder).slice(0, HOME_ROW_LIMIT), "", best.length > HOME_ROW_LIMIT ? "best" : "") +
      section(flame + "Hot Deals", hot.slice().sort(byOrder).slice(0, HOME_ROW_LIMIT), ` <span class="hot">HOT</span>`, hot.length > HOME_ROW_LIMIT ? "hot" : "") +
      bannerBlock(bannersOf("secondary"), "second");
    if (!active.length && S.loaded.p) html += `<div class="empty">Products are being added. Please check back soon.</div>`;
  }
  const slidTo = main.querySelector(".cats:not(.grid-all)")?.scrollLeft || 0;
  main.innerHTML = html;
  // The sliding category row is drawn afresh each time: keep where it was, and bring the chosen category into view.
  const row = main.querySelector(".cats:not(.grid-all)");
  if (row) {
    row.scrollLeft = slidTo;
    const chosen = row.querySelector(".cat.on");
    if (chosen) {
      const r = row.getBoundingClientRect(), c = chosen.getBoundingClientRect();
      if (c.left < r.left || c.right > r.right) row.scrollLeft += c.left - r.left - (r.width - c.width) / 2;
    }
  }
  main.querySelectorAll(".banner").forEach((el) => {
    const n = Number(el.dataset.count) || 0; if (n < 2) return;
    let cur = 0;
    carouselTimers.push(setInterval(() => {
      const slides = el.querySelectorAll(".slide"), dots = el.querySelectorAll(".dots i");
      slides[cur].classList.remove("on"); dots[cur].classList.remove("on");
      cur = (cur + 1) % n; slides[cur].classList.add("on"); dots[cur].classList.add("on");
    }, 3800));
  });
  refreshCartUi();
}

function drawCart() {
  const L = $("dlines"), F = $("dfoot"), H = $("dcount");
  const n = cartCount();
  H.textContent = S.limit > 0 && n > 0 ? `${n} / ${S.limit} items` : (n ? `${n} ${n === 1 ? "item" : "items"}` : "");
  if (!S.cart.length) {
    L.innerHTML = `<div class="cempty"><svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="var(--brand)" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="9" cy="20" r="1.5"/><circle cx="18" cy="20" r="1.5"/><path d="M2 3h3l2.6 12.4a1 1 0 0 0 1 .8h9.2a1 1 0 0 0 1-.8L21 7H6"/></svg><p>Your cart is empty.<br>Add items from the shop.</p><button class="ghost" type="button" data-cartclose>Continue shopping</button></div>`;
    F.innerHTML = ""; return;
  }
  const lines = S.cart.slice().sort((a, b) => (Number(a.addedAt) || 0) - (Number(b.addedAt) || 0) || String(a.name).localeCompare(String(b.name)));
  L.innerHTML = lines.map((l) => {
    const id = l._id; // the real document id of this cart line (the app's rule: productId, or productId_variantId)
    const img = safeUrl(l.imageUrl);
    const warn = lineWarning(l);
    return `<div class="ln${warn ? " bad" : ""}"><a class="im" href="#/p/${encodeURIComponent(l.productId)}" data-cartclose aria-label="${esc(l.name)}">${img ? `<img src="${esc(img)}" alt="" loading="lazy">` : esc(String(l.name || "?").charAt(0).toUpperCase())}</a>
      <div class="li"><b>${esc(l.name)}</b><small>${esc(l.variantLabel || l.unit || "")} &middot; ${rupee(l.price)}${heavyNote(l)}</small>${warn ? `<em>${esc(warn)}</em>` : ""}${stepper(id, l.qty)}</div>
      <div class="lr"><div class="p">${rupee((Number(l.price) || 0) * (Number(l.qty) || 0))}</div><button class="rm" type="button" data-rm="${esc(id)}">Remove</button></div></div>`;
  }).join("");
  const b = bill(), f = S.fees;
  const left = f.freeDeliveryAbove - b.items;
  const freeLine = (!b.free && f.deliveryFee > 0 && left > 0)
    ? `<div class="free">Add ${rupee(left)} more for free delivery<div class="bar"><i style="width:${Math.min(100, Math.round((b.items * 100) / f.freeDeliveryAbove))}%"></i></div></div>`
    : (b.free || (f.deliveryFee > 0 && b.items >= f.freeDeliveryAbove)) ? `<div class="free ok">You get free delivery</div>` : "";
  const blocked = S.cart.some((l) => lineWarning(l));
  F.innerHTML = `${freeLine}<div class="bill">
    ${b.savings > 0 ? `<div class="sv"><span>You save</span><span>${rupee(b.savings)}</span></div>` : ""}
    <div><span>Item total</span><span>${rupee(b.items)}</span></div>
    ${b.showDelivery ? `<div><span>Delivery fee</span>${b.delivery > 0 ? `<span>${rupee(b.delivery)}</span>` : `<span class="g">Free</span>`}</div>` : ""}
    ${b.extra > 0 ? `<div><span>Extra delivery charge</span><span>${rupee(b.extra)}</span></div>` : ""}
    ${b.heavy > 0 ? `<div><span>Heavy item charge</span><span>${rupee(b.heavy)}</span></div>` : ""}
    ${b.handling > 0 ? `<div><span>Handling fee</span><span>${rupee(b.handling)}</span></div>` : ""}
    <div class="tt"><span>To pay</span><span>${rupee(b.total)}</span></div>
    <p class="hint">Express delivery or collecting from the shop can be chosen at checkout.</p></div>
    ${blocked ? `<p class="warn">Please remove the items marked above before you continue.</p>` : ""}
    <button class="go" type="button" data-checkout>Continue to checkout</button>`;
}
function openDrawer() {
  S.drawer = true; $("scrim").hidden = false; $("drawer").hidden = false; drawCart();
  void $("drawer").offsetWidth; $("drawer").classList.add("on"); lockScroll(); $("dclose").focus();
}
function closeDrawer() {
  S.drawer = false; $("drawer").classList.remove("on"); $("scrim").hidden = true;
  setTimeout(() => { if (!S.drawer) $("drawer").hidden = true; }, 250); lockScroll(); $("cartbtn").focus();
}
function drawPicker() {
  const p = S.pById.get(S.picker); const box = $("picker");
  if (!p) { box.hidden = true; return; }
  const rows = variantsOf(p).map((v, i) => {
    const o = !(Number(v.stock) > 0);
    const line = S.cartMap.get(docIdOf(p.id, v));
    const ctl = o ? `<span class="oos">Out of stock</span>` : (line && line.qty > 0 ? stepper(docIdOf(p.id, v), line.qty) : `<button class="add" type="button" data-vadd="${i}" data-vid="${esc(v.id || "")}">ADD</button>`);
    return `<div class="vr"><div><b>${esc(v.label || p.unit || "Size")}</b><small>${rupee(v.price)}${Number(v.mrp) > Number(v.price) ? ` <s>${rupee(v.mrp)}</s>` : ""}</small></div>${ctl}</div>`;
  }).join("");
  box.innerHTML = `<div class="pbox" role="dialog" aria-modal="true" aria-label="Choose size"><div class="ph"><b>${esc(p.name)}</b><button type="button" data-pclose aria-label="Close">&times;</button></div>${rows}<button class="ghost wide" type="button" data-cartopen>View cart${cartCount() ? ` (${cartCount()})` : ""}</button></div>`;
  box.hidden = false;
}
function openPicker(pid) { S.picker = pid; drawPicker(); lockScroll(); }
function closePicker() { S.picker = ""; $("picker").hidden = true; $("picker").innerHTML = ""; lockScroll(); }

/** After any change to the cart or the shop data: only the small parts that depend on it are redrawn. */
function refreshCartUi() {
  const n = cartCount();
  const cc = $("cc"); cc.textContent = n > 99 ? "99+" : String(n); cc.hidden = n === 0;
  document.querySelectorAll("[data-ctl]").forEach((el) => { const p = S.pById.get(el.dataset.ctl); if (p) el.innerHTML = ctlHtml(p); });
  const pa = $("pact"); if (pa) { const p = S.pById.get(routeId()); if (p) pa.innerHTML = productActHtml(p); }
  if (S.drawer) drawCart();
  if (S.picker) drawPicker();
  if (ckRoute()) ckRefresh();
  if (orRoute()) orRefresh();
  if (prRoute()) prRefresh();
}

// ---- events -----------------------------------------------------------------------------------------------------------
// A photo that fails to load falls back to the first letter of the name (instead of an empty box).
document.addEventListener("error", (e) => {
  const img = e.target;
  if (img && img.id === "gmain") {
    const h = document.querySelector(".inf h1"), s = document.createElement("span"); s.className = "ini";
    s.textContent = (h ? h.textContent : "?").trim().charAt(0).toUpperCase(); img.replaceWith(s); return;
  }
  if (!img || img.tagName !== "IMG" || !img.closest(".th, .ci, .im")) return;
  const box = img.parentElement;
  const label = box.closest(".pc") ? box.nextElementSibling : (box.closest(".cat") || box.closest(".ln"));
  const text = (label && label.textContent || "?").trim().charAt(0).toUpperCase();
  img.remove(); box.insertBefore(document.createTextNode(text), box.firstChild);
}, true);

const leaveProduct = () => { if (routeId() || ckRoute() || orRoute() || prRoute()) history.replaceState(null, "", location.pathname + location.search); };
function go(view) { leaveProduct(); S.view = view; S.catsOpen = false; render(); window.scrollTo({ top: 0, behavior: "smooth" }); }
const clearSearch = () => { $("q").value = ""; $("searchbox").classList.remove("has"); };

document.addEventListener("click", (e) => {
  const t = e.target;
  const hit = (sel) => t.closest(sel);
  let el;
  if ((el = hit("a[href^='#/p/']"))) { if (!routeId()) S.scrollBefore = window.scrollY; S.cameFromApp = true; if (hit(".drawer")) closeDrawer(); return; }
  if (hit("[data-dlg-ok]")) return closeDialog();
  if (hit("[data-cartclose]")) return closeDrawer();
  if (hit("[data-cartopen]")) { if (S.picker) closePicker(); return openDrawer(); }
  if (hit("[data-pclose]") || t.id === "picker") return closePicker();
  if (t.id === "scrim") return closeDrawer();
  if ((el = hit("[data-add]"))) return void addOne(el.dataset.add, "", -1);
  if ((el = hit("[data-pick]"))) return openPicker(el.dataset.pick);
  if ((el = hit("[data-vadd]"))) return void addOne(S.picker, el.dataset.vid, Number(el.dataset.vadd));
  if ((el = hit("[data-padd]"))) {
    const p = S.pById.get(routeId()); if (!p) return;
    const vs = variantsOf(p), v = vs.length ? vs[Math.min(S.pv.vi, vs.length - 1)] : null;
    return void addOne(p.id, v ? (v.id || "") : "", v ? S.pv.vi : -1).then(() => { if (S.cartMap.has(docIdOf(p.id, v))) openDrawer(); });
  }
  if ((el = hit("[data-inc]"))) { const l = S.cartMap.get(el.dataset.inc); return void (l && setQty(el.dataset.inc, (Number(l.qty) || 0) + 1)); }
  if ((el = hit("[data-dec]"))) { const l = S.cartMap.get(el.dataset.dec); return void (l && setQty(el.dataset.dec, (Number(l.qty) || 0) - 1)); }
  if ((el = hit("[data-rm]"))) return void setQty(el.dataset.rm, 0);
  if ((el = hit("[data-vsel]"))) {
    const p = S.pById.get(routeId()); const i = Number(el.dataset.vsel); const v = p && variantsOf(p)[i];
    if (!v) return;
    if (!(Number(v.stock) > 0)) return toast("This size is out of stock right now.");
    S.pv.vi = i; const y = window.scrollY; $("main").innerHTML = productHtml(p.id); refreshCartUi(); window.scrollTo(0, y); return;
  }
  if ((el = hit("[data-img]"))) {
    const p = S.pById.get(routeId()); if (!p) return;
    const imgs = imagesOf(p), i = Number(el.dataset.img); if (!imgs[i]) return;
    S.pv.img = i;
    const g = $("gmain");
    if (!g) { const y = window.scrollY; $("main").innerHTML = productHtml(p.id); refreshCartUi(); window.scrollTo(0, y); return; } // the big photo had failed to load
    g.src = imgs[i]; $("gcnt").textContent = `${i + 1}/${imgs.length}`;
    document.querySelectorAll(".thumbs button").forEach((b, k) => b.classList.toggle("on", k === i)); return;
  }
  if (hit("[data-back]")) { if (S.cameFromApp && history.length > 1) history.back(); else { location.hash = ""; } return; }
  if (hit("[data-checkout]")) { S.scrollBefore = window.scrollY; closeDrawer(); location.hash = "#/checkout"; return; }
  if (hit("[data-cats]")) { S.catsOpen = !S.catsOpen; render(); return; }
  if ((el = hit("[data-cat]"))) { clearSearch(); if (S.drawer) closeDrawer(); return go({ type: "cat", id: el.dataset.cat }); }
  if ((el = hit("[data-all]"))) return go({ type: el.dataset.all });
  if (hit("[data-home]")) { clearSearch(); return go({ type: "home" }); }
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (!$("modal").hidden) closeDialog(); else if (S.picker) closePicker(); else if (S.drawer) closeDrawer();
});
window.addEventListener("hashchange", () => {
  render();
  if (routeId() || ckRoute() || orRoute() || prRoute()) window.scrollTo(0, 0); else window.scrollTo(0, S.scrollBefore || 0);
});
document.querySelector("a.brand").addEventListener("click", (e) => { e.preventDefault(); clearSearch(); go({ type: "home" }); });
$("cartbtn").onclick = () => (S.drawer ? closeDrawer() : openDrawer());
$("dclose").onclick = () => closeDrawer();
let qTimer = 0;
$("q").addEventListener("input", () => {
  const v = $("q").value.trim();
  $("searchbox").classList.toggle("has", $("q").value.length > 0);
  clearTimeout(qTimer);
  qTimer = setTimeout(() => { leaveProduct(); S.view = v.length >= 2 ? { type: "search", q: v } : { type: "home" }; render(); }, 180);
});
$("qclear").onclick = () => { clearSearch(); go({ type: "home" }); $("q").focus(); };
$("avbtn").onclick = (e) => { e.stopPropagation(); const m = $("menu"); m.hidden = !m.hidden; $("avbtn").setAttribute("aria-expanded", String(!m.hidden)); };
document.addEventListener("click", (e) => { if (!e.target.closest(".menuwrap")) { $("menu").hidden = true; $("avbtn").setAttribute("aria-expanded", "false"); } });
$("myorders").onclick = () => { $("menu").hidden = true; $("avbtn").setAttribute("aria-expanded", "false"); location.hash = "#/orders"; };
$("myprofile").onclick = () => { $("menu").hidden = true; $("avbtn").setAttribute("aria-expanded", "false"); location.hash = "#/profile"; };
$("logout").onclick = async () => { try { await signOut(auth); } finally { location.replace("/login/"); } };

// ---- live data (same collections the app listens to) ------------------------------------------------------------------
const mapDocs = (snap) => snap.docs.map((d) => ({ ...d.data(), id: d.id }));
function startListening(uid) {
  onSnapshot(query(collection(db, "products"), where("active", "==", true)), (s) => {
    S.products = mapDocs(s); S.pById = new Map(S.products.map((p) => [p.id, p])); S.loaded.p = true; render();
  }, () => { S.loaded.p = true; render(); });
  onSnapshot(query(collection(db, "categories"), where("active", "==", true)), (s) => { S.cats = mapDocs(s); render(); }, () => {});
  onSnapshot(collection(db, "banners"), (s) => { S.banners = mapDocs(s); render(); }, () => {});
  onSnapshot(collection(db, "coupons"), (s) => { S.coupons = mapDocs(s); render(); }, () => {});
  onSnapshot(doc(db, "settings", "homeStrip"), (s) => { S.strip = s.exists() ? s.data() : null; render(); }, () => {});
  // The customer's own cart (shared with the app), the admin's fees and item limit, and the profile (free delivery switch).
  onSnapshot(collection(db, "users", uid, "cart"), (s) => {
    S.cart = s.docs.map((d) => ({ ...d.data(), _id: d.id })).filter((l) => Number(l.qty) > 0);
    S.cartMap = new Map(s.docs.map((d) => [d.id, d.data()]));
    refreshCartUi();
  }, () => {});
  onSnapshot(doc(db, "settings", "fees"), (s) => {
    const d = s.exists() ? s.data() : {};
    const num = (v, dflt) => (typeof v === "number" && isFinite(v) ? v : dflt);
    S.fees = { deliveryFee: num(d.deliveryFee, FEE_DEFAULTS.deliveryFee), freeDeliveryAbove: num(d.freeDeliveryAbove, FEE_DEFAULTS.freeDeliveryAbove), handlingFee: num(d.handlingFee, FEE_DEFAULTS.handlingFee),
      expressEnabled: d.expressEnabled, expressFee: d.expressFee, codEnabled: d.codEnabled, pickupEnabled: d.pickupEnabled, pickupFee: d.pickupFee, heavyEnabled: d.heavyEnabled };
    refreshCartUi();
  }, () => {});
  onSnapshot(collection(db, "villages"), (s) => { S.villages = mapDocs(s); S.loaded.v = true; refreshCartUi(); }, () => { S.loaded.v = true; refreshCartUi(); });
  onSnapshot(doc(db, "settings", "service"), (s) => { S.service = s.exists() ? s.data() : null; refreshCartUi(); }, () => {});
  onSnapshot(collection(db, "users", uid, "addresses"), (s) => {
    S.addresses = mapDocs(s).sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0)); S.loaded.a = true; refreshCartUi();
  }, () => { S.loaded.a = true; refreshCartUi(); });
  onSnapshot(doc(db, "settings", "orderLimit"), (s) => { S.limit = s.exists() ? Math.max(0, Number(s.data().maxItemsPerOrder) || 0) : 0; refreshCartUi(); }, () => {});
  onSnapshot(doc(db, "users", uid), (s) => { if (s.exists()) { S.profile = s.data(); paintUser(); refreshCartUi(); } }, () => {});
}

initCheckout({ S, $, esc, rupee, showDialog, toast, lineWarning, openDrawer, variantsOf });
initOrders({ S, $, esc, toast, showDialog, reorder });
initProfile({ S, $, esc, toast, showDialog });

/** The name, phone and village shown in the page header; repainted whenever the profile changes. */
function paintUser() {
  const profile = S.profile || {}, name = String(profile.name || "").trim();
  $("avbtn").textContent = (name.split(/\s+/).map((w) => w.charAt(0)).join("").slice(0, 2) || "U").toUpperCase();
  $("mname").textContent = name || "Customer";
  $("mphone").textContent = profile.phone || profile.email || "";
  if (profile.village) { $("locname").textContent = profile.village; $("loc").hidden = false; } else $("loc").hidden = true;
}

// ---- start: only a signed-in customer sees this page ------------------------------------------------------------------
let started = false;
onAuthStateChanged(auth, async (user) => {
  if (!user) { location.replace("/login/"); return; }
  if (started) return;
  let profile = null;
  try { const s = await getDoc(doc(db, "users", user.uid)); profile = s.exists() ? s.data() : null; } catch (e) { /* handled below */ }
  if (!profile) { try { await signOut(auth); } finally { location.replace("/login/"); } return; }
  if (profile.role === "admin") { location.replace("/admin/"); return; }
  if (profile.role !== "customer") { try { await signOut(auth); } finally { location.replace("/login/"); } return; }
  started = true;
  S.profile = profile;
  // Came from a shared product link (/p/) and had to log in first: open that product now.
  try {
    const wanted = sessionStorage.getItem("openProduct");
    sessionStorage.removeItem("openProduct");
    if (wanted && !location.hash) location.hash = "#/p/" + encodeURIComponent(wanted);
  } catch (e) { /* storage blocked: just show Home */ }
  paintUser();
  startListening(user.uid);
  render();
});
