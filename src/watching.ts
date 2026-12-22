import type { Store, StoreChange, Subscription } from '../../application';

const AGAIN_MS = 2000;

// Watches the store under the prefix until left. Frontier does not tell what was written while a connection was
// down, so a watch lost that way is opened again two seconds on and `missed` is called, to read again what the
// watch tells of. One lost for good, as one refused, is left.
export function watchStore(store: Pick<Store, 'watch'>, prefix: string, changed: (change: StoreChange) => void, missed: () => void): Subscription {
  let left = false;
  let watching: Subscription | null = null;
  let again: ReturnType<typeof setTimeout> | undefined;
  const open = (after: boolean): void => {
    const opened = store.watch(prefix, changed);
    watching = opened;
    opened.onLost?.((failure) => {
      if (left || watching !== opened || !failure.retriable) return;
      watching = null;
      again = setTimeout(() => open(true), AGAIN_MS);
    });
    if (after) missed();
  };
  open(false);
  return {
    unsubscribe: () => {
      left = true;
      clearTimeout(again);
      watching?.unsubscribe();
    },
  };
}
