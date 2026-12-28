/* Спливаюче оголошення на головній сторінці (налаштовує власник у CRM).
   Зберігається одним JSON у app_settings.site_popup. */
const KEY = "site_popup";
const DEFAULTS = { enabled: false, title: "", text: "", btn: "Перейти", target: "certificate", promo: "", seconds: 10, image: "", buttons: [] };

function clip(v, n) { return String(v == null ? "" : v).replace(/[\u0000-\u001f]/g, " ").trim().slice(0, n); }

function normalize(d) {
  d = d || {};
  const page = function (t) { return ["certificate", "abonement", "booking"].indexOf(t) !== -1 ? t : "certificate"; };
  const target = page(d.target);
  let sec = parseInt(d.seconds, 10);
  if (!(sec >= 3)) sec = 10;
  if (sec > 60) sec = 60;
  return {
    enabled: !!d.enabled,
    title: clip(d.title, 80),
    text: clip(d.text, 400),
    btn: clip(d.btn, 40) || "Перейти",
    target: target,
    promo: clip(d.promo, 30).toUpperCase().replace(/[^A-Z0-9А-ЯІЇЄҐ_-]/g, ""),
    seconds: sec,
    /* до двох кнопок поверх зображення, кожна зі своєю сторінкою */
    buttons: (Array.isArray(d.buttons) ? d.buttons : []).slice(0, 2)
      .map(function (b) { return { text: clip(b && b.text, 40), target: page(b && b.target) }; })
      .filter(function (b) { return b.text; }),
    /* готовий банер-картинка: лише файли, завантажені через CRM */
    image: /^\/api\/blog-img\/[a-z0-9]+\.[a-z0-9]+$/i.test(String(d.image || "")) ? String(d.image) : "",
  };
}

function load(db) {
  const row = db.prepare("SELECT value FROM app_settings WHERE key=?").get(KEY);
  if (!row) return Object.assign({}, DEFAULTS, { updated: 0 });
  try {
    const o = JSON.parse(row.value);
    return Object.assign(normalize(o), { updated: parseInt(o.updated, 10) || 0 });
  } catch (e) { return Object.assign({}, DEFAULTS, { updated: 0 }); }
}

function save(db, d) {
  const n = normalize(d);
  n.updated = Date.now();
  db.prepare("INSERT INTO app_settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .run(KEY, JSON.stringify(n));
  return n;
}

module.exports = { load, save, normalize };
