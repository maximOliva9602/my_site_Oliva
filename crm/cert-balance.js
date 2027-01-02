"use strict";
/* Сертифікат «на суму» можна витрачати частинами: кожне списання — рядок у
   certificate_uses, залишок = номінал − сума списань. Статус «used» такий
   сертифікат отримує лише коли залишку немає. Сертифікати на конкретну послугу
   працюють як раніше: один візит закриває весь сертифікат. Суми — у копійках. */
const db = require("./db");

function isNominal(c) {
  if (!c || !(c.amount > 0)) return false;
  const label = String(c.service_label || "").trim();
  return !label || /на\s+суму|номінал/i.test(label) || /^[\d\s\u00a0\u202f]+(грн|₴)?\.?$/i.test(label);
}
function spentOf(certId) {
  return db.prepare("SELECT COALESCE(SUM(amount),0) v FROM certificate_uses WHERE cert_id=?").get(certId).v;
}
function usesOf(certId) {
  return db.prepare(
    `SELECT u.id, u.amount, u.at, u.who, a.date, s.name service_name
       FROM certificate_uses u
       LEFT JOIN appointments a ON a.id=u.appointment_id
       LEFT JOIN services s ON s.id=a.service_id
      WHERE u.cert_id=? ORDER BY u.at, u.id`
  ).all(certId);
}
/* Дані про залишок для списку й перевірки номера */
function info(c) {
  const uses = usesOf(c.id);
  const partial = uses.length > 0 || isNominal(c);
  /* старий запис «на суму», списаний цілком до появи залишків */
  const legacyUsed = partial && !uses.length && c.status === "used";
  const spent = legacyUsed ? c.amount : uses.reduce(function (s, u) { return s + u.amount; }, 0);
  return { partial: partial, spent: partial ? spent : 0, left: partial ? Math.max(0, c.amount - spent) : 0, uses: uses };
}
/* Статус за фактичним залишком */
function recompute(certId) {
  const c = db.prepare("SELECT * FROM certificates WHERE id=?").get(certId);
  if (!c || c.status === "cancelled") return;
  const last = db.prepare("SELECT at, who FROM certificate_uses WHERE cert_id=? ORDER BY at DESC, id DESC LIMIT 1").get(certId);
  const done = !!last && spentOf(certId) >= c.amount;
  db.prepare("UPDATE certificates SET status=?, used_at=?, used_note=?, used_by_appointment_id=NULL WHERE id=?")
    .run(done ? "used" : "ordered", done ? last.at : null, done ? last.who : null, certId);
}
function spend(c, appointmentId, amount, who) {
  db.transaction(function () {
    db.prepare("INSERT INTO certificate_uses (cert_id, appointment_id, amount, at, who) VALUES (?,?,?,?,?)")
      .run(c.id, appointmentId, amount, Date.now(), who);
    recompute(c.id);
  })();
}
/* Візит скасовано — його списання повертаються на сертифікати */
function revertAppointment(appointmentId) {
  db.transaction(function () {
    const ids = db.prepare("SELECT DISTINCT cert_id FROM certificate_uses WHERE appointment_id=?").all(appointmentId);
    if (!ids.length) return;
    db.prepare("DELETE FROM certificate_uses WHERE appointment_id=?").run(appointmentId);
    ids.forEach(function (r) { recompute(r.cert_id); });
  })();
}
/* Власник виправляє списану суму (0 — прибрати списання). useId = null — старий
   запис, списаний цілком: спершу заводимо для нього рядок списання. */
function fix(c, useId, amount) {
  return db.transaction(function () {
    const use = useId ? db.prepare("SELECT * FROM certificate_uses WHERE id=? AND cert_id=?").get(useId, c.id) : null;
    if (useId && !use) return { error: "not found" };
    if (!useId && !(c.status === "used" && isNominal(c) && !usesOf(c.id).length)) return { error: "not found" };
    const others = spentOf(c.id) - (use ? use.amount : 0);
    if (amount > c.amount - others) return { error: "balance", left: c.amount - others };
    if (use && !amount) db.prepare("DELETE FROM certificate_uses WHERE id=?").run(use.id);
    else if (use) db.prepare("UPDATE certificate_uses SET amount=? WHERE id=?").run(amount, use.id);
    else if (amount) {
      db.prepare("INSERT INTO certificate_uses (cert_id, appointment_id, amount, at, who) VALUES (?,?,?,?,?)")
        .run(c.id, c.used_by_appointment_id, amount, c.used_at || Date.now(), c.used_note);
    }
    recompute(c.id);
    return { ok: true };
  })();
}
/* Скільки й з якого сертифіката списано за візит — для картки запису */
function forAppointment(appointmentId) {
  return db.prepare(
    `SELECT u.amount spent, c.amount - (SELECT SUM(x.amount) FROM certificate_uses x WHERE x.cert_id=c.id) left_sum
       FROM certificate_uses u JOIN certificates c ON c.id=u.cert_id
      WHERE u.appointment_id=? ORDER BY u.id DESC LIMIT 1`
  ).get(appointmentId);
}
/* Номер сертифіката візиту: зі списань або зі старої прив'язки (1 візит = 1 сертифікат) */
const CODE_SQL =
  "COALESCE((SELECT cu_c.code FROM certificate_uses cu JOIN certificates cu_c ON cu_c.id=cu.cert_id WHERE cu.appointment_id=a.id ORDER BY cu.id DESC LIMIT 1)," +
  " (SELECT cl.code FROM certificates cl WHERE cl.used_by_appointment_id=a.id ORDER BY cl.id DESC LIMIT 1))";

module.exports = { isNominal, spentOf, info, recompute, spend, revertAppointment, fix, forAppointment, CODE_SQL };
