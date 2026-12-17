// Champaran Mart website: customer home. Reads the same Firestore data as the app (products, categories, banners,
// coupons, settings/homeStrip). Ordering (product page, cart, checkout) comes in the next steps.
import { auth, db, signOut, onAuthStateChanged, doc, getDoc, collection, query, where, onSnapshot } from "/admin/js/fb.js";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const safeUrl = (u) => (typeof u === "string" && /^https:\/\//i.test(u.trim())) ? u.trim() : "";
const rupee = (n) => "₹" + Math.round(Number(n) || 0);
const HOME_ROW_LIMIT = 12;

const S = { profile: null, products: [], cats: [], banners: [], coupons: [], strip: null, view: { type: "home" }, loaded: { p: false, c: false, b: false } };

// ---- helpers (same rules as the app) ----------------------------------------------------------------------------------
const outOfStock = (p) => (Array.isArray(p.variants) && p.variants.length) ? p.variants.every((v) => !(Number(v.stock) > 0)) : !(Number(p.stock) > 0);
const priceOf = (p) => {
  if (Number(p.price) > 0) return { price: Number(p.price), mrp: Number(p.mrp) || 0 };
  const vs = (p.variants || []).filter((v) => Number(v.price) > 0).sort((a, b) => a.price - b.price);
  return vs.length ? { price: Number(vs[0].price), mrp: Number(vs[0].mrp) || 0 } : { price: 0, mrp: 0 };
};
const inCategory = (p, id) => p.categoryId === id || (Array.isArray(p.extraCategoryIds) && p.extraCategoryIds.includes(id));
const byOrder = (a, b) => ((a.displayOrder || 0) - (b.displayOrder || 0)) || String(a.id).localeCompare(String(b.id));

let toastTimer = 0;
function toast(msg) {
  const t = $("toast"); t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 3800);
}
const SOON = "Ordering on the website is coming soon. Please place your order in the Champaran Mart app for now.";

// ---- rendering --------------------------------------------------------------------------------------------------------
function productCard(p) {
  const { price, mrp } = priceOf(p);
  const out = outOfStock(p);
  const img = safeUrl(p.imageUrl) || safeUrl((p.imageUrls || [])[0]);
  const off = (!out && mrp > price && price > 0) ? Math.floor(((mrp - price) / mrp) * 100) : 0;
  const initial = esc(String(p.name || "?").trim().charAt(0).toUpperCase());
  return `<div class="pc${out ? " out" : ""}">
    <div class="th">${img ? `<img src="${esc(img)}" alt="" loading="lazy" decoding="async">` : initial}${off > 0 ? `<span class="off">${off}% OFF</span>` : ""}</div>
    <div class="pn">${esc(p.name)}</div>
    <div class="pu">${esc(p.unit || ((p.variants || []).length ? (p.variants.length + " sizes") : ""))}</div>
    <div class="pr">${out
      ? `<span class="oos">Out of stock</span>`
      : `<div><b>${rupee(price)}</b>${mrp > price ? `<s>${rupee(mrp)}</s>` : ""}</div><button class="add" type="button" data-add="${esc(p.id)}">ADD</button>`}</div>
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
    return `<button type="button" class="slide${i === 0 ? " on" : ""}${link}" style="${style}">${(!img && b.title) || (img && b.title) ? `<span class="t">${esc(b.title)}</span>` : ""}${b.subtitle ? `<span class="s">${esc(b.subtitle)}</span>` : ""}</button>`;
  }).join("");
  const dots = list.length > 1 ? `<div class="dots">${list.map((_, i) => `<i${i === 0 ? ' class="on"' : ""}></i>`).join("")}</div>` : "";
  return `<div class="banner ${cls || ""}" data-count="${list.length}">${slides}${dots}</div>`;
}

const bannersOf = (placement) => S.banners
  .filter((b) => b.active !== false && (b.placement || "hero") === placement)
  .sort((a, b) => ((a.order || 0) - (b.order || 0)) || String(a.id).localeCompare(String(b.id)));
const mainCats = () => S.cats.filter((c) => c.active !== false && (c.parentCategory || "MAIN") === "MAIN")
  .sort((a, b) => ((a.order || 0) - (b.order || 0)) || String(a.id).localeCompare(String(b.id)));

function catsRow(selected) {
  const cats = mainCats();
  if (!cats.length) return "";
  return `<section class="blk"><div class="sh"><h2>Category</h2></div><div class="cats">${cats.map((c) => {
    const img = safeUrl(c.imageUrl);
    return `<button type="button" class="cat${c.id === selected ? " on" : ""}" data-cat="${esc(c.id)}"><div class="ci">${img ? `<img src="${esc(img)}" alt="" loading="lazy" decoding="async">` : esc(String(c.name || "?").charAt(0).toUpperCase())}</div><span>${esc(c.name)}</span></button>`;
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

let carouselTimers = [];
function render() {
  carouselTimers.forEach(clearInterval); carouselTimers = [];
  const main = $("main");
  const v = S.view;
  const active = S.products.filter((p) => p.active !== false);
  let html = "";
  if (v.type === "search") {
    const q = v.q.toLowerCase();
    const found = active.filter((p) => (String(p.name || "") + " " + String(p.brand || "")).toLowerCase().includes(q));
    html = `<button class="back" type="button" data-home="1">&larr; Back to home</button>
      <section class="blk"><div class="sh"><h2>Results for &ldquo;${esc(v.q)}&rdquo;</h2></div>${found.length ? grid(found) : `<div class="empty">No products found. Try another word.</div>`}</section>`;
  } else if (v.type === "cat") {
    const cat = S.cats.find((c) => c.id === v.id);
    const list = active.filter((p) => inCategory(p, v.id));
    html = `<button class="back" type="button" data-home="1">&larr; Back to home</button>
      ${catsRow(v.id)}
      <section class="blk"><div class="sh"><h2>${esc(cat ? cat.name : "Products")}</h2></div>${list.length ? grid(list) : `<div class="empty">No products in this category right now.</div>`}</section>`;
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
  main.innerHTML = html;
  main.querySelectorAll(".banner").forEach((el) => {
    const n = Number(el.dataset.count) || 0; if (n < 2) return;
    let cur = 0;
    carouselTimers.push(setInterval(() => {
      const slides = el.querySelectorAll(".slide"), dots = el.querySelectorAll(".dots i");
      slides[cur].classList.remove("on"); dots[cur].classList.remove("on");
      cur = (cur + 1) % n; slides[cur].classList.add("on"); dots[cur].classList.add("on");
    }, 3800));
  });
}

// ---- events -----------------------------------------------------------------------------------------------------------
// A photo that fails to load falls back to the first letter of the name (instead of an empty box).
document.addEventListener("error", (e) => {
  const img = e.target;
  if (!img || img.tagName !== "IMG" || !img.closest(".th, .ci")) return;
  const box = img.parentElement, label = box.closest(".pc") ? box.nextElementSibling : box.closest(".cat");
  const text = (label && label.textContent || "?").trim().charAt(0).toUpperCase();
  img.remove(); box.insertBefore(document.createTextNode(text), box.firstChild);
}, true);
function go(view) { S.view = view; render(); window.scrollTo({ top: 0, behavior: "smooth" }); }
$("main").addEventListener("click", (e) => {
  const add = e.target.closest("[data-add]"); if (add) return toast(SOON);
  const cat = e.target.closest("[data-cat]"); if (cat) { $("q").value = ""; $("searchbox").classList.remove("has"); return go({ type: "cat", id: cat.dataset.cat }); }
  const all = e.target.closest("[data-all]"); if (all) return go({ type: all.dataset.all });
  if (e.target.closest("[data-home]")) { $("q").value = ""; $("searchbox").classList.remove("has"); go({ type: "home" }); }
});
$("cartbtn").onclick = () => toast(SOON);
let qTimer = 0;
$("q").addEventListener("input", () => {
  const v = $("q").value.trim();
  $("searchbox").classList.toggle("has", $("q").value.length > 0);
  clearTimeout(qTimer);
  qTimer = setTimeout(() => { S.view = v.length >= 2 ? { type: "search", q: v } : { type: "home" }; render(); }, 180);
});
$("qclear").onclick = () => { $("q").value = ""; $("searchbox").classList.remove("has"); go({ type: "home" }); $("q").focus(); };
$("avbtn").onclick = (e) => { e.stopPropagation(); const m = $("menu"); m.hidden = !m.hidden; $("avbtn").setAttribute("aria-expanded", String(!m.hidden)); };
document.addEventListener("click", (e) => { if (!e.target.closest(".menuwrap")) { $("menu").hidden = true; $("avbtn").setAttribute("aria-expanded", "false"); } });
$("logout").onclick = async () => { try { await signOut(auth); } finally { location.replace("/login/"); } };

// ---- live data (same collections the app listens to) ------------------------------------------------------------------
const mapDocs = (snap) => snap.docs.map((d) => ({ ...d.data(), id: d.id }));
function startListening() {
  onSnapshot(query(collection(db, "products"), where("active", "==", true)), (s) => { S.products = mapDocs(s); S.loaded.p = true; render(); }, () => { S.loaded.p = true; render(); });
  onSnapshot(query(collection(db, "categories"), where("active", "==", true)), (s) => { S.cats = mapDocs(s); render(); }, () => {});
  onSnapshot(collection(db, "banners"), (s) => { S.banners = mapDocs(s); render(); }, () => {});
  onSnapshot(collection(db, "coupons"), (s) => { S.coupons = mapDocs(s); render(); }, () => {});
  onSnapshot(doc(db, "settings", "homeStrip"), (s) => { S.strip = s.exists() ? s.data() : null; render(); }, () => {});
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
  const name = String(profile.name || "").trim();
  $("avbtn").textContent = (name.split(/\s+/).map((w) => w.charAt(0)).join("").slice(0, 2) || "U").toUpperCase();
  $("mname").textContent = name || "Customer";
  $("mphone").textContent = profile.phone || profile.email || "";
  if (profile.village) { $("locname").textContent = profile.village; $("loc").hidden = false; }
  startListening();
  render();
});
