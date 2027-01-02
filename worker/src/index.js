// An ES module is already strict; the directive is here because every file in
// the desktop project opens with it, and this one is meant to read like those.
'use strict';

/**
 * TCP Chat web backend: accounts in front of rooms, one room per password, one
 * Durable Object per room, one R2 bucket.
 *
 * A message is encrypted in the browser before it leaves the tab, so everything
 * that arrives here is opaque: a JSON envelope whose enc field is an AESGCM1:
 * string, and attachment bytes stored under a key of their own. The server never
 * sees plaintext.
 *
 * An account is a name, a PBKDF2 password verifier, a session, the list of
 * rooms it has added to its sidebar, and one preference: whether a page refresh
 * should keep it signed in. All of that is held by the one Durable Object named
 * 'auth'. A room is still the password: it is hashed into a room id and is not
 * stored anywhere. Opening a room requires an
 * account token, and the room session it creates carries that account's name and
 * admin flag. The Durable Object named by the room id holds the ordered log, the
 * set of withdrawn names, the room sessions, and every attached socket. One more
 * instance, named 'index', keeps the list of rooms that have ever been opened,
 * so the admin dashboard can find them without knowing a password. This Worker
 * owns what the objects should not have to think about: the room id hash, the
 * CORS answer, the bucket, and the static client. A browser that turned the
 * preference on also holds a session cookie the Worker can trade back for a
 * fresh token through /api/auth/restore; the token itself is never exposed to
 * page script.
 *
 * Attachment bytes live in R2, but the decision to accept one does not: the one
 * 'index' object also holds the file rows and the R2 free-tier ledger, so every
 * upload reserves its storage and Class A operation before the PUT and every
 * download counts a Class B operation before the GET. That is the one
 * serialisable place the free-tier guard can trust. Identical bytes uploaded in
 * the same room are stored once: each buffered PUT is content-addressed with a
 * SHA-256 the Worker computes itself, the index keeps a reference count, and the
 * object is deleted only after the last message that references it is withdrawn.
 * A body above the buffered ceiling is streamed straight to R2 instead, which
 * keeps the Worker inside its memory limit but means those bytes are never held
 * long enough to hash: the large path is stored without dedupe.
 *
 * Anonymous entry is protected by Cloudflare Turnstile when the deployment
 * configures a secret: POST /api/auth/register and POST /api/auth/login call
 * siteverify before the account object, so a browser must solve a challenge
 * before it can create or open an account, while GET /api/config relays the
 * public site key only when both halves of the pair are configured (a site key
 * alone is left unpublished so a local dev server cannot render an unsolvable
 * widget). The answer also carries `humanVerified`, which lets a browser skip
 * the site-open gate for the few minutes its signed human-proof cookie lasts;
 * a refused password or taken nickname therefore never asks for a second
 * challenge. With no secret set the challenge is off on purpose — that is how
 * local development and the regression suites run — and the cookie-only
 * restore/logout routes are never challenged.
 *
 *   POST   /api/auth/register       -> Auth, create an account and a session
 *   POST   /api/auth/login          -> Auth, check a password
 *   POST   /api/auth/password       -> Auth, change the password (current one required)
 *   POST   /api/auth/delete         -> Auth/Index, cancel the account permanently
 *   POST   /api/auth/logout         -> Auth or Room, drop this session
 *   GET    /api/auth/me             -> Auth or Room, who the token belongs to
 *   GET    /api/auth/prefs          -> Auth, this account's keep-signed-in switch
 *   POST   /api/auth/prefs          -> Auth, change it and set/clear the keep cookie
 *   GET    /api/auth/restore        -> Auth, cookie-only refresh session
 *   GET    /api/config              -> Worker, public client configuration (no token)
 *   POST   /api/room/open           -> Room, account token in, room token out
 *   GET    /api/rooms               -> Auth and Index, the account's room list
 *   POST   /api/rooms/add           -> Auth, Index and Room, create or join one
 *   POST   /api/rooms/open          -> Auth and Room, open a listed room by id
 *                                      (sessionOnly omits the history page for
 *                                      forwarding targets)
 *   POST   /api/rooms/remove        -> Auth, forget one room in that list
 *   POST   /api/dm/open             -> Auth, Index and room memberships, open a one-to-one chat
 *   POST   /api/rooms/preview       -> Auth and Index, would this password join or create?
 *   POST   /api/rooms/name-check    -> Auth and Index, is this room name still free?
 *   GET    /api/room/announcement   -> Index, any group member
 *   POST   /api/room/announcement   -> Index and room, owner or global admin
 *   GET    /api/room/members        -> Auth and rooms, moderator only
 *   POST   /api/room/members/add    -> Auth and rooms, moderator only
 *   POST   /api/room/members/remove -> Auth and rooms, moderator only
 *   POST   /api/room/rename         -> Index and rooms, moderator only
 *   POST   /api/room/password       -> Index and rooms, moderator only, replace the join password
 *   POST   /api/room/delete         -> rooms, Index and Auth, dissolve, moderator only
 *   GET    /api/health              -> Room
 *   GET    /api/state               -> Room
 *   POST   /api/messages            -> Room
 *   POST   /api/messages/delete     -> Room, moderator only
 *   POST   /api/messages/clear      -> Room, moderator only
 *   GET    /api/admin/rooms         -> Index and rooms, dashboard admin only
 *   GET    /api/admin/rooms/messages -> Room, dashboard admin only
 *   POST   /api/admin/rooms/clear   -> Room, dashboard admin only
 *   POST   /api/admin/rooms/delete  -> rooms, Index and Auth, dashboard admin only
 *   GET    /api/admin/rooms/members -> Auth and rooms, dashboard admin only
 *   POST   /api/admin/rooms/members/remove -> Auth and rooms, dashboard admin only
 *   POST   /api/admin/rooms/rename  -> Index and rooms, dashboard admin only
 *   POST   /api/admin/accounts/promote -> Auth, dashboard admin only
 *   POST   /api/admin/accounts/revoke  -> Auth, dashboard admin only
 *   GET    /api/admin/me            -> Auth, dashboard admin cookie only (no Authorization)
 *   PUT    /api/files/<name>        -> R2 and Index, quota-guarded, content-deduped up to 25 MB
 *   GET    /api/files/<name>        -> R2 and Index, Content-Disposition: attachment,
 *                                      byte ranges + HEAD + ETag caching (browser
 *                                      previews stream, downloads resume)
 *   DELETE /api/files/<name>        -> R2 and Index, always allowed
 *   POST   /api/files/release       -> Index and R2, moderator-only release of one attachment reference
 *   GET    /api/files-status        -> Index, the account's R2 quota stats
 *   GET    /api/admin/files         -> Index, the same stats, dashboard admin only
 *   GET    /ws                      -> Room, WebSocket upgrade
 *   anything else                   -> ASSETS, the built client
 *
 * "Dashboard admin" is narrower than global admin: the account must have
 * accounts.admin = 1 AND be named in DASHBOARD_ADMINS. A global admin who is not
 * on that list keeps every in-chat moderation power but is answered like a
 * member on /api/admin/* and sees the chat client instead of the dashboard.
 *
 * The one page outside that table is /admin: it is the dashboard when the
 * request carries a live dashboard-admin cookie, and indistinguishable from an
 * unknown path otherwise.
 */

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Prefix hashed with the password. Fixed so a room hash means one thing only. */
const ROOM_PREFIX = 'tcpchat/room|';

/** A room is a Durable Object named from the first 32 hex digits of that hash. */
const ROOM_ID_LENGTH = 32;

/** The one object that holds accounts, account sessions and their room lists. Rooms are 'room:<id>'. */
const AUTH_INSTANCE = 'auth';

/**
 * The one object that holds the global room index. It is deliberately not named
 * 'room:<id>' and a room id can never be this string, so the dashboard can never
 * be reached through a crafted room name.
 */
const INDEX_INSTANCE = 'index';

/**
 * Account token prefix. A room token starts with 32 lowercase hex, so 'a.'
 * cannot be mistaken for one; the Worker can choose the right object from the
 * token alone.
 */
const ACCOUNT_TOKEN_PREFIX = 'a.';

/** 'a.' + 64 lowercase hex. Anchored so a malformed account token never reaches an object. */
const ACCOUNT_TOKEN_SHAPE = /^a\.[0-9a-f]{64}$/;

/** Tag on every accepted socket, so a broadcast selects exactly this room. */
const ROOM_TAG = 'room';

/** Message ids look like 1712345678901_ab12cd34, as the desktop app writes them. */
const MESSAGE_ID = /^\d+_[0-9a-f]{6,16}$/;

/** The only remote name a message may have; the file naming is the desktop app's. */
const MESSAGE_FILE = /^msg_(.+)\.json$/;

/** The characters an attachment key may use. Slashes and dots are refused separately. */
const KEY_CHARS = /^[A-Za-z0-9._-]+$/;

/** Key length cap, matching the desktop app's own sanitiser. */
const MAX_KEY_LENGTH = 200;

/**
 * An attachment content address: SHA-256 of the uploaded bytes, lowercase hex.
 * It is always computed by the Worker from the buffered body; a client cannot
 * assert a hash, because a forged one would dedupe two different files.
 */
const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * Message bodies are chat-sized: even a long paragraph's envelope is a few KB.
 * 1 MB is a ceiling no real message reaches and no client can use to push a
 * whole file through the log.
 */
const MAX_MESSAGE_BYTES = 1024 * 1024;

/**
 * One WebRTC signalling payload (an SDP offer/answer or one ICE candidate)
 * relayed between two call participants.
 *
 * A real SDP is a handful of KB; 64 KB is a generous ceiling that still keeps a
 * signalling frame from being used as a file transfer through the room socket.
 */
const MAX_CALL_SIGNAL_BYTES = 64 * 1024;

/**
 * Uploads have no application-level per-file size limit. The remaining bounds
 * are the storage quota, Cloudflare's request-body ceiling and R2's own object
 * limits; larger files are sent as multipart parts by the client.
 *
 * The Worker cannot hold a whole body in memory (an isolate has 128 MB), so this
 * is only the buffered-upload threshold: a body up to this size is read into
 * memory, hashed for content dedupe and written to R2; anything larger is
 * streamed straight into R2 and is not deduplicated.
 */
const MAX_BUFFERED_UPLOAD_BYTES = 25 * 1024 * 1024;

/**
 * Multipart parts up to this size are buffered before R2's uploadPart; larger
 * parts are streamed from request.body. The web client's normal part is 8 MiB
 * (four in flight), so ordinary uploads take the fast buffered path while a
 * multi-hundred-GB file's growing parts cannot approach the isolate's 128 MB
 * memory limit.
 */
const MAX_BUFFERED_MPU_PART_BYTES = 12 * 1024 * 1024;

/**
 * R2 multipart upload: every part except the last must be at least this big.
 * The client sends fixed-size parts well above this, so a part below the
 * minimum is a client bug the index refuses before R2 would.
 */
const MPU_MIN_PART_BYTES = 5 * 1024 * 1024

/**
 * Absolute attachment-storage ceiling.
 *
 * The effective ceiling is min(R2_FREE_STORAGE_BYTES * quotaPercent, this).
 * When a new upload would cross that safety line, the oldest live files are
 * evicted — their R2 objects are deleted and their bytes freed — while their
 * ledger records stay (marked `expired`) and every chat message is kept, so an
 * old message still exists and simply shows that its attachment data is gone.
 */
const FILE_ROLL_BYTES = 10 * 1024 * 1024 * 1024;

/**
 * The hard ceiling on the files one room's cleanup routes will return. An
 * overflow is reported as truncated rather than growing an answer without
 * bound; the caller processes the first page and logs the rest.
 */
const MAX_ROOM_FILES = 1000;

/**
 * How long an upload reservation may stay pending before it is treated as an
 * orphan. The R2 PUT may have landed even when the Worker never got to commit,
 * so the bytes stay counted: overcounting keeps the account under the free
 * tier, while freeing them could push it over.
 */
const PENDING_UPLOAD_TTL_MS = 60 * 60 * 1000;

/**
 * R2 free-tier defaults. The deployment sets all four as [vars]; these are the
 * fallbacks when a var is missing or unusable, chosen to match Cloudflare's
 * published free tier so a misconfigured deployment still fails safe.
 */
const R2_FREE_STORAGE_BYTES = 10 * 1024 * 1024 * 1024;
const R2_FREE_CLASS_A_MONTH = 1000000;
const R2_FREE_CLASS_B_MONTH = 10000000;
const R2_QUOTA_PERCENT = 90;

/** Page size for /api/state and for the WebSocket seed, and the ceiling on limit. */
const DEFAULT_PAGE = 200;
const MAX_PAGE = 500;

/** The admin dashboard's recent page: 20 messages by default, 100 the ceiling. */
const RECENT_PAGE = 20;
const MAX_RECENT_PAGE = 100;

/** A room password is one field, empty refused, 200 the ceiling. */
const MAX_PASSWORD_LENGTH = 200;

/** A room's display name is optional, trimmed, 40 characters at the ceiling. */
const MAX_TITLE_LENGTH = 40;

/**
 * Group numbers start at 100000 and are allocated monotonically by the index.
 * They are the stable, shareable handle for joining a group: unlike a name,
 * which several groups may share, a group number identifies exactly one room.
 */
const FIRST_GROUP_NO = 100000;
const MAX_GROUP_NO = 9999999999;

/**
 * The single-request JSON ceiling for an announcement save. There is no
 * character limit on the announcement itself: this only keeps one save well
 * below the Durable Object SQLite row and Worker memory ceilings while still
 * allowing very long Markdown notices. The same boundary applies end to end:
 * public save, Index write and the live relay to open sockets.
 */
const MAX_ANNOUNCEMENT_BODY_BYTES = 4 * 1024 * 1024;

/**
 * The one group every account belongs to.
 *
 * It is created lazily by the Worker (no user owns it), auto-added to every
 * account's room list on the first list read, and protected by the index's
 * `reserved` flag: it cannot be left, renamed or dissolved. The title is the
 * public identity; the join hash is a random value nobody knows, because the
 * only way in is the automatic membership below.
 */
const BIG_ROOM_TITLE = 'BIG群';

/**
 * How many rooms one account may keep in its list.
 *
 * The list is a sidebar, not a second room directory: without a cap one account
 * could fill the account object's table and make the dashboard's fan-out over
 * every indexed room unbounded. 100 is far more than anybody reads.
 */
const MAX_ROOMS_PER_ACCOUNT = 100;

/** An account name is trimmed, 1-32 characters, and carries no control characters. */
const MAX_ACCOUNT_NAME_LENGTH = 32;

/** An account password is 6-200 characters; the room gate keeps its own 1-200 bound. */
const MIN_ACCOUNT_PASSWORD_LENGTH = 6;

/**
 * Account password hashing: PBKDF2-HMAC-SHA256, 100000 rounds, a 32-byte output
 * and a fresh 16-byte salt per account. Both the salt and the hash are base64 in
 * the row, so nothing binary has to pass through SQL or JSON.
 */
const PBKDF2_ITERATIONS = 100000;
const PBKDF2_HASH_BYTES = 32;
const SALT_BYTES = 16;

/** An open body is one short string; anything larger is not a password. */
const MAX_AUTH_BYTES = 16 * 1024;

/**
 * An avatar is a small image data URL carried in the account row.
 *
 * The client downsamples before uploading, so 40000 characters is already a
 * generous ceiling for a 128px avatar; nothing legitimate approaches it. The
 * body a profile write travels in is larger than the ordinary 16 KB auth body
 * (the data URL plus JSON overhead), so it needs its own 48 KB cap — and that
 * cap, not readJsonBody's, is what both the public route and the object route
 * must use, or a legal avatar would be refused as "not a password".
 */
const MAX_AVATAR_CHARS = 40000;
const MAX_AVATAR_BYTES = 48 * 1024;

/**
 * The only avatar shape accepted: a PNG, JPEG or WebP data URL with base64
 * payload. A remote URL is refused on purpose — fetching it would turn every
 * profile read into an outbound request — and an SVG or a script-bearing format
 * is never accepted.
 */
const AVATAR_DATA_URL = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;

/**
 * Turnstile server verification.
 *
 * The site key is public (it names the widget) and is relayed by /api/config; the
 * secret is a Worker secret and never leaves the Worker or appears in a log. A
 * Turnstile token is roughly 2 KB, so anything longer than 2 KB is not a token
 * this deployment's widget produced. The verification call is bounded so a slow
 * Cloudflare answer cannot hold an anonymous request open indefinitely.
 */
const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const MAX_TURNSTILE_TOKEN_LENGTH = 2048;
const TURNSTILE_TIMEOUT_MS = 5000;

/**
 * How old a solved challenge may be when its answer reaches this Worker.
 *
 * Turnstile tokens expire after five minutes; the window here is deliberately
 * wider so ordinary clock skew cannot reject a legitimate solve, while a token
 * answered from a cache or replayed long after it was minted is refused.
 */
const TURNSTILE_MAX_AGE_MS = 10 * 60 * 1000;

/**
 * How long one solved challenge stands in for the next one, and the cookie that
 * carries that proof.
 *
 * A Turnstile token is single-use and Cloudflare expires it after five minutes.
 * One token is exactly enough for the first register/login attempt, but the
 * same challenge also has to survive a typo in the password, a nickname that is
 * already taken or a rate-limit answer: those consume the token at siteverify
 * and used to leave the login card asking for a second human check. The proof
 * below is a stateless, HttpOnly cookie minted only after a real token passed,
 * so a retry in the next few minutes does not need another challenge. It is
 * signed with the Turnstile secret (HMAC-SHA256), so no row has to be stored
 * and the value cannot be forged.
 */
const HUMAN_COOKIE_NAME = 'tcpchat_human';
const HUMAN_COOKIE_MAX_AGE = 15 * 60;
const HUMAN_COOKIE_VERSION = 'tcpchat-human-v1';

/**
 * The hostnames a token may have been minted for, from TURNSTILE_HOSTNAMES.
 *
 * Empty means "do not check" — that is local development and the regression
 * suites, which use Cloudflare's always-pass test keys. The deployed site sets
 * this to its own hostname, which turns on the full strict check: the answer
 * must name that hostname, carry the action the page used, and be fresh.
 *
 * The hostname check is defence in depth. The widget's own domain allow-list in
 * the Cloudflare dashboard is what normally stops a token being minted
 * elsewhere; checking the answer here means a dashboard mistake (or a second
 * hostname added temporarily for testing) cannot silently become a bypass.
 *
 * @param {Record<string, any>} env
 * @returns {string[]}
 */
function turnstileHostnames(env) {
  return String(env.TURNSTILE_HOSTNAMES ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry !== '');
}

/**
 * Is this Turnstile secret one of Cloudflare's published testing keys?
 *
 * Test secrets (1x…, 2x…) answer siteverify without a real challenge, so the
 * strict hostname/action/freshness checks would only break the suites that use
 * them. Real secrets start with 0x and always get the strict checks.
 *
 * @param {string} secret
 * @returns {boolean}
 */
function isTurnstileTestSecret(secret) {
  return secret.startsWith('1x') || secret.startsWith('2x');
}

/** Full strict verification: a real secret and a configured hostname list. */
function strictTurnstile(env) {
  const secret = turnstileSecret(env);
  return secret !== '' && !isTurnstileTestSecret(secret) && turnstileHostnames(env).length > 0;
}

/** 32 random bytes make the secret half of a session token. */
const SESSION_TOKEN_BYTES = 32;

/** An account session and a room session both live 30 days, after which a lookup deletes them. */
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** The seeded admin account's name. Its password is ADMIN_PASSWORD. */
const ADMIN_NAME = 'Cyanclay';

/**
 * The cookie that carries the admin page's account session, and its 30-day life.
 *
 * The dashboard is a page a browser navigates to, and a navigation cannot carry
 * an Authorization header. The cookie is the answer: the raw account token,
 * HttpOnly so no script can read it, same-site so another origin cannot turn a
 * visitor into a dashboard reader, and served only when a live admin session is
 * behind it. The name and the max-age are part of the browser contract.
 */
const ADMIN_COOKIE_NAME = 'tcpchat_admin';
const ADMIN_COOKIE_MAX_AGE = 2592000;

/**
 * The browser-session cookie that lets a page refresh stay signed in.
 *
 * Same carrier as the admin cookie — the raw account token, HttpOnly, Lax, path
 * / — but deliberately a session cookie: no Max-Age and no Expires, so closing
 * the browser forgets it while a refresh does not. It is issued on every
 * successful register and login, for every account: keeping a page refresh
 * signed in is not a preference any more. /api/auth/restore is the one route that
 * reads it.
 */
const KEEP_COOKIE_NAME = 'tcpchat_keep';

/**
 * The attachment view cookies.
 *
 * The in-page viewers point <img>/<video>/<audio> at /api/files URLs. If those
 * URLs carry the room token, every room open mints a new token and the URL
 * changes, so the browser's immutable cache can never hit across reloads — every
 * photo is re-downloaded. These cookies let the viewer URL stay stable:
 *
 *   tcpchat_files_token  HttpOnly, Path=/api/files/, the room token the
 *                        attachment route accepts in place of ?token=.
 *   tcpchat_files_room   readable by the page (the client compares it with the
 *                        active room before omitting ?token=, so a second tab on
 *                        another room still works through the query fallback).
 *
 * Path scoping keeps the token cookie off every other route; SameSite=Lax and
 * Secure (on https) match the other session cookies. Native downloads keep
 * using ?token= and are unaffected.
 */
const FILES_TOKEN_COOKIE_NAME = 'tcpchat_files_token';
const FILES_ROOM_COOKIE_NAME = 'tcpchat_files_room';
const FILES_COOKIE_MAX_AGE = 30 * 24 * 60 * 60;

/** The path that is the dashboard page, which must be invisible without the cookie. */
const ADMIN_ASSET_PATHS = ['/admin', '/admin/', '/admin.html'];

/**
 * The guaranteed-missing path a cookie-less /admin is looked up as.
 *
 * The static router must behave exactly as if the dashboard file did not exist,
 * and the only dependable way to ask it for an unknown path is to ask for one.
 * This name is not produced by the client build; the value matters only to the
 * asset router, never to a visitor.
 */
const BLOCKED_ADMIN_PATH = '/__tcpchat_no_admin_asset__';

/** roomId + '.' + 64 hex. Anchored so a malformed token never reaches an object. */
const TOKEN_SHAPE = /^([0-9a-f]{32})\.([0-9a-f]{64})$/;

/**
 * A room id is exactly 32 lowercase hex characters. Only a string of this shape
 * may be turned into a Durable Object name, so 'auth', 'index', a path or a
 * different length is refused before any object is addressed.
 */
const ROOM_ID_SHAPE = /^[0-9a-f]{32}$/;

/**
 * Private Worker-to-object headers. The Durable Object has no public address,
 * and the Worker overwrites these on every forwarded request, so a client
 * cannot set its own identity, admin flag, owner flag, or room.
 */
const USER_HEADER = 'X-TcpChat-User';
const ADMIN_HEADER = 'X-TcpChat-Admin';
const OWNER_HEADER = 'X-TcpChat-Owner';
const ROOM_ID_HEADER = 'X-TcpChat-Room';

/**
 * Private close codes for a socket the server removes.
 *
 * The WebSocket protocol reserves 4000-4999 for the application, so these are
 * the server's own vocabulary and the web client keys its forced-removal
 * handling off the exact numbers: 4003 means "you were removed from this room",
 * 4004 means "this room was dissolved". They are part of the client contract.
 */
const CLOSE_MEMBER_REMOVED = 4003;
const CLOSE_ROOM_DISSOLVED = 4004;

/** The columns every page and lookup selects, kept in one place. */
const SELECT_MESSAGES = 'SELECT seq, remote_name, time, payload FROM messages';

/**
 * Content types by extension: the same table the desktop app uses, plus the two
 * containers a browser's own recorder produces. The bytes are ciphertext, so
 * this is a hint for the client's blob URL, not a description of the payload.
 */
const CONTENT_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.heic': 'image/heic',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.ogv': 'video/ogg',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.opus': 'audio/ogg',
  '.weba': 'audio/webm',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

/**
 * Content types for the built client's own files.
 *
 * Deliberately separate from CONTENT_TYPES, which names user uploads: an
 * attachment keeps `application/octet-stream` for an `.html` or `.svg` file
 * (served with Content-Disposition: attachment) so a member cannot host a
 * renderable page on the chat's own origin. Only the files this repository
 * builds get the browser-facing type, and only from the asset route.
 */
const ASSET_CONTENT_TYPES = {
  ...CONTENT_TYPES,
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.py': 'text/plain; charset=utf-8',
};

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/**
 * Build a JSON response.
 *
 * Every answer from this API is JSON, including the errors. Nothing is cached:
 * the log is private to the room, and no-store keeps a proxy from holding a
 * copy of somebody's ciphertext.
 *
 * @param {object} body
 * @param {number} [status]
 * @returns {Response}
 */
function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

/**
 * The one error shape. Handlers return this instead of throwing, so a stack
 * trace can never reach a client.
 *
 * @param {string} error
 * @param {number} [status]
 * @returns {Response}
 */
function fail(error, status = 400) {
  return json({ ok: false, error }, status);
}

/** Content type for a key, from its extension. */
function contentTypeFor(name) {
  const dot = String(name).lastIndexOf('.');
  const ext = dot === -1 ? '' : String(name).slice(dot).toLowerCase();
  return CONTENT_TYPES[ext] ?? 'application/octet-stream';
}

/**
 * Whether a string may be used as an attachment's *display* name.
 *
 * Display names are shown in chat and may be saved by a browser, so they may
 * contain any printable Unicode (Chinese names are the point), but never a
 * control character, a quote, a backslash or a path separator: those are either
 * header-injection material or would turn a save dialog into a directory
 * traversal. The object key stays restricted to the ASCII `isSafeKey` alphabet
 * instead, and is generated independently of the display name.
 *
 * @param {unknown} name
 * @returns {boolean}
 */
function isSafeDisplayName(name) {
  if (typeof name !== 'string') return false;
  const value = name.trim();
  if (value.length === 0 || value.length > 200) return false;
  if (value === '.' || value === '..') return false;
  return !/[\u0000-\u001F\u007F"\\/]/.test(value);
}

/**
 * The file name a browser should save an attachment under.
 *
 * The message knows the display name the chat showed (Chinese included), so the
 * client passes it as `?name=`. Anything that is not a safe display name falls
 * back to the object key's tail so the saved file is never the whole internal
 * key.
 *
 * @param {URL} url
 * @param {string} key the object key named in the path
 * @returns {string}
 */
function downloadNameFor(url, key) {
  const requested = url.searchParams.get('name');
  if (isSafeDisplayName(requested)) return requested.trim();
  const tail = /^att_[0-9]+_[0-9a-f]+_(.+)$/.exec(key);
  const derived = tail ? tail[1] : key;
  if (isSafeDisplayName(derived)) return derived.trim();
  return 'attachment';
}

/** A pure-ASCII name a Content-Disposition quoted-string can carry. */
function asciiFallbackName(name) {
  const cleaned = String(name || '')
    .replace(/[^\x20-\x7E]+/g, '_')
    .replace(/["\\/<>:|?*\u0000-\u001F\u007F]/g, '_')
    .replace(/^[.]+/, '');
  const capped = cleaned.length > 120 ? cleaned.slice(cleaned.length - 120) : cleaned;
  return capped === '' ? 'attachment' : capped;
}

/** Percent-encode for RFC 5987's filename* parameter. */
function encodeRfc5987(value) {
  return encodeURIComponent(String(value)).replace(
    /['()*]/g,
    (character) => '%' + character.charCodeAt(0).toString(16).toUpperCase(),
  );
}

/**
 * Build the Content-Disposition for one file answer.
 *
 * ASCII names keep the classic `filename="…"` form. A Unicode name adds an
 * RFC 5987 `filename*=UTF-8''…` parameter plus an ASCII fallback, which is what
 * lets Safari and every other browser save 中文名.png with the name the chat
 * showed. `?inline=1` (the in-page <img>/<video>/<audio> viewers) asks for
 * `inline`; without it a direct navigation is a download. Safari is noticeably
 * better-behaved with inline media subresources, while Chromium ignores the
 * header for subresources either way.
 *
 * @param {URL} url
 * @param {string} key
 * @returns {string}
 */
function contentDispositionFor(url, key, request) {
  const name = downloadNameFor(url, key);
  const destination = request && typeof request.headers.get === 'function'
    ? String(request.headers.get('Sec-Fetch-Dest') || '').toLowerCase()
    : '';
  const inline =
    url.searchParams.get('inline') === '1' ||
    destination === 'image' ||
    destination === 'video' ||
    destination === 'audio' ||
    destination === 'track';
  const type = inline ? 'inline' : 'attachment';
  if (/^[\x20-\x7E]+$/.test(name) && !/["\\]/.test(name)) {
    return type + '; filename="' + name + '"';
  }
  return type + '; filename="' + asciiFallbackName(name) + '"; filename*=UTF-8\'\'' + encodeRfc5987(name);
}

/**
 * Parse one single `Range: bytes=...` header against an object size.
 *
 * Range support is what makes a large attachment feel fast in the browser: an
 * image can paint as it arrives, a video can start after a few KB and seek
 * without re-downloading the whole file, and an interrupted native download can
 * resume. Only a single range is honoured — the multi-range multipart form is
 * never requested by browsers for media or downloads, so ignoring it (and
 * serving the whole object with 200) is simpler and still correct.
 *
 * @param {string|null} header the raw Range header
 * @param {number} size object length in bytes
 * @returns {{ start: number, end: number }|'unsatisfiable'|null}
 *   a satisfiable inclusive range, 'unsatisfiable' for a valid header outside
 *   the object, or null when the header is absent/unsupported and must be
 *   ignored (the caller then serves the full 200 response).
 */
function parseByteRange(header, size) {
  if (typeof header !== 'string') return null;
  const match = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(header);
  if (!match) return null;
  const startText = match[1];
  const endText = match[2];
  if (startText === '' && endText === '') return null;
  if (!Number.isSafeInteger(size) || size < 0) return null;
  if (startText === '') {
    const suffix = Number(endText);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'unsatisfiable';
    if (size === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(startText);
  if (!Number.isSafeInteger(start)) return null;
  if (start >= size) return 'unsatisfiable';
  if (endText === '') return { start, end: size - 1 };
  const end = Number(endText);
  if (!Number.isSafeInteger(end)) return null;
  if (end < start) return 'unsatisfiable';
  return { start, end: Math.min(end, size - 1) };
}

/**
 * Whether an If-None-Match / If-Range header names this object's ETag.
 *
 * Weak validators (`W/"..."`) compare equal to the strong ETag for a cache
 * validation, which is all that is asked here; a date-form If-Range never
 * matches because this route sends no Last-Modified, and a mismatch correctly
 * falls back to the full 200 body.
 *
 * @param {string|null} headerValue
 * @param {string} etag
 * @returns {boolean}
 */
function etagMatches(headerValue, etag) {
  if (typeof headerValue !== 'string' || typeof etag !== 'string' || etag === '') return false;
  const normalize = (value) => String(value || '').trim().replace(/^W\//i, '');
  const target = normalize(etag);
  if (target === '') return false;
  return headerValue
    .split(',')
    .map((part) => normalize(part))
    .some((part) => part === target || part === '*');
}

/**
 * One positive-integer env var, or the fallback.
 *
 * The vars arrive as strings (a [vars] value is text), and a missing, empty,
 * zero, negative or non-numeric value must never widen the quota: the fallback
 * is the safe answer, and the limit code clamps what is left.
 *
 * @param {Record<string, any>} env
 * @param {string} name
 * @param {number} fallback
 * @returns {number}
 */
function envInteger(env, name, fallback) {
  const value = Number(env[name]);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

/**
 * The R2 free-tier caps this Worker enforces, read fresh from the environment.
 *
 * The free tier is per Cloudflare ACCOUNT, so these are deliberately a
 * deployment decision: a Worker sharing the account with other R2 users can
 * lower them. The caps keep a safety margin (`R2_QUOTA_PERCENT`, default 90) and
 * are computed on every call so a `wrangler dev --var` override applies
 * everywhere in the same process, including the index object's own checks.
 *
 * @param {Record<string, any>} env
 * @returns {{ quotaPercent: number, storageLimit: number, classALimit: number,
 *   classBLimit: number, storageCap: number, classACap: number, classBCap: number }}
 */
function r2Limits(env) {
  const quotaPercent = Math.min(100, Math.max(1, envInteger(env, 'R2_QUOTA_PERCENT', R2_QUOTA_PERCENT)));
  const storageLimit = envInteger(env, 'R2_FREE_STORAGE_BYTES', R2_FREE_STORAGE_BYTES);
  const classALimit = envInteger(env, 'R2_FREE_CLASS_A_MONTH', R2_FREE_CLASS_A_MONTH);
  const classBLimit = envInteger(env, 'R2_FREE_CLASS_B_MONTH', R2_FREE_CLASS_B_MONTH);
  return {
    quotaPercent,
    storageLimit,
    classALimit,
    classBLimit,
    /* The R2 free-tier allowance and the absolute rolling ceiling both bound
       storage. Eviction and the reserve checks use this one effective line. */
    storageCap: Math.min(Math.floor((storageLimit * quotaPercent) / 100), FILE_ROLL_BYTES),
    classACap: Math.floor((classALimit * quotaPercent) / 100),
    classBCap: Math.floor((classBLimit * quotaPercent) / 100),
  };
}

/** Used/cap as a one-decimal percentage; a zero cap reads as 100 when anything is used. */
function percentOf(used, cap) {
  if (!Number.isFinite(cap) || cap <= 0) return used > 0 ? 100 : 0;
  return Math.round((used / cap) * 1000) / 10;
}

/** The current UTC month as YYYY-MM: the period the operation counters cover. */
function currentUtcMonth() {
  return new Date().toISOString().slice(0, 7);
}

/**
 * Is this a key this API is willing to store?
 *
 * The rule is deliberately narrow — letters, digits, dot, underscore and hyphen
 * only, no slash, no backslash, no .., no leading dot, 200 characters — because
 * the key comes from a client and ends up as an R2 object name and inside a
 * URL. A name that cannot traverse, cannot hide and cannot be a dotfile is the
 * whole point, and nothing the desktop app's sanitiser produces is refused.
 *
 * @param {unknown} name
 * @returns {boolean}
 */
function isSafeKey(name) {
  if (typeof name !== 'string' || name.length === 0 || name.length > MAX_KEY_LENGTH) return false;
  if (name.startsWith('.')) return false;
  if (name.includes('/') || name.includes('\\') || name.includes('..')) return false;
  return KEY_CHARS.test(name);
}

/** The remote name for an id: msg_<id>.json, the only name a message can have. */
function remoteNameOf(id) {
  return 'msg_' + id + '.json';
}

/** The id inside a msg_<id>.json name, or '' when the name is not one. */
function idOfRemoteName(remoteName) {
  const match = MESSAGE_FILE.exec(String(remoteName ?? ''));
  return match ? match[1] : '';
}

/**
 * Resolve the message a delete refers to, from either remoteName or id.
 *
 * Anything that is not msg_<id>.json with a valid id resolves to null, so a
 * caller cannot tombstone an arbitrary string and refuse it to everyone else.
 *
 * @param {Record<string, unknown>} body
 * @returns {string|null}
 */
function resolveRemoteName(body) {
  if (typeof body.remoteName === 'string' && body.remoteName !== '') {
    return MESSAGE_ID.test(idOfRemoteName(body.remoteName)) ? body.remoteName : null;
  }
  if (typeof body.id === 'string' && MESSAGE_ID.test(body.id)) return remoteNameOf(body.id);
  return null;
}

/**
 * Check one message against the wire shape the desktop app writes.
 *
 * Shape only: a well-formed id (which is also the file name), a non-empty
 * sender, a parsable ISO time, the optional fields present as the right type,
 * and an attachment path that is a key rather than a path. text, quote and enc
 * are never inspected — that is the entire point of the design.
 *
 * @param {unknown} value
 * @returns {{ remoteName: string, payload: string, message: object }|{ error: string }}
 */
function validateMessage(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { error: 'message must be an object' };
  }
  if (typeof value.id !== 'string' || !MESSAGE_ID.test(value.id)) {
    return { error: 'message.id must look like <epochMs>_<6..16 hex>' };
  }
  // Empty is allowed. The display name is the client's business, and the only
  // thing this bound is for is keeping one message from being mostly nickname.
  if (typeof value.from !== 'string' || value.from.length > 200) {
    return { error: 'message.from must be a string of at most 200 characters' };
  }
  if (typeof value.time !== 'string' || Number.isNaN(Date.parse(value.time))) {
    return { error: 'message.time must be an ISO 8601 timestamp' };
  }
  for (const field of ['text', 'quote', 'enc']) {
    if (value[field] !== undefined && typeof value[field] !== 'string') {
      return { error: 'message.' + field + ' must be a string when present' };
    }
  }
  if (value.forward !== undefined) {
    if (!value.forward || typeof value.forward !== 'object' || Array.isArray(value.forward)) {
      return { error: 'message.forward must be an object when present' };
    }
    for (const field of ['from', 'room', 'time']) {
      if (value.forward[field] !== undefined && typeof value.forward[field] !== 'string') {
        return { error: 'message.forward.' + field + ' must be a string when present' };
      }
    }
    if (typeof value.forward.from === 'string' && value.forward.from.length > 200) {
      return { error: 'message.forward.from must be at most 200 characters' };
    }
    if (typeof value.forward.room === 'string' && value.forward.room.length > 200) {
      return { error: 'message.forward.room must be at most 200 characters' };
    }
    if (
      typeof value.forward.time === 'string' &&
      value.forward.time !== '' &&
      Number.isNaN(Date.parse(value.forward.time))
    ) {
      return { error: 'message.forward.time must be an ISO 8601 timestamp when present' };
    }
  }
  if (value.attach !== undefined) {
    if (!value.attach || typeof value.attach !== 'object' || Array.isArray(value.attach)) {
      return { error: 'message.attach must be an object when present' };
    }
    const path = value.attach.path;
    if (path !== undefined && !isSafeKey(path)) {
      return { error: 'message.attach.path must be an attachment key (letters, digits, dot, underscore, hyphen)' };
    }
    /* The display name is what the chat shows and the browser saves; it may be
       Chinese, but never control characters/quotes/path separators. It is not
       the object key (that stays isSafeKey), so this is display-only hardening. */
    const name = value.attach.name;
    if (name !== undefined && !isSafeDisplayName(name)) {
      return { error: 'message.attach.name must be a display name without control characters, quotes or slashes' };
    }
  }
  const payload = JSON.stringify(value);
  if (payload.length > MAX_MESSAGE_BYTES) {
    return { error: 'message is larger than ' + MAX_MESSAGE_BYTES + ' bytes' };
  }
  return { remoteName: remoteNameOf(value.id), payload, message: value };
}

/**
 * Put the authenticated name into a message and rebuild the stored payload.
 *
 * The client's own from is replaced, never merged: the server knows who is
 * connected, and a client cannot be trusted to assert authorship. The payload
 * has to be stringified again because from lives inside it, so the second size
 * check is on the bytes that are actually going to be stored.
 *
 * @param {{ remoteName: string, message: object }} checked
 * @param {string} name
 * @returns {{ remoteName: string, payload: string, message: object }|{ error: string }}
 */
function sealSender(checked, name) {
  const message = { ...checked.message, from: name };
  const payload = JSON.stringify(message);
  if (payload.length > MAX_MESSAGE_BYTES) {
    return { error: 'message is larger than ' + MAX_MESSAGE_BYTES + ' bytes' };
  }
  return { remoteName: checked.remoteName, payload, message };
}

/** limit from a query string: the default when absent or nonsense, capped so one page cannot exhaust the object. */
function pageSize(raw) {
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) return DEFAULT_PAGE;
  return Math.min(value, MAX_PAGE);
}

/**
 * The WebSocket seed cursor from ?after=.
 *
 * null means "send the newest page" (a client with no history yet). A valid
 * non-negative seq means "send only rows newer than this", which is what keeps
 * a room open from re-sending the page /api/state just returned. Nonsense is
 * ignored rather than refused: the upgrade still has to succeed, and the newest
 * page is the safe answer.
 *
 * @param {string|null} raw
 * @returns {number|null}
 */
function seedCursor(raw) {
  if (raw === null || raw === '') return null;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) return null;
  return value;
}

/**
 * The message limit for the dashboard's recent-page reader.
 *
 * Absent or unreadable means the default page; any number is clamped into
 * 1..MAX_RECENT_PAGE, so limit=0 reads one row rather than a whole room and
 * limit=1000 cannot ask for more than the ceiling. The same rule is applied by
 * the Worker and by the object's /internal/recent, so the two cannot disagree.
 *
 * @param {unknown} raw
 * @returns {number}
 */
function recentLimit(raw) {
  if (raw === null || raw === '' || raw === undefined) return RECENT_PAGE;
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) return RECENT_PAGE;
  return Math.min(Math.max(value, 1), MAX_RECENT_PAGE);
}

/**
 * Turn a stored row into the object a client sees.
 *
 * The payload is the stored JSON as it was written, plus the row's seq. seq is
 * not part of the desktop message shape and is never written into the payload:
 * it is added on the way out because paging backwards needs a cursor, and
 * before=<seq> is the only one this API offers.
 *
 * @param {{ seq: number, remote_name: string, time: string, payload: string }} row
 * @returns {object}
 */
function messageOf(row) {
  const message = parsePayload(row);
  message.seq = Number(row.seq);
  return message;
}

/** The stored payload as an object, or an empty shell when a row is damaged. */
function parsePayload(row) {
  let parsed = null;
  try {
    parsed = JSON.parse(row.payload);
  } catch {
    parsed = null;
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  // Rows are parsed before they are inserted, so this is unreachable for
  // anything this server wrote. A damaged row gets a shell rather than taking
  // the whole page down with it.
  return { v: 1, id: idOfRemoteName(row.remote_name), from: '', time: String(row.time ?? ''), text: '' };
}

// ---------------------------------------------------------------------------
// CORS
// ---------------------------------------------------------------------------

/** Origins allowed to call the API, from the comma-separated binding. Empty means any. */
function allowedOrigins(env) {
  return String(env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin !== '');
}

/**
 * Is this Origin allowed to call us?
 *
 * An unset allow-list means "any origin", which is what local development
 * wants — the client is usually served from another port. A set list means
 * exactly that list; a literal * is still available for a deployment that
 * really does want everyone.
 */
function originAllowed(origin, env) {
  const allowed = allowedOrigins(env);
  if (allowed.length === 0 || allowed.includes('*')) return true;
  return allowed.includes(origin);
}

/**
 * The CORS headers for a request, or null when it gets none.
 *
 * The origin is echoed rather than answered with *, so the browser will let the
 * script send Authorization and read the reply; Vary: Origin stops a cache from
 * reusing one origin's answer for another. These headers are attached to the
 * account routes, /api/room/open and every request that passed the room-session
 * check — see handleApi; a caller refused by that check gets a 401 it cannot
 * read across origins.
 *
 * @returns {Record<string, string>|null}
 */
function corsHeaders(request, env) {
  const origin = request.headers.get('Origin');
  if (!origin || !originAllowed(origin, env)) return null;
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Expose-Headers': 'Content-Type, Content-Length',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

/** Copy a response, adding the CORS headers. Used for the account routes, room open, and every request that passed the room-session check. */
function withCors(response, cors) {
  if (!cors) return response;
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(cors)) headers.set(name, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

/** SHA-256 as raw bytes. */
async function sha256(text) {
  const bytes = new TextEncoder().encode(text);
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}

/**
 * Lowercase hex for raw bytes: the form a token hash is stored in.
 *
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function toHex(bytes) {
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

/** SHA-256 of a string, as lowercase hex. */
async function sha256Hex(text) {
  return toHex(await sha256(text));
}

/**
 * SHA-256 of a buffered upload, as lowercase hex: the content address used to
 * dedupe attachments. The digest is taken over the raw bytes the Worker is about
 * to store, never over a client-supplied header, so two uploads only share a row
 * when their ciphertext is byte-identical.
 *
 * @param {ArrayBuffer} buffer
 * @returns {Promise<string>}
 */
async function sha256Bytes(buffer) {
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', buffer)));
}

/** 32 random bytes as hex: the secret half of a session token. */
function randomToken() {
  return toHex(crypto.getRandomValues(new Uint8Array(SESSION_TOKEN_BYTES)));
}

/**
 * The room a password opens.
 *
 * A room is not a row or a name somebody chose: it is the first 32 hex digits
 * of SHA-256('tcpchat/room|' + password). The same password therefore always
 * lands on the same Durable Object, a new one creates a fresh instance, and
 * nothing anywhere stores the password itself. The prefix is fixed so this is
 * not a generic hash oracle for other protocols.
 *
 * @param {string} password
 * @returns {Promise<string>} 32 lowercase hex characters
 */
async function roomIdFor(password) {
  return (await sha256Hex(ROOM_PREFIX + password)).slice(0, ROOM_ID_LENGTH);
}

/**
 * The stable room id of one direct-message pair.
 *
 * Direct rooms are deliberately outside the room-name namespace: their id is
 * derived from the two accounts' immutable uids rather than from a display name
 * or a password. Deleting an account and registering the same nickname again
 * therefore creates a different uid and cannot reopen the previous owner's
 * private history. The two uids are sorted first, so both directions of the same
 * pair resolve to one room.
 *
 * @param {string} uidA
 * @param {string} uidB
 * @returns {Promise<string>} 32 lowercase hex characters
 */
async function dmRoomId(uidA, uidB) {
  const pair = [String(uidA), String(uidB)].sort().join('\0');
  return (await sha256Hex('tcpchat-direct-v1\0' + pair)).slice(0, ROOM_ID_LENGTH);
}

/**
 * A fresh room id for the name-first scheme.
 *
 * A group is identified by its unique group number, not by its password or its
 * (repeatable) display name; the same password may be reused by many rooms, so
 * the id only has to be unique. A random 128-bit id cannot collide with a legacy
 * password-derived id by accident and does not let a dissolved room's old object
 * be reused when a new group is created with the same name.
 *
 * @returns {string} 32 lowercase hex characters
 */
function randomRoomId() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * The stored password verifier of a name-first room.
 *
 * It is deliberately a hash of the password alone: two rooms may share a
 * password, so the room name must not be part of the verifier (renaming a room
 * would otherwise break joining it). A legacy room has no verifier; its id is
 * the old `hash(password)` and roomsJoinPassword falls back to that.
 *
 * @param {string} password
 * @returns {Promise<string>}
 */
async function roomJoinHash(password) {
  return sha256Hex('tcpchat-room-join-v1\n' + password);
}

/**
 * Does this password open an existing room?
 *
 * Legacy rooms (created before the name-first scheme) answer by recomputing
 * their id from the password; every later room stores a verifier and answers by
 * comparing it.
 *
 * @param {{ room: string, joinHash?: string|null }} entry
 * @param {string} password
 * @returns {Promise<boolean>}
 */
async function roomsJoinPassword(entry, password) {
  if (!entry || typeof entry.room !== 'string') return false;
  if (typeof entry.joinHash === 'string' && entry.joinHash !== '') {
    return (await roomJoinHash(password)) === entry.joinHash;
  }
  return (await roomIdFor(password)) === entry.room;
}

/** Is this a password the gate accepts? One field, non-empty, bounded. */
function validRoomPassword(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_PASSWORD_LENGTH;
}

/** Is this an account token? Its prefix is what keeps it out of room routing. */
function isAccountToken(token) {
  return typeof token === 'string' && ACCOUNT_TOKEN_SHAPE.test(token);
}

/**
 * The trimmed account name, or null when it cannot be one.
 *
 * Trimming first means '  Alice  ' and 'Alice' are the same name, and the
 * column's NOCASE collation takes 'alice' the rest of the way. A control
 * character is refused because the name travels in a header and is printed in
 * a chat bubble; 32 characters is a nickname, not a paragraph.
 *
 * @param {unknown} value
 * @returns {string|null}
 */
function accountNameOf(value) {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  if (name.length < 1 || name.length > MAX_ACCOUNT_NAME_LENGTH) return null;
  if (/[\u0000-\u001f\u007f]/.test(name)) return null;
  return name;
}

/**
 * Validate and normalise one room title from a client.
 *
 * A title is a label in somebody's sidebar, so it is optional (a legacy room has
 * none, and joining an existing room does not need one), it is trimmed, and it is
 * short. A control character is refused for the same reason a nickname refuses
 * one: the title is printed as text and travels in JSON. An absent field is not
 * an error here; whether an empty title is acceptable depends on whether the room
 * already exists, which only the caller can tell.
 *
 * @param {unknown} value
 * @returns {{ title: string }|{ error: string }}
 */
function checkedRoomTitle(value) {
  if (value === undefined || value === null) return { title: '' };
  if (typeof value !== 'string') return { error: '房间名称需为 0-40 个字符' };
  const title = value.trim();
  if (title.length > MAX_TITLE_LENGTH) return { error: '房间名称需为 0-40 个字符' };
  if (/[\u0000-\u001f\u007f]/.test(title)) return { error: '房间名称不能包含控制字符' };
  return { title };
}

/**
 * Parse an optional group number from a request.
 *
 * Digits only: the UI may send it as a string or a number, and leading or
 * trailing spaces are forgiven because people copy numbers with whitespace.
 * An absent/empty value is a successful null, so callers can distinguish
 * "not supplied" from a malformed number.
 *
 * @param {unknown} value
 * @returns {{ groupNo: number|null }|{ error: string }}
 */
function checkedGroupNo(value) {
  if (value === undefined || value === null) return { groupNo: null };
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 1 || value > MAX_GROUP_NO) {
      return { error: '群号不正确' };
    }
    return { groupNo: value };
  }
  if (typeof value !== 'string') return { error: '群号不正确' };
  const text = value.trim();
  if (text === '') return { groupNo: null };
  if (!/^\d{1,10}$/.test(text)) return { error: '群号不正确' };
  const parsed = Number(text);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_GROUP_NO) {
    return { error: '群号不正确' };
  }
  return { groupNo: parsed };
}

/**
 * Validate a group announcement.
 *
 * Multi-line text is the point of an announcement, so newlines and tabs are
 * kept; other control characters are refused for the same reason a room title
 * refuses them. Outer whitespace is trimmed and an empty result clears the
 * announcement. There is no character limit here; the request body boundary is
 * the only size guard and lives at the route edge.
 *
 * @param {unknown} value
 * @returns {{ announcement: string }|{ error: string }}
 */
function checkedAnnouncement(value) {
  if (typeof value !== 'string') return { error: '群公告内容不正确' };
  const text = value.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) {
    return { error: '群公告不能包含控制字符' };
  }
  return { announcement: text };
}

/**
 * Attachment names referenced by file embeds in one announcement.
 *
 * The Web client stores a small `/__tcpchat_file__/<base64url JSON>` marker in
 * the Markdown for every embedded file. Only the `p` field matters here: it is
 * the room attachment key whose bytes the announcement still displays. A
 * malformed marker is ignored rather than treated as a delete instruction so a
 * hand-edited announcement can never make cleanup remove arbitrary data.
 *
 * @param {unknown} text
 * @returns {Set<string>}
 */
function announcementEmbeddedFiles(text) {
  const names = new Set();
  for (const match of String(text ?? '').matchAll(/\/__tcpchat_file__\/([A-Za-z0-9_-]+)/g)) {
    try {
      let base64 = match[1].replace(/-/g, '+').replace(/_/g, '/');
      while (base64.length % 4 !== 0) base64 += '=';
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      const meta = JSON.parse(new TextDecoder().decode(bytes));
      const path = meta && typeof meta.p === 'string' ? meta.p : '';
      if (isSafeKey(path)) names.add(path);
    } catch {
      /* not a valid embed marker: nothing to preserve */
    }
  }
  return names;
}

/**
 * The attachment names a message clear has to keep because the group
 * announcement still embeds them. null means the room could not be read, in
 * which case callers must skip cleanup rather than risk deleting those files.
 *
 * @param {Record<string, any>} env
 * @param {string} room
 * @returns {Promise<Set<string>|null>}
 */
async function announcementPreservedFiles(env, room) {
  const entry = await findIndexedRoom(env, room);
  if (entry === undefined) return null;
  if (!entry || typeof entry.announcement !== 'string') return new Set();
  return announcementEmbeddedFiles(entry.announcement);
}

/** Is this an account password? Six characters at least, 200 at most. */
function validAccountPassword(value) {
  return typeof value === 'string'
    && value.length >= MIN_ACCOUNT_PASSWORD_LENGTH
    && value.length <= MAX_PASSWORD_LENGTH;
}

/**
 * Validate one avatar value from a profile write.
 *
 * null and '' both mean "clear it": a client removes an avatar by sending an
 * empty one rather than a separate route. Everything else must be a base64
 * data URL of one of the three image types, under the character ceiling. The
 * value is stored verbatim; it is never fetched, decoded or re-encoded here.
 *
 * @param {unknown} value
 * @returns {{ avatar: string|null }|{ error: string }}
 */
function checkedAvatar(value) {
  if (value === null || value === '') return { avatar: null };
  if (typeof value !== 'string') return { error: '头像格式不正确，请换一张图片' };
  if (value.length > MAX_AVATAR_CHARS) return { error: '头像过大，请换一张更小的图片' };
  if (!AVATAR_DATA_URL.test(value)) return { error: '头像格式不正确，请换一张图片' };
  return { avatar: value };
}

/** Base64 for raw bytes: the form a salt and a password hash are stored in. */
function toBase64(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** Bytes from base64. A malformed stored value throws, and the caller treats that as a failed login. */
function fromBase64(text) {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** A fresh 16-byte salt, base64. One per account, generated when the account is created. */
function randomSalt() {
  return toBase64(crypto.getRandomValues(new Uint8Array(SALT_BYTES)));
}

/**
 * Derive one account's password verifier.
 *
 * The salt is per-account and the output is 32 bytes, so two accounts with the
 * same password store two different verifiers. 100000 rounds is the cost that
 * makes a stolen table expensive to walk; the password itself is never stored,
 * never logged and never leaves this function.
 *
 * @param {string} password
 * @param {string} salt base64
 * @returns {Promise<string>} base64 of the derived 32 bytes
 */
async function hashPassword(password, salt) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    { name: 'PBKDF2' },
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: fromBase64(salt), iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
    key,
    PBKDF2_HASH_BYTES * 8,
  );
  return toBase64(new Uint8Array(bits));
}

/**
 * Compare two byte strings without an early exit.
 *
 * Every byte is visited even after the first difference, so the time taken says
 * nothing about where a wrong password first diverged. The length XOR keeps a
 * length mismatch a mismatch without a branch on it either.
 *
 * @param {Uint8Array} left
 * @param {Uint8Array} right
 * @returns {boolean}
 */
function constantTimeEquals(left, right) {
  let difference = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) difference |= (left[i] ?? 0) ^ (right[i] ?? 0);
  return difference === 0;
}

/**
 * Recompute one password's verifier and compare it to the stored one.
 *
 * @param {string} password
 * @param {string} salt base64
 * @param {string} expected base64 of the stored hash
 * @returns {Promise<boolean>}
 */
async function verifyPassword(password, salt, expected) {
  const actual = fromBase64(await hashPassword(password, salt));
  return constantTimeEquals(actual, fromBase64(expected));
}

/** Bearer token from the Authorization header, or null. */
function bearerToken(request) {
  const header = request.headers.get('Authorization');
  if (!header) return null;
  const match = /^Bearer[ \t]+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

/**
 * The room token a request carries, or null.
 *
 * Every API route normally sends it as `Authorization: Bearer`. The one
 * exception is a browser-native attachment download: clicking 另存为 makes the
 * browser's own downloader perform a plain GET, and a download navigation cannot
 * set an Authorization header. So GET /api/files/<name> also accepts
 * `?token=<room token>`, the same form and for the same reason as the /ws
 * upgrade (see the auth notes in the header comment). HEAD is allowed on that
 * route as well, because an in-page media element or download manager may probe
 * an object without a body. The query form is deliberately accepted on that one
 * read route and nowhere else; every other route keeps requiring the header.
 *
 * @param {Request} request
 * @param {URL} url
 * @returns {string|null}
 */
function roomTokenFor(request, url) {
  const bearer = bearerToken(request);
  if (bearer) return bearer;
  if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname.startsWith('/api/files/')) {
    /* Viewer URLs are stable, token-free URLs: the room token rides in the
       HttpOnly cookie set when the room was opened, so the browser's immutable
       cache can be reused across reloads. The query form remains for native
       downloads, tests and the multi-tab fallback. */
    const query = url.searchParams.get('token');
    if (query) return query;
    const cookie = cookieValue(request.headers.get('Cookie'), FILES_TOKEN_COOKIE_NAME);
    if (cookie) return cookie;
  }
  return null;
}

/**
 * One cookie value from a Cookie header, or null.
 *
 * The value is a session token made of [a-z0-9.], which is cookie-safe exactly as
 * it is, so no percent-decoding is needed; the header is a semicolon-separated
 * list and only the name has to match. A duplicated name answers the first one,
 * which is the browser's own ordering rule.
 *
 * @param {string|null} header
 * @param {string} name
 * @returns {string|null}
 */
function cookieValue(header, name) {
  if (!header) return null;
  for (const part of header.split(';')) {
    const equals = part.indexOf('=');
    if (equals === -1) continue;
    if (part.slice(0, equals).trim() !== name) continue;
    return part.slice(equals + 1).trim();
  }
  return null;
}

/**
 * The Set-Cookie value for one of the server's own session cookies.
 *
 * Every attribute except the lifetime is fixed: Path=/ so the browser sends the
 * cookie on every route, HttpOnly so a script can never read the token, and
 * SameSite=Lax so another origin cannot make a visitor's browser present it.
 * maxAge is the cookie's lifetime in seconds; null makes a browser-session
 * cookie (no Max-Age and no Expires, so a refresh survives it and closing the
 * browser does not), and 0 is the deletion form. Secure is added only when the
 * request arrived over https: a local development server is http, and a Secure
 * cookie would never be stored there anyway.
 *
 * @param {Request} request
 * @param {string} name cookie name
 * @param {string} token raw account token, or '' to clear
 * @param {number|null} maxAge seconds, or null for a browser-session cookie
 * @returns {string}
 */
function sessionCookieHeader(request, name, token, maxAge) {
  const parts = [name + '=' + token, 'Path=/', 'HttpOnly', 'SameSite=Lax'];
  if (maxAge !== null) parts.push('Max-Age=' + maxAge);
  if (new URL(request.url).protocol === 'https:') parts.push('Secure');
  return parts.join('; ');
}

/**
 * The two Set-Cookie values that let attachment viewer URLs stay token-free.
 *
 * The token cookie is scoped to the attachment path (so it is never sent to the
 * API), the room cookie is readable by the page so the client can tell whether
 * the stable URL belongs to the room it is showing. Both are refreshed on every
 * room open/add, which is also a token rotation (the current one wins; another
 * tab falls back to ?token=).
 *
 * @param {Request} request
 * @param {string} token room session token
 * @param {string} room room id
 * @returns {string[]}
 */
function filesCookieHeaders(request, token, room) {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  const maxAge = '; Max-Age=' + FILES_COOKIE_MAX_AGE;
  return [
    FILES_TOKEN_COOKIE_NAME + '=' + token + '; Path=/api/files/; HttpOnly; SameSite=Lax' + maxAge + secure,
    FILES_ROOM_COOKIE_NAME + '=' + room + '; Path=/; SameSite=Lax' + maxAge + secure,
  ];
}

/**
 * JSON answer that also installs the attachment view cookies.
 *
 * @param {object} body
 * @param {Request} request
 * @param {string} token room session token
 * @param {string} room room id
 * @returns {Response}
 */
function jsonWithFilesCookies(body, request, token, room) {
  return withSetCookies(json(body), filesCookieHeaders(request, token, room));
}

/**
 * The Set-Cookie value that installs the admin session, or clears it.
 *
 * @param {Request} request
 * @param {string} token raw account token, or '' to clear
 * @param {number} [maxAge]
 * @returns {string}
 */
function adminCookieHeader(request, token, maxAge = ADMIN_COOKIE_MAX_AGE) {
  return sessionCookieHeader(request, ADMIN_COOKIE_NAME, token, maxAge);
}

/**
 * The Set-Cookie value that installs the keep-signed-in cookie.
 *
 * No Max-Age on purpose: this is a browser-session cookie. A page refresh keeps
 * it and a browser restart does not. Every register and login installs it, so
 * there is no switch to consult and nothing to remember server-side.
 *
 * @param {Request} request
 * @param {string} token raw account token
 * @returns {string}
 */
function keepCookieHeader(request, token) {
  return sessionCookieHeader(request, KEEP_COOKIE_NAME, token, null);
}

/** The deletion form of the keep cookie: empty value, Max-Age=0. */
function clearedKeepCookieHeader(request) {
  return sessionCookieHeader(request, KEEP_COOKIE_NAME, '', 0);
}

/**
 * Copy one response, adding a Set-Cookie header for each of the listed cookies.
 *
 * @param {Response} response
 * @param {string[]} cookies
 * @returns {Response}
 */
function withSetCookies(response, cookies) {
  const headers = new Headers(response.headers);
  for (const cookie of cookies) headers.append('Set-Cookie', cookie);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** Copy one response, adding its one Set-Cookie header. */
function withSetCookie(response, cookie) {
  return withSetCookies(response, [cookie]);
}

/** Copy one response, installing the keep cookie. */
function withKeepCookie(response, request, token) {
  return withSetCookie(response, keepCookieHeader(request, token));
}

/**
 * Copy one response, expiring every cookie a logout must end.
 *
 * A logout ends the account session itself, so both carriers of that session —
 * the admin cookie and the keep cookie — have to go with it; leaving either
 * behind would let the next page load try a token the server has just revoked.
 *
 * @param {Response} response
 * @param {Request} request
 * @returns {Response}
 */
function withLogoutCookies(response, request) {
  return withSetCookies(response, [
    adminCookieHeader(request, '', 0),
    clearedKeepCookieHeader(request),
  ]);
}

/**
 * The register/login answer as the browser should receive it, with the session
 * cookies a successful account implies.
 *
 * The admin cookie is installed only for a dashboard admin — a global admin who
 * is not on DASHBOARD_ADMINS gets none — and any successful login by somebody
 * else clears an admin cookie already in the browser, so switching accounts can
 * never carry a dashboard session over. The keep cookie is installed on every
 * successful register and login, for every account: keeping a page refresh signed
 * in is not a preference any more, so there is no switch to consult. A failed
 * answer carries no ok body and gets no Set-Cookie at all. The object's answer is
 * read as text so the same bytes go out; only the header set changes.
 *
 * @param {Response} response the account object's register/login answer
 * @param {Request} request
 * @param {Record<string, any>} env
 * @returns {Promise<Response>}
 */
async function withLoginCookies(response, request, env) {
  const text = await response.text();
  const headers = new Headers(response.headers);
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    // Not a JSON answer: there is no account to attach a cookie to.
  }
  if (body && body.ok === true && isAccountToken(body.token)) {
    const dashboardAdmin = isDashboardAdmin(env, {
      name: typeof body.name === 'string' ? body.name : '',
      admin: body.admin === true,
    });
    headers.append('Set-Cookie', dashboardAdmin
      ? adminCookieHeader(request, body.token)
      : adminCookieHeader(request, '', 0));
    headers.append('Set-Cookie', keepCookieHeader(request, body.token));
  }
  return new Response(text, { status: response.status, statusText: response.statusText, headers });
}

/**
 * The account names allowed to open the dashboard, from DASHBOARD_ADMINS.
 *
 * The global-admin flag and this list are separate powers. The flag is about
 * chat: a global admin may kick, rename, dissolve or clear any room it can see.
 * The dashboard is the operator surface over every room, so it is restricted to
 * the names here. The variable is comma-separated and trimmed, compared
 * case-insensitively, and an unset or blank value falls back to the seeded
 * admin's name — so a deployment that forgets to configure it still has exactly
 * one working dashboard operator instead of none.
 *
 * @param {Record<string, any>} env
 * @returns {string[]}
 */
function dashboardAdminNames(env) {
  const names = String(env.DASHBOARD_ADMINS ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '');
  return names.length > 0 ? names : [ADMIN_NAME];
}

/**
 * Is this account allowed to open the dashboard?
 *
 * Both halves matter: the account must be a live global admin (the admin flag
 * comes from the account row, checked by the caller) and its name must be on the
 * DASHBOARD_ADMINS list. A global admin nobody listed keeps every in-chat
 * moderation power and loses only the dashboard; a non-admin is refused by the
 * admin half even if its name somehow appears in the list.
 *
 * @param {Record<string, any>} env
 * @param {{ name: string, admin: boolean }|null} account
 * @returns {boolean}
 */
function isDashboardAdmin(env, account) {
  if (!account || account.admin !== true) return false;
  const name = typeof account.name === 'string' ? account.name : '';
  return dashboardAdminNames(env).some((allowed) => sameName(allowed, name));
}

/**
 * The admin account behind the request's cookie, or null.
 *
 * The cookie is only a carrier: the account object still decides whether the
 * token is live and whether the account is an admin, and the name then has to
 * pass the dashboard allowlist — a global admin who is not listed here is
 * treated exactly like nobody, so a stale, hand-set or previously authorized
 * cookie cannot open /admin after the allowlist changes. A transport failure is
 * also null: a dashboard gate must fall closed.
 *
 * @param {Record<string, any>} env
 * @param {Request} request
 * @returns {Promise<{ name: string, admin: boolean }|null>}
 */
async function adminCookieAccount(env, request) {
  const token = cookieValue(request.headers.get('Cookie'), ADMIN_COOKIE_NAME);
  if (!isAccountToken(token)) return null;
  try {
    const account = await verifyAccountSession(env, token);
    if (!isDashboardAdmin(env, account)) return null;
    return account;
  } catch {
    return null;
  }
}

/**
 * Split a session token into its room and its secret.
 *
 * The room prefix is what lets the Worker choose an object without a lookup:
 * roomId is 32 hex characters, then a dot, then 32 random bytes as hex. A
 * string that is not exactly that shape is refused before any object is
 * called, so a junk token cannot even make the Worker dial a room.
 *
 * @param {unknown} token
 * @returns {{ room: string, token: string }|null}
 */
function parseSessionToken(token) {
  if (typeof token !== 'string') return null;
  const match = TOKEN_SHAPE.exec(token);
  if (!match) return null;
  return { room: match[1], token };
}

/** The room's stub. One per request: the object is addressed by name and a stub is cheap. */
function roomStub(env, room) {
  return env.ROOM.get(env.ROOM.idFromName('room:' + room));
}

/** The account object's stub. Accounts are global, so there is exactly one. */
function authStub(env) {
  return env.ROOM.get(env.ROOM.idFromName(AUTH_INSTANCE));
}

/** The room index object's stub. The index is global, so there is exactly one. */
function indexStub(env) {
  return env.ROOM.get(env.ROOM.idFromName(INDEX_INSTANCE));
}

/**
 * Is this exactly a room id?
 *
 * This is the check every room name from a client or from the index has to pass
 * before it can become a Durable Object name. The shape leaves no room for
 * 'auth', 'index', a slash or a different length, so those values can never be
 * used to address an object.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
function isRoomId(value) {
  return typeof value === 'string' && ROOM_ID_SHAPE.test(value);
}

/**
 * Are two account names the same account?
 *
 * Account names are NOCASE everywhere else — the accounts table, the room list
 * and the session name all treat 'Alice' and 'alice' as one account — so a
 * comparison in Worker code has to do the same or a member could be "removed"
 * while a row for the other casing stays behind. Names are ASCII-ish nicknames,
 * so a plain lowercase compare is enough and never depends on the server locale.
 *
 * @param {unknown} left
 * @param {unknown} right
 * @returns {boolean}
 */
function sameName(left, right) {
  return typeof left === 'string' && typeof right === 'string'
    && left.toLowerCase() === right.toLowerCase();
}

/* ------------------------------------------------------------------ */
/* seewo_ environment restriction                                      */
/* ------------------------------------------------------------------ */

/** Accounts whose names start with this prefix are classroom devices only. */
const SEEWO_PREFIX = 'seewo_';

/** The physical screen sizes the classroom devices report (W×H, either orientation). */
const SEEWO_SCREENS = [
  [3840, 2160],
  [2880, 1920],
];

/**
 * One message for every refused environment.
 *
 * Deliberately says nothing about the individual conditions: an account holder
 * typed a password into a device that is not the classroom machine, and the
 * exact Windows/browser/touch/screen rules are deployment policy rather than
 * something the login form should teach. The rules stay in this file and the
 * README for whoever operates the deployment.
 */
const SEEWO_BLOCK_MESSAGE = '当前环境不能登录该账号';

/**
 * Check the environment for an account that needs the seewo_ restriction.
 *
 * The rules are enforced server-side from headers (UA) plus the device facts
 * the client reports. The device payload is untrusted — a custom client can
 * forge screen size and touch — but this is a deployment policy rather than an
 * authentication boundary, and there is no network/IP component any more.
 *
 * @param {Request} request
 * @param {string} name account name
 * @param {unknown} device client-reported { touch, dpr, screen:{width,height}, platform }
 * @returns {string|null} a refusal message, or null when allowed
 */
function seewoDeviceProblem(request, name, device) {
  if (typeof name !== 'string' || !name.toLowerCase().startsWith(SEEWO_PREFIX)) return null;
  const ua = String(request.headers.get('User-Agent') || '');
  if (!/Windows NT 10\.0/.test(ua)) return SEEWO_BLOCK_MESSAGE;
  const chrome = /Chrome\//.test(ua) && !/Edg\//.test(ua) && !/OPR\//.test(ua) && !/Firefox\//.test(ua);
  if (!chrome || /Android|iPhone|iPad|Mobile/i.test(ua)) return SEEWO_BLOCK_MESSAGE;
  const facts = device && typeof device === 'object' && !Array.isArray(device) ? device : null;
  if (!facts || facts.touch !== true) return SEEWO_BLOCK_MESSAGE;
  const screen = facts.screen && typeof facts.screen === 'object' ? facts.screen : null;
  const dpr = Number(facts.dpr);
  const width = Number(screen && screen.width);
  const height = Number(screen && screen.height);
  if (!Number.isFinite(dpr) || dpr <= 0 || !Number.isFinite(width) || !Number.isFinite(height)) {
    return SEEWO_BLOCK_MESSAGE;
  }
  // CSS pixels × devicePixelRatio reconstructs the physical panel. Allow both
  // orientations and a ±2 px rounding tolerance.
  const physicalWidth = Math.round(width * dpr);
  const physicalHeight = Math.round(height * dpr);
  const matchesScreen = SEEWO_SCREENS.some(([needWidth, needHeight]) => {
    const direct = Math.abs(physicalWidth - needWidth) <= 2 && Math.abs(physicalHeight - needHeight) <= 2;
    const swapped = Math.abs(physicalWidth - needHeight) <= 2 && Math.abs(physicalHeight - needWidth) <= 2;
    return direct || swapped;
  });
  if (!matchesScreen) return SEEWO_BLOCK_MESSAGE;
  return null;
}

/**
 * The owner of an indexed room, or null when it has none.
 *
 * Ownership is not an account flag: it is the index row's creator, so a room
 * created by an account that later leaves still belongs to it. A room indexed
 * before creators existed has no creator, and therefore no owner — only a
 * global admin may manage it.
 *
 * @param {Record<string, any>|null|undefined} entry
 * @returns {string|null}
 */
function ownerNameOf(entry) {
  if (!entry || typeof entry.creator !== 'string' || entry.creator === '') return null;
  return entry.creator;
}

/**
 * Is this account name the owner of this indexed room?
 *
 * @param {Record<string, any>|null|undefined} entry
 * @param {unknown} name
 * @returns {boolean}
 */
function isRoomOwner(entry, name) {
  const owner = ownerNameOf(entry);
  return owner !== null && sameName(owner, name);
}

/** Is this indexed row a private one-to-one room? */
function isDmEntry(entry) {
  return Boolean(entry) && entry.kind === 'dm';
}

/**
 * The other participant of a direct room, or '' when this name is not one of
 * its two participants. The index stores both canonical names, and membership
 * is checked separately before an open; this helper is the second guard that
 * keeps the title and peer derived only from the caller's own conversation.
 *
 * @param {Record<string, any>|null|undefined} entry
 * @param {unknown} name
 * @returns {string}
 */
function dmPeerOf(entry, name) {
  if (!isDmEntry(entry)) return '';
  const a = typeof entry.dmA === 'string' ? entry.dmA : '';
  const b = typeof entry.dmB === 'string' ? entry.dmB : '';
  if (a === '' || b === '' || sameName(a, b)) return '';
  if (sameName(a, name)) return b;
  if (sameName(b, name)) return a;
  return '';
}

/** May this identity moderate the room: a global admin or the room's owner. */
function canModerate(identity) {
  return Boolean(identity) && (identity.admin === true || identity.owner === true);
}

/**
 * POST one internal JSON body to one room.
 *
 * These paths are the object's private side: the public route table never
 * forwards /auth/*, and the object has no address of its own.
 *
 * @param {Record<string, any>} env
 * @param {string} room
 * @param {string} path
 * @param {object} body
 * @returns {Promise<Response>}
 */
async function callRoom(env, room, path, body) {
  return roomStub(env, room).fetch(
    new Request('https://room.internal' + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
}

/**
 * POST one internal JSON body to the account object.
 *
 * The account routes are private for the same reason the room ones are: the
 * object has no public address, and the public route table never forwards
 * /auth/*. Only the Worker calls these.
 *
 * @param {Record<string, any>} env
 * @param {string} path
 * @param {object} body
 * @returns {Promise<Response>}
 */
async function callAuth(env, path, body) {
  return authStub(env).fetch(
    new Request('https://auth.internal' + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
}

/**
 * POST one internal JSON body to the room index.
 *
 * The index is a single object addressed by a constant, not by a room id. The
 * only paths it accepts are under /index; room open writes there, the admin
 * dashboard reads and removes there, and the public route table never forwards
 * /index/*. The call wakes the object if it is hibernating, which is why the
 * room-open path does not assume the index is already awake.
 *
 * @param {Record<string, any>} env
 * @param {string} path
 * @param {object} body
 * @returns {Promise<Response>}
 */
async function callIndex(env, path, body) {
  return indexStub(env).fetch(
    new Request('https://index.internal' + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  );
}

/**
 * GET one private object path.
 *
 * Only the Worker's admin routes call these: /internal/* on a room and /index/*
 * on the index. Neither is reachable from the public surface, and a Durable
 * Object has no public address of its own. A GET is used because these reads
 * carry their arguments in the query string and change nothing.
 *
 * @param {any} stub
 * @param {string} path
 * @returns {Promise<Response>}
 */
async function getInternal(stub, path) {
  return stub.fetch(new Request('https://object.internal' + path, { method: 'GET' }));
}

/**
 * The JSON object one internal object reply carries, or null.
 *
 * The object is ours and answers JSON, but a failed call or a damaged reply is
 * still "no answer": the admin route turns that into a 500 instead of throwing
 * a stack trace at the dashboard.
 *
 * @param {Response} response
 * @returns {Promise<Record<string, any>|null>}
 */
async function readInternalJson(response) {
  if (!response.ok) return null;
  try {
    const body = await response.json();
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch {
    // Fall through to the null the caller treats as a failed read.
  }
  return null;
}

/**
 * The original request with the authenticated identity attached.
 *
 * The identity is carried in private headers the Worker overwrites, so a client
 * that sends X-TcpChat-User — or an owner flag — itself does not get to keep it.
 * The name is percent-encoded because header values are bytes and a name is
 * UTF-8. The room header is how the object knows which R2 key prefix belongs to
 * it; it, too, is always overwritten here, never read from the client. The owner
 * flag is what lets the object allow moderation without a second index lookup.
 *
 * @param {Request} request
 * @param {{ name: string, admin: boolean, owner: boolean, room: string }} identity
 * @returns {Request}
 */
function withIdentity(request, identity) {
  const headers = new Headers(request.headers);
  headers.set(USER_HEADER, encodeURIComponent(identity.name));
  headers.set(ADMIN_HEADER, identity.admin ? '1' : '0');
  headers.set(OWNER_HEADER, identity.owner ? '1' : '0');
  headers.set(ROOM_ID_HEADER, identity.room);
  return new Request(request, { headers });
}

/**
 * Read the identity the Worker attached, or null when it did not.
 *
 * @param {Request} request
 * @returns {{ name: string, admin: boolean, owner: boolean, room: string }|null}
 */
function identityOf(request) {
  const encoded = request.headers.get(USER_HEADER);
  if (!encoded) return null;
  let name;
  try {
    name = decodeURIComponent(encoded);
  } catch {
    return null;
  }
  if (!name) return null;
  return {
    name,
    admin: request.headers.get(ADMIN_HEADER) === '1',
    owner: request.headers.get(OWNER_HEADER) === '1',
    room: request.headers.get(ROOM_ID_HEADER) || '',
  };
}

/**
 * The identity remembered on one socket at upgrade time.
 *
 * serializeAttachment survives hibernation, which is why it is used instead of
 * a field on the object: the object can be evicted between two frames while
 * the socket stays attached, and the next send still has to be attributed. The
 * room travels with it so an attachment this socket deletes has the same R2
 * prefix its upload used. owner travels with it for the same reason: a delete
 * frame is checked against the same permission the HTTP route applies.
 *
 * @param {WebSocket} ws
 * @returns {{ name: string, admin: boolean, owner: boolean, room: string }|null}
 */
function socketIdentity(ws) {
  let value = null;
  try {
    value = ws.deserializeAttachment();
  } catch {
    return null;
  }
  if (!value || typeof value.name !== 'string' || value.name === '') return null;
  return {
    name: value.name,
    admin: value.admin === true,
    owner: value.owner === true,
    room: typeof value.room === 'string' ? value.room : '',
  };
}

/**
 * Ask the room named by a bearer token who the token belongs to.
 *
 * The room prefix is parsed here, then that one object is asked. The token
 * itself is sent because the object is the only holder of the hashes; the
 * request is Worker-to-object and never reaches a public address. A missing,
 * expired, malformed or unknown token answers null, never an exception. The
 * owner flag is the one stored on the session when it was created; a session
 * row from before ownership existed answers owner:false, as every room did.
 *
 * @param {Record<string, any>} env
 * @param {string|null} token
 * @returns {Promise<{ name: string, admin: boolean, owner: boolean, room: string }|null>}
 */
async function verifySession(env, token) {
  const parsed = parseSessionToken(token);
  if (!parsed) return null;
  const response = await callRoom(env, parsed.room, '/auth/verify', { token: parsed.token });
  if (!response.ok) return null;
  let body = null;
  try {
    body = await response.json();
  } catch {
    return null;
  }
  if (!body || body.ok !== true || typeof body.name !== 'string') return null;
  return {
    name: body.name,
    admin: body.admin === true,
    owner: body.owner === true,
    room: parsed.room,
  };
}

/**
 * Ask the account object who an account token belongs to.
 *
 * The shape is checked before any object is dialled, so a room token — or junk
 * — never reaches the account instance. The object remains the only holder of
 * the session hashes; this function only carries the answer back. keepSignedIn
 * is always true now: staying signed in across a refresh is the behaviour for
 * every account, not a per-account preference.
 *
 * @param {Record<string, any>} env
 * @param {string|null} token
 * @returns {Promise<{ name: string, admin: boolean, keepSignedIn: boolean }|null>}
 */
async function verifyAccountSession(env, token) {
  if (!isAccountToken(token)) return null;
  const response = await callAuth(env, '/auth/account/verify', { token });
  if (!response.ok) return null;
  let body = null;
  try {
    body = await response.json();
  } catch {
    return null;
  }
  if (!body || body.ok !== true || typeof body.name !== 'string') return null;
  return {
    name: body.name,
    admin: body.admin === true,
    keepSignedIn: body.keepSignedIn === true,
  };
}

/**
 * A new session for one room, and the hash the object will store in its place.
 *
 * The client gets the token exactly once; the row holds only SHA-256(token), so
 * a copy of the database — a backup, a log, a support dump — cannot be replayed
 * as a login. The token starts with the room id because that is how every later
 * request finds this object again without a global index. owner is a snapshot
 * of the room's creator at open time, exactly like admin: a room session keeps
 * the moderation power it was issued with, even if the index changes later.
 *
 * @param {Record<string, any>} env
 * @param {string} room
 * @param {string} name identity name for this session
 * @param {boolean} admin
 * @param {boolean} owner
 * @returns {Promise<string>} the token to hand to the client
 */
async function createSession(env, room, name, admin, owner) {
  const token = room + '.' + randomToken();
  const now = new Date();
  const response = await callRoom(env, room, '/auth/session', {
    tokenHash: await sha256Hex(token),
    name,
    admin,
    owner,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + SESSION_TTL_MS).toISOString(),
  });
  if (!response.ok) throw new Error('could not create a session');
  return token;
}

/**
 * Create the room session and read the newest page of its log in one call.
 *
 * Opening a room used to be two browser round trips — this route and then
 * GET /api/state — even though both end up in the same room object. The object
 * can answer both from one request, so the page rides back with the session and
 * the client can draw the room immediately. The page is read in the same
 * synchronous step as the session insert, and the socket's ?after= seed covers
 * anything newer that arrives before the upgrade.
 *
 * `seeded` is false when the object answered something malformed; the client
 * then falls back to its ordinary /api/state fetch rather than showing nothing.
 *
 * @param {Record<string, any>} env
 * @param {string} room
 * @param {string} name
 * @param {boolean} admin
 * @param {boolean} owner
 * @param {number} limit
 * @returns {Promise<{ token: string, messages: object[], hasMore: boolean, serverTime: string, seeded: boolean }>}
 */
async function createSessionWithState(env, room, name, admin, owner, limit) {
  const token = room + '.' + randomToken();
  const now = new Date();
  const response = await callRoom(env, room, '/auth/session', {
    tokenHash: await sha256Hex(token),
    name,
    admin,
    owner,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + SESSION_TTL_MS).toISOString(),
    includeState: true,
    stateLimit: limit,
  });
  if (!response.ok) throw new Error('could not create a session');
  const state = await readInternalJson(response);
  if (!state || !Array.isArray(state.messages)) {
    return {
      token,
      messages: [],
      hasMore: false,
      serverTime: now.toISOString(),
      seeded: false,
      historyGated: false,
      hiddenCount: 0,
    };
  }
  return {
    token,
    messages: state.messages,
    hasMore: state.hasMore === true,
    serverTime: typeof state.serverTime === 'string' ? state.serverTime : now.toISOString(),
    seeded: true,
    historyGated: state.historyGated === true,
    hiddenCount:
      Number.isSafeInteger(state.hiddenCount) && Number(state.hiddenCount) > 0 ? Number(state.hiddenCount) : 0,
  };
}

/**
 * Write the history watermark for a newly created room membership.
 *
 * The room object owns the log, so it owns the seq; this call is what turns
 * "joined now" into "may read messages with seq > this". Must succeed before a
 * gated member gets a token, otherwise a failed stamp would leave the joiner
 * with full history (a silent privacy hole) instead of an error.
 *
 * @param {Record<string, any>} env
 * @param {string} room
 * @param {string} name
 * @returns {Promise<boolean>}
 */
async function stampRoomJoin(env, room, name) {
  try {
    const response = await callRoom(env, room, '/internal/join', {
      name,
      joinedAt: new Date().toISOString(),
    });
    if (!response.ok) return false;
    const body = await readInternalJson(response);
    return Boolean(body && body.ok === true);
  } catch {
    return false;
  }
}

/** Drop one session by its hash. A token already gone is not an error. */
async function deleteSession(env, room, token) {
  await callRoom(env, room, '/auth/logout', { tokenHash: await sha256Hex(token) });
}

/**
 * Record one successful room open in the index object.
 *
 * The index is a separate instance, so room open cannot assume it is awake:
 * calling /index/seen wakes it and performs the whole upsert there. The room
 * session already exists by the time this runs, so an index hiccup is logged
 * and does not turn a token the client is waiting for into an error; the room
 * simply misses the dashboard until its next open.
 *
 * @param {Record<string, any>} env
 * @param {string} room
 * @returns {Promise<void>}
 */
async function recordRoomOpened(env, room) {
  try {
    const response = await callIndex(env, '/index/seen', { room, at: new Date().toISOString() });
    if (!response.ok) console.error('room index write failed for ' + room + ': ' + response.status);
  } catch (err) {
    console.error('room index write failed for ' + room + ': ' + (err && err.message ? err.message : String(err)));
  }
}

// ---------------------------------------------------------------------------
// Worker
// ---------------------------------------------------------------------------

/** The public Turnstile site key, or '' when the deployment has not configured one. */
function turnstileSiteKey(env) {
  return typeof env.TURNSTILE_SITE_KEY === 'string' ? env.TURNSTILE_SITE_KEY.trim() : '';
}

/** The Turnstile secret, or '' when unset: unset explicitly means "do not challenge". */
function turnstileSecret(env) {
  return typeof env.TURNSTILE_SECRET_KEY === 'string' ? env.TURNSTILE_SECRET_KEY.trim() : '';
}

/**
 * Whether the human-verification feature is switched on for this deployment.
 *
 * `TURNSTILE_ENABLED` is the deployment's on/off switch for the whole feature.
 * Absent, null or blank keeps the historical behaviour (on once the site key
 * and secret are configured); an explicit false-y value ("false", "0", "off",
 * "no", case-insensitive) turns the challenge off everywhere while the entire
 * Turnstile implementation and configuration stay in the code, so restoring it
 * is only a matter of setting this variable back to "true" and redeploying.
 *
 * @param {Record<string, any>} env
 * @returns {boolean}
 */
function turnstileEnabled(env) {
  const raw = env.TURNSTILE_ENABLED;
  if (raw === undefined || raw === null || String(raw).trim() === '') return true;
  return !/^(0|false|off|no)$/i.test(String(raw).trim());
}

/**
 * The site key the browser may be told about, or '' when it must not render one.
 *
 * The key and the secret are one deployment pair, so the public config publishes
 * the key only when both halves are configured. A site key without a secret is
 * exactly what a local `wrangler dev` inherits from wrangler.toml while the
 * secret lives in the deployment's secret store: rendering a widget whose answer
 * the server never checks would block logins with a challenge it cannot pass
 * (the production widget only solves on its own domain), so the browser must be
 * told there is no widget. The reverse — a secret with no site key — still
 * enforces verification on the server; that is a closed, misconfigured
 * deployment, and the README says so.
 *
 * @param {Record<string, any>} env
 * @returns {string}
 */
function publicTurnstileSiteKey(env) {
  /* A deployment with human verification switched off never renders a widget,
     even though the site key and the production secret are still configured. */
  if (!turnstileEnabled(env)) return '';
  const siteKey = turnstileSiteKey(env);
  if (siteKey === '') return '';
  return turnstileSecret(env) === '' ? '' : siteKey;
}

/**
 * The client IP Cloudflare put on the request, or '' when there is none.
 *
 * `CF-Connecting-IP` is Cloudflare's authoritative answer and is what the
 * Turnstile siteverify call already forwards as `remoteip`. `X-Forwarded-For`
 * is only a fallback for a direct (non-Cloudflare) origin.
 */
function clientIp(request) {
  const cf = request.headers.get('CF-Connecting-IP');
  if (cf && cf.trim() !== '') return cf.trim();
  const xff = request.headers.get('X-Forwarded-For');
  if (xff && xff.trim() !== '') return xff.split(',')[0].trim();
  return '';
}

/** IPv4 address as a 32-bit unsigned integer, or NaN when it is not IPv4. */
function ipv4ToUint(ip) {
  const parts = String(ip).split('.');
  if (parts.length !== 4) return NaN;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return NaN;
    const n = Number(part);
    if (n < 0 || n > 255) return NaN;
    value = ((value << 8) | n) >>> 0;
  }
  return value;
}

/** True when one IP matches one skip entry (exact IP or an IPv4 CIDR). */
function ipMatchesSkip(ip, entry) {
  const value = String(entry).trim();
  if (value === '') return false;
  if (value === ip) return true;
  const slash = value.indexOf('/');
  if (slash === -1) return false;
  const [net, bitsRaw] = value.split('/');
  const bits = Number(bitsRaw);
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  const ipNum = ipv4ToUint(ip);
  const netNum = ipv4ToUint(net);
  if (Number.isNaN(ipNum) || Number.isNaN(netNum)) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (ipNum & mask) === (netNum & mask);
}

/**
 * Is this request from one of the IPs in `TURNSTILE_SKIP_IPS`?
 *
 * The owner's own machine (or a CIDR they control) can be exempted from every
 * Turnstile check. An empty or unset list exempts nobody.
 */
function isTurnstileSkippedIp(env, request) {
  const ip = clientIp(request);
  if (ip === '') return false;
  const raw = String(env.TURNSTILE_SKIP_IPS ?? '');
  const entries = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
  return entries.some((entry) => ipMatchesSkip(ip, entry));
}

/** The message both sides sign: one version tag and the expiry seconds. */
function humanCookieMacText(expires) {
  return HUMAN_COOKIE_VERSION + '|' + expires;
}

/** HMAC-SHA256 of one expiry, keyed by this deployment's Turnstile secret. */
async function humanCookieMac(env, expires) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(turnstileSecret(env)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode(humanCookieMacText(expires)),
  );
  return toHex(new Uint8Array(signature));
}

/**
 * The Set-Cookie value that installs a fresh human-proof cookie.
 *
 * Same attributes as the other server cookies: HttpOnly, SameSite=Lax, path / and
 * Secure on https. Max-Age is the short window documented on
 * HUMAN_COOKIE_MAX_AGE, so the browser drops it even if the server never sees it
 * again.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @returns {Promise<string>}
 */
async function humanCookieHeader(request, env) {
  const expires = Math.floor(Date.now() / 1000) + HUMAN_COOKIE_MAX_AGE;
  const parts = [
    HUMAN_COOKIE_NAME + '=' + expires + '.' + (await humanCookieMac(env, expires)),
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=' + HUMAN_COOKIE_MAX_AGE,
  ];
  if (new URL(request.url).protocol === 'https:') parts.push('Secure');
  return parts.join('; ');
}

/** Lowercase hex to bytes, or null when the text is not lowercase hex. */
function fromHex(text) {
  if (typeof text !== 'string' || text.length === 0 || text.length % 2 !== 0) return null;
  if (!/^[0-9a-f]+$/.test(text)) return null;
  const bytes = new Uint8Array(text.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(text.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

/**
 * Is this request carrying a live, correctly signed human-proof cookie?
 *
 * A missing cookie, an expiry in the past (or implausibly far in the future), a
 * malformed value and a wrong signature all answer false; only a request that
 * itself solved a challenge can mint the cookie, so the only thing being trusted
 * here is this deployment's own signature.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @returns {Promise<boolean>}
 */
async function humanCookieValid(request, env) {
  if (!turnstileEnabled(env)) return false;
  if (turnstileSecret(env) === '') return false;
  const raw = cookieValue(request.headers.get('Cookie'), HUMAN_COOKIE_NAME);
  if (!raw) return false;
  const dot = raw.indexOf('.');
  if (dot <= 0) return false;
  const expires = Number(raw.slice(0, dot));
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isInteger(expires) || expires <= now) return false;
  if (expires > now + HUMAN_COOKIE_MAX_AGE + 60) return false;
  const given = fromHex(raw.slice(dot + 1));
  if (!given) return false;
  let expected;
  try {
    expected = fromHex(await humanCookieMac(env, expires));
  } catch {
    return false;
  }
  if (!expected) return false;
  return constantTimeEquals(given, expected);
}

/**
 * Attach the human-proof cookie to one auth answer when the request solved a
 * fresh challenge.
 *
 * It is attached to refused credential answers too — a wrong password, a taken
 * nickname, a rate-limit answer — because the human check is exactly what passed
 * there; only the account step failed. That is the point: the next attempt must
 * not ask for a second challenge. A skipped IP and an unconfigured secret never
 * mint the cookie, and neither does a reused cookie (fresh === false).
 *
 * @param {Response} response
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {{ ok: true, skipped: boolean, fresh?: boolean }|null} turnstile
 * @returns {Promise<Response>}
 */
async function withHumanProof(response, request, env, turnstile) {
  if (!turnstile || turnstile.fresh !== true) return response;
  try {
    return withSetCookie(response, await humanCookieHeader(request, env));
  } catch {
    return response;
  }
}

/**
 * Verify one Turnstile token with Cloudflare's siteverify endpoint.
 *
 * The server is the authority, not the widget: the browser proves it solved a
 * challenge and this function decides whether the proof is real. The token is
 * never logged, and the secret only ever goes into the form body.
 *
 * A deployment with no secret configured is explicitly open. That is what keeps
 * local development and the existing regression suites unchanged, and it is a
 * deployment decision (the Lead sets the secret with `wrangler secret put`) rather
 * than a silent fallback: once the secret exists, register and login are closed
 * until Turnstile passes.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {unknown} token
 * @param {string} expectedAction the action the widget was rendered with
 * @returns {Promise<{ ok: true, skipped: boolean, fresh?: boolean }|{ ok: false, status: number, error: string }>}
 */
async function verifyTurnstile(request, env, token, expectedAction = 'login') {
  /*
   * The deployment's explicit off switch: no token is required and no
   * human-proof cookie is minted (fresh:false), so stale proofs cannot outlive
   * the switch. When a secret is still configured the per-IP/per-name auth
   * throttle keeps running (skipped:false), so turning the challenge off does
   * not also remove brute-force limits on the real site. Locally (no secret)
   * the result stays skipped, exactly as it was before the switch existed.
   */
  if (!turnstileEnabled(env)) {
    return turnstileSecret(env) === ''
      ? { ok: true, skipped: true }
      : { ok: true, skipped: false, fresh: false };
  }
  const secret = turnstileSecret(env);
  if (secret === '') {
    /*
     * No secret means "challenge off" for local development and the suites.
     * A deployment that names its hostnames is the real site, though, and there
     * the same state is a broken auth gate, not an intentional dev server: fail
     * closed instead of letting every anonymous request through. Local requests
     * are recognised the same way the https upgrade recognises them.
     */
    if (turnstileHostnames(env).length > 0 && !isLocalRequest(request, new URL(request.url))) {
      console.error('turnstile is required on this hostname but TURNSTILE_SECRET_KEY is not set');
      return { ok: false, status: 503, error: '人机验证未配置，暂时无法登录' };
    }
    return { ok: true, skipped: true };
  }
  // An explicitly configured IP (or CIDR) is exempt from every challenge, so
  // the owner's own machine is never asked to prove it is a person.
  if (isTurnstileSkippedIp(env, request)) return { ok: true, skipped: true };
  /*
   * A browser that solved a challenge on this deployment in the last few
   * minutes already carries the server's own signed proof. Accept it in place
   * of the (single-use) token so a failed password or a taken nickname does not
   * turn one human check into two. This is not "skipped": the per-IP/per-name
   * throttle below still runs, so the cookie only replaces the challenge, never
   * the rate limit.
   */
  if (await humanCookieValid(request, env)) return { ok: true, skipped: false, fresh: false };
  // The token comes from a client body, so it is bounded and string-checked before
  // it is sent anywhere: a missing, blank, huge or non-string value is a failed
  // challenge, not a network call.
  if (typeof token !== 'string' || token.trim() === '' || token.trim().length > MAX_TURNSTILE_TOKEN_LENGTH) {
    return { ok: false, status: 400, error: '请完成人机验证' };
  }
  const form = new URLSearchParams();
  form.set('secret', secret);
  form.set('response', token.trim());
  const remoteip = request.headers.get('CF-Connecting-IP');
  if (typeof remoteip === 'string' && remoteip !== '') form.set('remoteip', remoteip);

  let response;
  try {
    response = await fetch(TURNSTILE_VERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form,
      signal: AbortSignal.timeout(TURNSTILE_TIMEOUT_MS),
    });
  } catch (err) {
    // Network failure, DNS failure, or the 5 s abort. The error object never
    // carries the secret, and the token is deliberately not logged.
    console.error('turnstile siteverify request failed: ' + (err && err.message ? err.message : String(err)));
    return { ok: false, status: 503, error: '人机验证服务暂时不可用，请重试' };
  }

  let outcome = null;
  try {
    outcome = await response.json();
  } catch {
    outcome = null;
  }
  if (!outcome || typeof outcome !== 'object') {
    console.error('turnstile siteverify returned an unreadable answer');
    return { ok: false, status: 503, error: '人机验证服务暂时不可用，请重试' };
  }
  if (outcome.success !== true) {
    // Cloudflare's error-codes say why (invalid-input-secret, timeout-or-duplicate,
    // hostname-mismatch, ...); they are useful in logs and carry no secret.
    const codes = Array.isArray(outcome['error-codes'])
      ? outcome['error-codes'].join(', ')
      : 'none';
    console.error('turnstile verification failed: ' + codes);
    return { ok: false, status: 403, error: '人机验证失败，请重试' };
  }

  /*
   * A token is only a proof that *some* visitor of *some* hostname solved *some*
   * challenge for this widget. When the deployment names its own hostnames,
   * every one of those facts is checked, so a token minted for another host or
   * for a different action cannot be replayed here, and a stale answer cannot
   * be kept for later. Test keys skip this block (they cannot produce real
   * hostnames) — see isTurnstileTestSecret.
   */
  if (strictTurnstile(env)) {
    const hostname = typeof outcome.hostname === 'string' ? outcome.hostname.toLowerCase() : '';
    const allowedHosts = turnstileHostnames(env);
    if (!allowedHosts.includes(hostname)) {
      console.error('turnstile hostname mismatch: ' + (hostname || '(none)'));
      return { ok: false, status: 403, error: '人机验证失败，请重试' };
    }
    const action = typeof outcome.action === 'string' ? outcome.action : '';
    if (expectedAction !== '' && action !== expectedAction) {
      console.error('turnstile action mismatch: ' + (action || '(none)'));
      return { ok: false, status: 403, error: '人机验证失败，请重试' };
    }
    const challengeTs = Date.parse(typeof outcome.challenge_ts === 'string' ? outcome.challenge_ts : '');
    const age = Date.now() - challengeTs;
    if (!Number.isFinite(challengeTs) || age > TURNSTILE_MAX_AGE_MS || age < -60000) {
      console.error('turnstile challenge timestamp out of range');
      return { ok: false, status: 403, error: '人机验证失败，请重试' };
    }
  }
  return { ok: true, skipped: false, fresh: true };
}

/**
 * Per-IP and per-name limits on account entry after a challenge was solved.
 *
 * A CAPTCHA is not an authentication factor: it raises the cost of automation,
 * and a solving service or a real person can always produce a token. What this
 * closes is the next step — one solved challenge per attempt is not allowed to
 * turn into unlimited registrations or password guesses. A bucket is a fixed
 * window held by the account object (the only serialisable counter this
 * deployment has), so concurrent attempts cannot race past the limit.
 *
 * Only a request that actually passed siteverify is counted. A deployment with
 * no secret, or a caller on TURNSTILE_SKIP_IPS, is not throttled: that is the
 * owner's own machine and the local regression suites. If the account object
 * cannot answer, the attempt is allowed: Turnstile already gated it, and an
 * internal hiccup must not lock every account out.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {'login'|'register'} kind
 * @param {string} name the validated account name
 * @param {{ ok: boolean, skipped?: boolean }} turnstile the siteverify result
 * @returns {Promise<Response|null>} a 429 response when limited, else null
 */
async function authThrottle(request, env, kind, name, turnstile) {
  if (!turnstile || turnstile.skipped === true) return null;

  const now = Date.now();
  const ip = clientIp(request) || 'unknown';
  const salt = turnstileSecret(env);
  const ipHash = await sha256Hex(ip + '|tcpchat-auth-throttle|' + salt);
  const account = name.toLowerCase();
  const buckets = kind === 'register'
    ? [
        // Generous enough for a class or office behind one NAT, still a hard
        // ceiling on a single-IP signup farm.
        { key: 'ip:' + ipHash, limit: 20, windowMs: 10 * 60 * 1000 },
        { key: 'name:' + account + ':register', limit: 5, windowMs: 10 * 60 * 1000 },
      ]
    : [
        // A shared NAT can log a whole office in; one account cannot be guessed
        // at more than ten times a minute even when every attempt has passed a
        // challenge.
        { key: 'ip:' + ipHash, limit: 60, windowMs: 60 * 1000 },
        { key: 'name:' + account + ':login', limit: 10, windowMs: 60 * 1000 },
      ];

  let answer = null;
  try {
    answer = await readInternalJson(await callAuth(env, '/auth/account/throttle', {
      buckets,
      at: now,
    }));
  } catch {
    answer = null;
  }
  if (!answer || answer.ok !== true || answer.allowed === true) return null;

  const retryMs = Number.isSafeInteger(answer.retryAfterMs) && answer.retryAfterMs > 0
    ? answer.retryAfterMs
    : 60000;
  const seconds = Math.max(1, Math.ceil(retryMs / 1000));
  return fail('尝试过于频繁，请 ' + seconds + ' 秒后再试', 429);
}

/** Hostnames that must keep working over http: local development and the suites. */
const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function isLocalHostname(hostname) {
  const value = String(hostname || '').toLowerCase();
  return LOCAL_HOSTNAMES.has(value) || value.endsWith('.localhost');
}

/**
 * Is this a local development request that must not be upgraded?
 *
 * `wrangler dev` serves the configured route, so request.url can carry the
 * public hostname even though the connection is loopback. The Host header still
 * names the local server, and Cloudflare stamps every production request with
 * CF-Ray / CF-Connecting-IP; a request with neither is a direct workerd call,
 * which only development makes.
 *
 * @param {Request} request
 * @param {URL} url
 * @returns {boolean}
 */
function isLocalRequest(request, url) {
  if (isLocalHostname(url.hostname)) return true;
  const host = String(request.headers.get('Host') || '').toLowerCase();
  if (host !== '' && isLocalHostname(host.replace(/:\d+$/, '').replace(/^\[|\]$/g, ''))) return true;
  // wrangler dev rewrites the URL to the configured route but reports the
  // loopback address as CF-Connecting-IP and leaves out CF-Ray (which Cloudflare
  // always stamps in production).
  const cfRay = request.headers.get('CF-Ray');
  const cfIp = String(request.headers.get('CF-Connecting-IP') || '').trim();
  if (!cfRay && (cfIp === '' || isLocalHostname(cfIp))) return true;
  return false;
}

/**
 * Send every public http request to https before it reaches the API.
 *
 * The login form posts a password and the widget's token, and the session
 * cookies and the challenge only mean anything on a secure origin. A plain-http
 * visit is not a browser error to be handled later: it is a downgrade, and on a
 * hostile network it is where a page — and the CAPTCHA on it — can be rewritten
 * in flight. 308 keeps the method and body, so a POST retries on https.
 *
 * @param {Request} request
 * @param {URL} url
 * @returns {Response|null}
 */
function httpsRedirect(request, url) {
  if (url.protocol !== 'http:') return null;
  if (isLocalRequest(request, url)) return null;
  const target = 'https://' + url.host + url.pathname + url.search;
  return new Response(null, {
    status: 308,
    headers: { Location: target, 'Cache-Control': 'no-store' },
  });
}

/**
 * Security headers for the static client.
 *
 * HSTS is only honoured over https, and it is what stops a browser from ever
 * trying the plain-http downgrade again after the first visit. frame-ancestors
 * and X-Frame-Options keep the account gate out of somebody else's iframe: a
 * framed CAPTCHA is still a CAPTCHA a visitor can be tricked into solving, and
 * a framed login page is a clickjacking surface. The meta CSP in index.html
 * cannot express frame-ancestors, so it has to be a header.
 *
 * @param {Response} response
 * @param {Request} request
 * @returns {Response}
 */
function hardenAsset(response, request) {
  const headers = new Headers(response.headers);
  if (new URL(request.url).protocol === 'https:') {
    headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Content-Security-Policy', "frame-ancestors 'none'");
  /* strict-origin-when-cross-origin, not no-referrer: the Turnstile challenge
     iframe is a cross-origin child and turns an empty referrer into "this
     browser cannot render". The origin alone is enough for it and leaks no path
     or query. */
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export default {
  /**
   * The front door: preflight, then the API, then the socket, then the client.
   *
   * /api/* and /ws are answered here rather than by the asset router; the
   * run_worker_first setting in wrangler.toml is what keeps a file in dist/ from
   * ever shadowing them.
   *
   * @param {Request} request
   * @param {Record<string, any>} env
   * @param {ExecutionContext} ctx
   * @returns {Promise<Response>}
   */
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // Before anything else: a public http request is upgraded, never answered.
    const redirect = httpsRedirect(request, url);
    if (redirect) return redirect;
    const cors = corsHeaders(request, env);

    // A preflight never carries Authorization — the browser sends it precisely
    // to ask what it may send — so it is answered before the session check. It is
    // answered for every origin, but only an allowed one gets the CORS headers.
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors ?? undefined });
    }

    // The object's private paths are never part of the public surface. Nothing
    // in the route table below forwards /internal or /index, so a browser that
    // asks for one gets the same 404 as any other unknown endpoint instead of
    // reaching an object that only the Worker may call.
    if (url.pathname.startsWith('/internal/') || url.pathname.startsWith('/index/')) {
      return fail('unknown endpoint', 404);
    }

    if (url.pathname === '/ws') return handleSocket(request, env, url, cors);
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) return handleApi(request, env, url, cors, ctx);
    return handleAsset(request, env, url);
  },
};

/**
 * The API, split by the kind of token it takes.
 *
 * Account routes are the open doors: register and login need no token, and the
 * account forms of logout and me take the 'a.' token. Room open requires a valid
 * account token and trades it for a room token. The admin dashboard API is an
 * account surface too, not a room one: it checks an account token and its admin
 * flag itself, so a room session can never be used there. The sidebar's room
 * list (/api/rooms, /api/rooms/add, /api/rooms/open, /api/rooms/remove) is a
 * third account surface: behind every one of them is the account object's
 * membership table, and a room token never reaches them. Two routes take no
 * token at all: GET /api/admin/me is authenticated by the HttpOnly admin cookie
 * and GET /api/auth/restore by the keep-signed-in cookie; both are answered
 * outside the CORS wrapper because their pages are same-origin. Every remaining
 * route parses the room prefix of a room token, asks that one object to verify
 * the session, and only then routes, so an unauthorised caller cannot even learn
 * which endpoints exist.
 *
 * CORS is added on the way out of the account routes, the open door, the admin
 * and room-list routes, and the in-room management routes (which go through the
 * room-session branch), error replies included, because a browser has to read
 * those. /api/admin/me and /api/auth/restore are the exceptions: no CORS headers,
 * by design. A route refused by the room-session check still gets no CORS
 * headers, as before.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {URL} url
 * @param {Record<string, string>|null} cors
 * @param {ExecutionContext} ctx
 * @returns {Promise<Response>}
 */
async function handleApi(request, env, url, cors, ctx) {
  if (url.pathname === '/api/config') {
    // Public and token-less: a page needs the widget key before it can offer the
    // human-verification challenge, and the answer contains nothing secret. The
    // key is published only when the deployment also has the secret (one pair,
    // one deployment step), so a leftover site key in wrangler.toml cannot make a
    // local browser render a widget whose answer this server would never check.
    // Same-origin, so no CORS wrapper is needed; json() already marks it no-store.
    if (request.method !== 'GET') return fail('method not allowed', 405);
    // A skipped IP is told there is no widget at all: the owner's own machine
    // never renders a challenge, and never needs one.
    const turnstileSiteKey = isTurnstileSkippedIp(env, request) ? '' : publicTurnstileSiteKey(env);
    // humanVerified is the caller's own cookie state, not a secret: the page uses
    // it to skip the site-open gate when this browser solved a challenge a few
    // minutes ago. It is false without the matching signature.
    const humanVerified = await humanCookieValid(request, env);
    return json({ ok: true, turnstileSiteKey, humanVerified });
  }
  if (url.pathname === '/api/room/open') {
    return withCors(await handleRoomOpen(request, env), cors);
  }
  if (url.pathname === '/api/auth/restore') {
    // Cookie-only, and deliberately outside the CORS wrapper: the keep cookie is
    // same-origin state, and a cross-origin script must not be able to turn a
    // visitor's cookie into a token it can read.
    return handleAuthRestore(request, env);
  }
  if (url.pathname.startsWith('/api/auth/')) {
    return withCors(await handleAccountAuth(request, env, url), cors);
  }
  if (url.pathname === '/api/admin/me') {
    // Cookie-only, and deliberately outside the CORS wrapper: the dashboard page
    // is same-origin, and a cross-origin script must not be able to learn who the
    // cookie belongs to — let alone read the fresh token it answers with.
    return handleAdminMe(request, env);
  }
  if (url.pathname.startsWith('/api/admin/')) {
    // Answered before the room-session check below: an admin route takes an
    // account token, which is a different kind of credential from a room token.
    return withCors(await handleAdmin(request, env, url), cors);
  }
  if (url.pathname === '/api/contacts'
    || url.pathname === '/api/dm/open'
    || url.pathname === '/api/rooms'
    || url.pathname.startsWith('/api/rooms/')) {
    // The same rule as the admin routes: this is an account surface, so it is
    // answered before the room-session check. A room token gets a 401 here and
    // is never traded for a room session by a route that assumes an account.
    return withCors(await handleRooms(request, env, url, ctx), cors);
  }

  const token = roomTokenFor(request, url);
  const identity = await verifySession(env, token);
  if (!identity) {
    // Deliberately no CORS headers: a cross-origin caller that failed the check
    // gets an answer its script cannot read.
    return fail('未登录或登录已过期', 401);
  }

  const response = await routeApi(request, env, url, identity, ctx);
  return withCors(response, cors);
}

/**
 * The account half of /api/auth/*.
 *
 * Register and login are open; logout, me and prefs take an account token, and
 * logout/me keep their room-token forms for a client that already holds a room
 * token. /api/auth/restore is not here: it is the cookie-only route answered in
 * front of this branch, without CORS.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {URL} url
 * @returns {Promise<Response>}
 */
async function handleAccountAuth(request, env, url) {
  if (url.pathname === '/api/auth/register') return handleRegister(request, env);
  if (url.pathname === '/api/auth/login') return handleLogin(request, env);
  if (url.pathname === '/api/auth/logout') return handleAccountLogout(request, env);
  if (url.pathname === '/api/auth/password') return handleAccountPasswordChange(request, env);
  if (url.pathname === '/api/auth/delete') return handleAccountDelete(request, env);
  if (url.pathname === '/api/auth/me') return handleAccountMe(request, env);
  if (url.pathname === '/api/auth/prefs') return handleAccountPrefs(request, env);
  if (url.pathname === '/api/auth/profile') return handleAccountProfile(request, env);
  return fail('unknown endpoint', 404);
}

/**
 * POST /api/auth/register
 *
 * Shape is checked before the account object is called, so a malformed name or
 * a four-character password costs no PBKDF2 rounds. The object owns the
 * duplicate check, the hashing and the session it returns; a taken name — in
 * any case — comes back as 409 with the message the client shows.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @returns {Promise<Response>}
 */
async function handleRegister(request, env) {
  if (request.method !== 'POST') return fail('method not allowed', 405);
  const body = await readJsonBody(request);
  if (!body) return fail('body must be a JSON object', 400);
  const name = accountNameOf(body.name);
  if (!name) return json({ ok: false, code: 'invalid_input', error: '昵称需为 1-32 个字符且不含控制字符' }, 400);
  if (!validAccountPassword(body.password)) return json({ ok: false, code: 'invalid_input', error: '密码需为 6-200 个字符' }, 400);
  /* seewo_ accounts are classroom devices only: refuse to create one elsewhere
     before Turnstile costs the caller a challenge. */
  const restricted = seewoDeviceProblem(request, name, body.device);
  if (restricted) return json({ ok: false, error: restricted, code: 'seewo_device' }, 403);
  // Human verification before any account or session row exists: a refused
  // challenge must leave no trace in the auth object.
  const turnstile = await verifyTurnstile(request, env, body.turnstileToken);
  if (turnstile.ok !== true) return fail(turnstile.error, turnstile.status);
  // One solved challenge must not buy unlimited account creation.
  const limited = await authThrottle(request, env, 'register', name, turnstile);
  if (limited) return withHumanProof(limited, request, env, turnstile);
  // A new account is signed in like any other: the fresh session installs the
  // keep-signed-in browser cookie (and clears a stale admin cookie, since a new
  // account is never a dashboard admin).
  const response = await callAuth(env, '/auth/account/register', { name, password: body.password });
  return withHumanProof(await withLoginCookies(response, request, env), request, env, turnstile);
}

/**
 * POST /api/auth/login
 *
 * The account object does the comparison and answers the same 401 for an
 * unknown name and a wrong password, so a caller cannot tell which it got. The
 * successful answer is also where the browser cookies are settled: the admin
 * cookie for a global admin, and the keep-signed-in browser cookie for every
 * account — there is no longer a per-account switch that could skip it.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @returns {Promise<Response>}
 */
async function handleLogin(request, env) {
  if (request.method !== 'POST') return fail('method not allowed', 405);
  const body = await readJsonBody(request);
  if (!body) return fail('body must be a JSON object', 400);
  const name = accountNameOf(body.name);
  if (!name || typeof body.password !== 'string') return json({ ok: false, code: 'invalid_input', error: '昵称或密码不对' }, 401);
  /* The seewo_ device gate is checked before Turnstile and before the password:
     a disallowed environment is refused whatever the credentials are. */
  const restricted = seewoDeviceProblem(request, name, body.device);
  if (restricted) return json({ ok: false, error: restricted, code: 'seewo_device' }, 403);
  // Both the chat account gate and the /admin dashboard form come through here, so
  // this one check covers both. It runs before the auth object is called: no
  // session row and no cookie exists for a refused challenge.
  const turnstile = await verifyTurnstile(request, env, body.turnstileToken);
  if (turnstile.ok !== true) return fail(turnstile.error, turnstile.status);
  // A solved challenge buys one attempt, not an unlimited password guess.
  const limited = await authThrottle(request, env, 'login', name, turnstile);
  if (limited) return withHumanProof(limited, request, env, turnstile);
  const response = await callAuth(env, '/auth/account/login', { name, password: body.password });
  return withHumanProof(await withLoginCookies(response, request, env), request, env, turnstile);
}

/**
 * POST /api/auth/logout
 *
 * An account token is deleted from the account object by its hash; the token
 * itself never goes into a row. A room token is accepted too and drops that one
 * room session, which is what a client holding only a room token has always
 * sent here. Either kind must still be live: a tampered or expired token is 401,
 * exactly as it was when logout sat behind the room-session check.
 *
 * A valid account logout also expires both browser cookies that carry that
 * session: the admin cookie and the keep-signed-in cookie. The browser that just
 * logged out must not keep either one pointed at a revoked token. A room-token
 * logout has no cookie to clear and is unchanged.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @returns {Promise<Response>}
 */
async function handleAccountLogout(request, env) {
  if (request.method !== 'POST') return fail('method not allowed', 405);
  const token = bearerToken(request);
  if (!token) return fail('未登录或登录已过期', 401);
  if (isAccountToken(token)) {
    // A live account session is required, exactly as the room-token path
    // requires one: a tampered or expired token is a 401, not a successful
    // logout of somebody else's session.
    const account = await verifyAccountSession(env, token);
    if (!account) return fail('未登录或登录已过期', 401);
    const response = await callAuth(env, '/auth/account/logout', { tokenHash: await sha256Hex(token) });
    if (!response.ok) return fail('internal error', 500);
    return withLogoutCookies(json({ ok: true }), request);
  }
  const parsed = parseSessionToken(token);
  if (!parsed) return fail('未登录或登录已过期', 401);
  const identity = await verifySession(env, token);
  if (!identity) return fail('未登录或登录已过期', 401);
  await deleteSession(env, parsed.room, token);
  return json({ ok: true });
}

/**
 * POST /api/auth/password { currentPassword, newPassword }: change the password.
 *
 * The account token identifies the caller; the current password proves it is not
 * a stolen token. The auth object keeps this browser's session and deletes every
 * other account session for the account. Room sessions are unaffected: they are
 * seats in a room, not another copy of the account login.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @returns {Promise<Response>}
 */
async function handleAccountPasswordChange(request, env) {
  if (request.method !== 'POST') return fail('method not allowed', 405);
  const token = bearerToken(request);
  if (!isAccountToken(token)) return fail('未登录或登录已过期', 401);
  const account = await verifyAccountSession(env, token);
  if (!account) return fail('未登录或登录已过期', 401);
  const body = await readJsonBody(request);
  if (!body) return fail('body must be a JSON object', 400);
  if (typeof body.currentPassword !== 'string' || body.currentPassword === '') {
    return fail('当前密码不能为空', 400);
  }
  if (!validAccountPassword(body.newPassword)) return fail('新密码需为 6-200 个字符', 400);

  const changed = await readInternalJson(await callAuth(env, '/auth/account/password', {
    token,
    currentPassword: body.currentPassword,
    newPassword: body.newPassword,
  }));
  if (!changed) return fail('服务器开小差了，请重试', 500);
  if (changed.ok === true) return json({ ok: true });
  if (changed.code === 'unauthenticated') return fail('未登录或登录已过期', 401);
  if (changed.code === 'wrong_password') return fail('当前密码不对', 400);
  if (typeof changed.error === 'string' && changed.error !== '') return fail(changed.error, 400);
  return fail('服务器开小差了，请重试', 500);
}

/**
 * POST /api/auth/delete { password }: permanently cancel the account.
 *
 * The auth object verifies the password, disowns every room the account created,
 * and removes the account, its room-list rows and its account sessions. The
 * Worker then revokes the account's room sessions in each room it was in and
 * expires the browser cookies that carried the account session.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @returns {Promise<Response>}
 */
async function handleAccountDelete(request, env) {
  if (request.method !== 'POST') return fail('method not allowed', 405);
  const token = bearerToken(request);
  if (!isAccountToken(token)) return fail('未登录或登录已过期', 401);
  const account = await verifyAccountSession(env, token);
  if (!account) return fail('未登录或登录已过期', 401);
  if (sameName(account.name, ADMIN_NAME)) return fail('内置管理员账号不能注销', 403);

  const body = await readJsonBody(request);
  if (!body) return fail('body must be a JSON object', 400);
  if (typeof body.password !== 'string' || body.password === '') {
    return fail('密码不能为空', 400);
  }

  const deleted = await readInternalJson(await callAuth(env, '/auth/account/delete', {
    token,
    password: body.password,
  }));
  if (!deleted) return fail('服务器开小差了，请重试', 500);
  if (deleted.ok !== true) {
    if (deleted.code === 'unauthenticated') return fail('未登录或登录已过期', 401);
    if (deleted.code === 'protected' && typeof deleted.error === 'string') return fail(deleted.error, 403);
    if (deleted.code === 'wrong_password') return fail('密码不对', 400);
    if (typeof deleted.error === 'string' && deleted.error !== '') return fail(deleted.error, 500);
    return fail('服务器开小差了，请重试', 500);
  }

  /* The account is gone, so its rooms and sockets should not keep serving it
     until the room-session TTL. Best effort: the account rows are already gone. */
  const rooms = Array.isArray(deleted.rooms) ? deleted.rooms : [];
  for (const room of rooms) {
    if (isRoomId(room)) await revokeMemberSessions(env, room, account.name);
  }
  return withLogoutCookies(json({ ok: true }), request);
}

/**
 * GET /api/auth/me
 *
 * An account token answers exactly { ok, name, admin, keepSignedIn }. A room
 * token keeps the older answer with room, so a client that only holds a room
 * token can still ask who it is.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @returns {Promise<Response>}
 */
async function handleAccountMe(request, env) {
  if (request.method !== 'GET') return fail('method not allowed', 405);
  const token = bearerToken(request);
  if (!token) return fail('未登录或登录已过期', 401);
  if (isAccountToken(token)) {
    const account = await verifyAccountSession(env, token);
    if (!account) return fail('未登录或登录已过期', 401);
    return json({
      ok: true,
      name: account.name,
      admin: account.admin,
      keepSignedIn: account.keepSignedIn,
    });
  }
  const identity = await verifySession(env, token);
  if (!identity) return fail('未登录或登录已过期', 401);
  return json({ ok: true, name: identity.name, admin: identity.admin, room: identity.room });
}

/**
 * GET/POST /api/auth/prefs: the compatibility surface of the old switch.
 *
 * Keeping a page refresh signed in is always on for every account now, so the
 * preference no longer exists as a choice. GET answers the current shape with
 * keepSignedIn: true. POST still accepts { keepSignedIn: boolean } so an old
 * client is not answered with a 400, but the value can no longer turn the feature
 * off: the account row is normalised to on, the keep cookie is re-set for this
 * session's token, and the answer is always true.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @returns {Promise<Response>}
 */
async function handleAccountPrefs(request, env) {
  if (request.method !== 'GET' && request.method !== 'POST') return fail('method not allowed', 405);
  const token = bearerToken(request);
  const account = await verifyAccountSession(env, token);
  if (!account) return fail('未登录或登录已过期', 401);

  if (request.method === 'GET') {
    return json({
      ok: true,
      name: account.name,
      admin: account.admin,
      keepSignedIn: true,
    });
  }

  const body = await readJsonBody(request);
  if (!body) return fail('body must be a JSON object', 400);
  // Accepted only for compatibility: the boolean is ignored, because there is
  // no longer an off state to ask for.
  if (typeof body.keepSignedIn !== 'boolean') return fail('keepSignedIn must be a boolean', 400);
  const updated = await readInternalJson(await callAuth(env, '/auth/account/prefs', {
    token,
    keepSignedIn: true,
  }));
  if (!updated) return fail('服务器开小差了，请重试', 500);
  if (updated.ok !== true) return fail('未登录或登录已过期', 401);

  return withKeepCookie(json({ ok: true, keepSignedIn: true }), request, token);
}

/**
 * GET/POST /api/auth/profile: one account's avatar.
 *
 * The profile is deliberately its own route and its own account-object call:
 * /api/auth/verify and the login/register answers are on the hot path of every
 * page load, and an avatar data URL is up to 40 KB that no other answer should
 * carry. GET answers the stored profile; POST writes it. Both take an account
 * token only — a room token is refused before any object is called, so a room
 * session can never read or change an account profile.
 *
 * The write body is read with the avatar ceiling (48 KB), not readJsonBody's
 * 16 KB password ceiling: a legal 40 KB avatar plus its JSON envelope does not
 * fit in the smaller cap, and refusing it as "not a password" would be wrong.
 * The value is validated again inside the account object before the UPDATE;
 * nothing about the request is logged, so an avatar is not copied into a log
 * line, and the answer never echoes anything but the avatar itself.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @returns {Promise<Response>}
 */
async function handleAccountProfile(request, env) {
  if (request.method !== 'GET' && request.method !== 'POST') return fail('method not allowed', 405);
  const token = bearerToken(request);
  if (!isAccountToken(token)) return fail('未登录或登录已过期', 401);

  if (request.method === 'GET') {
    /* The account object verifies the token itself and answers the profile in
       the same call, so the identity and the avatar come from one read. */
    const profile = await readInternalJson(await callAuth(env, '/auth/account/profile', { token }));
    if (!profile) return fail('服务器开小差了，请重试', 500);
    if (profile.ok !== true) return fail('未登录或登录已过期', 401);
    return json({
      ok: true,
      name: typeof profile.name === 'string' ? profile.name : '',
      admin: profile.admin === true,
      avatar: typeof profile.avatar === 'string' && profile.avatar !== '' ? profile.avatar : null,
      avatarUpdatedAt: typeof profile.avatarUpdatedAt === 'string' && profile.avatarUpdatedAt !== ''
        ? profile.avatarUpdatedAt
        : null,
    });
  }

  const body = await readJsonBodyCapped(request, MAX_AVATAR_BYTES);
  if (!body) {
    // A body over the avatar ceiling is refused as a bad avatar, not as an
    // internal error: the cap exists to catch exactly that input.
    return fail('头像过大，请换一张更小的图片', 400);
  }
  const checked = checkedAvatar(body.avatar);
  if (checked.error) return fail(checked.error, 400);
  const updated = await readInternalJson(await callAuth(env, '/auth/account/profile', {
    token,
    avatar: checked.avatar,
  }));
  if (!updated) return fail('服务器开小差了，请重试', 500);
  if (updated.ok !== true) {
    if (typeof updated.error === 'string' && updated.error !== '') return fail(updated.error, 400);
    return fail('未登录或登录已过期', 401);
  }
  return json({
    ok: true,
    avatar: typeof updated.avatar === 'string' && updated.avatar !== '' ? updated.avatar : null,
  });
}

/**
 * GET /api/auth/restore: a fresh account session for a browser that stayed open.
 *
 * The keep cookie is the only credential this route reads: an Authorization
 * header is deliberately ignored, and no CORS headers are added, because it
 * exists to let one same-origin page survive a refresh, not to be a cross-origin
 * token dispenser. Keeping a page refresh signed in is always on, so the cookie
 * is accepted for as long as its session is live; logout expires it and a
 * browser restart drops it (it is a session cookie with no Max-Age).
 *
 * The answer carries a freshly issued token and the keep cookie is re-set to it,
 * still as a browser-session cookie: the refreshing tab keeps working and never
 * sits on a token close to its 30-day expiry. The fresh token is minted by the
 * same account-object route the admin page uses, so there is one way to trade a
 * live session for a new one.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @returns {Promise<Response>}
 */
async function handleAuthRestore(request, env) {
  if (request.method !== 'GET') return fail('method not allowed', 405);
  const token = cookieValue(request.headers.get('Cookie'), KEEP_COOKIE_NAME);
  if (!isAccountToken(token)) return fail('未登录或登录已过期', 401);

  const account = await verifyAccountSession(env, token);
  if (!account) return fail('未登录或登录已过期', 401);

  const issued = await readInternalJson(await callAuth(env, '/auth/account/issue', { token }));
  if (!issued || issued.ok !== true || !isAccountToken(issued.token)) {
    return fail('未登录或登录已过期', 401);
  }
  const response = json({
    ok: true,
    name: account.name,
    admin: account.admin,
    keepSignedIn: true,
    token: issued.token,
  });
  return withKeepCookie(response, request, issued.token);
}

/**
 * POST /api/room/open
 *
 * The account token comes in, the room password is unchanged, and a room token
 * goes out. The account is checked against the account object first; the
 * password is then hashed to a room id and is never stored. The room session
 * carries the account's name, admin flag and — when this account created the
 * room — the owner flag, which is what lets a moderator act without a second
 * index lookup on every request. The open is then recorded in the room index,
 * so the admin dashboard can list a room it has never had the password for.
 *
 * The required answer is unchanged; owner, isOwner and canManage are additive
 * fields a newer client can use. The index read is best effort because this
 * route has never depended on the index to issue a token.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @returns {Promise<Response>}
 */
async function handleRoomOpen(request, env) {
  if (request.method !== 'POST') return fail('method not allowed', 405);
  const account = await verifyAccountSession(env, bearerToken(request));
  if (!account) return fail('未登录或登录已过期', 401);
  const body = await readJsonBody(request);
  if (!body) return fail('body must be a JSON object', 400);
  if (!validRoomPassword(body.password)) return fail('密码需为 1-200 个字符', 400);

  const room = await roomIdFor(body.password);
  const entry = await findIndexedRoomQuietly(env, room);
  if (isDmEntry(entry)) return fail('房间不存在', 404);
  /* A room that has a stored verifier (every room created or renamed under the
     name-first scheme) must match it here too. Without this check a legacy open
     with the id's old password would keep working after a password change, even
     though the name-first join already refuses it. Rooms created before the
     scheme have no verifier and keep their password-derived id as the key. */
  if (entry && typeof entry.joinHash === 'string' && entry.joinHash !== '') {
    if ((await roomJoinHash(body.password)) !== entry.joinHash) return fail('密码错误', 400);
  }
  const owner = isRoomOwner(entry, account.name);
  const token = await createSession(env, room, account.name, account.admin, owner);
  await recordRoomOpened(env, room);
  return json({
    ok: true,
    token,
    name: account.name,
    admin: account.admin,
    room,
    owner: ownerNameOf(entry),
    isOwner: owner,
    canManage: account.admin || owner,
  });
}

/**
 * The account half of /api/rooms*: one signed-in account's own room list.
 *
 * These routes are not a room's, even though every answer is about rooms. They
 * take an account token ('a.' prefix) and never a room session: the account
 * object's account_rooms table decides what the account can see, and only a room
 * in that table may be opened or removed. The identity a route works with always
 * comes back from the account object itself, never from an identity the Worker
 * merely claims: the list and open routes fold their token check into the one
 * read they already need, and the others verify here and then have the object
 * re-check the token on its own route.
 *
 * A wrong method is answered after the token check, not before it, exactly as
 * the admin routes do: an unauthorised caller learns nothing about the surface.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {URL} url
 * @param {ExecutionContext} ctx
 * @returns {Promise<Response>}
 */
async function handleRooms(request, env, url, ctx) {
  const token = bearerToken(request);

  /* The contacts read needs the same two objects /api/rooms does, and no room
     token can ever reach it: a room token has no account row and the account
     object answers ok:false, which becomes the same 401 as everywhere else. Its
     wrong-method answer is still behind the token check, like the routes below. */
  if (url.pathname === '/api/contacts') {
    if (request.method !== 'GET') {
      const account = await verifyAccountSession(env, token);
      if (!account) return fail('未登录或登录已过期', 401);
      return fail('method not allowed', 405);
    }
    return handleContacts(env, token);
  }

  /*
   * The two hot routes take their verified identity from the object call they
   * already need. /api/rooms and /api/rooms/open used to ask the account object
   * to verify the token and then ask it again (for the list / the membership),
   * which was one extra round trip in front of every room open and every list
   * refresh. Both of those calls answer name + admin themselves, so the token
   * is still checked exactly once — by the same object that owns it.
   */
  if (url.pathname === '/api/rooms' || url.pathname === '/api/rooms/open') {
    const wantsList = url.pathname === '/api/rooms';
    if (request.method !== (wantsList ? 'GET' : 'POST')) {
      // Wrong method is still answered only to a caller holding a valid token.
      const account = await verifyAccountSession(env, token);
      if (!account) return fail('未登录或登录已过期', 401);
      return fail('method not allowed', 405);
    }
    return wantsList ? handleRoomList(env, token) : handleRoomOpenById(request, env, token, ctx);
  }

  const account = await verifyAccountSession(env, token);
  if (!account) return fail('未登录或登录已过期', 401);

  if (url.pathname === '/api/dm/open') {
    if (request.method !== 'POST') return fail('method not allowed', 405);
    return await handleDmOpen(request, env, token, account);
  }
  if (url.pathname === '/api/rooms/add') {
    if (request.method !== 'POST') return fail('method not allowed', 405);
    return handleRoomAdd(request, env, token, account);
  }
  if (url.pathname === '/api/rooms/remove') {
    if (request.method !== 'POST') return fail('method not allowed', 405);
    return handleRoomRemove(request, env, token);
  }
  if (url.pathname === '/api/rooms/preview') {
    if (request.method !== 'POST') return fail('method not allowed', 405);
    return handleRoomPreview(request, env, token);
  }
  if (url.pathname === '/api/rooms/join-status') {
    if (request.method !== 'GET') return fail('method not allowed', 405);
    return handleRoomJoinStatus(request, env, token, url);
  }
  if (url.pathname === '/api/rooms/join-status/cancel') {
    if (request.method !== 'POST') return fail('method not allowed', 405);
    return handleRoomJoinCancel(request, env, token);
  }
  if (url.pathname === '/api/rooms/name-check') {
    if (request.method !== 'POST') return fail('method not allowed', 405);
    return handleRoomNameCheck(request, env);
  }
  return fail('unknown endpoint', 404);
}

/**
 * POST /api/dm/open { name }: open (or create) the one-to-one chat with an account.
 *
 * The room id is derived from the two accounts' immutable ids, so the same pair
 * always lands on the same conversation. Both accounts get a membership row and
 * the room is registered as a direct room in the index; nobody else is added.
 * No history watermark is stamped: both participants may always read the whole
 * conversation, even after removing and reopening the row in their sidebar.
 *
 * The route returns the room id and peer name, not a room token. The client then
 * calls the ordinary `/api/rooms/open`, which sets the attachment cookie for the
 * new room and reuses the entire chat/attachment/websocket path.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {string} token account token, already verified by handleRooms
 * @param {{ name: string, admin: boolean }} account
 * @returns {Promise<Response>}
 */
async function handleDmOpen(request, env, token, account) {
  const body = await readJsonBody(request);
  if (!body) return fail('body must be a JSON object', 400);
  const name = accountNameOf(body.name);
  if (!name) return fail('昵称需为 1-32 个字符且不含控制字符', 400);
  if (sameName(name, account.name)) return fail('不能和自己私聊', 400);

  const identity = await readInternalJson(await callAuth(env, '/auth/account/dm-identity', {
    token,
    name,
  }));
  if (!identity || identity.ok !== true) {
    if (identity && typeof identity.error === 'string' && identity.error !== '') {
      return fail(identity.error, 500);
    }
    return fail('未登录或登录已过期', 401);
  }
  const selfName = accountNameOf(identity.self && identity.self.name);
  const selfUid = identity.self && typeof identity.self.uid === 'string' ? identity.self.uid : '';
  const target = identity.target && typeof identity.target === 'object' ? identity.target : null;
  if (!selfName || selfUid === '' || !target) {
    return fail('账号不存在，请确认昵称', 404);
  }
  const targetName = accountNameOf(target.name);
  const targetUid = typeof target.uid === 'string' ? target.uid : '';
  if (!targetName || targetUid === '') return fail('服务器开小差了，请重试', 500);
  if (sameName(selfName, targetName)) return fail('不能和自己私聊', 400);

  const room = await dmRoomId(selfUid, targetUid);
  const ensured = await readInternalJson(await callIndex(env, '/index/dm-ensure', {
    room,
    a: selfName,
    b: targetName,
  }));
  if (!ensured) return fail('服务器开小差了，请重试', 500);
  if (ensured.ok !== true) {
    return fail('服务器开小差了，请重试', ensured.code === 'conflict' ? 409 : 500);
  }

  /* Add the caller first: a failed caller membership leaves the target
     untouched. If the target cannot be added afterwards, undo only the caller
     row this request created, so an existing membership is never disturbed. */
  const selfAdded = await readInternalJson(await callAuth(env, '/auth/account/rooms/add', { token, room }));
  if (!selfAdded) return fail('服务器开小差了，请重试', 500);
  if (selfAdded.ok !== true) {
    if (typeof selfAdded.error === 'string' && selfAdded.error !== '') return fail(selfAdded.error, 400);
    return fail('未登录或登录已过期', 401);
  }
  const targetAdded = await readInternalJson(await callAuth(env, '/auth/room/add-member', {
    room,
    name: targetName,
  }));
  if (!targetAdded || targetAdded.ok !== true) {
    if (selfAdded.added === true) {
      try {
        await callAuth(env, '/auth/account/rooms/remove', { token, room });
      } catch {
        /* the refusal below is the answer that matters */
      }
    }
    if (targetAdded && typeof targetAdded.error === 'string' && targetAdded.error !== '') {
      return fail(targetAdded.error, 400);
    }
    return fail('服务器开小差了，请重试', 500);
  }
  return json({
    ok: true,
    room,
    title: targetName,
    peer: targetName,
    kind: 'dm',
    created: ensured.created === true,
  });
}

/**
 * POST /api/rooms/name-check { title }: how many groups use this name?
 *
 * The add-room dialog checks the name the same way it checks the password, and
 * the name may be typed before the password exists, so this route answers just
 * the name half: no room, index or membership writes, and the authoritative
 * check stays at the join path, which asks for a group number when more than one
 * group has the name. The answer carries no room id.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @returns {Promise<Response>}
 */
async function handleRoomNameCheck(request, env) {
  const body = await readJsonBody(request);
  if (!body) return fail('body must be a JSON object', 400);
  const checked = checkedRoomTitle(body.title);
  if (checked.error || checked.title === '') return fail('房间名称需为 1-40 个字符', 400);
  const indexed = await readInternalJson(await getInternal(indexStub(env), '/index/rooms'));
  if (!indexed || indexed.ok !== true) return fail('服务器开小差了，请重试', 500);
  const wanted = checked.title.toLowerCase();
  const count = indexed.rooms.filter(
    (row) => row && row.kind !== 'dm'
      && typeof row.title === 'string' && row.title.trim().toLowerCase() === wanted,
  ).length;
  return json({
    ok: true,
    title: checked.title,
    taken: count > 0,
    count,
    needsGroupNo: count > 1,
  });
}

/**
 * GET /api/rooms: the rooms this account may open, last message/file first.
 *
 * Two sources are joined here, and neither is authoritative for both halves: the
 * account object knows which rooms the account added, and the index knows which
 * rooms still exist. A room is listed only when it is in both — an admin delete
 * forgets the index row, and the sidebar must stop offering the room without
 * touching membership rows an admin never sees. A legacy room (indexed before
 * titles existed) carries title "", which the client renders as its fallback.
 *
 * The index's creator is the room's owner, so owner is answered here too: the
 * client needs to know whether to offer moderation controls before it opens the
 * room, and canManage is the one flag that says "admin or owner". A legacy room
 * with no creator has owner null and is manageable only by a global admin.
 *
 * Membership rows whose room is not a room id are skipped before they become a
 * lookup: the same defensive rule the dashboard applies to index rows.
 *
 * The membership read and the index read are independent objects, so they are
 * issued together: this route is what every login and focus refresh waits on,
 * and its two sources do not need to be sequential.
 *
 * @param {Record<string, any>} env
 * @param {string} token
 * @returns {Promise<Response>}
 */
async function handleRoomList(env, token) {
  const [listedResponse, indexedResponse] = await Promise.all([
    callAuth(env, '/auth/account/rooms', { token }),
    getInternal(indexStub(env), '/index/rooms'),
  ]);
  const [listed, indexed] = await Promise.all([
    readInternalJson(listedResponse),
    readInternalJson(indexedResponse),
  ]);
  if (!listed) return fail('服务器开小差了，请重试', 500);
  if (listed.ok !== true || !Array.isArray(listed.rooms)) return fail('未登录或登录已过期', 401);
  const account = {
    name: typeof listed.name === 'string' ? listed.name : '',
    admin: listed.admin === true,
  };
  if (account.name === '') return fail('未登录或登录已过期', 401);

  if (!indexed || !Array.isArray(indexed.rooms)) return fail('服务器开小差了，请重试', 500);
  const indexByRoom = new Map();
  for (const entry of indexed.rooms) {
    if (entry && isRoomId(entry.room)) indexByRoom.set(entry.room, entry);
  }

  /* BIG群 is mandatory: ensure the room exists and this account is on its list
     before the answer is built. The entry may have been created after the index
     read above, so it is merged into the map explicitly. */
  const big = await ensureBigRoomMember(env, token, account, listed);
  if (big && isRoomId(big.room)) {
    if (!indexByRoom.has(big.room)) indexByRoom.set(big.room, big);
    else if (!indexByRoom.get(big.room).reserved) indexByRoom.get(big.room).reserved = true;
  }

  const rooms = [];
  for (const membership of listed.rooms) {
    if (!membership || !isRoomId(membership.room)) continue;
    const entry = indexByRoom.get(membership.room);
    if (!entry) continue;
    if (isDmEntry(entry)) {
      const peer = dmPeerOf(entry, account.name);
      if (peer === '') continue;
      rooms.push({
        room: membership.room,
        title: peer,
        kind: 'dm',
        peer,
        createdAt: String(entry.createdAt ?? ''),
        lastSeen: String(entry.lastSeen ?? ''),
        lastActivity: String(entry.lastActivity || ''),
        joinedAt: String(membership.joinedAt ?? ''),
        owner: null,
        isOwner: false,
        /* A direct room is not a managed group, even for a global admin. */
        canManage: false,
        reserved: false,
        pendingJoinRequests: 0,
        groupNo: null,
      });
      continue;
    }
    const isOwner = isRoomOwner(entry, account.name);
    const canManage = account.admin || isOwner;
    const reserved = entry.reserved === true;
    rooms.push({
      room: membership.room,
      title: typeof entry.title === 'string' ? entry.title : '',
      createdAt: String(entry.createdAt ?? ''),
      lastSeen: String(entry.lastSeen ?? ''),
      lastActivity: String(entry.lastActivity || ''),
      joinedAt: String(membership.joinedAt ?? ''),
      owner: ownerNameOf(entry),
      isOwner,
      canManage,
      reserved,
      kind: 'group',
      groupNo: Number.isSafeInteger(entry.groupNo) ? entry.groupNo : null,
      announcement: typeof entry.announcement === 'string' ? entry.announcement : '',
      announcementUpdatedAt: typeof entry.announcementUpdatedAt === 'string'
        ? entry.announcementUpdatedAt
        : null,
      announcementUpdatedBy: typeof entry.announcementUpdatedBy === 'string'
        ? entry.announcementUpdatedBy
        : null,
      /* Only the room's owner and a global admin may see that applications are
         waiting; everybody else gets 0 and never asserts a count they cannot act
         on. */
      pendingJoinRequests: canManage ? Number(entry.pending) || 0 : 0,
    });
  }
  /* Order is the room's last message/file time only. Opening or managing a
     room, and being on BIG群's list, change nothing: BIG群 takes the same
     position as every other room. */
  rooms.sort((left, right) =>
    String(right.lastActivity).localeCompare(String(left.lastActivity))
      || String(left.room).localeCompare(String(right.room)));
  return json({ ok: true, rooms });
}

/**
 * GET /api/contacts: the people this account shares a room with.
 *
 * Two objects answer together: the account object owns the membership rows and
 * the accounts table (so it can aggregate co-members in one query), and the
 * index knows which rooms still exist. A room that has been dissolved keeps
 * whatever membership rows were left behind until the purge path reaches them,
 * and the index row is what actually decides the room is gone — so every
 * membership row is joined against the live index list before it becomes part
 * of the answer. A dissolved room therefore leaks neither itself nor a contact
 * through its stale rows.
 *
 * The answer is deliberately two views of the same membership rows:
 *   contacts     one row per account the caller shares at least one live room
 *                with, with the shared room ids and the join-time range;
 *   roomMembers  per live shared room, the co-members (the caller excluded),
 *                capped, so a WeChat-style group avatar can be drawn without a
 *                request per room.
 * An account with no rooms, or only rooms the index no longer knows, gets
 * { contacts: [], roomMembers: {} }.
 *
 * @param {Record<string, any>} env
 * @param {string} token account token; the account object verifies it
 * @returns {Promise<Response>}
 */
async function handleContacts(env, token) {
  const [listedResponse, indexedResponse] = await Promise.all([
    callAuth(env, '/auth/account/contacts', { token }),
    getInternal(indexStub(env), '/index/rooms'),
  ]);
  const [listed, indexed] = await Promise.all([
    readInternalJson(listedResponse),
    readInternalJson(indexedResponse),
  ]);
  if (!listed) return fail('服务器开小差了，请重试', 500);
  if (listed.ok !== true) return fail('未登录或登录已过期', 401);
  if (!indexed || !Array.isArray(indexed.rooms)) return fail('服务器开小差了，请重试', 500);

  const live = new Set();
  const directRooms = new Set();
  for (const entry of indexed.rooms) {
    if (entry && isRoomId(entry.room)) {
      live.add(entry.room);
      if (isDmEntry(entry)) directRooms.add(entry.room);
    }
  }

  /* The per-room pair rows are the authoritative list of who-is-where: they are
     filtered by the live index here, and they feed both the sharedRooms array
     of each contact and roomMembers. The live join times are collected from the
     same rows so a dissolved room can never contribute a timestamp either. */
  const coRows = Array.isArray(listed.members) ? listed.members : [];
  const roomsByName = new Map();
  const roomMembers = {};
  for (const row of coRows) {
    if (!row || typeof row.name !== 'string' || row.name === '') continue;
    if (!isRoomId(row.room) || !live.has(row.room)) continue;
    const joinedAt = typeof row.joinedAt === 'string' ? row.joinedAt : '';
    const key = row.name.toLowerCase();
    let held = roomsByName.get(key);
    if (!held) {
      held = { name: row.name, rooms: new Set(), firstJoined: '', lastJoined: '' };
      roomsByName.set(key, held);
    }
    held.rooms.add(row.room);
    if (joinedAt !== '') {
      if (held.firstJoined === '' || joinedAt < held.firstJoined) held.firstJoined = joinedAt;
      if (held.lastJoined === '' || joinedAt > held.lastJoined) held.lastJoined = joinedAt;
    }
    /* Direct conversations still contribute their peer to `contacts` (above),
       but are not group rooms: they must never feed a room's group-avatar
       collage or look like a room with a visible member list. */
    if (!directRooms.has(row.room)) {
      const bucket = roomMembers[row.room] || (roomMembers[row.room] = []);
      if (bucket.length < 100) {
        bucket.push({
          name: row.name,
          avatar: typeof row.avatar === 'string' && row.avatar !== '' ? row.avatar : null,
        });
      }
    }
  }

  const contacts = [];
  const aggregated = Array.isArray(listed.contacts) ? listed.contacts : [];
  for (const row of aggregated) {
    if (!row || typeof row.name !== 'string' || row.name === '') continue;
    const held = roomsByName.get(row.name.toLowerCase());
    if (!held || held.rooms.size === 0) continue;
    contacts.push({
      name: row.name,
      avatar: typeof row.avatar === 'string' && row.avatar !== '' ? row.avatar : null,
      admin: row.admin === true,
      sharedRooms: [...held.rooms],
      firstJoined: held.firstJoined,
      lastJoined: held.lastJoined,
    });
  }
  // Same order the object's SQL uses, recomputed over the live rooms only.
  contacts.sort((left, right) =>
    String(right.lastJoined).localeCompare(String(left.lastJoined))
      || String(left.name).localeCompare(String(right.name)));

  return json({ ok: true, contacts, roomMembers });
}

/**
 * POST /api/rooms/add { title, password, joinMode?, groupNo?, create? }.
 *
 * A group number selects one group even when display names repeat; a title that
 * matches several groups is refused with 请输入群号加入. A title matching no group
 * creates a new one unless an existing number was supplied; create:true forces a
 * new group even when same-name groups exist. The password is the per-room key
 * and must match the selected group's stored verifier (legacy rooms fall back to
 * their password-derived id). A wrong password is exactly 密码错误.
 *
 * An account that is already a member performs no membership change, no
 * history stamp and no index write and answers alreadyMember:true; the client
 * only closes the dialog in that case. A session still rides back because the
 * approval-waiting path re-submits through this route and needs to open the
 * room it was just approved for.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {string} token account token, verified by handleRooms
 * @param {{ name: string, admin: boolean }} account
 * @returns {Promise<Response>}
 */
async function handleRoomAdd(request, env, token, account) {
  const body = await readJsonBody(request);
  if (!body) return fail('body must be a JSON object', 400);
  const checked = checkedRoomTitle(body.title);
  if (checked.error) return fail(checked.error, 400);
  const typedTitle = checked.title;
  const groupNoResult = checkedGroupNo(body.groupNo);
  if (groupNoResult.error) return fail(groupNoResult.error, 400);
  const groupNo = groupNoResult.groupNo;
  const forceCreate = body.create === true;
  const byNumber = !forceCreate && groupNo !== null;

  if (!byNumber) {
    if (typedTitle === '' || !validRoomPassword(body.password)) {
      return fail('请填写群名和密码', 400);
    }
  } else if (!validRoomPassword(body.password)) {
    return fail('请填写群号和密码', 400);
  }

  /* BIG群 is the deployment's group: it is created by ensureBigRoom, never by a
     user, and every account is put in it automatically. Refuse the create path
     and title-join path so nobody can become its owner by creating a group with
     its name. Looking it up by its group number still cannot guess its random
     password. */
  if (!byNumber && typedTitle.toLowerCase() === BIG_ROOM_TITLE.toLowerCase()) {
    return fail('「BIG群」是系统群，不能手动创建', 400);
  }

  if (!forceCreate) {
    let entry = null;
    if (byNumber) {
      entry = await findIndexedRoomByGroupNo(env, groupNo);
      if (entry === undefined) return fail('服务器开小差了，请重试', 500);
      if (entry === null) return fail('群号不存在', 404);
      const entryTitle = typeof entry.title === 'string' ? entry.title.trim() : '';
      if (typedTitle !== '' && entryTitle.toLowerCase() !== typedTitle.toLowerCase()) {
        return fail('群号与群名不匹配', 400);
      }
    } else {
      const entries = await findIndexedRoomsByTitle(env, typedTitle);
      if (entries === undefined) return fail('服务器开小差了，请重试', 500);
      if (entries.length > 1) {
        return fail('名称「' + typedTitle + '」有多个群，请输入群号加入；如需新建同名群，请勾选「创建新群」', 400);
      }
      if (entries.length === 1) entry = entries[0];
    }
    if (entry !== null) {
      const title = typeof entry.title === 'string' && entry.title.trim() !== ''
        ? entry.title.trim()
        : typedTitle;
      if (!(await roomsJoinPassword(entry, body.password))) return fail('密码错误', 400);
      return await joinExistingRoom(request, env, token, account, entry, title);
    }
  }

  /* Create: names may repeat, so this always inserts a fresh room. The caller
     explicitly enters "create" when a same-name group already exists. */
  const room = randomRoomId();
  const joinMode = body.joinMode === 'approval' ? 'approval' : 'free';
  const joinHash = await roomJoinHash(body.password);
  const seen = await readInternalJson(await callIndex(env, '/index/seen', {
    room,
    at: new Date().toISOString(),
    title: typedTitle,
    creator: account.name,
    joinMode,
    joinHash,
  }));
  if (!seen) return fail('服务器开小差了，请重试', 500);
  if (seen.ok !== true) {
    if (typeof seen.error === 'string' && seen.error !== '') return fail(seen.error, 400);
    return fail('服务器开小差了，请重试', 500);
  }
  const createdGroupNo = Number.isSafeInteger(Number(seen.groupNo)) ? Number(seen.groupNo) : null;

  const added = await readInternalJson(await callAuth(env, '/auth/account/rooms/add', { token, room }));
  if (!added) return fail('服务器开小差了，请重试', 500);
  if (added.ok !== true) {
    // The room exists only because this call inserted its index row a moment
    // ago; an account that could not add it must not leave it behind.
    try {
      await callIndex(env, '/index/remove', { room });
    } catch {
      /* best effort: the refusal below is the answer that matters */
    }
    if (typeof added.error === 'string' && added.error !== '') return fail(added.error, 400);
    return fail('未登录或登录已过期', 401);
  }
  if (added.added === true) {
    const stamped = await stampRoomJoin(env, room, account.name);
    if (!stamped) {
      try {
        await callAuth(env, '/auth/account/rooms/remove', { token, room });
      } catch {
        /* the 500 below is the answer that matters */
      }
      try {
        await callIndex(env, '/index/remove', { room });
      } catch {
        /* best effort */
      }
      return fail('服务器开小差了，请重试', 500);
    }
  }

  return await roomSessionAnswer(request, env, {
    room,
    title: typedTitle,
    account,
    ownerName: account.name,
    isOwner: true,
    joinMode,
    groupNo: createdGroupNo,
    announcement: '',
    announcementUpdatedAt: null,
    announcementUpdatedBy: null,
    created: true,
    alreadyMember: false,
  });
}

/**
 * Join an existing room whose password was already verified.
 *
 * @returns {Promise<Response>}
 */
async function joinExistingRoom(request, env, token, account, entry, title) {
  const room = entry.room;
  const joinMode = entry.joinMode === 'approval' ? 'approval' : 'free';
  const groupNo = Number.isSafeInteger(Number(entry.groupNo)) ? Number(entry.groupNo) : null;
  const announcement = typeof entry.announcement === 'string' ? entry.announcement : '';
  const announcementUpdatedAt = typeof entry.announcementUpdatedAt === 'string'
    ? entry.announcementUpdatedAt
    : null;
  const announcementUpdatedBy = typeof entry.announcementUpdatedBy === 'string'
    ? entry.announcementUpdatedBy
    : null;
  const ownerName = ownerNameOf(entry);
  const isOwner = isRoomOwner(entry, account.name);
  const member = await readInternalJson(await callAuth(env, '/auth/account/rooms/member', { token, room }));
  if (!member) return fail('服务器开小差了，请重试', 500);
  if (member.ok !== true) return fail('未登录或登录已过期', 401);

  if (member.member === true) {
    return await roomSessionAnswer(request, env, {
      room,
      title,
      account,
      ownerName,
      isOwner,
      joinMode,
      groupNo,
      announcement,
      announcementUpdatedAt,
      announcementUpdatedBy,
      created: false,
      alreadyMember: true,
    });
  }

  /* Approval rooms do not hand a non-member a token: record the application
     and answer pending. The owner and global admins may still join directly. */
  if (joinMode === 'approval' && account.admin !== true) {
    const request = await readInternalJson(await callIndex(env, '/index/join-request/add', {
      room,
      name: account.name,
    }));
    if (!request) return fail('服务器开小差了，请重试', 500);
    if (request.ok !== true) {
      if (request.code === 'room_missing') return fail('房间不存在', 404);
      return fail('服务器开小差了，请重试', 500);
    }
    return json({
      ok: true,
      pending: true,
      room,
      title,
      joinMode: 'approval',
      groupNo,
      requestedAt: request.request && request.request.requestedAt
        ? request.request.requestedAt
        : new Date().toISOString(),
    });
  }

  const added = await readInternalJson(await callAuth(env, '/auth/account/rooms/add', { token, room }));
  if (!added) return fail('服务器开小差了，请重试', 500);
  if (added.ok !== true) {
    if (typeof added.error === 'string' && added.error !== '') return fail(added.error, 400);
    return fail('未登录或登录已过期', 401);
  }
  if (added.added === true) {
    const stamped = await stampRoomJoin(env, room, account.name);
    if (!stamped) {
      try {
        await callAuth(env, '/auth/account/rooms/remove', { token, room });
      } catch {
        /* the 500 below is the answer that matters */
      }
      return fail('服务器开小差了，请重试', 500);
    }
  }
  return await roomSessionAnswer(request, env, {
    room,
    title,
    account,
    ownerName,
    isOwner,
    joinMode,
    groupNo,
    announcement,
    announcementUpdatedAt,
    announcementUpdatedBy,
    created: false,
    alreadyMember: false,
  });
}

/**
 * The one answer both the created and the joined path build: flags plus the
 * room's first page.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {{
 *   room: string, title: string, account: { name: string, admin: boolean },
 *   ownerName: string|null, isOwner: boolean, joinMode: 'free'|'approval',
 *   created: boolean, alreadyMember: boolean,
 * }} options
 * @returns {Promise<Response>}
 */
async function roomSessionAnswer(request, env, options) {
  const opened = await createSessionWithState(
    env,
    options.room,
    options.account.name,
    options.account.admin,
    options.isOwner,
    MAX_PAGE,
  );
  const answer = {
    ok: true,
    room: options.room,
    token: opened.token,
    name: options.account.name,
    admin: options.account.admin,
    title: options.title,
    created: options.created,
    alreadyMember: options.alreadyMember,
    owner: options.ownerName,
    isOwner: options.isOwner,
    canManage: options.account.admin || options.isOwner,
    joinMode: options.joinMode,
    groupNo: Number.isSafeInteger(Number(options.groupNo)) ? Number(options.groupNo) : null,
    announcement: typeof options.announcement === 'string' ? options.announcement : '',
    announcementUpdatedAt: typeof options.announcementUpdatedAt === 'string'
      ? options.announcementUpdatedAt
      : null,
    announcementUpdatedBy: typeof options.announcementUpdatedBy === 'string'
      ? options.announcementUpdatedBy
      : null,
  };
  if (opened.seeded) {
    answer.messages = opened.messages;
    answer.messagesHasMore = opened.hasMore;
    answer.serverTime = opened.serverTime;
  }
  if (opened.historyGated && opened.hiddenCount > 0) {
    answer.messagesHistoryGated = true;
    answer.messagesHidden = opened.hiddenCount;
  }
  return jsonWithFilesCookies(answer, request, opened.token, options.room);
}

/**
 * POST /api/rooms/open { room }: a fresh room session for a room this account
 * already has in its list.
 *
 * The list is the permission: a well-formed room id that the account never added
 * answers 403 without saying whether the room exists, so the route cannot be used
 * to enumerate rooms. Only for a member does the index decide between 404 and a
 * session, and an admin deleting a room therefore hides it from lists and stops
 * it being reopened without deleting anybody's membership row. The index row is
 * also where the owner comes from; the session carries that snapshot so the room
 * object can allow moderation without a second lookup per request.
 *
 * The account identity comes from the membership answer itself, so the token is
 * verified exactly once instead of once to verify and once to ask about this
 * room. The index write is not on the response path: the session is already
 * durable and lastSeen is bookkeeping, so waiting for a second object before
 * answering only made every open slower.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {string} token
 * @param {{ waitUntil: (promise: Promise<any>) => void }|undefined} ctx
 * @returns {Promise<Response>}
 */
async function handleRoomOpenById(request, env, token, ctx) {
  /* The obvious non-credential is refused before the body is even read, so an
     anonymous caller cannot use this route's validation errors to learn that it
     exists. A well-formed but unknown token is still checked by the account
     object below, which also checks it before looking at the room id. */
  if (!isAccountToken(token)) return fail('未登录或登录已过期', 401);
  const body = await readJsonBody(request);
  if (!body) return fail('body must be a JSON object', 400);
  if (!isRoomId(body.room)) return fail('room must be 32 lowercase hex characters', 400);

  /* Membership (auth object) and the index row are independent reads; running
     them together removes one full round trip from every room open. */
  const [member, entry] = await Promise.all([
    callAuth(env, '/auth/account/rooms/member', { token, room: body.room }).then(readInternalJson),
    findIndexedRoom(env, body.room),
  ]);
  if (!member) return fail('服务器开小差了，请重试', 500);
  if (member.ok !== true || typeof member.name !== 'string' || member.name === '') {
    return fail('未登录或登录已过期', 401);
  }
  if (member.member !== true) return fail('房间不在你的列表里', 403);
  const account = { name: member.name, admin: member.admin === true };
  if (entry === undefined) return fail('服务器开小差了，请重试', 500);
  if (entry === null) return fail('房间不存在', 404);

  const direct = isDmEntry(entry);
  const peer = direct ? dmPeerOf(entry, account.name) : '';
  if (direct && peer === '') return fail('房间不存在', 404);
  const title = direct ? peer : (typeof entry.title === 'string' ? entry.title : '');
  const ownerName = direct ? null : ownerNameOf(entry);
  const isOwner = direct ? false : isRoomOwner(entry, account.name);
  /* A direct room has no moderator. The room session therefore carries neither
     admin nor owner power, even when the account is a global administrator:
     the room object's own clear/delete checks then reject group moderation. */
  const sessionAdmin = direct ? false : account.admin;
  const sessionOwner = direct ? false : isOwner;
  /*
   * A forward needs only a room credential for each target: it writes one new
   * message and does not draw the target's history. Opening every target with
   * the normal history page would fetch and serialise a full page per room for
   * nothing. `sessionOnly` uses the existing bare session creator instead.
   */
  const sessionOnly = body.sessionOnly === true;
  const opened = sessionOnly
    ? null
    : await createSessionWithState(env, body.room, account.name, sessionAdmin, sessionOwner, MAX_PAGE);
  const tokenOut = opened ? opened.token : await createSession(env, body.room, account.name, sessionAdmin, sessionOwner);
  // Best effort, exactly as the legacy open: the session is already durable, so
  // an index hiccup must not turn a usable token into an error. Not awaited when
  // the runtime gives us a waitUntil: the client should not wait for dashboard
  // bookkeeping, but the write still outlives the response.
  const indexed = recordRoomOpened(env, body.room);
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(indexed);
  else await indexed;
  const answer = {
    ok: true,
    room: body.room,
    token: tokenOut,
    name: account.name,
    admin: sessionAdmin,
    title,
    kind: direct ? 'dm' : 'group',
    ...(direct ? { peer } : {}),
    owner: ownerName,
    isOwner,
    canManage: direct ? false : (account.admin || isOwner),
    joinMode: direct ? 'free' : (entry.joinMode === 'approval' ? 'approval' : 'free'),
    groupNo: direct
      ? null
      : (Number.isSafeInteger(Number(entry.groupNo)) ? Number(entry.groupNo) : null),
    announcement: direct || typeof entry.announcement !== 'string' ? '' : entry.announcement,
    announcementUpdatedAt: direct || typeof entry.announcementUpdatedAt !== 'string'
      ? null
      : entry.announcementUpdatedAt,
    announcementUpdatedBy: direct || typeof entry.announcementUpdatedBy !== 'string'
      ? null
      : entry.announcementUpdatedBy,
  };
  if (opened && opened.seeded) {
    answer.messages = opened.messages;
    answer.messagesHasMore = opened.hasMore;
    answer.serverTime = opened.serverTime;
  }
  if (opened && opened.historyGated && opened.hiddenCount > 0) {
    answer.messagesHistoryGated = true;
    answer.messagesHidden = opened.hiddenCount;
  }
  /*
   * A forwarding session is not the room the page is showing: attaching its
   * file cookie here would rewrite the open room's attachment cookie and break
   * its lazy image/video URLs. The bearer token in the answer is all the
   * forwarder needs for its copy upload and message post.
   */
  if (sessionOnly) return json(answer);
  return jsonWithFilesCookies(answer, request, tokenOut, body.room);
}

/**
 * POST /api/rooms/remove { room }: drop one room from this account's list.
 *
 * Only the account's own membership row goes. The room object, its messages and
 * every other account's membership are untouched, because the list is personal
 * bookkeeping: removing a room from a sidebar is not deleting it. A room the
 * account never added is 404 — the same answer a missing room gives elsewhere, so
 * the route does not reveal whether the id exists.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {string} token
 * @returns {Promise<Response>}
 */
async function handleRoomRemove(request, env, token) {
  const body = await readJsonBody(request);
  if (!body) return fail('body must be a JSON object', 400);
  if (!isRoomId(body.room)) return fail('room must be 32 lowercase hex characters', 400);

  /* BIG群 is mandatory: the member list may not drop it, no matter which client
     asks. The client also hides its × but this is the authority. */
  const entry = await findIndexedRoom(env, body.room);
  if (entry === undefined) return fail('服务器开小差了，请重试', 500);
  if (entry === null) return fail('房间不在你的列表里', 404);
  if (entry.reserved === true) return fail('「BIG群」不能退出', 403);

  const removed = await readInternalJson(await callAuth(env, '/auth/account/rooms/remove', {
    token,
    room: body.room,
  }));
  if (!removed) return fail('服务器开小差了，请重试', 500);
  if (removed.ok !== true) return fail('未登录或登录已过期', 401);
  if (removed.removed !== true) return fail('房间不在你的列表里', 404);
  return json({ ok: true });
}

/**
 * POST /api/rooms/preview { password }: what would adding this password do?
 *
 * The add-room dialog has to tell a create from a join BEFORE the user commits,
 * because a join keeps the room's existing name and silently ignores the name
 * the user typed. This route answers exactly that question and nothing else: it
 * derives the room id, reads the index row and checks this account's list. It
 * deliberately creates no session, writes no index row (so it never bumps
 * lastSeen or reorders the sidebar), adds no membership and opens no room — a
 * preflight must be safe to call on every keystroke.
 *
 * Privacy: the password is the capability. A caller who does not already know a
 * password that hashes to a room learns nothing about that room, because the
 * title is only read from the index row the hash lands on. The member flag is
 * about the caller's own list, never another account's.
 *
 * A membership answer that cannot be read is a 500: a silent `member: false`
 * would let the dialog decide to join a room the account in fact already has.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {string} token account token, already verified by handleRooms
 * @returns {Promise<Response>}
 */
async function handleRoomPreview(request, env, token) {
  const body = await readJsonBody(request);
  if (!body) return fail('body must be a JSON object', 400);
  if (!validRoomPassword(body.password)) return fail('密码需为 1-200 个字符', 400);

  const room = await roomIdFor(body.password);
  const entry = await findIndexedRoom(env, room);
  if (entry === undefined) return fail('服务器开小差了，请重试', 500);

  const member = await readInternalJson(await callAuth(env, '/auth/account/rooms/member', { token, room }));
  if (!member || member.ok !== true) return fail('服务器开小差了，请重试', 500);

  /* The dialog also preflights the typed name when the password would create a
     new room: room names are unique, so a duplicate can be explained before the
     submit round-trip. This is advisory only — /index/seen re-checks atomically
     when the room is actually created. */
  const checkedTitle = checkedRoomTitle(body.title);
  if (checkedTitle.error) return fail(checkedTitle.error, 400);
  let titleTaken = false;
  let titleCount = 0;
  if (entry === null && checkedTitle.title !== '') {
    const indexed = await readInternalJson(await getInternal(indexStub(env), '/index/rooms'));
    if (!indexed || indexed.ok !== true) return fail('服务器开小差了，请重试', 500);
    const wanted = checkedTitle.title.toLowerCase();
    titleCount = indexed.rooms.filter(
      (row) => row && row.kind !== 'dm' && row.room !== room
        && typeof row.title === 'string' && row.title.trim().toLowerCase() === wanted,
    ).length;
    titleTaken = titleCount > 0;
  }

  /* An existing approval room needs the mode before the user commits, and its
     applicant needs the state of their own pending request. */
  const joinMode = entry !== null && entry.joinMode === 'approval' ? 'approval' : 'free';
  let requestState = null;
  if (entry !== null && joinMode === 'approval' && member.member !== true) {
    const status = await readInternalJson(await callIndex(env, '/index/join-status', {
      room,
      name: member.name,
    }));
    if (status && status.ok === true && status.request) requestState = status.request.state;
  }

  return json({
    ok: true,
    room,
    exists: entry !== null,
    title: entry && typeof entry.title === 'string' ? entry.title : '',
    groupNo: entry && Number.isSafeInteger(Number(entry.groupNo)) ? Number(entry.groupNo) : null,
    member: member.member === true,
    titleChecked: checkedTitle.title,
    titleTaken,
    titleCount,
    needsGroupNo: titleCount > 1,
    joinMode,
    requestState,
  });
}

/**
 * GET /api/room/members: who is in this room, for a moderator.
 *
 * The list is moderator-only on purpose: a room's membership is the room's
 * social graph, and the contract for this feature treats it like the other
 * management views. The answer joins the auth object's memberships (with each
 * account's live admin flag) and the index's creator (with the room's title), so
 * one request tells the client both who is there and what it may manage.
 *
 * @param {Record<string, any>} env
 * @param {{ name: string, admin: boolean, owner: boolean, room: string }} identity
 * @returns {Promise<Response>}
 */
async function handleRoomMembers(env, identity) {
  if (!canModerate(identity)) return fail('没有权限', 403);
  const entry = await findIndexedRoom(env, identity.room);
  if (entry === undefined) return fail('服务器开小差了，请重试', 500);
  if (entry === null) return fail('房间不存在', 404);
  if (isDmEntry(entry)) return fail('私聊不支持群管理操作', 403);

  const ownerName = ownerNameOf(entry);
  const members = await readRoomMembers(env, identity.room, ownerName);
  if (!members) return fail('服务器开小差了，请重试', 500);
  return json({
    ok: true,
    room: identity.room,
    title: typeof entry.title === 'string' ? entry.title : '',
    groupNo: Number.isSafeInteger(Number(entry.groupNo)) ? Number(entry.groupNo) : null,
    announcement: typeof entry.announcement === 'string' ? entry.announcement : '',
    owner: ownerName,
    isOwner: isRoomOwner(entry, identity.name),
    globalAdmin: identity.admin,
    members,
  });
}

/**
 * GET /api/room/mention-members: names only, for the @mention picker.
 *
 * Every room member may mention every other member (and 所有人), so this route
 * is not moderator-only like /api/room/members. It deliberately returns names
 * and nothing else: no owner/admin badges, join times or account flags.
 *
 * @param {Record<string, any>} env
 * @param {{ name: string, admin: boolean, owner: boolean, room: string }} identity
 * @returns {Promise<Response>}
 */
async function handleRoomMentionMembers(env, identity) {
  const entry = await findIndexedRoom(env, identity.room);
  if (entry === undefined) return fail('服务器开小差了，请重试', 500);
  if (entry === null) return fail('房间不存在', 404);
  const members = await readRoomMembers(env, identity.room, ownerNameOf(entry));
  if (!members) return fail('服务器开小差了，请重试', 500);
  return json({
    ok: true,
    room: identity.room,
    members: members.map((member) => String(member.name)),
  });
}

/**
 * GET /api/room/announcement: the open group's announcement.
 *
 * Every member may read it. Direct rooms have no announcement surface and are
 * refused here as well as on the write path; group callers receive an empty
 * string until a moderator publishes one.
 *
 * @param {Record<string, any>} env
 * @param {{ room: string, name: string }} identity
 * @returns {Promise<Response>}
 */
async function handleRoomAnnouncementGet(env, identity) {
  const entry = await findIndexedRoom(env, identity.room);
  if (entry === undefined) return fail('服务器开小差了，请重试', 500);
  if (entry === null) return fail('房间不存在', 404);
  if (isDmEntry(entry)) return fail('私聊不支持群公告', 403);
  return json({
    ok: true,
    room: identity.room,
    groupNo: Number.isSafeInteger(Number(entry.groupNo)) ? Number(entry.groupNo) : null,
    announcement: typeof entry.announcement === 'string' ? entry.announcement : '',
    announcementUpdatedAt: typeof entry.announcementUpdatedAt === 'string'
      ? entry.announcementUpdatedAt
      : null,
    announcementUpdatedBy: typeof entry.announcementUpdatedBy === 'string'
      ? entry.announcementUpdatedBy
      : null,
  });
}

/**
 * POST /api/room/announcement { announcement }: publish, edit or clear it.
 *
 * Only the room's owner or a global admin may change it, the same canModerate
 * rule as every other group-management route. Direct rooms are refused both by
 * that rule (their sessions carry no moderation power) and explicitly. After
 * the index saves the text, the room object broadcasts the new value so members
 * already in the chat update without a refresh.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {{ room: string, name: string, admin: boolean, owner: boolean }} identity
 * @returns {Promise<Response>}
 */
async function handleRoomAnnouncementSet(request, env, identity) {
  if (!canModerate(identity)) return fail('没有权限', 403);
  const body = await readJsonBodyCapped(request, MAX_ANNOUNCEMENT_BODY_BYTES);
  if (!body) return fail('body must be a JSON object', 400);
  const checked = checkedAnnouncement(body.announcement);
  if (checked.error) return fail(checked.error, 400);
  const entry = await findIndexedRoom(env, identity.room);
  if (entry === undefined) return fail('服务器开小差了，请重试', 500);
  if (entry === null) return fail('房间不存在', 404);
  if (isDmEntry(entry)) return fail('私聊不支持群公告', 403);

  const saved = await readInternalJson(await callIndex(env, '/index/announcement', {
    room: identity.room,
    announcement: checked.announcement,
    updatedBy: identity.name,
  }));
  if (!saved) return fail('服务器开小差了，请重试', 500);
  if (saved.ok !== true) {
    if (typeof saved.error === 'string' && saved.error !== '') return fail(saved.error, 400);
    return fail('服务器开小差了，请重试', 500);
  }
  if (saved.updated !== true) return fail('房间不存在', 404);

  /* The saved index row is authoritative; broadcasting is best effort because
     a socket relay failure must not turn a successful save into a retry that
     shows a false error. Reopening always reads the saved announcement. */
  try {
    await callRoom(env, identity.room, '/internal/announcement', {
      announcement: saved.announcement || '',
      announcementUpdatedAt: saved.announcementUpdatedAt || null,
      announcementUpdatedBy: saved.announcementUpdatedBy || null,
    });
  } catch {
    /* live delivery is best effort */
  }
  return json({
    ok: true,
    room: identity.room,
    announcement: typeof saved.announcement === 'string' ? saved.announcement : '',
    announcementUpdatedAt: typeof saved.announcementUpdatedAt === 'string'
      ? saved.announcementUpdatedAt
      : null,
    announcementUpdatedBy: typeof saved.announcementUpdatedBy === 'string'
      ? saved.announcementUpdatedBy
      : null,
  });
}

/**
 * POST /api/room/members/remove { name }: remove one member from this room.
 *
 * The target loses the membership row and every way back in: their room
 * sessions are revoked and their open sockets close with 4003 (via the room
 * object's private /internal/revoke), which is how the web client knows it was
 * removed rather than disconnected. The room's owner may not be removed by
 * anybody but a global admin, and nobody — not even the owner — may remove
 * themselves here: leaving is the room list's remove, which is a different act
 * with a different meaning.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {{ name: string, admin: boolean, owner: boolean, room: string }} identity
 * @returns {Promise<Response>}
 */
async function handleRoomMemberRemove(request, env, identity) {
  if (!canModerate(identity)) return fail('没有权限', 403);
  const body = await readJsonBody(request);
  if (!body) return fail('body must be a JSON object', 400);
  const name = accountNameOf(body.name);
  if (!name) return fail('昵称需为 1-32 个字符且不含控制字符', 400);
  if (sameName(name, identity.name)) {
    return fail('不能移除自己，退出房间请用房间列表里的移除', 400);
  }

  const entry = await findIndexedRoom(env, identity.room);
  if (entry === undefined) return fail('服务器开小差了，请重试', 500);
  if (entry === null) return fail('房间不存在', 404);
  if (isDmEntry(entry)) return fail('私聊不支持群管理操作', 403);
  if (isRoomOwner(entry, name) && !identity.admin) return fail('不能移除群主', 403);

  const removed = await readInternalJson(await callAuth(env, '/auth/room/remove-member', {
    room: identity.room,
    name,
  }));
  if (!removed) return fail('服务器开小差了，请重试', 500);
  if (removed.ok !== true) return fail('服务器开小差了，请重试', 500);
  if (removed.removed !== true) return fail('该成员不在这个房间里', 404);

  await revokeMemberSessions(env, identity.room, name);
  return json({ ok: true });
}

/* ------------------------------------------------------------------ */
/* Join modes and approval requests                                    */
/* ------------------------------------------------------------------ */

/**
 * GET /api/rooms/join-status?room=<id>: one applicant's own state.
 *
 * The account token is the only credential; the answer never exposes another
 * account's application. `request` is the newest one (pending/approved/
 * rejected), or null when the account never asked.
 */
async function handleRoomJoinStatus(request, env, token, url) {
  const account = await verifyAccountSession(env, token);
  if (!account) return fail('未登录或登录已过期', 401);
  const room = url.searchParams.get('room');
  if (!isRoomId(room)) return fail('room must be 32 lowercase hex characters', 400);
  const entry = await findIndexedRoom(env, room);
  if (entry === undefined) return fail('服务器开小差了，请重试', 500);
  if (entry === null) return fail('房间不存在', 404);
  const member = await readInternalJson(await callAuth(env, '/auth/account/rooms/member', { token, room }));
  if (!member || member.ok !== true) return fail('服务器开小差了，请重试', 500);
  const status = await readInternalJson(await callIndex(env, '/index/join-status', { room, name: account.name }));
  if (!status) return fail('服务器开小差了，请重试', 500);
  return json({
    ok: true,
    room,
    title: typeof entry.title === 'string' ? entry.title : '',
    joinMode: status.joinMode === 'approval' ? 'approval' : 'free',
    member: member.member === true,
    request: status.request || null,
  });
}

/** POST /api/rooms/join-status/cancel { room }: drop the caller's own application. */
async function handleRoomJoinCancel(request, env, token) {
  const account = await verifyAccountSession(env, token);
  if (!account) return fail('未登录或登录已过期', 401);
  const body = await readJsonBody(request);
  if (!body) return fail('body must be a JSON object', 400);
  if (!isRoomId(body.room)) return fail('room must be 32 lowercase hex characters', 400);
  const cancelled = await readInternalJson(await callIndex(env, '/index/join-request/cancel', {
    room: body.room,
    name: account.name,
  }));
  if (!cancelled || cancelled.ok !== true) return fail('服务器开小差了，请重试', 500);
  return json({ ok: true });
}

/**
 * Make one account a member of a room and stamp the history watermark.
 * Shared by an approval and by switching an approval room back to free.
 */
async function approveJoinMember(env, room, name) {
  const added = await readInternalJson(await callAuth(env, '/auth/room/add-member', { room, name }));
  if (!added) return { ok: false, error: '服务器开小差了，请重试' };
  if (added.ok !== true) {
    return { ok: false, error: typeof added.error === 'string' && added.error !== '' ? added.error : '服务器开小差了，请重试' };
  }
  const addedName = typeof added.name === 'string' && added.name !== '' ? added.name : name;
  if (added.added === true) {
    const stamped = await stampRoomJoin(env, room, addedName);
    if (!stamped) return { ok: false, error: '服务器开小差了，请重试' };
  }
  return { ok: true, added: added.added === true, name: addedName };
}

/** GET /api/room/join-requests: pending (or all) applications, moderator only. */
async function handleRoomJoinRequests(env, identity, url) {
  if (!canModerate(identity)) return fail('没有权限', 403);
  const entry = await findIndexedRoom(env, identity.room);
  if (entry === undefined) return fail('服务器开小差了，请重试', 500);
  if (entry === null) return fail('房间不存在', 404);
  if (isDmEntry(entry)) return fail('私聊不支持群管理操作', 403);
  const status = await readInternalJson(await callIndex(env, '/index/join-requests', {
    room: identity.room,
    all: url.searchParams.get('state') === 'all',
  }));
  if (!status || status.ok !== true) return fail('服务器开小差了，请重试', 500);
  return json({
    ok: true,
    room: identity.room,
    title: typeof entry.title === 'string' ? entry.title : '',
    joinMode: entry.joinMode === 'approval' ? 'approval' : 'free',
    requests: Array.isArray(status.requests) ? status.requests : [],
  });
}

/** POST /api/room/join-requests/decide { name, approve }: settle one application. */
async function handleRoomJoinRequestDecide(request, env, identity) {
  if (!canModerate(identity)) return fail('没有权限', 403);
  const body = await readJsonBody(request);
  if (!body) return fail('body must be a JSON object', 400);
  const name = accountNameOf(body.name);
  if (!name) return fail('昵称需为 1-32 个字符且不含控制字符', 400);
  if (typeof body.approve !== 'boolean') return fail('approve must be a boolean', 400);
  const entry = await findIndexedRoom(env, identity.room);
  if (entry === undefined) return fail('服务器开小差了，请重试', 500);
  if (entry === null) return fail('房间不存在', 404);
  if (isDmEntry(entry)) return fail('私聊不支持群管理操作', 403);
  /* Membership first, decision second: add-member is idempotent, so two
     moderators approving at once still create exactly one membership, and the
     conditional request update decides which of them "won". */
  if (body.approve) {
    const approved = await approveJoinMember(env, identity.room, name);
    if (!approved.ok) return fail(approved.error, 500);
  }
  const decided = await readInternalJson(await callIndex(env, '/index/join-request/decide', {
    room: identity.room,
    name,
    approve: body.approve,
    decidedBy: identity.name,
  }));
  if (!decided) return fail('服务器开小差了，请重试', 500);
  if (decided.ok !== true) {
    if (decided.code === 'already') return fail('该申请已被处理', 409);
    if (decided.code === 'not_found') return fail('申请不存在', 404);
    return fail('服务器开小差了，请重试', 500);
  }
  return json({ ok: true, name, approved: body.approve, request: decided.request || null });
}

/** GET/POST /api/room/join-mode: read or switch free/approval, moderator only. */
async function handleRoomJoinMode(request, env, identity) {
  if (!canModerate(identity)) return fail('没有权限', 403);
  const entry = await findIndexedRoom(env, identity.room);
  if (entry === undefined) return fail('服务器开小差了，请重试', 500);
  if (entry === null) return fail('房间不存在', 404);
  if (isDmEntry(entry)) return fail('私聊不支持群管理操作', 403);
  const currentMode = entry.joinMode === 'approval' ? 'approval' : 'free';
  if (request.method === 'GET') {
    return json({ ok: true, joinMode: currentMode });
  }
  if (entry.reserved === true) {
    return fail('系统群「BIG群」的加入方式不能修改', 400);
  }
  const body = await readJsonBody(request);
  if (!body) return fail('body must be a JSON object', 400);
  if (body.mode !== 'free' && body.mode !== 'approval') return fail('加入方式不正确', 400);
  const updated = await readInternalJson(await callIndex(env, '/index/join-mode', {
    room: identity.room,
    mode: body.mode,
  }));
  if (!updated || updated.ok !== true) return fail('服务器开小差了，请重试', 500);
  let approvedCount = 0;
  if (body.mode === 'free') {
    /* Turning approval off must not strand applicants: everybody who was
       waiting is admitted now (each membership write is the normal add path, so
       the history watermark is still stamped). */
    const listed = await readInternalJson(await callIndex(env, '/index/join-requests', {
      room: identity.room,
      all: false,
    }));
    const requests = listed && listed.ok === true && Array.isArray(listed.requests) ? listed.requests : [];
    for (const pendingRequest of requests.slice(0, 100)) {
      const name = accountNameOf(pendingRequest && pendingRequest.name);
      if (!name || name.toLowerCase() === String(identity.name).toLowerCase()) continue;
      const approved = await approveJoinMember(env, identity.room, name);
      if (!approved.ok) continue;
      const decided = await readInternalJson(await callIndex(env, '/index/join-request/decide', {
        room: identity.room,
        name,
        approve: true,
        decidedBy: identity.name,
      }));
      if (decided && decided.ok === true) approvedCount += 1;
    }
  }
  return json({ ok: true, joinMode: body.mode, approvedCount });
}

/**
 * POST /api/room/members/add { name }: add an existing account to this room.
 *
 * The owner or a global admin adds somebody by nickname. There is no invitation
 * mail and no password hand-off: the target's account gets the room's membership
 * row, which is exactly what joining with the password would have written, so the
 * room appears in their sidebar on the next refresh and opens without a password
 * from then on. Only an account that already exists can be added (the auth object
 * answers 账号不存在), adding somebody twice is reported as "already in the room"
 * rather than failing, and the owner — who is always a member already — cannot be
 * re-added.
 *
 * The membership write lives in the auth object because that object owns the
 * per-account room list and its cap; this route only checks the caller's power
 * and that the room still exists, then passes the object's refusal through as a
 * 400 with its own wording.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {{ name: string, admin: boolean, owner: boolean, room: string }} identity
 * @returns {Promise<Response>}
 */
async function handleRoomMemberAdd(request, env, identity) {
  if (!canModerate(identity)) return fail('没有权限', 403);
  const body = await readJsonBody(request);
  if (!body) return fail('body must be a JSON object', 400);
  const name = accountNameOf(body.name);
  if (!name) return fail('昵称需为 1-32 个字符且不含控制字符', 400);
  if (sameName(name, identity.name)) return fail('你已经在房间里了', 400);

  const entry = await findIndexedRoom(env, identity.room);
  if (entry === undefined) return fail('服务器开小差了，请重试', 500);
  if (entry === null) return fail('房间不存在', 404);
  if (isDmEntry(entry)) return fail('私聊不支持群管理操作', 403);
  if (isRoomOwner(entry, name)) return fail('该账号是群主，已经在房间里了', 400);

  const added = await readInternalJson(await callAuth(env, '/auth/room/add-member', {
    room: identity.room,
    name,
  }));
  if (!added) return fail('服务器开小差了，请重试', 500);
  if (added.ok !== true) {
    /* The only expected refusal is "no such account" or the target's room-list
       cap, both of which carry the object's own Chinese sentence. */
    if (typeof added.error === 'string' && added.error !== '') return fail(added.error, 400);
    return fail('服务器开小差了，请重试', 500);
  }
  const addedName = typeof added.name === 'string' && added.name !== '' ? added.name : name;
  /* A member added from 群管理 is a new member: stamp the history watermark. An
     account that was already in the room (added:false, a legacy membership) is
     not re-stamped. */
  if (added.added === true) {
    const stamped = await stampRoomJoin(env, identity.room, addedName);
    if (!stamped) {
      try {
        await callAuth(env, '/auth/room/remove-member', { room: identity.room, name: addedName });
      } catch {
        /* the 500 below is the answer that matters */
      }
      return fail('服务器开小差了，请重试', 500);
    }
  }
  return json({
    ok: true,
    name: addedName,
    added: added.added === true,
  });
}

/**
 * POST /api/room/rename { title }: rename the room for everybody.
 *
 * Only the index row changes — every membership and session keeps pointing at
 * the same room id — so a rename is visible in every member's list on its next
 * refresh. The title rules are the room-list creation rules with the empty
 * string refused, because a renamed room must not become nameless.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {{ name: string, admin: boolean, owner: boolean, room: string }} identity
 * @returns {Promise<Response>}
 */
async function handleRoomRename(request, env, identity) {
  if (!canModerate(identity)) return fail('没有权限', 403);
  const body = await readJsonBody(request);
  if (!body) return fail('body must be a JSON object', 400);
  const checked = checkedRoomTitle(body.title);
  if (checked.error || checked.title === '') return fail('房间名称需为 1-40 个字符', 400);

  const entry = await findIndexedRoom(env, identity.room);
  if (entry === undefined) return fail('服务器开小差了，请重试', 500);
  if (entry === null) return fail('房间不存在', 404);
  if (isDmEntry(entry)) return fail('私聊不支持群管理操作', 403);

  const renamed = await readInternalJson(await callIndex(env, '/index/rename', {
    room: identity.room,
    title: checked.title,
  }));
  if (!renamed) return fail('服务器开小差了，请重试', 500);
  if (renamed.ok !== true) {
    /* The index refuses a name another room already uses; show its sentence. */
    if (typeof renamed.error === 'string' && renamed.error !== '') return fail(renamed.error, 400);
    return fail('服务器开小差了，请重试', 500);
  }
  if (renamed.updated !== true) return fail('房间不存在', 404);
  return json({ ok: true, title: checked.title });
}

/**
 * POST /api/room/password { password }: replace this room's join password.
 *
 * Only the verifier in the index changes. The room's id, title, sessions and
 * memberships are untouched, so existing members keep their seats; the next
 * person to join must type the new password. Legacy rooms (whose id is the old
 * password-derived hash) may also switch to a stored verifier; the legacy
 * password-open route re-checks that verifier when it is present.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {{ name: string, admin: boolean, owner: boolean, room: string }} identity
 * @returns {Promise<Response>}
 */
async function handleRoomPassword(request, env, identity) {
  if (!canModerate(identity)) return fail('没有权限', 403);
  const body = await readJsonBody(request);
  if (!body) return fail('body must be a JSON object', 400);
  if (!validRoomPassword(body.password)) return fail('密码需为 1-200 个字符', 400);

  const entry = await findIndexedRoom(env, identity.room);
  if (entry === undefined) return fail('服务器开小差了，请重试', 500);
  if (entry === null) return fail('房间不存在', 404);
  if (isDmEntry(entry)) return fail('私聊不支持群管理操作', 403);
  if (entry.reserved === true) return fail('系统群「BIG群」不能修改密码', 403);

  const joinHash = await roomJoinHash(body.password);
  const saved = await readInternalJson(await callIndex(env, '/index/password', {
    room: identity.room,
    joinHash,
  }));
  if (!saved) return fail('服务器开小差了，请重试', 500);
  if (saved.ok !== true) {
    if (typeof saved.error === 'string' && saved.error !== '') return fail(saved.error, 403);
    return fail('服务器开小差了，请重试', 500);
  }
  if (saved.updated !== true) return fail('房间不存在', 404);
  return json({ ok: true });
}

/**
 * POST /api/room/delete: dissolve this room.
 *
 * The owner or a global admin may end the room: its log is emptied, every room
 * session is deleted, every open socket closes with 4004, the index row is
 * forgotten and every membership row is purged. That is exactly the dissolve the
 * dashboard's delete performs, so there is one destructive path, not two. A
 * second call answers 404 because the index row is gone — idempotence enough for
 * a destructive route.
 *
 * @param {Record<string, any>} env
 * @param {{ name: string, admin: boolean, owner: boolean, room: string }} identity
 * @returns {Promise<Response>}
 */
async function handleRoomDissolve(env, identity) {
  if (!canModerate(identity)) return fail('没有权限', 403);
  const entry = await findIndexedRoom(env, identity.room);
  if (entry === undefined) return fail('服务器开小差了，请重试', 500);
  if (entry === null) return fail('房间不存在', 404);
  if (isDmEntry(entry)) return fail('私聊不支持群管理操作', 403);
  if (entry.reserved === true) return fail('「BIG群」不能解散', 403);

  const dissolved = await dissolveRoom(env, identity.room);
  if (!dissolved) return fail('服务器开小差了，请重试', 500);
  return json({ ok: true, removed: dissolved.removed });
}

/**
 * GET /api/admin/me
 *
 * The dashboard page's own identity check. It is authenticated by the HttpOnly
 * cookie and by nothing else: an Authorization header is deliberately ignored,
 * because this route exists to answer "does this browser hold a dashboard
 * session", and then to hand the page a token it can put on the real admin
 * requests.
 *
 * The account object both verifies the cookie's token and issues its replacement
 * in one call, so the flags cannot come from a different read than the token. A
 * global admin who is not on DASHBOARD_ADMINS gets the same 401 as no session at
 * all, so the page can never hold a token for the dashboard APIs. No CORS
 * headers are added: the page is same-origin, and a cross-origin script must not
 * be able to read the token this answers with.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @returns {Promise<Response>}
 */
async function handleAdminMe(request, env) {
  if (request.method !== 'GET') return fail('method not allowed', 405);
  const token = cookieValue(request.headers.get('Cookie'), ADMIN_COOKIE_NAME);
  if (!isAccountToken(token)) return fail('未登录或登录已过期', 401);
  const issued = await readInternalJson(await callAuth(env, '/auth/account/issue', { token }));
  if (!issued || issued.ok !== true || issued.admin !== true || !isAccountToken(issued.token)) {
    return fail('未登录或登录已过期', 401);
  }
  const issuedName = String(issued.name ?? '');
  if (!isDashboardAdmin(env, { name: issuedName, admin: true })) {
    return fail('未登录或登录已过期', 401);
  }
  return json({ ok: true, name: issuedName, admin: true, token: issued.token });
}

/**
 * The account half of /api/admin/*: the dashboard's routes.
 *
 * These routes are not a room's. They take an account token ('a.' prefix) and
 * never a room session, and the account must be a dashboard admin: a global
 * admin listed in DASHBOARD_ADMINS. A global admin who is not listed gets the
 * same 403 a member gets, so the dashboard surface cannot be reached by an
 * account that merely has in-chat moderation powers. The check runs before any
 * route is chosen, so a caller who is not a dashboard admin cannot use the
 * answer to learn which dashboard paths exist.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {URL} url
 * @returns {Promise<Response>}
 */
async function handleAdmin(request, env, url) {
  const token = bearerToken(request);
  // A room token is a live credential for one room, not an account. It is
  // refused as missing here rather than answered with the member's 403: there
  // is no account behind it to have a flag.
  if (!isAccountToken(token)) return fail('未登录或登录已过期', 401);
  const account = await verifyAccountSession(env, token);
  if (!account) return fail('未登录或登录已过期', 401);
  if (!account.admin) return fail('没有权限', 403);
  // Global admin is necessary but not sufficient: the dashboard list decides who
  // may operate it. Anybody else gets the same answer a member gets.
  if (!isDashboardAdmin(env, account)) return fail('没有权限', 403);

  if (url.pathname === '/api/admin/rooms') {
    if (request.method !== 'GET') return fail('method not allowed', 405);
    return handleAdminRooms(env);
  }
  if (url.pathname === '/api/admin/rooms/messages') {
    if (request.method !== 'GET') return fail('method not allowed', 405);
    return handleAdminMessages(env, url);
  }
  if (url.pathname === '/api/admin/rooms/clear') {
    if (request.method !== 'POST') return fail('method not allowed', 405);
    return handleAdminClear(request, env);
  }
  if (url.pathname === '/api/admin/rooms/delete') {
    if (request.method !== 'POST') return fail('method not allowed', 405);
    return handleAdminDelete(request, env);
  }
  if (url.pathname === '/api/admin/rooms/members') {
    if (request.method !== 'GET') return fail('method not allowed', 405);
    return handleAdminRoomMembers(env, url);
  }
  if (url.pathname === '/api/admin/rooms/members/remove') {
    if (request.method !== 'POST') return fail('method not allowed', 405);
    return handleAdminMemberRemove(request, env);
  }
  if (url.pathname === '/api/admin/rooms/rename') {
    if (request.method !== 'POST') return fail('method not allowed', 405);
    return handleAdminRoomRename(request, env);
  }
  if (url.pathname === '/api/admin/accounts/promote') {
    if (request.method !== 'POST') return fail('method not allowed', 405);
    return handleAdminPromote(request, env);
  }
  if (url.pathname === '/api/admin/accounts/revoke') {
    if (request.method !== 'POST') return fail('method not allowed', 405);
    return handleAdminRevoke(request, env);
  }
  if (url.pathname === '/api/admin/files') {
    if (request.method !== 'GET') return fail('method not allowed', 405);
    return handleAdminFiles(env);
  }
  return fail('unknown endpoint', 404);
}

/**
 * GET /api/admin/rooms
 *
 * The index holds which rooms exist and when they were opened; the counts are
 * not in it. Each room's own object is asked for /internal/stats, all at once,
 * because a count remembered by the index would go stale the moment somebody
 * posted and the dashboard must not show a number it did not measure. A room
 * whose stats cannot be read fails the whole answer: showing 0 would claim the
 * room is empty when the truth is that nobody looked.
 *
 * @param {Record<string, any>} env
 * @returns {Promise<Response>}
 */
async function handleAdminRooms(env) {
  const listed = await readInternalJson(await getInternal(indexStub(env), '/index/rooms'));
  if (!listed || !Array.isArray(listed.rooms)) return fail('internal error', 500);

  // The index is written only by /index/seen, which validates the same shape,
  // but a damaged row still must not become an object name: an entry that is
  // not a room id is skipped, so it can never address 'auth' or 'index'.
  const entries = listed.rooms.filter((entry) => entry && isRoomId(entry.room) && !isDmEntry(entry));
  const stats = await Promise.all(
    entries.map((entry) => getInternal(roomStub(env, entry.room), '/internal/stats').then(readInternalJson)),
  );

  const rooms = [];
  for (let i = 0; i < entries.length; i += 1) {
    const body = stats[i];
    if (!body || body.ok !== true) return fail('internal error', 500);
    rooms.push({
      room: entries[i].room,
      // The index stores null for a room no title was ever given; the dashboard
      // prints it like the sidebar does, so the fallback belongs here too.
      title: typeof entries[i].title === 'string' ? entries[i].title : '',
      creator: typeof entries[i].creator === 'string' ? entries[i].creator : '',
      createdAt: entries[i].createdAt,
      lastSeen: entries[i].lastSeen,
      /* The dashboard must not offer 改名/删除 for the deployment's group: the
         Worker refuses both, so the buttons would only produce dead errors. */
      reserved: entries[i].reserved === true,
      messages: Number.isSafeInteger(body.messages) ? body.messages : 0,
      lastTime: body.lastTime ?? null,
    });
  }
  rooms.sort((left, right) => String(right.lastSeen).localeCompare(String(left.lastSeen)));
  return json({ ok: true, rooms });
}

/**
 * GET /api/admin/rooms/messages?room=<room>&limit=<n>
 *
 * Newest first, straight from the room's own log. room is validated before it
 * is allowed to name an object; a room the index does not know is 404, so the
 * dashboard cannot use this route to probe for objects that were never opened.
 *
 * @param {Record<string, any>} env
 * @param {URL} url
 * @returns {Promise<Response>}
 */
async function handleAdminMessages(env, url) {
  const room = url.searchParams.get('room');
  if (!isRoomId(room)) return fail('room must be 32 lowercase hex characters', 400);
  const entry = await findIndexedRoom(env, room);
  if (entry === undefined) return fail('internal error', 500);
  if (entry === null) return fail('房间不存在', 404);
  const hidden = adminRoomNotVisible(entry);
  if (hidden) return hidden;

  const limit = recentLimit(url.searchParams.get('limit'));
  const body = await readInternalJson(
    await getInternal(roomStub(env, room), '/internal/recent?limit=' + limit),
  );
  if (!body || !Array.isArray(body.messages)) return fail('internal error', 500);
  return json({ ok: true, messages: body.messages });
}

/**
 * POST /api/admin/rooms/clear { room }
 *
 * The room's private /internal/clear does the deletion and broadcasts
 * messages-reset to that room's sockets; the Worker verifies that the room is
 * known and relays the count. The index row stays, so a cleared room is still
 * listed, with 0 messages.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @returns {Promise<Response>}
 */
async function handleAdminClear(request, env) {
  const parsed = await adminRoomFromBody(request);
  if (parsed.response) return parsed.response;
  const entry = await findIndexedRoom(env, parsed.room);
  if (entry === undefined) return fail('internal error', 500);
  if (entry === null) return fail('房间不存在', 404);
  const hidden = adminRoomNotVisible(entry);
  if (hidden) return hidden;

  const body = await readInternalJson(await callRoom(env, parsed.room, '/internal/clear', {}));
  if (!body || body.ok !== true) return fail('internal error', 500);
  // The log is gone, so message-only attachment objects and file rows are
  // garbage too. Files embedded in the surviving announcement are not: keep
  // those rows and objects so the notice does not lose its pictures or cards.
  // Best effort and after the clear: the clear's answer is already decided.
  const keep = typeof entry.announcement === 'string'
    ? announcementEmbeddedFiles(entry.announcement)
    : new Set();
  await cleanupRoomFiles(env, parsed.room, keep);
  return json({ ok: true, removed: Number.isSafeInteger(body.removed) ? body.removed : 0 });
}

/**
 * POST /api/admin/rooms/delete { room }
 *
 * The dashboard's one destructive route. It goes through the same dissolve path
 * a room's own moderator uses, so an admin delete empties the log, revokes every
 * room session, closes the sockets with 4004, forgets the index row and purges
 * the memberships — exactly what a member would experience if the owner deleted
 * the room. The request and answer are unchanged ({ room } in, { ok } out); a
 * failed step leaves the room listed so the attempt can be repeated.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @returns {Promise<Response>}
 */
async function handleAdminDelete(request, env) {
  const parsed = await adminRoomFromBody(request);
  if (parsed.response) return parsed.response;
  const entry = await findIndexedRoom(env, parsed.room);
  if (entry === undefined) return fail('internal error', 500);
  if (entry === null) return fail('房间不存在', 404);
  const hidden = adminRoomNotVisible(entry);
  if (hidden) return hidden;
  if (entry.reserved === true) return fail('「BIG群」不能删除', 403);

  const dissolved = await dissolveRoom(env, parsed.room);
  if (!dissolved) return fail('internal error', 500);
  return json({ ok: true });
}

/**
 * GET /api/admin/rooms/members?room=<room>
 *
 * The dashboard's view of one room's membership: the index knows the room's
 * title and creator, the auth object knows the members and the accounts' admin
 * flags, and owner is the creator comparison. No room session is involved, so
 * an admin can see the members of a room it never opened.
 *
 * @param {Record<string, any>} env
 * @param {URL} url
 * @returns {Promise<Response>}
 */
async function handleAdminRoomMembers(env, url) {
  const room = url.searchParams.get('room');
  if (!isRoomId(room)) return fail('room must be 32 lowercase hex characters', 400);
  const entry = await findIndexedRoom(env, room);
  if (entry === undefined) return fail('internal error', 500);
  if (entry === null) return fail('房间不存在', 404);
  const hidden = adminRoomNotVisible(entry);
  if (hidden) return hidden;

  const ownerName = ownerNameOf(entry);
  const members = await readRoomMembers(env, room, ownerName);
  if (!members) return fail('internal error', 500);
  return json({
    ok: true,
    room,
    title: typeof entry.title === 'string' ? entry.title : '',
    owner: ownerName,
    members,
  });
}

/**
 * POST /api/admin/rooms/members/remove { room, name }
 *
 * The dashboard may remove anyone, including the room's owner: it is the account
 * that can already clear or delete any room, and an owner who has left is not a
 * reason to leave their membership row behind. The membership row and the room
 * sessions are the same removal as the in-room route, so the target's open
 * sockets close with 4003.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @returns {Promise<Response>}
 */
async function handleAdminMemberRemove(request, env) {
  const body = await readJsonBody(request);
  if (!body) return fail('body must be a JSON object', 400);
  const room = body.room;
  if (!isRoomId(room)) return fail('room must be 32 lowercase hex characters', 400);
  const name = accountNameOf(body.name);
  if (!name) return fail('昵称需为 1-32 个字符且不含控制字符', 400);

  const entry = await findIndexedRoom(env, room);
  if (entry === undefined) return fail('internal error', 500);
  if (entry === null) return fail('房间不存在', 404);
  const hidden = adminRoomNotVisible(entry);
  if (hidden) return hidden;

  const removed = await readInternalJson(await callAuth(env, '/auth/room/remove-member', { room, name }));
  if (!removed) return fail('internal error', 500);
  if (removed.ok !== true) return fail('internal error', 500);
  if (removed.removed !== true) return fail('该成员不在这个房间里', 404);

  await revokeMemberSessions(env, room, name);
  return json({ ok: true });
}

/**
 * POST /api/admin/rooms/rename { room, title }
 *
 * The dashboard renames any indexed room. The title rules are the room route's
 * rules — required, trimmed, 1-40 characters, no control characters — so the
 * dashboard cannot store a name the sidebar would refuse.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @returns {Promise<Response>}
 */
async function handleAdminRoomRename(request, env) {
  const body = await readJsonBody(request);
  if (!body) return fail('body must be a JSON object', 400);
  const room = body.room;
  if (!isRoomId(room)) return fail('room must be 32 lowercase hex characters', 400);
  const checked = checkedRoomTitle(body.title);
  if (checked.error || checked.title === '') return fail('房间名称需为 1-40 个字符', 400);

  const entry = await findIndexedRoom(env, room);
  if (entry === undefined) return fail('internal error', 500);
  if (entry === null) return fail('房间不存在', 404);
  const hidden = adminRoomNotVisible(entry);
  if (hidden) return hidden;

  const renamed = await readInternalJson(await callIndex(env, '/index/rename', { room, title: checked.title }));
  if (!renamed) return fail('internal error', 500);
  if (renamed.ok !== true) {
    /* The dashboard shows the index's reason (a duplicate room name is the only
       expected one); everything else stays the generic internal error. */
    if (typeof renamed.error === 'string' && renamed.error !== '') return fail(renamed.error, 400);
    return fail('internal error', 500);
  }
  if (renamed.updated !== true) return fail('房间不存在', 404);
  return json({ ok: true, title: checked.title });
}

/**
 * POST /api/admin/accounts/promote { name }: grant an existing account
 * global-admin rights.
 *
 * Promotion is a grant, never a creation: the name must already exist, so a
 * typo is answered with found:false and changes nothing. The answer separates
 * "the flag changed" (promoted:true) from "it was already set" (promoted:false,
 * admin:true), which makes a repeated click harmless and visible. Nothing about
 * the account's credentials is read or returned — the only fact exposed is that
 * the account exists and what its admin flag is now.
 *
 * The flag lives on the accounts row and every identity check joins it live, so
 * the promoted account's already-issued sessions are admin on their next
 * request; no token has to be reissued. The dashboard's HttpOnly cookie is a
 * login-time artefact, so the promoted account gets /admin on its next login.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @returns {Promise<Response>}
 */
async function handleAdminPromote(request, env) {
  const body = await readJsonBody(request);
  if (!body) return fail('body must be a JSON object', 400);
  const name = accountNameOf(body.name);
  if (!name) return fail('昵称需为 1-32 个字符且不含控制字符', 400);

  const granted = await readInternalJson(await callAuth(env, '/auth/account/admin-grant', { name }));
  if (!granted || granted.ok !== true) return fail('服务器开小差了，请重试', 500);

  return json({
    ok: true,
    name: typeof granted.name === 'string' ? granted.name : name,
    found: granted.found === true,
    promoted: granted.promoted === true,
    admin: granted.admin === true,
  });
}

/**
 * POST /api/admin/accounts/revoke { name }: take global-admin rights away from
 * an existing account.
 *
 * The mirror of promote: without it a mistaken promotion could only be undone by
 * the database. Revocation flips the accounts row and nothing else; account
 * tokens read the flag live, so the account is an ordinary member on its next
 * request, while room sessions keep the snapshot they were opened with until the
 * room is opened again.
 *
 * The configured dashboard administrators cannot be revoked here: that is the
 * lockout guard. The dashboard is the surface that grants and revokes the flag,
 * so an API call must never be able to remove the last operator that could fix
 * the configuration. (Editing DASHBOARD_ADMINS is still a deploy decision;
 * this route only guards against locking the deployment out from the API.)
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @returns {Promise<Response>}
 */
async function handleAdminRevoke(request, env) {
  const body = await readJsonBody(request);
  if (!body) return fail('body must be a JSON object', 400);
  const name = accountNameOf(body.name);
  if (!name) return fail('昵称需为 1-32 个字符且不含控制字符', 400);
  if (dashboardAdminNames(env).some((allowed) => sameName(allowed, name))) {
    return fail('不能撤销管理后台管理员', 400);
  }

  const revoked = await readInternalJson(await callAuth(env, '/auth/account/admin-revoke', { name }));
  if (!revoked || revoked.ok !== true) return fail('服务器开小差了，请重试', 500);

  return json({
    ok: true,
    name: typeof revoked.name === 'string' ? revoked.name : name,
    found: revoked.found === true,
    revoked: revoked.revoked === true,
    admin: revoked.admin === true,
  });
}

/**
 * One room's row from the index, or null when the index does not know it.
 *
 * undefined means the index could not be read at all; the admin route answers
 * 500 for that and 404 only for a real absence, so an object hiccup is not
 * reported as "no such room". room must already be a validated room id.
 *
 * @param {Record<string, any>} env
 * @param {string} room
 * @returns {Promise<Record<string, any>|null|undefined>}
 */
async function findIndexedRoom(env, room) {
  if (!isRoomId(room)) return null;
  const body = await readInternalJson(
    await getInternal(indexStub(env), '/index/get?room=' + room),
  );
  if (!body || body.ok !== true) return undefined;
  return body.room && body.room.room === room ? body.room : null;
}

/**
 * Direct rooms never exist for the dashboard.
 *
 * The list already omits them; every route that receives a room id from the
 * dashboard applies this second check and answers exactly like an unknown room,
 * so a guessed id cannot read messages, members or metadata of a private chat.
 */
function adminRoomNotVisible(entry) {
  return isDmEntry(entry) ? fail('房间不存在', 404) : null;
}

/**
 * The first room with this name, or null when no room has it.
 *
 * Names may repeat; callers that must detect ambiguity use
 * findIndexedRoomsByTitle instead. undefined means the index could not
 * be read, which the caller must answer as 500 rather than "not found"; that
 * difference is what stops a read hiccup from creating a duplicate room.
 *
 * @param {Record<string, any>} env
 * @param {string} title
 * @returns {Promise<object|null|undefined>}
 */
async function findIndexedRoomByTitle(env, title) {
  const rooms = await findIndexedRoomsByTitle(env, title);
  if (rooms === undefined) return undefined;
  return rooms[0] || null;
}

/**
 * Every group with this display name, oldest first.
 *
 * Names may repeat. undefined means the index could not be read (the caller
 * must answer 500 rather than guess there are no matches).
 *
 * @param {Record<string, any>} env
 * @param {string} title
 * @returns {Promise<object[]|undefined>}
 */
async function findIndexedRoomsByTitle(env, title) {
  if (typeof title !== 'string' || title.trim() === '') return [];
  const answer = await readInternalJson(await callIndex(env, '/index/find-title', { title }));
  if (!answer || answer.ok !== true) return undefined;
  const rooms = Array.isArray(answer.rooms)
    ? answer.rooms
    : answer.room
      ? [answer.room]
      : [];
  return rooms.filter((room) => room && !isDmEntry(room));
}

/**
 * The one group with this group number, or null when no group has it.
 *
 * @param {Record<string, any>} env
 * @param {number} groupNo
 * @returns {Promise<object|null|undefined>}
 */
async function findIndexedRoomByGroupNo(env, groupNo) {
  const answer = await readInternalJson(await callIndex(env, '/index/find-group-no', { groupNo }));
  if (!answer || answer.ok !== true) return undefined;
  if (answer.room && isDmEntry(answer.room)) return null;
  return answer.room || null;
}

/**
 * The deployment's mandatory group, created on first use.
 *
 * A room is normally created by a user with a password; BIG群 has no owner and
 * no password anybody can type. Its index row is created here with a random
 * join hash and marked reserved, and every account's first room-list read adds
 * the membership. A concurrent first use is harmless: /index/seen's title check
 * is atomic, and the loser re-reads the winner's row.
 *
 * @param {Record<string, any>} env
 * @returns {Promise<object|null>} the index entry, or null when the index failed
 */
async function ensureBigRoom(env) {
  const existing = await findIndexedRoomByTitle(env, BIG_ROOM_TITLE);
  if (existing === undefined) return null;
  if (existing && isRoomId(existing.room)) {
    if (existing.reserved !== true) {
      try {
        await callIndex(env, '/index/reserve', { room: existing.room });
      } catch {
        /* the next list read tries again */
      }
      existing.reserved = true;
    }
    return existing;
  }

  const now = new Date().toISOString();
  const room = randomRoomId();
  const joinHash = await roomJoinHash(randomToken());
  let created = null;
  try {
    created = await readInternalJson(await callIndex(env, '/index/seen', {
      room,
      at: now,
      title: BIG_ROOM_TITLE,
      creator: '',
      joinMode: 'free',
      joinHash,
    }));
  } catch {
    created = null;
  }
  if (!created || created.ok !== true) {
    const raced = await findIndexedRoomByTitle(env, BIG_ROOM_TITLE);
    return raced && isRoomId(raced.room) ? raced : null;
  }
  try {
    await callIndex(env, '/index/reserve', { room });
  } catch {
    /* it is still the titled room; the next ensure marks it reserved */
  }
  return {
    room,
    title: BIG_ROOM_TITLE,
    createdAt: now,
    lastSeen: now,
    lastActivity: null,
    creator: null,
    reserved: true,
    joinMode: 'free',
  };
}

/**
 * Make sure this account is in BIG群.
 *
 * Called on every room-list read. The account object's row is the sidebar
 * membership; the room object's /internal/join records the history watermark.
 * `reserved: true` lets the mandatory room past the 100-room per-account cap —
 * it is not something the account can decline, so the cap cannot exclude it.
 *
 * @param {Record<string, any>} env
 * @param {string} token
 * @param {{name: string}} account
 * @param {{rooms: object[]}} listed the account object's list answer
 * @returns {Promise<object|null>} the BIG群 index entry when it is in the list
 */
async function ensureBigRoomMember(env, token, account, listed) {
  const big = await ensureBigRoom(env);
  if (!big || !isRoomId(big.room)) return null;
  if (listed.rooms.some((entry) => entry && entry.room === big.room)) return big;
  const added = await readInternalJson(await callAuth(env, '/auth/account/rooms/add', {
    token,
    room: big.room,
    reserved: true,
  }));
  if (!added || added.ok !== true) return null;
  if (added.added === true) await stampRoomJoin(env, big.room, account.name);
  listed.rooms.push({ room: big.room, joinedAt: new Date().toISOString() });
  return big;
}

/**
 * One room's index row, with every failure folded into "no row".
 *
 * The legacy open route must keep answering even when the index object is having
 * a bad minute: it has always issued a room token without consulting the index,
 * and the only thing ownership adds there is an owner flag that a missing row
 * answers correctly as false. Add/open paths use findIndexedRoom directly
 * because they must tell a real absence from a failed read.
 *
 * @param {Record<string, any>} env
 * @param {string} room
 * @returns {Promise<Record<string, any>|null>}
 */
async function findIndexedRoomQuietly(env, room) {
  try {
    const entry = await findIndexedRoom(env, room);
    return entry ?? null;
  } catch {
    return null;
  }
}

/**
 * The member list of one room, each member's account admin flag and whether
 * that member is the room's owner.
 *
 * Two objects are involved: the account object owns the membership rows and the
 * accounts table (where the admin flag lives), and the index owns the creator.
 * The Worker joins them because neither object should know the other's table.
 * owner is compared case-insensitively, like every account name.
 *
 * @param {Record<string, any>} env
 * @param {string} room
 * @param {string|null} ownerName
 * @returns {Promise<Array<{ name: string, joinedAt: string, admin: boolean, owner: boolean, avatar: string|null }>|null>}
 */
async function readRoomMembers(env, room, ownerName) {
  const body = await readInternalJson(await callAuth(env, '/auth/room/members', { room }));
  if (!body || body.ok !== true || !Array.isArray(body.members)) return null;
  return body.members.map((member) => ({
    name: String(member.name),
    joinedAt: String(member.joinedAt),
    admin: member.admin === true,
    owner: sameName(ownerName, member.name),
    /* Additive: a member's avatar comes from the account row, so the client can
       draw member avatars in the room-management list without extra requests. */
    avatar: typeof member.avatar === 'string' && member.avatar !== '' ? member.avatar : null,
  }));
}

/**
 * Delete one member's room sessions and close the sockets they have open.
 *
 * Both halves are one removal: the membership row is gone, so every token that
 * could still reach the room has to stop working, and a socket that is already
 * open would otherwise keep delivering messages to somebody who is no longer a
 * member. Best effort on purpose — the membership write already happened and
 * the caller needs its success answer; a revoke that failed leaves session rows
 * that a later request would still accept, which is logged rather than hidden.
 *
 * @param {Record<string, any>} env
 * @param {string} room
 * @param {string} name
 * @returns {Promise<void>}
 */
async function revokeMemberSessions(env, room, name) {
  try {
    const body = await readInternalJson(await callRoom(env, room, '/internal/revoke', { name }));
    if (!body || body.ok !== true) console.error('member session revoke failed for ' + room);
  } catch (err) {
    console.error('member session revoke failed for ' + room + ': ' + (err && err.message ? err.message : String(err)));
  }
}

/**
 * Dissolve one indexed room: empty the log, drop every session, close every
 * socket with 4004, forget the index row and purge the memberships.
 *
 * This is the one destructive path, shared by a room's own moderator
 * (POST /api/room/delete) and the dashboard (POST /api/admin/rooms/delete), so
 * the two can never differ in what they leave behind. The room object's
 * /internal/dissolve does the clearing and closes the sockets; the index row and
 * the membership rows go afterwards, because a room that must disappear from
 * lists must not stay findable by id either. The membership purge is best
 * effort: once the index row is gone no list or open can reach the room anyway,
 * and failing the whole answer would invite a retry that can only 404.
 *
 * @param {Record<string, any>} env
 * @param {string} room
 * @returns {Promise<{ removed: number }|null>} null when a step that must succeed failed
 */
async function dissolveRoom(env, room) {
  const dissolved = await readInternalJson(await callRoom(env, room, '/internal/dissolve', {}));
  if (!dissolved || dissolved.ok !== true) return null;
  const forgotten = await readInternalJson(await callIndex(env, '/index/remove', { room }));
  if (!forgotten || forgotten.ok !== true) return null;
  try {
    const purged = await readInternalJson(await callAuth(env, '/auth/room/purge', { room }));
    if (!purged || purged.ok !== true) console.error('membership purge failed for ' + room);
  } catch (err) {
    console.error('membership purge failed for ' + room + ': ' + (err && err.message ? err.message : String(err)));
  }
  // The room is gone, so its attachment objects and file rows are garbage. Best
  // effort and last: the dissolve is already decided, and cleanup never changes
  // the answer.
  await cleanupRoomFiles(env, room);
  return { removed: Number.isSafeInteger(dissolved.removed) ? dissolved.removed : 0 };
}

/**
 * The room named in one admin request body, or the 400 to answer with.
 *
 * The shape is checked here, before any object is addressed, so 'auth',
 * 'index', '../x', a 31-character room and an uppercase room are all refused
 * as bad input rather than becoming Durable Object names.
 *
 * @param {Request} request
 * @returns {Promise<{ room: string }|{ response: Response }>}
 */
async function adminRoomFromBody(request) {
  const body = await readJsonBody(request);
  if (!body) return { response: fail('body must be a JSON object', 400) };
  if (!isRoomId(body.room)) {
    return { response: fail('room must be 32 lowercase hex characters', 400) };
  }
  return { room: body.room };
}

/** Parse one JSON object from text, or null for anything else. */
function jsonObjectOf(text) {
  try {
    const value = JSON.parse(text);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {
    // Fall through to the null the caller refuses.
  }
  return null;
}

/** A JSON object from a small request, or null for anything else. */
async function readJsonBody(request) {
  const raw = await request.text();
  if (raw.length > MAX_AUTH_BYTES) return null;
  return jsonObjectOf(raw);
}

/**
 * A JSON object from a request whose body is legitimately larger than an auth
 * body, read under an explicit cap.
 *
 * The avatar and announcement writes use this: an avatar data URL is up to
 * 40 KB, and a large Markdown announcement can exceed 16 KB after UTF-8 and
 * JSON encoding, so readJsonBody would refuse a legal write. The bytes are read
 * with readBodyCapped, which stops at the cap instead of buffering the whole
 * body, and the same JSON-object rule applies. A null answer means "too large
 * or not a JSON object"; the caller validates the payload itself and answers
 * 400 either way.
 *
 * @param {Request} request
 * @param {number} cap
 * @returns {Promise<Record<string, any>|null>}
 */
async function readJsonBodyCapped(request, cap) {
  const bytes = await readBodyCapped(request, cap);
  if (!bytes) return null;
  return jsonObjectOf(new TextDecoder().decode(bytes));
}

/**
 * Send an authorised room request to whoever owns it: the bucket for
 * attachment bytes, the room object for the log, the sessions and clearing.
 *
 * The account routes never reach here: handleApi sends /api/auth/* to the
 * account object, and this function only ever sees a verified room identity.
 * The room-management routes are answered by the Worker itself — they join the
 * index and the auth object, which no single room object may do — but they are
 * here because they take a room token and must sit behind the same session
 * check as everything else. Files never reach the room object — the bucket is the
 * whole store — but they sit behind the same session check and under a key
 * prefix of the session's room, so one password's uploads are not visible from
 * another's.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {URL} url
 * @param {{ name: string, admin: boolean, owner: boolean, room: string }} identity
 * @returns {Promise<Response>}
 */
async function routeApi(request, env, url, identity, ctx) {
  // The quota view is checked before the /api/files/ prefix: it is a status
  // route, not an object route, and it must never be mistaken for a file name.
  if (url.pathname === '/api/files-status') {
    if (request.method !== 'GET') return fail('method not allowed', 405);
    return handleFilesStatus(env, ctx);
  }
  // Chunked uploads for files above the single-request body ceiling. These are
  // checked before the /api/files/<name> object route so the word "upload" in
  // the path is never treated as a file name.
  if (url.pathname === '/api/files/upload/init') {
    if (request.method !== 'POST') return fail('method not allowed', 405);
    return await handleFileUploadInit(request, env, identity, ctx);
  }
  if (url.pathname === '/api/files/upload/part') {
    if (request.method !== 'PUT') return fail('method not allowed', 405);
    return await handleFileUploadPart(request, env, url, identity);
  }
  if (url.pathname === '/api/files/upload/complete') {
    if (request.method !== 'POST') return fail('method not allowed', 405);
    return await handleFileUploadComplete(request, env, identity);
  }
  if (url.pathname === '/api/files/upload/abort') {
    if (request.method !== 'POST') return fail('method not allowed', 405);
    return await handleFileUploadAbort(request, env, identity);
  }
  if (url.pathname === '/api/files/release') {
    if (request.method !== 'POST') return fail('method not allowed', 405);
    return await handleFileRelease(request, env, identity);
  }
  if (url.pathname.startsWith('/api/files/')) return handleFile(request, env, url, identity);

  if (url.pathname === '/api/room/join-requests') {
    if (request.method !== 'GET') return fail('method not allowed', 405);
    return handleRoomJoinRequests(env, identity, url);
  }
  if (url.pathname === '/api/room/announcement') {
    if (request.method === 'GET') return handleRoomAnnouncementGet(env, identity);
    if (request.method === 'POST') return handleRoomAnnouncementSet(request, env, identity);
    return fail('method not allowed', 405);
  }
  if (url.pathname === '/api/room/join-requests/decide') {
    if (request.method !== 'POST') return fail('method not allowed', 405);
    return handleRoomJoinRequestDecide(request, env, identity);
  }
  if (url.pathname === '/api/room/join-mode') {
    if (request.method !== 'GET' && request.method !== 'POST') return fail('method not allowed', 405);
    return handleRoomJoinMode(request, env, identity);
  }
  if (url.pathname === '/api/room/mention-members') {
    if (request.method !== 'GET') return fail('method not allowed', 405);
    return handleRoomMentionMembers(env, identity);
  }
  if (url.pathname === '/api/room/members') {
    if (request.method !== 'GET') return fail('method not allowed', 405);
    return handleRoomMembers(env, identity);
  }
  if (url.pathname === '/api/room/members/add') {
    if (request.method !== 'POST') return fail('method not allowed', 405);
    return handleRoomMemberAdd(request, env, identity);
  }
  if (url.pathname === '/api/room/members/remove') {
    if (request.method !== 'POST') return fail('method not allowed', 405);
    return handleRoomMemberRemove(request, env, identity);
  }
  if (url.pathname === '/api/room/rename') {
    if (request.method !== 'POST') return fail('method not allowed', 405);
    return handleRoomRename(request, env, identity);
  }
  if (url.pathname === '/api/room/password') {
    if (request.method !== 'POST') return fail('method not allowed', 405);
    return handleRoomPassword(request, env, identity);
  }
  if (url.pathname === '/api/room/delete') {
    if (request.method !== 'POST') return fail('method not allowed', 405);
    return handleRoomDissolve(env, identity);
  }

  const endpoints = ['/api/health', '/api/state', '/api/messages', '/api/messages/delete', '/api/messages/clear'];
  if (!endpoints.includes(url.pathname)) return fail('unknown endpoint', 404);

  // A declared body over the limit is refused here so a huge message is never
  // shipped into the object; the object re-checks the real length, because a
  // chunked request has no Content-Length to trust.
  if (url.pathname === '/api/messages' && request.method === 'POST') {
    const declared = Number(request.headers.get('Content-Length'));
    if (Number.isSafeInteger(declared) && declared > MAX_MESSAGE_BYTES) {
      return fail('message body is larger than ' + MAX_MESSAGE_BYTES + ' bytes', 413);
    }
  }

  // A clear removes every message, so message-only attachment objects and
  // ledger rows of the room are garbage afterwards. Attachment keys still
  // embedded in the group announcement are kept: clearing chat history must not
  // break the notice. The room object's answer is the clear's answer; the
  // bucket cleanup is best effort and cannot fail it.
  if (url.pathname === '/api/messages/clear') {
    const response = await roomStub(env, identity.room).fetch(withIdentity(request, identity));
    if (response.ok) {
      const keep = await announcementPreservedFiles(env, identity.room);
      if (keep) await cleanupRoomFiles(env, identity.room, keep);
      else console.error('room file cleanup skipped for ' + identity.room + ': announcement could not be read');
    }
    return response;
  }

  return roomStub(env, identity.room).fetch(withIdentity(request, identity));
}

/**
 * Read a body while refusing to let it outgrow `cap`.
 *
 * Only used for a PUT without Content-Length (a hand-written chunked client):
 * such a request gives no size to check first, so it is read under the buffered
 * ceiling instead of trusting the stream to end somewhere reasonable. Returns
 * null when the body crosses the cap, so the caller can answer 413 without ever
 * holding more than cap + one chunk.
 *
 * @param {Request} request
 * @param {number} cap
 * @returns {Promise<Uint8Array|null>}
 */
async function readBodyCapped(request, cap) {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || value.byteLength === 0) continue;
    total += value.byteLength;
    if (total > cap) {
      try {
        await reader.cancel();
      } catch {
        // The connection is already going away; the answer below still refuses it.
      }
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * Free the index reservation after a PUT that definitely failed.
 *
 * Best effort: the request is already failing, so a second failure is only
 * logged. The Class A counter deliberately stays, because the attempt may still
 * be billed; the storage reservation is what a retry needs back.
 *
 * @param {Record<string, any>} env
 * @param {string} room
 * @param {string} name
 * @returns {Promise<void>}
 */
async function rollbackFileReservation(env, room, name) {
  try {
    const rolled = await readInternalJson(await callIndex(env, '/index/files/rollback', { room, name }));
    if (!rolled || rolled.ok !== true) console.error('file rollback failed for ' + room + '/' + name);
  } catch (err) {
    console.error('file rollback failed for ' + room + '/' + name + ': ' + (err && err.message ? err.message : String(err)));
  }
}

/**
 * Attachment bytes in R2, behind the free-tier quota guard.
 *
 * The Durable Object never sees the bytes: they are large, already encrypted,
 * and routing them through one instance would serialise every upload in the room
 * behind one object. What the index Durable Object does hold is the file row and
 * the quota ledger, because "never exceed the free tier" needs one serialisable
 * check-and-reserve before each PUT. The flow is always:
 *
 *   PUT     reserve -> R2 put -> commit (rollback only when the put definitely failed)
 *   GET     download decision -> R2 get (ranged: R2 head + ranged get; the
 *           decision charges both reads so the Class B ledger stays a safe
 *           overcount of the real free-tier usage)
 *   DELETE  R2 delete -> ledger delete (no quota gate: deletes always run)
 *
 * The object key is '<room>/<name>'. The name in the URL is the client-facing
 * key; the room prefix is added here and again when the room object removes an
 * attachment of a deleted message. That prefix is what keeps two rooms that
 * happen to upload the same file name apart.
 *
 * A PUT up to MAX_BUFFERED_UPLOAD_BYTES is buffered and hashed; a larger one is
 * streamed into R2 and cannot be deduplicated. There is no application-level
 * per-file cap; the storage quota and the platform's request-body limits apply.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {URL} url
 * @param {{ name: string, admin: boolean, owner: boolean, room: string }} identity
 * @returns {Promise<Response>}
 */
async function handleFile(request, env, url, identity) {
  const room = identity.room;
  let name;
  try {
    name = decodeURIComponent(url.pathname.slice('/api/files/'.length));
  } catch {
    return fail('file name is not valid percent-encoding', 400);
  }
  if (!isSafeKey(name)) {
    return fail('file name must be 1-200 characters of letters, digits, dot, underscore or hyphen', 400);
  }
  if (!env.FILES) return fail('server misconfigured: the FILES bucket is not bound', 500);
  const objectKey = room + '/' + name;
  const contentType = contentTypeFor(name);

  if (request.method === 'PUT') {
    const lengthHeader = request.headers.get('Content-Length');
    const declared = lengthHeader === null ? NaN : Number(lengthHeader);
    const hasDeclared = Number.isSafeInteger(declared) && declared >= 0;

    /*
     * Small bodies are buffered so the Worker can hash them and dedupe identical
     * content. A large one is streamed to R2 instead: a large buffer would
     * approach the isolate's 128 MB memory limit. The streamed path has no
     * content address (and therefore no dedupe); it still gets an exact size
     * because Content-Length is what selects that path.
     */
    const streamed = hasDeclared && declared > MAX_BUFFERED_UPLOAD_BYTES;
    let bytes = null;
    let sha256 = null;
    if (!streamed) {
      bytes = hasDeclared
        ? new Uint8Array(await request.arrayBuffer())
        : await readBodyCapped(request, MAX_BUFFERED_UPLOAD_BYTES);
      if (bytes === null) {
        return fail(
          '上传请求必须提供 Content-Length 才能发送，未上传',
          411,
        );
      }
      // Content address of the bytes that would be stored. It is computed here,
      // from the actual body, never taken from a client header: a forged hash
      // would alias two different files onto one object.
      sha256 = await sha256Bytes(bytes);
    }
    const declaredSize = streamed ? declared : bytes.byteLength;

    /*
     * Reserve before touching the bucket: the index object decides, counts the
     * Class A operation this PUT will cause, and raises the storage number. It
     * also answers `deduped` when another live object in this room already holds
     * the same bytes, in which case there is nothing to store. When the safety
     * line would be crossed the index answers `need_evict` without mutating;
     * reserveWithEviction deletes the oldest live data (messages stay) and asks
     * again.
     */
    const reserved = await reserveWithEviction(env, '/index/files/reserve', {
      room,
      name,
      size: declaredSize,
      contentType,
      uploader: identity.name,
      sha256,
    }, declaredSize);
    if (!reserved) return fail('服务器开小差了，请重试', 500);
    if (reserved.ok !== true) {
      if (reserved.code === 'files_disabled') {
        return json({
          ok: false,
          error: String(reserved.reason ?? '文件功能暂时不可用'),
          code: 'files_disabled',
          stats: reserved.stats,
        }, 503);
      }
      if (reserved.code === 'too_large') {
        return json({
          ok: false,
          error: String(reserved.reason ?? '文件超过可用存储额度，无法上传'),
          code: 'too_large',
          stats: reserved.stats,
        }, 413);
      }
      if (reserved.code === 'storage_busy') {
        return json({ ok: false, error: String(reserved.reason ?? '存储空间正在自动清理，请重试'), code: 'storage_busy', stats: reserved.stats }, 503);
      }
      if (reserved.code === 'file_exists') {
        return json({ ok: false, error: '文件已存在', code: 'file_exists', stats: reserved.stats }, 409);
      }
      if (reserved.code === 'invalid') return fail('file name or attachment size is invalid', 400);
      return fail('服务器开小差了，请重试', 500);
    }

    if (reserved.deduped === true) {
      // The bytes are already stored in this room: no R2 put, no commit and no
      // new row. The name in the answer is the existing object's name — it may
      // differ from the requested one — and the client must reference that path.
      return json({
        ok: true,
        deduped: true,
        name: typeof reserved.name === 'string' && reserved.name !== '' ? reserved.name : name,
        size: Number.isSafeInteger(reserved.size) ? reserved.size : declaredSize,
        stats: reserved.stats,
      });
    }

    let storedSize = declaredSize;
    try {
      const stored = streamed
        ? await env.FILES.put(objectKey, request.body, { httpMetadata: { contentType } })
        : await env.FILES.put(objectKey, bytes, { httpMetadata: { contentType } });
      storedSize = stored && Number.isSafeInteger(stored.size) ? stored.size : declaredSize;
    } catch (err) {
      console.error('r2 put failed for ' + objectKey + ': ' + (err && err.message ? err.message : String(err)));
      // The PUT definitely failed: best-effort remove a partial object, then free
      // the reservation. The Class A count stays (the attempt may still be billed).
      try {
        await env.FILES.delete(objectKey);
      } catch {
        // Nothing more to do; the ledger is what must be corrected below.
      }
      await rollbackFileReservation(env, room, name);
      return fail('服务器开小差了，请重试', 500);
    }

    if (storedSize !== declaredSize) {
      // A streamed body that ended somewhere other than its declared length is
      // untrustworthy: remove it rather than committing a size the ledger never
      // reserved for.
      try {
        await env.FILES.delete(objectKey);
      } catch {
        // The failed put/delete already reports the problem; the ledger is next.
      }
      await rollbackFileReservation(env, room, name);
      return fail('上传的字节数与声明的大小不一致，请重试', 400);
    }

    const committed = await readInternalJson(await callIndex(env, '/index/files/commit', { room, name }));
    if (!committed || committed.ok !== true) {
      // The object is stored, so the upload succeeded; the ledger row stays
      // pending and keeps its bytes counted. That is the safe direction (an
      // overcount never exceeds the free tier), and the stale sweep cleans it up.
      console.error('file index commit failed for ' + objectKey);
      return json({ ok: true, deduped: false, name, size: storedSize, stats: reserved.stats });
    }
    return json({ ok: true, deduped: false, name, size: storedSize, stats: committed.stats ?? reserved.stats });
  }

  if (request.method === 'GET' || request.method === 'HEAD') {
    /*
     * Count the R2 reads this request is about to cause. A plain GET is one R2
     * read, but a ranged or revalidating GET first reads the object metadata:
     * a range costs head + the ranged get (two Class B operations). Charging two
     * up front keeps the "never exceed the free tier" ledger conservative even
     * for the rare 304 path that only ends up reading one. The download decision
     * also refuses before counting when that cap is reached, so a refused GET
     * never touches R2.
     */
    const r2Reads =
      request.headers.get('Range') !== null || request.headers.get('If-None-Match') !== null ? 2 : 1;
    const decision = await readInternalJson(await callIndex(env, '/index/files/download', { room, name, reads: r2Reads }));
    if (!decision) return fail('服务器开小差了，请重试', 500);
    if (decision.ok !== true) {
      if (decision.code === 'files_disabled') {
        return json({
          ok: false,
          error: String(decision.reason ?? '文件功能暂时不可用'),
          code: 'files_disabled',
          stats: decision.stats,
        }, 503);
      }
      return fail('服务器开小差了，请重试', 500);
    }

    /*
     * The headers every successful answer shares.
     *
     * attachment: a direct GET is a browser's own download (另存为 opens this
     * URL in a hidden frame), so it must save rather than render, and must
     * save under the message's name rather than the internal object key.
     * Chromium ignores Content-Disposition for subresources, which is what lets
     * the in-page <img>/<video> viewers stream straight from this same URL (and
     * share its browser cache) instead of buffering the whole file in JS.
     *
     * private: this is the room's bytes, so no shared cache may keep it.
     * immutable: a key names one upload and is never rewritten, so a cached
     * copy can never be stale — repeat previews/downloads come from disk.
     *
     * Accept-Ranges: bytes makes the browser ask for what it needs (first video
     * bytes, seeks, resumable downloads) instead of pulling the whole object.
     */
    const downloadHeaders = (size, etag) => ({
      'Content-Type': contentType,
      'Content-Disposition': contentDispositionFor(url, name, request),
      'Cache-Control': 'private, max-age=31536000, immutable',
      'Accept-Ranges': 'bytes',
      'Content-Length': String(size),
      ETag: etag,
    });

    const ifNoneMatch = request.headers.get('If-None-Match');
    const rangeHeader = request.method === 'GET' ? request.headers.get('Range') : null;
    const ifRange = request.headers.get('If-Range');
    /* A ranged GET needs the object's length to compute Content-Range (and a
       revalidating GET only needs metadata), so those read R2's head first.
       A plain GET still costs exactly one Class B read, as before. */
    let metadata = null;
    if (rangeHeader !== null || ifNoneMatch !== null) {
      metadata = await env.FILES.head(objectKey);
      if (!metadata) return fail('file not found', 404);
      if (ifNoneMatch !== null && etagMatches(ifNoneMatch, metadata.httpEtag)) {
        return new Response(null, {
          status: 304,
          headers: {
            'Cache-Control': 'private, max-age=31536000, immutable',
            'Accept-Ranges': 'bytes',
            ETag: metadata.httpEtag,
          },
        });
      }
    }

    /* A range is honoured only when If-Range (if any) still names this object;
       otherwise the entity changed and the full representation is correct. */
    if (rangeHeader !== null && metadata && (ifRange === null || etagMatches(ifRange, metadata.httpEtag))) {
      const range = parseByteRange(rangeHeader, metadata.size);
      if (range === 'unsatisfiable') {
        return new Response(null, {
          status: 416,
          headers: {
            'Content-Range': 'bytes */' + metadata.size,
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'private, max-age=31536000, immutable',
            'Content-Length': '0',
            ETag: metadata.httpEtag,
          },
        });
      }
      if (range) {
        const ranged = await env.FILES.get(objectKey, {
          range: { offset: range.start, length: range.end - range.start + 1 },
        });
        if (!ranged) return fail('file not found', 404);
        const length = range.end - range.start + 1;
        return new Response(request.method === 'HEAD' ? null : ranged.body, {
          status: 206,
          headers: {
            ...downloadHeaders(length, metadata.httpEtag),
            'Content-Range': 'bytes ' + range.start + '-' + range.end + '/' + metadata.size,
          },
        });
      }
    }

    const object = await env.FILES.get(objectKey);
    if (!object) return fail('file not found', 404);
    return new Response(request.method === 'HEAD' ? null : object.body, {
      headers: downloadHeaders(object.size, object.httpEtag),
    });
  }

  if (request.method === 'DELETE') {
    // Deletes are always allowed, even while uploads or downloads are paused:
    // refusing them would strand objects and their counted bytes forever.
    try {
      await env.FILES.delete(objectKey);
    } catch (err) {
      // The object may still be there; leave the ledger row so the bytes stay
      // counted (safe overcount) and let the caller retry.
      console.error('r2 delete failed for ' + objectKey + ': ' + (err && err.message ? err.message : String(err)));
      return fail('服务器开小差了，请重试', 500);
    }
    const deleted = await readInternalJson(await callIndex(env, '/index/files/delete', { room, name }));
    if (!deleted || deleted.ok !== true) return fail('服务器开小差了，请重试', 500);
    return json({ ok: true, stats: deleted.stats });
  }

  return fail('method not allowed', 405);
}

/**
 * POST /api/files/release { name }: drop one reference to a stored attachment.
 *
 * Used when a file embedded in a group announcement is removed or replaced.
 * Announcement embeds reuse the ordinary attachment upload, so each upload
 * added one reference. Releasing through the Index keeps deduplicated chat
 * attachments alive until their last reference is gone; only when the Index
 * answers delete:true does this route remove the R2 object and its ledger row.
 * The action is moderator-only, matching announcement editing.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {{ room: string, name: string, admin: boolean, owner: boolean }} identity
 * @returns {Promise<Response>}
 */
async function handleFileRelease(request, env, identity) {
  if (!canModerate(identity)) return fail('没有权限', 403);
  const body = await readJsonBody(request);
  if (!body) return fail('body must be a JSON object', 400);
  const name = body.name;
  if (!isSafeKey(name)) {
    return fail('file name must be 1-200 characters of letters, digits, dot, underscore or hyphen', 400);
  }
  const room = identity.room;
  let released = null;
  try {
    released = await readInternalJson(await callIndex(env, '/index/files/release', { room, name }));
  } catch {
    released = null;
  }
  if (!released || released.ok !== true) return fail('服务器开小差了，请重试', 500);
  if (released.delete !== true) {
    return json({ ok: true, deleted: false, refs: released.refs ?? null });
  }
  const objectKey = room + '/' + name;
  try {
    await env.FILES.delete(objectKey);
  } catch (err) {
    console.error('r2 release delete failed for ' + objectKey + ': ' + (err && err.message ? err.message : String(err)));
    return json({ ok: true, deleted: false, pending: true });
  }
  try {
    const removed = await readInternalJson(await callIndex(env, '/index/files/delete', { room, name }));
    if (!removed || removed.ok !== true) console.error('file release ledger cleanup failed for ' + objectKey);
  } catch (err) {
    console.error('file release ledger cleanup failed for ' + objectKey + ': ' + (err && err.message ? err.message : String(err)));
  }
  return json({ ok: true, deleted: true });
}

/**
 * POST /api/files/upload/init: start a chunked upload for a file above the
 * single-request body ceiling.
 *
 * The whole-file PUT path is limited by Cloudflare's request-body limit (25
 * MiB on Workers static assets), so anything larger is sent as several parts.
 * This creates the R2 multipart upload and records it in the ledger. The
 * object key is the room prefix plus the client-supplied name, exactly like a
 * single-request upload; the multipart upload lives under that same key.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {{ name: string, admin: boolean, owner: boolean, room: string }} identity
 * @returns {Promise<Response>}
 */
async function handleFileUploadInit(request, env, identity, ctx) {
  if (request.method !== 'POST') return fail('method not allowed', 405);
  const body = await readJsonBody(request);
  if (!body) return fail('body must be a JSON object', 400);
  const room = identity.room;
  const name = typeof body.name === 'string' ? body.name : '';
  if (!isSafeKey(name)) return fail('file name must be 1-200 characters of letters, digits, dot, underscore or hyphen', 400);
  const size = Number(body.size);
  if (!Number.isSafeInteger(size) || size < 0) {
    return fail('file size must be a non-negative integer', 400);
  }
  if (!env.FILES) return fail('server misconfigured: the FILES bucket is not bound', 500);
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(sweepStaleMultipart(env));
  const contentType = contentTypeFor(name);
  const objectKey = room + '/' + name;
  let uploadId = '';
  try {
    const mpu = await env.FILES.createMultipartUpload(objectKey, { httpMetadata: { contentType } });
    uploadId = mpu && typeof mpu.uploadId === 'string' ? mpu.uploadId : '';
  } catch (err) {
    console.error('r2 multipart create failed for ' + objectKey + ': ' + (err && err.message ? err.message : String(err)));
    return fail('服务器开小差了，请重试', 500);
  }
  if (uploadId === '') return fail('服务器开小差了，请重试', 500);
  /*
   * The ledger reserves the whole file at init. If the storage safety line is
   * in the way it answers `need_evict`; the helper deletes the oldest live
   * attachment data (messages stay) and retries before the upload runs.
   */
  const reserved = await reserveWithEviction(env, '/index/files/mpu-init', {
    uploadId,
    room,
    name,
    size,
    partCount: Number(body.partCount) || 0,
    contentType,
    uploader: identity.name,
  }, size);
  if (!reserved) {
    await abortMultipartUpload(env, objectKey, uploadId).catch(() => {});
    return fail('服务器开小差了，请重试', 500);
  }
  if (reserved.ok !== true) {
    await abortMultipartUpload(env, objectKey, uploadId).catch(() => {});
    if (reserved.code === 'files_disabled') {
      return json({
        ok: false,
        error: String(reserved.reason ?? '文件功能暂时不可用'),
        code: 'files_disabled',
        stats: reserved.stats,
      }, 503);
    }
    if (reserved.code === 'too_large') {
      return json({
        ok: false,
        error: String(reserved.reason ?? '文件超过可用存储额度，无法上传'),
        code: 'too_large',
        stats: reserved.stats,
      }, 413);
    }
    if (reserved.code === 'storage_busy') {
      return json({ ok: false, error: String(reserved.reason ?? '存储空间正在自动清理，请重试'), code: 'storage_busy', stats: reserved.stats }, 503);
    }
    if (reserved.code === 'file_exists') return json({ ok: false, error: '文件已存在', code: 'file_exists' }, 409);
    return fail('file name or attachment size is invalid', 400);
  }
  return json({ ok: true, uploadId, name, size, stats: reserved.stats });
}

/**
 * PUT /api/files/upload/part?uploadId=...&partNumber=...: upload one chunk.
 *
 * The part body is the raw chunk (under the request-body ceiling). Normal parts
 * (up to MAX_BUFFERED_MPU_PART_BYTES) are buffered and handed to R2 as bytes;
 * larger parts are streamed from request.body once their Content-Length has
 * been recorded. The ledger reserves the Class A write before the R2 part is
 * stored, so a refusal never reaches R2.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {URL} url
 * @param {{ name: string, admin: boolean, owner: boolean, room: string }} identity
 * @returns {Promise<Response>}
 */
async function handleFileUploadPart(request, env, url, identity) {
  if (request.method !== 'PUT') return fail('method not allowed', 405);
  const uploadId = url.searchParams.get('uploadId') || '';
  const partNumber = Number(url.searchParams.get('partNumber'));
  if (uploadId === '' || !Number.isSafeInteger(partNumber) || partNumber < 1) {
    return fail('uploadId and a positive partNumber are required', 400);
  }
  const lengthHeader = request.headers.get('Content-Length');
  const declared = lengthHeader === null ? NaN : Number(lengthHeader);
  const hasDeclared = Number.isSafeInteger(declared) && declared >= 0;
  /* Normal 8 MiB parts take the fast buffered path. A larger part (only huge
     files grow past 12 MiB) goes straight from the request stream to R2: it
     needs a declared length, which the browser's XHR always sends. */
  const streamed = hasDeclared && declared > MAX_BUFFERED_MPU_PART_BYTES;
  let bytes = null;
  if (!streamed) {
    bytes = hasDeclared
      ? new Uint8Array(await request.arrayBuffer())
      : await readBodyCapped(request, MAX_BUFFERED_UPLOAD_BYTES);
    if (bytes === null) {
      return fail('上传请求必须提供 Content-Length 才能发送，未上传', 411);
    }
  }
  const size = streamed ? declared : bytes.byteLength;
  if (!env.FILES) return fail('server misconfigured: the FILES bucket is not bound', 500);
  const upload = await readInternalJson(await callIndex(env, '/index/files/mpu-part-reserve', { uploadId, partNumber, size }));
  if (!upload) return fail('服务器开小差了，请重试', 500);
  if (upload.ok !== true) {
    if (upload.code === 'files_disabled') {
      return json({
        ok: false,
        error: String(upload.reason ?? '文件功能暂时不可用'),
        code: 'files_disabled',
        stats: upload.stats,
      }, 503);
    }
    if (upload.code === 'not_found') return fail('上传已失效，请重新上传', 404);
    return fail('分块大小无效', 400);
  }
  /* An upload id alone must not let another room append to this room's MPU. */
  if (upload.room !== identity.room) return fail('上传已失效，请重新上传', 404);
  const objectKey = upload.room + '/' + upload.name;
  let etag = '';
  try {
    const mpu = await env.FILES.resumeMultipartUpload(objectKey, uploadId);
    const part = await mpu.uploadPart(
      partNumber,
      streamed ? (request.body ?? new Uint8Array(0)) : bytes,
    );
    etag = part && typeof part.etag === 'string' ? part.etag : '';
  } catch (err) {
    console.error('r2 multipart part failed for ' + objectKey + ' part ' + partNumber + ': ' + (err && err.message ? err.message : String(err)));
    return fail('服务器开小差了，请重试', 500);
  }
  if (etag === '') return fail('服务器开小差了，请重试', 500);
  await readInternalJson(await callIndex(env, '/index/files/mpu-part-commit', { uploadId, partNumber, etag, size }));
  return json({ ok: true, partNumber, etag });
}

/**
 * POST /api/files/upload/complete: assemble the parts into the final object.
 *
 * The parts are read back from the ledger in order and handed to R2's
 * complete; the ledger then makes the files row live and counts the completion
 * as one more Class A write.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {{ name: string, admin: boolean, owner: boolean, room: string }} identity
 * @returns {Promise<Response>}
 */
async function handleFileUploadComplete(request, env, identity) {
  if (request.method !== 'POST') return fail('method not allowed', 405);
  const body = await readJsonBody(request);
  if (!body) return fail('body must be a JSON object', 400);
  const uploadId = typeof body.uploadId === 'string' ? body.uploadId : '';
  if (uploadId === '') return fail('uploadId is required', 400);
  if (!env.FILES) return fail('server misconfigured: the FILES bucket is not bound', 500);
  /* The ledger decides which object this upload id belongs to; a request body
     cannot redirect the completion into another room. */
  const info = await readInternalJson(await callIndex(env, '/index/files/mpu-lookup', { uploadId }));
  if (!info || info.ok !== true) return fail('上传已失效，请重新上传', 404);
  if (info.room !== identity.room || info.status !== 'open') return fail('上传已失效，请重新上传', 404);
  const objectKey = info.room + '/' + info.name;
  const listed = await readInternalJson(await callIndex(env, '/index/files/mpu-parts', { uploadId }));
  if (!listed || listed.ok !== true || !Array.isArray(listed.parts)) return fail('上传已失效，请重新上传', 404);
  const parts = listed.parts.map((part) => ({
    partNumber: Number(part.partNumber),
    etag: String(part.etag),
  }));
  if (parts.length === 0) return fail('还没有上传任何分块', 400);
  try {
    const mpu = await env.FILES.resumeMultipartUpload(objectKey, uploadId);
    await mpu.complete(parts);
  } catch (err) {
    console.error('r2 multipart complete failed for ' + objectKey + ': ' + (err && err.message ? err.message : String(err)));
    return fail('服务器开小差了，请重试', 500);
  }
  const committed = await readInternalJson(await callIndex(env, '/index/files/mpu-complete', { uploadId }));
  if (!committed || committed.ok !== true) return fail('服务器开小差了，请重试', 500);
  return json({ ok: true, name: committed.name, size: committed.size, deduped: false, stats: committed.stats });
}

/**
 * POST /api/files/upload/abort: cancel an abandoned chunked upload.
 *
 * Best effort: the R2 abort may fail, but the ledger reservation is always
 * freed so the reserved bytes cannot leak.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {{ name: string, admin: boolean, owner: boolean, room: string }} identity
 * @returns {Promise<Response>}
 */
async function handleFileUploadAbort(request, env, identity) {
  if (request.method !== 'POST') return fail('method not allowed', 405);
  const body = await readJsonBody(request);
  if (!body) return fail('body must be a JSON object', 400);
  const uploadId = typeof body.uploadId === 'string' ? body.uploadId : '';
  if (uploadId === '') return json({ ok: true });
  const info = await readInternalJson(await callIndex(env, '/index/files/mpu-lookup', { uploadId }));
  if (info && info.ok === true) {
    /* Only the room that owns the upload may abort it (a stale tab on another
       room must not kill somebody else's multipart upload). */
    if (info.room !== identity.room) return fail('上传已失效，请重新上传', 404);
    if (isRoomId(info.room) && isSafeKey(info.name) && env.FILES) {
      await abortMultipartUpload(env, info.room + '/' + info.name, uploadId).catch(() => {});
    }
  } else {
    const name = typeof body.name === 'string' ? body.name : '';
    if (name && isSafeKey(name) && env.FILES) {
      await abortMultipartUpload(env, identity.room + '/' + name, uploadId).catch(() => {});
    }
  }
  const aborted = await readInternalJson(await callIndex(env, '/index/files/mpu-abort', { uploadId }));
  if (!aborted) return fail('服务器开小差了，请重试', 500);
  return json({ ok: true });
}

/**
 * Best-effort R2 multipart abort. The ledger is freed separately by the index.
 */
async function abortMultipartUpload(env, objectKey, uploadId) {
  if (!env.FILES) return;
  const mpu = await env.FILES.resumeMultipartUpload(objectKey, uploadId);
  await mpu.abort();
}

/**
 * Reap chunked uploads that a closed tab or a page refresh abandoned.
 *
 * A multipart upload keeps an `open` ledger row and its reserved bytes until
 * complete or abort. Neither request ever comes when the page dies, so without
 * this sweep the reservation leaks forever. The index lists the old rows; the
 * Worker owns the bucket, so it aborts each R2 multipart upload and then frees
 * the ledger row. Bounded (5 per sweep) and always best effort: the next wake-up
 * will try the rest, and a failure never turns a normal request into an error.
 *
 * @param {Record<string, any>} env
 * @returns {Promise<void>}
 */
async function sweepStaleMultipart(env) {
  let listed = null;
  try {
    listed = await readInternalJson(await callIndex(env, '/index/files/mpu-stale', {
      olderThanMs: 60 * 60 * 1000,
      limit: 5,
    }));
  } catch {
    return;
  }
  if (!listed || listed.ok !== true || !Array.isArray(listed.uploads) || listed.uploads.length === 0) return;
  for (const upload of listed.uploads) {
    if (!upload || typeof upload.uploadId !== 'string' || upload.uploadId === '') continue;
    if (!isRoomId(upload.room) || !isSafeKey(upload.name)) continue;
    try {
      await abortMultipartUpload(env, upload.room + '/' + upload.name, upload.uploadId);
    } catch {
      /* R2 may already have dropped it; freeing the ledger below still matters. */
    }
    try {
      await callIndex(env, '/index/files/mpu-abort', { uploadId: upload.uploadId });
    } catch {
      /* next sweep retries */
    }
  }
}

/** How many reserve -> evict -> reserve rounds one upload may take. */
const UPLOAD_EVICT_ATTEMPTS = 5;

/** Short pause before retrying when other uploads are still pending. */
const UPLOAD_EVICT_RETRY_MS = 80;

/**
 * Evict the oldest live attachments so the next `needBytes` upload fits under
 * the storage safety line.
 *
 * Asks the index which oldest files must go. It returns `{ ok:false, code,
 * reason, stats }` without deleting anything when the upload cannot fit even
 * after freeing all live data, or when Class A cannot pay for the extra
 * deletes. Otherwise the Worker deletes the selected R2 objects (it owns the
 * bucket) and commits only the successful deletes; the records stay `expired`
 * and the messages that reference them are untouched.
 *
 * @param {Record<string, any>} env
 * @param {number} needBytes
 * @returns {Promise<{ ok: true, evicted: number }|{ ok: false, code: string, reason: string, stats?: any }>}
 */
async function evictForRoll(env, needBytes) {
  if (!env.FILES) return { ok: false, code: 'internal', reason: '服务器开小差了，请重试' };
  const listed = await readInternalJson(await callIndex(env, '/index/files/roll-evict', { needBytes }));
  if (!listed) return { ok: false, code: 'internal', reason: '服务器开小差了，请重试' };
  if (listed.ok !== true) {
    return {
      ok: false,
      code: typeof listed.code === 'string' ? listed.code : 'internal',
      reason: typeof listed.reason === 'string' && listed.reason !== '' ? listed.reason : '服务器开小差了，请重试',
      stats: listed.stats,
    };
  }
  if (!Array.isArray(listed.evict) || listed.evict.length === 0) return { ok: true, evicted: 0 };
  const committed = [];
  for (const entry of listed.evict) {
    if (!entry || typeof entry.room !== 'string' || typeof entry.name !== 'string') continue;
    const objectKey = entry.room + '/' + entry.name;
    try {
      await env.FILES.delete(objectKey);
      committed.push({ room: entry.room, name: entry.name });
    } catch (err) {
      console.error('roll evict delete failed for ' + objectKey + ': ' + (err && err.message ? err.message : String(err)));
    }
  }
  if (committed.length === 0) {
    return { ok: false, code: 'internal', reason: '服务器开小差了，请重试' };
  }
  try {
    const result = await readInternalJson(await callIndex(env, '/index/files/roll-evict-commit', { evict: committed }));
    if (!result || result.ok !== true) {
      console.error('roll evict commit failed');
      return { ok: false, code: 'internal', reason: '服务器开小差了，请重试' };
    }
  } catch (err) {
    console.error('roll evict commit failed: ' + (err && err.message ? err.message : String(err)));
    return { ok: false, code: 'internal', reason: '服务器开小差了，请重试' };
  }
  return { ok: true, evicted: committed.length };
}

/**
 * Ask the index for one upload reservation, automatically evicting the oldest
 * live attachment data when the storage safety line would be crossed.
 *
 * reserve/mpu-init answer `need_evict` without changing the ledger; the Worker
 * owns R2, so it deletes the selected objects, commits their freed bytes, and
 * asks again. Retrying also covers a concurrent upload that took the space
 * between the eviction and this reservation.
 *
 * @param {Record<string, any>} env
 * @param {string} path '/index/files/reserve' or '/index/files/mpu-init'
 * @param {object} body reservation payload
 * @param {number} size bytes needed by this upload
 * @returns {Promise<object|null>} the index decision (or null when unreachable)
 */
async function reserveWithEviction(env, path, body, size) {
  let answer = null;
  for (let attempt = 0; attempt < UPLOAD_EVICT_ATTEMPTS; attempt += 1) {
    answer = await readInternalJson(await callIndex(env, path, body));
    if (!answer) return null;
    if (answer.ok === true || answer.code !== 'need_evict') return answer;
    const evicted = await evictForRoll(env, size);
    if (!evicted.ok) {
      /* Another upload still holds a pending reservation: wait a moment for it
         to commit (or roll back) and try the whole round again. */
      if (evicted.code === 'storage_busy' && attempt + 1 < UPLOAD_EVICT_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, UPLOAD_EVICT_RETRY_MS));
        continue;
      }
      return evicted;
    }
  }
  return {
    ok: false,
    code: 'storage_busy',
    reason: '存储空间正在自动清理，请重试',
    stats: answer && answer.stats,
  };
}

/**
 * The current file/quota stats from the index object, or null when unreadable.
 *
 * Both status routes relay this same object: the room one for the chat page's
 * "storage almost full / attachments paused" state, the dashboard one for the
 * file-storage card. It contains no file names, keys or uploader names.
 *
 * @param {Record<string, any>} env
 * @returns {Promise<Record<string, any>|null>}
 */
async function fileStats(env) {
  return readInternalJson(await callIndex(env, '/index/files/stats', {}));
}

/**
 * GET /api/files-status: the room-token quota view.
 *
 * The room session is only the permission to ask: the numbers are the whole
 * account's R2 usage, because that is the limit the guard enforces.
 *
 * @param {Record<string, any>} env
 * @returns {Promise<Response>}
 */
async function handleFilesStatus(env, ctx) {
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(sweepStaleMultipart(env));
  const stats = await fileStats(env);
  if (!stats || stats.ok !== true) return fail('服务器开小差了，请重试', 500);
  return json(stats);
}

/**
 * GET /api/admin/files: the same quota numbers for the dashboard.
 *
 * The route sits behind the dashboard-admin gate like every other /api/admin/*
 * route; it exists so an operator can see the file storage card without opening
 * a room.
 *
 * @param {Record<string, any>} env
 * @returns {Promise<Response>}
 */
async function handleAdminFiles(env) {
  const stats = await fileStats(env);
  if (!stats || stats.ok !== true) return fail('internal error', 500);
  return json(stats);
}

/**
 * Delete every indexed attachment object of one room, then its ledger rows.
 *
 * Called by the three moderation paths that remove a whole room's content —
 * message clear, room dissolve (owner or dashboard) — after their own work has
 * already succeeded. Best effort by design: the moderation action is decided,
 * and a bucket hiccup must not turn a completed clear into a retry loop. The
 * order is R2 first, ledger second, so a failed object delete leaves that row
 * counted (an overcount keeps the account under the free tier, an undercount
 * could push it over). The list is capped by the index; a truncated result is
 * logged and the first page processed.
 *
 * @param {Record<string, any>} env
 * @param {string} room
 * @param {Set<string>} [preserve] attachment names that are still referenced
 *   outside the message log (file embeds in the announcement) and must remain
 * @returns {Promise<void>}
 */
async function cleanupRoomFiles(env, room, preserve) {
  if (!env.FILES) return;
  const keep = preserve instanceof Set ? preserve : null;
  // Cancel any chunked upload still in progress for this room first: its parts
  // and reserved bytes must not survive a clear or dissolve.
  try {
    await callIndex(env, '/index/files/mpu-abort-room', { room });
  } catch (err) {
    console.error('room multipart cleanup could not abort ' + room + ': ' + (err && err.message ? err.message : String(err)));
  }
  let listed = null;
  try {
    listed = await readInternalJson(await callIndex(env, '/index/files/room-files', { room }));
  } catch (err) {
    console.error('room file cleanup could not list ' + room + ': ' + (err && err.message ? err.message : String(err)));
    return;
  }
  if (!listed || listed.ok !== true || !Array.isArray(listed.files)) {
    console.error('room file cleanup could not list ' + room);
    return;
  }
  if (listed.truncated === true) console.error('room file cleanup truncated for ' + room);
  for (const file of listed.files) {
    if (!file || !isSafeKey(file.name)) continue;
    /* A message clear keeps files the announcement still embeds. Their rows
       and bytes stay counted; only whole-room dissolution deletes them. */
    if (keep && keep.has(file.name)) continue;
    const objectKey = room + '/' + file.name;
    const status = String(file.status || 'live');
    /* An expired file's bytes are already gone (rolled out); only its record
       remains, so skip the R2 delete and just drop the ledger row. */
    if (status !== 'expired' && env.FILES) {
      try {
        await env.FILES.delete(objectKey);
      } catch (err) {
        // The object may still exist: leave its row so the bytes stay counted.
        console.error('room file cleanup delete failed for ' + objectKey + ': ' + (err && err.message ? err.message : String(err)));
        continue;
      }
    }
    try {
      const removed = await readInternalJson(await callIndex(env, '/index/files/delete', { room, name: file.name }));
      if (!removed || removed.ok !== true) console.error('room file ledger cleanup failed for ' + objectKey);
    } catch (err) {
      console.error('room file ledger cleanup failed for ' + objectKey + ': ' + (err && err.message ? err.message : String(err)));
    }
  }
}

/**
 * The WebSocket upgrade.
 *
 * The session token arrives as a query parameter because a browser's WebSocket
 * constructor cannot set headers; its room prefix selects the object, and the
 * token is checked there once before the request is handed over with the
 * identity attached. A bad token is a 401 JSON answer, not a socket that opens
 * and then closes.
 *
 * @returns {Promise<Response>}
 */
async function handleSocket(request, env, url, cors) {
  const identity = await verifySession(env, url.searchParams.get('token'));
  if (!identity) return fail('未登录或登录已过期', 401);
  if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') {
    return withCors(fail('expected a WebSocket upgrade', 426), cors);
  }
  // A WebSocket handshake is not a CORS request, so a browser will start one
  // from any origin and the allow-list has to be applied here by hand. A native
  // client may send no Origin at all — the session token is the real gate either way.
  const origin = request.headers.get('Origin');
  if (origin && !originAllowed(origin, env)) return fail('origin not allowed', 403);
  return roomStub(env, identity.room).fetch(withIdentity(request, identity));
}

/**
 * Force the right Content-Type on a static asset answer.
 *
 * The assets binding normally types a file by its extension, but the stored type
 * is the MIME type of the upload part. A REST deploy that uploaded every part as
 * text/plain once left the correct bytes behind with a wrong type, and with
 * `X-Content-Type-Options: nosniff` the browser then refuses to run the page's
 * CSS and JavaScript. The extension is the authority here, so the Worker owns
 * this whether or not the asset store was filled in correctly. The assets router
 * serves index.html for `/` and for a trailing slash, hence those map to HTML.
 *
 * @param {Response} response
 * @param {string} pathname the file path that was asked for, or the fallback file
 * @returns {Response}
 */
function withAssetContentType(response, pathname) {
  if (response.status !== 200) return response;
  const path = String(pathname || '/');
  const slash = path.lastIndexOf('/');
  const tail = path.slice(slash + 1);
  const dot = tail.lastIndexOf('.');
  const ext = dot === -1 ? (tail === '' ? '.html' : '') : tail.slice(dot).toLowerCase();
  const type = ASSET_CONTENT_TYPES[ext];
  if (!type) return response;
  if (String(response.headers.get('Content-Type') || '') === type) return response;
  const headers = new Headers(response.headers);
  headers.set('Content-Type', type);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * The built client, from the ASSETS binding.
 *
 * Only navigations fall back to index.html: the client is a single page, so a
 * deep link like /room is not a file on disk, but a missing .js must still 404 —
 * answering it with HTML turns a build problem into a syntax error in the
 * console and hides the real cause.
 *
 * /admin is the one page that is both a file (admin.html) and a gated view: it
 * exists only for a browser holding a live admin cookie. Without the cookie the
 * path must be indistinguishable from any unknown path — the client page for a
 * navigation, the asset router's 404 for anything else — so a stranger cannot
 * discover the dashboard, and the admin.html bytes are never served. The gated
 * answer is no-store and varies on Cookie because it depends on it.
 *
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {URL} url
 * @returns {Promise<Response>}
 */
async function handleAsset(request, env, url) {
  if (!env.ASSETS) {
    return fail('server misconfigured: no ASSETS binding (run npm run build before wrangler deploy)', 503);
  }
  if (ADMIN_ASSET_PATHS.includes(url.pathname)) {
    const account = await adminCookieAccount(env, request);
    if (account) {
      const assetUrl = new URL('/admin.html', url);
      const response = await env.ASSETS.fetch(new Request(assetUrl, { method: request.method }));
      const headers = new Headers(response.headers);
      // The dashboard answer depends on the Cookie header and is private to one
      // browser: neither a shared cache nor the browser may keep it.
      headers.set('Cache-Control', 'no-store');
      const vary = headers.get('Vary');
      headers.set('Vary', vary ? vary + ', Cookie' : 'Cookie');
      return hardenAsset(withAssetContentType(new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      }), '/admin.html'), request);
    }
    // No admin session: look the path up as one the build never produced, then
    // apply the same HTML fallback as any unknown URL. A navigation gets the
    // chat client (200) exactly like /114514, anything else gets the asset
    // router's 404 for an unknown path, and admin.html itself never comes back.
    const blocked = await env.ASSETS.fetch(new Request(new URL(BLOCKED_ADMIN_PATH, url), { method: request.method }));
    if (blocked.status === 404 && (request.headers.get('Accept') || '').includes('text/html')) {
      return hardenAsset(withAssetContentType(
        await env.ASSETS.fetch(new Request(new URL('/index.html', url))),
        '/index.html',
      ), request);
    }
    return hardenAsset(blocked, request);
  }

  const response = await env.ASSETS.fetch(request);
  const wantsHtml = (request.headers.get('Accept') || '').includes('text/html');
  if (response.status === 404 && wantsHtml) {
    return hardenAsset(withAssetContentType(
      await env.ASSETS.fetch(new Request(new URL('/index.html', url))),
      '/index.html',
    ), request);
  }
  return hardenAsset(withAssetContentType(response, url.pathname), request);
}

// ---------------------------------------------------------------------------
// Room (Durable Object)
// ---------------------------------------------------------------------------

/**
 * One Durable Object class, three jobs: a room (an ordered log, a set of
 * withdrawn names, its sessions, and every attached socket), the single
 * account object named 'auth' (accounts, account sessions and their room
 * lists), or the single index object named 'index' (one row per room that has
 * been opened, with its title).
 *
 * A room is an instance, not a row. The Worker names this object from the first
 * 128 bits of SHA-256 of the password, so two different passwords are two
 * different objects and cannot read each other's messages. One object rather
 * than D1 or KV because a chat room is a sequence: with the log in one place,
 * "newest last", tombstones and "everyone sees the same order" are properties
 * of that instance instead of something each request reconstructs.
 *
 * The object has no public address — it is reached only through the ROOM
 * binding — which is why the private /auth routes can be trusted to be the
 * Worker's own calls. A room object knows no account: its session row carries
 * the name, admin flag and owner flag it was opened with. The one object named 'auth' holds
 * the account table, the account sessions and the per-account room lists, and
 * only the Worker sends it the account routes. The one object named 'index'
 * holds the room list, written by /index/seen when a room is added or opened and
 * read only by the Worker's list and admin endpoints; the room's own /internal
 * routes are private in exactly the same way.
 */
export class Room {
  /**
   * @param {DurableObjectState} ctx
   * @param {Record<string, any>} env
   */
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;

    // The constructor runs again on every wake-up: a cold start, or the first
    // frame after an idle socket was hibernated. Nothing here may hold state —
    // the log is the state — and this DDL is idempotent, which is what makes
    // running it every time safe.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        remote_name TEXT UNIQUE,
        time TEXT,
        payload TEXT
      )`);
    // Named for the one lookup that is not by name: reading history back out.
    this.sql.exec('CREATE INDEX IF NOT EXISTS idx_messages_time ON messages(time)');
    // A withdrawn name is remembered forever. Without this table a late retry —
    // from the sender's own outbox, or from a client that reconnects and
    // replays what it never got an answer for — would quietly re-create a
    // message everyone has already been told is gone, and the desktop app's
    // withdraw would be a lie.
    this.sql.exec('CREATE TABLE IF NOT EXISTS deleted (remote_name TEXT PRIMARY KEY, at TEXT)');
    // Sessions live beside the log because this object is the one place that
    // can answer "who is this token". Only SHA-256(token) is stored, so a copy
    // of this table cannot be replayed as a login. admin is part of the row
    // because the flag belongs to the session that was opened, not to a name
    // looked up later.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        admin INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      )`);
    // The history watermark of one room: the seq in the log at the moment this
    // account's membership was created. A member whose name is here and who is
    // not the room owner or a global admin reads only rows newer than join_seq.
    // A name with no row here is a membership that existed before this feature
    // (or a legacy password-only session), and keeps the whole log. INSERT OR
    // REPLACE through /internal/join is what a rejoin writes, so a fresh
    // watermark replaces the old one without a delete step. A production object
    // that once ran a build with this table already has the same shape; CREATE
    // IF NOT EXISTS is a no-op then.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS member_joins (
        name TEXT PRIMARY KEY COLLATE NOCASE,
        joined_at TEXT NOT NULL,
        join_seq INTEGER NOT NULL
      )`);
    // The room's ephemeral voice call: one row per account currently in it.
    // This object is evicted between frames, so the membership cannot live in a
    // field; SQLite survives hibernation. Rows are deleted when the account
    // leaves the call or its last socket closes, and a sweep removes any row
    // whose socket is already gone. Names are NOCASE like every account name.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS call_members (
        name TEXT PRIMARY KEY COLLATE NOCASE,
        joined_at TEXT NOT NULL,
        muted INTEGER NOT NULL DEFAULT 0,
        camera INTEGER NOT NULL DEFAULT 0
      )`);
    // The table predates the camera flag on an existing deployment, and SQLite
    // has no ADD COLUMN IF NOT EXISTS: the duplicate-column error on later
    // wake-ups is swallowed, the same pattern every other late column uses.
    try {
      this.sql.exec('ALTER TABLE call_members ADD COLUMN camera INTEGER NOT NULL DEFAULT 0');
    } catch {
      // already present
    }
    // Accounts are only ever written in the object named 'auth', but the DDL
    // runs everywhere because this is one class and one constructor. A room
    // waking up creates empty account tables it never reads; the auth object
    // creates empty room tables it never reads. NOCASE makes 'Cyanclay' and
    // 'cyanclay' one name for every lookup and for the primary key.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS accounts (
        name TEXT PRIMARY KEY COLLATE NOCASE,
        uid TEXT,
        salt TEXT,
        hash TEXT,
        avatar TEXT,
        avatar_updated_at TEXT,
        admin INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      )`);
    // An immutable account id used only to derive a direct-message room id.
    // Nicknames may be reused after an account is cancelled, so hashing the
    // display name would let a later account inherit the old private history.
    try {
      this.sql.exec('ALTER TABLE accounts ADD COLUMN uid TEXT');
    } catch {
      // Already present, which is the normal case after the first wake-up.
    }
    try {
      this.sql.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_uid ON accounts(uid)');
    } catch {
      // A damaged legacy table with duplicate ids still keeps working; new ids
      // are random and the direct-room derivation stays stable for existing rows.
    }
    // The avatar columns predate this CREATE on an existing deployment: the
    // column on the rows of a database from before avatars is added with the
    // swallowed duplicate-column pattern, and an existing account keeps NULL
    // (no avatar) until its profile is written through /api/auth/profile.
    try {
      this.sql.exec('ALTER TABLE accounts ADD COLUMN avatar TEXT');
    } catch {
      // Already present, which is the normal case after the first wake-up.
    }
    try {
      this.sql.exec('ALTER TABLE accounts ADD COLUMN avatar_updated_at TEXT');
    } catch {
      // Already present, which is the normal case after the first wake-up.
    }
    // An account session is the browser's login, separate from a room session.
    // It carries only the name; the admin flag is read from accounts on every
    // check, so there is one source of truth. Only SHA-256 of the whole token
    // is stored, so this table is not a copy of anybody's login either.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS account_sessions (
        token_hash TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      )`);
    // The per-account room list: which rooms an account has added to its sidebar.
    // It lives beside accounts because it is account bookkeeping, and the name
    // column keeps the same NOCASE rule, so 'Alice' and 'alice' own one list.
    // Only a room in this table may be opened by id, and the table is the reason
    // a room list can exist without the server ever storing a room password.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS account_rooms (
        name TEXT NOT NULL COLLATE NOCASE,
        room TEXT NOT NULL,
        joined_at TEXT NOT NULL,
        PRIMARY KEY (name, room)
      )`);
    // The contacts query joins membership rows by room (who else is in the
    // rooms I am in), and the room administration paths purge one room's rows;
    // both look a room up by itself, so the secondary index keeps them cheap.
    this.sql.exec('CREATE INDEX IF NOT EXISTS idx_account_rooms_room ON account_rooms(room)');
    // Account-entry rate limits: one row per fixed-window bucket. The bucket
    // name is built by the Worker ('ip:<hash>' or 'name:<account>:<kind>'), so
    // the raw IP never reaches this table. Expired rows are swept on every
    // throttle call, and the index keeps that sweep cheap. This object is the
    // single serialisable place the count can be exact under concurrency.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS auth_throttle (
        bucket TEXT PRIMARY KEY,
        expires_ms INTEGER NOT NULL,
        count INTEGER NOT NULL
      )`);
    this.sql.exec('CREATE INDEX IF NOT EXISTS idx_auth_throttle_expires ON auth_throttle(expires_ms)');
    // The global room index: one row per room that has ever been opened. Every
    // object creates the table because this is one class and one constructor,
    // but only the instance named 'index' reads or writes it. The Worker's
    // /index/seen upsert keeps last_seen current, so a room open never depends
    // on a count having been stored anywhere.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS rooms (
        room TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        last_seen TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'group',
        dm_a TEXT,
        dm_b TEXT,
        group_no INTEGER,
        announcement TEXT,
        announcement_updated_at TEXT,
        announcement_updated_by TEXT
      )`);
    // last_activity is the time of the room's last message or file. Opening,
    // renaming or managing the room does not touch it. last_seen is the
    // dashboard's "when somebody last opened it". Both are ISO strings, so a
    // lexicographic max is a time max.
    try {
      this.sql.exec('ALTER TABLE rooms ADD COLUMN last_activity TEXT');
    } catch {
      // Already present, which is the normal case after the first wake-up.
    }
    // A reserved room is one the deployment owns (BIG群): every account is
    // auto-added, nobody can remove it from their list, and it cannot be
    // renamed or dissolved. The flag makes that policy survive a title change.
    try {
      this.sql.exec('ALTER TABLE rooms ADD COLUMN reserved INTEGER NOT NULL DEFAULT 0');
    } catch {
      // Already present, which is the normal case after the first wake-up.
    }
    // Free password join (the original behaviour) or approval join: the owner
    // or a global admin decides later, and the mode can change at any time.
    try {
      this.sql.exec("ALTER TABLE rooms ADD COLUMN join_mode TEXT NOT NULL DEFAULT 'free'");
    } catch {
      // Already present, which is the normal case after the first wake-up.
    }
    // Password verifier for groups created under the name-first scheme. The group
    // is selected by group number or by a unique name; this hash only answers
    // "is this the password?". NULL means a room created before this scheme,
    // whose id is still the legacy hash(password), so the Worker keeps that fallback.
    try {
      this.sql.exec('ALTER TABLE rooms ADD COLUMN join_hash TEXT');
    } catch {
      // Already present, which is the normal case after the first wake-up.
    }
    // Direct rooms share the room object's message, attachment and websocket
    // machinery, but are kept out of every public or administrative room surface.
    // Existing rows gain the default kind and keep behaving as ordinary groups.
    try {
      this.sql.exec("ALTER TABLE rooms ADD COLUMN kind TEXT NOT NULL DEFAULT 'group'");
    } catch {
      // Already present, which is the normal case after the first wake-up.
    }
    try {
      this.sql.exec('ALTER TABLE rooms ADD COLUMN dm_a TEXT');
    } catch {
      // Already present, which is the normal case after the first wake-up.
    }
    try {
      this.sql.exec('ALTER TABLE rooms ADD COLUMN dm_b TEXT');
    } catch {
      // Already present, which is the normal case after the first wake-up.
    }
    // Every group gets a stable, unique number. Existing groups receive one in
    // creation order the first time this build wakes the index; direct rooms
    // keep NULL because they are not groups and must never be discoverable by a
    // group number.
    try {
      this.sql.exec('ALTER TABLE rooms ADD COLUMN group_no INTEGER');
    } catch {
      // Already present, which is the normal case after the first wake-up.
    }
    try {
      this.sql.exec('ALTER TABLE rooms ADD COLUMN announcement TEXT');
    } catch {
      // Already present, which is the normal case after the first wake-up.
    }
    try {
      this.sql.exec('ALTER TABLE rooms ADD COLUMN announcement_updated_at TEXT');
    } catch {
      // Already present, which is the normal case after the first wake-up.
    }
    try {
      this.sql.exec('ALTER TABLE rooms ADD COLUMN announcement_updated_by TEXT');
    } catch {
      // Already present, which is the normal case after the first wake-up.
    }
    const missingNumbers = [...this.sql.exec(
      "SELECT room FROM rooms WHERE kind <> 'dm' AND group_no IS NULL ORDER BY created_at ASC, room ASC",
    )];
    if (missingNumbers.length > 0) {
      const highest = [...this.sql.exec(
        'SELECT COALESCE(MAX(group_no), ?) AS n FROM rooms',
        FIRST_GROUP_NO - 1,
      )];
      let next = highest.length > 0 && Number.isFinite(Number(highest[0].n))
        ? Number(highest[0].n)
        : FIRST_GROUP_NO - 1;
      for (const row of missingNumbers) {
        next += 1;
        this.sql.exec('UPDATE rooms SET group_no = ? WHERE room = ?', next, String(row.room));
      }
    }
    try {
      this.sql.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_rooms_group_no ON rooms(group_no)');
    } catch {
      // A damaged legacy table with duplicate numbers must still wake; new
      // numbers are allocated above the current maximum and stay unique.
    }
    // Pending join applications for approval rooms. One live pending request
    // per (room, account); a rejected account may apply again. The table lives
    // in the index object because that is the only object that owns rooms.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS join_requests (
        id TEXT PRIMARY KEY,
        room TEXT NOT NULL,
        name TEXT NOT NULL COLLATE NOCASE,
        state TEXT NOT NULL,
        requested_at TEXT NOT NULL,
        decided_at TEXT,
        decided_by TEXT
      )`);
    this.sql.exec('CREATE INDEX IF NOT EXISTS idx_join_requests_room ON join_requests(room, state, requested_at)');
    try {
      this.sql.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_join_requests_pending ON join_requests(room, name) WHERE state = 'pending'",
      );
    } catch {
      // A database from an older build cannot have it; the duplicate is harmless.
    }
    // The R2 file index and the free-tier quota ledger. Every object creates the
    // tables because this is one class and one constructor, but only the
    // instance named 'index' reads or writes them. One row per object key
    // ('room/name') is the one place that knows which ciphertext objects exist
    // and how many bytes of the account's free tier are reserved, so an upload
    // can be refused before it happens and a delete can free exactly what was
    // counted.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS files (
        key TEXT PRIMARY KEY,
        room TEXT,
        name TEXT,
        size INTEGER,
        content_type TEXT,
        uploader TEXT,
        created_at TEXT,
        status TEXT,
        last_access_at TEXT
      )`);
    // The cleanup routes look a room's files up by room, so keep that cheap.
    this.sql.exec('CREATE INDEX IF NOT EXISTS idx_files_room ON files(room)');
    // Content dedupe and reference counting. sha256 is the Worker-computed
    // content address of the stored bytes; refs counts the uploaded messages
    // that reference the object (one per upload, incremented on a dedupe hit and
    // decremented by a withdrawal). Both columns are added with the swallowed
    // duplicate-column pattern, so a files table created by the previous build
    // gains them in place, and rows from before dedupe keep refs = 1 and a NULL
    // sha256 (they are never dedupe targets, which is correct: their bytes were
    // never content-addressed). The index must be created after the ALTERs.
    try {
      this.sql.exec('ALTER TABLE files ADD COLUMN sha256 TEXT');
    } catch {
      // Already present, which is the normal case after the first wake-up.
    }
    try {
      this.sql.exec('ALTER TABLE files ADD COLUMN refs INTEGER NOT NULL DEFAULT 1');
    } catch {
      // Already present, which is the normal case after the first wake-up.
    }
    this.sql.exec('CREATE INDEX IF NOT EXISTS idx_files_hash ON files(room, sha256)');
    // One row, id = 1: the operation counters for the current UTC month and the
    // storage bytes ever reserved. INSERT OR IGNORE is the idempotent seed, so a
    // database from before this feature gains the row on its first wake.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS file_usage (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        month TEXT,
        class_a INTEGER NOT NULL DEFAULT 0,
        class_b INTEGER NOT NULL DEFAULT 0,
        storage_bytes INTEGER NOT NULL DEFAULT 0
      )`);
    this.sql.exec("INSERT OR IGNORE INTO file_usage (id, month, class_a, class_b, storage_bytes) VALUES (1, '', 0, 0, 0)");
    // A refused write pauses uploads: "turn files off before the cap is hit"
    // means the refusal itself is the signal, and the pause outlives the request
    // that caused it. The flag and its reason live on the one usage row and are
    // added with the same swallowed duplicate-column rule as every late column;
    // a database created by the CREATE above already has them.
    try {
      this.sql.exec('ALTER TABLE file_usage ADD COLUMN upload_paused INTEGER NOT NULL DEFAULT 0');
    } catch {
      // Already present, which is the normal case after the first wake-up.
    }
    try {
      this.sql.exec('ALTER TABLE file_usage ADD COLUMN upload_paused_reason TEXT');
    } catch {
      // Already present, which is the normal case after the first wake-up.
    }
    // Chunked large-file uploads keep their state here: one row per upload and
    // one row per uploaded part. A multipart upload is resumable across Worker
    // invocations, so the parts (and the R2 upload id) must survive between the
    // init, part and complete requests instead of living in one request's memory.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS multipart_uploads (
        upload_id TEXT PRIMARY KEY,
        room TEXT,
        name TEXT,
        size INTEGER,
        content_type TEXT,
        uploader TEXT,
        created_at TEXT,
        status TEXT
      )`);
    this.sql.exec('CREATE INDEX IF NOT EXISTS idx_mpu_room ON multipart_uploads(room)');
    // How many parts the client announced at init. R2 requires every part but
    // the last to be at least 5 MiB, so knowing the final part number is what
    // lets a short remainder through. A row from before this column keeps 0,
    // which takes the old "all parts but the first must be big" rule.
    try {
      this.sql.exec('ALTER TABLE multipart_uploads ADD COLUMN part_count INTEGER NOT NULL DEFAULT 0');
    } catch {
      // Already present, which is the normal case after the first wake-up.
    }
    this.sql.exec(`CREATE TABLE IF NOT EXISTS multipart_parts (
        upload_id TEXT,
        part_number INTEGER,
        etag TEXT,
        size INTEGER,
        PRIMARY KEY (upload_id, part_number)
      )`);
    // A database created before the admin column existed will not gain it from
    // CREATE TABLE IF NOT EXISTS, and SQLite has no ADD COLUMN IF NOT EXISTS,
    // so the expected duplicate-column error on every wake-up is swallowed.
    try {
      this.sql.exec('ALTER TABLE sessions ADD COLUMN admin INTEGER NOT NULL DEFAULT 0');
    } catch {
      // Already present, which is the normal case after the first wake-up.
    }
    // The same migration for owner. A session row from before room ownership
    // existed keeps 0, which is exactly the old behaviour: a room token without
    // ownership is a member unless its admin flag says otherwise.
    try {
      this.sql.exec('ALTER TABLE sessions ADD COLUMN owner INTEGER NOT NULL DEFAULT 0');
    } catch {
      // Already present, which is the normal case after the first wake-up.
    }
    // The same migration for sender. It records which session name wrote a row;
    // it is no longer the delete rule (only a moderator may delete), but the row
    // still says who wrote it.
    try {
      this.sql.exec('ALTER TABLE messages ADD COLUMN sender TEXT');
    } catch {
      // Already present, which is the normal case after the first wake-up.
    }
    // The index grew a display name and the account that created the room after
    // the first deployment. A database created before them cannot gain the
    // columns from CREATE TABLE IF NOT EXISTS, and SQLite has no
    // ADD COLUMN IF NOT EXISTS, so each expected duplicate-column error is
    // swallowed. Rows written before this keep NULL, and a NULL title is the
    // legacy "unnamed room" the sidebar renders with its fallback.
    try {
      this.sql.exec('ALTER TABLE rooms ADD COLUMN title TEXT');
    } catch {
      // Already present, which is the normal case after the first wake-up.
    }
    try {
      this.sql.exec('ALTER TABLE rooms ADD COLUMN creator TEXT');
    } catch {
      // Already present, which is the normal case after the first wake-up.
    }
    // Accounts gained a per-account "refresh keeps you signed in" switch after
    // the first deployment. Same migration rule: the duplicate-column error on
    // every later wake-up is swallowed, and a row written before the column
    // existed keeps 0, which is exactly the old behaviour (refresh logs out).
    try {
      this.sql.exec('ALTER TABLE accounts ADD COLUMN keep_signed_in INTEGER NOT NULL DEFAULT 0');
    } catch {
      // Already present, which is the normal case after the first wake-up.
    }
  }

  /**
   * Where the Worker's authorised requests land.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async fetch(request) {
    const url = new URL(request.url);
    try {
      if (url.pathname === '/ws') return await this._upgrade(request);
      if (url.pathname.startsWith('/internal/')) return await this._internal(request, url);
      if (url.pathname.startsWith('/index/')) return await this._index(request, url);
      if (url.pathname.startsWith('/auth/')) return await this._auth(request, url);
      if (url.pathname === '/api/health') {
        if (request.method !== 'GET') return fail('method not allowed', 405);
        /* A gated member's health line counts what that member can see, not the
           room total; the hidden count rides along additively. */
        const identity = this._requestIdentity(request);
        const cutoff = this._historyCutoff(identity);
        const hidden = this._hiddenCount(cutoff);
        const answer = {
          ok: true,
          messages: Math.max(0, this._count() - hidden),
          serverTime: new Date().toISOString(),
        };
        if (hidden > 0) {
          answer.historyGated = true;
          answer.hiddenCount = hidden;
        }
        return json(answer);
      }
      if (url.pathname === '/api/state') {
        if (request.method !== 'GET') return fail('method not allowed', 405);
        return this._state(url, request);
      }
      if (url.pathname === '/api/messages') {
        if (request.method !== 'POST') return fail('method not allowed', 405);
        return await this._add(request);
      }
      if (url.pathname === '/api/messages/delete') {
        if (request.method !== 'POST') return fail('method not allowed', 405);
        return await this._delete(request);
      }
      if (url.pathname === '/api/messages/clear') {
        if (request.method !== 'POST') return fail('method not allowed', 405);
        return await this._clear(request);
      }
      return fail('unknown endpoint', 404);
    } catch (err) {
      // Anything unexpected is ours to read in the logs, not the client's: a
      // stack trace in a response is a gift to whoever is poking at the room.
      console.error('room error on ' + url.pathname + ': ' + (err && err.stack ? err.stack : String(err)));
      return fail('internal error', 500);
    }
  }

  /**
   * The object's private auth routes, called only by the Worker.
   *
   * The paths are not under /api, so the public route table has no way to
   * forward one, and the object has no address of its own. Each route parses a
   * small JSON body and answers JSON.
   *
   * @param {Request} request
   * @param {URL} url
   * @returns {Promise<Response>}
   */
  async _auth(request, url) {
    if (request.method !== 'POST') return fail('method not allowed', 405);
    if (url.pathname === '/auth/session') return await this._createSession(request);
    if (url.pathname === '/auth/verify') return await this._verifySessionRoute(request);
    if (url.pathname === '/auth/logout') return await this._logout(request);
    if (url.pathname.startsWith('/auth/account/')) {
      // Seeding waits for the first account request because the constructor
      // cannot await PBKDF2. It checks for an existing row every time, so a
      // waking object never changes an account that is already there.
      await this._ensureAdminAccount();
      if (url.pathname === '/auth/account/register') return await this._registerAccount(request);
      if (url.pathname === '/auth/account/login') return await this._loginAccount(request);
      if (url.pathname === '/auth/account/verify') return await this._verifyAccountRoute(request);
      if (url.pathname === '/auth/account/logout') return await this._logoutAccountRoute(request);
    if (url.pathname === '/auth/account/password') return await this._accountPasswordRoute(request);
    if (url.pathname === '/auth/account/delete') return await this._accountDeleteRoute(request);
      if (url.pathname === '/auth/account/rooms') return await this._accountRooms(request);
      if (url.pathname === '/auth/account/rooms/add') return await this._accountRoomsAdd(request);
      if (url.pathname === '/auth/account/rooms/remove') return await this._accountRoomsRemove(request);
      if (url.pathname === '/auth/account/rooms/member') return await this._accountRoomsMember(request);
      if (url.pathname === '/auth/account/throttle') return await this._accountThrottle(request);
      if (url.pathname === '/auth/account/issue') return await this._issueAccountRoute(request);
      if (url.pathname === '/auth/account/prefs') return await this._accountPrefsRoute(request);
      if (url.pathname === '/auth/account/admin-grant') return await this._accountAdminGrantRoute(request);
      if (url.pathname === '/auth/account/admin-revoke') return await this._accountAdminRevokeRoute(request);
      if (url.pathname === '/auth/account/profile') return await this._accountProfileRoute(request);
      if (url.pathname === '/auth/account/contacts') return await this._accountContactsRoute(request);
      if (url.pathname === '/auth/account/dm-identity') return await this._accountDmIdentityRoute(request);
    }
    if (url.pathname === '/auth/room/members') return await this._roomMembers(request);
    if (url.pathname === '/auth/room/add-member') return await this._roomAddMember(request);
    if (url.pathname === '/auth/room/remove-member') return await this._roomRemoveMember(request);
    if (url.pathname === '/auth/room/purge') return await this._roomPurge(request);
    return fail('unknown endpoint', 404);
  }

  /**
   * /auth/session: store one session row. The Worker generated the token; only
   * its hash arrives here. admin and owner travel with the row so /auth/verify
   * can answer both flags without joining anything.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _createSession(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    if (typeof body.tokenHash !== 'string' || !/^[0-9a-f]{64}$/.test(body.tokenHash)) {
      return fail('tokenHash must be a SHA-256 hex digest', 400);
    }
    if (typeof body.name !== 'string' || body.name === '' || body.name.length > 200) {
      return fail('name is required', 400);
    }
    if (typeof body.createdAt !== 'string' || typeof body.expiresAt !== 'string') {
      return fail('createdAt and expiresAt are required', 400);
    }
    this.sql.exec(
      'INSERT OR REPLACE INTO sessions (token_hash, name, admin, owner, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
      body.tokenHash,
      body.name,
      body.admin === true ? 1 : 0,
      body.owner === true ? 1 : 0,
      body.createdAt,
      body.expiresAt,
    );
    /* Room open asks for its first page here instead of making a second trip to
       this same object. The read is synchronous with the insert, so the page
       and the session describe the same instant. */
    if (body.includeState === true) {
      const limit = pageSize(body.stateLimit);
      /* The first page rides on session creation, so it must apply the same
         history cutoff /api/state and the socket hello will: use the identity
         of the session being created (the watermark was written before this
         call by the Worker). */
      const cutoff = this._historyCutoff({
        name: typeof body.name === 'string' ? body.name : '',
        admin: body.admin === true,
        owner: body.owner === true,
      });
      const page = this._page(limit, null, cutoff);
      const answer = {
        ok: true,
        messages: page.messages,
        hasMore: page.hasMore,
        serverTime: new Date().toISOString(),
      };
      const hidden = this._hiddenCount(cutoff);
      if (hidden > 0) {
        answer.historyGated = true;
        answer.hiddenCount = hidden;
      }
      return json(answer);
    }
    return json({ ok: true });
  }

  /**
   * Resolve one token to its session row.
   *
   * The lookup is by SHA-256 of the whole token, room prefix included, so a
   * database copy never contains a usable bearer value. The row itself carries
   * name, admin and owner; it is a snapshot of who opened the room and with what
   * powers, not a live account lookup. An expired row is removed the moment it
   * is found: there is no cron in a hibernated object, and a row nobody can use
   * is only worth deleting when somebody asks.
   *
   * @param {unknown} token
   * @returns {Promise<{ name: string, admin: boolean, owner: boolean }|null>}
   */
  async _sessionIdentity(token) {
    if (typeof token !== 'string' || token === '') return null;
    const tokenHash = await sha256Hex(token);
    const rows = [...this.sql.exec(
      'SELECT name, admin, owner, expires_at FROM sessions WHERE token_hash = ?',
      tokenHash,
    )];
    if (rows.length === 0) return null;
    const expiresAt = Date.parse(String(rows[0].expires_at));
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      this.sql.exec('DELETE FROM sessions WHERE token_hash = ?', tokenHash);
      return null;
    }
    return {
      name: String(rows[0].name),
      admin: Number(rows[0].admin) === 1,
      owner: Number(rows[0].owner) === 1,
    };
  }

  /**
   * /auth/verify: the Worker's one session check.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _verifySessionRoute(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    const identity = await this._sessionIdentity(body.token);
    if (!identity) return json({ ok: false });
    return json({ ok: true, name: identity.name, admin: identity.admin, owner: identity.owner });
  }

  /**
   * /auth/logout: delete one session row by its hash.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _logout(request) {
    const body = await readJsonBody(request);
    if (!body || typeof body.tokenHash !== 'string') return fail('body must be a JSON object', 400);
    this.sql.exec('DELETE FROM sessions WHERE token_hash = ?', body.tokenHash);
    return json({ ok: true });
  }

  /**
   * Seed the Cyanclay admin account on first use.
   *
   * ADMIN_PASSWORD is optional: unset means no seed and every account is a
   * member. The constructor cannot await PBKDF2, so the seed lives here and
   * runs before every account route. It is deliberately idempotent and
   * non-destructive: an existing name, whatever its admin flag, is never
   * changed, because a later wake-up is not a reason to rewrite an account.
   */
  async _ensureAdminAccount() {
    const password = this.env.ADMIN_PASSWORD;
    if (typeof password !== 'string' || password === '') return;
    const existing = [...this.sql.exec('SELECT 1 AS hit FROM accounts WHERE name = ?', ADMIN_NAME)];
    if (existing.length > 0) return;

    const salt = randomSalt();
    const hash = await hashPassword(password, salt);
    // Two first requests can both pass the check above and reach the await.
    // OR IGNORE lets the loser finish without a constraint error, and the
    // winner's row is still the one that stays; the second salt never matters.
    this.sql.exec(
      'INSERT OR IGNORE INTO accounts (name, uid, salt, hash, avatar, admin, created_at) VALUES (?, ?, ?, ?, NULL, 1, ?)',
      ADMIN_NAME,
      randomRoomId(),
      salt,
      hash,
      new Date().toISOString(),
    );
  }

  /**
   * /auth/account/register: create one account and its first session.
   *
   * The duplicate check uses the name column's NOCASE collation, so any casing
   * is the same account. The insert is still attempted under a try: the PBKDF2
   * await is a gap in which another request can take the name, and the primary
   * key is what actually decides the winner. The salt and hash never leave this
   * object; only the session token does.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _registerAccount(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    const name = accountNameOf(body.name);
    if (!name) return fail('昵称需为 1-32 个字符且不含控制字符', 400);
    if (!validAccountPassword(body.password)) return fail('密码需为 6-200 个字符', 400);

    const existing = [...this.sql.exec('SELECT 1 AS hit FROM accounts WHERE name = ?', name)];
    if (existing.length > 0) return json({ ok: false, error: '昵称已被占用' }, 409);

    const salt = randomSalt();
    const hash = await hashPassword(body.password, salt);
    try {
      this.sql.exec(
        'INSERT INTO accounts (name, uid, salt, hash, avatar, admin, created_at, keep_signed_in) VALUES (?, ?, ?, ?, NULL, 0, ?, 1)',
        name,
        randomRoomId(),
        salt,
        hash,
        new Date().toISOString(),
      );
    } catch {
      // The primary key refused it: a concurrent registration took the name
      // during the PBKDF2 await. It gets the same answer as the check above.
      return json({ ok: false, error: '昵称已被占用' }, 409);
    }
    const token = await this._issueAccountSession(name);
    // Every account keeps a refresh signed in now; the column is kept for the
    // old schema/rows but no longer gates anything. New rows are stored on.
    return json({ ok: true, token, name, admin: false, keepSignedIn: true });
  }

  /**
   * /auth/account/login: check a password and issue one account session.
   *
   * An unknown name and a wrong password get the same 401, and the comparison
   * is on recomputed PBKDF2 bytes, never on the stored string. The admin flag
   * comes from the account row; keepSignedIn is always true now, and a legacy
   * row whose stored switch is still 0 is normalised to 1 opportunistically so
   * the column stops disagreeing with the behaviour.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _loginAccount(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    const name = accountNameOf(body.name);
    if (!name || typeof body.password !== 'string') return json({ ok: false, error: '昵称或密码不对' }, 401);

    const rows = [...this.sql.exec(
      'SELECT name, salt, hash, admin FROM accounts WHERE name = ?',
      name,
    )];
    if (rows.length === 0) return json({ ok: false, error: '昵称或密码不对' }, 401);
    const row = rows[0];
    let matches = false;
    try {
      matches = await verifyPassword(body.password, String(row.salt), String(row.hash));
    } catch {
      // A damaged row is a failed login, not a crash the client can read.
      matches = false;
    }
    if (!matches) return json({ ok: false, error: '昵称或密码不对' }, 401);

    const admin = Number(row.admin) === 1;
    const token = await this._issueAccountSession(String(row.name));
    // Opportunistic normalisation: old rows may still carry 0, and the column is
    // no longer allowed to disagree with the always-on behaviour.
    this.sql.exec('UPDATE accounts SET keep_signed_in = 1 WHERE name = ?', String(row.name));
    return json({ ok: true, token, name: String(row.name), admin, keepSignedIn: true });
  }

  /**
   * Store one account session and return the token that names it.
   *
   * The token is 'a.' plus 32 random bytes as hex. account_sessions holds only
   * SHA-256 of the whole token, so a copy of the table cannot be replayed. One
   * row is one browser login; logging in twice leaves two independent sessions.
   *
   * @param {string} name
   * @returns {Promise<string>}
   */
  async _issueAccountSession(name) {
    const token = ACCOUNT_TOKEN_PREFIX + randomToken();
    const tokenHash = await sha256Hex(token);
    const now = new Date();
    this.sql.exec(
      'INSERT INTO account_sessions (token_hash, name, created_at, expires_at) VALUES (?, ?, ?, ?)',
      tokenHash,
      name,
      now.toISOString(),
      new Date(now.getTime() + SESSION_TTL_MS).toISOString(),
    );
    return token;
  }

  /**
   * Resolve one account token to its account.
   *
   * The session row names the account; the admin flag is joined from accounts so
   * there is one place that decides it. keepSignedIn is always true: keeping a
   * refresh signed in is the behaviour for every account and no longer a stored
   * preference (the old keep_signed_in column may remain in the schema, but
   * nothing reads it any more). An expired row is deleted when it is found, the
   * same lazy rule a room session follows.
   *
   * @param {unknown} token
   * @returns {Promise<{ name: string, admin: boolean, keepSignedIn: boolean }|null>}
   */
  async _accountIdentity(token) {
    if (typeof token !== 'string' || token === '') return null;
    const tokenHash = await sha256Hex(token);
    const rows = [...this.sql.exec(
      'SELECT s.name, s.expires_at, a.admin FROM account_sessions s ' +
        'JOIN accounts a ON a.name = s.name WHERE s.token_hash = ?',
      tokenHash,
    )];
    if (rows.length === 0) return null;
    const expiresAt = Date.parse(String(rows[0].expires_at));
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      this.sql.exec('DELETE FROM account_sessions WHERE token_hash = ?', tokenHash);
      return null;
    }
    return {
      name: String(rows[0].name),
      admin: Number(rows[0].admin) === 1,
      keepSignedIn: true,
    };
  }

  /**
   * /auth/account/verify: the Worker's one account-token check.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _verifyAccountRoute(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    const account = await this._accountIdentity(body.token);
    if (!account) return json({ ok: false });
    return json({
      ok: true,
      name: account.name,
      admin: account.admin,
      keepSignedIn: account.keepSignedIn,
    });
  }

  /**
   * /auth/account/logout: delete one account session by its hash.
   *
   * An unknown hash is not an error: logging out twice is harmless, and the
   * caller has no way to prove a session it already dropped was ever there.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _logoutAccountRoute(request) {
    const body = await readJsonBody(request);
    if (!body || typeof body.tokenHash !== 'string') return fail('body must be a JSON object', 400);
    this.sql.exec('DELETE FROM account_sessions WHERE token_hash = ?', body.tokenHash);
    return json({ ok: true });
  }

  /**
   * /auth/account/password: change one account's password.
   *
   * The current password is verified before the new one is hashed; a wrong
   * current password changes nothing. Every other account session for this
   * account is deleted, so a stolen token on another browser stops working while
   * the browser making the change stays signed in. Room sessions are a different
   * kind of credential and are left alone.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _accountPasswordRoute(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    const account = await this._accountIdentity(body.token);
    if (!account) return json({ ok: false, code: 'unauthenticated' });
    if (typeof body.currentPassword !== 'string' || body.currentPassword === '') {
      return fail('当前密码不能为空', 400);
    }
    if (!validAccountPassword(body.newPassword)) return fail('新密码需为 6-200 个字符', 400);

    const rows = [...this.sql.exec(
      'SELECT name, salt, hash FROM accounts WHERE name = ?',
      account.name,
    )];
    if (rows.length === 0) return json({ ok: false, code: 'unauthenticated' });
    let matches = false;
    try {
      matches = await verifyPassword(
        body.currentPassword,
        String(rows[0].salt),
        String(rows[0].hash),
      );
    } catch {
      matches = false;
    }
    if (!matches) return json({ ok: false, code: 'wrong_password', error: '当前密码不对' });

    const salt = randomSalt();
    const hash = await hashPassword(body.newPassword, salt);
    this.sql.exec('UPDATE accounts SET salt = ?, hash = ? WHERE name = ?', salt, hash, String(rows[0].name));
    const currentHash = await sha256Hex(body.token);
    this.sql.exec(
      'DELETE FROM account_sessions WHERE name = ? AND token_hash <> ?',
      String(rows[0].name),
      currentHash,
    );
    return json({ ok: true });
  }

  /**
   * /auth/account/delete: permanently cancel one account.
   *
   * The password is checked first. Rooms the account created are disowned in the
   * index before the account disappears, so a later account that registers the
   * same freed name cannot inherit them. The account's room-list rows and every
   * account session are deleted; the Worker then revokes its room sessions and
   * the browser cookies. The seeded admin is refused here as well as in the
   * Worker: losing the deployment's operator account is not a cancellation.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _accountDeleteRoute(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    const account = await this._accountIdentity(body.token);
    if (!account) return json({ ok: false, code: 'unauthenticated' });
    if (sameName(account.name, ADMIN_NAME)) {
      return json({ ok: false, code: 'protected', error: '内置管理员账号不能注销' });
    }
    if (typeof body.password !== 'string' || body.password === '') {
      return fail('密码不能为空', 400);
    }

    const rows = [...this.sql.exec(
      'SELECT name, salt, hash FROM accounts WHERE name = ?',
      account.name,
    )];
    if (rows.length === 0) return json({ ok: false, code: 'unauthenticated' });
    const canonical = String(rows[0].name);
    let matches = false;
    try {
      matches = await verifyPassword(body.password, String(rows[0].salt), String(rows[0].hash));
    } catch {
      matches = false;
    }
    if (!matches) return json({ ok: false, code: 'wrong_password', error: '密码不对' });

    const rooms = [...this.sql.exec(
      'SELECT room FROM account_rooms WHERE name = ? ORDER BY joined_at ASC',
      canonical,
    )].map((row) => String(row.room));

    /* Disown before deleting: if this fails the account is still intact and the
       caller can retry, and if it succeeds no future account can inherit the
       rooms under a reused name. */
    const disowned = await readInternalJson(await callIndex(this.env, '/index/disown', {
      name: canonical,
    }));
    if (!disowned || disowned.ok !== true) {
      return json({ ok: false, code: 'internal_error', error: '服务器开小差了，请重试' });
    }

    this.sql.exec('DELETE FROM account_sessions WHERE name = ?', canonical);
    this.sql.exec('DELETE FROM account_rooms WHERE name = ?', canonical);
    this.sql.exec('DELETE FROM accounts WHERE name = ?', canonical);
    return json({ ok: true, name: canonical, rooms });
  }

  /**
   * /auth/account/prefs: compatibility endpoint of the removed switch.
   *
   * Keeping a page refresh signed in is always on, so there is no off state to
   * write. The boolean is still accepted (the Worker validates and forwards it)
   * so an old client is not answered with an error, but it is ignored: the row is
   * normalised to on and the answer is always true. This keeps old rows with 0
   * from disagreeing with what the server now does.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _accountPrefsRoute(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    const account = await this._accountIdentity(body.token);
    if (!account) return json({ ok: false });
    if (typeof body.keepSignedIn !== 'boolean') return fail('keepSignedIn must be a boolean', 400);
    this.sql.exec('UPDATE accounts SET keep_signed_in = 1 WHERE name = ?', account.name);
    return json({ ok: true, keepSignedIn: true });
  }

  /**
   * /auth/account/admin-grant: set one account's global-admin flag.
   *
   * A grant, not a create: the name has to already exist, the lookup is
   * case-insensitive like every account lookup, and the same call twice is a
   * no-op. promoted only says whether THIS call changed the flag from 0 to 1,
   * which lets the Worker tell a typo (found:false) from a repeated click
   * (promoted:false). The stored spelling is echoed so a case-insensitive grant
   * reports the name the account actually has.
   *
   * No session or token work is needed: _accountIdentity JOINs accounts.admin on
   * every request, so an already-issued session of this account is an admin on
   * its very next request. Only the dashboard's HttpOnly cookie is created at
   * login time, so /admin access follows on the next admin login.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _accountAdminGrantRoute(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    const name = accountNameOf(body.name);
    if (!name) return json({ ok: false });

    const rows = [...this.sql.exec('SELECT name, admin FROM accounts WHERE name = ?', name)];
    if (rows.length === 0) {
      return json({ ok: true, found: false, promoted: false, admin: false, name });
    }
    const storedName = String(rows[0].name);
    const wasAdmin = Number(rows[0].admin) === 1;
    if (!wasAdmin) {
      this.sql.exec('UPDATE accounts SET admin = 1 WHERE name = ?', storedName);
    }
    return json({
      ok: true,
      found: true,
      promoted: !wasAdmin,
      admin: true,
      name: storedName,
    });
  }

  /**
   * /auth/account/admin-revoke: clear one account's global-admin flag.
   *
   * The mirror of admin-grant and just as idempotent: the name is looked up
   * case-insensitively, a missing account answers found:false, and a second
   * revoke answers revoked:false/admin:false. revoked only says whether THIS
   * call changed the flag from 1 to 0. The stored spelling is echoed back.
   *
   * Account tokens read accounts.admin live on every request, so a revoked
   * account is an ordinary member on its next request. Room sessions carry a
   * snapshot of the flags they were opened with; a new room open picks up the
   * cleared flag.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _accountAdminRevokeRoute(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    const name = accountNameOf(body.name);
    if (!name) return json({ ok: false });

    const rows = [...this.sql.exec('SELECT name, admin FROM accounts WHERE name = ?', name)];
    if (rows.length === 0) {
      return json({ ok: true, found: false, revoked: false, admin: false, name });
    }
    const storedName = String(rows[0].name);
    const wasAdmin = Number(rows[0].admin) === 1;
    if (wasAdmin) {
      this.sql.exec('UPDATE accounts SET admin = 0 WHERE name = ?', storedName);
    }
    return json({
      ok: true,
      found: true,
      revoked: wasAdmin,
      admin: false,
      name: storedName,
    });
  }

  /**
   * /auth/account/profile: read or write one account's avatar.
   *
   * The Worker calls this for both /api/auth/profile methods. With no `avatar`
   * property in the body it is a read: the answer carries name, admin, avatar
   * and avatarUpdatedAt. With `avatar` present (a data URL, or null/'' to clear
   * it) it is a write: the value is validated again here — the public route
   * already validated it, but the object never stores a value it could not have
   * answered itself — and the accounts row is updated with the same timestamp
   * it answers. The body is read with the avatar cap, not the 16 KB auth cap:
   * the object's route must accept the same legal body the public route does.
   *
   * The avatar is data, never a URL the server fetches, and nothing about the
   * request is logged: a profile write cannot put image bytes into a log line.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _accountProfileRoute(request) {
    const body = await readJsonBodyCapped(request, MAX_AVATAR_BYTES);
    if (!body) return fail('body must be a JSON object', 400);
    const account = await this._accountIdentity(body.token);
    if (!account) return json({ ok: false });
    const hasAvatar = Object.prototype.hasOwnProperty.call(body, 'avatar');

    if (!hasAvatar) {
      const rows = [...this.sql.exec(
        'SELECT avatar, avatar_updated_at FROM accounts WHERE name = ?',
        account.name,
      )];
      const row = rows.length > 0 ? rows[0] : null;
      return json({
        ok: true,
        name: account.name,
        admin: account.admin,
        avatar: row && row.avatar != null && String(row.avatar) !== '' ? String(row.avatar) : null,
        avatarUpdatedAt: row && row.avatar_updated_at != null ? String(row.avatar_updated_at) : null,
      });
    }

    const checked = checkedAvatar(body.avatar);
    if (checked.error) return json({ ok: false, error: checked.error });
    if (checked.avatar === null) {
      // Clearing: both columns go back to NULL, so a later read cannot report a
      // timestamp for an avatar that no longer exists.
      this.sql.exec('UPDATE accounts SET avatar = NULL, avatar_updated_at = NULL WHERE name = ?', account.name);
      return json({ ok: true, name: account.name, avatar: null, avatarUpdatedAt: null });
    }
    const at = new Date().toISOString();
    this.sql.exec(
      'UPDATE accounts SET avatar = ?, avatar_updated_at = ? WHERE name = ?',
      checked.avatar,
      at,
      account.name,
    );
    return json({ ok: true, name: account.name, avatar: checked.avatar, avatarUpdatedAt: at });
  }

  /**
   * /auth/account/contacts: the accounts this one shares a room with.
   *
   * Two reads of the same membership table, for two views the client needs:
   *
   *   contacts  one row per co-member, aggregated over the rooms this account is
   *             in: how many rooms are shared, when they first and last joined
   *             one of them, and their live admin flag and avatar. Capped at 500;
   *             ordered by the most recent join so a casual contact list stays
   *             stable. The SQL is exactly the co-membership join: only accounts
   *             that share at least one room can ever appear, and an account's
   *             own name is excluded by the case-insensitive comparison.
   *
   *   members   the raw (room, co-member) pairs the contacts row is built from,
   *             so the Worker can drop rooms the index no longer knows (a
   *             dissolved room's stale membership rows must not leak a contact)
   *             and hand the client a per-room member list for group-avatar
   *             collages. Capped at 5000 pairs; the Worker caps each room's list
   *             at 100.
   *
   * The answer is the object's own rows, unfiltered by the index because the
   * object must not depend on another object's table; the Worker does the
   * live-room join.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _accountContactsRoute(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    const account = await this._accountIdentity(body.token);
    if (!account) return json({ ok: false });

    const contacts = [...this.sql.exec(
      'SELECT r2.name AS name, COUNT(*) AS sharedRooms, ' +
        'MIN(r2.joined_at) AS firstJoined, MAX(r2.joined_at) AS lastJoined, ' +
        'a.admin AS admin, a.avatar AS avatar ' +
        'FROM account_rooms r1 ' +
        'JOIN account_rooms r2 ON r2.room = r1.room AND lower(r2.name) <> lower(r1.name) ' +
        'LEFT JOIN accounts a ON a.name = r2.name ' +
        'WHERE r1.name = ? ' +
        'GROUP BY r2.name, a.admin, a.avatar ' +
        'ORDER BY lastJoined DESC, name ASC LIMIT 500',
      account.name,
    )];
    const members = [...this.sql.exec(
      'SELECT r1.room AS room, r2.name AS name, r2.joined_at AS joined_at, a.avatar AS avatar ' +
        'FROM account_rooms r1 ' +
        'JOIN account_rooms r2 ON r2.room = r1.room AND lower(r2.name) <> lower(r1.name) ' +
        'LEFT JOIN accounts a ON a.name = r2.name ' +
        'WHERE r1.name = ? ' +
        'ORDER BY r1.room ASC, r2.joined_at ASC, r2.name ASC LIMIT 5000',
      account.name,
    )];

    return json({
      ok: true,
      name: account.name,
      admin: account.admin,
      contacts: contacts.map((row) => ({
        name: String(row.name),
        avatar: row.avatar != null && String(row.avatar) !== '' ? String(row.avatar) : null,
        admin: Number(row.admin) === 1,
        sharedRooms: Number(row.sharedRooms) || 0,
        firstJoined: row.firstJoined != null ? String(row.firstJoined) : '',
        lastJoined: row.lastJoined != null ? String(row.lastJoined) : '',
      })),
      members: members.map((row) => ({
        room: String(row.room),
        name: String(row.name),
        joinedAt: row.joined_at != null ? String(row.joined_at) : '',
        avatar: row.avatar != null && String(row.avatar) !== '' ? String(row.avatar) : null,
      })),
    });
  }

  /**
   * Resolve both sides of a direct-message pair to immutable account ids.
   *
   * The Worker calls this only after checking the caller's account token. The
   * caller's own row is selected by that token, never by the request body, so a
   * client cannot start a conversation as somebody else. A missing target is a
   * successful answer with target:null so the Worker can distinguish "no such
   * nickname" from a failed object read.
   *
   * The ids are internal: they never travel to page script. Legacy account rows
   * gain one on first use, which keeps the migration lazy and idempotent.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _accountDmIdentityRoute(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    const account = await this._accountIdentity(body.token);
    if (!account) return json({ ok: false });
    const name = accountNameOf(body.name);
    if (!name) return json({ ok: false, error: '昵称需为 1-32 个字符且不含控制字符' });
    const selfUid = this._accountUid(account.name);
    if (selfUid === '') return json({ ok: false, error: '服务器开小差了，请重试' });
    const rows = [...this.sql.exec('SELECT name, avatar FROM accounts WHERE name = ?', name)];
    if (rows.length === 0) {
      return json({ ok: true, self: { name: account.name, uid: selfUid }, target: null });
    }
    const targetName = String(rows[0].name);
    const targetUid = this._accountUid(targetName);
    if (targetUid === '') return json({ ok: false, error: '服务器开小差了，请重试' });
    return json({
      ok: true,
      self: { name: account.name, uid: selfUid },
      target: {
        name: targetName,
        uid: targetUid,
        avatar: rows[0].avatar != null && String(rows[0].avatar) !== '' ? String(rows[0].avatar) : null,
      },
    });
  }

  /**
   * One account's immutable id, created lazily for a legacy row.
   *
   * @param {string} name canonical or case-insensitive account name
   * @returns {string}
   */
  _accountUid(name) {
    const rows = [...this.sql.exec('SELECT name, uid FROM accounts WHERE name = ?', name)];
    if (rows.length === 0) return '';
    const canonical = String(rows[0].name);
    const existing = rows[0].uid != null ? String(rows[0].uid) : '';
    if (existing !== '') return existing;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const uid = randomRoomId();
      try {
        this.sql.exec(
          "UPDATE accounts SET uid = ? WHERE name = ? AND (uid IS NULL OR uid = '')",
          uid,
          canonical,
        );
      } catch {
        // A random collision with the unique index: try another id.
        continue;
      }
      const again = [...this.sql.exec('SELECT uid FROM accounts WHERE name = ?', canonical)];
      if (again.length > 0 && again[0].uid != null && String(again[0].uid) !== '') {
        return String(again[0].uid);
      }
    }
    return '';
  }

  /**
   * /auth/account/rooms: every room this account has added, with when.
   *
   * The account object is the only holder of the membership table, so the Worker
   * cannot answer "what is in my list" without this call. The timestamps are the
   * membership's own; the room's title and last activity are the index's, and the
   * Worker joins the two. Only the account's own rows are ever read: the token
   * decides the name, so one account cannot ask about another.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _accountRooms(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    const account = await this._accountIdentity(body.token);
    if (!account) return json({ ok: false });
    const rows = [...this.sql.exec(
      'SELECT room, joined_at FROM account_rooms WHERE name = ? ORDER BY joined_at DESC, room ASC',
      account.name,
    )];
    return json({
      ok: true,
      name: account.name,
      admin: account.admin,
      rooms: rows.map((row) => ({ room: String(row.room), joinedAt: String(row.joined_at) })),
    });
  }

  /**
   * /auth/account/rooms/add: idempotently add one room to this account's list.
   *
   * The cap is checked before the insert and the insert has no await in front of
   * it, so the count cannot be raced: the object handles one request at a time
   * anyway, and there is no gap for a second add to slip into. An add that is
   * already there answers added:false rather than counting against the cap
   * again, which is what makes "add" reusable as the join path.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _accountRoomsAdd(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    const account = await this._accountIdentity(body.token);
    if (!account) return json({ ok: false });
    if (!isRoomId(body.room)) return fail('room must be 32 lowercase hex characters', 400);

    const existing = [...this.sql.exec(
      'SELECT 1 AS hit FROM account_rooms WHERE name = ? AND room = ?',
      account.name,
      body.room,
    )];
    if (existing.length > 0) return json({ ok: true, added: false });

    const counts = [...this.sql.exec('SELECT COUNT(*) AS n FROM account_rooms WHERE name = ?', account.name)];
    const count = counts.length > 0 ? Number(counts[0].n) : 0;
    /* BIG群 is mandatory and is added with reserved:true, so the per-account cap
       can never exclude the one room the account cannot decline. The flag is
       only ever set by the Worker's own ensureBigRoomMember call; this route is
       private and unreachable from a browser. */
    const mandatory = body.reserved === true;
    if (!mandatory && count >= MAX_ROOMS_PER_ACCOUNT) {
      // A 200 with ok:false, like a refused verify: the Worker reads the error
      // and turns it into a 400, while an internal transport failure stays
      // distinguishable as a non-JSON or non-ok response and becomes a 500.
      return json({ ok: false, error: '房间数量已达上限（' + MAX_ROOMS_PER_ACCOUNT + '）' });
    }
    this.sql.exec(
      'INSERT OR IGNORE INTO account_rooms (name, room, joined_at) VALUES (?, ?, ?)',
      account.name,
      body.room,
      new Date().toISOString(),
    );
    return json({ ok: true, added: true });
  }

  /**
   * /auth/account/rooms/remove: delete one membership row, and only that row.
   *
   * The room, its messages and every other account's membership are untouched.
   * An unknown membership is not an error here — the Worker turns removed:false
   * into the 404 that route documents — so the object has one simple contract.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _accountRoomsRemove(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    const account = await this._accountIdentity(body.token);
    if (!account) return json({ ok: false });
    if (!isRoomId(body.room)) return fail('room must be 32 lowercase hex characters', 400);

    const existing = [...this.sql.exec(
      'SELECT 1 AS hit FROM account_rooms WHERE name = ? AND room = ?',
      account.name,
      body.room,
    )];
    this.sql.exec('DELETE FROM account_rooms WHERE name = ? AND room = ?', account.name, body.room);
    return json({ ok: true, removed: existing.length > 0 });
  }

  /**
   * /auth/account/rooms/member: is this room in the token's list, and whose list.
   *
   * The Worker needs one bit — whether the room is in this token's account list —
   * and it needs it next to the verified identity, so the membership answer and
   * the account it was asked for can never come from two different reads. The
   * name and admin flag are echoed for the same reason: the caller builds a room
   * session immediately afterwards.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _accountRoomsMember(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    const account = await this._accountIdentity(body.token);
    if (!account) return json({ ok: false });
    if (!isRoomId(body.room)) return fail('room must be 32 lowercase hex characters', 400);

    const rows = [...this.sql.exec(
      'SELECT 1 AS hit FROM account_rooms WHERE name = ? AND room = ?',
      account.name,
      body.room,
    )];
    return json({ ok: true, name: account.name, admin: account.admin, member: rows.length > 0 });
  }

  /**
   * /auth/account/throttle: count one account-entry attempt against fixed buckets.
   *
   * The Worker sends the policy (bucket key, limit, window) and this object
   * applies it. One object owns the counts, so two concurrent requests cannot
   * both read "9 of 10" and let the eleventh through — exactly the property a
   * rate limit needs. Buckets are self-expiring; every call sweeps the ones
   * whose window has passed, so the table stays small without a cron.
   *
   * The keys are opaque to this object (the Worker built them; an IP is only
   * ever a salted hash). Bounds are checked anyway so a bug in the caller
   * cannot turn the table into an unbounded write. A call with no valid bucket
   * is a caller bug, not a client one: it answers 400.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _accountThrottle(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    const buckets = Array.isArray(body.buckets) ? body.buckets : [];
    if (buckets.length === 0 || buckets.length > 8) return fail('buckets must be 1-8 entries', 400);

    const now = Date.now();
    this.sql.exec('DELETE FROM auth_throttle WHERE expires_ms < ?', now);

    let allowed = true;
    let retryAfterMs = 0;
    for (const bucket of buckets) {
      const key = bucket && typeof bucket.key === 'string' ? bucket.key : '';
      const limit = Number(bucket && bucket.limit);
      const windowMs = Number(bucket && bucket.windowMs);
      if (key === '' || key.length > 200) return fail('bucket key must be 1-200 characters', 400);
      if (!Number.isSafeInteger(limit) || limit <= 0 || limit > 10000) return fail('bucket limit out of range', 400);
      if (!Number.isSafeInteger(windowMs) || windowMs < 1000 || windowMs > 86400000) {
        return fail('bucket window out of range', 400);
      }

      const rows = [...this.sql.exec(
        'SELECT expires_ms, count FROM auth_throttle WHERE bucket = ?',
        key,
      )];
      const row = rows.length > 0 ? rows[0] : null;
      if (!row || Number(row.expires_ms) <= now) {
        // A fresh window: this attempt is the first one in it.
        this.sql.exec(
          'INSERT OR REPLACE INTO auth_throttle (bucket, expires_ms, count) VALUES (?, ?, 1)',
          key,
          now + windowMs,
        );
        continue;
      }
      const count = Number(row.count) + 1;
      this.sql.exec('UPDATE auth_throttle SET count = ? WHERE bucket = ?', count, key);
      if (count > limit) {
        allowed = false;
        const remaining = Number(row.expires_ms) - now;
        if (remaining > retryAfterMs) retryAfterMs = remaining;
      }
    }
    return json({ ok: true, allowed, retryAfterMs });
  }

  /**
   * /auth/account/issue: re-issue a token for a live account session.
   *
   * The admin page authenticates with an HttpOnly cookie, so it cannot read its
   * own token to put an Authorization header on the dashboard requests. This
   * route trades the cookie's token for a fresh one, and the Worker hands that
   * back to the page. The old session is not revoked: two browser tabs holding
   * the same cookie each get their own token, which is the same as logging in
   * twice. A bad or expired token answers {ok:false}, like every account check.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _issueAccountRoute(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    const account = await this._accountIdentity(body.token);
    if (!account) return json({ ok: false });
    const token = await this._issueAccountSession(account.name);
    return json({ ok: true, name: account.name, admin: account.admin, token });
  }

  /**
   * /auth/room/members: the members of one room, oldest join first.
   *
   * The membership table and the account flags live in this object, so one query
   * answers both. admin is LEFT JOINed from accounts: a membership row is written
   * while the account exists and accounts are never deleted, but a damaged row
   * must still answer rather than take the whole member list down. avatar is
   * joined from the same row, so the management dialog can draw avatars without
   * one profile request per member.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _roomMembers(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    if (!isRoomId(body.room)) return fail('room must be 32 lowercase hex characters', 400);
    const rows = [...this.sql.exec(
      'SELECT r.name, r.joined_at, a.admin, a.avatar FROM account_rooms r ' +
        'LEFT JOIN accounts a ON a.name = r.name WHERE r.room = ? ' +
        'ORDER BY r.joined_at ASC, r.name ASC',
      body.room,
    )];
    return json({
      ok: true,
      members: rows.map((row) => ({
        name: String(row.name),
        joinedAt: String(row.joined_at),
        admin: Number(row.admin) === 1,
        avatar: row.avatar != null && String(row.avatar) !== '' ? String(row.avatar) : null,
      })),
    });
  }

  /**
   * /auth/room/add-member: write one account's membership row for one room.
   *
   * The Worker has already checked that the caller may moderate the room and that
   * the room still exists; this object owns the account half. The target must be a
   * real account, adding it twice answers added:false (the same row is already
   * there, so a retry is harmless), and the target's own room-list cap is checked
   * before the insert — an owner must not be able to push somebody past the limit
   * their account is bound by. The answer echoes the account's stored
   * capitalisation, which is what the management dialog prints.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _roomAddMember(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    if (!isRoomId(body.room)) return fail('room must be 32 lowercase hex characters', 400);
    const name = accountNameOf(body.name);
    if (!name) return fail('name is required', 400);

    /* The admin account is seeded lazily on the first /auth/account/* request, so
       make sure it exists before looking anybody up: adding Cyanclay as a member
       must not answer 账号不存在 just because nothing else has woken the seeding
       yet. This is a no-op when the row is already there. */
    await this._ensureAdminAccount();

    const accounts = [...this.sql.exec('SELECT name FROM accounts WHERE name = ?', name)];
    if (accounts.length === 0) return json({ ok: false, error: '账号不存在，请确认昵称' });
    const targetName = String(accounts[0].name);

    const existing = [...this.sql.exec(
      'SELECT 1 AS hit FROM account_rooms WHERE name = ? AND room = ?',
      targetName,
      body.room,
    )];
    if (existing.length > 0) return json({ ok: true, added: false, name: targetName });

    const counts = [...this.sql.exec('SELECT COUNT(*) AS n FROM account_rooms WHERE name = ?', targetName)];
    const count = counts.length > 0 ? Number(counts[0].n) : 0;
    if (count >= MAX_ROOMS_PER_ACCOUNT) {
      return json({
        ok: false,
        error: '「' + targetName + '」的房间数量已达上限（' + MAX_ROOMS_PER_ACCOUNT + '），无法加入',
      });
    }
    this.sql.exec(
      'INSERT OR IGNORE INTO account_rooms (name, room, joined_at) VALUES (?, ?, ?)',
      targetName,
      body.room,
      new Date().toISOString(),
    );
    return json({ ok: true, added: true, name: targetName });
  }

  /**
   * /auth/room/remove-member: delete one membership row for one room.
   *
   * The Worker has already checked who may ask and has already refused removing
   * the owner by a non-admin. This route only has to answer whether a row was
   * there, so the caller can tell 404 from success. The name column is NOCASE,
   * so 'alice' removes 'Alice', the same account.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _roomRemoveMember(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    if (!isRoomId(body.room)) return fail('room must be 32 lowercase hex characters', 400);
    if (typeof body.name !== 'string' || body.name === '' || body.name.length > 200) {
      return fail('name is required', 400);
    }
    const existing = [...this.sql.exec(
      'SELECT 1 AS hit FROM account_rooms WHERE name = ? AND room = ?',
      body.name,
      body.room,
    )];
    this.sql.exec('DELETE FROM account_rooms WHERE name = ? AND room = ?', body.name, body.room);
    return json({ ok: true, removed: existing.length > 0 });
  }

  /**
   * /auth/room/purge: delete every membership row for one room.
   *
   * Used when a room is dissolved. The rows belong to the room, not to any one
   * account, so this is the only place that removes a room from many lists at
   * once; the returned count tells the Worker how many lists were cleaned.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _roomPurge(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    if (!isRoomId(body.room)) return fail('room must be 32 lowercase hex characters', 400);
    const counts = [...this.sql.exec('SELECT COUNT(*) AS n FROM account_rooms WHERE room = ?', body.room)];
    const removed = counts.length > 0 ? Number(counts[0].n) : 0;
    this.sql.exec('DELETE FROM account_rooms WHERE room = ?', body.room);
    return json({ ok: true, removed });
  }

  /**
   * The room's private dashboard routes, called only by the Worker.
   *
   * /internal/* is not under /api, so the public route table has no way to
   * forward one, and the object has no public address of its own. The Worker
   * checks the account and the admin flag before it calls any of these, so the
   * room route itself needs no identity header.
   *
   * @param {Request} request
   * @param {URL} url
   * @returns {Promise<Response>}
   */
  async _internal(request, url) {
    if (url.pathname === '/internal/stats') {
      if (request.method !== 'GET') return fail('method not allowed', 405);
      return this._internalStats();
    }
    if (url.pathname === '/internal/clear') {
      if (request.method !== 'POST') return fail('method not allowed', 405);
      return this._internalClear();
    }
    if (url.pathname === '/internal/recent') {
      if (request.method !== 'GET') return fail('method not allowed', 405);
      return this._internalRecent(url);
    }
    if (url.pathname === '/internal/join') {
      if (request.method !== 'POST') return fail('method not allowed', 405);
      return await this._internalJoin(request);
    }
    if (url.pathname === '/internal/announcement') {
      if (request.method !== 'POST') return fail('method not allowed', 405);
      return await this._internalAnnouncement(request);
    }
    if (url.pathname === '/internal/revoke') {
      if (request.method !== 'POST') return fail('method not allowed', 405);
      return await this._internalRevoke(request);
    }
    if (url.pathname === '/internal/dissolve') {
      if (request.method !== 'POST') return fail('method not allowed', 405);
      return this._internalDissolve();
    }
    return fail('unknown endpoint', 404);
  }

  /**
   * The index object's private routes, called only by the Worker.
   *
   * The same class serves a room and the index; these paths are dialled only on
   * the instance named 'index'. The index is a plain table rather than one
   * object per room, so the dashboard can read the whole list from one place.
   *
   * @param {Request} request
   * @param {URL} url
   * @returns {Promise<Response>}
   */
  async _index(request, url) {
    if (url.pathname === '/index/seen') {
      if (request.method !== 'POST') return fail('method not allowed', 405);
      return await this._indexSeen(request);
    }
    if (url.pathname === '/index/dm-ensure') {
      if (request.method !== 'POST') return fail('method not allowed', 405);
      return await this._indexEnsureDm(request);
    }
    if (url.pathname === '/index/activity') {
      if (request.method !== 'POST') return fail('method not allowed', 405);
      return await this._indexActivity(request);
    }
    if (url.pathname === '/index/reserve') {
      if (request.method !== 'POST') return fail('method not allowed', 405);
      return await this._indexReserve(request);
    }
    if (url.pathname === '/index/password') {
      if (request.method !== 'POST') return fail('method not allowed', 405);
      return await this._indexPassword(request);
    }
    if (url.pathname === '/index/disown') {
      if (request.method !== 'POST') return fail('method not allowed', 405);
      return await this._indexDisown(request);
    }
    if (url.pathname === '/index/rooms') {
      if (request.method !== 'GET') return fail('method not allowed', 405);
      return this._indexRooms();
    }
    if (url.pathname === '/index/get') {
      if (request.method !== 'GET') return fail('method not allowed', 405);
      return this._indexGet(url);
    }
    if (url.pathname === '/index/find-title') {
      if (request.method !== 'POST') return fail('method not allowed', 405);
      return await this._indexFindTitle(request);
    }
    if (url.pathname === '/index/find-group-no') {
      if (request.method !== 'POST') return fail('method not allowed', 405);
      return await this._indexFindGroupNo(request);
    }
    if (url.pathname === '/index/announcement') {
      if (request.method !== 'POST') return fail('method not allowed', 405);
      return await this._indexAnnouncement(request);
    }
    if (url.pathname === '/index/remove') {
      if (request.method !== 'POST') return fail('method not allowed', 405);
      return await this._indexRemove(request);
    }
    if (url.pathname === '/index/rename') {
      if (request.method !== 'POST') return fail('method not allowed', 405);
      return await this._indexRename(request);
    }
    if (url.pathname === '/index/join-mode') {
      if (request.method !== 'POST') return fail('method not allowed', 405);
      return await this._indexJoinMode(request);
    }
    if (url.pathname === '/index/join-request/add') {
      if (request.method !== 'POST') return fail('method not allowed', 405);
      return await this._indexJoinRequestAdd(request);
    }
    if (url.pathname === '/index/join-request/decide') {
      if (request.method !== 'POST') return fail('method not allowed', 405);
      return await this._indexJoinRequestDecide(request);
    }
    if (url.pathname === '/index/join-request/cancel') {
      if (request.method !== 'POST') return fail('method not allowed', 405);
      return await this._indexJoinRequestCancel(request);
    }
    if (url.pathname === '/index/join-requests') {
      if (request.method !== 'POST') return fail('method not allowed', 405);
      return await this._indexJoinRequests(request);
    }
    if (url.pathname === '/index/join-status') {
      if (request.method !== 'POST') return fail('method not allowed', 405);
      return await this._indexJoinStatus(request);
    }
    if (url.pathname === '/index/files/reserve') {
      if (request.method !== 'POST') return fail('method not allowed', 405);
      return await this._indexFilesReserve(request);
    }
    if (url.pathname === '/index/files/commit') {
      if (request.method !== 'POST') return fail('method not allowed', 405);
      return await this._indexFilesCommit(request);
    }
    if (url.pathname === '/index/files/rollback') {
      if (request.method !== 'POST') return fail('method not allowed', 405);
      return await this._indexFilesRollback(request);
    }
    if (url.pathname === '/index/files/release') {
      if (request.method !== 'POST') return fail('method not allowed', 405);
      return await this._indexFilesRelease(request);
    }
    if (url.pathname === '/index/files/download') {
      if (request.method !== 'POST') return fail('method not allowed', 405);
      return await this._indexFilesDownload(request);
    }
    if (url.pathname === '/index/files/delete') {
      if (request.method !== 'POST') return fail('method not allowed', 405);
      return await this._indexFilesDelete(request);
    }
    if (url.pathname === '/index/files/room-files') {
      if (request.method !== 'POST') return fail('method not allowed', 405);
      return await this._indexFilesRoomFiles(request);
    }
    if (url.pathname === '/index/files/stats') {
      if (request.method !== 'POST') return fail('method not allowed', 405);
      return await this._indexFilesStats(request);
    }
    if (url.pathname === '/index/files/mpu-init') {
      if (request.method !== 'POST') return fail('method not allowed', 405);
      return await this._indexFilesMpuInit(request);
    }
    if (url.pathname === '/index/files/mpu-part-reserve') {
      if (request.method !== 'POST') return fail('method not allowed', 405);
      return await this._indexFilesMpuPartReserve(request);
    }
    if (url.pathname === '/index/files/mpu-part-commit') {
      if (request.method !== 'POST') return fail('method not allowed', 405);
      return await this._indexFilesMpuPartCommit(request);
    }
    if (url.pathname === '/index/files/mpu-parts') {
      if (request.method !== 'POST') return fail('method not allowed', 405);
      return await this._indexFilesMpuParts(request);
    }
    if (url.pathname === '/index/files/mpu-complete') {
      if (request.method !== 'POST') return fail('method not allowed', 405);
      return await this._indexFilesMpuComplete(request);
    }
    if (url.pathname === '/index/files/mpu-abort') {
      if (request.method !== 'POST') return fail('method not allowed', 405);
      return await this._indexFilesMpuAbort(request);
    }
    if (url.pathname === '/index/files/mpu-abort-room') {
      if (request.method !== 'POST') return fail('method not allowed', 405);
      return await this._indexFilesMpuAbortRoom(request);
    }
    if (url.pathname === '/index/files/mpu-lookup') {
      if (request.method !== 'POST') return fail('method not allowed', 405);
      return await this._indexFilesMpuLookup(request);
    }
    if (url.pathname === '/index/files/mpu-stale') {
      if (request.method !== 'POST') return fail('method not allowed', 405);
      return await this._indexFilesMpuStale(request);
    }
    if (url.pathname === '/index/files/roll-evict') {
      if (request.method !== 'POST') return fail('method not allowed', 405);
      return await this._indexFilesRollEvict(request);
    }
    if (url.pathname === '/index/files/roll-evict-commit') {
      if (request.method !== 'POST') return fail('method not allowed', 405);
      return await this._indexFilesRollEvictCommit(request);
    }
    return fail('unknown endpoint', 404);
  }

  /**
   * /index/dm-ensure: register one direct-message room, idempotently.
   *
   * The id is derived by the Worker from the two accounts' immutable uids, and
   * the Worker has already verified both accounts through the auth object. This
   * route only owns the index row: a direct room gets no title, creator, join
   * mode or password, because none of the public room surfaces may find it.
   * Repeating the same pair is the normal reopen path and returns the existing
   * row; reusing the id for different participants or for a group is refused.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _indexEnsureDm(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    if (!isRoomId(body.room)) return fail('room must be 32 lowercase hex characters', 400);
    const a = accountNameOf(body.a);
    const b = accountNameOf(body.b);
    if (!a || !b || sameName(a, b)) {
      return json({ ok: false, code: 'bad_pair', error: '私聊双方无效' });
    }
    const rows = [...this.sql.exec(
      'SELECT room, kind, dm_a, dm_b, created_at, last_seen, last_activity, title, creator, reserved, ' +
        "join_mode, join_hash FROM rooms WHERE room = ?",
      body.room,
    )];
    if (rows.length > 0) {
      const row = rows[0];
      const samePair =
        (sameName(row.dm_a, a) && sameName(row.dm_b, b)) ||
        (sameName(row.dm_a, b) && sameName(row.dm_b, a));
      if (String(row.kind) !== 'dm' || !samePair) {
        return json({ ok: false, code: 'conflict', error: '私聊房间冲突' });
      }
      return json({
        ok: true,
        created: false,
        room: {
          room: String(row.room),
          kind: 'dm',
          dmA: String(row.dm_a),
          dmB: String(row.dm_b),
          createdAt: String(row.created_at),
          lastSeen: String(row.last_seen),
          lastActivity: row.last_activity != null ? String(row.last_activity) : null,
          title: null,
          creator: null,
          reserved: false,
          joinMode: 'free',
          joinHash: null,
        },
      });
    }
    const at = new Date().toISOString();
    this.sql.exec(
      'INSERT INTO rooms (room, created_at, last_seen, last_activity, title, creator, reserved, ' +
        "join_mode, join_hash, kind, dm_a, dm_b) VALUES (?, ?, ?, NULL, NULL, NULL, 0, 'free', NULL, 'dm', ?, ?)",
      body.room,
      at,
      at,
      a,
      b,
    );
    return json({
      ok: true,
      created: true,
      room: {
        room: body.room,
        kind: 'dm',
        dmA: a,
        dmB: b,
        createdAt: at,
        lastSeen: at,
        lastActivity: null,
        title: null,
        creator: null,
        reserved: false,
        joinMode: 'free',
        joinHash: null,
      },
    });
  }

  /** The next unused group number; callers serialise through this object. */
  _nextGroupNo() {
    const rows = [...this.sql.exec(
      'SELECT COALESCE(MAX(group_no), ?) AS n FROM rooms',
      FIRST_GROUP_NO - 1,
    )];
    const current = rows.length > 0 ? Number(rows[0].n) : FIRST_GROUP_NO - 1;
    const safe = Number.isSafeInteger(current) && current >= FIRST_GROUP_NO - 1 ? current : FIRST_GROUP_NO - 1;
    return safe + 1;
  }

  /**
   * /index/seen: note that a room was opened, and record its name if it is new.
   *
   * One upsert does both halves: the first open inserts created_at, last_seen,
   * the title and the creator, every later open only refreshes last_seen, so
   * created_at means "first opened" and never changes. title and creator are
   * filled only when the stored value is still missing: a late open by an old
   * client sends neither, and it must not erase a name somebody has already
   * given the room. The Worker calls this through the object binding, which
   * wakes a hibernating index instead of assuming it is awake.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _indexSeen(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    if (!isRoomId(body.room)) return fail('room must be 32 lowercase hex characters', 400);
    const at = typeof body.at === 'string' && !Number.isNaN(Date.parse(body.at))
      ? body.at
      : new Date().toISOString();
    // The Worker validates and trims a title before sending it; this is the
    // object's own defensive bound, because the store must never hold a value
    // that could not have come through the API.
    const title = typeof body.title === 'string' && body.title.trim() !== ''
      ? body.title.trim().slice(0, MAX_TITLE_LENGTH)
      : null;
    const creator = typeof body.creator === 'string' && body.creator.trim() !== ''
      ? body.creator.trim()
      : null;
    /* Room names are no longer unique: a group is identified by its number, so
       several groups may share a display name. The old clash check deliberately
       moved to the join path, which asks for a group number when needed. */
    const existingRows = [...this.sql.exec(
      'SELECT title, kind, group_no FROM rooms WHERE room = ?',
      body.room,
    )];
    if (existingRows.length > 0 && String(existingRows[0].kind) === 'dm') {
      /* Opening a direct room still updates its dashboard-internal last_seen,
         but the open bookkeeping must never give it a title or creator. */
      this.sql.exec('UPDATE rooms SET last_seen = ? WHERE room = ?', at, body.room);
      return json({ ok: true, direct: true, groupNo: null });
    }
    const existingGroupNo =
      existingRows.length > 0 && existingRows[0].group_no != null
        ? Number(existingRows[0].group_no)
        : null;
    const groupNo = existingGroupNo !== null && Number.isSafeInteger(existingGroupNo)
      ? existingGroupNo
      : this._nextGroupNo();
    /* Ordinary names may repeat now, but BIG群 is still a singleton because the
       deployment auto-adds every account to it. Keep that title unique at the
       same serialized write point that previously enforced all names, so two
       concurrent first list reads cannot create two BIG群 rows. */
    if (title !== null && title.toLowerCase() === BIG_ROOM_TITLE.toLowerCase()) {
      const reservedClash = [...this.sql.exec(
        "SELECT room FROM rooms WHERE title = ? COLLATE NOCASE AND room <> ? AND kind <> 'dm' LIMIT 1",
        title,
        body.room,
      )];
      if (reservedClash.length > 0) {
        return json({ ok: false, error: '系统群「BIG群」已存在' });
      }
    }
    this.sql.exec(
      'INSERT INTO rooms (room, created_at, last_seen, last_activity, title, creator, join_mode, join_hash, group_no) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
        'ON CONFLICT(room) DO UPDATE SET last_seen = excluded.last_seen, ' +
        "title = CASE WHEN (title IS NULL OR title = '') AND excluded.title IS NOT NULL " +
        'THEN excluded.title ELSE title END, ' +
        "creator = CASE WHEN (creator IS NULL OR creator = '') AND excluded.creator IS NOT NULL " +
        'THEN excluded.creator ELSE creator END',
      body.room,
      at,
      at,
      null,
      title,
      creator,
      body.joinMode === 'approval' ? 'approval' : 'free',
      typeof body.joinHash === 'string' && body.joinHash !== '' ? body.joinHash.slice(0, 200) : null,
      groupNo,
    );
    if (existingRows.length > 0 && existingGroupNo === null) {
      this.sql.exec('UPDATE rooms SET group_no = ? WHERE room = ?', groupNo, body.room);
    }
    // A brand-new room row means a fresh room (the same password can create a
    // new room after a dissolve); stale requests from the old room id must not
    // apply to it.
    if (existingRows.length === 0) {
      this.sql.exec('DELETE FROM join_requests WHERE room = ?', body.room);
    }
    return json({ ok: true, groupNo });
  }

  /**
   * /index/activity: note the room's last message/file time.
   *
   * This is the only writer of the sidebar time. Opens, joins, renames,
   * membership and join-mode changes leave it alone. A later timestamp wins; an
   * out-of-order or duplicate note never moves the time backwards.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _indexActivity(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    if (!isRoomId(body.room)) return fail('room must be 32 lowercase hex characters', 400);
    const exact = body.set === true;
    const supplied = typeof body.at === 'string' && !Number.isNaN(Date.parse(body.at))
      ? body.at
      : null;
    if (exact) {
      this.sql.exec('UPDATE rooms SET last_activity = ? WHERE room = ?', supplied, body.room);
      return json({ ok: true });
    }
    const at = supplied || new Date().toISOString();
    this.sql.exec(
      'UPDATE rooms SET last_activity = CASE WHEN last_activity IS NULL OR last_activity < ? ' +
        'THEN ? ELSE last_activity END WHERE room = ?',
      at,
      at,
      body.room,
    );
    return json({ ok: true });
  }

  /**
   * /index/reserve: mark one room as owned by the deployment (BIG群).
   *
   * The flag is what keeps the group out of the "leave/rename/delete" routes
   * no matter which account asks; it is set only by ensureBigRoom's internal
   * call, and it survives the room's title lookup.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _indexReserve(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    if (!isRoomId(body.room)) return fail('room must be 32 lowercase hex characters', 400);
    this.sql.exec('UPDATE rooms SET reserved = 1 WHERE room = ?', body.room);
    return json({ ok: true });
  }

  /**
   * /index/password: replace one room's join verifier.
   *
   * The owner/admin route computes the verifier from the new password; the index
   * stores only it, exactly as it does for a freshly created room. The room's id,
   * title, memberships and sessions are untouched: only the password used by the
   * next join changes. Reserved rooms (BIG群) keep their random, unknown
   * password: nobody may turn them into a joinable room under a known key.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _indexPassword(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    if (!isRoomId(body.room)) return fail('room must be 32 lowercase hex characters', 400);
    if (typeof body.joinHash !== 'string' || !/^[0-9a-f]{64}$/.test(body.joinHash)) {
      return fail('joinHash must be 64 lowercase hex characters', 400);
    }
    const rows = [...this.sql.exec('SELECT reserved, kind FROM rooms WHERE room = ?', body.room)];
    if (rows.length === 0) return json({ ok: true, updated: false });
    if (String(rows[0].kind) === 'dm') {
      return json({ ok: false, error: '私聊不支持修改密码' });
    }
    if (Number(rows[0].reserved) === 1) {
      return json({ ok: false, error: '系统群「BIG群」不能修改密码' });
    }
    this.sql.exec('UPDATE rooms SET join_hash = ? WHERE room = ?', body.joinHash, body.room);
    return json({ ok: true, updated: true });
  }

  /**
   * /index/disown: clear one account's creator name from every room it owns.
   *
   * Account cancellation deletes the account row. Room ownership is stored as
   * the creator's name, so without this a later account registering the same
   * freed name would inherit every room the old account had created. Clearing
   * the creator leaves those rooms ownerless (a global admin can still manage
   * them) and makes name reuse harmless.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _indexDisown(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    const name = accountNameOf(body.name);
    if (!name) return fail('name is required', 400);
    const rows = [...this.sql.exec(
      'SELECT room FROM rooms WHERE creator = ? COLLATE NOCASE',
      name,
    )];
    this.sql.exec('UPDATE rooms SET creator = NULL WHERE creator = ? COLLATE NOCASE', name);
    return json({ ok: true, rooms: rows.map((row) => String(row.room)) });
  }

  /**
   * Map one index row to the shape the Worker consumes.
   *
   * Includes both the group metadata (stable group number, announcement) and
   * the direct-message pair fields. Direct rows have no group number; callers
   * that expose group data to people must filter kind first.
   *
   * @param {Record<string, any>} row
   * @returns {object}
   */
  _indexRoomRow(row) {
    return {
      room: String(row.room),
      createdAt: String(row.created_at),
      lastSeen: String(row.last_seen),
      lastActivity: row.last_activity != null ? String(row.last_activity) : null,
      title: row.title != null ? String(row.title) : null,
      creator: row.creator != null ? String(row.creator) : null,
      reserved: Number(row.reserved) === 1,
      joinMode: row.join_mode === 'approval' ? 'approval' : 'free',
      joinHash: row.join_hash != null ? String(row.join_hash) : null,
      kind: String(row.kind) === 'dm' ? 'dm' : 'group',
      dmA: row.dm_a != null ? String(row.dm_a) : null,
      dmB: row.dm_b != null ? String(row.dm_b) : null,
      groupNo: row.group_no != null && Number.isFinite(Number(row.group_no))
        ? Number(row.group_no)
        : null,
      announcement: row.announcement != null ? String(row.announcement) : '',
      announcementUpdatedAt: row.announcement_updated_at != null
        ? String(row.announcement_updated_at)
        : null,
      announcementUpdatedBy: row.announcement_updated_by != null
        ? String(row.announcement_updated_by)
        : null,
    };
  }

  /**
   * /index/rooms: every indexed room, last message/file time first.
   *
   * The Worker fans out for counts after this; the index holds no message
   * state, so this is only the membership list, its two timestamps and the
   * title/creator the sidebar and the dashboard show. title and creator are null
   * for a room that has never been named, which is a real answer, not a missing
   * field: a legacy room keeps its place in the list.
   *
   * @returns {Response}
   */
  _indexRooms() {
    const rows = [...this.sql.exec(
      'SELECT r.room, r.created_at, r.last_seen, r.last_activity, r.title, r.creator, r.reserved, ' +
        'r.kind, r.dm_a, r.dm_b, r.join_mode, r.join_hash, r.group_no, ' +
        'r.announcement, r.announcement_updated_at, r.announcement_updated_by, ' +
        '(SELECT COUNT(*) FROM join_requests j WHERE j.room = r.room AND j.state = \'pending\') AS pending ' +
        'FROM rooms r ORDER BY r.last_activity DESC, r.room ASC',
    )];
    return json({
      ok: true,
      rooms: rows.map((row) => ({
        ...this._indexRoomRow(row),
        pending: Number(row.pending) || 0,
      })),
    });
  }

  /**
   * /index/get?room=<room>: one index row, or room:null when it is unknown.
   *
   * The Worker needs "not indexed" and "read failed" to stay different — the
   * first is a 404 for a room that was deleted by an admin, the second a 500 —
   * so an absent row is a successful answer carrying null rather than an error.
   *
   * @param {URL} url
   * @returns {Response}
   */
  _indexGet(url) {
    const room = url.searchParams.get('room');
    if (!isRoomId(room)) return fail('room must be 32 lowercase hex characters', 400);
    const rows = [...this.sql.exec(
      'SELECT room, created_at, last_seen, last_activity, title, creator, reserved, join_mode, join_hash, ' +
        'kind, dm_a, dm_b, group_no, announcement, announcement_updated_at, announcement_updated_by ' +
        'FROM rooms WHERE room = ?',
      room,
    )];
    if (rows.length === 0) return json({ ok: true, room: null });
    return json({
      ok: true,
      room: this._indexRoomRow(rows[0]),
    });
  }

  /**
   * /index/find-title: every group with this display name.
   *
   * Room names are no longer unique. A caller gets all matches (oldest first)
   * and can tell a unique name from an ambiguous one before asking for a group
   * number. `room` stays as the first match for older callers; new callers use
   * `rooms`. Direct rooms are never included, regardless of what a client asks.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _indexFindTitle(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (title === '' || title.length > MAX_TITLE_LENGTH) {
      return json({ ok: true, room: null, rooms: [] });
    }
    const rows = [...this.sql.exec(
      'SELECT room, created_at, last_seen, last_activity, title, creator, reserved, join_mode, join_hash, ' +
        'kind, dm_a, dm_b, group_no, announcement, announcement_updated_at, announcement_updated_by ' +
        "FROM rooms WHERE title = ? COLLATE NOCASE AND kind <> 'dm' ORDER BY created_at ASC LIMIT 200",
      title,
    )];
    const rooms = rows.map((row) => this._indexRoomRow(row));
    return json({ ok: true, room: rooms[0] || null, rooms });
  }

  /**
   * /index/find-group-no: the one group with this number.
   *
   * Group numbers are unique across groups; a direct room never has one and is
   * explicitly excluded, so this lookup can never reveal a private chat.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _indexFindGroupNo(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    const raw = body.groupNo;
    const valid = typeof raw === 'number'
      ? Number.isSafeInteger(raw) && raw > 0
      : typeof raw === 'string' && /^\d{1,10}$/.test(raw.trim());
    if (!valid) return fail('groupNo must be a positive integer', 400);
    const groupNo = typeof raw === 'number' ? raw : Number(raw.trim());
    const rows = [...this.sql.exec(
      'SELECT room, created_at, last_seen, last_activity, title, creator, reserved, join_mode, join_hash, ' +
        'kind, dm_a, dm_b, group_no, announcement, announcement_updated_at, announcement_updated_by ' +
        "FROM rooms WHERE group_no = ? AND kind <> 'dm' LIMIT 1",
      groupNo,
    )];
    return json({
      ok: true,
      room: rows.length > 0 ? this._indexRoomRow(rows[0]) : null,
    });
  }

  /**
   * /index/announcement: replace or clear one group's announcement.
   *
   * The Worker has already checked that the room token belongs to a moderator
   * and is not a direct room. This route is the single writer, so the text and
   * its last-editor metadata are always updated together. An empty string
   * clears the announcement without deleting the room.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _indexAnnouncement(request) {
    const body = await readJsonBodyCapped(request, MAX_ANNOUNCEMENT_BODY_BYTES);
    if (!body) return fail('body must be a JSON object', 400);
    if (!isRoomId(body.room)) return fail('room must be 32 lowercase hex characters', 400);
    const checked = checkedAnnouncement(body.announcement);
    if (checked.error) return json({ ok: false, error: checked.error });
    const rows = [...this.sql.exec('SELECT kind FROM rooms WHERE room = ?', body.room)];
    if (rows.length === 0) return json({ ok: true, updated: false });
    if (String(rows[0].kind) === 'dm') {
      return json({ ok: false, error: '私聊不支持群公告' });
    }
    const by = accountNameOf(body.updatedBy) || '';
    const at = new Date().toISOString();
    this.sql.exec(
      'UPDATE rooms SET announcement = ?, announcement_updated_at = ?, announcement_updated_by = ? WHERE room = ?',
      checked.announcement === '' ? null : checked.announcement,
      checked.announcement === '' ? null : at,
      checked.announcement === '' ? null : by,
      body.room,
    );
    return json({
      ok: true,
      updated: true,
      announcement: checked.announcement,
      announcementUpdatedAt: checked.announcement === '' ? null : at,
      announcementUpdatedBy: checked.announcement === '' ? null : by,
    });
  }

  /**
   * /index/remove: forget one room.
   *
   * Only the row goes. The room's Durable Object is left where it is, with an
   * empty log after the clear the Worker performs first; nothing here can
   * destroy an object, and its name is derived from a password the server does
   * not know. If the same password is opened again, /index/seen inserts a new
   * row and the room starts empty.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _indexRemove(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    if (!isRoomId(body.room)) return fail('room must be 32 lowercase hex characters', 400);
    /* BIG群 is permanent: removing its index row would dissolve the only group
       every account is supposed to be in. The Worker refuses earlier with a
       friendlier message; this is the last line of defence. */
    const rows = [...this.sql.exec('SELECT reserved, kind FROM rooms WHERE room = ?', body.room)];
    if (rows.length > 0 && String(rows[0].kind) === 'dm') {
      return json({ ok: false, error: '私聊不能删除' });
    }
    if (rows.length > 0 && Number(rows[0].reserved) === 1) {
      return json({ ok: false, error: '系统群「BIG群」不能删除' });
    }
    this.sql.exec('DELETE FROM rooms WHERE room = ?', body.room);
    // The room id is derived from its password, so a later room with the same
    // password reuses this id: old applications must not leak into it.
    this.sql.exec('DELETE FROM join_requests WHERE room = ?', body.room);
    return json({ ok: true });
  }

  /**
   * /index/rename: set one room's display name.
   *
   * A rename changes only the index row, never the room id, so every membership
   * and every session keeps pointing at the same room; the new name shows up in
   * every member's list on the next refresh. updated:false means the row is gone
   * — the caller turns that into its 404 — which is different from a bad title,
   * refused with its own 400. The title rules are the API's creation rules with
   * the empty string refused.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _indexRename(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    if (!isRoomId(body.room)) return fail('room must be 32 lowercase hex characters', 400);
    const checked = checkedRoomTitle(body.title);
    if (checked.error || checked.title === '') {
      return fail('room title must be 1-' + MAX_TITLE_LENGTH + ' characters', 400);
    }
    const existing = [...this.sql.exec('SELECT reserved, kind FROM rooms WHERE room = ?', body.room)];
    if (existing.length === 0) return json({ ok: true, updated: false });
    if (String(existing[0].kind) === 'dm') {
      return json({ ok: false, error: '私聊不能改名' });
    }
    /* BIG群 is the deployment's group: its name is part of the feature and every
       member finds it by that name, so even its owner/admin cannot rename it. */
    if (Number(existing[0].reserved) === 1) {
      return json({ ok: false, error: '系统群「BIG群」不能改名' });
    }
    if (checked.title.toLowerCase() === BIG_ROOM_TITLE.toLowerCase()) {
      return json({ ok: false, error: '「BIG群」是系统保留名称，不能使用' });
    }
    /* Names are no longer identity: several groups may share one, and the
       stable group number is what keeps them apart. */
    this.sql.exec('UPDATE rooms SET title = ? WHERE room = ?', checked.title, body.room);
    return json({ ok: true, updated: true });
  }

  // -------------------------------------------------------------------------
  // Join modes and approval requests (index instance only)
  // -------------------------------------------------------------------------

  /**
   * /index/join-mode: read or set one room's join mode.
   *
   * POST { room, mode } sets it; mode must be 'free' or 'approval'. The
   * Worker checks that the caller may manage the room before calling this; the
   * index object only owns the value.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _indexJoinMode(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    if (!isRoomId(body.room)) return fail('room must be 32 lowercase hex characters', 400);
    if (body.mode !== 'free' && body.mode !== 'approval') return fail('加入方式不正确', 400);
    const before = [...this.sql.exec('SELECT join_mode, kind FROM rooms WHERE room = ?', body.room)];
    if (before.length > 0 && String(before[0].kind) === 'dm') {
      return json({ ok: false, error: '私聊不支持修改加入方式' });
    }
    this.sql.exec('UPDATE rooms SET join_mode = ? WHERE room = ?', body.mode, body.room);
    if (before.length === 0) return json({ ok: true, updated: false, joinMode: 'free' });
    return json({ ok: true, updated: true, joinMode: body.mode === 'approval' ? 'approval' : 'free' });
  }

  /** Map one join_requests row to the public shape. */
  _joinRequestOf(row) {
    return {
      id: String(row.id),
      name: String(row.name),
      state: String(row.state),
      requestedAt: String(row.requested_at),
      decidedAt: row.decided_at != null ? String(row.decided_at) : null,
      decidedBy: row.decided_by != null ? String(row.decided_by) : null,
    };
  }

  /**
   * /index/join-request/add: record one pending application.
   *
   * Idempotent for a duplicate live request: the existing pending row is
   * returned rather than a second row inserted (the partial unique index also
   * refuses it). The room must still exist.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _indexJoinRequestAdd(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    if (!isRoomId(body.room)) return fail('room must be 32 lowercase hex characters', 400);
    const name = accountNameOf(body.name);
    if (!name) return fail('name is required', 400);
    const roomRows = [...this.sql.exec('SELECT join_mode, kind FROM rooms WHERE room = ?', body.room)];
    if (roomRows.length === 0) return json({ ok: false, code: 'room_missing' });
    if (String(roomRows[0].kind) === 'dm') return json({ ok: false, code: 'dm_room' });
    const existing = [...this.sql.exec(
      "SELECT * FROM join_requests WHERE room = ? AND name = ? AND state = 'pending'",
      body.room,
      name,
    )];
    if (existing.length > 0) return json({ ok: true, duplicate: true, request: this._joinRequestOf(existing[0]) });
    const at = new Date().toISOString();
    const id = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : String(Date.now()) + Math.random().toString(16).slice(2);
    this.sql.exec(
      "INSERT INTO join_requests (id, room, name, state, requested_at) VALUES (?, ?, ?, 'pending', ?)",
      id,
      body.room,
      name,
      at,
    );
    const rows = [...this.sql.exec('SELECT * FROM join_requests WHERE id = ?', id)];
    return json({ ok: true, duplicate: false, request: this._joinRequestOf(rows[0]) });
  }

  /** /index/join-requests: pending applications for one room (or all states). */
  async _indexJoinRequests(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    if (!isRoomId(body.room)) return fail('room must be 32 lowercase hex characters', 400);
    const all = body.all === true;
    const rows = all
      ? [...this.sql.exec(
        'SELECT * FROM join_requests WHERE room = ? ORDER BY requested_at DESC, name ASC LIMIT 200',
        body.room,
      )]
      : [...this.sql.exec(
        "SELECT * FROM join_requests WHERE room = ? AND state = 'pending' ORDER BY requested_at ASC, name ASC LIMIT 200",
        body.room,
      )];
    return json({ ok: true, requests: rows.map((row) => this._joinRequestOf(row)) });
  }

  /**
   * /index/join-request/decide: settle one pending application atomically.
   *
   * The conditional UPDATE is the whole concurrency control: two moderators who
   * click at the same time produce one changed row and one `already` answer, so
   * the approval can never add a second membership.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _indexJoinRequestDecide(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    if (!isRoomId(body.room)) return fail('room must be 32 lowercase hex characters', 400);
    const name = accountNameOf(body.name);
    if (!name) return fail('name is required', 400);
    if (typeof body.approve !== 'boolean') return fail('approve must be a boolean', 400);
    const state = body.approve ? 'approved' : 'rejected';
    const decidedBy = accountNameOf(body.decidedBy) || '';
    const at = new Date().toISOString();
    this.sql.exec(
      "UPDATE join_requests SET state = ?, decided_at = ?, decided_by = ? " +
        "WHERE room = ? AND name = ? AND state = 'pending'",
      state,
      at,
      decidedBy,
      body.room,
      name,
    );
    const rows = [...this.sql.exec(
      'SELECT * FROM join_requests WHERE room = ? AND name = ? ORDER BY requested_at DESC, rowid DESC LIMIT 1',
      body.room,
      name,
    )];
    if (rows.length === 0) return json({ ok: false, code: 'not_found' });
    const row = rows[0];
    if (String(row.state) !== state || String(row.decided_at || '') !== at) {
      return json({ ok: false, code: 'already', request: this._joinRequestOf(row) });
    }
    return json({ ok: true, request: this._joinRequestOf(row) });
  }

  /** /index/join-request/cancel: drop the caller's own pending application. */
  async _indexJoinRequestCancel(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    if (!isRoomId(body.room)) return fail('room must be 32 lowercase hex characters', 400);
    const name = accountNameOf(body.name);
    if (!name) return fail('name is required', 400);
    this.sql.exec("DELETE FROM join_requests WHERE room = ? AND name = ? AND state = 'pending'", body.room, name);
    return json({ ok: true });
  }

  /** /index/join-status: the newest application of one account for one room. */
  async _indexJoinStatus(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    if (!isRoomId(body.room)) return fail('room must be 32 lowercase hex characters', 400);
    const name = accountNameOf(body.name);
    if (!name) return fail('name is required', 400);
    const roomRows = [...this.sql.exec('SELECT join_mode FROM rooms WHERE room = ?', body.room)];
    const requests = [...this.sql.exec(
      'SELECT * FROM join_requests WHERE room = ? AND name = ? ORDER BY requested_at DESC, rowid DESC LIMIT 1',
      body.room,
      name,
    )];
    return json({
      ok: true,
      roomExists: roomRows.length > 0,
      joinMode: roomRows.length > 0 && String(roomRows[0].join_mode) === 'approval' ? 'approval' : 'free',
      request: requests.length > 0 ? this._joinRequestOf(requests[0]) : null,
    });
  }

  // -------------------------------------------------------------------------
  // R2 file index and quota ledger (index instance only)
  // -------------------------------------------------------------------------

  /**
   * Roll the operation counters over when the UTC month changes.
   *
   * Class A/B operations are billed per calendar month, so the counters reset at
   * a month boundary. Storage is a monthly average and the guard tracks reserved
   * bytes continuously, so storage_bytes survives the rollover untouched. The
   * UPDATE is idempotent: after the first call of a new month the WHERE matches
   * nothing.
   *
   * @returns {string} the current UTC month
   */
  _fileRollover() {
    const month = currentUtcMonth();
    this.sql.exec(
      'UPDATE file_usage SET month = ?, class_a = 0, class_b = 0, upload_paused = 0, upload_paused_reason = \'\' ' +
        'WHERE id = 1 AND month IS NOT ?',
      month,
      month,
    );
    /* Normalise a pause left by an older build that paused on storage: storage
       is now managed by eviction, so only a Class A refusal may keep uploads
       paused. */
    this._fileRefreshUploadsPause();
    return month;
  }

  /**
   * Mark long-pending reservations as orphaned, keeping their bytes counted.
   *
   * A pending row means the Worker reserved the bytes and never committed: the
   * R2 PUT may still have landed. After an hour it is unreasonable to keep
   * waiting, but freeing the bytes could let a later upload take the account
   * over the free tier, so the row becomes 'orphan' and the storage number stays
   * exactly as it was. The bytes are freed only when the row is deleted (or
   * legitimised by a late commit).
   */
  _fileSweepStalePending() {
    const cutoff = new Date(Date.now() - PENDING_UPLOAD_TTL_MS).toISOString();
    this.sql.exec(
      "UPDATE files SET status = 'orphan' WHERE status = 'pending' AND created_at < ?",
      cutoff,
    );
  }

  /** The one usage row, as plain numbers. The constructor seeds it. */
  _fileUsage() {
    const rows = [...this.sql.exec('SELECT month, class_a, class_b, storage_bytes, upload_paused, upload_paused_reason FROM file_usage WHERE id = 1')];
    const row = rows.length > 0 ? rows[0] : null;
    return {
      month: row && row.month != null ? String(row.month) : '',
      classA: row ? Number(row.class_a) : 0,
      classB: row ? Number(row.class_b) : 0,
      storageBytes: row ? Number(row.storage_bytes) : 0,
      uploadPaused: row ? Number(row.upload_paused) === 1 : false,
      uploadPausedReason: row && row.upload_paused_reason != null ? String(row.upload_paused_reason) : '',
    };
  }

  /**
   * Pause uploads after a refused write, remembering which cap refused it.
   *
   * The pause is the "turn files off before the cap is hit" half of the guard:
   * once one upload has been refused, ordinary file sending stops until a delete
   * frees enough space (or the month rolls the counters over), rather than the
   * client repeatedly trying sizes the cap cannot take. The reason is kept so
   * the status answer and the client toast can still say why.
   *
   * @param {string} reason the Chinese reason of the refusing cap
   */
  _filePauseUploads(reason) {
    this.sql.exec(
      'UPDATE file_usage SET upload_paused = 1, upload_paused_reason = ? WHERE id = 1',
      reason,
    );
  }

  /**
   * Clear the pause once the write caps no longer stand in the way.
   *
   * Storage no longer pauses uploads (the oldest live data is evicted at the
   * safety line instead), so the only legacy latch to clear is one left by an
   * older build that paused on `存储空间…`. A current Class A pause lasts until
   * the month rolls over — deleting cannot lower the Class A counter, and an
   * eviction-triggered Class A refusal can happen while Class A is still one
   * below its cap, so it must not be cleared just because `classA < cap`.
   *
   * @param {object} [limits]
   */
  _fileRefreshUploadsPause(limits = r2Limits(this.env)) {
    const usage = this._fileUsage();
    if (!usage.uploadPaused) return;
    /* Only the old storage-based pause is stale. Current pauses are Class A
       refusals and persist until the month rollover clears them in _fileRollover. */
    if (usage.uploadPausedReason.startsWith('存储空间') && usage.classA < limits.classACap) {
      this.sql.exec("UPDATE file_usage SET upload_paused = 0, upload_paused_reason = '' WHERE id = 1");
    }
  }

  /**
   * The compact usage answer the files routes and the two status routes share.
   *
   * It is computed from the ledger on every call and never cached: the numbers
   * are what the guard just enforced, and a client that shows "almost full"
   * must not be reading a copy that is one upload behind. `percent` is the
   * highest of the three percentages, so a single number can drive a meter;
   * uploadsEnabled follows Class A only (storage at the safety line evicts the
   * oldest live data instead of pausing), downloadsEnabled follows Class B only,
   * and `reasons` names the Class A/B pause reasons that are currently reached.
   *
   * @param {object} [limits] caps from r2Limits(env); read fresh when omitted
   * @returns {object}
   */
  _fileStats(limits = r2Limits(this.env)) {
    const usage = this._fileUsage();
    const rows = [...this.sql.exec('SELECT status, COUNT(*) AS n FROM files GROUP BY status')];
    const fileCounts = { live: 0, pending: 0, orphan: 0, expired: 0 };
    for (const row of rows) {
      const status = String(row.status);
      if (status === 'live' || status === 'pending' || status === 'orphan' || status === 'expired') {
        fileCounts[status] = Number(row.n);
      }
    }
    const storagePercent = percentOf(usage.storageBytes, limits.storageCap);
    const classAPercent = percentOf(usage.classA, limits.classACap);
    const classBPercent = percentOf(usage.classB, limits.classBCap);
    const uploadsEnabled = !usage.uploadPaused && usage.classA < limits.classACap;
    const downloadsEnabled = usage.classB < limits.classBCap;
    const reasons = [];
    if (usage.classA >= limits.classACap) reasons.push('R2 写入操作额度即将用尽');
    if (usage.uploadPaused && usage.uploadPausedReason !== '' && !reasons.includes(usage.uploadPausedReason)) {
      reasons.push(usage.uploadPausedReason);
    }
    if (!downloadsEnabled) reasons.push('R2 读取操作额度即将用尽');
    return {
      ok: true,
      month: usage.month || currentUtcMonth(),
      storageBytes: usage.storageBytes,
      storageLimit: limits.storageLimit,
      storageCap: limits.storageCap,
      storageRoll: FILE_ROLL_BYTES,
      storagePercent,
      files: fileCounts,
      classA: {
        used: usage.classA,
        limit: limits.classALimit,
        cap: limits.classACap,
        percent: classAPercent,
      },
      classB: {
        used: usage.classB,
        limit: limits.classBLimit,
        cap: limits.classBCap,
        percent: classBPercent,
      },
      percent: Math.max(storagePercent, classAPercent, classBPercent),
      uploadsEnabled,
      downloadsEnabled,
      reasons,
    };
  }

  /**
   * /index/files/reserve: check the quota and reserve one upload before it runs.
   *
   * This is the check-and-reserve half of the guard: one serialisable object
   * decides whether the next PUT fits, counts the Class A operation it is about
   * to cause, and raises the storage number by the declared size. Doing all
   * three in one request is what makes "never exceed the free tier" hold even
   * when several uploads arrive at once; the matching rollback frees the
   * reservation only when the PUT definitely failed.
   *
   * A refusal carries the whole stats object so the client can explain the pause
   * without a second request. `invalid` is a decision too (the Worker maps it to
   * a 400) rather than an HTTP error, so the answer stays one round trip.
   *
   * Dedupe is the first thing after validation: if a live row in the same room
   * already holds these exact bytes (same content address and size, refs >= 1),
   * the reservation is just a reference increment — no row, no storage bytes, no
   * Class A operation — and the answer names the existing object. That is what
   * makes sending the same file again free, and it is why the hit is allowed
   * while uploads are latched paused.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _indexFilesReserve(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    this._fileRollover();
    this._fileSweepStalePending();
    if (!isRoomId(body.room) || !isSafeKey(body.name)) return json({ ok: false, code: 'invalid' });
    const size = Number(body.size);
    if (!Number.isSafeInteger(size) || size < 0) {
      return json({ ok: false, code: 'invalid' });
    }
    // The Worker always sends the content address it computed from the buffered
    // body; an older caller may omit it, which just turns dedupe off for that
    // upload. A present hash must be the real shape, because it is matched
    // against the ledger and would otherwise be a way to alias two files.
    let sha256 = null;
    if (body.sha256 !== undefined && body.sha256 !== null) {
      if (typeof body.sha256 !== 'string' || !SHA256_HEX.test(body.sha256)) {
        return json({ ok: false, code: 'invalid' });
      }
      sha256 = body.sha256;
    }
    const contentType = typeof body.contentType === 'string' ? body.contentType.slice(0, 200) : '';
    const uploader = typeof body.uploader === 'string' ? body.uploader.slice(0, 200) : '';
    const now = new Date().toISOString();
    const limits = r2Limits(this.env);
    // Dedupe is checked before the cap checks on purpose: a hit copies no bytes
    // and causes no R2 operation, so it can never grow the account's usage. That
    // is also why it succeeds while uploads are latched paused — the client is
    // re-sending content that is already stored, which costs nothing. The other
    // way to look at it: a real upload's bytes were already counted once; a
    // deduped one references those same counted bytes.
    if (sha256 !== null) {
      const hit = [...this.sql.exec(
        'SELECT name, size FROM files WHERE room = ? AND sha256 = ? AND size = ? ' +
          "AND status = 'live' AND refs >= 1 ORDER BY created_at ASC LIMIT 1",
        body.room,
        sha256,
        size,
      )];
      if (hit.length > 0) {
        const hitName = String(hit[0].name);
        this.sql.exec(
          'UPDATE files SET refs = refs + 1, last_access_at = ? WHERE key = ?',
          now,
          body.room + '/' + hitName,
        );
        return json({
          ok: true,
          deduped: true,
          name: hitName,
          size: Number(hit[0].size),
          stats: this._fileStats(limits),
        });
      }
    }
    const usage = this._fileUsage();
    const key = body.room + '/' + body.name;
    const existing = [...this.sql.exec('SELECT 1 AS hit FROM files WHERE key = ?', key)];
    if (existing.length > 0) return json({ ok: false, code: 'file_exists', stats: this._fileStats(limits) });
    /* A latched refusal (normally Class A, or an eviction that could not afford
       its deletes) stops ordinary uploads; a dedupe hit above is still allowed
       because it copies no bytes and performs no R2 operation. */
    if (usage.uploadPaused) {
      return json({
        ok: false,
        code: 'files_disabled',
        reason: usage.uploadPausedReason || 'R2 写入操作额度即将用尽',
        stats: this._fileStats(limits),
      });
    }
    if (usage.classA + 1 > limits.classACap) {
      this._filePauseUploads('R2 写入操作额度即将用尽');
      return json({
        ok: false,
        code: 'files_disabled',
        reason: 'R2 写入操作额度即将用尽',
        stats: this._fileStats(limits),
      });
    }
    /*
     * Storage at the safety line: do not pause and do not mutate here. The
     * Worker answers `need_evict` by deleting the oldest live attachments
     * (messages stay), commits the freed bytes, and asks again. The retry
     * re-checks the line, so concurrent uploads can never pass it.
     */
    if (usage.storageBytes + size > limits.storageCap) {
      return json({ ok: false, code: 'need_evict', stats: this._fileStats(limits) });
    }
    this.sql.exec(
      'INSERT INTO files (key, room, name, size, content_type, uploader, created_at, status, last_access_at, sha256, refs) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      key,
      body.room,
      body.name,
      size,
      contentType,
      uploader,
      now,
      'pending',
      now,
      sha256,
      1,
    );
    this.sql.exec(
      'UPDATE file_usage SET storage_bytes = storage_bytes + ?, class_a = class_a + 1 WHERE id = 1',
      size,
    );
    return json({ ok: true, deduped: false, key, stats: this._fileStats(limits) });
  }

  /**
   * /index/files/commit: the R2 PUT landed, so the reservation is live.
   *
   * The row is what the cleanup routes and the dashboard read, and a live row is
   * the only kind that is expected to have an object behind it. Committing an
   * already-live row is a retry and answers ok; a row that was swept into
   * 'orphan' while the PUT was slow is legitimised by the commit — the commit is
   * proof the object exists.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _indexFilesCommit(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    if (!isRoomId(body.room) || !isSafeKey(body.name)) return json({ ok: false, code: 'invalid' });
    const key = body.room + '/' + body.name;
    const rows = [...this.sql.exec('SELECT status FROM files WHERE key = ?', key)];
    if (rows.length === 0) return json({ ok: false });
    if (String(rows[0].status) !== 'live') {
      this.sql.exec(
        "UPDATE files SET status = 'live', last_access_at = ? WHERE key = ?",
        new Date().toISOString(),
        key,
      );
    }
    return json({ ok: true, stats: this._fileStats(r2Limits(this.env)) });
  }

  /**
   * /index/files/rollback: the PUT definitely failed, free the reservation.
   *
   * Only a pending row is removed. The Class A counter stays as it was, because
   * the attempt may still have reached R2's bill even though it failed; the
   * storage reservation goes so a retry can fit. A live, orphan or missing row
   * is a no-op — freeing bytes for an object that may exist would undercount.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _indexFilesRollback(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    if (!isRoomId(body.room) || !isSafeKey(body.name)) return json({ ok: true });
    const key = body.room + '/' + body.name;
    const rows = [...this.sql.exec('SELECT size, status FROM files WHERE key = ?', key)];
    if (rows.length > 0 && String(rows[0].status) === 'pending') {
      const size = Number(rows[0].size);
      this.sql.exec('DELETE FROM files WHERE key = ?', key);
      this.sql.exec(
        'UPDATE file_usage SET storage_bytes = MAX(0, storage_bytes - ?) WHERE id = 1',
        Number.isFinite(size) ? size : 0,
      );
      this._fileRefreshUploadsPause();
    }
    return json({ ok: true });
  }

  /**
   * /index/files/release: give back one reference to a stored attachment.
   *
   * Called by the room object when a message that references the attachment is
   * withdrawn. The row is not deleted here: a deduped object is referenced by
   * several messages, and `delete:false` tells the caller another message still
   * needs it. The last release (refs <= 1, or a row that is already gone) flips
   * refs to 0 and answers `delete:true`; the caller removes the R2 object first
   * and only then calls /index/files/delete, so the bytes are never freed while
   * an object could still exist. A row left at refs = 0 is not a dedupe target
   * any more (`refs >= 1` in the reserve lookup) and stays counted until the
   * delete finishes or a cleanup route sweeps it.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _indexFilesRelease(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    if (!isRoomId(body.room) || !isSafeKey(body.name)) return json({ ok: false, code: 'invalid' });
    const key = body.room + '/' + body.name;
    const rows = [...this.sql.exec('SELECT refs FROM files WHERE key = ?', key)];
    if (rows.length === 0) return json({ ok: true, delete: true, refs: 0 });
    const stored = Number(rows[0].refs);
    const refs = Number.isFinite(stored) && stored > 0 ? stored : 1;
    if (refs > 1) {
      this.sql.exec('UPDATE files SET refs = refs - 1 WHERE key = ?', key);
      return json({ ok: true, delete: false, refs: refs - 1 });
    }
    this.sql.exec('UPDATE files SET refs = 0 WHERE key = ?', key);
    return json({ ok: true, delete: true, refs: 0 });
  }

  /**
   * /index/files/download: count one GET attempt against the Class B cap.
   *
   * The decision comes before the R2 read, so a refused download never touches
   * the bucket. An allowed attempt counts even when the object turns out to be
   * missing: the read still happened. last_access_at is refreshed only when the
   * index knows the file.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _indexFilesDownload(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    this._fileRollover();
    if (!isRoomId(body.room) || !isSafeKey(body.name)) return json({ ok: false, code: 'invalid' });
    /* A range/revalidation request reads the object's metadata first and the
       bytes second, i.e. two R2 Class B operations; the Worker says so. */
    const reads = Number(body.reads) === 2 ? 2 : 1;
    const limits = r2Limits(this.env);
    const usage = this._fileUsage();
    if (usage.classB + reads > limits.classBCap) {
      return json({
        ok: false,
        code: 'files_disabled',
        reason: 'R2 读取操作额度即将用尽',
        stats: this._fileStats(limits),
      });
    }
    this.sql.exec('UPDATE file_usage SET class_b = class_b + ? WHERE id = 1', reads);
    this.sql.exec(
      'UPDATE files SET last_access_at = ? WHERE key = ?',
      new Date().toISOString(),
      body.room + '/' + body.name,
    );
    return json({ ok: true, stats: this._fileStats(limits) });
  }

  /**
   * /index/files/delete: account a DELETE attempt and forget the file.
   *
   * Deletes are always allowed, even when the storage or Class A cap has been
   * reached: refusing them would strand objects and their bytes forever. The
   * Class A counter is incremented unconditionally (the attempt happened), and
   * the row's size, if there is a row, is freed.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _indexFilesDelete(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    this._fileRollover();
    if (!isRoomId(body.room) || !isSafeKey(body.name)) return json({ ok: false, code: 'invalid' });
    const key = body.room + '/' + body.name;
    const rows = [...this.sql.exec('SELECT size FROM files WHERE key = ?', key)];
    let size = 0;
    if (rows.length > 0) {
      const stored = Number(rows[0].size);
      size = Number.isFinite(stored) ? stored : 0;
      this.sql.exec('DELETE FROM files WHERE key = ?', key);
    }
    this.sql.exec('UPDATE file_usage SET storage_bytes = MAX(0, storage_bytes - ?), class_a = class_a + 1 WHERE id = 1', size);
    this._fileRefreshUploadsPause();
    return json({ ok: true, removed: rows.length > 0, size, stats: this._fileStats(r2Limits(this.env)) });
  }

  /**
   * /index/files/room-files: every indexed object name in one room.
   *
   * Cleanup needs the names because the Worker cannot list R2 itself. Rows of
   * every status are returned — a pending or orphan row may have an object
   * behind it — and the answer is hard-capped so a damaged index cannot produce
   * an unbounded response; `truncated` tells the caller to log the overflow.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _indexFilesRoomFiles(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    if (!isRoomId(body.room)) return json({ ok: false, code: 'invalid' });
    const rows = [...this.sql.exec(
      'SELECT name, size, status FROM files WHERE room = ? ORDER BY created_at ASC, key ASC LIMIT ?',
      body.room,
      MAX_ROOM_FILES + 1,
    )];
    const truncated = rows.length > MAX_ROOM_FILES;
    const files = (truncated ? rows.slice(0, MAX_ROOM_FILES) : rows).map((row) => ({
      name: String(row.name),
      size: Number.isFinite(Number(row.size)) ? Number(row.size) : 0,
      status: String(row.status),
    }));
    return json({ ok: true, files, count: files.length, truncated });
  }

  /**
   * /index/files/stats: the quota answer the two status routes relay.
   *
   * POST because it wakes and may sweep the index object; the body is unused.
   * The stale-pending sweep runs here as well as on reserve, so an idle
   * deployment still shows orphans honestly instead of pending uploads that can
   * never commit.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _indexFilesStats(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    this._fileRollover();
    this._fileSweepStalePending();
    return json(this._fileStats(r2Limits(this.env)));
  }

  /**
   * /index/files/mpu-init: reserve storage for a chunked upload before it runs.
   *
   * The Worker creates the R2 multipart upload first (so it has the real
   * upload id), then asks the index to record it and reserve its total size.
   * Nothing is written to the bucket here; the reservation is what keeps the
   * account under the storage cap even when the parts arrive over several
   * requests. Class A is not counted at init: each uploaded part is its own
   * Class A write and is counted in mpu-part-reserve.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _indexFilesMpuInit(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    this._fileRollover();
    this._fileSweepStalePending();
    if (!isRoomId(body.room) || !isSafeKey(body.name)) return json({ ok: false, code: 'invalid' });
    const size = Number(body.size);
    if (!Number.isSafeInteger(size) || size < 0) {
      return json({ ok: false, code: 'invalid' });
    }
    const uploadId = typeof body.uploadId === 'string' ? body.uploadId : '';
    if (uploadId === '') return json({ ok: false, code: 'invalid' });
    const contentType = typeof body.contentType === 'string' ? body.contentType.slice(0, 200) : '';
    const uploader = typeof body.uploader === 'string' ? body.uploader.slice(0, 200) : '';
    /* How many parts this upload will have. R2 only requires non-final parts to
       be >=5 MiB, so the count is what lets a short remainder through; a client
       that does not send it keeps the old rule. */
    const rawPartCount = Number(body.partCount);
    const partCount = Number.isSafeInteger(rawPartCount) && rawPartCount > 0 && rawPartCount <= 10_000 ? rawPartCount : 0;
    const limits = r2Limits(this.env);
    const usage = this._fileUsage();
    const now = new Date().toISOString();
    const existing = [...this.sql.exec('SELECT 1 AS hit FROM multipart_uploads WHERE upload_id = ?', uploadId)];
    if (existing.length > 0) return json({ ok: false, code: 'file_exists', stats: this._fileStats(limits) });
    if (usage.uploadPaused) {
      return json({
        ok: false,
        code: 'files_disabled',
        reason: usage.uploadPausedReason || 'R2 写入操作额度即将用尽',
        stats: this._fileStats(limits),
      });
    }
    /* Over the storage safety line: let the Worker evict oldest live data and
       retry, exactly like the single-PUT reserve path. */
    if (usage.storageBytes + size > limits.storageCap) {
      return json({ ok: false, code: 'need_evict', stats: this._fileStats(limits) });
    }
    this.sql.exec(
      'INSERT INTO multipart_uploads (upload_id, room, name, size, content_type, uploader, created_at, status, part_count) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      uploadId,
      body.room,
      body.name,
      size,
      contentType,
      uploader,
      now,
      'open',
      partCount,
    );
    this.sql.exec('UPDATE file_usage SET storage_bytes = storage_bytes + ? WHERE id = 1', size);
    return json({ ok: true, uploadId, name: body.name, size, stats: this._fileStats(limits) });
  }

  /**
   * /index/files/mpu-part-reserve: count one part write before it happens.
   *
   * The Worker buffers the part (each part is under the request-body limit) and
   * calls R2's uploadPart only after this decides it fits the Class A cap. The
   * count is committed here so a refused part never reaches R2.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _indexFilesMpuPartReserve(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    this._fileRollover();
    const uploadId = typeof body.uploadId === 'string' ? body.uploadId : '';
    const partNumber = Number(body.partNumber);
    const size = Number(body.size);
    if (uploadId === '' || !Number.isSafeInteger(partNumber) || partNumber < 1) return json({ ok: false, code: 'invalid' });
    if (!Number.isSafeInteger(size) || size < 0) return json({ ok: false, code: 'invalid' });
    const upload = [...this.sql.exec('SELECT status, room, name, part_count FROM multipart_uploads WHERE upload_id = ?', uploadId)];
    if (upload.length === 0 || String(upload[0].status) !== 'open') return json({ ok: false, code: 'not_found' });
    const partCount = Number(upload[0].part_count) || 0;
    /* R2 rejects any non-final part under 5 MiB. A client that announces its
       part count may send a short final part; without the count, keep the old
       rule (only part 1 may be short, which is safe for the 10 MiB client). */
    if (size < MPU_MIN_PART_BYTES && !(partCount > 0 && partNumber === partCount)) {
      return json({ ok: false, code: 'invalid' });
    }
    const limits = r2Limits(this.env);
    const usage = this._fileUsage();
    if (usage.uploadPaused) {
      return json({
        ok: false,
        code: 'files_disabled',
        reason: usage.uploadPausedReason || 'R2 写入操作额度即将用尽',
        stats: this._fileStats(limits),
      });
    }
    if (usage.classA + 1 > limits.classACap) {
      this._filePauseUploads('R2 写入操作额度即将用尽');
      return json({
        ok: false,
        code: 'files_disabled',
        reason: 'R2 写入操作额度即将用尽',
        stats: this._fileStats(limits),
      });
    }
    this.sql.exec('UPDATE file_usage SET class_a = class_a + 1 WHERE id = 1');
    return json({ ok: true, name: upload[0].name, room: upload[0].room });
  }

  /**
   * /index/files/mpu-part-commit: record one uploaded part and its ETag.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _indexFilesMpuPartCommit(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    const uploadId = typeof body.uploadId === 'string' ? body.uploadId : '';
    const partNumber = Number(body.partNumber);
    const etag = typeof body.etag === 'string' ? body.etag.slice(0, 200) : '';
    const size = Number(body.size);
    if (uploadId === '' || !Number.isSafeInteger(partNumber) || partNumber < 1) return json({ ok: false, code: 'invalid' });
    if (!Number.isSafeInteger(size) || size < 0) return json({ ok: false, code: 'invalid' });
    const upload = [...this.sql.exec('SELECT status FROM multipart_uploads WHERE upload_id = ?', uploadId)];
    if (upload.length === 0 || String(upload[0].status) !== 'open') return json({ ok: false, code: 'not_found' });
    this.sql.exec(
      'INSERT OR REPLACE INTO multipart_parts (upload_id, part_number, etag, size) VALUES (?, ?, ?, ?)',
      uploadId,
      partNumber,
      etag,
      size,
    );
    return json({ ok: true });
  }

  /**
   * /index/files/mpu-parts: every part of an upload, in order.
   *
   * The Worker needs the ordered ETags to call R2's complete; the index owns
   * the list so the finalize request can run in a different invocation.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _indexFilesMpuParts(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    const uploadId = typeof body.uploadId === 'string' ? body.uploadId : '';
    if (uploadId === '') return json({ ok: false, code: 'invalid' });
    const upload = [...this.sql.exec('SELECT status, size FROM multipart_uploads WHERE upload_id = ?', uploadId)];
    if (upload.length === 0 || String(upload[0].status) !== 'open') return json({ ok: false, code: 'not_found' });
    const rows = [...this.sql.exec(
      'SELECT part_number, etag, size FROM multipart_parts WHERE upload_id = ? ORDER BY part_number ASC',
      uploadId,
    )];
    const parts = rows.map((row) => ({
      partNumber: Number(row.part_number),
      etag: String(row.etag),
      size: Number.isFinite(Number(row.size)) ? Number(row.size) : 0,
    }));
    return json({ ok: true, parts });
  }

  /**
   * /index/files/mpu-complete: the parts are in R2, make the object live.
   *
   * The storage reservation made at init stays (the bytes are stored); the
   * completion is one more Class A write. The files row is inserted here with
   * the same key the multipart upload used, so the object becomes an ordinary
   * indexed attachment that cleanup and download routes can find.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _indexFilesMpuComplete(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    const uploadId = typeof body.uploadId === 'string' ? body.uploadId : '';
    if (uploadId === '') return json({ ok: false, code: 'invalid' });
    const upload = [...this.sql.exec('SELECT status, room, name, size, content_type, uploader FROM multipart_uploads WHERE upload_id = ?', uploadId)];
    if (upload.length === 0 || String(upload[0].status) !== 'open') return json({ ok: false, code: 'not_found' });
    const row = upload[0];
    const size = Number(row.size);
    const now = new Date().toISOString();
    const key = row.room + '/' + row.name;
    this.sql.exec(
      'INSERT OR REPLACE INTO files (key, room, name, size, content_type, uploader, created_at, status, last_access_at, sha256, refs) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      key,
      row.room,
      row.name,
      size,
      row.content_type,
      row.uploader,
      now,
      'live',
      now,
      null,
      1,
    );
    this.sql.exec('DELETE FROM multipart_uploads WHERE upload_id = ?', uploadId);
    this.sql.exec('DELETE FROM multipart_parts WHERE upload_id = ?', uploadId);
    this.sql.exec('UPDATE file_usage SET class_a = class_a + 1 WHERE id = 1');
    const limits = r2Limits(this.env);
    return json({ ok: true, name: row.name, size, stats: this._fileStats(limits) });
  }

  /**
   * /index/files/mpu-abort: give back an abandoned upload's reservation.
   *
   * Called by the client when a chunked upload fails midway, and by the room
   * cleanup when a room is cleared while an upload is still in progress. The
   * R2 multipart abort is best effort: the Worker calls it first and this
   * always frees the ledger so the reservation cannot leak forever.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _indexFilesMpuAbort(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    const uploadId = typeof body.uploadId === 'string' ? body.uploadId : '';
    if (uploadId === '') return json({ ok: true });
    const rows = [...this.sql.exec('SELECT size FROM multipart_uploads WHERE upload_id = ?', uploadId)];
    if (rows.length === 0) return json({ ok: true });
    const size = Number.isFinite(Number(rows[0].size)) ? Number(rows[0].size) : 0;
    this.sql.exec('DELETE FROM multipart_uploads WHERE upload_id = ?', uploadId);
    this.sql.exec('DELETE FROM multipart_parts WHERE upload_id = ?', uploadId);
    this.sql.exec('UPDATE file_usage SET storage_bytes = MAX(0, storage_bytes - ?), class_a = class_a + 1 WHERE id = 1', size);
    this._fileRefreshUploadsPause();
    return json({ ok: true });
  }

  /**
   * /index/files/mpu-lookup: the ledger row of one chunked upload.
   *
   * The Worker uses it to verify that the caller's room owns the upload and to
   * build the R2 object key from the ledger instead of from the request body:
   * an upload id alone must never let a second room append parts to, complete
   * or abort a first room's multipart upload.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _indexFilesMpuLookup(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    const uploadId = typeof body.uploadId === 'string' ? body.uploadId : '';
    if (uploadId === '') return json({ ok: false, code: 'not_found' });
    const rows = [...this.sql.exec(
      'SELECT upload_id, room, name, size, content_type, status FROM multipart_uploads WHERE upload_id = ?',
      uploadId,
    )];
    if (rows.length === 0) return json({ ok: false, code: 'not_found' });
    const row = rows[0];
    return json({
      ok: true,
      uploadId: String(row.upload_id),
      room: String(row.room || ''),
      name: String(row.name || ''),
      size: Number.isFinite(Number(row.size)) ? Number(row.size) : 0,
      contentType: String(row.content_type || ''),
      status: String(row.status || ''),
    });
  }

  /**
   * /index/files/mpu-stale: chunked uploads abandoned long enough to reap.
   *
   * A page refresh or a killed tab leaves an `open` row and its reserved bytes
   * forever: the stale sweep for the plain PUT path only touches `files`. The
   * Worker asks for these rows, aborts the R2 multipart uploads it owns, and
   * then calls /index/files/mpu-abort to free the ledger bytes. Rows are
   * returned oldest-first with a small cap so one sweep stays bounded.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _indexFilesMpuStale(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    const olderThanMs = Number(body.olderThanMs);
    const ttl = Number.isSafeInteger(olderThanMs) && olderThanMs > 60_000 ? olderThanMs : 60 * 60 * 1000;
    const limit = Math.min(20, Math.max(1, Number(body.limit) || 5));
    const cutoff = new Date(Date.now() - ttl).toISOString();
    const rows = [...this.sql.exec(
      'SELECT upload_id, room, name, size, created_at FROM multipart_uploads ' +
        'WHERE status = ? AND created_at < ? ORDER BY created_at ASC LIMIT ?',
      'open',
      cutoff,
      limit,
    )];
    return json({
      ok: true,
      uploads: rows.map((row) => ({
        uploadId: String(row.upload_id),
        room: String(row.room || ''),
        name: String(row.name || ''),
        size: Number.isFinite(Number(row.size)) ? Number(row.size) : 0,
        createdAt: String(row.created_at || ''),
      })),
    });
  }

  /**
   * /index/files/mpu-abort-room: cancel every in-progress upload in a room.
   *
   * Room clear and dissolve must not leave multipart uploads (and their
   * reserved bytes) behind; this frees them in one ledger pass.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _indexFilesMpuAbortRoom(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    if (!isRoomId(body.room)) return json({ ok: false, code: 'invalid' });
    const rows = [...this.sql.exec('SELECT upload_id, size FROM multipart_uploads WHERE room = ? AND status = ?', body.room, 'open')];
    let freed = 0;
    for (const row of rows) {
      const size = Number.isFinite(Number(row.size)) ? Number(row.size) : 0;
      this.sql.exec('DELETE FROM multipart_uploads WHERE upload_id = ?', row.upload_id);
      this.sql.exec('DELETE FROM multipart_parts WHERE upload_id = ?', row.upload_id);
      this.sql.exec('UPDATE file_usage SET storage_bytes = MAX(0, storage_bytes - ?), class_a = class_a + 1 WHERE id = 1', size);
      freed += 1;
    }
    this._fileRefreshUploadsPause();
    return json({ ok: true, aborted: freed, stats: this._fileStats(r2Limits(this.env)) });
  }

  /**
   * /index/files/roll-evict: name the oldest live files whose bytes must go so
   * the next upload fits under the storage safety line.
   *
   * This only reads the ledger and returns a list; the Worker owns the R2
   * deletes and commits through roll-evict-commit. Returning the list without
   * mutating keeps the eviction correct even when a delete fails: the Worker
   * commits only the files it actually deleted, and the rest stay live with
   * their bytes counted. If the upload cannot fit even after freeing all live
   * data it refuses before deleting anything, and it also reserves enough Class
   * A writes for the eviction deletes plus the new upload.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _indexFilesRollEvict(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    const needBytes = Number(body.needBytes);
    if (!Number.isSafeInteger(needBytes) || needBytes < 0) return json({ ok: false, code: 'invalid' });
    const limits = r2Limits(this.env);
    const usage = this._fileUsage();
    const overflow = usage.storageBytes + needBytes - limits.storageCap;
    if (overflow <= 0) return json({ ok: true, evict: [], stats: this._fileStats(limits) });
    const rows = [...this.sql.exec(
      "SELECT room, name, size FROM files WHERE status = 'live' ORDER BY created_at ASC, key ASC",
    )];
    const evict = [];
    let freed = 0;
    for (const row of rows) {
      const size = Number.isFinite(Number(row.size)) ? Number(row.size) : 0;
      if (size <= 0) continue;
      evict.push({ room: row.room, name: row.name, size });
      freed += size;
      if (freed >= overflow) break;
    }
    if (freed < overflow) {
      /* Even deleting every live attachment would not make room. Refuse without
         touching any data; the messages are irrelevant to this decision. */
      const pendingRows = [...this.sql.exec("SELECT COUNT(*) AS n FROM files WHERE status = 'pending'")];
      const pendingCount = pendingRows.length > 0 ? Number(pendingRows[0].n) : 0;
      if (pendingCount > 0) {
        /* Other uploads still hold some bytes as pending, so this may fit once
           they commit (and become evictable) or roll back. */
        return json({
          ok: false,
          code: 'storage_busy',
          reason: '存储空间正在自动清理，请重试',
          stats: this._fileStats(limits),
        });
      }
      return json({
        ok: false,
        code: 'too_large',
        reason: '文件超过可用存储额度，即使自动清理旧附件也无法上传',
        stats: this._fileStats(limits),
      });
    }
    /* Each evicted object is a Class A delete, and the upload that triggered
       the eviction will need one more write. If that budget does not fit under
       the Class A safety line, refuse before deleting anything and latch the
       write pause (the same outcome as a Class A refusal). */
    if (usage.classA + evict.length + 1 > limits.classACap) {
      this._filePauseUploads('R2 写入操作额度即将用尽');
      return json({
        ok: false,
        code: 'files_disabled',
        reason: 'R2 写入操作额度即将用尽',
        stats: this._fileStats(limits),
      });
    }
    return json({ ok: true, evict, stats: this._fileStats(limits) });
  }

  /**
   * /index/files/roll-evict-commit: free the bytes of files the Worker actually
   * deleted and mark their records expired.
   *
   * The record stays (so the message still shows the attachment); only the
   * storage number moves, the status flips to `expired`, and each committed
   * delete counts one Class A write (R2 bills DELETE as a Class A operation). A
   * file whose R2 delete failed is simply not committed and keeps its bytes
   * counted.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _indexFilesRollEvictCommit(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    const list = Array.isArray(body.evict) ? body.evict : [];
    let freed = 0;
    for (const entry of list) {
      if (!entry || typeof entry.room !== 'string' || typeof entry.name !== 'string') continue;
      const key = entry.room + '/' + entry.name;
      const rows = [...this.sql.exec('SELECT size FROM files WHERE key = ? AND status = ?', key, 'live')];
      if (rows.length === 0) continue;
      const size = Number.isFinite(Number(rows[0].size)) ? Number(rows[0].size) : 0;
      this.sql.exec("UPDATE files SET status = 'expired' WHERE key = ?", key);
      this.sql.exec(
        'UPDATE file_usage SET storage_bytes = MAX(0, storage_bytes - ?), class_a = class_a + 1 WHERE id = 1',
        size,
      );
      freed += size;
    }
    this._fileRefreshUploadsPause();
    return json({ ok: true, freed, stats: this._fileStats(r2Limits(this.env)) });
  }

  /**
   * /internal/stats: one line of the admin room list.
   *
   * The count is measured on every call and never cached in the index, so it
   * cannot lag behind a post. The last row is the newest by seq; its time and
   * sender are read from the row rather than from the payload, so a payload
   * that no longer parses still names a time.
   *
   * @returns {Response}
   */
  _internalStats() {
    const counts = [...this.sql.exec('SELECT COUNT(*) AS n FROM messages')];
    const last = [...this.sql.exec('SELECT time, sender FROM messages ORDER BY seq DESC LIMIT 1')];
    return json({
      ok: true,
      messages: counts.length > 0 ? Number(counts[0].n) : 0,
      lastTime: last.length > 0 && last[0].time != null ? String(last[0].time) : null,
      lastFrom: last.length > 0 && last[0].sender != null ? String(last[0].sender) : null,
    });
  }

  /**
   * /internal/clear: empty the log for an admin dashboard clear.
   *
   * The Worker has already checked that the caller is an account admin and
   * that the room is in the index; this route is private, so there is no second
   * identity check here. It calls the same helper as the public clear, so the
   * broadcast and the count cannot drift apart.
   *
   * @returns {Response}
   */
  _internalClear() {
    return json({ ok: true, removed: this._clearLog() });
  }

  /**
   * /internal/revoke: end one member's room sessions and close their sockets.
   *
   * Called by the Worker right after the membership row is gone, so no token
   * should still reach the room. The name match is NOCASE because account names
   * are: an HTTP route that removed 'Alice' and a socket opened as 'alice' are
   * the same person. 4003 is the server's "removed" close code, which the web
   * client turns into its forced-removal state; a socket the peer already closed
   * is skipped. The counts let the Worker log what a failed revoke missed.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _internalRevoke(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    if (typeof body.name !== 'string' || body.name === '' || body.name.length > 200) {
      return fail('name is required', 400);
    }
    const counts = [...this.sql.exec(
      'SELECT COUNT(*) AS n FROM sessions WHERE name = ? COLLATE NOCASE',
      body.name,
    )];
    const sessions = counts.length > 0 ? Number(counts[0].n) : 0;
    this.sql.exec('DELETE FROM sessions WHERE name = ? COLLATE NOCASE', body.name);

    let sockets = 0;
    for (const ws of this.ctx.getWebSockets(ROOM_TAG)) {
      const identity = socketIdentity(ws);
      if (!identity || !sameName(identity.name, body.name)) continue;
      try {
        ws.close(CLOSE_MEMBER_REMOVED, 'member removed');
        sockets += 1;
      } catch {
        // The peer is already gone; its session rows are deleted all the same.
      }
    }
    // A removed member is also out of the voice call, and the rest of the room
    // should stop showing them as online immediately rather than waiting for a
    // close handler that a server-initiated close may never run.
    this.sql.exec('DELETE FROM call_members WHERE name = ? COLLATE NOCASE', body.name);
    this._broadcast({ type: 'call-state', members: this._callState() });
    this._broadcast({ type: 'presence', members: this._presence(null, new Set([body.name.toLowerCase()])) });
    return json({ ok: true, sessions, sockets });
  }

  /**
   * /internal/join: write the history watermark for one newly joined member.
   *
   * Called by the Worker only after a membership row was created (account list
   * add, password join, moderator member add, or an approval). The watermark is
   * the log's current newest seq, so every row at or below it belongs to before
   * this membership and is skipped when that member reads. A rejoin overwrites
   * the row with a fresh, higher seq; a room clear keeps the row (messages.seq
   * is AUTOINCREMENT so the watermark stays meaningful); a dissolve deletes it
   * with the rest of the room.
   *
   * This route is private in the same way every /internal route is: the public
   * table never forwards /internal/*, and the object has no address of its own.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _internalJoin(request) {
    const body = await readJsonBody(request);
    if (!body) return fail('body must be a JSON object', 400);
    const name = accountNameOf(body.name);
    if (!name) return fail('name is required', 400);
    const joinedAt = typeof body.joinedAt === 'string' && !Number.isNaN(Date.parse(body.joinedAt))
      ? body.joinedAt
      : new Date().toISOString();
    this.sql.exec(
      'INSERT OR REPLACE INTO member_joins (name, joined_at, join_seq) ' +
        'SELECT ?, ?, COALESCE(MAX(seq), 0) FROM messages',
      name,
      joinedAt,
    );
    const rows = [...this.sql.exec('SELECT join_seq FROM member_joins WHERE name = ?', name)];
    const joinSeq = rows.length > 0 ? Number(rows[0].join_seq) : 0;
    return json({ ok: true, joinSeq: Number.isSafeInteger(joinSeq) && joinSeq > 0 ? joinSeq : 0 });
  }

  /**
   * /internal/announcement: relay a saved group announcement to open sockets.
   *
   * The Worker has already persisted the announcement in the index; this room
   * object owns no announcement copy and only broadcasts the new value. Clients
   * that were not connected receive it with their next room open.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _internalAnnouncement(request) {
    const body = await readJsonBodyCapped(request, MAX_ANNOUNCEMENT_BODY_BYTES);
    if (!body) return fail('body must be a JSON object', 400);
    const frame = {
      type: 'announcement-changed',
      announcement: typeof body.announcement === 'string' ? body.announcement : '',
      announcementUpdatedAt: typeof body.announcementUpdatedAt === 'string'
        ? body.announcementUpdatedAt
        : null,
      announcementUpdatedBy: typeof body.announcementUpdatedBy === 'string'
        ? body.announcementUpdatedBy
        : null,
    };
    this._broadcast(frame);
    return json({ ok: true });
  }

  /**
   * /internal/dissolve: end the room.
   *
   * Everything the room owns goes in one step: the log, the tombstones, every
   * session and every socket. The sockets are told messages-reset first so a
   * client can clear its view, then closed with 4004 — the "room dissolved" code
   * the web client distinguishes from an ordinary disconnect. The Worker removes
   * the index row and the memberships afterwards, because the room object cannot
   * reach those tables; this route only has to guarantee that no token and no
   * socket survives it.
   *
   * @returns {Response}
   */
  _internalDissolve() {
    const removed = this._count();
    this.sql.exec('DELETE FROM messages');
    this.sql.exec('DELETE FROM deleted');
    this.sql.exec('DELETE FROM sessions');
    /* The room id is derived from the password, so the same password creates a
       brand-new room after a dissolve: the old members' watermarks must not
       gate the new room's members. */
    this.sql.exec('DELETE FROM member_joins');
    this._broadcast({ type: 'messages-reset' });
    for (const ws of this.ctx.getWebSockets(ROOM_TAG)) {
      try {
        ws.close(CLOSE_ROOM_DISSOLVED, 'room dissolved');
      } catch {
        // Already gone.
      }
    }
    return json({ ok: true, removed });
  }

  /**
   * /internal/recent: the newest page of the log, newest first.
   *
   * Unlike /api/state this is not reversed, because the dashboard wants the
   * freshest messages at the top and has no paging cursor to append to.
   *
   * @param {URL} url
   * @returns {Response}
   */
  _internalRecent(url) {
    const limit = recentLimit(url.searchParams.get('limit'));
    const rows = [...this.sql.exec(SELECT_MESSAGES + ' ORDER BY seq DESC LIMIT ?', limit)];
    return json({ ok: true, messages: rows.map(messageOf) });
  }

  /** How many messages the log holds. */
  _count() {
    const rows = [...this.sql.exec('SELECT COUNT(*) AS n FROM messages')];
    return rows.length > 0 ? Number(rows[0].n) : 0;
  }

  /**
   * The exclusive lower seq this caller may read, or 0 for "no cutoff".
   *
   * A room owner and a global admin always see the whole log; so does any name
   * with no member_joins row (a member from before this feature, or a legacy
   * password-only session). Everybody else reads only rows newer than the
   * watermark written when their membership was created. The watermark is a
   * seq, so a cleared log cannot move it backwards: messages.seq is
   * AUTOINCREMENT and survives a clear.
   *
   * @param {{ name: string, admin: boolean, owner: boolean }|null} identity
   * @returns {number}
   */
  _historyCutoff(identity) {
    if (!identity) return 0;
    if (identity.admin === true || identity.owner === true) return 0;
    const rows = [...this.sql.exec('SELECT join_seq FROM member_joins WHERE name = ?', identity.name)];
    if (rows.length === 0) return 0;
    const seq = Number(rows[0].join_seq);
    return Number.isSafeInteger(seq) && seq > 0 ? seq : 0;
  }

  /** How many rows sit at or below a cutoff (i.e. are hidden from this member). */
  _hiddenCount(cutoff) {
    if (!Number.isSafeInteger(cutoff) || cutoff <= 0) return 0;
    const rows = [...this.sql.exec('SELECT COUNT(*) AS n FROM messages WHERE seq <= ?', cutoff)];
    return rows.length > 0 ? Number(rows[0].n) || 0 : 0;
  }

  /** The identity fields the Worker forwards on every request, or null. */
  _requestIdentity(request) {
    try {
      return identityOf(request);
    } catch {
      return null;
    }
  }

  /**
   * One page of the log, oldest first, plus whether older rows remain.
   *
   * The page is read newest-first with one row over the page size — the
   * cheapest possible "is there more" test — and then reversed, so a client
   * always appends what it receives. `cutoff` is the history watermark of a
   * gated member; rows at or below it are invisible to that caller.
   *
   * @param {number} limit
   * @param {number|null} before exclusive upper seq, or null for the newest page
   * @param {number} [cutoff] exclusive lower seq bound; 0 means none
   * @returns {{ messages: object[], hasMore: boolean }}
   */
  _page(limit, before, cutoff = 0) {
    const floor = Number.isSafeInteger(cutoff) && cutoff > 0 ? cutoff : 0;
    if (before !== null && floor > 0 && before <= floor) return { messages: [], hasMore: false };
    const rows = before === null
      ? [...this.sql.exec(SELECT_MESSAGES + ' WHERE seq > ? ORDER BY seq DESC LIMIT ?', floor, limit + 1)]
      : [...this.sql.exec(
        SELECT_MESSAGES + ' WHERE seq < ? AND seq > ? ORDER BY seq DESC LIMIT ?',
        before,
        floor,
        limit + 1,
      )];
    const hasMore = rows.length > limit;
    const page = (hasMore ? rows.slice(0, limit) : rows).reverse();
    return { messages: page.map(messageOf), hasMore };
  }

  /**
   * The rows a reconnecting client has not seen: everything newer than `after`.
   *
   * This is the ?after= seed. It is bounded like any page so one hello cannot
   * become unbounded work; if a client was away long enough to fall further
   * behind than a page, the newest DEFAULT_PAGE rows are sent (the same set a
   * cursor-less hello has always sent) and hasMore says it is not contiguous.
   * Normally the gap is zero or a handful of frames, so the hello stays tiny.
   * The history cutoff is folded into the lower bound so a gated member can
   * never use an old cursor to read past their join.
   *
   * @param {number} after exclusive lower seq
   * @param {number} [cutoff] exclusive lower seq bound; 0 means none
   * @returns {{ messages: object[], hasMore: boolean }}
   */
  _seedAfter(after, cutoff = 0) {
    const floor = Number.isSafeInteger(cutoff) && cutoff > 0 ? Math.max(after, cutoff) : after;
    /* Read newest-first so the cap keeps the newest rows, then reverse for the
       oldest-first order every other page uses. */
    const rows = [...this.sql.exec(
      SELECT_MESSAGES + ' WHERE seq > ? ORDER BY seq DESC LIMIT ?',
      floor,
      DEFAULT_PAGE + 1,
    )];
    const hasMore = rows.length > DEFAULT_PAGE;
    const page = hasMore ? rows.slice(0, DEFAULT_PAGE) : rows;
    return { messages: page.reverse().map(messageOf), hasMore };
  }

  /**
   * GET /api/state
   *
   * The caller's identity is read from the private Worker headers; a gated
   * member's page starts after their join watermark and the answer says how
   * many older messages were withheld (additive fields only — every existing
   * key is byte-for-byte unchanged).
   */
  _state(url, request) {
    const identity = request ? this._requestIdentity(request) : null;
    const cutoff = this._historyCutoff(identity);
    const limit = pageSize(url.searchParams.get('limit'));
    const raw = url.searchParams.get('before');
    let page;
    if (raw === null || raw === '') {
      page = this._page(limit, null, cutoff);
    } else {
      const before = Number(raw);
      // A cursor that cannot be read is refused rather than ignored: silently
      // answering with the newest page would leave a client paging in circles.
      if (!Number.isSafeInteger(before) || before < 0) return fail('before must be a sequence number', 400);
      page = this._page(limit, before, cutoff);
    }
    const answer = {
      ok: true,
      messages: page.messages,
      hasMore: page.hasMore,
      serverTime: new Date().toISOString(),
    };
    const hidden = this._hiddenCount(cutoff);
    if (hidden > 0) {
      answer.historyGated = true;
      answer.hiddenCount = hidden;
    }
    return json(answer);
  }

  /**
   * Tell the index a message/file was added, for the sidebar's last-content time.
   *
   * Fire-and-forget through waitUntil: the message response must not wait on a
   * second object, and an index hiccup only leaves the displayed time older.
   * The instance name carries the `room:` prefix used by roomStub.
   */
  _noteActivity() {
    const instance = this.ctx && this.ctx.id ? String(this.ctx.id.name || '') : '';
    const room = instance.startsWith('room:') ? instance.slice('room:'.length) : '';
    if (!isRoomId(room) || !this.ctx || typeof this.ctx.waitUntil !== 'function') return;
    this.ctx.waitUntil(
      callIndex(this.env, '/index/activity', { room, at: new Date().toISOString() })
        .then((response) => response.text())
        .catch(() => {}),
    );
  }

  /** Recompute the sidebar time after a delete or clear, when the newest
   *  message may no longer be the one the index still points at. */
  _noteLastMessage() {
    const instance = this.ctx && this.ctx.id ? String(this.ctx.id.name || '') : '';
    const room = instance.startsWith('room:') ? instance.slice('room:'.length) : '';
    if (!isRoomId(room) || !this.ctx || typeof this.ctx.waitUntil !== 'function') return;
    const rows = [...this.sql.exec('SELECT time FROM messages ORDER BY time DESC LIMIT 1')];
    const at = rows.length > 0 && rows[0].time != null ? String(rows[0].time) : null;
    this.ctx.waitUntil(
      callIndex(this.env, '/index/activity', { room, at, set: true })
        .then((response) => response.text())
        .catch(() => {}),
    );
  }

  /** POST /api/messages */
  async _add(request) {
    // The Worker has already checked the session and attached the identity;
    // this second check is the object refusing to trust an unattributed write
    // if a future route ever reaches it without one.
    const identity = identityOf(request);
    if (!identity) return fail('未登录或登录已过期', 401);

    const declared = Number(request.headers.get('Content-Length'));
    if (Number.isSafeInteger(declared) && declared > MAX_MESSAGE_BYTES) {
      return fail('message body is larger than ' + MAX_MESSAGE_BYTES + ' bytes', 413);
    }
    const raw = await request.text();
    if (raw.length > MAX_MESSAGE_BYTES) {
      return fail('message body is larger than ' + MAX_MESSAGE_BYTES + ' bytes', 413);
    }
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return fail('body must be JSON', 400);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('body must be a JSON object', 400);

    const checked = validateMessage(body.message);
    if (checked.error) return fail(checked.error, 400);
    const sealed = sealSender(checked, identity.name);
    if (sealed.error) return fail(sealed.error, 413);

    const stored = this._store(sealed, identity);
    if (!stored.stored) {
      // Either the row is already there or the name was withdrawn. Both mean the
      // client's own name has been claimed before, and neither may be written
      // again; the caller is told the same way so a retry stops retrying.
      return json({ ok: true, duplicate: true });
    }
    this._noteActivity();
    this._broadcast({ type: 'message-added', message: { ...sealed.message, seq: stored.seq } });
    return json({ ok: true, remoteName: sealed.remoteName });
  }

  /** POST /api/messages/delete: admin or owner, any message in this room. */
  async _delete(request) {
    const identity = identityOf(request);
    if (!identity) return fail('未登录或登录已过期', 401);

    const raw = await request.text();
    if (raw.length > MAX_MESSAGE_BYTES) {
      return fail('body is larger than ' + MAX_MESSAGE_BYTES + ' bytes', 413);
    }
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return fail('body must be JSON', 400);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('body must be a JSON object', 400);

    const remoteName = resolveRemoteName(body);
    if (!remoteName) return fail('remoteName must be msg_<id>.json with a valid id', 400);
    const removed = await this._withdraw(remoteName, identity);
    if (!removed) return fail('没有权限', 403);
    return json({ ok: true });
  }

  /**
   * POST /api/messages/clear: empty this room's log, for a moderator.
   *
   * Same permission as a delete: a global admin or the room's owner. Clearing is
   * the broader act — it wipes every message and every tombstone — so it is not
   * offered to ordinary members. The deletion and the broadcast live in
   * _clearLog, so the Worker's private /internal/clear performs exactly the same
   * work. Attachment objects already in R2 are deliberately not enumerated here;
   * this route removes rows, and the ordinary delete path is what removes a file
   * with its message. Every socket is told messages-reset after the rows are gone.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _clear(request) {
    const identity = identityOf(request);
    if (!identity) return fail('未登录或登录已过期', 401);
    if (!identity.admin && !identity.owner) return fail('没有权限', 403);
    const removed = this._clearLog();
    return json({ ok: true, removed });
  }

  /**
   * Delete every message and every tombstone, then tell the room's sockets.
   *
   * Shared by the public moderator clear and the Worker's /internal/clear, so
   * the count and the messages-reset frame can never describe two different
   * states. The count is taken before the deletes; it counts messages only, as
   * the public route always has.
   *
   * @returns {number}
   */
  _clearLog() {
    const removed = this._count();
    this.sql.exec('DELETE FROM messages');
    this.sql.exec('DELETE FROM deleted');
    this._noteLastMessage();
    this._broadcast({ type: 'messages-reset' });
    return removed;
  }

  /**
   * Write one message, or report that the name is taken.
   *
   * There is no await between the existence check and the insert, and the SQL
   * calls are synchronous, so no other request can interleave inside this
   * method — the check is exact even though it is not a single statement.
   *
   * sender is a column beside the payload rather than something parsed back out
   * of it, so a row records which session name wrote it without opening the
   * payload. It is audit data now; deletion is moderator-only.
   *
   * @param {{ remoteName: string, payload: string, message: object }} checked
   * @param {{ name: string, admin: boolean }} identity
   * @returns {{ stored: boolean, seq: number|null }}
   */
  _store(checked, identity) {
    if ([...this.sql.exec('SELECT 1 AS hit FROM deleted WHERE remote_name = ?', checked.remoteName)].length > 0) {
      return { stored: false, seq: null };
    }
    const existing = [...this.sql.exec('SELECT seq FROM messages WHERE remote_name = ?', checked.remoteName)];
    if (existing.length > 0) return { stored: false, seq: Number(existing[0].seq) };

    this.sql.exec(
      'INSERT OR IGNORE INTO messages (remote_name, time, payload, sender) VALUES (?, ?, ?, ?)',
      checked.remoteName,
      checked.message.time,
      checked.payload,
      identity.name,
    );
    const row = [...this.sql.exec('SELECT seq FROM messages WHERE remote_name = ?', checked.remoteName)];
    return { stored: true, seq: row.length > 0 ? Number(row[0].seq) : null };
  }

  /**
   * Remove a message and remember its name.
   *
   * A moderator (room owner or global admin) may withdraw anything in the room.
   * A normal member may withdraw only messages they themselves sent: the row's
   * stored `sender` column is compared with the session name, so the client's
   * "撤回消息" entry works for own messages while a member still cannot delete
   * somebody else's. A member's attempt against another sender stops before any
   * row is touched, so a 403 is not a partial delete.
   * For a moderator, the tombstone is written whether or not a row matched: a
   * client saying this name is gone is telling us a fact worth keeping, and the
   * row may already have been removed by that same client on an earlier attempt.
   *
   * @param {string} remoteName
   * @param {{ name: string, admin: boolean, owner: boolean, room: string }} identity
   * @returns {Promise<boolean>} false when the caller may not withdraw it
   */
  async _withdraw(remoteName, identity) {
    if (!identity) return false;
    const moderator = Boolean(identity.admin || identity.owner);
    if (!moderator) {
      const rows = [...this.sql.exec('SELECT sender FROM messages WHERE remote_name = ?', remoteName)];
      if (rows.length === 0 || String(rows[0].sender) !== String(identity.name)) return false;
    }
    const attachment = this._attachmentOf(remoteName);
    this.sql.exec('DELETE FROM messages WHERE remote_name = ?', remoteName);
    this.sql.exec(
      'INSERT OR REPLACE INTO deleted (remote_name, at) VALUES (?, ?)',
      remoteName,
      new Date().toISOString(),
    );
    this._noteLastMessage();
    this._broadcast({ type: 'message-removed', remoteName });
    // Best effort, and after the tombstone on purpose: the withdrawal is already
    // durable, so a bucket hiccup must not turn it into a failure the client
    // will keep retrying. Without this the ciphertext would sit in R2 forever
    // after the message it belonged to was withdrawn.
    await this._dropAttachment(attachment, identity.room);
    return true;
  }

  /** The attachment key of a stored message, when it has a safe one. */
  _attachmentOf(remoteName) {
    const rows = [...this.sql.exec('SELECT payload FROM messages WHERE remote_name = ?', remoteName)];
    if (rows.length === 0) return null;
    try {
      const message = JSON.parse(rows[0].payload);
      const path = message && message.attach ? message.attach.path : null;
      return isSafeKey(path) ? path : null;
    } catch {
      return null;
    }
  }

  /**
   * Release one reference to a withdrawn message's attachment.
   *
   * The attachment may be shared: content dedupe stores identical bytes once and
   * lets several messages reference the same object, so a withdrawal must first
   * ask the index whether this was the last reference. The protocol is strict
   * because a wrong order either deletes a file other messages still point at or
   * strands counted bytes:
   *
   *   1. /index/files/release — refs > 1 decrements and answers delete:false;
   *      the last reference flips refs to 0 and answers delete:true.
   *   2. delete:false -> return, the object stays.
   *   3. delete:true  -> delete the R2 object, then /index/files/delete (which
   *      frees its bytes and counts the Class A delete).
   *
   * Everything is best effort because the message's tombstone is already durable
   * and a bucket hiccup must not turn the withdrawal into a retry loop. If the R2
   * delete fails the row keeps refs 0 and its bytes counted (safe overcount) and
   * a later explicit delete or room clear can finish the job.
   *
   * @param {string} key
   * @param {string} room
   * @returns {Promise<void>}
   */
  async _dropAttachment(key, room) {
    if (!key || !this.env.FILES) return;
    const objectKey = room ? room + '/' + key : key;
    if (!isRoomId(room)) {
      // Defensive only: a withdrawal without a room session cannot be
      // reference-counted, so behave like the old single-owner delete.
      try {
        await this.env.FILES.delete(objectKey);
      } catch (err) {
        console.error('attachment delete failed for ' + objectKey + ': ' + (err && err.message ? err.message : String(err)));
      }
      return;
    }
    let released = null;
    try {
      released = await readInternalJson(await callIndex(this.env, '/index/files/release', { room, name: key }));
    } catch (err) {
      console.error('attachment release failed for ' + objectKey + ': ' + (err && err.message ? err.message : String(err)));
      return;
    }
    if (!released || released.ok !== true) {
      console.error('attachment release failed for ' + objectKey);
      return;
    }
    // Another message in this room still references the same bytes: leave the
    // object and the ledger row untouched.
    if (released.delete !== true) return;
    try {
      await this.env.FILES.delete(objectKey);
    } catch (err) {
      // The object may still exist; the row stays at refs 0 with its bytes
      // counted (safe overcount), and cleanup can retry later.
      console.error('attachment delete failed for ' + objectKey + ': ' + (err && err.message ? err.message : String(err)));
      return;
    }
    try {
      const removed = await readInternalJson(await callIndex(this.env, '/index/files/delete', { room, name: key }));
      if (!removed || removed.ok !== true) console.error('attachment ledger delete failed for ' + objectKey);
    } catch (err) {
      console.error('attachment ledger delete failed for ' + objectKey + ': ' + (err && err.message ? err.message : String(err)));
    }
  }

  /**
   * Accept one socket and seed it.
   *
   * Hibernation is why this uses ctx.acceptWebSocket() instead of keeping the
   * socket in a field: an idle room is evicted and bills nothing, and the next
   * frame wakes the object with the sockets still attached. It is also why the
   * class keeps no list of its own — getWebSockets() is the list, and it
   * survives the object being thrown away between messages.
   *
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async _upgrade(request) {
    if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') {
      return fail('expected a WebSocket upgrade', 426);
    }
    const identity = identityOf(request);
    if (!identity) return fail('未登录或登录已过期', 401);
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server, [ROOM_TAG]);
    // Who this socket is, and which room's R2 prefix it uses, has to outlive
    // the object as well as the handshake: serializeAttachment survives
    // hibernation, a field on this object would not, and every later send and
    // delete is attributed through it. owner rides along for the same reason the
    // HTTP identity header does: a delete frame has to check the same permission
    // the HTTP route does, without going back to the index.
    server.serializeAttachment({
      name: identity.name,
      admin: identity.admin,
      owner: identity.owner,
      room: identity.room,
    });

    // Seeded with the same newest page /api/state would return, so a client that
    // connects first has a room to draw; hasMore tells it to page for the rest.
    // A client that already has history sends ?after=<seq> and gets only what
    // it is missing — normally nothing right after a room open, and just the
    // gap on a reconnect. The hello also carries who is online and who is
    // already in the room's voice call, so a fresh page can draw both without a
    // second round trip.
    const after = seedCursor(new URL(request.url).searchParams.get('after'));
    const cutoff = this._historyCutoff(identity);
    const seed = after === null ? this._page(DEFAULT_PAGE, null, cutoff) : this._seedAfter(after, cutoff);
    const hello = {
      type: 'hello',
      serverTime: new Date().toISOString(),
      messages: seed.messages,
      hasMore: seed.hasMore,
      presence: this._presence(),
      call: this._callState(),
    };
    const hidden = this._hiddenCount(cutoff);
    if (hidden > 0) {
      hello.historyGated = true;
      hello.hiddenCount = hidden;
    }
    server.send(JSON.stringify(hello));
    // Everyone else learns about the new socket now; the new socket is included,
    // so a client that ignored the hello's copy still ends up with a live list.
    this._broadcastPresence();
    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * One frame from one client.
   *
   * Ping is answered directly rather than by an alarm: a timer would wake the
   * object on a schedule and undo the hibernation it exists to save, while a
   * client that wants to know the socket is alive can just ask.
   *
   * @param {WebSocket} ws
   * @param {string|ArrayBuffer} message
   */
  async webSocketMessage(ws, message) {
    if (typeof message !== 'string') {
      this._send(ws, { type: 'error', message: 'frames must be UTF-8 JSON text' });
      return;
    }
    if (message.length > MAX_MESSAGE_BYTES) {
      this._send(ws, { type: 'error', message: 'frame is larger than ' + MAX_MESSAGE_BYTES + ' bytes' });
      return;
    }
    let frame;
    try {
      frame = JSON.parse(message);
    } catch {
      this._send(ws, { type: 'error', message: 'frame must be JSON' });
      return;
    }
    if (!frame || typeof frame !== 'object' || Array.isArray(frame)) {
      this._send(ws, { type: 'error', message: 'frame must be a JSON object' });
      return;
    }

    try {
      if (frame.type === 'ping') {
        this._send(ws, { type: 'pong', serverTime: new Date().toISOString() });
        return;
      }
      if (frame.type === 'send') return await this._sendFrame(ws, frame);
      if (frame.type === 'delete') return await this._deleteFrame(ws, frame);
      if (frame.type === 'call-join') return this._callJoinFrame(ws);
      if (frame.type === 'call-leave') return this._callLeaveFrame(ws);
      if (frame.type === 'call-mute') return this._callMuteFrame(ws, frame);
      if (frame.type === 'call-camera') return this._callCameraFrame(ws, frame);
      if (frame.type === 'call-signal') return this._callSignalFrame(ws, frame);
      this._send(ws, { type: 'error', message: 'unsupported frame type: ' + String(frame.type) });
    } catch (err) {
      console.error('socket frame failed: ' + (err && err.stack ? err.stack : String(err)));
      this._send(ws, { type: 'error', message: 'internal error' });
    }
  }

  /**
   * A send frame: the same path as POST /api/messages.
   *
   * The socket remembers who opened it, so from is overwritten here exactly as
   * it is over HTTP: a client may send a from, but it never decides authorship.
   * There is no acknowledgement frame. A stored message is confirmed by the
   * broadcast that follows it, which includes the sender, and a duplicate is by
   * definition already in everyone's list; only a rejection needs a frame of its
   * own.
   */
  async _sendFrame(ws, frame) {
    const identity = socketIdentity(ws);
    if (!identity) {
      this._send(ws, { type: 'error', message: '未登录或登录已过期' });
      return;
    }
    const checked = validateMessage(frame.message);
    if (checked.error) {
      this._send(ws, { type: 'error', message: checked.error });
      return;
    }
    const sealed = sealSender(checked, identity.name);
    if (sealed.error) {
      this._send(ws, { type: 'error', message: sealed.error });
      return;
    }
    const stored = this._store(sealed, identity);
    if (stored.stored) {
      this._noteActivity();
      this._broadcast({ type: 'message-added', message: { ...sealed.message, seq: stored.seq } });
    }
  }

  /** A delete frame: the same path as POST /api/messages/delete, admin or owner only. */
  async _deleteFrame(ws, frame) {
    const identity = socketIdentity(ws);
    if (!identity) {
      this._send(ws, { type: 'error', message: '未登录或登录已过期' });
      return;
    }
    const remoteName = resolveRemoteName(frame);
    if (!remoteName) {
      this._send(ws, { type: 'error', message: 'delete needs remoteName (msg_<id>.json) or id' });
      return;
    }
    const removed = await this._withdraw(remoteName, identity);
    if (!removed) this._send(ws, { type: 'error', message: '没有权限' });
  }

  /**
   * The close frame the client sent.
   *
   * Closing again completes the handshake for a peer that is waiting on it.
   * 1005 and 1006 are reserved and cannot go on the wire, so they become 1000.
   */
  async webSocketClose(ws, code) {
    const safe = code === 1005 || code === 1006 ? 1000 : code;
    try {
      ws.close(safe);
    } catch {
      // The peer is already gone; there is nothing left to close.
    }
    // A closed tab leaves the room (and any voice call) immediately: presence is
    // how everyone else learns about it.
    this._socketGone(ws);
  }

  /** A socket failed. Log it and drop it; there is no frame worth sending. */
  async webSocketError(ws, error) {
    console.error('socket error: ' + (error && error.message ? error.message : String(error)));
    try {
      ws.close(1011, 'socket error');
    } catch {
      // Already closed.
    }
    this._socketGone(ws);
  }

  /** Send one frame to one socket, ignoring a peer that vanished mid-send. */
  _send(ws, frame) {
    try {
      ws.send(JSON.stringify(frame));
    } catch {
      // A dead socket must not take the caller down with it.
    }
  }

  /**
   * Who is online in this room right now.
   *
   * Derived from the platform's socket list, never from a stored table, so it
   * cannot go stale: a hibernated socket is still in getWebSockets(), and a
   * closed one is not. One account may have several tabs open; they are folded
   * into one row, with the strongest flags it presented.
   *
   * @param {WebSocket|null} [exclude] a socket that is closing and must not count
   * @param {Set<string>|null} [excludeNames] lowercase names to leave out
   * @returns {Array<{name: string, admin: boolean, owner: boolean}>}
   */
  _presence(exclude = null, excludeNames = null) {
    const seen = new Map();
    for (const ws of this.ctx.getWebSockets(ROOM_TAG)) {
      if (ws === exclude) continue;
      const identity = socketIdentity(ws);
      if (!identity) continue;
      if (excludeNames && excludeNames.has(identity.name.toLowerCase())) continue;
      const key = identity.name.toLowerCase();
      const existing = seen.get(key);
      if (!existing) {
        seen.set(key, { name: identity.name, admin: identity.admin === true, owner: identity.owner === true });
        continue;
      }
      existing.admin = existing.admin || identity.admin === true;
      existing.owner = existing.owner || identity.owner === true;
    }
    return Array.from(seen.values()).sort((a, b) => a.name.localeCompare(b.name, 'zh'));
  }

  /**
   * The room's voice call membership, ordered by join time.
   *
   * Also sweeps rows whose account is no longer online: a socket can disappear
   * without its close handler running (for example when the platform drops a
   * hibernated socket), and a stale row would show a ghost participant forever.
   *
   * @returns {Array<{name: string, muted: boolean, camera: boolean}>}
   */
  _callState() {
    const online = new Set(this._presence().map((member) => member.name.toLowerCase()));
    const rows = [...this.sql.exec('SELECT name, muted, camera, joined_at FROM call_members ORDER BY joined_at ASC')];
    const members = [];
    for (const row of rows) {
      const name = String(row.name);
      if (!online.has(name.toLowerCase())) {
        this.sql.exec('DELETE FROM call_members WHERE name = ? COLLATE NOCASE', name);
        continue;
      }
      members.push({ name, muted: Number(row.muted) === 1, camera: Number(row.camera) === 1 });
    }
    return members;
  }

  /** Is this name one of the call's current participants? */
  _inCall(name) {
    return this._callState().some((member) => sameName(member.name, name));
  }

  /**
   * Send one frame to every socket of one account.
   *
   * A name can be connected from more than one tab; signalling goes to all of
   * them, and the tab that is not in the call simply ignores it.
   *
   * @param {string} name
   * @param {object} frame
   * @returns {number} how many sockets accepted it
   */
  _sendTo(name, frame) {
    let sent = 0;
    const text = JSON.stringify(frame);
    for (const ws of this.ctx.getWebSockets(ROOM_TAG)) {
      const identity = socketIdentity(ws);
      if (!identity || !sameName(identity.name, name)) continue;
      try {
        ws.send(text);
        sent += 1;
      } catch {
        // One broken socket must not stop the other tabs from being told.
      }
    }
    return sent;
  }

  /** Tell everyone the current online list. */
  _broadcastPresence() {
    this._broadcast({ type: 'presence', members: this._presence() });
  }

  /** Tell everyone who is in the voice call. */
  _broadcastCallState() {
    this._broadcast({ type: 'call-state', members: this._callState() });
  }

  /**
   * One socket just went away: drop it from the call when it was the account's
   * last socket, and refresh the online list for everybody else.
   *
   * @param {WebSocket} ws
   */
  _socketGone(ws) {
    const identity = socketIdentity(ws);
    if (!identity) return;
    const stillOnline = this._presence(ws).some((member) => sameName(member.name, identity.name));
    if (!stillOnline) {
      const rows = [...this.sql.exec('SELECT name FROM call_members WHERE name = ? COLLATE NOCASE', identity.name)];
      if (rows.length > 0) {
        this.sql.exec('DELETE FROM call_members WHERE name = ? COLLATE NOCASE', identity.name);
        this._broadcastCallState();
      }
    }
    this._broadcast({ type: 'presence', members: this._presence(ws) });
  }

  /** A call-join frame: this account joins (or starts) the room's voice call. */
  _callJoinFrame(ws) {
    const identity = socketIdentity(ws);
    if (!identity) {
      this._send(ws, { type: 'error', message: '未登录或登录已过期' });
      return;
    }
    this._callState(); // sweep ghosts before answering
    this.sql.exec(
      'INSERT OR REPLACE INTO call_members (name, joined_at, muted, camera) VALUES (?, ?, 0, 0)',
      identity.name,
      new Date().toISOString(),
    );
    this._broadcastCallState();
  }

  /** A call-leave frame: this account leaves the call. */
  _callLeaveFrame(ws) {
    const identity = socketIdentity(ws);
    if (!identity) {
      this._send(ws, { type: 'error', message: '未登录或登录已过期' });
      return;
    }
    this.sql.exec('DELETE FROM call_members WHERE name = ? COLLATE NOCASE', identity.name);
    this._broadcastCallState();
  }

  /**
   * A call-camera frame: the participant's camera state, for everyone's UI.
   *
   * The Worker never touches the video: the camera stream travels inside the
   * peer connections, and this flag only tells the other tabs which tile should
   * show a live picture instead of the participant's avatar.
   */
  _callCameraFrame(ws, frame) {
    const identity = socketIdentity(ws);
    if (!identity) {
      this._send(ws, { type: 'error', message: '未登录或登录已过期' });
      return;
    }
    const camera = frame.enabled === true ? 1 : 0;
    this.sql.exec('UPDATE call_members SET camera = ? WHERE name = ? COLLATE NOCASE', camera, identity.name);
    this._broadcastCallState();
  }

  /** A call-mute frame: the participant's microphone state, for everyone's UI. */
  _callMuteFrame(ws, frame) {
    const identity = socketIdentity(ws);
    if (!identity) {
      this._send(ws, { type: 'error', message: '未登录或登录已过期' });
      return;
    }
    const muted = frame.muted === true ? 1 : 0;
    this.sql.exec('UPDATE call_members SET muted = ? WHERE name = ? COLLATE NOCASE', muted, identity.name);
    this._broadcastCallState();
  }

  /**
   * A call-signal frame: relay one WebRTC offer/answer/ICE candidate to one
   * participant.
   *
   * Both ends must be in the call: signalling is peer-to-peer setup inside an
   * established room call, not a general message bus, so a member cannot use it
   * to push arbitrary frames at somebody who never joined.
   */
  _callSignalFrame(ws, frame) {
    const identity = socketIdentity(ws);
    if (!identity) {
      this._send(ws, { type: 'error', message: '未登录或登录已过期' });
      return;
    }
    const to = typeof frame.to === 'string' ? frame.to : '';
    if (to === '' || to.length > 200) {
      this._send(ws, { type: 'error', message: 'call-signal needs a recipient name' });
      return;
    }
    if (!frame.data || typeof frame.data !== 'object' || Array.isArray(frame.data)) {
      this._send(ws, { type: 'error', message: 'call-signal needs a data object' });
      return;
    }
    let size = 0;
    try {
      size = JSON.stringify(frame.data).length;
    } catch {
      this._send(ws, { type: 'error', message: 'call-signal data must be JSON' });
      return;
    }
    if (size > MAX_CALL_SIGNAL_BYTES) {
      this._send(ws, { type: 'error', message: '呼叫信令过大' });
      return;
    }
    const inCall = this._callState();
    if (!inCall.some((member) => sameName(member.name, identity.name)) || !inCall.some((member) => sameName(member.name, to))) {
      this._send(ws, { type: 'error', message: '通话没有连接' });
      return;
    }
    if (this._sendTo(to, { type: 'call-signal', from: identity.name, data: frame.data }) === 0) {
      this._send(ws, { type: 'error', message: '对方不在线' });
    }
  }

  /**
   * Send one frame to every socket in the room.
   *
   * getWebSockets() reads the platform's own list, hibernated sockets included,
   * which is what lets this object broadcast without holding anything in memory.
   */
  _broadcast(frame) {
    const text = JSON.stringify(frame);
    for (const ws of this.ctx.getWebSockets(ROOM_TAG)) {
      try {
        ws.send(text);
      } catch {
        // One broken socket must not stop the others from being told.
      }
    }
  }
}
