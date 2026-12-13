// The limits of the service on the settings screen: what a field shows, what is sent, what an answer
// says. No DOM. The memory threshold travels in MiB and is shown in GB of 1024 MiB, as the rest of
// the window counts memory.

export const FIELDS = ['slots', 'heavy_slots', 'project_limit', 'min_free_memory_mib', 'max_processes', 'max_spawn_ms'];

const unit = (name) => (name === 'min_free_memory_mib' ? 1024 : 1);
// Rounded down: the largest value shown must still be accepted.
const shown = (name, value) => String(Math.floor((value / unit(name)) * 100) / 100);
const fill = (text, values) => text.replace(/\{(\w+)\}/g, (_, key) => values[key]);

/** The fields of an answer of `limits`; without one they are empty and read only. */
export function fields(result, strings) {
  const total = result?.memory_total_mib;
  return FIELDS.map((name) => {
    const limit = result?.limits[name];
    return {
      name,
      label: strings[`settings.${name}.label`],
      hint: fill(strings[`settings.${name}.hint`], {
        total: total === undefined ? '?' : shown('min_free_memory_mib', total),
      }),
      value: limit ? shown(name, limit.value) : '',
      // The service warns about the memory threshold only.
      note: limit
        ? [strings[`settings.source.${limit.source}`], unit(name) > 1 && result.warning ? strings['settings.overHalf'] : '']
          .filter(Boolean).join(' ')
        : '',
      locked: !limit || limit.source === 'flag',
    };
  });
}

/** `{args}` of `set_limits` with the changed fields only, or `{problem}` in words. */
export function request(result, typed, strings) {
  const args = {};
  for (const { name, label, value, locked } of fields(result, strings)) {
    const text = String(typed[name] ?? '').trim().replace(',', '.');
    if (locked || text === value) continue;
    const number = Number(text) * unit(name);
    const whole = unit(name) > 1 ? Math.round(number) : number;
    if (text === '' || !Number.isInteger(whole) || whole < 0) {
      return { problem: fill(strings['settings.notNumber'], { field: label }) };
    }
    args[name] = whole;
  }
  return Object.keys(args).length ? { args } : { problem: strings['settings.unchanged'] };
}

/** No answer of the service: the fields become read only. */
export const unreachable = (error) => ['no_daemon', 'busy', 'lost'].includes(error?.code);

/** What went wrong, in words. */
export function failure(error, strings) {
  if (unreachable(error)) return strings['settings.unavailable'];
  const { field, min, max } = error?.details ?? {};
  if (FIELDS.includes(field) && max !== undefined) {
    return fill(strings['settings.range'], {
      field: strings[`settings.${field}.label`],
      min: shown(field, min),
      max: shown(field, max),
    });
  }
  return fill(strings['settings.refused'], { message: error?.message ?? error?.code ?? '?' });
}
