import {afterEach, beforeEach, expect, test, vi} from 'vitest';

const hostState = vi.hoisted(() => ({
  name: '',
  otherName: 'Distribution',
  key: 'engine-one',
  subscribers: new Set<() => void>()
}));
// Minimal engine seams needed to construct the settings pane in jsdom.
vi.mock('../engine/store', () => ({
  deploymentName: (key: string) => (key === 'engine-two' ? hostState.otherName : hostState.name),
  setDeploymentName: vi.fn(async (key: string, name: string) => {
    if (key === 'engine-two') hostState.otherName = name.trim();
    else hostState.name = name.trim();
    for (const fn of hostState.subscribers) fn();
    return true;
  }),
  overlayEnabled: () => false,
  setOverlayEnabled: vi.fn(async () => {}),
  globalSettings: () => ({sound: false, geom: false, speed: 1, keymap: {}}),
  setGlobalSettings: vi.fn(async () => true),
  onGlobalSettings: vi.fn(),
  engineReachable: () => true,
  syncStatus: () => 'live',
  subscribe: (fn: () => void) => {
    hostState.subscribers.add(fn);
    return () => hostState.subscribers.delete(fn);
  },
  toolbarPluginIds: () => new Set<string>(['files', 'git'])
}));
vi.mock('../engine/pushNotify', () => ({
  pushState: () => 'off',
  pushRealState: vi.fn(async () => 'off'),
  installedForPush: () => true,
  enablePush: vi.fn(async () => 'on'),
  disablePush: vi.fn(async () => 'off')
}));
vi.mock('../engine/contract', () => ({
  enginePin: (): string | null => null,
  clearEnginePinAndReload: vi.fn(),
  engineUrls: (): string[] => []
}));
vi.mock('../features/pairing/enginesSettings', () => ({
  createEnginesSection: () => document.createElement('div')
}));
vi.mock('../features/diagnostics/reporting', () => ({
  fileReport: vi.fn(async () => ({state: 'sent', id: 'x'})),
  waitingReports: () => 0,
  startReportOutbox: vi.fn()
}));
vi.mock('../sessionSelectors', () => ({
  active: (): null => null,
  activeEngineKey: (): string | null => hostState.key,
  visibleTabs: (): unknown[] => [
    {engineKey: 'engine-one', label: hostState.name || 'homebox'},
    {engineKey: 'engine-two', label: 'Other'}
  ]
}));

import {createSettingsPane} from '../features/settings/pane';
import {applyDeploymentTitle} from '../features/settings/deploymentTitle';
import * as engine from '../engine/store';

const stubDeps = () => ({
  onTeardown: () => {},
  setSettingsOpen: () => {},
  archivedCount: () => 0,
  paintPluginCards: () => {},
  render: () => {},
  refreshToolbarActions: vi.fn()
});

beforeEach(() => {
  hostState.name = '';
  hostState.otherName = 'Distribution';
  hostState.key = 'engine-one';
  vi.mocked(engine.setDeploymentName).mockClear();
  hostState.subscribers.clear();
  document.body.innerHTML = '<meta name="apple-mobile-web-app-title" content="CallYourCode">';
});
afterEach(() => {
  document.body.innerHTML = '';
});

test('Settings Name round-trips through the connected engine and receives live changes', async () => {
  const pane = createSettingsPane(stubDeps());
  document.body.append(pane.el);
  const input = pane.el.querySelector<HTMLInputElement>('input[aria-label="Name"]')!;
  expect(input).not.toBeNull();
  expect(input.value).toBe('');
  input.value = '  My studio  ';
  [...pane.el.querySelectorAll('button')].find((b) => b.textContent === 'Save name')!.click();
  await vi.waitFor(() => expect(input.value).toBe('My studio'));
  expect(engine.setDeploymentName).toHaveBeenCalledWith('engine-one', '  My studio  ');
  applyDeploymentTitle(hostState.name);
  expect(document.title).toBe('My studio');
  hostState.name = 'Second device';
  hostState.subscribers.forEach((fn) => fn());
  expect(input.value).toBe('Second device');
  await vi.waitFor(() =>
    expect(
      [...pane.el.querySelectorAll('button')].find((b) => b.textContent === 'Save name')!.disabled
    ).toBe(false)
  );
  input.value = '';
  [...pane.el.querySelectorAll('button')].find((b) => b.textContent === 'Save name')!.click();
  await vi.waitFor(() => expect(hostState.name).toBe(''));
  applyDeploymentTitle(hostState.name);
  expect(document.title).toBe('CallYourCode');
});

test('title and PWA metadata use plain text and follow the active deployment', () => {
  applyDeploymentTitle('<b>Work</b>');
  expect(document.title).toBe('<b>Work</b>');
  expect(document.querySelector('meta')!.getAttribute('content')).toBe('<b>Work</b>');
  expect(document.querySelector('b')).toBeNull();
  applyDeploymentTitle('Other system');
  expect(document.title).toBe('Other system');
  applyDeploymentTitle('');
  expect(document.title).toBe('CallYourCode');
});

test('Settings host headings reuse the live display name as plain text', () => {
  const pane = createSettingsPane(stubDeps());
  document.body.append(pane.el);
  hostState.name = '<b>Studio</b>';
  hostState.subscribers.forEach((fn) => fn());
  const headings = [...pane.el.querySelectorAll('.cyc-toolbar-scope-heading')];
  expect(headings.map((h) => h.textContent)).toEqual(['<b>Studio</b>', 'Other']);
  expect(pane.el.querySelector('b')).toBeNull();
});

test('opening Settings after an engine switch refreshes Name and saves only that deployment', async () => {
  hostState.name = 'Studio';
  const pane = createSettingsPane(stubDeps());
  const input = pane.el.querySelector<HTMLInputElement>('input[aria-label="Name"]')!;
  const save = [...pane.el.querySelectorAll('button')].find((b) => b.textContent === 'Save name')!;
  expect(input.value).toBe('Studio');

  // A local tab switch does not emit an engine-store notification.
  hostState.key = 'engine-two';
  pane.refreshName();
  expect(input.value).toBe('Distribution');
  input.value = 'Renamed distribution';
  save.click();
  await vi.waitFor(() => expect(save.disabled).toBe(false));
  expect(engine.setDeploymentName).toHaveBeenCalledExactlyOnceWith(
    'engine-two',
    'Renamed distribution'
  );
  expect(hostState.name).toBe('Studio');
  expect(hostState.otherName).toBe('Renamed distribution');
  expect(input.value).toBe('Renamed distribution');

  hostState.key = 'engine-one';
  pane.refreshName();
  expect(input.value).toBe('Studio');
});

test('a stale Name draft cannot rename a deployment after the active engine changes', () => {
  hostState.name = 'Studio';
  const pane = createSettingsPane(stubDeps());
  const input = pane.el.querySelector<HTMLInputElement>('input[aria-label="Name"]')!;
  input.value = 'Draft for studio';
  hostState.key = 'engine-two';
  [...pane.el.querySelectorAll('button')].find((b) => b.textContent === 'Save name')!.click();
  expect(engine.setDeploymentName).not.toHaveBeenCalled();
  expect(input.value).toBe('Distribution');
  expect(hostState.name).toBe('Studio');
  expect(hostState.otherName).toBe('Distribution');
});
