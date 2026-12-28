# German Providers – Stremio & Nuvio Addon (Self-Hosted)

Selbst gehosteter **Stremio- & Nuvio-HTTP-Addon-Server** für deutsche Filme, Serien und Anime.
Das komplette Scraping-JavaScript und der optionale Stream-Proxy laufen auf **deinem eigenen Server** (Docker) – dadurch funktioniert das Addon auf **jedem** Nuvio- und Stremio-Gerät (Android, iOS, Smart-TV, Desktop, Web), auch ohne lokale Plugin-Unterstützung.

> **Wichtig:** Dieses Projekt stellt **keinen öffentlichen Server** bereit. Jeder hostet seine eigene Instanz selbst mit einem eigenen kostenlosen TMDB-API-Key.

---

## Features

- **14 deutsche Provider** für Filme, Serien & Anime (parallel abgefragt, gecacht)
- **Interaktive Konfigurationsseite (`/configure`):**
  - Einstellungen werden stateless direkt in die Addon-URL kodiert (`/c/<config>/manifest.json`) – jedes Gerät kann eigene Optionen haben, ohne Datenbank
  - **Sortierung:** Sprache → höchste Qualität zuerst (Standard), höchste Qualität ganz oben oder Provider-Reihenfolge
  - **Filter:** Mindest-Auflösung (`720p` / `1080p+`), Format (`HLS` / `MP4`), Sprachen & Untertitel (`DE Dub`, `dt. UT / OmU`, `Andere`), einzelne Provider an-/abwählbar
  - **Duplikat-Filter:** Blendet identische Mirrors (z. B. mehrfach gelistete identische Uploads) aus
- **Flaggen, Auflösung, Dateigröße & Bitrate** direkt in Nuvio / Stremio sichtbar:
  - Flagge 1× in Zeile 1 (z. B. `🇩🇪`, `🇯🇵→🇩🇪`, `🌐→🇩🇪`, `🇬🇧`, `🇫🇷`)
  - Automatisches, gecachtes **Metadaten-Probing** (`lib/probe.js`):
    - Auflösung aus HLS-Master-Playlists (Cinemascope-aware, z. B. `1920x800` → `1080p`)
    - Dateigröße exakt für MP4 (`HEAD` / `Range: bytes=0-0`), geschätzt (`≈`) für HLS über `Bitrate × TMDB-Laufzeit`
    - Bitrate aus HLS `AVERAGE-BANDWIDTH`/`BANDWIDTH` bzw. MP4 `Dateigröße ÷ Laufzeit`
- **Proxy-first Hybrid-System (`lib/proxy.js`):**
  - Viele Hoster (z. B. VOE, Mixdrop, Firestream, Uqload) binden Tokens an IP/ASN oder verlangen `Referer`/`Origin`-Header – Clients, die `behaviorHints.proxyHeaders` nicht weiterreichen, hängen sonst bei „Starting Stream“ fest.
  - Im Standardmodus `hybrid` laufen deshalb **alle** IP-/Header-gebundenen und unbekannten Hoster automatisch über den eingebauten **HLS-/MP4-Proxy** (inkl. Playlist-Rewriting und `Range`-Seeking `206 Partial Content`).
  - Nur sicher kreuz-IP-geprüfte, headerfreie CDNs (`hubu.cloud`, `zfs-bucket.online`, `97bf1.com`, `streamtape.*`/`tapecontent.net`) werden **direkt** ausgeliefert (0 Server-Video-Traffic) – inklusive automatischem `↻ Proxy`-Fallback.
  - **Kein offener Proxy:** Alle Proxy-URLs sind über registrierte Tokens (`/p/...`) oder HMAC-SHA256-Signaturen (`/ps/...`) gesichert und durch einen SSRF-Schutz gegen private/lokale IPs abgeschirmt.

---

## Schnellstart (Self-Hosting mit Docker)

### Voraussetzungen
- **Docker** + Docker Compose v2
- Ein **kostenloser TMDB-API-Key** (`v3` 32-Hex-Key oder `v4` Read-Access-Token): <https://www.themoviedb.org/settings/api>

### 1. Repository klonen & konfigurieren
```bash
git clone https://github.com/consti75/stremio-nuvio-german-providers.git
cd stremio-nuvio-german-providers
cp .env.example .env
```

Öffne `.env` und trage mindestens deinen **eigenen** `TMDB_API_KEY` ein (empfohlen außerdem ein festes `PROXY_SECRET`, erzeugbar mit `openssl rand -hex 32`):
```env
TMDB_API_KEY=dein_eigener_tmdb_api_key
PORT=7000
PROXY_SECRET=ein_langer_zufaelliger_hex_string
```

### 2. Bauen & starten
```bash
docker compose up -d --build
```

Prüfen, ob alles läuft:
```bash
curl http://localhost:7000/health
```

### 3. Einrichten & in Nuvio / Stremio hinzufügen
> **Hinweis zum Port-Binding:** Standardmäßig bindet `docker-compose.yml` den Port sicherheitshalber nur an `127.0.0.1` (ideal hinter einem Reverse-Proxy wie Caddy/nginx).
> Wenn du **ohne Reverse-Proxy** direkt über das lokale Netzwerk (LAN) auf den Server zugreifen möchtest, ändere in `docker-compose.yml` die Zeile `"127.0.0.1:${PORT:-7000}:7000"` zu `"${PORT:-7000}:7000"` und starte mit `docker compose up -d` neu.

Öffne im Browser:
- **Konfigurationsseite:** `http://localhost:7000/configure` *(bzw. `http://<deine-server-ip>:7000/configure` bei LAN-Freigabe oder `https://addon.example.com/configure` hinter Reverse-Proxy)*
- **Standard-Manifest-URL:** `http://localhost:7000/manifest.json` *(bzw. deine LAN-/Domain-URL)*
- **Modus-Shortcuts:**
  - `.../hybrid/manifest.json` (Proxy-first Hybrid + Fallback)
  - `.../proxy/manifest.json` (immer über Server-Proxy)
  - `.../direct/manifest.json` (nur Direkt-URLs, 0 Server-Video-Traffic)

### Optional: Mit Reverse-Proxy (Beispiel Caddy)
```caddyfile
addon.example.com {
    reverse_proxy 127.0.0.1:7000
}
```
Setze in diesem Fall in `.env` am besten `PUBLIC_URL=https://addon.example.com`. Wenn du die Addon-URL zusätzlich privat halten willst, setze `PROXY_AUTH_TOKEN=...` – dann sind `/configure`, `/manifest.json` und `/stream/...` nur unter `/t/<TOKEN>/...` erreichbar.

> **Hinweis zu VPS vs. Heimserver:** Rechenzentrums-IPs werden von manchen Streaming-Seiten stärker gedrosselt oder blockiert als normale Haushaltsanschlüsse (z. B. Aniworld). Ein Homeserver/Raspberry Pi/NAS zu Hause funktioniert oft am zuverlässigsten.

---

## Updaten

Wenn du das Addon über `git clone` und Docker installiert hast, reichen im Projektordner zwei Befehle:

```bash
git pull
docker compose up -d --build
```

- **Deine `.env` bleibt erhalten** (sie wird von Git ignoriert) – `TMDB_API_KEY`, `PROXY_SECRET` und weitere Einstellungen musst du nicht neu eintragen.
- **In Stremio / Nuvio** funktioniert dein bestehender Addon-Link in der Regel direkt weiter. Nur wenn neue Provider oder Optionen hinzugekommen sind, die du ändern möchtest, öffne kurz `/configure` und erzeuge einen neuen Link.
- **Falls als ZIP heruntergeladen:** Lade die neue Version herunter und kopiere die Dateien in deinen Projektordner, **ohne deine `.env` zu überschreiben**; danach `docker compose up -d --build` ausführen.

---

## Enthaltene Provider (14)

| # | ID | Seite / Backend | Inhalt |
|---|---|---|---|
| 1 | `filmfrei24` | FilmFrei24 (`filmfrei24.com`) | Filme & Serien |
| 2 | `filmo` | Filmo (`filmo.to`) | Filme |
| 3 | `serienstream` | Serienstream (`serienstream.to` / `s.to`) | Serien |
| 4 | `aniworld` | Aniworld (`aniworld.to`) | Anime-Serien & Filme |
| 5 | `huhuto` | Huhu (`huhu.to`) | Filme & Serien |
| 6 | `filmpalast` | FilmPalast (`filmpalast.to`) | Filme & Serien |
| 7 | `megakino` | Megakino (`megakino4.to` → aktuelle TLD) | Filme & Serien |
| 8 | `hdfilme` | HDFilme (`hdfilme.cafe` → `meinecloud.click`) | Filme |
| 9 | `kinoking` | KinoKing (`kinoking.cc`) | Serien |
| 10 | `movie2k` | Movie2k (`movie2k.ch`) | Filme & Serien |
| 11 | `streamcloud` | Streamcloud (`streamcloud.date` → `devideosrc.co`) | Filme & Serien |
| 12 | `moflix` | Moflix (`moflix-stream.xyz`) | Filme & Serien |
| 13 | `kinoger` | KinoGer (`kinoger.com`) | Filme & Serien |
| 14 | `flixitv` | FlixiTV (`flixitv-stream.eu`) | Filme & Serien |

---

## Umgebungsvariablen (`.env`)

| Variable | Standard | Bedeutung |
|---|---|---|
| `TMDB_API_KEY` | *(Pflicht)* | Dein TMDB-API-Key (v3 oder v4 JWT). |
| `PORT` | `7000` | Host-Port (Container läuft intern auf `7000`). |
| `PUBLIC_URL` | *(auto)* | Öffentliche Basis-URL für Proxy-/HLS-Links. |
| `PROXY_MODE` | `hybrid` | `hybrid`, `proxy` oder `direct`. |
| `FALLBACK_PROXY` | `true` | Hängt bei Direkt-Streams einen `↻ Proxy`-Fallback an. |
| `PROXY_SECRET` | *(zufällig)* | Persistentes HMAC-Secret für signierte Proxy-URLs. |
| `PROXY_TTL_SECONDS` | `21600` | Gültigkeit von Proxy-Tokens (Sekunden). |
| `PROXY_AUTH_TOKEN` | *(leer)* | Schützt `/configure`, `/manifest.json`, `/stream/...` hinter `/t/<TOKEN>/`. |
| `CACHE_TTL_SECONDS` | `180` | Cache-Dauer für rohe Scrape-Ergebnisse (`0` = aus). |
| `PROBE_METADATA` | `true` | Ermittelt Auflösung, Dateigröße & Bitrate automatisch. |
| `PROBE_CACHE_TTL_SECONDS` | `1800` | Cache-Dauer für Probe-Ergebnisse. |
| `PROVIDERS` | *(alle)* | Optionale Kommaliste aktiver Provider-IDs. |
| `FORCE_PROXY_HOSTS` | *(leer)* | Kommaliste von Hosts, die immer über den Proxy laufen sollen. |
| `FORCE_DIRECT_HOSTS` | *(leer)* | Kommaliste von Hosts, die immer direkt ausgeliefert werden sollen. |
| `OVERALL_TIMEOUT_MS` | `30000` | Maximale Wartezeit auf alle Provider. |
| `ID_CACHE_TTL_DAYS` | `90` | Cache-Dauer für IMDb→TMDB-Zuordnungen. |

---

## Warum wird TMDB benötigt?
Stremio und Nuvio übergeben beim Aufruf meistens nur eine **IMDb-ID** (z. B. `tt0468569` oder `tt0903747:1:1`).
- **`lib/ids.js`** übersetzt IMDb-IDs über TMDB `/3/find` in `tmdbId`.
- **`shared/tmdb.js`** holt Titel (`de-DE`, Original, Englisch, `DE`/`AT`-Alternativtitel), Jahr, IMDb-ID (z. B. für `HDFilme` & `Streamcloud`) und Staffellängen (`seasonCounts`, wichtig für korrektes Episoden-Mapping bei `Serienstream` & `Aniworld`).
- **`lib/probe.js`** nutzt zusätzlich die Laufzeit (`runtime`), um bei MP4-Dateien die ungefähre Bitrate und bei HLS-Streams die ungefähre Dateigröße zu berechnen.

---

## Entwicklung & Maintenance
```bash
npm ci               # Abhängigkeiten (cheerio, crypto-js, esbuild)
node build.js        # src/<id>/index.js -> providers/<id>.js (esbuild)
node check.js        # Offline-Self-Check der Extraktoren
TMDB_API_KEY=... node test.js <provider> <tmdbId> <movie|tv> [staffel] [episode]
```

Nach Änderungen an `src/` oder `shared/`: `node build.js` ausführen und den Container neu bauen (`docker compose up -d --build`).

---

## Lizenz & Credits
- **Lizenz:** [GPL-3.0-or-later](LICENSE)
- **Basis-Scraper (11 ursprüngliche Provider, Matching, Extraktoren):** portiert aus [`invalidpanda/nuvio-german-providers`](https://git.invalidpanda.dev/invalidpanda/nuvio-german-providers) (basiert auf [`Bnyro/GermanProviders`](https://github.com/Bnyro/GermanProviders) und [`recloudstream/cloudstream`](https://github.com/recloudstream/cloudstream), jeweils GPL-3.0).
- **Eigene Erweiterungen in diesem Repository:**
  - Self-Hosted Stremio-/Nuvio-HTTP-Server (`server.js`, `lib/ids.js`, `lib/cache.js`, `lib/tmdbAuth.js`, `lib/providers.js`)
  - Proxy-first Hybrid-System & HMAC-signierter HLS-/MP4-Proxy mit SSRF-Schutz (`lib/proxy.js`)
  - Automatisches Metadaten-Probing für Auflösung, Dateigröße & Bitrate (`lib/probe.js`)
  - Interaktive `/configure`-Oberfläche mit URL-Konfiguration, Sortierung, Filtern & Duplikat-Filter (`lib/config.js`)
  - 3 neue Provider: **`moflix`** (`src/moflix/`), **`kinoger`** (`src/kinoger/`), **`flixitv`** (`src/flixitv/`)

---

## Projekt unterstützen

Wenn dir dieses Projekt gefällt und du meine Arbeit unterstützen möchtest, freue ich mich über eine kleine Spende – das ist natürlich komplett freiwillig und absolut kein Muss:

<a href="https://ko-fi.com/consti75"><img src="https://ko-fi.com/img/githubbutton_sm.svg" alt="Support on Ko-fi"/></a>

> *Dieses Projekt hostet keine Video-Inhalte und umgeht kein DRM sowie keine interaktiven CAPTCHAs oder Cloudflare-Challenges (z. B. Turnstile/reCAPTCHA wie bei Doodstream).*
