import { db, collection, onSnapshot, doc, runTransaction, updateDoc } from "../fb.js";
import { $, $$, esc, modal, toast, errMsg, busy } from "../ui.js";

// The "Out of stock" page: only the products that are out of stock (or have a size that is), the one that has been out the longest
// first, each with a switch that puts it back. Same page, rules and wording as the Android app's Out of stock page. The point is
// that an admin who marked something out of stock and forgot about it finds it here without scrolling the whole product list.
// Product data is written by admins only, but everything still goes into the page through esc() or as a plain number.

const DAY = 24 * 60 * 60 * 1000;
const n = (v) => Number(v) || 0;
const vsOf = (p) => (Array.isArray(p.variants) ? p.variants : []);

/** Same rule as Product.hasOutOfStockPart() in the app: on sale, and the product (or at least one size) has no stock. */
export const hasOutOfStockPart = (p) => p.active !== false && (vsOf(p).length ? vsOf(p).some((v) => n(v.stock) <= 0) : n(p.stock) <= 0);

function sinceText(ms) {
  if (!(n(ms) > 0)) return "";
  const days = Math.max(0, Math.floor((Date.now() - n(ms)) / DAY));
  if (days === 0) return "Out since today";
  if (days === 1) return "Out for 1 day";
  return `Out for ${days} days`;
}

/**
 * Puts the product back: [qty] is the new stock of each size that was out, by its position in `variants` (index 0 for a product
 * without sizes). `outOfStockAt` is cleared once nothing is out any more. Returns what the fields were before, for Undo.
 */
async function backInStock(id, qty) {
  const ref = doc(db, "products", id);
  let before = null;
  await runTransaction(db, async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists()) throw new Error("Product not found.");
    const p = snap.data();
    const vs = vsOf(p);
    if (!vs.length) {
      before = { stock: n(p.stock), outOfStockAt: n(p.outOfStockAt) };
      tx.update(ref, { stock: qty[0] || 0, outOfStockAt: 0 });
      return;
    }
    before = { variants: JSON.parse(JSON.stringify(vs)), outOfStockAt: n(p.outOfStockAt) };
    const next = vs.map((v, i) => (n(v.stock) <= 0 && qty[i] != null ? { ...v, stock: qty[i] } : v));
    tx.update(ref, { variants: next, outOfStockAt: next.some((v) => n(v.stock) <= 0) ? n(p.outOfStockAt) : 0 });
  });
  return before;
}

export function render(view) {
  let products = [];
  let categories = [];
  let search = "";
  let undoTimer = 0;

  view.innerHTML = `
    <style>
      .sw.oos input:checked+span{background:var(--ok)}
      .oos-pill{display:inline-block;background:var(--err-bg);color:var(--err);border-radius:999px;font-size:11.5px;font-weight:700;padding:2px 10px;margin:4px 4px 0 0}
      .oos-qty{display:flex;align-items:center;gap:8px;margin:8px 0}
      .oos-qty b{flex:1;min-width:0;overflow-wrap:anywhere}
      .oos-qty .in{width:76px;text-align:center}
      .oos-step{width:34px;height:34px;border-radius:50%;border:1.5px solid var(--border);background:transparent;color:var(--ink);font-size:18px;font-weight:700;cursor:pointer;line-height:1}
      .oos-undo{position:fixed;left:50%;transform:translateX(-50%);bottom:calc(84px + env(safe-area-inset-bottom,0px));z-index:60;background:#2B2328;color:#fff;border-radius:12px;padding:10px 14px;display:flex;gap:14px;align-items:center;max-width:calc(100vw - 32px);box-shadow:0 6px 24px rgba(0,0,0,.25)}
      .oos-undo button{background:none;border:none;color:#FFB020;font-weight:700;cursor:pointer;font-size:14px}
    </style>
    <div class="ph"><h1 id="ttl">Out of stock</h1></div>
    <div class="toolbar"><input class="in" id="oq" type="search" placeholder="Name, brand or SKU" aria-label="Search out-of-stock products"></div>
    <p class="hint" style="margin:-4px 0 14px">Longest out of stock is on top. Turn the switch on when it is back in stock.</p>
    <div class="list" id="list"><div class="loading">Loading products…</div></div>`;

  const catNames = (p) =>
    [p.categoryId, ...(Array.isArray(p.extraCategoryIds) ? p.extraCategoryIds : [])]
      .map((id) => (categories.find((c) => c.id === id) || {}).name)
      .filter(Boolean)
      .join(", ");

  function draw() {
    const out = products.filter(hasOutOfStockPart);
    $("#ttl", view).textContent = `Out of stock (${out.length})`;
    const q = search.trim().toLowerCase();
    const rows = (q ? out.filter((p) => `${p.name} ${p.brand} ${p.sku}`.toLowerCase().includes(q)) : out).sort(
      (a, b) =>
        (n(a.outOfStockAt) > 0 ? 0 : 1) - (n(b.outOfStockAt) > 0 ? 0 : 1) ||
        n(a.outOfStockAt) - n(b.outOfStockAt) ||
        String(a.name || "").localeCompare(String(b.name || ""))
    );
    const list = $("#list", view);
    if (!rows.length) {
      list.innerHTML = `<div class="empty"><i class="ti ti-circle-check" style="color:var(--ok)"></i>${
        out.length ? "No out-of-stock product matches your search." : "Everything is in stock. Nothing to do here."
      }</div>`;
      return;
    }
    list.innerHTML = rows
      .map((p) => {
        const img = p.imageUrl || (p.imageUrls || [])[0];
        const sizes = vsOf(p).filter((v) => n(v.stock) <= 0);
        const meta = [catNames(p), sinceText(p.outOfStockAt)].filter(Boolean).join(" · ");
        return `<div class="row-card static" data-id="${esc(p.id)}">
          ${img ? `<img class="thumb" src="${esc(img)}" alt="" loading="lazy">` : '<div class="thumb ph"><i class="ti ti-photo"></i></div>'}
          <div style="min-width:0"><div class="t">${esc(p.name)} <span class="muted" style="font-weight:500">${esc(p.unit)}</span></div>
            <div class="s">${esc(meta)}</div>
            ${sizes.length ? `<div>${sizes.map((v) => `<span class="oos-pill">${esc(v.label)}</span>`).join("")}</div>` : ""}</div>
          <div class="r"><label class="sw oos" data-back="${esc(p.id)}" title="Back in stock"><input type="checkbox" aria-label="Back in stock"><span></span></label>
            <small class="muted" style="display:block;font-size:11.5px">Back in stock</small></div></div>`;
      })
      .join("");
  }

  /** The "back in stock" sheet: one quantity for each size that was out (one for a product without sizes). */
  function openSheet(p) {
    const vs = vsOf(p);
    const items = vs.length
      ? vs.map((v, i) => [i, v.label, v.lastStock, n(v.stock) <= 0]).filter((x) => x[3])
      : [[0, p.unit || p.name, p.lastStock, true]];
    if (!items.length) return;
    const m = modal({ title: `${p.name} is back in stock` });
    m.body.innerHTML = `<p class="hint" style="margin:0 0 8px">${vs.length ? "Set how many units came in for each size that was out." : "How many units do you have now?"}</p>
      ${items
        .map(
          ([i, label, last]) => `<div class="oos-qty"><b>${esc(label)}</b>
            <button class="oos-step" type="button" data-d="-1" data-i="${i}" aria-label="One less">−</button>
            <input class="in" inputmode="numeric" data-q="${i}" value="${n(last) > 0 ? n(last) : 10}" aria-label="Quantity of ${esc(label)}">
            <button class="oos-step" type="button" data-d="1" data-i="${i}" aria-label="One more">+</button></div>`
        )
        .join("")}
      <p class="err-line" id="oerr" role="alert"></p>`;
    m.footer.innerHTML = `<button class="btn ghost" type="button" data-no>Cancel</button><button class="btn" type="button" data-go>Back in stock</button>`;
    $$("[data-d]", m.body).forEach((b) => {
      b.onclick = () => {
        const inp = $(`[data-q="${b.dataset.i}"]`, m.body);
        inp.value = Math.max(1, Math.trunc(n(inp.value)) + Number(b.dataset.d));
      };
    });
    $("[data-no]", m.footer).onclick = () => m.close();
    const go = $("[data-go]", m.footer);
    go.onclick = () =>
      busy(go, async () => {
        const qty = {};
        for (const inp of $$("[data-q]", m.body)) {
          const v = Math.trunc(Number(inp.value));
          if (!Number.isFinite(v) || v <= 0) {
            $("#oerr", m.body).textContent = "Enter how many units are in stock (at least 1 for each size).";
            return;
          }
          qty[inp.dataset.q] = v;
        }
        try {
          const before = await backInStock(p.id, qty);
          m.close();
          showUndo(p, before);
        } catch (err) {
          $("#oerr", m.body).textContent = errMsg(err);
        }
      });
  }

  /** "… is back in stock" with an Undo for a few seconds. */
  function showUndo(p, before) {
    clearTimeout(undoTimer);
    const old = $(".oos-undo", document);
    if (old) old.remove();
    const bar = document.createElement("div");
    bar.className = "oos-undo";
    bar.setAttribute("role", "status");
    bar.innerHTML = `<span>${esc(p.name)} is back in stock</span><button type="button">Undo</button>`;
    document.body.appendChild(bar);
    const hide = () => bar.remove();
    undoTimer = setTimeout(hide, 6000);
    $("button", bar).onclick = async () => {
      clearTimeout(undoTimer);
      hide();
      try {
        await updateDoc(doc(db, "products", p.id), before);
        toast("Undone");
      } catch (err) {
        toast(errMsg(err), "err");
      }
    };
  }

  view.addEventListener("click", (e) => {
    const sw = e.target.closest("[data-back]");
    if (!sw) return;
    // The switch only asks (the sheet decides), so the checkbox never stays on by itself.
    e.preventDefault();
    const p = products.find((x) => x.id === sw.dataset.back);
    if (p) openSheet(p);
  });
  $("#oq", view).addEventListener("input", (e) => {
    search = e.target.value;
    draw();
  });

  const unsubs = [
    onSnapshot(
      collection(db, "categories"),
      (snap) => {
        categories = snap.docs.map((d) => ({ ...d.data(), id: d.id }));
        draw();
      },
      () => {}
    ),
    onSnapshot(
      collection(db, "products"),
      (snap) => {
        products = snap.docs.map((d) => ({ ...d.data(), id: d.id }));
        draw();
      },
      (err) => {
        $("#list", view).innerHTML = `<div class="empty"><i class="ti ti-alert-triangle"></i>${esc(errMsg(err))}</div>`;
      }
    )
  ];

  return () => {
    unsubs.forEach((u) => u());
    clearTimeout(undoTimer);
    const bar = $(".oos-undo", document);
    if (bar) bar.remove();
  };
}
