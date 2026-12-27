import assert from 'node:assert/strict';
import {
  normalizeNavInput, resolveHref, pushHistory, backTarget, forwardTarget,
  emptyHistory,
} from '../app/mirror/nav';

let passed = 0;
function check(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`ok ${passed} - ${name}`);
}

check('full URLs pass through', () => {
  assert.equal(normalizeNavInput('https://example.com/a?b=1'), 'https://example.com/a?b=1');
  assert.equal(normalizeNavInput(' http://example.com '), 'http://example.com');
});

check('bare domains get https', () => {
  assert.equal(normalizeNavInput('example.com'), 'https://example.com');
  assert.equal(normalizeNavInput('news.ycombinator.com/item?id=1'),
    'https://news.ycombinator.com/item?id=1');
  assert.equal(normalizeNavInput('//example.com/x'), 'https://example.com/x');
});

check('localhost gets http', () => {
  assert.equal(normalizeNavInput('localhost:3000/mirror'), 'http://localhost:3000/mirror');
});

check('queries become Brave searches', () => {
  assert.equal(normalizeNavInput('latest technology news'),
    'https://search.brave.com/search?q=latest%20technology%20news');
  assert.equal(normalizeNavInput('what is hollow'), 'https://search.brave.com/search?q=what%20is%20hollow');
});

check('empty input is null', () => {
  assert.equal(normalizeNavInput(''), null);
  assert.equal(normalizeNavInput('   '), null);
});

check('relative hrefs resolve against the page', () => {
  assert.equal(resolveHref('/search?q=x', 'https://search.brave.com/search?q=y'),
    'https://search.brave.com/search?q=x');
  assert.equal(resolveHref('page2', 'https://example.com/dir/page1'),
    'https://example.com/dir/page2');
  assert.equal(resolveHref('https://other.example/a', 'https://example.com/'),
    'https://other.example/a');
});

check('non-navigations return null', () => {
  assert.equal(resolveHref('#section', 'https://example.com/'), null);
  assert.equal(resolveHref('javascript:void(0)', 'https://example.com/'), null);
  assert.equal(resolveHref('mailto:a@example.com', 'https://example.com/'), null);
  assert.equal(resolveHref(null, 'https://example.com/'), null);
  assert.equal(resolveHref('/relative', null), null);
});

check('history push, back, forward, truncation', () => {
  let h = emptyHistory;
  assert.equal(backTarget(h), null);
  h = pushHistory(h, 'https://a.example/');
  h = pushHistory(h, 'https://b.example/');
  h = pushHistory(h, 'https://b.example/'); // duplicate collapses
  assert.equal(h.entries.length, 2);
  assert.equal(backTarget(h), 'https://a.example/');
  assert.equal(forwardTarget(h), null);
  h = { ...h, index: h.index - 1 };
  assert.equal(forwardTarget(h), 'https://b.example/');
  h = pushHistory(h, 'https://c.example/'); // truncates forward
  assert.deepEqual(h.entries, ['https://a.example/', 'https://c.example/']);
  assert.equal(forwardTarget(h), null);
});

console.log(`\n${passed} mirror-nav tests passed`);
