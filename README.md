# Post Once

Send one flyer in a WhatsApp group. It goes live on a Facebook Page, Instagram, LinkedIn and a WhatsApp Channel by itself, and the group gets a reply saying where it was posted.

Total cost: Rs. 0.

## Posting a flyer

Send an **image** in the group with a caption that starts with **#post**:

| Caption | What happens |
|---|---|
| `#post Join us for Code Night!` | Published on all four platforms now |
| `#post 8pm Join us for Code Night!` | Published at 8 pm (tomorrow, if 8 pm has passed) |
| `#post tomorrow 9:30am Join us!` | Published tomorrow at 9:30 am |

`#post` and the time are removed before publishing. For a scheduled flyer, reply `#now` to publish it right away or `#cancel` to stop it.

Everything else is ignored: normal chat, images without a caption, and images whose caption does not start with `#post`. If a captioned image is missing the tag, the bot replies with a reminder.

## Setup (once)

You need a Windows computer, [Node.js](https://nodejs.org) 22.16 or newer, and a spare WhatsApp number. Do not use your personal number: WhatsApp can ban numbers that use unofficial tools.

**1. Create the accounts**
- A WhatsApp group that includes the spare number.
- A WhatsApp Channel created by the spare number, or with that number as an admin.
- A Facebook Page.
- An Instagram **Business or Creator** account linked to that Page.
- A LinkedIn account for testing.

**2. Connect them in Buffer**
- Create a free [Buffer](https://buffer.com) account and connect the Page, Instagram and LinkedIn. The free plan allows exactly three.
- Publish one test post from Buffer to all three, and check that it is visible when you are logged out.
- Create an API key under [Settings, API](https://publish.buffer.com/settings/api) with every permission ticked.

**3. Start the app**
- Double-click `start.bat`. The first start installs what it needs, then the setup page opens at http://localhost:3000.
- Follow the four steps on the page: scan the QR code, choose the group, paste the Channel link, paste the Buffer key.
- When the page says **Ready for the next flyer**, you are done.

Keep the window open and the computer awake: turn off sleep under Windows Settings, System, Power. The app remembers everything, so next time just double-click `start.bat`.

## Run it online (optional)

The app can also run on [Render](https://render.com) without your computer, using only free plans. The code is the same: with a `DATABASE_URL` it stores everything in an online Postgres database, and with an `ADMIN_PASSWORD` its pages need a password.

**1. Database.** Create a free [Supabase](https://supabase.com) project. Give it a long database password made of letters and numbers only, and keep it. Then choose **Connect**, **Session pooler**, copy the address, and replace the `[YOUR-PASSWORD]` part, brackets included, with that password.

**2. Render.** Put this repository on GitHub. In Render choose **New**, **Blueprint**, and pick the repository; `render.yaml` fills in the rest. Render asks for two values:

| Name | Value |
|---|---|
| `DATABASE_URL` | The Supabase address from step 1 |
| `ADMIN_PASSWORD` | A new password of at least 12 characters, for opening the setup page |

**3. Keep it awake.** Free Render apps sleep after 15 minutes without visitors. In a free [UptimeRobot](https://uptimerobot.com) account, add an HTTP monitor for `https://YOUR-APP.onrender.com/health` every 5 minutes.

**4. Move over from the laptop.** On the laptop's setup page choose **Unlink this number**, then close the app. Open the Render address, log in, and do the four setup steps there. To go back to the laptop, do the same in the other direction.

**Use only one copy at a time.** If the laptop and Render are both linked to WhatsApp, every flyer is published twice.

Scheduled times use Sri Lanka time. Change `TZ` in `render.yaml` for another country.

## Tools

| Tool | Job |
|---|---|
| [Node.js](https://nodejs.org) | Runs the app, and stores its data in SQLite |
| [Baileys](https://baileys.wiki) | Reads the WhatsApp group, replies in it, posts to the Channel |
| [Buffer API](https://developers.buffer.com) (free plan) | Publishes to Facebook, Instagram and LinkedIn |
| [Render](https://render.com), [Supabase](https://supabase.com), [UptimeRobot](https://uptimerobot.com) | Only for running it online, all on free plans |
| [sharp](https://sharp.pixelplumbing.com) | Prepares the images |
| Claude Code | Used to write the code |

## How it works

```
WhatsApp group
   | image + "#post caption"
   v
Check the rule, skip duplicates, save the flyer
   |
   +--> WhatsApp Channel     (Baileys)
   +--> Facebook Page        (Buffer)
   +--> Instagram            (Buffer, padded to fit)
   +--> LinkedIn             (Buffer)
   |
   v
Reply in the group: ✅ or ❌ for each platform, with links
```

- **All platforms at the same time.** One failing does not stop the others, and **Try again** on the status page repeats only that one.
- **Any flyer shape.** Instagram refuses tall images such as A4, so those get a blurred border. Nothing is cropped.
- **No double posts.** If an answer from Buffer gets lost, the app first checks whether the post exists. The same flyer and caption sent twice within an hour goes out once.
- **Survives restarts.** Interrupted posts are finished on the next start, and flyers sent while the app was off are picked up for up to 6 hours.
- **Captions fit.** WhatsApp marks like `*bold*` are removed on other platforms, and very long captions are shortened for Instagram (2,200 characters) and LinkedIn (3,000).

| File | What is in it |
|---|---|
| `src/caption.js` | The `#post` rule, times and caption limits |
| `src/image.js` | Image preparation |
| `src/whatsapp.js` | WhatsApp group and Channel |
| `src/buffer.js` | Facebook, Instagram and LinkedIn |
| `src/publisher.js` | The workflow, schedule, retries and group reply |
| `src/web.js`, `src/login.js`, `public/` | Setup and status page, and its password |
| `src/db.js`, `src/postgres.js` | Storage on this computer or online |
| `render.yaml` | Settings for Render |

Run the tests with `npm test`.

## Keys and privacy

There are no keys or passwords in the code. The Buffer key, WhatsApp login and flyers are stored in the `data` folder on this computer, which Git ignores. Never share that folder: it gives access to the WhatsApp account. The setup page can only be opened on this computer.

When it runs online, that data is in your Supabase database instead, and the two secrets are in Render's environment settings. The connection to the database is encrypted and checked, and the setup page needs the password.

## If something goes wrong

| Problem | Fix |
|---|---|
| Nothing happens after posting | Check that the status page says Ready, the group is the right one, and the caption starts with `#post` |
| A platform says it is disconnected | Reconnect it in Buffer, choose **Check accounts again** in Setup, then **Try again** |
| WhatsApp asks for a new QR code | The number was unlinked on the phone. Scan the code again |
| "Another copy of this app is using this number" | Close the other copy and restart this one |
| The Render page says "Cannot start" in its logs | The message names the setting to correct under **Environment** |
| The Render page is slow to open | It was asleep. Check the UptimeRobot monitor |
| Something else | Look in `data/app.log`, or in **Logs** on Render |
