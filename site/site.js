// Theme switcher (system / light / dark with monitor, sun and moon icons; persisted; system is the default and follows the device) + copy buttons + docs hash routing.
(function () {
  var root = document.documentElement;
  var MODES = ["system", "light", "dark"];
  var ICONS = {
    system: '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>',
    dark: '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>',
    light: '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>',
  };
  var media = window.matchMedia ? window.matchMedia("(prefers-color-scheme: light)") : null;
  function pref() { try { var v = localStorage.getItem("cyc-theme"); return MODES.indexOf(v) >= 0 ? v : "system"; } catch (e) { return "system"; } }
  function apply() {
    var p = pref();
    root.dataset.theme = p === "system" ? (media && media.matches ? "light" : "dark") : p;
    if (toggle) {
      toggle.innerHTML = ICONS[p];
      toggle.title = "Theme: " + p;
      toggle.setAttribute("aria-label", "Theme: " + p);
    }
  }
  var toggle = document.querySelector(".theme-toggle");
  if (toggle) {
    toggle.addEventListener("click", function () {
      var next = MODES[(MODES.indexOf(pref()) + 1) % MODES.length];
      try { localStorage.setItem("cyc-theme", next); } catch (e) {}
      apply();
    });
  }
  if (media) {
    if (media.addEventListener) media.addEventListener("change", apply);
    else if (media.addListener) media.addListener(apply);
  }
  apply();

  var CMD = "curl -fsSL https://callyourcode.com/install.sh | sh";
  document.querySelectorAll("[data-copy]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      function fallback() {
        var ta = document.createElement("textarea");
        ta.value = CMD;
        ta.setAttribute("readonly", "");
        ta.style.position = "absolute";
        ta.style.left = "-9999px";
        document.body.appendChild(ta);
        ta.select();
        try { document.execCommand("copy"); } catch (e) {}
        document.body.removeChild(ta);
      }
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(CMD).catch(fallback);
        else fallback();
      } catch (e) { fallback(); }
      var copy = btn.querySelector(".ic-copy"), check = btn.querySelector(".ic-check");
      if (copy && check) {
        copy.setAttribute("hidden", "");
        check.removeAttribute("hidden");
        setTimeout(function () {
          copy.removeAttribute("hidden");
          check.setAttribute("hidden", "");
        }, 1500);
      }
    });
  });

  var ptabs = document.querySelectorAll(".ptab");
  if (ptabs.length) {
    ptabs.forEach(function (tab) {
      tab.addEventListener("click", function () {
        ptabs.forEach(function (t) { t.classList.toggle("active", t === tab); });
        document.querySelectorAll(".pt-panel").forEach(function (p) {
          p.hidden = p.dataset.panel !== tab.dataset.tab;
        });
      });
    });
  }

  var articles = document.querySelectorAll(".docs-article article[data-doc]");
  if (articles.length) {
    var links = document.querySelectorAll(".docs-nav a");
    function show() {
      var id = (location.hash || "#install").slice(1);
      var found = false;
      articles.forEach(function (a) {
        var on = a.dataset.doc === id;
        a.hidden = !on;
        if (on) found = true;
      });
      if (!found) { articles.forEach(function (a) { a.hidden = a.dataset.doc !== "install"; }); id = "install"; }
      links.forEach(function (l) { l.classList.toggle("active", l.getAttribute("href") === "#" + id); });
    }
    window.addEventListener("hashchange", function () { show(); window.scrollTo(0, 0); });
    show();
  }
})();
