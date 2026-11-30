import type { Query } from "@opfs-lsm/docstore";
import { SORT_FIELDS, type Filter, type Issue } from "./model.ts";
import type { Store } from "./store.ts";

export const PAGE = 50;

type Issues = Store["issues"];

/** The issues `filter` lets through. A search keeps the titles where each word of the query lies inside a word. */
const matching = (issues: Issues, { status, priority, q }: Filter) =>
  issues.where({
    status: status.length > 0 ? status : undefined,
    priority: priority.length > 0 ? priority : undefined,
    title: { match: q },
  });

/** Page `page` of the list under `filter`: `PAGE` rows, fewer at its end. */
export function pageOf(issues: Issues, filter: Filter, page: number): Query<Issue> {
  let list = matching(issues, filter);
  for (const field of SORT_FIELDS[filter.sort]) list = list.orderBy(field, filter.dir);
  return list.offset(page * PAGE).limit(PAGE);
}

/** The list under `filter`, whose `count()` is its total. */
export const totalOf = (issues: Issues, filter: Filter): Query<Issue> => matching(issues, filter);

/** The issue `id`, as a list of one, or none once it is deleted. */
export const issueOf = (issues: Issues, id: string): Query<Issue> => issues.where({ id });

/** One issue, or none when the database holds no issue. */
export const anyIssue = (issues: Issues): Query<Issue> => issues.where({}).limit(1);
