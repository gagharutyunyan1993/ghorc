'use strict';
// The `none` host: no terminal. Claude Code's own agents do the work, so every verb is unsupported (HOST_CAPS.none is empty).
// Detection may always land here, so verify answers yes.
const c = require('./contract.cjs');

const ID = 'none';
const no = (verb) => () => {
  throw c.hostError('unsupported', `the host none has no ${verb}`);
};

const adapter = {
  id: ID,
  mode: c.HOST_MODE[ID],
  sendSubmits: false,
  markers: () => null,
  verify: () => ({ ok: true, strength: 'proof', reason: 'no terminal host: the Agent tool is used' }),
  version: () => null,
  spawn: no('spawn'),
  sendText: no('sendText'),
  sendEnter: no('sendEnter'),
  read: no('read'),
  list: no('list'),
  close: no('close'),
};
module.exports = { adapters: { none: adapter } };
