import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { FIELDS, failure, fields, request, unreachable } from './settings.js';

const strings = JSON.parse(readFileSync(new URL('../strings.en.json', import.meta.url), 'utf8'));
const answer = {
  limits: {
    slots: { value: 16, source: 'flag' },
    heavy_slots: { value: 1, source: 'default' },
    project_limit: { value: 3, source: 'saved' },
    min_free_memory_mib: { value: 24576, source: 'default' },
    max_processes: { value: 1400, source: 'default' },
    max_spawn_ms: { value: 1000, source: 'default' },
  },
  memory_total_mib: 65277,
};
const typed = () => Object.fromEntries(fields(answer, strings).map((f) => [f.name, f.value]));

test('the fields: GB for memory, the source in words, a start flag is read only', () => {
  const shown = fields(answer, strings);
  assert.deepEqual(shown.map((f) => f.name), FIELDS);
  assert.deepEqual(shown.map((f) => f.value), ['16', '1', '3', '24', '1400', '1000']);
  assert.deepEqual(shown.map((f) => f.locked), [true, false, false, false, false, false]);
  assert.equal(shown[0].note, strings['settings.source.flag']);
  assert.equal(shown[2].note, strings['settings.source.saved']);
  assert.ok(shown[3].hint.includes('63.74'), shown[3].hint);
});

test('without an answer of the service every field is empty and read only', () => {
  for (const field of fields(null, strings)) {
    assert.deepEqual([field.value, field.note, field.locked], ['', '', true]);
  }
});

test('a threshold the service warns about says so under the memory field only', () => {
  const warned = fields({ ...answer, warning: 'x' }, strings).filter((field) => field.note.includes(strings['settings.overHalf']));
  assert.deepEqual(warned.map((field) => field.name), ['min_free_memory_mib']);
  assert.ok(fields(answer, strings).every((field) => !field.note.includes(strings['settings.overHalf'])));
});

test('only the changed fields are sent, memory in MiB', () => {
  assert.deepEqual(request(answer, typed(), strings), { problem: strings['settings.unchanged'] });
  const changed = { ...typed(), slots: '99', project_limit: ' 5 ', min_free_memory_mib: '1,5' };
  assert.deepEqual(request(answer, changed, strings), { args: { project_limit: 5, min_free_memory_mib: 1536 } });
  for (const bad of ['', '1.5', '-1', 'x']) {
    const out = request(answer, { ...typed(), heavy_slots: bad }, strings);
    assert.ok(out.problem.includes(strings['settings.heavy_slots.label']), `${bad}: ${out.problem}`);
  }
});

test('a refusal is told in words, with the range in the unit of the field', () => {
  const range = { code: 'invalid_request', message: 'x', details: { field: 'min_free_memory_mib', min: 0, max: 65277 } };
  const text = failure(range, strings);
  assert.ok(text.includes(strings['settings.min_free_memory_mib.label']) && text.includes('63.74'), text);
  assert.ok(failure({ code: 'invalid_request', message: 'unknown cmd' }, strings).includes('unknown cmd'));
  assert.equal(failure({ code: 'no_daemon' }, strings), strings['settings.unavailable']);
  assert.deepEqual(['no_daemon', 'busy', 'lost', 'invalid_request'].map((code) => unreachable({ code })), [true, true, true, false]);
});
