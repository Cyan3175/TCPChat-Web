# TCP Chat web backend

The server half of the web port. One Worker serves the built client, runs one
chat room per password with a session token, keeps a per-account room list, and
stores encrypted attachments. Each room belongs to the account that created it,
and that owner — like a global admin — may moderate it. The admin dashboard is
not a public page: it is served only to a browser holding a live admin cookie.
Keeping a page refresh signed in is on for every account: register and login both
install an HttpOnly browser-session cookie the page can trade back for a fresh
token after a refresh, and it dies when the browser closes or the user logs out.
Messages are encrypted in the browser before they are sent, so this code only
ever handles ciphertext: it never sees the chat plaintext. The password is
hashed into a room id and is never stored.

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

## Accounts, rooms and auth

Accounts live in one dedicated Durable Object, the instance named `auth`, using
the same class as a chat room. Its tables are created idempotently in the
constructor:

```
accounts(name TEXT PRIMARY KEY COLLATE NOCASE, salt TEXT, hash TEXT,
         admin INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL,
         keep_signed_in INTEGER NOT NULL DEFAULT 0)
account_sessions(token_hash TEXT PRIMARY KEY, name TEXT NOT NULL,
                 created_at TEXT NOT NULL, expires_at TEXT NOT NULL)
account_rooms(name TEXT NOT NULL COLLATE NOCASE, room TEXT NOT NULL,
              joined_at TEXT NOT NULL, PRIMARY KEY (name, room))
```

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

A room is still identified by its password. The Worker computes
`roomId = first 32 lowercase hex characters of SHA-256('tcpchat/room|' + password)`
and addresses the Durable Object named `room:<roomId>`. The same password
therefore returns to the same room and its messages; a password nobody has used
creates a new, empty room. The room password is never stored, and the room id
is a truncated hash used only as an address.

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
the same room password see each other's messages; another account that opens a
different password lands in a different object and sees none of them. An admin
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
                                           createdAt, lastSeen, joinedAt }] }
POST /api/rooms/add     { "password": "...", "title": "..." }
                        -> { ok, room, token, name, admin, title, created,
                             owner, isOwner, canManage }
POST /api/rooms/open    { "room": "<32 hex>" }
                        -> { ok, room, token, name, admin, title, owner, isOwner, canManage }
POST /api/rooms/remove  { "room": "<32 hex>" } -> { ok }
POST /api/rooms/preview { "password": "...", "title": "..." }
                        -> { ok, room, exists, title, member, titleChecked, titleTaken }
POST /api/rooms/name-check { "title": "..." }
                        -> { ok, title, taken }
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
`lastSeen` descending. A room indexed before titles existed answers `title: ""`,
and the client renders its fallback in place of the name. Each row also carries
the room's `owner` (a name, or `null`), `isOwner` and `canManage` — see
[Room ownership and moderation](#room-ownership-and-moderation).

`POST /api/rooms/add` is create-or-join. The password is hashed to a room id
exactly as `/api/room/open` hashes it, then looked up in the index. If it is not
there the room is being created and `title` is required — 400
`{ "ok": false, "error": "新建房间需要填写房间名称" }`; if it is there, the
existing title wins, and only a room whose title is still empty may take the
supplied one (joining must not rename somebody else's sidebar entry). Apart
from that, titles are optional, trimmed, 0-40 characters, and carry no control
characters; a bad title is 400 with a Chinese message, and an invalid password
is 400 `密码需为 1-200 个字符`.

Room names are **unique across the index**, case-insensitively. Creating a room
with a name another room already has is refused with 400
`{ "ok": false, "error": "房间名称「名称」已存在，请输入该房间的密码加入" }` — the
client shows that as 将加入房间「名称」 and asks for that room's own password, since
a new password can never create a second room with the same name. A legacy room
whose title is still empty may only be filled with a free name. The check and the
write happen inside the index Durable Object, so two creations racing with the
same name cannot both succeed. Joining by password is unaffected: the existing
room's name wins and the typed title is only a suggestion for a room that does
not exist yet.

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

`POST /api/rooms/remove { room }` deletes only that account's membership row:
the room, its messages and every other account's list are untouched, because
removing a room from a sidebar is not deleting it. A room that is not in the
list is 404. A malformed room id is 400 everywhere and is refused before any
Durable Object is addressed.

`POST /api/rooms/preview { password, title? }` is the add-room dialog's preflight.
It hashes the password to the room id exactly as add/open do, reads that index row
and checks the caller's own list, and answers
`{ ok, room, exists, title, member, titleChecked, titleTaken }`: `exists` is
whether the index knows the room, `title` is the row's title (`""` for an absent
or legacy-unnamed room), `member` is whether this account's list already contains
it, and — when the password would create a new room — `titleChecked` echoes the
normalised supplied title while `titleTaken` says whether another indexed room
already uses it. That is what lets the dialog show — and lock — the room's real
name before the user commits, instead of silently joining under a name they did
not see, and warn about a duplicate name before the create round-trip. The
authoritative check still happens inside `/index/seen` at creation time.

The route has deliberately **no side effects**: it creates no room session, does
not write the index row (so `lastSeen` and the sidebar order never move), adds no
membership and opens no room, so it is safe to call from the dialog repeatedly.

`POST /api/rooms/name-check { title }` is the dialog's standalone name check. It
exists because the name field is checked like the password field — as it is typed,
*before* a password has been entered — and needs no password to answer: it trims
and validates the title (400 `房间名称需为 1-40 个字符` for empty/over-long/control
characters), scans the index's titles case-insensitively and answers
`{ ok, title, taken }`. Like the preview it is read-only and side-effect free, and
the authoritative check is still the index's unique-name write at creation time.
It answers only whether the name is taken, never which room holds it.
It is also safe privacy-wise because the password is the capability: a caller
who cannot already produce a password hashing to a room learns nothing about
that room — the title and existence answers only ever describe the room the
caller's own password lands on. The membership answer is about the caller's own
list, never another account's. A membership lookup that cannot be answered is
500 `{ "ok": false, "error": "服务器开小差了，请重试" }`, never a silent
`member: false` that would make the dialog join a room it should have offered to
reopen; an invalid password is 400 `密码需为 1-200 个字符`.

The account object gained four private routes that only the Worker calls:
`/auth/account/rooms` (the membership list for the token's account),
`/auth/account/rooms/add` (idempotent and capped), `/auth/account/rooms/remove`
(one membership row) and `/auth/account/rooms/member` (membership plus the
account's name and admin flag, which is what the open route builds a session
from). Each verifies the account token itself and answers `{ "ok": false }` for
a bad or expired one, which the Worker maps to 401. They are not API routes: the
public router forwards nothing under `/auth/*`, so a direct request gets 404.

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

The room-token management routes are moderator-only; a member gets
`403 { "ok": false, "error": "没有权限" }` and a missing or expired room token is
401.

```
GET  /api/room/members         -> { ok, room, title, owner, isOwner, globalAdmin,
                                     members: [{ name, joinedAt, admin, owner }] }
POST /api/room/members/add     { "name": "..." } -> { ok, name, added }
POST /api/room/members/remove  { "name": "..." } -> { ok }
POST /api/room/rename          { "title": "..." } -> { ok, title }
POST /api/room/delete                             -> { ok, removed }
```

`GET /api/room/members` lists the room's account memberships (oldest join first)
with each member's live account admin flag and whether that member is the room's
owner. `POST /api/room/members/add { name }` adds one *existing* account to the room by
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
every member's next `GET /api/rooms` shows the new name. Renaming follows the same
uniqueness rule as creation: a name another indexed room already uses is 400
`{ "ok": false, "error": "房间名称已被使用，请换一个名称" }`, while keeping the
room's own current name (or case only) is allowed. A room the index no longer
knows is 404 `{ "ok": false, "error": "房间不存在" }`.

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
for the dashboard's clear. The room also accepts `/internal/join { name,
joinedAt }`, which the Worker calls after a brand-new membership row has been
written (see [New-member history gating](#new-member-history-gating)); it stores
that account's history watermark and answers `{ ok, joinSeq }`. The account
object gained `/auth/room/members`, `/auth/room/add-member`,
`/auth/room/remove-member`, `/auth/room/purge`, `/auth/account/profile` and
`/auth/account/contacts`, and the index gained `/index/rename`. None of them are
public routes: the router forwards nothing under `/auth/*`, `/internal/*` or
`/index/*`.

## HTTP API

```
POST   /api/auth/register { "name": "...", "password": "...", "turnstileToken": "..." }
                                                       -> { ok, token, name, admin, keepSignedIn }
POST   /api/auth/login    { "name": "...", "password": "...", "turnstileToken": "..." }
                                                       -> { ok, token, name, admin, keepSignedIn }
POST   /api/auth/logout   (Bearer account token)                -> { ok }
GET    /api/auth/me       (Bearer account token)                -> { ok, name, admin, keepSignedIn }
GET    /api/auth/prefs    (Bearer account token)                -> { ok, name, admin, keepSignedIn: true }
POST   /api/auth/prefs    (Bearer account token) { "keepSignedIn": boolean }
                                                                -> { ok, keepSignedIn: true }
GET    /api/auth/profile  (Bearer account token)
                                                                -> { ok, name, admin, avatar, avatarUpdatedAt }
POST   /api/auth/profile  (Bearer account token) { "avatar": "data:image/png;base64,..." }
                                                                -> { ok, avatar }
GET    /api/auth/restore  (Cookie: tcpchat_keep)                -> { ok, name, admin, keepSignedIn: true, token }
GET    /api/config        (no token, public)                    -> { ok, turnstileSiteKey }
POST   /api/room/open     (Bearer account token) { "password": "..." }
                                                                -> { ok, token, name, admin, room }
GET    /api/rooms         (Bearer account token)                -> { ok, rooms }
GET    /api/contacts      (Bearer account token)                -> { ok, contacts, roomMembers }
POST   /api/rooms/add     (Bearer account token) { "password": "...", "title": "..." }
                                                                -> { ok, room, token, name, admin, title, created }
POST   /api/rooms/open    (Bearer account token) { "room": "..." }
                                                                -> { ok, room, token, name, admin, title }
POST   /api/rooms/remove  (Bearer account token) { "room": "..." }
                                                                -> { ok }
POST   /api/rooms/preview (Bearer account token) { "password": "..." }
                                                                -> { ok, room, exists, title, member }
GET    /api/room/members  (Bearer room token, admin or owner)
                                                                -> { ok, room, title, owner, isOwner, globalAdmin, members }
POST   /api/room/members/add (Bearer room token, admin or owner) { "name": "..." }
                                                                -> { ok, name, added }
POST   /api/room/members/remove (Bearer room token, admin or owner) { "name": "..." }
                                                                -> { ok }
POST   /api/room/rename   (Bearer room token, admin or owner) { "title": "..." }
                                                                -> { ok, title }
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
GET    /api/files/NAME   (room token, or ?token=&name= for a browser download)
                                                               -> the bytes, Content-Disposition: attachment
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
object whose path is a plain attachment key. Bodies over 1 MB are refused with
413. text, quote and enc are stored exactly as they arrive and never inspected.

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

### Profiles and avatars

`GET /api/auth/profile` answers
`{ ok, name, admin, avatar, avatarUpdatedAt }` for a live account token. `avatar`
is either `null` (no avatar) or a base64 data URL. `POST /api/auth/profile`
takes `{ avatar }` and answers `{ ok, avatar }`; the same value may be sent as
`null` or `""` to clear the avatar. A room token is refused with 401 on both
methods — the profile is an account surface, and it is deliberately *not* part of
`/api/auth/me`, `/api/auth/verify`, register or login: those are on the hot path
of every page load and an avatar is up to 40 KB.

An avatar is stored on the account row (`accounts.avatar`,
`accounts.avatar_updated_at`). The only accepted shape is a base64 data URL of a
PNG, JPEG or WebP image — `^data:image/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$` —
at most 40000 characters. A remote URL is refused (the server never fetches an
avatar), and so is every other media type, including SVG. Because a legal
avatar body is much larger than the 16 KB auth-body ceiling, the profile write is
read under an explicit 48 KB cap (`readBodyCapped`, not `readJsonBody`) on both
the public route and the object route; anything larger is a 400, never a 413 and
never an internal error. Avatars are never logged.

`GET /api/room/members` (and the dashboard's `GET /api/admin/rooms/members`) now
carries an `avatar` key on each member object, `null` when unset — additive, so
an older client that ignores it is unaffected. `GET /api/contacts` is the other
side of that: it answers the people this account shares a live room with, plus a
per-room member list for group-avatar collages:

```
{ ok: true,
  contacts: [ { name, avatar, admin, sharedRooms: [roomId, ...],
                firstJoined, lastJoined } ],
  roomMembers: { "<roomId>": [ { name, avatar } ] } }
```

`contacts` is one row per account the caller shares at least one room with,
ordered by the most recent join and capped at 500; `sharedRooms` lists the live
shared room ids. `roomMembers` lists the co-members per shared room (the caller
excluded), capped at 100 per room. Only live rooms count: each membership row is
joined against `/index/rooms` before it is answered, so a dissolved room's stale
rows leak neither the room nor a contact, and an account the caller shares no
live room with never appears. An account with no rooms gets
`{ ok: true, contacts: [], roomMembers: {} }`. The account object's
`/auth/account/contacts` does the two aggregation reads; the Worker drops the
rooms the index no longer knows and assembles the answer.

### New-member history gating

A member who joins a room after this release existed does not see messages that
were already in the room when they joined. The rule is per membership, not per
account or per password:

- **Existing members keep full history.** Nothing is backfilled: a membership row
  written before this release has no watermark, and a name without a watermark
  row reads the whole log exactly as before. (Everyone using the app before the
  upgrade is therefore unaffected.)
- **A new membership is watermarked.** When the account object reports that
  `/api/rooms/add` or `/api/room/members/add` actually INSERTed a membership row,
  the Worker calls the room's private `/internal/join { name, joinedAt }` before
  creating the session or seeding the first page. The room stores
  `member_joins(name COLLATE NOCASE, joined_at, join_seq)` where `join_seq` is
  `COALESCE(MAX(seq), 0)` in one `INSERT OR REPLACE ... SELECT` statement, so the
  stamp and the log cannot disagree. Reuse of an existing row (`added:false`,
  e.g. re-opening a room you are already in) is never stamped.
- **Reads are filtered by the caller's watermark.** `/api/state` (and its
  `before` paging), the `/ws` hello seed (and its `?after=` variant), the page
  that rides back with `/api/rooms/open` and `/api/rooms/add`, and the
  `/api/health` count all start after the caller's `join_seq` when — and only
  when — the caller is neither the room's owner, nor a global admin, and their
  token is not a legacy password-only session. The cutoff is derived server-side
  from the verified identity; there is no client parameter for it, and the
  watermark can only ever grow.
- **Owners and global admins are exempt**; they keep full history.
- **Leaving and rejoining is a new membership.** `POST /api/rooms/remove` deletes
  the membership row but does not revoke room tokens. A rejoin inserts a fresh
  row and therefore a fresh watermark, so even a token issued before the rejoin
  is filtered for that name after it.
- **Additive hints only.** When a cut-off actually hides at least one message the
  answer also carries `historyGated: true` and `hiddenCount: <n>` (`/api/state`,
  `/ws` hello) or `messagesHistoryGated: true` and `messagesHidden: <n>` (the
  seeded page in the `/api/rooms/open` and `/api/rooms/add` answers). Every
  existing key and its meaning is unchanged; a client that ignores the hints just
  sees a shorter page. No hint is sent when nothing was hidden.
- **Dashboard views are not filtered.** `/internal/recent` and `/internal/stats`
  are admin-only routes and keep counting the whole log.

**Legacy bypass:** `POST /api/room/open` is unchanged. It has no membership check
and writes no membership row — a room password alone still buys a room session —
so it is never history-gated: the session it issues is recorded with a
`bypass_gate` flag and reads the whole log, exactly as it always did (this is what
keeps an old client working and what probe L9 asserts). The caveat is inherent:
anyone who holds a room password can still read that room's full history through
the legacy route, even if they joined the room list later. Rooms that need the
gating to be meaningful are rooms whose password is *not* shared; the room-list
paths are the gated ones.

### Human verification (Turnstile)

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
`Cache-Control: no-store`): `{ "ok": true, "turnstileSiteKey": "<key>" }`. The key
is published **only when both halves of the pair are configured** (non-empty after
trim); otherwise the answer is `{ "ok": true, "turnstileSiteKey": "" }`. That
pairing is what keeps a local `wrangler dev` — which inherits
`TURNSTILE_SITE_KEY` from `wrangler.toml` but has no secret in `.dev.vars` — from
rendering a real production widget on localhost that cannot solve (the widget only
runs on its own domain) while the server would skip verification anyway. The
response contains only that public key; the secret never appears in a response and
is only ever sent to Cloudflare inside the siteverify request body.

| env | kind | meaning |
| --- | --- | --- |
| `TURNSTILE_SITE_KEY` | `[vars]`, public | widget key relayed by `/api/config` only when the secret is also set; empty when unset |
| `TURNSTILE_SECRET_KEY` | Worker secret | verification secret; **unset means the challenge is off** |

Set the site key in `wrangler.toml` `[vars]` (or Dashboard → Variables) and the
secret with `npx wrangler secret put TURNSTILE_SECRET_KEY`: they are one
deployment step. Local runs can pass both with `wrangler dev --var`.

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
   checked: it must be a non-blank string of at most 2048 characters;
2. the Worker POSTs `secret`, `response` (the token) and, when the request has
   one, `remoteip` (`CF-Connecting-IP`) to
   `https://challenges.cloudflare.com/turnstile/v0/siteverify` as
   `application/x-www-form-urlencoded`, with a 5 second timeout;
3. only `success === true` continues to the account object. A refused challenge
   never creates an account, a session row or a cookie.

| situation | status | body |
| --- | --- | --- |
| token missing, blank, non-string, or over 2048 chars | 400 | `{ "ok": false, "error": "请完成人机验证" }` |
| Cloudflare answered `success !== true` | 403 | `{ "ok": false, "error": "人机验证失败，请重试" }` |
| siteverify unreachable, aborted or unparsable | 503 | `{ "ok": false, "error": "人机验证服务暂时不可用，请重试" }` |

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
hyphen, with no slash, no backslash, no .. and no leading dot. Uploads over
100 MB are refused with 413 before anything is written or reserved, and the
client checks the same limit locally before it opens a connection. Bodies above
25 MB are streamed straight into R2 instead of being buffered: a 100 MB buffer
would approach a Worker isolate's 128 MB memory limit. The streamed path has no
content address, so it is **not deduplicated** (the old 25 MB limit means every
upload that was previously accepted keeps the buffered, deduped path). A zone's
Cloudflare plan also caps a single request body (100 MB on Free/Pro, 200 MB on
Business, more on Enterprise), so 100 MB is the largest limit that still fits
Free/Pro without multipart uploads; a larger app limit would need a higher plan
or a multipart implementation, which this API does not have. Bytes are served
with the content type of their extension, with
`Content-Disposition: attachment; filename="<display name>"` and with
Cache-Control: private, max-age=31536000, immutable —
private because they are the room's ciphertext, immutable because a key names
one upload and is never rewritten. The disposition is what makes a plain GET a
browser-native download rather than a page render (the in-page viewers fetch the
same URL over XHR and draw a blob, which ignores it); the name comes from
`?name=`, which the client fills with the message's display name because the
object key is `att_<epochMs>_<hex>_<name>`. A `?name=` that is not itself a
valid key falls back to the key's tail, so the header can never carry a quote,
a newline or a path from the client. All three file methods sit behind the room
session check like the rest of the API.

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
committed; its bytes stay counted). `sha256` is the Worker-computed content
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
   Otherwise the decision: refuse when
   `storage_bytes + size > storageCap` (`R2 免费存储额度即将用尽`) or
   `class_a + 1 > classACap` (`R2 写入操作额度即将用尽`); refuse a duplicate key;
   otherwise insert a `pending` row with `sha256` and `refs = 1`, add the size to
   storage and count the coming Class A operation. The object answers an HTTP 200
   *decision* (`{ ok, deduped:false, stats }` or `{ ok:false, code }`), which the
   Worker turns into 400/409/503.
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

Caps are `floor(limit * R2_QUOTA_PERCENT / 100)`; with the defaults that is 9 GiB
of storage, 900k Class A and 9M Class B operations a month, leaving 10% headroom
for accounting mistakes and other R2 users on the account. Uploads pause at the
storage or Class A cap; downloads pause at the Class B cap. A refused write also
*latches* the pause: the refusal sets `upload_paused` on the ledger row with its
Chinese reason, so file sending stays disabled until a delete brings storage back
under the caps — or the month rolls the counters over. That is the literal "turn
files off before the cap" behaviour: one refusal is the signal, and the status
answer keeps reporting the reason. Class A cannot be lowered by deleting, so a
write-count pause lasts until the month changes. Deletes are always allowed even
when everything is paused, because refusing them would strand objects and their
counted bytes forever — a delete counts one Class A, which in the paused state can
carry the counter past its cap but still inside the free-tier headroom.

#### What counts

- Every accepted PUT reserves +1 Class A and the bytes it will take.
- A dedupe hit counts nothing: no bytes are copied and no R2 operation happens,
  which is why it is allowed even while uploads are latched paused.
- Every GET that passes the Class B gate counts +1 Class B, including a GET of a
  name the bucket does not hold; a GET refused at the cap is not counted and
  never touches R2.
- Every DELETE and every ledger cleanup counts +1 Class A and frees the row's
  bytes.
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

`percent` is the highest of the three percentages; `uploadsEnabled` is false when
storage or Class A has reached its cap *or* a refused write latched the pause,
`downloadsEnabled` only when Class B has, and `reasons` lists the Chinese pause
reasons for whichever limits are reached (including the latched refusal reason).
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
      title TEXT, creator TEXT)
```

`/index/seen` is called both by `POST /api/room/open` and by
`POST /api/rooms/add`. The first insert writes `created_at`, `last_seen`, the
optional `title` and `creator`; every later call refreshes only `last_seen` and
fills `title` only when it is still missing, so an old client's open can never
erase a name somebody has already given the room. `creator` is written only by
the insert — `/api/rooms/add` passes it only when it is creating the room — so
joining a room never changes its owner. The Worker calls that route through the
object binding, so these paths never assume the index is already awake.
`/index/rooms` and `/index/get` include `title` and `creator`, both `null` for a
room that has never been named. `/index/rename { room, title }` sets the title
of an existing row and answers `{ ok, updated }`.

Both writes enforce the room-name uniqueness rule inside the object: a title that
another indexed row already has (case-insensitive) is refused and nothing is
written. `/index/seen` (creation) answers
`{ ok: false, error: "房间名称「…」已存在，请输入该房间的密码加入" }`, because the
caller can still join that room with its own password; `/index/rename` (the room
already has its name) answers `{ ok: false, error: "房间名称已被使用，请换一个名称" }`. `/index/seen` only checks a title it would actually write (a new row, or
filling a legacy room's empty title) and excludes the row's own current title, so
joining or re-saving a room's own name keeps working. Because both the check and
the write run in one serialized Durable Object request, two creations racing with
the same name cannot both succeed; the Worker turns the object's refusal into a
400 with that sentence.

The room object also gained three private routes that only the Worker calls:
`/internal/stats` (count, last message time and sender), `/internal/clear`
(delete every message and tombstone, broadcast `messages-reset`, return the
removed count) and `/internal/recent?limit=20` (newest page, newest first), plus
the management routes `/internal/revoke` and `/internal/dissolve` described
above. They are not API routes: the public router forwards nothing under
`/internal/*` or `/index/*`, so a direct request gets 404.

`GET /api/admin/rooms` reads the index and asks every room's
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

`POST /api/admin/rooms/delete { "room": "..." }` now dissolves the room through
the same path the owner's delete uses: the log and tombstones are deleted, every
room session is revoked, every open socket is closed with 4004, the index row is
removed and every membership is purged. The request and the answer are unchanged
(`{ room }` in, `{ ok }` out); a room not in the index is 404.

`GET /api/admin/rooms/members?room=<room>` answers
`{ ok, room, title, owner, members: [{ name, joinedAt, admin, owner }] }`, with
`owner` the index creator (or `null`) and each member flagged.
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
  "call": [ { "name": "...", "muted": false, "camera": false } ],
  "historyGated": true, "hiddenCount": 3 }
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
eviction the same way the log does. A gated member's hello starts after their
join watermark and adds `historyGated: true` plus `hiddenCount` (only when
something was hidden); every other frame and key is unchanged. A presence frame
is broadcast whenever a socket opens or closes; a call-state frame whenever
somebody joins, leaves or mutes. A send is confirmed by the message-added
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
- `ALTER TABLE accounts ADD COLUMN avatar TEXT` / `ADD COLUMN
  avatar_updated_at TEXT` use the same swallowed duplicate-column pattern, so an
  `auth` database from before avatars gains both columns on its first wake-up.
  Existing accounts keep `NULL`, which is the documented "no avatar" answer and
  is exactly what they had. No backfill is possible or needed: an avatar can only
  arrive through `POST /api/auth/profile`.
- `ALTER TABLE sessions ADD COLUMN bypass_gate INTEGER NOT NULL DEFAULT 0`
  marks a legacy password-only `/api/room/open` session. Existing sessions keep
  `0`, so every token issued before this release behaves as it did (its name
  either has no history watermark — existing members keep full history — or is
  the owner/admin, who are exempt anyway). No token is invalidated.
- `CREATE TABLE IF NOT EXISTS member_joins (...)` is new, in every room object's
  own database. An existing room starts with an empty table, so every membership
  that predates this release has no watermark and keeps full history: the first
  message a member can no longer see is one sent after a membership added from
  this release onwards. Nothing is backfilled — backfilling would hide history
  from people who already read it. `idx_account_rooms_room` (account object) is
  added the same idempotent way for the contacts join and the per-room purge.
- Memberships created from this release on are watermarked through the room's
  private `/internal/join`, so a room that is opened by password (not through the
  room list) has no watermark for anybody and reads the whole log; the legacy
  `POST /api/room/open` path is documented as a bypass in
  [New-member history gating](#new-member-history-gating).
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
