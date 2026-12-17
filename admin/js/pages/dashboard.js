import { db, collection, query, orderBy, limit, onSnapshot, where, doc, Timestamp } from "../fb.js";
import { $, esc, money, startOfToday } from "../ui.js";

export const isUnpaidOnline = (o) => o.paymentStatus === "pending" || o.paymentStatus === "failed";

const DAY = 86400000;
const OPEN = ["placed", "packed", "out_for_delivery"];
const STATUS = { placed: "Placed", packed: "Packed", out_for_delivery: "Out for delivery", delivered: "Delivered", cancelled: "Cancelled" };
// Customers' phones write order fields, so the number is forced to a plain number before it goes into HTML.
const orderNo = (o) => {
  // The random orderCode (it does not give away how many orders there have been); older orders keep the running number.
  const code = String(o.orderCode || "").trim().toUpperCase();
  if (/^[A-Z0-9]{4,12}$/.test(code)) return code;
  const n = Math.trunc(Number(o.orderNumber));
  return String(Number.isFinite(n) ? n : 0).padStart(5, "0");
};
const norm = (s) => String(s || "").trim().replace(/\s+/g, " ").toLowerCase();
const num = (n) => Number(n) || 0;

function ago(ms) {
  const m = Math.max(0, Math.round((Date.now() - (ms || 0)) / 60000));
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} hr ago`;
  const d = Math.round(h / 24);
  return `${d} ${d === 1 ? "day" : "days"} ago`;
}

export function render(view) {
  let orders = [];
  let products = [];
  let requestGroups = 0;
  let gotOrders = false;
  let gotProducts = false;
  // Live users (customers / delivery boys with the app open): the admin app is not needed for this, the same
  // presence/{uid} heartbeats are read here. Updates only the card, never redraws the whole dashboard.
  let presenceDocs = [];
  let liveSettings = { enabled: true, intervalSec: 60 };
  let liveOpen = false;

  view.innerHTML = `<div class="loading">Loading dashboard…</div>`;

  const liveWindowMs = () => ((liveSettings.intervalSec >= 120 ? 120 : 60) * 2 + 20) * 1000;
  function liveNow() {
    const cutoff = Date.now() - liveWindowMs();
    const live = presenceDocs.filter((p) => p.online && p.lastSeen >= cutoff);
    return {
      customers: live.filter((p) => p.role === "customer").sort((a, b) => b.lastSeen - a.lastSeen),
      delivery: live.filter((p) => p.role === "delivery").length
    };
  }
  const seenAgo = (ms) => {
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    return s < 60 ? s + "s ago" : Math.round(s / 60) + " min ago";
  };
  // Refreshes only the live card and its list (called on every heartbeat change and every 20 s).
  function paintLive() {
    const card = $("#live-card", view);
    if (!card) return;
    card.hidden = liveSettings.enabled === false;
    const list = $("#live-list", view);
    if (card.hidden) {
      if (list) list.hidden = true;
      return;
    }
    const { customers, delivery } = liveNow();
    $("#live-n", view).textContent = customers.length;
    $("#live-d", view).textContent = delivery ? delivery + " delivery boy" + (delivery === 1 ? "" : "s") + " live" : "Live customers";
    if (list) {
      list.hidden = !liveOpen;
      list.innerHTML = customers.length
        ? customers.map((p) => `<div class="lrow"><span>${esc(p.name || "Customer")}</span><span class="tiny">${esc(seenAgo(p.lastSeen))}</span></div>`).join("")
        : `<div class="tiny" style="padding:8px 2px">Nobody is using the app right now.</div>`;
    }
  }
  view.addEventListener("click", (e) => {
    if (!e.target.closest("#live-card")) return;
    liveOpen = !liveOpen;
    paintLive();
  });

  function draw() {
    if (!gotOrders || !gotProducts) return;
    const day = startOfToday();
    const real = orders.filter((o) => !isUnpaidOnline(o));
    const sold = (from, to) => real.filter((o) => o.status !== "cancelled" && (o.createdAt || 0) >= from && (o.createdAt || 0) < to);

    const today = sold(day, day + DAY);
    const yest = sold(day - DAY, day);
    const salesToday = today.reduce((s, o) => s + num(o.totalAmount), 0);
    const salesYest = yest.reduce((s, o) => s + num(o.totalAmount), 0);
    let vs;
    if (salesYest > 0) {
      const pct = Math.round(((salesToday - salesYest) / salesYest) * 100);
      vs = `${pct >= 0 ? "+" : ""}${pct}% vs yesterday`;
    } else {
      vs = "no sales yesterday";
    }

    const open = real.filter((o) => OPEN.includes(o.status));
    const placed = open.filter((o) => o.status === "placed").length;
    const outNow = open.filter((o) => o.status === "out_for_delivery").length;
    const needAgent = open.filter((o) => o.status !== "placed" && o.deliveryType !== "pickup" && !o.deliveryAgentId).length;
    const avg = today.length ? Math.round(salesToday / today.length) : 0;

    let outOfStock = 0;
    products.forEach((p) => {
      if (p.active === false) return;
      // Same rule as the Out of stock page: the product, or one of its sizes, has no stock.
      const out = p.variants && p.variants.length ? p.variants.some((v) => num(v.stock) <= 0) : num(p.stock) <= 0;
      if (out) outOfStock++;
    });

    const liveOrders = [...open]
      .sort((a, b) => (b.deliveryType === "express") - (a.deliveryType === "express") || (b.createdAt || 0) - (a.createdAt || 0))
      .slice(0, 6);

    // last 7 days of sales (today is the last bar)
    const week = [];
    for (let i = 6; i >= 0; i--) {
      const from = day - i * DAY;
      const total = sold(from, from + DAY).reduce((s, o) => s + num(o.totalAmount), 0);
      week.push([i === 0 ? "Today" : new Date(from).toLocaleDateString("en-IN", { weekday: "short" }), total]);
    }
    const max = Math.max(1, ...week.map((w) => w[1]));

    view.innerHTML = `
      <div class="hero">
        <div><small>Today's sales</small><div class="big">${money(salesToday)}</div>
          <div class="sm">${today.length} ${today.length === 1 ? "order" : "orders"} · ${esc(vs)}</div></div>
        <div class="st">
          <div><b>${placed}</b><span>New orders</span></div>
          <div><b>${outNow}</b><span>Out for delivery</span></div>
          <div><b>${avg ? money(avg) : "-"}</b><span>Average order</span></div>
        </div>
      </div>

      <div class="attrow">
        <button type="button" class="attc live" id="live-card" hidden><div class="ic"><i class="ti ti-users"></i></div><div><b id="live-n">0</b><span id="live-d">Live customers</span></div></button>
        <a class="attc" href="#/orders"><div class="ic b-err"><i class="ti ti-clock-exclamation"></i></div><div><b>${placed}</b><span>Orders waiting</span></div></a>
        <a class="attc" href="#/orders"><div class="ic b-warn"><i class="ti ti-motorbike"></i></div><div><b>${needAgent}</b><span>Need a delivery boy</span></div></a>
        <a class="attc" href="#/outofstock"><div class="ic" style="background:var(--info-bg);color:var(--info)"><i class="ti ti-package-off"></i></div><div><b>${outOfStock}</b><span>Out of stock</span></div></a>
        <a class="attc" href="#/areas"><div class="ic" style="background:var(--surface);color:var(--brand)"><i class="ti ti-map-pin"></i></div><div><b>${requestGroups}</b><span>Village requests</span></div></a>
      </div>
      <div class="card live-list" id="live-list" hidden></div>

      <div class="dgrid">
        <div class="card"><div class="dhd"><h3>Live orders</h3><a href="#/orders">View all</a></div>
          ${
            liveOrders.length
              ? `<div class="ocards">${liveOrders
                  .map(
                    (o) => `<div class="oc"><div class="r"><b>#${orderNo(o)}</b>${o.source === "web" ? '<span class="badge" style="color:#1D4ED8;background:#E3EEFF">WEB</span>' : ""}<span class="badge b-${esc(o.status)}">${esc(STATUS[o.status] || o.status)}</span></div>
              <div style="margin-top:6px;font-weight:600;overflow-wrap:anywhere">${esc(o.customerName || "-")}</div>
              <div class="tiny">${esc(ago(o.createdAt))}${o.deliveryType === "express" ? " · Express" : ""}${o.deliveryType === "pickup" ? " · Pickup" : ""}${o.deliveryAgentName ? " · " + esc(o.deliveryAgentName) : ""}</div>
              <div style="margin-top:8px;display:flex;align-items:center"><b>${money(o.totalAmount)}</b><a class="btn sm" style="margin-left:auto" href="#/orders/${esc(o.id)}">Open</a></div></div>`
                  )
                  .join("")}</div>`
              : '<div class="empty" style="padding:24px 8px"><i class="ti ti-circle-check"></i>No open orders right now.</div>'
          }
        </div>
        <div class="card"><div class="dhd"><h3>Sales, last 7 days</h3><a href="#/reports">Reports</a></div>
          <div class="dbars">${week
            .map(
              (w, i) => `<div class="dbar ${i === 6 ? "today" : ""}"><em>${w[1] ? money(w[1]) : ""}</em><i style="height:${Math.round((w[1] / max) * 100)}%"></i><span>${esc(w[0])}</span></div>`
            )
            .join("")}</div>
        </div>
      </div>

      <div class="card" style="margin-top:14px"><div class="dhd"><h3>Shortcuts</h3></div>
        <div class="dq">
          <a href="#/products"><i class="ti ti-plus"></i>Add product</a>
          <a href="#/banners"><i class="ti ti-photo-plus"></i>New banner</a>
          <a href="#/coupons"><i class="ti ti-ticket"></i>New coupon</a>
          <a href="#/offers"><i class="ti ti-send"></i>Send offer</a>
          <a href="#/fees"><i class="ti ti-truck-delivery"></i>Change fees</a>
          <a href="#/areas"><i class="ti ti-map-pin"></i>Villages</a>
        </div>
      </div>`;
    paintLive();
  }

  const liveTimer = setInterval(paintLive, 20000);
  const unsubs = [
    onSnapshot(
      doc(db, "settings", "livePresence"),
      (snap) => {
        const d = snap.exists() ? snap.data() : {};
        liveSettings = { enabled: d.enabled !== false, intervalSec: Number(d.intervalSec) >= 120 ? 120 : 60 };
        paintLive();
      },
      () => {}
    ),
    onSnapshot(
      query(collection(db, "presence"), where("lastSeen", ">", Timestamp.fromMillis(Date.now() - 3600000))),
      (snap) => {
        presenceDocs = snap.docs.map((d) => {
          const x = d.data();
          const ts = x.lastSeen && x.lastSeen.toMillis ? x.lastSeen.toMillis() : 0;
          return { name: String(x.name || ""), role: String(x.role || ""), online: x.online === true, lastSeen: ts };
        });
        paintLive();
      },
      () => {}
    ),
    onSnapshot(
      query(collection(db, "orders"), orderBy("createdAt", "desc"), limit(500)),
      (snap) => {
        gotOrders = true;
        orders = snap.docs.map((d) => ({ ...d.data(), id: d.id }));
        draw();
      },
      (err) => {
        view.innerHTML = `<div class="empty"><i class="ti ti-alert-triangle"></i>${esc(err && err.message ? err.message : "Could not load the dashboard.")}</div>`;
      }
    ),
    onSnapshot(
      collection(db, "products"),
      (snap) => {
        gotProducts = true;
        products = snap.docs.map((d) => d.data());
        draw();
      },
      () => {
        gotProducts = true;
        draw();
      }
    ),
    onSnapshot(
      collection(db, "villageRequests"),
      (snap) => {
        requestGroups = new Set(snap.docs.map((d) => norm(d.data().name)).filter(Boolean)).size;
        draw();
      },
      () => {}
    )
  ];
  return () => {
    clearInterval(liveTimer);
    unsubs.forEach((u) => u());
  };
}
