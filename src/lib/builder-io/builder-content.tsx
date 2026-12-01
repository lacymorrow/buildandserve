"use client";
import dynamic from "next/dynamic";

/**
 * Lazy entry point for Builder.io's React renderer.
 *
 * `@builder.io/react` and the SDK it pulls in are ~223 KB. The unified CMS
 * catch-all serves every unclaimed URL, so importing the renderer from that
 * server page put those 223 KB in the route's initial script set on every
 * Payload-sourced page and every 404 (LAC-2372).
 *
 * Routing the import through a client module instead means the heavy chunk is
 * fetched when this component renders, not when the route loads. SSR stays on,
 * so Builder content is still in the server HTML for crawlers; measured on
 * /builder, the markup carries the Builder blocks and only then is the chunk
 * requested.
 *
 * `next/dynamic` must be called from a client module for this to work. Calling
 * it in the server page keeps the chunk in the route's initial set, which is
 * the behaviour this file exists to avoid.
 */
export const RenderBuilderContent = dynamic(() =>
  import("./builder-io").then((mod) => mod.RenderBuilderContent)
);
