/** The browser's address bar. The offline preview replaces this file, because it has no real addresses. */
export const address = {
  path: () => location.pathname,
  search: () => location.search,
  tab: () => location.hash.slice(1),
  setTab: (t: string) => history.replaceState(null, '', `#${t}`),
  go: (to: string, replace: boolean) => history[replace ? 'replaceState' : 'pushState'](null, '', to),
};
