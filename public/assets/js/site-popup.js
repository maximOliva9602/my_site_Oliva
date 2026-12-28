/* Спливаюче оголошення зі знижкою/новиною (налаштовує власник у CRM → Абонементи → «Спливаюче оголошення»).
   Показується при кожному відкритті чи оновленні головної (прохання власника), сам зникає
   через задану кількість секунд, є кнопка переходу та хрестик. */
(function () {
  var URLS = { certificate: "/certificate", abonement: "/abonement", booking: "/booking" };
  fetch("/api/public/popup").then(function (r) { return r.json(); }).then(function (p) {
    if (!p || !p.enabled) return;
    /* скрипт стартує ще до побудови сторінки: чекаємо лише на body */
    function go() {
      if (document.body) show(p);
      else document.addEventListener("DOMContentLoaded", function () { show(p); });
    }
    if (!p.image) return go();
    /* спершу довантажуємо картинку, щоб таймер не йшов на порожньому вікні */
    var im = new Image();
    im.onload = go;
    im.onerror = function () { p.image = ""; if (p.title || p.text) go(); };
    im.src = p.image;
  }).catch(function () {});

  function esc(s) { return String(s || "").replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); }

  function show(p) {
    function link(t) { return (URLS[t] || URLS.certificate) + (p.promo ? "?promo=" + encodeURIComponent(p.promo) : ""); }
    var href = link(p.target), btns = p.buttons || [];
    var st = document.createElement("style");
    st.textContent =
      ".opop{position:fixed;inset:0;z-index:2147483001;display:flex;align-items:center;justify-content:center;padding:18px;background:rgba(0,0,0,.55);opacity:0;transition:opacity .18s}" +
      ".opop.on{opacity:1}" +
      ".opop-card{position:relative;width:100%;max-width:380px;background:#171a14;color:#f3efe6;border:1px solid rgba(201,169,110,.45);border-radius:20px;padding:30px 24px 22px;text-align:center;box-shadow:0 18px 60px rgba(0,0,0,.55);transform:translateY(14px);transition:transform .18s;overflow:hidden}" +
      ".opop.on .opop-card{transform:none}" +
      ".opop-x{position:absolute;top:8px;right:10px;width:34px;height:34px;border:0;background:transparent;color:#cfc7b4;font-size:24px;line-height:1;cursor:pointer}" +
      ".opop-t{font-family:'Playfair Display',Georgia,serif;font-size:1.5rem;line-height:1.25;margin:0 0 10px;color:#e8d4a0}" +
      ".opop-p{font-size:.98rem;line-height:1.5;color:#d9d3c3;margin:0 0 6px;white-space:pre-line}" +
      ".opop-code{display:inline-block;margin:10px 0 2px;padding:6px 14px;border:1px dashed rgba(201,169,110,.7);border-radius:10px;font-family:monospace;letter-spacing:.08em;color:#e8d4a0}" +
      ".opop-b{display:block;margin-top:16px;padding:13px 18px;border-radius:14px;background:#7a9156;color:#fff;font-weight:600;text-decoration:none;font-size:1rem}" +
      ".opop-n{display:block;margin:10px auto 0;border:0;background:transparent;color:#a9a392;font-size:.88rem;cursor:pointer;text-decoration:underline}" +
      ".opop-card.img{width:auto;max-width:min(92vw,460px);padding:0;background:#141d1a;line-height:0}" +
      ".opop-card.img img{display:block;width:auto;height:auto;max-width:100%;max-height:82vh;max-height:82dvh}" +
      ".opop-card.img .opop-x{top:10px;right:10px;width:40px;height:40px;border-radius:50%;background:rgba(0,0,0,.6);color:#fff;z-index:2}" +
      ".opop-btns{position:absolute;left:4%;right:4%;bottom:3.5%;display:flex;gap:8px;z-index:1}" +
      ".opop-btns a{flex:1 1 0;min-width:0;display:flex;align-items:center;justify-content:center;min-height:48px;padding:6px 10px;box-sizing:border-box;border-radius:12px;background:#5f7345;border:1px solid rgba(232,212,160,.75);color:#fff;font:600 15px/1.2 Inter,system-ui,sans-serif;text-align:center;text-decoration:none;box-shadow:0 4px 14px rgba(0,0,0,.4)}" +
      "@media(max-width:600px){.opop-card.img{max-width:78vw}.opop-btns{gap:6px}.opop-btns a{font-size:13px;padding:5px 6px}}" +
      ".opop-bar{position:absolute;left:0;bottom:0;height:3px;background:#c9a96e;width:100%;transform-origin:left;transition:transform linear}";
    document.head.appendChild(st);
    var o = document.createElement("div");
    o.className = "opop"; o.setAttribute("role", "dialog"); o.setAttribute("aria-modal", "true");
    o.innerHTML = p.image ?
      '<div class="opop-card img">' +
        '<button type="button" class="opop-x" aria-label="Закрити">×</button>' +
        '<a href="' + esc(href) + '"><img src="' + esc(p.image) + '" alt="' + esc(p.title || p.btn) + '"></a>' +
        (btns.length ? '<div class="opop-btns">' + btns.map(function (b) { return '<a href="' + esc(link(b.target)) + '">' + esc(b.text) + '</a>'; }).join("") + '</div>' : '') +
        '<div class="opop-bar"></div>' +
      '</div>' :
      '<div class="opop-card">' +
        '<button type="button" class="opop-x" aria-label="Закрити">×</button>' +
        (p.title ? '<h2 class="opop-t">' + esc(p.title) + '</h2>' : '') +
        (p.text ? '<p class="opop-p">' + esc(p.text) + '</p>' : '') +
        (p.promo ? '<div class="opop-code">' + esc(p.promo) + '</div>' : '') +
        '<a class="opop-b" href="' + esc(href) + '">' + esc(p.btn) + '</a>' +
        '<button type="button" class="opop-n">Не зараз</button>' +
        '<div class="opop-bar"></div>' +
      '</div>';
    document.body.appendChild(o);
    var bar = o.querySelector(".opop-bar"), done = false, timer;
    function close() {
      if (done) return; done = true; clearTimeout(timer);
      o.classList.remove("on");
      setTimeout(function () { o.remove(); st.remove(); }, 400);
    }
    requestAnimationFrame(function () {
      o.classList.add("on");
      bar.style.transitionDuration = p.seconds + "s";
      requestAnimationFrame(function () { bar.style.transform = "scaleX(0)"; });
    });
    timer = setTimeout(close, p.seconds * 1000);
    o.querySelector(".opop-x").addEventListener("click", close);
    var no = o.querySelector(".opop-n"); if (no) no.addEventListener("click", close);
    o.addEventListener("click", function (e) { if (e.target === o) close(); });
    document.addEventListener("keydown", function (e) { if (e.key === "Escape") close(); });
  }
})();
