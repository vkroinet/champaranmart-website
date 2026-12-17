import { db, collection, query, orderBy, limit, onSnapshot, doc, updateDoc } from "../fb.js";
import { $, $$, esc, money, fmtDate, modal, toast, errMsg, waLink } from "../ui.js";

// Customer feedback about delivered orders (Firestore: feedback/{id}), the same data the Android app's Feedback page shows.
// A customer sends it from the app after a delivery: 1-5 stars, tick-box points and an optional message. Customers can
// only create it; an admin reads it, opens it (which marks it read) and can call / WhatsApp the customer.
// Everything below comes from customers' phones, so it only ever goes into the page through esc() or as a plain number.

// The "something went wrong" points of the form (the rest are positive). Must match feedback_points_bad in the app's strings.xml.
const PROBLEMS = [
  "Delivery was late",
  "An item was missing",
  "Items were not fresh",
  "Wrong item received",
  "Packaging was damaged or unclean",
  "Delivery partner was unprofessional",
  "Bill or price mismatch"
];
const LABELS = ["", "Very poor", "Poor", "Average", "Good", "Excellent"];
const FILTERS = [
  ["all", "All"],
  ["unread", "Unread"],
  ["low", "Low (1-2 stars)"],
  ["positive", "Positive (4-5 stars)"]
];

const ratingOf = (f) => {
  const n = Math.trunc(Number(f.rating));
  return Number.isFinite(n) ? Math.max(0, Math.min(5, n)) : 0;
};
const stars = (n) => "★".repeat(n) + "☆".repeat(5 - n);
const pointsOf = (f) => (Array.isArray(f.points) ? f.points.map(String) : []);
const orderCodeOf = (f) => String(f.orderCode || "").trim();
const isRead = (f) => f.adminRead === true;

export function render(view) {
  let items = [];
  let filter = "all";
  let detail = null;

  view.innerHTML = `
    <div class="ph"><h1>Feedback</h1></div>
    <p class="hint" style="margin:-8px 0 16px;max-width:640px">What customers said about their delivered orders. Open one to read it in full; it is then marked as read. You can call or WhatsApp the customer from there.</p>
    <div id="summary"></div>
    <div class="toolbar"><div class="chips" id="chips"></div></div>
    <div class="list" id="list"><div class="loading">Loading feedback…</div></div>`;

  function summary() {
    const box = $("#summary", view);
    if (!items.length) {
      box.innerHTML = "";
      return;
    }
    const avg = items.reduce((a, f) => a + ratingOf(f), 0) / items.length;
    const unread = items.filter((f) => !isRead(f)).length;
    box.innerHTML = `<div class="card" style="max-width:640px;margin-bottom:14px;display:flex;gap:18px;align-items:center;flex-wrap:wrap">
      <div style="font-size:34px;font-weight:800">${esc(avg.toFixed(1))}</div>
      <div><div style="color:#F5A623;font-size:18px">${esc(stars(Math.round(avg)))}</div><div class="hint" style="margin:0">Average rating</div></div>
      <div style="margin-left:auto;text-align:right"><b>${items.length} feedback</b>${unread ? `<div style="color:var(--brand);font-weight:700">${unread} unread</div>` : ""}</div>
    </div>`;
  }

  function visible() {
    if (filter === "unread") return items.filter((f) => !isRead(f));
    if (filter === "low") return items.filter((f) => ratingOf(f) >= 1 && ratingOf(f) <= 2);
    if (filter === "positive") return items.filter((f) => ratingOf(f) >= 4);
    return items;
  }

  function drawChips() {
    $("#chips", view).innerHTML = FILTERS.map(
      ([k, l]) => `<button type="button" class="chip ${filter === k ? "on" : ""}" data-f="${k}">${esc(l)}</button>`
    ).join("");
  }

  function drawList() {
    const list = visible();
    const box = $("#list", view);
    if (!list.length) {
      box.innerHTML = `<div class="empty"><i class="ti ti-star"></i>${
        items.length ? "No feedback matches this filter." : "No feedback yet. It will appear here after customers rate their delivered orders."
      }</div>`;
      return;
    }
    box.innerHTML = list
      .map((f) => {
        const r = ratingOf(f);
        const snippet = String(f.message || "").trim() || pointsOf(f).join(". ");
        const pts = pointsOf(f).length;
        return `<div class="row-card" data-id="${esc(f.id)}" tabindex="0" style="${isRead(f) ? "" : "border-color:var(--brand);background:var(--surface)"}">
          <div style="width:10px">${isRead(f) ? "" : '<span style="display:block;width:9px;height:9px;border-radius:50%;background:var(--brand)"></span>'}</div>
          <div style="min-width:0">
            <div class="t" style="${isRead(f) ? "font-weight:600" : ""}">${esc(f.customerName || "Customer")} <span style="color:#F5A623">${esc(stars(r))}</span></div>
            <div class="s">${orderCodeOf(f) ? `Order #${esc(orderCodeOf(f))} · ` : ""}${money(f.orderTotal)} · ${esc(fmtDate(f.createdAt))}</div>
            ${snippet ? `<div class="s" style="color:var(--text,inherit);margin-top:4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(snippet)}</div>` : ""}
          </div>
          <div class="r">${f.source === "web" ? '<span class="badge" style="color:#1D4ED8;background:#E3EEFF">WEB</span> ' : ""}${pts ? `<span class="badge b-muted">${pts} selected</span>` : ""}</div>
        </div>`;
      })
      .join("");
  }

  async function markRead(f) {
    if (isRead(f)) return;
    try {
      await updateDoc(doc(db, "feedback", f.id), { adminRead: true, readAt: Date.now() });
    } catch (err) {
      toast(errMsg(err), "err");
    }
  }

  function openDetail(id) {
    const f = items.find((x) => x.id === id);
    if (!f) return;
    const r = ratingOf(f);
    const pts = pointsOf(f);
    const msg = String(f.message || "").trim();
    const code = orderCodeOf(f);
    const wa = waLink(
      f.customerPhone,
      `Hello ${String(f.customerName || "").trim() || "there"}, this is Champaran Mart. Thank you for your feedback${code ? ` on order #${code}` : ""}. `
    );
    detail = modal({ title: "Feedback", wide: true, onClose: () => (detail = null) });
    detail.body.innerHTML = `
      <div style="display:flex;justify-content:space-between;gap:10px;align-items:center;flex-wrap:wrap">
        <b style="font-size:17px">${esc(f.customerName || "Customer")}</b>
        <span style="color:#F5A623;font-size:18px">${esc(stars(r))}</span>
      </div>
      <div style="font-weight:700;margin:2px 0 6px;color:${r <= 2 ? "var(--err)" : r === 3 ? "var(--muted)" : "var(--ok)"}">${esc(LABELS[r] || "")}</div>
      <div class="hint" style="margin:0">${code ? `Order #${esc(code)} · ` : ""}${money(f.orderTotal)} · ${esc(fmtDate(f.createdAt))}</div>
      ${f.agentName ? `<div class="hint" style="margin:2px 0 0">Delivery partner: ${esc(f.agentName)}</div>` : ""}
      <div class="field" style="margin-top:16px"><label class="f">Selected by the customer</label>
        ${
          pts.length
            ? pts.map((p) => `<div style="padding:3px 0;color:${PROBLEMS.includes(p) ? "var(--err)" : "var(--ok)"}">${PROBLEMS.includes(p) ? "✗" : "✓"}&nbsp; ${esc(p)}</div>`).join("")
            : '<div class="hint">No points were selected.</div>'
        }</div>
      <div class="field"><label class="f">Customer message</label>
        <div style="white-space:pre-wrap;background:var(--surface);border-radius:10px;padding:10px 12px;${msg ? "" : "color:var(--muted)"}">${msg ? esc(msg) : "No message was written."}</div></div>`;
    detail.footer.innerHTML = `
      ${f.customerPhone ? `<a class="btn ghost" href="tel:${esc(f.customerPhone)}"><i class="ti ti-phone"></i> Call</a>` : ""}
      ${wa ? `<a class="btn ghost" href="${esc(wa)}" target="_blank" rel="noopener" style="color:#1F7A3D"><i class="ti ti-brand-whatsapp"></i> WhatsApp</a>` : ""}
      ${f.orderId ? `<a class="btn ghost" href="#/orders/${encodeURIComponent(f.orderId)}" data-order><i class="ti ti-receipt-2"></i> Open order</a>` : ""}
      <button class="btn" type="button" data-close>Close</button>`;
    $("[data-close]", detail.footer).onclick = () => detail && detail.close();
    const ob = $("[data-order]", detail.footer);
    if (ob) ob.addEventListener("click", () => detail && detail.close());
    markRead(f);
  }

  view.addEventListener("click", (e) => {
    const chip = e.target.closest("[data-f]");
    if (chip) {
      filter = chip.dataset.f;
      drawChips();
      drawList();
      return;
    }
    const row = e.target.closest(".row-card[data-id]");
    if (row) openDetail(row.dataset.id);
  });
  view.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    const row = e.target.closest(".row-card[data-id]");
    if (row) openDetail(row.dataset.id);
  });

  drawChips();
  const unsub = onSnapshot(
    query(collection(db, "feedback"), orderBy("createdAt", "desc"), limit(300)),
    (snap) => {
      items = snap.docs.map((d) => ({ ...d.data(), id: d.id }));
      summary();
      drawList();
    },
    (err) => {
      $("#list", view).innerHTML = `<div class="empty"><i class="ti ti-alert-triangle"></i>${esc(errMsg(err))}</div>`;
    }
  );

  return () => {
    unsub();
    if (detail) detail.close();
  };
}
