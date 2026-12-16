//! Audit: rows of All Orders whose Source Order Number looks like it belongs to another product.
//!
//! Every Amazon orders file that is read in the Amazon Orders tab leaves its Order IDs and Titles in `amazon_items`. A row's Product Name is
//! compared with the titles of its order number; when they have too little in common the row is flagged, because a wrong number pasted into
//! a row sends the wrong item to the customer. The comparison is made live, so a row leaves the list as soon as its number (or name) is
//! corrected. The names in All Orders are reworded Amazon titles, so it compares words, and a word counts more the rarer it is ("pillow"
//! says more than "christmas"). A person can mark a flagged row as correct.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};

use axum::extract::State;
use axum::response::Json;
use regex::Regex;
use serde_json::{json, Value};
use sqlx::Row;

use crate::amazon::Line;
use crate::auth::{need_tab, CurrentUser};
use crate::error::{AppError, AppResult};
use crate::orders_write::now_minute;
use crate::AppState;

const TAB: &str = "audit";
/// Less than this in common: flagged. Less than STRONG: almost certainly another product.
const FLAG: f64 = 0.40;
const STRONG: f64 = 0.20;

/// Goes up when the titles or the "correct" marks change (the orders have their own version).
static CHANGED: AtomicU64 = AtomicU64::new(0);
type Cached = Option<((u64, u64), Arc<Vec<Value>>)>;
static CACHE: Mutex<Cached> = Mutex::new(None);

/// The words of a name that say what the product is: no numbers, no 1-2 letter words, no plural s.
fn words(text: &str) -> HashSet<String> {
    static WORD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[a-z]+").unwrap());
    WORD.find_iter(&text.to_lowercase())
        .map(|m| m.as_str())
        .filter(|w| w.len() > 2)
        .map(|w| if w.len() > 3 && w.ends_with('s') && !w.ends_with("ss") { w[..w.len() - 1].to_string() } else { w.to_string() })
        .collect()
}

/// How rare each word is among the product names.
struct Weights {
    seen: HashMap<String, usize>,
    names: usize,
}

impl Weights {
    fn new<'a>(names: impl Iterator<Item = &'a HashSet<String>>) -> Weights {
        let mut w = Weights { seen: HashMap::new(), names: 0 };
        for set in names {
            w.names += 1;
            for x in set {
                *w.seen.entry(x.clone()).or_insert(0) += 1;
            }
        }
        w
    }
    fn of(&self, word: &str) -> f64 {
        ((self.names + 2) as f64 / (self.seen.get(word).copied().unwrap_or(0) + 1) as f64).ln()
    }
    /// 0..1: how much of the shorter name the other one has too. None when one of them has no words to compare.
    fn alike(&self, a: &HashSet<String>, b: &HashSet<String>) -> Option<f64> {
        let sum = |s: &HashSet<String>| s.iter().map(|w| self.of(w)).sum::<f64>();
        let least = sum(a).min(sum(b));
        (least > 0.0).then(|| a.intersection(b).map(|w| self.of(w)).sum::<f64>() / least)
    }
}

/// The Amazon order numbers in a cell (it can hold several, written in any way).
fn order_numbers(cell: &str) -> Vec<String> {
    static NO: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[0-9A-Z]{3}-\d{7}-\d{7}").unwrap());
    NO.find_iter(&cell.to_uppercase()).map(|m| m.as_str().to_string()).collect()
}

/// Remember what the file says each order is.
pub async fn remember(s: &AppState, lines: &[Line]) -> AppResult<()> {
    let mut seen = HashSet::new();
    let items: Vec<(String, &str)> = lines.iter().filter(|l| !l.title.is_empty()).map(|l| (l.order.to_uppercase(), l.title.as_str())).filter(|x| x.0.len() <= 40 && seen.insert(x.clone())).collect();
    let now = now_minute();
    let mut tx = s.db.begin().await?;
    for part in items.chunks(500) {
        let sql = format!("INSERT INTO amazon_items (order_no, title_key, title, last_seen) VALUES {} ON DUPLICATE KEY UPDATE last_seen = VALUES(last_seen)", vec!["(?, MD5(?), ?, ?)"; part.len()].join(","));
        let mut q = sqlx::query(&sql);
        for (order, title) in part {
            q = q.bind(order).bind(*title).bind(*title).bind(now);
        }
        q.execute(&mut *tx).await?;
    }
    tx.commit().await?;
    CHANGED.fetch_add(1, Ordering::Relaxed);
    Ok(())
}

/// Every flagged row, the ones marked correct included (`ok` says by whom). Worked out again only when something changed.
async fn flagged(s: &AppState) -> AppResult<Arc<Vec<Value>>> {
    let key = (s.version_now(), CHANGED.load(Ordering::Relaxed));
    if let Some((k, rows)) = CACHE.lock().unwrap().as_ref() {
        if *k == key {
            return Ok(rows.clone());
        }
    }
    let mut titles: HashMap<String, Vec<(String, HashSet<String>)>> = HashMap::new();
    for (order, title) in sqlx::query_as::<_, (String, String)>("SELECT CAST(order_no AS CHAR), CAST(title AS CHAR) FROM amazon_items").fetch_all(&s.db).await? {
        let w = words(&title);
        titles.entry(order).or_default().push((title, w));
    }
    let checked: HashMap<u64, (String, String, String, String)> =
        sqlx::query_as::<_, (u64, String, String, String, String)>("SELECT rn, CAST(order_no AS CHAR), CAST(product AS CHAR), CAST(by_name AS CHAR), DATE_FORMAT(at, '%Y-%m-%d %H:%i') FROM audit_ok")
            .fetch_all(&s.db)
            .await?
            .into_iter()
            .map(|(rn, o, p, by, at)| (rn, (o, p, by, at)))
            .collect();
    let sch = s.schema();
    let names = ["Source Order Number", "Product Name", "Label Number", "Store Order No.", "Customer Name", "Store", "Source Order Status", "Shipped to Customer", "Label Used", "Updated by", "Shipped to Amazon"];
    let cols: Vec<String> = names.iter().map(|n| sch.c(n)).collect();
    let db_rows = sqlx::query(&format!("SELECT rn, {} FROM orders_text WHERE {} <> '' AND {} <> ''", cols.join(", "), cols[0], cols[1])).fetch_all(&s.db).await?;
    let text = |r: &sqlx::mysql::MySqlRow, i: usize| r.try_get_unchecked::<String, _>(i).unwrap_or_default();
    let sets: Vec<HashSet<String>> = db_rows.iter().map(|r| words(&text(r, 2))).collect();
    let weights = Weights::new(sets.iter());
    let mut out: Vec<(bool, f64, Value)> = vec![];
    for (r, name) in db_rows.iter().zip(&sets) {
        // the best title of each of the row's order numbers; the worst of those numbers decides (one of two numbers can be the wrong one)
        let mut worst: Option<(f64, String, Vec<&str>)> = None;
        for order in order_numbers(&text(r, 1)) {
            let Some(items) = titles.get(&order) else { continue };
            let Some(best) = items.iter().filter_map(|(_, w)| weights.alike(name, w)).reduce(f64::max) else { continue };
            if worst.as_ref().is_none_or(|w| best < w.0) {
                worst = Some((best, order, items.iter().map(|(t, _)| t.as_str()).collect()));
            }
        }
        let Some((score, order, amazon)) = worst.filter(|w| w.0 < FLAG) else { continue };
        let rn = r.try_get::<u64, _>(0).unwrap_or(0);
        let ok = checked.get(&rn).filter(|c| c.0 == text(r, 1) && c.1 == text(r, 2)).map(|c| json!({ "by": c.2, "at": c.3 }));
        let shipped = [8, 9, 11].iter().any(|i| text(r, *i) == "TRUE");
        out.push((shipped, score, json!({
            "rn": rn, "order": order, "product": text(r, 2), "amazon": amazon, "match": (score * 100.0).round() as i64, "strong": score < STRONG, "label": text(r, 3), "store_order": text(r, 4),
            "customer": text(r, 5), "store": text(r, 6), "status": text(r, 7), "shipped": shipped, "updated_by": text(r, 10), "ok": ok,
        })));
    }
    out.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.total_cmp(&b.1))); // not shipped first (there is still time to stop those), then the least alike
    let rows = Arc::new(out.into_iter().map(|x| x.2).collect::<Vec<_>>());
    *CACHE.lock().unwrap() = Some((key, rows.clone()));
    Ok(rows)
}

/// How many rows of this file's orders are flagged and not yet checked by a person (shown in the import preview).
pub async fn count_for(s: &AppState, lines: &[Line]) -> AppResult<usize> {
    let orders: HashSet<String> = lines.iter().map(|l| l.order.to_uppercase()).collect();
    Ok(flagged(s).await?.iter().filter(|r| r["ok"].is_null() && orders.contains(r["order"].as_str().unwrap_or(""))).count())
}

pub async fn list(CurrentUser(u): CurrentUser, State(s): State<AppState>) -> AppResult<Json<Value>> {
    need_tab(&u, TAB)?;
    let rows = flagged(&s).await?;
    let (orders, last): (i64, Option<String>) = sqlx::query_as("SELECT COUNT(DISTINCT order_no), DATE_FORMAT(MAX(last_seen), '%Y-%m-%d %H:%i') FROM amazon_items").fetch_one(&s.db).await?;
    let pick = |done: bool| rows.iter().filter(|r| r["ok"].is_null() != done).take(1000).cloned().collect::<Vec<_>>();
    let n_ok = rows.iter().filter(|r| !r["ok"].is_null()).count();
    Ok(Json(json!({ "open": pick(false), "done": pick(true), "open_total": rows.len() - n_ok, "done_total": n_ok, "orders": orders, "last": last })))
}

/// Mark a flagged row as correct, or take that back.
pub async fn mark(CurrentUser(u): CurrentUser, State(s): State<AppState>, Json(b): Json<Value>) -> AppResult<Json<Value>> {
    need_tab(&u, TAB)?;
    let rn = b["rn"].as_u64().unwrap_or(0);
    if b["ok"].as_bool().unwrap_or(false) {
        let sch = s.schema();
        let row = sqlx::query(&format!("SELECT {}, {} FROM orders_text WHERE rn = ?", sch.c("Source Order Number"), sch.c("Product Name"))).bind(rn).fetch_optional(&s.db).await?;
        let Some(row) = row else { return Err(AppError::bad("That order no longer exists.")) };
        let t = |i: usize| row.try_get_unchecked::<String, _>(i).unwrap_or_default();
        // what the person was looking at must still be what the row holds
        if b["product"].as_str() != Some(t(1).as_str()) || !order_numbers(&t(0)).iter().any(|o| Some(o.as_str()) == b["order"].as_str()) {
            return Err(AppError::bad("This row was changed in the meantime. Check it again."));
        }
        sqlx::query("REPLACE INTO audit_ok (rn, order_no, product, by_name, at) VALUES (?,?,?,?,?)").bind(rn).bind(t(0)).bind(t(1)).bind(&u.name).bind(now_minute()).execute(&s.db).await?;
    } else {
        sqlx::query("DELETE FROM audit_ok WHERE rn = ?").bind(rn).execute(&s.db).await?;
    }
    CHANGED.fetch_add(1, Ordering::Relaxed);
    Ok(Json(json!({ "ok": true })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn score(row: &str, amazon: &str) -> f64 {
        let names: Vec<HashSet<String>> = [
            "Christmas Tree Snowflake Pillow Cover, Holiday Decorative Cushion", "24PCS Artificial Christmas Holly Berry Stem Picks, Red Berry Sprays for Xmas Tree",
            "21 Inch Pre Lit Christmas Wreath with Warm White LED Lights", "5ft Whimsical Christmas Tree with 150 LED Lights, Warm White", "8x10 Picture Frame Set of 4, Rustic Farmhouse Picture Frames",
            "12 Pack Animal Diamond Painting Kits", "12 Pack Thanksgiving Coloring Placemats for Kids", "Christmas Diamond Art Kits for Adults 12x16 Inch",
        ].iter().map(|n| words(n)).collect();
        Weights::new(names.iter()).alike(&words(row), &words(amazon)).unwrap()
    }

    #[test]
    fn a_reworded_title_is_the_same_product() {
        assert!(score("8x10 Picture Frame Set of 4, Rustic Farmhouse Picture Frames for Table or Wall Hanging", "LUCKYLIFE 8x10 Picture Frames Set of 4, Rustic Photo Frame 8 x 10 for Wall or Tabletop Display, Farmhouse Wood") > FLAG);
        assert!(score("Christmas Tree Snowflake Pillow Cover, Holiday Decorative Cushion", "AVOIN colorlife Christmas Trees Snowflakes Throw Pillow Covers 18x18 Holiday Cushion Case Decoration") > FLAG);
    }
    #[test]
    fn another_product_is_flagged_even_with_christmas_in_both() {
        assert!(score("Christmas Tree Snowflake Pillow Cover, Holiday Decorative Cushion", "Juegoal 21 Inch Pre Lit Christmas Wreath with 60 Warm White LED Lights") < STRONG);
        assert!(score("12 Pack Animal Diamond Painting Kits", "LUCKYLIFE 8x10 Picture Frame Set of 4, Rustic Farmhouse") < STRONG);
    }
    #[test]
    fn a_cell_can_hold_several_numbers() {
        assert_eq!(order_numbers("111-0064244-5761830 / 111-3770448-0145850|d01-1234567-1234567"), ["111-0064244-5761830", "111-3770448-0145850", "D01-1234567-1234567"]);
        assert!(order_numbers("STOCK").is_empty());
    }
}
