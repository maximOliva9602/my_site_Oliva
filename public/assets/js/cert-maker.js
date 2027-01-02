/* ============================================================
   cert-maker.js — електронний сертифікат у CRM: заповнення фірмового
   шаблону на canvas, перегляд, правка, збереження PNG і надсилання.
   Без сторонніх сервісів. Координати — у пікселях шаблону 1024×1536.
   ============================================================ */
(function (root) {
  "use strict";

  /* ---------- чисті функції: дані замовлення → поля сертифіката ---------- */
  function plural(n, one, few, many) {
    var d = n % 10, h = n % 100;
    return n + " " + (d === 1 && h !== 11 ? one : d >= 2 && d <= 4 && (h < 12 || h > 14) ? few : many);
  }
  function durText(min) {
    var h = Math.floor(min / 60), m = min % 60;
    return [h ? plural(h, "година", "години", "годин") : "", m ? plural(m, "хвилина", "хвилини", "хвилин") : ""].filter(Boolean).join(" ");
  }
  var SERIES = { "майстер": "КМ", "топ майстер": "КТМ", "топмайстер": "КТМ", "експерт": "КЕ" };
  var DUR_RE = /(?:(\d+(?:[.,]\d+)?)\s*год(?:ин[аи]?)?\.?)?\s*(?:(\d+)\s*хв(?:илин[аи]?)?\.?)?\s*$/i;

  function parseOne(label) {
    var out = { service: "", minutes: 0, series: "", nominal: "" };
    var s = String(label || "").trim();
    var nom = s.match(/номінал\s+([\d\s\u00a0\u202f]+)\s*грн/i);
    if (nom) { out.nominal = nom[1].replace(/\D/g, "").replace(/\B(?=(\d{3})+$)/g, " ") + " грн"; return out; }
    s = s.replace(/(?:\(|·\s*)(топ\s?-?майстер|майстер|експерт)\s*\)?/i, function (_, lvl) {
      out.series = SERIES[lvl.toLowerCase().replace(/-/g, " ").replace(/\s+/g, " ")] || ""; return " ";
    });
    var m = s.match(DUR_RE);
    if (m && (m[1] || m[2])) {
      out.minutes = Math.round(parseFloat(String(m[1] || 0).replace(",", ".")) * 60) + parseInt(m[2] || 0, 10);
      s = s.slice(0, m.index);
    }
    out.service = s.replace(/[·,\s]+$/, "").replace(/\s*·\s*(?=·|$)/g, "").replace(/\s+/g, " ").trim();
    return out;
  }
  /* «Послуга · Експерт · 1 год» або дві послуги через « + » */
  function parseLabel(label, amount) {
    var parts = String(label || "").split(" + ").map(parseOne);
    var named = parts.filter(function (p) { return p.service; });
    var min = parts.reduce(function (a, p) { return a + p.minutes; }, 0);
    var series = (parts.filter(function (p) { return p.series; })[0] || {}).series || "";
    if (!named.length) {
      var nom = (parts[0] && parts[0].nominal) || (amount ? String(Math.round(amount / 100)).replace(/\B(?=(\d{3})+$)/g, " ") + " грн" : "");
      return { service: nom, duration: nom ? "послуга на ваш вибір" : "", series: "" };
    }
    return { service: named.map(function (p) { return p.service; }).join(" + "), duration: min ? durText(min) : "", series: series };
  }
  /* «Людмила» → «Для Людмили». Відмінюємо лише однослівні імена за надійними
     правилами; інакше «Для: …», щоб не надрукувати помилку. Поле редагується. */
  function forWhom(name) {
    var n = String(name || "").trim().replace(/\s+/g, " ");
    if (!n) return "";
    var g = "";
    if (/^[А-ЯІЇЄҐа-яіїєґ'’ʼ]{2,}$/.test(n)) {
      if (/[жчшщ]а$/i.test(n)) g = n.slice(0, -1) + "і";
      else if (/а$/i.test(n)) g = n.slice(0, -1) + "и";
      else if (/[аеєиіїоуюя'’ʼ]я$/i.test(n)) g = n.slice(0, -1) + "ї";
      else if (/я$/i.test(n)) g = n.slice(0, -1) + "і";
      else if (/й$/i.test(n)) g = n.slice(0, -1) + "я";
      else if (/^(ігор|лазар)$/i.test(n)) g = n + "я";
      else if (/(дмитр|павл|петр)о$/i.test(n)) g = n.slice(0, -1) + "а";
      else if (/^(олег|максим|роман|богдан|іван|степан|антон|артем|владислав|ярослав|станіслав|мирослав|вячеслав|святослав|ростислав|олександр|віктор|володимир|тарас|денис|борис|назар|едуард|леонід|давид|остап|марк|кирил|михайл|руслан|юрій)$/i.test(n)) g = n + "а";
    }
    return g ? "Для " + g : "Для: " + n;
  }
  function pad(n) { return String(n).padStart(2, "0"); }
  function today() { var d = new Date(); return pad(d.getDate()) + "." + pad(d.getMonth() + 1) + "." + d.getFullYear(); }

  function defaults(c) {
    var p = parseLabel(c.service_label, c.amount);
    /* у номері з бланка вже може бути своя серія — другої не додаємо */
    return { service: p.service, duration: p.duration, recipient: forWhom(c.recipient), greeting: c.greeting || "",
      date: today(), series: /^\d+$/.test(String(c.code)) ? p.series : "", number: String(c.code || "") };
  }
  function fullNumber(f) { return (f.series ? f.series + "-" : "") + f.number; }

  /* Куди надсилати: контакт із замовлення, інакше телефон покупця */
  function contactOf(c) {
    return (c.delivery === "Месенджер" || c.delivery === "E-mail") && c.address ? c.address : (c.buyer_phone || "");
  }
  function parseContact(v) {
    v = String(v || "").trim();
    var r = { phone: "", nick: "", email: "" };
    var em = v.match(/[^\s@,;]+@[^\s@,;]+\.[^\s@,;]{2,}/);
    if (em) { r.email = em[0]; return r; }
    var nk = v.match(/(?:@|t\.me\/)([A-Za-z][A-Za-z0-9_]{4,31})\b/);
    var d = (v.match(/\+?[\d][\d\s()\-]{8,}/) || [""])[0].replace(/\D/g, "");
    if (d.length === 10 && d.charAt(0) === "0") d = "38" + d;
    if (d.length >= 11) r.phone = d;
    else if (nk) r.nick = nk[1];
    return r;
  }

  root.OlivaCert = { parseLabel: parseLabel, forWhom: forWhom, parseContact: parseContact, contactOf: contactOf, defaults: defaults, durText: durText, fullNumber: fullNumber };
  if (typeof document === "undefined") return;

  /* ---------- малювання ---------- */
  var INK = "#344129";
  var F = {
    service: function (s) { return "700 " + s + "px 'Cormorant Garamond'"; },
    italic: function (s) { return "italic 400 " + s + "px 'Cormorant Garamond'"; },
    sans: function (s) { return "400 " + s + "px 'IBM Plex Sans'"; }
  };
  var assets = null;
  function loadAssets() {
    if (assets) return assets;
    assets = Promise.all([
      new Promise(function (ok, bad) {
        var i = new Image(); i.onload = function () { ok(i); }; i.onerror = function () { bad(new Error("шаблон не завантажився")); };
        i.src = "/assets/img/cert-template.png?v=1";
      }),
      new Promise(function (ok, bad) {
        var l = document.createElement("link"); l.rel = "stylesheet";
        l.href = "https://fonts.googleapis.com/css2?family=Cormorant+Garamond:ital,wght@0,700;1,400&family=IBM+Plex+Sans:wght@400&display=swap";
        l.onload = ok; l.onerror = function () { bad(new Error("шрифти не завантажились")); };
        document.head.appendChild(l);
      })
    ]).then(function (r) { return r[0]; });
    assets.catch(function () { assets = null; });
    return assets;
  }
  function loadFonts(f) {
    var base = "Аа Її Aa 0123456789.-";
    return Promise.all([
      document.fonts.load(F.service(40), base + f.service),
      document.fonts.load(F.italic(32), base + f.recipient + f.greeting),
      document.fonts.load(F.sans(30), base + f.duration + fullNumber(f))
    ]).then(function (r) {
      if (r.some(function (x) { return !x.length; })) throw new Error("шрифти не завантажились");
    });
  }
  function wrap(ctx, text, maxW) {
    var lines = [];
    String(text).split(/\n/).forEach(function (par) {
      var cur = "";
      par.trim().split(/\s+/).filter(Boolean).forEach(function (w) {
        var t = cur ? cur + " " + w : w;
        if (cur && ctx.measureText(t).width > maxW) { lines.push(cur); cur = w; } else cur = t;
      });
      if (cur) lines.push(cur);
    });
    return lines;
  }
  /* Найбільший кегль, за якого текст влазить у прямокутник; null — не влазить */
  function fit(ctx, text, font, max, min, maxW, maxH, lead) {
    for (var s = max; s >= min; s--) {
      ctx.font = font(s);
      var lines = wrap(ctx, text, maxW);
      if (lines.length * s * lead <= maxH && lines.every(function (l) { return ctx.measureText(l).width <= maxW; })) return { size: s, lines: lines };
    }
    return null;
  }
  function draw(canvas, img, f) {
    canvas.width = 1024; canvas.height = 1536;
    var ctx = canvas.getContext("2d"), bad = [];
    ctx.drawImage(img, 0, 0, 1024, 1536);
    ctx.fillStyle = INK; ctx.textAlign = "center"; ctx.textBaseline = "alphabetic";
    /* рядки блоку center-ом по висоті між top і bottom */
    function block(name, text, font, max, min, top, bottom, lead, x, w) {
      if (!String(text || "").trim()) return;
      var r = fit(ctx, text, font, max, min, w || 800, bottom - top, lead);
      if (!r) { bad.push(name); return; }
      var lh = r.size * lead, y = top + (bottom - top - lh * r.lines.length) / 2 + lh / 2 + r.size * 0.3;
      r.lines.forEach(function (l, i) { ctx.fillText(l, x || 512, y + i * lh); });
    }
    function line(name, text, font, max, min, baseline, x, w) {
      if (!String(text || "").trim()) return;
      var t = String(text).replace(/\s+/g, " ").trim();
      for (var s = max; s >= min; s--) { ctx.font = font(s); if (ctx.measureText(t).width <= w) { ctx.fillText(t, x, baseline); return; } }
      bad.push(name);
    }
    ctx.font = F.service(42);
    var one = String(f.service).trim();
    for (var s = 42; s > 30 && ctx.measureText(one).width > 800; s--) ctx.font = F.service(s);
    if (ctx.measureText(one).width <= 800) ctx.fillText(one, 512, 822);
    else block("послуга", one, F.service, 30, 19, 775, 834, 0.98);
    line("тривалість", f.duration, F.sans, 31, 20, 892, 512, 800);
    line("отримувач", f.recipient, F.italic, 34, 22, 1017, 512, 800);
    block("привітання", f.greeting, F.italic, 33, 19, f.recipient ? 1028 : 990, 1110, 1.08, 512, 720);
    line("дата", f.date, F.sans, 25, 16, 1481, 350, 215);
    line("номер", fullNumber(f), F.sans, 25, 13, 1481, 820, 230);
    return bad;
  }

  /* ---------- вікно в CRM ---------- */
  function esc(t) { return String(t == null ? "" : t).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;"); }
  function copyText(t) {
    function old() {
      var ta = document.createElement("textarea"); ta.value = t; ta.style.cssText = "position:fixed;left:-9999px;top:0;";
      document.body.appendChild(ta); ta.select(); var ok = false; try { ok = document.execCommand("copy"); } catch (e) {} ta.remove(); return ok;
    }
    return navigator.clipboard && navigator.clipboard.writeText ? navigator.clipboard.writeText(t).then(function () { return true; }, old) : Promise.resolve(old());
  }
  var CH = { whatsapp: "WhatsApp", telegram: "Telegram", viber: "Viber", email: "E-mail", share: "Поділитися" };

  root.OlivaCert.open = function (c, d) { // d: {api, openModal, closeModal, onDone}
    var saved = null; try { saved = c.card_json ? JSON.parse(c.card_json) : null; } catch (e) {}
    var f = saved || defaults(c), blob = null, drawSeq = 0, timer = null;
    d.openModal(
      '<h3>🎁 Електронний сертифікат № ' + esc(c.code) + '</h3>' +
      '<canvas id="cmCanvas" width="1024" height="1536" style="display:block;width:100%;max-width:340px;margin:0 auto 6px;border:1px solid var(--line);border-radius:10px;"></canvas>' +
      '<div class="err" id="cmErr" style="text-align:center;"></div>' +
      '<label>Послуга або номінал</label><textarea id="cm_service" rows="2" maxlength="200">' + esc(f.service) + '</textarea>' +
      '<label>Тривалість</label><input type="text" id="cm_duration" maxlength="80" value="' + esc(f.duration) + '">' +
      '<label>Для кого</label><input type="text" id="cm_recipient" maxlength="100" value="' + esc(f.recipient) + '">' +
      '<label>Персональне привітання</label><textarea id="cm_greeting" rows="3" maxlength="300">' + esc(f.greeting) + '</textarea>' +
      (c.wishes ? '<div class="sub" style="margin-top:6px;">💬 Коментар клієнта: ' + esc(c.wishes) + '</div>' +
        '<button type="button" class="btn btn-ghost btn-sm" id="cmUseWish" style="margin-top:6px;">Вставити в привітання</button>' : '') +
      '<div class="grid2"><div><label>Дата видачі</label><input type="text" id="cm_date" maxlength="10" value="' + esc(f.date) + '"></div>' +
      '<div><label>Серія</label><select id="cm_series">' + [["", "без серії"], ["КМ", "КМ · майстер"], ["КТМ", "КТМ · топмайстер"], ["КЕ", "КЕ · експерт"]].map(function (o) {
        return '<option value="' + o[0] + '"' + (o[0] === f.series ? " selected" : "") + ">" + o[1] + "</option>"; }).join("") + '</select></div></div>' +
      '<div class="modal-foot"><button class="btn btn-ghost" id="cmClose">Закрити</button><button class="btn btn-ghost" id="cmDown">⬇️ PNG</button><button class="btn btn-primary" id="cmSave"></button></div>' +
      '<div id="cmSend" style="display:none;margin-top:16px;padding:12px;border:1px solid var(--line);border-radius:12px;"></div>' +
      '<details style="margin-top:12px;"><summary class="sub" style="cursor:pointer;">🕓 Історія дій</summary><div id="cmHist" class="sub" style="margin-top:6px;"></div></details>', true);

    var $ = function (id) { return document.getElementById(id); };
    var canvas = $("cmCanvas"), err = $("cmErr"), saveBtn = $("cmSave"), downBtn = $("cmDown"), sendBox = $("cmSend");
    var isSaved = !!saved && !!c.card_img;
    function read() {
      ["service", "duration", "recipient", "greeting", "date", "series"].forEach(function (k) { f[k] = $("cm_" + k).value.trim(); });
      return f;
    }
    function sync() {
      saveBtn.textContent = isSaved ? "✓ Сформовано" : c.card_img ? "🔄 Сформувати заново" : "💾 Сформувати сертифікат";
      saveBtn.disabled = isSaved || !blob; downBtn.disabled = !blob;
      sendBox.style.display = isSaved && blob ? "block" : "none";
    }
    function render() {
      var my = ++drawSeq, snap = JSON.parse(JSON.stringify(read()));
      blob = null; sync();
      return Promise.all([loadAssets()]).then(function (r) {
        return loadFonts(snap).then(function () {
          if (my !== drawSeq || !canvas.isConnected) return;
          var bad = draw(canvas, r[0], snap);
          if (!snap.service) bad.unshift("послуга (порожня)");
          if (bad.length) { err.textContent = "Не влазить або не заповнено: " + bad.join(", ") + ". Змініть текст."; return; }
          err.textContent = "";
          return new Promise(function (ok) { canvas.toBlob(ok, "image/png"); }).then(function (b) { if (my === drawSeq) { blob = b; sync(); } });
        });
      }).catch(function (e) { if (my === drawSeq) err.textContent = "Не вдалося підготувати сертифікат: " + e.message + ". Перевірте інтернет і відкрийте вікно ще раз."; });
    }
    function changed() { isSaved = false; blob = null; sync(); clearTimeout(timer); timer = setTimeout(render, 250); }
    ["service", "duration", "recipient", "greeting", "date", "series"].forEach(function (k) { $("cm_" + k).addEventListener("input", changed); });
    if ($("cmUseWish")) $("cmUseWish").addEventListener("click", function () { $("cm_greeting").value = String(c.wishes).slice(0, 300); changed(); });
    $("cmClose").addEventListener("click", d.closeModal);

    function file() { return new File([blob], "Oliva_Sertyfikat_" + String(c.code).replace(/[^\wА-Яа-яІіЇїЄє-]+/g, "_") + ".png", { type: "image/png" }); }
    downBtn.addEventListener("click", function () {
      if (!blob) return;
      var a = document.createElement("a"), u = URL.createObjectURL(blob); a.href = u; a.download = file().name;
      document.body.appendChild(a); a.click(); a.remove(); setTimeout(function () { URL.revokeObjectURL(u); }, 5000);
    });
    saveBtn.addEventListener("click", function () {
      if (!blob) return;
      saveBtn.disabled = true; saveBtn.textContent = "Зберігаю…";
      var seq = drawSeq, fr = new FileReader(), fields = JSON.parse(JSON.stringify(f));
      fr.onload = function () {
        d.api("POST", "/api/crm/certificates/" + c.id + "/card", { dataUrl: fr.result, fields: fields }).then(function (r) {
          if (!(r.j && r.j.ok)) throw new Error((r.j && r.j.error) || r.code);
          c.card_img = r.j.card_img; c.card_json = JSON.stringify(fields); c.sent_at = null; c.sent_channel = null;
          if (seq === drawSeq) isSaved = true;
          sync(); sendUI(); hist(); d.onDone();
        }).catch(function (e) { err.textContent = "Не збережено: " + e.message; sync(); });
      };
      fr.readAsDataURL(blob);
    });

    function log(type, channel) { return d.api("POST", "/api/crm/certificates/" + c.id + "/action", { type: type, channel: channel || "" }).then(function (r) { hist(); return r; }); }
    function hist() {
      d.api("GET", "/api/crm/certificates/" + c.id + "/history").then(function (r) {
        var h = $("cmHist"); if (!h) return; h.innerHTML = "";
        var list = (r.j && r.j.events) || [];
        if (!list.length) h.textContent = "Поки порожньо";
        list.forEach(function (e) {
          var t = new Date(e.at), x = document.createElement("div");
          x.textContent = pad(t.getDate()) + "." + pad(t.getMonth() + 1) + " " + pad(t.getHours()) + ":" + pad(t.getMinutes()) + " · " + e.action + (e.who ? " · " + e.who : "");
          h.appendChild(x);
        });
      });
    }

    function sendUI() {
      var msg = "Вітаємо! Це студія масажу Oliva 🌿\nНадсилаємо ваш електронний подарунковий сертифікат № " + fullNumber(f) + " 🎁\n\n" +
        "Термін дії — 60 днів. Відвідування за попереднім записом: massage-oliva.com або +38 (097) 434 01 12\n\nЗ любов'ю, студія масажу Oliva 💚";
      sendBox.innerHTML =
        '<div style="font-weight:600;color:var(--cream);">📨 Надіслати клієнту</div>' +
        '<label>Контакт: телефон, @нік або e-mail</label><input type="text" id="cmContact" maxlength="200" value="' + esc(contactOf(c)) + '">' +
        (c.send_on ? '<div class="sub" style="margin-top:6px;">📅 Клієнт просить надіслати ' + esc(c.send_on.split("-").reverse().join(".")) + '</div>' : '') +
        '<label>Текст повідомлення</label><textarea id="cmMsg" rows="7">' + esc(msg) + '</textarea>' +
        '<div id="cmBtns" style="display:flex;gap:6px;flex-wrap:wrap;margin-top:10px;"></div>' +
        '<div class="sub" id="cmHint" style="margin-top:8px;line-height:1.5;"></div>' +
        '<div id="cmSent" style="margin-top:10px;"></div>';
      var btns = $("cmBtns"), hint = $("cmHint");
      function btn(label, fn, primary) {
        var b = document.createElement("button"); b.type = "button"; b.className = "btn btn-sm " + (primary ? "btn-primary" : "btn-ghost"); b.textContent = label;
        b.addEventListener("click", function () { fn(b); }); btns.appendChild(b);
      }
      function go(url) {
        if (url.indexOf("http") === 0) { var w = window.open(url, "_blank"); if (w) { try { w.opener = null; } catch (e) {} return; } }
        location.href = url;
      }
      /* Буфер тримає або картинку, або текст: із обома Telegram для Mac вставляє лише
         текст. Тому після картинки чекаємо повернення в CRM і тоді копіюємо текст —
         його вставляють у підпис, і все йде одним повідомленням. */
      function textOnReturn() {
        var left = false;
        function away() { left = true; }
        function back() {
          if (document.visibilityState !== "visible" || !left) return;
          stop();
          if (!btns.isConnected) return;
          /* iPhone не дає копіювати без натискання — тоді лишається підказка з кнопкою */
          hint.textContent = "2. Натисніть «📋 Скопіювати текст» і вставте його в підпис під картинкою.";
          copyText($("cmMsg").value).then(function (ok) {
            if (ok) hint.textContent = "✓ 2. Текст скопійовано: вставте його в підпис під картинкою і надішліть. Картинку ще не вставили? Натисніть кнопку месенджера ще раз.";
          });
        }
        function vis() { if (document.visibilityState === "hidden") away(); else back(); }
        function stop() { root.removeEventListener("blur", away); root.removeEventListener("focus", back); document.removeEventListener("visibilitychange", vis); cancelReturn = null; }
        if (cancelReturn) cancelReturn();
        cancelReturn = stop;
        root.addEventListener("blur", away); root.addEventListener("focus", back); document.addEventListener("visibilitychange", vis);
      }
      var warned = false, cancelReturn = null;
      /* Картинку кладемо в буфер, потім відкриваємо чат саме з цим клієнтом:
         прикріпити файл через посилання месенджери не дозволяють. */
      function chat(channel, url) {
        var copied = navigator.clipboard && navigator.clipboard.write && root.ClipboardItem
          ? navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]).then(function () { return true; }, function () { return false; })
          : Promise.resolve(false);
        copied.then(function (ok) {
          hint.textContent = ok
            ? "✓ 1. Картинку скопійовано: вставте її в чат, але ще не надсилайте. 2. Якщо під картинкою немає тексту, поверніться сюди, скопіюйте його, вставте в підпис і тоді надішліть."
            : "⚠️ Цей браузер не дав скопіювати картинку. Натисніть «⬇️ PNG» або «Поділитися». Щоб усе одно відкрити чат і прикріпити файл вручну, натисніть кнопку ще раз.";
          if (!ok && !warned) { warned = true; return; }
          if (ok) textOnReturn();
          log("open", channel); go(url);
        });
      }
      function buttons() {
        btns.innerHTML = "";
        var p = parseContact($("cmContact").value), t = function () { return encodeURIComponent($("cmMsg").value); };
        var canShare = false; try { canShare = !!(navigator.canShare && navigator.canShare({ files: [file()] })); } catch (e) {}
        if (canShare) btn("📤 Поділитися: картинка + текст", function () {
          navigator.share({ files: [file()], text: $("cmMsg").value }).then(function () { log("open", "share"); }, function (e) {
            if (e && e.name !== "AbortError") hint.textContent = "⚠️ Не вдалося поділитися. Скористайтесь кнопкою месенджера або «⬇️ PNG».";
          });
        }, true);
        if (p.phone) {
          btn("💬 WhatsApp", function () { chat("whatsapp", "https://wa.me/" + p.phone + "?text=" + t()); });
          btn("✈️ Telegram", function () { chat("telegram", "https://t.me/+" + p.phone + "?text=" + t()); });
          btn("💜 Viber", function () { chat("viber", "viber://chat?number=" + encodeURIComponent("+" + p.phone)); });
        }
        if (p.nick) btn("✈️ Telegram", function () { chat("telegram", "https://t.me/" + p.nick + "?text=" + t()); });
        if (p.email) btn("✉️ Gmail", function () {
          chat("email", "https://mail.google.com/mail/?view=cm&fs=1&to=" + encodeURIComponent(p.email) + "&su=" + encodeURIComponent("Ваш подарунковий сертифікат Oliva") + "&body=" + t());
        });
        btn("📋 Скопіювати текст", function (b) { copyText($("cmMsg").value).then(function (ok) { b.textContent = ok ? "✓ Скопійовано" : "✕ Не вдалося"; setTimeout(function () { b.textContent = "📋 Скопіювати текст"; }, 1800); }); });
        hint.textContent = (canShare ? "«Поділитися» передає картинку разом із текстом, клієнта обираєте в месенджері. " : "") +
          (p.phone || p.nick || p.email ? "Кнопка " + (p.email ? "Gmail" : "месенджера") + " відкриває " + (p.email ? "готовий лист" : "чат саме з цим клієнтом") + ". Картинку вставляєте в чат, текст у підпис під нею." : "Впишіть телефон, @нік або e-mail, щоб відкрити чат одразу з клієнтом.");
      }
      function sent() {
        var box = $("cmSent"); box.innerHTML = "";
        var b = document.createElement("button"); b.type = "button"; b.className = "btn btn-sm " + (c.sent_at ? "btn-ghost" : "btn-primary");
        b.textContent = c.sent_at ? "↩️ Скасувати позначку «Надіслано»" : "✓ Позначити надісланим";
        b.addEventListener("click", function () {
          b.disabled = true;
          log(c.sent_at ? "unsent" : "sent").then(function (r) {
            if (r.j && r.j.ok) { c.sent_at = r.j.sent_at; c.sent_channel = r.j.sent_channel; d.onDone(); }
            sent();
          });
        });
        if (c.sent_at) { var s = document.createElement("div"); s.className = "sub"; s.textContent = "✅ Надіслано" + (CH[c.sent_channel] ? " · " + CH[c.sent_channel] : ""); s.style.marginBottom = "6px"; box.appendChild(s); }
        box.appendChild(b);
      }
      $("cmContact").addEventListener("input", buttons);
      buttons(); sent();
    }
    /* file() у canShare потребує готової картинки, тож спершу малюємо */
    sync(); hist();
    render().then(function () { if (isSaved && blob) sendUI(); });
  };
})(typeof window !== "undefined" ? window : globalThis);
