import { useEffect, useState, type ComponentType } from 'react';

/** When the page was last reloaded because a page's code couldn't be had. */
const TRIED = 'paintaround-reloaded';

/**
 * A page whose code is a file of its own. Until it's there nothing shows; once it is (`load`, ahead of time), the
 * page is there in the same frame. (React.lazy always takes one more, which a dive's landing shows.)
 */
export function later<P extends object>(load: () => Promise<{ default: ComponentType<P> }>): ComponentType<P> & { load(): Promise<void> } {
  let Page: ComponentType<P> | undefined, coming: Promise<void> | undefined;
  const get = () => (coming ??= load().then((file) => { Page = file.default; }, (e: unknown) => { coming = undefined; throw e; }));
  function Later(props: P) {
    const [, shown] = useState(!!Page);
    useEffect(() => {
      let again: ReturnType<typeof setTimeout> | undefined;
      if (!Page) void get().then(() => shown(true), () => {
        // the site has been updated since this tab was opened, and its old files are gone (or the line is down:
        // not over and over)
        const lately = Date.now() - Number(sessionStorage.getItem(TRIED)) < 30_000;
        again = setTimeout(() => {
          sessionStorage.setItem(TRIED, String(Date.now()));
          location.reload();
        }, lately ? 10_000 : 0);
      });
      return () => clearTimeout(again);
    }, []);
    return Page ? <Page {...props} /> : null;
  }
  return Object.assign(Later, { load: get });
}
