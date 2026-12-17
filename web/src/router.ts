import { useEffect, useState } from "react";

// Minimal client router: two routes are not worth a dependency.

export type Route = { name: "home" } | { name: "project"; id: string };

function parse(pathname: string): Route {
  const m = pathname.match(/^\/project\/([\w-]+)\/?$/);
  return m ? { name: "project", id: m[1]! } : { name: "home" };
}

export function navigate(path: string) {
  if (location.pathname === path) return;
  history.pushState(null, "", path);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

export function useRoute(): Route {
  const [route, setRoute] = useState(() => parse(location.pathname));
  useEffect(() => {
    const onPop = () => setRoute(parse(location.pathname));
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  return route;
}
