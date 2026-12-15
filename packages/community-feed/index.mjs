const kinds = new Set(['gallery', 'update', 'result', 'rules', 'event', 'discussion', 'sponsor']);
const text = value => typeof value === 'string' ? value.trim() : '';
let commentRegionSequence = 0;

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
        provider: text(item.source?.provider) || (text(item.source?.name).toLowerCase() === 'facebook' ? 'facebook' : ''),
        info: text(item.source?.info),
      },
      author: { name: text(item.author?.name), avatar: safeFeedUrl(item.author?.avatar) },
      publishedAt: Number.isFinite(Date.parse(published)) ? published : '',
      title: text(item.title), body: text(item.body), href: safeFeedUrl(item.href),
      actionLabel: text(item.actionLabel), status: text(item.status), context: text(item.context),
      factNote: text(item.factNote), discussionHref: safeFeedUrl(item.discussionHref),
      likeHref: safeFeedUrl(item.likeHref), commentHref: safeFeedUrl(item.commentHref), likeLabel: text(item.likeLabel), reactionKey: text(item.reactionKey),
      facebookComments: {
        status: ['available', 'not-connected', 'unsupported'].includes(item.facebookComments?.status) ? item.facebookComments.status : 'unsupported',
        href: safeFeedUrl(item.facebookComments?.href),
      },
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
  const social = options.navigation === 'social';
  let order = options.order === 'provided' || (social && options.order === undefined) ? 'provided' : 'latest';
  if (social && ['provided', 'latest'].includes(options.initialState?.order)) order = options.initialState.order;
  let source = social && ['all', 'facebook', 'native'].includes(options.initialState?.source) ? options.initialState.source : 'all';
  let items = normalizeFeedItems(options.items, 'provided');
  let selected = 'all';
  let visibleCount = 0;
  let loading = false;
  let destroyed = false;
  const pageSize = Number.isFinite(options.pageSize) ? Math.max(1, Math.floor(options.pageSize)) : 5;
  const disposers = [];
  const cardDisposers = [];
  const confirmedReactions = new Map();
  const pendingReactions = new Set();
  const mountedLikes = new Map();
  const commentCache = new Map();
  const commentLoads = new Map();

  function syncReaction(key) {
    for (const button of mountedLikes.get(key) || []) {
      button.disabled = pendingReactions.has(key);
      button.setAttribute('aria-busy', String(pendingReactions.has(key)));
      if (confirmedReactions.has(key)) button.setAttribute('aria-pressed', String(confirmedReactions.get(key)));
    }
  }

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
  function vector(path, className) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    svg.setAttribute('class', className);
    const drawing = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    drawing.setAttribute('d', path);
    svg.append(drawing);
    return svg;
  }
  function interaction(label, href, path, className) {
    const control = href ? link('', href, `cf-interaction ${className}`) : element('button', `cf-interaction ${className}`);
    if (!href) control.type = 'button';
    control.append(vector(path, 'cf-interaction-icon'), element('span', '', label));
    return control;
  }
  function postInfo(item, metadata, identity) {
    const notes = [...new Set([item.factNote, item.source.info].filter(Boolean))];
    if (!notes.length) {
      if (item.source.label) metadata.append(element('span', '', item.source.label));
      return;
    }
    const label = element('span', 'cf-source-label');
    if (item.source.label) label.append(element('span', '', item.source.label));
    const toggle = element('button', 'cf-info-toggle');
    toggle.type = 'button';
    toggle.append(element('span', 'cf-info-symbol', 'i'));
    toggle.setAttribute('aria-label', 'About this post');
    toggle.setAttribute('aria-expanded', 'false');
    const panel = element('div', 'cf-info-panel');
    panel.id = `cf-post-info-${++commentRegionSequence}`;
    panel.hidden = true;
    toggle.setAttribute('aria-controls', panel.id);
    for (const note of notes) panel.append(element('p', '', note));
    label.append(toggle);
    metadata.append(label);
    function close() { panel.hidden = true; toggle.setAttribute('aria-expanded', 'false'); }
    listen(toggle, 'click', () => {
      panel.hidden = !panel.hidden;
      toggle.setAttribute('aria-expanded', String(!panel.hidden));
    }, cardDisposers);
    listen(identity, 'keydown', event => {
      if (event.key === 'Escape' && !panel.hidden) { close(); toggle.focus(); event.preventDefault(); }
    }, cardDisposers);
    listen(document, 'pointerdown', event => {
      if (!panel.hidden && !identity.contains(event.target)) close();
    }, cardDisposers);
    return panel;
  }
  function normalizeComments(comments, includeReplies = true) {
    const seen = new Set();
    const rows = [];
    for (const comment of Array.isArray(comments) ? comments.slice(0, 10) : []) {
      const id = text(comment?.id);
      const body = text(comment?.text);
      if (!id || !body || seen.has(id)) continue;
      seen.add(id);
      const publishedAt = text(comment.publishedAt);
      rows.push({ id, text: body, authorName: text(comment.authorName), href: safeFeedUrl(comment.href),
        publishedAt: Number.isFinite(Date.parse(publishedAt)) ? publishedAt : '',
        replies: includeReplies ? normalizeComments(comment.replies, false) : [],
      });
    }
    return rows;
  }
  function fetchComments(item) {
    const cached = commentCache.get(item.id);
    if (cached && Date.now() - cached.cachedAt < 60000) return Promise.resolve(cached.result);
    commentCache.delete(item.id);
    if (commentLoads.has(item.id)) return commentLoads.get(item.id);
    const pending = Promise.resolve().then(() => options.onLoadComments(item)).then(result => {
      if (!Array.isArray(result?.comments)) throw new TypeError('Invalid Facebook comments response');
      const normalized = { comments: normalizeComments(result.comments), hasMore: result.hasMore === true || result.comments.length > 10 };
      if (!destroyed) commentCache.set(item.id, { result: normalized, cachedAt: Date.now() });
      return normalized;
    }).finally(() => commentLoads.delete(item.id));
    commentLoads.set(item.id, pending);
    return pending;
  }
  function inlineComments(item, toggle) {
    const region = element('section', 'cf-comments');
    const regionId = `cf-comments-${++commentRegionSequence}`;
    region.id = regionId;
    region.hidden = true;
    region.setAttribute('aria-label', 'Facebook comments');
    toggle.setAttribute('aria-controls', regionId);
    toggle.setAttribute('aria-expanded', 'false');
    toggle.setAttribute('aria-label', 'Show Facebook comments');
    let active = true;
    let expanded = false;
    let generation = 0;
    const content = element('div', 'cf-comments-content');
    const feedback = element('p', 'cf-comments-feedback');
    feedback.setAttribute('role', 'status');
    feedback.setAttribute('aria-live', 'polite');
    const originalHref = item.facebookComments.href || item.source.href;
    region.append(element('h4', 'cf-comments-heading', 'Facebook comments'), feedback, content);
    if (originalHref) {
      const original = link('View all on Facebook', originalHref, 'cf-comments-original');
      original.target = '_blank';
      original.rel = 'noopener noreferrer';
      region.append(original);
    }
    const localDisposers = [];
    cardDisposers.push(() => {
      active = false;
      generation++;
      for (const dispose of localDisposers.splice(0)) dispose();
    });
    function commentNode(comment, reply = false) {
      const entry = element('article', reply ? 'cf-comment-entry cf-comment-entry--reply' : 'cf-comment-entry');
      const meta = element('div', 'cf-comment-meta');
      if (comment.authorName) meta.append(element('strong', '', comment.authorName));
      if (comment.publishedAt) {
        const date = element('time', '', new Intl.DateTimeFormat(document.documentElement.lang || 'en', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(new Date(comment.publishedAt)));
        date.dateTime = comment.publishedAt;
        meta.append(date);
      }
      if (meta.childNodes.length) entry.append(meta);
      entry.append(element('p', 'cf-comment-text', comment.text));
      if (comment.href) {
        const permalink = link('View comment', comment.href, 'cf-comment-permalink');
        permalink.target = '_blank';
        permalink.rel = 'noopener noreferrer';
        entry.append(permalink);
      }
      if (comment.replies.length) {
        const replyToggle = element('button', 'cf-replies-toggle', 'Show replies');
        replyToggle.type = 'button';
        const replies = element('div', 'cf-comment-replies');
        replies.id = `cf-comments-${++commentRegionSequence}`;
        replies.hidden = true;
        replyToggle.setAttribute('aria-controls', replies.id);
        replyToggle.setAttribute('aria-expanded', 'false');
        for (const child of comment.replies.slice(0, 2)) replies.append(commentNode(child, true));
        if (comment.replies.length > 2) {
          const moreReplies = element('button', 'cf-replies-more', 'Show more replies');
          moreReplies.type = 'button';
          replies.append(moreReplies);
          listen(moreReplies, 'click', () => {
            moreReplies.remove();
            for (const child of comment.replies.slice(2)) replies.append(commentNode(child, true));
          }, localDisposers);
        }
        listen(replyToggle, 'click', () => {
          replies.hidden = !replies.hidden;
          replyToggle.setAttribute('aria-expanded', String(!replies.hidden));
          replyToggle.textContent = replies.hidden ? 'Show replies' : 'Hide replies';
        }, localDisposers);
        entry.append(replyToggle, replies);
      }
      return entry;
    }
    function showComments(result) {
      content.replaceChildren();
      feedback.textContent = result.comments.length ? '' : 'No Facebook comments are available to preview.';
      for (const comment of result.comments.slice(0, 2)) content.append(commentNode(comment));
      if (result.comments.length > 2) {
        const more = element('button', 'cf-comments-more', 'Show more comments');
        more.type = 'button';
        content.append(more);
        listen(more, 'click', () => {
          more.remove();
          for (const comment of result.comments.slice(2)) content.append(commentNode(comment));
        }, localDisposers);
      }
      if (result.hasMore) feedback.textContent = 'More comments are available on Facebook.';
    }
    async function load() {
      const current = ++generation;
      for (const dispose of localDisposers.splice(0)) dispose();
      content.replaceChildren();
      feedback.textContent = 'Loading Facebook comments…';
      region.setAttribute('aria-busy', 'true');
      try {
        const result = await fetchComments(item);
        if (active && expanded && current === generation) showComments(result);
      } catch {
        if (active && expanded && current === generation) {
          feedback.textContent = 'Facebook comments could not be loaded. Try again or open the original post.';
          const retry = element('button', 'cf-comments-retry', 'Try again');
          retry.type = 'button';
          content.append(retry);
          listen(retry, 'click', load, localDisposers);
        }
      } finally {
        if (active && current === generation) region.setAttribute('aria-busy', 'false');
      }
    }
    listen(toggle, 'click', () => {
      expanded = !expanded;
      region.hidden = !expanded;
      toggle.setAttribute('aria-expanded', String(expanded));
      toggle.setAttribute('aria-label', expanded ? 'Hide Facebook comments' : 'Show Facebook comments');
      if (expanded) load();
      else { generation++; region.setAttribute('aria-busy', 'false'); }
    }, cardDisposers);
    return region;
  }
  const root = element('section', social ? 'cf-feed cf-feed--social' : 'cf-feed');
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
  const controls = social ? element('div', 'cf-navigation') : navigation;
  if (social) controls.append(navigation);
  root.append(controls, list, status, sentinel, loadMore, ending);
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
    const infoPanel = postInfo(item, metadata, identity);
    if (item.publishedAt) {
      const time = element('time', '', new Intl.DateTimeFormat(document.documentElement.lang || 'en', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(new Date(item.publishedAt)));
      time.dateTime = item.publishedAt;
      metadata.append(time);
    }
    identity.append(metadata);
    if (infoPanel) identity.append(infoPanel);
    header.append(identity);
    const facebook = item.source.provider.toLowerCase() === 'facebook';
    if (facebook) {
      const badge = item.source.href ? link('', item.source.href, 'cf-provider-badge cf-provider-badge--facebook') : element('span', 'cf-provider-badge cf-provider-badge--facebook');
      badge.setAttribute('aria-label', item.source.href ? 'Open original Facebook post' : 'Facebook');
      badge.title = item.source.href ? 'Open original Facebook post' : 'Facebook';
      if (item.source.href) { badge.target = '_blank'; badge.rel = 'noopener noreferrer'; }
      badge.append(vector('M13.3 24V13.1h3.1l.5-3.6h-3.6V7.2c0-1 .3-1.7 1.8-1.7H17V2.3c-.3 0-1.5-.1-2.8-.1-2.8 0-4.7 1.7-4.7 4.9v2.4H6.3v3.6h3.2V24z', 'cf-facebook-logo'));
      header.append(badge);
    }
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
    const footer = element('footer', 'cf-actions');
    if (item.href) {
      const open = link(item.actionLabel || (item.kind === 'discussion' ? 'Join discussion' : 'Read more'), item.href, 'cf-primary-action');
      if (options.onOpen) listen(open, 'click', event => options.onOpen(item, event), cardDisposers);
      footer.append(open);
    }
    if (item.discussionHref && item.discussionHref !== item.href) footer.append(link('Join discussion', item.discussionHref, 'cf-discussion-action'));
    if (footer.childNodes.length) article.append(footer);
    const interactions = element('div', 'cf-interactions');
    interactions.setAttribute('role', 'group');
    interactions.setAttribute('aria-label', `Actions for ${item.title || 'post'}`);
    const likeHref = facebook ? item.source.href : item.likeHref;
    const like = interaction('Like', likeHref, 'M7 10v11H3V10h4Zm0 0 5-8c2 0 3 1 2 4l-1 4h6c1.5 0 2 1 1.7 2.5l-1.5 7c-.2 1-1 1.5-2 1.5H7', 'cf-like');
    like.setAttribute('aria-label', item.likeLabel || 'Like');
    if (item.likeLabel) like.title = item.likeLabel;
    if (facebook && likeHref) { like.target = '_blank'; like.rel = 'noopener noreferrer'; }
    if (!likeHref && options.onLike && !facebook) {
      const reactionKey = item.reactionKey ? `key:${item.reactionKey}` : `item:${item.id}`;
      if (!mountedLikes.has(reactionKey)) mountedLikes.set(reactionKey, new Set());
      const mounted = mountedLikes.get(reactionKey);
      mounted.add(like);
      cardDisposers.push(() => {
        mounted.delete(like);
        if (!mounted.size) mountedLikes.delete(reactionKey);
      });
      syncReaction(reactionKey);
      listen(like, 'click', async () => {
        if (destroyed || pendingReactions.has(reactionKey)) return;
        pendingReactions.add(reactionKey);
        syncReaction(reactionKey);
        try {
          const result = await options.onLike(item);
          if (!destroyed && typeof result?.liked === 'boolean') {
            confirmedReactions.set(reactionKey, result.liked);
            syncReaction(reactionKey);
            announce(text(result.message) || (result.liked ? 'Like added.' : 'Like removed.'));
          }
        }
        catch (error) { announce(text(error?.message) || 'The like could not be updated. Please try again.'); }
        finally { pendingReactions.delete(reactionKey); syncReaction(reactionKey); }
      }, cardDisposers);
    } else if (!likeHref) {
      like.disabled = true;
      like.title = 'Likes are unavailable for this item.';
    }
    if (facebook && likeHref) like.title = 'Like on the original Facebook post';
    const canLoadComments = facebook && item.facebookComments.status === 'available' && typeof options.onLoadComments === 'function';
    const commentHref = canLoadComments ? '' : facebook ? item.facebookComments.href || item.source.href : item.commentHref || item.discussionHref || item.href;
    const comment = interaction('Comment', commentHref, 'M21 11.5a8.4 8.4 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.4 8.4 0 0 1-3.8-.9L3 21l1.9-5.7a8.4 8.4 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.4 8.4 0 0 1 3.8-.9h.5a8.5 8.5 0 0 1 8 8v.5Z', 'cf-comment');
    if (facebook && commentHref) { comment.target = '_blank'; comment.rel = 'noopener noreferrer'; comment.title = 'Comment on the original Facebook post'; }
    const commentsRegion = canLoadComments ? inlineComments(item, comment) : null;
    if (!commentHref && !canLoadComments) { comment.disabled = true; comment.title = 'Comments are unavailable for this item.'; }
    const shareButton = interaction('Share', '', 'm15 3 7 7-7 7v-4C8 13 4 16 2 21c0-9 4-14 13-14V3Z', 'cf-share');
    shareButton.setAttribute('aria-label', `Share ${item.title || 'post'}`);
    if (item.href || item.source.href) listen(shareButton, 'click', () => share(item), cardDisposers);
    else { shareButton.disabled = true; shareButton.title = 'No share link is available for this item.'; }
    interactions.append(like, comment, shareButton);
    article.append(interactions);
    if (commentsRegion) article.append(commentsRegion);
    return article;
  }
  function updateEnding(filtered) {
    const finished = visibleCount >= filtered.length;
    loadMore.hidden = finished;
    ending.hidden = !finished;
    ending.textContent = filtered.length ? 'You’re all caught up.' : 'No posts in this view yet.';
  }
  function getState() { return social ? { filter: selected, visibleCount, order, source } : { filter: selected, visibleCount }; }
  function filteredItems() {
    const scoped = items.filter(item => source === 'all' || (item.source.provider.toLowerCase() === 'facebook' ? source === 'facebook' : source === 'native'));
    return filterFeedItems(order === 'latest' ? sortFeedItems(scoped) : scoped, selected);
  }
  function appendBatch(count = pageSize) {
    if (destroyed || loading) return;
    const filtered = filteredItems();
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
    const filtered = filteredItems();
    updateEnding(filtered);
    const count = Number.isFinite(requestedCount) ? Math.max(pageSize, Math.floor(requestedCount)) : pageSize;
    appendBatch(count);
    if (!filtered.length) {
      announce('No posts in this view yet.');
      options.onStateChange?.(getState());
    }
  }
  const socialFilters = [
    { id: 'highlights', label: 'Highlights', filter: 'all', order: 'provided' },
    { id: 'latest', label: 'Latest', filter: 'all', order: 'latest' },
    { id: 'photos', label: 'Photos', filter: 'photos' },
    { id: 'discussions', label: 'Discussions', filter: 'discussions' },
  ];
  const configured = social ? socialFilters : Array.isArray(options.filters) && options.filters.length ? options.filters : defaultFilters;
  const buttons = [];
  const used = new Set();
  for (const filter of configured) {
    if ((!social && !defaultFilters.some(candidate => candidate.id === filter.id)) || used.has(filter.id)) continue;
    used.add(filter.id);
    const button = element('button', 'cf-filter', text(filter.label) || filter.id);
    button.type = 'button';
    button.dataset.filter = filter.id;
    button.dataset.feedFilter = social ? filter.filter : filter.id;
    if (filter.order) button.dataset.order = filter.order;
    buttons.push(button);
    navigation.append(button);
    listen(button, 'click', () => {
      selected = social ? filter.filter : filter.id;
      if (social && filter.order) order = filter.order;
      for (const candidate of buttons) candidate.setAttribute('aria-pressed', String(candidate === button));
      reset();
    });
  }
  selected = buttons[0]?.dataset.feedFilter || 'all';
  if (buttons.some(button => button.dataset.feedFilter === options.initialState?.filter)) selected = options.initialState.filter;
  for (const button of buttons) button.setAttribute('aria-pressed', String(button.dataset.feedFilter === selected && (!social || !button.dataset.order || button.dataset.order === order)));
  if (social) {
    const sourceSelect = element('select', 'cf-source-select');
    sourceSelect.setAttribute('aria-label', 'Feed source');
    for (const [value, label] of [['all', 'All sources'], ['facebook', 'Facebook'], ['native', 'Shooters Hub']]) {
      const option = element('option', '', label);
      option.value = value;
      sourceSelect.append(option);
    }
    sourceSelect.value = source;
    listen(sourceSelect, 'change', () => {
      source = ['all', 'facebook', 'native'].includes(sourceSelect.value) ? sourceSelect.value : 'all';
      reset();
    });
    controls.append(sourceSelect);
  }
  listen(loadMore, 'click', () => appendBatch());
  reset(options.initialState?.visibleCount);
  const observer = window.IntersectionObserver ? new window.IntersectionObserver(entries => {
    if (entries.some(entry => entry.isIntersecting)) appendBatch();
  }, { rootMargin: '220px' }) : null;
  observer?.observe(sentinel);
  return {
    getState,
    setItems(nextItems) { if (!destroyed) { items = normalizeFeedItems(nextItems, 'provided'); reset(visibleCount); } },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      observer?.disconnect();
      for (const dispose of [...disposers.splice(0), ...cardDisposers.splice(0)]) dispose();
      confirmedReactions.clear();
      pendingReactions.clear();
      commentCache.clear();
      commentLoads.clear();
      root.remove();
    },
  };
}
