/* Sets light or dark before the page paints (no flash). Tiny, blocking, no tracking. */
(function () {
  try {
    var t = localStorage.getItem('dawatill-theme');
    if (t === 'light' || t === 'dark') document.documentElement.setAttribute('data-theme', t);
  } catch (e) {}
})();
