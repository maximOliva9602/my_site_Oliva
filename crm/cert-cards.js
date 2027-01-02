/* ============================================================
   crm/cert-cards.js — готові електронні сертифікати: збереження PNG,
   позначка «надіслано», історія дій. Картинку малює CRM у браузері
   (public/assets/js/cert-maker.js). Файли лежать поруч із базою на
   volume і віддаються лише власнику: там імена й привітання клієнтів.
   ============================================================ */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const db = require("./db");

const DIR = path.join(path.dirname(db.DB_FILE), "img", "certs");
const DAY = 24 * 3600 * 1000;
const CHANNELS = { whatsapp: "WhatsApp", telegram: "Telegram", viber: "Viber", email: "Gmail", share: "«Поділитися»" };
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function logEvent(certId, action, who) {
  db.prepare("INSERT INTO certificate_events (cert_id, at, action, who) VALUES (?,?,?,?)").run(certId, Date.now(), action, who || null);
}
function removeFile(name) {
  if (name && /^[a-f0-9]+\.png$/.test(name)) fs.rm(path.join(DIR, name), { force: true }, function () {});
}
function issueMs(ddmmyyyy) {
  const m = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(String(ddmmyyyy || ""));
  return m ? Date.UTC(+m[3], +m[2] - 1, +m[1], 12) : 0;
}

function mount(router, owner, sessionWho) {
  function cert(req, res) {
    const c = db.prepare("SELECT * FROM certificates WHERE id=?").get(parseInt(req.params.id, 10));
    if (!c) res.status(404).json({ ok: false, error: "not found" });
    return c;
  }

  router.post("/certificates/:id(\\d+)/card", owner, function (req, res) {
    const c = cert(req, res); if (!c) return;
    const b = req.body || {}, src = b.fields || {};
    const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(String(b.dataUrl || ""));
    const buf = m ? Buffer.from(m[1], "base64") : null;
    if (!buf || !buf.subarray(0, 8).equals(PNG)) return res.status(400).json({ ok: false, error: "очікується PNG" });
    if (buf.length > 8 * 1024 * 1024) return res.status(413).json({ ok: false, error: "завеликий файл" });
    const fields = {};
    ["service", "duration", "recipient", "greeting", "date", "series", "number"].forEach(function (k) { fields[k] = String(src[k] || "").slice(0, 300); });
    const name = crypto.randomBytes(16).toString("hex") + ".png";
    try {
      fs.mkdirSync(DIR, { recursive: true });
      fs.writeFileSync(path.join(DIR, name), buf);
      /* на бланку «Термін дії — 60 днів» від дати видачі: строк у CRM не має бути коротшим */
      const exp = Math.max(c.expires_at || 0, issueMs(fields.date) ? issueMs(fields.date) + 61 * DAY : 0);
      db.transaction(function () {
        db.prepare("UPDATE certificates SET card_img=?, card_json=?, card_at=?, sent_at=NULL, sent_channel=NULL, expires_at=? WHERE id=?")
          .run(name, JSON.stringify(fields), Date.now(), exp, c.id);
        logEvent(c.id, c.card_img ? "Сформовано заново" : "Сертифікат сформовано", sessionWho(req.session));
      })();
    } catch (e) {
      removeFile(name);
      console.error("[cert-card]", e.message);
      return res.status(500).json({ ok: false, error: "помилка збереження" });
    }
    removeFile(c.card_img); // одна актуальна картинка на сертифікат
    res.json({ ok: true, card_img: name });
  });

  router.get("/certificates/:id(\\d+)/card.png", owner, function (req, res) {
    const c = cert(req, res); if (!c) return;
    if (!c.card_img) return res.status(404).end();
    res.set("Cache-Control", "private, no-store");
    res.sendFile(path.join(DIR, c.card_img), function (e) { if (e && !res.headersSent) res.status(404).end(); });
  });

  router.post("/certificates/:id(\\d+)/action", owner, function (req, res) {
    const c = cert(req, res); if (!c) return;
    const b = req.body || {}, who = sessionWho(req.session);
    const ch = Object.prototype.hasOwnProperty.call(CHANNELS, b.channel) ? b.channel : null;
    if (b.type === "open" && ch) {
      db.prepare("UPDATE certificates SET sent_channel=? WHERE id=?").run(ch, c.id);
      logEvent(c.id, "Відкрито " + CHANNELS[ch] + " для надсилання", who);
      return res.json({ ok: true });
    }
    if (b.type === "sent") {
      if (!c.card_img) return res.status(400).json({ ok: false, error: "сертифікат не сформовано" });
      const at = Date.now();
      db.prepare("UPDATE certificates SET sent_at=? WHERE id=?").run(at, c.id);
      logEvent(c.id, "Позначено надісланим" + (CHANNELS[c.sent_channel] ? " (" + CHANNELS[c.sent_channel] + ")" : ""), who);
      return res.json({ ok: true, sent_at: at, sent_channel: c.sent_channel });
    }
    if (b.type === "unsent") {
      db.prepare("UPDATE certificates SET sent_at=NULL WHERE id=?").run(c.id);
      logEvent(c.id, "Позначку «Надіслано» знято", who);
      return res.json({ ok: true, sent_at: null, sent_channel: c.sent_channel });
    }
    res.status(400).json({ ok: false, error: "bad action" });
  });

  router.get("/certificates/:id(\\d+)/history", owner, function (req, res) {
    res.json({ ok: true, events: db.prepare("SELECT at, action, who FROM certificate_events WHERE cert_id=? ORDER BY id DESC LIMIT 50").all(parseInt(req.params.id, 10)) });
  });
}

module.exports = { mount, logEvent, removeFile };
