// Shared by scripts/patch-app.js and the /admin upload: wires an exported VirtualLooper page to this backend.
module.exports = function patchHtml(html) {
  const marker = '<script type="text/plain" id="app-src">';
  if (!html.includes(marker)) throw new Error('This does not look like the VirtualLooper app file.');
  if (!html.includes('/vl-sync.js')) html = html.replace(marker, '<script src="/vl-sync.js"></script>\n' + marker);
  html = html.replace(/const APP_URL = '[^']*';/, 'const APP_URL = window.location.origin;');
  return html;
};
