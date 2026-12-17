// Audit > Michael's: upload the Michael's orders file; its customer names, addresses and QTYs are compared with All Orders by Store Order No.
// Nothing in All Orders is changed. A corrected row leaves the list by itself.
import { $, api, brand, debounce, esc, fmt, toast } from "./util.js";

const TABS = [["open", "To check"], ["missing", "Not in All Orders"], ["done", "Marked correct"]];
const KINDS = ["Customer name", "Address", "QTY"];

export async function mountMichaels(el, subMenu) {
  let d = null, tab = "open", kind = "", q = "", known = null, busy = false;
  el.innerHTML = `<div class="section-head"><div><div class="eyebrow">${esc(brand.name)}</div><h2>Audit</h2>${subMenu}
      <p>Upload the Michael's orders file. Each order is found in All Orders by its <b>Store Order No.</b>, and its <b>customer name</b>, <b>address</b> and <b>QTY</b> are compared. An order with several products is compared product by product. When an order was processed again, the first row (cancelled, refunded, returned, not received, or named in the Notes of the new row) is not counted. Capitals, spaces and punctuation are ignored. All Orders is not changed: fix the row there and it leaves this list. The lists show only the last file you uploaded.</p></div></div>
    <div class="card mk-drop"><label class="dropzone" id="mkDrop"><input type="file" id="mkFile" accept=".xlsx,.csv" hidden><b>Choose the Michael's file (.xlsx or .csv)</b><span class="muted">or drag it here</span></label></div>
    <div id="mkResult"></div>
    <div class="panel"><div class="btnrow" style="align-items:end"><div class="btnrow" id="mkTabs"></div>
      <label class="field" style="margin:0"><span>Difference</span><select id="mkKind"><option value="">All</option>${KINDS.map((k) => `<option>${k}</option>`).join("")}</select></label>
      <label class="field wl-search" style="flex:1;margin:0"><span>Search</span><input type="search" id="mkQ" placeholder="Label, order number, customer, product" autocomplete="off"></label></div>
      <p class="hint" id="mkNote"></p>
      <div class="tablewrap" style="max-height:none"><table class="wl-table mk-table"><thead id="mkHead"></thead><tbody id="mkRows"></tbody></table></div></div>`;

  const diff = (x) => `<div class="mk-diff"><b>${esc(x.field)}</b>${x.product ? `<small class="muted">${esc(x.product)}</small>` : ""}
    <div><span class="muted">Michael's</span><span>${esc(x.file)}</span></div>
    <div><span class="muted">All Orders</span><span><span class="mk-bad">${esc(x.ours || "(blank)")}</span>${x.note ? ` <small class="muted">(${esc(x.note)})</small>` : ""}</span></div></div>`;
  const row = (r) => `<tr><td><b>${esc(r.label || "(no label)")}</b><br><span class="mono">${esc(r.order)}</span><br><small class="muted">${esc([r.customer, r.store].filter(Boolean).join(" · "))}</small></td>
    <td>${r.diffs.map(diff).join("")}</td>
    <td>${r.shipped ? `<span class="pill s-neutral">Already shipped</span>` : `<span class="pill s-crit">Not shipped yet</span>`}<br><small class="muted">${esc(r.status)}</small></td>
    <td><div class="btnrow"><a class="btn small" href="#orders?q=${encodeURIComponent(r.order)}">Open row</a>
      ${r.ok ? `<button class="btn small" data-mark="${esc(r.order)}" data-ok="">Flag again</button><small class="muted">Correct, says ${esc(r.ok.by)}<br>${esc(r.ok.at)}</small>` : `<button class="btn small" data-mark="${esc(r.order)}" data-ok="1">It's correct</button>`}</div></td></tr>`;
  const gone = (r) => `<tr><td class="mono">${esc(r.order)}</td><td>${esc(r.customer)}<br><small class="muted">${esc(r.address)}</small></td><td>${r.items.map((i) => `${esc(i.product)} <span class="muted">× ${esc(i.qty ?? "?")}</span>`).join("<hr>")}</td></tr>`;

  function draw() {
    const all = d[tab], total = d[tab + "_total"], words = q.toLowerCase().split(/\s+/).filter(Boolean), miss = tab === "missing";
    const rows = all.filter((r) => {
      if (kind && !miss && !r.diffs.some((x) => x.field === kind)) return false;
      const t = [r.label, r.order, r.customer, r.store, r.address, r.product, ...(r.items || []).map((i) => i.product), ...(r.diffs || []).flatMap((x) => [x.file, x.ours, x.product])].join(" ").toLowerCase();
      return words.every((w) => t.includes(w));
    });
    $("#mkTabs").innerHTML = TABS.map(([k, l]) => `<button class="btn small${tab === k ? " primary" : ""}" data-tab="${k}">${l} · ${fmt(d[k + "_total"])}</button>`).join("");
    $("#mkKind").disabled = miss;
    $("#mkNote").textContent = (d.orders ? `${fmt(d.orders)} orders in the last file, read ${d.last}.` : "") + (total > all.length ? ` Showing the first ${fmt(all.length)}.` : "");
    $("#mkHead").innerHTML = `<tr>${(miss ? ["Store order", "Customer", "Product and QTY"] : ["Order", "What is different", "Status", ""]).map((h) => `<th>${h}</th>`).join("")}</tr>`;
    const none = q || (kind && !miss) ? "Nothing matches." : !d.orders ? "Choose the Michael's file above first." : miss ? "Every order of the file is in All Orders." : tab === "open" ? "No differences to check." : "Nothing has been marked correct.";
    $("#mkRows").innerHTML = rows.map(miss ? gone : row).join("") || `<tr><td colspan="4" class="empty">${none}</td></tr>`;
  }
  const load = async () => { const x = await api("/api/audit/michaels"); if ($("#mkRows")) { d = x; draw(); } };

  const upload = async (f) => {
    if (!f || busy) return;
    busy = true;
    const say = (html) => { if ($("#mkResult")) $("#mkResult").innerHTML = html; };
    say(`<div class="banner" style="margin-top:14px">Reading ${esc(f.name)}…</div>`);
    try {
      const r = await api("/api/audit/michaels/upload", await f.arrayBuffer(), { headers: { "X-Filename": encodeURIComponent(f.name) } });
      const cards = [["Orders in the file", r.orders, ""], ["Same as All Orders", r.same, "ok"], ["Different, to check", r.different, r.different ? "crit" : ""], ["Not in All Orders", r.missing, r.missing ? "warn" : ""]];
      say(`<div class="dash-cards" style="margin-top:14px">${cards.map(([l, n, t]) => `<div class="scard ${t} dash-card"><div class="dash-n">${fmt(n)}</div><div class="dash-l">${esc(l)}</div></div>`).join("")}</div>`);
      tab = "open";
      await load();
    } catch (e) { say(`<div class="banner bad" style="margin-top:14px">${esc(e.message)}</div>`); }
    busy = false;
  };

  el.oninput = debounce((e) => { if (e.target.id === "mkQ") { q = e.target.value.trim(); draw(); } }, 200);
  el.onchange = (e) => {
    if (e.target.id === "mkFile") { upload(e.target.files[0]); e.target.value = ""; }
    if (e.target.id === "mkKind") { kind = e.target.value; draw(); }
  };
  const drop = $("#mkDrop");
  drop.ondragover = (e) => e.preventDefault();
  drop.ondrop = (e) => { e.preventDefault(); upload(e.dataTransfer.files[0]); };
  el.onclick = async (e) => {
    const t = e.target.closest("[data-tab]"), b = e.target.closest("[data-mark]");
    if (t) { tab = t.dataset.tab; return draw(); }
    if (!b) return;
    const r = d[tab].find((x) => x.order === b.dataset.mark);
    b.disabled = true;
    try {
      await api("/api/audit/michaels/mark", { order: r.order, ok: !!b.dataset.ok, seen: r.seen });
      toast(b.dataset.ok ? "Marked correct." : "Back in To check.");
    } catch (err) { toast(err.message, "bad"); }
    await load().catch((err) => toast(err.message, "bad"));
  };
  await load();
  const timer = setInterval(async () => {
    if (!$("#mkTabs")) return clearInterval(timer);
    if (document.hidden || busy) return;
    try {
      const { v } = await api("/api/version");
      if (known === null) known = v;
      else if (v !== known) { known = v; await load(); }
    } catch { /* offline for a moment */ }
  }, 10000);
}
