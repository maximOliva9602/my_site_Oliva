/* ============================================================
   crm/staff-reminders.js — push власнику: «не забудьте написати клієнту».
   1) review — перший візит клієнта закінчився, а запит на відгук ще не слали;
   2) visit  — наближається підтверджений візит, а нагадування ще не слали.
   Клієнту тут НІЧОГО не надсилається: push відкриває картку запису, де
   вже є кнопки WhatsApp/Telegram/Viber. Колір фону push задає телефон,
   тому відрізняємо кольоровим кружком у заголовку та іконкою (Android).
   ============================================================ */

const db = require("./db");
const tz = require("./tz");
const adminNotify = require("./admin-notify");

const HOUR = 3600 * 1000;
const STALE_MS = 3 * HOUR;       // прострочене (сервер лежав) не надолужуємо
const DAY_START = 9 * 60;        // до 9:00 не турбуємо —
const EVENING = 20 * 60;         // переносимо на 20:00 напередодні

function setting(key, dflt) {
  const r = db.prepare("SELECT value FROM app_settings WHERE key=?").get(key);
  return r ? r.value : dflt;
}
function visitLeadHours() {
  const h = parseFloat(setting("staff_visit_hours", "3"));
  return isFinite(h) && h > 0 ? h : 0;
}

/* Коли слати push про візит (UTC ms). */
function visitPushAt(date, startMin, leadHours) {
  const at = tz.apptInstant(date, startMin) - leadHours * HOUR;
  const k = tz.nowKyiv(null, at);
  return k.min < DAY_START ? tz.apptInstant(tz.addDays(k.date, -1), EVENING) : at;
}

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
function push(a, kind, title, lines) {
  return adminNotify.sendPushToAll(lines.join("\n"), "/cabinet?appointment=" + a.id, "staff-" + kind + "-" + a.id, null, {
    ownerOnly: true, title: title, icon: "/assets/img/push-" + kind + ".png",
  });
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
      push(a, "review", "🟡 Попросіть відгук", [
        a.client_name + ": перший візит завершено",
        a.service_name + " · " + a.master_name,
        "Натисніть, щоб надіслати запрошення",
      ]);
    });

    const lead = visitLeadHours();
    if (lead) {
      const last = tz.addDays(today, Math.ceil(lead / 24) + 1);
      db.prepare(BASE).all("confirmed", today, last).forEach(function (a) {
        const start = tz.apptInstant(a.date, a.start_min);
        const at = visitPushAt(a.date, a.start_min, lead);
        if (now < at || now >= start || now - at > STALE_MS) return;
        if ((a.created_at || 0) > at) return; // щойно записався — і так пам'ятає
        if (a.no_reminders || !canWrite(a) || asked(a.id, "reminder_manual")) return;
        if (!claim(a.id, "visit", a.date + " " + a.start_min, now)) return;
        sent.push({ id: a.id, kind: "visit" });
        push(a, "visit", "🔵 Нагадайте про візит", [
          a.client_name + ": " + (a.date === today ? "сьогодні" : a.date === tz.addDays(today, 1) ? "завтра" : a.date.slice(8) + "." + a.date.slice(5, 7)) + " о " + tz.fmtMin(a.start_min),
          a.service_name + " · " + a.master_name,
          "Натисніть, щоб надіслати нагадування",
        ]);
      });
    }
  } catch (e) { console.error("[staff-reminders]", e.message); }
  return sent;
}

module.exports = { run, visitPushAt };
