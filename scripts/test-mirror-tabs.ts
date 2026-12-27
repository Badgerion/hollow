import assert from 'node:assert/strict';
import {
  makeTab, tabLabel, upsertTab, updateTab, closeTab, storeTabs, parseStoredTabs,
} from '../app/mirror/tabs';
import { pushHistory, emptyHistory } from '../app/mirror/nav';

let passed = 0;
function check(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`ok ${passed} - ${name}`);
}

const a = { ...makeTab('a', 'sess:a', 'https://a.example/'), history: pushHistory(emptyHistory, 'https://a.example/') };
const b = { ...makeTab('b', 'sess:b', 'https://b.example/'), history: pushHistory(emptyHistory, 'https://b.example/') };
const c = makeTab('c', 'sess:c', 'https://c.example/');

check('labels strip scheme and www', () => {
  assert.equal(tabLabel('https://www.example.com/path'), 'example.com/path');
  assert.equal(tabLabel(''), 'New tab');
  assert.equal(tabLabel('—'), 'New tab');
});

check('upsert adds new session, replaces same session in place', () => {
  let tabs = upsertTab([], a);
  tabs = upsertTab(tabs, b);
  assert.equal(tabs.length, 2);
  tabs = upsertTab(tabs, { ...makeTab('zzz', 'sess:a', 'https://a.example/2') });
  assert.equal(tabs.length, 2);
  assert.equal(tabs[0].id, 'a'); // id stable, no duplicate tab
  assert.equal(tabs[0].url, 'https://a.example/2');
});

check('snapshot update touches only its own tab', () => {
  const tabs = [a, b];
  const next = updateTab(tabs, 'a', { url: 'https://a.example/next', domHtml: '<p>x</p>' });
  assert.equal(next[0].url, 'https://a.example/next');
  assert.equal(next[1], b); // other tab identity untouched
  assert.equal(next[1].url, 'https://b.example/');
  // no-op patch returns same array
  assert.equal(updateTab(tabs, 'a', { url: a.url }), tabs);
});

check('per-tab history isolation', () => {
  let tabs = [a, b];
  tabs = updateTab(tabs, 'a', { history: pushHistory(a.history, 'https://a.example/2') });
  assert.deepEqual(tabs[0].history.entries, ['https://a.example/', 'https://a.example/2']);
  assert.deepEqual(tabs[1].history.entries, ['https://b.example/']);
});

check('closing active tab activates right neighbour', () => {
  const r = closeTab([a, b, c], 'b', 'b');
  assert.deepEqual(r.tabs.map(t => t.id), ['a', 'c']);
  assert.equal(r.activeId, 'c');
});

check('closing last-position active tab activates left neighbour', () => {
  const r = closeTab([a, b, c], 'c', 'c');
  assert.equal(r.activeId, 'b');
});

check('closing inactive tab keeps active', () => {
  const r = closeTab([a, b, c], 'a', 'c');
  assert.deepEqual(r.tabs.map(t => t.id), ['a', 'b']);
  assert.equal(r.activeId, 'a');
});

check('closing the only tab leaves none active', () => {
  const r = closeTab([a], 'a', 'a');
  assert.equal(r.tabs.length, 0);
  assert.equal(r.activeId, null);
});

check('closing unknown tab is a no-op', () => {
  const r = closeTab([a, b], 'a', 'nope');
  assert.equal(r.tabs.length, 2);
  assert.equal(r.activeId, 'a');
});

check('stored tabs round-trip without domHtml', () => {
  const stored = storeTabs([{ ...a, domHtml: '<html>big</html>', confidence: 0.9, tier: 'hollow' }, b]);
  assert.equal('domHtml' in stored[0], false);
  const parsed = parseStoredTabs(JSON.stringify(stored));
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].sessionId, 'sess:a');
  assert.equal(parsed[0].domHtml, null);
  assert.equal(parsed[0].confidence, 0.9);
  assert.deepEqual(parsed[0].history.entries, ['https://a.example/']);
});

check('parseStoredTabs drops malformed and duplicate entries', () => {
  assert.deepEqual(parseStoredTabs(null), []);
  assert.deepEqual(parseStoredTabs('not json'), []);
  assert.deepEqual(parseStoredTabs('{"x":1}'), []);
  const parsed = parseStoredTabs(JSON.stringify([
    { id: 'a', sessionId: 'sess:a', url: 'https://a.example/', history: { entries: ['https://a.example/'], index: 5 } },
    { id: 'a2', sessionId: 'sess:a', url: 'dup' },
    { id: 42, sessionId: 'sess:x' },
    { sessionId: 'sess:y' },
    'junk',
  ]));
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].history.index, 0); // clamped
});

console.log(`\n${passed} mirror-tabs tests passed`);
