// Champaran Mart website: the customer's profile. Details (name, email, village), saved addresses (the same ones the app and the
// checkout use) and "Account privacy" (delete the account, through the same server function the app calls).
import { auth, db, functions, storage, storageRef, uploadBytes, getDownloadURL, httpsCallable, signOut, doc, setDoc, updateDoc, deleteDoc, collection, writeBatch } from "/admin/js/fb.js";
import { shrinkImage } from "/admin/js/ui.js";

let X = null; // shared things from shop.js: { S, $, esc, toast, showDialog }
const P = { edit: null, aform: null, delArm: "", vbusy: false, understand: false, confirm: false, busy: false, done: false, err: "" };

export function routeName() { return location.hash === "#/profile" ? "profile" : location.hash === "#/privacy" ? "privacy" : ""; }

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const activeVillages = () => X.S.villages.filter((v) => v.active !== false && String(v.name || "").trim()).sort((a, b) => String(a.name).localeCompare(String(b.name)));
const addressesSorted = () => X.S.addresses.slice();
const prettyPhone = (p) => { const d = String(p || "").replace(/\D/g, "").slice(-10); return d.length === 10 ? `+91 ${d.slice(0, 5)} ${d.slice(5)}` : String(p || ""); };

// The round picture: the profile photo if there is one (only a web link is ever used), else the initials.
function avatar(src, ini, size) {
  const esc = X.esc;
  const ok = /^(https:|blob:)/.test(String(src || ""));
  return `<span class="mav" style="width:${size}px;height:${size}px;overflow:hidden">${ok ? `<img src="${esc(src)}" alt="" style="width:100%;height:100%;object-fit:cover">` : esc(ini)}</span>`;
}
const initials = (name) => (String(name || "").trim().split(/\s+/).map((w) => w.charAt(0)).join("").slice(0, 2) || "U").toUpperCase();

// ---- rendering ---------------------------------------------------------------------------------------------------------
function detailsCard() {
  const S = X.S, esc = X.esc, p = S.profile || {};
  if (P.edit) {
    const f = P.edit, vs = activeVillages();
    const cur = vs.some((v) => v.id === f.villageId);
    return `<section class="ckc"><h2>Edit details</h2><div class="afrm">
      <div style="display:flex;align-items:center;gap:12px">${avatar(f.preview || p.photoUrl, initials(f.name), 64)}
        <label class="lnk" style="cursor:pointer">Change photo<input type="file" accept="image/*" data-pf-photo hidden></label></div>
      <label class="fld">Full name<input data-pf-e="name" value="${esc(f.name)}" maxlength="60" autocomplete="name"></label>
      <label class="fld">Mobile number<input value="${esc(prettyPhone(p.phone))}" disabled></label>
      <p class="mut" style="margin:-4px 0 0">Your mobile number is your login, so it cannot be changed here.</p>
      <label class="fld">Email (optional)<input data-pf-e="email" value="${esc(f.email)}" maxlength="80" inputmode="email" placeholder="name@gmail.com" autocomplete="email"></label>
      <label class="fld">Village<select data-pf-e="villageId"><option value=""${f.villageId ? "" : " selected"}>Select your village</option>
        ${!cur && p.village && f.villageId === (p.villageId || "") ? `<option value="${esc(f.villageId)}" selected>${esc(p.village)}</option>` : ""}
        ${vs.map((v) => `<option value="${esc(v.id)}"${f.villageId === v.id ? " selected" : ""}>${esc(v.name)}</option>`).join("")}</select></label>
      ${f.err ? `<p class="ferr" role="alert">${esc(f.err)}</p>` : ""}
      <div class="brow"><button type="button" class="ghost" data-pf-ecancel>Cancel</button><button type="button" class="go" data-pf-esave ${f.busy ? "disabled" : ""}>${f.busy ? "Saving..." : "Save changes"}</button></div></div></section>`;
  }
  const name = String(p.name || "").trim() || "Customer";
  return `<section class="ckc mpart">${avatar(p.photoUrl, initials(name), 48)}
    <div class="ot"><b>${esc(name)}</b><span>${esc(prettyPhone(p.phone))}${p.village ? " &middot; " + esc(p.village) : ""}</span>${p.email ? `<small>${esc(p.email)}</small>` : ""}</div>
    <button type="button" class="lnk" data-pf-edit>Edit</button></section>`;
}
function addressesCard() {
  const S = X.S, esc = X.esc;
  let body;
  if (!S.loaded.a) body = `<div class="sk" style="height:70px"></div>`;
  else if (P.aform) {
    const f = P.aform;
    body = `<div class="afrm"><div class="lbls">${["Home", "Work", "Other"].map((l) => `<button type="button" class="chip${f.label === l ? " on" : ""}" data-pf-label="${l}">${l}</button>`).join("")}</div>
      <label class="fld">House / street / area<input data-pf-a="line1" value="${esc(f.line1)}" maxlength="120" placeholder="e.g. House 12, near the primary school" autocomplete="street-address"></label>
      <label class="fld">Landmark (optional)<input data-pf-a="area" value="${esc(f.area)}" maxlength="80" placeholder="e.g. next to the temple"></label>
      <label class="fld">Pincode (optional)<input data-pf-a="pincode" value="${esc(f.pincode)}" maxlength="6" inputmode="numeric" placeholder="6 digits" autocomplete="postal-code"></label>
      ${f.err ? `<p class="ferr" role="alert">${esc(f.err)}</p>` : ""}
      <div class="brow"><button type="button" class="ghost" data-pf-acancel>Cancel</button><button type="button" class="go" data-pf-asave ${f.busy ? "disabled" : ""}>${f.busy ? "Saving..." : "Save address"}</button></div></div>`;
  } else {
    const list = addressesSorted(), def = list.find((a) => a.selected) || list[0];
    body = (list.length ? list.map((a) => {
      const on = def && def.id === a.id, sub = [a.area, S.profile && S.profile.village, a.pincode].filter(Boolean).join(", ");
      return `<div class="opt${on ? " sel" : ""}" style="cursor:default"><div class="ot"><b>${esc(a.label || "Home")}${on ? ` <small>&middot; default</small>` : ""}</b><span>${esc(a.line1)}</span>${sub ? `<small>${esc(sub)}</small>` : ""}</div>
        <div class="oa">${on ? "" : `<button type="button" data-pf-def="${esc(a.id)}">Make default</button>`}<button type="button" data-pf-aedit="${esc(a.id)}">Edit</button><button type="button" data-pf-adel="${esc(a.id)}">${P.delArm === a.id ? "Tap again to delete" : "Delete"}</button></div></div>`;
    }).join("") : `<p class="mut">You have no saved address yet.</p>`) + `<button type="button" class="opt add" data-pf-anew><b>+</b> Add a new address</button>`;
  }
  return `<section class="ckc"><h2>Saved addresses</h2>${body}</section>`;
}
function rowsCard() {
  return `<section class="ckc" style="padding:4px 16px">
    <button type="button" class="prow" data-pf-go="#/orders"><span>My orders</span><span>&rsaquo;</span></button>
    <a class="prow" href="tel:+919128131544"><span>Help and support</span><span class="mut" style="margin:0">Call +91 91281 31544</span></a>
    <button type="button" class="prow" data-pf-go="#/privacy"><span>Account privacy</span><span>&rsaquo;</span></button>
    <button type="button" class="prow out" data-pf-logout><span>Log out</span></button></section>`;
}
function profileHtml() {
  return `<div class="mow"><button class="back" type="button" data-home="1">&larr; Back to shop</button>
    <h1 class="ckh">My profile</h1>${detailsCard()}${addressesCard()}${rowsCard()}</div>`;
}
function privacyHtml() {
  const esc = X.esc;
  const back = `<button class="back" type="button" data-pf-go="#/profile">&larr; My profile</button>`;
  if (P.done) return `<div class="mow">${back}<div class="okbox"><div style="font-size:34px">&#10003;</div><h1>Your account has been deleted</h1><p>Thank you for shopping with Champaran Mart.</p></div></div>`;
  return `<div class="mow mrate">${back}<div class="ckc"><h1 class="ckh" style="margin-top:0">Delete your account?</h1>
    <p class="mut">This removes your account and personal data for good.</p>
    <div class="pbox bad"><b>Will be deleted</b><br>&bull; Your name, phone number and addresses<br>&bull; Your cart and saved details<br>&bull; Your login on every device</div>
    <div class="pbox"><b>Will be kept (anonymous)</b><br>Your past orders stay in the shop's records, but without your name, phone number or address.</div>
    <label class="pchk"><input type="checkbox" data-pf-und ${P.understand ? "checked" : ""}> I understand, delete my account</label>
    ${P.err ? `<p class="ferr" role="alert">${esc(P.err)}</p>` : ""}
    ${P.confirm
      ? `<div class="pbox bad" role="alertdialog"><b>Delete account?</b><br>This action cannot be undone. Your account and personal data will be permanently deleted.
         <div class="brow"><button type="button" class="ghost" data-pf-dno ${P.busy ? "disabled" : ""}>Cancel</button><button type="button" class="go" data-pf-dyes ${P.busy ? "disabled" : ""}>${P.busy ? "Deleting..." : "Yes, delete"}</button></div></div>`
      : `<button type="button" class="ghost wide pdel" data-pf-del ${P.understand ? "" : "disabled"}>Delete my account</button>`}
    </div></div>`;
}

export function show() {
  const main = X.$("main"), r = routeName(); if (!main || !r) return;
  main.innerHTML = r === "profile" ? profileHtml() : privacyHtml();
}
let drawn = "";
/** Redraws when the data changes, but never while the customer is typing in a form here. */
export function refresh() {
  const r = routeName(); if (!r) return;
  const ae = document.activeElement;
  if (ae && ae.closest && ae.closest("#main") && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName) && ae.type !== "checkbox") return;
  const y = window.scrollY; show();
  if (drawn === r) window.scrollTo(0, y);
  drawn = r;
}

// ---- actions -----------------------------------------------------------------------------------------------------------
async function saveDetails() {
  const f = P.edit; if (!f || f.busy) return;
  const name = f.name.trim().replace(/\s+/g, " "), email = f.email.trim().toLowerCase(); // login by email looks it up in small letters
  f.err = "";
  if (!name) f.err = "Please enter your name.";
  else if (email && !EMAIL.test(email)) f.err = "Please enter a valid email address.";
  if (f.err) return show();
  const p = X.S.profile || {};
  const upd = { name, email };
  if (f.villageId && f.villageId !== (p.villageId || "")) {
    const v = X.S.villages.find((x) => x.id === f.villageId);
    if (v) { upd.villageId = v.id; upd.village = v.name; }
  }
  f.busy = true; show();
  try {
    if (f.photo) {
      const blob = await shrinkImage(f.photo, 720);
      const path = `users/${auth.currentUser.uid}/profile_${Date.now()}.${blob.type === "image/png" ? "png" : "jpg"}`;
      const file = storageRef(storage, path);
      await uploadBytes(file, blob, { contentType: blob.type || "image/jpeg" });
      upd.photoUrl = await getDownloadURL(file);
    }
    await updateDoc(doc(db, "users", auth.currentUser.uid), upd);
    P.edit = null; X.S.profile = { ...p, ...upd }; show(); X.toast("Your details are saved.");
  } catch (e) { f.busy = false; f.err = "Could not save. Please check your internet and try again."; show(); }
}
async function makeDefault(id) {
  try {
    const b = writeBatch(db), col = (x) => doc(db, "users", auth.currentUser.uid, "addresses", x);
    X.S.addresses.forEach((a) => { if (a.id !== id && a.selected) b.update(col(a.id), { selected: false }); });
    b.update(col(id), { selected: true }); await b.commit(); X.toast("Default address changed.");
  } catch (e) { X.showDialog("Could not save", "We could not change your default address. Please try again."); }
}
async function saveAddress() {
  const f = P.aform; if (!f || f.busy) return;
  const line1 = f.line1.trim(), area = f.area.trim(), pin = f.pincode.trim();
  f.err = "";
  if (line1.length < 5) f.err = "Write your house, street or area (at least 5 letters).";
  else if (pin && !/^\d{6}$/.test(pin)) f.err = "Pincode must be 6 digits, or leave it empty.";
  if (f.err) return show();
  f.busy = true; show();
  try {
    const col = collection(db, "users", auth.currentUser.uid, "addresses");
    const data = { label: f.label, line1, area, pincode: pin };
    if (f.id) await updateDoc(doc(col, f.id), data);
    else {
      const ref = doc(col), first = X.S.addresses.length === 0;
      await setDoc(ref, { ...data, id: ref.id, city: "", lat: 0, lng: 0, forSelf: true, contactName: "", contactPhone: "", selected: first, createdAt: Date.now() });
    }
    P.aform = null; show(); X.toast("Address saved.");
  } catch (e) { f.busy = false; f.err = "Could not save the address. Please check your internet and try again."; show(); }
}
async function deleteAddress(id) {
  const was = X.S.addresses.find((a) => a.id === id);
  try {
    await deleteDoc(doc(db, "users", auth.currentUser.uid, "addresses", id)); P.delArm = "";
    const rest = X.S.addresses.filter((a) => a.id !== id);
    if (was && was.selected && rest.length) await updateDoc(doc(db, "users", auth.currentUser.uid, "addresses", rest[0].id), { selected: true }); // keep one default
    show();
  } catch (e) { X.showDialog("Could not delete", "We could not delete this address. Please try again."); }
}
async function deleteAccount() {
  if (P.busy || !P.understand) return;
  P.busy = true; P.err = ""; show();
  try {
    await httpsCallable(functions, "deleteMyAccount")();
    P.busy = false; P.done = true; P.confirm = false; window.scrollTo(0, 0); show();
    setTimeout(async () => { try { await signOut(auth); } finally { location.replace("/login/"); } }, 2500);
  } catch (e) {
    P.busy = false; P.confirm = false;
    const code = String((e && e.code) || ""), msg = String((e && e.message) || "");
    P.err = /failed-precondition/.test(code) && msg ? msg : "We could not delete your account. Please check your internet and try again.";
    show();
  }
}

export function initProfile(ctx) {
  X = ctx;
  const main = X.$("main");
  main.addEventListener("click", (e) => {
    if (!routeName()) return;
    const hit = (s) => e.target.closest(s);
    let el;
    if ((el = hit("[data-pf-go]"))) { location.hash = el.dataset.pfGo; return; }
    if (hit("[data-pf-logout]")) { signOut(auth).finally(() => location.replace("/login/")); return; }
    if (hit("[data-pf-edit]")) { const p = X.S.profile || {}; P.edit = { name: p.name || "", email: p.email || "", villageId: p.villageId && p.villageId !== "unlisted" ? p.villageId : "", err: "", busy: false }; show(); return; }
    if (hit("[data-pf-ecancel]")) { P.edit = null; show(); return; }
    if (hit("[data-pf-esave]")) return void saveDetails();
    if ((el = hit("[data-pf-def]"))) return void makeDefault(el.dataset.pfDef);
    if (hit("[data-pf-anew]")) { P.aform = { id: "", label: "Home", line1: "", area: "", pincode: "", err: "", busy: false }; P.delArm = ""; show(); return; }
    if ((el = hit("[data-pf-aedit]"))) { const a = X.S.addresses.find((x) => x.id === el.dataset.pfAedit); if (a) { P.aform = { id: a.id, label: a.label || "Home", line1: a.line1 || "", area: a.area || "", pincode: a.pincode || "", err: "", busy: false }; P.delArm = ""; show(); } return; }
    if ((el = hit("[data-pf-adel]"))) { const id = el.dataset.pfAdel; if (P.delArm === id) return void deleteAddress(id); P.delArm = id; show(); return; }
    if ((el = hit("[data-pf-label]"))) { P.aform.label = el.dataset.pfLabel; show(); return; }
    if (hit("[data-pf-acancel]")) { P.aform = null; show(); return; }
    if (hit("[data-pf-asave]")) return void saveAddress();
    if (hit("[data-pf-del]")) { if (P.understand) { P.confirm = true; P.err = ""; show(); } return; }
    if (hit("[data-pf-dno]")) { P.confirm = false; show(); return; }
    if (hit("[data-pf-dyes]")) return void deleteAccount();
  });
  main.addEventListener("input", (e) => {
    const t = e.target; if (!routeName() || !t.dataset) return;
    if (t.dataset.pfE && P.edit) P.edit[t.dataset.pfE] = t.value;
    else if (t.dataset.pfA && P.aform) P.aform[t.dataset.pfA] = t.value;
  });
  main.addEventListener("change", (e) => {
    const t = e.target; if (!routeName() || !t.dataset) return;
    if (t.dataset.pfE === "villageId" && P.edit) P.edit.villageId = t.value;
    if (t.hasAttribute("data-pf-photo") && P.edit && t.files && t.files[0]) {
      const picked = t.files[0];
      if (!/^image\//.test(picked.type) || picked.size > 15 * 1024 * 1024) { P.edit.err = "Please choose a photo (up to 15 MB)."; show(); return; }
      if (P.edit.preview) URL.revokeObjectURL(P.edit.preview);
      P.edit.photo = picked; P.edit.preview = URL.createObjectURL(picked); P.edit.err = ""; show(); return;
    }
    if (t.hasAttribute("data-pf-und")) { P.understand = t.checked; if (!t.checked) P.confirm = false; show(); }
  });
  window.addEventListener("hashchange", () => { P.edit = null; P.aform = null; P.delArm = ""; P.confirm = false; P.err = ""; if (routeName() !== "privacy") P.understand = false; });
}
