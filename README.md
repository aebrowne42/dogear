# Dogear

**Your documents, searchable, with the page to prove it.**

Dogear is a private, self-hosted document library. Drop in PDFs, scans, photos, Office files, CSVs or healthcare files. It keeps the
original, makes it searchable, and reads the sender, dates, amounts and tables into fields. Click a value, or a quote in an answer,
and it opens the page with that line boxed.

## What it does

- **Reads and checks.** Each document is sorted into a type (invoice, receipt, statement, contract, resume, or one you design) and read
  into fields. Totals and balances are checked and doubtful readings are flagged for review. You can correct any value by hand.
- **AI is a choice, per document.** Use your own OpenAI or Anthropic key, a local LM Studio server you already run, or no AI at all:
  text-only documents are still searchable, and you can type their values in yourself.
- **Nothing waits on the model.** Files are saved first and read later if the AI is off.
- **Finds any word.** Full-text search over everything, with on-device OCR for scans and photos.
- **Answers with sources.** Ask in plain words; each answer quotes the passage it came from.
- **Analysis.** Reports on any field, trends over time, due dates, overdue bills, price changes, Excel export.
- **Connects.** A watched folder, API tokens, signed webhooks, and a digest by email or webhook.
- **Several people.** Each account has its own private library.

## Install

You need either Docker, or Node.js 22.13 or newer.

### With Docker

    git clone https://github.com/aebrowne42/dogear.git
    cd dogear/docker
    cp .env.example .env
    mkdir -p data
    docker compose up -d --build

Settings, updates, backups and moving a library are covered in [docker/README.md](docker/README.md).

### With Node.js

    git clone https://github.com/aebrowne42/dogear.git
    cd dogear
    npm ci
    npm start

`PORT=3001 npm start` uses another port.

## First sign-in

1. Open <http://localhost:3000> and sign in as `admin` with the password `admin`. It asks for a new password straight away. Do this
   before anyone else can reach the server.
2. Choose what reads your documents under **Settings › AI provider**. This is optional: without it, documents are saved and searchable,
   and wait to be read.
   - **OpenAI** or **Anthropic:** paste your API key and pick a model. What you upload is sent to that company and billed to your key.
   - **LM Studio:** enter the address of your running server and pick a model. Setting up LM Studio itself isn't covered here.
   - **Shared by your organization:** when an admin has set up one connection for everyone on the **Users** tab.
   - **No AI:** turn on **Settings › Documents without AI** to keep everything you add away from any model.
3. Drop a file on the page. There are harmless ones in [`samples/`](samples).

Admins add more accounts on the **Users** tab. There they can also let people create their own account on the sign-in page,
with or without an admin's approval; it is off until an admin turns it on. The **Help** tab explains the rest.

The first scan or photo downloads about 5 MB of English OCR data; after that OCR works offline. For other languages set `OCR_LANG`,
for example `eng+spa`.

## Your data

Everything is stored in `data/` (`docker/data/` with Docker): originals, readings, accounts, settings and the search index. Stop the
app and copy that folder to back it up. Include `secret.key`, or saved API keys can't be decrypted. Git ignores the folder; never commit it.

Documents are stored as ordinary files and are **not encrypted at rest**, so protect the machine and the backups.

**The folder is inside the app's folder, so deleting the app deletes your library too.** To keep them apart, set `DATA_DIR` to a folder
somewhere else before the first start (with Docker: `DATA_PATH` in `.env`).

## Updating

An update replaces the app's code. Your library stays where it is, and a new version reads what an older one saved.

**With Node.js:** stop the app, then run

    npm run update

It backs up the library, gets the new version, installs packages and checks that it starts. If something goes wrong, it puts the old
version back. Then start the app again. `npm run update -- --check` only tells you whether there is something new.

- **Library somewhere else?** Add `-- --data /path/to/library`, or set `DATA_DIR`.
- **Running as a service?** Stop it, update as the user that owns the files, and start it:
  `sudo systemctl stop dogear`, `sudo -u dogear npm run update`, `sudo systemctl start dogear`.
- **Backups** are in `data/backups/`; the last five are kept. They leave out the original files, which an update doesn't touch. `-- --full`
  includes them.
- **Going back:** stop the app, return to the old version with `git reset --keep <commit>` and `npm ci`, copy the backup's contents over
  the library folder, and start the app.

**With Docker:** see [Updating](docker/README.md#updating) there.

## Security

- The server listens on localhost only. To use it from elsewhere, put HTTPS in front (a reverse proxy or a tunnel) and set
  `COOKIE_SECURE=1` and `TRUST_PROXY=1`.
- There is no two-factor sign-in yet. Use long passwords.
- Only give accounts to people you trust: an account can point the server at an LM Studio address on your network.
- Letting anyone create an account (Users tab) means anyone who can reach the page can use the server's disk: there is no
  storage limit per account yet. Prefer *with approval*.

More in [Accounts and security](docs/reference.md#accounts-and-security).

## Run it as a service (Linux)

`scripts/serve.sh` installs packages when `package-lock.json` has changed, then starts the server. Example
`/etc/systemd/system/dogear.service`, for a copy in `/opt/dogear` owned by a user called `dogear`:

    [Unit]
    Description=Dogear
    After=network-online.target
    Wants=network-online.target

    [Service]
    User=dogear
    WorkingDirectory=/opt/dogear
    Environment=PORT=3000
    ExecStart=/bin/sh /opt/dogear/scripts/serve.sh
    Restart=on-failure
    RestartSec=5

    [Install]
    WantedBy=multi-user.target

Then `sudo systemctl enable --now dogear`. The log is in `journalctl -u dogear`.

## Development

    npm test

The tests use a stand-in model, so they need no AI provider and cost nothing. The first run downloads the OCR data. They run on
Windows, macOS and Linux. There is no build step: `server.js` has the routes, `lib/` the logic, `public/` the page and `schemas/`
the built-in document types.
[docs/reference.md](docs/reference.md) covers how each part works, every setting, and the API.

## License

MIT, see [LICENSE](LICENSE). The files below come with their own licences.

## Third-party files

- `public/fonts/`: Inter, SIL Open Font License ([licence](public/fonts/LICENSE-Inter.txt)).
- `samples/database.accdb`: from [mdb-reader](https://github.com/andipaetzold/mdb-reader), MIT ([licence](samples/LICENSE-mdb-reader.txt)).

The people, accounts and figures in the samples and tests are invented.
