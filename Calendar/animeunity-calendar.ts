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
        const HOME_MAX_PER_DAY = 5; // righe per giorno nel riquadro della Home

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

        // Riquadro compatto per la Home: una colonna per giorno fino a domenica.
        function renderHome(allItems: DisplayItem[], error: string): string {
            const groups = groupByDay(weekItems(allItems).filter(i => i.dayKey));
            let columns = "";
            for (const [dayKey, list] of groups) {
                const rows = list.slice(0, HOME_MAX_PER_DAY).map(item => `
                    <div class="row" role="link" tabindex="0" data-id="${item.mediaId}" title="${esc(item.title)} · Apri in Seanime">
                        ${item.image ? `<img src="${esc(item.image)}" alt="" loading="lazy">` : `<div class="ph"></div>`}
                        <div class="info"><div class="t">${esc(item.title)}</div>
                        <div class="m"><span class="lang ${item.language === "ITA" ? "ita" : ""}">${item.language}</span> Ep. ${item.episode} · ${esc(item.time)}</div></div>
                    </div>`).join("");
                const more = list.length > HOME_MAX_PER_DAY
                    ? `<a href="#" class="more" data-open-page>+${list.length - HOME_MAX_PER_DAY} altri</a>` : "";
                columns += `<div class="col"><div class="day">${esc(dayLabel(dayKey))}</div>${rows}${more}</div>`;
            }
            if (!columns) {
                columns = `<div class="none">${error ? "Non riesco ad aggiornare: " + esc(error) : "Nessuna uscita della tua lista da qui a domenica."}</div>`;
            }

            return `<!doctype html><html lang="it"><head><meta charset="utf-8"><style>
                *{box-sizing:border-box}
                html,body{margin:0;background:transparent;color:#f3f4f6;font-family:system-ui,-apple-system,Segoe UI,sans-serif;color-scheme:dark}
                body{padding:8px 0 12px}
                .head{display:flex;justify-content:space-between;align-items:center;margin-bottom:10px}
                .head h2{margin:0;font-size:20px}.head a{color:#f59e0b;font-size:14px;font-weight:600;text-decoration:none}
                .strip{display:flex;gap:12px;overflow-x:auto;padding-bottom:6px;scrollbar-width:thin}
                .col{flex:0 0 250px;background:#191a1f;border:1px solid #2a2b31;border-radius:12px;padding:10px}
                .day{font-weight:700;font-size:14px;margin-bottom:8px;color:#f59e0b}
                .row{display:flex;gap:9px;align-items:center;padding:5px;border-radius:8px;cursor:pointer}
                .row:hover,.row:focus{background:#25262b;outline:none}
                .row img,.ph{width:34px;height:48px;object-fit:cover;border-radius:5px;background:#25262b;flex:none}
                .info{min-width:0}.t{font-size:13px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
                .m{font-size:12px;color:#a1a1aa;margin-top:3px}
                .lang{font-size:10px;font-weight:700;padding:1px 5px;border-radius:4px;background:#3f3f46;color:#e4e4e7}
                .lang.ita{background:#1e3a8a;color:#bfdbfe}
                .more{display:block;margin-top:6px;font-size:12px;color:#a1a1aa;text-decoration:none;padding-left:5px}.more:hover{color:#f59e0b}
                .none{color:#a1a1aa;font-size:14px;padding:14px;background:#191a1f;border:1px solid #2a2b31;border-radius:12px;width:100%}
            </style></head><body>
                <div class="head"><h2>📅 Uscite AnimeUnity della settimana</h2><a href="#" data-open-page>Vedi tutto →</a></div>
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
