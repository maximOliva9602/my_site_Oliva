/* Сторінка онлайн-замовлення абонементів (/abonement): налаштування, послуги, ціна,
   замовлення. Ціну ЗАВЖДИ рахує сервер з прайсу — клієнту не довіряємо. Оплати
   онлайн немає: замовлення йде власнику (Telegram + кабінет), як сертифікат. */
const db = require("./db");

const KEY = "abon_page";
const DEFAULTS = {
  enabled: false,
  title: "Абонементи на масаж",
  subtitle: "Оберіть послугу та кількість сеансів — знижка вже врахована в ціні.",
  cover: "",
  /* як у CRM при оформленні абонемента: 5+ → 5%, 10+ → 10%, 15+ → 13% */
  packs: [{ sessions: 5, discount: 5 }, { sessions: 10, discount: 10 }, { sessions: 15, discount: 13 }],
};

function read() {
  try {
    const r = db.prepare("SELECT value FROM app_settings WHERE key=?").get(KEY);
    return Object.assign({}, DEFAULTS, r ? JSON.parse(r.value) : {});
  } catch (e) { return Object.assign({}, DEFAULTS); }
}

/* Повертає очищені налаштування або null, якщо значення некоректні. */
function save(v) {
  const cur = read();
  const out = {
    enabled: v.enabled === undefined ? cur.enabled : !!v.enabled,
    title: v.title === undefined ? cur.title : String(v.title).trim().slice(0, 120) || DEFAULTS.title,
    subtitle: v.subtitle === undefined ? cur.subtitle : String(v.subtitle).trim().slice(0, 300),
    cover: cur.cover,
    packs: cur.packs,
  };
  if (v.cover !== undefined) {
    const c = String(v.cover);
    if (c && !/^\/api\/blog-img\/[a-z0-9]+\.[a-z0-9]+$/i.test(c)) return null;
    out.cover = c;
  }
  if (v.packs !== undefined) {
    if (!Array.isArray(v.packs)) return null;
    const packs = [];
    for (const p of v.packs) {
      const n = Number(p && p.sessions), d = Number(p && p.discount);
      if (!Number.isInteger(n) || n < 2 || n > 50) return null;
      if (!(d >= 0 && d <= 70)) return null;
      if (!packs.some(function (x) { return x.sessions === n; })) packs.push({ sessions: n, discount: Math.round(d) });
    }
    if (!packs.length || packs.length > 6) return null;
    out.packs = packs.sort(function (a, b) { return a.sessions - b.sessions; });
  }
  db.prepare("INSERT INTO app_settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .run(KEY, JSON.stringify(out));
  return out;
}

/* Послуги, на які можна купити абонемент (без додаткових опцій). */
function services() {
  return db.prepare(
    `SELECT id, name, duration_min, price, image_url, category FROM services
      WHERE active=1 AND price>0 AND duration_min>0 AND COALESCE(category,'') != 'Додаткові послуги'
      ORDER BY sort_order, id`
  ).all();
}

/* Ціни в копійках; округлення до гривні, як у CRM (subTotalUAH). */
function priceFor(service, pack) {
  const full = service.price * pack.sessions;
  const price = Math.round((full / 100) * (1 - pack.discount / 100)) * 100;
  return { full: full, price: price };
}

/* Перевіряє замовлення і зберігає. Повертає { ok, order } або { ok:false, code, error }. */
function createOrder(d) {
  const st = read();
  if (!st.enabled) return { ok: false, code: 403, error: "disabled" };
  const name = String(d.name || "").trim().slice(0, 80);
  const phone = String(d.phone || "").trim().slice(0, 30);
  const comment = String(d.comment || "").trim().slice(0, 500);
  if (!name || phone.replace(/\D/g, "").length < 9) return { ok: false, code: 400, error: "missing fields" };
  const service = services().find(function (s) { return s.id === Number(d.service_id); });
  const pack = st.packs.find(function (p) { return p.sessions === Number(d.sessions); });
  if (!service || !pack) return { ok: false, code: 400, error: "bad choice" };
  /* подвійне натискання / спам з одного номера */
  const recent = db.prepare("SELECT 1 FROM abon_orders WHERE phone=? AND created_at>?").get(phone, Date.now() - 30000);
  if (recent) return { ok: false, code: 429, error: "too fast" };
  /* Промокод: знижка = більша з пакетної та промокодової, плюс бонус */
  let promo = null;
  if (String(d.promo || "").trim()) {
    const pc = require("./promos").check(d.promo, "abonement", service.name, priceFor(service, pack).price);
    if (!pc.ok) return { ok: false, code: 400, error: "promo", message: pc.error };
    promo = pc.promo;
  }
  const discount = Math.max(pack.discount, promo ? require("./promos").packDiscount(promo, pack.sessions) : 0);
  const p = priceFor(service, { sessions: pack.sessions, discount: discount });
  const info = db.prepare(
    `INSERT INTO abon_orders (name,phone,service_id,service_name,sessions,full_price,discount,price,comment,status,created_at,promo,bonus)
     VALUES (?,?,?,?,?,?,?,?,?,'new',?,?,?)`
  ).run(name, phone, service.id, service.name, pack.sessions, p.full, discount, p.price, comment || null, Date.now(),
        promo ? promo.code : null, promo && promo.bonus ? promo.bonus : null);
  if (promo) require("./promos").markUsed(promo.code);
  return { ok: true, order: { id: info.lastInsertRowid, name, phone, service_name: service.name, sessions: pack.sessions, discount: discount, full: p.full, price: p.price, comment,
    promo: promo ? promo.code : null, bonus: promo && promo.bonus ? promo.bonus : null } };
}

module.exports = { read, save, services, priceFor, createOrder };
