/**
 * Palinsesto AnimeUnity — plugin SeaAnime indipendente.
 *
 * Non modifica il Release Schedule di SeaAnime. Aggiunge invece una pagina
 * propria nella barra laterale, filtrata sui titoli della lista dell'utente.
 *
 * IMPORTANTE: Seanime converte in stringa il callback di $ui.register e lo
 * riesegue in un contesto separato. Tutto ciò che il callback usa (costanti,
 * funzioni di supporto) deve quindi stare DENTRO il callback, altrimenti si
 * ottiene "ReferenceError: ... is not defined".
 * (I tipi qui sotto vengono rimossi in compilazione, quindi possono restare fuori.)
 */

type ListMedia = {
    id?: number;
    title?: { userPreferred?: string; romaji?: string; english?: string; native?: string };
    synonyms?: string[];
};

type Release = {
    anime?: { id?: number; slug?: string; title?: string; title_eng?: string; title_it?: string; title_ja?: string; images?: { poster?: string } };
    isDub?: boolean;
    releaseTime?: string | null;
    nextEpisodeNumber?: number | string;
    airedEpisodes?: { number?: number | string }[];
    isAired?: boolean;
    isLate?: boolean;
};

type DisplayItem = {
    mediaId: number;   // ID AniList, serve per aprire la pagina dell'anime in Seanime
    title: string;
    animeUrl: string;
    image?: string;
    language: string;
    episode: number;
    time: string;      // "HH:MM" oppure "" se la data non è nota
    dayKey: string;    // "YYYY-MM-DD" oppure "" se la data non è nota
    timestamp: number; // per l'ordinamento; Infinity se la data non è nota
    status: string;
};

function init() {
    $ui.register(async (ctx: any) => {
        // AnimeUnity cambia dominio spesso (.cx ora reindirizza a .cv):
        // si prova il primo, poi gli altri. Vanno anche nella allowlist del manifest.
        const BASE_URLS = ["https://animeunity.cv", "https://animeunity.cx"];
        const ITEMS_KEY = "animeunity-calendar-page-items-v3";
        const UPDATED_KEY = "animeunity-calendar-page-updated";
        const ERROR_KEY = "animeunity-calendar-page-error";
        const EXTENSION_ID = "animeunity-calendar-it"; // deve coincidere con "id" del manifest
        const HOME_MAX_PER_DAY = 6; // righe per giorno nel riquadro della Home

        // Stati della lista da NON mostrare. Si escludono solo questi (e non si
        // elencano quelli voluti) perché Seanime passa lo stato come valore Go,
        // che non sempre è una stringa JS identica: se il confronto non riesce,
        // meglio mostrare un titolo in più che svuotare tutta la lista.
        const EXCLUDED_STATUSES = ["COMPLETED", "DROPPED"];

        function statusText(value: any): string {
            if (value == null) return "";
            try {
                const v = typeof value === "object" && typeof value.valueOf === "function" ? value.valueOf() : value;
                return String(v).toUpperCase();
            } catch (_) {
                return "";
            }
        }

        // Il motore JS di Seanime ignora locale e opzioni di toLocaleString,
        // quindi le date vanno formattate a mano.
        const DAYS = ["domenica", "lunedì", "martedì", "mercoledì", "giovedì", "venerdì", "sabato"];
        const MONTHS = ["gennaio", "febbraio", "marzo", "aprile", "maggio", "giugno", "luglio",
            "agosto", "settembre", "ottobre", "novembre", "dicembre"];
        const pad = (n: number) => (n < 10 ? "0" : "") + n;
        const dayKeyOf = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
        const timeOf = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;

        function dayLabel(dayKey: string): string {
            const [y, m, d] = dayKey.split("-").map(Number);
            const date = new Date(y, m - 1, d);
            const today = new Date();
            const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
            const base = `${DAYS[date.getDay()]} ${d} ${MONTHS[m - 1]}`;
            if (dayKey === dayKeyOf(today)) return `Oggi · ${base}`;
            if (dayKey === dayKeyOf(tomorrow)) return `Domani · ${base}`;
            return base.charAt(0).toUpperCase() + base.slice(1);
        }

        // Fine della settimana: domenica alle 23:59:59 (settimana lunedì-domenica).
        // Se oggi è domenica, è la fine di oggi.
        function endOfWeek(now: Date): number {
            const daysToSunday = (7 - now.getDay()) % 7;
            return new Date(now.getFullYear(), now.getMonth(), now.getDate() + daysToSunday, 23, 59, 59, 999).getTime();
        }

        function normalize(value: string): string {
            return value.normalize("NFD")
                .replace(/[̀-ͯ]/g, "")
                .toLowerCase()
                .replace(/&/g, " and ")
                .replace(/[^a-z0-9]+/g, " ")
                .trim()
                .replace(/\s+/g, " ");
        }

        function esc(value: string): string {
            return String(value).replace(/&/g, "&amp;")
                .replace(/</g, "&lt;")
                .replace(/>/g, "&gt;")
                .replace(/"/g, "&quot;")
                .replace(/'/g, "&#39;");
        }

        // I poster di AnimeUnity sono copie delle copertine AniList, il cui nome
        // contiene l'ID AniList: ".../anime/bx166442-JTkdzIQpgf8M.jpg" -> 166442.
        function anilistIdFromPoster(poster?: string): number | undefined {
            const match = /\/b?x?(\d+)-[^/]+$/.exec(poster || "");
            return match ? Number(match[1]) : undefined;
        }

        async function fetchCalendar(): Promise<{ data: Record<string, Release[]>; base: string }> {
            let lastError = "";
            for (const base of BASE_URLS) {
                try {
                    const response = await ctx.fetch(`${base}/api/calendar`, {
                        headers: { "Accept": "application/json", "User-Agent": "Mozilla/5.0" }
                    });
                    if (!response.ok) {
                        lastError = `${base} ha risposto con HTTP ${response.status}.`;
                        continue;
                    }
                    const data = await response.json();
                    if (data && typeof data === "object") return { data, base };
                    lastError = `${base} ha restituito un palinsesto non valido.`;
                } catch (e) {
                    lastError = `${base}: ${e instanceof Error ? e.message : String(e)}`;
                }
            }
            throw new Error(lastError || "Impossibile contattare AnimeUnity.");
        }

        function buildIndex(collection: any) {
            const byId = new Map<number, ListMedia>();
            const byTitle = new Map<string, ListMedia>();
            const lists = collection?.MediaListCollection?.lists || [];
            let total = 0;

            for (const list of lists) {
                for (const entry of list?.entries || []) {
                    total++;
                    const media = entry?.media as ListMedia | undefined;
                    const mediaId = Number(media?.id);
                    if (!media || !Number.isFinite(mediaId) || mediaId <= 0) continue;
                    const status = statusText(entry?.status) || statusText(list?.status);
                    if (EXCLUDED_STATUSES.some(s => status.indexOf(s) !== -1)) continue;

                    byId.set(mediaId, media);
                    const names = [
                        media.title?.userPreferred,
                        media.title?.romaji,
                        media.title?.english,
                        media.title?.native,
                        ...(media.synonyms || [])
                    ];
                    for (const name of names) {
                        const normalized = normalize(name || "");
                        if (normalized && !byTitle.has(normalized)) byTitle.set(normalized, media);
                    }
                }
            }
            return { byId, byTitle, lists: lists.length, total };
        }

        function calendarItems(calendar: Record<string, Release[]>, index: ReturnType<typeof buildIndex>, base: string): DisplayItem[] {
            const output: DisplayItem[] = [];
            const seen = new Set<string>();

            for (const releases of Object.values(calendar)) {
                if (!Array.isArray(releases)) continue;
                for (const release of releases) {
                    const anime = release.anime;
                    if (!anime?.id || !anime?.slug) continue;

                    const candidates = [anime.title, anime.title_eng, anime.title_it, anime.title_ja]
                        .filter((t): t is string => !!t);
                    const title = candidates[0];
                    if (!title) continue;

                    // 1) ID AniList dal poster (preciso)  2) titolo (ripiego)
                    const anilistId = anilistIdFromPoster(anime.images?.poster);
                    let media = anilistId ? index.byId.get(anilistId) : undefined;
                    if (!media && !anilistId) {
                        for (const t of candidates) {
                            media = index.byTitle.get(normalize(t));
                            if (media) break;
                        }
                    }
                    if (!media) continue;

                    // Se l'episodio è già uscito, AnimeUnity mette in nextEpisodeNumber
                    // il successivo: mostriamo invece l'ultimo uscito.
                    const aired = (release.airedEpisodes || [])
                        .map(e => Number(e?.number))
                        .filter(n => Number.isFinite(n));
                    const episode = release.isAired && aired.length
                        ? Math.max(...aired)
                        : Number(release.nextEpisodeNumber);
                    if (!Number.isFinite(episode) || episode <= 0) continue;

                    const date = release.releaseTime ? new Date(release.releaseTime) : null;
                    const hasDate = !!date && !Number.isNaN(date.getTime());

                    const language = release.isDub ? "ITA" : "SUB";
                    const key = `${anime.id}|${episode}|${language}`;
                    if (seen.has(key)) continue;
                    seen.add(key);

                    output.push({
                        mediaId: Number(media.id),
                        title,
                        animeUrl: `${base}/anime/${anime.id}-${anime.slug}`,
                        image: anime.images?.poster,
                        language,
                        episode,
                        time: hasDate ? timeOf(date!) : "",
                        dayKey: hasDate ? dayKeyOf(date!) : "",
                        timestamp: hasDate ? date!.getTime() : Number.MAX_SAFE_INTEGER,
                        status: !hasDate ? "Data da definire"
                            : release.isLate ? "In ritardo"
                            : release.isAired ? "Disponibile" : "In arrivo"
                    });
                }
            }
            return output.sort((a, b) => a.timestamp - b.timestamp || a.title.localeCompare(b.title));
        }

        function renderCard(item: DisplayItem): string {
            const image = item.image
                ? `<img src="${esc(item.image)}" alt="" loading="lazy">`
                : `<div class="placeholder">📺</div>`;
            const statusClass = item.status === "Disponibile" ? "available" : item.status === "In ritardo" ? "late" : "";
            // Clic sulla scheda: apre la pagina dell'anime in Seanime.
            // Il link piccolo "AnimeUnity ↗" apre invece il sito nel browser.
            return `<div class="card" role="link" tabindex="0" data-id="${item.mediaId}" title="Apri in Seanime">
                ${image}<div class="content">
                <div class="meta"><span class="lang ${item.language === "ITA" ? "ita" : ""}">${item.language}</span>${item.time ? `<span>${esc(item.time)}</span>` : ""}</div>
                <h2>${esc(item.title)}</h2><p>Episodio ${item.episode}</p>
                <div class="bottom"><span class="status ${statusClass}">${esc(item.status)}</span>
                <a class="au" href="${esc(item.animeUrl)}" target="_blank" rel="noreferrer">AnimeUnity ↗</a></div></div></div>`;
        }

        // Solo fino a domenica; le uscite senza data restano in fondo.
        // Il filtro è al momento del disegno (e non al download) così vale anche per la cache.
        function weekItems(allItems: DisplayItem[]): DisplayItem[] {
            const limit = endOfWeek(new Date());
            return allItems.filter(i => !i.dayKey || i.timestamp <= limit);
        }

        function groupByDay(items: DisplayItem[]): Map<string, DisplayItem[]> {
            const groups = new Map<string, DisplayItem[]>();
            for (const item of items) {
                const list = groups.get(item.dayKey) || [];
                list.push(item);
                groups.set(item.dayKey, list);
            }
            return groups;
        }

        // Script comune alle due viste: clic su un elemento con data-id -> pagina
        // dell'anime in Seanime; clic su [data-open-page] -> pagina completa.
        const CLICK_SCRIPT = `<script>
            function openAnime(el) {
                var id = Number(el.getAttribute("data-id"));
                if (id && window.webview) window.webview.send("open-anime", { id: id });
            }
            document.addEventListener("click", function (e) {
                if (e.target.closest(".au")) return; // il link AnimeUnity apre il browser
                if (e.target.closest("[data-open-page]")) {
                    e.preventDefault();
                    if (window.webview) window.webview.send("open-page", {});
                    return;
                }
                var el = e.target.closest("[data-id]");
                if (el) openAnime(el);
            });
            document.addEventListener("keydown", function (e) {
                var el = e.target.closest && e.target.closest("[data-id]");
                if (el && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); openAnime(el); }
            });
        </script>`;

        // Riquadro per la Home: una colonna per giorno fino a domenica, che riempiono
        // tutta la larghezza. Effetto vetro ispirato a glass3d.dev: ogni colonna ha
        // come sfondo il poster del giorno, sfocato e saturato dal vetro sopra.
        // (Il riquadro è un iframe: il vetro non può sfocare lo sfondo di Seanime,
        // per questo lo sfondo da sfocare è dentro la colonna.)
        function renderHome(allItems: DisplayItem[], error: string): string {
            const groups = groupByDay(weekItems(allItems).filter(i => i.dayKey));
            let columns = "";
            let total = 0;
            for (const [dayKey, list] of groups) {
                total += list.length;
                const bg = list.find(i => i.image)?.image;
                const rows = list.slice(0, HOME_MAX_PER_DAY).map(item => `
                    <div class="row" role="link" tabindex="0" data-id="${item.mediaId}" title="${esc(item.title)} · Apri in Seanime">
                        ${item.image ? `<img src="${esc(item.image)}" alt="" loading="lazy">` : `<div class="ph"></div>`}
                        <div class="info"><div class="t">${esc(item.title)}</div>
                        <div class="m"><span class="lang ${item.language === "ITA" ? "ita" : ""}">${item.language}</span><span>Ep. ${item.episode}</span><span class="time">${esc(item.time)}</span></div></div>
                    </div>`).join("");
                const more = list.length > HOME_MAX_PER_DAY
                    ? `<a href="#" class="more" data-open-page>+${list.length - HOME_MAX_PER_DAY} altri →</a>` : "";
                const label = dayLabel(dayKey);
                const parts = label.split(" · ");
                const heading = parts.length > 1
                    ? `<span class="rel">${esc(parts[0])}</span><span class="date">${esc(parts[1])}</span>`
                    : `<span class="date">${esc(label)}</span>`;
                columns += `<div class="col">
                    ${bg ? `<img class="bg" src="${esc(bg)}" alt="">` : ""}
                    <div class="glass3d"><div class="day">${heading}<span class="n">${list.length}</span></div>
                    <div class="rows">${rows}</div>${more}</div></div>`;
            }
            if (!columns) {
                columns = `<div class="col none"><div class="glass3d">${error ? "Non riesco ad aggiornare: " + esc(error) : "Nessuna uscita della tua lista da qui a domenica."}</div></div>`;
            }
            const count = Math.max(groups.size, 1);

            // Grana del vetro come SVG in linea (nessuna risorsa esterna).
            const noise = "url(\"data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='120' height='120'><filter id='n'><feTurbulence type='fractalNoise' baseFrequency='.9' numOctaves='2' stitchTiles='stitch'/><feColorMatrix values='0 0 0 0 1  0 0 0 0 1  0 0 0 0 1  0 0 0 .07 0'/></filter><rect width='100%' height='100%' filter='url(%23n)'/></svg>\")";

            return `<!doctype html><html lang="it"><head><meta charset="utf-8"><style>
                *{box-sizing:border-box}
                html,body{margin:0;background:transparent;color:#f5f7fa;font-family:system-ui,-apple-system,Segoe UI,sans-serif;color-scheme:dark}
                body{padding:6px 2px 14px}
                .head{display:flex;justify-content:space-between;align-items:baseline;gap:16px;margin:0 2px 14px}
                .head h2{margin:0;font-size:24px;font-weight:800;letter-spacing:-.01em;text-shadow:0 2px 12px rgba(0,0,0,.45)}
                .head .sub{color:#c7ccd6;font-size:13px;margin-left:10px;font-weight:500}
                .head a{color:#fbbf24;font-size:14px;font-weight:700;text-decoration:none;white-space:nowrap}
                .head a:hover{color:#fde68a}
                /* Tutti i giorni stanno sempre nella larghezza disponibile: niente scorrimento.
                   Le colonne si restringono e il contenuto si compatta (vedi @container sotto). */
                .strip{display:grid;grid-template-columns:repeat(${count},minmax(0,1fr));gap:${count >= 6 ? 10 : 16}px;padding:2px 2px 10px}

                /* Colonna: sfondo (poster) + pannello di vetro sopra */
                .col{container-type:inline-size;position:relative;border-radius:20px;overflow:hidden;min-height:100%;isolation:isolate;background:#14151b}
                .col .bg{position:absolute;inset:-10%;width:120%;height:120%;object-fit:cover;opacity:.55;transform:scale(1.05)}

                /* --- glass3d (da glass3d.dev) --- */
                .glass3d{
                    --filter-glass3d: blur(32px) brightness(.85) saturate(2.5);
                    --color-glass3d: hsl(230 30% 8% / .45);
                    --noise-glass3d: ${noise};
                    position:relative;z-index:4;height:100%;padding:14px 12px 12px;border-radius:inherit;
                    box-shadow:
                        0 0 .75px hsl(205 20% 10% / .2),
                        .7px .8px 1.2px -.4px hsl(205 20% 10% / .1),
                        1.3px 1.5px 2.2px -.8px hsl(205 20% 10% / .1),
                        2.3px 2.6px 3.9px -1.2px hsl(205 20% 10% / .1),
                        3.9px 4.4px 6.6px -1.7px hsl(205 20% 10% / .1),
                        6.5px 7.2px 10.9px -2.1px hsl(205 20% 10% / .1),
                        8px 9px 14px -2.5px hsl(205 20% 10% / .2);
                }
                .glass3d::before{content:"";position:absolute;inset:0;pointer-events:none;border-radius:inherit;overflow:hidden;z-index:3;
                    -webkit-backdrop-filter:var(--filter-glass3d);backdrop-filter:var(--filter-glass3d);
                    background-color:var(--color-glass3d);background-image:var(--noise-glass3d);background-size:120px;background-repeat:repeat}
                .glass3d::after{content:"";position:absolute;inset:0;pointer-events:none;border-radius:inherit;overflow:hidden;z-index:5;
                    border:1px solid hsl(205 20% 90% / .10);
                    box-shadow:
                        inset 2px 2px 1px -3px hsl(205 20% 90% / .8),
                        inset 4px 4px 2px -6px hsl(205 20% 90% / .3),
                        inset 1.5px 1.5px 1.5px -.75px hsl(205 20% 90% / .15),
                        inset 1.5px 1.5px .25px hsl(205 20% 90% / .03),
                        inset 0 0 .25px .5px hsl(205 20% 90% / .03)}
                .glass3d > *{position:relative;z-index:6}

                .day{display:flex;align-items:center;gap:8px;margin:0 4px 12px}
                .day .rel{font-size:12px;font-weight:800;text-transform:uppercase;letter-spacing:.06em;color:#111;background:#fbbf24;border-radius:99px;padding:3px 9px}
                .day .date{font-size:16px;font-weight:700;display:inline-block}.day .date::first-letter{text-transform:uppercase}
                .day .n{margin-left:auto;font-size:12px;font-weight:700;color:#e5e7eb;background:hsl(0 0% 100% / .12);border-radius:99px;padding:3px 9px}

                .rows{display:flex;flex-direction:column;gap:6px}
                .row{display:flex;gap:12px;align-items:center;padding:7px;border-radius:12px;cursor:pointer;
                    background:hsl(0 0% 100% / .04);border:1px solid hsl(0 0% 100% / .06);
                    transition:transform .18s ease,background .18s ease,border-color .18s ease,box-shadow .18s ease}
                .row:hover,.row:focus{outline:none;transform:translateY(-2px) scale(1.01);background:hsl(0 0% 100% / .10);
                    border-color:hsl(45 95% 60% / .55);box-shadow:0 8px 20px -8px rgba(0,0,0,.6),inset 1px 1px 0 hsl(0 0% 100% / .12)}
                .row img,.ph{width:46px;height:66px;object-fit:cover;border-radius:8px;background:#25262b;flex:none;box-shadow:0 4px 10px -4px rgba(0,0,0,.7)}
                .info{min-width:0;flex:1}
                .t{font-size:14px;font-weight:650;line-height:1.25;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
                .m{display:flex;align-items:center;gap:7px;font-size:12px;color:#cbd2dc;margin-top:5px}
                .m .time{margin-left:auto;font-weight:700;color:#f5f7fa;font-variant-numeric:tabular-nums}
                .lang{font-size:10px;font-weight:800;padding:2px 6px;border-radius:5px;background:hsl(0 0% 100% / .16);color:#f1f5f9;letter-spacing:.03em}
                .lang.ita{background:hsl(217 90% 55% / .55);color:#fff}
                .more{display:block;margin:10px 4px 0;font-size:13px;font-weight:600;color:#e5e7eb;text-decoration:none;opacity:.8}
                .more:hover{opacity:1;color:#fbbf24}
                /* Colonne strette (tanti giorni o finestra piccola): righe compatte */
                @container (max-width: 250px){
                    .glass3d{padding:11px 8px 9px}
                    .day{margin:0 3px 9px;gap:6px;flex-wrap:wrap}
                    .day .date{font-size:14px}.day .rel{font-size:10px;padding:2px 7px}
                    .rows{gap:4px}
                    .row{gap:8px;padding:5px;border-radius:10px}
                    .row img,.ph{width:34px;height:48px;border-radius:6px}
                    .t{font-size:12.5px;-webkit-line-clamp:1}
                    .m{gap:5px;font-size:11px;margin-top:3px}
                }
                /* Colonne strettissime: niente poster, solo testo */
                @container (max-width: 175px){
                    .row img,.ph{display:none}
                    .t{-webkit-line-clamp:2;font-size:12px}
                    .day .n{display:none}
                }
                .none .glass3d{color:#d1d5db;font-size:14px;padding:18px}
            </style></head><body>
                <div class="head"><div><h2>📅 Uscite AnimeUnity della settimana<span class="sub">${total} episodi fino a domenica</span></h2></div><a href="#" data-open-page>Vedi tutto →</a></div>
                <div class="strip">${columns}</div>
            ${CLICK_SCRIPT}</body></html>`;
        }

        function renderPage(allItems: DisplayItem[], updated: string, error: string): string {
            const items = weekItems(allItems);
            let body = "";
            if (items.length) {
                for (const [dayKey, list] of groupByDay(items)) {
                    const label = dayKey ? dayLabel(dayKey) : "Data da definire";
                    body += `<section><h3>${esc(label)} <span>${list.length}</span></h3><div class="grid">${list.map(renderCard).join("")}</div></section>`;
                }
            } else {
                body = `<div class="empty"><h2>Nessuna uscita trovata</h2><p>Il calendario AnimeUnity è stato letto, ma non ci sono titoli corrispondenti nella tua lista (In corso, Da guardare, In pausa) da oggi a domenica.</p></div>`;
            }

            const message = error
                ? `<div class="error"><b>Non riesco ad aggiornare:</b> ${esc(error)}</div>`
                : "";

            return `<!doctype html><html lang="it"><head><meta charset="utf-8"><style>
                *{box-sizing:border-box}
                html,body{margin:0;background:transparent;color:#f3f4f6;font-family:system-ui,-apple-system,Segoe UI,sans-serif;color-scheme:dark}
                body{padding:28px 32px 48px;max-width:1200px;margin:0 auto}
                .top{display:flex;justify-content:space-between;gap:20px;align-items:end;margin-bottom:8px}
                .eyebrow{color:#f59e0b;font-weight:700;font-size:13px;text-transform:uppercase;letter-spacing:.08em}
                h1{margin:4px 0 6px;font-size:30px}.updated{color:#a1a1aa;font-size:14px}
                .count{background:#27272a;border-radius:18px;padding:8px 13px;font-weight:700;white-space:nowrap}
                section{margin-top:28px}
                h3{font-size:17px;margin:0 0 12px;display:flex;align-items:center;gap:8px}
                h3 span{font-size:12px;color:#a1a1aa;background:#27272a;border-radius:99px;padding:2px 8px;font-weight:600}
                .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:14px}
                .card{display:flex;height:150px;color:inherit;text-decoration:none;cursor:pointer;background:#191a1f;border:1px solid #2a2b31;border-radius:14px;overflow:hidden;transition:border-color .16s,transform .16s}
                .card:hover{border-color:#f59e0b;transform:translateY(-2px)}
                img,.placeholder{width:100px;min-width:100px;height:100%;object-fit:cover;background:#25262b;display:block}
                .placeholder{display:grid;place-items:center;font-size:32px}
                .content{padding:12px 14px;min-width:0;display:flex;flex-direction:column}
                .meta{color:#a1a1aa;font-size:13px;display:flex;justify-content:space-between;gap:10px;align-items:center}
                .lang{font-size:11px;font-weight:700;padding:2px 7px;border-radius:6px;background:#3f3f46;color:#e4e4e7}
                .lang.ita{background:#1e3a8a;color:#bfdbfe}
                h2{font-size:15px;line-height:1.25;margin:8px 0 4px;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
                p{margin:0;color:#c4c4cc;font-size:14px}
                .bottom{margin-top:auto;display:flex;justify-content:space-between;align-items:center;gap:8px}
                .au{font-size:12px;color:#a1a1aa;text-decoration:none}.au:hover{color:#f59e0b}
                .status{align-self:flex-start;padding:3px 8px;border-radius:99px;background:#3f3f46;color:#e4e4e7;font-size:12px}
                .status.available{background:#14532d;color:#bbf7d0}.status.late{background:#7c2d12;color:#fed7aa}
                .empty,.error{border-radius:14px;padding:22px;background:#191a1f;border:1px solid #2a2b31;margin-top:24px}
                .error{border-color:#7f1d1d;color:#fecaca}
                @media(max-width:600px){body{padding:18px}.top{align-items:start;flex-direction:column}}
            </style></head><body><div class="top"><div><div class="eyebrow">Plugin indipendente</div><h1>Palinsesto AnimeUnity</h1><div class="updated">Aggiornato: ${esc(updated)} · solo titoli della tua lista SeaAnime</div></div><div class="count">${items.length} uscite</div></div>${message}${body}
            ${CLICK_SCRIPT}</body></html>`;
        }

        async function refreshCalendar() {
            try {
                const { data: rawCalendar, base } = await fetchCalendar();

                let collection: any;
                try {
                    collection = await $anilist.getAnimeCollection(true);
                } catch (_) {
                    // Funziona con account locali e quando AniList non risponde.
                    collection = await $anilist.getAnimeCollection(false);
                }

                const index = buildIndex(collection);
                if (index.byId.size === 0) {
                    throw new Error(index.total === 0
                        ? `La lista SeaAnime/AniList risulta vuota (${index.lists} liste lette).`
                        : `Lette ${index.total} voci in ${index.lists} liste, ma nessuna utilizzabile (tutte completate/abbandonate?).`);
                }

                const items = calendarItems(rawCalendar, index, base);
                const now = new Date();
                const updated = `${pad(now.getDate())}/${pad(now.getMonth() + 1)} alle ${timeOf(now)}`;

                $store.set(ITEMS_KEY, items);
                $store.set(UPDATED_KEY, updated);
                $store.set(ERROR_KEY, "");
                $storage.set(ITEMS_KEY, items);
                $storage.set(UPDATED_KEY, updated);
            } catch (error) {
                const message = error instanceof Error ? error.message : "Aggiornamento non riuscito.";
                console.error("AnimeUnity calendar page error:", error);
                $store.set(ERROR_KEY, message);
            }
            page.update();
            home.update();
        }

        // I dati salvati rendono la pagina utile subito dopo un riavvio.
        const cached = $storage.get(ITEMS_KEY) || [];
        if (cached.length > 0) {
            $store.set(ITEMS_KEY, cached);
            $store.set(UPDATED_KEY, $storage.get(UPDATED_KEY) || "Cache locale");
        }

        const page = ctx.newWebview({
            slot: "screen",
            fullWidth: true,
            // L'iframe si adatta all'altezza del contenuto (altrimenti resta ~150px).
            autoHeight: true,
            sidebar: {
                label: "Palinsesto AnimeUnity",
                icon: "📅"
            }
        });

        page.setContent(() => renderPage(
            $store.get(ITEMS_KEY) || [],
            $store.get(UPDATED_KEY) || "Mai",
            $store.get(ERROR_KEY) || ""
        ));

        // Riquadro nella Home, subito sotto la barra in alto.
        const home = ctx.newWebview({
            slot: "after-home-screen-toolbar",
            fullWidth: true,
            autoHeight: true
        });

        home.setContent(() => renderHome(
            $store.get(ITEMS_KEY) || [],
            $store.get(ERROR_KEY) || ""
        ));

        // Le viste inviano "open-anime" con l'ID AniList: apriamo la scheda in Seanime.
        const openAnime = (payload: any) => {
            const id = Number(payload?.id);
            if (Number.isFinite(id) && id > 0) {
                ctx.screen.navigateTo("/entry", { id: String(id) });
            }
        };
        // "open-page": apre la pagina completa della barra laterale.
        const openPage = () => ctx.screen.navigateTo("/webview", { id: EXTENSION_ID });

        page.channel.on("open-anime", openAnime);
        home.channel.on("open-anime", openAnime);
        home.channel.on("open-page", openPage);

        await refreshCalendar();
        ctx.setInterval(() => refreshCalendar(), 30 * 60 * 1000);
    });
}
