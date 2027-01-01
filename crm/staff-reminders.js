/* ============================================================
   crm/staff-reminders.js — push власнику: «не забудьте написати клієнту».
   1) review — перший візит клієнта закінчився, а запит на відгук ще не слали;
   2) visit  — раз на день у заданий час, як будильник: нагадати клієнтам
      про завтрашні візити (один push на всіх, а не на кожен запис).
   Клієнту тут НІЧОГО не надсилається: push відкриває картку запису
   (або список «Події»), де вже є кнопки WhatsApp/Telegram/Viber. Колір фону push задає телефон,
   тому відрізняємо кольоровим кружком у заголовку та іконкою (Android).
   ============================================================ */

const db = require("./db");
const tz = require("./tz");
const adminNotify = require("./admin-notify");

const HOUR = 3600 * 1000;
const STALE_MS = 3 * HOUR;       // прострочене (сервер лежав) не надолужуємо
const DAILY_WINDOW_MIN = 30;    // на скільки хвилин може спізнитись щоденний push

function setting(key, dflt) {
  const r = db.prepare("SELECT value FROM app_settings WHERE key=?").get(key);
  return r ? r.value : dflt;
}
/* 'HH:MM' або '' — вимкнено */
function visitTime() { return setting("staff_visit_time", "18:00"); }

const BASE = `
  SELECT a.id, a.client_id, a.date, a.start_min, a.duration_min, a.created_at,
         c.name client_name, c.phone client_phone, c.no_reminders,
         s.name service_name, m.name master_name
    FROM appointments a
    JOIN clients  c ON c.id = a.client_id
    JOIN services s ON s.id = a.service_id
    JOIN masters  m ON m.id = a.master_id
   WHERE a.status = ? AND a.date BETWEEN ? AND ?
     AND c.name <> 'Гість' AND COALESCE(c.blacklisted, 0) = 0`;

function canWrite(a) { return String(a.client_phone || "").replace(/\D/g, "").length >= 10; }
function asked(id, kind) {
  return !!db.prepare("SELECT 1 FROM notifications WHERE appointment_id=? AND kind=?").get(id, kind);
}
/* true лише один раз на пару запис+момент; перенесений візит має інший slot. */
function claim(id, kind, slot, now) {
  return db.prepare(
    "INSERT OR IGNORE INTO staff_pushes (appointment_id, kind, slot, sent_at) VALUES (?,?,?,?)"
  ).run(id, kind, slot, now).changes > 0;
}
function isFirstVisit(a) {
  return !db.prepare(
    `SELECT 1 FROM appointments WHERE client_id=? AND id<>? AND status<>'cancelled'
        AND (date < ? OR (date = ? AND start_min < ?)) LIMIT 1`
  ).get(a.client_id, a.id, a.date, a.date, a.start_min);
}
function push(kind, tag, url, title, lines) {
  return adminNotify.sendPushToAll(lines.join("\n"), url, "staff-" + kind + "-" + tag, null, {
    ownerOnly: true, title: title, icon: "/assets/img/push-" + kind + ".png",
  });
}
function plural(n) {
  const d = n % 10, h = n % 100;
  return n + (d === 1 && h !== 11 ? " візит" : d >= 2 && d <= 4 && (h < 12 || h > 14) ? " візити" : " візитів");
}

function run(now) {
  const sent = [];
  try {
    const today = tz.todayKyiv(null, now);

    db.prepare(BASE).all("completed", tz.addDays(today, -1), today).forEach(function (a) {
      const end = tz.apptInstant(a.date, a.start_min) + a.duration_min * 60000;
      if (now < end || now - end > STALE_MS) return;
      if (!canWrite(a) || asked(a.id, "review_request") || !isFirstVisit(a)) return;
      if (!claim(a.id, "review", a.date + " " + a.start_min, now)) return;
      sent.push({ id: a.id, kind: "review" });
      push("review", a.id, "/cabinet?appointment=" + a.id, "🟡 Попросіть відгук", [
        a.client_name + ": перший візит завершено",
        a.service_name + " · " + a.master_name,
        "Натисніть, щоб надіслати запрошення",
      ]);
    });

    const time = visitTime(), at = tz.parseMin(time), nowMin = tz.nowKyiv(null, now).min;
    /* час у мітці: якщо власник пересуне його пізніше, push прийде і в новий час */
    const mark = today + " " + time;
    if (at !== null && nowMin >= at && nowMin < at + DAILY_WINDOW_MIN && setting("staff_visit_last", "") !== mark) {
      const day = tz.addDays(today, 1);
      const list = db.prepare(BASE).all("confirmed", day, day)
        .concat(db.prepare(BASE).all("pending", day, day))
        .filter(function (a) { return !a.no_reminders && canWrite(a) && !asked(a.id, "reminder_manual"); })
        .sort(function (a, b) { return a.start_min - b.start_min; });
      if (list.length) {
        db.prepare("INSERT INTO app_settings (key,value) VALUES ('staff_visit_last',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(mark);
        sent.push({ kind: "visit", ids: list.map(function (a) { return a.id; }) });
        const lines = list.slice(0, 5).map(function (a) { return tz.fmtMin(a.start_min) + " " + a.client_name; });
        if (list.length > 5) lines.push("…та ще " + (list.length - 5));
        push("visit", day, "/cabinet?tab=podii", "🔵 Нагадайте клієнтам: завтра " + plural(list.length), lines);
      }
    }
  } catch (e) { console.error("[staff-reminders]", e.message); }
  return sent;
}

module.exports = { run };
