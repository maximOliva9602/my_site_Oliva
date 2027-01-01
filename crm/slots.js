/* ============================================================
   crm/slots.js — логіка вільних віконець.
   Вхід: майстер (або "any"), послуга (тривалість), дата.
   Вихід: відсортований список стартів (хвилини від півночі),
   у які послугу можна вписати цілком, з урахуванням графіку,
   перерв, вихідних, наявних записів і приховування минулого.
   Ядро computeSlots — чиста функція (легко тестувати).
   ============================================================ */

const db = require("./db");
const tz = require("./tz");

const STEP = parseInt(process.env.SLOT_STEP || "5", 10); // крок стартів, хв
const LEAD_MIN   = parseInt(process.env.LEAD_MIN   || "30", 10); // мін. запас від «зараз», хв
const BUFFER_MIN = parseInt(process.env.BUFFER_MIN || "10", 10); // буфер між записами, хв

function ceilToStep(min, step) { return Math.ceil(min / step) * step; }
function overlaps(aStart, aEnd, bStart, bEnd) { return aStart < bEnd && aEnd > bStart; }
function overlapsAny(start, end, blocked) {
  for (const b of blocked) if (overlaps(start, end, b[0], b[1])) return true;
  return false;
}

/* Чисте ядро: за межами зміни, заблокованими інтервалами і тривалістю
   повертає валідні старти. blocked — масив [startMin, endMin]. */
function computeSlots(workStart, workEnd, blocked, durationMin, earliest) {
  const out = [];
  let t = ceilToStep(Math.max(workStart, earliest), STEP);
  for (; t + durationMin <= workEnd; t += STEP) {
    if (!overlapsAny(t, t + durationMin, blocked)) out.push(t);
  }
  return out;
}

/* Заблоковані інтервали майстра на дату: перерви (за днем тижня),
   time-off (повний день або діапазон) і активні записи. */
function blockedIntervals(masterId, date, branchId) {
  const weekday = tz.weekdayOf(date);
  const blocked = [];

  const breaks = db.prepare(
    "SELECT break_start, break_end FROM master_breaks WHERE master_id = ? AND weekday = ?"
  ).all(masterId, weekday);
  for (const b of breaks) blocked.push([b.break_start, b.break_end]);

  const offs = db.prepare(
    "SELECT full_day, off_start, off_end FROM master_time_off WHERE master_id = ? AND date = ?"
  ).all(masterId, date);
  for (const o of offs) {
    if (o.full_day || o.off_start == null || o.off_end == null) blocked.push([0, 24 * 60]);
    else blocked.push([o.off_start, o.off_end]);
  }

  /* ЗАВЕРШЕНІ візити теж займають час. Раніше їх тут не було, а
     планувальник переводить запис у "completed" уже на СЕРЕДИНІ візиту
     (start + duration/2) — тож друга половина кожного візиту ставала
     "вільною", і клієнт міг записатися в зайнятий час.
     Скасовані та неявки не блокують: майстер справді вільний.

     Другий майстер парної процедури теж зайнятий — його час раніше
     не блокувався взагалі, тож його можна було записати двічі. */
  const appts = db.prepare(
    `SELECT start_min, end_min FROM appointments
      WHERE date = ? AND status IN ('pending','confirmed','completed')
        AND (master_id = ? OR second_master_id = ?)`
  ).all(date, masterId, masterId);
  for (const a of appts) blocked.push([a.start_min, a.end_min + BUFFER_MIN]);

  /* Разові перерви на конкретну дату (кнопка "⏸ Перерва" в календарі
     CRM) — окрема таблиця day_blocks, її досі ніхто тут не враховував,
     тож онлайн-запис пропонував час, заблокований у CRM.
     Перерва в іншій філії цей час не закриває. Філія невідома (0) — беремо
     всі перерви, щоб не запропонувати закритий час. */
  const blockBranch = parseInt(branchId, 10) || 0;
  const dayBlocks = db.prepare(
    "SELECT start_min, end_min FROM day_blocks WHERE master_id = ? AND date = ? AND (? = 0 OR branch_id IS NULL OR branch_id = ?)"
  ).all(masterId, date, blockBranch, blockBranch);
  for (const b of dayBlocks) blocked.push([b.start_min, b.end_min]);

  return blocked;
}

/* Робочі години майстра на дату з урахуванням філії.
   Порядок пошуку: день-override цієї філії -> день-override «усі філії»
   -> тижневий графік цієї філії -> тижневий «усі філії».
   branch_id = 0 = «усі філії»: таким лишається графік, заведений до
   появи філій, тож старі дані працюють без міграції.
   Повертає {start, end} або null (вихідний / графіка немає). */
function workWindow(masterId, date, branchId) {
  const b = parseInt(branchId, 10) || 0;
  const ovStmt = db.prepare(
    "SELECT is_off, work_start, work_end FROM master_day_overrides WHERE master_id=? AND date=? AND branch_id=?"
  );
  let ov = b ? ovStmt.get(masterId, date, b) : null;
  if (!ov) ov = ovStmt.get(masterId, date, 0);
  if (ov) {
    if (ov.is_off) return null;
    return { start: ov.work_start, end: ov.work_end };
  }
  const weekday = tz.weekdayOf(date);
  const schStmt = db.prepare(
    "SELECT work_start, work_end FROM master_schedule WHERE master_id=? AND weekday=? AND branch_id=?"
  );
  let sch = b ? schStmt.get(masterId, weekday, b) : null;
  if (!sch) sch = schStmt.get(masterId, weekday, 0);
  if (!sch) return null;
  return { start: sch.work_start, end: sch.work_end };
}

/* Запас часу майстра для філії: свій для цієї філії -> загальний майстра -> LEAD_MIN.
   Філія невідома — беремо найбільший із запасів, щоб не пообіцяти час, коли майстер ще в дорозі. */
function leadFor(masterId, branchId) {
  const mRow = db.prepare("SELECT lead_min FROM masters WHERE id=?").get(masterId);
  const base = (mRow && mRow.lead_min != null) ? mRow.lead_min : LEAD_MIN;
  const rows = db.prepare("SELECT branch_id, lead_min FROM master_branch_lead WHERE master_id=?").all(masterId);
  if (!rows.length) return base;
  const own = {};
  rows.forEach(function (r) { own[r.branch_id] = r.lead_min; });
  const pick = function (id) { return own[id] != null ? own[id] : base; };
  const b = parseInt(branchId, 10) || 0;
  if (b) return pick(b);
  const ids = masterBranchIds(masterId);
  return ids.length ? Math.max.apply(null, ids.map(pick)) : base;
}

/* Вільні старти для конкретного майстра. nowMs — для тестів. */
function freeSlots(masterId, date, durationMin, nowMs, branchId) {
  if (!tz.isDate(date) || !(durationMin > 0)) return [];
  const now = tz.nowKyiv(undefined, nowMs);
  if (date < now.date) return [];                 // минула дата

  const win = workWindow(masterId, date, branchId);
  if (!win) return [];                            // вихідний або графіка немає
  const workStart = win.start, workEnd = win.end;

  /* Запас часу від «зараз»: у майстра може бути свій (masters.lead_min), інакше
     загальний. Рахуємо в хвилинах від початку сьогодні, тож запас у кілька годин
     (чи більше доби) правильно переходить і на завтра. */
  const lead = leadFor(masterId, branchId);
  const dayOffset = Math.round((Date.parse(date + "T00:00:00Z") - Date.parse(now.date + "T00:00:00Z")) / 86400000);
  let earliest = workStart;
  if (dayOffset === 0 || lead > 0) earliest = Math.max(workStart, now.min + lead - dayOffset * 1440);

  const blocked = blockedIntervals(masterId, date, branchId);
  return computeSlots(workStart, workEnd, blocked, durationMin, earliest);
}

/* Майстри (активні), що надають послугу. show_on_site тут НЕ враховуємо —
   він ховає майстра лише з лендінгу (команда на головній), а онлайн-запис
   (у т.ч. "будь-який майстер") і далі має його пропонувати. */
function mastersForService(serviceId) {
  return db.prepare(
    `SELECT m.id FROM masters m
       JOIN master_services ms ON ms.master_id = m.id
      WHERE ms.service_id = ? AND m.active = 1
      ORDER BY m.sort_order, m.id`
  ).all(serviceId).map(function (r) { return r.id; });
}

/* Філії, де майстер реально працює: прив'язка (branch_masters) + графік
   у конкретній філії (тижневий або на дні з сьогодні). Якщо прив'язок
   немає зовсім, а графік заведено на «усі філії» (branch_id=0), — усі філії.
   Раніше бралась лише прив'язка: нову майстриню без неї (Соломія) онлайн-
   запис не пропонував ніде, хоча в CRM у неї були вільні віконця. */
function masterBranchIds(masterId) {
  const set = new Set();
  db.prepare("SELECT branch_id FROM branch_masters WHERE master_id=?").all(masterId)
    .forEach(function (r) { set.add(r.branch_id); });
  const today = tz.nowKyiv().date;
  let anyBranchSchedule = false;
  db.prepare("SELECT DISTINCT branch_id FROM master_schedule WHERE master_id=?").all(masterId)
    .forEach(function (r) { if (r.branch_id) set.add(r.branch_id); else anyBranchSchedule = true; });
  db.prepare("SELECT DISTINCT branch_id FROM master_day_overrides WHERE master_id=? AND is_off=0 AND date>=?").all(masterId, today)
    .forEach(function (r) { if (r.branch_id) set.add(r.branch_id); else anyBranchSchedule = true; });
  if (!set.size && anyBranchSchedule) {
    db.prepare("SELECT id FROM branches WHERE active=1").all().forEach(function (r) { set.add(r.id); });
  }
  return Array.from(set).sort(function (a, b) { return a - b; });
}

/* "Будь-який майстер": об'єднання стартів. Повертає
   [{ start_min, masterIds:[...] }] відсортовано за часом. */
function freeSlotsAny(serviceId, date, durationMin, nowMs, branchId) {
  /* branchId звужує і список майстрів (лише ті, хто працює у філії),
     і їхні робочі години — інакше «будь-який майстер» пропонував би час
     колеги з іншої адреси. */
  let ids = mastersForService(serviceId);
  const b = parseInt(branchId, 10) || 0;
  if (b) {
    const inBranch = ids.filter(function (id) { return masterBranchIds(id).indexOf(b) !== -1; });
    if (inBranch.length) ids = inBranch;
  }
  const map = new Map(); // start_min -> Set(masterId)
  for (const id of ids) {
    for (const s of freeSlots(id, date, durationMin, nowMs, branchId)) {
      if (!map.has(s)) map.set(s, []);
      map.get(s).push(id);
    }
  }
  return Array.from(map.keys()).sort(function (a, b) { return a - b; })
    .map(function (s) { return { start_min: s, masterIds: map.get(s) }; });
}

/* Чи вільний конкретний старт у майстра (для повторної перевірки при броні). */
function isSlotFree(masterId, date, startMin, durationMin, nowMs, branchId) {
  return freeSlots(masterId, date, durationMin, nowMs, branchId).indexOf(startMin) !== -1;
}

/* Максимальна тривалість (хв), яку можна вписати від startMin у майстра на дату:
   від startMin до найближчого заблокованого інтервалу або кінця зміни.
   Використовується, щоб дозволяти додаткові послуги лише якщо вони влазять. */
function maxDurationFrom(masterId, date, startMin, branchId) {
  if (!tz.isDate(date)) return 0;
  const win = workWindow(masterId, date, branchId);
  if (!win) return 0;
  const workStart = win.start, workEnd = win.end;
  if (startMin < workStart || startMin >= workEnd) return 0;
  let limit = workEnd;
  const blocked = blockedIntervals(masterId, date, branchId);
  for (const b of blocked) {
    const bs = b[0], be = b[1];
    if (bs <= startMin && be > startMin) return 0;   // старт усередині зайнятого інтервалу
    if (bs > startMin && bs < limit) limit = bs;     // найближчий блок після старту
  }
  return Math.max(0, limit - startMin);
}

module.exports = {
  STEP, LEAD_MIN, BUFFER_MIN,
  computeSlots, blockedIntervals,
  workWindow, freeSlots, freeSlotsAny, mastersForService, isSlotFree, maxDurationFrom, masterBranchIds,
};
