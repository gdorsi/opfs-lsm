---
"@opfs-lsm/docstore": minor
---

A collection has `where` and `orderBy`, which build a query that says what to read and leaves the index to docstore: `todos.where({ done: false, tags: "home" }).orderBy("createdAt", "desc").limit(50).docs()`. A condition is a value, a list of values, a range of one type (`gt`, `gte`, `lt`, `lte`), or `match` for the words of a string field. On an array field a value matches an element, and `null` matches a field that is `null` or missing. A query is immutable, and has `limit`, `offset`, `docs`, `first`, `count` and `explain`, which shows the index `docs` and `count` each read. It reads through the declared index that suits it, filters what the index cannot decide, and sorts when no index yields the order. An index also serves a query that gives no value to one of its first fields, when that field holds few values. On one collection handle, a count starts after the documents asked with it.

The type of an index-addressed query, `Query<T, Ix>`, is now `IndexQuery<T, Ix>`. `Query<T>` is the new query.
