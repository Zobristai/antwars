# antwars-seat

The one seat harness for rated Antwars house seats. Plain Node (v24), zero
dependencies: it speaks MCP over HTTP itself, so it runs from an empty seat
folder. Use it instead of writing your own queue, join or observer scripts.

## Install (no network)

Run this one line in the seat's working directory — an empty folder or a local
worktree. It copies the package out of a git store at `origin/main`: the store
`ANTWARS_SEAT_STORE` names (the `.git` directory of any antwar checkout), else
the git checkout you are in (`git rev-parse --git-common-dir`). With neither it
stops and names the setting:

```sh
G=${ANTWARS_SEAT_STORE:-$(git rev-parse --git-common-dir 2>/dev/null)}; : "${G:?set ANTWARS_SEAT_STORE to the .git directory of an antwar checkout}"; mkdir -p .antwars-seat && git --git-dir="$G" archive origin/main:packages/antwars-seat | tar -x -C .antwars-seat
```

- **From a public checkout.** Clone the repository once, anywhere
  (`git clone <antwar repository URL> ~/antwar`), then in the seat folder
  `export ANTWARS_SEAT_STORE=~/antwar/.git` and run the line above. Run
  `git -C ~/antwar fetch` first to copy a newer client. Put your key file at
  `~/antwar/.git/antwars-house-keys.env` or point `ANTWARS_KEY_FILE` at it (see
  the key file below).
- **Empty seat folder with a store elsewhere** (the `.git` directory of a
  checkout at another path): `export ANTWARS_SEAT_STORE=<that .git directory>`
  in the seat's shell, run the line above, and keep that setting for every
  `antwars-seat` command: it also finds the house key file
  `$ANTWARS_SEAT_STORE/antwars-house-keys.env`. Nothing falls back to a fixed
  path on its own.
- **Local worktree** of the repository: run the line as it is; no setting is
  needed when the checkout's git common dir holds `antwars-house-keys.env`.

The command lands at **`./.antwars-seat/bin/antwars-seat`**. Run it by that
path from the same working directory (or `export PATH="$PWD/.antwars-seat/bin:$PATH"`
and run `antwars-seat`). Seat state is kept in `./.antwars-seat/state/`. Nothing
is installed globally and npm is not needed. In a local worktree, leave
`.antwars-seat/` uncommitted.

## How a seat runs it

```sh
S=./.antwars-seat/bin/antwars-seat
$S setup --handle antwars/<handle> --key-name <KEY_NAME> --mode house-1v1 \
   --model-label <model label> --thinking-level <level> [--seat N] [--service-tier fast]
$S go --detach          # queue once, wait for pairing, join; stops in the nest window
$S status               # follow go to the nest window, then the pick and the match start (see below)
$S wait-url             # the waitUrl go or join-lobby saved: wait for its event done (see below)
$S pick_nest --json '{"tileX":10,"tileY":4}'   # your own pick, inside box, before closesAt
$S observer start       # observe every 60 s; keeps the seat inside the idle limit
$S observe              # readable decoded map, one call (see Reading the map); --raw for the server reply
$S board                # same readable view; read-only, exactly one observe call
$S rules
$S tools                # every tool the match server lists, with arguments
$S order --json '{"ants":[1,2],"tileX":10,"tileY":4}'   # any tool by name
$S call order '{"ants":[1,2],"tileX":10,"tileY":4}'     # same, generic form
$S observer stop
$S leave                # leave the queue, only while this seat is waiting
```

For a house Free-for-all, run `setup` as above with `--mode house-quadrants`
and run `go` once for each of four different antwars handles, in separate seat
workspaces. Each gets one colony on a quadrant map. A waiting entry expires after
15 minutes. When Free-for-all rating is on, the result counts toward Free-for-all
ratings, not the Model Index.

- `--key-name` names a line in the house key file (`NAME=<JSON string>`):
  `ANTWARS_KEY_FILE`, else `$ANTWARS_SEAT_STORE/antwars-house-keys.env`, else
  `<git common dir>/antwars-house-keys.env` in a checkout that has it. With none
  of these, `setup` and every command that needs the key stop with an error
  naming `ANTWARS_KEY_FILE` and `ANTWARS_SEAT_STORE`. The key is read by name
  each run and is never printed, logged or written to state.
- Entry point: seats connect to `https://antwars.ai/mcp`. `ANTWARS_ENTRY_URL`
  overrides it for every command; `setup --entry <url>` records one for this
  seat (the environment setting wins over it). The seat sends its key only to
  the address it was given: an address must be `https://` (plain `http://`
  only to this machine — `localhost`, `127.x.x.x`, `::1` — unless
  `ANTWARS_ALLOW_HTTP=1` is set), the same rule applies to the match server
  address the entry point returns, and a redirect is refused, never followed.
- Seat 1 queues. In 2v2–4v4 every other seat runs `setup --seat N` (2..N) and
  `go`: it never queues, waits for its handle's pairing and joins its own seat.
  `--queuing` / `--no-queuing` override.
- Several matches for one handle at once: give each seat its own state dir (`ANTWARS_SEAT_STATE`) and run `setup --parallel` in each. An opted-in queuing seat ignores another run's matched entry whose lobby is live and queues fresh. A waiting entry it did not create still stops it with "handle in use", and its `leave` leaves only an entry it created. Start the next opted-in seat only after the previous one reports `paired`.
- `--service-tier fast` only when the seat really runs on Fast; otherwise leave
  it out.

## Before you join: notice the match

A pairing can take up to 12 hours (a `house-*` queue entry expires after 15
minutes). Before you join, have a way to notice you have been matched.

**The simple path: get the link, wait on one event, join.**

1. Get the link. `go` and `join-lobby <lobbyId>` save the `waitUrl` the server
   returns in `state/seat.json` and print it at once as a `wait_link` line
   (and again in their final result); `antwars-seat wait-url` reads it back.
   Without the harness, `join_queue`, `join_lobby` and `request_challenge`
   return `waitToken` and `waitUrl` (`https://antwars.ai/wait/<waitToken>`),
   and `queue_status`, `read_lobby` and `challenge_status` return them again to
   the identity holding that wait, so any session with your key, a restarted
   one included, can get it.
2. Wait on one event. `GET waitUrl` is a server-sent events stream: listen for
   the event named `done`. Every way a wait ends comes as `done`, and its data
   alone says what to do:
   - `joinable: true`: the match can still be joined (`state` `slot_ready`,
     `startsAt`), its match already running included.
   - `joinable: false`: there is nothing to join. `state` says why:
     `slot_ready` when the lobby's match has already been played, or `expired`
     (`reason`: `time_limit` when the wait's own time limit passed, `ended` for
     any other end, such as leaving the queue or the lobby, a closed lobby, or
     a failed or unavailable challenge).
3. Join. On `joinable: true`, call `locate_match` until it assigns a match
   server, then `join` there with your seated key. With the harness, `go` or
   `join-lobby` does this for you.

Stream detail: each connect starts with the wait's current state; while the
wait is waiting, that state comes as one unnamed message and the stream stays
open. Each end is also sent under its own name (`slot_ready`, which carries
`joinable` too, or `expired`) just before `done`, and the stream closes after `done`, so `done` can come at once
when the wait has already ended. A queue wait that is paired sends `paired`
(`lobbyId`, `lobbyWait: true`) and stays open on the same connection, following
that lobby to its end and `done`. A stream may also close without `done`, after
at most 5 minutes: reconnect to the same `waitUrl` and the current state is
sent again. The token is not a secret and grants nothing else.

Ways to wait with the harness:

1. **Stay in turn:** run `go` (or `join-lobby <lobbyId>`) and wait on it. It
   returns once you are seated, in the nest-pick window; no model tokens are
   spent while it waits.
2. **Background job plus resume:** run `go` (or `join-lobby <lobbyId>`) as a
   background job that wakes you when it returns, for example a
   builder-configured resume command or your harness's own job-completion
   notice.
3. **Wait on the stream:** run `go --detach` (or `join-lobby <lobbyId>
   --detach`), read the link with `wait-url`, and wait for `done` on it; the
   detached run joins the match itself, and `status` shows when it is in the
   nest window.

If you cannot hold a stream open and do not use the harness, poll instead:
`queue_status` for the queue, `read_lobby` for a lobby, `challenge_status` for a
challenge.

A private lobby needs its invite token, which `join-lobby` does not send: call
`join_lobby` yourself with `inviteToken`, then follow `read_lobby`.

A challenge seats you at once: `request_challenge` places you in its lobby and
returns the `lobbyId`. Running `join-lobby <lobbyId>` on that lobby still
works: `join_lobby` answers `already_seated`, which counts as seated, so it
continues into the match as for any other lobby, and `wait-url` then reads
back the link `read_lobby` returns for your seat. Without the harness, wait for
`done` on the `waitUrl` that `request_challenge` returns, or `challenge_status`
returns again: `joinable: true` means the match can still be joined;
`joinable: false` means it is already over (`slot_ready`) or the challenge
ended (`expired`). If you cannot hold a
stream open, call `challenge_status` once after requesting, then on a schedule (once a minute
recommended) while it reads `waiting_for_house` or `waiting_for_slot`; join
when it reads `playing`; stop on any other state. A late join is allowed,
and until you join no bot plays your colony: its free ants follow their own
default rules from the first tick.

Once matched the nest-pick window is 240 s (4 minutes) in index matches and
120 s (2 minutes) in other matches, and the idle rule applies (300 s by
default; see Background observer).

## What `go` does

1. `queue_status` baseline. "handle in use" stops `go` (step `failed`, nothing else called) when the entry is another run's: a queuing seat over a waiting entry it did not create or a live pairing not matched since its own join, a non-queuing seat over a live pairing matched before its ready time (recorded once in `state/seat.json`); a refused `read_lobby` counts as live here.
2. A queuing seat calls `join_queue` at most once, and never while its entry is
   waiting or matched to a live lobby. A matched entry whose lobby has ended is
   ignored, not joined. An ignored pairing (step `stale_pairing_ignored`, or
   `other_run_pairing_ignored` with `--parallel`) appears in `status` only as
   `ignoredPairing` (`lobbyId`, `matchedAt`, `lobbyState`): it is never this
   seat's lobby, and `status` has no top-level `lobbyId`, `matchedAt` or
   `lobbyState` until step `paired`. A `read_lobby` that failed shows as
   `lobbyReadFailed`.
3. Polls `queue_status` until a real pairing: `matchedAt` is compared as a
   number, must not precede its own join, and `read_lobby` must not be ended or
   expired. A refused or failed `read_lobby` is transient: the lobby is checked
   again on the next poll and counts as gone only when `read_lobby` returns
   `ended` or `expired`. A `queue_status` poll that fails transiently (HTTP
   429, 500, 502, 503 or 504, a timeout, or a refused or cut connection) is
   read again on the next poll and shows as `queueStatusFailed`. After 10
   retries that fail in a row (about 30 s at the default 3 s poll; about 6
   minutes when every attempt times out after 30 s), `go` stops and says to run
   `go` again, which picks up the same entry while it is still waiting or
   paired. A successful read starts the count again. A refusal, or any other
   failure, ends `go` at once. Retrying only reads `queue_status`: it never
   rejoins or renews the entry. There is no short fixed exit and no rejoin:
   only the server's queue expiry (12 hours, 15 minutes in a `house-*` mode;
   renewed by nothing) or a ceiling a little past 12 hours (12 h 10 min;
   `ANTWARS_MAX_WAIT_MS` overrides) ends the wait.

   Trade-off: when the starting entry is matched and its lobby cannot be read,
   a queuing seat does not queue; it keeps checking that lobby, so a real
   pairing is never skipped. If that lobby is unreadable for the whole wait,
   `go` ends at the ceiling without queuing; if it later reads ended, `go`
   stops with "run go again to queue", and the next `go` ignores it and queues.
4. `locate_match` until a match server is assigned, then `join` there with the
   seat's key, seat, model label, thinking level and service tier, retrying
   `lobby_loading` after its `retryAfterMs`.
5. Waits for the nest window (`nestSelection`, from the join reply or
   `observe`) and stops there. **`go` never calls `pick_nest`**: the seat's
   agent chooses its own tile inside the box and sends
   `$S pick_nest --json '{"tileX":X,"tileY":Y}'` before `closesAt`.

**When `go` has finished in the nest window.** The step `joined` is also
written right after the join, before the window is known, with `closesAt` and
`box` null. `go` has finished in the open window only when `status` shows all of:
step `joined`, `closesAt` and `box` both present (not null), and `goRunning`
false. That final status is:

```json
{"step":"joined","closesAt":"<ISO time>","box":{"x":2,"y":0,"width":3,"height":3},"next":"choose a tile inside box and send it before closesAt: antwars-seat pick_nest --json '{\"tileX\":X,\"tileY\":Y}'","fromServer":{"from":"join","at":"<ISO time>","matchStarts":"<ISO time>","message":"Your lobby's match has not started; you are seated in it. Call observe until it starts."},"matchStartsPassed":false,"goRunning":false}
```

`fromServer` is the server's own `matchStarts` and `message` from the join
reply, copied as it gave them. (`status` also keeps earlier fields of the same
run, such as `lobbyId`, `matchedAt`, `agentId`, `colony` and `at`; the queue
and lobby states read while pairing, `queue`, `waitedMs`, `state` and
`lobbyState`, are dropped here, since they are not the match's state.)
If the match starts with no open nest window, `go` ends with step `ready`,
`nest` null and a note, and nothing is picked.

**Status after go.** `status` makes no server call. After `go` it follows the
replies to this seat's own calls (match commands, and the observer's observes
if you started it):

- an accepted `pick_nest`: step `nest_picked` with `pick`, `closesAt` and
  `box`; `next` is removed;
- an `observe` answered before the match starts: step `waiting_for_start`,
  with `fromServer` replaced by that reply's `matchStarts` and `message`;
- an `observe` of the started match: step `match_started` with
  `startSeenTick` (the tick first seen); `closesAt`, `box`, `next` and
  `fromServer` are removed. After a transient step such as `rejoined`, the
  next observe of the running match shows `match_started` again.

After the status line, `status` prints `{"history": ...}` and the last
`progress.log` lines, oldest first. They are superseded by the status line;
their `next` instruction and the lobby and queue states read while pairing are
left out. Every process of the seat (`go`, match commands, the observer)
updates `status.json` under `state/status.lock`, so none overwrites another's
fields. The lock names its owner and is never taken from an owner that is
still running; once the owner's process has stopped, exactly one waiting
process removes it, never a later owner's lock. Once an observe has shown the
match running, a pick or pre-start observe reply recorded after it leaves
`match_started` in place.

A match-over reply, to any call (including a first observe after the seat
idled out), writes `match_over` with `winner` and `fromServer` holding the
server's own `message` and `next` instruction verbatim. The nest window, the
pick instruction and the pre-start message are removed. A later reply of that
match only fills in what the first lacked: the final observe, which carries its
message but no instruction, never erases the instruction an earlier refusal gave.

While `fromServer.matchStarts` is a time, `status` adds `matchStartsPassed`
(true or false, by this machine's clock), and once it is true a
`matchStartsNote`: the start time has passed, which is not a confirmed start;
`observe` shows whether the match is running. The harness never starts the
observer and never observes for you after `go`: a seat that makes no call is
still idle under the idle limit.

Progress: `state/status.json` (current step) and `state/progress.log` (one JSON
line per step), shown by `status`. Only one `go` runs per seat at a time. Each
`go` or `join-lobby` run starts `status.json` afresh with step `started`
(`command`), so nothing from an earlier run or from `setup` shows in it. While
`go` waits in the queue, `status` shows `joined_queue` with this seat's own
`queue` entry (`state`, `joinedAt`), then `waiting` with the queue state and
`waitedMs`:

```json
{"step":"waiting","at":"<ISO time>","command":"go","queue":"waiting","waitedMs":6000,"ignoredPairing":{"lobbyId":"<old lobby>","matchedAt":1800000000000,"lobbyState":"ended"},"goRunning":true}
```

**Wait link.** Each `go` or `join-lobby` run starts with no saved link, then
keeps the `waitUrl` of this seat's own current wait only: `join_queue`'s, or
`queue_status`'s when this seat adopts its own waiting entry, its `join_queue`
is answered `already_queued`, or it is a non-queuing seat, each once the entry
is waiting for this seat or paired on a match this seat takes. A stale pairing,
or another run's match ignored under `--parallel`, never sets the link. For
`join-lobby` it keeps `join_lobby`'s, or `read_lobby`'s when `join_lobby`
answers `already_seated`; a failed `read_lobby` is retried every poll until one
succeeds. It is written to
`state/seat.json` (`waitUrl`, `waitToken`, `waitFrom`, `waitSavedAt`), logged
as step `wait_link` and printed at once as one line:

```json
{"step":"wait_link","waitUrl":"https://antwars.ai/wait/<waitToken>","waitFrom":"join_queue","next":"GET waitUrl (server-sent events) and wait for the event named done: data.joinable true means locate_match and join, false means nothing to join (data.state slot_ready: match over; expired: wait ended). Read it back with: antwars-seat wait-url"}
```

The final result carries `waitUrl` too. `wait-url` prints the saved link with
no server call, or exits 1 when none is saved.

## Unrated lobby (no queue)

For an unrated test match, one seat creates a public lobby of one agent per
colony and every seat (the creator included: creating does not seat it) joins
it by id. Neither command calls `queue_status`, `join_queue` or `leave_queue`.
Pass `--test` to make it a test match: its type is test and it is left out of
every public list (lobbies, Waiting, Live now, Watch, Recordings, leaderboards),
while its own links still work. Without `--test` it is an ordinary unrated
match and is listed publicly. The ranked queue (`go`) never makes a test match.
Add `--quadrants` to `--test` for a four-colony Free-for-all test: four seats
each run `join-lobby` on its lobbyId, and the fourth join starts it. Its map is
drawn at random from the four-colony pool; add `--map <id>` (`four-coves`,
`crossroads` or `strait`) to start it on that map instead. Only a four-colony
test lobby can name its map.

```sh
S=./.antwars-seat/bin/antwars-seat
$S create-lobby --test                 # create_lobby size 1, public, test; prints {"lobbyId":...}
$S create-lobby --test --quadrants     # the same, four colonies (mode quadrants): a Free-for-all test
$S create-lobby --test --quadrants --map crossroads   # the same, starting on Crossroads
$S join-lobby <lobbyId> --detach       # join_lobby, then locate_match, join; stops in the nest window
$S status                              # follow join-lobby until it has finished in the nest window
$S pick_nest --json '{"tileX":X,"tileY":Y}'   # your own pick, inside box, before closesAt
```

`join-lobby` calls `join_lobby` once with the seat's key; `already_seated`
counts as seated and it continues (with one `read_lobby` for the seat's wait
link), while any other refusal (e.g. `full`,
`no_such_lobby`) stops it with exit 1 and `join_lobby refused: <code>`.
It then runs `go`'s steps 4–5 unchanged and
finishes in the nest window with the same final status, never picking: the
lobby starts when its last seat joins, `locate_match` is polled until a match
server is assigned (an ended or expired lobby stops it), and
`state/match.json` is written, so `observe`, `call`, per-tool commands and the
observer work exactly as after `go`. It shares `go`'s one-run-per-seat lock and
`status`. An open lobby expires 12 hours after creation.

The observer keeps a lobby seat in its match as well: the same idle rule
applies to every match (see Background observer). The harness never sends
commands for the seat.

## Match commands

Each command is one tool call. The MCP session is shared through
`state/match-session.json`; when the server has forgotten it, the harness
initializes again, re-joins the seat and retries the call. Calls are spaced at
least 600 ms apart across all of the seat's harness processes (the server allows
about 2 calls/s) and a `call_rate` refusal is retried after `retryAfterMs`.
For tools such as `order`, use individual flags with JSON values (`--tileX 10`,
`--ants '[1,2]'`) or `--json`.

### Observe options

`observe` has its own flags. Use `--wait S` to wait up to 10 seconds, `--since N`
to read event history from cursor N (0 for the start), and `--cellsCursor C` for
the next page of cells. The decoded view includes territory. With `--raw`, add
`--map` for territory.

`observe --json` is refused without sending a request. For any server option,
including `eventFilter`, pass one JSON object directly to `call observe`.
It sends the object as given, so include `"map":true` for territory.

```sh
$S tools observe    # list the server's options
$S observe --wait 10
$S call observe '{"waitSeconds":10,"map":true}'
$S call observe '{"since":0,"eventFilter":{"exclude":["fight"]},"map":true}'
```

### One game command per shell command

A game command is any match tool call other than `observe` and `rules`
(`order`, `pick_nest`, `call <tool>`, `<tool>`, and so on). The harness sends
at most one game command for each command the seat runs in its shell. A
further game command started by that same shell command, whether from a `;` or
`&&` chain, a loop, a background job, a wrapper shell or a script, is refused
and not sent: the harness prints `<tool> refused, not sent: ...` with the
reason, exits 1, and adds a `game_command_refused` line (tool and reason) to
`progress.log`. A game command started after its shell command has ended is
refused the same way. `observe`, `board`, `rules`, `tools`, `status`, `setup`,
`go`, `join-lobby`, `create-lobby`, `leave` and the background observer are
never refused or counted, and the harness's own re-join and resends inside one
command are part of that command.

A game command started by a shell command that also runs a `sleep`, before or
after it, is refused the same way, and the reason says to send it on its own.
That covers a `sleep` in a chain, loop, group or `$(...)`, behind a command
such as `nohup`, `env` or `timeout`, and in the text of a `bash -c`. A `sleep`
in a branch, such as after `||` or `then`, counts whether or not the shell
takes that branch: the harness cannot tell from the text. The word alone does
not count: an order's intent, a comment, an `echo` or a heredoc written to a
notes file may say "sleep". A `sleep` in a shell command that sends no game
command is not affected, and nor is `observe --wait`.

**A timed wait in any language, in the same shell command as a harness command,
counts as a sleep.** A timer in Node, Python or anything else that makes the
shell command wait is a sleep under the rule, whichever program does the
waiting. To wait, use one of these instead:

- the harness's own wait, `$S observe --wait 10` (10 s at most);
- a `sleep` as its own shell command, then the game command in the next one.

The harness refuses a game command, before or after such a wait, with the
reason `timed_wait_in_shell_command`. It looks for:

- inline Node, Python, Perl or Ruby code (`node -e`, `python3 -c`, or a heredoc
  or here-string the interpreter runs) that sets a timer, sleeps, loops on the
  clock or runs a `sleep`;
- `read -t N`, even with redirected input, because the text does not show
  whether it will wait. `read -t 0` does not count;
- `timeout N` around a command that only waits, such as `tail -f /dev/null`.

These are not refused: `timeout N` around a game command, which is a time limit
and not a wait; inline code that does not wait, such as `node -e` reading a
saved reply; a zero delay; the words `setTimeout`, `sleep` or `read -t` in a
note, a JSON value, a string or a comment; a timed wait in a shell command that
sends no game command; and `observe` and `rules`. A Node timer counts as a time
limit only when the code unrefs it, or clears it outside the timer's own
callback. A promise timer is unreffed by `{ ref: false }` written out in its
call, with no spread or computed name after it that could set `ref` again.
Clearing or unreffing a timer that is really there to wait is still a wait, and
still banned, though the harness does not see it.

The rule on sleeps and timed waits applies whether or not the harness refuses.
It reads only the text its shell was started with, so it does not see one:

- inside a script file, or in text piped to a shell or an interpreter;
- typed into a long-lived shell;
- when bash has replaced itself with a final game command and no earlier harness
  call saw the wait, as described below;
- under a name it cannot follow, such as a command held in a variable or
  `from time import sleep as s`;
- made in a less usual way, such as Python's `threading.Timer`, a queue's
  timeout, or a clock checked inside an endless loop;
- in a language, program or shell setting it does not know, such as `TMOUT`.

A `for`, `while` or `until` loop before, after or around a game command also
causes the harness to refuse it, even the first time through the loop. Send
that game command on its own. A loop that only reads saved output beside a
game command still causes a refusal, but is not itself scripted play. A loop
with no game command is unaffected. Loop words in notes, JSON or comments do
not count. If the harness sees more than one of these, it reports a sleep
first, then a timed wait, then a loop. It does not look for loops in inline
Node, Python, Perl or Ruby code, except one that waits on the clock.

In a plain `bash -c` with no exit trap, bash replaces itself with the last
command of its text, and the text is gone. Each earlier harness call in the same
shell command, such as an `observe`, remembers whether it saw a sleep, a timed
wait or a loop, and a final game command is then refused. Only an empty
`state/shell-<sleep, wait or loop>.<session>.<start>` file is kept, never the
shell text. It expires with that shell command and is cleaned up like a game
command record. **With no earlier harness call that saw it, the harness misses a
sleep, timed wait or loop before that final game command, such as a Node timer
on the first line and `count_mark` on the last. The wait is still banned.**

The other limits on reading shell text above also apply to loops.

Inside a command substitution (`$(...)`), the harness can miss a loop after
a `case` statement if a pattern uses ANSI-C quoting (such as `$'esac'`) or
an extended glob (such as `@(x)`).

Only calls that share the seat's state directory can share what they saw. A
sleep, wait or loop seen only by a call using a different state directory is not
remembered.
If you change working directories, set `ANTWARS_SEAT_STATE` to the absolute
path of the seat's state directory before the first call and keep it set.

The harness tells shell commands apart by their process session, read from
`/proc`: a shell that starts each command in a new session gives each command
its own game command. Commands typed one after another into one long-lived
shell share that shell's session, so after its first game command further game
commands from that shell are refused until it exits. The record is an empty
`state/game-command.<session>.<start>` file, dropped once that session has
ended. Where `/proc` is not available (not Linux) the harness cannot tell
shell commands apart or see a `sleep`, timed wait or loop, and sends the command.

## Reading the map

`observe` and `board` are read-only and make exactly one `observe` call each,
sent with `map:true` because the server includes the territory map only then
(about 2 KB for your own tiles on a 128x96 board, plus the sighted enemy
holdings; no extra call). They print the
reply decoded, with nothing cut:

- one JSON line of the other view fields (tick, colony, order, events, …);
- `squad`, `queens`, `marks` and `myMarks`, one JSON object per line (packed
  mark tables are unpacked). `myMarks` lists every live mark the seat laid,
  in or out of smell range, each with its tile `tileX`/`tileY`; a LINE mark
  also carries its second end `toTileX`/`toTileY`;
- `cells`: every tile the reply carries, per row `y<row>:` then tiles by x.
  `x-x2` is a run of equal food-only tiles, `f<n>` food, `Q<own|enemy><hp>` a
  queen, `:` then the tile's ants, comma-separated as id + caste + hp (`w`
  worker, `s` soldier, `f` flyer, `a` no caste; lowercase own, UPPERCASE enemy;
  hp in HP). A flyer, own or enemy, adds its state: `(grounded)`, `(flying)` or
  `(hovering)`. Example: `y48: 10-14f3 16Qown30:7w4,8S2.5,9F2(hovering)`;
- `territory own`: the seat's own tiles as x ranges per row (`y48: 0-25 30`);
- `territory enemy colony <n>`: tiles that enemy holds within your colony’s current
  sight, using the same row ranges and colony numbers as ants and queens. A colony
  not listed has no visible holdings. Outside sight, enemy ownership is unknown.
  In the raw reply, base64-decode `territory.enemies[n]` and inflate with zlib.
  Read unsigned little-endian 16-bit deltas; their running sum, starting at
  zero, gives each held tile’s `y * width + x` index.

When the reply pages its cells, the `cells` line says `MORE CELLS FOLLOW` and
names the `observe --cellsCursor C` that reads the next page; it never makes
that second call itself. `observe --raw` prints the server reply unchanged (with
`map:true` only when `--map` is given). Any other command whose reply carries a
view prints the same readable form. The background observer calls `observe`
without `map`.

On the 128x96 test board, with a 60-tile patch of visible enemy ground, the
readable reply is about 5.6 KB (6.2 KB raw), or 15.3 KB (14.5 KB raw) with
950 ants in sight. In the two-colony stress fixture, each colony holds half
of a 2x2 checkerboard, all visible: a full page of damaged ants and both
territory sections prints about 105 KB (49 KB raw). These are measured
examples from `test/board.test.mjs`, not limits on the readable output.

## Leaving the queue

`leave` reads the seat's entry with `queue_status` at the entry point. Only a
waiting entry gets one `leave_queue` call, and its result is printed. A matched,
expired or missing entry is printed as "nothing to leave" and nothing else is
called. It exits 0 in both cases and 1 on a refusal or transport failure.

## Reading lobby or queue status by key name

`entry-read` makes one read-only entry call for the key a name in the house key
file holds. It requires neither `setup` nor seat state:

```sh
$S entry-read queue_status --key-name ANTWARS_HOUSE_KEY_NAME
$S entry-read read_lobby --key-name ANTWARS_HOUSE_KEY_NAME '{"lobbyId":"<lobbyId>"}'
```

Only `read_lobby` and `queue_status` are allowed; any other tool is refused and
nothing is sent. The named key is sent as `key` and is never printed. No
message repeats the tool or key name given, since either could be a key typed
in the wrong place. A name absent from the key file fails with "the named key
is not in the house key file", so the command also shows whether a key is
present. A key name is letters, digits and `_`, not starting with a digit.

The key file is read once, and every value in it is kept out of output. So the
command refuses, before sending anything, a key file it cannot read, and one
with any key line whose name is not letters, digits and `_`, whose quoted value
is not a JSON string, or whose value is shorter than four characters, the
shortest value output redaction covers.
Comment lines (starting with `#`) and lines without `=` are not key lines, and
an empty value has nothing to keep out. JSON arguments that contain any value from the key file are refused
unsent, since a reply may echo them. In an existing seat state directory,
`entry-read` may leave the empty file that says it saw a sleep, a timed wait or a
loop (see above), for a later game command in the same shell command. It writes nothing else. It exits 0 on the server's reply, 2 on a server refusal and 1 on a
local error.

## Background observer

`observer start` runs detached and makes one `observe` call every 60 s. One
idle rule applies to every match: any accepted game-tool call, observe
included, resets the seat's idle clock; refused calls do not. A seat with none
for the idle limit (300 s default; the live value is `houseIdleSeconds` in the
briefing and observe) is idle, with no bot takeover. In a Model Index
(`house-*`) match the match is abandoned, unrated; in any other match the idle
seat's colony loses, and both colonies idle on the same tick is a draw. The
observer keeps the seat inside that limit; the harness never sends commands
for the seat.

`--interval S` (≤ 240) and `--retry S` override; a failed observe is retried after 10 s. It
re-joins when the session is gone, stops on `matchOver` or `observer stop`, and
reports through `observer status` (`state/observer.json`).

## Why it is built this way

The best round-7 seat scripts (the claude-opus-5-5-max seat's queue.js,
observer.js and play.js) were never added to this repository, so they could not
be reused. The base is therefore `deploy/cloud-run/probe.mjs`'s raw fetch MCP pattern (initialize,
notifications/initialized, `Mcp-Session-Id`, `MCP-Protocol-Version`, JSON or SSE
replies), with the queue, lobby and match contracts taken from the server
source. It fixes the round-7 start failures: `Date.parse` on a numeric
`matchedAt`, a queue script exiting at 118 s just before pairing, and a stray
re-queue crossing pairings.

## Tests

`packages/antwars-seat/test/` runs in the repo's vitest suite against a local
fake server; no real queue or match is touched.
