/* Промокоди для онлайн-замовлень: абонементи (/abonement) і подарункові сертифікати.
   Знижка у відсотках, необовʼязкові: лише для певної послуги, бонус (текстом, напр.
   «+1 паріння у фітобочці»), термін дії, ліміт використань. Перевіряє і рахує сервер. */
const db = require("./db");

const SCOPES = { all: 1, abonement: 1, certificate: 1 };

function normCode(c) { return String(c || "").trim().toUpperCase().replace(/\s+/g, ""); }

/* Базова назва послуги без рівня й тривалості — як OlivaServiceGroups.parseName().cat */
function catOf(name) {
  return String(name || "")
    .replace(/\s*\((Топ Майстер|Майстер|Експерт)\)/g, "")
    .replace(/\s*\(\s*\d+\s*(?:хв|год)\s*\)\s*$/, "")
    .replace(/\s+\d+\s*хв.*$/, "").replace(/\s+\d+\s*год.*$/, "")
    .trim();
}

function todayKyiv() { return new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Kyiv" }); }

const MSG = {
  empty: "Введіть промокод",
  notfound: "Такого промокоду немає",
  expired: "Термін дії промокоду минув",
  usedup: "Промокод уже використано максимальну кількість разів",
  scope: "Цей промокод тут не діє",
  service: "Промокод діє лише для послуги «%s»",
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
  if (p.scope !== "all" && p.scope !== scope) return { ok: false, error: MSG.scope };
  if (p.service) {
    const want = p.service.toLowerCase();
    const list = (Array.isArray(services) ? services : [services]).filter(Boolean);
    if (!list.some(function (n) { return catOf(n).toLowerCase() === want || String(n).toLowerCase().indexOf(want) !== -1; })) {
      return { ok: false, error: MSG.service.replace("%s", p.service) };
    }
  }
  if (p.min_sum && amountKop != null && amountKop < p.min_sum * 100) {
    return { ok: false, error: MSG.minsum.replace("%s", String(p.min_sum).replace(/\B(?=(\d{3})+(?!\d))/g, " ")) };
  }
  return { ok: true, promo: { code: p.code, discount: p.discount, bonus: p.bonus || "", service: p.service || "", min_sum: p.min_sum || 0 } };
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
  if (!discount && !bonus) return { ok: false, error: "Вкажіть знижку або бонус" };
  const expires = String(v.expires || "").trim();
  if (expires && !/^\d{4}-\d{2}-\d{2}$/.test(expires)) return { ok: false, error: "Некоректна дата" };
  const maxUses = v.max_uses === "" || v.max_uses == null ? null : Number(v.max_uses);
  if (maxUses !== null && (!Number.isInteger(maxUses) || maxUses < 1)) return { ok: false, error: "Ліміт: ціле число від 1" };
  const minSum = v.min_sum === "" || v.min_sum == null ? null : Number(v.min_sum);
  if (minSum !== null && (!Number.isInteger(minSum) || minSum < 1)) return { ok: false, error: "Мінімальна сума: ціле число грн" };
  const service = String(v.service || "").trim().slice(0, 150);
  if (db.prepare("SELECT 1 FROM promo_codes WHERE code=?").get(code)) return { ok: false, error: "Такий код уже є" };
  const info = db.prepare(
    "INSERT INTO promo_codes (code,scope,discount,bonus,service,expires,max_uses,uses,active,created_at,min_sum) VALUES (?,?,?,?,?,?,?,0,1,?,?)"
  ).run(code, scope, discount, bonus || null, service || null, expires || null, maxUses, Date.now(), minSum);
  return { ok: true, id: info.lastInsertRowid };
}

module.exports = { check, markUsed, list, create, catOf, normCode };
