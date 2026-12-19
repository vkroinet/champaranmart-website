import { db, collection, onSnapshot, doc, setDoc, deleteDoc, query, where } from "../fb.js";
import { $, $$, esc, money, modal, confirmBox, toast, errMsg, busy, num, fromDateInput, fmtDay } from "../ui.js";
import { r2 } from "../vendor.js";

// Third-party vendors: the vendor list, the money owed to each vendor, payments made to them, and the sales report.
// Only DELIVERED orders count. Each order line of a third-party product carries vendorId / vendorName / vendorPay (what the
// vendor gets per item) stamped when the order was placed, so changing a product later never changes old reports.
// Items an admin removed from an order ("Item nahi hai") are not in order.items, so they are never counted.

const DAY = 86400000;
const sod = (ms) => {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};
const eod = (ms) => sod(ms) + DAY - 1;
const ymd = (ms) => new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, 10);
const csvCell = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : "p" + Date.now() + Math.random().toString(16).slice(2));

const PERIODS = [
  ["today", "Today"],
  ["7d", "7 days"],
  ["month", "This month"],
  ["lastmonth", "Last month"],
  ["all", "All time"],
  ["custom", "Custom"]
];

function rangeOf(period, from, to) {
  const now = Date.now();
  const d = new Date(now);
  switch (period) {
    case "today": return [sod(now), eod(now)];
    case "7d": return [sod(now - 6 * DAY), eod(now)];
    case "lastmonth": return [new Date(d.getFullYear(), d.getMonth() - 1, 1).getTime(), new Date(d.getFullYear(), d.getMonth(), 1).getTime() - 1];
    case "all": return [0, eod(now)];
    case "custom": return [sod(from), eod(to)];
    default: return [new Date(d.getFullYear(), d.getMonth(), 1).getTime(), eod(now)];
  }
}

function download(name, rows) {
  const csv = "﻿" + rows.map((r) => r.map(csvCell).join(",")).join("\r\n");
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 2000);
}

/** Add or edit a vendor. [onSaved] gets the saved vendor ({id, name, ...}). */
export function openVendorForm(existing, onSaved, onDeleted) {
  const v = existing || { active: true };
  const m = modal({ title: existing ? "Edit vendor" : "New vendor" });
  m.body.innerHTML = `
    <div class="field"><label class="f" for="v-name">Vendor name *</label><input class="in" id="v-name" value="${esc(v.name)}" maxlength="80"></div>
    <div class="field"><label class="f" for="v-phone">Phone</label><input class="in" id="v-phone" inputmode="tel" value="${esc(v.phone)}" maxlength="15"></div>
    <div class="field"><label class="f" for="v-note">Note (address, what they supply)</label><textarea class="in" id="v-note" maxlength="300">${esc(v.note)}</textarea></div>
    <label class="chk" style="margin-bottom:8px"><input type="checkbox" id="v-act" ${v.active !== false ? "checked" : ""}> Active (can be chosen for products)</label>
    <p class="err-line" id="v-err" role="alert"></p>`;
  m.footer.innerHTML = `${existing && onDeleted ? '<button class="btn ghost" type="button" id="v-del" style="color:var(--err);margin-right:auto"><i class="ti ti-trash"></i> Delete</button>' : ""}
    <button class="btn ghost" type="button" id="v-cancel">Cancel</button><button class="btn" type="button" id="v-save">Save</button>`;
  $("#v-cancel", m.footer).onclick = m.close;
  const del = $("#v-del", m.footer);
  if (del) del.onclick = () => onDeleted(existing, m);
  const save = $("#v-save", m.footer);
  save.onclick = () =>
    busy(save, async () => {
      const err = $("#v-err", m.body);
      const name = $("#v-name", m.body).value.trim();
      if (!name) return (err.textContent = "Enter the vendor name.");
      const ref = existing ? doc(db, "vendors", existing.id) : doc(collection(db, "vendors"));
      const data = {
        id: ref.id,
        name,
        phone: $("#v-phone", m.body).value.trim(),
        note: $("#v-note", m.body).value.trim(),
        active: $("#v-act", m.body).checked
      };
      if (!existing) data.createdAt = Date.now();
      try {
        await setDoc(ref, data, { merge: true });
        toast(existing ? "Vendor updated" : "Vendor added");
        m.close();
        if (onSaved) onSaved({ ...(existing || {}), ...data });
      } catch (e) {
        err.textContent = errMsg(e);
      }
    });
}

/** Record a payment made to a vendor. */
export function openPayForm(vendors, vendorId, due, onSaved) {
  const m = modal({ title: "Record payment to vendor" });
  m.body.innerHTML = `
    <div class="field"><label class="f" for="p-vendor">Vendor *</label><select class="in" id="p-vendor"><option value="">Select vendor</option>${vendors
      .map((v) => `<option value="${esc(v.id)}" ${v.id === vendorId ? "selected" : ""}>${esc(v.name)}</option>`)
      .join("")}</select></div>
    <div class="grid2">
      <div class="field"><label class="f" for="p-amt">Amount paid (₹) *</label><input class="in" id="p-amt" inputmode="decimal" value="${due > 0 ? esc(r2(due)) : ""}"></div>
      <div class="field"><label class="f" for="p-date">Date</label><input class="in" id="p-date" type="date" value="${ymd(Date.now())}"></div>
    </div>
    <div class="field"><label class="f" for="p-note">Note (cash, UPI, reference)</label><input class="in" id="p-note" maxlength="120"></div>
    <p class="err-line" id="p-err" role="alert"></p>`;
  m.footer.innerHTML = '<button class="btn ghost" type="button" id="p-cancel">Cancel</button><button class="btn" type="button" id="p-save">Save payment</button>';
  $("#p-cancel", m.footer).onclick = m.close;
  const save = $("#p-save", m.footer);
  save.onclick = () =>
    busy(save, async () => {
      const err = $("#p-err", m.body);
      const vendor = vendors.find((v) => v.id === $("#p-vendor", m.body).value);
      const amount = num($("#p-amt", m.body).value, NaN);
      const date = fromDateInput($("#p-date", m.body).value) || Date.now();
      if (!vendor) return (err.textContent = "Choose the vendor.");
      if (!(amount > 0)) return (err.textContent = "Enter the amount paid.");
      const id = uid();
      try {
        await setDoc(doc(db, "vendorPayments", id), { id, vendorId: vendor.id, vendorName: vendor.name, amount: r2(amount), date, note: $("#p-note", m.body).value.trim(), createdAt: Date.now() });
        toast(`Payment of ${money(amount)} saved for ${vendor.name}`);
        m.close();
        if (onSaved) onSaved();
      } catch (e) {
        err.textContent = errMsg(e);
      }
    });
}

export function render(view) {
  let vendors = [];
  let products = [];
  let payments = [];
  let items = []; // every delivered third-party line: { vendorId, vendorName, product, productName, unit, qty, sales, pay, at, orderId }
  let period = "month";
  let from = Date.now();
  let to = Date.now();
  let gotV = false, gotP = false, gotO = false, gotPay = false;

  view.innerHTML = `
    <div class="ph"><h1>Vendors</h1><div class="sp"></div>
      <button class="btn ghost" id="csv" type="button"><i class="ti ti-download"></i> Download CSV</button>
      <button class="btn ghost" id="pay" type="button"><i class="ti ti-cash"></i> Record payment</button>
      <button class="btn" id="add" type="button"><i class="ti ti-plus"></i> New vendor</button></div>
    <div class="chips" id="periods" style="margin-bottom:10px">${PERIODS.map(([k, t]) => `<button class="chip ${k === period ? "on" : ""}" type="button" data-p="${k}">${t}</button>`).join("")}</div>
    <div id="custom" style="display:none;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px">
      <input class="in" type="date" id="d-from" style="max-width:170px" aria-label="From date"> <span class="hint" style="margin:0">to</span>
      <input class="in" type="date" id="d-to" style="max-width:170px" aria-label="To date"></div>
    <div id="body"><div class="loading">Loading vendors…</div></div>`;

  // ---- numbers -------------------------------------------------------------------------------------------------------
  function stats() {
    const [a, b] = rangeOf(period, from, to);
    const by = new Map(); // vendorId -> row
    const row = (id, name) => {
      if (!by.has(id)) by.set(id, { id, name, units: 0, sales: 0, pay: 0, paidRange: 0, payable: 0, paidAll: 0, products: new Map(), payments: [] });
      return by.get(id);
    };
    vendors.forEach((v) => row(v.id, v.name));
    for (const it of items) {
      const r = row(it.vendorId, it.vendorName);
      r.payable += it.pay;
      if (it.at >= a && it.at <= b) {
        r.units += it.qty;
        r.sales += it.sales;
        r.pay += it.pay;
        const k = it.product || it.productName;
        const pr = r.products.get(k) || { name: it.productName, unit: it.unit, units: 0, sales: 0, pay: 0 };
        pr.units += it.qty;
        pr.sales += it.sales;
        pr.pay += it.pay;
        r.products.set(k, pr);
      }
    }
    for (const p of payments) {
      const r = row(p.vendorId, p.vendorName);
      r.paidAll += Number(p.amount) || 0;
      r.payments.push(p);
      if ((p.date || 0) >= a && (p.date || 0) <= b) r.paidRange += Number(p.amount) || 0;
    }
    const rows = [...by.values()].map((r) => ({ ...r, keep: r.sales - r.pay, due: r.payable - r.paidAll }));
    rows.sort((x, y) => y.sales - x.sales || String(x.name).localeCompare(String(y.name)));
    return { rows, a, b };
  }

  const dueCell = (d) => `<td style="text-align:right;padding-right:8px;font-weight:800;color:${d > 0.005 ? "var(--err)" : "var(--ok)"}">${money(Math.max(0, d))}${d < -0.005 ? `<div class="hint" style="margin:0;font-weight:400">advance ${money(-d)}</div>` : ""}</td>`;

  function draw() {
    if (!(gotV && gotP && gotO && gotPay)) return;
    const body = $("#body", view);
    const { rows } = stats();
    const productCount = (id) => products.filter((p) => p.vendorId === id).length;
    if (!rows.length) {
      body.innerHTML = `<div class="empty"><i class="ti ti-building-store"></i>No vendors yet. Add a vendor, then mark products as third-party on the Products page (Select, then Set vendor).</div>`;
      return;
    }
    const tot = rows.reduce((t, r) => ({ units: t.units + r.units, sales: t.sales + r.sales, pay: t.pay + r.pay, keep: t.keep + r.keep, paid: t.paid + r.paidRange, due: t.due + Math.max(0, r.due) }), { units: 0, sales: 0, pay: 0, keep: 0, paid: 0, due: 0 });
    body.innerHTML = `
      <div class="metrics" style="margin-bottom:6px">
        <div class="metric"><small>Third-party sales</small><b>${money(tot.sales)}</b><span class="hint" style="margin:0">${tot.units} items</span></div>
        <div class="metric"><small>To pay vendors</small><b>${money(tot.pay)}</b></div>
        <div class="metric"><small>Shop keeps</small><b>${money(tot.keep)}</b></div>
        <div class="metric"><small>Total due (all time)</small><b style="color:${tot.due > 0 ? "var(--err)" : "var(--ok)"}">${money(tot.due)}</b></div>
      </div>
      <p class="hint" style="margin:0 0 14px;max-width:680px">Only delivered orders count. Items taken out of an order ("Item nahi hai") and cancelled orders are left out. Sales, pay and keep are for the period chosen above; Paid is the payments dated in that period; Due is everything owed to the vendor so far, minus everything paid.</p>
      <div class="card" style="padding:6px 8px;overflow-x:auto">
        <table style="width:100%;border-collapse:collapse;font-size:14px;min-width:640px">
          <thead><tr style="text-align:right;color:var(--muted);font-size:12px">
            <th style="text-align:left;padding:8px">Vendor</th><th>Items</th><th>Sales</th><th>Pay vendor</th><th>Shop keeps</th><th>Paid</th><th style="padding-right:8px">Due</th></tr></thead>
          <tbody>${rows
            .map(
              (r) => `<tr data-vid="${esc(r.id)}" style="border-top:1px solid var(--border);cursor:pointer">
            <td style="padding:10px 8px"><b>${esc(r.name)}</b>${(vendors.find((v) => v.id === r.id) || {}).active === false ? ' <span class="badge b-muted">Off</span>' : ""}<div class="hint" style="margin:0">${productCount(r.id)} product${productCount(r.id) === 1 ? "" : "s"}</div></td>
            <td style="text-align:right">${r.units}</td><td style="text-align:right">${money(r.sales)}</td><td style="text-align:right">${money(r.pay)}</td><td style="text-align:right">${money(r.keep)}</td><td style="text-align:right">${money(r.paidRange)}</td>${dueCell(r.due)}</tr>`
            )
            .join("")}
          <tr style="border-top:2px solid var(--border);font-weight:800"><td style="padding:10px 8px">Total</td><td style="text-align:right">${tot.units}</td><td style="text-align:right">${money(tot.sales)}</td><td style="text-align:right">${money(tot.pay)}</td><td style="text-align:right">${money(tot.keep)}</td><td style="text-align:right">${money(tot.paid)}</td><td style="text-align:right;padding-right:8px">${money(tot.due)}</td></tr></tbody>
        </table></div>
      <p class="hint" style="margin-top:8px">Tap a vendor to see its products, payments and to edit it.</p>`;
  }

  // ---- vendor detail ------------------------------------------------------------------------------------------------
  function openDetail(id) {
    const { rows, a, b } = stats();
    const r = rows.find((x) => x.id === id);
    const v = vendors.find((x) => x.id === id);
    if (!r) return;
    const m = modal({ title: r.name, wide: true });
    const paid = [...r.payments].sort((x, y) => (y.date || 0) - (x.date || 0));
    m.body.innerHTML = `
      ${v && (v.phone || v.note) ? `<p style="margin:0 0 12px">${v.phone ? `<a href="tel:${esc(v.phone)}">${esc(v.phone)}</a>` : ""}${v.phone && v.note ? " · " : ""}<span class="muted">${esc(v.note || "")}</span></p>` : ""}
      <div class="metrics" style="margin-bottom:10px">
        <div class="metric"><small>Owed (all time)</small><b>${money(r.payable)}</b></div>
        <div class="metric"><small>Paid (all time)</small><b>${money(r.paidAll)}</b></div>
        <div class="metric"><small>Due now</small><b style="color:${r.due > 0.005 ? "var(--err)" : "var(--ok)"}">${money(Math.max(0, r.due))}</b></div></div>
      <h3 style="margin:14px 0 6px;font-size:15px">Products sold ${a ? `(${esc(fmtDay(a))} to ${esc(fmtDay(b))})` : "(all time)"}</h3>
      ${
        r.products.size
          ? `<div class="items">${[...r.products.values()]
              .sort((x, y) => y.sales - x.sales)
              .map((p) => `<div class="it"><div class="nm"><b>${esc(p.name)}</b><div class="s muted">${esc(p.unit)} · ${p.units} sold · pay vendor ${money(p.pay)}</div></div><b>${money(p.sales)}</b></div>`)
              .join("")}</div>`
          : '<div class="hint">No delivered sales in this period.</div>'
      }
      <h3 style="margin:14px 0 6px;font-size:15px">Payments made</h3>
      ${
        paid.length
          ? `<div class="items">${paid
              .map((p) => `<div class="it"><div class="nm"><b>${money(p.amount)}</b><div class="s muted">${esc(fmtDay(p.date))}${p.note ? " · " + esc(p.note) : ""}</div></div><button class="icon-btn" type="button" data-delpay="${esc(p.id)}" aria-label="Delete payment"><i class="ti ti-trash"></i></button></div>`)
              .join("")}</div>`
          : '<div class="hint">No payments recorded yet.</div>'
      }`;
    m.footer.innerHTML = `<button class="btn ghost" type="button" id="d-edit"><i class="ti ti-edit"></i> Edit vendor</button><button class="btn" type="button" id="d-pay"><i class="ti ti-cash"></i> Record payment</button>`;
    $("#d-edit", m.footer).onclick = () => {
      if (!v) return toast("This vendor was deleted. Its old sales stay in reports.", "err");
      m.close();
      openVendorForm(v, null, deleteVendor);
    };
    $("#d-pay", m.footer).onclick = () => {
      if (!v) return toast("Add the vendor again to record a payment.", "err");
      m.close();
      openPayForm(vendors, id, r.due);
    };
    m.body.onclick = async (e) => {
      const d = e.target.closest("[data-delpay]");
      if (!d) return;
      if (!(await confirmBox("Delete this payment record? The due amount goes back up.", { okText: "Yes, delete", danger: true }))) return;
      try {
        await deleteDoc(doc(db, "vendorPayments", d.dataset.delpay));
        toast("Payment deleted");
        m.close();
      } catch (er) {
        toast(errMsg(er), "err");
      }
    };
  }

  async function deleteVendor(v, formModal) {
    const used = products.filter((p) => p.vendorId === v.id).length;
    if (used) return toast(`${used} product${used === 1 ? " uses" : "s use"} this vendor. Make them own again first, or switch the vendor off instead.`, "err");
    if (!(await confirmBox(`Delete vendor "${v.name}"? Old sales and payments stay in the reports.`, { okText: "Yes, delete", danger: true }))) return;
    try {
      await deleteDoc(doc(db, "vendors", v.id));
      toast("Vendor deleted");
      formModal.close();
    } catch (e) {
      toast(errMsg(e), "err");
    }
  }

  function downloadCsv() {
    const { rows, a, b } = stats();
    if (!rows.some((r) => r.units || r.paidRange || r.due)) return toast("Nothing to download for this period", "err");
    const out = [["Vendor", "Product", "Size", "Units sold", "Sales", "Pay vendor", "Shop keeps"]];
    rows.forEach((r) => r.products.forEach((p) => out.push([r.name, p.name, p.unit, p.units, r2(p.sales), r2(p.pay), r2(p.sales - p.pay)])));
    out.push([], ["Vendor", "Items", "Sales", "Pay vendor", "Shop keeps", "Paid in period", "Due (all time)"]);
    rows.forEach((r) => out.push([r.name, r.units, r2(r.sales), r2(r.pay), r2(r.keep), r2(r.paidRange), r2(Math.max(0, r.due))]));
    download(`vendor-report-${a ? ymd(a) : "all"}-to-${ymd(Math.min(b, Date.now()))}.csv`, out);
  }

  // ---- events --------------------------------------------------------------------------------------------------------
  view.addEventListener("click", (e) => {
    const p = e.target.closest("[data-p]");
    if (p) {
      period = p.dataset.p;
      $$("#periods .chip", view).forEach((c) => c.classList.toggle("on", c === p));
      $("#custom", view).style.display = period === "custom" ? "flex" : "none";
      if (period === "custom") {
        $("#d-from", view).value = ymd(from);
        $("#d-to", view).value = ymd(to);
      }
      return draw();
    }
    if (e.target.closest("#add")) return openVendorForm(null);
    if (e.target.closest("#pay")) return vendors.length ? openPayForm(vendors, "", 0) : toast("Add a vendor first", "err");
    if (e.target.closest("#csv")) return downloadCsv();
    const r = e.target.closest("tr[data-vid]");
    if (r) openDetail(r.dataset.vid);
  });
  view.addEventListener("change", (e) => {
    if (e.target.id !== "d-from" && e.target.id !== "d-to") return;
    const f = fromDateInput($("#d-from", view).value);
    const g = fromDateInput($("#d-to", view).value);
    if (f) from = f;
    if (g) to = g;
    if (from > to) [from, to] = [to, from];
    draw();
  });

  const fail = (err) => {
    $("#body", view).innerHTML = `<div class="empty"><i class="ti ti-alert-triangle"></i>${esc(errMsg(err))}</div>`;
  };
  const unsubs = [
    onSnapshot(collection(db, "vendors"), (s) => {
      vendors = s.docs.map((d) => ({ ...d.data(), id: d.id }));
      gotV = true;
      draw();
    }, fail),
    onSnapshot(collection(db, "products"), (s) => {
      products = s.docs.map((d) => ({ ...d.data(), id: d.id }));
      gotP = true;
      draw();
    }, fail),
    onSnapshot(collection(db, "vendorPayments"), (s) => {
      payments = s.docs.map((d) => ({ ...d.data(), id: d.id }));
      gotPay = true;
      draw();
    }, fail),
    onSnapshot(query(collection(db, "orders"), where("status", "==", "delivered")), (s) => {
      const list = [];
      s.docs.forEach((d) => {
        const o = d.data();
        const at = Number(o.deliveredAt) || Number(o.createdAt) || 0;
        (o.items || []).forEach((it) => {
          if (!it.vendorId) return;
          const qty = Number(it.qty) || 0;
          list.push({ vendorId: it.vendorId, vendorName: it.vendorName || "Vendor", product: it.productId || "", productName: it.name || "", unit: it.unit || "", qty, sales: (Number(it.price) || 0) * qty, pay: (Number(it.vendorPay) || 0) * qty, at, orderId: d.id });
        });
      });
      items = list;
      gotO = true;
      draw();
    }, fail)
  ];
  return () => {
    unsubs.forEach((u) => u());
    $$(".md-ov").forEach((o) => o.remove());
    document.body.classList.remove("noscroll");
  };
}
