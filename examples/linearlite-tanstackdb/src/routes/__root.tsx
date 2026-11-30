import { HeadContent, Scripts, createRootRoute } from "@tanstack/solid-router";
import type { ParentProps } from "solid-js";
import appCss from "../ui/app.css?url";

export const Route = createRootRoute({
  head: () => ({
    meta: [{ charSet: "utf-8" }, { name: "viewport", content: "width=device-width, initial-scale=1" }, { title: "LinearLite" }],
    links: [{ rel: "stylesheet", href: appCss }],
  }),
  shellComponent: Shell,
});

function Shell(props: ParentProps) {
  return (
    <html lang="en">
      <head>
        <HeadContent />
      </head>
      <body>
        {props.children}
        <Scripts />
      </body>
    </html>
  );
}
