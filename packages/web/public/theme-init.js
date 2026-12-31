(function () {
  try {
    var p = localStorage.getItem('rp-theme');
    var t =
      p === 'light' || p === 'dark'
        ? p
        : window.matchMedia('(prefers-color-scheme: light)').matches
          ? 'light'
          : 'dark';
    document.documentElement.setAttribute('data-theme', t);
  } catch (e) {
    document.documentElement.setAttribute('data-theme', 'dark');
  }
})();
