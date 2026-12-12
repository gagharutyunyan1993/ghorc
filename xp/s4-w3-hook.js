(() => {
  // Records what the page sends to the tray: time, tooltip, and one pixel of the icon.
  window.__log = [];
  const { TrayIcon } = window.__TAURI__.tray;
  const { Image } = window.__TAURI__.image;
  const colors = new WeakMap();
  const make = Image.new.bind(Image);
  Image.new = async (rgba, w, h) => {
    const image = await make(rgba, w, h);
    const at = (Math.floor(h * 0.62) * w + Math.floor(w * 0.3)) * 4;
    colors.set(image, Array.from(rgba.slice(at, at + 3)).join(','));
    return image;
  };
  for (const name of ['setTooltip', 'setIcon']) {
    const original = TrayIcon.prototype[name];
    TrayIcon.prototype[name] = function (value) {
      const what = name === 'setTooltip' ? value : colors.get(value);
      window.__log.push([new Date().toISOString().slice(11, 23), name, what]);
      return original.call(this, value);
    };
  }
  return 'hooked';
})()
