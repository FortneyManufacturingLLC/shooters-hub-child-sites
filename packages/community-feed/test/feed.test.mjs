import test from 'node:test';
import assert from 'node:assert/strict';
import { createCommunityFeed, normalizeFeedItems, sortFeedItems, filterFeedItems, safeFeedUrl } from '../index.mjs';

const item = (id, extra = {}) => ({ id, kind: 'update', source: { name: 'Series news' }, ...extra });

test('URLs accept local and HTTPS links and reject executable or ambiguous destinations', () => {
  for (const value of ['/community', './photo.jpg', '../matches/a', '#discussion', 'community?view=feed', 'https://example.com/post']) assert.ok(safeFeedUrl(value), value);
  for (const value of ['javascript:alert(1)', 'data:text/html,evil', 'http://example.com', '//evil.test', '/\\evil.test', 'https://user:pass@example.com', 'https://', 'https:///evil.test', 'java\nscript:evil', '/bad path', '\n/safe', '/bad%xy', '/bad%0a', '/bad%5c', '/<unsafe>', 'ftp://example.com', null]) assert.equal(safeFeedUrl(value), '', String(value));
});

test('normalization deduplicates IDs, preserves text safely and normalizes nested fields', () => {
  const result = normalizeFeedItems([
    item('a', { title: '<script>alert(1)</script>', images: [{ src: '/photo.jpg', alt: 'Photo' }, { src: 'javascript:evil' }], metrics: [{ label: 'Stages', value: 0 }], changes: [{ label: 'Date', before: 'TBD', after: 'May 1' }] }),
    item('a', { title: 'Duplicate' }),
    item(''), null, item('b', { kind: 'unknown', href: 'javascript:evil', author: { name: 'Test', avatar: 'data:evil' }, publishedAt: 'unknown' }),
  ]);
  assert.equal(result.length, 2);
  assert.equal(result[0].title, '<script>alert(1)</script>');
  assert.deepEqual(result[0].images, [{ src: '/photo.jpg', alt: 'Photo' }]);
  assert.deepEqual(result[0].metrics, [{ label: 'Stages', value: '0' }]);
  assert.equal(result[1].kind, 'update');
  assert.equal(result[1].href, '');
  assert.equal(result[1].author.avatar, '');
  assert.equal(result[1].publishedAt, '');
  assert.deepEqual(normalizeFeedItems(null), []);
});

test('sorting uses descending date then deterministic ID and leaves input unchanged', () => {
  const input = [item('z'), item('b', { publishedAt: '2026-12-10' }), item('a', { publishedAt: '2026-12-10' }), item('c', { publishedAt: '2026-12-11' })];
  assert.deepEqual(sortFeedItems(input).map(row => row.id), ['c', 'a', 'b', 'z']);
  assert.equal(input[0].id, 'z');
  assert.deepEqual(sortFeedItems([item('unknown'), item('historical', { publishedAt: '1960-01-01' })]).map(row => row.id), ['historical', 'unknown']);
});

test('filters use normalized photos, discussions and update families', () => {
  const rows = normalizeFeedItems([item('a', { kind: 'gallery', images: [{ src: '/a.jpg' }] }), item('b', { kind: 'discussion' }), item('c', { kind: 'result' }), item('d', { kind: 'rules' }), item('e', { kind: 'sponsor' })]);
  assert.deepEqual(filterFeedItems(rows, 'photos').map(row => row.id), ['a']);
  assert.deepEqual(filterFeedItems(rows, 'discussions').map(row => row.id), ['b']);
  assert.deepEqual(filterFeedItems(rows, 'updates').map(row => row.id), ['c', 'd']);
  assert.equal(filterFeedItems(rows).length, 5);
});

// Small DOM fixture exercises browser lifecycle without a package installation.
class Node {
  constructor(document, tag = '') { this.ownerDocument = document; this.tagName = tag; this.childNodes = []; this.dataset = {}; this.attributes = {}; this.events = new Map(); this.hidden = false; this.textContent = ''; }
  append(...nodes) { for (const node of nodes) { node.parentNode = this; this.childNodes.push(node); } }
  replaceChildren(...nodes) { this.childNodes = []; this.append(...nodes); }
  remove() { if (this.parentNode) this.parentNode.childNodes = this.parentNode.childNodes.filter(node => node !== this); }
  setAttribute(name, value) { this.attributes[name] = value; }
  addEventListener(name, fn) { this.events.set(name, [...(this.events.get(name) || []), fn]); }
  removeEventListener(name, fn) { this.events.set(name, (this.events.get(name) || []).filter(listener => listener !== fn)); }
  dispatch(name, event = {}) { for (const listener of [...(this.events.get(name) || [])]) listener({ preventDefault() {}, ...event }); }
  contains(node) { return this === node || this.childNodes.some(child => child.contains(node)); }
  focus() { this.ownerDocument.activeElement = this; }
}
function fixture(withObserver = true) {
  let observer;
  const document = new Node(null, 'document');
  Object.assign(document, { baseURI: 'https://example.test/community', documentElement: { lang: 'en' }, createElement: tag => new Node(document, tag), createElementNS: (namespace, tag) => new Node(document, tag), createTextNode: value => Object.assign(new Node(document), { textContent: value }), defaultView: { navigator: {} } });
  if (withObserver) document.defaultView.IntersectionObserver = class {
    constructor(callback) { this.callback = callback; observer = this; }
    observe() {}
    disconnect() { this.disconnected = true; }
  };
  const host = new Node(document, 'main');
  return { host, document, observer: () => observer };
}
function find(node, className) {
  return node.childNodes.flatMap(child => [child, ...find(child, className)]).filter(child => child.className?.split(' ').includes(className));
}

test('feed batches once, filters, replaces items, terminates and cleans up', () => {
  const { host, observer } = fixture();
  const rows = [item('a'), item('b', { kind: 'discussion' }), item('c'), item('d'), item('e')];
  const feed = createCommunityFeed(host, { items: [...rows, rows[0]], pageSize: 2 });
  assert.equal(find(host, 'cf-card').length, 2);
  observer().callback([{ isIntersecting: true }, { isIntersecting: true }]);
  assert.equal(find(host, 'cf-card').length, 4);
  find(host, 'cf-load-more')[0].dispatch('click');
  observer().callback([{ isIntersecting: true }]);
  assert.equal(find(host, 'cf-card').length, 5);
  assert.equal(find(host, 'cf-load-more')[0].hidden, true);
  assert.equal(find(host, 'cf-end')[0].textContent, 'You’re all caught up.');
  const discussionFilter = find(host, 'cf-filter').find(button => button.dataset.filter === 'discussions');
  discussionFilter.dispatch('click');
  assert.equal(find(host, 'cf-card').length, 1);
  assert.equal(discussionFilter.attributes['aria-pressed'], 'true');
  feed.setItems([]);
  assert.equal(find(host, 'cf-card').length, 0);
  assert.equal(find(host, 'cf-end')[0].textContent, 'No posts in this view yet.');
  feed.destroy();
  assert.equal(host.childNodes.length, 0);
  assert.equal(observer().disconnected, true);
  feed.setItems(rows);
  observer().callback([{ isIntersecting: true }]);
  feed.destroy();
  assert.equal(host.childNodes.length, 0);
});

test('gallery overlays and source navigation remain accessible, and sharing uses actual clipboard', async () => {
  const { host, document } = fixture(false);
  let copied;
  document.defaultView.navigator.clipboard = { async writeText(value) { copied = value; } };
  createCommunityFeed(host, { items: [item('gallery', { kind: 'gallery', title: '<img onerror=evil>', href: '/photos', source: { name: 'External source', href: 'https://example.org/post' }, discussionHref: '/discussion', images: Array.from({ length: 8 }, (_, index) => ({ src: `/photos/${index}.jpg`, alt: `Photo ${index + 1}` })) })] });
  assert.equal(find(host, 'cf-image').length, 5);
  assert.equal(find(host, 'cf-gallery-more')[0].textContent, '+3');
  assert.equal(find(host, 'cf-image-link')[4].attributes['aria-label'], 'View all 8 photos');
  assert.equal(find(host, 'cf-source-link')[0].rel, 'noopener noreferrer');
  assert.equal(find(host, 'cf-source-link')[0].target, '_blank');
  assert.equal(find(host, 'cf-image-link')[0].target, '_blank');
  assert.equal(find(host, 'cf-image-link')[0].rel, 'noopener noreferrer');
  assert.equal(find(host, 'cf-discussion-action')[0].href, '/discussion');
  find(host, 'cf-share')[0].dispatch('click');
  await Promise.resolve();
  assert.equal(copied, 'https://example.test/photos');
  assert.equal(find(host, 'cf-status')[0].textContent, 'Link copied to clipboard.');
  assert.equal(find(host, 'cf-title')[0].childNodes[0].textContent, '<img onerror=evil>');
});

test('manual pagination works without IntersectionObserver and setItems removes old actions', () => {
  const { host } = fixture(false);
  const feed = createCommunityFeed(host, { items: [item('a', { href: '/a' }), item('b')], pageSize: 1 });
  const oldShare = find(host, 'cf-share')[0];
  find(host, 'cf-load-more')[0].dispatch('click');
  assert.equal(find(host, 'cf-card').length, 2);
  feed.setItems([item('c')]);
  assert.equal(oldShare.events.get('click').length, 0);
  assert.deepEqual(find(host, 'cf-card').map(card => card.dataset.feedId), ['c']);
  feed.destroy();
});

test('repeated item replacement releases every previous card listener', () => {
  const { host } = fixture(false);
  let opened = 0;
  const feed = createCommunityFeed(host, { items: [item('initial', { href: '/initial' })], onOpen: () => { opened++; } });
  const detachedActions = [];
  for (let index = 0; index < 30; index++) {
    detachedActions.push(...find(host, 'cf-primary-action'), ...find(host, 'cf-share'));
    feed.setItems([item(`next-${index}`, { href: `/next-${index}` })]);
  }
  for (const action of detachedActions) {
    assert.equal(action.events.get('click').length, 0);
    action.dispatch('click');
  }
  find(host, 'cf-primary-action')[0].dispatch('click');
  assert.equal(opened, 1);
  assert.equal(find(host, 'cf-card').length, 1);
  feed.destroy();
});

test('provided order preserves source sequence and latest order preserves source dates', () => {
  const rows = [item('first', { publishedAt: '2026-01-01' }), item('second', { publishedAt: '2026-12-01' }), item('first')];
  assert.deepEqual(normalizeFeedItems(rows, 'provided').map(row => row.id), ['first', 'second']);
  assert.deepEqual(normalizeFeedItems(rows).map(row => row.id), ['second', 'first']);
  const { host } = fixture(false);
  const feed = createCommunityFeed(host, { items: rows, order: 'provided' });
  assert.deepEqual(find(host, 'cf-card').map(card => card.dataset.feedId), ['first', 'second']);
  feed.setItems([...rows].reverse());
  assert.deepEqual(find(host, 'cf-card').map(card => card.dataset.feedId), ['first', 'second']);
  feed.destroy();
});

test('state restores filter and expanded count, validates input, and emits independent snapshots', () => {
  const { host } = fixture(false);
  const rows = Array.from({ length: 8 }, (_, index) => item(String(index), { kind: 'discussion' }));
  const changes = [];
  const feed = createCommunityFeed(host, { items: rows, pageSize: 2, initialState: { filter: 'discussions', visibleCount: 5.9 }, onStateChange: state => changes.push(state) });
  assert.deepEqual(feed.getState(), { filter: 'discussions', visibleCount: 5 });
  assert.equal(find(host, 'cf-card').length, 5);
  changes[0].filter = 'bad';
  assert.equal(feed.getState().filter, 'discussions');
  find(host, 'cf-load-more')[0].dispatch('click');
  assert.deepEqual(feed.getState(), { filter: 'discussions', visibleCount: 7 });
  feed.setItems(rows);
  assert.equal(find(host, 'cf-card').length, 7);
  const saved = feed.getState();
  feed.destroy();
  const restored = createCommunityFeed(host, { items: rows, pageSize: 2, initialState: saved });
  assert.equal(find(host, 'cf-card').length, 7);
  find(host, 'cf-filter').find(button => button.dataset.filter === 'photos').dispatch('click');
  assert.deepEqual(restored.getState(), { filter: 'photos', visibleCount: 0 });
  restored.destroy();
  const invalid = createCommunityFeed(host, { items: rows, pageSize: 2, initialState: { filter: 'invalid', visibleCount: -10 } });
  assert.deepEqual(invalid.getState(), { filter: 'all', visibleCount: 2 });
  invalid.destroy();
  const clamped = createCommunityFeed(host, { items: rows, pageSize: 2, initialState: { visibleCount: 10000 } });
  assert.equal(clamped.getState().visibleCount, rows.length);
  clamped.destroy();
});

test('Facebook brand and Like Comment actions link to original source without local writes', () => {
  const { host } = fixture(false);
  let likes = 0;
  createCommunityFeed(host, { items: [item('facebook', { source: { name: 'Series', provider: 'facebook', href: 'https://www.facebook.com/posts/123' }, likeHref: '/wrong-like', commentHref: '/wrong-comment' })], onLike: () => { likes++; return { liked: true }; } });
  const badge = find(host, 'cf-provider-badge')[0];
  assert.equal(badge.attributes['aria-label'], 'Open original Facebook post');
  assert.equal(badge.href, 'https://www.facebook.com/posts/123');
  assert.equal(badge.target, '_blank');
  for (const className of ['cf-like', 'cf-comment']) {
    const action = find(host, className)[0];
    assert.equal(action.tagName, 'a');
    assert.equal(action.href, 'https://www.facebook.com/posts/123');
    assert.equal(action.target, '_blank');
    assert.equal(action.rel, 'noopener noreferrer');
    action.dispatch('click');
  }
  assert.equal(likes, 0);
  assert.equal(find(host, 'cf-interaction').length, 3);
  assert.equal(normalizeFeedItems([item('fallback', { source: { name: 'Facebook' } })])[0].source.provider, 'facebook');
});

test('native Like waits for confirmed callback response, reports errors, and never overlaps', async () => {
  const { host } = fixture(false);
  let finish;
  let calls = 0;
  const feed = createCommunityFeed(host, { items: [item('native', { likeLabel: 'Like conversation', commentHref: '/conversation' })], onLike: () => { calls++; return new Promise(resolve => { finish = resolve; }); } });
  const like = find(host, 'cf-like')[0];
  assert.equal(like.attributes['aria-label'], 'Like conversation');
  assert.equal(like.attributes['aria-pressed'], undefined);
  like.dispatch('click');
  like.dispatch('click');
  assert.equal(like.disabled, true);
  assert.equal(calls, 1);
  finish({ liked: true, message: 'Conversation liked.' });
  await Promise.resolve();
  assert.equal(like.disabled, false);
  assert.equal(like.attributes['aria-pressed'], 'true');
  assert.equal(find(host, 'cf-status')[0].textContent, 'Conversation liked.');
  assert.equal(find(host, 'cf-comment')[0].href, '/conversation');
  feed.destroy();
  createCommunityFeed(host, { items: [item('failure')], onLike: async () => { throw new Error('Outcome unknown. Refresh the conversation before trying again.'); } });
  const failedLike = find(host, 'cf-like')[0];
  failedLike.dispatch('click');
  await Promise.resolve();
  assert.equal(failedLike.attributes['aria-pressed'], undefined);
  assert.equal(failedLike.disabled, false);
  assert.equal(find(host, 'cf-status')[0].textContent, 'Outcome unknown. Refresh the conversation before trying again.');
});

test('unavailable native actions are disabled and interaction hrefs are validated', () => {
  const { host } = fixture(false);
  createCommunityFeed(host, { items: [item('unavailable', { likeHref: 'javascript:evil', commentHref: 'data:text/html,evil' })] });
  assert.equal(find(host, 'cf-like')[0].disabled, true);
  assert.equal(find(host, 'cf-comment')[0].disabled, true);
  assert.equal(find(host, 'cf-share')[0].disabled, true);
  assert.equal(find(host, 'cf-interactions').length, 1);
});

test('shared reaction keys synchronize pending and confirmed state across cards and rerenders', async () => {
  const { host } = fixture(false);
  let complete;
  let requests = 0;
  const completions = [];
  const rows = [item('result', { reactionKey: 'conversation:series' }), item('rules', { reactionKey: 'conversation:series' }), item('post', { reactionKey: 'post:specific' })];
  const feed = createCommunityFeed(host, { items: rows, onLike: () => { requests++; return new Promise(resolve => { completions.push(resolve); }); } });
  let buttons = find(host, 'cf-like');
  buttons[0].dispatch('click');
  buttons[2].dispatch('click');
  // Date ties sort by ID, so post is independent and result/rules share a key.
  assert.equal(requests, 2);
  completions[0]({ liked: true });
  completions[1]({ liked: false });
  await Promise.resolve();
  assert.equal(buttons[0].attributes['aria-pressed'], 'true');
  assert.equal(buttons[1].attributes['aria-pressed'], 'false');
  assert.equal(buttons[2].attributes['aria-pressed'], 'false');
  feed.destroy();

  requests = 0;
  const shared = createCommunityFeed(host, { items: rows.slice(0, 2), onLike: () => { requests++; return new Promise(resolve => { complete = resolve; }); } });
  buttons = find(host, 'cf-like');
  assert.equal(buttons[0].attributes['aria-pressed'], undefined);
  buttons[0].dispatch('click');
  assert.equal(buttons[0].disabled, true);
  assert.equal(buttons[1].disabled, true);
  buttons[1].dispatch('click');
  assert.equal(requests, 1);
  shared.setItems([...rows.slice(0, 2)].reverse());
  assert.ok(find(host, 'cf-like').every(button => button.disabled));
  complete({ liked: true });
  await Promise.resolve();
  assert.ok(find(host, 'cf-like').every(button => !button.disabled && button.attributes['aria-pressed'] === 'true'));
  shared.setItems(rows.slice(0, 2));
  assert.ok(find(host, 'cf-like').every(button => button.attributes['aria-pressed'] === 'true'));
  find(host, 'cf-like')[1].dispatch('click');
  complete({ liked: false });
  await Promise.resolve();
  assert.ok(find(host, 'cf-like').every(button => button.attributes['aria-pressed'] === 'false'));
  shared.destroy();
});

const facebookItem = extra => item('facebook-comments', {
  source: { name: 'Facebook', href: 'https://www.facebook.com/posts/123' },
  facebookComments: { status: 'available', href: 'https://www.facebook.com/posts/123' },
  ...extra,
});
const settleComments = () => new Promise(resolve => setImmediate(resolve));

test('Facebook comments load lazily once, dedupe pending toggles and cache results', async () => {
  const { host } = fixture(false);
  let requests = 0;
  let complete;
  const feed = createCommunityFeed(host, { items: [facebookItem()], onLoadComments: () => { requests++; return new Promise(resolve => { complete = resolve; }); } });
  assert.equal(requests, 0);
  const toggle = find(host, 'cf-comment')[0];
  const region = find(host, 'cf-comments')[0];
  assert.equal(toggle.tagName, 'button');
  assert.equal(toggle.attributes['aria-controls'], region.id);
  assert.equal(toggle.attributes['aria-expanded'], 'false');
  toggle.dispatch('click');
  assert.equal(region.hidden, false);
  assert.equal(region.attributes['aria-busy'], 'true');
  toggle.dispatch('click');
  toggle.dispatch('click');
  await settleComments();
  assert.equal(requests, 1);
  complete({ comments: [{ id: 'one', text: 'A real source comment.' }] });
  await settleComments();
  assert.equal(find(host, 'cf-comment-text')[0].textContent, 'A real source comment.');
  assert.equal(region.attributes['aria-busy'], 'false');
  assert.equal(find(host, 'cf-comments-original')[0].href, 'https://www.facebook.com/posts/123');
  assert.equal(find(host, 'cf-comments-original')[0].target, '_blank');
  toggle.dispatch('click');
  toggle.dispatch('click');
  await settleComments();
  assert.equal(requests, 1);
  feed.destroy();
});

test('Facebook comments render safe text, two initial roots, capped one-level replies and source links', async () => {
  const { host } = fixture(false);
  const comments = Array.from({ length: 12 }, (_, index) => ({ id: String(index), text: index === 0 ? '<img src=x onerror=evil>' : `Comment ${index}`, authorName: index === 0 ? '<script>author</script>' : undefined, publishedAt: index === 0 ? '2026-12-01' : 'invalid', href: index === 0 ? 'javascript:evil' : undefined, replies: index === 0 ? Array.from({ length: 3 }, (_, reply) => ({ id: `reply-${reply}`, text: `Reply ${reply}`, replies: [{ id: 'nested', text: 'Hidden deeper content' }] })) : [] }));
  createCommunityFeed(host, { items: [facebookItem()], onLoadComments: async () => ({ comments }) });
  find(host, 'cf-comment')[0].dispatch('click');
  await settleComments();
  const content = find(host, 'cf-comments-content')[0];
  assert.equal(content.childNodes.filter(node => node.className === 'cf-comment-entry').length, 2);
  assert.equal(find(host, 'cf-comment-text')[0].textContent, '<img src=x onerror=evil>');
  assert.equal(find(host, 'cf-comment-meta')[0].childNodes[0].textContent, '<script>author</script>');
  assert.equal(find(host, 'cf-comment-permalink').length, 0);
  const repliesToggle = find(host, 'cf-replies-toggle')[0];
  const replies = find(host, 'cf-comment-replies')[0];
  assert.equal(replies.hidden, true);
  assert.equal(repliesToggle.attributes['aria-controls'], replies.id);
  repliesToggle.dispatch('click');
  assert.equal(replies.hidden, false);
  assert.equal(repliesToggle.attributes['aria-expanded'], 'true');
  assert.equal(find(host, 'cf-comment-entry--reply').length, 2);
  find(host, 'cf-replies-more')[0].dispatch('click');
  assert.equal(find(host, 'cf-comment-entry--reply').length, 3);
  assert.equal(find(host, 'cf-replies-toggle').length, 1);
  find(host, 'cf-comments-more')[0].dispatch('click');
  assert.equal(content.childNodes.filter(node => node.className === 'cf-comment-entry').length, 10);
  assert.equal(find(host, 'cf-comments-more').length, 0);
  assert.equal(find(host, 'cf-comments-feedback')[0].textContent, 'More comments are available on Facebook.');
});

test('comment errors expose retry and successful empty state, without automatic retries', async () => {
  const { host } = fixture(false);
  let requests = 0;
  createCommunityFeed(host, { items: [facebookItem()], onLoadComments: async () => { requests++; if (requests === 1) throw new Error('Upstream error'); return { comments: [] }; } });
  find(host, 'cf-comment')[0].dispatch('click');
  await settleComments();
  assert.equal(requests, 1);
  assert.equal(find(host, 'cf-comments-feedback')[0].attributes.role, 'status');
  assert.match(find(host, 'cf-comments-feedback')[0].textContent, /could not be loaded/);
  find(host, 'cf-comments-retry')[0].dispatch('click');
  await settleComments();
  assert.equal(requests, 2);
  assert.equal(find(host, 'cf-comments-retry').length, 0);
  assert.match(find(host, 'cf-comments-feedback')[0].textContent, /No Facebook comments/);
});

test('comment responses ignore detached cards and cleanup listeners after rerender and destruction', async () => {
  const { host } = fixture(false);
  let complete;
  let requests = 0;
  const feed = createCommunityFeed(host, { items: [facebookItem()], onLoadComments: () => { requests++; return new Promise(resolve => { complete = resolve; }); } });
  const oldToggle = find(host, 'cf-comment')[0];
  const oldFeedback = find(host, 'cf-comments-feedback')[0];
  oldToggle.dispatch('click');
  await settleComments();
  feed.setItems([facebookItem()]);
  assert.equal(oldToggle.events.get('click').length, 0);
  find(host, 'cf-comment')[0].dispatch('click');
  await settleComments();
  assert.equal(requests, 1);
  complete({ comments: [{ id: 'one', text: 'Current card only' }] });
  await settleComments();
  assert.match(oldFeedback.textContent, /Loading/);
  assert.equal(find(host, 'cf-comment-text')[0].textContent, 'Current card only');
  feed.destroy();
  assert.equal(host.childNodes.length, 0);

  const late = createCommunityFeed(host, { items: [facebookItem()], onLoadComments: () => new Promise(resolve => { complete = resolve; }) });
  const lateToggle = find(host, 'cf-comment')[0];
  lateToggle.dispatch('click');
  await settleComments();
  late.destroy();
  complete({ comments: [{ id: 'late', text: 'Must stay detached' }] });
  await settleComments();
  assert.equal(lateToggle.events.get('click').length, 0);
  assert.equal(host.childNodes.length, 0);
});

test('unconnected and unsupported Facebook comments remain original links without requesting data', () => {
  const { host } = fixture(false);
  let requests = 0;
  createCommunityFeed(host, { items: ['not-connected', 'unsupported'].map(status => facebookItem({ id: status, facebookComments: { status, href: 'javascript:evil' } })), onLoadComments: async () => { requests++; return { comments: [] }; } });
  assert.equal(find(host, 'cf-comments').length, 0);
  for (const comment of find(host, 'cf-comment')) {
    assert.equal(comment.tagName, 'a');
    assert.equal(comment.href, 'https://www.facebook.com/posts/123');
    assert.equal(comment.target, '_blank');
  }
  assert.equal(requests, 0);
});

test('Facebook comment cache expires after sixty seconds and refresh errors never render stale data', async () => {
  const originalNow = Date.now;
  let now = 100000;
  Date.now = () => now;
  const { host } = fixture(false);
  let requests = 0;
  let feed;
  try {
    feed = createCommunityFeed(host, { items: [facebookItem()], onLoadComments: async () => {
      requests++;
      if (requests > 1) throw new Error('Refresh unavailable');
      return { comments: [{ id: 'old', text: 'Previously loaded comment' }] };
    } });
    const toggle = find(host, 'cf-comment')[0];
    toggle.dispatch('click');
    await settleComments();
    assert.equal(requests, 1);
    assert.equal(find(host, 'cf-comment-text')[0].textContent, 'Previously loaded comment');
    toggle.dispatch('click');
    now += 59999;
    toggle.dispatch('click');
    await settleComments();
    assert.equal(requests, 1);
    toggle.dispatch('click');
    now++;
    toggle.dispatch('click');
    assert.equal(find(host, 'cf-comment-text').length, 0);
    await settleComments();
    assert.equal(requests, 2);
    assert.equal(find(host, 'cf-comment-text').length, 0);
    assert.match(find(host, 'cf-comments-feedback')[0].textContent, /could not be loaded/);
    toggle.dispatch('click');
    toggle.dispatch('click');
    await settleComments();
    assert.equal(requests, 3);
    assert.equal(find(host, 'cf-comment-text').length, 0);
  } finally {
    Date.now = originalNow;
    feed?.destroy();
  }
});

test('post metadata disclosure retains safe exact notes and supports click, Escape and outside dismissal', () => {
  const { host, document } = fixture(false);
  const note = 'Preview generated from a public source. <script>unsafe()</script>';
  const info = 'Facebook authorization is pending.';
  const feed = createCommunityFeed(host, { items: [item('info', { source: { name: 'Source', label: 'Curated public post', info }, factNote: note })] });
  const toggle = find(host, 'cf-info-toggle')[0];
  const panel = find(host, 'cf-info-panel')[0];
  const identity = find(host, 'cf-identity')[0];
  assert.equal(find(host, 'cf-fact-note').length, 0);
  assert.equal(find(host, 'cf-source-label')[0].childNodes[0].textContent, 'Curated public post');
  assert.equal(toggle.attributes['aria-label'], 'About this post');
  assert.equal(toggle.attributes['aria-controls'], panel.id);
  assert.equal(panel.hidden, true);
  assert.deepEqual(panel.childNodes.map(node => node.textContent), [note, info]);
  toggle.dispatch('click');
  assert.equal(panel.hidden, false);
  assert.equal(toggle.attributes['aria-expanded'], 'true');
  identity.dispatch('keydown', { key: 'Escape' });
  assert.equal(panel.hidden, true);
  assert.equal(document.activeElement, toggle);
  toggle.dispatch('click');
  document.dispatch('pointerdown', { target: toggle });
  assert.equal(panel.hidden, false);
  document.dispatch('pointerdown', { target: host });
  assert.equal(panel.hidden, true);
  feed.setItems([item('updated')]);
  assert.equal(toggle.events.get('click').length, 0);
  assert.equal(identity.events.get('keydown').length, 0);
  assert.equal(document.events.get('pointerdown').length, 0);
  feed.destroy();
});

test('social tabs control truthful order and source filtering with finite empty state', () => {
  const { host } = fixture(false);
  const updates = [];
  const rows = [
    item('curated', { publishedAt: '2026-01-01', source: { name: 'Facebook' }, images: [{ src: '/one.jpg' }] }),
    item('newest', { publishedAt: '2026-12-01', source: { name: 'Shooters Hub', provider: 'shooters-hub' } }),
    item('discussion', { kind: 'discussion', publishedAt: '2026-11-01' }),
  ];
  const feed = createCommunityFeed(host, { items: [...rows, rows[0]], navigation: 'social', onStateChange: state => updates.push(state) });
  const ids = () => find(host, 'cf-card').map(card => card.dataset.feedId);
  const choose = tab => find(host, 'cf-filter').find(button => button.dataset.filter === tab).dispatch('click');
  assert.deepEqual(ids(), ['curated', 'newest', 'discussion']);
  assert.deepEqual(feed.getState(), { filter: 'all', visibleCount: 3, order: 'provided', source: 'all' });
  assert.deepEqual(find(host, 'cf-filter').map(button => button.textContent), ['Highlights', 'Latest', 'Photos', 'Discussions']);
  const select = find(host, 'cf-source-select')[0];
  assert.equal(select.attributes['aria-label'], 'Feed source');
  assert.deepEqual(select.childNodes.map(option => option.textContent), ['All sources', 'Facebook', 'Shooters Hub']);
  choose('latest');
  assert.deepEqual(ids(), ['newest', 'discussion', 'curated']);
  assert.equal(feed.getState().order, 'latest');
  choose('highlights');
  assert.deepEqual(ids(), ['curated', 'newest', 'discussion']);
  choose('photos');
  assert.deepEqual(ids(), ['curated']);
  select.value = 'native';
  select.dispatch('change');
  assert.deepEqual(ids(), []);
  assert.equal(find(host, 'cf-end')[0].textContent, 'No posts in this view yet.');
  choose('discussions');
  assert.deepEqual(ids(), ['discussion']);
  select.value = 'facebook';
  select.dispatch('change');
  assert.deepEqual(ids(), []);
  choose('highlights');
  assert.deepEqual(ids(), ['curated']);
  assert.deepEqual(updates.at(-1), { filter: 'all', visibleCount: 1, order: 'provided', source: 'facebook' });
  assert.equal(find(host, 'cf-feed').length, 1);
  feed.destroy();
  assert.equal(select.events.get('change').length, 0);
});

test('social state restores source, order and expanded count while default snapshots stay compatible', () => {
  const { host } = fixture(false);
  const rows = Array.from({ length: 5 }, (_, index) => item(String(index), { publishedAt: `2026-12-0${index + 1}`, source: { name: 'Facebook' } }));
  const feed = createCommunityFeed(host, { items: rows, pageSize: 1, navigation: 'social', initialState: { filter: 'all', visibleCount: 3, source: 'facebook', order: 'latest' } });
  assert.deepEqual(find(host, 'cf-card').map(card => card.dataset.feedId), ['4', '3', '2']);
  assert.equal(find(host, 'cf-filter').find(button => button.dataset.filter === 'latest').attributes['aria-pressed'], 'true');
  assert.equal(find(host, 'cf-source-select')[0].value, 'facebook');
  feed.setItems(rows);
  assert.equal(feed.getState().visibleCount, 3);
  const saved = feed.getState();
  feed.destroy();
  const restored = createCommunityFeed(host, { items: rows, navigation: 'social', pageSize: 1, initialState: saved });
  assert.deepEqual(restored.getState(), saved);
  restored.destroy();
  const standard = createCommunityFeed(host, { items: rows, pageSize: 1, initialState: saved });
  assert.deepEqual(standard.getState(), { filter: 'all', visibleCount: 3 });
  standard.destroy();
});
