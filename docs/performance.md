---
tags:
  - cli
---

# Performance

`wrapido` is network-bound: a CPU profile of a typical command (`wp/v2 posts list`) spent 93% of its time idle, waiting on the site. Making it faster means sending fewer and smaller requests. Faster code makes little difference.

This page records how the current behaviour was measured and tuned. The work was done as repeated **measure → change one thing → re-measure** cycles against a real site, <https://www.spacedmonkey.com/>, using only read-only commands. Every cycle had to leave the output byte-for-byte identical, and the cycles stopped once no quick win was left.

## How to measure

```sh
npm run build
npm run perf -- --url=https://example.com --snapshots=/tmp/before    # on the old build
npm run perf -- --url=https://example.com --compare=/tmp/before      # on the new build
npm run perf:generate -- --latency=150                               # generate, against the test fixture
```

`npm run perf` runs a fixed suite of read-only commands five times each. Each command runs **cold** (a fresh config and cache directory) and **warm** (sharing one), and the script reports median and minimum wall time and the number of HTTP requests. `--compare` checks each command's stdout against an earlier `--snapshots` run. It masks the random ids WordPress's image block renders into post content, and a failed run against a flaky site is retried. `--cli=<path>` profiles another build, such as `main`.

`npm run perf:generate` runs `generate` against the integration test fixture with injected per-request latency, because a real site can't take throwaway content. It compares stdout and stderr with the same flags.

## Results

Node 20.11.1, medians of 5 runs, in milliseconds, with request counts in brackets. The baseline column is `main` before this work. The final column is a warm run after all three cycles.

| Command                                   | Baseline    | Final, cold | Final, warm |
| ----------------------------------------- | ----------- | ----------- | ----------- |
| `wrapido` (namespaces)                    | 629 (2 req) | 882 (2 req) | **113** (0) |
| `wrapido wp/v2` (routes)                  | 580 (2)     | 644 (2)     | **140** (0) |
| `wrapido wp/v2 posts` (introspect)        | 895 (3)     | 869 (3)     | **116** (0) |
| `wp/v2 posts --help`                      | 915 (3)     | 893 (3)     | **116** (0) |
| `help wp/v2 posts list`                   | 1072 (3)    | 811 (3)     | **115** (0) |
| `posts list --per_page=5`                 | 1460 (4)    | 1184 (4)    | **693** (1) |
| `posts list --per_page=5 --format=json`   | 1292 (4)    | 1378 (4)    | **709** (1) |
| `posts get 711`                           | 981 (3)     | 1069 (3)    | **493** (1) |
| `posts exists 711`                        | 1116 (3)    | 1252 (3)    | **521** (1) |
| `posts list --format=ids`                 | 1341 (4)    | 1109 (4)    | **503** (1) |
| `posts list --per_page=-1 --format=ids`   | 2397 (4)    | 1131 (4)    | **476** (1) |
| `posts list --per_page=-1 --format=count` | 2187 (4)    | 1028 (4)    | **448** (1) |

Cold runs make the same requests as before, and live-site latency varies by a few hundred milliseconds between runs. The final cold numbers differ from the baseline only through cycle 2's smaller responses.

`generate`, measured on the fixture with 150 ms of latency per request. It sends the same requests as before, and its stdout and stderr are byte-identical:

| Scenario                     | Baseline | Final |
| ---------------------------- | -------- | ----- |
| `--count=10`, batched        | 2506     | 1423  |
| `--count=30`, batched        | 5728     | 2259  |
| `--count=30`, no `/batch/v1` | 9799     | 9850  |

## The cycles

### Cycle 0: baseline

-   Every command made the same serial lookups before its own request: `HEAD /` (100–480 ms), the root index (`GET /wp-json/`, **545 KB**, 48 KB gzipped, 280–650 ms) and the route's `OPTIONS` schema (37 KB, 230–290 ms).
-   The index sends no `ETag` or `Last-Modified`, so it can only be cached for a fixed time.
-   `--format=ids` and `count` downloaded whole posts: a 100-post page is 911 KB, 3.9 s cold. With `_fields=id` it is 144 bytes, 0.23 s.
-   A batched `generate` followed each created item's `Location` with one sequential `GET`, so `--count=30` with batching was no faster than without it.
-   Pure code (route matching on the 633-route index, parsing it, formatting 100 rows) took between 0.07 and 45 ms. None of it was worth optimising.

### Cycle 1: lookup cache

The REST API root, the index and each route's schema are [cached on disk for 24 hours](caching.md), per site and per user. A warm metadata command makes no requests at all, and a data command makes one. Route introspection and help went from about 0.9 s to about 0.12 s, and `list` from about 1.4 s to about 0.7 s. All 14 snapshots were identical.

### Cycle 2: `_fields=id` for id-only output

`list --format=ids` and `--format=count` (without `--fields`/`--field`, on routes that aren't slug-keyed) now ask the API for `_fields=id`. Warm `--per_page=-1 --format=ids` went from 1390 to 476 ms, `--format=count` from 1631 to 448 ms, and `--format=ids` from 865 to 503 ms. Output was identical.

### Cycle 3: concurrent follow-ups in a batched `generate`

A batch's `Location` follow-ups run 5 at a time, and their warnings and progress are still printed item by item in the original order. Batched `--count=30` went from 5.7 s to 2.3 s. The non-batch path stays serial: overlapping it could print its error-recovery notes out of order.

### Stop: what's left

A warm run is now Node startup plus loading `wrapido` (about 110 ms; bare `node` is about 20 ms) plus the command's own request. These remaining candidates were measured and fell below the stop threshold (under 50 ms, or under 5%):

| Candidate                                                                          | Measured saving                        |
| ---------------------------------------------------------------------------------- | -------------------------------------- |
| Lazy-load output-only dependencies (`yaml`, `table`, `json-2-csv`, `cli-progress`) | about 14 ms, and less for table output |
| Node's module compile cache (`module.enableCompileCache`, Node 22+)                | 4–10 ms                                |
| Async key derivation for the credential store (`pbkdf2Sync`)                       | 9 ms or less                           |
| Reading the 545 KB cached index                                                    | about 9 ms in total                    |
| Worker threads                                                                     | none: the work is network-bound        |

Two other ideas were rejected because they would change what `wrapido` sends or prints:

-   Fetching the route schema speculatively in parallel with a cold index.
-   Skipping `generate`'s `Location` follow-up when only ids are printed.
