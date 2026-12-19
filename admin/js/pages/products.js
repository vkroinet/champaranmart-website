import {
  db, storage, collection, onSnapshot, doc, setDoc, updateDoc, deleteDoc, increment, query, orderBy, storageRef, uploadBytes, getDownloadURL, deleteObject, runTransaction, writeBatch
} from "../fb.js";
import { isThird, modelLabel, r2 } from "../vendor.js";
import { openVendorForm } from "./vendors.js";
import { $, $$, esc, money, modal, confirmBox, toast, errMsg, busy, num, toDateInput, fromDateInput, shrinkImage } from "../ui.js";

const uid = () => (crypto.randomUUID ? crypto.randomUUID() : "v" + Date.now() + Math.random().toString(16).slice(2));
const totalStock = (p) => (p.variants && p.variants.length ? p.variants.reduce((a, v) => a + (v.stock || 0), 0) : p.stock || 0);

/** The sizes (variants) of a product with their stock, or [] when it has only one size. */
const sizeList = (p) =>
  p.variants && p.variants.length > 1 ? p.variants.map((v) => ({ label: v.label || "", n: Math.max(0, Number(v.stock) || 0) })) : [];

/** One small chip per size under a product's name: its own stock, red "Out" at 0 and amber "Low" at 5 or fewer. */
function sizeChips(p) {
  const list = sizeList(p);
  if (!list.length) return "";
  const chip = (v) => {
    const out = v.n <= 0;
    const low = !out && v.n <= 5;
    const color = out ? "var(--err)" : low ? "#A15C00" : "var(--muted, #6b6b6b)";
    const bg = out ? "var(--err-bg)" : low ? "#FFF1D6" : "#F4F1EC";
    return `<span style="display:inline-flex;gap:4px;align-items:center;font-size:11.5px;font-weight:600;padding:2px 8px;border-radius:10px;background:${bg};color:${color}">${esc(v.label)} · ${v.n}${out ? " · Out" : low ? " · Low" : ""}</span>`;
  };
  return `<div style="display:flex;flex-wrap:wrap;gap:4px;margin-top:6px">${list.map(chip).join("")}</div>`;
}

async function uploadImage(picked) {
  // Shrunk first (long side 1000 px, JPEG): the original photo can be several MB and makes the app slow to show it.
  const file = await shrinkImage(picked, 1000, 0.82);
  const shrunk = file !== picked;
  const type = shrunk ? file.type || "image/jpeg" : picked.type || "image/jpeg";
  const ext = shrunk ? (type === "image/png" ? "png" : "jpg") : (picked.name.split(".").pop() || "jpg").toLowerCase().replace(/[^a-z0-9]/g, "") || "jpg";
  const ref = storageRef(storage, `products/${uid()}.${ext}`);
  await uploadBytes(ref, file, { contentType: type });
  return getDownloadURL(ref);
}

// ---- "Out of stock" switch on a product row (same behaviour as the Android app) -------------------------------------
// Marking out of stock sets the stock to 0 (for a product with sizes, only the sizes chosen) and remembers what was there in
// lastStock, so "Back in stock" can suggest it. Back in stock writes the quantity entered; with sizes it is shared among the
// sizes that are out. Nothing else about the product changes.
async function markOutOfStock(id, sizeIdx) {
  const ref = doc(db, "products", id);
  await runTransaction(db, async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists()) throw new Error("Product not found.");
    const p = snap.data();
    const vs = Array.isArray(p.variants) ? p.variants : [];
    // outOfStockAt = since when it has been out (the Out of stock page lists the longest-out first); kept if already set.
    const outSince = Number(p.outOfStockAt) > 0 ? Number(p.outOfStockAt) : Date.now();
    if (!vs.length) {
      tx.update(ref, { lastStock: (Number(p.stock) || 0) > 0 ? Number(p.stock) : Number(p.lastStock) || 0, stock: 0, outOfStockAt: outSince });
    } else {
      tx.update(ref, {
        variants: vs.map((v, i) =>
          sizeIdx.includes(i) ? { ...v, lastStock: (Number(v.stock) || 0) > 0 ? Number(v.stock) : Number(v.lastStock) || 0, stock: 0 } : v
        ),
        outOfStockAt: outSince
      });
    }
  });
}

async function markBackInStock(id, qty) {
  const ref = doc(db, "products", id);
  await runTransaction(db, async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists()) throw new Error("Product not found.");
    const p = snap.data();
    const vs = Array.isArray(p.variants) ? p.variants : [];
    if (!vs.length) {
      tx.update(ref, { stock: qty, outOfStockAt: 0 });
      return;
    }
    const out = vs.map((v, i) => i).filter((i) => (Number(vs[i].stock) || 0) <= 0);
    if (!out.length) throw new Error("No size of this product is out of stock.");
    const share = Math.floor(qty / out.length);
    const extra = qty % out.length;
    // Every size that was out gets stock here (a share of qty is at least 0), so nothing is left out unless qty < number of sizes.
    const next = vs.map((v, i) => (out.includes(i) ? { ...v, stock: share + (out.indexOf(i) < extra ? 1 : 0) } : v));
    tx.update(ref, { variants: next, outOfStockAt: next.some((v) => (Number(v.stock) || 0) <= 0) ? Number(p.outOfStockAt) || 0 : 0 });
  });
}

/** Sheet 1: confirm marking out of stock (a product with sizes lists the sizes that still have stock). */
function openMarkOut(p) {
  const vs = Array.isArray(p.variants) ? p.variants : [];
  const m = modal({ title: `Mark ${p.name} out of stock?` });
  m.body.innerHTML = `<p class="hint" style="margin:0 0 12px">Customers will see "Out of stock" and cannot add it to the cart. Orders already placed are not affected.</p>
    ${
      vs.length
        ? `<div class="field"><label class="f">Which sizes are out?</label>${vs
            .map((v, i) => ((Number(v.stock) || 0) > 0 ? `<label style="display:block;margin:6px 0"><input type="checkbox" data-sz="${i}" checked> ${esc(v.label)} · stock ${Number(v.stock) || 0}</label>` : ""))
            .join("")}</div>`
        : ""
    }
    <p class="err-line" id="oerr" role="alert"></p>`;
  m.footer.innerHTML = `<button class="btn ghost" type="button" data-no>Cancel</button><button class="btn danger" type="button" data-go>Mark out of stock</button>`;
  $("[data-no]", m.footer).onclick = () => m.close();
  const go = $("[data-go]", m.footer);
  go.onclick = () =>
    busy(go, async () => {
      const idx = $$("[data-sz]", m.body).filter((c) => c.checked).map((c) => Number(c.dataset.sz));
      if (vs.length && !idx.length) {
        $("#oerr", m.body).textContent = "Choose at least one size.";
        return;
      }
      try {
        await markOutOfStock(p.id, idx);
        toast(`${p.name} marked out of stock`);
        m.close();
      } catch (err) {
        $("#oerr", m.body).textContent = errMsg(err);
      }
    });
}

/** Sheet 2: how many units are in stock again. */
function openBackInStock(p) {
  const vs = Array.isArray(p.variants) ? p.variants : [];
  const last = vs.length ? vs.filter((v) => (Number(v.stock) || 0) <= 0).reduce((a, v) => a + (Number(v.lastStock) || 0), 0) : Number(p.lastStock) || 0;
  const m = modal({ title: `${p.name} is back in stock` });
  m.body.innerHTML = `<p class="hint" style="margin:0 0 12px">${vs.length ? "Set how many units came in. They are shared among the sizes that were out." : "How many units do you have now?"}</p>
    <div class="field"><label class="f" for="bq">Quantity</label><input class="in" id="bq" inputmode="numeric" value="${last > 0 ? last : 10}" style="max-width:160px">
    <div class="chips" style="margin-top:8px">${[10, 25, 50, 100].map((n) => `<button type="button" class="chip" data-q="${n}">${n}</button>`).join("")}</div>
    ${last > 0 ? `<div class="hint" style="margin-top:6px">Last time it had ${last} in stock.</div>` : ""}</div>
    <p class="err-line" id="berr2" role="alert"></p>`;
  m.footer.innerHTML = `<button class="btn ghost" type="button" data-no>Cancel</button><button class="btn" type="button" data-go>Back in stock</button>`;
  $$("[data-q]", m.body).forEach((b) => (b.onclick = () => ($("#bq", m.body).value = b.dataset.q)));
  $("[data-no]", m.footer).onclick = () => m.close();
  const go = $("[data-go]", m.footer);
  go.onclick = () =>
    busy(go, async () => {
      const qty = Math.trunc(Number($("#bq", m.body).value));
      if (!Number.isFinite(qty) || qty <= 0) {
        $("#berr2", m.body).textContent = "Enter how many units are in stock.";
        return;
      }
      try {
        await markBackInStock(p.id, qty);
        toast(`${p.name} is back in stock (${qty})`);
        m.close();
      } catch (err) {
        $("#berr2", m.body).textContent = errMsg(err);
      }
    });
}

/** Best effort: removes a picture we uploaded; never blocks the delete. */
async function removeImage(url) {
  if (!url || !url.includes("/o/products%2F")) return;
  try {
    await deleteObject(storageRef(storage, url));
  } catch (e) {
    /* already gone */
  }
}

export function render(view) {
  let products = [];
  let categories = [];
  let search = "";
  let catFilter = "";
  let stockFilter = "";
  let sortBy = "";
  let ownerFilter = ""; // "" | "own" | "third"
  let vendors = [];
  let selecting = false; // "Select" mode: tick products, then "Set vendor"
  const picked = new Set();
  let shown = []; // ids of the rows on screen
  const DAY = 24 * 60 * 60 * 1000;

  view.innerHTML = `
    <style>.sw.oos input:checked+span{background:var(--err)}</style>
    <div class="ph"><h1>Products</h1><div class="sp"></div><button class="btn" id="add" type="button"><i class="ti ti-plus"></i> New product</button></div>
    <a id="oosBanner" href="#/outofstock" style="display:none;align-items:center;gap:8px;background:var(--err-bg);color:var(--err);border:1px solid var(--err);border-radius:12px;padding:10px 14px;margin-bottom:14px;font-weight:700;text-decoration:none"><i class="ti ti-package-off"></i><span id="oosBannerTxt" style="flex:1"></span><span>View</span><i class="ti ti-chevron-right"></i></a>
    <div class="toolbar">
      <input class="in" id="q" type="search" placeholder="Name, brand or SKU" aria-label="Search products">
      <select class="in" id="cf" style="max-width:200px" aria-label="Category"><option value="">All categories</option></select>
      <select class="in" id="sf" style="max-width:170px" aria-label="Stock"><option value="">All</option><option value="low">Low stock</option><option value="out">Out of stock</option><option value="off">Inactive (hidden)</option></select>
      <select class="in" id="so" style="max-width:170px" aria-label="Sort"><option value="">Default order</option><option value="az">A to Z</option><option value="za">Z to A</option><option value="7d">Last 7 days</option><option value="1m">Last 1 month</option><option value="exp">Expiry date</option></select>
      <select class="in" id="vf" style="max-width:170px" aria-label="Sold by"><option value="">Own + third-party</option><option value="own">Own products</option><option value="third">Third-party only</option></select>
      <button class="btn ghost sm" id="selbtn" type="button"><i class="ti ti-checkbox"></i> Select</button>
    </div>
    <div id="selbar" style="display:none;align-items:center;gap:10px;flex-wrap:wrap;background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:8px 12px;margin-bottom:12px">
      <b id="selcnt" style="margin-right:auto"></b>
      <button class="btn sm" id="setv" type="button"><i class="ti ti-building-store"></i> Set vendor</button>
      <button class="btn ghost sm" id="seth" type="button"><i class="ti ti-weight"></i> Heavy charge</button>
      <button class="btn ghost sm" id="mkown" type="button">Make own again</button>
      <button class="btn ghost sm" id="selall" type="button">Select all shown</button>
    </div>
    <div class="list" id="list"><div class="loading">Loading products…</div></div>`;

  const catName = (id) => (categories.find((c) => c.id === id) || {}).name || "";

  function drawList() {
    // Red banner: how many products are out of stock (or have a size out); it opens the Out of stock page.
    const outCount = products.filter(
      (p) => p.active !== false && (p.variants && p.variants.length ? p.variants.some((v) => (Number(v.stock) || 0) <= 0) : (Number(p.stock) || 0) <= 0)
    ).length;
    const banner = $("#oosBanner", view);
    banner.style.display = outCount === 0 ? "none" : "flex";
    $("#oosBannerTxt", view).textContent = `${outCount} out of stock`;
    const q = search.trim().toLowerCase();
    const now = Date.now();
    const rows = products
      .filter((p) => {
        if (sortBy === "7d" && now - (p.createdAt || 0) > 7 * DAY) return false;
        if (sortBy === "1m" && now - (p.createdAt || 0) > 30 * DAY) return false;
        if (sortBy === "exp" && !(p.expiryDate > 0)) return false;
        if (q && !`${p.name} ${p.brand} ${p.sku}`.toLowerCase().includes(q)) return false;
        if (ownerFilter === "third" && !isThird(p)) return false;
        if (ownerFilter === "own" && isThird(p)) return false;
        if (catFilter && ![p.categoryId, ...(p.extraCategoryIds || [])].includes(catFilter)) return false;
        const s = totalStock(p);
        // A product with sizes also shows under Out / Low when just one of its sizes is out / low, so it can be refilled.
        if (stockFilter === "low") return p.active !== false && ((s > 0 && s <= 5) || sizeList(p).some((v) => v.n > 0 && v.n <= 5));
        if (stockFilter === "out") return s <= 0 || sizeList(p).some((v) => v.n <= 0);
        if (stockFilter === "off") return p.active === false;
        return true;
      })
      .sort((a, b) => {
        if (sortBy === "az") return (a.name || "").localeCompare(b.name || "");
        if (sortBy === "za") return (b.name || "").localeCompare(a.name || "");
        if (sortBy === "exp") return (a.expiryDate || 0) - (b.expiryDate || 0);
        return (a.displayOrder || 0) - (b.displayOrder || 0) || (a.name || "").localeCompare(b.name || "");
      });
    shown = rows.map((p) => p.id);
    paintSelBar();
    const list = $("#list", view);
    if (!rows.length) {
      list.innerHTML = `<div class="empty"><i class="ti ti-package-off"></i>No products found.</div>`;
      return;
    }
    list.innerHTML = rows
      .map((p) => {
        const s = totalStock(p);
        const img = p.imageUrl || (p.imageUrls || [])[0];
        const pick = selecting ? `<input type="checkbox" data-pick="${esc(p.id)}" ${picked.has(p.id) ? "checked" : ""} aria-label="Select ${esc(p.name)}" style="width:20px;height:20px;accent-color:var(--brand);margin-right:2px">` : "";
        return `<div class="row-card${s <= 0 ? " tint" : ""}" data-id="${esc(p.id)}" tabindex="0" role="button"${s <= 0 ? ' style="background:#FFF8F7;border-color:#F3C9C2"' : ""}>
        <div style="display:flex;align-items:center;gap:8px">${pick}${img ? `<img class="thumb" src="${esc(img)}" alt="" loading="lazy">` : '<div class="thumb ph"><i class="ti ti-photo"></i></div>'}</div>
        <div><div class="t">${esc(p.name)} <span class="muted" style="font-weight:500">${esc(p.unit)}</span>${isThird(p) ? ' <span class="badge b-warn" style="font-size:11px">3rd party</span>' : ""}${p.heavyEnabled === true && Number(p.heavyCharge) > 0 ? ` <span class="badge b-muted" style="font-size:11px">Heavy ₹${Number(p.heavyCharge)}/${p.heavyMode === "order" ? "order" : "item"}</span>` : ""}</div>
          <div class="s">${esc(catName(p.categoryId) || "No category")}${p.brand ? " · " + esc(p.brand) : ""}${p.variants && p.variants.length > 1 ? ` · ${p.variants.length} sizes` : ""}${isThird(p) ? ` · ${esc(p.vendorName || "Vendor")} · ${esc(modelLabel(p))}` : ""}</div>${sizeChips(p)}</div>
        <div class="r"><b>${money(p.price)}</b>${p.mrp > p.price ? ` <s class="muted">${money(p.mrp)}</s>` : ""}
          <span class="badge ${s <= 0 ? "b-err" : s <= 5 ? "b-warn" : "b-ok"}">${s <= 0 ? "Out of stock" : "Stock " + s}</span>
          ${p.active === false ? '<span class="badge b-muted">Inactive</span>' : ""}
          <label class="sw oos" data-oos="${esc(p.id)}" title="Out of stock" style="margin-left:6px"><input type="checkbox" ${s <= 0 ? "checked" : ""} aria-label="Out of stock"><span></span></label>
          <small class="muted" style="font-size:11.5px">Out of stock</small></div></div>`;
      })
      .join("");
  }

  function paintSelBar() {
    const bar = $("#selbar", view);
    bar.style.display = selecting ? "flex" : "none";
    $("#selbtn", view).innerHTML = selecting ? '<i class="ti ti-x"></i> Done' : '<i class="ti ti-checkbox"></i> Select';
    $("#selcnt", view).textContent = picked.size ? `${picked.size} selected` : "Tick products, then Set vendor";
  }

  const vendorOpts = (sel) =>
    vendors.filter((v) => v.active !== false || v.id === sel).map((v) => `<option value="${esc(v.id)}" ${v.id === sel ? "selected" : ""}>${esc(v.name)}</option>`).join("") +
    '<option value="__new">+ Add new vendor</option>';

  /** A "pick vendor" <select> that opens the new-vendor form when "+ Add new vendor" is chosen. */
  function wireVendorSelect(sel, selected) {
    sel.innerHTML = '<option value="">Select vendor</option>' + vendorOpts(selected);
    sel.onchange = () => {
      if (sel.value !== "__new") return;
      sel.value = "";
      openVendorForm(null, (v) => {
        sel.innerHTML = '<option value="">Select vendor</option>' + vendorOpts(v.id);
        sel.value = v.id;
      });
    };
  }

  /** "Set vendor" for the ticked products (several at once). */
  function openBulk(ids) {
    const list = ids.map((id) => products.find((p) => p.id === id)).filter(Boolean);
    if (!list.length) return toast("Tick at least one product first", "err");
    const m = modal({ title: `Set vendor for ${list.length} product${list.length > 1 ? "s" : ""}`, wide: true });
    const sizeRows = (p) => {
      const vs = Array.isArray(p.variants) && p.variants.length ? p.variants : [null];
      return vs.map((v, i) => ({ p, v, i, label: v ? v.label || p.unit : p.unit, price: v ? Number(v.price) || 0 : Number(p.price) || 0, cost: (v && Number(v.vendorCost) > 0 ? v.vendorCost : i === 0 ? p.vendorCost || p.buyingPrice : "") || "" }));
    };
    const rows = list.flatMap(sizeRows);
    m.body.innerHTML = `
      <div class="grid2">
        <div class="field"><label class="f" for="b-vendor">Vendor *</label><select class="in" id="b-vendor"></select></div>
        <div class="field"><label class="f" for="b-model">How you pay the vendor</label>
          <select class="in" id="b-model"><option value="cost">Fixed cost price (main)</option><option value="pct">Commission % (optional)</option></select></div>
      </div>
      <div id="b-cost"><label class="f">Vendor cost per item (₹) <span class="hint" style="font-weight:400">filled from the buying price you saved, change if needed</span></label>
        ${rows.map((r, k) => `<div style="display:flex;gap:10px;align-items:center;margin-bottom:6px;flex-wrap:wrap"><div style="flex:1;min-width:160px;font-size:14px">${esc(r.p.name)}${r.label ? " · " + esc(r.label) : ""} <span class="muted">(sells ${esc("₹" + r.price)})</span></div>
          <input class="in" data-c="${k}" inputmode="decimal" value="${esc(r.cost)}" style="width:120px" aria-label="Cost"></div>`).join("")}</div>
      <div id="b-pct" style="display:none"><div class="field"><label class="f" for="b-pctv">Commission kept by the shop (%)</label><input class="in" id="b-pctv" inputmode="decimal" value="20" style="max-width:140px">
        <div class="hint">The shop keeps this % of the selling price and the vendor gets the rest. It applies to all the selected products.</div></div></div>
      <div class="hint" style="border-top:1px solid var(--border);padding-top:8px">Applies from the next order. Orders already placed keep their old record, so old reports do not change. Stock stays with the shop and counts as now.</div>
      <p class="err-line" id="b-err" role="alert"></p>`;
    m.footer.innerHTML = '<button class="btn ghost" type="button" data-no>Cancel</button><button class="btn" type="button" data-go>Save for selected products</button>';
    wireVendorSelect($("#b-vendor", m.body), "");
    $("#b-model", m.body).onchange = (e) => {
      $("#b-cost", m.body).style.display = e.target.value === "cost" ? "" : "none";
      $("#b-pct", m.body).style.display = e.target.value === "pct" ? "" : "none";
    };
    $("[data-no]", m.footer).onclick = () => m.close();
    const go = $("[data-go]", m.footer);
    go.onclick = () =>
      busy(go, async () => {
        const err = $("#b-err", m.body);
        err.textContent = "";
        const vid = $("#b-vendor", m.body).value;
        const vendor = vendors.find((v) => v.id === vid);
        if (!vendor) return (err.textContent = "Choose the vendor.");
        const model = $("#b-model", m.body).value;
        const pct = num($("#b-pctv", m.body).value, NaN);
        if (model === "pct" && !(pct >= 0 && pct <= 100)) return (err.textContent = "Enter the commission between 0 and 100.");
        const costs = rows.map((r, k) => num($(`[data-c="${k}"]`, m.body).value, NaN));
        if (model === "cost") {
          const bad = rows.findIndex((r, k) => !(costs[k] > 0));
          if (bad >= 0) return (err.textContent = `Enter the vendor cost for ${rows[bad].p.name}${rows[bad].label ? " (" + rows[bad].label + ")" : ""}.`);
        }
        try {
          const batch = writeBatch(db);
          list.forEach((p) => {
            const mine = rows.map((r, k) => ({ r, k })).filter((x) => x.r.p.id === p.id);
            const upd = { vendorId: vendor.id, vendorName: vendor.name, vendorModel: model, vendorCost: model === "cost" ? r2(costs[mine[0].k]) : 0, vendorPct: model === "pct" ? pct : 0 };
            if (Array.isArray(p.variants) && p.variants.length) upd.variants = p.variants.map((v, i) => (model === "cost" ? { ...v, vendorCost: r2(costs[mine[i].k]) } : v));
            batch.update(doc(db, "products", p.id), upd);
          });
          await batch.commit();
          toast(`${list.length} product${list.length > 1 ? "s" : ""} set to ${vendor.name}`);
          picked.clear();
          m.close();
          drawList();
        } catch (e) {
          err.textContent = errMsg(e);
        }
      });
  }

  /** "Heavy charge" for the ticked products: switch the heavy item charge ON with an amount (per item or once per order), or OFF. */
  function openHeavy(ids) {
    const list = ids.map((id) => products.find((p) => p.id === id)).filter(Boolean);
    if (!list.length) return toast("Tick at least one product first", "err");
    const first = list.find((p) => Number(p.heavyCharge) > 0) || {};
    const m = modal({ title: `Heavy item charge for ${list.length} product${list.length > 1 ? "s" : ""}` });
    m.body.innerHTML = `
      <div class="chips" id="h-mode" style="margin-bottom:12px"><button class="chip on" type="button" data-h="on">Switch ON with this charge</button><button class="chip" type="button" data-h="off">Switch OFF (keeps the saved amount)</button></div>
      <div id="h-box"><div class="grid2">
        <div class="field"><label class="f" for="h-amt">Heavy item charge (₹) *</label><input class="in" id="h-amt" inputmode="decimal" value="${esc(first.heavyCharge || "")}"></div>
        <div class="field"><label class="f" for="h-how">How to charge</label><select class="in" id="h-how"><option value="item" ${first.heavyMode !== "order" ? "selected" : ""}>Per item (each quantity)</option><option value="order" ${first.heavyMode === "order" ? "selected" : ""}>Once per order</option></select></div>
      </div></div>
      <div class="hint">The price stays the same; the charge is a separate line on the bill (not for pickup). It also needs the Heavy item charges switch on the Fees page to be ON. Applies from the next order.</div>
      <p class="err-line" id="h-err" role="alert"></p>`;
    m.footer.innerHTML = '<button class="btn ghost" type="button" data-no>Cancel</button><button class="btn" type="button" data-go>Save for selected products</button>';
    let on = true;
    $$("#h-mode .chip", m.body).forEach((c) => (c.onclick = () => {
      on = c.dataset.h === "on";
      $$("#h-mode .chip", m.body).forEach((x) => x.classList.toggle("on", x === c));
      $("#h-box", m.body).style.display = on ? "" : "none";
    }));
    $("[data-no]", m.footer).onclick = () => m.close();
    const go = $("[data-go]", m.footer);
    go.onclick = () =>
      busy(go, async () => {
        const err = $("#h-err", m.body);
        err.textContent = "";
        const amt = num($("#h-amt", m.body).value, NaN);
        if (on && !(amt > 0)) return (err.textContent = "Enter the heavy item charge (more than 0).");
        try {
          const batch = writeBatch(db);
          list.forEach((p) => batch.update(doc(db, "products", p.id), on ? { heavyEnabled: true, heavyCharge: amt, heavyMode: $("#h-how", m.body).value } : { heavyEnabled: false }));
          await batch.commit();
          toast(`${list.length} product${list.length > 1 ? "s" : ""}: heavy item charge ${on ? "ON" : "OFF"}`);
          picked.clear();
          m.close();
          drawList();
        } catch (e) {
          err.textContent = errMsg(e);
        }
      });
  }

  async function makeOwn(ids) {
    const list = ids.map((id) => products.find((p) => p.id === id)).filter((p) => p && isThird(p));
    if (!list.length) return toast("None of the ticked products is third-party", "err");
    if (!(await confirmBox(`Make ${list.length} product${list.length > 1 ? "s" : ""} own again? Old orders and reports stay as they are.`, { okText: "Yes, make own" }))) return;
    try {
      const batch = writeBatch(db);
      list.forEach((p) => batch.update(doc(db, "products", p.id), { vendorId: "", vendorName: "", vendorModel: "", vendorCost: 0, vendorPct: 0 }));
      await batch.commit();
      toast("Made own again");
      picked.clear();
      drawList();
    } catch (e) {
      toast(errMsg(e), "err");
    }
  }

  function drawCatFilter() {
    const sel = $("#cf", view);
    sel.innerHTML =
      `<option value="">All categories</option>` +
      categories.map((c) => `<option value="${esc(c.id)}" ${c.id === catFilter ? "selected" : ""}>${esc(c.name)}</option>`).join("");
  }

  function openForm(existing) {
    const p = existing ? JSON.parse(JSON.stringify(existing)) : { active: true, price: "", mrp: "", stock: 0, variants: [], imageUrls: [] };
    const hadVariants = (p.variants || []).length > 1;
    // images: first is the main one. Keep as [{url} | {file, preview}]
    let imgs = (p.imageUrls && p.imageUrls.length ? p.imageUrls : p.imageUrl ? [p.imageUrl] : []).map((u) => ({ url: u }));
    const removed = [];
    let extra = hadVariants ? p.variants.slice(1).map((v) => ({ ...v })) : [];
    let third = isThird(p);
    let vmodel = p.vendorModel === "pct" ? "pct" : "cost";

    const m = modal({ title: existing ? "Edit product" : "New product", wide: true });
    const catOpts = categories.map((c) => `<option value="${esc(c.id)}" ${p.categoryId === c.id ? "selected" : ""}>${esc(c.name)}</option>`).join("");
    m.body.innerHTML = `
      <form id="pf" novalidate>
        <div class="sec-h">Photos</div>
        <div class="imgs" id="imgs"></div>
        <input type="file" id="file" accept="image/*" multiple hidden>
        <button class="btn ghost sm" type="button" id="pick"><i class="ti ti-photo-plus"></i> Add photos</button>
        <div class="hint">The first photo is the main photo.</div>

        <div class="sec-h">Basic</div>
        <div class="field"><label class="f" for="f-name">Name *</label><input class="in" id="f-name" value="${esc(p.name)}" maxlength="120"></div>
        <div class="field"><label class="f" for="f-desc">Description</label><textarea class="in" id="f-desc">${esc(p.description)}</textarea></div>
        <div class="grid2">
          <div class="field"><label class="f" for="f-unit">Unit (e.g. 500 g) *</label><input class="in" id="f-unit" value="${esc(p.unit)}"></div>
          <div class="field"><label class="f" for="f-price">Price (₹) *</label><input class="in" id="f-price" inputmode="decimal" value="${esc(p.price)}"></div>
          <div class="field"><label class="f" for="f-mrp">MRP (₹)</label><input class="in" id="f-mrp" inputmode="decimal" value="${esc(p.mrp || "")}"></div>
          <div class="field"><label class="f" for="f-buy">Buying price (₹)</label><input class="in" id="f-buy" inputmode="decimal" value="${esc(p.buyingPrice || "")}"></div>
          <div class="field"><label class="f" for="f-stock">Stock *</label><input class="in" id="f-stock" inputmode="numeric" value="${esc(hadVariants ? p.variants[0].stock : p.stock || 0)}"></div>
          <div class="field"><label class="f" for="f-order">Display order</label><input class="in" id="f-order" inputmode="numeric" value="${esc(p.displayOrder || 0)}"></div>
        </div>

        <div class="sec-h">Category</div>
        <div class="field"><label class="f" for="f-cat">Main category *</label>
          <select class="in" id="f-cat"><option value="">Select</option>${catOpts}</select></div>
        <div class="field"><label class="f">Also show in these categories</label><div class="catpick" id="extra-cats"></div></div>

        <div class="sec-h">More details</div>
        <div class="grid2">
          <div class="field"><label class="f" for="f-brand">Brand</label><input class="in" id="f-brand" value="${esc(p.brand)}"></div>
          <div class="field"><label class="f" for="f-sku">SKU</label><input class="in" id="f-sku" value="${esc(p.sku)}"></div>
          <div class="field"><label class="f" for="f-exp">Expiry date</label><input class="in" id="f-exp" type="date" value="${toDateInput(p.expiryDate)}"></div>
        </div>
        <div class="grid2">
          <div class="field"><label class="f" for="f-a1n">Attribute 1 name</label><input class="in" id="f-a1n" value="${esc(p.attribute1Name)}" placeholder="e.g. Type"></div>
          <div class="field"><label class="f" for="f-a1v">Attribute 1 value</label><input class="in" id="f-a1v" value="${esc(p.attribute1Value)}"></div>
          <div class="field"><label class="f" for="f-a2n">Attribute 2 name</label><input class="in" id="f-a2n" value="${esc(p.attribute2Name)}"></div>
          <div class="field"><label class="f" for="f-a2v">Attribute 2 value</label><input class="in" id="f-a2v" value="${esc(p.attribute2Value)}"></div>
        </div>
        <div style="display:flex;gap:22px;flex-wrap:wrap;margin-bottom:8px">
          <label class="chk"><input type="checkbox" id="f-best" ${p.bestSeller ? "checked" : ""}> Best seller</label>
          <label class="chk"><input type="checkbox" id="f-hot" ${p.hotDeal ? "checked" : ""}> Hot deal</label>
        </div>
        <div id="vis-card" style="display:flex;align-items:center;gap:12px;border:1px solid var(--border);border-radius:12px;padding:10px 12px;margin-bottom:12px">
          <div style="flex:1"><div style="font-weight:700;font-size:14px">Show to customers</div><div class="hint" id="vis-hint" style="margin:2px 0 0"></div></div>
          <label class="sw"><input type="checkbox" id="f-act" aria-label="Show to customers" ${p.active !== false ? "checked" : ""}><span></span></label>
        </div>

        <div class="sec-h">Sold by</div>
        <div class="chips" id="sold-chips" style="margin-bottom:10px">
          <button class="chip" type="button" data-sold="own">Own product</button>
          <button class="chip" type="button" data-sold="third">Third-party vendor</button></div>
        <div id="sold-box" style="display:none">
          <div class="grid2">
            <div class="field"><label class="f" for="f-vendor">Vendor *</label><select class="in" id="f-vendor"></select></div>
            <div class="field"><label class="f" for="f-vmodel">How you pay the vendor</label>
              <select class="in" id="f-vmodel"><option value="cost">Fixed cost price (main)</option><option value="pct">Commission % (optional)</option></select></div>
          </div>
          <div class="field" id="vc-box"><label class="f" for="f-vcost">Vendor cost per item (₹)</label><input class="in" id="f-vcost" inputmode="decimal" value="${esc(p.vendorCost || p.buyingPrice || "")}" style="max-width:160px">
            <div class="hint">For the size above. Other sizes get their own cost box below.</div></div>
          <div class="field" id="vp-box"><label class="f" for="f-vpct">Commission kept by the shop (%)</label><input class="in" id="f-vpct" inputmode="decimal" value="${esc(p.vendorPct || 20)}" style="max-width:160px"></div>
          <div class="hint" id="sold-calc"></div>
          <div class="hint">Applies from the next order. Customers never see that a product is third-party. Stock stays with the shop.</div>
        </div>

        <div class="sec-h">Heavy item</div>
        <div id="heavy-card" style="display:flex;align-items:center;gap:12px;border:1px solid var(--border);border-radius:12px;padding:10px 12px;margin-bottom:10px">
          <div style="flex:1"><div style="font-weight:700;font-size:14px">Charge extra for this product</div><div class="hint" style="margin:2px 0 0">For a product that is heavy to carry. The price stays the same; the charge is a separate line on the bill (not for pickup). Needs the master switch on the Fees page to be ON.</div></div>
          <label class="sw"><input type="checkbox" id="f-heavy" aria-label="Heavy item charge" ${p.heavyEnabled === true ? "checked" : ""}><span></span></label>
        </div>
        <div class="grid2" id="heavy-box" style="display:${p.heavyEnabled === true ? "grid" : "none"}">
          <div class="field"><label class="f" for="f-hcharge">Heavy item charge (₹) *</label><input class="in" id="f-hcharge" inputmode="decimal" value="${esc(p.heavyCharge || "")}"></div>
          <div class="field"><label class="f" for="f-hmode">How to charge</label><select class="in" id="f-hmode"><option value="item" ${p.heavyMode !== "order" ? "selected" : ""}>Per item (each quantity)</option><option value="order" ${p.heavyMode === "order" ? "selected" : ""}>Once per order</option></select></div>
        </div>

        <div class="sec-h">More sizes (variants)</div>
        <div class="hint" style="margin:0 0 8px">The unit, price and stock above are the first size. Add other sizes here.</div>
        <div id="vars"></div>
        <button class="btn ghost sm" type="button" id="addv"><i class="ti ti-plus"></i> Add size</button>
        <p class="err-line" id="ferr" role="alert"></p>
      </form>`;
    m.footer.innerHTML = `
      ${existing ? '<button class="btn ghost" type="button" id="del" style="color:var(--err);margin-right:auto"><i class="ti ti-trash"></i> Delete</button>' : ""}
      <button class="btn ghost" type="button" id="cancel">Close</button>
      <button class="btn" type="button" id="save">Save</button>`;

    const extraSet = new Set(p.extraCategoryIds || []);
    function drawExtraCats() {
      const main = $("#f-cat", m.body).value;
      $("#extra-cats", m.body).innerHTML = categories
        .filter((c) => c.id !== main)
        .map((c) => `<label class="chk"><input type="checkbox" value="${esc(c.id)}" ${extraSet.has(c.id) ? "checked" : ""}> ${esc(c.name)}</label>`)
        .join("") || '<span class="hint">No other categories.</span>';
    }
    drawExtraCats();
    // "Show to customers": the hint says what saving will do, and the card turns amber while it is off.
    const paintVis = () => {
      const on = $("#f-act", m.body).checked;
      $("#vis-hint", m.body).textContent = on
        ? existing
          ? "Customers can see this product and order it."
          : "The product is visible and can be ordered as soon as it is saved."
        : existing
          ? "Hidden from customers until you switch this on."
          : "Saved as disabled. Customers can't see it until you enable it.";
      const card = $("#vis-card", m.body);
      card.style.background = on ? "" : "var(--warn-bg)";
      card.style.borderColor = on ? "var(--border)" : "var(--warn)";
    };
    $("#f-act", m.body).onchange = paintVis;
    paintVis();
    $("#f-cat", m.body).onchange = drawExtraCats;
    $("#extra-cats", m.body).onchange = (e) => {
      if (e.target.checked) extraSet.add(e.target.value);
      else extraSet.delete(e.target.value);
    };

    function drawImgs() {
      $("#imgs", m.body).innerHTML = imgs
        .map(
          (im, i) => `<div class="im"><img src="${esc(im.url || im.preview)}" alt="">${i === 0 ? "<em>Main</em>" : ""}<button type="button" data-rm="${i}" aria-label="Remove">×</button></div>`
        )
        .join("");
    }
    drawImgs();
    $("#imgs", m.body).onclick = (e) => {
      const b = e.target.closest("[data-rm]");
      if (!b) return;
      const [gone] = imgs.splice(Number(b.dataset.rm), 1);
      if (gone.url) removed.push(gone.url);
      drawImgs();
    };
    $("#pick", m.body).onclick = () => $("#file", m.body).click();
    $("#file", m.body).onchange = (e) => {
      [...e.target.files].forEach((f) => {
        if (f.size > 8 * 1024 * 1024) return toast(`${f.name} is larger than 8 MB`, "err");
        imgs.push({ file: f, preview: URL.createObjectURL(f) });
      });
      e.target.value = "";
      drawImgs();
    };

    function drawVars() {
      $("#vars", m.body).innerHTML = extra
        .map(
          (v, i) => `<div class="vrow" data-i="${i}">
          <input class="in" data-k="label" placeholder="Size (e.g. 1 kg)" value="${esc(v.label)}" aria-label="Size">
          <input class="in" data-k="price" inputmode="decimal" placeholder="Price" value="${esc(v.price || "")}" aria-label="Price">
          <input class="in" data-k="mrp" inputmode="decimal" placeholder="MRP" value="${esc(v.mrp || "")}" aria-label="MRP">
          <input class="in" data-k="stock" inputmode="numeric" placeholder="Stock" value="${esc(v.stock ?? "")}" aria-label="Stock">
          <button class="icon-btn" type="button" data-rv="${i}" aria-label="Remove size"><i class="ti ti-trash"></i></button>
          <input class="in vc" data-k="vendorCost" inputmode="decimal" placeholder="Vendor cost" value="${esc(v.vendorCost || "")}" aria-label="Vendor cost" style="grid-column:1/-1;max-width:200px;display:${third && vmodel === "cost" ? "block" : "none"}"></div>`
        )
        .join("");
    }
    drawVars();
    $("#vars", m.body).oninput = (e) => {
      const row = e.target.closest(".vrow");
      if (row && e.target.dataset.k) extra[Number(row.dataset.i)][e.target.dataset.k] = e.target.value;
    };
    $("#vars", m.body).onclick = (e) => {
      const b = e.target.closest("[data-rv]");
      if (!b) return;
      extra.splice(Number(b.dataset.rv), 1);
      drawVars();
    };
    $("#addv", m.body).onclick = () => {
      extra.push({ id: uid(), label: "", price: "", mrp: "", stock: "" });
      drawVars();
    };

    $("#f-heavy", m.body).onchange = (e) => ($("#heavy-box", m.body).style.display = e.target.checked ? "grid" : "none");
    // "Sold by": Own / Third-party, vendor, how the vendor is paid. Variant rows show a vendor-cost box only for fixed cost.
    const paintSold = () => {
      $$("#sold-chips [data-sold]", m.body).forEach((c) => c.classList.toggle("on", (c.dataset.sold === "third") === third));
      $("#sold-box", m.body).style.display = third ? "" : "none";
      $("#vc-box", m.body).style.display = vmodel === "cost" ? "" : "none";
      $("#vp-box", m.body).style.display = vmodel === "pct" ? "" : "none";
      $$(".vc", m.body).forEach((x) => (x.style.display = third && vmodel === "cost" ? "block" : "none"));
      const price = num($("#f-price", m.body).value, 0);
      const pay = vmodel === "pct" ? r2((price * (100 - Math.min(100, Math.max(0, num($("#f-vpct", m.body).value, 0))))) / 100) : num($("#f-vcost", m.body).value, 0);
      $("#sold-calc", m.body).textContent = third && price > 0 ? `Per item: pay vendor ₹${r2(pay)}, shop keeps ₹${r2(price - pay)}` : "";
    };
    wireVendorSelect($("#f-vendor", m.body), p.vendorId || "");
    $("#f-vmodel", m.body).value = vmodel;
    $("#sold-chips", m.body).onclick = (e) => {
      const c = e.target.closest("[data-sold]");
      if (!c) return;
      third = c.dataset.sold === "third";
      paintSold();
    };
    $("#f-vmodel", m.body).onchange = (e) => {
      vmodel = e.target.value;
      paintSold();
    };
    ["#f-price", "#f-vcost", "#f-vpct"].forEach((q) => ($(q, m.body).oninput = paintSold));
    paintSold();

    $("#cancel", m.footer).onclick = m.close;

    const del = $("#del", m.footer);
    if (del)
      del.onclick = async () => {
        if (!(await confirmBox(`Delete "${p.name}" permanently?`, { okText: "Yes, delete", danger: true }))) return;
        try {
          await deleteDoc(doc(db, "products", p.id));
          [p.imageUrl, ...(p.imageUrls || [])].forEach(removeImage);
          toast("Product deleted");
          m.close();
        } catch (e) {
          toast(errMsg(e), "err");
        }
      };

    const save = $("#save", m.footer);
    save.onclick = () =>
      busy(save, async () => {
        const err = $("#ferr", m.body);
        const fail = (t) => {
          err.textContent = t;
        };
        fail("");
        const name = $("#f-name", m.body).value.trim();
        const unit = $("#f-unit", m.body).value.trim();
        const price = num($("#f-price", m.body).value, NaN);
        const stock = parseInt($("#f-stock", m.body).value || "0", 10);
        const categoryId = $("#f-cat", m.body).value;
        if (!name) return fail("Enter the product name.");
        if (!unit) return fail("Enter the unit (e.g. 500 g).");
        if (!(price > 0)) return fail("Enter a valid price.");
        if (!(stock >= 0)) return fail("Enter a valid stock quantity.");
        if (!categoryId) return fail("Select a category.");
        const mrp = num($("#f-mrp", m.body).value, price) || price;
        const vendor = third ? vendors.find((v) => v.id === $("#f-vendor", m.body).value) : null;
        const vcost = num($("#f-vcost", m.body).value, 0);
        const vpct = num($("#f-vpct", m.body).value, NaN);
        if (third) {
          if (!vendor) return fail("Choose the vendor, or pick Own product.");
          if (vmodel === "cost" && !(vcost > 0)) return fail("Enter the vendor cost per item.");
          if (vmodel === "pct" && !(vpct >= 0 && vpct <= 100)) return fail("Enter the commission between 0 and 100.");
        }

        const heavyOn = $("#f-heavy", m.body).checked;
        const hcharge = num($("#f-hcharge", m.body).value, NaN);
        if (heavyOn && !(hcharge > 0)) return fail("Enter the heavy item charge (more than 0), or switch Heavy item off.");

        const built = [];
        for (const [i, v] of extra.entries()) {
          const vp = num(v.price, NaN);
          const vs = parseInt(v.stock === "" || v.stock == null ? "0" : v.stock, 10);
          if (!String(v.label).trim()) return fail(`Enter a name for size ${i + 2}.`);
          if (!(vp > 0)) return fail(`Enter a valid price for '${v.label}'.`);
          if (!(vs >= 0)) return fail(`Enter a valid stock quantity for '${v.label}'.`);
          const row = { id: v.id || uid(), label: String(v.label).trim(), price: vp, mrp: num(v.mrp, vp) || vp, stock: vs };
          if (third && vmodel === "cost") {
            const vc = num(v.vendorCost, 0);
            if (!(vc > 0)) return fail(`Enter the vendor cost for '${v.label}'.`);
            row.vendorCost = r2(vc);
          }
          built.push(row);
        }
        const variants = built.length
          ? [{ id: (hadVariants && p.variants[0].id) || uid(), label: unit, price, mrp, stock, ...(third && vmodel === "cost" ? { vendorCost: r2(vcost) } : {}) }, ...built]
          : [];

        save.textContent = "Uploading photos…";
        const urls = [];
        try {
          for (const im of imgs) urls.push(im.url || (await uploadImage(im.file)));
        } catch (e) {
          return fail("Photo upload failed: " + errMsg(e));
        }

        const ref = existing ? doc(db, "products", p.id) : doc(collection(db, "products"));
        const data = {
          id: ref.id,
          name,
          description: $("#f-desc", m.body).value.trim(),
          unit,
          price,
          mrp,
          buyingPrice: num($("#f-buy", m.body).value, 0),
          brand: $("#f-brand", m.body).value.trim(),
          sku: $("#f-sku", m.body).value.trim(),
          expiryDate: fromDateInput($("#f-exp", m.body).value),
          attribute1Name: $("#f-a1n", m.body).value.trim(),
          attribute1Value: $("#f-a1v", m.body).value.trim(),
          attribute2Name: $("#f-a2n", m.body).value.trim(),
          attribute2Value: $("#f-a2v", m.body).value.trim(),
          categoryId,
          extraCategoryIds: [...extraSet].filter((id) => id !== categoryId),
          stock,
          displayOrder: parseInt($("#f-order", m.body).value || "0", 10) || 0,
          imageUrl: urls[0] || "",
          imageUrls: urls,
          active: $("#f-act", m.body).checked,
          bestSeller: $("#f-best", m.body).checked,
          hotDeal: $("#f-hot", m.body).checked,
          vendorId: third ? vendor.id : "",
          vendorName: third ? vendor.name : "",
          vendorModel: third ? vmodel : "",
          vendorCost: third && vmodel === "cost" ? r2(vcost) : 0,
          vendorPct: third && vmodel === "pct" ? vpct : 0,
          heavyEnabled: heavyOn,
          heavyCharge: hcharge > 0 ? hcharge : Number(p.heavyCharge) || 0,
          heavyMode: $("#f-hmode", m.body).value === "order" ? "order" : "item",
          variants
        };
        if (!existing) data.createdAt = Date.now();
        try {
          await setDoc(ref, data, { merge: true });
          removed.forEach(removeImage);
          toast(existing ? "Product updated" : "Product added");
          m.close();
        } catch (e) {
          fail(errMsg(e));
        }
      });
  }

  view.addEventListener("click", (e) => {
    // The out-of-stock switch: it only asks (the sheet decides), so the checkbox never flips by itself.
    const oos = e.target.closest("[data-oos]");
    if (oos) {
      e.preventDefault();
      e.stopPropagation();
      const p = products.find((x) => x.id === oos.dataset.oos);
      if (p) (totalStock(p) > 0 ? openMarkOut(p) : openBackInStock(p));
      return;
    }
    if (e.target.closest("#add")) return openForm(null);
    const row = e.target.closest(".row-card[data-id]");
    if (!row) return;
    if (selecting) {
      // Select mode: a tap ticks / unticks the product instead of opening it.
      const id = row.dataset.id;
      if (!e.target.closest("[data-pick]")) {
        if (picked.has(id)) picked.delete(id);
        else picked.add(id);
      } else if (e.target.closest("[data-pick]").checked) picked.add(id);
      else picked.delete(id);
      const cb = $("[data-pick]", row);
      if (cb) cb.checked = picked.has(id);
      paintSelBar();
      return;
    }
    openForm(products.find((p) => p.id === row.dataset.id));
  });
  view.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    const row = e.target.closest(".row-card[data-id]");
    if (row && !selecting) openForm(products.find((p) => p.id === row.dataset.id));
  });
  $("#q", view).oninput = (e) => {
    search = e.target.value;
    drawList();
  };
  // Picking a filter empties the search box first, otherwise the old text plus the new filter shows a blank list.
  const clearSearch = () => {
    search = "";
    $("#q", view).value = "";
  };
  $("#cf", view).onchange = (e) => {
    clearSearch();
    catFilter = e.target.value;
    drawList();
  };
  $("#sf", view).onchange = (e) => {
    clearSearch();
    stockFilter = e.target.value;
    drawList();
  };
  $("#vf", view).onchange = (e) => {
    clearSearch();
    ownerFilter = e.target.value;
    drawList();
  };
  $("#selbtn", view).onclick = () => {
    selecting = !selecting;
    if (!selecting) picked.clear();
    drawList();
  };
  $("#selall", view).onclick = () => {
    shown.forEach((id) => picked.add(id));
    drawList();
  };
  $("#setv", view).onclick = () => openBulk([...picked]);
  $("#mkown", view).onclick = () => makeOwn([...picked]);
  $("#seth", view).onclick = () => openHeavy([...picked]);
  $("#so", view).onchange = (e) => {
    clearSearch();
    sortBy = e.target.value;
    drawList();
  };

  const unsubC = onSnapshot(collection(db, "categories"), (s) => {
    categories = s.docs.map((d) => ({ ...d.data(), id: d.id })).sort((a, b) => (a.order || 0) - (b.order || 0));
    drawCatFilter();
    drawList();
  });
  const unsubV = onSnapshot(collection(db, "vendors"), (s) => {
    vendors = s.docs.map((d) => ({ ...d.data(), id: d.id })).sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")));
  });
  const unsubP = onSnapshot(
    collection(db, "products"),
    (s) => {
      products = s.docs.map((d) => ({ ...d.data(), id: d.id }));
      drawList();
    },
    (err) => {
      $("#list", view).innerHTML = `<div class="empty"><i class="ti ti-alert-triangle"></i>${esc(errMsg(err))}</div>`;
    }
  );
  return () => {
    unsubC();
    unsubV();
    unsubP();
    $$(".md-ov").forEach((o) => o.remove());
    document.body.classList.remove("noscroll");
  };
}
