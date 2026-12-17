// Runs before the page is drawn (a plain script in <head>), so a chosen light or dark theme never flashes the other one.
// "system" (or nothing saved) follows the operating system; app.js changes it from the user menu.
try {
  const t = JSON.parse(localStorage.getItem("dogear.theme") || '"system"');
  if (t === "light" || t === "dark") document.documentElement.dataset.theme = t;
} catch { /* storage unavailable: follow the system */ }
