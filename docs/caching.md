---
tags:
  - config
  - cli
---

# Caching

Before running a command against a site, `wrapido` needs three things that rarely change. It finds the site's REST API root (a `HEAD` request), reads the root REST index (every route, often hundreds of kilobytes), and introspects the route's schema (an `OPTIONS` request). Without a cache, every command makes these serial round trips again before its own request.

`wrapido` keeps them in a small on-disk **lookup cache** for **24 hours**. A warm command makes only the request it is actually about. Against a real site this took route help and introspection from about 0.9 s to about 0.12 s, and a `list` from about 1.4 s to about 0.7 s. The cycle-by-cycle measurements are in [Performance](performance.md).

Only route metadata is cached. Your data (posts, users, settings…) is always fetched live, and credentials are never written to the cache.

## What's cached, and where

| Entry       | What                                                  | Keyed by                                        |
| ----------- | ----------------------------------------------------- | ----------------------------------------------- |
| `discovery` | The site URL → REST API root lookup                   | Site URL                                        |
| `index`     | The site's root REST index (namespaces, routes, args) | REST API root + **who you're authenticated as** |
| `schema`    | One route's `OPTIONS` schema                          | Route URL + **who you're authenticated as**     |

A site can register routes or arguments only for some users, so the index and schemas are cached per user. The user is identified by the username (or a digest of the OAuth2 token), and that identity is hashed before it is stored. Basic-auth entries are keyed by username only, so a run with a wrong password reuses that user's cached route data. This is harmless, because the data request itself still fails authentication.

The cache lives in `~/.wrapido/cache/`, next to the [config store](configuration.md), or in `cache/` under `WRAPIDO_CONFIG_DIR` when that is set. Set `WRAPIDO_CACHE_DIR` to put it anywhere else. Files are readable by their owner only (`0600`, in a `0700` directory). Each entry is written atomically, so several `wrapido` processes can share the cache safely.

## Clearing it

```sh
wrapido cache list                          # every entry: site, REST API root, kind, age, size
wrapido cache clear                         # everything
wrapido cache clear https://example.com     # one site (its URL or its REST API root)
wrapido --url=https://example.com cache clear   # the same, via --url
```

`cache list` supports `--format=json|yaml|csv`, and agent mode prints JSON. `cache clear` prints `Success: cleared N cache entries.`, or `{"cleared":N}` under `--format=json` or agent mode. A bare `cache clear` never falls back to your saved default URL. It clears everything.

## Skipping it

-   `--no-cache` on any command reads nothing from the cache. It still stores what it fetched, so it doubles as "refresh this site's cache".
-   `cache: false` in a [YAML config file](configuration.md#yaml-config-files) turns cache reads off by default.

## Keeping it correct

You shouldn't normally need to clear the cache by hand.

-   Entries expire after 24 hours.
-   If a command fails in a way stale route data could explain, `wrapido` drops that site's cache and runs the command once more against fresh data. That covers an unknown route or namespace, a field failing the route's schema, a `rest_no_route`, `rest_invalid_param` or `rest_missing_callback_param` response, or a cached API root that stopped answering. The retry only happens when the failed attempt sent nothing that could have changed the site and printed nothing yet. Otherwise the error is shown and the cache is cleared for next time. Ordinary errors, such as an id that doesn't exist, are left alone.
-   `generate` always fetches the route's schema fresh, because it builds values for required fields from it. Runs that might batch (`generate`, several ids) also read the index fresh, for the site's current `/batch/v1` limits.
-   Creating, updating or deleting through `wp/v2/plugins` or `wp/v2/themes` (installing or activating plugins and themes changes the site's routes) clears that site's cache.
-   `wrapido auth … login` and `add` cache the site's index for the new credential, so your first command after logging in is already fast. `--skip-verify` skips this, since it makes no requests. `wrapido auth … remove` clears the site's cache.

Output that only lists route data (`wrapido`, `wrapido <namespace>`, help pages) can show routes up to 24 hours old if the site changed since they were cached. Changed a site's plugins outside `wrapido`, for example in wp-admin, and want the new routes straight away? Run `wrapido cache clear <url>`, or pass `--no-cache` once.

`cache` is a reserved first word, like `config` and `auth`: a site namespace literally named `cache` can't be addressed as `wrapido cache …`.
