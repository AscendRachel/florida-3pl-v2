// Audit: rows whose product name does not match what Amazon says the order number is (a number pasted into the wrong row ships the wrong item).
// The Amazon names come from the orders files read in the Amazon Orders tab. A corrected row leaves the list by itself.
import { $, api, brand, debounce, esc, fmt, toast } from "./util.js";
import { mountMichaels } from "./v-audit-michaels.js";

/** The two audits of the menu: #audit (Amazon) and #audit?m=michaels. */
const subMenu = (on) => `<nav class="au-sub" aria-label="Audit">${[["", "Amazon"], ["michaels", "Michael's"]].map(([m, l]) => `<a class="btn${on === m ? " primary" : ""}" href="#audit${m ? `?m=${m}` : ""}"${on === m ? ' aria-current="page"' : ""}>${l}</a>`).join("")}</nav>`;

export async function mount(el, params) {
  if (params.get("m") === "michaels") return mountMichaels(el, subMenu("michaels"));
  let d = null, tab = "open", q = "", known = null;
  el.innerHTML = `<div class="section-head"><div><div class="eyebrow">${esc(brand.name)}</div><h2>Audit</h2>${subMenu("")}
      <p>Orders whose <b>Product Name</b> does not match the product Amazon has for the same <b>order number</b>. The number may have been pasted into the wrong row. Fix the row in All Orders and it leaves this list, or press <b>It's correct</b> when it is the same product with another name.</p></div></div>
    <div class="panel"><div class="btnrow" style="align-items:end"><div class="btnrow" id="auTabs"></div>
      <label class="field wl-search" style="flex:1;margin:0"><span>Search</span><input type="search" id="auQ" placeholder="Label, order number, product, customer" autocomplete="off"></label></div>
      <p class="hint" id="auNote"></p>
      <div class="tablewrap" style="max-height:none"><table class="wl-table au-table"><thead><tr><th>Order</th><th>Product in All Orders</th><th>Product on Amazon</th><th>Match</th><th>Status</th><th></th></tr></thead><tbody id="auRows"></tbody></table></div></div>`;

  const row = (r) => `<tr><td><b>${esc(r.label || "(no label)")}</b><br><span class="mono">${esc(r.order)}</span><br><small class="muted">${esc([r.customer, r.store].filter(Boolean).join(" · "))}</small></td>
    <td>${esc(r.product)}</td><td>${r.amazon.map(esc).join("<hr>")}</td>
    <td><span class="pill ${r.strong ? "s-crit" : "s-warn"}" title="How much of the two names is the same">${r.match}%</span></td>
    <td>${r.shipped ? `<span class="pill s-neutral">Already shipped</span>` : `<span class="pill s-crit">Not shipped yet</span>`}<br><small class="muted">${esc(r.status)}${r.updated_by ? `<br>Updated by ${esc(r.updated_by)}` : ""}</small></td>
    <td><div class="btnrow"><a class="btn small" href="#orders?q=${encodeURIComponent(r.order)}">Open row</a>
      ${r.ok ? `<button class="btn small" data-mark="${r.rn}" data-ok="">Flag again</button><small class="muted">Correct, says ${esc(r.ok.by)}<br>${esc(r.ok.at)}</small>` : `<button class="btn small" data-mark="${r.rn}" data-ok="1">It's correct</button>`}</div></td></tr>`;

  function draw() {
    const all = d[tab], total = d[tab + "_total"], words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const rows = all.filter((r) => { const t = [r.label, r.order, r.store_order, r.product, r.customer, r.store, ...r.amazon].join(" ").toLowerCase(); return words.every((w) => t.includes(w)); });
    $("#auTabs").innerHTML = [["open", "To check"], ["done", "Marked correct"]].map(([k, l]) => `<button class="btn small${tab === k ? " primary" : ""}" data-tab="${k}">${l} · ${fmt(d[k + "_total"])}</button>`).join("");
    $("#auNote").textContent = (d.orders ? `Compared with ${fmt(d.orders)} Amazon orders. Last file read ${d.last}.` : "") + (total > all.length ? ` Showing the first ${fmt(all.length)}.` : "");
    $("#auRows").innerHTML = rows.map(row).join("") || `<tr><td colspan="6" class="empty">${q ? "Nothing matches." : !d.orders ? "Choose an Amazon orders file in the Amazon Orders tab first. Its product names are compared here." : tab === "open" ? "No mismatches to check." : "Nothing has been marked correct."}</td></tr>`;
  }
  const load = async () => { d = await api("/api/audit"); draw(); };

  el.oninput = debounce((e) => { if (e.target.id === "auQ") { q = e.target.value.trim(); draw(); } }, 200);
  el.onclick = async (e) => {
    const t = e.target.closest("[data-tab]"), b = e.target.closest("[data-mark]");
    if (t) { tab = t.dataset.tab; return draw(); }
    if (!b) return;
    const r = d[tab].find((x) => x.rn === +b.dataset.mark);
    b.disabled = true;
    try {
      await api("/api/audit/mark", { rn: r.rn, ok: !!b.dataset.ok, order: r.order, product: r.product });
      toast(b.dataset.ok ? "Marked correct." : "Back in To check.");
    } catch (err) { toast(err.message, "bad"); }
    await load().catch((err) => toast(err.message, "bad"));
  };
  await load();
  const timer = setInterval(async () => {
    if (!$("#auTabs")) return clearInterval(timer);
    if (document.hidden) return;
    try {
      const { v } = await api("/api/version");
      if (known === null) known = v;
      else if (v !== known) { known = v; await load(); }
    } catch { /* offline for a moment */ }
  }, 10000);
}
