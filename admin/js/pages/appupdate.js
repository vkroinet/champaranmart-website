import { db, doc, onSnapshot, setDoc, collection } from "../fb.js";
import { $, esc, toast, errMsg, busy, confirmBox } from "../ui.js";

// settings/appUpdate: the admin's control for forcing an app update. Same fields as the app (AppUpdateSettings.kt).
// Everything is OFF until the admin switches it on: with no document, or with both switches OFF, nobody is blocked.
//
// Two switches on purpose: forceEnabled = "everybody" (every app version since 1.8 reads it) and villageForceEnabled =
// "only these villages" (only apps from version 2.6 on know villages; older apps are never blocked by it). Only one of
// the two is ON at a time; scope and villageIds are remembered even while the force is OFF.
const ref = () => doc(db, "settings", "appUpdate");

export function render(view) {
  let filled = false;
  let villages = [];
  let gotVillages = false;
  let picked = new Set();
  let scope = "all";

  view.innerHTML = `
    <div class="ph"><h1>App update</h1></div>
    <p class="hint" style="margin:-8px 0 16px;max-width:640px">Make customers update the app when you choose. It is OFF until you switch it on. Turn it on only after the new version is live on Google Play. It works for app versions that already include this feature (from version code 8).</p>
    <div id="body"><div class="loading">Loading…</div></div>`;

  const chosen = () => villages.filter((v) => picked.has(v.id));

  function draw(s) {
    const villageScope = s.forceEnabled === true ? false : s.villageForceEnabled === true || s.scope === "villages";
    scope = villageScope ? "villages" : "all";
    picked = new Set(Array.isArray(s.villageIds) ? s.villageIds : []);
    const on = s.forceEnabled === true || s.villageForceEnabled === true;
    $("#body", view).innerHTML = `
      <div class="card" style="max-width:640px;margin-bottom:16px">
        <label class="chk" style="margin-bottom:6px"><span class="sw"><input type="checkbox" id="u-on" ${on ? "checked" : ""}><span></span></span><b id="u-label"></b></label>
        <p class="hint" style="margin:0 0 14px">While it is OFF nobody is ever blocked, whatever the numbers below say.</p>
        <div class="field"><label class="f">Who must update?</label>
          <label class="chk" style="font-weight:500;margin-bottom:6px"><input type="radio" name="scope" value="all" ${villageScope ? "" : "checked"}> All villages</label>
          <label class="chk" style="font-weight:500"><input type="radio" name="scope" value="villages" ${villageScope ? "checked" : ""}> Only selected villages</label>
          <div id="vbox" style="display:${villageScope ? "block" : "none"};margin-top:10px">
            <div style="display:flex;gap:8px;margin-bottom:6px"><button class="btn ghost sm" type="button" id="v-all">Select all</button><button class="btn ghost sm" type="button" id="v-none">Clear all</button></div>
            <div id="vlist" style="max-height:240px;overflow:auto;border:1px solid var(--border);border-radius:12px;padding:6px 12px"></div>
          </div>
        </div>
        <div class="grid2">
          <div class="field"><label class="f" for="u-min">Oldest version code allowed</label><input class="in" id="u-min" inputmode="numeric" value="${s.minVersionCode > 0 ? esc(s.minVersionCode) : ""}" placeholder="e.g. 8"></div>
          <div class="field"><label class="f" for="u-latest">Newest version code on Google Play</label><input class="in" id="u-latest" inputmode="numeric" value="${s.latestVersionCode > 0 ? esc(s.latestVersionCode) : ""}" placeholder="e.g. 8"></div>
        </div>
        <div class="field"><label class="f" for="u-msg">Message for customers (optional)</label><textarea class="in" id="u-msg" rows="2" maxlength="160" placeholder="A new version of Champaran Mart is ready. Please update to keep ordering.">${esc(s.message || "")}</textarea></div>
      </div>
      <div class="card" style="max-width:640px;margin-bottom:16px;background:var(--surface)">
        <div class="hint" style="margin:0 0 6px;font-weight:700">What will happen</div>
        <div id="preview" style="white-space:pre-line;font-size:14px"></div>
      </div>
      <p class="err-line" id="uerr" role="alert"></p>
      <button class="btn" id="save" type="button"><i class="ti ti-device-floppy"></i> Save</button>`;
    drawVillages();
    renderPreview();
  }

  function drawVillages() {
    const box = $("#vlist", view);
    if (!box) return;
    if (!gotVillages) {
      box.innerHTML = '<div class="hint" style="padding:8px 0">Loading villages…</div>';
      return;
    }
    box.innerHTML = villages.length
      ? villages
          .map((v) => `<label class="chk" style="font-weight:500;padding:5px 0"><input type="checkbox" data-v="${esc(v.id)}" ${picked.has(v.id) ? "checked" : ""}> ${esc(v.name)}${v.active === false ? ' <span class="hint" style="margin:0">(not allowed)</span>' : ""}</label>`)
          .join("")
      : '<div class="hint" style="padding:8px 0">No villages yet.</div>';
  }

  const num = (id) => {
    const t = ($(id, view).value || "").trim();
    return t === "" ? 0 : Number(t);
  };

  function renderPreview() {
    if (!$("#u-on", view)) return;
    const on = $("#u-on", view).checked;
    const min = num("#u-min"), latest = num("#u-latest");
    $("#u-label", view).textContent = on ? "Force update is ON" : "Force update is OFF";
    $("#vbox", view).style.display = scope === "villages" ? "block" : "none";
    const names = chosen().map((v) => v.name);
    const lines = [];
    if (!on) lines.push("Force update is OFF: nobody is blocked.");
    else if (!(min > 0)) lines.push("Enter the oldest version code that may still use the app.");
    else if (scope === "villages") {
      if (!names.length) lines.push("Choose the villages this update is forced for.");
      else {
        lines.push(`Customers of ${names.join(", ")} with an app below version code ${min} show "Update required" and cannot use the app until they update. Everyone else, and anyone not signed in yet, is not blocked.`);
        lines.push("Apps older than version 2.6 (code 16) do not know about villages, so this never blocks them.");
      }
    } else lines.push(`Apps with a version code below ${min} show "Update required" and cannot be used until they update.`);
    if (latest > 0) lines.push(`Apps below ${latest} are also offered a skippable "Update available" message.`);
    $("#preview", view).textContent = lines.join("\n");
  }

  view.addEventListener("input", (e) => {
    if (e.target.matches("#u-min, #u-latest")) renderPreview();
  });
  view.addEventListener("change", (e) => {
    if (e.target.matches("#u-on")) renderPreview();
    if (e.target.matches('input[name="scope"]')) {
      scope = e.target.value;
      renderPreview();
    }
    const cb = e.target.closest("[data-v]");
    if (cb) {
      if (cb.checked) picked.add(cb.dataset.v);
      else picked.delete(cb.dataset.v);
      renderPreview();
    }
  });

  view.addEventListener("click", (e) => {
    if (e.target.closest("#v-all")) {
      picked = new Set(villages.map((v) => v.id));
      drawVillages();
      return renderPreview();
    }
    if (e.target.closest("#v-none")) {
      picked = new Set();
      drawVillages();
      return renderPreview();
    }
    const btn = e.target.closest("#save");
    if (!btn) return;
    busy(btn, async () => {
      const err = $("#uerr", view);
      err.textContent = "";
      const on = $("#u-on", view).checked;
      const min = num("#u-min"), latest = num("#u-latest");
      const message = ($("#u-msg", view).value || "").trim();
      const someVillages = scope === "villages";
      const villageIds = chosen().map((v) => v.id);
      if ([min, latest].some((n) => isNaN(n) || n < 0 || !Number.isInteger(n))) {
        err.textContent = "Version codes must be whole numbers (for example 8).";
        return;
      }
      if (on && !(min > 0)) {
        err.textContent = "Enter the oldest version code allowed before switching it on.";
        return;
      }
      if (on && latest > 0 && min > latest) {
        err.textContent = "The oldest version cannot be higher than the newest version.";
        return;
      }
      if (on && someVillages && !villageIds.length) {
        err.textContent = "Choose at least one village first.";
        return;
      }
      if (on) {
        const text = someVillages
          ? `Customers of ${chosen().map((v) => v.name).join(", ")} whose app is older than version code ${min} will be blocked until they update from Google Play. Be sure the new version is already live there.`
          : `Every customer whose app is older than version code ${min} will be blocked until they update from Google Play. Be sure the new version is already live there.`;
        const ok = await confirmBox(text, { okText: "Yes, force it", danger: true });
        if (!ok) return;
      }
      try {
        // Only one switch is ever ON. "Everybody" keeps the original switch, so every old app still obeys it.
        await setDoc(ref(), {
          forceEnabled: on && !someVillages,
          minVersionCode: min,
          latestVersionCode: latest,
          message,
          scope: someVillages ? "villages" : "all",
          villageForceEnabled: on && someVillages,
          villageIds,
          updatedAt: Date.now()
        });
        toast(on ? "Saved. Force update is ON." : "Saved. Force update is OFF.");
      } catch (e2) {
        err.textContent = errMsg(e2);
      }
    });
  });

  // Fill the form once; later live updates must not overwrite what the admin is typing.
  const unsubs = [
    onSnapshot(
      ref(),
      (s) => {
        if (filled) return;
        filled = true;
        draw(s.exists() ? s.data() : {});
      },
      (err) => {
        $("#body", view).innerHTML = `<div class="empty"><i class="ti ti-alert-triangle"></i>${esc(errMsg(err))}</div>`;
      }
    ),
    onSnapshot(
      collection(db, "villages"),
      (s) => {
        gotVillages = true;
        villages = s.docs.map((d) => ({ ...d.data(), id: d.id })).sort((a, b) => String(a.name).localeCompare(String(b.name)));
        drawVillages();
        renderPreview();
      },
      () => {}
    )
  ];
  return () => unsubs.forEach((u) => u());
}
