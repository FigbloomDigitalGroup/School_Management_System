import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";

/**
 * What a page shows (a tab, its filters, a period), kept in the address so that a reload, the way back and a link from another page show the same.
 *
 * It is held here, so a field shows what is chosen or typed at once, and is written to the address after it: the router applies an address a moment
 * later, and a date bound to the address is wiped while it is being typed. An address that comes from elsewhere (the menu, another page's link) is
 * read again. `read` and `write` are each other's inverse; they are the page's own, and pure, so they are tested without a browser.
 */
export function useAddressState<T>(read: (params: URLSearchParams) => T, write: (value: T) => URLSearchParams): [T, (next: T) => void] {
  const [params, setParams] = useSearchParams();
  const address = params.toString();
  const [value, setValue] = useState<T>(() => read(params));
  // the addresses written here that the router has not shown yet, oldest first: seeing one again is no news
  const written = useRef<string[]>([]);
  const reader = useRef(read);
  reader.current = read;

  useEffect(() => {
    const own = written.current.indexOf(address);
    if (own >= 0) { written.current.splice(0, own + 1); return; }
    written.current = [];
    setValue(reader.current(new URLSearchParams(address)));
  }, [address]);

  const show = (next: T) => {
    setValue(next);
    const to = write(next);
    if (to.toString() === (written.current[written.current.length - 1] ?? address)) return;
    written.current.push(to.toString());
    setParams(to, { replace: true });
  };
  return [value, show];
}
