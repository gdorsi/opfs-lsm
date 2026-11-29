import { createFileRoute, redirect } from "@tanstack/solid-router";

export const Route = createFileRoute("/issues")({
  ssr: false,
  beforeLoad: () => {
    throw redirect({ href: `/${location.search}` });
  },
});
