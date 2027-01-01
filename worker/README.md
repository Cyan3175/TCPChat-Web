# TCP Chat web backend

The server half of the web port. One Worker serves the built client, runs each
group and private one-to-one conversation as a room with a session token, keeps a
per-account room list, and stores encrypted attachments. Each group belongs to
the account that created it, and that owner — like a global admin — may moderate
it; direct rooms have no moderator.
The admin dashboard is not a public page: it is served only to a browser holding
a live admin cookie. Keeping a page refresh signed in is on for every account:
register and login both install an HttpOnly browser-session cookie the page can
trade back for a fresh token after a refresh, and it dies when the browser
closes or the user logs out. Messages are encrypted in the browser before they
are sent, so this code only ever handles ciphertext: it never sees the chat
plaintext. A group's stable identity is its unique group number; display names
may repeat. The password is a reusable key stored only as a verifier hash.

Attachment bytes live in R2. The one `index` Durable Object also holds the file
index and the R2 free-tier ledger, so an upload reserves its storage and write
operation before the PUT and a download counts its read before the GET; when a
limit is close, the file API answers 503 `files_disabled` instead of taking the
account over the free tier.

Everything lives in `src/index.js`, next to this file. There are no
dependencies and no build step; wrangler deploys the source as it is.

## Deploy

```
npm run build                          # writes the client bundle to dist/
npx wrangler r2 bucket create tcpchat-files
npx wrangler secret put ADMIN_PASSWORD # the seeded Cyanclay admin password
npx wrangler secret put TURNSTILE_SECRET_KEY # optional: turns human verification on
npx wrangler deploy
```

On the development machine this project was built on, wrangler's own Cloudflare
API client cannot reach api.cloudflare.com, so the repository uses
`node scripts/deploy.mjs` (a direct REST upload). It reads the `[vars]` from
`wrangler.toml`, sets each asset's Content-Type from its extension, and leaves
the existing secrets (`TURNSTILE_SECRET_KEY`, `ROOM_TOKEN`) alone.

Run npm run build from the repository root first: the ASSETS binding points at
dist/ and wrangler refuses to start without it. For local work, npx wrangler
dev runs the Worker, the Durable Object, the bucket and the assets in the local
simulator, and reads ADMIN_PASSWORD from a .dev.vars file in this directory.
ADMIN_PASSWORD seeds the Cyanclay admin account the first time the account
object is used; if it is not set, no account is seeded and every account is an
ordinary member.

The `FILES` R2 binding is active in `wrangler.toml` and names the
`tcpchat-files` bucket, so that bucket must exist in the deploying account
(`npx wrangler r2 bucket create tcpchat-files`, once). A binding to a missing
bucket fails the whole deploy with "R2 bucket 'tcpchat-files' not found"; text
chat needs no bucket, but the deployed Worker would then answer every file
route with 500. Local `wrangler dev` simulates the bucket, so file tests never
touch the real one.

Set ALLOWED_ORIGINS (comma-separated) to the client's origin when the client is
not served by this Worker. Left unset, any origin may call the API, which is
what local development wants.

Set DASHBOARD_ADMINS (comma-separated account names, trimmed, case-insensitive)
to the accounts allowed to open the `/admin` dashboard and call `/api/admin/*`.
`wrangler.toml` ships it as `"Cyanclay"`. This is deliberately narrower than the
account's global-admin flag: every global admin keeps in-chat moderation in any
room it can see, but only names on this list get the dashboard — so an account
can be made a 总管理员 for chat and still be told 没有权限 by the dashboard. An
unset or blank value falls back to the seeded admin's name, so the dashboard
always has one operator; do not deploy a list that leaves you no way in.

The four `R2_FREE_*` vars are the free-tier guard's limits and safety margin;
see [R2 files and the free-tier quota guard](#r2-files-and-the-free-tier-quota-guard).
They are per ACCOUNT, not per bucket, so a Worker sharing the account with other
R2 users should lower them. Every value can be overridden per dev run with
`npx wrangler dev --var NAME:value`, which is how the quota tests exercise tiny
limits without a real bucket.

Human verification is Cloudflare Turnstile. Set TURNSTILE_SITE_KEY as a normal
`[vars]` value — it is the public widget key the page gets from `GET
/api/config` — and set TURNSTILE_SECRET_KEY with
`npx wrangler secret put TURNSTILE_SECRET_KEY`. The two are one deployment step:
`/api/config` publishes the site key only when the secret is also configured, so
a site key inherited from `wrangler.toml` by a local `wrangler dev` (where the
secret is usually absent from `.dev.vars`) does not make the browser render a
production widget on localhost that cannot solve. While the secret is unset the
feature is off **on purpose**: local development and the regression suites run
without a challenge, so make it a deliberate deployment step to set both halves.
See [Human verification (Turnstile)](#human-verification-turnstile) for the
enforcement points, the pairing rules, the error statuses and the Cloudflare test
keys that make local testing possible without a real widget.

`TURNSTILE_ENABLED` is the master switch for the whole feature. The deployed
`wrangler.toml` currently sets it to `"false"`: the site-open gate, the
login/register widget and the `/admin` widget are all off, while every line of
the Turnstile implementation, the site key, the hostname list and the
`TURNSTILE_SECRET_KEY` secret stay in place. Change the value to `"true"` and
redeploy to restore the challenges; leaving the variable absent keeps the
historical behaviour (the challenge is driven by the key pair above).

## Accounts, rooms and auth

Accounts live in one dedicated Durable Object, the instance named `auth`, using
the same class as a chat room. Its tables are created idempotently in the
constructor:

```
accounts(name TEXT PRIMARY KEY COLLATE NOCASE, salt TEXT, hash TEXT,
         avatar TEXT, avatar_updated_at TEXT,
         admin INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL,
         keep_signed_in INTEGER NOT NULL DEFAULT 0)
account_sessions(token_hash TEXT PRIMARY KEY, name TEXT NOT NULL,
                 created_at TEXT NOT NULL, expires_at TEXT NOT NULL)
account_rooms(name TEXT NOT NULL COLLATE NOCASE, room TEXT NOT NULL,
              joined_at TEXT NOT NULL, PRIMARY KEY (name, room))
idx_account_rooms_room(room)
```

The two avatar columns are nullable: an account without an avatar keeps `NULL`,
and `avatar_updated_at` is the ISO time of the last successful write (both go
back to `NULL` when the avatar is cleared). `idx_account_rooms_room` is the
secondary index the contacts query uses to look membership rows up by room.

`POST /api/auth/register` creates an account and returns an account token and
the first session. Names are trimmed, 1-32 characters, carry no control
characters, and are compared case-insensitively; a name already taken answers
409 `{ "ok": false, "error": "昵称已被占用" }`. Passwords are 6-200 characters.
`POST /api/auth/register` and `POST /api/auth/login` answer
`{ ok, token, name, admin, keepSignedIn }`, where `keepSignedIn` is always
`true`: keeping a page refresh signed in is the behaviour for every account, not
a per-account preference, and the field is kept for compatibility.
`POST /api/auth/login` answers 401 `{ "ok": false, "error": "昵称或密码不对" }` for
either an unknown name or a wrong password; the reply does not distinguish them.
Both successful routes install the keep-signed-in cookie described under
[Keep signed in](#keep-signed-in). The `accounts.keep_signed_in` column remains
in the schema for old databases but is no longer read; logging in or registering
normalises an old row to `1`.

Passwords are verified with PBKDF2-HMAC-SHA256, 100000 iterations, a 32-byte
output and a fresh 16-byte salt per account. The salt and the derived hash are
stored as base64. A login recomputes the hash from the submitted password and
compares the bytes with a constant-time XOR accumulation. The password itself
is never stored.

Account tokens are `a.` followed by 64 lowercase hex characters (32 random
bytes). The account object stores only SHA-256 of the whole token, so a copy of
`account_sessions` cannot be replayed as a login. An account session lasts 30
days; an expired row is deleted the first time it is looked up, and logout
deletes it immediately. The `a.` prefix cannot collide with a room token,
whose first 32 characters are the hex of a room id, so the Worker can choose
the right object from the token alone.

`POST /api/auth/logout` and `GET /api/auth/me` take an account token and answer
`{ ok: true }` and `{ ok, name, admin, keepSignedIn }`. They also still accept a
room token for a client that already holds one, and /api/auth/me then answers
the room-session form `{ ok, name, admin, room }` (unchanged). An admin login
additionally sets the dashboard cookie described under
[The admin page](#the-admin-page). A successful register and login also install
the browser-session keep-signed-in cookie (see
[Keep signed in](#keep-signed-in)); there is no switch any more, so no answer can
skip it.

A group is identified by its immutable group number (`groupNo`), allocated by the
index from 100000 upward. Display names are trimmed 1-40 characters and may
repeat. `POST /api/rooms/add { title?, password, groupNo?, create? }`:

- `groupNo` joins that exact group after checking the password; `title`, when
  also supplied, must match the group's display name. A group-number-only join
  needs no title.
- Without `groupNo`, exactly one group with `title` joins it; zero creates a new
  group; more than one answers 400 `名称「…」有多个群，请输入群号加入`.
- `create: true` always creates a fresh group with `title`, even when same-name
  groups already exist. This is the only way to add another group to a repeated
  name.

A new group gets a random 128-bit id (`room:<id>` object), stores
`join_hash = SHA-256('tcpchat-room-join-v1\n' + password)` and `group_no` in the
index, and never stores the password itself, so the same password may be reused
by many groups. A wrong password answers exactly `密码错误`. An account that
already has the group gets `alreadyMember:true` and performs no membership/index
write (the client only closes the dialog; the approval-waiting path uses the
returned session to open the room it was approved for). `BIG群` is the one
reserved singleton name: users cannot create it or rename another group to it,
and `/index/seen` refuses a second row with that title.

Rooms created before the name-first scheme keep the legacy identity:
`roomId = first 32 lowercase hex characters of SHA-256('tcpchat/room|' + password)`
and no `join_hash`. They remain joinable by their original name+password through
`/index/find-title` + the id fallback, but new rooms never use that derivation.
`POST /api/room/open` keeps its old password-only contract for old clients; it
can only reach legacy password-derived rooms, not name-first rooms.

`POST /api/room/open` now requires `Authorization: Bearer <account token>`;
without one it is 401. It checks the account, derives the room id from the room
password, creates a room session inside that room's object carrying the
account's name, admin flag and — when the index says this account created the
room — the owner flag, and returns
`200 { ok, token, name, admin, room, owner, isOwner, canManage }`, where `token`
is the room token `roomId + '.' + 64 hex characters` and the last three fields
are additive (an older client reads the first five exactly as before). The
account token is not the room token: every API route except the account routes
and room open uses the room token. Fetches send it as
`Authorization: Bearer <room token>`; the /ws upgrade takes it as
`?token=<room token>` because a browser cannot set headers on a WebSocket
handshake. The one other route with that form is `GET /api/files/<name>`: a
browser-native download (the client's 另存为) is a plain navigation performed by
the browser's own downloader, so it cannot set an Authorization header either,
and the room token rides in that request's query string. Every other method and
route still requires the header — the query form is accepted on that one read
route only. The room object stores only SHA-256 of the whole room token, never
the token itself, so a copy of its sessions table cannot be replayed. A room
session lasts 30 days; logout deletes it immediately, and a lookup deletes an
expired row the first time it is seen.

The name on every room message is the account's name. The flags the room
session carries are snapshots taken when the room was opened: the account's
admin flag, and whether the account owned the room then. Two accounts that open
the same room name and password see each other's messages; another account that
opens a different room lands in a different object and sees none of them. An admin
account is admin in every room it opens; a room's owner may moderate its own
room without being a global admin.

`Cyanclay` is seeded as an admin account on the first use of the account
object, with `ADMIN_PASSWORD` as its password, unless an account by that name
already exists — in which case nothing about it changes. If ADMIN_PASSWORD is
not set, no account is seeded and every account is an ordinary member. The seed
is lazy because the constructor cannot await PBKDF2.

A missing, malformed, unknown or expired token is 401 with
`{ "ok": false, "error": "未登录或登录已过期" }`. A cross-origin request
refused by the room-session check gets no CORS headers at all, so a browser
script cannot read the answer. The account routes, the room-list routes and
/api/room/open carry the CORS headers on their error replies too, because the
client has to read those.

Moderation is `admin || owner`: a global admin may delete any message in a room
it has opened and clear that room, and a room's owner may do the same in the
room it created. Everybody else gets 403 `{ "ok": false, "error": "没有权限" }`
for either, over HTTP and over the socket. There is still no per-message owner
rule, so a moderator may withdraw any message, not only their own.

### Keep signed in

Keeping a page refresh signed in is **always on** for every account. There is no
switch to find, and `accounts.keep_signed_in` — a column an older release added —
is no longer read: register, login and `/api/auth/prefs` all normalise it to `1`
when they touch an account, purely so an old row stops disagreeing with what the
server does.

`POST /api/auth/register` and `POST /api/auth/login` always install one more
cookie on success — including a brand-new account, with no preference call of any
kind:

```
Set-Cookie: tcpchat_keep=<account token>; Path=/; HttpOnly; SameSite=Lax[; Secure]
```

It has no `Max-Age` and no `Expires`, so it is a browser-session cookie: a page
refresh keeps it and closing the browser drops it. The value is the raw account
session token, exactly like the dashboard's admin cookie, so no page script can
read it. `Secure` is added only on https, like every cookie this Worker sets.
Because it is issued on every successful register/login, a browser that logs in
as another account can never keep an older account's cookie, and an account that
existed before this release gets it on its very next login even if its stored
`keep_signed_in` is still `0` — no migration is needed.

`POST /api/auth/logout` with a valid account token clears both `tcpchat_keep` and
`tcpchat_admin`, so a logged-out browser holds no session carrier.

The compatibility routes are still answered, but they can no longer turn the
feature off:

```
GET  /api/auth/prefs                                -> { ok, name, admin, keepSignedIn: true }
POST /api/auth/prefs  { "keepSignedIn": boolean }   -> { ok, keepSignedIn: true }
```

Both take `Authorization: Bearer <account token>`; a missing, malformed, expired
or room token is 401, and the POST body must still carry a boolean (400
otherwise). The boolean is accepted only so an older client is not answered with
an error — `false` is ignored, the account row is normalised to on, the response
always says `true`, and `tcpchat_keep` is re-set to the caller's session token.
The same `keepSignedIn: true` is part of `register`, `login` and the account-token
form of `/api/auth/me`.

`GET /api/auth/restore` is the only route that reads the keep cookie. It ignores
any Authorization header and takes no CORS headers — it is same-origin plumbing
for a refreshing page, not an API a cross-origin script may call — and answers:

- `200 { ok, name, admin, keepSignedIn: true, token }` when the cookie is a live
  account session. `token` is a freshly issued account session token and the
  answer re-sets `tcpchat_keep` to it (still a browser-session cookie), so a
  long-lived tab never sits on a token close to its 30-day expiry.
- `401 { "ok": false, "error": "未登录或登录已过期" }` when the cookie is missing,
  malformed, unknown or expired (a logged-out session is exactly this case; the
  cookie was cleared at logout, and a stale copy no longer names a live session).

Restore adds no Turnstile challenge: an already-signed-in browser trading its
session cookie for a fresh token is not an anonymous entry point.

### Per-account room list

Each account keeps its own sidebar of rooms in the account object:

```
account_rooms(name TEXT NOT NULL COLLATE NOCASE, room TEXT NOT NULL,
              joined_at TEXT NOT NULL, PRIMARY KEY (name, room))
```

The list is bookkeeping only: it never stores a room password, and a room is
still the password hashed into `roomId`. It exists so a signed-in account can
see the rooms it has added without retyping a password, and open one by id.

The five account-token routes are:

```
GET  /api/rooms         -> { ok, rooms: [{ room, title, owner, isOwner, canManage,
                                           reserved, createdAt, lastSeen, lastActivity,
                                           joinedAt, pendingJoinRequests, kind, groupNo,
                                           announcement, announcementUpdatedAt,
                                           announcementUpdatedBy }] }
POST /api/rooms/add     { "password": "...", "title": "...", "groupNo"?: "...", "create"?: true }
                        -> { ok, room, token, name, admin, title, created,
                             owner, isOwner, canManage, groupNo, announcement... }
POST /api/rooms/open    { "room": "<32 hex>", "sessionOnly"?: true }
                        -> { ok, room, token, name, admin, title, owner, isOwner, canManage,
                             kind, groupNo, announcement, announcementUpdatedAt,
                             announcementUpdatedBy, peer? }
POST /api/rooms/remove  { "room": "<32 hex>" } -> { ok }
POST /api/rooms/preview { "password": "...", "title": "..." }
                        -> { ok, room, exists, title, member, titleChecked, titleTaken, titleCount, needsGroupNo }
POST /api/rooms/name-check { "title": "..." }
                        -> { ok, title, taken, count, needsGroupNo }
POST /api/dm/open       { "name": "peer nickname" }
                        -> { ok, room, title, peer, kind: "dm", created }
GET/POST /api/room/announcement (Bearer room token)
                        -> { ok, announcement, announcementUpdatedAt, announcementUpdatedBy, groupNo? }
```

They all take `Authorization: Bearer <account token>`, never a room token, and
are answered in front of the room-session check, exactly like the admin routes.
A missing, malformed, unknown or expired account token is 401
`{ "ok": false, "error": "未登录或登录已过期" }`.

`GET /api/rooms` joins the account object's membership rows with the global room
index: a room is listed only when it is both in the account's list and still in
the index, so a dissolve or an admin delete hides it from every sidebar without
touching membership rows the admin does not own. `createdAt` and `lastSeen` come
from the index, `joinedAt` from the membership, and the list is sorted by
`reserved` first, then `lastActivity` descending. `lastActivity` is the room's
last real change (a message, a rename, a member or join-mode change), which is
what the sidebar shows; a room with no recorded change yet falls back to its
lastSeen. `pendingJoinRequests` is non-zero only for the room's owner and global
admins (everybody else gets 0); it feeds the sidebar's red dot. A room indexed
before titles existed answers `title: ""`, and the client renders its fallback in
place of the name. Each row also carries the room's `owner` (a name, or `null`),
`isOwner` and `canManage` — see
[Room ownership and moderation](#room-ownership-and-moderation).

### BIG群

Every account is put in one deployment-owned group called `BIG群`. It has no
creator, is added to the account's list by the first `GET /api/rooms` (the
`ensureBigRoomMember` path also stamps the history watermark), and is returned
with `reserved: true`. A reserved room cannot be removed from the list
(`POST /api/rooms/remove` answers 403 `「BIG群」不能退出`), renamed, dissolved or
deleted, and its join mode is fixed. The index row is created lazily with
`/index/seen` and marked with `/index/reserve`; `POST /api/rooms/add` refuses to
create the title manually, so no user can become its owner by winning a race.

The mandatory membership uses the account route's internal `reserved: true`
flag to bypass the 100-room per-account cap: it is not something the account can
decline, so the cap must not exclude it.

`POST /api/rooms/add` is create-or-select/join. Existing groups are found by
group number (`groupNo`) or by display name. A name that matches several groups
is deliberately ambiguous and answers 400 `名称「…」有多个群，请输入群号加入`;
no password is compared until the group is selected. `groupNo` alone with the
password is enough to join; when both `groupNo` and `title` are supplied, a
mismatched title answers 400 `群号与群名不匹配`. A create request needs a title
and a valid password; `create: true` forces a new group even if the name already
exists. Titles are trimmed, 1-40 characters, and carry no control characters;
group numbers are 1-10 digits; an invalid password is 400
`密码需为 1-200 个字符`. A missing title and password for a plain title flow is
the unchanged 400 `请填写群名和密码`.

The Worker then writes the index row, adds the membership idempotently, and
creates a room session exactly as the legacy open does; the answer carries that
session token and `created`, which tells a creation from a join. `creator` is
written only when this call inserts the index row, so the account that creates a
room is its owner and a joiner never becomes one. An index or membership write
failure is 500 `{ "ok": false, "error": "服务器开小差了，请重试" }`. A room already
in the list answers `created: false` and still returns a fresh room token, so add
doubles as "reopen".

An account may keep at most 100 rooms (`MAX_ROOMS_PER_ACCOUNT`). The add that
would make it 101 answers 400
`{ "ok": false, "error": "房间数量已达上限（100）" }`; re-adding a room that is
already in the list never counts against the cap.

`POST /api/rooms/open { room }` opens a room already in the account's list: a
well-formed id the account never added is 403
`{ "ok": false, "error": "房间不在你的列表里" }` (the same reply whether or not
the room exists, so the route cannot be used to enumerate rooms), a member's
room the index no longer knows is 404 `{ "ok": false, "error": "房间不存在" }`
because an admin deleted it, and otherwise a fresh room session is created, the
index `lastSeen` is refreshed, and the answer carries the room token and title.
Only a room the account can see may be opened.

Passing `sessionOnly: true` returns the same room token without the history page
and without installing the attachment cookies. The web client uses this light
open when forwarding a message to other rooms: each target needs its own room
session for the copy upload and POST, but the open room and its attachment cookie
must stay untouched. The target token still goes through the same membership
check and can do exactly what any room session can.

`POST /api/rooms/remove { room }` deletes only that account's membership row:
the room, its messages and every other account's list are untouched, because
removing a room from a sidebar is not deleting it. A room that is not in the
list is 404. A malformed room id is 400 everywhere and is refused before any
Durable Object is addressed.

`POST /api/rooms/preview { password, title? }` and `POST /api/rooms/name-check
{ title }` are the legacy preflight endpoints from the password-first dialog. They
are kept for older clients and remain read-only/side-effect free, but the current
name-first dialog deliberately does not call them: both fields are required, the
server decides create-vs-join from the name and answers only on submit (a wrong
password is 密码错误), and the UI shows no preview or name-check copy.
It is also safe privacy-wise because the password is the capability: a caller
who cannot already produce a password hashing to a room learns nothing about
that room — the title and existence answers only ever describe the room the
caller's own password lands on. The membership answer is about the caller's own
list, never another account's. A membership lookup that cannot be answered is
500 `{ "ok": false, "error": "服务器开小差了，请重试" }`, never a silent
`member: false` that would make the dialog join a room it should have offered to
reopen; an invalid password is 400 `密码需为 1-200 个字符`.

### Group announcements

Each non-direct index row carries `announcement`, `announcement_updated_at` and
`announcement_updated_by`. `GET /api/room/announcement` lets any member read the
open group's text. `POST /api/room/announcement { announcement }` requires a room
session with `canModerate` (the room's owner or a global admin), not a DM session.
The Worker validates the text (trimmed, up to 2000 characters, newlines and tabs
kept, other control characters refused), writes it through
`/index/announcement`, then calls the room's private `/internal/announcement`.
The room object broadcasts `{ type: "announcement-changed", announcement,
announcementUpdatedAt, announcementUpdatedBy }` to its open sockets; a member who
was offline receives the saved text with the next room open/list answer. An empty
string clears the announcement while keeping the group. Direct rooms reject both
the read and the write, even before the action reaches the index.

### Direct messages

`POST /api/dm/open { name }` takes an account token and resolves the target
case-insensitively through the auth object's private `/auth/account/dm-identity`
route. That route also supplies each account's immutable random `uid` (stored in
the accounts row, lazily created for legacy rows). The room id is the first 32 hex
characters of `SHA-256('tcpchat-direct-v1\0' + sortedUidA + '\0' + sortedUidB)`, so
one pair always resolves to one conversation and a deleted nickname registered
again gets a different id. `/index/dm-ensure` records the row with `kind = 'dm'`,
`dm_a`, `dm_b`, no title/creator/group number/join verifier, and refuses to reuse
that id for a different pair or a group. Both accounts then receive membership
rows idempotently; a failure adding the second is rolled back only for the row
this request created. No `/internal/join` history watermark is written, so both
participants always read the complete conversation.

The API returns the room id and peer name; the client opens it with the ordinary
`POST /api/rooms/open`, which keeps the normal attachment-cookie and protocol
path. In a direct room the open answer forces `admin: false`, `isOwner: false`,
`owner: null`, `canManage: false`, `kind: 'dm'`, `groupNo: null`, and the room
session carries neither admin nor owner power, even when the account is a global
admin. `GET /api/rooms` marks direct rows for their two participants only and
never lets a global admin's flag make them manageable. Direct rows are omitted
from `/api/admin/rooms` and every admin room route answers 404 for them; public
title/group-number lookup, join-by-name, group management, announcements and
admin rename/clear/delete all exclude or refuse them. Removing a direct room only
deletes that account's membership row and history stays; a third account cannot
list, open, remove or discover it.

The account object gained four private routes that only the Worker calls:
`/auth/account/rooms` (the membership list for the token's account),
`/auth/account/rooms/add` (idempotent and capped), `/auth/account/rooms/remove`
(one membership row) and `/auth/account/rooms/member` (membership plus the
account's name and admin flag, which is what the open route builds a session
from). The dm-identity route described above and the profile/contacts routes are
also private. Each verifies the account token itself and answers `{ "ok": false }` for
a bad or expired one, which the Worker maps to 401. They are not API routes: the
public router forwards nothing under `/auth/*`, so a direct request gets 404.

### Avatars and contacts

Every account may carry one avatar, stored in the account row as an image data
URL and never fetched, decoded or re-encoded by the Worker. The two account-token
routes are:

```
GET  /api/auth/profile -> { ok, name, admin, avatar, avatarUpdatedAt }
POST /api/auth/profile { "avatar": "data:image/..." | null | "" }
                       -> { ok, avatar }
```

Both take `Authorization: Bearer <account token>` **only**: a room token is 401
before any Durable Object is addressed, so a room session can never read or
change an account profile. `admin` is the live accounts row flag, `avatar` is
the stored data URL or `null`, and `avatarUpdatedAt` is an ISO timestamp or
`null`. `POST` stores the value verbatim and answers the value it stored;
`null` or `""` clears both columns. Only a PNG, JPEG or WebP base64 data URL
matching `^data:image/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$` is accepted, at
most **40000 characters**; anything else — an `https:` URL, an SVG, a
non-data string or an oversized value — is 400 with a Chinese message. The
write body is read under a **48 KB** cap (`readJsonBodyCapped`) on the Worker
route and again inside the account Durable Object, rather than the 16 KB auth
body cap, because a legal 40000-character avatar plus its JSON envelope does not
fit the smaller one. Nothing about a profile request is logged, so an avatar is
never copied into a log line.

`GET /api/auth/profile` and `POST /api/auth/profile` are separate from
`/api/auth/me` and `/api/auth/verify` on purpose: those two are on the hot path
of every page load, and an avatar is up to 40 KB that no other answer should
carry. The account object's private `/auth/account/profile` route answers a read
when the body has no `avatar` property and a write when it does; it verifies the
token itself, validates the value again, and answers `{ "ok": false }` for a bad
or expired one (which the Worker maps to 401).

`GET /api/room/members` and `GET /api/admin/rooms/members` add one `avatar`
field to each member entry (`null` when the member has none). The field is
additive: every existing key is unchanged. It comes from the accounts row, so
the management dialog can draw avatars without one profile request per member.

`GET /api/contacts` is the avatar directory: the accounts this account shares at
least one live room with. It takes an account token only (a room token is 401)
and answers:

```
{ ok,
  contacts: [{ name, avatar, admin, sharedRooms: [roomId],
               firstJoined, lastJoined }],
  roomMembers: { roomId: [{ name, avatar }] } }
```

`contacts` has one row per co-member merged over the shared rooms, `sharedRooms`
is the list of live room ids the two accounts share, `firstJoined`/`lastJoined`
are the earliest/latest membership timestamps among those rooms, and `admin` is
the co-member's live flag. `roomMembers` is the per-room list the client uses to
draw a group avatar, capped at **100 members per room**. The account's own name is
never included, and an account that shares no room at all gets
`{ contacts: [], roomMembers: {} }`. The room membership rows are joined against
the global room index exactly as `GET /api/rooms` does, so a dissolved room's
stale rows leak neither the room nor a contact or timestamp through it. The
result is capped at **500 contacts** and **5000 raw (room, co-member) pair rows**.
It is answered before the room-session check, like the room-list routes, because
it is an account surface; an unknown or expired token is 401
`{ "ok": false, "error": "未登录或登录已过期" }`.

Direct rooms contribute their peer to the `contacts` aggregate (so the 发起私聊
picker can show them), but are omitted from `roomMembers`: a private chat is not a
group and must never feed a group-avatar collage or a member list.

### Room ownership and moderation

The account that created a room is its owner. Ownership is not a flag on an
account: it is the index row's `creator`, so the same account stays the owner
after leaving and rejoining, and a room that existed before ownership was
introduced (creator `NULL`) has no owner at all — only a global admin can manage
it. A global admin (`accounts.admin = 1`, seeded as Cyanclay) is a moderator in
every room; the owner is a moderator only in its own room. Every moderation
check is therefore `admin || owner`.

A room session snapshots the flags it was opened with. The room object's
`sessions` table carries `admin` and `owner`, and `/auth/verify` answers both, so
the message delete/clear checks need no index lookup:

```
sessions(token_hash TEXT PRIMARY KEY, name TEXT NOT NULL,
         admin INTEGER NOT NULL DEFAULT 0, owner INTEGER NOT NULL DEFAULT 0,
         created_at TEXT NOT NULL, expires_at TEXT NOT NULL)
```

That `owner` column is created by a migration-safe `ALTER TABLE ... ADD COLUMN
owner INTEGER NOT NULL DEFAULT 0` in the constructor. A session row from an older
release keeps `0`, so an old room token is a plain member (or an admin if its
account was one) exactly as before; opening the room again issues a session with
the owner flag the index implies.

Except `GET /api/room/mention-members` (any member; names only, for the @
picker), the room-token management routes are moderator-only; a member gets
`403 { "ok": false, "error": "没有权限" }` and a missing or expired room token is
401.

```
GET  /api/room/mention-members -> { ok, room, members: ["name", ...] }
GET  /api/room/members         -> { ok, room, title, owner, isOwner, globalAdmin,
                                     members: [{ name, joinedAt, admin, owner, avatar }] }
POST /api/room/members/add     { "name": "..." } -> { ok, name, added }
POST /api/room/members/remove  { "name": "..." } -> { ok }
POST /api/room/rename          { "title": "..." } -> { ok, title }
POST /api/room/password        { "password": "..." } -> { ok }
POST /api/room/delete                             -> { ok, removed }
```

`GET /api/room/mention-members` is **not moderator-only**: every room member
needs it for the @mention picker, and it returns names only (no owner/admin
badges, join times or account flags). `GET /api/room/members` lists the room's
account memberships (oldest join first)
with each member's live account admin flag, whether that member is the room's
owner, and their avatar (or `null`). `POST /api/room/members/add { name }` adds one *existing* account to the room by
nickname: the auth object writes the same membership row joining with the password
would write, so the room appears in that account's `GET /api/rooms` on its next
refresh and opens without a password from then on. Only a registered account can
be added (400 `{ "ok": false, "error": "账号不存在，请确认昵称" }`), adding an
existing member again answers 200 `{ ok, name, added: false }` (nothing changes),
adding yourself is 400 `{ "error": "你已经在房间里了" }`, adding the room's owner is
refused with its own sentence, and an account whose own room list is at the
100-room cap is refused rather than pushed over it. The room must still exist
(404 `房间不存在`); the membership write is the auth object's, which owns the list
and the cap.

`POST /api/room/members/remove { name }` removes one member: the
membership row goes, the removed member's room sessions are revoked, and every
open socket of theirs is closed with WebSocket close code **4003** ("removed"),
so a client knows it was kicked rather than disconnected. The name is validated
with the account-name rules (400), removing yourself is 400
`{ "ok": false, "error": "不能移除自己，退出房间请用房间列表里的移除" }`, removing
the room's owner is 403 `{ "ok": false, "error": "不能移除群主" }` unless the
requester is a global admin, and a name that is not a member is 404
`{ "ok": false, "error": "该成员不在这个房间里" }`. An accepted removal answers
200 even if the revoke itself could not be delivered; the failure is logged,
because the membership write is what made the removal true.

`POST /api/room/rename { title }` renames the room for every member. The title is
required here — 400 `{ "ok": false, "error": "房间名称需为 1-40 个字符" }` for an
empty, over-long or control-character title — and only the index row changes, so
every member's next `GET /api/rooms` shows the new name. Ordinary groups may
share a display name; their group numbers keep them distinct. Renaming another
group to the reserved title `BIG群` is refused with 400
`{ "ok": false, "error": "「BIG群」是系统保留名称，不能使用" }`. A room the
index no longer knows is 404 `{ "ok": false, "error": "房间不存在" }`.

`POST /api/room/password { password }` replaces the room's join password. The
password is 1-200 characters (400 otherwise), the caller must be the owner or a
global admin, and only the index's `join_hash` changes: room id, title, sessions
and existing memberships are untouched, so current members stay seated while the
next join needs the new password. The reserved BIG群 refuses with 403
`{ "ok": false, "error": "系统群「BIG群」不能修改密码" }`. A room whose id is a
legacy password-derived hash may also switch to a stored verifier; the legacy
`/api/room/open` route checks that verifier when present, so the old password
stops working there too. The change updates the room's `last_activity`.

`POST /api/room/delete` dissolves the room: its whole log and every tombstone are
deleted, every room session is dropped, every open socket is closed with
WebSocket close code **4004** ("room dissolved"), then the index row is forgotten
and every membership row is purged. The answer is
`200 { ok: true, removed: <messages removed> }`. A second call answers 404
because the index row is gone. The dashboard's own delete (below) runs the very
same path.

The Worker-only object routes behind these are `/internal/revoke { name }` on the
room (delete that member's sessions, close their sockets with 4003, answer
`{ ok, sessions, sockets }`) and `/internal/dissolve` on the room (empty the log
and tombstones, drop every session, broadcast `messages-reset`, close every
socket with 4004, answer `{ ok, removed }`); `/internal/clear` stays messages-only
for the dashboard's clear. The account object gained `/auth/room/members`,
`/auth/room/add-member`, `/auth/room/remove-member` and `/auth/room/purge`, and the index gained
`/index/rename`. None of them are public routes: the router forwards nothing
under `/auth/*`, `/internal/*` or `/index/*`.

## HTTP API

```
POST   /api/auth/register { "name": "...", "password": "...", "turnstileToken": "..." }
                                                       -> { ok, token, name, admin, keepSignedIn }
POST   /api/auth/login    { "name": "...", "password": "...", "turnstileToken": "..." }
                                                       -> { ok, token, name, admin, keepSignedIn }
POST   /api/auth/logout   (Bearer account token)                -> { ok }
POST   /api/auth/password (Bearer account token) { "currentPassword": "...", "newPassword": "..." }
                                                                -> { ok }
POST   /api/auth/delete   (Bearer account token) { "password": "..." }
                                                                -> { ok }, clears tcpchat_keep/tcpchat_admin
GET    /api/auth/me       (Bearer account token)                -> { ok, name, admin, keepSignedIn }
GET    /api/auth/prefs    (Bearer account token)                -> { ok, name, admin, keepSignedIn: true }
POST   /api/auth/prefs    (Bearer account token) { "keepSignedIn": boolean }
                                                                -> { ok, keepSignedIn: true }
GET    /api/auth/restore  (Cookie: tcpchat_keep)                -> { ok, name, admin, keepSignedIn: true, token }
GET    /api/auth/profile  (Bearer account token)                -> { ok, name, admin, avatar, avatarUpdatedAt }
POST   /api/auth/profile  (Bearer account token) { "avatar": data URL | null | "" }
                                                                -> { ok, avatar }
GET    /api/config        (no token, public)                    -> { ok, turnstileSiteKey, humanVerified }
POST   /api/room/open     (Bearer account token) { "password": "..." }
                                                                -> { ok, token, name, admin, room }
GET    /api/rooms         (Bearer account token)                -> { ok, rooms }
POST   /api/rooms/add     (Bearer account token) { "password": "...", "title": "...", "groupNo"?: "...", "create"?: true, "joinMode": "free"|"approval" }
                                                                -> { ok, room, token, name, admin, title, created, joinMode, groupNo, announcement... }
                                                                -> { ok, pending: true, room, title, joinMode: "approval", groupNo, requestedAt } for an approval room
POST   /api/rooms/open    (Bearer account token) { "room": "...", "sessionOnly"?: true }
                                                                -> { ok, room, token, name, admin, title, joinMode, kind, groupNo, announcement..., peer? }
POST   /api/dm/open       (Bearer account token) { "name": "peer nickname" }
                                                                -> { ok, room, title, peer, kind: "dm", created }
POST   /api/rooms/remove  (Bearer account token) { "room": "..." }
                                                                -> { ok }
GET    /api/rooms/join-status?room=ROOM (Bearer account token)
                                                                -> { ok, room, title, joinMode, member, request }
POST   /api/rooms/join-status/cancel { "room": "..." }
                                                                -> { ok }
GET    /api/contacts      (Bearer account token)                -> { ok, contacts, roomMembers }
POST   /api/rooms/preview (Bearer account token) { "password": "..." }
                                                                -> { ok, room, exists, title, member, joinMode, requestState }
GET    /api/room/join-requests (Bearer room token, admin or owner)
                                                                -> { ok, room, title, joinMode, requests }
POST   /api/room/join-requests/decide { "name": "...", "approve": true|false }
                                                                -> { ok, name, approved, request }
GET    /api/room/join-mode     (Bearer room token, admin or owner) -> { ok, joinMode }
POST   /api/room/join-mode     { "mode": "free"|"approval" }
                                                                -> { ok, joinMode, approvedCount }
GET    /api/room/mention-members (Bearer room token; any member)
                                                                -> { ok, room, members: ["name", ...] }
GET    /api/room/announcement (Bearer room token; any member)    -> { ok, announcement, announcementUpdatedAt, announcementUpdatedBy }
POST   /api/room/announcement (Bearer room token, admin or owner) { "announcement": "..." }
                                                                -> { ok, announcement, announcementUpdatedAt, announcementUpdatedBy }
GET    /api/room/members  (Bearer room token, admin or owner)
                                                                -> { ok, room, title, groupNo, announcement, owner, isOwner, globalAdmin, members }
POST   /api/room/members/add (Bearer room token, admin or owner) { "name": "..." }
                                                                -> { ok, name, added }
POST   /api/room/members/remove (Bearer room token, admin or owner) { "name": "..." }
                                                                -> { ok }
POST   /api/room/rename   (Bearer room token, admin or owner) { "title": "..." }
                                                                -> { ok, title }
POST   /api/room/password (Bearer room token, admin or owner) { "password": "..." }
                                                                -> { ok }
POST   /api/room/delete   (Bearer room token, admin or owner)   -> { ok, removed }
GET    /api/health                                              -> { ok, messages, serverTime }
GET    /api/state?limit=200&before=SEQ                          -> { ok, messages, hasMore, serverTime }
POST   /api/messages     { "message": { ... } }                 -> { ok, remoteName } or { ok, duplicate }
POST   /api/messages/delete { "remoteName": "msg_...json" }     -> { ok }, admin or owner
POST   /api/messages/clear                                      -> { ok, removed }, admin or owner
GET    /api/admin/rooms        (Bearer account token, dashboard admin) -> { ok, rooms }
GET    /api/admin/rooms/messages?room=ROOM&limit=20
                               (Bearer account token, dashboard admin) -> { ok, messages }
POST   /api/admin/rooms/clear  { "room": "..." }
                               (Bearer account token, dashboard admin) -> { ok, removed }
POST   /api/admin/rooms/delete { "room": "..." }
                               (Bearer account token, dashboard admin) -> { ok } (dissolves)
GET    /api/admin/rooms/members?room=ROOM
                               (Bearer account token, dashboard admin) -> { ok, room, title, owner, members }
POST   /api/admin/rooms/members/remove { "room": "...", "name": "..." }
                               (Bearer account token, dashboard admin) -> { ok }
POST   /api/admin/rooms/rename { "room": "...", "title": "..." }
                               (Bearer account token, dashboard admin) -> { ok, title }
POST   /api/admin/accounts/promote { "name": "..." }
                               (Bearer account token, dashboard admin) -> { ok, name, found, promoted, admin }
POST   /api/admin/accounts/revoke { "name": "..." }
                               (Bearer account token, dashboard admin) -> { ok, name, found, revoked, admin }
GET    /api/admin/me           (Cookie: tcpchat_admin)          -> { ok, name, admin, token }
PUT    /api/files/NAME   raw bytes (room token)                 -> { ok, deduped, name, size, stats }
GET    /api/files/NAME   (room token, or ?token=&name= for a browser download,
                          or the tcpchat_files_token cookie for an in-page viewer)
                                                               -> the bytes, Content-Disposition: inline|attachment
DELETE /api/files/NAME   (room token)                           -> { ok, stats }
GET    /api/files-status (room token)                           -> the quota stats object
GET    /api/admin/files  (Bearer account token, dashboard admin) -> the same stats object
GET    /ws?token=<room token>                                   -> WebSocket upgrade
```

The account routes, room open, the room-list routes, the room-management routes
and the admin dashboard are served in front of the rooms; the rest of the table
needs a room token, and /api/auth/logout and /api/auth/me also accept the
room-token forms described above. Two routes take a cookie instead of
Authorization: `GET /api/admin/me` (the admin cookie) and `GET /api/auth/restore`
(the keep-signed-in cookie), and both deliberately add no CORS headers; all
other /api/admin/* routes still require the account token. Each room is a
separate Durable Object, so /api/health, /api/state, the message routes and the
socket only ever see the rows of the room named by the token. Accounts, account
sessions and room lists live in the one `auth` object instead, the dashboard's
room index in the one `index` object, and a room session never holds a password
or an account lookup. `GET /api/config` is the one token-less entry in the table:
the login page needs the Turnstile widget key before it can log in, so this route
is answered before any token check and carries only that public key.

`POST /api/auth/password` changes the signed-in account's password: the current
password is verified first (400 `当前密码不对` otherwise), the new one is 6-200
characters, and every other account session for the name is deleted while the
calling session stays valid. `POST /api/auth/delete` permanently cancels the
account after verifying the password: the index disowns every room it created
(the room stays, ownerless), its room-list rows, sessions and account row are
deleted, its room sessions are revoked, and the `tcpchat_keep` / `tcpchat_admin`
cookies are expired. The seeded admin (`Cyanclay`) is refused; a freed nickname
may register again but inherits none of the old account's rooms.

Uploaded file names are namespaced by that room behind the scenes (the R2 key is
`<room>/<name>` while the URL and the message's attach.path stay plain), so the
same file name in two rooms is two different objects. The three file methods
take a room token like the rest of the room API and are additionally guarded by
the account's R2 free-tier ledger; a refusal is a 503 `{ "ok": false, "error":
"<Chinese reason>", "code": "files_disabled", "stats": { ... } }`, and a PUT of a
key that already exists is 409 `{ "ok": false, "error": "文件已存在", "code":
"file_exists", "stats": { ... } }`.

A successful PUT answers `{ ok: true, deduped, name, size, stats }`. `deduped`
is `true` when this room already stored byte-identical content: nothing is
written, the answer's `name` is the name of the object that already holds the
bytes (it may differ from the requested name), and the client must reference it
as the message's `attach.path`. A normal upload answers `deduped: false` and
`name` is the requested key. Both the PUT and a DELETE answer with the same
stats object, so the client can update its storage display without a second
request. Content dedupe is described in
[Content dedupe and reference counts](#content-dedupe-and-reference-counts).

Messages come back oldest first, newest last, one page at a time. Every message
object is the stored payload plus seq, the row number; pass the oldest seq you
hold as before to read further back, and hasMore says whether older ones are
left. limit defaults to 200 and is capped at 500. A before that is not a number
is refused rather than ignored, so a client cannot page in circles.

The remote name of a message is always `msg_<id>.json`, and the POST reply
carries it; it is also derivable from the id inside the message.

A message is refused with 400 unless it has an id of the form
`<epochMs>_<6..16 hex>`, a from string of at most 200 characters, an ISO 8601
time, and — when present — text, quote and enc as strings and attach as an
object whose path is a plain attachment key. An optional `forward` object holds
the source attribution: `from` and `room` strings (at most 200 characters) and an
optional ISO 8601 `time`. Bodies over 1 MB are refused with 413. text, quote and
enc are stored exactly as they arrive and never inspected; `forward` is display
metadata and the forwarding account is always the message's actual sender.

The server always overwrites message.from with the room session's identity,
the account name the room was opened with, over HTTP and over the socket: the
client may send a from, but it never decides who wrote a message. The row also
records that name in a sender column for audit.

Posting a name that already exists, or one that was deleted earlier, answers
`{ "ok": true, "duplicate": true }` and stores nothing. Deleted names are kept
in the deleted table: that is what stops a client which never saw the withdrawal
from replaying the message back into the room. Deleting also removes the
message's attachment from R2 when it had one. /api/messages/clear deletes every
message row and every tombstone in the room, then broadcasts messages-reset to
its sockets, and afterwards deletes every attachment object the file index knows
for the room (see [R2 files and the free-tier quota guard](#r2-files-and-the-free-tier-quota-guard)).

Only a moderator may delete a message — a global admin, or the room's owner —
and any message in the room may be deleted by a moderator. A member's request
gets 403. A deleted name stays withdrawn until the room is cleared.

### New-member history gating

A membership row records a join watermark: the room's highest message seq at the
moment the account joined. The room object keeps it in:

```sql
CREATE TABLE IF NOT EXISTS member_joins (
    name TEXT PRIMARY KEY COLLATE NOCASE,
    joined_at TEXT NOT NULL,
    join_seq INTEGER NOT NULL
)
```

`/auth/account/rooms/add` and `/auth/room/add-member` write the watermark (the
Worker's `stampRoomJoin` calls `/internal/join` on the room object) before the
first session is created, so a new member can never receive a page that predates
the stamp. `/api/state`, `/ws` hello and `/api/health` filter rows with
`seq > join_seq` and additively report `historyGated: true` + `hiddenCount` when
rows were hidden; the open/add answer uses `messagesHistoryGated` /
`messagesHidden` and its seeded page is filtered the same way. An account that
was already a member before this feature, the room owner and a global admin are
exempt (owner/admin see everything; a legacy name with no `member_joins` row has
cutoff 0). The row survives a remove/leave; rejoining writes a new, higher
watermark, so rejoining is a new membership for the gate. Dissolving the room
deletes the rows with the room.

### Room join modes (`free` | `approval`)

The index object's `rooms` table gained `join_mode TEXT NOT NULL DEFAULT 'free'`
(migration-safe ALTER, so every existing room stays free), plus:

```sql
CREATE TABLE IF NOT EXISTS join_requests (
    id TEXT PRIMARY KEY, room TEXT NOT NULL, name TEXT NOT NULL COLLATE NOCASE,
    state TEXT NOT NULL, requested_at TEXT NOT NULL, decided_at TEXT, decided_by TEXT
)
```

A password join of an approval room where the caller is not a member answers
`{ ok: true, pending: true, room, title, joinMode: "approval", requestedAt }`
instead of a room token and records a pending request. The owner or a global
admin lists/decides in 群管理 (`/api/room/join-requests`, `.../decide`). Approval
uses the normal `/auth/room/add-member` path plus the history stamp, so an
approved member appears in the account's room list and is gated from earlier
messages. The conditional decision UPDATE is the concurrency control: two
moderators approving at once create one membership and one moderator gets
`already`. Switching a room to free admits every pending applicant
(`approvedCount`), which is also the history-stamp path. Free rooms are byte-for-
byte the old behaviour.

### seewo_ environment restriction

Accounts whose name starts with `seewo_` may only register/log in from the
classroom environment. The Worker checks, before Turnstile and before the
password:

- `User-Agent` contains `Windows NT 10.0` and a Chrome token, and is not
  Edge/Opera/Firefox/mobile;
- the client-reported device has `touch: true` and a physical screen
  (`screen.width × dpr`, either orientation, ±2 px) of 3840×2160 or 2880×1920.

There is no network/IP component: the same Windows/Chrome/touch/screen
environment is accepted from any address (the previous `10.24.0.0/16` /
`SEEWO_ALLOWED_IPS` allowlist was removed).

Refusals are `403 { ok: false, code: "seewo_device", error: "当前环境不能登录该账号" }`.
The message deliberately names no condition: the Windows/Chrome/touch/screen
rules are deployment policy, documented here and in the repository README for the
operator, not something the login form should reveal.
Only names with the prefix are affected; this is a deployment policy on the
client-reported device facts, not an authentication boundary.

The only anonymous ways into this API are `POST /api/auth/register` and
`POST /api/auth/login`; the chat account gate and the `/admin` dashboard login
form both use login. When a Turnstile secret is configured, the Worker verifies a
token at those two routes — before the account object is called — so a script
cannot create accounts or guess passwords without solving a challenge. Everything
else is unchanged: a successful login still settles the same admin and
keep-signed-in cookies, `GET /api/auth/restore` keeps working for an
already-verified keep-signed-in browser without another challenge, and logout,
room routes, admin routes and the R2/file routes never ask for a token.

The browser gets the widget key from `GET /api/config` (public, token-less,
`Cache-Control: no-store`): `{ "ok": true, "turnstileSiteKey": "<key>", "humanVerified": <boolean> }`.
The key is published **only when both halves of the pair are configured**
(non-empty after trim); otherwise the answer is
`{ "ok": true, "turnstileSiteKey": "", "humanVerified": false }`. That
pairing is what keeps a local `wrangler dev` — which inherits
`TURNSTILE_SITE_KEY` from `wrangler.toml` but has no secret in `.dev.vars` — from
rendering a real production widget on localhost that cannot solve (the widget only
runs on its own domain) while the server would skip verification anyway. The
response contains only that public key; the secret never appears in a response and
is only ever sent to Cloudflare inside the siteverify request body.
`humanVerified` is the caller's own cookie state (see
[One challenge per browser](#one-challenge-per-browser)), not a secret.

| env | kind | meaning |
| --- | --- | --- |
| `TURNSTILE_SITE_KEY` | `[vars]`, public | widget key relayed by `/api/config` only when the secret is also set; empty when unset |
| `TURNSTILE_SECRET_KEY` | Worker secret | verification secret; **unset means the challenge is off** |
| `TURNSTILE_ENABLED` | `[vars]`, master switch | `"false"` (or `0`/`off`/`no`) turns every challenge off while the code and keys stay; `"true"` or absent keeps the historical behaviour |

### Human verification (Turnstile)

Set the site key in `wrangler.toml` `[vars]` (or Dashboard → Variables) and the
secret with `npx wrangler secret put TURNSTILE_SECRET_KEY`: they are one
deployment step. Local runs can pass both with `wrangler dev --var`.

When `TURNSTILE_ENABLED` is explicitly false-y, `/api/config` publishes no site
key and always answers `humanVerified: false`, no human-proof cookie is accepted
or minted, and register/login run without a token; the site-open gate and the
`/admin` widget disappear with them. On a deployment that still has a secret
(production) the per-IP/per-name `authThrottle` keeps running, so the switch
removes the challenge only. Everything below describes the enabled state
(`"true"` or the variable absent).

The two halves are deliberately not interchangeable:

| configured | `/api/config` key | register/login |
| --- | --- | --- |
| neither | `""` | open (local dev and regressions) |
| site key only | `""` | open — the browser is told there is no widget |
| secret only | `""` | **enforced** — a closed, misconfigured deployment |
| both | the site key | enforced |

A site key alone is the local-dev shape: the browser is told not to render a
widget it could not pass, and the server would not check it anyway. A secret alone
still enforces verification on the server while publishing nothing, so a browser
cannot solve it — that is a misconfiguration to fix by setting the site key, and it
fails closed rather than open. The fail-open-when-unconfigured rule is otherwise
explicit: with no secret, register and login behave exactly as before (that is how
local development and the regression suites run), so turning human verification on
is a deliberate deployment action rather than a default that can silently lock the
deployment out.

When the secret is set, a request is processed as:

1. the body is validated first (name/password shape), then `turnstileToken` is
   checked: it must be a non-blank string of at most 2048 characters — unless the
   browser already carries a live human-proof cookie (see below), in which case
   no token is required;
2. the Worker POSTs `secret`, `response` (the token) and, when the request has
   one, `remoteip` (`CF-Connecting-IP`) to
   `https://challenges.cloudflare.com/turnstile/v0/siteverify` as
   `application/x-www-form-urlencoded`, with a 5 second timeout;
3. only `success === true` continues to the account object. A refused challenge
   never creates an account, a session row or a cookie;
4. a request that really solved a challenge gets the human-proof cookie on the
   answer, including when the credentials are then refused (wrong password,
   taken nickname, 429). The next attempt from that browser therefore does not
   need a second challenge.

| situation | status | body |
| --- | --- | --- |
| no human-proof cookie and the token is missing, blank, non-string, or over 2048 chars | 400 | `{ "ok": false, "error": "请完成人机验证" }` |
| Cloudflare answered `success !== true` | 403 | `{ "ok": false, "error": "人机验证失败，请重试" }` |
| siteverify unreachable, aborted or unparsable | 503 | `{ "ok": false, "error": "人机验证服务暂时不可用，请重试" }` |

### One challenge per browser

A Turnstile token is single-use and Cloudflare expires it after five minutes. The
site-open gate and the login card share one token, which is exactly enough for
the first register/login attempt — but a typo in the password or a taken nickname
consumes it too, and before this cookie the retry asked for a second human check.
Users read that as "登录界面需要第二次人机验证".

After a token really passes siteverify, the Worker also sets:

```
Set-Cookie: tcpchat_human=<expiry-seconds>.<hmac-sha256-hex>; Path=/; HttpOnly; SameSite=Lax; Max-Age=900[; Secure]
```

The value is signed with `TURNSTILE_SECRET_KEY` (HMAC over
`tcpchat-human-v1|<expiry>`), so it is stateless and cannot be forged; a missing,
malformed, expired, too-far-future or wrongly signed value is simply no proof and
the token is required again. The cookie only replaces the challenge: the per-IP
and per-name limits in `authThrottle` still run on every cookie-backed attempt,
and the password comparison still happens. A deployment with no secret never
issues it. A test-key secret issues it like any other (with a publicly known
signing key, which is acceptable because the whole challenge is already test-mode
in that configuration).

`GET /api/config` answers `humanVerified: true` when the request carries a live
cookie. The client uses that to skip the site-open gate and to keep the login card
free of a widget for the 15 minutes; `POST /api/auth/login` and
`POST /api/auth/register` accept the cookie in place of a token.

Failure is logged as Cloudflare's `error-codes` only — never the secret and never
the token. Cloudflare publishes test keys so local runs need no real widget:

| key | value | behaviour |
| --- | --- | --- |
| site key | `1x00000000000000000000AA` | widget always passes |
| secret | `1x0000000000000000000000000000000AA` | siteverify always passes |
| secret | `2x0000000000000000000000000000000AA` | siteverify always fails |

A configured local run is therefore:

```
npx wrangler dev --var TURNSTILE_SITE_KEY:1x00000000000000000000AA \
  --var TURNSTILE_SECRET_KEY:1x0000000000000000000000000000000AA
```

The always-pass secret accepts any non-blank token, which is what the local suites
use; the always-fail secret exercises the 403 path without a real widget.

### R2 files and the free-tier quota guard

The bucket holds only ciphertext: the browser encrypts before uploading, and the
Worker never sees plaintext. The byte layout is deliberately dumb — one object
per stored content under `<room>/<name>` — and everything that has to be
*decided* is decided in the one `index` Durable Object, which holds the file
index and the quota ledger next to the room index. Identical bytes uploaded in
the same room are stored and counted once when the upload is buffered (up to
25 MB): the Worker hashes those bytes itself and the index keeps reference
counts, so the object survives while any message points at it.

Attachment keys must be 1-200 characters of letters, digits, dot, underscore or
hyphen, with no slash, no backslash, no .. and no leading dot. There is no
application-level per-file size limit: files larger than the single-request path
are uploaded with the R2 multipart routes (`/api/files/upload/init`, `part`,
`complete`, `abort`), which the web client uses above 8 MiB in 8 MiB parts
(growing up to 64 MiB for extremely large files so the 10,000-part limit holds).
Actual bounds are the storage safety line (where the oldest live attachment
data is evicted, see below), Cloudflare's single-request body limit, and R2's
own limits (5 TiB per object, 10,000 parts).
The single-PUT path buffers small bodies (up to 25 MB) so they can be hashed and
deduplicated; larger bodies are streamed straight into R2 and are **not
deduplicated**, because the bytes are never all in memory at once. Multipart
parts up to 12 MiB (the web client's normal 8 MiB part) are buffered and handed
to R2 as bytes — the fast path; only the larger parts used by enormous files
are streamed, so those cannot exhaust the isolate's memory. Bytes are served
with the content type of their extension, with
`Content-Disposition: attachment; filename="<display name>"` and with
Cache-Control: private, max-age=31536000, immutable —
private because they are the room's ciphertext, immutable because a key names
one upload and is never rewritten. The disposition is what makes a plain GET a
browser-native download rather than a page render, while Chromium ignores it for
subresources — which is exactly why the in-page `<img>`/`<video>`/`<audio>`
viewers can stream straight from the same URL (and share its browser cache)
instead of buffering the whole file into JS. The name comes from
`?name=`, which the client fills with the message's display name because the
object key is `att_<epochMs>_<hex>_<name>`. A `?name=` that is not itself a
valid key falls back to the key's tail, so the header can never carry a quote,
a newline or a path from the client. All three file methods sit behind the room
session check like the rest of the API.

#### Byte ranges, HEAD and conditional GET

`GET /api/files/NAME` advertises `Accept-Ranges: bytes` and honours a single
`Range: bytes=...` request with a `206 Partial Content` reply carrying exact
`Content-Range`/`Content-Length` headers; it uses R2's ranged read so a video
seek or a resumed download only transfers the bytes asked for. A malformed or
multi-range header is ignored and gets the full `200` body; a syntactically
valid range beyond the end (`bytes=999999999-`) gets `416` with
`Content-Range: bytes */SIZE`. `HEAD` returns the same metadata with no body,
`If-None-Match` against the object's ETag gets a `304`, and `If-Range` mismatch
falls back to the full `200` body. This is what makes large attachments feel
fast on a slow or flaky link: images paint as they arrive, a video starts after
a few KB and can seek, and the browser's own downloader can resume an
interrupted save instead of starting over. A ranged request reads R2 metadata
and then the range, so it counts **two** Class B operations in the ledger
(below); a plain GET still counts one.

#### Inline viewers, stable URLs and Unicode names

`Content-Disposition` is `attachment` for a plain navigation (the native download
keeps its display name) and `inline` when the request asks for `?inline=1` or
`Sec-Fetch-Dest` is `image`/`video`/`audio`/`track`. The in-page viewers always
send `inline=1`; this is what makes Safari play `<audio>/<video>` and show
`<img>` instead of downloading the object.

Viewer URLs deliberately carry no room token. `POST /api/rooms/add` and a normal
`POST /api/rooms/open` install two cookies (a `sessionOnly` open deliberately does
not, so forwarding to another room cannot clobber the open room's viewer cookie):

```
tcpchat_files_token=<room token>; Path=/api/files/; HttpOnly; SameSite=Lax; Secure (https); Max-Age=30d
tcpchat_files_room=<room id>;    Path=/;          SameSite=Lax;             Secure (https); Max-Age=30d
```

`GET/HEAD /api/files/NAME` accepts the token cookie in place of `?token=` (the
query wins when present, so native downloads and multi-tab fallback still work).
Because the viewer URL is now stable across reloads (it used to embed a freshly
minted room token every open), `Cache-Control: private, immutable` actually hits
and history images are not re-downloaded on every refresh. The readable room
cookie lets the client omit `?token=` only when the active room matches the cookie.

A display name may be any short Unicode string; the R2 object key is still ASCII
(`att_<epoch>_<hex>_<slug>`). The download reply carries the display name via
`filename="<ascii fallback>"` plus RFC 5987
`filename*=UTF-8''<percent-encoded>`; Chinese names therefore survive both the
in-page viewer and the native download. `isSafeDisplayName` refuses control
characters and path separators in `attach.name` at message validation time.

#### Chunked (multipart) uploads

Files above the single-request ceiling use R2 multipart uploads: `POST
/api/files/upload/init { name, size, partCount }`, then `PUT
/api/files/upload/part?uploadId=&partNumber=` per 8 MiB part (parts may be sent
concurrently — the web client runs four at a time on desktop and two on iOS; the
index ledger serialises only its small reserve/commit bookkeeping), `POST
/api/files/upload/complete`, and `POST /api/files/upload/abort` for cancellation.
The Worker reserves the part's Class A write before storing it. Parts up to
`MAX_BUFFERED_MPU_PART_BYTES` (12 MiB) are read into memory and passed to R2's
`uploadPart` as bytes, which is the fastest path; a larger part must carry a
Content-Length and is streamed from `request.body` instead, so the parts that
enormous files grow into cannot approach the isolate's 128 MB memory limit. A
caller without Content-Length is buffered under the 25 MB ceiling and must
supply a length above that.

The Worker records the ledger row in `multipart_uploads` and reserves the full
size at init, so the quota guard accounts for an upload that is still in flight.
`partCount` is recorded so the final part may be shorter than 5 MiB (R2's
documented rule); a client that omits it keeps the old "only part 1 may be
short" rule. Part/complete/abort verify that the ledger row's room is the
caller's room, and complete builds the object key from the ledger, never from the
request body — an upload id alone cannot append to or finish another room's
upload. A page refresh used to leave an `open` reservation forever; the Worker
now sweeps uploads older than one hour (from `/api/files-status` and upload init),
aborts the R2 multipart upload and frees the ledger row.

#### The index is the ledger

Two tables are created idempotently by the object constructor (one class serves
every instance; only the object named `index` reads or writes these):

```sql
files(key TEXT PRIMARY KEY, room TEXT, name TEXT, size INTEGER,
      content_type TEXT, uploader TEXT, created_at TEXT,
      status TEXT, last_access_at TEXT, sha256 TEXT,
      refs INTEGER NOT NULL DEFAULT 1)
file_usage(id INTEGER PRIMARY KEY CHECK (id = 1), month TEXT,
           class_a INTEGER NOT NULL DEFAULT 0,
           class_b INTEGER NOT NULL DEFAULT 0,
           storage_bytes INTEGER NOT NULL DEFAULT 0)
```

`files` has one row per object key. `status` is `pending` (reserved, the PUT has
not committed yet), `live` (stored) or `orphan` (a pending reservation that never
committed; its bytes stay counted), or `expired` (the R2 object was evicted at
the storage safety line; the row stays so its message still renders, but the
bytes are gone and no longer counted). `sha256` is the Worker-computed content
address of the bytes and `refs` counts the uploaded messages that reference the
object; both are added to an existing table with the swallowed duplicate-column
`ALTER`, and rows from before this release keep `sha256 = NULL` and `refs = 1`
(a legacy row is never a dedupe target, because its bytes were never hashed).
`idx_files_hash(room, sha256)` makes the dedupe lookup cheap. `file_usage` is the
single ledger row: the UTC month the operation counters belong to, this month's
Class A (write) and Class B (read) operations, and the storage bytes currently
reserved. A month rollover resets Class A/B and keeps storage. The row is
seeded with `INSERT OR IGNORE` on every wake-up, so an existing deployment gains
it without a migration step; it also carries `upload_paused` and
`upload_paused_reason`, which are added with the same swallowed duplicate-column
`ALTER` as every other late column and are what lets a pause outlive the request
that caused it.

**Why not D1.** A D1 database was considered and rejected: the project has no D1
today, the index object is already the project's single global SQLite ledger
(the room index), and "never exceed the free tier" needs a serialisable
check-and-reserve. Two concurrent uploads that both read "400 bytes free" and
both write would overshoot under D1's connection-level semantics; one Durable
Object handles the reserve, the counter increments and the row insert in one
serialised request, so ten parallel PUTs can never reserve past the cap (the
quota test runs exactly that). R2 holds the bytes; the DO holds the truth about
them. No D1.

#### Reserve, commit, rollback

Each PUT is three steps:

1. `POST /index/files/reserve { room, name, size, contentType, uploader, sha256 }`
   — rollover, stale sweep, validation. If `sha256` matches a `live` row in the
   same room with the same size and `refs >= 1`, this is a dedupe hit: refs + 1 and
   an answer of `{ ok, deduped:true, name:<existing row name>, size, stats }`, with
   no row, no bytes and no Class A operation (see
   [Content dedupe and reference counts](#content-dedupe-and-reference-counts)).
   Otherwise: refuse a duplicate key; refuse when
   `class_a + 1 > classACap` (`R2 写入操作额度即将用尽`, latching the write pause);
   answer `{ ok:false, code:'need_evict' }` without mutating when
   `storage_bytes + size > storageCap`; otherwise insert a `pending` row with
   `sha256` and `refs = 1`, add the size to storage and count the coming Class A
   operation. On `need_evict` the Worker evicts the oldest live attachments (see
   [Automatic eviction at the storage safety line](#automatic-eviction-at-the-storage-safety-line)),
   commits their freed bytes, and calls reserve again (at most five rounds, which
   also covers concurrent uploads). The object answers an HTTP 200 *decision*
   (`{ ok, deduped:false, stats }` or `{ ok:false, code }`), which the Worker turns
   into 400/409/413/503.
2. `env.FILES.put(objectKey, bytes)`.
3. `POST /index/files/commit` — pending becomes live. A commit failure is logged
   and the PUT still answers 200: the object is stored and the pending row keeps
   its bytes counted, which is the safe direction.

The Worker calls rollback only when the PUT *definitely* failed: it removes the
pending row and its storage reservation, but leaves the Class A count (the
attempt may still be billed). A live, orphan or missing row is never freed by a
rollback. Pending rows older than an hour are swept into `orphan` by reserve and
by the stats route, and they **keep their bytes counted**: the PUT may have
landed in R2 even though the Worker never got to commit, and overcounting keeps
the account under the free tier while freeing those bytes could push it over.
Deleting the row (through the file API or a cleanup route) is what eventually
frees them.

#### Content dedupe and reference counts

Sending the same bytes twice in one room costs one object and one Class A
operation, because an upload is stored by content, not by name:

- **The hash is the server's.** After buffering the body the Worker computes the
  SHA-256 of the actual bytes (`crypto.subtle.digest`, helper `sha256Bytes`) and
  sends it in the reservation. A client hash is never accepted; a forged one
  would alias two different files onto one object.
- **Hit.** `reserve` looks for a `live` row in the same room with the same
  `sha256` and `size` and `refs >= 1` (the `idx_files_hash` index). On a hit it
  increments `refs`, touches `last_access_at`, and answers
  `{ ok, deduped:true, name:<existing row name>, size, stats }`. Nothing is
  written to R2, no commit follows, no index row is inserted, and the ledger does
  not move: the bytes were already counted when the first copy was uploaded, so
  referencing them again is free. The Worker answers `200 { ok, deduped:true,
  name, size, stats }` and the message must use that `name` as its
  `attach.path`.
- **No growth means no pause.** A dedupe hit is allowed even when uploads are
  latched paused: it copies no bytes and performs no R2 operation, so it cannot
  grow the account's usage. A distinct file of the same size is still refused by
  the caps.
- **Per room only.** The lookup is scoped to the room and object keys are
  `<room>/<name>`, so two rooms that store identical bytes own two separate
  objects and both are counted. Cross-room sharing never happens.
- **Refs lifecycle.** A normal upload starts at `refs = 1`; every dedupe hit adds
  one. When a message with an attachment is withdrawn, the room object first
  calls `POST /index/files/release { room, name }`:
  - `refs > 1` -> decrement and answer `{ ok:true, delete:false, refs }`; the
    room object stops there and the object stays for the other messages;
  - last reference (or the row already gone) -> the row is set to `refs = 0` and
    the answer is `{ ok:true, delete:true, refs:0 }`; the room object then deletes
    the R2 object and only after that calls `/index/files/delete`, which frees the
    bytes and counts the Class A delete.
  If the R2 delete fails the row is left at `refs = 0` with its bytes still
  counted (safe overcount); an explicit delete or a room clear finishes it. A row
  at `refs = 0` is not a dedupe target.
- **Other paths ignore refs on purpose.** Clear and dissolve delete every file
  the room indexed — all messages are gone, so reference counts are irrelevant.
  The explicit `DELETE /api/files/<name>` is a force delete for cleanup: it
  removes the object and the row even while messages still reference them, so
  those messages will show the attachment as unavailable. The web client never
  calls it.
- **Leak edge.** Refs count uploads, not messages: an upload whose message is
  never posted keeps one reference until an explicit delete, a clear or a
  dissolve. That is deliberate — a failed send must not delete bytes a retry is
  about to reference.

#### The caps and the month

The free tier is per Cloudflare **account**, so the limits are deployment vars,
read fresh on every call so `--var` overrides work in dev and tests:

| var | default | meaning |
| --- | --- | --- |
| `R2_FREE_STORAGE_BYTES` | `10737418240` (10 GiB) | storage allowance |
| `R2_FREE_CLASS_A_MONTH` | `1000000` | writes/month (PUT + DELETE) |
| `R2_FREE_CLASS_B_MONTH` | `10000000` | reads/month (GET) |
| `R2_QUOTA_PERCENT` | `90` | safety margin, clamped 1-100 |

Caps are `floor(limit * R2_QUOTA_PERCENT / 100)`; the effective storage ceiling is
additionally capped by the hard 10 GiB rolling ceiling. With the defaults that is
9 GiB of storage, 900k Class A and 9M Class B operations a month, leaving 10%
headroom for accounting mistakes and other R2 users on the account.

**Storage does not pause uploads.** When a new upload would cross the storage
safety line, the oldest live attachment data is evicted instead (the messages and
their metadata stay). Uploads pause only at the Class A cap (or a latched Class A
refusal); downloads pause at the Class B cap. A refused Class A write also
*latches* the pause: still in the write path, the refusal sets `upload_paused` on
the ledger row with its Chinese reason, so file sending stays disabled until the
month rolls the counters over (deleting cannot lower Class A). A pause left over
from an older build that paused on storage is cleared on the next file operation
when Class A has room. Deletes are always allowed even when uploads are paused,
because refusing them would strand objects and their counted bytes forever — a
delete counts one Class A, which in the paused state can carry the counter past
its cap but still inside the free-tier headroom.

#### Automatic eviction at the storage safety line

When an upload would make `storage_bytes + size > storageCap` (and the upload
would otherwise be valid and has room in Class A), the index answers
`need_evict` without changing anything. The Worker then:

1. asks the index for the oldest `live` files whose bytes must go
   (`/index/files/roll-evict`, ordered by `created_at` then key, across all rooms
   because the R2 allowance is account-wide);
2. refuses before deleting anything if even freeing every live file could not fit
   the new upload (`too_large` → 413) or if the eviction deletes plus the upload's
   own Class A write would exceed `classACap` (`files_disabled`, latching the write
   pause);
3. deletes those R2 objects, commits only the successful deletes
   (`/index/files/roll-evict-commit`), and retries the reservation. Up to five
   rounds handle another upload taking the freed space in between; when the space
   is currently held by another upload's pending reservation the Worker waits a
   short moment and retries instead of misreporting the file as too large.

The ledger rows of evicted files stay, with `status = 'expired'`: every chat
message, its sender/time/text and the attachment's display name and size are
untouched, while the old attachment bytes are gone (opening them later answers
404/数据不可用). Each committed eviction delete counts one Class A write, the same
as any other R2 DELETE. A failed R2 delete is not committed, so its bytes stay
counted and the next round can retry it. A single file larger than the whole
available safety-line budget is refused with 413 without deleting any old data;
it does not pause uploads for other files.

#### What counts

- Every accepted PUT reserves +1 Class A and the bytes it will take.
- A dedupe hit counts nothing: no bytes are copied and no R2 operation happens,
  which is why it is allowed even while uploads are latched paused.
- Every GET that passes the Class B gate counts +1 Class B, including a GET of a
  name the bucket does not hold; a ranged or revalidating GET counts +2, because
  it reads the object metadata and then the bytes (the ledger therefore never
  undercounts R2 reads). A GET refused at the cap is not counted and never
  touches R2.
- Every DELETE and every ledger cleanup counts +1 Class A and frees the row's
  bytes.
- Every committed safety-line eviction counts +1 Class A per deleted object and
  frees that row's bytes; the row and all messages referencing it stay, and the
  file becomes `expired`. The Class A check before eviction reserves room for
  those deletes plus the triggering upload.
- The stale sweep and the orphan state never free bytes; only deleting the row
  does.

#### The stats object

`GET /api/files-status` (room token) and `GET /api/admin/files` (dashboard admin)
answer the same object from one index call:

```
{ ok, month, storageBytes, storageLimit, storageCap, storagePercent,
  files: { live, pending, orphan },
  classA: { used, limit, cap, percent },
  classB: { used, limit, cap, percent },
  percent, uploadsEnabled, downloadsEnabled, reasons }
```

`percent` is the highest of the three percentages; `uploadsEnabled` is false only
when Class A has reached its cap *or* a refused write latched the pause (storage
reaching the safety line triggers eviction, not a pause), `downloadsEnabled` only
when Class B has, and `reasons` lists the Chinese pause reasons for whichever
limits are reached (including the latched refusal reason). `storagePercent` can
read 100 while uploads stay enabled: the next upload will evict the oldest live
file. `storageCap` is the effective safety line and `storageRoll` the 10 GiB hard
rolling ceiling.
The object carries no file names, keys or uploader names; the room status route
shows the whole account's usage because that is the limit the guard enforces.

#### Cleanup

The Worker cannot list a bucket itself, so every moderation path that removes a
room's content asks the index for the room's object names
(`POST /index/files/room-files { room }`, all statuses, hard-capped at 1000 with
`truncated`) and then, for each name, deletes the R2 object first and the ledger
row second:

- a message withdrawal: the room object first releases one reference
  (`/index/files/release`); only the last reference reaches the delete path; the
  object and row disappear only then;
- `POST /api/messages/clear` and the dashboard clear, after the room object
  confirms the clear;
- room dissolve (owner or dashboard), after the log, sessions, index row and
  memberships are gone.

The clear, dissolve and explicit `DELETE /api/files/<name>` paths are wholesale
by design: every message they affect is already gone (or the operator asked for a
force delete), so reference counts are ignored there; the withdraw path is the
one that counts references.

All of it is best effort: the moderation answer is already decided, a failed
object delete leaves that ledger row counted (safe overcount), and a truncated
list is logged with the first 1000 processed. That is what stops withdrawn or
cleared attachments from leaking storage and bytes forever.

### Admin dashboard

The dashboard is served from the same Worker. The page itself is gated by the
admin cookie described under [The admin page](#the-admin-page); the API routes
below authenticate with an account token (`a.` + 64 hex), never a room token and
never the cookie.

A dashboard admin is two facts together: the account has `admin = 1` (a global
admin, read live from `accounts` through the session) **and** its name is in the
`DASHBOARD_ADMINS` list. The gate is applied at every entry point — the `/admin`
page's cookie check, the cookie issued at login, `/api/admin/me`, and every
`/api/admin/*` route — so an account that is a global admin but not listed keeps
its in-chat moderation (kick / rename / dissolve / clear in any room it can see)
and gets exactly a member's answers from the dashboard: 403
`{ "ok": false, "error": "没有权限" }` from the APIs, 401 from
`/api/admin/me`, no admin cookie at login, and `/admin` indistinguishable from an
unknown path. A missing, malformed, unknown or expired account token is 401
`{ "ok": false, "error": "未登录或登录已过期" }`; a room token is not an account
and gets the 401 even though `/api/auth/me` still accepts one.

Rooms are found through a global index kept in one more instance of the same
Durable Object class, named `index`, created idempotently in the constructor:

```
rooms(room TEXT PRIMARY KEY, created_at TEXT NOT NULL, last_seen TEXT NOT NULL,
      last_activity TEXT, title TEXT, creator TEXT, reserved INTEGER,
      join_mode TEXT, join_hash TEXT, kind TEXT, dm_a TEXT, dm_b TEXT,
      group_no INTEGER, announcement TEXT, announcement_updated_at TEXT,
      announcement_updated_by TEXT)
```

`/index/seen` is called both by `POST /api/room/open` and by
`POST /api/rooms/add`. The first insert writes `created_at`, `last_seen`, the
optional `title`, `creator` and a new `group_no`; every later call refreshes only `last_seen` and
fills `title` only when it is still missing, so an old client's open can never
erase a name somebody has already given the room. `creator` is written only by
the insert — `/api/rooms/add` passes it only when it is creating the room — so
joining a room never changes its owner. The Worker calls that route through the
object binding, so these paths never assume the index is already awake.
`/index/rooms` and `/index/get` include `title`, `creator`, `kind`, the direct
pair, `groupNo` and the announcement fields. `groupNo` starts at `100000`; the
constructor backfills missing numbers for pre-existing groups in creation order
and keeps a unique index on the column. Direct rows use kind `dm` and have no
group number. `/index/rename { room, title }` sets the title of an existing group
and answers `{ ok, updated }`; names may repeat, so there is no title-uniqueness
check for ordinary groups. `BIG群` remains the one reserved singleton: `/index/seen`
refuses a second non-direct row with that title and `/index/rename` refuses to
give the reserved name to another group.

`/index/find-title` returns every non-direct group with the name (`room` keeps the
first match and `rooms` holds the full list), `/index/find-group-no` returns the
one non-direct group with that number, `/index/dm-ensure` creates or verifies one
direct room idempotently, and `/index/announcement` is the sole announcement
writer. `/index/find-title`, `/index/find-group-no` and join paths all exclude
`kind = 'dm'`, so no public lookup can find a private conversation.

The room object also gained three private routes that only the Worker calls:
`/internal/stats` (count, last message time and sender), `/internal/clear`
(delete every message and tombstone, broadcast `messages-reset`, return the
removed count) and `/internal/recent?limit=20` (newest page, newest first), plus
the management routes `/internal/revoke` and `/internal/dissolve` described
above, and `/internal/announcement` (broadcast a saved announcement frame). They
are not API routes: the public router forwards nothing under
`/internal/*` or `/index/*`, so a direct request gets 404.

`GET /api/admin/rooms` reads the index (filtering out direct rows before this
point) and asks every group's
`/internal/stats` in parallel, then answers
`{ ok, rooms: [{ room, title, creator, createdAt, lastSeen, messages, lastTime }] }`
sorted by `lastSeen` descending. `title` and `creator` are empty strings for a
legacy room that has neither. The count is measured per request rather than
stored in the index, so it cannot lag behind a post; a stats read that fails
answers 500 instead of pretending the room is empty.

`GET /api/admin/rooms/messages?room=<room>&limit=<n>` returns
`{ ok, messages }` newest first, with `limit` defaulting to 20 and clamped to
1..100. `POST /api/admin/rooms/clear { "room": "..." }` answers
`{ ok, removed }` and broadcasts `messages-reset` to that room's sockets; the
room stays in the index with 0 messages.

Every admin room detail route answers **404 `房间不存在`** for a direct row
(messages, clear, delete, members, member removal and rename). The list omits
direct rows entirely, so the dashboard cannot enumerate or inspect a private
conversation even with its id.

`POST /api/admin/rooms/delete { "room": "..." }` now dissolves the room through
the same path the owner's delete uses: the log and tombstones are deleted, every
room session is revoked, every open socket is closed with 4004, the index row is
removed and every membership is purged. The request and the answer are unchanged
(`{ room }` in, `{ ok }` out); a room not in the index is 404.

`GET /api/admin/rooms/members?room=<room>` answers
`{ ok, room, title, owner, members: [{ name, joinedAt, admin, owner, avatar }] }`,
with `owner` the index creator (or `null`) and each member flagged, including the
member's avatar (or `null`) exactly as the room-token list answers it.
`POST /api/admin/rooms/members/remove { "room": "...", "name": "..." }` removes
anyone, including the room's owner, revoking their sessions and closing their
sockets with 4003; a name that is not a member is 404. `POST
/api/admin/rooms/rename { "room": "...", "title": "..." }` renames any indexed
room and answers `{ ok, title }`; an empty, over-long or control-character title
is 400 and a room not in the index is 404.

`POST /api/admin/accounts/promote { "name": "..." }` grants an existing account
global-admin rights. It is a grant, never a creation: the name is looked up
case-insensitively, a missing account answers `found:false` (and creates
nothing), and the call is idempotent — a second call answers `promoted:false,
admin:true`. The flag changed by this call is `promoted:true`; `admin` is the
resulting flag. An invalid name is 400
`{ "ok": false, "error": "昵称需为 1-32 个字符且不含控制字符" }`, and the only
account facts in the answer are existence and the flag. Promotion takes effect
immediately for that account's already-issued tokens, because every identity
check joins `accounts.admin` live; the dashboard's HttpOnly cookie is issued at
login time, and only when the account is also on `DASHBOARD_ADMINS`, so the two
powers stay separate: this route is the supported way to make a second global
administrator, not a second dashboard operator.

`POST /api/admin/accounts/revoke { "name": "..." }` is the mirror: it clears the
global-admin flag of an existing account and answers
`{ ok, name, found, revoked, admin }` — case-insensitive, idempotent (a second
call answers `revoked:false, admin:false`), missing account `found:false`. The
change is live for the account's tokens immediately; room sessions keep the
snapshot they were opened with until the room is opened again. It refuses to
revoke an account named in `DASHBOARD_ADMINS` with 400
`{ "ok": false, "error": "不能撤销管理后台管理员" }` — the lockout guard, because
the dashboard is the only surface that can grant the flag back. A global admin
who is not on the list can be revoked normally. Both promote and revoke are
dashboard-admin-only, so a global admin who is not on the list cannot use either.

A `room` is validated as exactly 32 lowercase hex characters before it can
address an object, so `auth`, `index`, `../x`, a 31-character value or an
uppercase value is 400 and never reaches a Durable Object. A well-formed room
that is not in the index is 404 `{ "ok": false, "error": "房间不存在" }`.

### The admin page

`/admin`, `/admin/` and `/admin.html` are gated by one HttpOnly cookie,
`tcpchat_admin`, whose value is a raw account session token:

```
Set-Cookie: tcpchat_admin=<account token>; Path=/; HttpOnly; SameSite=Lax;
            Max-Age=2592000[; Secure when the request is https]
```

`POST /api/auth/login` sets it only when the account that just logged in is a
dashboard admin (a global admin named in `DASHBOARD_ADMINS`). A successful login
by anybody else — and every successful registration, since a new account is never
a dashboard admin — clears an admin cookie the browser still had, so switching
accounts cannot carry a dashboard session over. `POST /api/auth/logout` with a
valid account token expires it (`Max-Age=0`, empty value) together with the
keep-signed-in cookie described under [Keep signed in](#keep-signed-in), so a
logged-out browser holds neither. A browser that has never logged in as a
dashboard admin therefore holds no dashboard credential.

The asset handler then treats those paths like this:

- with a valid dashboard-admin cookie, serve the built `admin.html` with
  `Cache-Control: no-store` and `Vary: Cookie`;
- without one — missing, malformed, expired, revoked, forged, non-admin or a
  global admin who is not on `DASHBOARD_ADMINS` — the path behaves exactly like
  an unknown path such as `/114514`: an HTML navigation gets the chat client
  (`index.html`, 200) and a non-HTML request gets the asset router's 404. The
  dashboard is not discoverable, and `admin.html` is never served as a static
  file in that case.

`GET /api/admin/me` is the page's own check, and one of the two
cookie-authenticated API routes (the other is `/api/auth/restore`, which the chat
page uses). It ignores Authorization entirely and adds no CORS headers. Without a
valid dashboard-admin cookie it answers 401
`{ "ok": false, "error": "未登录或登录已过期" }`; a global admin not on
`DASHBOARD_ADMINS` gets that same 401, so the page can never hold a token for the
dashboard APIs. With a valid cookie it answers
`200 { ok: true, name, admin: true, token }`, where `token` is a freshly issued
account session token the page can put on the existing `/api/admin/*` routes
(those still require Authorization and are not cookie-authenticated). The
account object's private `/auth/account/issue { token }` does the issuance: it
verifies the cookie's token is a live account session and creates a new one for
the same account; `/api/auth/restore` mints its fresh token through the same
route.

The dashboard cannot be locked out through the API: `revoke` refuses to clear
the flag of any account named in `DASHBOARD_ADMINS`. It can still be locked out
by a bad `DASHBOARD_ADMINS` value at deploy time, so keep at least one name you
can log in as in the list — and remember that unset or blank falls back to
`Cyanclay`.

## WebSocket

```
GET /ws?token=<room token>
```

A missing, malformed, unknown or expired token is a 401 JSON answer before any
socket is opened. The room prefix in the token selects the Durable Object; a
good token opens the socket there, and the session name, admin flag, owner flag
and room are remembered with the accepted socket, so they survive hibernation
and still attribute later frames.

Frames the server sends:

```
{ "type": "hello", "serverTime": "...", "messages": [ ... ], "hasMore": true,
  "presence": [ { "name": "...", "admin": false, "owner": true } ],
  "call": [ { "name": "...", "muted": false, "camera": false } ] }
{ "type": "message-added", "message": { ... } }
{ "type": "message-removed", "remoteName": "msg_...json" }
{ "type": "messages-reset" }
{ "type": "presence", "members": [ ... ] }
{ "type": "call-state", "members": [ { "name": "...", "muted": false, "camera": false } ] }
{ "type": "call-signal", "from": "...", "data": { ... } }
{ "type": "pong", "serverTime": "..." }
{ "type": "error", "message": "..." }
```

Frames the client may send:

```
{ "type": "ping" }
{ "type": "send", "message": { ... } }
{ "type": "delete", "remoteName": "msg_...json" }
{ "type": "call-join" }
{ "type": "call-leave" }
{ "type": "call-mute", "muted": true }
{ "type": "call-camera", "enabled": true }
{ "type": "call-signal", "to": "<account name>", "data": { ... } }
```

hello arrives first and carries the most recent page of messages — the same
page /api/state would return — so a client that connects before it fetches
anything still has a room to draw. It also carries the current `presence` list
(who is connected, one row per account no matter how many tabs) and `call` list
(the room's voice-call participants), both derived from the platform's socket
list and the `call_members` table rather than from memory, so they survive an
eviction the same way the log does. A presence frame is broadcast whenever a
socket opens or closes; a call-state frame whenever somebody joins, leaves or
mutes. A send is confirmed by the message-added
broadcast that follows it, which includes the sender; there is no separate
acknowledgement, and a duplicate send produces no second broadcast. The socket's
send and delete frames are attributed to the session that opened the socket:
send overwrites from with its name, and delete obeys the HTTP rule exactly,
answering an error frame with 没有权限 unless the session is a global admin or
the room's owner. A messages-reset frame means every message and tombstone in
the room was deleted by a moderator; the client should clear its list. Anything
that is not one of the seven inbound frames is answered with an error frame.

### The room voice call

The call is the room's, not one pair's: any member may join it, and every
participant connects directly to every other participant with WebRTC (mesh).
The Worker never carries media — it only keeps `call_members` (one row per
account: joined_at, muted, camera) and relays `call-signal` frames to the named
participant's sockets, capped at 64 KB per frame. Both ends must be in the
call for a signal to be relayed, and the frame is sent only to that account's
sockets (never broadcast). A row is removed on `call-leave`, when the account's
last socket closes, and by the sweep that `_callState()` runs whenever the call
is read, so a ghost participant cannot outlive its connection. Because the
media path is peer to peer, a call between two symmetric NATs needs a TURN relay
that this deployment does not run; a public STUN server covers the ordinary
case. The audio and video travel inside the peer connections; `call-mute` and
`call-camera` only publish the flags the other tabs need to label a tile, and
the client negotiates one sendrecv video transceiver up front so toggling the
camera is a `replaceTrack`, never a renegotiation.

The server may close a socket itself, and two application close codes are part
of the client contract:

```
4003  the member was removed from the room (member removal or dashboard removal)
4004  the room was dissolved (owner delete or dashboard delete)
```

A 4003 close happens after the member's room sessions are revoked, and a 4004
close happens right after the messages-reset broadcast, so a client can tell
"you were kicked", "the room is gone" and an ordinary network close apart. The
standard protocol codes are used for every other close.

Sockets are accepted with the hibernation API, so a room with nothing being said
costs no duration: an idle object is evicted and the next frame wakes it with
the sockets still attached. Nothing is kept in memory between frames — the log
is the state. Ping is answered by the object rather than by an alarm, because a
timer would wake it on a schedule and undo exactly that saving.

## Upgrading an existing deployment

There is no migration tool and no build step. Every table and column this
release needs is created by the object constructor, whose DDL runs on every
wake-up and is idempotent:

- `CREATE TABLE IF NOT EXISTS account_rooms (...)` creates the room list on the
  account object. An `auth` database from the previous release simply gains an
  empty table, so every existing account starts with an empty list and adds its
  rooms again by password; nothing about the accounts changes.
- `ALTER TABLE rooms ADD COLUMN title TEXT` / `ADD COLUMN creator TEXT`,
  `ALTER TABLE sessions ADD COLUMN owner INTEGER NOT NULL DEFAULT 0` and
  `ALTER TABLE accounts ADD COLUMN keep_signed_in INTEGER NOT NULL DEFAULT 0`
  use the same try/catch as the older `sessions.admin` and `messages.sender`
  migrations: SQLite has no `ADD COLUMN IF NOT EXISTS`, so the expected
  duplicate-column error on each wake-up is swallowed and the columns appear
  exactly once.
- Rows written before those columns existed keep their defaults. The API reads a
  `NULL` title as an empty string in the list and the dashboard. A `NULL`
  creator means the room has no owner: old rooms stay manageable only by a
  global admin, because `creator` is written only when a room is created through
  `/api/rooms/add`, and joining an existing room never claims it. A room with no
  owner stays that way until it is dissolved and created again by the new flow.
- `sessions.owner` defaults to `0`, so every room session issued before this
  release verifies as `owner: false` and behaves exactly as it did; a later
  `POST /api/rooms/open` or `/api/rooms/add` issues a new session with the owner
  flag the index implies. No room token is invalidated by the migration.
- `accounts.keep_signed_in` is still created by that ALTER for old databases, but
  nothing reads it any more: keeping a page refresh signed in is always on.
  Register and login install the `tcpchat_keep` cookie unconditionally, so an
  account row written before this release (with `0`) gets it on its very next
  login or registration; login and `POST /api/auth/prefs` also normalise the
  column to `1` opportunistically. No migration or backfill is needed, and no
  browser loses a session it had: a missing cookie just means "not signed in
  here", and the next login re-establishes it.
- `ALTER TABLE accounts ADD COLUMN avatar TEXT` / `ADD COLUMN avatar_updated_at
  TEXT` use the same swallowed duplicate-column pattern, and
  `CREATE INDEX IF NOT EXISTS idx_account_rooms_room ON account_rooms(room)` is
  idempotent, so an `auth` database from before avatars gains both nullable
  columns (existing rows read as "no avatar") and the contacts index on its first
  wake-up. No backfill is needed: an account keeps `avatar = NULL` until its
  profile is written through `POST /api/auth/profile`.
- `POST /api/admin/rooms/delete` now dissolves the room (revokes sessions, closes
  sockets with 4004, purges memberships) instead of only clearing the log and
  forgetting the index row. Its request and `{ ok }` answer are unchanged, but an
  admin delete is no longer recoverable by reopening the same password: the room
  starts over with new titles, owners and memberships, exactly as if it had been
  dissolved by its owner.
- The admin page cookie is not migrated: an existing admin browser holds no
  `tcpchat_admin` cookie until it logs in again, and until then `/admin` falls
  through to the chat client. There is nothing to backfill.
- The `files` and `file_usage` tables are new; `CREATE TABLE IF NOT EXISTS` plus
  the `INSERT OR IGNORE` seed give an existing `index` database both tables and
  one ledger row (month empty, counters 0) on its first wake-up. Storage
  accounting starts at zero with this release and counts uploads made through
  the guarded routes from then on.
- Update `wrangler.toml` together with the code: the `FILES` binding and the
  four `R2_FREE_*` vars are what make the guard work, and the bucket must exist
  before the deploy. A deployment that skips the binding fails the deploy rather
  than silently running without the guard.
- Objects that were already in the bucket before this release are not indexed,
  so the ledger does not count them and the cleanup routes cannot find them.
  That is unreachable for a deployment that had the binding commented out (the
  normal case), but a bucket that was filled by hand or by an older unguarded
  build would need those objects removed or re-uploaded before the numbers in
  `/api/files-status` mean "everything in this bucket". There is no backfill: the
  ledger can only be corrected by deleting or uploading through the API.
- `POST /api/messages/clear` now also deletes the room's indexed attachment
  objects after the clear (previously they were left in R2). Its request and
  `{ ok, removed }` answer are unchanged, and a failed bucket delete is logged
  rather than failing the clear.
- `files.sha256`, `files.refs INTEGER NOT NULL DEFAULT 1` and
  `idx_files_hash(room, sha256)` are added with the same swallowed
  duplicate-column pattern, so an `index` database from the previous release
  gains them on its first wake-up. Existing rows keep `sha256 = NULL` and
  `refs = 1`: they are not dedupe targets (their bytes were never hashed) and
  their withdraw path deletes them exactly as before, because one reference is
  the last reference. New uploads are hashed and dedupe among themselves; no
  backfill is needed.
- The PUT answer gains `deduped` (`true` or `false`); a deduped answer may name a
  different object than the requested key. The field is additive, so an older
  client that ignores it still works — it just stores the local name, which only
  matters for the deduped case the old client never triggered.
- Message withdrawal now releases a reference first and deletes the object only
  when it was the last one; a single-owner attachment (every pre-dedupe row)
  releases to 0 and deletes immediately, exactly as before.
- `GET /api/files/NAME` now also accepts the room token as `?token=` (plus an
  optional `?name=` for the saved file name) and answers with
  `Content-Disposition: attachment`. Both are additive for clients that keep
  sending the Authorization header — that form is unchanged — and no data or
  configuration changes. This is what lets the web client's 另存为 use the
  browser's own downloader instead of fetching the whole file into page memory
  and handing a blob to a synthetic anchor.
- `GET /api/files/NAME` now supports single byte ranges (`206`), `HEAD`,
  `If-None-Match` → `304`, `If-Range` and advertises `Accept-Ranges: bytes`
  (`416` for a range beyond EOF). All header-only and additive: a client that
  sends no `Range` gets the same whole-object `200` as before. The web client's
  image/video/audio viewers point at this same URL, so media streams instead of
  being buffered, seeks are cheap, and an interrupted native download can resume.
  A ranged request counts two Class B reads in the quota ledger (metadata +
  range), so the guard still overcounts rather than exceeding the free tier.

Nothing is dropped or rewritten, so a database from the previous release keeps
its accounts, sessions, messages, tombstones and room index. The legacy
`POST /api/room/open` route is untouched (it only gains additive owner fields),
so a client that knows nothing about the room list keeps working against an
upgraded server.

## Files

```
src/index.js     the Worker and the Room Durable Object
README.md        this file
```
