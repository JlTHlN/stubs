<p align="center"><img src="web/icon.svg" width="88" alt=""></p>
<h1 align="center">Stubs</h1>
<p align="center">Record, rate and keep track of the films, shows and games you finish.<br>Runs on your own server. No account, no API key.</p>
<p align="center">
  <a href="https://github.com/JlTHlN/stubs/actions/workflows/publish.yml"><img src="https://github.com/JlTHlN/stubs/actions/workflows/publish.yml/badge.svg" alt="Test and publish"></a>
</p>

![The film library: posters with your ratings, and filters for genre, decade and length](docs/library.webp)

## What it does

- **Records what you finish.** Films, episodes and play time go into a diary, with half-point ratings, notes, tags and rewatches.
- **Knows what is next.** The home page shows your next episode, the games you are playing and what comes out soon.
- **Suggests what to watch or play.** Suggestions come from your own ratings, and each one gives its reason.
- **Stays live.** A change on your phone shows on every other open screen at once.
- **Tells you about releases** through ntfy, Discord or Gotify, or in your phone's calendar.
- **Fills itself in.** It can read your media folders and record what you finish in Plex, Jellyfin or Emby.
- **Brings your history along** from Letterboxd, IMDb, Trakt or a CSV file, and exports everything again.
- **Shows your year** with charts, yearly goals and "On this day".

| Home | Stats |
| --- | --- |
| ![The home page, with next episodes, games in progress and the last entries](docs/home.webp) | ![Yearly goals, a heatmap and charts](docs/stats.webp) |

<p align="center"><img src="docs/phone-home.webp" width="260" alt="The home page on a phone"> <img src="docs/phone-diary.webp" width="260" alt="The diary on a phone"></p>

It is small and quick: plain Node.js and SQLite, with no packages to install. With 10,000 titles on a desktop PC, the whole library loads in 9 ms and saving a rating takes 0.5 ms.

## Install on TrueNAS

You need TrueNAS 24.10 or later, with a pool chosen for apps.

1. **Make a dataset.** Under Datasets, create `apps/stubs` with the **Apps** preset. That lets the app write to it.
2. **Open the YAML editor.** Go to Apps > Discover Apps, open the three-dot menu and choose **Install via YAML**.
3. **Paste [compose.yaml](compose.yaml)** and name the app `stubs`. Replace `POOL` with your pool's name and `Etc/UTC` with your [time zone](https://en.wikipedia.org/wiki/List_of_tz_database_time_zones).
4. **Save**, then open `http://YOUR-NAS:8420`.

On first run, open Settings and download the offline catalogue. Films and shows are about 390 MB to fetch and games about 45 MB. Set a password there too if other people can reach the address.

**If the app stops straight away,** read its log. A message about the data folder means that user `568` cannot write to the dataset.

**To update,** choose **Update** when TrueNAS offers it. Your library is kept in the dataset, and Stubs saves a copy before a new version changes the database.

## Install with Docker

```sh
docker run -d --name stubs --restart unless-stopped --init \
  -p 8420:8420 -e TZ=Etc/UTC -v stubs:/data \
  ghcr.io/jlthln/stubs:latest
```

If you use a folder instead of the `stubs` volume, user `568` must be able to write to it.

## Where titles come from

| Source | Needs internet | Gives |
| --- | --- | --- |
| IMDb's downloadable data files | Only while downloading | Films, shows, episode lists, genres, lengths, directors and writers, public ratings |
| Wikidata | Only while downloading | Games, platforms, release dates, studios, series |
| Your own media folders | No | Titles from folder names; details, ratings and watched marks from `.nfo` files |
| Letterboxd, IMDb, Trakt or CSV exports | No | Your existing history |
| TVmaze, Cinemeta, Steam, Wikipedia | Yes, no key | Posters, summaries, new episodes and air dates |

Turn off **Look things up online** in Settings to use only the first four. You can also type in any title by hand and upload a poster.

You can paste a link from IMDb, Steam or TVmaze into the search box to get exactly that title. If the wrong one was picked, open it and choose **Wrong title?**. Your rating and history stay.

## Good to know

<details><summary><b>How it stays up to date</b></summary>

- Every open screen updates as soon as something changes, on any device.
- TVmaze's list of changed shows is checked every hour.
- Shows you are watching and titles about to come out are checked daily; everything else less often.
- **Keep it current** in Settings rebuilds the film and show catalogue weekly and the games catalogue monthly.
- **Read them every night** picks up new files in your media folders.

</details>

<details><summary><b>Suggestions</b></summary>

**For you** compares your ratings with the offline catalogue: directors, writers, studios, series and genres. It starts once five titles of a kind are rated or finished. All of it is worked out on your server, and nothing about your library is sent anywhere. With online details switched on, your browser loads the posters of suggested titles from Metahub and Steam.

</details>

<details><summary><b>Notifications and calendar</b></summary>

- **Notifications** send one message on days when something you follow comes out. They work with [ntfy](https://ntfy.sh), Discord, Gotify, or any service that accepts a JSON POST. If your server was off, up to three missed days are included in the next message.
- **Calendar** gives you an address that a phone or computer calendar can subscribe to. The device has to reach your server. Google Calendar reads it from Google's servers, so it only works if Stubs is reachable from the internet.

</details>

<details><summary><b>Media folders</b></summary>

Remove the `#` from the `/media` line in the YAML and point it at your media dataset. User `568` needs read access. Then choose the folders under Settings > Folders on this server.

A title you remove stays out, even while its files are still there. You can bring it back under Settings > Recently removed.

</details>

<details><summary><b>Plex, Jellyfin and Emby</b></summary>

Settings can give you a webhook address for Plex (needs Plex Pass), Jellyfin or Emby. Finished films and episodes are then recorded by themselves. If several people use the media server, enter your user name there so only what you watch is recorded.

</details>

<details><summary><b>More than one person</b></summary>

Stubs keeps one person's log. For a second person, install it again under another name, with its own dataset and another port.

</details>

<details><summary><b>Backups</b></summary>

The library is copied to `backups` in the dataset every night, and the last 14 copies are kept. A snapshot task on the dataset covers posters as well.

To restore one:

1. Stop the app.
2. In the dataset, delete `library.db`, `library.db-wal` and `library.db-shm`.
3. Copy the backup you want next to them and rename it `library.db`.
4. Start the app.

</details>

<details><summary><b>Phone app and access from outside</b></summary>

Stubs can be added to a phone's home screen. Browsers only install it as a full app when it is served over HTTPS, so put it behind a reverse proxy if you want that. On Android, the installed app also appears in the share menu, so you can send it a link from IMDb.

Your library is always read from the server, so the phone needs to reach it. Set a password before making Stubs reachable from outside your home. The proxy must not buffer `/api/live`, or live updates will stall.

</details>

## Run it without a container

Needs Node.js 24 or later.

```sh
git clone https://github.com/JlTHlN/stubs.git
cd stubs
node server/index.js
```

Open `http://localhost:8420`. `npm test` runs the tests.

| Variable | Default | |
| --- | --- | --- |
| `PORT` | `8420` | |
| `HOST` | `0.0.0.0` | |
| `DATA_DIR` | `./data` | Library, posters, catalogues, backups |
| `MEDIA_DIR` | `/media` | Media folders, read only |
| `TZ` | system | Decides when a day starts |

## Credits

Information courtesy of [IMDb](https://www.imdb.com). Used with permission. IMDb allows its [data files](https://developer.imdb.com/non-commercial-datasets/) for personal, non-commercial use only, and this repository contains none of them: your server downloads them itself. Episode data comes from [TVmaze](https://www.tvmaze.com) (CC BY-SA), game data from [Wikidata](https://www.wikidata.org) (CC0). Stubs is not connected to any of these services.

The screenshots show public-domain films and open-source games.
