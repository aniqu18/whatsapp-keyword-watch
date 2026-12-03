# WhatsApp keyword watch

Watches chosen WhatsApp groups and notifies you when a message contains one of your terms.

## Setup
```bash
npm install
cp config.example.json config.json
npm run groups      # first run shows a QR: WhatsApp → Settings → Linked devices → Link a device
```
Copy the exact group name(s) into `config.json`, then:
```bash
npm start
```

## Web UI
While the watcher runs, open **http://localhost:8080** (or `http://<server-address>:8080` from another machine) to:
- add/remove search terms and tick which groups to watch (changes apply instantly, no restart)
- pause/resume alerts, set the ntfy topic, send a test notification
- see recent matches, and link WhatsApp by scanning the QR right on the page

To open it under a domain name, add that name to `WEB_ALLOWED_HOSTS`.

## config.json
The web UI edits this file for you; you can also edit it by hand (then restart).
- `enabled`: `false` pauses all alerts
- `groups`: group names (case-insensitive) or IDs like `1203...@g.us`
- `terms`: plain text is matched case-insensitively anywhere in the message; `"/regex/flags"` for regex
- `includeOwn`: also alert on messages you send (handy for testing); default `false`
- `notify.desktop`: Linux desktop popup via `notify-send`
- `notify.ntfyTopic`: phone push via https://ntfy.sh — install the ntfy app, subscribe to a long random topic name, put the same name here
- `notify.ntfyToken`: access token, if the topic needs one (only sent over https)

Uses [Baileys](https://github.com/WhiskeySockets/Baileys) (no browser needed). The session is stored in `auth/`, so you only scan the QR once; delete that folder to re-link.

## Running with Docker
```bash
# on the server, in this folder
mkdir -p data
cp config.example.json data/config.json   # edit it: groups, terms, and set notify.ntfyTopic
npm run hash-password                     # sets the web UI password (stores only a hash in secrets/)
docker compose up -d --build
docker compose logs -f                    # or open http://<server-address>:8080 and scan the QR there
```

**Linking:** the terminal QR in the logs can be hard to scan, so either
- open `data/qr.png` (e.g. copy it to your computer with `scp`), or
- set `WA_PHONE` in `docker-compose.yml`, run `docker compose up -d`, and type the pairing code from the logs into WhatsApp → Linked devices → Link with phone number instead.

**Already linked?** Stop it there and copy `auth/` to `data/auth/` to skip re-linking. Never run both at once with the same session; they'll kick each other off.

**List groups:** `docker compose stop && docker compose run --rm whatsapp-watch node index.js --list-groups && docker compose start`

**Notifications:** there's no desktop in the container, so use ntfy (`notify.ntfyTopic`) to get alerts on your phone.

The web UI password hash in `secrets/web_password` is mounted as a Docker secret; to change the password, rerun `npm run hash-password` and `docker compose restart`. Settings changed in the web UI apply immediately; hand edits to `data/config.json` need `docker compose restart`. If WhatsApp unlinks the device, the container clears the session and shows a new QR / pairing code in the logs.

## AI Usage Disclosure
AI tools were used to support code generation in this project.
