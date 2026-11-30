import { createFileRoute } from "@tanstack/solid-router";
import { ListScreen } from "../../ui/list.tsx";

export const Route = createFileRoute("/_app/")({ ssr: false, component: ListScreen });
