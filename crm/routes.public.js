/* ============================================================
   crm/routes.public.js — публічний онлайн-запис (без авторизації).
   Потік: послуга -> майстер(або «будь-який») -> дата -> вільні
   слоти -> ім'я+телефон -> підтвердження. Бронь у транзакції з
   повторною перевіркою накладок (захист від подвійного запису).
   ============================================================ */

const crypto = require("crypto");
const express = require("express");
const db = require("./db");
const tz = require("./tz");
const slots = require("./slots");
const notify = require("./notify");
const clientTelegram = require("./client-telegram");

const router = express.Router();
const clean = function (s, max) { return String(s == null ? "" : s).slice(0, max || 200).trim(); };

/* Рейтинг (середній) і к-ть відгуків майстра за таблицею reviews */
const ratingStmt = db.prepare(
  "SELECT ROUND(AVG(rating),1) AS avg, COUNT(*) AS cnt FROM reviews WHERE master_id = ?"
);
function attachStats(m) {
  const r = ratingStmt.get(m.id);
  m.reviews_count = (r && r.cnt) || 0;
  m.rating = m.reviews_count ? r.avg : null;
  return m;
}

/* Всі активні майстри з фото та рівнем. show_on_site НЕ фільтруємо тут —
   він ховає майстра лише з лендінгу (команда на головній, server.js
   /api/masters), а онлайн-запис і далі має пропонувати його клієнтам. */
router.get("/all-masters", function (req, res) {
  const masters = db.prepare(
    "SELECT id, name, photo, level, experience_years, branch_id FROM masters WHERE active = 1 ORDER BY sort_order, id"
  ).all();
  const svcStmt = db.prepare("SELECT service_id FROM master_services WHERE master_id = ?");
  masters.forEach(function (m) {
    m.service_ids = svcStmt.all(m.id).map(function (r) { return r.service_id; });
    /* Де майстер працює — прив'язка або графік у філії (див. slots.masterBranchIds). */
    m.branch_ids = slots.masterBranchIds(m.id);
    attachStats(m);
  });
  res.json({ ok: true, masters: masters });
});

/* Філії — для кроку "Оберіть філію" в онлайн-записі (лише коли власник
   увімкнув перемикач "booking_branch_step" у CRM і філій більше однієї —
   з однією філією цей крок для клієнта не має сенсу). */
router.get("/branches", function (req, res) {
  const setting = db.prepare("SELECT value FROM app_settings WHERE key='booking_branch_step'").get();
  const enabled = !!setting && setting.value === "1";
  const branches = db.prepare(
    "SELECT id, name, photo, address, subtitle, nearby, photos FROM branches WHERE active=1 ORDER BY sort_order, id"
  ).all();
  /* Порожній список = філія надає всі послуги (див. branch_services у db.js).
     Онлайн-запис у такому разі нічого не фільтрує. */
  const svcStmt = db.prepare("SELECT service_id FROM branch_services WHERE branch_id=?");
  branches.forEach(function (b) {
    b.service_ids = svcStmt.all(b.id).map(function (r) { return r.service_id; });
    /* Галерея: JSON-масив; у старих філій його немає — тоді єдине photo. */
    let list = [];
    if (b.photos) { try { const a = JSON.parse(b.photos); if (Array.isArray(a)) list = a; } catch (e) {} }
    if (!list.length && b.photo) list = [b.photo];
    b.photos = list;
  });
  res.json({ ok: true, enabled: enabled && branches.length > 1, branches: branches });
});

/* Перевірка промокоду: scope = abonement|certificate, service — назва(и) обраної послуги */
/* Спливаюче оголошення на головній: віддаємо лише коли воно ввімкнене й має текст. */
router.get("/popup", function (req, res) {
  const p = require("./site-popup").load(db);
  res.set("Cache-Control", "no-store");
  if (!p.enabled || (!p.title && !p.text && !p.image)) return res.json({ ok: true, enabled: false });
  res.json({ ok: true, enabled: true, id: p.updated, title: p.title, text: p.text, btn: p.btn, target: p.target, promo: p.promo, seconds: p.seconds, image: p.image, buttons: p.buttons });
});

router.get("/promo", function (req, res) {
  /* Онлайн-запис: ids — основна послуга й додаткові, ціни беремо з бази */
  if (req.query.scope === "booking") {
    const get = db.prepare("SELECT name, price FROM services WHERE id=? AND active=1");
    const items = String(req.query.ids || "").split(",").slice(0, 21)
      .map(function (id) { return get.get(parseInt(id, 10) || 0); }).filter(Boolean);
    const b = require("./promos").quoteBooking(req.query.code, items);
    return res.json(b.ok
      ? { ok: true, code: b.promo.code, discount: b.promo.discount, bonus: b.promo.bonus, full: b.full, total: b.total }
      : { ok: false, error: b.error });
  }
  const scope = req.query.scope === "certificate" ? "certificate" : "abonement";
  const services = [].concat(req.query.service || []).map(String);
  const amount = req.query.amount != null && req.query.amount !== "" ? Number(req.query.amount) : null;
  const r = require("./promos").check(req.query.code, scope, services, Number.isFinite(amount) ? amount : null);
  res.json(r.ok ? { ok: true, discount: r.promo.discount, bonus: r.promo.bonus, service: r.promo.service, code: r.promo.code, min_sum: r.promo.min_sum, pack_discounts: r.promo.pack_discounts } : { ok: false, error: r.error });
});

/* Сторінка абонементів: налаштування й послуги */
router.get("/abonement", function (req, res) {
  const ab = require("./abonements");
  const st = ab.read();
  res.json({ ok: true, enabled: st.enabled, title: st.title, subtitle: st.subtitle, cover: st.cover, packs: st.packs,
    services: ab.services().map(function (s) { return { id: s.id, name: s.name, duration_min: s.duration_min, price: s.price, image_url: s.image_url }; }) });
});

/* Рейтинг Google для головної (лише заповнені студії) */
router.get("/google-rating", function (req, res) {
  res.json({ ok: true, studios: require("./google-rating").publicList() });
});

/* Активні послуги */
router.get("/services", function (req, res) {
  const rows = db.prepare(
    "SELECT id, name, duration_min, price, image_url, category, extra_groups, featured, description FROM services WHERE active = 1 ORDER BY sort_order, id"
  ).all();
  res.json({ ok: true, services: rows });
});

/* Активні майстри, доступні на конкретну дату (враховує overrides + тижневий) */
router.get("/available-masters", function (req, res) {
  const date = clean(req.query.date, 10);
  if (!tz.isDate(date)) return res.status(400).json({ ok: false, error: "bad date" });
  const weekday = tz.weekdayOf(date);
  const masters = db.prepare(
    "SELECT id, name, photo, level, experience_years FROM masters WHERE active=1 ORDER BY sort_order, id"
  ).all();
  const svcStmt = db.prepare("SELECT service_id FROM master_services WHERE master_id=?");
  const ovStmt  = db.prepare("SELECT is_off FROM master_day_overrides WHERE master_id=? AND date=?");
  const schStmt = db.prepare("SELECT 1 FROM master_schedule WHERE master_id=? AND weekday=?");
  const available = masters.filter(function (m) {
    const ov = ovStmt.get(m.id, date);
    if (ov != null) return !ov.is_off;       // override beats weekly
    return !!schStmt.get(m.id, weekday);     // no override → weekly schedule
  });
  available.forEach(function (m) {
    m.service_ids = svcStmt.all(m.id).map(function (r) { return r.service_id; });
    attachStats(m);
  });
  res.json({ ok: true, masters: available });
});

/* Майстри, що надають послугу (+ прапорець «будь-який» на фронті) */
router.get("/masters", function (req, res) {
  const serviceId = parseInt(req.query.service, 10);
  if (!serviceId) return res.status(400).json({ ok: false, error: "service required" });
  const rows = db.prepare(
    `SELECT m.id, m.name FROM masters m
       JOIN master_services ms ON ms.master_id = m.id
      WHERE ms.service_id = ? AND m.active = 1
      ORDER BY m.sort_order, m.id`
  ).all(serviceId);
  res.json({ ok: true, masters: rows });
});

/* Вільні слоти. master=ID або 'any'. */
router.get("/slots", function (req, res) {
  const serviceId = parseInt(req.query.service, 10);
  const date = clean(req.query.date, 10);
  const master = clean(req.query.master, 10);
  if (!serviceId || !tz.isDate(date)) return res.status(400).json({ ok: false, error: "bad params" });
  const svc = db.prepare("SELECT duration_min FROM services WHERE id = ? AND active = 1").get(serviceId);
  if (!svc) return res.status(404).json({ ok: false, error: "service not found" });
  // Додатковий час обраних add-on'ів (щоб вільні слоти враховували повну тривалість)
  const extraMin = Math.max(0, Math.min(600, parseInt(req.query.extra, 10) || 0));
  const totalDur = svc.duration_min + extraMin;

  /* Філія звужує графік: майстер може мати різні години на різних адресах. */
  const branchQ = parseInt(req.query.branch, 10) || 0;
  if (!master || master === "any") {
    const list = slots.freeSlotsAny(serviceId, date, totalDur, undefined, branchQ);
    return res.json({
      ok: true, any: true,
      slots: list.map(function (s) { return { start_min: s.start_min, time: tz.fmtMin(s.start_min), masterIds: s.masterIds }; }),
    });
  }
  const masterId = parseInt(master, 10);
  const list = slots.freeSlots(masterId, date, totalDur, undefined, branchQ);
  res.json({
    ok: true, any: false,
    slots: list.map(function (m) { return { start_min: m, time: tz.fmtMin(m) }; }),
  });
});

/* Найближчі вільні віконця кожного майстра (прев'ю на кроці вибору майстра).
   services=CSV id послуг категорії; для кожного майстра беремо найкоротшу
   тривалість серед його послуг категорії й скануємо до 14 днів наперед. */
router.get("/next-slots", function (req, res) {
  const ids = String(req.query.services || "")
    .split(",").map(function (x) { return parseInt(x, 10); })
    .filter(function (x) { return x > 0; }).slice(0, 60);
  const extra = Math.max(0, Math.min(600, parseInt(req.query.extra, 10) || 0));
  if (!ids.length) return res.json({ ok: true, masters: {} });

  const ph = ids.map(function () { return "?"; }).join(",");
  const svcRows = db.prepare("SELECT id, duration_min FROM services WHERE active=1 AND id IN (" + ph + ")").all.apply(
    db.prepare("SELECT id, duration_min FROM services WHERE active=1 AND id IN (" + ph + ")"), ids);
  if (!svcRows.length) return res.json({ ok: true, masters: {} });
  const durById = {}; svcRows.forEach(function (s) { durById[s.id] = s.duration_min; });
  const vids = svcRows.map(function (s) { return s.id; });
  const vph = vids.map(function () { return "?"; }).join(",");

  const provStmt = db.prepare("SELECT ms.master_id, ms.service_id FROM master_services ms JOIN masters m ON m.id=ms.master_id WHERE m.active=1 AND ms.service_id IN (" + vph + ")");
  const provRows = provStmt.all.apply(provStmt, vids);
  const masterDur = {};
  provRows.forEach(function (r) {
    const d = durById[r.service_id]; if (!d) return;
    if (masterDur[r.master_id] == null || d < masterDur[r.master_id]) masterDur[r.master_id] = d;
  });

  function addDays(dateStr, n) {
    const p = dateStr.split("-").map(Number);
    const dt = new Date(Date.UTC(p[0], p[1] - 1, p[2]));
    dt.setUTCDate(dt.getUTCDate() + n);
    return dt.toISOString().slice(0, 10);
  }
  const today = tz.nowKyiv().date;
  const nextBranch = parseInt(req.query.branch, 10) || 0;
  const out = {};
  Object.keys(masterDur).forEach(function (midStr) {
    const mid = parseInt(midStr, 10);
    const dur = masterDur[mid] + extra;
    for (let i = 0; i < 14; i++) {
      const date = addDays(today, i);
      const free = slots.freeSlots(mid, date, dur, undefined, nextBranch);
      if (free.length) {
        out[mid] = { date: date, today: i === 0, times: free.slice(0, 30).map(function (m) { return tz.fmtMin(m); }) };
        break;
      }
    }
  });
  res.json({ ok: true, masters: out });
});

/* Максимальна тривалість, яку можна вписати від обраного старту (для гейту
   додаткових послуг: показуємо/дозволяємо лише ті, що влазять у вільний час). */
router.get("/max-duration", function (req, res) {
  const masterId = parseInt(req.query.master, 10);
  const date = clean(req.query.date, 10);
  const start = parseInt(req.query.start, 10);
  if (!masterId || !tz.isDate(date) || !(start >= 0)) {
    return res.status(400).json({ ok: false, error: "bad params" });
  }
  const max = slots.maxDurationFrom(masterId, date, start);
  res.json({ ok: true, max: max });
});

/* Створити запис (status=pending). */
router.post("/book", function (req, res) {
  const d = req.body || {};
  const serviceId = parseInt(d.service, 10);
  const date = clean(d.date, 10);
  const startMin = parseInt(d.start_min, 10);
  const name = clean(d.name, 100);
  const phoneRaw = clean(d.phone, 30);
  const comment = clean(d.comment, 500);
  let branchId = parseInt(d.branch, 10) || null;
  let master = clean(d.master, 10);

  if (!serviceId || !tz.isDate(date) || !(startMin >= 0) || !name || !phoneRaw) {
    return res.status(400).json({ ok: false, error: "missing fields" });
  }
  const phone = tz.normPhone(phoneRaw);
  if (phone.length < 7) return res.status(400).json({ ok: false, error: "bad phone" });

  const svc = db.prepare("SELECT id, name, duration_min, price FROM services WHERE id = ? AND active = 1").get(serviceId);
  if (!svc) return res.status(404).json({ ok: false, error: "service not found" });

  /* Додаткові послуги (add-on'и): [{id, name, duration_min, price(коп)}].
     Якщо прийшов id — тривалість і ціну беремо З БАЗИ, а не з того, що
     прислав браузер: інакше сторінка запису з застарілим прайсом (або
     підроблений запит) записує клієнта за неправильною сумою, і CRM
     розходиться з адмінкою. Без id лишаємо надіслані значення — так
     створюються ручні позиції з CRM. */
  const stmtExtraSvc = db.prepare("SELECT id, name, duration_min, price FROM services WHERE id = ? AND active = 1");
  let extraList = [], extraNames = [], extraMin = 0;
  try {
    const extras = d.extra_services ? JSON.parse(d.extra_services) : null;
    if (Array.isArray(extras) && extras.length) {
      const list = extras.slice(0, 20).map(function (ex) {
        const exId = parseInt(ex && ex.id, 10) || 0;
        const row = exId ? stmtExtraSvc.get(exId) : null;
        extraNames.push(row ? row.name : String((ex && ex.name) || ""));
        if (row) {
          return {
            id: row.id,
            name: clean(String(ex && ex.name != null ? ex.name : row.name), 120),
            duration_min: Math.max(0, Math.min(600, row.duration_min || 0)),
            price: Math.max(0, row.price || 0),
          };
        }
        return {
          name: clean(String(ex && ex.name != null ? ex.name : ""), 120),
          duration_min: Math.max(0, Math.min(600, parseInt(ex && ex.duration_min, 10) || 0)),
          price: Math.max(0, parseInt(ex && ex.price, 10) || 0),
        };
      });
      extraList = list;
      list.forEach(function (ex) { extraMin += ex.duration_min; });
    }
  } catch (e) { /* ignore bad JSON */ }
  const totalDur = svc.duration_min + extraMin;

  /* Промокод: знижка на обрані в ньому послуги. У додаткових лишаємо й повну
     ціну (full), а price — зі знижкою, щоб сума запису й зарплата сходились. */
  const priceItems = [{ name: svc.name, price: svc.price }].concat(extraList.map(function (ex, i) {
    return { name: extraNames[i], price: ex.price };
  }));
  let promo = null, prices = priceItems.map(function (i) { return i.price; });
  if (String(d.promo || "").trim()) {
    const q = require("./promos").quoteBooking(d.promo, priceItems);
    if (!q.ok) return res.status(400).json({ ok: false, error: "promo", message: q.error });
    promo = q.promo; prices = q.prices;
    extraList.forEach(function (ex, i) {
      if (prices[i + 1] !== ex.price) { ex.full = ex.price; ex.price = prices[i + 1]; }
    });
  }
  const totalPrice = prices.reduce(function (s, v) { return s + v; }, 0);
  const extraServices = extraList.length ? JSON.stringify(extraList) : null;
  let fullComment = comment;
  if (promo) {
    const fullSum = priceItems.reduce(function (s, i) { return s + i.price; }, 0);
    fullComment = ("🏷 Промокод " + promo.code + (promo.discount ? " −" + promo.discount + "%" : "") +
      (promo.bonus ? " · " + promo.bonus : "") +
      (fullSum !== totalPrice ? " (без знижки " + Math.round(fullSum / 100) + " грн)" : "") +
      (comment ? "\n" + comment : "")).slice(0, 500);
  }

  // Обрати майстра: конкретний або найперший вільний серед «будь-яких»
  let masterId;
  if (!master || master === "any") {
    const cand = slots.freeSlotsAny(serviceId, date, totalDur, undefined, branchId || 0)
      .find(function (s) { return s.start_min === startMin; });
    if (!cand) return res.status(409).json({ ok: false, error: "SLOT_TAKEN" });
    masterId = cand.masterIds[0];
  } else {
    masterId = parseInt(master, 10);
    const m = db.prepare("SELECT id,branch_id FROM masters WHERE id = ? AND active = 1").get(masterId);
    if (!m) return res.status(404).json({ ok: false, error: "master not found" });
    if (!branchId) {
      /* Клієнт не надіслав філію (напр. дуже старий кеш сторінки запису
         без кроку вибору філії). masters.branch_id — застаріле поле
         "одна філія за замовчуванням", яке для майстра з кількома
         реальними філіями (branch_masters) могло вказувати не туди, куди
         клієнт розраховував. Якщо майстер закріплений рівно за однією
         філією — це однозначно вона; якщо за кількома — філія
         невідома, і краще лишити запис "без філії" (branch_id=0,
         спільний графік), ніж мовчки вгадати неправильну. */
      const ownBranches = slots.masterBranchIds(masterId);
      if (ownBranches.length === 1) branchId = ownBranches[0];
      else if (!ownBranches.length) branchId = m.branch_id || null;
    }
    /* Захист від розсинхрону клієнта (напр. перемикання майстра на кроці
       дати без переобрання послуги) — майстер і послуга мають різні рядки
       на кожен рівень, тож без цієї перевірки запис міг піти з ціною
       чужого рівня. */
    const offers = db.prepare("SELECT 1 FROM master_services WHERE master_id = ? AND service_id = ?").get(masterId, serviceId);
    if (!offers) return res.status(400).json({ ok: false, error: "master does not offer this service" });
  }

  /* Послуга має бути в переліку цієї філії (порожній перелік = усі послуги).
     Без перевірки пройшов тестовий запис на «Фіто-оновлення тіла» на
     Успішну, де фітобочки немає. */
  if (branchId) {
    const svcList = db.prepare("SELECT service_id FROM branch_services WHERE branch_id=?").all(branchId);
    if (svcList.length && !svcList.some(function (r) { return r.service_id === serviceId; })) {
      return res.status(400).json({ ok: false, error: "service not available in branch" });
    }
  }

  // Обрана філія повинна бути однією з філій цього майстра.
  if (branchId) {
    const activeBranch = db.prepare("SELECT 1 FROM branches WHERE id=? AND active=1").get(branchId);
    if (!activeBranch || slots.masterBranchIds(masterId).indexOf(branchId) === -1) {
      return res.status(400).json({ ok: false, error: "master not in branch" });
    }
  }

  const now = Date.now();
  let appointmentId, publicId, clientId;
  try {
    const txn = db.transaction(function () {
      // повторна перевірка накладок усередині транзакції
      if (!slots.isSlotFree(masterId, date, startMin, totalDur, undefined, branchId || 0)) {
        const err = new Error("SLOT_TAKEN"); err.code = "SLOT_TAKEN"; throw err;
      }
      // upsert клієнта за телефоном
      let client = db.prepare("SELECT id FROM clients WHERE phone = ?").get(phone);
      if (!client) {
        /* У базі трапляються обидва формати номера (097… і +380…) —
           точний збіг не знаходить стару картку і плодив би дублі.
           Фолбек: порівнюємо нормалізовані номери. */
        const hit = db.prepare("SELECT id, phone FROM clients").all()
          .find(function (c) { return tz.normPhone(c.phone) === phone; });
        if (hit) client = { id: hit.id };
      }
      if (!client) {
        const info = db.prepare(
          "INSERT INTO clients (phone, name, visit_count, created_at) VALUES (?,?,0,?)"
        ).run(phone, name, now);
        client = { id: info.lastInsertRowid };
      } else {
        /* Ім'я ІСНУЮЧОЇ картки не перезаписуємо тим, що ввів клієнт у формі:
           персонал заводить «Прізвище Ім'я», а сам клієнт при записі пише
           лише ім'я — і кожен самозапис стирав виправлену вручну картку.
           Підставляємо ім'я лише коли в картці його фактично нема. */
        const cur = db.prepare("SELECT name FROM clients WHERE id = ?").get(client.id);
        const curName = String((cur && cur.name) || "").trim();
        if (!curName || /^(гість|клієнт|—|-)$/i.test(curName)) {
          db.prepare("UPDATE clients SET name = COALESCE(NULLIF(?,''), name) WHERE id = ?").run(name, client.id);
        }
      }
      clientId = client.id;
      publicId = crypto.randomBytes(8).toString("hex");
      const endMin = startMin + totalDur;
      const ai = db.prepare(
        `INSERT INTO appointments
           (public_id, client_id, master_id, branch_id, service_id, date, start_min, end_min, duration_min, price, status, source, comment, extra_services, promo, promo_pct, promo_services, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?, 'pending', 'public', ?, ?, ?, ?, ?, ?, ?)`
      ).run(publicId, client.id, masterId, branchId, serviceId, date, startMin, endMin, totalDur, totalPrice, fullComment, extraServices,
        promo ? promo.code : null, promo ? promo.discount : null, promo ? (promo.service || "") : null, now, now);
      appointmentId = ai.lastInsertRowid;
      if (promo) require("./promos").markUsed(promo.code);
      /* SMS-підтвердження клієнту тут НЕ ставимо: запис створюється як
         'pending', і повідомлення «підтверджений» піде лише коли майстер
         підтвердить його в CRM (див. setStatus у routes.crm.js). */
    });
    txn();
  } catch (e) {
    if (e.code === "SLOT_TAKEN") return res.status(409).json({ ok: false, error: "SLOT_TAKEN" });
    console.error("[book]", e.message);
    return res.status(500).json({ ok: false, error: "server error" });
  }

  // Push + Telegram сповіщення адміну про новий запис із сайту
  try {
    const adminNotify = require("./admin-notify");
    adminNotify.notifyNewAppt(appointmentId, "site");
  } catch (e) { console.warn("[book] adminNotify error:", e.message); }

  // Повідомлення майстру (SMS/Viber на його телефон)
  try {
    const masterRow = db.prepare("SELECT name, phone FROM masters WHERE id=?").get(masterId);
    if (masterRow && masterRow.phone) {
      const d = date.split("-").reverse().slice(0,2).join(".");
      const h = Math.floor(startMin/60), m = startMin%60;
      const t = String(h).padStart(2,"0")+":"+String(m).padStart(2,"0");
      const svcRow = db.prepare("SELECT name FROM services WHERE id=?").get(serviceId);
      let masterExtras = "";
      try {
        const mex = extraServices ? JSON.parse(extraServices) : null;
        if (Array.isArray(mex) && mex.length) {
          masterExtras = "Додатково:\n" + mex.map(function (e) {
            const u = Math.round((parseInt(e.price, 10) || 0) / 100);
            return "• " + e.name + (u ? " (+" + u + " грн)" : "");
          }).join("\n") + "\n";
        }
      } catch (_) {}
      const masterText = "Oliva: новий запис!\n" +
        "Клієнт: " + name + " " + phone + "\n" +
        "Послуга: " + (svcRow ? svcRow.name : "") + "\n" +
        masterExtras +
        "Дата: " + d + " о " + t;
      notify.sendDirect(masterRow.phone, masterText).catch(function(e) {
        console.warn("[book] master notify failed:", e.message);
      });
    }
  } catch(e) { console.warn("[book] master notify err:", e.message); }

  /* Telegram не дозволяє боту знайти людину лише за номером. Видаємо
     одноразове deep-link посилання саме після успішного запису: клієнт
     натисне Start, а webhook збереже його chat_id у картці клієнта. */
  let telegram = null;
  try { telegram = clientTelegram.createLink(clientId); }
  catch (e) { console.warn("[book] client telegram link:", e.message); }

  res.json({
    ok: true,
    public_id: publicId,
    telegram_url: telegram && telegram.url,
    telegram_connected: !!(telegram && telegram.connected),
  });
});

/* Статус брони за public_id (для сторінки підтвердження). */
router.get("/booking/:publicId", function (req, res) {
  const v = db.prepare(
    `SELECT a.public_id, a.date, a.start_min, a.status, a.duration_min,
            s.name AS service, m.name AS master,
            CASE WHEN c.tg_chat_id IS NOT NULL THEN 1 ELSE 0 END AS telegram_connected
       FROM appointments a
       JOIN clients  c ON c.id = a.client_id
       JOIN services s ON s.id = a.service_id
       JOIN masters  m ON m.id = a.master_id
      WHERE a.public_id = ?`
  ).get(clean(req.params.publicId, 40));
  if (!v) return res.status(404).json({ ok: false });
  res.json({
    ok: true,
    booking: {
      ...v,
      telegram_connected: !!v.telegram_connected,
      time: tz.fmtMin(v.start_min),
    },
  });
});

module.exports = router;
