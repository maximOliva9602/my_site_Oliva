/* Промокоди для онлайн-замовлень: запис на послуги (/booking), абонементи (/abonement)
   і подарункові сертифікати.
   Знижка у відсотках, необовʼязкові: лише для обраних послуг (service — назви по рядках), бонус (текстом, напр.
   «+1 паріння у фітобочці»), термін дії, ліміт використань. Перевіряє і рахує сервер. */
const db = require("./db");
const catOf = require("./service-cat");

/* all — абонементи й сертифікати (так створені старі коди), any — ще й онлайн-запис */
const SCOPES = { booking: 1, any: 1, all: 1, abonement: 1, certificate: 1 };

function inScope(promoScope, scope) {
  if (promoScope === "any" || promoScope === scope) return true;
  return promoScope === "all" && scope !== "booking";
}

/* Обрані послуги промокоду; порожній список — будь-яка послуга */
function svcList(service) {
  return String(service || "").split("\n").map(function (s) { return s.trim(); }).filter(Boolean);
}

function svcMatches(list, name, exact) {
  if (!list.length) return true;
  const cat = catOf(name).toLowerCase(), full = String(name || "").toLowerCase();
  return list.some(function (w) {
    w = w.toLowerCase();
    return cat === w || (!exact && full.indexOf(w) !== -1);
  });
}

/* Знижка на позицію, до цілої гривні (суми в копійках) */
function discounted(kop, pct) {
  return pct ? Math.round(kop * (100 - pct) / 10000) * 100 : kop;
}

function normCode(c) { return String(c || "").trim().toUpperCase().replace(/\s+/g, ""); }

function todayKyiv() { return new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Kyiv" }); }

const MSG = {
  empty: "Введіть промокод",
  notfound: "Такого промокоду немає",
  expired: "Термін дії промокоду минув",
  usedup: "Промокод уже використано максимальну кількість разів",
  scope: "Цей промокод тут не діє",
  service: "Промокод діє лише для: %s",
  minsum: "Промокод діє на замовлення від %s грн",
};

/* services — назва(и) обраної послуги; amountKop — сума замовлення до знижки промокоду
   (не передана — мінімальну суму не перевіряємо, але повертаємо її в promo.min_sum).
   Повертає { ok, promo } або { ok:false, error }. */
function check(code, scope, services, amountKop) {
  const c = normCode(code);
  if (!c) return { ok: false, error: MSG.empty };
  const p = db.prepare("SELECT * FROM promo_codes WHERE code=? AND active=1").get(c);
  if (!p) return { ok: false, error: MSG.notfound };
  if (p.expires && p.expires < todayKyiv()) return { ok: false, error: MSG.expired };
  if (p.max_uses && p.uses >= p.max_uses) return { ok: false, error: MSG.usedup };
  if (!inScope(p.scope, scope)) return { ok: false, error: MSG.scope };
  const only = svcList(p.service);
  if (only.length) {
    const names = (Array.isArray(services) ? services : [services]).filter(Boolean);
    if (!names.some(function (n) { return svcMatches(only, n, scope === "booking"); })) {
      const shown = only.slice(0, 5).join(", ") + (only.length > 5 ? " та ін." : "");
      return { ok: false, error: MSG.service.replace("%s", shown) };
    }
  }
  if (p.min_sum && amountKop != null && amountKop < p.min_sum * 100) {
    return { ok: false, error: MSG.minsum.replace("%s", String(p.min_sum).replace(/\B(?=(\d{3})+(?!\d))/g, " ")) };
  }
  return { ok: true, promo: { code: p.code, discount: p.discount, bonus: p.bonus || "", service: p.service || "", min_sum: p.min_sum || 0,
    pack_discounts: parsePacks(p.pack_discounts) } };
}

function parsePacks(raw) {
  try { const o = raw ? JSON.parse(raw) : null; return o && typeof o === "object" && Object.keys(o).length ? o : null; }
  catch (e) { return null; }
}

/* Знижка промокоду для пакета абонемента: якщо задано окремі % за пакетами —
   беремо їх (для пакета без свого % — 0, лишається звичайна знижка пакета),
   інакше загальну знижку промокоду. */
function packDiscount(promo, sessions) {
  if (promo.pack_discounts) return Number(promo.pack_discounts[String(sessions)]) || 0;
  return promo.discount;
}

/* Онлайн-запис: items = [{ name, price(коп) }] (основна послуга й додаткові).
   Знижка діє лише на обрані в промокоді послуги.
   Повертає { ok, promo, prices:[коп], full, total } або { ok:false, error }. */
function quoteBooking(code, items) {
  const full = items.reduce(function (s, i) { return s + i.price; }, 0);
  const r = check(code, "booking", items.map(function (i) { return i.name; }), full);
  if (!r.ok) return r;
  const only = svcList(r.promo.service);
  const prices = items.map(function (i) {
    return svcMatches(only, i.name, true) ? discounted(i.price, r.promo.discount) : i.price;
  });
  return { ok: true, promo: r.promo, prices: prices, full: full,
    total: prices.reduce(function (s, v) { return s + v; }, 0) };
}

function markUsed(code) {
  db.prepare("UPDATE promo_codes SET uses=uses+1 WHERE code=?").run(normCode(code));
}

function list() {
  return db.prepare("SELECT * FROM promo_codes ORDER BY active DESC, created_at DESC").all();
}

/* Повертає { ok, id } або { ok:false, error } */
function create(v) {
  const code = normCode(v.code);
  if (!/^[A-ZА-ЯІЇЄҐ0-9_-]{2,30}$/.test(code)) return { ok: false, error: "Код: 2–30 літер/цифр без пробілів" };
  const scope = SCOPES[v.scope] ? v.scope : null;
  if (!scope) return { ok: false, error: "Оберіть, на що діє промокод" };
  const discount = Number(v.discount);
  if (!Number.isInteger(discount) || discount < 0 || discount > 90) return { ok: false, error: "Знижка: ціле число від 0 до 90" };
  const bonus = String(v.bonus || "").trim().slice(0, 200);
  const packs = {};
  Object.keys(v.pack_discounts || {}).forEach(function (k) {
    const raw = v.pack_discounts[k];
    if (raw === "" || raw == null) return;
    const n = Number(raw);
    if (!/^\d{1,3}$/.test(k) || !Number.isInteger(n) || n < 0 || n > 90) { packs.__bad = 1; return; }
    packs[k] = n;
  });
  if (packs.__bad) return { ok: false, error: "Знижка за пакет: ціле число від 0 до 90" };
  if (!discount && !bonus && !Object.keys(packs).length) return { ok: false, error: "Вкажіть знижку або бонус" };
  const expires = String(v.expires || "").trim();
  if (expires && !/^\d{4}-\d{2}-\d{2}$/.test(expires)) return { ok: false, error: "Некоректна дата" };
  const maxUses = v.max_uses === "" || v.max_uses == null ? null : Number(v.max_uses);
  if (maxUses !== null && (!Number.isInteger(maxUses) || maxUses < 1)) return { ok: false, error: "Ліміт: ціле число від 1" };
  const minSum = v.min_sum === "" || v.min_sum == null ? null : Number(v.min_sum);
  if (minSum !== null && (!Number.isInteger(minSum) || minSum < 1)) return { ok: false, error: "Мінімальна сума: ціле число грн" };
  const service = svcList([].concat(v.services || v.service || []).join("\n")).slice(0, 100).join("\n").slice(0, 4000);
  if (db.prepare("SELECT 1 FROM promo_codes WHERE code=?").get(code)) return { ok: false, error: "Такий код уже є" };
  const info = db.prepare(
    "INSERT INTO promo_codes (code,scope,discount,bonus,service,expires,max_uses,uses,active,created_at,min_sum,pack_discounts) VALUES (?,?,?,?,?,?,?,0,1,?,?,?)"
  ).run(code, scope, discount, bonus || null, service || null, expires || null, maxUses, Date.now(), minSum, Object.keys(packs).length ? JSON.stringify(packs) : null);
  return { ok: true, id: info.lastInsertRowid };
}

module.exports = { packDiscount, check, quoteBooking, svcList, svcMatches, discounted, markUsed, list, create, catOf, normCode };
