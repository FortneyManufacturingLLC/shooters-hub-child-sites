const kinds = new Set(['gallery', 'update', 'result', 'rules', 'event', 'discussion', 'sponsor']);
const text = value => typeof value === 'string' ? value.trim() : '';

/** Accept HTTPS destinations and local paths, rejecting ambiguous URL forms. */
export function safeFeedUrl(value) {
  if (typeof value !== 'string' || /[\u0000-\u0020\u007f\\<>"`{}|^]/u.test(value)) return '';
  const url = text(value);
  if (!url || url.startsWith('//') || /%(?![\da-f]{2})/i.test(url) || /%(?:0[0-9a-f]|1[0-9a-f]|7f|5c)/i.test(url)) return '';
  if (/^https:\/\//i.test(url)) {
    if (/^https:\/\/\//i.test(url)) return '';
    try {
      const parsed = new URL(url);
      return parsed.protocol === 'https:' && !parsed.username && !parsed.password ? parsed.href : '';
    } catch { return ''; }
  }
  if (url.includes(':')) return '';
  return url;
}

export function sortFeedItems(items) {
  return [...items].sort((left, right) => {
    const leftParsed = Date.parse(left.publishedAt || '');
    const rightParsed = Date.parse(right.publishedAt || '');
    const leftDate = Number.isFinite(leftParsed) ? leftParsed : -Infinity;
    const rightDate = Number.isFinite(rightParsed) ? rightParsed : -Infinity;
    return rightDate - leftDate || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
  });
}

/** Normalize and deduplicate IDs, preserving supplied order when requested. */
export function normalizeFeedItems(items = [], order = 'latest') {
  const seen = new Set();
  const normalized = [];
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item !== 'object') continue;
    const id = text(item.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const published = text(item.publishedAt);
    normalized.push({
      id,
      kind: kinds.has(item.kind) ? item.kind : 'update',
      source: {
        name: text(item.source?.name) || 'Community',
        label: text(item.source?.label),
        href: safeFeedUrl(item.source?.href),
        icon: safeFeedUrl(item.source?.icon),
      },
      author: { name: text(item.author?.name), avatar: safeFeedUrl(item.author?.avatar) },
      publishedAt: Number.isFinite(Date.parse(published)) ? published : '',
      title: text(item.title), body: text(item.body), href: safeFeedUrl(item.href),
      actionLabel: text(item.actionLabel), status: text(item.status), context: text(item.context),
      factNote: text(item.factNote), discussionHref: safeFeedUrl(item.discussionHref),
      images: (Array.isArray(item.images) ? item.images : []).map(image => ({
        src: safeFeedUrl(image?.src), alt: text(image?.alt),
      })).filter(image => image.src),
      metrics: (Array.isArray(item.metrics) ? item.metrics : []).map(metric => ({
        label: text(metric?.label), value: typeof metric?.value === 'number' ? String(metric.value) : text(metric?.value),
      })).filter(metric => metric.label && metric.value),
      changes: (Array.isArray(item.changes) ? item.changes : []).map(change => ({
        label: text(change?.label), before: text(change?.before), after: text(change?.after),
      })).filter(change => change.label),
    });
  }
  return order === 'provided' ? normalized : sortFeedItems(normalized);
}

export function filterFeedItems(items, filter = 'all') {
  if (filter === 'photos') return items.filter(item => item.images.length > 0);
  if (filter === 'discussions') return items.filter(item => item.kind === 'discussion');
  if (filter === 'updates') return items.filter(item => ['update', 'result', 'rules', 'event'].includes(item.kind));
  return [...items];
}

const defaultFilters = [
  { id: 'all', label: 'All' }, { id: 'photos', label: 'Photos' },
  { id: 'discussions', label: 'Discussions' }, { id: 'updates', label: 'Updates' },
];
/** Mount an owned feed subtree. No persistent writes are performed by this kit. */
export function createCommunityFeed(host, options = {}) {
  if (!host?.ownerDocument) throw new TypeError('A feed host element is required');
  const document = host.ownerDocument;
  const window = document.defaultView;
  const order = options.order === 'provided' ? 'provided' : 'latest';
  let items = normalizeFeedItems(options.items, order);
  let selected = 'all';
  let visibleCount = 0;
  let loading = false;
  let destroyed = false;
  const pageSize = Number.isFinite(options.pageSize) ? Math.max(1, Math.floor(options.pageSize)) : 5;
  const disposers = [];
  const cardDisposers = [];

  function element(tag, className, content) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (content !== undefined) node.textContent = content;
    return node;
  }
  function listen(node, event, handler, cleanup = disposers) {
    node.addEventListener(event, handler);
    cleanup.push(() => node.removeEventListener(event, handler));
  }
  function link(label, href, className = '') {
    const node = element('a', className, label);
    node.href = href;
    if (/^https:\/\//i.test(href)) {
      node.rel = 'noopener noreferrer';
      if (new URL(href).origin !== new URL(document.baseURI).origin) node.target = '_blank';
    }
    return node;
  }
  function picture(src, alt, className) {
    const image = element('img', className);
    image.src = src;
    image.alt = alt;
    image.loading = 'lazy';
    image.decoding = 'async';
    image.width = 960;
    image.height = 640;
    return image;
  }
  const root = element('section', 'cf-feed');
  root.setAttribute('aria-label', 'Community feed');
  const navigation = element('div', 'cf-filters');
  navigation.setAttribute('role', 'group');
  navigation.setAttribute('aria-label', 'Filter community feed');
  const list = element('div', 'cf-list');
  const status = element('p', 'cf-status');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  const sentinel = element('div', 'cf-sentinel');
  sentinel.setAttribute('aria-hidden', 'true');
  const loadMore = element('button', 'cf-load-more', 'Load more');
  loadMore.type = 'button';
  const ending = element('p', 'cf-end');
  root.append(navigation, list, status, sentinel, loadMore, ending);
  host.append(root);

  function announce(message) { if (!destroyed) status.textContent = message; }
  async function share(item) {
    const url = new URL(item.href || item.source.href, document.baseURI).href;
    const data = { title: item.title || item.source.name, url };
    try {
      if (options.onShare) await options.onShare(item, data);
      else if (window.navigator.share) await window.navigator.share(data);
      else if (window.navigator.clipboard?.writeText) {
        await window.navigator.clipboard.writeText(url);
        announce('Link copied to clipboard.');
        return;
      } else { announce('Open the source link to copy or share its address.'); return; }
      announce('Share completed.');
    } catch (error) {
      announce(error?.name === 'AbortError' ? 'Share canceled.' : 'Sharing is unavailable. Open the source link to share its address.');
    }
  }
  function card(item) {
    const article = element('article', `cf-card cf-card--${item.kind}`);
    article.dataset.feedId = item.id;
    const header = element('header', 'cf-card-header');
    const icon = item.author.avatar || item.source.icon;
    if (icon) header.append(picture(icon, '', 'cf-avatar'));
    else header.append(element('span', 'cf-source-mark', (item.author.name || item.source.name).slice(0, 1).toUpperCase()));
    const identity = element('div', 'cf-identity');
    identity.append(element('strong', 'cf-author', item.author.name || item.source.name));
    const metadata = element('div', 'cf-meta');
    metadata.append(item.source.href ? link(item.source.name, item.source.href, 'cf-source-link') : element('span', '', item.source.name));
    if (item.source.label) metadata.append(element('span', '', item.source.label));
    if (item.publishedAt) {
      const time = element('time', '', new Intl.DateTimeFormat(document.documentElement.lang || 'en', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(new Date(item.publishedAt)));
      time.dateTime = item.publishedAt;
      metadata.append(time);
    }
    identity.append(metadata);
    header.append(identity);
    article.append(header);
    const content = element('div', 'cf-content');
    if (item.title) {
      const title = element('h3', 'cf-title');
      title.append(item.href ? link(item.title, item.href) : document.createTextNode(item.title));
      content.append(title);
    }
    if (item.context) content.append(element('p', 'cf-context', item.context));
    if (item.body) content.append(element('p', 'cf-body', item.body));
    if (item.status) content.append(element('p', 'cf-card-status', item.status));
    if (item.changes.length) {
      const changes = element('dl', 'cf-changes');
      for (const change of item.changes) {
        changes.append(element('dt', '', change.label));
        const value = element('dd');
        if (change.before) value.append(element('s', 'cf-before', change.before));
        if (change.after) value.append(element('span', 'cf-after', change.after));
        changes.append(value);
      }
      content.append(changes);
    }
    article.append(content);
    if (item.images.length) {
      const gallery = element('div', `cf-gallery cf-gallery--${Math.min(item.images.length, 5)}`);
      item.images.slice(0, 5).forEach((image, index) => {
        const tile = link('', index === 4 && item.images.length > 5 ? item.href || image.src : image.src, 'cf-image-link');
        tile.target = '_blank';
        tile.rel = 'noopener noreferrer';
        tile.append(picture(image.src, image.alt || `${item.title || 'Community photo'} ${index + 1}`, 'cf-image'));
        if (index === 4 && item.images.length > 5) {
          tile.append(element('span', 'cf-gallery-more', `+${item.images.length - 5}`));
          tile.setAttribute('aria-label', `View all ${item.images.length} photos`);
        }
        gallery.append(tile);
      });
      article.append(gallery);
    }
    if (item.metrics.length) {
      const metrics = element('dl', 'cf-metrics');
      for (const metric of item.metrics) {
        const group = element('div');
        group.append(element('dd', '', metric.value), element('dt', '', metric.label));
        metrics.append(group);
      }
      article.append(metrics);
    }
    if (item.factNote) article.append(element('p', 'cf-fact-note', item.factNote));
    const footer = element('footer', 'cf-actions');
    if (item.href) {
      const open = link(item.actionLabel || (item.kind === 'discussion' ? 'Join discussion' : 'Read more'), item.href, 'cf-primary-action');
      if (options.onOpen) listen(open, 'click', event => options.onOpen(item, event), cardDisposers);
      footer.append(open);
    }
    if (item.discussionHref && item.discussionHref !== item.href) footer.append(link('Join discussion', item.discussionHref, 'cf-discussion-action'));
    if (item.href || item.source.href) {
      const button = element('button', 'cf-share', 'Share');
      button.type = 'button';
      button.setAttribute('aria-label', `Share ${item.title || 'post'}`);
      listen(button, 'click', () => share(item), cardDisposers);
      footer.append(button);
    }
    if (footer.childNodes.length) article.append(footer);
    return article;
  }
  function updateEnding(filtered) {
    const finished = visibleCount >= filtered.length;
    loadMore.hidden = finished;
    ending.hidden = !finished;
    ending.textContent = filtered.length ? 'You’re all caught up.' : 'No posts in this view yet.';
  }
  function getState() { return { filter: selected, visibleCount }; }
  function appendBatch(count = pageSize) {
    if (destroyed || loading) return;
    const filtered = filterFeedItems(items, selected);
    if (visibleCount >= filtered.length) return;
    loading = true;
    list.setAttribute('aria-busy', 'true');
    try {
      const batch = filtered.slice(visibleCount, visibleCount + count);
      for (const item of batch) list.append(card(item));
      visibleCount += batch.length;
      updateEnding(filtered);
      announce(`${visibleCount} of ${filtered.length} posts shown.`);
    } finally { loading = false; list.setAttribute('aria-busy', 'false'); }
    options.onStateChange?.(getState());
  }
  function reset(requestedCount = pageSize) {
    for (const dispose of cardDisposers.splice(0)) dispose();
    list.replaceChildren();
    visibleCount = 0;
    const filtered = filterFeedItems(items, selected);
    updateEnding(filtered);
    const count = Number.isFinite(requestedCount) ? Math.max(pageSize, Math.floor(requestedCount)) : pageSize;
    appendBatch(count);
    if (!filtered.length) {
      announce('No posts in this view yet.');
      options.onStateChange?.(getState());
    }
  }
  const configured = Array.isArray(options.filters) && options.filters.length ? options.filters : defaultFilters;
  const buttons = [];
  const used = new Set();
  for (const filter of configured) {
    if (!defaultFilters.some(candidate => candidate.id === filter.id) || used.has(filter.id)) continue;
    used.add(filter.id);
    const button = element('button', 'cf-filter', text(filter.label) || filter.id);
    button.type = 'button';
    button.dataset.filter = filter.id;
    buttons.push(button);
    navigation.append(button);
    listen(button, 'click', () => {
      selected = filter.id;
      for (const candidate of buttons) candidate.setAttribute('aria-pressed', String(candidate === button));
      reset();
    });
  }
  selected = buttons[0]?.dataset.filter || 'all';
  if (buttons.some(button => button.dataset.filter === options.initialState?.filter)) selected = options.initialState.filter;
  for (const button of buttons) button.setAttribute('aria-pressed', String(button.dataset.filter === selected));
  listen(loadMore, 'click', () => appendBatch());
  reset(options.initialState?.visibleCount);
  const observer = window.IntersectionObserver ? new window.IntersectionObserver(entries => {
    if (entries.some(entry => entry.isIntersecting)) appendBatch();
  }, { rootMargin: '220px' }) : null;
  observer?.observe(sentinel);
  return {
    getState,
    setItems(nextItems) { if (!destroyed) { items = normalizeFeedItems(nextItems, order); reset(visibleCount); } },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      observer?.disconnect();
      for (const dispose of [...disposers, ...cardDisposers]) dispose();
      root.remove();
    },
  };
}
