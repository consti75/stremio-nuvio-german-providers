# Changelog

Alle wichtigen Änderungen an diesem Projekt werden in dieser Datei dokumentiert.

---

## [1.4.0] – 2026-12-29

### Neu
- **Optionales AIOStreams-Format (#2):**
  - Neuer Schalter **„AIOStreams-Format“** inkl. Live-Vorschau auf `/configure` (sowie optionale Umgebungsvariable `AIOSTREAMS_FORMAT=false`).
  - Liefert 2-zeilige `name`-Header, strukturierte `description`-Metadaten (`📄` Release-Dateiname, `🎬` Qualität/Format/Hoster/Modus, `🌐` Sprach-Flags & Untertitel, `📦` Dateigröße & Bitrate mit englischem Dezimalpunkt) und `behaviorHints` (`filename`, `folderName`, `videoSize`, `bingeGroup`, sowie `proxyHeaders` im `direct`-Modus), damit AIOStreams-Parser, Formatter und Filter zuverlässig greifen.
  - Das kompakte Standard-Format für Nuvio / Stremio bleibt unverändert.
- **2 neue Provider (jetzt insgesamt 16):**
  - **`kellerkino`** (`kellerkino.to`) – Filme, Serien & Anime
  - **`netzkino`** (`netzkino.de`) – kostenlose, legale Filme (direkt abspielbar im DACH-Raum ohne Server-Video-Traffic, inkl. `↻ Proxy`-Fallback)
- **Unterstützung für Anime-Kataloge:**
  - Katalog-IDs von **Kitsu**, **MyAnimeList (MAL)** und **AniList** (`kitsu:`, `mal:`, `anilist:`) werden über `api.ani.zip` automatisch auf TMDB-IDs gemappt; Manifest unterstützt nun `types: ['movie', 'series', 'anime']`.
- **Automatischer DoH-Fallback bei ISP-/CUII-DNS-Sperren (`lib/dnsFallback.js`):**
  - Nutzt immer zuerst den eigenen System-/Router-/Pi-hole-DNS und greift ausschließlich pro blockierter Domain (bei `NXDOMAIN`/`ENOTFOUND`, `0.0.0.0`/`127.0.0.1`-Sinkhole, CUII-Umleitung oder Sperrseiten-TLS-Fehler) automatisch auf DNS-over-HTTPS (`1.1.1.1` / `8.8.8.8`) zurück.
  - Deaktivierbar via `AUTO_DOH_FALLBACK=false`; Status sichtbar unter `/health`.
- **Automatische Mirror- & Fallback-Backends:**
  - Fallback-Domains für **Movie2k** (`movie2k.ch` → `kinokiste.club` / `xcine.io` / `movie4k.sx`), **KinoGer** (`kinoger.com` → `kinoger.to`) und **Serienstream** (`serienstream.to` → Direkt-IP) werden nur genutzt, wenn die Hauptdomain nicht erreichbar ist.

### Fehlerbehebungen & Performance
- **Serienstream Episoden-Versatz behoben (#3):**
  - Serien wie *Superstore*, bei denen TMDB ein Special innerhalb einer Staffel mitzählt und `serienstream.to` eine Folge weniger listet, landen nun exakt auf `/staffel-<S>/episode-<E>` statt um `+1` verschoben zu werden.
  - Fehlende Folgen laufen nicht mehr in die nächste Staffel über; fehlgeschlagene Staffel-Abrufe brechen sauber ab, statt falsche Episoden abzuspielen.
  - Das absolute Episoden-Mapping für Anime mit abweichender Staffelaufteilung (z. B. *Re:ZERO*, *Demon Slayer* auf AniWorld) bleibt unverändert funktionsfähig.
- **Deutlich schnellere & stabilere Antworten:**
  - **Movie2k:** Neueste Links zuerst, Query-Duplikate entfernt, auf 40 eindeutige Links begrenzt und auf max. 10 parallele Hoster-Abfragen gedrosselt (verhindert DNS-/Socket-Überlastung und 30s-Timeouts).
  - **Per-Request-Timeout (8 s)** in `shared/http.js`, damit hängende tote Hoster (z. B. `mixdrop.co`) nicht mehr den gesamten Abruf bis zum 30s-Timeout blockieren.
  - **Docker-/Node-Netzwerk-Stabilität:** `dns.setDefaultResultOrder('ipv4first')` gegen kaputtes Docker-IPv6, `UV_THREADPOOL_SIZE=16` für flüssigere parallele DNS-Lookups und detailliertere Log-Ausgaben (`e.cause.code`) bei Netzwerkfehlern.
  - Unlösbare Cloudflare-/CAPTCHA-Mirrors (`ds2video.com`, `netu.tv`, `hqq.tv`, `hqq.to`, `waaw.to`) werden direkt übersprungen.

---

## [1.3.1] – 2026-12-28

### Sicherheit, Stabilität & Infrastruktur
- Vorgefertigtes Multi-Arch-Docker-Image (`linux/amd64`, `linux/arm64`) auf GHCR (`ghcr.io/consti75/stremio-nuvio-german-providers:latest`) via GitHub Actions.
- SSRF-Schutz im Proxy gehärtet: Redirect-Hops werden einzeln geprüft (`fetchWithSafeRedirects`), IPv4/IPv6-Prüfung erweitert.
- Playlist-Größenlimit & Drain-Hang im HLS-Proxy behoben; sauberes Body-Cancelling in `lib/probe.js`; Fetch-Timeout in `lib/ids.js`; `fileNames`-Cache begrenzt.
- `BIND_HOST`-Option in `docker-compose.yml` (Standard `127.0.0.1`), Stremio-/Nuvio-HTTPS-Hinweise und Troubleshooting in der `README.md`.
- Fixes für `filmfrei24` (Referer/TTL) und `megakino` (TLD-Cache-TTL & Retry).

---

## [1.3.0] – 2026-12-27

### Erstveröffentlichung
- Selbst gehosteter Stremio- & Nuvio-Addon-Server mit 14 deutschen Providern (11 portiert + 3 eigene: `moflix`, `kinoger`, `flixitv`).
- Proxy-first Hybrid-System (`lib/proxy.js`) mit HMAC-signierten Proxy-URLs, HLS-Playlist-Rewriting, `Range`-Seeking (`206`) und automatischem `↻ Proxy`-Fallback.
- Automatisches Metadaten-Probing (`lib/probe.js`) für Auflösung, Dateigröße & Bitrate.
- Interaktive `/configure`-Oberfläche mit stateless URL-Konfiguration (`/c/<config>/manifest.json`).
