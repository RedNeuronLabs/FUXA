const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const clientRoot = path.resolve(__dirname, '..');

test('app.routing.ts exposes only Designer and View routes without native FUXA admin menus', () => {
  const routing = fs.readFileSync(path.join(clientRoot, 'src/app/app.routing.ts'), 'utf8');
  for (const forbidden of [
    "path: 'device'",
    "path: 'users'",
    "path: 'userRoles'",
    "path: 'scripts'",
    "path: 'reports'",
    "path: 'messages'",
    "path: 'logs'",
    "path: 'apikeys'",
    "path: 'plugins'",
    "path: 'flows'",
    "path: 'recipes'",
  ]) {
    assert.equal(routing.includes(forbidden), false, `Expected ${forbidden} to be stripped`);
  }
  assert.equal(routing.includes("path: 'editor'"), true);
});

test('header.component.html hides SetupComponent gear menu while keeping Save and Theme', () => {
  const headerHtml = fs.readFileSync(
    path.join(clientRoot, 'src/app/header/header.component.html'),
    'utf8'
  );
  assert.equal(headerHtml.includes('onSetup()'), false);
  assert.equal(headerHtml.includes('onSaveProject()'), true);
});

test('BackendAdapterService targets /api/device/{id}/hmi and implements postMessage bridge', () => {
  const adapterSrc = fs.readFileSync(
    path.join(clientRoot, 'src/app/_services/backend-adapter.service.ts'),
    'utf8'
  );
  assert.equal(adapterSrc.includes('/api/device/${encodeURIComponent(id)}/hmi'), true);
  assert.equal(adapterSrc.includes('DESIGNER_READY'), true);
  assert.equal(adapterSrc.includes('INIT_AUTH'), true);
  assert.equal(adapterSrc.includes('THEME_CHANGE'), true);
  assert.equal(adapterSrc.includes('PROJECT_SAVED'), true);
  assert.equal(adapterSrc.includes('DIRTY_STATE_CHANGED'), true);
  assert.equal(adapterSrc.includes('AUTH_EXPIRED'), true);
});

test('HmiService bypasses Socket.IO and bridges directly to BackendAdapterService', () => {
  const hmiSrc = fs.readFileSync(
    path.join(clientRoot, 'src/app/_services/hmi.service.ts'),
    'utf8'
  );
  assert.equal(hmiSrc.includes('this.initClient(this.backendAdapterService)'), true);
});
