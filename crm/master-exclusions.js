/* Послуги, які конкретний майстер НЕ робить (галочки в профілі майстра).
   Зберігаємо за базовою назвою, тому виняток діє на всі тривалості й рівні
   та не злітає, коли прайс перераховується за посадою. Увесь запис читає
   master_services, тож достатньо прибрати звідти зайві звʼязки. */
const catOf = require("./service-cat");

function excluded(db, masterId) {
  return db.prepare("SELECT cat FROM master_service_exclusions WHERE master_id=?").all(masterId).map(function (r) { return r.cat; });
}

function isExcluded(db, masterId, serviceId) {
  const s = db.prepare("SELECT name FROM services WHERE id=?").get(serviceId);
  return !!s && excluded(db, masterId).indexOf(catOf(s.name)) !== -1;
}

/* Прибрати з master_services усе виключене (masterId не передано — у всіх) */
function apply(db, masterId) {
  const rows = db.prepare(
    "SELECT ms.master_id, ms.service_id, s.name, e.cat FROM master_services ms " +
    "JOIN services s ON s.id=ms.service_id JOIN master_service_exclusions e ON e.master_id=ms.master_id" +
    (masterId ? " WHERE ms.master_id=?" : "")
  ).all(...(masterId ? [masterId] : []));
  const del = db.prepare("DELETE FROM master_services WHERE master_id=? AND service_id=?");
  rows.forEach(function (r) { if (catOf(r.name) === r.cat) del.run(r.master_id, r.service_id); });
}

function save(db, masterId, cats) {
  const ins = db.prepare("INSERT OR IGNORE INTO master_service_exclusions (master_id,cat) VALUES (?,?)");
  db.transaction(function () {
    db.prepare("DELETE FROM master_service_exclusions WHERE master_id=?").run(masterId);
    cats.slice(0, 300).forEach(function (c) { const v = String(c || "").trim().slice(0, 150); if (v) ins.run(masterId, v); });
  })();
}

module.exports = { excluded, isExcluded, apply, save };
