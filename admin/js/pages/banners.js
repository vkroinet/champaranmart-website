import { db, storage, collection, onSnapshot, doc, setDoc, updateDoc, deleteDoc, writeBatch, storageRef, uploadBytes, getDownloadURL, deleteObject } from "../fb.js";
import { $, $$, esc, modal, confirmBox, toast, errMsg, busy } from "../ui.js";

// The single moving line of text under the Home banner. Firestore: settings/homeStrip { enabled, text, speed }. No document
// means ON with the default text at normal speed. The app reads it live, so a change shows to customers at once.
const STRIP_DEFAULT = "Hot deals today · Limited stock · Order now";
const STRIP_SPEEDS = [["slow", "Slow"], ["normal", "Normal"], ["fast", "Fast"]];
const STRIP_BASE_SECS = { slow: 18, normal: 10, fast: 6 }; // seconds for the preview to cross, per speed
const stripRef = () => doc(db, "settings", "homeStrip");

const HERO = "hero";
const SECONDARY = "secondary";
const ASPECT = 2.2; // width : height, same as the app (BANNER_ASPECT_RATIO)
const OUT_W = 1320;
const OUT_H = Math.round(OUT_W / ASPECT);
const CAT_TOP = "category_top";
const CAT_BOTTOM = "category_bottom";
const isCat = (p) => p === CAT_TOP || p === CAT_BOTTOM;
const PLACEMENTS = [
  [HERO, "Main banners", "Top of the Home page, under the search bar"],
  [SECONDARY, "Ad banners", "Second carousel further down the Home page"],
  [CAT_TOP, "Category pages: top", "Above the products on a category's page. Customers swipe through them, and they scroll away with the products."],
  [CAT_BOTTOM, "Category pages: bottom", "Below the products on a category's page. Same swipe, scrolls with the products."]
];

const uid = () => (crypto.randomUUID ? crypto.randomUUID() : "b" + Date.now() + Math.random().toString(16).slice(2));
const isOurs = (url) => typeof url === "string" && url.includes("/o/banners%2F");

/** Centre-crops the picked photo to the banner shape and returns a JPEG blob. */
function cropToBanner(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const w = img.naturalWidth, h = img.naturalHeight;
      let sw = w, sh = w / ASPECT;
      if (sh > h) {
        sh = h;
        sw = h * ASPECT;
      }
      const sx = (w - sw) / 2, sy = (h - sh) / 2;
      const c = document.createElement("canvas");
      const scale = Math.min(1, OUT_W / sw);
      c.width = Math.round(sw * scale);
      c.height = Math.round(sh * scale);
      c.getContext("2d").drawImage(img, sx, sy, sw, sh, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      c.toBlob((b) => (b ? resolve(b) : reject(new Error("Could not read this photo."))), "image/jpeg", 0.88);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Could not read this photo. Please choose a JPG or PNG."));
    };
    img.src = url;
  });
}

export function render(view) {
  let banners = [];
  let categories = []; // for the "category page" banners: which category's page the banner is on
  let got = false;

  view.innerHTML = `
    <div class="ph"><h1>Banners</h1><div class="sp"></div><button class="btn" id="add" type="button"><i class="ti ti-plus"></i> New banner</button></div>
    <p class="hint" style="margin:-8px 0 16px;max-width:640px">Banners rotate on the Home page of the app, and can also sit on a category's page (above or below its products). Use a wide photo, about ${OUT_W} × ${OUT_H} px. Other shapes are cropped from the centre.</p>
    <div id="strip"></div>
    <div id="body"><div class="loading">Loading banners…</div></div>`;

  // ---- Moving text strip card ----
  let strip = { enabled: true, text: STRIP_DEFAULT, speed: "normal" };
  let stripGot = false;
  let stripEditing = false; // while the admin types, an incoming snapshot must not overwrite the box

  function stripPreview(text, speed) {
    const t = (text || "").replace(/\s+/g, " ").trim();
    const el = $("#sp-trk", view);
    if (!el) return;
    if (!t) {
      el.innerHTML = "";
      return;
    }
    const one = `<span>${esc(t)}</span><i class="ti ti-flame" aria-hidden="true"></i>`;
    const four = one.repeat(4);
    el.innerHTML = four + four;
    el.style.animationDuration = (STRIP_BASE_SECS[speed] || 10) * Math.max(1, Math.min(3, t.length / 30)) + "s";
  }

  function drawStrip() {
    if (!stripGot) return;
    const box = $("#strip", view);
    const status = !strip.enabled ? "OFF: hidden from customers" : strip.text.trim() ? "ON: customers can see it" : "ON, but no text: not shown to customers";
    if (!$("#sp-text", view)) {
      box.innerHTML = `
        <div class="card" style="max-width:640px;margin:0 0 18px">
          <div style="display:flex;align-items:center;gap:12px">
            <div style="flex:1;min-width:0"><h2 style="font-size:17px;margin:0">Moving text strip</h2>
              <div class="hint" style="margin:2px 0 0">One line of moving text just under the Home banner in the app.</div></div>
            <label class="sw" title="Show the strip in the app"><input type="checkbox" id="sp-on" aria-label="Show the moving strip in the app"><span></span></label>
          </div>
          <div class="field" style="margin-top:14px"><label class="f" for="sp-text">Text on the strip</label>
            <input class="in" id="sp-text" maxlength="120" placeholder="${esc(STRIP_DEFAULT)}"></div>
          <div class="field"><label class="f">Speed</label>
            <div class="chips" id="sp-speed">${STRIP_SPEEDS.map(([k, t]) => `<button type="button" class="chip" data-speed="${k}">${t}</button>`).join("")}</div></div>
          <div class="field"><label class="f">Preview</label>
            <div class="strip-prev"><div class="strip-trk" id="sp-trk"></div></div></div>
          <div class="hint" id="sp-status" style="margin:6px 0 10px"></div>
          <button class="btn" id="sp-save" type="button"><i class="ti ti-device-floppy"></i> Save text and speed</button>
        </div>`;
    }
    $("#sp-on", view).checked = strip.enabled;
    if (!stripEditing) {
      $("#sp-text", view).value = strip.text;
      $$("#sp-speed .chip", view).forEach((c) => c.classList.toggle("on", c.dataset.speed === strip.speed));
      stripPreview(strip.text, strip.speed);
    }
    $("#sp-status", view).textContent = "Status: " + status;
  }

  const pickedSpeed = () => (($("#sp-speed .chip.on", view) || {}).dataset || {}).speed || "normal";

  view.addEventListener("input", (e) => {
    if (!e.target.matches("#sp-text")) return;
    stripEditing = true;
    stripPreview(e.target.value, pickedSpeed());
  });
  view.addEventListener("click", async (e) => {
    const sp = e.target.closest("#sp-speed [data-speed]");
    if (sp) {
      stripEditing = true;
      $$("#sp-speed .chip", view).forEach((c) => c.classList.toggle("on", c === sp));
      stripPreview($("#sp-text", view).value, sp.dataset.speed);
      return;
    }
    const save = e.target.closest("#sp-save");
    if (save) {
      const text = $("#sp-text", view).value.replace(/\s+/g, " ").trim().slice(0, 120);
      if (!text) return toast("Enter the text for the strip", "err");
      await busy(save, async () => {
        try {
          await setDoc(stripRef(), { text, speed: pickedSpeed() }, { merge: true });
          stripEditing = false;
          toast("Strip saved");
        } catch (err) {
          toast(errMsg(err), "err");
        }
      });
    }
  });
  view.addEventListener("change", async (e) => {
    if (!e.target.matches("#sp-on")) return;
    const t = e.target;
    try {
      await setDoc(stripRef(), { enabled: t.checked }, { merge: true });
      toast(t.checked ? "Moving strip is ON" : "Moving strip is OFF");
    } catch (err) {
      t.checked = !t.checked;
      toast(errMsg(err), "err");
    }
  });
  const unsubStrip = onSnapshot(
    stripRef(),
    (s) => {
      const d = s.exists() ? s.data() : {};
      strip = {
        enabled: d.enabled !== false,
        text: typeof d.text === "string" ? d.text : STRIP_DEFAULT,
        speed: ["slow", "normal", "fast"].includes(d.speed) ? d.speed : "normal"
      };
      stripGot = true;
      drawStrip();
    },
    () => {
      $("#strip", view).innerHTML = "";
    }
  );

  const label = (b, i) => b.title || `Banner ${i + 1}`;
  // A category banner says which category it is on (the name saved with it, else looked up by id).
  const catNameOf = (b) => b.categoryName || (categories.find((c) => c.id === b.categoryId) || {}).name || "";
  const whereOf = (b) => (isCat(b.placement) ? `Category: ${catNameOf(b) || "(none chosen)"}` : "");
  // Where a tap leads: the linked category's name (saved with the banner, else looked up by id), or nothing.
  const linkOf = (b) => {
    if (!b.linkCategoryId) return "";
    const n = b.linkCategoryName || (categories.find((c) => c.id === b.linkCategoryId) || {}).name || "";
    return `Opens: ${n || "a category"}`;
  };

  function draw() {
    if (!got) return;
    const body = $("#body", view);
    if (!banners.length) {
      body.innerHTML = `<div class="empty"><i class="ti ti-photo"></i>No banners yet. Add your first banner.</div>`;
      return;
    }
    body.innerHTML = PLACEMENTS.map(([key, title, sub]) => {
      const list = banners.filter((b) => (b.placement || HERO) === key);
      return `<h2 style="font-size:17px;margin:18px 0 2px">${esc(title)}</h2><p class="hint" style="margin:0 0 10px">${esc(sub)}</p>
        <div class="list">${
          list.length
            ? list
                .map(
                  (b, i) => `<div class="row-card" data-id="${esc(b.id)}" data-place="${key}" tabindex="0" role="button" style="grid-template-columns:auto auto 1fr auto">
          <span class="dragh" draggable="true" title="Drag to change the order" aria-label="Drag to change the order" style="cursor:grab;color:var(--muted);font-size:20px;padding:6px 2px;touch-action:none"><i class="ti ti-grip-vertical"></i></span>
          ${b.imageUrl ? `<img class="thumb" style="width:110px;height:50px;object-fit:cover" src="${esc(b.imageUrl)}" alt="" loading="lazy">` : `<div class="thumb ph" style="width:110px;height:50px"><i class="ti ti-photo"></i></div>`}
          <div><div class="t">${esc(label(b, i))}</div><div class="s">${esc(b.subtitle || whereOf(b))}${b.active === false ? (b.subtitle || whereOf(b) ? " · " : "") + "Hidden in the app" : ""}</div>${
            linkOf(b) ? `<div class="s" style="color:var(--brand);font-weight:600">${esc(linkOf(b))}</div>` : ""
          }</div>
          <div class="r"><button class="btn ghost sm" type="button" data-mv="${esc(b.id)}" data-dir="-1" title="Move earlier" aria-label="Move earlier" ${i === 0 ? "disabled" : ""}><i class="ti ti-arrow-up"></i></button>
            <button class="btn ghost sm" type="button" data-mv="${esc(b.id)}" data-dir="1" title="Move later" aria-label="Move later" ${i === list.length - 1 ? "disabled" : ""}><i class="ti ti-arrow-down"></i></button>
            <label class="sw" title="Show in the app"><input type="checkbox" data-sw="${esc(b.id)}" ${b.active !== false ? "checked" : ""} aria-label="Show this banner in the app"><span></span></label></div></div>`
                )
                .join("")
            : '<div class="hint" style="padding:8px 0">No banners here.</div>'
        }</div>`;
    }).join("");
  }

  function openForm(existing) {
    const b = existing ? { ...existing } : { title: "", subtitle: "", imageUrl: "", placement: HERO, active: true };
    let blob = null; // cropped replacement photo
    let blobUrl = "";
    const m = modal({ title: existing ? "Edit banner" : "New banner", onClose: () => blobUrl && URL.revokeObjectURL(blobUrl) });
    m.body.innerHTML = `
      <div class="field"><label class="f">Photo *</label>
        <div id="prev" style="width:100%;aspect-ratio:${ASPECT};border-radius:12px;background:var(--surface);overflow:hidden;display:grid;place-items:center;color:var(--muted)"></div>
        <input type="file" id="file" accept="image/*" hidden>
        <button class="btn ghost sm" type="button" id="pick" style="margin-top:8px"><i class="ti ti-photo-plus"></i> Choose photo</button></div>
      <div class="field"><label class="f" for="b-title">Title (optional)</label><input class="in" id="b-title" value="${esc(b.title)}" maxlength="80"></div>
      <div class="field"><label class="f" for="b-sub">Subtitle (optional)</label><input class="in" id="b-sub" value="${esc(b.subtitle)}" maxlength="120"></div>
      <div class="field"><label class="f" for="b-place">Show in</label>
        <select class="in" id="b-place">${PLACEMENTS.map(([k, t]) => `<option value="${k}" ${(b.placement || HERO) === k ? "selected" : ""}>${esc(t)}</option>`).join("")}</select></div>
      <div class="field" id="b-catfield" ${isCat(b.placement) ? "" : "hidden"}><label class="f" for="b-cat">Which category? *</label>
        <select class="in" id="b-cat"><option value="">Choose a category…</option>${categories
          .filter((c) => c.active !== false || c.id === b.categoryId)
          .map((c) => `<option value="${esc(c.id)}" ${b.categoryId === c.id ? "selected" : ""}>${esc(c.name || "Category")}</option>`)
          .join("")}</select>
        <p class="hint" style="margin:6px 0 0">The banner appears only on this category's page. Customers swipe through all the banners you add for it.</p></div>
      <div class="field"><label class="f" for="b-link">Opens category when tapped (optional)</label>
        <select class="in" id="b-link"><option value="">No category (show the image)</option>${categories
          .filter((c) => c.active !== false || c.id === b.linkCategoryId)
          .map((c) => `<option value="${esc(c.id)}" ${b.linkCategoryId === c.id ? "selected" : ""}>${esc(c.name || "Category")}</option>`)
          .join("")}</select>
        <p class="hint" style="margin:6px 0 0">When a customer taps this banner, the app opens this category. With no category, the banner opens full screen as before.</p></div>
      <p class="err-line" id="berr" role="alert"></p>`;
    // The category list is only needed for the two "category page" choices.
    $("#b-place", m.body).onchange = (e) => {
      $("#b-catfield", m.body).hidden = !isCat(e.target.value);
    };
    m.footer.innerHTML = `
      ${existing ? '<button class="btn ghost" type="button" id="del" style="color:var(--err);margin-right:auto"><i class="ti ti-trash"></i> Delete</button>' : ""}
      <button class="btn ghost" type="button" id="cancel">Close</button>
      <button class="btn" type="button" id="save">Save</button>`;

    const drawPrev = () => {
      const src = blobUrl || b.imageUrl;
      $("#prev", m.body).innerHTML = src ? `<img src="${esc(src)}" alt="" style="width:100%;height:100%;object-fit:cover">` : '<span class="hint">No photo yet.</span>';
    };
    drawPrev();
    $("#pick", m.body).onclick = () => $("#file", m.body).click();
    $("#file", m.body).onchange = async (e) => {
      const f = e.target.files[0];
      if (!f) return;
      if (f.size > 15 * 1024 * 1024) return toast("Photo must be under 15 MB", "err");
      try {
        blob = await cropToBanner(f);
        if (blobUrl) URL.revokeObjectURL(blobUrl);
        blobUrl = URL.createObjectURL(blob);
        drawPrev();
      } catch (err) {
        toast(err.message || "Could not read this photo.", "err");
      }
    };
    $("#cancel", m.footer).onclick = m.close;

    const del = $("#del", m.footer);
    if (del)
      del.onclick = async () => {
        if (!(await confirmBox("Delete this banner?", { okText: "Yes, delete", danger: true }))) return;
        try {
          await deleteDoc(doc(db, "banners", existing.id));
          if (isOurs(existing.imageUrl)) deleteObject(storageRef(storage, existing.imageUrl)).catch(() => {});
          toast("Banner deleted");
          m.close();
        } catch (e) {
          toast(errMsg(e), "err");
        }
      };

    const save = $("#save", m.footer);
    save.onclick = () =>
      busy(save, async () => {
        const err = $("#berr", m.body);
        err.textContent = "";
        if (!blob && !b.imageUrl) {
          err.textContent = "Please choose a banner photo.";
          return;
        }
        const place = $("#b-place", m.body).value;
        const catId = isCat(place) ? $("#b-cat", m.body).value : "";
        if (isCat(place) && !catId) {
          err.textContent = "Please choose a category for this banner.";
          return;
        }
        const catName = catId ? (categories.find((c) => c.id === catId) || {}).name || "" : "";
        // The category a tap on this banner opens ("" = none: the banner just opens full screen).
        const linkId = $("#b-link", m.body).value;
        const linkName = linkId ? (categories.find((c) => c.id === linkId) || {}).name || "" : "";
        try {
          let url = b.imageUrl;
          if (blob) {
            const ref = storageRef(storage, `banners/${uid()}.jpg`);
            await uploadBytes(ref, blob, { contentType: "image/jpeg" });
            url = await getDownloadURL(ref);
          }
          const ref = existing ? doc(db, "banners", existing.id) : doc(collection(db, "banners"));
          const data = {
            id: ref.id,
            title: $("#b-title", m.body).value.trim(),
            subtitle: $("#b-sub", m.body).value.trim(),
            imageUrl: url,
            placement: place,
            // Only a category-page banner has a category; a banner moved back to Home gets it cleared.
            categoryId: catId,
            categoryName: catName,
            linkCategoryId: linkId,
            linkCategoryName: linkName
          };
          if (!existing) Object.assign(data, { bgColorHex: "#E63946", active: true, order: Date.now() });
          await setDoc(ref, data, { merge: true });
          if (blob && existing && isOurs(existing.imageUrl) && existing.imageUrl !== url) deleteObject(storageRef(storage, existing.imageUrl)).catch(() => {});
          toast(existing ? "Banner updated" : "Banner added");
          m.close();
        } catch (e) {
          err.textContent = errMsg(e);
        }
      });
  }

  /** Moves one banner to a new place inside its group (Main / Ad) and saves the new order numbers. */
  async function reorder(placement, fromId, toId, after) {
    const list = banners.filter((b) => (b.placement || HERO) === placement);
    const from = list.findIndex((b) => b.id === fromId);
    if (from < 0) return;
    const [moved] = list.splice(from, 1);
    let to = toId ? list.findIndex((b) => b.id === toId) : list.length;
    if (to < 0) to = list.length;
    if (toId && after) to += 1;
    list.splice(to, 0, moved);
    const batch = writeBatch(db);
    let changes = 0;
    list.forEach((b, i) => {
      if (b.order !== i) {
        batch.update(doc(db, "banners", b.id), { order: i });
        b.order = i;
        changes++;
      }
    });
    banners.sort((a, b) => (a.order || 0) - (b.order || 0));
    draw();
    if (!changes) return;
    try {
      await batch.commit();
      toast("Banner order saved");
    } catch (err) {
      toast(errMsg(err), "err");
    }
  }

  // Drag by the handle (computer) ...
  let dragId = null;
  view.addEventListener("dragstart", (e) => {
    const h = e.target.closest && e.target.closest(".dragh");
    if (!h) return;
    const row = h.closest(".row-card");
    dragId = row.dataset.id;
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", dragId);
    if (e.dataTransfer.setDragImage) e.dataTransfer.setDragImage(row, 20, 20);
    row.style.opacity = "0.5";
  });
  view.addEventListener("dragend", () => {
    dragId = null;
    $$(".row-card", view).forEach((r) => {
      r.style.opacity = "";
      r.style.boxShadow = "";
    });
  });
  view.addEventListener("dragover", (e) => {
    const row = e.target.closest && e.target.closest(".row-card[data-id]");
    if (!dragId || !row) return;
    const from = banners.find((b) => b.id === dragId);
    if (!from || (from.placement || HERO) !== row.dataset.place) return; // only inside the same group
    e.preventDefault();
    const r = row.getBoundingClientRect();
    const after = e.clientY > r.top + r.height / 2;
    $$(".row-card", view).forEach((x) => (x.style.boxShadow = ""));
    row.style.boxShadow = after ? "0 3px 0 var(--brand)" : "0 -3px 0 var(--brand)";
  });
  view.addEventListener("drop", (e) => {
    const row = e.target.closest && e.target.closest(".row-card[data-id]");
    if (!dragId || !row) return;
    e.preventDefault();
    const r = row.getBoundingClientRect();
    const after = e.clientY > r.top + r.height / 2;
    const from = banners.find((b) => b.id === dragId);
    const id = dragId;
    dragId = null;
    if (from && (from.placement || HERO) === row.dataset.place && id !== row.dataset.id) reorder(row.dataset.place, id, row.dataset.id, after);
  });

  // ... or the up / down buttons (also works on a phone).
  view.addEventListener("click", (e) => {
    const mv = e.target.closest("[data-mv]");
    if (!mv) return;
    e.stopPropagation();
    const b = banners.find((x) => x.id === mv.dataset.mv);
    if (!b) return;
    const place = b.placement || HERO;
    const list = banners.filter((x) => (x.placement || HERO) === place);
    const i = list.findIndex((x) => x.id === b.id);
    const j = i + Number(mv.dataset.dir);
    if (j < 0 || j >= list.length) return;
    reorder(place, b.id, list[j].id, Number(mv.dataset.dir) > 0);
  }, true);

  view.addEventListener("click", (e) => {
    if (e.target.closest("#add")) return openForm(null);
    if (e.target.closest(".sw") || e.target.closest("[data-mv]") || e.target.closest(".dragh")) return;
    const row = e.target.closest(".row-card[data-id]");
    if (row) openForm(banners.find((x) => x.id === row.dataset.id));
  });
  view.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.target.closest("input,button")) return;
    const row = e.target.closest(".row-card[data-id]");
    if (row) openForm(banners.find((x) => x.id === row.dataset.id));
  });
  view.addEventListener("change", async (e) => {
    const t = e.target;
    const id = t.dataset && t.dataset.sw;
    if (!id) return;
    try {
      await updateDoc(doc(db, "banners", id), { active: t.checked });
      toast(t.checked ? "Banner is now shown in the app" : "Banner hidden from the app");
    } catch (err) {
      t.checked = !t.checked;
      toast(errMsg(err), "err");
    }
  });

  const unsub = onSnapshot(
    collection(db, "banners"),
    (s) => {
      got = true;
      banners = s.docs.map((d) => ({ ...d.data(), id: d.id })).sort((a, b) => (a.order || 0) - (b.order || 0));
      draw();
    },
    (err) => {
      $("#body", view).innerHTML = `<div class="empty"><i class="ti ti-alert-triangle"></i>${esc(errMsg(err))}</div>`;
    }
  );
  // The category names for the "which category" list and for labelling category banners.
  const unsubCats = onSnapshot(
    collection(db, "categories"),
    (s) => {
      categories = s.docs
        .map((d) => ({ ...d.data(), id: d.id }))
        .sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0) || String(a.name || "").localeCompare(String(b.name || "")));
      draw();
    },
    () => {
      categories = [];
    }
  );
  return () => {
    unsub();
    unsubCats();
    unsubStrip();
    $$(".md-ov").forEach((o) => o.remove());
    document.body.classList.remove("noscroll");
  };
}
