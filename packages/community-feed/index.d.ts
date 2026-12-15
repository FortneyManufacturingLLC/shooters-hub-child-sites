export type FeedKind = 'gallery' | 'update' | 'result' | 'rules' | 'event' | 'discussion' | 'sponsor';
export type FeedFilterId = 'all' | 'photos' | 'discussions' | 'updates';
export interface FeedItem {
  id: string;
  kind: FeedKind;
  source: { name: string; label?: string; href?: string; icon?: string; provider?: string; info?: string };
  author?: { name: string; avatar?: string };
  publishedAt?: string;
  title?: string;
  body?: string;
  images?: Array<{ src: string; alt: string }>;
  href?: string;
  actionLabel?: string;
  discussionHref?: string;
  likeHref?: string;
  likeLabel?: string;
  /** Shared identity for cards that react to the same canonical conversation or post. */
  reactionKey?: string;
  facebookComments?: { status: 'available' | 'not-connected' | 'unsupported'; href: string };
  commentHref?: string;
  metrics?: Array<{ label: string; value: string | number }>;
  changes?: Array<{ label: string; before?: string; after?: string }>;
  status?: string;
  context?: string;
  factNote?: string;
}
export interface NormalizedFeedItem extends Omit<FeedItem, 'author' | 'images' | 'metrics' | 'changes'> {
  author: { name: string; avatar: string };
  images: Array<{ src: string; alt: string }>;
  metrics: Array<{ label: string; value: string }>;
  changes: Array<{ label: string; before: string; after: string }>;
}
export interface FeedOptions {
  items?: FeedItem[];
  filters?: Array<{ id: FeedFilterId; label: string }>;
  pageSize?: number;
  order?: 'latest' | 'provided';
  navigation?: 'social';
  initialState?: Partial<FeedState>;
  onStateChange?: (state: FeedState) => void;
  onShare?: (item: NormalizedFeedItem, data: { title: string; url: string }) => void | Promise<void>;
  /** Performs the host's authorized like operation. Facebook actions use the original post link. */
  onLike?: (item: NormalizedFeedItem) => { liked: boolean; message?: string } | Promise<{ liked: boolean; message?: string }>;
  onLoadComments?: (item: NormalizedFeedItem) => Promise<{ comments: FacebookComment[]; hasMore?: boolean }>;
  /** Called before native link navigation. Call event.preventDefault() to own navigation. */
  onOpen?: (item: NormalizedFeedItem, event: MouseEvent) => void;
}
export interface FacebookComment {
  id: string;
  text: string;
  authorName?: string;
  publishedAt?: string;
  href?: string;
  replies?: FacebookComment[];
}
export interface FeedState {
  filter: FeedFilterId;
  visibleCount: number;
  /** Included in social navigation snapshots. */
  order?: 'latest' | 'provided';
  source?: 'all' | 'facebook' | 'native';
}
export function safeFeedUrl(value: unknown): string;
export function normalizeFeedItems(items?: FeedItem[], order?: 'latest' | 'provided'): NormalizedFeedItem[];
export function sortFeedItems<T extends Pick<FeedItem, 'id' | 'publishedAt'>>(items: T[]): T[];
export function filterFeedItems<T extends NormalizedFeedItem>(items: T[], filter?: FeedFilterId): T[];
export function createCommunityFeed(host: HTMLElement, options?: FeedOptions): {
  getState(): FeedState;
  setItems(items: FeedItem[]): void;
  destroy(): void;
};
