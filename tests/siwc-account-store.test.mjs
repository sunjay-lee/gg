import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSiwcAccountStore } from '../backend/siwc-account-store.mjs';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'siwc-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, store: createSiwcAccountStore({ pluginStateDir: dir }) };
}
const credentials = (suffix = '') => ({
  access_token: `access-secret${suffix}`, refresh_token: `refresh-secret${suffix}`,
  id_token: `id-secret${suffix}`, token_type: 'Bearer',
  scopes: ['chatgpt.tokens.use.direct'], expires_at: 9999999999,
});
function connect(store, clientId = 'issued-client') {
  const a = store.beginAuthorization();
  return store.commitAuthorization(a.ticket, {
    hostId: a.hostId, issuer: 'https://auth.openai.com', subject: 'verified-sub', clientId,
  }, credentials());
}

test('protected persistence, opaque stable host, UI DTO contains no credentials', t => {
  const { store, dir } = fixture(t);
  const host = store.beginAuthorization().hostId;
  const account = connect(store);
  assert.match(host, /^urn:uuid:/);
  const second = createSiwcAccountStore({ pluginStateDir: dir });
  assert.equal(second.beginAuthorization().hostId, host);
  assert.equal(second.readCredentials(account.id).refresh_token, 'refresh-secret');
  assert.equal(fs.statSync(path.join(dir, 'siwc-accounts.json')).mode & 0o777, 0o600);
  assert.doesNotMatch(JSON.stringify(store.snapshot()), /secret|verified-sub|issued-client/);
  assert.deepEqual(fs.readdirSync(dir), ['siwc-accounts.json']);
});

test('local disconnect deletes all tokens, retains registration and rejects old callbacks', t => {
  const { store, dir } = fixture(t);
  const r = connect(store);
  const pending = store.beginAuthorization(r.id);
  const other = createSiwcAccountStore({ pluginStateDir: dir });
  assert.equal(other.disconnect(r.id).upstreamRevocation, 'not_confirmed');
  assert.equal(store.readCredentials(r.id), null);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'siwc-accounts.json'), 'utf8'), /secret/);
  assert.equal(store.beginAuthorization(r.id).selected.clientId, 'issued-client');
  assert.throws(() => store.commitAuthorization(pending.ticket, {
    ...pending.selected, hostId: pending.hostId,
  }, credentials()));
});

test('disconnect invalidates initial registration callback', t => {
  const { store } = fixture(t);
  const a = store.beginAuthorization();
  store.disconnect();
  assert.throws(() => store.commitAuthorization(a.ticket, {
    hostId: a.hostId, issuer: 'https://auth.openai.com', subject: 'sub', clientId: 'issued',
  }, credentials()));
});

test('refresh serialized across instances and disconnect defeats in-flight result', async t => {
  const { store, dir } = fixture(t);
  const r = connect(store);
  let resolve;
  const pending = store.refresh(r.id, () => new Promise(r => { resolve = r; }));
  const second = createSiwcAccountStore({ pluginStateDir: dir });
  await assert.rejects(second.refresh(r.id, () => assert.fail('must not exchange')));
  second.disconnect(r.id);
  resolve(credentials('-rotated'));
  await assert.rejects(pending);
  assert.equal(store.readCredentials(r.id), null);
});

test('rotation replaces credentials together, registration identities stay separate', async t => {
  const { store } = fixture(t);
  const a = connect(store);
  const b = connect(store, 'second-client');
  await store.refresh(a.id, async input => {
    assert.equal(input.clientId, 'issued-client');
    return credentials('-rotated');
  });
  assert.equal(store.readCredentials(a.id).refresh_token, 'refresh-secret-rotated');
  assert.equal(store.readCredentials(b.id).refresh_token, 'refresh-secret');
  const pending = store.beginAuthorization(a.id);
  assert.throws(() => store.commitAuthorization(pending.ticket, {
    hostId: pending.hostId, issuer: 'https://auth.openai.com',
    subject: 'wrong-subject', clientId: 'issued-client',
  }, credentials()));
  assert.equal(store.readCredentials(a.id).refresh_token, 'refresh-secret-rotated');
});

test('reject external credential directories, symlinks and insecure files', t => {
  const { dir } = fixture(t);
  assert.throws(() => createSiwcAccountStore({ pluginStateDir: '/tmp/.codex/private' }));
  const alias = path.join(dir, 'alias');
  fs.symlinkSync(dir, alias);
  assert.throws(() => createSiwcAccountStore({ pluginStateDir: alias }));
  fs.chmodSync(path.join(dir, 'siwc-accounts.json'), 0o644);
  assert.throws(() => createSiwcAccountStore({ pluginStateDir: dir }));
});

test('disconnect CAS and default selected-only scope', t => {
  const { store, dir } = fixture(t);
  const first = connect(store);
  const old = store.readSession();
  const other = createSiwcAccountStore({ pluginStateDir: dir });
  const second = connect(other, 'second-client');
  assert.throws(() => store.disconnect(old.id, { expectedRevision: old.revision }));
  assert.ok(store.readCredentials(second.id));
  other.disconnect();
  assert.equal(store.readCredentials(second.id), null);
  assert.ok(store.readCredentials(first.id));
});

test('refresh CAS rejects result after other-process registration change', async t => {
  const { store, dir } = fixture(t);
  const first = connect(store);
  let finish;
  const pending = store.refresh(first.id, () => new Promise(resolve => { finish = resolve; }));
  connect(createSiwcAccountStore({ pluginStateDir: dir }), 'second-client');
  finish(credentials('-stale'));
  await assert.rejects(pending);
  assert.equal(store.readCredentials(first.id).access_token, 'access-secret');
});
