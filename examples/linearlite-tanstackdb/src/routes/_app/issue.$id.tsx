import { createFileRoute } from "@tanstack/solid-router";
import { DetailScreen } from "../../ui/detail.tsx";

export const Route = createFileRoute("/_app/issue/$id")({
  ssr: false,
  component: () => {
    const params = Route.useParams();
    return <DetailScreen id={params().id} />;
  },
});
