# Shadow

Telegram bot + website , on Cloudflare Workers.

## What is this project?

Shadow is a single Cloudflare Worker that does two things at once:

1. **Telegram bot** (route `POST /telegram`) — with [grammY](https://grammy.dev), currently focused on managing users' Telegram channels.

   **Chess** is available as `/chess` — see [docs/CHESS.md](./docs/CHESS.md).
   **Scheduled post copy** (`/schedule`) copies posts from other channels into your
   channel and publishes them after a delay, so you can edit them first. Sources can be
   channels where the bot is an admin (instant webhook) **or public channels where the bot
   is not a member at all** (read from the `t.me/s/…` web preview). Accounts on **X** can be
   connected the same way (new tweets queued in full: text, expanded links, up to 4 photos,
   video link) — **currently suspended** behind `X_SOURCES_ENABLED` until the reading bridge is
   hosted; the feature is complete and tested, only switched off — see
   [docs/SCHEDULED-POSTS.md](./docs/SCHEDULED-POSTS.md).

2. **website** (rest of the routes) — a static site with a heaven/hell theme (gold and white on top, crimson and purple on the bottom), Persian and right-to-left.

Both parts are served from a single Worker and rely on **D1** (SQLite) and **KV** as database/temporary storage.

## Stack

- **Runtime:** Cloudflare Workers — the whole `src` tree is TypeScript with `strict`, `noUnusedLocals` and `noUncheckedIndexedAccess` (`npm run typecheck`)
- **Telegram Bot:** [grammY](https://grammy.dev) (inline keyboards; بدون پلاگین گفت‌وگو)
- **Database:** Cloudflare D1
- **Caching:** Cloudflare KV (throttling error reporting)
- **Test:** Vitest + `@cloudflare/vitest-pool-workers` — some tests run with mocks, some run directly on real D1 (test version)

## Setup

```bash
npm install

# Execute database schema — all statements have IF NOT EXISTS, so it's safe on
# already deployed databases
npx wrangler d1 execute <database_name> --remote --file=./src/telegram/db/schema.sql

# Set secrets
npx wrangler secret put TELEGRAM_TOKEN
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET

npx wrangler deploy
```

After deploy, register the Telegram webhook with the same secret:

```
https://api.telegram.org/bot<TELEGRAM_TOKEN>/setWebhook?url=https://<your-worker-domain>/telegram&secret_token=<TELEGRAM_WEBHOOK_SECRET>
```

## Shadow in Telegram groups

Add Shadow to a group, then use `/start@YourBotName` in the group or forum topic. `/help`, `/chess` and `/echo` work there by default; include `@YourBotName` if Telegram does not deliver an unqualified command. These commands do not require group admin permissions or a change to Telegram's privacy mode.

Send `شدو` or `Shadow` by itself to open the same menu without a slash command. This works in private chats and in groups when Telegram delivers the message. Case and surrounding whitespace do not matter. Extra words and punctuation prevent a match. Active input prompts take priority. For a stand-alone group message that isn't a reply, Shadow must already be an admin in that group or have [Group Privacy disabled in BotFather](https://core.telegram.org/bots/features#privacy-mode), which requires re-adding Shadow to existing groups. Both options allow Telegram to deliver other group messages as well. To keep Group Privacy on without making Shadow an admin, reply to an existing Shadow message that isn't asking for input, or use `/start@YourBotName`.

The bot sends its menu as a reply to the person who opened it. Only that person can use its buttons or respond to its prompts, even if another member is a Telegram group admin. The one exception is a separate two-player chess invitation: another member can join it, and then only those two players can use that board. A reply must be in the same group and topic, to the specific prompt. The public group features are help, chess and plain-text echo. A founder or developer can turn each of these off independently from **Admin panel → Public group features**. They are on by default. Turning a feature off stops its group commands, old buttons and pending replies; it does not erase messages or change DMs.

Shadow founders and developers can use channel management, scheduling, drafts, personal statistics and bot settings directly in a group. Action handlers keep their channel and role checks; a Telegram group administrator does not automatically have these permissions. **Everyone in the group can read the output**, including channel details and any draft a manager opens. Never send credentials, banking information or other secrets in a group. Use the private chat when the group should not see what you are doing. Start a fresh owner-bound menu with `/start` if an old menu no longer works.

Group forms require replies to Shadow's prompts rather than unqualified texts or forwards. For channel registration or source setup, a manager can reply with the channel's public username or numeric ID if their client cannot forward as a reply. The existing private sessions are separate. Scheduled posts still go to their configured channels and automatic queue notifications are not redirected to the group. A manager can open the queue and draft details from the group menu.

`/seterrorlog` still designates a log group, in the intended topic. It requires both the existing Shadow admin role and a current Telegram owner/admin role in a group without a public username. Use a group limited to trusted members; Telegram group membership can change.

## حالت اتحادیه

بنیان‌گذار در گفت‌وگوی خصوصی با شدو از «پنل مدیریت ← حالت اتحادیه» یا دستور `/alliance` می‌تواند یک کانال و یک گپ را با انتخاب‌گر تلگرام مشخص کند. بنیان‌گذار و شدو باید از قبل در هر دو مقصد ادمین باشند و شدو در کانال اجازهٔ انتشار پست داشته باشد. لازم نیست کانال را در فهرست کانال‌های شدو ثبت کنید. برای گپ تالار، انتخاب برای کل گپ است، نه یک تاپیک خاص.

انتخاب جدید فقط پس از تأیید جای جفت قبلی را می‌گیرد. «خروج از حالت اتحادیه» هر دو مقصد اتحادیه را غیرفعال می‌کند و به ثبت کانال، زمان‌بندی یا تنظیمات دیگر دست نمی‌زند. این مرحله فقط مقصدها را ذخیره می‌کند؛ هنوز پست اتحادیه نمی‌فرستد و محتوای پیام‌های عادی را تغییر نمی‌دهد.

در گپ فعال اتحادیه، با `/start` یا صدا زدن «شدو» یا `Shadow`، منوی حالت اتحادیه خودکار باز می‌شود. این منو در همان تاپیک می‌ماند و فقط کسی که آن را باز کرده می‌تواند از دکمه‌هایش استفاده کند. نتیجهٔ بررسی عضویت فقط به همان کاربر نشان داده می‌شود. دکمهٔ مشارکت، گفت‌وگوی خصوصی شدو را مستقیم در بخش مشارکت باز می‌کند چون انتخاب‌گر کانال تلگرام فقط در گفت‌وگوی خصوصی کار می‌کند. فهرست کانال‌ها و تنظیمات بنیان‌گذار در گپ نمایش داده نمی‌شوند. در گپ‌های دیگر و در شروع معمولی گفت‌وگوی خصوصی همان منوی عادی باز می‌شود.

اعضای هر دو مقصد، در گفت‌وگوی خصوصی از منوی «مشارکت در اتحادیه» یا با دستور `/alliance_join`، کانال‌های خود را یکی‌یکی از فهرست تلگرام انتخاب و تأیید می‌کنند. ادمین بودن کافی است و مالک بودن یا ثبت قبلی کانال در شدو لازم نیست. شدو باید در کانال شرکت‌کننده ادمین باشد و اجازهٔ انتشار پست داشته باشد. کانال اصلی اتحادیه را نمی‌شود به فهرست اضافه کرد.

هر عضو در این بخش کانال‌هایی را می‌بیند که خودش ثبت کرده است. بنیان‌گذار فهرست کامل را می‌بیند و می‌تواند کانالی را از اتحادیه حذف کند. هر ادمین فعلی کانال هم می‌تواند همان کانال را انتخاب و انصرافش را تأیید کند، حتی اگر دیگر عضو اتحادیه نباشد. خروج از حالت اتحادیه یا فعال‌سازی مقصدهای جدید، فهرست دورهٔ قبلی را از دسترس خارج می‌کند؛ کانال‌ها به دورهٔ جدید منتقل نمی‌شوند. این کار ثبت عادی، دسترسی تلگرام یا انتشار پست را تغییر نمی‌دهد.

## Optional: higher quality from public Telegram sources

Shadow can use a [separate read-only Telegram media service](services/mtproto-reader/README.md) to fetch the largest available media for explicitly approved public channels. The existing document/inline setting still applies, and the feature is off unless configured.

## مدیریت دکمه‌های ربات

بنیان‌گذار و توسعه‌دهنده می‌توانند با `/buttons` یا از «پنل مدیریت ← مدیریت دکمه‌ها» ابتدا «چت خصوصی» یا «گپ گروهی» را انتخاب کنند. بعد از منوی اصلیِ همان محیط مثل منوی معمول شدو به بخش دلخواه بروند و «تغییر دکمه» را بزنند تا فقط دکمه‌های همان بخش را ویرایش کنند. «خروج» به منوی عادیِ گفت‌وگوی فعلی برمی‌گردد. کانال نمونه و دکمه‌های عملیاتی در پیش‌نمایش کاری در ربات انجام نمی‌دهند. مدیریت از چت خصوصی یا منوی اختصاصی خودشان در گروه در دسترس است. دکمه‌های قابل مدیریت را می‌شود تغییر نام داد، پنهان کرد یا به رنگ سبز، آبی، قرمز درآورد یا به «رنگ خودکار» برگرداند. در هر دو محیط، دکمه‌های اطلاعاتی به‌طور خودکار آبی، دکمه‌های شروع یا انجام کار سبز و دکمه‌های بازگشت، لغو یا حذف قرمز هستند. رنگ‌هایی که قبلاً دستی انتخاب شده‌اند حفظ می‌شوند. برای بازگرداندن دکمه، «دکمه‌های پنهان» را باز کنید. دکمهٔ جدید فقط میان‌بری به یکی از بخش‌های موجود شدو است و می‌شود مقصدش را تغییر داد. مجوز بخش مقصد تغییر نمی‌کند.

هر چیدمان بین کاربران همان محیط مشترک است: یکی برای همهٔ چت‌های خصوصی و یکی برای همهٔ گروه‌ها، نه یک چیدمان برای هر گروه. تنظیمات ذخیره‌شدهٔ قبلی در چت خصوصی می‌مانند و چیدمان گروه از دکمه‌های پیش‌فرض شروع می‌شود. تغییرها روی منوهای تازه یا دوباره بازشده اعمال می‌شوند و پیام‌های قبلی بازنویسی نمی‌شوند. پنهان کردن دکمه، قابلیت مربوط را غیرفعال نمی‌کند. تنظیمات قابلیت‌های عمومی گروه و محدودیت مالک منو همچنان برقرارند. دکمه‌های ثابت بازگشت و خانه و کنترل‌های عملیات جاری (مثل تأیید و لغو یا حرکت مهره) رنگ خودکار دارند ولی در ویرایشگر قابل تغییر نیستند. هر بخش در هر محیط تا ۸ میان‌بر نمایان و مجموعاً تا ۶۴ میان‌بر نمایان و پنهان نگه می‌دارد.

### Idle buttons

A menu or notification with action buttons stays active for five minutes after it appears or its last button press. A different message or unrelated chat activity does not renew it. Expired buttons no longer run actions; the minute cron removes the keyboard without deleting the message. Use `/start` to open a fresh menu. Drafts, scheduled posts, games, and typed-reply timeouts are unchanged. The bot can't see old keyboards until someone taps them, so messages sent before this change are not proactively updated.

To change the timeout for newly shown or used keyboards, set the optional Worker variable `TELEGRAM_BUTTON_IDLE_SECONDS` (whole seconds, `1` through `86400`; default `300`). The minute cron normally removes buttons on the next tick after the deadline; delays or retries can leave already-inactive buttons visible longer. The bot creates the small D1 bookkeeping table on first use if it isn't present.

### Temporary setup replies

In private chats, Shadow removes selected standalone setup prompts (such as button names and custom publish delays), input-correction hints, and progress-only replies after 20 minutes. The existing input windows do not change: a prompt may still be visible after it stops accepting replies. The minute cron normally removes eligible replies on its next tick; busy periods or Telegram errors can delay cleanup.

Shadow does not scan chat history or delete messages that users sent. Menus, save and cancellation confirmations, queue previews, publication notices, channel posts, and error logs are outside this cleanup. If a temporary prompt leads to a result, the result is sent as a separate, permanent message. The bot creates its D1 cleanup table on first use if needed.

## Test

```bash
npm test
```

---

## 🧭 مستندات معماری

طراحی «Shadow به‌عنوان دستیار همه‌کاره» (مدیریت کانال/چت، شطرنج، ادغام زیرنویس با ویدیو):

| سند                                                                     | محتوا                                                                                            |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md)                        | معماری هدف: لایه‌ی هسته‌ی خالص، پورت‌ها، آداپتورها، پلاگین‌ها، مدل داده، سطح اجرا، امنیت، تست.   |
| [`docs/ROADMAP.md`](./docs/ROADMAP.md)                                  | نقشه‌ی راه فاز‌به‌فاز با قدم‌های PR-اندازه و معیار پذیرش هر قدم.                                 |
| [`docs/MEDIA-PLANE.md`](./docs/MEDIA-PLANE.md)                          | سطح اجرا: سرور Bot API محلی تلگرام (سقف ۲GB)، نود ffmpeg، پروتکل امن، ریسک‌ها.                   |
| [`docs/CHESS.md`](./docs/CHESS.md)                                      | فیچر شطرنج: مدل داده، الگوی callback، سطوح موتور، تست‌ها و محدودیت‌ها.                           |
| [`docs/SCHEDULED-POSTS.md`](./docs/SCHEDULED-POSTS.md)                  | کپی و زمان‌بندی پست: صف در D1، کرون دقیقه‌ای، پنجرهٔ ویرایش، آلبوم‌ها، تضمین‌های ضدپست‌تکراری.    |
| [`docs/SCHEDULED-POSTS.md#۱۷-حساب-x-توییتر`](./docs/SCHEDULED-POSTS.md) | منابع X (توییتر): انتخاب ارائه‌دهنده (API رسمی/RSS)، کنترل هزینه، محدودیت‌های محتوایی.           |
| [`docs/PERF.md`](./docs/PERF.md)                                        | اندازه‌گیری تیک کرون: تعداد کوئری و زمان، خط پایه‌ی محلی، و نحوه‌ی خواندن اعداد در Workers Logs. |

خلاصه‌ی یک‌خطی معماری: **Worker فقط تصمیم می‌گیرد و هماهنگ می‌کند؛ ffmpeg/Stockfish روی یک
سطح اجرای جدا اجرا می‌شوند؛ حالت زنده در Durable Objects، رکورد در D1، فایل در R2.**
دلیل: هر ایزوله‌ی Worker فقط ۱۲۸MB حافظه دارد، ffmpeg نمی‌تواند اجرا کند، و `getFile` تلگرام
در نسخه‌ی ابری سقف ۲۰MB دارد.

---

## 📋 TODO

### Website

- [x] Completely removing dependency on `env.ASSETS` — everything directly from the code Worker (bundled files) is served
- [x] 301 redirect from `.html` addresses to canonical version (while preserving query string)
- [x] `robots.txt`
- [x] Basic security headers (CSP, X-Frame-Options, X-Content-Type-Options, Referrer-Policy)
- [x] Correct behavior for `HEAD` and returning 405 for unauthorized methods
- [ ] Create a search menu

### Telegram bot

- [x] Removing dead and unused code (old and incompatible version of channel management, wrong imports with upper/lower case)
- [x] Webhook Secret validation (prevents processing of fake updates that do not come from Telegram)
- [x] Global error handling system (`withErrorHandling`, throttling error reporting with KV, `UserFacingError`/`CriticalError` classes)
- [x] Telegram rate limits: a `429` is retried once after `retry_after` at the API layer, and a rate-limited screen edit keeps the current message instead of sending a duplicate
- [x] Fix "body already used" bug in webhook error reporting path (clone `request` before it is consumed by handler)
- [x] Cache bot instance at the level isolate, instead of building from scratch on every request
- [x] `FEATURES` structure in `main-tel.ts` to add new features without cluttering the main file
- [x] Main menu with inline buttons (`homeInlineKeyboard`)
- [x] Automatic registration of users who interact directly with the bot (private chat, command or reply to the bot in the group) in D1
- [x] Automatic cleaning of inactive users (more than 30 days without interaction), except users with role >= VIP — with daily Cron Trigger + notification to admins
- [x] Mute/unmute the cron report messages (daily cleanup, channel-admin sync) from the admin panel (`m:ad` → 🔔) — individual switches per cron plus a master switch; the jobs themselves always keep running
- [x] **Add channel** feature: forward a post from the channel → verify admin/ownership User on the same channel (`getChatMember`) → Register in D1
- [x] Detailed and separate error messages for each case (channel not recognized / bot not yet admin of the channel / user not admin)
- [x] Bug fix: auto-forwarded posts from a channel to its connected chat group are no longer mistakenly considered as attempts to register the channel (this feature is only enabled in private chat with the bot)
- [x] "My channels" feature
- [x] Vitest test suite, including real tests on D1 (not mock) for the logic of the user and channel database
- [x] Regression coverage for the body-already-used bug, channel forwarding detection, and user "direct interaction" definition
- [x] **Chess** (`/chess`): engine with 4 levels (pure negation search in the Worker), shared two-player games in groups, local play, inline 8×8 keyboard, undo, resignation, PGN export, per-user stats
- [x] Pure chess core in `src/core/chess` with perft-verified move generation (6 standard positions) and 100% unit-test coverage of FEN/SAN/rules
- [x] **Scheduled post copy** (`/schedule` + `/post`): copy posts from a source channel (or a manual forward) into a target channel and publish them after a delay, so the admin can edit the text/caption, reschedule, cancel or publish now — see [`docs/SCHEDULED-POSTS.md`](./docs/SCHEDULED-POSTS.md)
- [x] **Sources where the bot is not a member**: public channels are polled through the `t.me/s/<username>` web preview (text/photo/small video, polled once a minute, media converted to durable `file_id`s), with an automatic offer when a forwarded channel rejects the bot as non-admin
- [x] **X (Twitter) sources** _(suspended — code ships off by default behind `X_SOURCES_ENABLED`, until a stable RSS bridge or API key is in place; turning it on is one variable)_: connect one or more `@handle`s to a target channel; new tweets are queued in full (text with expanded `t.co` links, `note_tweet` long text, up to 4 photos spooled to durable `file_id`s, video kept as a link) and published on schedule. Reads through the official X API (`X_BEARER_TOKEN`) or a self-hosted RSS bridge (`X_RSS_TEMPLATE`); never scrapes X. Built as a platform-agnostic scanner (`src/core/sources/`) so more websites can be added as adapters — see [`docs/SCHEDULED-POSTS.md`](./docs/SCHEDULED-POSTS.md)
- [ ] Use Gemini
- [x] Menu buttons ("Admin Panel", "Settings", "Statistics", "Help", "Support") all have handlers — role-gated where needed
- [ ] UI for managing registered channels from within "My Channels" (now just a raw text list; no delete channel button)
- [x] Hierarchical roles (`role`) replace `is_admin` / `is_vip`; founder panel + `/setrole` for privilege management
- [ ] Store statistics from each purge run (number of users removed over time) in a small table, instead of just logging, so it can be tracked
- [ ] Rate limit on the ability to add channels, so that someone can't overload the forwards with too many requests Increase `getChatMember`

### Chess (next steps)

- [ ] Clocks (per-move time control) with Durable Object alarms
- [ ] Play by position/FEN, board image renderer, puzzle mode
- [ ] Engine-vs-engine simulation with reproducible PGN (seeded)
- [ ] Stronger opponent via Stockfish on the execution plane (`MEDIA-PLANE.md`)

### Infrastructure

- [x] Full migration to TypeScript: no `.js` files under `src`, everything type-checked under `strict`
- [x] Committing essential files that were previously mistakenly gitignored (`package.json`, `tsconfig.json`, `wrangler.jsonc`, `package-lock.json`, `vitest.config.js`, `test/`)
- [x] GitHub Actions on every push/PR: `typecheck`, `typecheck:core`, `prettier --check`, `wrangler deploy --dry-run`, `vitest run`
- [ ] Migrate to `wrangler d1 migrations` instead of manually running `schema.sql` on remote database (safer and more trackable for future schema changes)
- [ ] A health-check endpoint (e.g. `GET /health`) that returns the connection status to D1/KV — for monitoring and uptime checks
- [ ] A `.dev.vars.example` file that documents all the secrets/environment variables needed by the project (without the actual values), for faster setup by anyone who is just cloning the project
