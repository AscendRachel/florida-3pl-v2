//! Audit > Michael's: the orders file from Michael's compared with All Orders, by Store Order No.
//!
//! Checked per order: the customer name, the address and the QTY of each product. Capitals, spaces and punctuation do not count as a
//! difference ("12 Main St.  Tampa" is "12 main st, tampa"). The file is kept, and the comparison is made live: an order leaves the list as
//! soon as All Orders is corrected. An order that was processed again has the same product on two rows: the first one (cancelled, refunded,
//! returned, not received, or named in the Notes of the new one) does not count. A newer file replaces the lines of the orders it holds. All Orders itself is never changed.

use std::collections::{HashMap, HashSet};
use std::io::Cursor;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use axum::body::Bytes;
use axum::extract::State;
use axum::http::HeaderMap;
use axum::response::Json;
use indexmap::{IndexMap, IndexSet};
use serde_json::{json, Value};
use sqlx::Row;

use crate::amazon::percent_decode;
use crate::auth::{need_tab, CurrentUser};
use crate::error::{AppError, AppResult};
use crate::orders_write::now_minute;
use crate::xlsx::Workbook;
use crate::AppState;

const TAB: &str = "audit";

static CHANGED: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Debug, Default)]
struct Item {
    order: String,
    product: String,
    customer: String,
    address: String,
    qty: Option<i64>,
}

/// One All Orders row.
#[derive(Clone, Debug, Default)]
struct Ours {
    rn: u64,
    label: String,
    product: String,
    customer: String,
    address: String,
    qty: i64,
    status: String,
    shipped: bool,
    store: String,
    tracking_status: String,
    /// Package Not Received is ticked
    lost: bool,
    notes: String,
    /// the Notes of another row of the same order and product name this row: that one was made in its place
    replaced: bool,
}

impl Ours {
    /// Not a row whose item is dead: cancelled, refunded, sent back, never received, or processed again on another row.
    fn live(&self) -> bool {
        let is = |v: &str, list: [&str; 3]| list.contains(&v.trim().to_lowercase().as_str());
        !(self.lost || self.replaced || is(&self.status, ["cancelled", "refunded", "for refund"]) || is(&self.tracking_status, ["return to amazon", "return to sender", "store returns"]))
    }
}

/// Is this label (LN-56291) written in the text? Not as a part of a longer number.
fn names_label(text: &str, label: &str) -> bool {
    let (text, label) = (text.to_uppercase(), label.trim().to_uppercase());
    !label.is_empty() && text.match_indices(&label).any(|(i, _)| !text[i + label.len()..].starts_with(|c: char| c.is_ascii_digit()) && !text[..i].ends_with(|c: char| c.is_alphanumeric()))
}

/// Find the rows of an order that another row of the same product was made in place of ("re p.o LN-56293" in the Notes of the new row).
fn find_replaced(rows: &mut [Ours]) {
    let replaced: Vec<bool> = rows.iter().enumerate().map(|(i, r)| rows.iter().enumerate().any(|(j, o)| i != j && plain(&o.product) == plain(&r.product) && names_label(&o.notes, &r.label))).collect();
    for (r, x) in rows.iter_mut().zip(replaced) {
        r.replaced = x;
    }
}

/// What two texts are compared by: only the letters and digits, in lower case.
fn plain(s: &str) -> String {
    s.chars().filter(|c| c.is_alphanumeric()).flat_map(char::to_lowercase).collect()
}

fn one_line(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn to_qty(s: &str) -> Option<i64> {
    s.replace(',', "").trim().parse::<f64>().ok().map(|f| f.round() as i64)
}

// ---------------------------------------------------------------- the file

/// The items of one sheet, when it has the columns (the header can be a few rows down).
fn items_of(rows: &[Vec<String>]) -> Option<Vec<Item>> {
    for (i, head) in rows.iter().take(10).enumerate() {
        let names: Vec<String> = head.iter().map(|h| plain(h)).collect();
        let find = |want: &[&str]| want.iter().find_map(|w| names.iter().position(|n| n == w));
        let cols = (
            find(&["michaelsordernumber", "michaelordernumber", "storeorderno", "storeordernumber", "ordernumber", "orderno"]),
            find(&["customername", "customer"]),
            find(&["address", "shippingaddress", "customeraddress"]),
            find(&["qty", "quantity"]),
        );
        let (Some(order), Some(customer), Some(address), Some(qty)) = cols else { continue };
        let product = find(&["productname", "product", "title"]);
        let get = |r: &Vec<String>, c: usize| one_line(r.get(c).map_or("", String::as_str));
        return Some(
            rows[i + 1..]
                .iter()
                .map(|r| Item { order: get(r, order).to_uppercase(), product: product.map(|p| get(r, p)).unwrap_or_default(), customer: get(r, customer), address: get(r, address), qty: to_qty(&get(r, qty)) })
                .filter(|x| !x.order.is_empty() && x.order.len() <= 40)
                .collect(),
        );
    }
    None
}

fn read_file(data: &[u8], name: &str) -> AppResult<Vec<Item>> {
    let wrong = || AppError::bad("This does not look like the Michael's file. It needs the columns Michaels Order Number, Customer Name, Address and QTY.");
    let items = if name.to_lowercase().ends_with(".csv") {
        let text = String::from_utf8_lossy(data);
        let mut rd = csv::ReaderBuilder::new().flexible(true).has_headers(false).from_reader(text.trim_start_matches('\u{feff}').as_bytes());
        let rows: Vec<Vec<String>> = rd.records().filter_map(Result::ok).map(|r| r.iter().map(str::to_string).collect()).collect();
        items_of(&rows).ok_or_else(wrong)?
    } else {
        let unreadable = |_| AppError::bad("Could not read that file. Choose an Excel .xlsx file or a .csv file.");
        let mut wb = Workbook::new(Cursor::new(data)).map_err(unreadable)?;
        let mut found = None;
        for (_, path) in wb.sheets().map_err(unreadable)? {
            let Ok(rows) = wb.rows(&path, None, None) else { continue };
            found = items_of(&rows.into_iter().map(|r| r.1).collect::<Vec<_>>());
            if found.is_some() {
                break;
            }
        }
        found.ok_or_else(wrong)?
    };
    if items.is_empty() {
        return Err(AppError::bad("The file has no orders in it."));
    }
    Ok(items)
}

// ---------------------------------------------------------------- the comparison

fn labels(rows: &[&Ours]) -> String {
    rows.iter().map(|r| r.label.as_str()).filter(|l| !l.is_empty()).collect::<IndexSet<_>>().into_iter().collect::<Vec<_>>().join(", ")
}

/// The differences between the file's items of one order and its rows in All Orders.
fn differences(file: &[Item], ours: &[Ours]) -> Vec<Value> {
    let mut out = vec![];
    let live: Vec<&Ours> = ours.iter().filter(|r| r.live()).collect();
    let rows: Vec<&Ours> = if live.is_empty() { ours.iter().collect() } else { live };
    // the name and the address are the same for the whole order: each different value in All Orders is shown once
    let mut text = |field: &str, theirs: fn(&Item) -> &str, mine: fn(&Ours) -> &str| {
        let good: Vec<&str> = file.iter().map(theirs).filter(|v| !v.is_empty()).collect();
        let Some(first) = good.first() else { return };
        let mut shown = HashSet::new();
        for r in &rows {
            let v = mine(r);
            if !good.iter().any(|g| plain(g) == plain(v)) && shown.insert(plain(v)) {
                out.push(json!({ "field": field, "file": first, "ours": one_line(v), "label": r.label }));
            }
        }
    };
    text("Customer name", |i| &i.customer, |r| &r.customer);
    text("Address", |i| &i.address, |r| &r.address);

    // the QTY of each product: rows of the same product are added up
    let mut want: IndexMap<String, (&str, i64, bool)> = IndexMap::new();
    for i in file {
        let w = want.entry(plain(&i.product)).or_insert((&i.product, 0, true));
        w.1 += i.qty.unwrap_or(0);
        w.2 &= i.qty.is_some();
    }
    let mut have: IndexMap<String, Vec<&Ours>> = IndexMap::new();
    for r in ours {
        have.entry(plain(&r.product)).or_default().push(r);
    }
    // a product with another wording: when the order has only one left on each side, they are the same item
    let left_file: Vec<String> = want.keys().filter(|k| !have.contains_key(*k)).cloned().collect();
    let left_ours: Vec<String> = have.keys().filter(|k| !want.contains_key(*k)).cloned().collect();
    if let ([f], [o]) = (left_file.as_slice(), left_ours.as_slice()) {
        let moved = have.shift_remove(o).unwrap_or_default();
        have.insert(f.clone(), moved);
    }
    for (key, (product, qty, known)) in &want {
        if !known {
            continue; // the file gives no QTY
        }
        let all: Vec<&Ours> = have.get(key).cloned().unwrap_or_default();
        let live: Vec<&Ours> = all.iter().copied().filter(|r| r.live()).collect();
        let sum = |v: &[&Ours]| v.iter().map(|r| r.qty).sum::<i64>();
        // (when every row is dead nothing is sent twice: one of them with the right QTY is enough)
        if !all.is_empty() && (*qty == sum(&all) || *qty == sum(&live) || (live.is_empty() && all.iter().any(|r| r.qty == *qty))) {
            continue;
        }
        let used = if live.is_empty() { &all } else { &live };
        let note = if used.is_empty() {
            "this item is not in All Orders".to_string()
        } else if used.len() > 1 {
            format!("this same product is on {} rows: {}", used.len(), labels(used))
        } else {
            String::new()
        };
        out.push(json!({ "field": "QTY", "file": qty.to_string(), "ours": sum(used).to_string(), "note": note, "product": product }));
    }
    for (key, all) in &have {
        let live: Vec<&Ours> = all.iter().copied().filter(|r| r.live()).collect();
        if !want.contains_key(key) && !live.is_empty() {
            let total: i64 = live.iter().map(|r| r.qty).sum();
            out.push(json!({ "field": "QTY", "file": "0", "ours": total.to_string(), "note": format!("{}: this item is not in the Michael's file", labels(&live)), "product": live[0].product }));
        }
    }
    out
}

struct Outcome {
    /// orders with a difference (the ones marked correct have `ok`)
    flagged: Vec<Value>,
    /// orders of the file that All Orders does not have
    missing: Vec<Value>,
    orders: usize,
}

type Cached = Option<((u64, u64), Arc<Outcome>)>;
static CACHE: Mutex<Cached> = Mutex::new(None);

/// Worked out again only when the orders, the file or the marks changed.
async fn compare(s: &AppState) -> AppResult<Arc<Outcome>> {
    let key = (s.version_now(), CHANGED.load(Ordering::Relaxed));
    if let Some((k, o)) = CACHE.lock().unwrap().as_ref() {
        if *k == key {
            return Ok(o.clone());
        }
    }
    let mut file: IndexMap<String, Vec<Item>> = IndexMap::new();
    let sql = "SELECT CAST(order_no AS CHAR), CAST(product AS CHAR), CAST(customer AS CHAR), CAST(address AS CHAR), qty FROM michaels_items ORDER BY order_no, line";
    for (order, product, customer, address, qty) in sqlx::query_as::<_, (String, String, String, String, Option<i32>)>(sql).fetch_all(&s.db).await? {
        file.entry(order.clone()).or_default().push(Item { order, product, customer, address, qty: qty.map(i64::from) });
    }
    let sql = "SELECT CAST(order_no AS CHAR), CAST(seen AS CHAR), CAST(by_name AS CHAR), DATE_FORMAT(at, '%Y-%m-%d %H:%i') FROM michaels_ok";
    let marks: HashMap<String, (String, String, String)> = sqlx::query_as::<_, (String, String, String, String)>(sql).fetch_all(&s.db).await?.into_iter().map(|(o, p, by, at)| (o, (p, by, at))).collect();
    let mut ours: HashMap<String, Vec<Ours>> = HashMap::new();
    if !file.is_empty() {
        let sch = s.schema();
        let names = ["Store Order No.", "Label Number", "Product Name", "Customer Name", "Address", "QTY", "Source Order Status", "Shipped to Customer", "Label Used", "Shipped to Amazon", "Store", "Tracking Status", "Package Not Received", "Notes", "PH Team Internal Notes"];
        let cols: Vec<String> = names.iter().map(|n| sch.c(n)).collect();
        for r in sqlx::query(&format!("SELECT rn, {} FROM orders_text WHERE {} <> '' ORDER BY rn", cols.join(", "), cols[0])).fetch_all(&s.db).await? {
            let t = |i: usize| r.try_get_unchecked::<String, _>(i).unwrap_or_default();
            let order = t(1).trim().to_uppercase();
            if file.contains_key(&order) {
                ours.entry(order).or_default().push(Ours {
                    rn: r.try_get::<u64, _>(0).unwrap_or(0),
                    label: t(2),
                    product: t(3),
                    customer: t(4),
                    address: t(5),
                    qty: to_qty(&t(6)).unwrap_or(0),
                    status: t(7),
                    shipped: [8, 9, 10].iter().any(|i| t(*i) == "TRUE"),
                    store: t(11),
                    tracking_status: t(12),
                    lost: t(13) == "TRUE",
                    notes: format!("{}\n{}", t(14), t(15)),
                    replaced: false,
                });
            }
        }
    }
    for rows in ours.values_mut().filter(|r| r.len() > 1) {
        find_replaced(rows);
    }
    let (mut flagged, mut missing) = (vec![], vec![]);
    for (order, items) in &file {
        let Some(rows) = ours.get(order) else {
            missing.push(json!({ "order": order, "customer": items[0].customer, "address": items[0].address, "items": items.iter().map(|i| json!({ "product": i.product, "qty": i.qty })).collect::<Vec<_>>() }));
            continue;
        };
        let diffs = differences(items, rows);
        if diffs.is_empty() {
            continue;
        }
        let seen = serde_json::to_string(&diffs).map_err(anyhow::Error::from)?;
        let ok = marks.get(order).filter(|m| m.0 == seen).map(|m| json!({ "by": m.1, "at": m.2 }));
        let uniq = |f: fn(&Ours) -> &str| rows.iter().map(f).filter(|x| !x.is_empty()).collect::<IndexSet<_>>().into_iter().collect::<Vec<_>>().join(", ");
        // there is still something to stop while one of its rows has not been sent (and is not cancelled)
        let shipped = !rows.iter().any(|r| !r.shipped && r.live());
        flagged.push(json!({
            "order": order, "rn": rows[0].rn, "label": uniq(|r| &r.label), "customer": items[0].customer, "product": uniq(|r| &r.product), "store": uniq(|r| &r.store), "status": uniq(|r| &r.status),
            "shipped": shipped, "diffs": diffs, "seen": seen, "ok": ok,
        }));
    }
    flagged.sort_by_key(|f| f["shipped"].as_bool()); // not shipped first
    let out = Arc::new(Outcome { flagged, missing, orders: file.len() });
    *CACHE.lock().unwrap() = Some((key, out.clone()));
    Ok(out)
}

// ---------------------------------------------------------------- the web side

/// Read the Michael's file (raw request body), keep it, and say how many of its orders are right.
pub async fn upload(CurrentUser(u): CurrentUser, State(s): State<AppState>, headers: HeaderMap, body: Bytes) -> AppResult<Json<Value>> {
    need_tab(&u, TAB)?;
    if body.is_empty() {
        return Err(AppError::bad("The file is empty."));
    }
    let name = percent_decode(headers.get("X-Filename").and_then(|v| v.to_str().ok()).unwrap_or("file.xlsx"));
    let items = {
        let name = name.clone();
        tokio::task::spawn_blocking(move || read_file(&body, &name)).await??
    };
    let mut orders: IndexMap<&str, Vec<&Item>> = IndexMap::new();
    for i in &items {
        orders.entry(&i.order).or_default().push(i);
    }
    let now = now_minute();
    let mut tx = s.db.begin().await?;
    let keys: Vec<&str> = orders.keys().copied().collect();
    for part in keys.chunks(1000) {
        let sql = format!("DELETE FROM michaels_items WHERE order_no IN ({})", vec!["?"; part.len()].join(","));
        let mut q = sqlx::query(&sql);
        for k in part {
            q = q.bind(*k);
        }
        q.execute(&mut *tx).await?;
    }
    let lines: Vec<(usize, &Item)> = orders.values().flat_map(|v| v.iter().enumerate().map(|(n, i)| (n, *i))).collect();
    for part in lines.chunks(500) {
        let sql = format!("INSERT INTO michaels_items (order_no, line, product, customer, address, qty, last_seen) VALUES {}", vec!["(?,?,?,?,?,?,?)"; part.len()].join(","));
        let mut q = sqlx::query(&sql);
        for (n, i) in part {
            q = q.bind(&i.order).bind(*n as u32).bind(&i.product).bind(&i.customer).bind(&i.address).bind(i.qty.and_then(|x| i32::try_from(x).ok())).bind(now);
        }
        q.execute(&mut *tx).await?;
    }
    tx.commit().await?;
    CHANGED.fetch_add(1, Ordering::Relaxed);
    let o = compare(&s).await?;
    let here = |v: &&Value| orders.contains_key(v["order"].as_str().unwrap_or(""));
    let bad = o.flagged.iter().filter(here).filter(|v| v["ok"].is_null()).count();
    let missing = o.missing.iter().filter(here).count();
    Ok(Json(json!({ "file": name, "lines": items.len(), "orders": orders.len(), "different": bad, "missing": missing, "same": orders.len().saturating_sub(bad + missing) })))
}

pub async fn list(CurrentUser(u): CurrentUser, State(s): State<AppState>) -> AppResult<Json<Value>> {
    need_tab(&u, TAB)?;
    let o = compare(&s).await?;
    let last: Option<String> = sqlx::query_scalar("SELECT DATE_FORMAT(MAX(last_seen), '%Y-%m-%d %H:%i') FROM michaels_items").fetch_one(&s.db).await?;
    let (done, open): (Vec<&Value>, Vec<&Value>) = o.flagged.iter().partition(|r| !r["ok"].is_null());
    Ok(Json(json!({
        "open": &open[..open.len().min(1000)], "done": &done[..done.len().min(1000)], "missing": &o.missing[..o.missing.len().min(1000)],
        "open_total": open.len(), "done_total": done.len(), "missing_total": o.missing.len(), "orders": o.orders, "last": last,
    })))
}

/// Mark an order's differences as correct, or take that back.
pub async fn mark(CurrentUser(u): CurrentUser, State(s): State<AppState>, Json(b): Json<Value>) -> AppResult<Json<Value>> {
    need_tab(&u, TAB)?;
    let order = b["order"].as_str().unwrap_or("");
    if b["ok"].as_bool().unwrap_or(false) {
        // what the person was looking at must still be the difference there is
        if !compare(&s).await?.flagged.iter().any(|f| f["order"] == b["order"] && f["seen"] == b["seen"]) {
            return Err(AppError::bad("This order was changed in the meantime. Check it again."));
        }
        sqlx::query("REPLACE INTO michaels_ok (order_no, seen, by_name, at) VALUES (?,?,?,?)").bind(order).bind(b["seen"].as_str().unwrap_or("")).bind(&u.name).bind(now_minute()).execute(&s.db).await?;
    } else {
        sqlx::query("DELETE FROM michaels_ok WHERE order_no = ?").bind(order).execute(&s.db).await?;
    }
    CHANGED.fetch_add(1, Ordering::Relaxed);
    Ok(Json(json!({ "ok": true })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(product: &str, qty: i64) -> Item {
        Item { order: "THP1-1".into(), product: product.into(), customer: "Ann O'Neil".into(), address: "12 Main St Tampa FL 33601".into(), qty: Some(qty) }
    }
    fn ours(product: &str, qty: i64) -> Ours {
        Ours { product: product.into(), qty, customer: "ANN O’NEIL ".into(), address: "12 Main St.  Tampa, FL 33601".into(), ..Default::default() }
    }
    fn fields(d: &[Value]) -> Vec<&str> {
        d.iter().map(|x| x["field"].as_str().unwrap()).collect()
    }

    #[test]
    fn capitals_spaces_and_punctuation_are_no_difference() {
        assert!(differences(&[file("Chair", 1)], &[ours("chair", 1)]).is_empty());
    }
    #[test]
    fn each_kind_of_difference() {
        assert_eq!(fields(&differences(&[file("Chair", 1)], &[Ours { customer: "Bob".into(), ..ours("Chair", 1) }])), ["Customer name"]);
        assert_eq!(fields(&differences(&[file("Chair", 1)], &[Ours { address: "13 Main St Tampa FL 33601".into(), ..ours("Chair", 1) }])), ["Address"]);
        assert_eq!(fields(&differences(&[file("Chair", 1)], &[Ours { address: String::new(), ..ours("Chair", 1) }])), ["Address"]);
        assert_eq!(fields(&differences(&[file("Chair", 2)], &[ours("Chair", 1)])), ["QTY"]);
    }
    #[test]
    fn qty_goes_by_product() {
        assert!(differences(&[file("Chair", 2), file("Table", 1)], &[ours("Table", 1), ours("Chair", 1), ours("Chair", 1)]).is_empty());
        assert_eq!(differences(&[file("Chair", 1)], &[ours("Chair", 1), ours("Chair", 1)])[0]["ours"], "2");
        assert_eq!(differences(&[file("Chair", 1), file("Table", 1)], &[ours("Chair", 1)])[0]["product"], "Table");
        assert_eq!(differences(&[file("Chair", 1)], &[ours("Chair", 1), ours("Table", 1)])[0]["product"], "Table");
        assert!(differences(&[file("Wooden chair", 1)], &[ours("Chair", 1)]).is_empty()); // another wording of the only item
    }
    #[test]
    fn a_cancelled_row_and_its_replacement_are_right() {
        assert!(differences(&[file("Chair", 1)], &[Ours { status: "Cancelled".into(), ..ours("Chair", 1) }, ours("Chair", 1)]).is_empty());
    }
    #[test]
    fn an_order_processed_again_is_right() {
        let twice = |first: Ours, second: Ours| {
            let mut rows = vec![Ours { label: "LN-1".into(), ..first }, Ours { label: "LN-2".into(), ..second }];
            find_replaced(&mut rows);
            differences(&[file("Chair", 1)], &rows).is_empty()
        };
        let c = || ours("Chair", 1);
        assert!(!twice(c(), c())); // nothing says why there are two
        assert!(twice(Ours { tracking_status: "Return to Amazon".into(), ..c() }, c()));
        assert!(twice(Ours { lost: true, ..c() }, c()));
        assert!(twice(c(), Ours { notes: "re p.o ln-1".into(), ..c() }));
        assert!(!twice(c(), Ours { notes: "re p.o LN-11".into(), ..c() }));
        assert!(twice(Ours { status: "Refunded".into(), ..c() }, Ours { status: "Cancelled".into(), ..c() }));
        // the new row is still checked
        assert!(!twice(Ours { status: "Refunded".into(), ..c() }, ours("Chair", 2)));
        assert!(!twice(Ours { status: "Refunded".into(), ..c() }, Ours { address: "9 Other St".into(), ..c() }));
    }
    #[test]
    fn the_header_is_found_by_name() {
        let row = |c: [&str; 5]| c.map(String::from).to_vec();
        let i = items_of(&[row(["Michaels Order Number\r", "Product Name", "Customer Name", "Address", "QTY"]), row(["thp1-1", "Chair", "Ann", "12  Main", "1.0"])]).unwrap();
        assert_eq!((i[0].order.as_str(), i[0].address.as_str(), i[0].qty), ("THP1-1", "12 Main", Some(1)));
        assert!(items_of(&[vec!["Order ID".into(), "Title".into()]]).is_none());
    }
}
