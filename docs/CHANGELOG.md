## Server 0.26.129 - 10 December 2026

- Rails: a registry rail may carry up to 30 titles instead of 12, and Home's first
  scroll page keeps the streaming services - Top 10 in the UK, Netflix, Disney+,
  Apple TV, Prime Video and Paramount+. 0.26.128 shipped without that order because
  it was built from the previous base; this release contains both changes and
  supersedes it. One request per rail still, only the answer is bigger.
- Nothing else changes from 0.26.127.

## Server 0.26.127 - 9 December 2026

- Home: the streaming-service rails and the UK Top 10 now sit one scroll below
  your own rows (page one) instead of three pages down.

## Server 0.26.126 - 9 December 2026

- Home: page one now opens with your own rows and the first two discovery rails
  (trending and new this week), and each later page carries six more rails, so
  browsing continues without leaving Home. The paging cursor names a place in
  the category list rather than a count, so a slow scroll or a rebuilt page can
  no longer skip a rail or show one twice. Your own rows are never reduced
  because a title also appears in Continue.
- Discover: "See all" returns full pages of 30 for UK TV, high-rated and provider
  rails instead of a cut-down 12, with no gaps or repeats at a page boundary.
  The documentary language filter now applies to documentaries only - it no
  longer changes unrelated films and series. An unrated title is treated as
  unrated, not as a zero.
- Coming Soon: each new section is capped at 12, newest first, and "later" means
  released but not in your collection yet.
- Nothing else changes from 0.26.125.

## Server 0.26.125 - 9 December 2026

- Sport: a fixture stays on the board for an hour after kick-off, so a match that
  has just started is still listed, and one that started before midnight still
  counts as on now. The all-sports rail reads the same window.
- Home: the personalised feed can now be read a page at a time, with a cursor,
  an honest end, and a recordings count that says whether it knows the answer.
  Callers that do not ask for pages get exactly the old response.
- Recordings: the count is one answer shared by the feed and the dedicated route,
  recorded plus scheduled, never a guess. A broken or malformed source is reported
  as unknown rather than empty, so a failed request can never hide the Recordings
  destination.
- Discover: a finite registry of category rails, with paging that returns each
  category once. UK TV is series-led and high-rated, excludes news, talk, reality
  and soaps using the raw genre ids (the canonical names lose them), and falls
  back to an evergreen British series rail when the chart is thin.
- Documentaries: an original-language filter, applied to documentaries only.
  Titles whose language is unknown are kept rather than dropped.
- Ratings: one canonical 0-10 rating per card, TMDB first, then IMDb, Trakt and
  Rotten Tomatoes, with a 25-vote floor. An unknown rating is unknown, never 0.
  The language and rating fields survive the metadata cache (schema 2 to 3, old
  entries refresh once).
- Coming Soon: releases are separated into newly available, this week and later,
  and a bounded sport feed covers the next 48 hours with the same one-hour grace.
  The existing movie and TV arrays are unchanged for the web page and phone.
- Nothing else changes from 0.26.124.

## Server 0.26.124 - 7 December 2026

- Access: an approved app is told the server's private LAN origin and instance id even
  when its request arrives through the relay. A device on the home LAN that reached the
  server by hostname is often neither `local` (the traffic came through the relay) nor
  `home` (the WAN address does not match), which is the normal case when a household has
  more than one internet connection. Such a device could never find the direct route and
  stayed on the relay, remuxing and slower. The app still probes the LAN and checks the
  instance before it uses anything. Pending apps and browsers are not told.
- Web: a direct LAN connection is labelled at home rather than "streaming through the
  relay" when only the local flag is true.
- Nothing else changes from 0.26.123.

## Server 0.26.123 - 7 December 2026

- Guide: the grid returns a bounded projection (about 8.5 hours) instead of the
  full multi-day schedule, includes the visible half-hour so an evening guide
  still shows the programme that just started, and accepts the native grid
  alias. Web pages channel rows instead of rendering all.
- Artwork: image responses release their listeners on drain, close, error and
  abort (fixes the listener warning seen during the incident); generated tiles
  are bounded in admission, disk and memory and versioned by design.
- Playback: opening a live channel distinguishes an unreachable service, a busy
  provider and a slow start, with a separate budget for time-to-first-byte.
- Recordings: a refresh no longer detaches an in-flight full schedule request.
- Nothing else changes from 0.26.122.

## Server 0.26.122 - 7 December 2026

- Fix: artwork is advertised only for channels that actually have a logo or a
  provider logo. Advertising the image route for every channel made clients
  request an image for each guide row (about 1,800), and that storm starved
  playback and DNS. The PNG tile renderer remains available on the route, it is
  simply not advertised for channels with no artwork.
- Nothing else changes from 0.26.121.

## Server 0.26.121 - 7 December 2026

- Channel tiles are now PNG. The generated poster tile for a channel with no
  logo (same colour from the name, same three-line title as before) is rendered
  as a 400x600 PNG, so the Android TV and phone apps show the same card art as
  the web. Those clients decode artwork with BitmapFactory, which has no SVG
  codec, so they used to fall back to plain title text. The SVG tile remains
  only as a fallback when the PNG renderer cannot deliver.
- Tiles render with the ffmpeg already in the image: at most two encodes run at
  once, results are kept in an in-process LRU and in a disk cache under the data
  directory (config/artwork-tiles), keyed by a hash of name, group and size, so
  a 500-card grid never forks a stampede of encoders and a repeat visit never
  re-renders.

## Server 0.26.120 - 7 December 2026

- Channel artwork: a channel with no logo now renders a generated tile (poster
  sized, colour derived from the name, title on three lines) instead of a broken
  image. Covers the TorrentDay 24/7 and music channels, which ship without
  artwork, and any future gap.
- The install no longer carries separate TD UK / TD 24/7 / TD Movies 24/7 /
  TD Music 24/7 groups: those channels live in the normal categories, so Live TV
  and 24/7 show no extra TD tabs. This is a data change on the server, not new
  code in this release.

## Server 0.26.119 - 7 December 2026

- Scheduled maintenance: choose a 5, 10, 15 or 30 minute warning (default 10) or start now. Viewers keep watching during the warning and see a countdown; playback stops cleanly at zero and the maintenance page replaces the player. Remote-only maintenance never interrupts the home TV. Admins can cancel while warning.
- Still watching: the prompt now defaults to three hours and each browser can choose Off, 2, 3 or 4 hours. Changes apply live, including in other open tabs, and only healthy visible playback counts.
- `/api/maintenance` now reports whether maintenance applies to the calling viewer, and the server and client use one scope classifier.

## Server 0.26.118 - 6 December 2026

### Email-first sign-in with a method selector

Email is the default sign-in method whenever it is available. When both email
and Telegram are live, a two-segment radiogroup sits above the panels and
follows the ARIA radio pattern: arrow keys, Home and End move the selection,
Enter or Space selects without leaving the group, and only a pointer click
moves focus into the panel's first field. A single-channel install keeps its
existing panel and renders no selector. Panel state carries a generation
counter, so a code or approval reply that lands after the guest switched method
or reset the form is ignored instead of reopening a stale step.

### Telegram account requests

An unknown Telegram username now opens one pending request instead of failing.
`/api/auth/telegram/code` answers `{status: 'pending', method: 'telegram'}` for
a new request, and the login page shows the pending panel with the submitted
handle. **Send my code** re-submits the same username; **Use another username**
resets the panel. The bot's `/start` links the pending request to the chat,
notifies administrators and never approves anyone on its own; approval still
happens in People. Abandoned requests are swept after 30 days. The reply never
reveals whether an account already exists.

### Web performance: compression, caching, artwork validators, search memo

- Text responses are brotli- or gzip-compressed with `node:zlib` (no new
  dependency) above a size threshold; images, video and already-encoded bodies
  pass through untouched.
- Page shells are stored and revalidated with their ETag (`no-cache`) instead
  of the auth-wide `no-store`. A versioned static file (`app.js?v=`,
  `home-124.css`) is pinned `private, max-age=31536000, immutable`; an
  unversioned one revalidates. Pre-gate assets such as the login stylesheet and
  logos stay publicly cacheable, and `/vendor/hls.min.js` moved from `public`
  to `private` immutable so a shared cache cannot serve it without a session.
- TMDB artwork sends a strong ETag derived from the image path, answers
  `If-None-Match` with `304`, and keeps `private, max-age=86400`.
- `/api/search` keeps a bounded 60-second memo (100 entries) of public,
  viewer-independent results. The handler receives the query object only, never
  the request or viewer; a non-public query is `no-store` and nothing is
  stored. Channel results still leave out scheduled-off groups.

### EPG-gated event visibility

An optional `guide.eventGroups` rule hides a channel in a named group unless
its EPG has a programme on now, starting inside `lookaheadMinutes` (default 30)
or ended inside `graceMinutes` (default 10). Unlike the Saturday 3PM schedule,
event groups fail closed: an unavailable guide or a channel with no programmes
hides the channel, and an event group with nothing on disappears from the
guide's group list. The rule is display-only, so direct playback by channel id,
recordings, catch-up and existing links are unchanged, and it wraps every
display point: the Jellyfin and Dispatcharr guides, the home live rows, channel
search and the nonstop rail. No event groups are configured by default.

The December 2026 audit found usable event EPG for exactly five branded
channels: Polsat Sport Premium PPV 3, 4, 5 and 6, and Sky Sport Top Event. The
generic TD2/M/D PPV slots have no matching EPG and are deliberately excluded.
See `docs/ppv-event-visibility.md`.

### Agent tools: guide, recordings, account expiry

The typed agent surface gains three read-only tools and one filter.

- `tellybox_guide_now` answers "what's on" from the same Dispatcharr guide the
  live guide serves: `now` and `next` per channel with titles and times, an
  `available`/`stale` flag, and `placeholder: true` for a TBA slot rather than
  an invented programme.
- `tellybox_recordings_status` returns recording counts and rows with state,
  programme times, whether each is playable, and `hasMore` for a partial page.
  It reads the recordings object directly instead of going over HTTP.
- `tellybox_account_expiry` lists account expiry soonest first, names and dates
  only, with no emails or identifiers. It is admin-only: the gateway rule and
  both deploy/agent configs deny it to the family agent.
- `requests_status` accepts `q` to find one title by name, so a single request
  no longer needs a full page walk.

`playback_diagnose` now reports refusal evidence: recent `play_failed` rows
carry their category (`channel_open_refused`, capacity and friends) and reason,
counted by category, while channel identifiers never leave the server.

### One loading schedule for every async surface

Home, Discover, Search, Activity and Coming Soon now share one loading gate
instead of each inventing its own spinner. The visual language is one pulse,
one dot size and one radius, so a settle looks the same wherever it happens.

The gate is a timing contract: nothing at all under 300 ms, the region's
skeleton in its settled geometry from 300 ms, one quiet label after 2 s, and
after 10 s an explanation with a retry ("Taking longer than expected."). Armed
means the wait may still be instant, so the skeleton keeps its space but paints
nothing and never restyles settled content. Retrying one shelf or row leaves
its siblings loading instead of resetting the whole surface.

## Server 0.26.117 - 6 December 2026

### Playback copy diagnostics

A streamed title that reports `Transcode` now explains which copy gate failed.
Every VOD, recording and direct provider prepare returns an ordered
`copyBlockers` array (`compatibility`, `copy-disabled`, `copy-plan`,
`subtitle-burn:external|image|text`, and precise
`copy-ineligible:<reason>` values from the shared copy decision). The same
payload carries the source numbers the worker already probed:
`sourceBitrate`, `sourceCodec`, `sourceProfile`, `sourceLevel`, `sourcePixFmt`,
`sourceWidth`, `sourceHeight`, `sourceFps`, `sourceAudioCodec` and
`sourceAudioChannels`. Missing values are omitted; `sourceBitrate: 0` means
unknown. The fields are stored on the session, written to activity and returned
from `/api/play` next to `method`, `quality` and `conversionReason`, so People &
activity already exposes the answer without a new screen.

### Original quality rung

Relay quality accepts `0` as Original. An Original VOD copies at the source
bitrate when the client proves it can decode it and still respects the client's
declared bitrate, resolution and frame-rate limits; otherwise it falls back to
the mode default for the encode. The streamed VOD default rose from 8 Mbps to
20 Mbps (live stays at 20, recordings and catch-up stay at 8). Labels treat
`0` as `Original`, including across a seek or replacement.

### Automatic image subtitles keep the copy

With `preferEnglishSubtitles` enabled and the only English track image-based,
the auto-selected track is now skipped instead of burned. The copy is preserved
and the result records `subtitle-skipped:auto-image`. An explicitly selected
image subtitle still burns (`subtitle-burn:image`); text sidecars and no
selection are unchanged.

### Text subtitles are sidecars, never a hidden transcode

When the client asks for text sidecars (`textSubtitles: true`), every text
subtitle is served through the HLS caption route: embedded SubRip/SRT,
mov_text, WebVTT, ASS/SSA, TTML and the generic text codec, plus the external
OpenSubtitles SRT that the server already converts to WebVTT. The external
track is exposed as `caption-1000001.vtt` (`tellybox-subtitle-1000001`) and
reports `subtitle-sidecar:external`; it no longer forces a burn-in transcode.
Only explicitly selected image subtitles burn. A text subtitle that cannot be
converted is omitted (`subtitle-omitted:convert-failed`) and the video keeps
playing rather than transcoding. See `docs/PLAYBACK-COPY.md` for the invariant
and the full `copyBlockers` vocabulary.

### Saturday-only `3PM Football`

The `3PM Football` group (channels 660-678) is now display-only on Saturdays in
`Europe/London`. Outside Saturday it is omitted from the live guide, the 24/7
channel list, Home live rows and channel search, and the guide's group list no
longer offers it. `All` and every other group are unchanged.

Direct playback by channel id, recordings and existing links keep working on
every day, because the schedule is applied only to display builders and never
to the channel source or `/api/play`.

The default is Saturday. An installation can override it in
`configuration.json`:

```json
{ "guide": { "scheduledGroups": { "3PM Football": [6] } } }
```

Day numbers follow `Date#getDay` (0 = Sunday, 6 = Saturday). An absent override
keeps the default; an unreadable or malformed override fails open and shows the
group, so a configuration mistake cannot hide channels.

### Catch-up timeline no longer jumps

Catch-up and restart playback no longer step forward a few seconds at a window
boundary. Each 300 s window is anchored to the measured first video PTS from the
provider archive instead of assuming the archive starts exactly on the minute; a
provider that joins about a minute off used to have its content stamped early,
which the player presented as a skip. Segment durations come from the HLS muxer,
the window ends at the real content end, and a provider clock reset is marked
with `#EXT-X-DISCONTINUITY` instead of a silent jump. One 30 s look-ahead window
is encoded near the end of the active window so the boundary segment exists
before it is requested, the segment cache never evicts segments at or after the
playback position, and the cache moved from the 256 MB `/tmp` tmpfs to
`/var/cache/tellybox/catchup` with a free-space guard.

### One row per connection in Activity

"Watching now" and "Recent activity" are one Connections timeline: a live
session is pinned once, an ended session updates its own row instead of adding a
second, and rows are grouped by day. Selecting a row opens a modal with viewer,
network, playback, position and the session's event history; keyboard focus is
trapped, Escape closes and returns focus, and an open modal survives
auto-refresh. Stats are one row of pills and the reference copy moved into
"About this page".

The server stamps a stable `sessionId` on playback events and offers opt-in
`GET /api/activity?...&group=sessions`, which groups before paging so totals are
connections, not events. Unstamped records written before the upgrade are
grouped by identity, device and title with a six-hour split. The raw feed is
unchanged, so notifications, favourites and the audit log still receive
`watch_started`.

### Assistant tools for status and transcodes

The on-box assistant gained two read-only tools. `tellybox_status_report`
returns the same report as the Telegram health message, with structured items,
and is admin-only. `tellybox_transcode_status` reports how many active streams
are transcoding and why, with method, reason, codecs and bitrates;
`watching_now` now includes a transcoding count and a per-stream reason. The
family role keeps `transcode_status` and is denied `status_report`.

### Telegram sign-in in installation settings

The Telegram bot token and username can be configured on port 8990 instead of a
hand-placed file: a "Telegram sign-in" card with an enable switch, a
replace-token field, and a Test connection that calls `getMe` and never returns
the token. A 30 s configuration watcher starts or stops the poller without a
restart; an existing token file keeps precedence. The same card holds the
status-report settings: frequency, send on failure, expiry warnings and quiet
hours.

### Web copy consistency

Account, Telegram and maintenance wording now agrees across screens. Blocking
access stops sign-in and leaves offline downloads on the device, a maintenance
result says viewers at home were disconnected and that admins can always reach
Settings, Telegram instructions say to press Start, and one role and allowance
vocabulary is used throughout.

## Server 0.26.116 - 6 December 2026

### A screen that is still preparing is not another screen

A pending preparation used to be counted as a screen of its own, so a viewer
who asked twice - or asked again while the first request was still starting -
was told the limit had been reached even though the slot was their own. A
preparation now belongs to the request that owns it, and a repeat request for
the same screen waits for it instead of opening a second slot. Stale sessions
are swept before the count, so an expired slot is reclaimed rather than being
reported as busy.

When playback genuinely cannot start, the server answers 409 `SESSION_PREPARING`
or 429 `SESSION_LIMIT` with the retry delay and the name of the device holding
the conflicting screen, so the client can say which device to stop and how long
to wait. A preparation that never settles is capped at two minutes, after which
the slot is released instead of being reserved forever.

### The Telegram link card

Linking a Telegram account is now a three-step card: open Telegram, press
Start, then confirm. The one-time code has a copy button and a focusable chip,
and the card checks `/api/people` every five seconds, so a completed link
confirms itself and closes the dialog instead of asking the owner to reopen the
page. "Check now" is there for anyone who would rather not wait. The old
instruction to send a bare code was wrong - the bot handles only
`/start <code>` - and is corrected in the card and in the manual fallback.
Pending, linked and disabled states each carry their own copy.

### Maintenance card redesign

The maintenance card now leads with a status line - Live, Maintenance on, or
"Can't check maintenance status." - instead of a sentence that had to be
re-read after every change. The scope selector is a labelled control that is
disabled while maintenance is on, with a note saying to turn it off before
changing it. The home scope reads "People at home (including your TV)" so it no
longer sounds like only the home network keeps working, and the confirmation
says what happens ("Watching stops until you turn it off") instead of who gets
disconnected. Admins can still reach Settings to switch maintenance off; the
card does not claim they can keep watching.

## Server 0.26.115 - 5 December 2026

### Telegram sign-in with a dedicated bot

Tellybox can now sign in through its own Telegram login bot. The bot handles
only `/start <code>` and `/stop`; it never exposes the assistant, content or
administration. A one-time 8-character link code (valid for 15 minutes)
connects an account to a Telegram chat. Sign-in codes are 8 digits and are sent
only to the stored chat id, never to a username. Unknown, unlinked, blocked and
expired accounts receive the same generic response, so the endpoint cannot
enumerate accounts, and requests are rate-limited per IP and per chat.

The feature is off until a token is placed at
`/run/secrets/telegram-login-token` (or the path in
`TELEGRAM_LOGIN_BOT_TOKEN_FILE`). This login bot is separate from
`@tellybox_bot` and the AI bridge. Email sign-in is unchanged and remains the
recovery channel. See `docs/TELEGRAM-LOGIN.md` for the BotFather runbook.

Verification failures share one neutral message, perform comparable HMAC work
and return behind a constant latency floor; delivery is detached from the
response with its own floor; link codes are compared in constant time; token
files with group/world bits are refused and a missing file is reported with its
expected path; and a transient `getMe` failure is retried with capped backoff.

## Server 0.26.114 - 5 December 2026

### A live encoder stops when it stops serving

A live TV or 24/7 encoder is now reaped when it has not served a segment for
120 seconds. Liveness is measured in playback, not in requests: a client that
keeps refreshing `index.m3u8`, sends HEAD probes or reads zero-byte segments
does not extend the encoder, so a paused or frozen player cannot hold an ffmpeg
child and its temporary HLS directory open forever.

Only a non-empty `.ts` body counts as a served segment. When the ceiling fires,
the session is finalised, the screen slot is released and the next segment or
playlist request returns HTTP 410 `Playback expired.`; replaying the channel
creates a fresh session and encoder, so recovery is an ordinary tune rather than
a stuck screen. A client that keeps fetching segments inside the ceiling is
unaffected, and reconnect, startup, producer-stall handling and explicit stop are
unchanged.

The default ceiling is 120 seconds and can be overridden with
`TELLYBOX_LIVE_ENCODER_IDLE_MS` (a positive millisecond value); it is not an
admin setting. One `live_encoder_started` event is logged when the encoder
starts, and `live_encoder_stopped` with `reason: "no_segments"` when the ceiling
fires.

### The deploy gate counts encoders

The read-only playback gate now also counts in-container `ffmpeg` processes, so
a leaked encoder fails the gate even when both Jellyfin and Tellybox report no
active session. The success line is byte-identical to before, because deploy
scripts compare it exactly; only the busy path gains a field:

    idle jellyfin=0 tellybox=0 downloads=0
    busy jellyfin=1 tellybox=1 downloads=0 encoders=1

A probe that cannot run is unknown, never zero. Encoder counts only ever appear
on the busy line, where exit 1 already aborts the deploy.

### The pause timeout says what it means

The playback documentation and the installation guide now separate the two
timeouts. The user-pause timeout still closes VOD, local, recording and catch-up
sessions and keeps the resume position, and it still leaves live TV and 24/7
alone. The separate segment-idle ceiling above is what stops an idle live
encoder after two minutes without a served segment; the next request returns
410 and replaying the channel recovers.

## Server 0.26.113 - 5 December 2026

### Accounts can expire, and every surface respects it

Every account can now carry an expiry date and its own set of permissions. The
settings dialog offers Family, Kids, Guest and Adult starting points, and each one
can be adjusted per person: live TV, on-demand video, the local library and
recordings are allowed or withheld independently.

The server enforces those permissions rather than leaving them to the interface.
Live, VOD, local-library and recording routes answer 403 `CAPABILITY_DISABLED`
when the account may not use them, downloads need both catalogue permissions, and
an open player is re-checked on every segment and every activity tick, so turning
a source off closes a stream that is already running.

An expired account is refused at sign-in with a 403 `ACCOUNT_EXPIRED` and recorded
as `login_blocked_expired` in the audit log. Its existing browser, app and playback
sessions are evicted on the next request, the live connection is disconnected and
the activity tick stops its playback. Setting an expiry that has already passed
takes effect before the response, not on the next sweep.

A signed-in person is no longer the household owner merely because the request
came from the LAN. Changing accounts, expiry, permissions, presets, approvals and
linked devices requires an administrator account, meaning an approved admin app
linked to that person; an app credential is judged by its own role. The
installation owner keeps an explicit exemption, configured with
`TELLYBOX_OWNER_EMAIL` or `TELLYBOX_OWNER_PERSON`, so they cannot lock themselves
out of their own server.

Every account change now writes a `person_*` audit event with the actor, the
target and the before/after values, shown in the Activity page's Account changes
filter. Account records and that history live in the configuration volume,
unencrypted at rest like the rest of that volume; nothing new is encrypted and no
new secret is written.

## Server 0.26.112 - 4 December 2026

### Intro segments heal, and quality caps hold

The intro cache no longer remembers a miss for a whole day. When the media
process starts it prunes the legacy empty segment entries, and only an explicit
`no_intro: true` is cached for 24 hours. A title whose intro was missing from
IntroDB is looked up again on the next play instead of replaying a stale blank.
`INTRODB_MIN_SUBMISSIONS` is now a real setting, carried through the
configuration and the migration.

A requested video-quality cap is enforced even when the source is above it. Local
Jellyfin video uses the requested bitrate and falls back to the source total when
the stream bitrate is absent, so an over-cap source is re-encoded to the chosen
quality and seeking still works.

## Server 0.26.111 - 3 December 2026

### The public page now matches what you can install

The guide advertises the published Android release and the public source tag, with
download buttons above the fold. The export refuses to ship a page that names a
different version.

The 0.26.75 and 0.26.76 apps bring the fixed TV navigation rail, a readable
still-watching prompt, a branded full-screen retry when a connection drops, and
the phone's dislike wording.

The 0.26.76 apps open the assistant to approved viewers on the phone and the
web. Non-admins get the restricted household profile: read-only tools, rate
limits, scrubbed transcripts, and the administrator's kill switch. A viewer who
cannot use it is told to ask an administrator, not sent to admin Server
settings.

## Server 0.26.110

Assistant, relay tooling and web-client fixes found by the same audit.

- The assistant state now reports `running`, derived from the accepted run and the
  newest assistant message: it stays true while a run is unproven and clears when
  completion is seen. The message shape the app relies on is asserted in tests.
- A stop the relay worker did not confirm is charged like lost contact, and an
  unacknowledged stop keeps the lease as a tombstone so a replacement cannot be
  admitted while the worker may still hold a grant. Egress counters are pruned on
  stop, revoke and tombstone expiry.
- One shared 256 KB limit for the Dispatcharr statistics document, so status and
  activity can no longer disagree about what is "too large".
- USB export evicts only finished jobs and refuses a new one when every slot holds
  live work, instead of dropping a running export.
- Local channel artwork no longer waits on a provider lookup before returning the
  same-origin route, removing a serial round-trip from LAN Home loads.
- Setup and relay tooling: a migration no longer half-fails on its own generated
  files, relay status reports an approved worker rather than a revoked one, the
  generated Caddy script validates the candidate file before installing it, the
  relay block lands in the named site, a stale import lock is reclaimed, expired
  login attempts are swept, worker IDs are restricted to one safe word, and a
  failed registry write no longer leaves memory ahead of disk.
- Web: the boot retry re-runs authentication instead of looping on a dead button,
  transport failures show one friendly sentence instead of the raw exception, the
  details dialog keeps its content and offers one retry, each screen has one error
  surface, and the resume wording is consistent.
- Playback retries are idempotent: the app and server carry one attempt ID, so a
  lost response cannot take a second screen slot. Device sign-in requires HTTPS,
  with LAN playback continuing over credential-free media tickets.
- Deterministic media fixtures for the test suite.

## Server 0.26.109

Correctness and lifecycle hardening found by an independent audit. A normal play is
unchanged, but three behaviours move deliberately: a relay stop the worker does not
confirm now holds that viewer's screen until the lease expires (up to 90 s) and
charges the unused grant tail; a stalled upstream now ends with a 504 instead of
hanging; and a relay worker error reaches the app as one fixed sentence rather than
the worker's own text.

- A malformed provider duration can no longer exhaust memory before the 24-hour
  sanity check: the duration is validated before any allocation.
- A seek during the overrun scan can no longer orphan a live producer and let two
  ffmpeg processes write into one job directory.
- Tail proof requires a finite source video end and measures the audio stream the
  remux actually maps.
- The copy-plan cache key covers the full source identity, so one title cannot
  reuse another's grid.
- Viewing history stores seconds everywhere: a title resumed at 60 s and stopped
  before its first heartbeat no longer records 60,000 s or looks complete.
- 30-day share links no longer destroy their own response (the expiry timer
  overflowed the 32-bit delay); expiry re-checks the absolute time in bounded hops.
- Relay replacement is serialised and generation-checked, and a failed replacement
  restores the lease byte-for-byte.
- Relay capacity is reserved before the first await, so concurrent starts cannot
  exceed the slot cap.
- A screen reservation is authoritative: a session cannot publish uncounted, and a
  relay lease is revoked if the screen cannot be held.
- Upstream reads have separate open and body-idle deadlines, playlists are bounded,
  and a timed-out response always ends and releases its session.
- A dead relay worker fails fast instead of walking every provider candidate.
- A live reconnect no longer aborts the stream it just reopened, and an empty
  reopen consumes the retry budget.
- A transcode that ends early fails closed instead of reporting success, and probe
  output is bounded by the job byte budget.

## Server 0.26.108 - 1 December 2026

### A browser that can decode HEVC may copy it

- Both web players already probed HEVC, but they advertised only the bounds and
  `hevcMain10`. The server accepts HEVC only with explicit evidence - a level,
  the profiles and the pixel formats actually proven - so `hevcEvidence` was
  never derived and every HEVC title was re-encoded for the browser.
- The payload now names the level that was probed (Main @ 4.0), the profiles and
  the pixel formats, so a browser that really decodes HEVC gets the original
  video and only the audio is brought in line.
- A browser without HEVC is unchanged: no evidence, H.264 only, and the old
  transcode path.

## Server 0.26.107 - 1 December 2026

### The server says what it can reach

- `/api/status` and `/api/capabilities` now carry
  `upstream: { internet, dispatcharr, checkedAt }`.
- `internet` reuses the home-IP probe that already runs every sixty seconds and
  clears itself when it cannot reach the outside world, so this adds no traffic.
  When home-IP discovery is not configured the server reports `true` rather than
  claiming an outage it cannot see.
- `dispatcharr` is true only when live is enabled, Dispatcharr is configured and
  its sign-in is not waiting on a reconnect. Without the live feature it is
  false without asking.
- The app uses this to hide Live TV, 24/7 and streamed VOD when the WAN is down,
  and to keep the local library available instead of showing dead buttons.
### A dead channel is counted

- A play request for a live Dispatcharr channel that the server cannot start now
  answers `502` and records one `play_failed` activity entry. The read-only
  statistics report it as `stats.playFailed` in `/api/activity/summary` and in
  the full activity snapshot.
- `stats.failed` keeps meaning sign-in failures only. The new counter is separate
  so a soak that finds six refused channels can no longer show zero failures.
- The entry is written from the play route's own answer: no extra upstream
  request per play, and no token, stream URL or response body is stored. A
  normal play records nothing.

### The app feed keeps twenty versions

- The publish tooling now prunes the personal and legacy-public APK feeds after
  each publish: the newest 20 builds are kept per edition and per flavour, and
  older ones are removed oldest-first.
- The version just published is never deleted, even if it would fall outside the
  window, so a feed cannot lose the build it is serving. Pruning runs only after
  a successful publish, never in a validate-only run, and never touches
  `latest.json`.

## Server 0.26.106 - 1 December 2026

### At home is a network, not a hostname

- A viewer is treated as "at home" when the request arrives through the home
  relay and the client address matches the home connection, whichever of the
  configured public hostnames the app happens to use. Previously the request had
  to arrive on the exact primary origin, so an installation still pointed at a
  previous hostname was treated as remote and lost home-only behaviour such as
  CDN artwork and trusted progress.
- `PUBLIC_ORIGIN_ALIASES` lists the accepted public origins. Plain HTTP and
  malformed entries are ignored, and an address that is not on the home
  connection still never qualifies.

## Server 0.26.105 - 30 November 2026

### Update feeds can name the hostname the app already trusts

- The app update feed may now advertise a hostname listed in
  `PUBLIC_ORIGIN_ALIASES`, when the request arrived on that host. Versions before
  0.26.30 only accept a download from the origin they fetched the feed from, so
  moving to `tellybox.online` left older installations refusing the update with
  "The update couldn't be downloaded or verified". The previous hostname is now
  an explicit alias and can name itself again.
- An injected or unknown Host is still ignored: only the configured allowlist can
  change the advertised origin, and LAN or private callers keep the configured
  public origin.

## Server 0.26.104 - 30 November 2026

### A longer Home, and artwork from the CDN

- Home adds "Films for you" and "Series for you" from rows the server already
  built, so the page is longer without another request.
- Web, phone and TV load four Discover shelves after Home is interactive:
  New this week, Top rated this week, New on Netflix and New on UK services. One
  cached request feeds all four; items already on Home are skipped, each shelf
  stops at twelve, and the block stays hidden when Discover is unavailable.
- Artwork now follows the connection rather than the building. A browser at home
  that reaches the server through the public origin receives signed CDN artwork
  instead of the origin image route; only a direct LAN connection keeps the
  origin route.
- Asking for a pruned app version now answers `404 text/plain` with "That app
  version is no longer available" instead of an APK-labelled 404, which Android
  reported as `ERR_INVALID_RESPONSE`.

## Server 0.26.103 - 29 November 2026

### Live switch notice

- A live session now receives a `switching` heartbeat when Dispatcharr moves
  the channel to a different upstream stream. The web and Android players show
  "Trying another source..." and clear it on the next normal heartbeat, with a
  12-second fallback. The notice never starts a VOD retry or changes relay
  reconnect handling.
- The monitor tolerates a changed `started_at` on the new stream and one
  missing poll, and treats zero-client rows as absent. Failed or ambiguous
  polls never invent a switch.

## Server 0.26.102 - 29 November 2026

### Catch-up stop ends the session at once

- Stopping a direct catch-up session now ends the session immediately instead
  of waiting for the 120 s watchdog. Previously the HTTP stop returned 204
  while the session and its producer job stayed alive until the idle read
  watchdog expired, so the viewer slot lingered for about two minutes and could
  hold an idle-gated task open. The watchdog remains in place as a safety net
  for a client that disappears without sending a stop.

## Server 0.26.101 - 29 November 2026

### Download recheck and contained guide overlaps

- A fifth admin-only assistant write tool, `download_recheck`, forces
  qBittorrent to recheck one torrent and verify its downloaded files. It uses
  the same preview, single-use 60-second token and audit trail as the other
  write tools: the confirmation call is token-first, it refuses a hash or name
  that does not match the previewed item, and qBittorrent only accepts a torrent
  in a recheckable state. The torrent is paused while checking and resumes
  afterwards, and the family agent is denied.
- The guide now prefers a long real block over a short real programme that sits
  wholly inside it, so a live-event block emitted alongside the base schedule no
  longer takes both rows down. Only blocks longer than three hours absorb a
  contained row; ordinary overlaps still drop both sides and count a conflict,
  and the "To Be Announced" rules are unchanged.
- The live-channel enumeration now asks Jellyfin for 2,000 channels instead of
  1,000, so lineups larger than a thousand no longer hide their tail.

## Server 0.26.100 - 29 November 2026

### Forward guide horizon actually applied

- The guide parser still clamped every programme to 24 hours ahead even after
  the refresh request asked for eight days. It now uses the requested window,
  so the XMLTV feed and the app guide carry the full week ahead as intended.

## Server 0.26.99 - 29 November 2026

### Seven-day forward guide

- The Dispatcharr guide refresh now pulls eight days forward as well as seven
  days back. The XMLTV export and the app guide therefore carry the full week
  ahead, removing the 24-hour forward limit that made the first cutover trade
  long fixture listings for catch-up history.

## Server 0.26.98 - 29 November 2026

### Seven-day guide export and assistant bandwidth control

- `GET /guide.xml` exports seven days of Tellybox's own guide archive as XMLTV,
  so Dispatcharr catch-up is no longer limited by upstream retention. The feed
  is LAN-only and, when `GUIDE_TOKEN` is set, requires `?token=`; it is sent
  `no-store` and returns 503 rather than an empty or history-only document.
- Guide parsing keeps a real programme when it overlaps a coarse "To Be
  Announced"/TBA placeholder instead of dropping both. This restores channels
  such as QUEST, whose schedule was entirely obscured by placeholder blocks.
- A fourth admin-only assistant write tool, `bandwidth_limit`, sets or clears
  the upload cap. It uses the same preview, single-use 60-second token and
  audit trail as the other write tools; the family agent is denied.
- Family sessions now record their rules signature and are recreated once when
  the persisted rules are older than the current release, so a tightened deny
  cannot be bypassed by an existing chat.

## Server 0.26.97 - 29 November 2026

### Stream resilience and source switching

- Mid-stream VOD playback moves to the next provider source when the current
  source stops making progress, instead of ending the session. The failed
  source is remembered for that playback and skipped on the retry, which
  resumes at the saved position.
- Relay live playback reopens the channel after an upstream drop, keeping the
  same encoder and output alive for up to 15 seconds before giving up.
- The player shows a short "Trying another source..." or "Reconnecting..."
  overlay during a switch and dismisses it on recovery. Compatibility and
  client-capability retries keep their existing priority.

## Server 0.26.96 - 29 November 2026

### Assistant download control and relay VOD failover

- A third admin-only assistant write tool, `download_pause`, pauses or resumes
  one qBittorrent torrent. It uses the same preview, single-use 60-second token
  and audited target as `download_remove`; the family agent is denied.
- Relay-media VOD playback now tries the next ordered provider source when the
  current source fails to open or prepare. Compatibility, client-capability,
  auth and cancellation errors still fail closed without a provider retry.
- qBittorrent pause and resume verify the resulting state and treat an
  unanswered request as unknown rather than retrying it.

## Server 0.26.95 - 29 November 2026

### Assistant writes and provider resilience

- Two admin-only assistant write tools: remove a qBittorrent torrent (keeping or
  deleting its files) and request a film or series through Seerr. Both use a
  preview plus one-use confirmation token; the family agent is denied.
- VOD playback now tries the next provider source when the current source fails
  to open or prepare, instead of failing the title immediately. Compatibility
  and client-capability errors still fail closed without a provider retry.

### Continue Watching and app polish

- The Android TV and web Continue cards show a progress bar and one clear
  status pill (Resume, Next up, or minutes left). The 30-day inactivity rule and
  newest-first order are unchanged.
- Android 0.26.65 / build 119 carries the assistant, Continue and navigation
  polish.

### Source-side names

- The TD136 adapter cleans empty bracket shells from display titles at the
  source, so `[][][]` no longer reaches Tellybox. Meaningful brackets and
  non-Latin titles are preserved.

## Server 0.26.94 - 29 November 2026

### Assistant security, chat reliability and polish

- A viewer app on the home network keeps the viewer role. An app credential
  now always decides the role; `jserverLocal` only gives implicit admin to a
  plain local browser with no app token.
- Viewer SSE text is scrubbed as one turn, not one chunk at a time, so a
  secret, IP or path split across stream chunks cannot be reconstructed.
- New chat interrupts the running session before forgetting it; Stop only
  reports success after the server confirms it. Late responses cannot repaint
  a reset chat.
- The assistant popup is a true modal for keyboard users, with inert
  background content where supported, 40 px controls and a wrapping header.
  The web and Android surfaces keep the quiet "Checking Tellybox" status and
  brief answers.

### Continue Watching and Home

- Continue Watching now drops items that have not been continued for 30 days;
  `CONTINUE_MAX_AGE_DAYS` overrides this on the server (`0` disables it). The
  newest activity stays first, with one card per series.
- Home reserves skeleton space for deferred Continue and episode rails so a
  late response does not push painted shelves down.
- "Next up" and "New episodes" are separate rails: Next up follows progress,
  New episodes only shows a pick whose premiere is within 30 days. Provider
  filenames no longer repeat the episode number in the card meta line.

### Names, search and return

- Episode names use Unicode letters and numbers when deciding whether a title
  is meaningful, so Japanese and accented titles survive. Quality tags are
  stripped only at the edges, so "The HD Experience" is not shortened.
- Search stays films, series and live channels only. Closing a title opened
  from Search or Discover returns to that page with a verified marker; a
  copied link falls back to the same-origin list instead of walking unknown
  history. Escape and the Close button share one path.

## Server 0.26.93 - 28 November 2026

### Assistant security and read/UX completion

- The web launcher now opens an in-page chat panel (the webchat popup) instead
  of navigating to `/agent`: history, new chat, full-page link and close, with
  the same markdown, streaming, tool chips and approval cards. It loads
  lazily on first use and falls back to `/agent` if the assets fail. New
  owner-scoped routes: `GET /api/agent/history`, `POST /api/agent/new`,
  `GET /api/agent/transcript` (text rows only, redacted for viewers).
- Discovery season pickers show each season's release year (for example
  "Season 2 · 2019 · 13 episodes") using Seerr's season air date.
- Search lists films, series and live channels only; individual episode names
  are no longer result rows. Episode titles from providers that store empty
  bracket groups ("[][][]") display as "Episode N" or their real title.
- Closing a title that was opened from Search or Discover returns to that
  page instead of Home.
- The assistant has a read-only `title_lookup` (local library plus request
  catalogue, with open/request links) and answers title questions in one line.
  Tool activity is a single "Checking that for you…" status, not a log chip per
  call, and answers no longer list unrelated search hits or internal details.

- Optional add-ons share one grid: Sonarr/Radarr and the hand-written
  qBittorrent, Home Assistant and Ask Tellybox rows now keep the same 8px gap.
  The old markup had the generated list in one container and the other three
  rows as siblings, so their spacing could not match. The setup stylesheet and
  script share a new cache key.

- Secure assistant egress is the default: the agent runs only on the internal
  network and reaches the model through the allowlisting proxy. The old direct
  layout is a clearly marked development fallback.
- Redaction covers prefixed secret identifiers, JSON `apiKey`/`key`, escaped
  JSON and bearer headers. `/proc/*/environ` is denied to read, grep and shell.
  Family loses all read/glob/grep access; it keeps the typed tools only.
- The family agent cannot call `tellybox_playback_diagnose`.
- Tellybox joins the assistant network as `jserver`; the MCP door, `AGENT_URL`
  and the `:8990` setup probe resolve without manual network commands.
- New `watching_now`, `users_status` and admin-only `playback_diagnose`
  read tools. `users_status` returns counts only: Tellybox devices by
  status/role, Jellyfin users and Dispatcharr accounts.
- `arr_queue` and `downloads_status` add `uniqueSizeBytes` and
  `duplicateRows` per download/hash, so stale duplicate queue rows cannot be
  summed into a false total.
- `requests_status` returns totals across all Seerr pages in one call; the
  agent does not need to fetch five pages to answer "how many pending".
- `/agent` renders sanitized markdown (tables, code, links, lists) without raw
  HTML or javascript links, and streams at a bounded rate.
- The admin-only chat launcher appears on local/admin pages and is hidden on
  `/agent`, login, share and player pages.
- Shell `curl` and `wget` are hard-denied; the prompt and AGENTS files require
  typed tools for data and never probing endpoints from shell.
- Read-only Tellybox tools show as "Checking Tellybox" in the transcript.

## Android 0.26.65 - 29 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

- Continue Watching cards now show a progress bar and a single status pill:
  Resume, Next up, or the minutes left. The 30-day inactivity rule and
  newest-first order stay the same.
- Assistant, home-restore and preview fixes from 0.26.64 are included.

## Android 0.26.64 - 29 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

- Search result focus is restored when returning from a title, and a page that
  was still loading keeps its loaded sections, query, scroll and focus instead
  of being rebuilt from scratch.
- A cached Home launch updates the "Because of your likes" shelf when the
  background refresh arrives, without moving focus.
- The assistant screen loads the current chat, shows a quiet checking state,
  supports New chat and Stop, ignores per-tool rows, and scrolls to the newest
  answer.
- Continue Watching uses the same 30-day inactivity rule as the server.
- Episode titles use Unicode-aware cleanup, and quality tags are removed only
  at the edges of a name.
- Home separates "Next up" from "New episodes" and reserves shelf space while
  deferred rails load.

## Android 0.26.63 - 29 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

- Returning from a title opened in Search restores the focus (and scroll) to the
  result that was chosen, instead of dropping focus to the window default.

## Android 0.26.62 - 29 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Tidier film and episode screens

- The detail hero now uses the width of the screen: a 360dp panel, a 720dp copy
  column, a larger title and a 15sp synopsis. The dead band before Similar
  titles is gone and the carousel dots sit inside the home hero.
- Metadata is a row of icon chips (year, rating, runtime, certificate, source,
  up to three genres) instead of one grey line.
- Actions are labelled with icons: Play, Watched, My List, Like, Dislike,
  Go to show and Info, so nothing is an unlabelled mystery button. Secondary
  labels use 13sp so the row fits 960dp without clipping.
- Episodes show a "S6 · E6 · Judgement Day" identity line, the "N episodes left
  this season" text is a pill, and the transient "Liked" caption no longer
  replaces the action caption line.

## Android 0.26.61 - 28 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Continue Watching survives a pause; faster TV home

- A paused episode no longer disappears from the TV Continue shelf. The
  availability lookup now drops an episode only when the series answered
  completely and that exact episode was proven absent; a timed-out or partial
  answer keeps the remembered card at its remembered position.
- Pausing persists immediately instead of waiting for the next 10-second
  heartbeat, so an idle timeout cannot lose the last few seconds.
- The TV home rails are saved across launches and painted from disk on a cold
  start, with the normal refresh running behind them.

## Android 0.26.60 - 28 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Voice search returned safely, plus platform search

- The TV app is now searchable by the system assistant: the remote's mic button
  can send a query to Tellybox's search screen (ACTION_SEARCH). Tellybox launches
  nothing, so this path cannot restart the launcher.
- Optional in-app mic key on the TV search screen, **off by default**. It uses
  SpeechRecognizer in-process (RECORD_AUDIO, a `<queries>` entry for the
  recognition service, and a non-required microphone feature). It never starts
  another app's recognizer activity — that hand-off is what restarted the TV in
  0.26.58. One attempt per press, a 12-second timeout, and a persisted
  auto-disable after a terminal service failure.
- The key only appears when the TV exposes a recognition service; on sets that
  do not (for example Fire TV) the A-Z keyboard remains and nothing is launched.

## Android 0.26.59 - 28 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### TV voice search removed; TV search keyboard tidied

- The TV search screen no longer offers Voice search. `ACTION_RECOGNIZE_SPEECH`
  resolves to the launcher's assistant on most TVs, and when that responder has
  no microphone or is broken, its crash restarts the launcher (a full TV reboot
  on the owner's set). The remote A-Z keyboard remains the input.
- The TV keyboard keeps one key width on every row: the short V-Z row is padded
  instead of stretching five keys, and the bottom Space/Delete/Clear/Search row
  now has the same 8px gap between buttons (Delete and Clear previously had no
  margin at all).
- Settings' Android notification link and the share chooser no longer crash on
  TVs that do not handle those intents; they show a message instead.

## Android 0.26.58 - 28 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Admin-only Assistant

- Adds an Assistant row and screen for administrators only. The screen asks the
  existing Tellybox gateway, so playback, downloads and stack answers come from
  the server's typed tools rather than direct Jellyfin, *arr or shell calls.
- The row is hidden for viewers and the server still enforces the admin role and
  the assistant enable switch.
- Existing player timeout and Continue watching behaviour is unchanged.

## Server 0.26.91 - 28 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Optional assistant

- Adds the `/agent` page and `/api/agent/*` gateway. The runtime is OpenCode,
  reachable only on loopback or the private compose network; Tellybox is the
  only door.
- Local browsers and approved admin apps get the full `admin` agent. Approved
  viewer apps, remote browsers and home browsers get the restricted `family`
  agent: read, glob, grep and questions only, with no shell, edit or subagent
  tools. `fullFamily` stays false.
- Settings gains an on/off toggle backed by `auth-data/agent.json` (default
  `{"enabled":false}`). `GET/POST /api/agent/config` is admin + same-origin,
  audited as `agent_config`, and takes effect without a restart.
- Precedence: `auth-data/agent-disabled` > `AGENT_ENABLED=0` > `agent.json`.
- Viewer output is redacted; admin output is raw. One audit line per ask, stop,
  permission reply, toggle and failure, with a redacted preview.
- Git upload is denied in the agent config and policies. The runtime has no git
  credentials, no Docker socket and no auth-data mount.

### Assistant read surface

- Adds typed, read-only tools in the Tellybox process: `stack_status`,
  `library_search`, `library_presence`, `downloads_status`, `downloads_item`,
  `requests_status`, `dispatcharr_channels`, `dispatcharr_health`,
  `dispatcharr_accounts`, `dispatcharr_streams`, `dispatcharr_epg`,
  `arr_queue`, `arr_history`, `arr_wanted`, `arr_health`, `arr_indexers`,
  `disk_status`, `logs_tail` and a disabled `containers_status` placeholder.
- The tools are exposed to OpenCode through a minimal MCP door at
  `/api/agent/mcp`, registered before the browser auth gate and protected by
  `AGENT_TOOL_TOKEN` plus a private-address check. The token never reaches a
  browser. OpenCode is configured to call it at `http://jserver:8082`.
- Missing configuration returns `{configured:false}`. Row caps, byte caps and
  redaction apply. There is no raw SQL, raw URL fetch or write tool.
- `auth-data/arr.json` enables Sonarr, Radarr, Prowlarr and Bazarr reads.
  qBittorrent, Seerr, Jellyfin and Dispatcharr reuse the credentials Tellybox
  already holds. The Dispatcharr reads use fixed read-only HTTP routes rather
  than a Postgres dependency; the handover's `pg`/`auth-data/dispatcharr.json`
  path is left for a later phase.

### Activity

- A remote installation-password session can now read the full Activity log,
  matching the page, summary and streams. App credentials keep the stricter
  app-role check, so a viewer token on the LAN cannot inherit owner access.

## Android 0.26.57 - 27 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Continue watching after a timeout

- A pause or viewing timeout now returns to a freshly rebuilt Home instead of the
  stale page left behind when playback started. Continue watching therefore shows
  the episode that was just being watched, not the previous one.
- The latest unfinished episode of a show remains the single Continue card; the
  normal stop and still-watching paths keep the same behaviour.

## Server 0.26.90 - 27 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Safari playback

- Safari on macOS now uses its native HLS pipeline instead of hls.js/MSE. This
  avoids the MSE buffering stalls, the automatic 1.5x live catch-up rate, and the
  TS/HEVC failures that made Safari speed up or refuse to play.
- Safari's capability probe now follows the native pipeline it actually uses, so
  the server chooses a compatible H.264/AAC stream rather than an MSE-only one.
- Chrome, Edge, Firefox, Android and the apps keep their existing hls.js or
  native playback paths.
## Server 0.26.89 - 27 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Device pairing recovery

- The account page now accepts the approval code shown by a pending phone or TV,
  not only a separate link code. Entering the TV's code links and approves that
  device directly.
- An expired pending request no longer locks the same hardware out. "Connect
  again" creates a fresh request; at home it is approved automatically, and a
  revoked device still needs an administrator.
- The account page now says the code comes from the device, and no longer
  suggests the page generates one.
## Android 0.26.56 - 25 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Faster TV home

- The hero and main rails no longer wait for Continue watching or Next episodes.
  The static rails load together and paint first; the personal shelves drop into
  their usual place underneath as soon as they are ready.
- Returning to Home reuses the same rails for five minutes and refreshes them in
  the background, so it appears immediately instead of showing a spinner.

## Android 0.26.55 - 25 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Search and navigation

- TV Search opens on suggestions instead of the Android system keyboard: recent
  searches, popular titles, and Films/Series/Live TV/Discover shortcuts.
- TV typing uses a remote-friendly A-Z grid with Space, Delete, Clear and
  Search. The Android system keyboard is never opened.
- Voice search is offered when the device has a recogniser.
- Results are grouped as Films, Series, Live TV and Not in your library yet,
  with empty groups hidden and the first result focused.
- Search is now the first item in the TV rail and a bottom-nav tab on phones.
- Phone search shows recent and popular suggestions before typing, then the same
  plain-language result groups.

## Server 0.26.88 - 25 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Dispatcharr VOD startup and stalls

- A proven copy/remux plan is cached per source and audio track, so a repeat
  play, seek or replacement skips the keyframe and tail probes that opened the
  provider several times before the first segment.
- Cold copying samples the start, middle and tail in parallel with a bounded
  provider timeout, instead of stacking four sequential opens. A slow provider
  falls back to transcode within the budget.
- A transient provider HTTP failure mid-playback now reopens the encoder once at
  the same segment instead of failing the whole title with "Playback
  interrupted". A persistent error still fails on the second attempt.

## Server 0.26.87 - 25 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### VOD startup

- Local films and episodes that the browser can decode are now remuxed by the
  in-process HLS player instead of waiting for Jellyfin's large 200M/1G probe
  HLS job. In testing the first segment arrived in under a second instead of
  about twenty. The path only runs when copy/remux is proven and falls back to
  Jellyfin's transcode otherwise.
- The web buffering warning no longer counts initial preparation before the
  first frame, so a slow start cannot show "Playback is struggling".

## Android 0.26.54 - 25 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### VOD startup

- Phone and TV wait for the first presented frame before the buffering warning
  can count preparation time. A slow VOD start no longer looks like a stall.

## Server 0.26.86 - 24 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Discover

- Streaming services now opens with **New this week**, **Top rated this week**,
  **New on Netflix**, **New UK titles**, **New on UK services**, and a
  new-release shelf for Apple TV, Disney+, Prime Video and Paramount+.
- Each shelf is cached separately on the server and preloaded by the daily
  warmer, so the landing page is one request instead of one per service.
- Shelves use UK release and premiere dates. They do not claim a title was added
  to a streaming service this week when TMDB only knows its original release.

## Android 0.26.53 - 24 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Discover

- Streaming services shows the same new-release shelves as the web:
  New this week, Top rated, Netflix, UK titles, UK services, and each other
  service.
- The shelves come from one cached server response. Older servers keep the
  existing per-service rails as a fallback.

## Server 0.26.85 - 23 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Web branding

- The boot, login, settings and maintenance screens use the transparent Tellybox
  wordmark instead of the old logo with a black tile behind it.

## Server 0.26.84 - 23 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Installation settings

- The Optional add-ons list is more compact: tighter row padding and gaps,
  smaller titles and state pills, and a shorter chevron.

## Android 0.26.52 - 22 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### TV updates

- TV no longer uses the small update prompt. When an update is found it opens the
  branded update screen directly, shows download/verification progress, and
  relaunches into the TV home after Android installs it.
- **Your TV > App updates** opens the same screen on demand and shows the
  installed version.
- The left menu is tighter: all ten items fit on screen without scrolling, and the
  header uses less vertical space.

## Android 0.26.51 - 22 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### TV

- The clock is pinned to the top-left corner of the screen instead of living in
  the navigation menu.

# Changelog

User-facing changes in Tellybox releases. Server and Android versions are independent.

## Android 0.26.49 - 22 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Updates

- The update screen now carries the Tellybox wordmark, and a finished install
  reopens the app automatically instead of asking you to reopen it yourself.

### TV

- Up and Down inside the left menu now stay in the menu, wrapping at the top and
  bottom. Right enters the page; the menu no longer jumps sideways at its end.
- Coming Soon mixes sport fixtures into the same day tiles as film and series
  releases. A fixture tile tunes its first channel; hold for details.
- The live guide has a Sport filter beside All channels and Favourites on both
  TV and phone. It lists today's fixtures with tuneable channel buttons. The phone
  no longer adds a separate sport button above its guide.

## Android 0.26.45 - 22 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Sport

- Tapping a sport fixture tunes its first channel instead of opening a popup.
  The other channels on the fixture remain one tap away.
- The Live TV Sport today list expands in place above the guide; TV hides the
  guide while the fixture list is open.
- On Coming Soon and the phone Home rail, hold a fixture for its details.

## Server 0.26.83 - 22 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Live TV and the guide site

- The web Live TV Sport on TV strip now appears only when a sports category is
  selected (Sports, Sky Sports, TNT Sports), not on All channels or other
  categories.
- The installation guide header uses the same transparent Tellybox wordmark as
  the apps.
- An episode in the web detail view shows its season and episode number and has a
  **Go to show** button for the parent series.

## Server 0.26.81 - 22 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Artwork

- Series episode lists keep each episode's own local still. Episode lists saved
  before this fix are repaired when read, so no restart or cache expiry is
  needed.
- Episode thumbnails load immediately rather than waiting on a deferred image.

## Android 0.26.44 - 22 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Artwork

- Episode rows no longer leave a blank image when a local episode is merged with
  a streamed duplicate whose provider artwork route is missing. The episode
  keeps its own still, or falls back to the series backdrop.

## Server 0.26.78 - 22 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Artwork

- A series detail page keeps each local episode's own still instead of a broken
  streamed `art/series/<id>` alias; an episode with no still uses the series
  poster, and the web list prefers the series backdrop in its 16:9 slot.
- The repair happens when local and streamed episodes are merged, so web, phone
  and TV show the same image.

## Android 0.26.43 - 22 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Live TV

- Sport today is a section of its own rather than permanent furniture. On TV and
  phone it is a single "Sport today - N fixtures" button above the guide; open it
  to see the fixtures and tune a channel.

## Server 0.26.77 - 22 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Live TV

- Sport today is now a collapsible section above the guide instead of an
  always-open block. The summary shows the fixture count; open it to see the
  cards and tune a channel.

## Android 0.26.38 - 22 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Phone

- Home has a Sport on TV rail with the next fixtures, the channels in your
  lineup that show them, and tap-for-details including fighters and notes.

## Server 0.26.75 - 22 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Live TV and Discover

- The Live TV page has a Sport today strip above the guide, listing today's
  fixtures on your channels; a channel button tunes it immediately.
- Discover shows a clear source line (Local or Streamed · provider) instead of
  a floating note. Films and series list their cast.
- A series already in the library no longer asks to request a local copy: its
  available seasons show Open season links, and only missing seasons keep a
  request checkbox. The separate "Browse available episodes" button is gone.
- A title that is not in the library now says "Not in your library" instead of
  "Status not checked".

## Server 0.26.74 - 22 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Coming soon

- Each channel in a fixture's details is now a link: choose one to open Live TV
  tuned to that channel.
- An available film or series says "Available now · in your collection" and
  offers Watch now. A released title that is not in the collection says so
  plainly instead of implying it can be played.

## Server 0.26.73 - 22 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Settings

- Settings > Server > Sport on TV lists every sport the listing source provides,
  with a checkbox for each, the football scope and an on/off switch. The current
  next-three-days count appears beside each sport. Only a local administrator
  can save; viewers see the resulting board read-only.

## Server 0.26.72 - 22 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Coming soon

- The calendar day marker now shows an icon and count for each sport on that
  day (up to three, then a +N), instead of one dot and a total. A day with
  football, cricket and boxing shows all three at a glance.

## Server 0.26.71 - 22 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Coming soon

- Each fixture card shows a pictogram for its sport next to the name, such as a
  ball, boxing glove, race helmet or skier, so a mixed sport list scans faster.

## Android 0.26.42 - 22 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Live TV

- The TV and phone guides show today's sport above the listings, with a channel
  button that tunes it straight away. Only fixtures on your channels appear.

## Android 0.26.41 - 22 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Sport

- Sport cards on the TV can be reached with the remote and open a details
  dialog with the competition, time, your channels and the fighters or notes.
- The UK football filter recognises sponsored and round-suffixed competition
  names such as Premier Sports Cup Final, FA Cup Second Round and Sky Bet
  Championship, so valid fixtures are not hidden.

## Android 0.26.40 - 22 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Sport

- The TV sport board and the phone Sport on TV rail now have a day strip: All,
  Today, Tomorrow and the following days, each showing the busiest sports with
  their counts. Tapping a day filters the fixtures; tapping All restores them.

## Android 0.26.39 - 22 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Sport

- The TV sport board and the phone Sport on TV rail show the same sport
  pictograms as the web page.

## Server 0.26.70 - 22 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Coming soon

- The fixture panel is labelled Sport on TV, not Football on TV, now that it
  carries MotoGP, skiing and every other televised sport alongside football.
- A day with nothing scheduled no longer draws an empty square in the
  recently released and next seven days calendar; the weekday columns keep
  their alignment.
- The calendar's fixture marker uses a neutral dot and counts every sport,
  rather than implying a football match.

## Android 0.26.37 - 22 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### TV

- Coming Soon has a Football on TV board below the calendar, showing only
  channels in your lineup. The UK-only filter matches the web panel, including
  sponsored competition names, and turning it off shows every competition.
- Opening the guide from the menu starts at the top of the guide rather than
  the last channel. Coming back from playback still returns to the channel you
  were watching, including a channel changed inside the player.
- The guide header and unused 24/7 and Record actions are gone, giving the
  listings more room.

### Playback

- The player keeps a larger buffer and ignores a brief backward timestamp jump
  when the new stream still covers the viewer's place, matching the server fix.

### Library

- An episode offers All episodes, which opens its series, and failed episode
  artwork falls back to the series poster instead of an empty card.
- The TV logo has a transparent background.

## Server 0.26.69 - 22 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Coming soon

- The sport board now covers boxing, MMA/UFC, rugby, cricket and the other
  sports carried by livesportontv.co.uk, merged and de-duplicated with the
  existing football fixtures. Each card still names only channels in your
  lineup, and combat-sport cards show the fighters in their details.
- The UK-only filter now applies to football only; turning it on no longer hides
  boxing or other sports.
- A local administrator can switch the board off, choose which sports appear,
  and scope football to UK competitions or all football. Viewers can read the
  settings but cannot change them.
- Each fixture's details name its source, and the sport label matches the
  fixture instead of always saying football.

## Server 0.26.68 - 22 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Playback

- Live and 24/7 playback keeps a 30-second back buffer and a narrow live-sync
  speed range, so a brief source reconnect is ridden out rather than jumping the
  timeline. A backward timestamp jump still keeps the viewer's place when the
  new stream covers it, otherwise it returns to the live edge.
- The Android apps get the same discontinuity guard and a larger player buffer
  in the next app release.

## Server 0.26.67 - 22 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Coming soon

- The Football on TV panel now sits below the recently released and next seven
  days calendar, matching the page order the owner requested.

## Server 0.26.66 - 22 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Coming soon

- Football fixtures are a first-class panel above the calendar, showing only
  channels in your lineup and a UK-only filter (remembered in the browser).
- Fixture days carry a small marker in the calendar so sport is visible without
  hunting for a tab.
- The collapsed "Browse all upcoming" control is replaced by a compact, always
  visible browse section with an Episodes | Films switch.
- The layout uses auto-fill and auto-fit columns, so wide screens do not leave
  fixed empty columns.

## Server 0.26.65 - 22 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Home and Activity

- A browser recognised as being at home through the public address now shows the
  home connection icon before playback, and the read-only Activity view is
  available there, matching the local entry. Remote viewers still need an
  administrator. The torrent queue and media deletion remain administrator-only.

### Playback

- A live or 24/7 source that reconnects and restarts its timestamps earlier no
  longer drags playback backwards. The player keeps the viewer's place when the
  new stream still covers it, otherwise it returns to the live edge.

### Media deletion

- A local administrator can permanently delete a local film, episode, season or
  series from Jellyfin, including its files, from **Settings -> Delete media**.
  The screen searches the local library, previews the exact file count and size,
  requires the title to be typed, refuses streamed titles and anything currently
  playing, and records the deletion in Activity. A Jellyfin administrator API
  key is required. There is no recycle bin.

## Server 0.26.64 - 22 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Coming soon

- The window is seven days back and seven days forward.
- The calendar is one Monday-first grid, so a Monday always sits above a Monday;
  past days keep their column and render quietly when nothing landed.

### Sport on TV

- A Sport section lists the next three days of UK televised football from
  live-footballontv.com, cached for six hours. Only channels in the lineup are
  named, and a UK-only filter is on by default. It is a fixture board, not a
  launcher.

### Household devices

- Link a phone or TV with a short code from a signed-in account. Phone and TV
  allowances are separate (default one each; 0 means unlimited), and a device can
  be removed to free a slot. Manual approval and linking remain available.
- Hardening: re-linking a device as another platform cannot bypass the new
  allowance, unknown device polls cannot exhaust the linking throttle, and the
  status route requires the same local-or-HTTPS transport as start.

### Catch-up

- A rolling eight-day guide archive keeps catch-up history independent of
  Dispatcharr's own retention window.

### Copy and layout

- 25 measured copy fixes, orphan control (text-wrap), named Refresh buttons and
  distinct guide links.

## Server 0.26.63 - 21 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Maintenance

- Turning maintenance on no longer risks taking the server down when stopping a
  session fails - for example when a relay worker is already unreachable, which
  is exactly the situation maintenance is for. The failed stop is ignored and the
  viewer is still refused by the maintenance gate.

### Coming soon

- Only the episode a card actually represents keeps its library link. Earlier
  episodes in the same card no longer open the chosen one.
- `?title=` deep links now match numeric ids, so a shared link opens the right
  title instead of silently doing nothing.
## Server 0.26.62 - 21 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Coming soon

- A TV card now links to the library only when that exact episode is present.
  If it is not, the card opens the details panel instead of starting episode one
  of the series, which was a different episode from the one on the card.
## Server 0.26.61 - 21 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Coming soon

- Clicking a TV title now opens the episode shown on the card. Previously the
  card carried only the series, so a recent S28E12 opened the show at episode 1.
- The exact episode is resolved through the existing episode lookup and linked
  by its own id. If it cannot be resolved, the link falls back to the series, so
  it is never worse than before.
- No extra provider requests; the lookup shares the existing episode cache.
## Server 0.26.60 - 21 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Coming soon

- The calendar now covers the last 14 days as well as the 90 ahead, so recent
  releases no longer disappear the day after they land.
- Recently released titles are labelled as released instead of looking like a
  scheduling mistake.
- A title that is already in your library now opens there when clicked. Titles
  you do not have keep the existing details panel.
- Ownership is matched by TMDB id against the catalogue already in memory; no
  extra provider request is made, and a catalogue lookup failure simply leaves
  the titles without library links.
## Server 0.26.59 - 21 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Refresh notifications

- A separate, revocable credential lets the nightly refresh report its result to
  the server, which delivers it through the admin push that already reaches the
  phone apps.
- The ingest endpoint is POST-only, body-capped, field-checked, rate-limited and
  never accepts the Home Assistant token or an app/session credential.
- The admin surface mirrors the Home Assistant token flow: create, rotate,
  revoke.

## Server 0.26.58 - 21 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Home Assistant compatibility

- The statistics schema stays at version 1. The new fields are additive, and an
  older integration rejects any version it does not know; bumping it took a
  working dashboard offline.
- Only raise the schema version when clients can negotiate, and keep the
  previous version accepted for at least one release.
## Server 0.26.57 - 21 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

### Home Assistant

- Seven more sensors: viewers now, paused streams, plays, failed plays, host
  uptime, memory total and memory available.
- A maintenance binary sensor, on while maintenance mode is active.
- The statistics payload is now version 2. Older v1 payloads still parse, and a
  field the server does not send reads as unavailable rather than zero.
- All additions are aggregate counters; no titles, account identities, addresses
  or provider URLs are exposed.

## Server 0.26.56 - 21 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

Web only.

### Accounts

- The Email accounts list now shows watch time per account on the row itself:
  total watched, and today's time against any daily limit.
- A Sort control offers Status, Most watched, Recently seen and Name, so a
  household with several accounts can find the heavy viewer or the quiet one
  without opening Activity.
- Rows keep their existing height; the usage is one line, not another panel.

## Server 0.26.55 - 21 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

Web only.

### Episodes

- Episodes with no still of their own now show the series poster instead of a
  blank square. This applies to the episode list inside a series on both the
  phone and the TV app.
- An episode that does have its own still keeps it. A series with no image at
  all still shows nothing rather than an invented image.
- The recently released TV rail keeps its existing parent-artwork behaviour.
- Recently released TV now lists your own library shows before streamed ones, then newest first. This is the rail the TV app's Home screen uses.

## Server 0.26.54 - 20 November 2026
**Not a public source release.** This entry documents the reviewed private home
installation.

Web only.

### Live TV

- The timetable now fits the screen: about three hours on a phone, six on a
  tablet and the previous span on desktop, instead of a fixed 950px grid you
  had to drag sideways. The channel column stays put while the hours scroll.
- "Swipe across to look ahead" only appears when there is actually more to see.

### Coming soon

- The seven-day calendar stays the primary view. The duplicate full grid now
  sits behind "Browse all upcoming" instead of filling the page.

### Maintenance

- A viewer who is still allowed during maintenance (for example local access
  while only remote is blocked) now sees a banner saying maintenance is on.
- Turning maintenance on now ends only the sessions the chosen scope covers:
  a remote-only activation no longer interrupts local playback.

## Android 0.26.36 (build 90) - 21 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

Apps only.

### Notifications

- The gateway push device key and any pending removal tokens are now encrypted
  with the device Keystore, matching how the sign-in token is already stored.
  Existing values are migrated once, in place.
- If that key can no longer be decrypted, the app treats the device as no longer
  registered, clears the unusable secret and allows re-registration, rather than
  failing silently.

## Android 0.26.35 (build 89) - 21 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

Apps only.

### Downloads

- The download index is no longer read on the main thread. Resuming the app,
  the acknowledgement checks, the three-second downloads refresh and the
  "remove watched downloads" action now read it on one background thread and
  post the result back.
- The boot receiver does the same, using a background broadcast slot and always
  finishing, so a large download list no longer risks a startup ANR on slower TV
  hardware.
- What is acknowledged, deleted or resumed is unchanged; the exact-once
  ownership rules and the visible wording are untouched.

## Android 0.26.34 (build 88) - 21 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

Apps only.

### Updates

- The update check now understands signing-key rotation. An app signed with a
  newer key in the same lineage is accepted, and an unrelated key is still
  refused before the installer opens. Previously a future rotation would have
  refused every update.

### Sign-in

- If this device's stored sign-in can no longer be decrypted (for example after
  an OEM lockscreen reset or a restore onto new hardware), the app now says
  "Sign-in expired on this device. Connect again to restore access." instead of
  silently enrolling as a brand-new device.

### Viewing history

- Resume points and history are now kept apart by a SHA-256 account fingerprint
  rather than a 32-bit hash that two different accounts could collide on.
  Existing progress is adopted once, and ambiguous legacy data is left alone
  rather than guessed at.

## Android 0.26.33 (build 87) - 21 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

Apps only.

### TV player

- A viewing-allowance notice now appears in the player and can be dismissed,
  instead of the limit only showing up as an error later.
- When playback struggles, the trouble panel offers a direct "Lower quality"
  action rather than making you leave and start again.
- A timeout or policy stop now explains itself in a dialog and waits for you to
  close it. Previously the still-watching monitor finished the player underneath
  the dialog, which is why this batch was held back until the cause was found.
- Larger status text and a clearer end-of-episode "Next episode" block at
  ten-foot size; guide tabs are sized so their labels are not clipped.

### Fix

- Abandoning the still-watching monitor now marks it ended, so its own shutdown
  no longer closes the player while a dialog is open.

## Android 0.26.32 (build 86) - 21 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

Apps only.

### Maintenance screen

- The TV app now takes over the whole screen during planned maintenance instead
  of dropping a small box into the page: animated Tellybox wordmark, a friendly
  "Back in a tick", and one line explaining that it will recover by itself.
- It retries automatically every 30 seconds, so a TV left on recovers without
  anyone touching the remote. "Try now" is there if you are impatient.
- The phone app uses the same wording instead of the formal maintenance line.

## Android 0.26.31 (build 85) - 20 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

Apps only.

### Fixes

- Casting no longer stops working after the first playback session. The Cast
  SDK was being given the player's own executor, which is shut down when that
  player closes; it now uses the process-wide main executor.
- A backgrounded player stops reporting progress and running its episode timer
  instead of posting every ten seconds indefinitely. It resumes reporting when
  brought back to the foreground.
- Rotating the phone no longer cancels an in-progress app update or TV
  installation download.
- The boot receiver for resuming downloads is no longer exported to other apps.
- A response larger than 16 MB is refused instead of being read into memory
  without limit.
- The configured server origin and capability flags are now published safely
  across threads.

## Android 0.26.30 (build 84) - 20 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

Apps only.

### Maintenance

- When the server is deliberately taken offline for maintenance, the apps now
  say so plainly: "Tellybox is down for maintenance" with the server's message
  and a Try again action. Previously this appeared as a generic connection
  failure, which made a planned outage look like a fault.
- The phone and TV error screens keep the normal connection guidance for any
  other failure.

## Server 0.26.53 - 20 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

Server and web.

### Maintenance mode

- Tellybox can now be taken offline deliberately, for everyone, for remote
  viewers only, or for the home network only.
- Enabling it disconnects anyone currently watching; it does not merely refuse
  new starts.
- While it is on, the site shows a branded maintenance page and API calls return
  a clear maintenance response with a retry interval, instead of a generic
  failure. Apps will show the same screen in their next build.
- Administrators are never locked out: the local settings page, an approved
  admin app and the owner session can always get in and switch it off.
- A command-line switch can change the state even when the server itself is
  unhealthy.

## Server 0.26.52 - 20 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

Web only.

### Fixes

- A brand-new installation no longer shows an empty Home with no explanation.
  The setup message and an installation-settings link now appear on the page
  itself instead of inside a hidden section.
- A failed playback start offers **Try again** as well as compatibility mode,
  instead of forcing the compatibility path for a transient error.
- A failed collection or Discover load offers a real retry. It no longer
  reuses "Show more" as a retry button or leaves a stale count behind.
- Recordings filtered to **Ready to watch** now exclude items whose file is
  unavailable. The empty message matches the active filter or search.
- Activity tabs wrap on small phones instead of clipping the last tab.
- Filter and segment chips meet a 40px touch target on phones, and the Home
  "More info" control is a full-size target with readable text.
- The Activity link labelled "Password settings" is now "Activity settings",
  which is where it actually goes.
- The Settings overview's Watching card switches to the in-page Watching panel
  instead of leaving for a duplicate page.
- If the server playback defaults cannot be loaded, the preferences panel says
  so rather than claiming a server default it does not know.

## Server 0.26.51 - 20 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

Server and web only.

### Home

- The first load of a session now shows a single branded loading state — the
  Tellybox mark pulsing — instead of per-row skeletons. It lasts only until the
  first Home payload is ready, and it is replaced by an honest message and a
  retry if the load fails. It never pulses forever.
- A new tab or a reopened browser paints Home immediately from a 15-minute
  per-account snapshot, then reconciles in the background. The snapshot is
  cleared on sign-out and is scoped to the signed-in account, so one person's
  Continue rail cannot appear for another on a shared browser.
- Home is materially faster. The feed memo was almost never written: its gate
  counted unproven candidates from before the final filter, so every warm
  request re-ran the whole pipeline. It now counts what the served feed
  actually contains, which is zero by construction, so repeat requests reuse
  the verified feed.
- The first Home load after a restart no longer wastes a rebuild while the saved
  catalogue is still being restored: the memo key is computed only after that
  one-time restore completes.
- Local artwork no longer waits on a provider logo lookup before returning the
  same-origin image route.

### Downloads

- The Everything filter no longer repeats the torrent total that the badge
  already shows.
- Unknown speeds are omitted rather than rendered as "Not reported".

## Server 0.26.50 - 20 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

Server and web only.

### Activity

- Activity is now for administrators only. Being on the home network is no
  longer enough: the page and its live-stream, download and qBittorrent summary
  data require an admin app, the local settings page, or an account linked to an
  approved admin app. The Activity entry is hidden from everyone else.
- The Activity page no longer flashes unstyled on a remote connection. The
  server used to point the stylesheet at a content-hashed CDN URL before
  checking that the file existed there; when it did not, the page waited for a
  failed request and a fallback. Styles and branding now stay on the server
  until the CDN copy has been confirmed.

### Downloads

- Each download is one compact row instead of a tall card: title, state, a
  progress bar with the percentage, and size, speeds, ETA and ratio on one
  line. Eight downloads now fit where two did.
- The long "Read-only monitoring" explanation is gone. The counts line no
  longer repeats the filter count already shown in the badge.
- Stalled and failed rows are marked, and unknown values are omitted instead of
  repeating "Not reported".

### Streams

- The upstream-stream card is now a compact summary: one line for source,
  profile, app and viewer, one line for the picked stream, a row of media chips
  (resolution, frame rate, codec, audio, container, average bitrate), and a
  metrics line for data, duration and connections.
- A single badge replaces the duplicated "Live" and "active" pills.
- The connection table no longer repeats App, Source, Profile or Format when
  every row matches the card above it.

### Recordings

- Recordings show their channel artwork again. Dispatcharr refused the logo
  URL for the new Horse & Country channel, so the cached image 404'd; the logo
  is now stored by Dispatcharr itself.
- Deleting a recording works again for an administrator away from home. The
  delete route used to accept only the home network or an admin app, so a
  signed-in owner elsewhere saw no delete control.

## Server 0.26.49 - 20 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

Server-only.

### Artwork

- Remote channel and VOD artwork no longer disappears after a catalogue import.
  A private artwork link that is still valid and still points at a channel that
  exists now serves that channel's current logo instead of returning 404 when
  the underlying logo id has changed. Local artwork was unaffected.

## Server 0.26.48 - 20 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

Server-only.

### Local playback

- A local file is no longer refused with Jellyfin's "bitrate exceeds limit". The
  server was sending its own 20 Mbps ceiling for local playback, so anything above
  that failed instead of direct-playing. Local viewers now get a ceiling above the
  source bitrate; remote playback keeps the chosen limit. A retry covers unusual
  profiles, and the error message is now readable if it still fails.

### Downloads

- Counts are no longer taken from a truncated sample. Every count is queried per
  filter, so a torrent outside the first page is still counted and listed, and a
  value that cannot be counted exactly is marked with a plus as a lower bound.
- Switching the filter while the visibility probe is in flight can no longer show
  one filter's rows under another.
- A failed probe no longer leaves an empty panel with no retry.
- An unknown qBittorrent version is treated as legacy rather than sending filters
  the server does not understand.

### Streams

- The Refresh button works inside the cache window.
- The unused catalogue provider join was removed; a source is shown only when the
  upstream data or the account lookup actually supplies one.

### Update chain

- A personal update feed served from a different origin than the app expects can
  no longer silently disable updates: the app records the reason and shows it on
  the Update screen.
- Both feed routes share one strict manifest validator, and an HTTPS origin is
  always preferred over HTTP.

### Warm-up

- Channel warm-up no longer leaves a second upstream connection alongside
  playback. A mismatched warm ticket is released only after the old session stops,
  and warm-up can be disabled by configuration.

### Identity (staged, not deployed)

- The identity bundle refuses to start when its coverage is less than the
  catalogue unless a reviewed coverage count is supplied, logs unmapped titles,
  collapses duplicate movie rows instead of aborting, and rejects an invalid year
  at load.

## Server 0.26.47 - 19 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

Server-only.

### Activity and downloads

- Activity opens on the Activity tab again. Downloads stays one click away, and
  the tab is hidden entirely for a viewer who is not allowed to see it, using a
  single visibility probe rather than loading the list.
- Downloads filtering now happens in qBittorrent, not in the browser, so a
  torrent outside an arbitrary first page is still listed and counted when it is
  downloading. Counts are no longer capped at the sample size; where a bucket
  cannot be counted exactly the number is shown with a `+` and labelled a lower
  bound.
- Real qBittorrent states no longer collapse to "Unknown", and completed or
  stalled torrents no longer show a meaningless ETA.

### Streams

- Source and profile resolve from Dispatcharr's account list, which can exceed
  half a megabyte; the read limit was raised so names such as "Maxiums" and
  "Maxiums Default" appear instead of ids. A failed lookup is now reported as a
  bounded diagnostic instead of failing silently.

## Server 0.26.46 - 19 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

Server-only. Android is 0.26.28 (build 82).

### Release guards

- The public source export now refuses any text file that starts with a UTF-8
  BOM, contains C1 control characters, contains double-encoded (mojibake)
  signatures or is not strict UTF-8. The release-135 encoding corruption was
  previously only caught by tests; a corrupt file now fails the export itself
  and names the offending path.
- The container check now inspects the bytes and `charset=utf-8` of the five
  setup assets and of one page from each public root. A missing or corrupted
  setup bundle, or a page re-encoded by an editing tool, fails packaging instead
  of reaching a home server. `node packaging/check-container.mjs --self-test`
  provides the same negative control where no container is available.
- A pre-export version assertion now requires `server/package.json`,
  `server/package-lock.json` and the top entry of this changelog to agree, and
  requires the guide's Android version text and links to match
  `app/build.gradle`. It fails closed before any output is written.
- The frozen release-135/136 `package-server.ps1` now refuses to run and points
  at `packaging/export-public.mjs`. Its allowlist omitted
  `server/homelab/public`, which caused the release-135 setup 404.

### Internal

- 0.26.45 was an internal packaging and release-guard revision, superseded by
  0.26.46 before publication. It has no separate user-facing notes.

## Server 0.26.44 - 19 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation.

Server-only. Android remains 0.26.27 (build 81) until the app build below.

### Streams

- Each upstream channel now names its real source and profile, for example
  "Maxiums" and "Maxiums Default", instead of the provider label and a profile
  id. The page never prints "Dispatcharr" as a source.
- The viewing app and person are attributed from Tellybox's own playback
  sessions: "Android TV - BRAVIA 4K VH21", "Android phone", "Browser", or
  "Tellybox server" when no local session matches. Two possible matches show
  "Multiple viewers" rather than guessing.

### App identity

- A native app is now recognised by the markers it sends (`x-jserver-app` plus
  `x-tellybox-client`) when the request is authenticated and same-origin, even
  when it signs in with a session cookie rather than a bearer token. Previously
  such a request was classified as a browser.
- Activity entries record whether those markers were present, so a client that
  fails to declare itself can be identified without guessing.
- Expect native clients to stop receiving browser-shaped capability limits once
  they declare themselves; a client that still sends web capability data will
  keep its browser limits by design.

## Server 0.26.43 - 19 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation. The publicly published GitHub source release remains **v0.26.10**
until this release's export is published.

Server-only. Android remains 0.26.27 (build 81).

### Playback

- Live TV and every Dispatcharr-sourced stream no longer show the quality,
  audio, subtitle and compatibility controls, or the next-episode and English
  subtitle preferences. Provider playback uses the server defaults, which keeps
  direct copy likely and avoids work that only causes more transcoding.
- Local films, episodes and recordings keep the full set of controls.
  Switching between a local item and a provider item restores or hides them
  without reloading.

### Installation settings

- qBittorrent and Home Assistant are now collapsed rows with an Enabled,
  Disabled or Not configured badge, matching every other integration. Expanding
  a row reveals its settings.
- The page uses one heading per section. The repeated section eyebrows, the
  duplicate Discovery label and the explanatory paragraph above the optional
  add-ons are removed.

## Server 0.26.42 - 19 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation. The publicly published GitHub source release remains **v0.26.10**.

Server-only. Android remains 0.26.27 (build 81).

### Downloads

- Activity opens on Downloads for local viewers and administrators, rather than
  behind an extra click. The tab bar and every deep link still work.
- Downloads default to what is currently downloading, with a count. When
  nothing is downloading, the panel says so and points at the queue and seeding
  totals instead of showing an empty list.

### Installation settings

- The settings page groups optional add-ons together: Discovery & requests,
  qBittorrent and Home Assistant now sit under the integrations section rather
  than above the core services.
- The relay media worker is part of Remote viewing rather than a separate
  top-level section. Relay information is unchanged.

## Server 0.26.41 - 19 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation. The publicly published GitHub source release remains **v0.26.10**.

Server-only. Android remains 0.26.27 (build 81).

### Downloads

- Downloads are visible to local viewers and administrators without an
  administrator sign-in, matching the Streams view. The list shows name, state,
  progress, size, speeds, ETA and ratio.
- Removing or deleting a torrent remains administrator-only. Viewers who are
  neither local nor an administrator do not see the section at all.

## Server 0.26.40 - 19 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation. The publicly published GitHub source release remains **v0.26.10**.

Server-only. Android remains 0.26.27 (build 81).

### Streams

- Each upstream channel now names the stream that was actually picked, for
  example "BBC One HD (stream 4281)", alongside the provider.
- When Dispatcharr records a source switch, the card shows when it happened and
  why (health check, buffering timeout, retries exhausted, and similar).

### Home

- The home page no longer waits for Continue Watching before drawing the rest
  of the page. Rows appear first and the Continue rail fills in when its lookup
  finishes, so a slow provider read no longer holds up everything.

### qBittorrent

- Sign-in now works with qBittorrent 5, which answers a successful login with
  204 and a session cookie rather than the older "Ok." text. Valid credentials
  were previously reported as rejected.

## Server 0.26.39 - 19 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation. The currently published GitHub source release remains **v0.26.10**;
do not treat 0.26.39 as a public installer until a reviewed export and release are
published here.

This is a server-only update. Android remains 0.26.27 (build 81); no app rebuild or
feed publication is included.

### Artwork

- 24/7 channel artwork is back. Where Dispatcharr cannot fetch a provider logo,
  Tellybox now fetches the provider's own logo itself, through a restricted
  proxy. The browser still sees only a local image address.
- Channel cards no longer request artwork that cannot load, so a grid of
  channels does not spend its time on failed image requests.

### Viewing activity

- The upstream Streams view now shows the provider when Dispatcharr knows it,
  and only says "Not reported" when the value is genuinely absent.
- Connections from the phone and TV apps are labelled "Android phone" and
  "Android TV" instead of "Other app".
- Local viewers and administrators can open Streams and the read-only
  statistics without an administrator sign-in. Remote viewers who are neither
  see no streams panel at all.
- The page is tidier: a single summary line, one card per upstream channel, and
  columns that are omitted when every value is unknown.

### Settings

- The Settings landing page uses an even grid: equal-height cards, aligned
  actions, and no orphaned card on a second row.
- qBittorrent is now configured in the installation settings on port 8990,
  behind the existing administrator sign-in. Save, test connection and remove
  are available there, and a connection can be saved while the WebUI is offline.
- The Integrations tab has been removed. The read-only qBittorrent summary now
  sits in Settings > Server > Downloads.

### Recordings

- Recording cards no longer collapse their text into a narrow column when a
  recording has no artwork.

### Performance

- The home page no longer requests its feed twice.
- Static assets are revalidated instead of being re-downloaded on every visit.
- The player library is loaded when playback starts rather than on the home
  page.
- The home feed response is cached per viewer briefly and no longer blocks other
  requests while it is built.

## Server 0.26.38 - 19 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation. The currently published GitHub source release remains **v0.26.10**;
do not treat 0.26.38 as a public installer until a reviewed export and release are
published here.

This is a server-only update. Android remains 0.26.27 (build 81); no app rebuild or
feed publication is included.

### Setup and installation

- The setup page on port 8990 returns its page and assets again. Release 0.26.37 shipped an image without the five setup UI files, so the setup API answered while the page and assets returned 404. The image now includes them. The server refuses to start without them, and the public exporter refuses to write an export that omits them.
- The container check requests the real setup page and asset routes instead of treating a healthy setup API as proof that the page works.
- The installation settings link uses the server-provided setup origin instead of rewriting the playback address to port 8990.

### Read-only statistics

- Viewers on the trusted local network or a recognised home connection can see an aggregate activity summary and, when qBittorrent monitoring is configured, an aggregate qBittorrent summary without an installation-administrator session.
- The summaries are read-only and are not stored by the browser. They contain aggregate counts, bandwidth and a limited view of active plays. They carry no IP addresses, internal account IDs or raw user agents. Configuration, logs, per-torrent details and every change remain administrator-only.

### Encoding and web interface

- Settings, Discover, Search, Preferences and Coming soon no longer show double-encoded text. They now use plain ASCII or HTML entities, with no byte-order mark. A permanent check scans the served pages, scripts, styles and data files for the same fault.
- A corrupted separator in the relay worker's external-subtitle label is repaired.
- On a narrow screen, the selected Settings tab now scrolls fully into view and exactly one tab stays selected.

### Packaging

- Removed a stale source manifest that could seed a release without the setup assets. The public release workflow now uses the exporter's `packaging/public-manifest.json` and has an explicit fallback.
- A clean export now includes the five setup assets and the public manifest at server 0.26.38.

## Home build 0.26.37 and Android 0.26.27 (build 81) - 19 November 2026

**Not a public source release.** This entry documents the reviewed private home
installation. The currently published GitHub source release remains **v0.26.10**;
do not treat 0.26.37 as a public installer until a reviewed export and release are
published here.

### TV and phone

- Continue watching uses one landscape shelf for films and episodes, with backdrop artwork and a centre-cropped poster fallback. Long-press removal still hides only that viewer's entry, with Undo and a new playback able to resurface it.
- The synopsis is compact non-focusable reading text under the title; the duplicate mid-page block is gone.
- TV and phone Home show a verified `Newly available` row for local, already-aired files. The upcoming calendar remains separate; unavailable releases are never labelled watch-now.
- Removed the redundant Home Coming-soon/Next-7-days shortcut and the dedicated Live TV text search. Categories, favourites, the EPG and global Search remain.
- Phone Home no longer repeats a page heading above the chips and shelves.
- The existing animated brand ident is used on Home loading, with reduced-motion support; the duplicate first-launch Home fetch was removed.
- Channel logos use cached-first, bounded visible/near-viewport loading with stable placeholders and a bounded retry window. Missing provider logos remain honest text placeholders.

### Live playback

- A proven-compatible HEVC live source with an unknown source bitrate can copy video instead of encoding. Known oversize, missing profile/level/pixel/geometry, 4:2:2/4:4:4, Main10 and transport mismatches still fail closed. This can reduce CPU, but it cannot guarantee the selected bitrate ceiling.
- The app keeps its one-shot compatibility fallback when a decoder genuinely rejects a stream.

### Server and administration

- Shared cache preload and owner refresh for Discover, trending and the catalogue.
- Activity includes an owner-only Streams view.
- Optional owner-only qBittorrent monitoring and confirmed single-torrent removal. It is disabled by default, makes no request when disabled, keeps downloaded files by default, and requires a separate explicit destructive confirmation to delete files.
- Artwork and channel-logo caching remain bounded and account-scoped.

### Not in this build

- No complete TorrentDay single-account/merger adapter. Stale old-source numeric catalogue IDs fail closed and must be re-added from current Browse; no numeric fallback or reindex is included.
- No physical BRAVIA hardware decode, HDR, HDCP, HDMI or audio-passthrough proof.

## Server 0.26.30, relay worker 0.26.13 and Android 0.26.24 (build 78) - 13 November 2026

### VOD and catch-up playback

- Streamed VOD now produces a bounded window ahead of the viewer instead of reading the provider at exactly realtime. Completed-segment progress drives restarts, so a slow encoder no longer makes the client look like it seeked ahead. Seek, resume, end, admission and the 45 s segment deadline are preserved.
- Native WebVTT captions are limited to the video window and retained per window, so a later window cannot overwrite earlier cues and a forward or backward seek keeps the right captions.
- The VOD cache enforces a bounded byte budget even when an earlier seek left a distant future window on disk. The requested segment is never evicted.
- Catch-up start and seek share one 45 s deadline across the provider session, archive open and first segment. Stop settles a pending read promptly, late provider sessions are released exactly once, and a provider that ignores cancellation cannot leave the player hanging.
- Catch-up quality now reaches the encoder as a bounded 2, 4, 8, 20 or 80 Mbps rung instead of always using 8 Mbps. Unknown values keep the 8 Mbps default.

### Quality controls

- Auto quality resolves against the effective negotiated playback ceiling, falls back to 8 Mbps when no ceiling is known, and never assumes 80 Mbps. The trouble-panel lower action offers a strictly lower rung, including 2 Mbps where supported, and never increases the bitrate.
- The server returns the effective quality with VOD and catch-up play responses so web and Android clients can resolve Auto consistently.

### Android

- Android 0.26.24 build 78 keeps the 115 decoder capability metadata and the 119 download acknowledgement fixes. The physical-device download symptom remains unverified until a real device test.

## Server 0.26.29, relay worker 0.26.12 and Android 0.26.23 (build 77) - 12 November 2026

### Playback performance and decoder-aware live playback

- Live and relay transcodes now default to the `ultrafast` x264 preset while keeping 1080p25, CRF 23 and two threads. `TELLYBOX_LIVE_PRESET=veryfast` is the rollback. VOD and catch-up keep their existing encoder settings.
- The Android app sends bounded decoder metadata on player requests; the server uses it only for live playback. The server may copy HEVC or H.264 video when the source codec, profile, resolution, bitrate, audio and HLS/MPEG-TS combination are all supported. Invalid or missing metadata falls back to the existing transcode path.
- Browser clients remain conservative and do not advertise live decoder capabilities.
- A live decode failure gets one compatibility retry, then stops. The retry flag prevents loops.
- The relay media player now stops a producer that makes no playlist progress, instead of letting repeated unchanged playlist reads keep a stalled session alive. It records bounded, URL-stripped ffmpeg diagnostics for future diagnosis.
- The app version is 0.26.23 build 77. APKs remain unsigned until the normal signing process.

### Playable-only normal watch surfaces

- Normal Series, Home and recommendation rails now show only series with at least one currently playable episode. A season container or a streamed entry with no released episodes is no longer presented as watchable.
- Availability is checked against a bounded, cached episode index. Local series use Jellyfin episodes only; streamed series use the saved Dispatcharr episode lists. Provider failures are treated as unknown, never as empty, and are retried with backoff.
- Empty or unverified titles are removed before pagination, replacement candidates are checked instead of trusted blindly, and totals are an honest verified lower bound. The client shows a short "Checking availability..." state while more titles are pending.
- Discover and the Search "More" results keep unavailable metadata so a title can still be requested; they do not offer a play action for an empty title. Coming Soon remains a separate future-release calendar, not a watch-now list.
- A known-empty local series no longer receives a local Watch button in Discover or Search.

### Web player return state

- Closing the player or using browser Back from Search or Discover returns to the originating page with its query, filters, loaded pages, scroll position and Discover detail restored, even though production sends `Referrer-Policy: no-referrer`.

### Android downloads

- The Downloads page now survives an uninitialised media cache instead of rendering empty. Starting a download waits for the real offline index to accept the request; if it does not, the page shows an actionable error and retry rather than a silent empty screen. Existing downloads and cache are preserved.

## Server 0.26.28 and relay worker 0.26.11 - 12 November 2026

### Faster, calmer live playback

- The relay worker checks Dispatcharr readiness with a one-row authenticated catalogue request instead of downloading the full 1,067-channel M3U playlist every 30 seconds.
- The hourly episode index now refreshes only a small stale slice, at low concurrency, and defers while live playback is active. It no longer forces every recently browsed series through the provider at once.
- Catalogue refresh errors and failed episode lists continue to preserve the last saved data.
- No Android app or feed publication is part of this server-only update.

## Server 0.26.27 and Android 0.26.22 (build 76) - 11 November 2026

### Source labels and Activity identity

- Film, series and episode details now show the actual upstream provider. A known provider appears as `Streamed · <provider>`; when Dispatcharr exposes no provider the exact fallback is `Streamed · Dispatcharr`. Local titles still say `On your server`.
- Provider choice follows Dispatcharr's own VOD order: active accounts by descending priority, then relation id. Provider lookup is bounded and cached, and list pages never request a provider for every card.
- Activity now separates the Android TV app, the Android app and an Android browser. The TV app is labelled `Android TV` with the TV icon instead of being treated as a phone or tablet.
- The Android apps send an explicit client kind. A bearer token alone is not treated as an app, and a friendly device name is never used to guess the device.
- A web page cannot claim an Android label; client identity is display metadata and never grants access or changes account, local, role or route attribution.

## Server 0.26.25 - 9 November 2026

### Playable Home recommendations

- Home no longer offers a series that is confirmed to have no available episodes. The check is limited to the series already selected for a rail, cached, and bounded; a provider failure is never treated as an unavailable title.
- A series card now opens its episode browser and resume choice instead of trying to play an empty series. An empty series shows an honest "No episodes are available for this series yet" message.
- A failed poster request now falls back to the existing text placeholder instead of leaving a broken image icon.
- Titles with missing artwork remain listed when they are otherwise available.

## Server 0.26.24 and Android 0.26.20 (build 74) - 9 November 2026

### More varied recommendations

- `Picked for you` now rotates to a different relevant selection every six hours instead of repeating the same top titles. The selection stays stable while you browse and avoids repeats across the personalised rows where possible.
- The app now ranks a broad, genre-balanced recommendation pool instead of only the newest 120 films. Saved interests count as viewing signals, so an interests-only viewer can receive picks.
- The Home page shows all available recommendation rows and explains that picks rotate every six hours. The Refresh control remains a retry action.
- A viewer with many favourites or watched titles can submit the full home context without hitting the small JSON limit.
- The app recommendation request is bounded to a five-second timeout so a slow pool cannot hold up the rest of Home.

## Server 0.26.18 - 7 November 2026

### Optional public asset CDN

- Installation settings can now set an optional HTTPS origin for public static CSS and branding. It is disabled by default and blank means the local server is used.
- Only public stylesheets and static branding are eligible in this first phase. JavaScript, channel logos, private artwork, APIs, sessions, subtitles, media and app feeds remain on the normal server route.
- CDN URLs use content-versioned paths and local fallback. A failed CDN stylesheet or branding image restores the local file.
- This does not change video start time and does not move any authenticated or private response.

## Server 0.26.17 - 7 November 2026

### USB export memory safety

- USB export now flushes written data in bounded intervals instead of leaving many gigabytes of dirty page cache inside the container. Memory use stays stable even for very large files and a low memory limit.
- Only one export runs at a time. A second drive waits in a visible queued state, and cancelling a queued or running export removes only its own partial file.
- If the media process exits unexpectedly, it is restarted with a short bounded backoff. Repeated failures pause automatic recovery instead of restarting forever, and only a child that stays healthy resets the retry budget. Deliberate setup changes or shutdown never trigger a restart.
- Includes the relay viewing allowance correction below.

## Server 0.26.16 - 7 November 2026

### Relay viewing allowance

- Relay playback now compares each enabled allowance with its own usage. A manual total and a daily limit no longer consume each other, so an account with both enabled keeps the correct smaller remaining window.
- Reservations, renewals, reconciliation, midnight and manual resets remain conservative and cannot overgrant or charge twice.

## Android 0.26.17 (build 71) and Server 0.26.15 - 7 November 2026

### Web navigation

- One consistent topbar on every web page, with a compact Coming soon link and a menu on smaller screens.
- Watching settings and viewing activity now live inside Settings. Viewer preferences stay separate from administrator settings, and remote viewers are not shown administrator controls.

### TV guide layout

- Channel cells stay logo-only once a logo loads. The channel number and name return only when there is no usable logo, including after a guide refresh or returning from playback.
- Start from beginning is a small corner badge on the programme tile. The programme title keeps the same height and baseline whether or not restart is available, and short cells still read cleanly.
- The restart action remains available through the existing hold-OK channel actions; the badge is not a separate focus stop.

## Android 0.26.16 (build 70) and Server 0.26.14 - 7 November 2026

### Channel logos

- Channel identities show the logo alone after it loads, with the channel number and name kept as the accessible fallback.
- Logos keep their natural aspect ratio in a consistent tile. Recycled views no longer inherit another channel's image, and a refresh failure keeps the last good logo.

### Home and Coming soon

- Home now features a playable title with clear Play/Resume and More info, plus varied rows grounded in the viewer's own history, favourites and taste. The featured rotation is manual and accessible.
- Coming soon is a separate page with a seven-day calendar, TV/film filters, deep links and the existing request/availability links.
- Home picks refresh on a sensible cache and on relevant feedback changes without disrupting active playback or focus.
- Continue watching and Resume are per viewer: a partially watched film or the latest episode of a series resumes at its own saved position, finished titles leave Continue watching, and another person's or device's progress is never used.

### Pause timeout input

- The Pause timeout minutes field is readable on desktop and mobile, with an explicit minutes label. `0` disables it, the default is 10 and the valid range is 0-1440.

## Android 0.26.15 (build 69) and Server 0.26.13 - 6 November 2026

### Loading ident

- Web, phone and TV players show the Tellybox mark only while a stream is preparing, buffering or seeking. It hides on playback, normal pause, ended, error and close.
- Reduced-motion settings on web and Android disable or stop the animation. A loading state never shows a blank box.

### Paused-stream timeout

- Administrators can set **Server > Server playback defaults > Pause timeout**. The default is 10 minutes; 0 disables the automatic close.
- VOD, local, recording and catch-up sessions close after a long pause and keep the resume position. Live TV and 24/7 are excluded.
- Buffering and seeking do not count as a user pause. A timeout returns an explicit reason to web, phone, TV and shared links instead of a silent stop.

### USB export

- Optional, administrator-only and off on a fresh install. Copy original local films, episodes, completed recordings and adjacent subtitles to a USB drive attached to the media host.
- Review the exact file plan, watch progress, cancel safely and eject when finished. Originals and existing destination files are never overwritten, changed or deleted.
- Remote Dispatcharr items and streamed VOD are not offered. The container stays read-only with all capabilities dropped; only reviewed narrow mounts and the export helper group are added.

## Android 0.26.13 (build 67) and Server 0.26.9 - 5 November 2026

### Optional relay media

- Installation settings now offer exactly three Dispatcharr choices: On this server, On relay, or Another server. On this server and On relay use the configured connection without asking for a manual address. Another server asks for one address.
- On relay lets a separately approved media worker serve live, 24/7, VOD, catch-up and recording playback through the same HTTPS site. Main keeps control, authentication, progress and the shared catalogue. If the worker is unavailable, playback fails closed instead of silently using home media.
- A worker is enrolled with a one-time token and must be approved. Its private control channel is signed, replay-protected and pinned to the approved worker. Forwarded client headers are never trusted as identity.
- Downloads from the Dispatcharr catalogue remain unsupported.
- Existing Jellyfin, shares, casts, local playback and non-Dispatcharr services are unchanged. The new integration is optional and off on a fresh install.

### Media delivery

- Relay playback keeps the position, audio, subtitle and quality choices used by the existing players. Embedded and downloaded subtitles, seek and recording byte ranges use the same session contract.
- Relay accounting is separate from the home upload limit.

## Android 0.26.12 (build 66) - 5 November 2026

Server 0.26.8 is unchanged by this release.

### TV navigation and live TV

- The details synopsis is a quiet reading panel with a subtle border, not a white highlight over the words. Up and Down scroll a long synopsis only until its own edge, then move focus to the chosen season or episode.
- Season focus previews the episode list that Down will enter. Left from a card row stays in the row until its edge, then enters the active sidebar. Repeated Left in the sidebar never wraps into the content.
- Returning from live TV shows the channel that was actually watched, at the current time. A channel changed inside the player is followed. If a favourites or category filter hides that channel, the filter is cleared so it is visible. A deliberate forward browse in the guide is preserved.
- The TV guide keeps the exact focused programme across an in-place refresh. Focus in the sidebar, toolbar or an open channel menu is never pulled into the rebuilt guide.

### Channel zapping

- Channel up, channel down, number entry, previous channel and the mini-guide now apply only to ordinary live channels.
- 24/7 loop channels, films, recordings and catch-up keep their existing playback behaviour but no longer open a channel browse or mini-guide.

### Title actions and watched state

- A subtle watched badge appears on TV and phone cards, Continue cards, episode cards and shared favourites. It is hidden until the item is watched.
- Hold OK on a TV title, episode, Continue card or shared favourite for one action sheet: add to or remove from favourites, mark as watched or unwatched, remove from Continue watching when that action applies, and cancel. Phone Continue cards keep their existing long-press behaviour.
- Marking an episode watched clears its stored resume position and updates its badge, progress text and the series button immediately. A watched Continue card leaves the shelf without adding a false dismissal.

### Series buttons

- The series and season button now says Start watching, Resume, Watch next or Watch again for the episode it will actually play.
- A fully watched series says Watch again instead of Watch next, including on the TV hero after its episode list loads.
- A newer remembered but unstarted episode can no longer hide an earlier watched or partial episode and strand the viewer on Start watching.

### Subtitles

- The CC control is hidden on live TV and other playback with no usable subtitle track or lookup result. It returns when a real text track or on-demand subtitle is available.
- Stray ASS/SSA override commands no longer appear in captions. Recognized override blocks and their hard line breaks are cleaned, while ordinary dialogue braces, paths and unknown backslash text are retained. Cue timing, placement and styling are preserved.

## Server 0.26.8 and Android 0.26.11 (build 65) - 3 November 2026

### Continue watching

- Home **Continue watching** now shows on-demand films, episodes, local video and recordings only. Live channels, 24/7 and catch-up or restart programmes no longer appear there, even when older metadata points at a local or streamed copy.
- On TV, hold OK on a Continue watching card and choose **Remove from Continue watching**. On a phone, use the card's overflow action or long press. Removal hides that title from this installation and linked profile only. Resume position, watch history and favourites stay intact.
- A removed title returns only after playback starts successfully again. A progress heartbeat does not bring it back. An **Undo remove from Continue watching** action is available after removal.
- Directly opening a catch-up programme still resumes at its saved position, and its history entry is kept.

### Title details

- Film and series details on TV now show the complete synopsis in a readable, scrollable section instead of cutting it to two lines. Real genre metadata appears as chips alongside the existing year, rating and runtime.
- A **Watch trailer** action appears only when existing Jellyfin or TMDB metadata supplies a validated YouTube trailer. It opens the trailer externally and never autoplays. If no trailer or no YouTube/browser app is available, the action is omitted or explained with a short message.
- Phone details gain the same real genre chips and trailer action. Browser details gain genre chips, a clearer synopsis style and the same validated trailer link.
- Cached streamed-title metadata is refreshed once after this update, so trailer, genre and description data appear immediately instead of waiting for the old seven-day cache to expire. A title with no valid trailer still shows no trailer action.

## Server 0.26.7 and Android 0.26.10 (build 64) - 2 November 2026

### Playback defaults

- Administrators can set server-wide defaults for **English subtitles**, **Play the next episode** and **Always skip intros** in the local **Settings → Server** panel.
- A saved on or off choice on a phone, TV or browser overrides the server default. A device or browser with no explicit choice follows the server, and **Use server defaults** in **Watching settings** clears an override so it follows the server again.
- Fresh installations start with all three defaults off. Existing installations keep their current behaviour until an administrator enables a default.

## Server 0.26.6 and Android 0.26.9 (build 63) - 2 November 2026

### Playback

- Seeking and resume work again for local files, VOD, recordings and catch-up, including direct-play files that need the HLS seek fallback. Live TV and 24/7 remain live-only.

### Episodes and intros

- **Always skip intros** is optional, off by default and stored per device or browser. It skips only confirmed Intro markers in episodes, once per playback. Recaps, credits and the manual Skip button are unchanged.
- The next-episode card appears earlier. A cancelable 10-second countdown runs during confirmed credits. Without a reliable Outro marker it starts in the final 15 seconds, subject to the short-episode guard. Autoplay must already be enabled in **Play the next episode**, and **Keep watching** dismisses the card for that episode.

### Home Assistant

- A small read-only Home Assistant custom integration exposes aggregate stream, download, upload and server health values. It uses a separate token created in installation settings and cannot control playback or read titles, accounts or addresses.
- This is not an official Home Assistant integration and is not in HACS. It has not been accepted in a real Home Assistant installation by this project. Install the staged custom component and test it on a non-production instance before relying on it. See [the integration notes](../integrations/home-assistant/README.md).

### Server

- Server 0.26.6 adds the optional Home Assistant statistics endpoint and token management. The endpoint accepts only its own bearer token, not viewer cookies, app tokens, local addresses or forwarded headers.
