// Scan: the 3PL scans the TBA number on each package; the app says what to do with every item in it.
import { $, api, brand, dialog, esc, fmt, store, toast, tzEastern } from "./util.js";
import { labelPages, printPages, printTest } from "./print.js";

const PILL = { ok: "s-ok", warn: "s-warn", crit: "s-crit", violet: "s-violet", info: "s-info", neutral: "s-neutral" };
const OUTCOME_LABEL = {
  complete: ["Complete: shipped", "ok"], hold: ["Hold", "warn"], overdue: ["Overdue hold", "crit"], return: ["Return to Amazon", "violet"],
  voided: ["Voided / refunded", "crit"], pnr: ["Package not received", "crit"], processed: ["Already processed", "warn"],
  storereturn: ["Store return", "violet"], nolabel: ["No label found", "crit"], count: ["Counting items", "info"], notfound: ["Not found", "crit"], pnr_marked: ["Marked not received", "crit"], pnr_cleared: ["Flag removed", "neutral"], printed: ["Label printed", "ok"], printed_overdue: ["Overdue shipped", "warn"],
};

let audio;
function beep(kind) {
  try {
    audio ||= new AudioContext();
    const tones = { ok: [[880, 0.12]], warn: [[520, 0.12], [520, 0.12]], bad: [[220, 0.45]] }[kind] || [];
    let t = audio.currentTime;
    for (const [hz, len] of tones) {
      const o = audio.createOscillator(), g = audio.createGain();
      o.frequency.value = hz; g.gain.value = 0.15;
      o.connect(g); g.connect(audio.destination);
      o.start(t); o.stop(t + len);
      t += len + 0.08;
    }
  } catch { /* no sound is fine */ }
}

const time = (s) => (s || "").slice(11, 16);

export async function mount(el, params, ctx) {
  let practice = store.get("gt_scan_practice", "") === "1";
  let sound = store.get("gt_scan_sound", "1") !== "0";
  const operator = ctx.me.name; // whoever is signed in; the server records the scan under this account
  let queue = Promise.resolve(); // labels print one after the other

  el.innerHTML = `<div class="section-head"><div><div class="eyebrow">${esc(brand.name)}</div><h2>Scan</h2>
      <p>Scan the TBA number on each package, or the UPS / FedEx label of a store return (or type it and press Enter). The app shows every item in the package and what to do with it.</p></div></div>
    <div class="panel scanbar">
      <div class="signedas"><span class="muted">Scanning as</span><b>${esc(operator)}</b></div>
      <label class="check"><input type="checkbox" id="practice"> Practice mode</label>
      <label class="check"><input type="checkbox" id="sound"> Sound</label>
      <button class="btn small" id="testPrint">Print a test label</button>
    </div>
    <details class="panel silent"><summary><b>Print without the print window</b> (recommended for the scanning stations)</summary>
      <ol>
        <li>Right-click the Chrome (or Edge) shortcut you use for this app and choose <b>Properties</b>.</li>
        <li>In <b>Target</b>, add a space and <span class="mono">--kiosk-printing</span> at the very end, for example <span class="mono">"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --kiosk-printing</span>. Click OK.</li>
        <li>Close every Chrome window, then open Chrome from that shortcut.</li>
        <li>Make the label printer the Windows <b>default printer</b> on that PC. Labels now print straight to it with no window. Press <b>Print a test label</b> to check the size and edges.</li>
      </ol>
      <p class="hint">Without this, the browser shows its normal print window once per scan, and the operator presses Enter or Print.</p>
    </details>
    <div class="banner" id="practiceBanner" hidden><b>Practice mode.</b> Scans are checked as usual, but nothing is saved and no label is printed.</div>
    <form id="scanForm" class="scanbox"><input id="scan" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="Scan or type a tracking number, then press Enter"><button class="btn primary" type="submit">Scan</button></form>
    <div id="samples" class="samples" hidden></div>
    <div id="out"></div>
    <div class="two" style="margin-top:22px">
      <div class="panel"><div class="btnrow" style="justify-content:space-between"><h3>On hold</h3><span class="muted" id="holdNote"></span></div><div id="holds"></div></div>
      <div class="panel"><h3 style="margin-bottom:8px">Recent scans</h3><div id="recent"></div></div>
    </div>`;

  const syncChrome = () => {
    $("#practice").checked = practice; $("#sound").checked = sound;
    $("#practiceBanner").hidden = !practice;
    $("#samples").hidden = !practice;
  };
  syncChrome();

  // ---------- results
  const card = (r, i) => {
    const b = r.boxes;
    return `<article class="scard ${r.tone}" data-i="${i}">
      <div class="sc-img">${/^https?:/.test(r.image) ? `<img src="${esc(r.image)}" alt="" referrerpolicy="no-referrer">` : ""}</div>
      <div class="sc-main">
        <div class="sc-top"><span class="pill ${PILL[r.tone]} sc-title">${esc(r.title)}</span>
          ${b ? `<span class="pill s-neutral">Box ${b.received} of ${b.expected}</span>` : ""}${r.items && r.items.qty > 1 ? `<span class="pill s-neutral">Items ${r.items.received} of ${r.items.qty}</span>` : ""}${r.duplicate ? `<span class="pill s-info">Box already counted</span>` : ""}</div>
        <h3>${esc(r.product || "(no product name)")}</h3>
        ${r.store ? `<div class="sc-store"><span class="muted">Store:</span> <b>${esc(r.store)}</b></div>` : ""}
        <div class="muted">${esc([r.brand, r.qty && `Qty ${r.qty}`, r.customer].filter(Boolean).join(" · "))}</div>
        <div class="muted mono">${esc(r.label)} · ${esc(r.store_order)} · ${esc(r.source_order)}</div>
        ${r.notes ? `<div class="sc-notes"><span class="muted">Notes:</span> ${esc(r.notes).split("\n").join("<br>")}</div>` : ""}
        ${r.by_hand ? `<div class="sc-notes"><span class="muted">Marked received by hand:</span> <b>${r.by_hand} box${r.by_hand === 1 ? "" : "es"}</b> (no scan)</div>` : ""}
        <p class="sc-msg">${esc(r.message)}</p>
        ${(r.tbas || []).length > 1 || (r.usps || []).length ? `<div class="sc-tbas">${(r.tbas || []).length ? `<span class="muted">TBA number${r.tbas.length > 1 ? "s" : ""} of this order:</span> ${r.tbas.map((t) => `<span class="pill ${t.got ? "s-ok" : "s-neutral"} mono" title="${t.got ? "this box is here" : "not scanned yet"}">${t.got ? "✓ " : ""}${esc(t.code)}</span>`).join(" ")}` : ""}
          ${(r.usps || []).length ? `<span class="muted sc-usps">USPS tracking to the customer:</span> ${r.usps.map((t) => `<span class="pill s-info mono" title="Tracking Number To Customer">${esc(t)}</span>`).join(" ")}` : ""}</div>` : ""}
        ${(r.siblings || []).length ? `<div class="banner sc-warn">Another item in this customer order is on hold: ${r.siblings.map((s) => esc(s.label) + (s.tracking ? ` <span class="mono">(${esc(s.tracking.split("|").map((t) => t.trim()).filter(Boolean).join(", "))})</span>` : "")).join("; ")}</div>` : ""}
        ${r.outcome === "count" ? `<form class="sc-count" data-count="${i}"><label class="field" style="margin:0"><span>Items in this package (the order is for ${r.qty_declared}${r.items_received ? `, ${r.items_received} already received` : ""})</span>
          <input type="number" min="0" max="9999" inputmode="numeric" name="items" value="${r.qty_declared - r.items_received}" required></label>
          <button class="btn primary" type="submit">Confirm count</button></form>` : ""}
        ${r.print ? `<div class="sc-print" id="pr${i}"></div>` : ""}
        ${r.outcome === "pnr" ? `<div class="sc-pnr" id="rcv${i}"><button class="btn small primary" data-received="${i}">Package received</button> <span class="muted">The package arrived after all: removes the Package Not Received flag, then scans this package again.</span></div>`
          : r.outcome === "voided" ? "" : `<div class="sc-pnr" id="pnr${i}"><button class="btn small danger" data-pnr="${i}">Package not received</button></div>`}
      </div></article>`;
  };

  // ---------- a store return (a package a customer sent back): printed and marked by the operator, after looking at the item
  const day = (v) => { const m = /^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}:\d{2}))?/.exec(v || ""); return m ? `${+m[2]}/${+m[3]}/${m[1]}${m[4] ? " " + m[4] : ""}` : ""; };
  const hasLabel = (r) => /\/d\/[-\w]{25,}/.test(r.label_link || "");
  const returnCard = (r, i) => {
    const done = r.shipped === "TRUE", late = !done && r.due_date && r.due_date.slice(0, 10) < new Date(Date.now() - tzEastern.off * 60000).toISOString().slice(0, 10);
    const line = (name, v) => (v ? `<div class="sc-notes"><span class="muted">${name}:</span> ${esc(v).split("\n").join("<br>")}</div>` : "");
    return `<article class="scard ${done ? "warn" : "violet"}" data-ret="${i}">
      <div class="sc-img">${/^https?:/.test(r.image) ? `<img src="${esc(r.image)}" alt="" referrerpolicy="no-referrer">` : ""}</div>
      <div class="sc-main">
        <div class="sc-top"><span class="pill ${done ? "s-warn" : "s-violet"} sc-title">${done ? "STORE RETURN: ALREADY SHIPPED TO AMAZON" : "STORE RETURN"}</span>
          ${late ? `<span class="pill s-crit">Overdue</span>` : ""}${r.refunded === "TRUE" ? `<span class="pill s-neutral">Source refunded</span>` : ""}</div>
        <h3>${esc(r.product || "(no product name)")}</h3>
        ${r.store ? `<div class="sc-store"><span class="muted">Store:</span> <b>${esc(r.store)}</b></div>` : ""}
        <div class="muted">${esc([r.qty && `Qty ${r.qty}`, r.customer, (r.ln || []).length ? r.ln.join(" or ") : "no LN number found"].filter(Boolean).join(" · "))}</div>
        <div class="muted mono">${esc([r.rid, r.po, r.tracking].filter(Boolean).join(" · "))}</div>
        ${line("Reason", r.reason)}${line("Return status", r.status_cx)}${line("Return due date", day(r.due_date))}${line("Notes", r.notes)}${line("Warehouse notes", r.wh_notes)}
        <p class="sc-msg">${done ? `Processed${r.processed_by ? ` by ${esc(r.processed_by)}` : ""}${r.processed_at ? `, ${esc(day(r.processed_at))}` : ""}.`
          : hasLabel(r) ? "Printing the return label to Amazon…" : "There is no return label to Amazon yet. Put it in the returns area and tell the PH team."}</p>
        <div class="sc-print" id="ret${i}">${returnButtons(r, i)}</div>
      </div></article>`;
  };
  const returnButtons = (r, i) => {
    const b = (act, text, cls = "") => `<button class="btn small${cls}" data-retact="${act}" data-i="${i}">${text}</button>`;
    const label = hasLabel(r);
    if (r.shipped === "TRUE") return `${label ? `${b("reprint", "Print label again")} ${b("preview", "Preview")}` : ""} ${b("undo", "Not shipped (undo)")}`;
    return label ? `${b("ship", "Print label and mark shipped to Amazon", " primary")} ${b("reprint", "Only print the label")} ${b("preview", "Preview")}` : b("mark", "Mark shipped to Amazon");
  };
  const retState = (i, html) => { const n = $("#ret" + i); if (n) n.innerHTML = html; };
  const retMsg = (i, text) => { const n = el.querySelector(`article[data-ret="${i}"] .sc-msg`); if (n) n.textContent = text; };

  // Like an order's label: as soon as a store return is scanned, the return labels of its items that are not shipped yet print (one print job)
  // and are marked Shipped to Amazon. One already shipped is not printed again by itself.
  async function autoPrintReturns(res) {
    const items = res.returns.map((r, i) => ({ r, i })).filter(({ r }) => r.shipped !== "TRUE" && hasLabel(r));
    if (!items.length) return;
    const rs = (i, h) => res === lastRes && retState(i, h), rm = (i, t) => res === lastRes && retMsg(i, t); // only on the cards of this scan
    if (practice) {
      items.forEach(({ i }) => rm(i, "Practice mode: the return label is not printed and nothing is saved."));
      return;
    }
    items.forEach(({ i }) => rs(i, `<span class="muted">Getting the return label…</span>`));
    const ready = [];
    await Promise.all(items.map(async (it) => {
      try {
        ready.push({ ...it, pages: await labelPages(`/api/returns/label?rid=${encodeURIComponent(it.r.rid)}`) });
      } catch (e) {
        rm(it.i, "The return label could not be printed.");
        rs(it.i, `<div class="banner bad" style="margin:0 0 6px">PRINT ERROR: ${esc(e.message)}</div>${returnButtons(it.r, it.i)}`);
        if (sound) beep("bad");
      }
    }));
    if (!ready.length) return;
    ready.sort((a, b) => a.i - b.i);
    ready.forEach(({ i }) => rs(i, `<span class="muted">Printing…</span>`));
    try {
      await printPages(ready.flatMap((x) => x.pages));
    } catch (e) {
      ready.forEach(({ r, i }) => { rm(i, "The return label could not be printed."); rs(i, `<div class="banner bad" style="margin:0 0 6px">PRINT ERROR: ${esc(e.message)}</div>${returnButtons(r, i)}`); });
      if (sound) beep("bad");
      return;
    }
    for (const { r, i } of ready) {
      try {
        const { row } = await api("/api/scan/storereturn", { rid: r.rid, on: true, dry: false });
        res.returns[i] = { ...row, image: r.image };
        const art = res === lastRes && el.querySelector(`article[data-ret="${i}"]`); // another package may have been scanned meanwhile
        if (art) art.outerHTML = returnCard(res.returns[i], i);
        rs(i, `<span class="pill s-ok">✓ Return label sent to the printer, marked shipped to Amazon</span> ${returnButtons(res.returns[i], i)}`);
      } catch (e) {
        rm(i, "The return label was printed, but Shipped to Amazon could not be ticked.");
        rs(i, `<div class="banner bad" style="margin:0 0 6px">${esc(e.message)}</div>${returnButtons(r, i)}`);
      }
    }
    refreshSide();
  }
  async function returnAction(act, i, btn) {
    const r = lastRes.returns[i], url = `/api/returns/label?rid=${encodeURIComponent(r.rid)}`;
    if (act === "preview") return previewLabel(url);
    if (practice) return toast("Practice mode: nothing is printed or saved.");
    const box = $("#ret" + i), res = lastRes;
    box.querySelectorAll("button").forEach((x) => (x.disabled = true));
    btn.textContent = act === "ship" || act === "reprint" ? "Printing…" : "Saving…";
    try {
      if (act === "ship" || act === "reprint") {
        const job = queue.then(async () => printPages(await labelPages(url)));
        queue = job.catch(() => {});
        await job;
      }
      if (act !== "reprint") {
        const { row } = await api("/api/scan/storereturn", { rid: r.rid, on: act !== "undo", dry: false });
        res.returns[i] = { ...row, image: r.image };
        toast(act === "undo" ? "No longer marked shipped to Amazon." : "Marked shipped to Amazon.");
      }
      if (sound) beep("ok");
    } catch (e) {
      toast(act === "ship" || act === "reprint" ? `PRINT ERROR: ${e.message}` : e.message, "bad");
      if (sound) beep("bad");
    }
    const art = res === lastRes && el.querySelector(`article[data-ret="${i}"]`); // another package may have been scanned meanwhile
    if (art) art.outerHTML = returnCard(res.returns[i], i);
    $("#scan")?.focus();
  }

  function show(res) {
    const out = $("#out");
    if ((res.returns || []).length) {
      const n = res.returns.length;
      const lns = [...new Set(res.returns.flatMap((r) => r.ln || []))];
      out.innerHTML = `<div class="sc-summary"><b>${esc(res.code)}</b> · store return · ${n} item${n === 1 ? "" : "s"}${lns.length ? ` · ${lns.map(esc).join(", ")}` : ""}${res.practice ? " · practice" : ""}</div>${res.returns.map(returnCard).join("")}`;
      if (sound) beep(res.returns.every((r) => r.shipped === "TRUE") ? "warn" : "ok");
      queue = queue.then(() => autoPrintReturns(res));
      return;
    }
    if (!res.found && res.results.length === 0) {
      // a label has more than one barcode: the small one of a UPS label is only the ZIP code, the square one is not a tracking number
      const wrong = /^420\d{5}(\d{4})?$/.test(res.code) ? "That is the ZIP code barcode. Scan the long barcode under the tracking number." : res.code.startsWith("[)>") ? "That is the square barcode. Scan the long barcode under the tracking number." : "";
      out.innerHTML = `<article class="scard crit big"><div class="sc-main"><div class="sc-top"><span class="pill s-crit sc-title">NOT FOUND</span></div>
        <h3>${esc(res.code)}</h3><p class="sc-msg">${wrong || "No order or store return has this tracking number. Check the number and try again. A new store return shows up here after the Returns tab has read it from the returns sheet."}</p></div></article>`;
      if (sound) beep("bad");
      return;
    }
    const tally = {};
    res.results.forEach((r) => (tally[r.title] = (tally[r.title] || 0) + 1));
    out.innerHTML = `<div class="sc-summary"><b>${esc(res.code)}</b> · ${res.results.length} item${res.results.length === 1 ? "" : "s"}: ${Object.entries(tally).map(([t, n]) => `${n} × ${esc(t.toLowerCase())}`).join(" · ")}${res.practice ? " · practice" : ""}</div>
      ${res.results.map(card).join("")}`;
    const worst = res.results.some((r) => r.tone === "crit") ? "bad" : res.results.some((r) => r.tone === "warn") ? "warn" : "ok";
    if (sound) beep(worst);
    const toPrint = res.results.map((r, i) => ({ r, i })).filter(({ r }) => r.print);
    if (toPrint.length) queue = queue.then(() => printBatch(toPrint, res.code));
  }

  const printState = (i, html) => { const n = $("#pr" + i); if (n) n.innerHTML = html; };

  // All the labels of one scan go to the printer as ONE print job, so the browser asks (if it asks at all) only once.
  async function printBatch(items, code, { reprint = false } = {}) {
    const kind = (r) => (r.print === "return" ? "return label" : "label");
    if (practice) {
      items.forEach(({ r, i }) => printState(i, `<span class="muted">Practice mode: the ${kind(r)} is not printed.</span> <button class="btn small" data-preview="${i}">Preview the label</button>`));
      return;
    }
    items.forEach(({ r, i }) => printState(i, `<span class="muted">Getting the ${kind(r)}…</span>`));
    const ready = [];
    await Promise.all(items.map(async (it) => {
      try {
        ready.push({ ...it, pages: await labelPages(`/api/label?rn=${it.r.rn}`) });
      } catch (e) {
        printState(it.i, `<div class="banner bad" style="margin:0 0 6px">PRINT ERROR: ${esc(e.message)}</div><button class="btn small primary" data-retry="${it.i}">Try again</button>`);
        if (sound) beep("bad");
      }
    }));
    if (!ready.length) return;
    ready.sort((a, b) => a.i - b.i);
    ready.forEach(({ i }) => printState(i, `<span class="muted">Printing…</span>`));
    try {
      await printPages(ready.flatMap((x) => x.pages));
      for (const { r, i } of ready) {
        if (!reprint) await api("/api/scan/confirm", { rn: r.rn, kind: r.print, operator, code, dry: false });
        printState(i, `<span class="pill s-ok">✓ ${r.print === "return" ? "Return label" : "Label"} sent to the printer${reprint ? "" : r.print === "return" ? ", marked shipped to Amazon" : ", marked shipped"}</span>
          <button class="btn small" data-reprint="${i}">Print again</button> <button class="btn small" data-preview="${i}">Preview</button>`);
      }
      refreshSide();
    } catch (e) {
      ready.forEach(({ i }) => printState(i, `<div class="banner bad" style="margin:0 0 6px">PRINT ERROR: ${esc(e.message)}</div><button class="btn small primary" data-retry="${i}">Try again</button> <button class="btn small" data-preview="${i}">Preview</button>`));
      if (sound) beep("bad");
    }
  }
  const printResult = (r, i, code, opts) => printBatch([{ r, i }], code, opts);

  // a product is missing from the package: tick Package Not Received on its order (and let the operator undo it)
  const pnrUndo = {}; // per card: what to put back if the operator undoes the flag
  async function setPnr(i, flag) {
    const r = lastRes.results[i], box = $("#pnr" + i);
    if (box) box.querySelectorAll("button").forEach((b) => (b.disabled = true));
    try {
      const out = await api("/api/scan/pnr", { rn: r.rn, flag, operator, dry: practice, code: lastRes.code, restore: flag ? undefined : pnrUndo[i]?.restore });
      const label = $("#pr" + i);
      if (flag) {
        pnrUndo[i] = { restore: out.restore, labelHtml: label?.innerHTML };
        if (out.unshipped && label) label.innerHTML = `<span class="muted">The label was already printed. The order is no longer marked shipped.</span>`;
      } else {
        if (pnrUndo[i]?.labelHtml != null && label) label.innerHTML = pnrUndo[i].labelHtml;
        delete pnrUndo[i];
      }
      if (box) box.innerHTML = flag
        ? `<div class="banner bad" style="margin:0 0 6px"><b>FLAGGED: PACKAGE NOT RECEIVED.</b> ${practice ? "(Practice: nothing was saved.) " : "Package Not Received is ticked on this order. "}${out.unshipped ? "Label Used and Shipped to Customer were unticked, so it can be sent again when the package arrives. " : ""}Tell the PH team.</div><button class="btn small" data-pnrundo="${i}">Undo</button>`
        : `<button class="btn small danger" data-pnr="${i}">Package not received</button>`;
      if (sound) beep(flag ? "bad" : "ok");
      if (!practice) refreshSide();
    } catch (e) {
      toast(e.message, "bad");
      if (box) box.querySelectorAll("button").forEach((b) => (b.disabled = false));
    }
  }

  async function previewLabel(url) {
    try {
      const pages = await labelPages(url);
      await dialog({ title: "Label preview", wide: true, body: pages.map((p) => `<img alt="" src="${p.img}" style="max-width:100%;border:1px solid var(--line);border-radius:6px">`).join(""), actions: [["Close", "close"]] });
    } catch (e) { toast(e.message, "bad"); }
  }

  // ---------- the operator counted the items in a package whose order is for more than one
  async function sendCount(form) {
    const i = +form.dataset.count, r = lastRes.results[i], items = +form.elements.items.value;
    form.querySelectorAll("input, button").forEach((x) => (x.disabled = true));
    try {
      const out = await api("/api/scan/count", { rn: r.rn, code: lastRes.code, items, dry: practice });
      lastRes.results[i] = out.result;
      const art = el.querySelector(`article[data-i="${i}"]`);
      if (art) art.outerHTML = card(out.result, i);
      if (sound) beep(out.result.tone === "crit" ? "bad" : out.result.tone === "warn" ? "warn" : "ok");
      if (out.result.print) queue = queue.then(() => printBatch([{ r: out.result, i }], lastRes.code));
      if (!practice) refreshSide();
    } catch (e) {
      toast(e.message, "bad");
      form.querySelectorAll("input, button").forEach((x) => (x.disabled = false));
    }
    $("#scan").focus();
  }

  // ---------- scanning
  let lastRes = null;
  async function doScan(code) {
    code = code.trim();
    if (!code) return;
    $("#scan").disabled = true;
    try {
      lastRes = await api("/api/scan", { code, operator, dry: practice });
      show(lastRes);
    } catch (e) {
      $("#out").innerHTML = `<div class="banner bad"><b>${esc(e.message)}</b></div>`;
      if (sound) beep("bad");
    }
    $("#scan").value = "";
    $("#scan").disabled = false;
    $("#scan").focus();
    refreshSide();
  }

  el.onsubmit = (e) => {
    e.preventDefault();
    if (e.target.dataset?.count != null) sendCount(e.target);
    else doScan($("#scan").value);
  };
  el.onchange = (e) => {
    if (e.target.id === "practice") { practice = e.target.checked; store.set("gt_scan_practice", practice ? "1" : "0"); syncChrome(); }
    if (e.target.id === "sound") { sound = e.target.checked; store.set("gt_scan_sound", sound ? "1" : "0"); }
  };
  el.onclick = async (e) => {
    const t = e.target;
    const idx = (a) => +t.closest(`[data-${a}]`).dataset[a];
    if (t.closest("#testPrint")) {
      await printTest(operator);
      toast("Sent a test label to the printer.");
    } else if (t.closest("[data-sample]")) {
      $("#scan").value = t.closest("[data-sample]").dataset.sample;
      doScan($("#scan").value);
    } else if (t.closest("[data-retact]")) {
      const btn = t.closest("[data-retact]");
      returnAction(btn.dataset.retact, +btn.dataset.i, btn);
    } else if (t.closest("[data-pnr]")) {
      setPnr(idx("pnr"), true);
    } else if (t.closest("[data-received]")) {
      const i = idx("received"), btn = t.closest("[data-received]");
      btn.disabled = true;
      try {
        await api("/api/scan/pnr", { rn: lastRes.results[i].rn, flag: false, operator, dry: practice, code: lastRes.code });
        if (practice) { toast("Practice mode: nothing was saved."); btn.disabled = false; }
        else { toast("Package Not Received flag removed."); await doScan(lastRes.code); }
      } catch (err) { toast(err.message, "bad"); btn.disabled = false; }
    } else if (t.closest("[data-pnrundo]")) {
      setPnr(idx("pnrundo"), false);
    } else if (t.closest("[data-preview]")) {
      previewLabel(`/api/label?rn=${lastRes.results[idx("preview")].rn}`);
    } else if (t.closest("[data-reprint]")) {
      const i = idx("reprint");
      queue = queue.then(() => printResult(lastRes.results[i], i, lastRes.code, { reprint: true }));
    } else if (t.closest("[data-retry]")) {
      const i = idx("retry");
      queue = queue.then(() => printResult(lastRes.results[i], i, lastRes.code));
    } else if (!t.closest("input, button, select, textarea, a, label, dialog") && !String(getSelection()).trim()) { // keep text the operator just highlighted
      $("#scan").focus();
    }
  };

  // ---------- the two lists beside the scanner
  async function refreshSide() {
    try {
      const [h, r] = await Promise.all([api("/api/scan/holds"), api("/api/scan/recent")]);
      const od = h.holds.filter((x) => x.overdue).length;
      $("#holdNote").textContent = h.holds.length ? `${fmt(h.holds.length)} waiting${od ? ` · ${od} overdue` : ""}` : "";
      $("#holds").innerHTML = h.holds.length ? `<div class="tablewrap" style="max-height:340px"><table style="min-width:0"><thead><tr><th>Item</th><th class="num">Boxes</th><th class="num">Items</th><th>On hold</th></tr></thead><tbody>${h.holds.slice(0, 100).map((x) =>
        `<tr><td><b class="mono">${esc(x.label)}</b><div class="muted clip">${esc(x.product)}</div>${x.tracking ? `<div class="muted mono sc-hold-tba">${esc(x.tracking.split("|").map((t) => t.trim()).filter(Boolean).join(" · "))}</div>` : ""}</td><td class="num">${x.received} / ${x.expected}</td><td class="num">${x.qty_total > 1 ? `${x.items} / ${x.qty_total}` : "—"}</td>
          <td>${x.hours == null ? "—" : `${x.hours >= 48 ? Math.round(x.hours / 24) + " d" : Math.round(x.hours) + " h"}`} ${x.overdue ? `<span class="pill s-crit">Overdue</span>` : ""}</td>
</tr>`).join("")}</tbody></table></div>` : `<p class="muted">Nothing is on hold.</p>`;
      $("#recent").innerHTML = r.scans.length ? `<div class="tablewrap" style="max-height:340px"><table style="min-width:0"><tbody>${r.scans.map((s) => {
        const [text, tone] = OUTCOME_LABEL[s.outcome] || [s.outcome, "neutral"];
        return `<tr><td class="muted">${esc(time(s.at))}</td><td>${esc(s.operator)}</td><td class="mono">${esc(s.code)}</td><td><span class="pill ${PILL[tone]}">${esc(text)}</span></td></tr>`;
      }).join("")}</tbody></table></div>` : `<p class="muted">No scans yet.</p>`;
    } catch { /* the scanner keeps working without the lists */ }
  }

  api("/api/scan/samples").then(({ samples }) => {
    $("#samples").innerHTML = `<span class="muted">Try a real example:</span> ${samples.map((s) => `<button class="btn small" data-sample="${esc(s.code)}" title="${esc(s.product)}">${esc(s.scenario)}</button>`).join("")}`;
  }).catch(() => {});

  refreshSide();
  const timer = setInterval(() => { if (!el.isConnected || location.hash !== "#scan") clearInterval(timer); else refreshSide(); }, 60000);
  $("#scan").focus();
}
