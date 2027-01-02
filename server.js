/* ============================================================
   Студія масажу Oliva — сервер (Railway-ready)
   - роздає статичний сайт із /public;
   - живий онлайн-чат на Socket.IO:
       • відвідувач пише у віджеті на сайті;
       • менеджер відповідає зі сторінки /admin (логін + пароль).
   Сховище діалогів — у памʼяті (скидається при перезапуску).
   Для збереження історії між деплоями — підключити БД (див. README).
   ============================================================ */

const path = require("path");
const crypto = require("crypto");
const http = require("http");
const fs = require("fs");
const express = require("express");
const { Server } = require("socket.io");

/* ---------------- CRM-модулі ---------------- */
const db = require("./crm/db");
/* SEO-сторінки (послуги, категорії SPA) — рендер готового HTML на сервері. */
const seoPages = require("./crm/seo-pages");
try { seoPages.migrate(); } catch (e) { console.error("[seo] migrate:", e.message); }
const auth = require("./crm/auth");
const requireAdmin = auth.requireAuth();
const notify = require("./crm/notify");
const scheduler = require("./crm/scheduler");
const publicRoutes = require("./crm/routes.public");
const crmRoutes = require("./crm/routes.crm");
const webhookRoutes = require("./crm/routes.webhook");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "oliva-admin";
const IS_PROD = process.env.NODE_ENV === "production";
/* Railway не гарантує користувацьку NODE_ENV у списку Variables, зате
   завжди додає службові RAILWAY_* змінні. Для мережевих інтеграцій
   розпізнаємо обидва варіанти, не послаблюючи локальне середовище. */
const IS_RAILWAY = !!(
  process.env.RAILWAY_ENVIRONMENT_ID ||
  process.env.RAILWAY_ENVIRONMENT_NAME ||
  process.env.RAILWAY_PROJECT_ID
);
const TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const TG_CHAT_ID = process.env.TELEGRAM_CHAT_ID || "";
const OWNER_VIBER_PHONE = process.env.OWNER_VIBER_PHONE || "";
const PRIMARY_SITE_URL = "https://massage-oliva.com";
const LEGACY_SITE_HOST = "massage-solomyanskyi.com.ua";

if (!process.env.ADMIN_PASSWORD) {
  console.warn('[chat] УВАГА: ADMIN_PASSWORD не задано — використовується типовий "oliva-admin". Задайте у Railway → Variables.');
}
if (!TG_TOKEN || !TG_CHAT_ID) {
  console.warn('[telegram] TELEGRAM_BOT_TOKEN або TELEGRAM_CHAT_ID не задано — сповіщення в Telegram вимкнено.');
}

/* ---------------- Telegram-сповіщення ---------------- */
/* Повертає true/false (а не кидає), щоб виклик міг зреагувати на
   недоступність Telegram — напр. переслати те саме повідомлення
   резервним каналом (див. sendOwnerSmsFallback нижче). */
async function sendTelegram(text) {
  if (!TG_TOKEN || !TG_CHAT_ID) return false;
  try {
    const url = `https://api.telegram.org/bot${TG_TOKEN}/sendMessage`;
    const body = JSON.stringify({ chat_id: TG_CHAT_ID, text: text, parse_mode: "HTML" });
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body });
    if (!res.ok) { console.error("[telegram] Помилка:", await res.text()); return false; }
    return true;
  } catch (e) {
    console.error("[telegram] fetch error:", e.message);
    return false;
  }
}

/* Резервний канал, коли Telegram недоступний (бот заблокований, немає
   мережі тощо) — той самий alphasms-драйвер, що й нагадування клієнтам,
   лише адресований власнику на OWNER_VIBER_PHONE. Спершу пробували
   TurboSMS/Viber, але комерційний Viber-відправник там не затверджений
   (NOT_ALLOWED_MESSAGE_SENDER) і коштує від ~10 000 грн/міс — тоді як
   AlphaSMS вже активний, з балансом і затвердженим ім'ям "Oliva", тож
   просте SMS сюди — робочий безкоштовний (понад те, що вже є) фолбек.
   Без ALPHASMS_KEY/OWNER_VIBER_PHONE просто нічого не робить. */
async function sendOwnerSmsFallback(text) {
  if (!OWNER_VIBER_PHONE) { console.warn("[review] OWNER_VIBER_PHONE не задано — SMS-фолбек пропущено."); return false; }
  try {
    const alphasms = require("./crm/drivers/alphasms");
    await alphasms.sendMessage({ phone: OWNER_VIBER_PHONE, text: text });
    return true;
  } catch (e) {
    console.error("[review] SMS-фолбек не вдався:", e.message);
    return false;
  }
}

app.use(express.json({ limit: "15mb" }));
app.use(express.urlencoded({ extended: false, limit: "15mb" }));
/* API — завжди динамічний контент (сесія, права доступу, дані). Без
   явного no-store браузер чи Cloudflare (тут "Cache Everything" на
   весь домен) можуть кешувати відповідь і віддавати її наступному
   користувачу/сесії — саме так власник міг раптом отримати застарілий
   can_see_phones:false з чужої кешованої відповіді /api/admin/me. */
app.use("/api", function (req, res, next) {
  res.setHeader("Cache-Control", "no-store");
  next();
});
/* Старий домен ще може бути у закладках, Google або повідомленнях.
   Поки він підключений до сервісу, постійно переводимо весь трафік на
   новий домен зі збереженням шляху та параметрів. */
app.use(function (req, res, next) {
  const forwardedHost = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim();
  const host = (forwardedHost || req.hostname || "").split(":")[0].toLowerCase();
  if (host === LEGACY_SITE_HOST) return res.redirect(301, PRIMARY_SITE_URL + req.originalUrl);
  next();
});
/* Явні заголовки кешу. Без них Cloudflare підставляє свій max-age=14400,
   і правки в js/css доїжджають до користувачів лише через 4 години.
   Код і розмітку віддаємо з обов'язковою ревалідацією (ETag все одно
   поверне 304, якщо файл не змінився), медіа — кешуємо надовго. */
/* Головна сторінка: фото/відео та позицію тексту головного екрану підставляємо
   в HTML прямо на сервері. Раніше сторінка завжди приходила з типовим
   фото з репозиторію, а завантажене власником підміняв уже скрипт після
   fetch("/api/hero-media") — через це після оновлення сторінки на мить
   блимало старе зображення, а потім вискакувало нове. */
var HOME_FILE = path.join(__dirname, "public", "index.html");
function heroSetting(k) {
  try {
    var r = db.prepare("SELECT value FROM app_settings WHERE key=?").get(k);
    return r && r.value ? r.value : "";
  } catch (e) { return ""; }
}
function serveHome(req, res) {
  var html;
  try { html = fs.readFileSync(HOME_FILE, "utf8"); } catch (e) { return res.sendFile(HOME_FILE); }
  /* /?theme=olive — попередній перегляд головної в палітрі Успішної/SPA-сторінок
     (лише для перегляду власником; без параметра головна як і була). */
  if (false && req.query && req.query.theme === "olive") { // тепер палітра ввімкнена на головній завжди
    html = html.replace("</head>", '<link rel="stylesheet" href="/assets/css/theme-olive.css?v=1" />\n<meta name="robots" content="noindex" />\n</head>');
  }
  try {
    var gr = require("./crm/google-rating").publicList();
    if (gr.length) html = html.replace("/*G_RATING*/null", function () { return JSON.stringify(gr).replace(/</g, "\\u003c"); });
  } catch (e) { console.error("[home] rating:", e.message); }
  /* Ціни в мікророзмітці (JSON-LD) — з живого прайсу, «від–до» по послузі.
     Статичні числа розходилися з прайсом на сторінці (напр. парний масаж
     2700 у розмітці й від 3000 у прайсі), а Google радить, щоб розмітка
     точно відповідала видимому вмісту. */
  try {
    var KEYS = ["Загально-оздоровчий масаж", "Антицелюлітний масаж", "Спортивний масаж", "Парний масаж", "Паріння у фітобочці", "Класичний масаж обличчя"];
    var svcRows = db.prepare("SELECT name, price FROM services WHERE active=1 AND price>0").all();
    var range = {}, all = [];
    svcRows.forEach(function (r) {
      var base = seoPages.SG.parseName(r.name).cat;
      if (KEYS.indexOf(base) === -1) return;
      all.push(r.price);
      if (!range[base]) range[base] = [r.price, r.price];
      range[base][0] = Math.min(range[base][0], r.price); range[base][1] = Math.max(range[base][1], r.price);
    });
    if (all.length) {
      var lo = Math.round(Math.min.apply(null, all) / 100), hi = Math.round(Math.max.apply(null, all) / 100);
      html = html.replace(/"priceRange": "[^"]*"/, '"priceRange": "' + lo + "–" + hi + ' грн"');
      var items = KEYS.filter(function (k) { return range[k]; }).map(function (k) {
        return { "@type": "AggregateOffer", "itemOffered": { "@type": "Service", "name": k },
          "lowPrice": String(Math.round(range[k][0] / 100)), "highPrice": String(Math.round(range[k][1] / 100)), "priceCurrency": "UAH" };
      });
      html = html.replace(/"hasOfferCatalog":\s*\{[\s\S]*?\]\s*\}/, '"hasOfferCatalog": ' +
        JSON.stringify({ "@type": "OfferCatalog", "name": "Послуги масажу", "itemListElement": items }));
    }
  } catch (e) { console.error("[home jsonld]", e.message); }
  var photo = heroSetting("hero_photo_url"), video = heroSetting("hero_video_url"), pos = heroSetting("hero_text_pos");
  var okUrl = /^\/(api\/site-media|assets\/(img|video))\/[\w.\-]+$/;
  if (okUrl.test(photo)) {
    html = html.replace('<img class="hero-bg-photo" src="assets/img/main_photo.jpg"', '<img class="hero-bg-photo" src="' + photo + '"');
  }
  if (okUrl.test(video)) {
    html = html.replace('<source src="assets/video/certificate.mp4" type="video/mp4" />',
      '<source src="' + video + '" type="' + (/\.webm$/i.test(video) ? "video/webm" : "video/mp4") + '" />');
  }
  var m = /^(left|center|right)-(top|middle|bottom)$/.exec(pos);
  if (m) {
    html = html.replace('<section class="hero" id="hero">',
      '<section class="hero hero--pos hero--h-' + m[1] + ' hero--v-' + m[2] + '" id="hero">');
  }
  res.set({ "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache, must-revalidate" });
  res.send(html);
}
app.get(["/", "/index.html"], serveHome);

/* sitemap.xml — динамічний: статичні сторінки + опубліковані статті блогу
   та сторінки послуг. Якорі (#services…) Google ігнорує, тому їх тут нема. */
app.get("/sitemap.xml", function (req, res) {
  var today = new Date().toISOString().slice(0, 10);
  var urls = [
    { p: "/", f: "weekly", pr: "1.0" },
    { p: "/booking", f: "weekly", pr: "0.9" },
    { p: "/certificate", f: "monthly", pr: "0.7" },
    { p: "/office", f: "monthly", pr: "0.7" },
    { p: "/uspishna", f: "monthly", pr: "0.7" },
    { p: "/blog", f: "weekly", pr: "0.6" },
  ];
  try { if (require("./crm/abonements").read().enabled) urls.push({ p: "/abonement", f: "weekly", pr: "0.7" }); } catch (e) {}
  try {
    db.prepare("SELECT slug, date FROM blog_posts WHERE published=1 AND (service_key IS NULL OR service_key='')").all()
      .forEach(function (r) { urls.push({ p: "/blog/" + encodeURIComponent(r.slug), f: "monthly", pr: "0.6", d: r.date }); });
    /* Сторінки послуг — за ЧПУ (slug). Раніше тут стояли service_key зі
       статей блогу, тож опубліковані сторінки послуг без статті в sitemap
       не потрапляли зовсім. */
    db.prepare("SELECT slug, updated_at FROM service_pages WHERE published=1 AND slug<>''").all()
      .forEach(function (r) { urls.push({ p: "/service/" + r.slug, f: "monthly", pr: "0.8", d: r.updated_at ? new Date(r.updated_at).toISOString() : "" }); });
    seoPages.CATEGORY_SLUGS.forEach(function (c) { urls.push({ p: "/" + c, f: "weekly", pr: "0.9" }); });
  } catch (e) { console.error("[sitemap]", e.message); }
  var xml = '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    urls.map(function (u) {
      var d = /^\d{4}-\d{2}-\d{2}/.test(u.d || "") ? u.d.slice(0, 10) : today;
      return "  <url><loc>" + PRIMARY_SITE_URL + u.p + "</loc><lastmod>" + d + "</lastmod><changefreq>" + u.f + "</changefreq><priority>" + u.pr + "</priority></url>";
    }).join("\n") + "\n</urlset>\n";
  res.set("Content-Type", "application/xml; charset=utf-8").send(xml);
});

/* Одна адреса для сторінки сертифікатів: /certificate.html віддавала ту саму сторінку
   (код 200) окремим URL, а всі внутрішні посилання вели саме на неї, тоді як canonical
   і sitemap — на /certificate. Це розпорошувало вагу сторінки й плутало Google.
   Тепер 301 на канонічну адресу (параметри на кшталт ?service=... зберігаються). */
app.get("/certificate.html", function (req, res) {
  var qi = req.url.indexOf("?");
  res.redirect(301, "/certificate" + (qi >= 0 ? req.url.slice(qi) : ""));
});

app.use(express.static(path.join(__dirname, "public"), {
  setHeaders: function (res, filePath) {
    if (/\.(js|css)$/i.test(filePath) && /[?&]v=\d/.test(res.req.originalUrl || "")) {
      /* Файли з версією (?v=N): нова версія = нова адреса, тож не перепитуємо сервер
         на кожній сторінці. Година + фонове оновлення — страховка, якщо N забули підняти. */
      res.setHeader("Cache-Control", "public, max-age=3600, stale-while-revalidate=604800");
    } else if (/\.(js|css|html|json)$/i.test(filePath)) {
      res.setHeader("Cache-Control", "no-cache, must-revalidate");
    } else {
      res.setHeader("Cache-Control", "public, max-age=2592000"); // 30 днів
    }
  },
}));

/* ---------------- In-memory сховище ---------------- */
// conversations: visitorId -> { id, name, messages:[{from,text,ts}], lastTs, unread }
const conversations = new Map();
// Сесії адміна/CRM живуть у crm/auth.js (спільні для чату, блогу й CRM)
const SESSION_TTL = auth.SESSION_TTL;
const MAX_LEN = 2000;

function getConv(id) {
  let c = conversations.get(id);
  if (!c) {
    c = { id: id, name: "Гість", messages: [], lastTs: Date.now(), unread: 0 };
    conversations.set(id, c);
  }
  return c;
}
function summary() {
  return Array.from(conversations.values())
    .sort(function (a, b) { return b.lastTs - a.lastTs; })
    .map(function (c) {
      var last = c.messages.length ? c.messages[c.messages.length - 1] : null;
      return { id: c.id, name: c.name, last: last ? last.text : "", lastFrom: last ? last.from : "", lastTs: c.lastTs, unread: c.unread };
    });
}
function clean(s, max) { return String(s == null ? "" : s).slice(0, max || MAX_LEN); }
function parseCookies(header) {
  var out = {};
  (header || "").split(";").forEach(function (p) {
    var i = p.indexOf("=");
    if (i > -1) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}
function validToken(token) { return auth.validToken(token); }

/* ---------------- Авторизація адміна / CRM ----------------
   Підтримує власника ({password} = ADMIN_PASSWORD) і майстрів
   ({username,password} з таблиці users). Повертає role + masterId. */
app.post("/api/admin/login", function (req, res) {
  var r = auth.login(req.body || {});
  if (!r.ok) return res.status(401).json({ ok: false });
  res.cookie("oliva_admin", r.token, {
    httpOnly: true, sameSite: "lax", secure: IS_PROD, maxAge: SESSION_TTL, path: "/"
  });
  res.json({ ok: true, role: r.role, masterId: r.masterId });
});
app.post("/api/admin/logout", function (req, res) {
  var token = parseCookies(req.headers.cookie).oliva_admin;
  auth.destroySession(token);
  res.clearCookie("oliva_admin", { path: "/" });
  res.json({ ok: true });
});
app.get("/api/admin/me", function (req, res) {
  var token = parseCookies(req.headers.cookie).oliva_admin;
  var s = auth.getSession(token);
  if (!s) return res.json({ ok: false });
  var canSeePhones = s.role === "owner";
  if (!canSeePhones && s.masterId) {
    var db = require("./crm/db");
    var m = db.prepare("SELECT can_see_phones FROM masters WHERE id=?").get(s.masterId);
    canSeePhones = !!(m && m.can_see_phones);
  }
  res.json({ ok: true, role: s.role, masterId: s.masterId, can_see_phones: canSeePhones });
});

/* ---------------- CRM-роути ----------------
   Монтуються ДО catch-all. Публічні — без авторизації; /api/crm —
   усередині перевіряє requireAuth; вебхук — спільний секрет. */
app.use("/api/public", publicRoutes);
app.use("/api/crm", crmRoutes);
app.use("/api/webhooks", webhookRoutes);

/* ---------------- Web Push API ---------------- */
const adminNotify = require("./crm/admin-notify");

/* Публічний ключ VAPID (для клієнта) */
app.get("/api/push/vapid-public-key", function (req, res) {
  res.json({ ok: true, publicKey: adminNotify.VAPID_PUBLIC || "" });
});

/* Підписатися на push (тільки залогінені) */
app.post("/api/push/subscribe", function (req, res) {
  var token = auth.parseCookies(req.headers.cookie).oliva_admin;
  var session = auth.getSession(token);
  if (!session) return res.status(401).json({ ok: false, error: "unauthorized" });
  var sub = req.body && req.body.subscription;
  if (!sub) return res.status(400).json({ ok: false, error: "no subscription" });
  try {
    var json = JSON.stringify(sub);
    /* UPSERT, а не INSERT OR IGNORE: subscription_json — UNIQUE, і той самий
       endpoint лишається за пристроєм. Якщо на пристрої раніше логінився
       інший акаунт, рядок зберігав ЙОГО user_id, а нова підписка мовчки
       ігнорувалась — і майстер не отримував сповіщень про власні записи.
       Тепер підписка завжди належить тому, хто залогінений зараз. */
    /* Роль і майстра пишемо явно: за user_id відрізнити власника від
       майстра не можна (у bootstrap-власника він NULL, і такий самий NULL
       лишався на телефоні майстра після чужого логіну). */
    db.prepare(
      "INSERT INTO push_subscriptions (subscription_json, user_id, role, master_id, created_at) VALUES (?,?,?,?,?) " +
      "ON CONFLICT(subscription_json) DO UPDATE SET " +
      "user_id=excluded.user_id, role=excluded.role, master_id=excluded.master_id"
    ).run(json, session.userId || null, session.role || "worker", session.masterId || null, Date.now());
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

/* Тест push — повертає кількість підписок і надсилає тестове сповіщення */
app.post("/api/push/test", function (req, res) {
  var token = auth.parseCookies(req.headers.cookie).oliva_admin;
  var session = auth.getSession(token);
  if (!session) return res.status(401).json({ ok: false, error: "unauthorized" });
  var subs = [];
  try { subs = db.prepare("SELECT id, created_at FROM push_subscriptions").all(); } catch(e) {}
  if (subs.length === 0) {
    return res.json({ ok: false, error: "no_subscriptions", count: 0 });
  }
  adminNotify.sendPushToAll("🔔 Тест сповіщення Oliva CRM — працює!")
    .then(function(stats) { res.json({ ok: true, count: subs.length, sent: stats.sent, removed: stats.removed, failed: stats.failed }); })
    .catch(function(e) { res.status(500).json({ ok: false, error: e.message, count: subs.length }); });
});

/* Відписатися */
app.post("/api/push/unsubscribe", function (req, res) {
  var sub = req.body && req.body.subscription;
  if (!sub) return res.status(400).json({ ok: false, error: "no subscription" });
  try {
    db.prepare("DELETE FROM push_subscriptions WHERE subscription_json=?").run(JSON.stringify(sub));
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

/* ---------------- Трекінг відвідувань сайту ---------------- */
var trackRateMap = new Map(); // ip -> [timestamps]
app.post("/api/track", function (req, res) {
  res.json({ ok: true }); // відповідаємо одразу — не блокуємо браузер

  try {
    var b = req.body || {};
    var ip = (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
    // Rate limit: не більше 60 подій з однієї IP за хвилину
    var now = Date.now();
    var times = (trackRateMap.get(ip) || []).filter(function(t){ return now - t < 60000; });
    if (times.length >= 60) return;
    times.push(now);
    trackRateMap.set(ip, times);

    var ipHash = require("crypto").createHash("sha256").update(ip + (process.env.TRACK_SALT||"oliva")).digest("hex").slice(0,16);
    var ua = (req.headers["user-agent"] || "").toLowerCase();
    var uaType = /mobile|android|iphone|ipad/.test(ua) ? "mobile" : "desktop";

    /* 200 було затісно: довша кирилична назва послуги ("Вогняний масаж
       бамбуковими банками" → /service/...) у URL-кодуванні вже сама по
       собі під 200+ символів (кожна кирилична літера — 6 символів
       "%XX%XX"), тож обрізка регулярно падала прямо всередину %XX-послідовності
       — виходив непридатний для decodeURIComponent рядок. */
    var path    = String(b.path    || "/").slice(0, 400);
    var referrer= String(b.referrer|| "").slice(0, 500);
    var utmSrc  = String(b.utm_source  || "").slice(0, 100);
    var utmMed  = String(b.utm_medium  || "").slice(0, 100);
    var utmCamp = String(b.utm_campaign|| "").slice(0, 100);
    var event   = /^[a-z_]{1,30}$/.test(b.event||"") ? b.event : "pageview";
    var label   = String(b.label || "").slice(0, 100);
    var sid     = String(b.session_id || "").slice(0, 40);

    db.prepare(
      "INSERT INTO page_visits (path,referrer,utm_source,utm_medium,utm_campaign,event,label,session_id,ip_hash,ua_type,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)"
    ).run(path, referrer||null, utmSrc||null, utmMed||null, utmCamp||null, event, label||null, sid||null, ipHash, uaType, now);
  } catch(e) {
    console.error("[track]", e.message);
  }
});
// Очищення старих записів з rate-map кожні 5 хв
setInterval(function(){ trackRateMap.clear(); }, 5*60*1000);

/* ---- Публічний відгук (без авторизації) ---- */
app.get("/api/review/:public_id", function (req, res) {
  const a = db.prepare(
    `SELECT a.public_id, a.date, a.status, s.name service_name, m.name master_name, m.id master_id,
            c.name client_name
       FROM appointments a JOIN services s ON s.id=a.service_id
       JOIN masters m ON m.id=a.master_id JOIN clients c ON c.id=a.client_id
      WHERE a.public_id=?`
  ).get(req.params.public_id);
  if (!a) return res.status(404).json({ ok: false });
  const already = db.prepare("SELECT id FROM reviews WHERE appointment_id=(SELECT id FROM appointments WHERE public_id=?)").get(req.params.public_id);
  res.json({ ok: true, appointment: a, already_reviewed: !!already });
});

app.post("/api/review/:public_id", function (req, res) {
  const a = db.prepare(
    "SELECT id, master_id, client_id, status FROM appointments WHERE public_id=?"
  ).get(req.params.public_id);
  if (!a) return res.status(404).json({ ok: false, error: "not found" });
  if (a.status !== "completed") return res.status(400).json({ ok: false, error: "appointment not completed" });
  const d = req.body || {};
  const rating = parseInt(d.rating, 10);
  if (!(rating >= 1 && rating <= 5)) return res.status(400).json({ ok: false, error: "invalid rating" });
  const comment = String(d.comment || "").slice(0, 1000).trim();
  try {
    db.prepare(
      "INSERT INTO reviews (appointment_id, master_id, client_id, rating, comment, created_at) VALUES (?,?,?,?,?,?)"
    ).run(a.id, a.master_id, a.client_id, rating, comment || null, Date.now());
    res.json({ ok: true });
  } catch (e) {
    res.status(409).json({ ok: false, error: "already reviewed" });
  }
});

app.get("/cabinet", function (req, res) {
  res.sendFile(path.join(__dirname, "public", "cabinet.html"));
});
app.get("/booking", function (req, res) {
  res.sendFile(path.join(__dirname, "public", "booking.html"));
});
app.get("/master", function (req, res) {
  res.sendFile(path.join(__dirname, "public", "master.html"));
});
/* Раніше на ці адреси не було маршруту — сервер віддавав fallback
   (serveHome), тобто /office і /uspishna фактично показували ГОЛОВНУ
   сторінку замість своєї, хоча в sitemap.xml вони заявлені як окремі
   URL. Google бачив дубль головної замість цільового контенту. */
app.get("/office", function (req, res) {
  res.sendFile(path.join(__dirname, "public", "office.html"));
});
app.get("/uspishna", function (req, res) {
  try {
    res.set({ "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache, must-revalidate" });
    res.send(seoPages.renderUspishna());
  } catch (e) {
    console.error("[uspishna]", e.message);
    res.redirect(302, "/#contacts");
  }
});

// API для майстра — розклад
app.get("/api/master/schedule", requireAdmin, function (req, res) {
  var db = require("./crm/db");
  var masterId = parseInt(req.query.master_id, 10);
  if (!masterId) return res.status(400).json({ ok: false, error: "master_id required" });

  var rows;
  if (req.query.date) {
    // один день
    rows = db.prepare(`
      SELECT a.id, a.date, a.start_min, a.end_min, a.duration_min, a.status, a.comment,
             s.name service_name, c.name client_name, c.phone client_phone
      FROM appointments a
      JOIN services s ON s.id = a.service_id
      JOIN clients  c ON c.id = a.client_id
      WHERE a.master_id = ? AND a.date = ? AND a.status NOT IN ('cancelled')
      ORDER BY a.start_min
    `).all(masterId, req.query.date);
  } else {
    // діапазон for dots
    var from = req.query.from || new Date().toISOString().slice(0,10);
    var to   = req.query.to   || from;
    rows = db.prepare(`
      SELECT a.id, a.date, a.start_min, a.status
      FROM appointments a
      WHERE a.master_id = ? AND a.date >= ? AND a.date <= ? AND a.status NOT IN ('cancelled')
      ORDER BY a.date, a.start_min
    `).all(masterId, from, to);
  }
  res.json({ ok: true, appointments: rows });
});

app.get("/admin", function (req, res) {
  res.sendFile(path.join(__dirname, "public", "admin.html"));
});

app.get("/share", function (req, res) {
  res.sendFile(path.join(__dirname, "public", "share.html"));
});
app.get("/google-review", function (req, res) {
  res.sendFile(path.join(__dirname, "public", "google-review.html"));
});
app.get("/tips", function (req, res) {
  res.redirect(301, "/share?tab=tips");
});

app.get("/abonement", function (req, res) {
  res.sendFile(path.join(__dirname, "public", "abonement.html"));
});

app.get("/certificate", function (req, res) {
  res.sendFile(path.join(__dirname, "public", "certificate.html"));
});

app.get("/shop", function (req, res) {
  res.sendFile(path.join(__dirname, "public", "shop.html"));
});

app.get("/training", function (req, res) {
  res.sendFile(path.join(__dirname, "public", "training.html"));
});

/* ---------------- API: Замовлення сертифіката ---------------- */
app.post("/api/certificate", async function (req, res) {
  var d = req.body || {};
  var name      = String(d.name      || "").slice(0, 100).trim();
  var phone     = String(d.phone     || "").slice(0, 30).trim();
  var recipient = String(d.recipient || "").slice(0, 100).trim();
  var service   = String(d.service   || "").slice(0, 150).trim();
  var price     = String(d.price     || "").slice(0, 20).trim();
  var service2  = String(d.service2  || "").slice(0, 150).trim();
  var price2    = String(d.price2    || "").slice(0, 20).trim();
  var certType  = String(d.certType  || "").slice(0, 30).trim();
  var delivery  = String(d.delivery  || "").slice(0, 50).trim();
  var address   = String(d.address   || "").slice(0, 200).trim();
  var wishes    = String(d.wishes    || "").slice(0, 500).trim();
  var greeting  = String(d.greeting  || "").slice(0, 300).trim();

  if (!name || !phone || !recipient || !service || !price || !certType || !delivery) {
    return res.status(400).json({ ok: false, error: "missing fields" });
  }

  /* Електронний сертифікат: «Месенджер» / «E-mail» — у address лежить
     контакт, куди його надіслати (номер/@нік або пошта). Без нього замовлення
     безглузде, тож відхиляємо. Для e-mail перевіряємо формат. */
  var isDigitalDelivery = delivery === "Месенджер" || delivery === "E-mail";
  if (isDigitalDelivery) {
    if (!address) return res.status(400).json({ ok: false, error: "missing contact" });
    if (delivery === "E-mail" && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(address)) {
      return res.status(400).json({ ok: false, error: "bad email" });
    }
  }
  var escTg = function (t) { return String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); };
  /* Бажана дата надсилання — лише для електронного, не в минулому */
  var tzc = require("./crm/tz");
  var sendOn = isDigitalDelivery && tzc.isDate(d.sendOn) && d.sendOn >= tzc.todayKyiv() ? d.sendOn : null;

  var deliveryLine = isDigitalDelivery
    ? `📨 <b>Надіслати електронно:</b> ${escTg(delivery)} — ${escTg(address)}`
    : delivery === "Отримаю у студії"
      ? `🏠 <b>Отримання:</b> У студії` + (address ? ` — ${address}` : "")
      : `📦 <b>Доставка:</b> ${delivery}` + (address ? ` — ${address}` : "");

  var serviceLine = service2
    ? `💆 <b>Послуга 1:</b> ${service} — ${price} грн\n💆 <b>Послуга 2:</b> ${service2} — ${price2} грн`
    : `💆 <b>Послуга:</b> ${service}`;

  var totalPriceNum = parseFloat(d.totalPrice) || parseFloat(price) || 0;
  /* Промокод: знижка на послуги (без доплати за паперове оформлення) */
  var promo = null, promoLine = "";
  if (String(d.promo || "").trim()) {
    var base = (parseFloat(price) || 0) + (parseFloat(price2) || 0);
    var pc = require("./crm/promos").check(d.promo, "certificate", [service, service2], Math.round(base * 100));
    if (!pc.ok) return res.status(400).json({ ok: false, error: "promo", message: pc.error });
    promo = pc.promo;
    var extra = Math.max(0, totalPriceNum - base);
    var before = totalPriceNum;
    totalPriceNum = Math.round(base * (1 - promo.discount / 100)) + extra;
    promoLine = `\n🏷 <b>Промокод:</b> ${escTg(promo.code)}` + (promo.discount ? ` (−${promo.discount}%, без знижки ${before} грн)` : "") +
      (promo.bonus ? `\n🎁 <b>Бонус:</b> ${escTg(promo.bonus)}` : "");
  }
  var totalPrice = `${totalPriceNum || price} грн`;

  /* Порядковий номер замовлення — щоб власник бачив його і в CRM
     (вкладка "Сертифікати"), і в Telegram, і щоб самому написати той
     самий номер на сертифікаті. Зберігаємо як наступне число після
     останнього виданого (лічильник у app_settings, старт з 1000 —
     виглядає як реальний номер бланка, а не порядковий індекс 1,2,3).
     Записуємо синхронно (better-sqlite3), без await між читанням і
     інкрементом — паралельні запити не можуть отримати той самий номер. */
  var certCode;
  var now = Date.now();
  var TWO_MONTHS_MS = 61 * 24 * 60 * 60 * 1000;
  try {
    var txn = db.transaction(function () {
      var row = db.prepare("SELECT value FROM app_settings WHERE key='cert_order_seq'").get();
      var next = (row ? parseInt(row.value, 10) : 999) + 1;
      /* Номер уже може бути зайнятий: персонал вносить у CRM сертифікати
         вручну зі своїми номерами (напр. з паперового бланка). Раніше
         INSERT падав на UNIQUE(code), транзакція відкочувалась разом із
         лічильником — і КОЖНЕ наступне замовлення знову впиралось у той
         самий номер (клієнти бачили «Помилка. Зателефонуйте»). Пропускаємо
         зайняті номери. */
      var codeTaken = db.prepare("SELECT 1 FROM certificates WHERE code=?");
      while (codeTaken.get(String(next))) next++;
      db.prepare("INSERT INTO app_settings (key,value) VALUES ('cert_order_seq',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
        .run(String(next));
      certCode = String(next);
      db.prepare(
        `INSERT INTO certificates
           (code, buyer_name, buyer_phone, recipient, service_label, amount, cert_type, delivery, address, wishes, status, created_at, expires_at, branch, created_by, promo, greeting, send_on)
         VALUES (?,?,?,?,?,?,?,?,?,?, 'ordered', ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        certCode, name, phone, recipient,
        service2 ? `${service} + ${service2}` : service,
        Math.round(totalPriceNum * 100), certType, delivery, address || null, wishes || null,
        now, now + TWO_MONTHS_MS,
        // студія: для «Отримаю у студії» адреса = обрана студія
        (delivery === "Отримаю у студії" && address) ? address : null,
        "Клієнт (замовлення на сайті)",
        promo ? (promo.code + (promo.discount ? " −" + promo.discount + "%" : "") + (promo.bonus ? " · " + promo.bonus : "")) : null,
        greeting || null, sendOn
      );
      if (promo) require("./crm/promos").markUsed(promo.code);
    });
    txn();
  } catch (e) {
    console.error("[certificate] db insert error:", e.message);
    return res.status(500).json({ ok: false });
  }

  /* Замовник потрапляє в клієнти CRM (за номером). Наявну картку не чіпаємо,
     ім'я підставляємо лише коли його там нема. Збій тут не має псувати замовлення. */
  try {
    var tzm = require("./crm/tz");
    var cphone = tzm.normPhone(phone);
    if (cphone.length >= 7) {
      var cl = db.prepare("SELECT id, name FROM clients WHERE phone=?").get(cphone);
      if (!cl) {
        var hit = db.prepare("SELECT id, name FROM clients").all()
          .find(function (c) { return tzm.normPhone(c.phone) === cphone; });
        if (hit) cl = hit;
      }
      if (!cl) {
        db.prepare("INSERT INTO clients (phone, name, visit_count, created_at) VALUES (?,?,0,?)").run(cphone, name, Date.now());
      } else if (!String(cl.name || "").trim() || /^(гість|клієнт|—|-)$/i.test(String(cl.name).trim())) {
        db.prepare("UPDATE clients SET name=? WHERE id=?").run(name, cl.id);
      }
    }
  } catch (e) { console.error("[certificate] client save:", e.message); }

  var text = `🌐 <b>Нове замовлення сертифіката з сайту!</b>\n\n` +
    `🔖 <b>№:</b> ${certCode}\n` +
    `👤 <b>Замовник:</b> ${name}\n` +
    `📞 <b>Телефон:</b> ${phone}\n` +
    `🎀 <b>Сертифікат для:</b> ${recipient}\n` +
    serviceLine + `\n` +
    `💰 <b>Вартість:</b> ${totalPrice}\n` +
    `📄 <b>Тип:</b> ${certType}\n` +
    deliveryLine + promoLine +
    (sendOn ? `\n📅 <b>Надіслати:</b> ${sendOn.split("-").reverse().join(".")}` : "") +
    (greeting ? `\n💌 <b>Привітання:</b> ${escTg(greeting)}` : "") +
    (wishes ? `\n📝 <b>Коментар:</b> ${escTg(wishes)}` : "");

  try {
    await sendTelegram(text);
  } catch (e) {
    console.error("[certificate] telegram error:", e.message);
    // Замовлення вже в базі — відсутність Telegram-сповіщення не має
    // ламати клієнту сам процес оформлення.
  }
  res.json({ ok: true, code: certCode });
});

/* ---------------- API: Анонімний відгук ---------------- */
app.post("/api/review", async function (req, res) {
  var d = req.body || {};
  var rating  = parseInt(d.rating)  || 0;
  var master  = String(d.master  || "").slice(0, 100).trim();
  var text    = String(d.text    || "").slice(0, 1000).trim();
  var channel = String(d.channel || "").slice(0, 20).trim();
  var branch  = String(d.branch  || "").slice(0, 40).trim();
  if (!text || rating < 1 || rating > 5) {
    return res.status(400).json({ ok: false, error: "missing fields" });
  }
  var stars = "⭐".repeat(rating);
  var isGoogle = channel === "google";
  var branchLabel = branch === "teremky" || branch === "uspishna" ? "Успішна, 8" : "Борщагівська, 145";
  var msg = (isGoogle
    ? `✍️ <b>Новий відгук (${branchLabel}, публікує в Google)</b> #відгук\n\n`
    : `✍️ <b>Новий внутрішній відгук (${branchLabel})</b> #відгук\n\n`) + `${stars}\n` +
    (master ? `💆 <b>Майстер:</b> ${master}\n` : "") +
    `📝 ${text}`;
  var tgOk = await sendTelegram(msg);
  // Telegram недоступний (бот заблокований / не налаштований) — коротший
  // SMS-варіант того самого (без HTML, з обмеженням довжини — SMS
  // тарифікується по частинах 160 симв.).
  var smsText = `Новий відгук (${branchLabel}): ${stars}` + (master ? `, майстер ${master}` : "") + `. ${text}`.slice(0, 300);
  var smsOk = tgOk ? true : await sendOwnerSmsFallback(smsText);
  if (!tgOk && !smsOk) {
    console.error("[review] відгук не надіслано жодним каналом (Telegram і SMS)");
    return res.status(500).json({ ok: false });
  }
  res.json({ ok: true });
});

app.get("/review", function (req, res) {
  res.redirect(301, "/share");
});

/* ============================================================
   BLOG
   Статті зберігаються в SQLite (та сама DB що і CRM) — на Railway Volume.
   ============================================================ */
/* Мапа кирилиця -> латиниця для читабельних URL. Раніше тут два масиви
   ('аáбвгд...'.split('') і 'aabvgd...'.split('')) зіставлялись по індексу,
   але split('') розбиває багатобуквені заміни ("zh", "ch", "shch") на
   окремі символи — індекси з'їжджали, і slug виходив нечитабельним сміттям
   (напр. "zagalno-ozdorovchiy-masazh" ставало "zagayhlm-mzdmomvhhz-kapae").
   Об'єкт-словник із рядковими значеннями цієї проблеми не має. */
var CYRILLIC_TO_LATIN = {
  а:'a', б:'b', в:'v', г:'h', ґ:'g', д:'d', е:'e', є:'ie', ж:'zh', з:'z',
  и:'y', і:'i', ї:'i', й:'i', к:'k', л:'l', м:'m', н:'n', о:'o', п:'p',
  р:'r', с:'s', т:'t', у:'u', ф:'f', х:'kh', ц:'ts', ч:'ch', ш:'sh',
  щ:'shch', ъ:'', ы:'y', ь:'', э:'e', ю:'iu', я:'ia', ё:'e'
};
function slugify(text) {
  return text.toLowerCase()
    .replace(/[а-яёіїєґ]/g, function(c){ return CYRILLIC_TO_LATIN[c] != null ? CYRILLIC_TO_LATIN[c] : c; })
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/* Підготовлені запити для блогу */
var stmtAllPosts      = db.prepare("SELECT * FROM blog_posts ORDER BY date DESC, rowid DESC");
/* Статті-описи послуг (service_key != NULL) ховаємо із загального списку блогу */
var stmtPublicPosts   = db.prepare("SELECT id,slug,title,excerpt,cover,date FROM blog_posts WHERE published=1 AND (service_key IS NULL OR service_key='') ORDER BY date DESC, rowid DESC");
var stmtPostBySlug    = db.prepare("SELECT * FROM blog_posts WHERE slug=? AND published=1");
var stmtPostById      = db.prepare("SELECT * FROM blog_posts WHERE id=?");
var stmtInsertPost    = db.prepare("INSERT INTO blog_posts (id,slug,title,excerpt,body,cover,date,published,service_key) VALUES (?,?,?,?,?,?,?,?,?)");
var stmtUpdatePost    = db.prepare("UPDATE blog_posts SET title=?,excerpt=?,body=?,cover=?,published=?,service_key=? WHERE id=?");
var stmtServiceArticles = db.prepare("SELECT service_key, slug FROM blog_posts WHERE published=1 AND service_key IS NOT NULL AND service_key != ''");
var stmtDeletePost    = db.prepare("DELETE FROM blog_posts WHERE id=?");
var stmtSlugExists    = db.prepare("SELECT 1 FROM blog_posts WHERE slug=?");

/* Публічні ендпоінти */
app.get("/api/posts", function (req, res) {
  res.json(stmtPublicPosts.all());
});

app.get("/api/posts/:slug", function (req, res) {
  var post = stmtPostBySlug.get(req.params.slug);
  if (!post) return res.status(404).json({ ok: false });
  res.json(post);
});

/* Мапа «послуга → slug статті» для лінків «Читати повний опис» на головній */
app.get("/api/service-articles", function (req, res) {
  var map = {};
  stmtServiceArticles.all().forEach(function (r) { map[r.service_key] = r.slug; });
  res.json({ ok: true, map: map });
});

/* Адмін ендпоінти (захищені токеном) */

app.get("/api/admin/posts", requireAdmin, function (req, res) {
  res.json(stmtAllPosts.all());
});

app.post("/api/admin/posts", requireAdmin, function (req, res) {
  var d = req.body || {};
  var title = String(d.title || "").slice(0, 200).trim();
  if (!title) return res.status(400).json({ ok: false, error: "title required" });
  var id = crypto.randomBytes(8).toString("hex");
  var baseSlug = slugify(title) || id;
  var slug = baseSlug;
  var n = 1;
  while (stmtSlugExists.get(slug)) { slug = baseSlug + '-' + (n++); }
  var post = {
    id: id, slug: slug,
    title: title,
    excerpt: String(d.excerpt || "").slice(0, 500).trim(),
    body: String(d.body || "").slice(0, 200000).trim(),
    cover: String(d.cover || "").slice(0, 500).trim(),
    date: new Date().toISOString().slice(0, 10),
    published: d.published ? 1 : 0,
    service_key: String(d.service_key == null ? "" : d.service_key).slice(0, 120).trim() || null
  };
  stmtInsertPost.run(post.id, post.slug, post.title, post.excerpt, post.body, post.cover, post.date, post.published, post.service_key);
  res.json({ ok: true, post: post });
});

app.put("/api/admin/posts/:id", requireAdmin, function (req, res) {
  var d = req.body || {};
  var existing = stmtPostById.get(req.params.id);
  if (!existing) return res.status(404).json({ ok: false });
  var title    = d.title     !== undefined ? String(d.title).slice(0, 200).trim()   : existing.title;
  var excerpt  = d.excerpt   !== undefined ? String(d.excerpt).slice(0, 500).trim() : existing.excerpt;
  var body     = d.body      !== undefined ? String(d.body).slice(0, 200000).trim() : existing.body;
  var cover    = d.cover     !== undefined ? String(d.cover).slice(0, 500).trim()   : existing.cover;
  var published = d.published !== undefined ? (d.published ? 1 : 0)                 : existing.published;
  var serviceKey = d.service_key !== undefined
    ? (String(d.service_key == null ? "" : d.service_key).slice(0, 120).trim() || null)
    : existing.service_key;
  stmtUpdatePost.run(title, excerpt, body, cover, published, serviceKey, req.params.id);
  res.json({ ok: true, post: { id: req.params.id, slug: existing.slug, title, excerpt, body, cover, date: existing.date, published, service_key: serviceKey } });
});

app.delete("/api/admin/posts/:id", requireAdmin, function (req, res) {
  stmtDeletePost.run(req.params.id);
  res.json({ ok: true });
});

/* ---------------- Сторінки послуг ("Про цей масаж") ---------------- */
var SVC_PAGE_FIELDS = [
  "hero_title", "hero_tagline", "hero_description", "hero_photo", "hero_photo_size", "hero_text_align",
  "symptoms_title", "symptoms_items", "symptoms_photo", "symptoms_photo_size", "symptoms_quote",
  "benefits_title", "benefits_items", "steps_title", "steps_items",
  "detail_description", "suitable_items", "abonement_items",
  "seo_title", "seo_description", "faq_items",
];
var stmtSvcPageGet   = db.prepare("SELECT * FROM service_pages WHERE service_key=?");
var stmtSvcPageAll   = db.prepare("SELECT service_key, hero_title, published, updated_at FROM service_pages ORDER BY updated_at DESC");
var stmtSvcPageKeys  = db.prepare("SELECT service_key, slug FROM service_pages WHERE published=1");
var stmtSvcPageBySlug = db.prepare("SELECT * FROM service_pages WHERE slug=?");
var stmtSvcPageDel   = db.prepare("DELETE FROM service_pages WHERE service_key=?");

/* Публічно: чи є опублікована сторінка для кожної послуги — щоб на
   головній показувати кнопку "Про цей масаж →" лише там, де є що показати. */
app.get("/api/service-pages/keys", function (req, res) {
  var rows = stmtSvcPageKeys.all();
  var slugs = {};
  rows.forEach(function (r) { if (r.slug) slugs[r.service_key] = r.slug; });
  res.json({ ok: true, keys: rows.map(function (r) { return r.service_key; }), slugs: slugs });
});

/* Публічно: повна сторінка для service.html */
app.get("/api/service-pages/:key", function (req, res) {
  var row = stmtSvcPageBySlug.get(req.params.key) || stmtSvcPageGet.get(req.params.key);
  if (!row || !row.published) return res.status(404).json({ ok: false });
  res.json({ ok: true, page: row });
});

/* Адмін: список для панелі керування */
app.get("/api/admin/service-pages", requireAdmin, function (req, res) {
  res.json({ ok: true, pages: stmtSvcPageAll.all() });
});

/* Адмін: одна сторінка (для редагування) — 200 з порожніми полями,
   якщо ще не створювали, щоб форма завжди мала що показати. */
app.get("/api/admin/service-pages/:key", requireAdmin, function (req, res) {
  var row = stmtSvcPageGet.get(req.params.key);
  if (row) return res.json({ ok: true, page: row });
  var blank = { service_key: req.params.key, published: 0, updated_at: 0 };
  SVC_PAGE_FIELDS.forEach(function (f) { blank[f] = ""; });
  res.json({ ok: true, page: blank });
});

/* Адмін: створити/оновити (upsert) */
app.put("/api/admin/service-pages/:key", requireAdmin, function (req, res) {
  var key = String(req.params.key || "").slice(0, 120).trim();
  if (!key) return res.status(400).json({ ok: false, error: "key required" });
  var d = req.body || {};
  var vals = {};
  SVC_PAGE_FIELDS.forEach(function (f) {
    var max = f.indexOf("photo") !== -1 ? 500 : (f.indexOf("items") !== -1 || f === "detail_description" ? 4000 : 300);
    vals[f] = String(d[f] == null ? "" : d[f]).slice(0, max).trim();
  });
  var published = d.published ? 1 : 0;
  var now = Date.now();
  /* ЧПУ: з поля адмінки (транслітеруємо/чистимо), інакше — наявний або
     згенерований з назви. Зайнятий іншою сторінкою — 409. */
  var existing = stmtSvcPageGet.get(key);
  var slug = seoPages.slugify(d.slug || "") || (existing && existing.slug) || seoPages.uniqueSlug(vals.hero_title || key, key);
  var clash = stmtSvcPageBySlug.get(slug);
  if (clash && clash.service_key !== key) return res.status(409).json({ ok: false, error: "Адреса /service/" + slug + " уже зайнята іншою сторінкою" });
  var stmt = db.prepare(
    `INSERT INTO service_pages (service_key,${SVC_PAGE_FIELDS.join(",")},published,updated_at)
     VALUES (?,${SVC_PAGE_FIELDS.map(function () { return "?"; }).join(",")},?,?)
     ON CONFLICT(service_key) DO UPDATE SET
       ${SVC_PAGE_FIELDS.map(function (f) { return f + "=excluded." + f; }).join(",\n       ")},
       published=excluded.published, updated_at=excluded.updated_at`
  );
  stmt.run.apply(stmt, [key].concat(SVC_PAGE_FIELDS.map(function (f) { return vals[f]; })).concat([published, now]));
  db.prepare("UPDATE service_pages SET slug=? WHERE service_key=?").run(slug, key);
  res.json({ ok: true, slug: slug });
});

app.delete("/api/admin/service-pages/:key", requireAdmin, function (req, res) {
  stmtSvcPageDel.run(req.params.key);
  res.json({ ok: true });
});

/* Фото для блогу — зберігається поруч з SQLite DB на Railway Volume */
var IMG_DIR = path.join(path.dirname(process.env.DB_FILE || path.join(__dirname, "data", "oliva.db")), "img", "blog");

app.post("/api/admin/upload-image", requireAdmin, function (req, res) {
  var d = req.body || {};
  var dataUrl = String(d.dataUrl || "");
  var ext = String(d.ext || "jpg").replace(/[^a-z0-9]/gi, "").slice(0, 5) || "jpg";
  var match = dataUrl.match(/^data:image\/[^;]+;base64,(.+)$/);
  if (!match) return res.status(400).json({ ok: false, error: "invalid dataUrl" });
  var buf = Buffer.from(match[1], "base64");
  if (buf.length > 10 * 1024 * 1024) return res.status(413).json({ ok: false, error: "too large" });
  var filename = crypto.randomBytes(12).toString("hex") + "." + ext;
  fs.mkdirSync(IMG_DIR, { recursive: true });
  fs.writeFileSync(path.join(IMG_DIR, filename), buf);
  res.json({ ok: true, url: "/api/blog-img/" + filename });
});

/* ---- Публічний список майстрів (для сайту) ---- */
app.get("/api/masters", function (req, res) {
  /* ?with=<id> — сторінка відгуку з персонального посилання: свого
     майстра клієнт має бачити (і мати змогу дати йому чайові), навіть
     якщо той прихований із сайту. Без параметра — як і було. */
  var withId = parseInt(req.query.with, 10) || 0;
  var rows = db.prepare(
    "SELECT id, name, level, photo, mono_link FROM masters WHERE active=1 AND (show_on_site=1 OR id=?) ORDER BY sort_order, id"
  ).all(withId);
  /* Де працює майстер — для картки на головній (прохання власника: видно
     локацію). Коротка назва філії з адреси, напр. «Успішна, 8». */
  try {
    var slotsLib = require("./crm/slots");
    var br = {};
    db.prepare("SELECT id, name, address FROM branches WHERE active=1").all().forEach(function (b) {
      br[b.id] = String(b.address || b.name || "").replace(/^OLIVA за адресою:\s*/i, "").replace(/м\.\s*Київ,?\s*/i, "")
        .replace(/^вул\.\s*/i, "").trim();
    });
    rows.forEach(function (m) {
      m.branches = slotsLib.masterBranchIds(m.id).map(function (id) { return br[id]; }).filter(Boolean);
    });
  } catch (e) { console.error("[masters] branches:", e.message); }
  res.json({ ok: true, masters: rows });
});

/* ---- Завантаження фото майстра (адмін) ---- */
var MASTER_IMG_DIR = path.join(path.dirname(process.env.DB_FILE || path.join(__dirname, "data", "oliva.db")), "img", "masters");
app.post("/api/admin/upload-master-photo", requireAdmin, function (req, res) {
  var d = req.body || {};
  var dataUrl = String(d.dataUrl || "");
  var ext = String(d.ext || "jpg").replace(/[^a-z0-9]/gi, "").slice(0, 5) || "jpg";
  var match = dataUrl.match(/^data:image\/[^;]+;base64,(.+)$/);
  if (!match) return res.status(400).json({ ok: false, error: "invalid dataUrl" });
  var buf = Buffer.from(match[1], "base64");
  if (buf.length > 10 * 1024 * 1024) return res.status(413).json({ ok: false, error: "too large" });
  var filename = crypto.randomBytes(12).toString("hex") + "." + ext;
  fs.mkdirSync(MASTER_IMG_DIR, { recursive: true });
  fs.writeFileSync(path.join(MASTER_IMG_DIR, filename), buf);
  res.json({ ok: true, url: "/api/master-img/" + filename });
});
/* ---------------- Фото з тому: довгий кеш і зменшені копії ----------------
   Загальне правило /api ставить no-store, і фото послуг/майстрів/філій
   (6+ МБ на онлайн-записі) завантажувались заново при КОЖНОМУ відкритті.
   Імена файлів випадкові (нове фото = нова адреса), тож кешуємо надовго.
   ?w=320|640 — зменшена копія (ffmpeg), створюється один раз і лежить на томі;
   якщо щось пішло не так, віддаємо оригінал. */
const THUMB_WIDTHS = { "320": 1, "640": 1 };
let thumbFfmpeg = null;
try { thumbFfmpeg = require("ffmpeg-static"); } catch (_) { thumbFfmpeg = null; }
const thumbJobs = new Map();
function makeThumb(src, dest, w) {
  if (thumbJobs.has(dest)) return thumbJobs.get(dest);
  const job = new Promise(function (resolve) {
    const tmp = dest + ".tmp.jpg";
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    require("child_process").execFile(
      thumbFfmpeg,
      ["-y", "-loglevel", "error", "-i", src, "-vf", "scale='min(" + w + ",iw)':-2", "-frames:v", "1", "-q:v", "4", tmp],
      { timeout: 20000 },
      function (err) {
        try {
          if (!err) { fs.renameSync(tmp, dest); return resolve(true); }
          console.error("[thumb]", err.message);
          if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
        } catch (e) { console.error("[thumb]", e.message); }
        resolve(false);
      }
    );
  }).finally(function () { thumbJobs.delete(dest); });
  thumbJobs.set(dest, job);
  return job;
}
async function sendVolumeImage(dir, file, req, res) {
  const full = path.join(dir, file);
  if (!fs.existsSync(full)) return res.status(404).end();
  const opts = { headers: { "Cache-Control": "public, max-age=31536000, immutable" } };
  const w = String(req.query.w || "");
  /* PNG/WebP з прозорістю лишаємо як є — JPEG-копія зробила б фон чорним. */
  if (THUMB_WIDTHS[w] && thumbFfmpeg && /\.jpe?g$/i.test(file)) {
    const dest = path.join(dir, "thumbs", w + "-" + file);
    if (fs.existsSync(dest) || await makeThumb(full, dest, w)) return res.sendFile(dest, opts);
  }
  res.sendFile(full, opts);
}

app.get("/api/master-img/:file", function (req, res) {
  sendVolumeImage(MASTER_IMG_DIR, path.basename(req.params.file), req, res)
    .catch(function (e) { console.error("[master-img]", e.message); res.status(500).end(); });
});

/* ---- Медіа головного екрану сайту (фото-заставка + відео) ----
   Файли лежать поруч із SQLite на Railway Volume: усе в public/ зникає
   при кожному деплої, а том — ні. Порожнє значення в app_settings
   означає «типовий файл із public/assets», щоб можна було відкотитись. */
var SITE_MEDIA_DIR = path.join(path.dirname(process.env.DB_FILE || path.join(__dirname, "data", "oliva.db")), "media", "site");

app.get("/api/site-media/:file", function (req, res) {
  var f = path.basename(req.params.file);
  var fp = path.join(SITE_MEDIA_DIR, f);
  if (!fs.existsSync(fp)) return res.status(404).end();
  res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
  res.sendFile(fp);
});

/* Публічно: що саме показувати на головному екрані. */
app.get("/api/hero-media", function (req, res) {
  function get(k) {
    try {
      var r = db.prepare("SELECT value FROM app_settings WHERE key=?").get(k);
      return r && r.value ? r.value : "";
    } catch (e) { return ""; }
  }
  res.json({ ok: true, photo: get("hero_photo_url"), video: get("hero_video_url"), pos: get("hero_text_pos") });
});

/* ---- Публічний список активних послуг (для сайту) ---- */
app.get("/api/services", function (req, res) {
  var rows = db.prepare(
    "SELECT id, name, duration_min, price, category, description, image_url, featured, in_carousel, cert_who FROM services WHERE active=1 ORDER BY sort_order, id"
  ).all();
  res.json({ ok: true, services: rows });
});

/* ---- Послуги (адмін) ---- */
function cleanGroups(v) {
  var ok = ["general", "spa2", "spa1", "body", "extra"];
  var list = (Array.isArray(v) ? v : String(v || "").split(",")).filter(function (k, i, a) { return ok.indexOf(k) !== -1 && a.indexOf(k) === i; });
  return list.join(",") || null;
}
function cleanSvc(s, max) { return String(s == null ? "" : s).slice(0, max || 200).trim() || null; }

app.get("/api/admin/services", requireAdmin, function (req, res) {
  var rows = db.prepare("SELECT * FROM services WHERE active=1 ORDER BY sort_order, id").all();
  res.json({ ok: true, services: rows });
});
app.post("/api/admin/services", requireAdmin, function (req, res) {
  var d = req.body || {};
  var name = cleanSvc(d.name, 150);
  var dur = parseInt(d.duration_min, 10);
  if (!name || !(dur > 0)) return res.status(400).json({ ok: false, error: "name+duration required" });
  var info = db.prepare(
    "INSERT INTO services (name,duration_min,price,category,description,image_url,extra_groups,active,sort_order,created_at) VALUES (?,?,?,?,?,?,?,1,?,?)"
  ).run(name, dur, parseInt(d.price, 10) || 0, cleanSvc(d.category, 100), cleanSvc(d.description, 1000), cleanSvc(d.image_url, 500), cleanGroups(d.extra_groups), parseInt(d.sort_order, 10) || 0, Date.now());
  res.json({ ok: true, id: info.lastInsertRowid });
});
app.put("/api/admin/services/:id", requireAdmin, function (req, res) {
  var id = parseInt(req.params.id, 10);
  var s = db.prepare("SELECT * FROM services WHERE id=?").get(id);
  if (!s) return res.status(404).json({ ok: false });
  var d = req.body || {};
  db.prepare(
    "UPDATE services SET name=?,duration_min=?,price=?,category=?,description=?,image_url=?,sort_order=?,featured=?,in_carousel=?,cert_who=?,extra_groups=? WHERE id=?"
  ).run(
    d.name !== undefined ? (cleanSvc(d.name, 150) || s.name) : s.name,
    d.duration_min !== undefined ? (parseInt(d.duration_min, 10) || s.duration_min) : s.duration_min,
    d.price !== undefined ? (parseInt(d.price, 10) || 0) : s.price,
    d.category !== undefined ? cleanSvc(d.category, 100) : s.category,
    d.description !== undefined ? cleanSvc(d.description, 1000) : s.description,
    d.image_url !== undefined ? cleanSvc(d.image_url, 500) : s.image_url,
    d.sort_order !== undefined ? (parseInt(d.sort_order, 10) || 0) : s.sort_order,
    d.featured !== undefined ? (parseInt(d.featured, 10) ? 1 : 0) : (s.featured || 0),
    d.in_carousel !== undefined ? (parseInt(d.in_carousel, 10) ? 1 : 0) : (s.in_carousel || 0),
    d.cert_who !== undefined ? ([1, 2].indexOf(parseInt(d.cert_who, 10)) !== -1 ? parseInt(d.cert_who, 10) : 0) : (s.cert_who || 0),
    d.extra_groups !== undefined ? cleanGroups(d.extra_groups) : s.extra_groups,
    id
  );
  res.json({ ok: true });
});
app.delete("/api/admin/services/:id", requireAdmin, function (req, res) {
  db.prepare("UPDATE services SET active=0 WHERE id=?").run(parseInt(req.params.id, 10));
  res.json({ ok: true });
});

/* Роздача фото з persistent volume */
app.get("/api/blog-img/:filename", function (req, res) {
  sendVolumeImage(IMG_DIR, path.basename(req.params.filename), req, res)
    .catch(function (e) { console.error("[blog-img]", e.message); res.status(500).end(); });
});

/* Маршрути сторінок */
app.get("/blog", function (req, res) {
  res.sendFile(path.join(__dirname, "public", "blog.html"));
});
app.get("/blog/:slug", function (req, res) {
  /* Неіснуюча стаття — справжня 404, а не порожній шаблон із кодом 200
     (Google вважав такі сторінки «м'якими 404»). */
  var post = null;
  try { post = stmtPostBySlug.get(req.params.slug); } catch (e) {}
  if (!post) return res.status(404).set("Content-Type", "text/html; charset=utf-8").send(seoPages.renderNotFound());
  res.sendFile(path.join(__dirname, "public", "blog-post.html"));
});
/* Сторінка послуги — готовий HTML із сервера (заголовок, H1, ціни, текст,
   FAQ, JSON-LD), щоб пошуковик бачив зміст одразу, а не після JavaScript.
   Адреса — ЧПУ /service/<slug>; старі адреси з назвою послуги
   (/service/SPA%20Ритуал…) ведуть сюди 301-м редиректом. */
app.get("/service/:key", function (req, res) {
  var x = req.params.key;
  try {
    var row = stmtSvcPageBySlug.get(x);
    if (!row) {
      var byKey = stmtSvcPageGet.get(x);
      if (byKey && byKey.published && byKey.slug) return res.redirect(301, "/service/" + byKey.slug);
    }
    if (!row || !row.published) {
      return res.status(404).set("Content-Type", "text/html; charset=utf-8").send(seoPages.renderNotFound());
    }
    res.set({ "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache, must-revalidate" });
    res.send(seoPages.renderServicePage(row));
  } catch (e) {
    console.error("[service-page]", e.message);
    res.sendFile(path.join(__dirname, "public", "service.html"));
  }
});
/* Категорійні SEO-сторінки: «SPA для двох у Києві», «SPA для одного у Києві». */
/* Сторінки старого сайту (WordPress), які Google досі показує в пошуку:
   /прайси/ мала кліки — ведемо на прайс на головній, а не на 404. */
app.get(["/прайси", "/прайси/", "/%D0%BF%D1%80%D0%B0%D0%B9%D1%81%D0%B8", "/%D0%BF%D1%80%D0%B0%D0%B9%D1%81%D0%B8/"], function (req, res) {
  res.redirect(301, "/#services");
});

/* Перейменовані SPA-сторінки: стара адреса → нова (301, щоб Google переніс). */
Object.keys(seoPages.CATEGORY_REDIRECTS || {}).forEach(function (from) {
  app.get("/" + from, function (req, res) { res.redirect(301, "/" + seoPages.CATEGORY_REDIRECTS[from]); });
});
seoPages.CATEGORY_SLUGS.forEach(function (slug) {
  app.get("/" + slug, function (req, res) {
    try {
      res.set({ "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache, must-revalidate" });
      res.send(seoPages.renderCategory(slug));
    } catch (e) {
      console.error("[category-page]", e.message);
      res.redirect(302, "/#services");
    }
  });
});

/* ---------------- Socket.IO ---------------- */
io.on("connection", function (socket) {
  var handshake = socket.handshake.auth || {};

  /* ----- АДМІН ----- */
  if (handshake.role === "admin") {
    var token = parseCookies(socket.handshake.headers.cookie).oliva_admin;
    if (!validToken(token)) { socket.emit("unauthorized"); return socket.disconnect(true); }

    socket.join("admins");
    socket.emit("conversations", summary());

    socket.on("open", function (visitorId) {
      var c = conversations.get(clean(visitorId, 40));
      if (!c) return;
      c.unread = 0;
      socket.emit("history", { id: c.id, name: c.name, messages: c.messages });
      io.to("admins").emit("conversations", summary());
    });

    socket.on("reply", function (data) {
      data = data || {};
      var visitorId = clean(data.visitorId, 40);
      var text = clean(data.text).trim();
      if (!visitorId || !text) return;
      var c = getConv(visitorId);
      var m = { from: "admin", text: text, ts: Date.now() };
      c.messages.push(m); c.lastTs = m.ts;
      io.to("visitor:" + visitorId).emit("message", m);
      io.to("admins").emit("admin:reply", { visitorId: visitorId, message: m });
      io.to("admins").emit("conversations", summary());
    });
    return;
  }

  /* ----- ВІДВІДУВАЧ ----- */
  var visitorId = clean(handshake.visitorId, 40);
  if (!visitorId) visitorId = "v_" + crypto.randomBytes(6).toString("hex");
  socket.join("visitor:" + visitorId);
  var conv = getConv(visitorId);
  socket.emit("ready", { visitorId: visitorId, messages: conv.messages });

  socket.on("message", function (data) {
    data = data || {};
    var text = clean(data.text).trim();
    if (!text) return;
    if (data.name && conv.name === "Гість") conv.name = clean(data.name, 60);
    var m = { from: "visitor", text: text, ts: Date.now() };
    conv.messages.push(m); conv.lastTs = m.ts; conv.unread = (conv.unread || 0) + 1;
    io.to("visitor:" + visitorId).emit("message", m);
    io.to("admins").emit("visitor:msg", { visitorId: visitorId, name: conv.name, message: m });
    io.to("admins").emit("conversations", summary());
    const configuredSiteUrl = String(process.env.SITE_URL || PRIMARY_SITE_URL)
      .replace(LEGACY_SITE_HOST, "massage-oliva.com").replace(/\/+$/, "");
    const adminUrl = `${configuredSiteUrl}/admin`;
    sendTelegram(`💬 <b>Нове повідомлення з сайту</b>\n👤 ${conv.name}\n📝 ${text}\n\n🔗 <a href="${adminUrl}">Відповісти в адмін-панелі</a>`);
  });
});

/* ---------------- Замовлення абонемента (сторінка /abonement) ---------------- */
app.post("/api/abonement-order", async function (req, res) {
  let r;
  try { r = require("./crm/abonements").createOrder(req.body || {}); }
  catch (e) { console.error("[abonement-order]", e.message); return res.status(500).json({ ok: false }); }
  if (!r.ok) return res.status(r.code).json({ ok: false, error: r.error, message: r.message });
  const o = r.order;
  const esc = function (v) { return String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); };
  const text = "🎟 <b>Нове замовлення абонемента!</b>\n\n" +
    "👤 <b>Клієнт:</b> " + esc(o.name) + "\n📞 <b>Телефон:</b> " + esc(o.phone) + "\n" +
    "💆 <b>Послуга:</b> " + esc(o.service_name) + "\n🔢 <b>Сеансів:</b> " + o.sessions + "\n" +
    "💰 <b>Сума:</b> " + (o.price / 100) + " грн" + (o.discount ? " (знижка " + o.discount + "%, без знижки " + (o.full / 100) + " грн)" : "") +
    (o.promo ? "\n🏷 <b>Промокод:</b> " + esc(o.promo) : "") + (o.bonus ? "\n🎁 <b>Бонус:</b> " + esc(o.bonus) : "") +
    (o.comment ? "\n📝 <b>Коментар:</b> " + esc(o.comment) : "");
  try { await sendTelegram(text); } catch (e) { console.error("[abonement-order] telegram:", e.message); }
  res.json({ ok: true });
});

/* ---------------- Зворотній дзвінок ---------------- */
app.post("/api/callback", async function (req, res) {
  var phone = String((req.body || {}).phone || "").trim().slice(0, 30);
  if (!phone) return res.status(400).json({ ok: false, error: "phone required" });
  await sendTelegram(`📞 <b>Запит на зворотній дзвінок</b>\n☎️ ${phone}\n\nКлієнт залишив номер через форму на сайті.`);
  res.json({ ok: true });
});

/* ---------------- Заявка на масаж в офіс (B2B) ----------------
   Окремо від /api/callback: тут є компанія, кількість людей і формат,
   і власнику зручніше бачити це одним повідомленням, а не передзвонювати
   по голому номеру. Іде тільки власнику, як і решта сповіщень із сайту. */
app.post("/api/office-request", async function (req, res) {
  var d = req.body || {};
  var name    = String(d.name    || "").trim().slice(0, 80);
  var phone   = String(d.phone   || "").trim().slice(0, 30);
  var company = String(d.company || "").trim().slice(0, 100);
  var people  = String(d.people  || "").trim().slice(0, 10);
  var format  = String(d.format  || "").trim().slice(0, 60);
  var comment = String(d.comment || "").trim().slice(0, 500);
  if (!name || !phone) return res.status(400).json({ ok: false, error: "missing fields" });

  function esc(s) { return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }
  var text =
    "🏢 <b>Заявка: масаж в офіс</b>\n\n" +
    "👤 <b>Контакт:</b> " + esc(name) + "\n" +
    "📞 <b>Телефон:</b> " + esc(phone) + "\n" +
    (company ? "🏛 <b>Компанія:</b> " + esc(company) + "\n" : "") +
    (people  ? "👥 <b>Співробітників:</b> " + esc(people) + "\n" : "") +
    (format  ? "⏱ <b>Формат:</b> " + esc(format) + "\n" : "") +
    (comment ? "\n📝 <b>Коментар:</b> " + esc(comment) : "");
  try {
    await sendTelegram(text);
    res.json({ ok: true });
  } catch (e) {
    console.error("[office-request]", e.message);
    res.status(500).json({ ok: false });
  }
});

/* ---------------- Fallback ----------------
   Раніше будь-яка невідома адреса віддавала головну з кодом 200. Для Google
   це сотні дублікатів головної («м'які 404»), через що він не індексував
   саму головну. Тепер — справжня 404-сторінка. */
/* Ідентифікатор цього процесу: так сервер перевіряє, що massage-oliva.com
   зараз обслуговує саме він, а не інший деплой. */
const INSTANCE_ID = crypto.randomBytes(8).toString("hex");
app.get("/api/instance-id", function (req, res) { res.set("Cache-Control", "no-store").json({ id: INSTANCE_ID }); });

app.get("*", function (req, res) {
  res.status(404).set("Content-Type", "text/html; charset=utf-8").send(seoPages.renderNotFound());
});

/* Реєстрація Telegram-вебхука при старті.
   Раніше це була ручна curl-команда, і поки її не виконали, Telegram
   складав апдейти в чергу й прив'язка майстрів мовчки не працювала.
   Виклик ідемпотентний, тож просто робимо його на кожному старті.
   ЛИШЕ в проді/Railway: інакше локальний сервер перевів би вебхук
   бойового бота на localhost, і сповіщення зникли б у всіх. */
async function registerTelegramWebhook() {
  if ((!IS_PROD && !IS_RAILWAY) || !TG_TOKEN) return;
  try {
    const r = await fetch(PRIMARY_SITE_URL + "/api/instance-id?t=" + Date.now());
    const j = await r.json().catch(function () { return {}; });
    if (j.id !== INSTANCE_ID) {
      console.warn("[telegram] massage-oliva.com обслуговує інший процес — вебхук не реєструю.");
      return;
    }
  } catch (e) {
    console.warn("[telegram] не вдалось перевірити, чи цей сервер основний:", e.message);
    return;
  }
  /* Після перенесення домену в Railway могла лишитися стара SITE_URL.
     Telegram приймає її без перевірки доступності, але тоді всі /start
     ідуть на вже відключений домен і бот мовчить. Канонізуємо адресу так
     само, як для посилань адмін-чату вище. */
  /* Вебхук завжди веде на основний домен. Якщо в цього сервера SITE_URL
     вказує на іншу адресу (другий/старий деплой на Railway зі своєю базою) —
     вебхук не чіпаємо: інакше бот відповідав зі старої бази, і нова майстриня
     (Соломія) отримувала «Код недійсний», хоча код у CRM був свіжий. */
  const own = String(process.env.SITE_URL || "").replace(LEGACY_SITE_HOST, "massage-oliva.com");
  if (own && own.indexOf("massage-oliva.com") === -1) {
    console.warn("[telegram] SITE_URL=" + own + " — це не основний сервер, вебхук не реєструю.");
    return;
  }
  const base = String(PRIMARY_SITE_URL).replace(/\/+$/, "");
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET || "";
  if (!secret) {
    console.warn("[telegram] TELEGRAM_WEBHOOK_SECRET не задано — вебхук реєструється без підпису.");
  }
  const body = {
    url: base + "/api/webhooks/telegram",
    allowed_updates: ["message"],
  };
  if (secret) body.secret_token = secret;
  try {
    const res = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/setWebhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const j = await res.json().catch(function () { return {}; });
    if (j && j.ok) console.log("[telegram] вебхук зареєстровано:", body.url);
    else console.error("[telegram] не вдалось зареєструвати вебхук:", JSON.stringify(j));
  } catch (e) {
    console.error("[telegram] setWebhook error:", e.message);
  }
}

server.listen(PORT, function () {
  console.log("Oliva site running on http://localhost:" + PORT);
  console.log("Адмін-чат:  http://localhost:" + PORT + "/admin");
  console.log("Кабінет CRM: http://localhost:" + PORT + "/cabinet");
  console.log("Онлайн-запис: http://localhost:" + PORT + "/booking");
  scheduler.start(); // нагадування Viber/SMS
  /* Реєструємо, коли домен уже переключився на цей процес (Railway
     перемикає трафік не одразу після старту), і далі щогодини — якщо інший
     деплой перехопив вебхук, бот за годину знову відповідає з основної бази. */
  setTimeout(registerTelegramWebhook, 60 * 1000);
  setTimeout(registerTelegramWebhook, 5 * 60 * 1000);
  setInterval(registerTelegramWebhook, 60 * 60 * 1000);
});
