# Simulator tuning harness

`scripts/tuning/harness.ts` measures simulator speed and proves a change computes exactly what its base computes.
A performance-tuning run uses it to try many small changes and keep only the ones that are faster and exact.
Its `score` command is the evaluator of an automated hill climb: it prints one number, or fails.
It is separate from the older lane loop in `test/tuning/`, which is unchanged.

After `npm ci`, run a command from the repository root, or by its full path from anywhere:

```sh
npm run tune -- <command> [options]
node --disable-sigusr1 <checkout>/scripts/tuning/harness.ts <command> [options]
```

The harness refuses to start without `--disable-sigusr1`: that signal opens Node's debugger, through which another
process of the same user could run code inside the harness.

## The shared store

Every command reads and writes one directory, the store. Give it with `--store <dir>` or the `ANTWARS_TUNING_STORE`
environment variable. Every participant in a run must use the same store. Nothing is written inside the checkout.
The store holds data only: it is read, never imported or run.

**Trust.** The harness trusts processes running as its own operating-system user, and treats every other writer to
the store as untrusted. So:

- The store root must be owned by the user running the harness and not writable by group or others. Every directory
  above it, up to `/`, must be owned by root or that user and either not writable by group or others or sticky (as
  `/tmp` usually is), so no other user can replace the store or anything above it. Links in the store path are
  resolved first, and these rules apply to the real path. The harness creates every directory below the root itself, with
  mode 755, and stops before any read or write if a store directory is a link, is owned by another user, or is
  writable by group or others.
- The one exception is each noise-check session directory, which is created sticky (mode 1777) so other participants
  can add files to it but cannot rename or remove anyone else's. Files there are read only when they are plain files
  owned by the harness's user.
- Every store write goes to a fresh file created in the target directory and is then renamed over the final name.
  Readers never see a partial file, and a write replaces a link at that name rather than writing through it.
- Every store read, and every file a write creates, refuses a symbolic link at the file or at any directory between
  the store root and it. A read takes only a regular file owned by the harness's user; a FIFO or other special file
  is refused without blocking.
- Workers read and write only private files; the harness copies data into and out of the store.
- `regen` prints one SHA-256 per workload set. It names the set's workload, seeds, inputs, saved states and references
  together. Every command that uses a set needs that digest (`--reference-sha256`), and checks each file as it reads it.
- `exact` and `score` always play the candidate afresh.

| Store path | Contents |
| --- | --- |
| `sets/<commit>/scored/` | The workload `score`, `exact`, `time`, `noise` and `profile` use: `set.json`, `scenarios/`, `states/` and `references/`. |
| `sets/<commit>/held-out/` | The same for the held-out workload. Only `--held-out` reads it. |
| `noise/<session>/` | Noise-check arrivals, the admitted list, readiness and each participant's results, in one sticky directory. |
| `runs/`, `profiles/` | Every report, and every CPU profile. |

Commits are any commit-ish of this checkout. `--patch <file> --patch-sha256 <hex>` applies a patch to the candidate's
tree, only when the file has that SHA-256.

## Playing a tree safely

Each command extracts the commits it runs from git objects into a private temporary directory, readable only by its
user, and removes it on exit. Trees are never kept in or run from the store.

`exact`, `time`, `noise` and `score` never load a tree's code into the process that decides anything:

- **The child** (`scripts/tuning/player.ts`) runs the tree. It has an empty environment and Node's permission mode: it
  can read its own tree and nothing else, and cannot write, start a process or start a thread. It can import only the
  tree's own `src`, and `src/sim` only itself. It gets a saved state and inputs, and sends back bytes.
- **No code of the tree runs before those limits are in place.** The child's own files, the player and the module
  resolver loaded before it, come from the evaluator's checkout and are created new in each tree. A tree with a link,
  or anything else but plain files and folders, is refused before it is used.
- **The child has no network where the machine allows that.** Node 24's permission mode does not cover the network, so
  the harness starts each child with `unshare` (Linux, `/usr/bin/unshare`) in a network namespace of its own, which has
  no way out. It tries this once at the start of a run. If it works, a child that cannot be cut off does not start. If
  it does not, as in many containers, children run with the network open, and `score` says so.
- **The child checks what it is about to send.** The simulator's code shares the child's built-in objects, so it could
  replace `JSON.stringify` and leave out a field it added. Each time that code has run, before anything is written, the
  child checks that every built-in object of the language is as it was before the tree loaded, and that the results are
  plain data in every part: no proxies, getters, methods, hidden or symbol keys, or other prototypes. A tree that fails
  is refused.
- **The harness** (`scripts/tuning/isolate.ts`) holds the clock, the references, the comparison and the score. The clock
  starts as it sends the saved state, so nothing can be played ahead of time, and stops at the last byte of the reply.
  The reply holds the whole end state and every tick's events and results, and must hash to the reference, so an early
  or made-up reply fails. While one side is timed, the other is frozen.
- What a child prints never reaches the harness's own output.

Each child has its own process group. The harness ends its children when it finishes or is told to stop. Only a forced
kill (`SIGKILL`) of the harness itself can leave one behind, perhaps frozen: look for `tuning-player.ts` processes.

`regen`, `profile` and `test` run a tree without this split. They judge nothing: use them only on code you have read.

## Workload

`scripts/tuning/workload.ts` lists the scenarios. `regen` plays each one once at the base commit and saves states inside
it. The other commands play short windows from those states, so a run takes minutes, not hours.

- **Real matches, 70% of the score.** Five public matches, replayed from their records with every command their agents
  gave, around the tick with the most ants (about 1,100 to 1,400). Two are on Crossroads, two on Strait, one on Wide
  Plain. `regen` stops if a match no longer replays to its recorded result.
- **No commands, near the ant cap.** Wide Plain, Strait, Four Coves and Four Lanes, each grown from its start with nobody
  giving orders until 90% of the ant cap is alive: 1,844 of 2,048 ants, or 1,383 of 1,536 on Four Lanes.
- **Flyers.** Four colonies on Crossroads raise flyers and are ordered to keep them flying: about 750 in the air.
- **From tick 0.** The first 100 ticks of each match and each run without commands, checked for exactness but not timed.

A grown match uses the configuration the game server builds for a live match on that map. Colonies start at their
default nests, not at places players picked.

**Held out.** `regen` also builds a second set that `score` cannot select: runs with seeds it draws at random, and
the public matches named in `--held-out-matches`. It first reads the seed in every match's record, and never draws or
accepts one that the scored set or another held-out scenario uses. Held-out matches are also kept whole, on both tick
paths. Neither the seeds nor the matches are written in this repository.

Every report lists each window's map, seed, colonies, seats, ants, flyers, airborne flyers, marks, horizon and weight.

## Commands

### `regen --commit <c> --matches <dir> [--held-out-matches <id,…>] [--jobs <n>] [--scenarios …] [--spec <file>]`

Builds both sets at commit `c`, playing everything afresh. Run it at the base commit before anything else.
`--matches` holds the public records the workload names, each saved as `<match id>.json`:

```sh
curl --compressed -o <dir>/<match id>.json https://antwars.ai/matches/<match id>
```

It checks that every window, played from its saved state, ends with the same values as the uninterrupted match, and prints
each set's `referenceSha256`. Keep both. `--spec` replaces the workload with one from a JSON file, for smoke runs.

### `exact --reference <c> --reference-sha256 <hex> (--candidate <c> [--patch …] | --candidate-dir <dir>) [--held-out] [--paths advance,step] [--scenarios …]`

Plays every window on the candidate and compares five streams after every tick:

- the full state
- the events
- the input results
- the recorded and sent spectator message bytes
- what the JSON of the first three cannot show: fields set to `undefined`, -0, NaN and the infinities

Each is a SHA-256 over raw bytes; **nothing is normalised**, so even another order of the fields in the state is a
difference. What a tree keeps outside the state, such as a cache in one of its files, and which
fields share one object, are not compared. It plays both tick paths: `advance` (the live server's) and
`step` (replay verification's). With `--held-out` it also plays the held-out matches whole. The report gives the horizon,
the seeds and, for each run, a match or the first tick and stream that differ. It exits 1 on any difference.

### `time --reference <c> --reference-sha256 <hex> (--candidate … | --candidate-dir <dir>) [--held-out] [--rounds 24]`

Paired timing on one host, with the Node heap flags of `npm start`:

- **Rounds:** each round starts one fresh process per side, warms both up on a window that is not scored, then times
  each window on one side and straight after on the other. The side that goes first alternates.
- **Round gain:** 1 − the weighted geometric mean, over the windows, of candidate time / base time. Positive means
  faster. A window counts by its weight, not by how slow its ticks are.
- **Result:** the median of the rounds' gains, with each window's time per tick on both sides.

The time covers reading the saved state and writing out the end state, equally on both sides, so it slightly
understates a gain. The command fails if a time is not a positive finite number, if a window runs over 10 times faster
or slower than the base, or if one of the base's rounds takes over 3 times its median.

### `noise --base <c> --reference-sha256 <hex> --session <name> --participant <id> [--expect 1] [--wait 600] [--rounds 24]`

Times the base against itself exactly as `time` and `score` do, at least three times. It reports each median, their
range and the **noise bar**: the largest absolute median. A gain within the bar is not a gain. Run it the way the climb
will run `score`, on the same machine and with the same `--rounds`: fewer rounds are quicker but noisier.

**Neither one noise median nor the largest of a few is a safe bar by itself:** they can all land near zero by luck. So the
report's `falseGains` resamples every round it timed and gives:

- `rate`: how often an unchanged candidate would still be scored a gain at that noise bar;
- `suggestedBar`: the smallest half per cent, not below the noise bar, that at most 0.5% of them would reach;
- `suggestedRate`: how often they would reach the suggested bar.

Give `score` the suggested bar, or 0.02 if that is higher. These are estimates from the rounds it had: on a machine
whose load changes, measure again.

To measure noise under a known concurrent load, start several participants with the same `--session` and `--expect <n>`.
Admission closes when all have arrived or after `--wait` seconds. They start together, and each keeps the load up until
all have finished. `--local <n>` starts `n` of them on this host.

### `score --candidate-dir <dir> --reference <c> --reference-sha256 <hex> --noise-bar <fraction> [--rounds 24]`

The hill climb's evaluator. It:

1. takes the editable files below from `<dir>`, and everything else from the base commit;
2. refuses new imports from outside `src/sim` and new uses of clocks, the process and other globals;
3. plays every scored window and compares every stream after every tick, as `exact` does, on both tick paths;
4. times the candidate against the base, as `time` does;
5. prints `NANOCLIMB_SCORE=<n>`: the median paired gain in percent, cut towards zero to whole steps of the noise bar.
   **Higher is better**; the base scores 0.

Just before the number, standard error lists every scored window with its weight, map, colonies, ants, timed ticks and
gain, so whoever reads the score can see what it is made of.

On any difference, refusal or unusable timing it exits 1 and prints nothing on standard output. The reason goes to
standard error, and a full report to the store.

### `profile --commit <c> --reference-sha256 <hex> [--patch …] [--scenario <id>] [--at <tick>] [--ticks <n>] [--top 30]`

CPU-profiles one window's ticks, not start-up, and reports each function's self and inclusive time. Inclusive time
counts each function once per sample, even under recursion. `--commit` must be the base the set was built at.

### `test --commit <c> [--patch …]`

Runs the scoped simulator tests in that tree, listed in `SCOPED_TESTS` in `scripts/tuning/harness.ts`: the simulation
goldens, the advance/step agreement, the grid, combat, four colonies, flyers, and replay and recording tests.

## Running a hill climb

**Files a climb may edit**, all under `src/sim`: `combat.ts`, `flyers.ts`, `forage.ts`, `houseBot.ts`, `lineMarks.ts`,
`localArrival.ts`, `map.ts`, `marks.ts`, `navigation.ts`, `patrol.ts`, `pointSlots.ts`, `softSeparation.ts`, `step.ts`
and `territory.ts`. Edits to anything else, such as config, types, maps, tests or the harness, are never read.

Give [NanoClimb](https://github.com/paradigmxyz/nanoclimb) this evaluator command, with higher as better. It runs in a
clean copy of the candidate, so use full paths to a separate evaluator checkout, never the copy's own scripts:

```sh
flock <lock file> node --disable-sigusr1 <evaluator checkout>/scripts/tuning/harness.ts score --store <store> \
  --reference <base commit> --reference-sha256 <scored digest> --noise-bar 0.02 --candidate-dir "$PWD"
```

- `flock` makes parallel workers take turns, so no two time at once. Set `--eval-timeout` to cover the queue as well as
  the run, which takes about a quarter of an hour: NanoClimb's default of 300 seconds is too short.
- Keep the evaluator checkout, the store and the lock file where the climb's workers cannot write. The digest exposes a
  changed set; it cannot protect the harness's own code.
- Keep `sets/<commit>/held-out/`, its digest and the held-out match ids where the workers cannot read them.

- Raise `--noise-bar` above 0.02 when `noise` suggests a higher bar.

**A winner must be timed again before anything is kept.** Even at a safe bar, a climb that tries hundreds of candidates
will now and then score an unchanged one as a gain, and it keeps exactly those. Run `score` on the winner again, afresh, with
the 2% bar (`--noise-bar 0.02`, or the higher one the climb used). If it does not score above 0 again, it was luck: drop it.

**What a score proves.** The candidate was exact and faster on short windows of the scored workload. It says nothing about
the rest of those matches, other maps or other seeds. After the fresh timing, and before a winner is merged, run on it:

1. `exact --held-out`: held-out windows and whole matches, on both tick paths.
2. `time --held-out`: the gain on matches the climb never saw.
3. `test`.

Then read its diff. No evaluator can rule out code that recognises the evaluator and behaves only there.

**Where to run a climb.** A candidate that got past the import block and the source check could still reach whatever its
process can. `score` says on standard error, and in its report, which case applies:

- `network: blocked`: the candidate's processes cannot open a network connection.
- `network: NOT BLOCKED`: they can. Run the climb only where there is no network.

Either way, **run a climb only where its user can reach no daemon or other privileged socket**, such as a container
daemon's. A Unix socket that is a file is not part of the network, so neither the namespace nor the permission mode
blocks it. A disposable machine or container of its own, with nothing mounted in, does.
