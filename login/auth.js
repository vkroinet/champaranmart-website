// Shared helpers of the customer pages (create account, set / forgot password). The rules and the texts are the ones of the
// Android app (PasswordAuthRepository.kt, CreateAccountViewModel.kt, ResetPasswordViewModel.kt, VillagePicker.kt).
import { functions, httpsCallable } from "/admin/js/fb.js";

export const $ = (id) => document.getElementById(id);

export const MSG = {
  phone: "Enter a valid 10-digit mobile number",
  email: "Enter a valid email address",
  password: "Password must be at least 6 characters",
  phoneRegistered: "This mobile number already has an account",
  emailInUse: "This email is already used by another account",
  noAccount: "No account found for this mobile number",
  mismatch: "The name or village does not match your account",
  tooMany: "Too many attempts, please try again after some time",
  wrong: "Wrong mobile number, email or password",
  session: "Your session has expired. Please try again",
  staff: "Admin and delivery staff must use the staff login",
  network: "Network error, please check your connection",
  generic: "Something went wrong. Please try again."
};

export const isEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
// An Indian mobile: 10 digits starting 6-9, not one repeated digit.
export const plausibleMobile = (d) => /^[6-9]\d{9}$/.test(d) && new Set(d).size > 1;
export const isValidName = (n) => /^[\p{L}\p{M} ]*$/u.test(n);

export function say(el, text, ok) {
  el.textContent = text;
  el.className = "msg" + (ok ? " ok" : "");
}

/** Turns whatever a server call or a sign-in threw into one of the texts above. */
export function errorText(e) {
  const code = (e && e.code) || "";
  const m = (e && e.message) || "";
  const map = {
    PHONE_INVALID: MSG.phone, EMAIL_INVALID: MSG.email, PASSWORD_LENGTH: MSG.password, PHONE_REGISTERED: MSG.phoneRegistered,
    EMAIL_IN_USE: MSG.emailInUse, NO_ACCOUNT: MSG.noAccount, DETAILS_MISMATCH: MSG.mismatch, TOO_MANY_ATTEMPTS: MSG.tooMany,
    NOT_A_CUSTOMER: MSG.staff, ALREADY_SET: MSG.session
  };
  if (map[m]) return map[m];
  if (code === "auth/network-request-failed" || code === "functions/unavailable" || code === "functions/deadline-exceeded") return MSG.network;
  if (code === "auth/too-many-requests") return MSG.tooMany;
  if (code.startsWith("auth/")) return MSG.wrong;
  if (code === "functions/internal" && !navigator.onLine) return MSG.network;
  return MSG.generic;
}

/** The name: letters of any language and single spaces only, no space at the start, 50 characters at most. */
export function bindName(input) {
  input.maxLength = 50;
  input.addEventListener("input", () => {
    const cleaned = input.value.replace(/[^\p{L}\p{M} ]/gu, "").replace(/ {2,}/g, " ").replace(/^ /, "");
    if (cleaned !== input.value) input.value = cleaned;
  });
}

/** The mobile: digits only, 10 at most; a pasted "+91 98765 43210" (or one with a leading 0) becomes 9876543210. */
export function bindMobile(input) {
  const fix = (raw) => {
    let d = String(raw).replace(/\D/g, "");
    if (d.length > 10) {
      if (d.startsWith("91") && d.length - 2 >= 10) d = d.slice(2);
      else if (d.startsWith("0")) d = d.slice(1);
    }
    return d.slice(0, 10);
  };
  input.addEventListener("input", () => { const v = fix(input.value); if (v !== input.value) input.value = v; });
  input.addEventListener("paste", (ev) => {
    ev.preventDefault();
    const text = (ev.clipboardData || window.clipboardData).getData("text");
    input.value = fix(text);
    input.dispatchEvent(new Event("input"));
  });
}

export function bindEye(button, input) {
  button.onclick = () => {
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    button.textContent = show ? "Hide" : "Show";
    button.setAttribute("aria-label", show ? "Hide password" : "Show password");
  };
}

/**
 * The village field: pick from the shop's list or "Other village" and type the name. The list comes through the server
 * (customerListVillages) because nobody is signed in on these pages.
 */
export function villagePicker(select, otherWrap, otherInput, note) {
  const OTHER = "__other";
  let listed = [];
  const fill = () => {
    const keep = select.value;
    select.innerHTML = "";
    const first = document.createElement("option");
    first.value = ""; first.textContent = "Select your village"; first.disabled = true; first.selected = true;
    select.appendChild(first);
    listed.forEach((v) => { const o = document.createElement("option"); o.value = v.id; o.textContent = v.name; select.appendChild(o); });
    const other = document.createElement("option");
    other.value = OTHER; other.textContent = "Other village";
    select.appendChild(other);
    if ([...select.options].some((o) => o.value === keep)) select.value = keep;
  };
  fill();
  select.addEventListener("change", () => { otherWrap.hidden = select.value !== OTHER; if (!otherWrap.hidden) otherInput.focus(); });
  httpsCallable(functions, "customerListVillages")()
    .then((r) => { listed = (r.data && r.data.villages) || []; fill(); })
    .catch(() => { if (note) note.textContent = "The village list could not be loaded. Check your connection and refresh the page."; });
  return {
    /** True once anything (a listed village or "Other village") has been picked. */
    get chosen() { return select.value !== ""; },
    /** The listed village picked ({id, name}); null for "Other village" or nothing yet. */
    get selected() { return listed.find((v) => v.id === select.value) || null; },
    get otherName() { return otherInput.value.trim(); }
  };
}
