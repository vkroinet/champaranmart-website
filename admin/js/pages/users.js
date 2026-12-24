import { db, functions, storage, storageRef, uploadBytes, getDownloadURL, collection, onSnapshot, query, where, getDocs, doc, updateDoc, writeBatch, httpsCallable } from "../fb.js";
import { $, esc, money, fmtDate, modal, confirmBox, toast, errMsg, waLink, shrinkImage } from "../ui.js";
import { isUnpaidOnline } from "./dashboard.js";

// The same list as "Users" in the app (Admin > Users): every customer account with its contact details, an admin-only
// "Free delivery" switch, the customer's order history, and delete. A customer who joined today gets a NEW badge.
const STATUS = { placed: "Placed", packed: "Packed", out_for_delivery: "Out for delivery", delivered: "Delivered", cancelled: "Cancelled" };
const NOT_PROVIDED = "Not provided";
// The "Free delivery" switch is hidden for now (the owner's choice); the feature and its code are all still here.
// Set this to true to show it again. Customers already set to free delivery stay free.
const SHOW_FREE_DELIVERY = false;
// Phones write order and profile fields, so every number is forced to a plain number before it goes into HTML.
const orderNo = (o) => {
  // The random orderCode (it does not give away how many orders there have been); older orders keep the running number.
  const code = String(o.orderCode || "").trim().toUpperCase();
  if (/^[A-Z0-9]{4,12}$/.test(code)) return code;
  const n = Math.trunc(Number(o.orderNumber));
  return String(Number.isFinite(n) ? n : 0).padStart(5, "0");
};
const DAY = 86400000;
const dayStart = () => new Date().setHours(0, 0, 0, 0);
// "This week" = the last 7 days, today included.
const weekStart = () => dayStart() - 6 * DAY;
const FILTERS = [
  ["all", "All"],
  ["new", "New today"],
  ["week", "This week"],
  ["none", "Never ordered"],
  ["ordered", "Ordered"],
  ["inactive", "Inactive 7d+"],
  ["notreminded", "Not reminded"],
  ["reminded", "Reminded"]
];

// "Order now" reminder. Who can be reminded: a customer who never ordered (and joined over a day ago) or has not ordered
// for a week, who has notifications on and the app installed, and was not reminded in the last week. The server
// (Cloud Function sendCustomerReminders) applies the same rules itself and has the last word. Keep these numbers in step
// with it and with ReminderRules in the Android app.
const COOLDOWN_DAYS = 7;
const NEW_CUSTOMER_WAIT_DAYS = 1;
const INACTIVE_DAYS = 7;
const REMINDER_DEFAULT = "Hi {name}, fresh groceries are one tap away. Order now and get them delivered to your door.";
const needsReminder = (u, n, last, now) =>
  n === 0 ? !(Number(u.createdAt) > 0) || now - Number(u.createdAt) >= NEW_CUSTOMER_WAIT_DAYS * 86400000 : now - last >= INACTIVE_DAYS * 86400000;
const wasReminded = (u) => Number(u.lastReminderAt) > 0;
const cooldownActive = (u, now) => wasReminded(u) && now - Number(u.lastReminderAt) < COOLDOWN_DAYS * 86400000;
const orderedAfterReminder = (u, last) => wasReminded(u) && last > Number(u.lastReminderAt);
/** ready | no_app | cooldown | not_needed (joined today / ordered this week). A customer's old "offers on/off" choice is not looked at. */
function reminderStatus(u, n, last, now) {
  if (!needsReminder(u, n, last, now)) return "not_needed";
  if (typeof u.fcmToken !== "string" || !u.fcmToken) return "no_app";
  if (cooldownActive(u, now)) return "cooldown";
  return "ready";
}
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "24 Nov 2026, 10:42 AM" (English month and AM/PM, in the admin's own time zone). */
const fmtLogin = (ms) => {
  const d = new Date(ms);
  const day = `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
  const time = d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true });
  return day + ", " + time;
};
const isRealOrder = (o) => o.status !== "cancelled"; // a cancelled order does not count as an order

/** The address as one line: the saved address is an object (line1, city, pincode) in the app; older data may be plain text. */
function addressLine(u) {
  const a = u.address;
  if (!a) return "";
  if (typeof a === "string") return a.trim();
  return [a.line1, a.city, a.pincode].map((x) => String(x || "").trim()).filter(Boolean).join(", ");
}

/** A phone number reduced to digits and "+", safe to put in a tel: link. */
const dialNo = (p) => String(p || "").replace(/[^\d+]/g, "");

/** Cloud Function errors arrive as "functions/<code>" with the server's own sentence as the message. */
function fnErr(e) {
  const code = (e && e.code) || "";
  if (code.includes("not-found") && /function/i.test(e.message || "")) return "This feature is not available on the server yet.";
  if (code.includes("internal") && (e.message || "").toLowerCase() === "internal") return "Server problem. Please try again.";
  return errMsg(e);
}

export function render(view) {
  let users = [];
  let orders = [];
  let allOrders = []; // every order (also unpaid online ones): only used to find a customer's last delivery address
  let gotUsers = false;
  let gotOrders = false;
  let q = "";
  let filter = "all";

  view.innerHTML = `
    <style>
      @keyframes usrRing{0%{transform:scale(1);opacity:.9}70%,100%{transform:scale(2.6);opacity:0}}
      @keyframes usrPop{0%,100%{transform:scale(1)}50%{transform:scale(1.12)}}
      .unew{position:absolute;top:8px;right:8px;display:inline-flex;align-items:center;gap:5px;white-space:nowrap;padding:2px 9px 2px 6px;border-radius:999px;background:#E63946;color:#fff;font-size:10.5px;font-weight:700;letter-spacing:.5px;line-height:1.4;animation:usrPop 1.6s ease-in-out infinite}
      .unew i{position:relative;width:6px;height:6px;border-radius:50%;background:#fff;display:inline-block}
      .unew i:after{content:"";position:absolute;inset:0;border-radius:50%;background:#fff;animation:usrRing 1.4s ease-out infinite}
      .ucount{display:inline-block;margin-left:10px;padding:3px 11px;border-radius:999px;background:#E63946;color:#fff;font-size:12px;font-weight:700;vertical-align:middle;white-space:nowrap}
      .utotal{display:inline-block;margin-left:10px;padding:3px 11px;border-radius:999px;background:var(--surface);color:var(--ink);border:1px solid var(--border);font-size:12px;font-weight:700;vertical-align:middle;white-space:nowrap}
      .uchips{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px}
      .uchip{border:1px solid var(--border);background:var(--card);color:var(--ink);font:inherit;font-size:13px;padding:6px 14px;border-radius:999px;cursor:pointer}
      .uchip:hover{border-color:var(--brand)}
      .uchip.on{background:#D6304A;border-color:#D6304A;color:#fff}
      .uchip span{opacity:.75;margin-left:4px}
      .utag{display:inline-block;font-size:12px;padding:3px 10px;border-radius:999px}
      .utag.l{background:#E8EEFB;color:#2F4A8F}
      .utag.z{background:#FFF3D6;color:#8A5A00}
      .utag.o{background:#E6F4EA;color:#1F7A3D}
      .ucard{position:relative;background:var(--card);border:1px solid var(--border);border-radius:14px;padding:14px;margin-bottom:10px}
      .utop{display:flex;gap:12px;align-items:center}
      .uav{width:40px;height:40px;border-radius:50%;background:var(--surface);display:grid;place-items:center;flex:none;font-weight:700;color:var(--brand)}
      .uline{font-size:13px;color:var(--muted);margin-top:4px;word-break:break-word}
      .uphone{display:flex;align-items:center;gap:8px;margin-top:2px}
      .ucall{display:inline-grid;place-items:center;width:30px;height:30px;border-radius:50%;background:#1F7A3D;color:#fff;text-decoration:none;font-size:16px;flex:none}
      .ucall:hover{filter:brightness(1.1)}
      .uwa{background:#25D366}
      .uact{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:12px}
      .ustats{display:flex;gap:10px;margin-bottom:14px;max-width:420px}
      .ustat{flex:1;border:1px solid var(--border);background:var(--card);border-radius:12px;padding:8px 10px;text-align:center;font-size:12px;color:var(--muted)}
      .ustat b{display:block;font-size:18px;color:var(--ink)}
      .ustat.g b{color:#1F7A3D}
      .utag.r{background:#E8EEFB;color:#2F4A8F}
      .utag.x{background:#EEEEEE;color:#5C5C5C}
      .utagbtn{border:0;font:inherit;font-size:12px;cursor:pointer}
      .utagbtn:hover{text-decoration:underline}
      .utagbtn:focus-visible{outline:2px solid #8A5A00;outline-offset:2px}
      .ubar{margin-bottom:14px}
      .uprev{border:1px solid var(--border);border-radius:10px;padding:10px;margin-top:10px;background:var(--surface);font-size:13px}
      @media (prefers-reduced-motion:reduce){.unew,.unew i:after{animation:none}}
    </style>
    <div class="ph"><h1>Users<span id="totalcount"></span><span id="newcount"></span></h1></div>
    <div style="margin-bottom:14px"><input class="in" id="q" placeholder="Search by name, mobile or email" style="max-width:360px" aria-label="Search users"></div>
    <div class="ustats" id="rstats"></div>
    <div class="uchips" id="chips"></div>
    <div class="ubar" id="rbar"></div>
    <div id="list"><div class="loading">Loading users…</div></div>`;

  // How many orders each customer has placed (cancelled ones do not count).
  function orderCounts() {
    const m = new Map();
    for (const o of orders) if (isRealOrder(o)) m.set(o.customerId, (m.get(o.customerId) || 0) + 1);
    return m;
  }

  // When each customer last ordered (cancelled ones do not count): tells who has gone quiet.
  function lastOrderTimes() {
    const m = new Map();
    for (const o of orders) {
      if (!isRealOrder(o)) continue;
      const t = Number(o.createdAt) || 0;
      if (t > (m.get(o.customerId) || 0)) m.set(o.customerId, t);
    }
    return m;
  }

  // The delivery address of each customer's most recent order, for customers who never saved an address on their profile.
  function lastOrderAddresses() {
    const latest = new Map();
    for (const o of allOrders) {
      const a = String(o.address || "").trim();
      if (!a) continue;
      const t = Number(o.createdAt) || 0;
      const prev = latest.get(o.customerId);
      if (!prev || t >= prev.t) latest.set(o.customerId, { t, a });
    }
    return latest;
  }

  const inFilter = (u, key, n, last, today, week, now) =>
    key === "all" ||
    (key === "new" && Number(u.createdAt) >= today) ||
    (key === "week" && Number(u.createdAt) >= week) ||
    (key === "none" && n === 0) ||
    (key === "ordered" && n > 0) ||
    (key === "inactive" && n > 0 && now - last >= INACTIVE_DAYS * DAY) ||
    (key === "notreminded" && !wasReminded(u) && needsReminder(u, n, last, now)) ||
    (key === "reminded" && wasReminded(u));

  // The customers in the list on screen who can be reminded right now (kept for the Remind buttons).
  let readyUids = [];
  let shownUsers = [];

  function draw() {
    if (!gotUsers || !gotOrders) return;
    const now = Date.now();
    const today = dayStart();
    const week = weekStart();
    const counts = orderCounts();
    const lasts = lastOrderTimes();
    const count = (u) => counts.get(u.id) || 0;
    const last = (u) => lasts.get(u.id) || 0;
    const status = (u) => reminderStatus(u, count(u), last(u), now);

    const newToday = users.filter((u) => Number(u.createdAt) >= today).length;
    $("#totalcount", view).innerHTML = users.length ? `<span class="utotal">${users.length} total</span>` : "";
    $("#newcount", view).innerHTML = newToday ? `<span class="ucount">${newToday} new today</span>` : "";
    // The chips with how many customers each holds (the search does not change these numbers).
    $("#chips", view).innerHTML = FILTERS.map(
      ([key, label]) =>
        `<button class="uchip ${filter === key ? "on" : ""}" type="button" data-filter="${key}">${label}<span>${users.filter((u) => inFilter(u, key, count(u), last(u), today, week, now)).length}</span></button>`
    ).join("");
    // Reminder numbers (all customers): ready to remind now, already reminded, ordered after a reminder.
    $("#rstats", view).innerHTML = `
      <div class="ustat"><b>${users.filter((u) => status(u) === "ready").length}</b>Ready</div>
      <div class="ustat"><b>${users.filter(wasReminded).length}</b>Reminded</div>
      <div class="ustat g"><b>${users.filter((u) => orderedAfterReminder(u, last(u))).length}</b>Ordered after</div>`;

    const ql = q.trim().toLowerCase();
    const shown = users.filter(
      (u) =>
        inFilter(u, filter, count(u), last(u), today, week, now) &&
        (!ql ||
          String(u.name || "").toLowerCase().includes(ql) ||
          String(u.phone || "").toLowerCase().includes(ql) ||
          String(u.email || "").toLowerCase().includes(ql))
    );
    shownUsers = shown;
    readyUids = shown.filter((u) => status(u) === "ready").map((u) => u.id);
    $("#rbar", view).innerHTML = readyUids.length
      ? `<button class="btn" type="button" id="remindAll"><i class="ti ti-bell-ringing"></i> Remind ${readyUids.length} customer${readyUids.length === 1 ? "" : "s"} shown here</button>`
      : "";
    const list = $("#list", view);
    if (!shown.length) {
      list.innerHTML = `<div class="empty"><i class="ti ti-users"></i>No users found.</div>`;
      return;
    }
    const lastAddr = lastOrderAddresses();
    list.innerHTML = shown
      .map((u) => {
        const isNew = Number(u.createdAt) >= today;
        const name = u.name || NOT_PROVIDED;
        // The saved profile address; if there is none, the delivery address of their latest order.
        const fromOrder = lastAddr.get(u.id);
        const addr = addressLine(u) || (fromOrder ? `${fromOrder.a} (from last order)` : "");
        const village = u.village ? (u.villageId === "unlisted" ? `${u.village} (not on your village list)` : u.village) : "";
        const dial = dialNo(u.phone);
        // WhatsApp chat with a greeting already typed in (empty link = no usable number = no button).
        const wa = waLink(u.phone, `नमस्ते ${String(u.name || "ग्राहक").trim() || "ग्राहक"} जी, चंपारण मार्ट की तरफ़ से। `);
        const st = status(u);
        // Where this customer stands with the reminder: ordered after it / reminded when / can't be notified / not reminded yet.
        let remTag = "";
        if (orderedAfterReminder(u, last(u))) {
          remTag = '<span class="utag o">Ordered after reminder</span>';
        } else if (wasReminded(u)) {
          let again = "";
          if (cooldownActive(u, now)) {
            const leftDays = Math.max(1, Math.ceil((COOLDOWN_DAYS * DAY - (now - Number(u.lastReminderAt))) / DAY));
            again = leftDays <= 1 ? " · can remind again tomorrow" : ` · can remind again in ${leftDays} days`;
          }
          remTag = `<span class="utag r"><i class="ti ti-bell-ringing" style="margin-right:3px"></i>Reminded ${esc(fmtLogin(Number(u.lastReminderAt)))}${again}</span>`;
        } else if (st === "no_app") {
          remTag = '<span class="utag x">No app installed</span>';
        } else if (st === "ready") {
          // Can be reminded right now: the tag itself is a button that opens the same send-reminder window as Remind.
          remTag = `<button class="utag z utagbtn" type="button" data-remind="${esc(u.id)}" title="Send a reminder to ${esc(name)}">Not reminded yet · Tap to remind</button>`;
        } else if (st !== "not_needed") {
          remTag = '<span class="utag z">Not reminded yet</span>';
        }
        return `<div class="ucard" data-uid="${esc(u.id)}">
          ${isNew ? '<span class="unew"><i></i>NEW</span>' : ""}
          <div class="utop">
            <div class="uav">${esc(name.trim().charAt(0).toUpperCase() || "?")}</div>
            <div style="min-width:0${isNew ? ";padding-right:64px" : ""}">
              <div style="font-weight:700;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(name)}</div>
              <div class="uphone"><span class="hint" style="margin:0">${esc(u.phone || NOT_PROVIDED)}</span>${dial ? `<a class="ucall" href="tel:${esc(dial)}" title="Call ${esc(name)}" aria-label="Call ${esc(name)}"><i class="ti ti-phone"></i></a>` : ""}${wa ? `<a class="ucall uwa" href="${esc(wa)}" target="_blank" rel="noopener" title="Message ${esc(name)} on WhatsApp" aria-label="Message ${esc(name)} on WhatsApp"><i class="ti ti-brand-whatsapp"></i></a>` : ""}</div>
            </div>
          </div>
          <div class="uline">${esc(u.email || NOT_PROVIDED)}</div>
          <div class="uline">Village: ${esc(village || NOT_PROVIDED)}</div>
          <div class="uline">Address: ${esc(addr || NOT_PROVIDED)}</div>
          <div class="uact" style="margin-top:10px;gap:6px">
            <span class="utag l"><i class="ti ti-login" style="margin-right:3px"></i>First login: ${Number(u.createdAt) > 0 ? esc(fmtLogin(Number(u.createdAt))) : "-"}</span>
            ${count(u) === 0 ? '<span class="utag z">No order yet</span>' : `<span class="utag o">${count(u)} ${count(u) === 1 ? "order" : "orders"}</span>`}
            ${remTag}
          </div>
          <div class="uact">
            ${SHOW_FREE_DELIVERY ? `<label class="chk" style="margin:0 12px 0 0"><span class="sw"><input type="checkbox" data-free="${esc(u.id)}" ${u.freeDelivery === true ? "checked" : ""}><span></span></span>Free delivery</label>` : ""}
            <button class="btn ghost sm" type="button" data-edit="${esc(u.id)}"><i class="ti ti-edit"></i> Edit</button>
            <button class="btn ghost sm" type="button" data-history="${esc(u.id)}"><i class="ti ti-history"></i> History</button>
            ${st === "ready" ? `<button class="btn ghost sm" type="button" data-remind="${esc(u.id)}"><i class="ti ti-bell-ringing"></i> Remind</button>` : ""}
            <button class="btn ghost sm" type="button" data-del="${esc(u.id)}" style="color:var(--err)"><i class="ti ti-trash"></i> Delete</button>
          </div>
        </div>`;
      })
      .join("");
  }

  const find = (id) => users.find((u) => u.id === id);

  // Asks for the message (with a preview) and sends the reminder. The server checks every customer again and skips anyone
  // who must not get it, so this only ever offers customers who can be reminded now.
  function showReminder(uids) {
    if (!uids.length) return;
    const targets = uids.map(find).filter(Boolean);
    const firstName = String((targets[0] && targets[0].name) || "").trim().split(/\s+/)[0] || "there";

    let summary = uids.length === 1 ? "Will send to 1 customer." : `Will send to ${uids.length} customers.`;
    if (uids.length > 1) {
      const now = Date.now();
      const counts = orderCounts();
      const lasts = lastOrderTimes();
      const left = shownUsers.filter((u) => needsReminder(u, counts.get(u.id) || 0, lasts.get(u.id) || 0, now));
      const st = (u) => reminderStatus(u, counts.get(u.id) || 0, lasts.get(u.id) || 0, now);
      const noApp = left.filter((u) => st(u) === "no_app").length;
      const cool = left.filter((u) => st(u) === "cooldown").length;
      const why = [];
      if (noApp) why.push(`${noApp} no app installed`);
      if (cool) why.push(`${cool} reminded in the last ${COOLDOWN_DAYS} days`);
      if (why.length) summary += ` Skipped ${noApp + cool}: ${why.join(", ")}.`;
    }

    const m = modal({ title: "Send reminder" });
    m.body.innerHTML = `
      <label for="rmsg" class="hint" style="display:block;margin:0 0 4px">Message (use {name} for the customer's name)</label>
      <textarea class="in" id="rmsg" rows="4" maxlength="240" style="width:100%">${esc(REMINDER_DEFAULT)}</textarea>
      <div id="rerr" style="color:var(--err);font-size:13px;min-height:18px"></div>
      <p class="hint">${esc(summary)}</p>
      <div class="uprev"><div class="hint" style="margin:0">Preview on the customer's phone</div><div style="font-weight:700">Champaran Mart</div><div id="rprev"></div></div>`;
    m.footer.innerHTML = `<button class="btn ghost" type="button" id="rcancel">Cancel</button><button class="btn" type="button" id="rsend"><i class="ti ti-bell-ringing"></i> Send reminder</button>`;
    const ta = $("#rmsg", m.body);
    const preview = () => {
      $("#rprev", m.body).textContent = ta.value.split("{name}").join(firstName);
    };
    preview();
    ta.addEventListener("input", () => {
      $("#rerr", m.body).textContent = "";
      preview();
    });
    $("#rcancel", m.footer).onclick = m.close;
    const send = $("#rsend", m.footer);
    send.onclick = async () => {
      const message = ta.value.trim();
      if (!message) {
        $("#rerr", m.body).textContent = "Write a message first";
        return;
      }
      send.disabled = true;
      send.textContent = "Sending…";
      try {
        const res = await httpsCallable(functions, "sendCustomerReminders")({ uids, message });
        const d = (res && res.data) || {};
        const sentN = Number(d.sent) || 0;
        const skippedN = Array.isArray(d.skipped) ? d.skipped.length : 0;
        const base = sentN === 0 ? "No reminder was sent." : sentN === 1 ? "Reminder sent to 1 customer." : `Reminder sent to ${sentN} customers.`;
        toast(base + (skippedN ? ` ${skippedN} skipped.` : ""));
        m.close();
      } catch (err) {
        send.disabled = false;
        send.innerHTML = '<i class="ti ti-bell-ringing"></i> Send reminder';
        toast(fnErr(err), "err");
      }
    };
  }

  async function showHistory(uid) {
    const u = find(uid) || {};
    const m = modal({ title: `${u.name || "Customer"}: orders`, wide: true });
    m.body.innerHTML = `<div class="loading">Loading orders…</div>`;
    m.footer.innerHTML = `<button class="btn ghost" type="button" id="uclose">Close</button>`;
    $("#uclose", m.footer).onclick = m.close;
    try {
      const snap = await getDocs(query(collection(db, "orders"), where("customerId", "==", uid)));
      const orders = snap.docs.map((d) => ({ ...d.data(), id: d.id })).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      m.body.innerHTML = orders.length
        ? orders
            .map(
              (o) => `<a href="#/orders/${esc(o.id)}" data-order style="display:flex;gap:10px;align-items:center;padding:9px 0;border-top:1px solid var(--border);color:inherit;text-decoration:none">
              <div style="flex:1;min-width:0"><div style="font-weight:600">Order #${orderNo(o)}${o.source === "web" ? ' <span class="badge" style="color:#1D4ED8;background:#E3EEFF">WEB</span>' : ""}</div>
                <div class="hint" style="margin:0">${esc(fmtDate(o.createdAt))} · ${(o.items || []).length} ${(o.items || []).length === 1 ? "item" : "items"} · ${o.paymentMethod === "UPI" ? "UPI" : "COD"}</div></div>
              <span class="badge b-${esc(o.status)}">${esc(STATUS[o.status] || o.status)}</span>
              <b>${money(o.totalAmount)}</b></a>`
            )
            .join("")
        : '<p class="hint">This customer has not placed any order yet.</p>';
      // Opening an order closes this window first, so the order page is not hidden behind it.
      m.body.addEventListener("click", (e) => {
        if (e.target.closest("[data-order]")) m.close();
      });
    } catch (err) {
      m.body.innerHTML = `<div class="empty"><i class="ti ti-alert-triangle"></i>${esc(errMsg(err))}</div>`;
    }
  }

  // Edit customer: the same fields as the app. The mobile number is the login, so it is shown but never changed.
  async function showEdit(uid) {
    const u = find(uid);
    if (!u) return;
    const m = modal({ title: "Edit customer" });
    m.body.innerHTML = `<div class="loading">Loading…</div>`;
    m.footer.innerHTML = `<button class="btn ghost" type="button" id="ecancel">Cancel</button><button class="btn" type="button" id="esave" disabled>Save changes</button>`;
    $("#ecancel", m.footer).onclick = m.close;

    let villages = [];
    let addresses = null; // null = could not be read, so no address is written
    try {
      const snap = await getDocs(collection(db, "villages"));
      villages = snap.docs
        .map((d) => ({ ...d.data(), id: d.id }))
        .filter((v) => v.active !== false && String(v.name || "").trim())
        .sort((a, b) => String(a.name).localeCompare(String(b.name)));
    } catch (e) { /* the village stays as it is */ }
    try {
      const snap = await getDocs(collection(db, "users", uid, "addresses"));
      addresses = snap.docs.map((d) => ({ ...d.data(), id: d.id })).sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
    } catch (e) { /* shown below */ }
    const current = addresses ? addresses.find((a) => a.selected) || addresses[0] || null : null;
    const oldLine = String((current && current.line1) || "").trim();
    const listed = villages.some((v) => v.id === u.villageId);
    const photo = /^https:/.test(String(u.photoUrl || "")) ? u.photoUrl : "";
    const img = (src) => `<img src="${esc(src)}" alt="" style="width:100%;height:100%;object-fit:cover">`;

    m.body.innerHTML = `
      <div class="field" style="display:flex;align-items:center;gap:12px">
        <div class="uav" id="eav" style="width:64px;height:64px;overflow:hidden">${photo ? img(photo) : esc(String(u.name || "?").trim().charAt(0).toUpperCase() || "?")}</div>
        <input type="file" accept="image/*" id="ephoto" aria-label="Change photo">
      </div>
      <div class="field"><label class="f" for="ename">Full name</label><input class="in" id="ename" maxlength="60" value="${esc(u.name || "")}" style="width:100%"></div>
      <div class="field"><label class="f" for="ephone">Mobile number (login)</label><input class="in" id="ephone" value="${esc(u.phone || "")}" disabled style="width:100%"></div>
      <div class="field"><label class="f" for="eemail">Email (optional)</label><input class="in" id="eemail" type="email" maxlength="80" value="${esc(u.email || "")}" style="width:100%"></div>
      <div class="field"><label class="f" for="evillage">Village</label><select class="in" id="evillage" style="width:100%">
        ${listed ? "" : `<option value="" selected>${esc(u.village || "Select village")}</option>`}
        ${villages.map((v) => `<option value="${esc(v.id)}"${v.id === u.villageId ? " selected" : ""}>${esc(v.name)}</option>`).join("")}
      </select></div>
      <div class="field"><label class="f" for="eaddr">Delivery address${current && current.label ? ` (${esc(current.label)})` : ""}</label>
        <textarea class="in" id="eaddr" rows="3" maxlength="200" style="width:100%"${addresses ? "" : " disabled"}>${esc(oldLine)}</textarea>
        <p class="hint">${addresses ? "New orders go to this address. The map location stays the same." : "The delivery address could not be loaded, so it will not be changed."}</p></div>
      <div id="eerr" role="alert" style="color:var(--err);font-size:13px;min-height:18px"></div>`;

    let picked = null;
    let preview = "";
    const fail = (msg) => ($("#eerr", m.body).textContent = msg);
    $("#ephoto", m.body).onchange = (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      if (!/^image\//.test(file.type) || file.size > 15 * 1024 * 1024) return fail("Please choose a photo (up to 15 MB).");
      picked = file;
      if (preview) URL.revokeObjectURL(preview);
      preview = URL.createObjectURL(file);
      $("#eav", m.body).innerHTML = img(preview);
      fail("");
    };

    const save = $("#esave", m.footer);
    save.disabled = false;
    save.onclick = async () => {
      fail("");
      const name = $("#ename", m.body).value.trim().replace(/\s+/g, " ");
      const email = $("#eemail", m.body).value.trim().toLowerCase();
      const villageId = $("#evillage", m.body).value;
      const line = $("#eaddr", m.body).value.trim();
      const emailChanged = email !== String(u.email || "").trim().toLowerCase();
      const lineChanged = !!addresses && line !== oldLine;
      if (!name) return fail("Please enter the customer's name.");
      if (emailChanged && email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail("Please enter a valid email address.");
      if (lineChanged && !line) return fail("Please enter the delivery address.");
      if (lineChanged && line.length < 5) return fail("Please write the complete delivery address.");

      const upd = { name };
      if (emailChanged) upd.email = email;
      const village = villages.find((v) => v.id === villageId);
      if (village && village.id !== u.villageId) {
        upd.villageId = village.id;
        upd.village = village.name;
      }

      save.disabled = true;
      save.textContent = "Saving…";
      try {
        if (emailChanged && email) {
          const same = await getDocs(query(collection(db, "users"), where("email", "==", email)));
          if (same.docs.some((d) => d.id !== uid)) throw new Error("This email is already used by another customer.");
        }
        if (picked) {
          const blob = await shrinkImage(picked, 720);
          const file = storageRef(storage, `users/${uid}/profile_${Date.now()}.${blob.type === "image/png" ? "png" : "jpg"}`);
          await uploadBytes(file, blob, { contentType: blob.type || "image/jpeg" });
          upd.photoUrl = await getDownloadURL(file);
        }
        const batch = writeBatch(db);
        // The address follows a new name only when it was written for the customer themselves.
        const renameReceiver = current && current.forSelf !== false && current.contactName === u.name && name !== u.name;
        if (lineChanged || renameReceiver) {
          const col = collection(db, "users", uid, "addresses");
          const ref = current ? doc(col, current.id) : doc(col);
          addresses.filter((a) => a.id !== ref.id && a.selected).forEach((a) => batch.update(doc(col, a.id), { selected: false }));
          if (current) {
            batch.update(ref, { ...(lineChanged ? { line1: line } : {}), ...(renameReceiver ? { contactName: name } : {}), selected: true });
          } else {
            batch.set(ref, {
              id: ref.id, label: "Home", line1: line, area: "", city: "", pincode: "", lat: 0, lng: 0,
              selected: true, forSelf: true, contactName: name, contactPhone: u.phone || "", createdAt: Date.now()
            });
          }
          if (lineChanged) upd["address.line1"] = line; // the copy shown on this list
        }
        batch.update(doc(db, "users", uid), upd);
        await batch.commit();
        if (preview) URL.revokeObjectURL(preview);
        toast("Customer updated");
        m.close();
      } catch (err) {
        save.disabled = false;
        save.textContent = "Save changes";
        fail(err && err.code ? errMsg(err) : (err && err.message) || "Could not save. Please try again.");
      }
    };
  }

  async function deleteUser(uid, btn) {
    const u = find(uid) || {};
    const name = u.name || "this customer";
    const ok = await confirmBox(`Delete ${name}'s account? Their profile and login are removed for good and this cannot be undone. The server refuses while they still have an order to deliver.`, {
      okText: "Yes, delete",
      danger: true
    });
    if (!ok) return;
    btn.disabled = true;
    try {
      await httpsCallable(functions, "deleteCustomerAccountAsAdmin")({ uid });
      toast("The customer's account has been deleted");
    } catch (err) {
      btn.disabled = false;
      toast(fnErr(err), "err");
    }
  }

  view.addEventListener("input", (e) => {
    if (e.target.id === "q") {
      q = e.target.value;
      draw();
    }
  });

  // The Free delivery switch applies at once (like in the app) and goes back if it could not be saved.
  view.addEventListener("change", async (e) => {
    const id = e.target.dataset && e.target.dataset.free;
    if (!id) return;
    const box = e.target;
    const on = box.checked;
    try {
      await updateDoc(doc(db, "users", id), { freeDelivery: on });
      const u = find(id);
      if (u) u.freeDelivery = on;
      toast(`Free delivery ${on ? "ON" : "OFF"} for ${(u && u.name) || "this customer"}`);
    } catch (err) {
      box.checked = !on;
      toast(errMsg(err), "err");
    }
  });

  view.addEventListener("click", (e) => {
    const chip = e.target.closest("[data-filter]");
    if (chip) {
      filter = chip.dataset.filter;
      return draw();
    }
    const ed = e.target.closest("[data-edit]");
    if (ed) return showEdit(ed.dataset.edit);
    const h = e.target.closest("[data-history]");
    if (h) return showHistory(h.dataset.history);
    const r = e.target.closest("[data-remind]");
    if (r) return showReminder([r.dataset.remind]);
    if (e.target.closest("#remindAll")) return showReminder(readyUids.slice());
    const d = e.target.closest("[data-del]");
    if (d) return deleteUser(d.dataset.del, d);
  });

  const unsub = onSnapshot(
    query(collection(db, "users"), where("role", "==", "customer")),
    (s) => {
      gotUsers = true;
      // Newest first. A user with no join time (an old account) goes to the end and is never marked NEW.
      users = s.docs.map((d) => ({ ...d.data(), id: d.id })).sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
      draw();
    },
    (err) => {
      $("#list", view).innerHTML = `<div class="empty"><i class="ti ti-alert-triangle"></i>${esc(errMsg(err))}</div>`;
    }
  );
  // The orders tell who has never ordered (unpaid online orders are not real orders, as everywhere in the admin).
  const unsubOrders = onSnapshot(
    collection(db, "orders"),
    (s) => {
      gotOrders = true;
      allOrders = s.docs.map((d) => ({ ...d.data(), id: d.id }));
      orders = allOrders.filter((o) => !isUnpaidOnline(o));
      draw();
    },
    (err) => {
      $("#list", view).innerHTML = `<div class="empty"><i class="ti ti-alert-triangle"></i>${esc(errMsg(err))}</div>`;
    }
  );
  return () => {
    unsub();
    unsubOrders();
  };
}
