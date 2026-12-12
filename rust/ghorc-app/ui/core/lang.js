// The language of the window: the saved choice, else the display language of Windows. No DOM.

/** `system` is a locale name (`ru-RU`); only Russian gets the Russian table, the rest get English. */
export const pick = (saved, system) =>
  saved === 'ru' || saved === 'en' ? saved : /^ru(-|_|$)/i.test(system ?? '') ? 'ru' : 'en';

export const LANG_KEY = 'lang';
/** Set on a change of the language, so that the reloaded page shows the settings again. */
export const REOPEN_KEY = 'lang.reopen';
