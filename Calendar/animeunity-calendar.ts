/**
 * Palinsesto AnimeUnity — plugin SeaAnime indipendente.
 *
 * Non modifica il Release Schedule di SeaAnime. Aggiunge invece una pagina
 * propria nella barra laterale con i prossimi 7 giorni del palinsesto: di base
 * filtrata sui titoli della lista dell'utente, con un interruttore per vedere tutto.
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
    mediaId: number;   // ID AniList, serve per aprire la pagina dell'anime in Seanime (0 se ignoto)
    inList: boolean;   // true se il titolo è nella lista dell'utente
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
        // v4: ora si salvano tutte le uscite (anche fuori lista) con il campo inList.
        const ITEMS_KEY = "animeunity-calendar-page-items-v4";
        const UPDATED_KEY = "animeunity-calendar-page-updated";
        const ERROR_KEY = "animeunity-calendar-page-error";
        const NOTICE_KEY = "animeunity-calendar-page-notice";
        const REFRESHING_KEY = "animeunity-calendar-page-refreshing";
        // Vista scelta dall'utente: "list" (solo la sua lista, predefinita) o "all".
        const VIEW_KEY = "animeunity-calendar-page-view";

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

        // Sempre 7 giorni a partire da oggi (giovedì -> da giovedì a mercoledì).
        function nextSevenDays(now: Date): string[] {
            const keys: string[] = [];
            for (let i = 0; i < 7; i++) {
                keys.push(dayKeyOf(new Date(now.getFullYear(), now.getMonth(), now.getDate() + i)));
            }
            return keys;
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

        // Restituisce TUTTE le uscite; inList dice se il titolo è nella lista dell'utente.
        // index può essere null se la lista non è leggibile: allora inList è sempre false.
        function calendarItems(calendar: Record<string, Release[]>, index: ReturnType<typeof buildIndex> | null, base: string): DisplayItem[] {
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
                    let media = index && anilistId ? index.byId.get(anilistId) : undefined;
                    if (index && !media && !anilistId) {
                        for (const t of candidates) {
                            media = index.byTitle.get(normalize(t));
                            if (media) break;
                        }
                    }
                    // Fuori lista: l'ID dal poster basta comunque ad aprire la scheda in Seanime.
                    const mediaId = media ? Number(media.id) : (anilistId || 0);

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
                        mediaId,
                        inList: !!media,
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

        function groupByDay(items: DisplayItem[]): Map<string, DisplayItem[]> {
            const groups = new Map<string, DisplayItem[]>();
            for (const item of items) {
                const list = groups.get(item.dayKey) || [];
                list.push(item);
                groups.set(item.dayKey, list);
            }
            return groups;
        }

        // Clic (o Invio) su un elemento con data-id -> pagina dell'anime in Seanime.
        const CLICK_SCRIPT = `<script>
            function openAnime(el) {
                var id = Number(el.getAttribute("data-id"));
                if (id && window.webview) window.webview.send("open-anime", { id: id });
            }
            document.addEventListener("click", function (e) {
                var el = e.target.closest("[data-id]");
                if (el) openAnime(el);
            });
            document.addEventListener("keydown", function (e) {
                var el = e.target.closest && e.target.closest("[data-id]");
                if (el && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); openAnime(el); }
            });
        </script>`;

        // Pagina del plugin, design "Poster": in alto la prossima uscita con conto alla
        // rovescia, sotto i 7 giorni come schede e una griglia di poster come le card di
        // Seanime. Vista "La mia lista"/"Tutte", filtri SUB/ITA e cambio giorno sono
        // gestiti dentro la pagina (JS), senza ridisegnare.
        function renderPage(allItems: DisplayItem[], updated: string, error: string, notice: string, refreshing: boolean, view: string): string {
            const now = new Date();
            const dayKeys = nextSevenDays(now);
            const inWindow = new Set(dayKeys);
            // Il filtro è al momento del disegno (e non al download) così vale anche per la cache.
            const items = allItems.filter(i => !i.dayKey || inWindow.has(i.dayKey));
            const dated = items.filter(i => i.dayKey);
            const undated = items.filter(i => !i.dayKey);
            const groups = groupByDay(dated);
            const todayKey = dayKeys[0];
            const nowTs = Date.now();

            const last = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 6);
            const range = `${now.getDate()} ${MONTHS[now.getMonth()]} – ${last.getDate()} ${MONTHS[last.getMonth()]}`;

            const statusClass = (st: string) => st === "Disponibile" ? "ok" : st === "In ritardo" ? "late" : "";

            function card(item: DisplayItem): string {
                const open = item.mediaId > 0
                    ? ` role="link" tabindex="0" data-id="${item.mediaId}" title="${esc(item.title)} · Apri in Seanime"`
                    : ` title="${esc(item.title)}"`;
                return `<div class="pc${item.inList ? " mine" : ""}"${open} data-lang="${item.language}" data-mine="${item.inList ? 1 : 0}"${item.dayKey && item.status === "In arrivo" ? ` data-ts="${item.timestamp}"` : ""}>
                    <div class="img">${item.image ? `<img src="${esc(item.image)}" alt="" loading="lazy">` : ""}
                        <div class="badges"><span class="lang ${item.language}">${item.language}</span><span class="st ${statusClass(item.status)}">${esc(item.status)}</span></div>
                        <div class="when">${item.time ? esc(item.time) : "—"}<small>Episodio ${item.episode}<span class="rel"></span></small></div>
                    </div>
                    <div class="t">${esc(item.title)}</div>
                </div>`;
            }

            // Sempre 7 schede (anche i giorni senza uscite) + "Da definire" se serve.
            // Il numero di uscite di ogni scheda lo aggiorna la pagina in base ai filtri.
            const tabs: string[] = [];
            const panels: string[] = [];
            for (const dayKey of dayKeys) {
                const list = groups.get(dayKey) || [];
                const label = dayLabel(dayKey);
                const parts = label.split(" · ");
                const name = parts.length > 1 ? parts[0] : label.split(" ")[0];
                const date = parts.length > 1 ? parts[1].split(" ").slice(1).join(" ") : label.split(" ").slice(1).join(" ");
                tabs.push(`<button class="tab" data-k="${dayKey}"><span class="nm">${esc(name)}</span><small>${esc(date)} · <span class="cnt">${list.length}</span></small></button>`);
                panels.push(`<div class="panel" data-k="${dayKey}"><div class="posters">${list.map(card).join("")}</div></div>`);
            }
            if (undated.length) {
                tabs.push(`<button class="tab" data-k="tbd"><span class="nm">Da definire</span><small>senza data · <span class="cnt">${undated.length}</span></small></button>`);
                panels.push(`<div class="panel" data-k="tbd"><div class="posters">${undated.map(card).join("")}</div></div>`);
            }

            // Prossime uscite (per il riquadro in alto): la pagina sceglie la prima che
            // rispetta i filtri e, quando esce, passa da sola alla successiva.
            const upcoming = dated.filter(i => i.timestamp > nowTs).map(i => ({
                id: i.mediaId, title: i.title, image: i.image || "", lang: i.language, ep: i.episode,
                mine: i.inList, ts: i.timestamp, when: `${dayLabel(i.dayKey).split(" · ")[0]} alle ${i.time}`
            }));
            // JSON dentro <script>: niente "<" letterali, così un titolo non può chiudere il tag.
            const upcomingJson = JSON.stringify(upcoming).replace(/</g, "\\u003c");

            // Il contenuto vero lo riempie la pagina (showHero) in base ai filtri.
            const hero = upcoming.length ? `
                <div class="hero" id="hero" role="link" tabindex="0" title="Apri in Seanime" style="display:none">
                    <div class="hbg"><img id="h-bg" src="" alt=""></div><div class="hgrad"></div>
                    <div class="hin">
                        <img class="hposter" id="h-poster" src="" alt="">
                        <div>
                            <div class="eyebrow" id="h-when"></div>
                            <h2 id="h-title"></h2>
                            <div class="hm"><span class="lang" id="h-lang"></span> <span id="h-ep"></span></div>
                            <div class="count" id="h-count"></div>
                        </div>
                    </div>
                </div>` : "";

            const message = (error ? `<div class="error"><b>Non riesco ad aggiornare:</b> ${esc(error)}</div>` : "")
                + (notice ? `<div class="error warn"><b>Attenzione:</b> ${esc(notice)}</div>` : "");
            const isAll = view === "all";

            return `<!doctype html><html lang="it"><head><meta charset="utf-8"><style>
                :root{--line:rgb(255 255 255 / .09);--panel:rgb(255 255 255 / .04);--muted:#9ca3af;--accent:#f59e0b;--ita:#2563eb}
                *{box-sizing:border-box}
                html,body{margin:0;background:transparent;color:#e5e7eb;font-family:Inter,system-ui,-apple-system,Segoe UI,sans-serif;color-scheme:dark}
                body{padding:28px 32px 56px;max-width:1500px;margin:0 auto}
                .lang{flex:none;font-size:10px;font-weight:800;letter-spacing:.03em;padding:2px 6px;border-radius:4px;background:rgb(0 0 0 / .55);color:#f1f5f9;border:1px solid rgb(255 255 255 / .18)}
                .lang.ITA{background:var(--ita);border-color:transparent;color:#fff}
                .st{font-size:11px;font-weight:700;padding:2px 8px;border-radius:99px;background:rgb(0 0 0 / .6);color:#e5e7eb;white-space:nowrap}
                .st.ok{background:rgb(22 163 74 / .85);color:#fff}
                .st.late{background:rgb(234 88 12 / .85);color:#fff}

                /* Prossima uscita */
                .hero{position:relative;border-radius:18px;overflow:hidden;margin-bottom:26px;min-height:250px;display:flex;align-items:flex-end;border:1px solid var(--line);cursor:pointer}
                .hbg{position:absolute;inset:0}
                .hbg img{width:100%;height:100%;object-fit:cover;object-position:center 25%;filter:blur(24px) saturate(1.4) brightness(.6);transform:scale(1.2)}
                .hgrad{position:absolute;inset:0;background:linear-gradient(90deg,rgb(10 7 16 / .95) 0%,rgb(10 7 16 / .6) 55%,transparent)}
                .hin{position:relative;display:flex;gap:24px;align-items:flex-end;padding:26px 30px}
                .hposter{width:140px;height:200px;border-radius:12px;object-fit:cover;box-shadow:0 18px 40px -12px rgba(0,0,0,.8);transition:transform .25s}
                .hero:hover .hposter{transform:translateY(-4px) rotate(-1deg)}
                .eyebrow{font-size:12px;font-weight:800;letter-spacing:.08em;text-transform:uppercase;color:var(--accent)}
                .hero h2{margin:6px 0 8px;font-size:32px;line-height:1.1}
                .hm{display:flex;gap:10px;align-items:center;color:#d1d5db;font-size:15px}
                .count{margin-top:14px;display:flex;gap:10px}
                .count div{background:rgb(255 255 255 / .1);border:1px solid rgb(255 255 255 / .15);border-radius:10px;padding:8px 12px;text-align:center;min-width:64px}
                .count b{display:block;font-size:22px;font-variant-numeric:tabular-nums}
                .count small{color:var(--muted);font-size:11px}
                .count .sec b{color:#fbbf24}
                .when .rel{color:#fbbf24;font-weight:700}
                .when .rel:not(:empty)::before{content:" · "}

                /* Intestazione e strumenti */
                .top{display:flex;align-items:flex-end;justify-content:space-between;gap:16px;margin-bottom:18px;flex-wrap:wrap}
                .top h1{margin:0;font-size:28px;font-weight:800;letter-spacing:-.01em}
                .top .sub{color:var(--muted);font-size:14px;margin-top:4px}
                .legend{display:none;color:var(--accent);font-weight:600}
                .view-all .legend{display:inline}
                .tools{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
                .seg{display:flex;background:var(--panel);border:1px solid var(--line);border-radius:99px;padding:3px}
                .sg{font:inherit;font-size:13px;font-weight:700;color:#d1d5db;background:transparent;border:0;border-radius:99px;padding:5px 12px;cursor:pointer;display:flex;gap:6px;align-items:center}
                .sg .n{font-size:11px;font-weight:700;padding:1px 6px;border-radius:99px;background:rgb(255 255 255 / .1)}
                .sg.on{background:var(--accent);color:#000}.sg.on .n{background:rgb(0 0 0 / .18)}
                .sep{width:1px;height:22px;background:var(--line);margin:0 2px}
                .chip{font:inherit;font-size:13px;font-weight:600;color:#e5e7eb;background:var(--panel);border:1px solid var(--line);border-radius:99px;padding:6px 13px;cursor:pointer}
                .chip.on{background:rgb(255 255 255 / .14);border-color:rgb(255 255 255 / .3)}
                .btn{font:inherit;font-size:13px;font-weight:700;color:#000;background:#fff;border:0;border-radius:99px;padding:7px 14px;cursor:pointer;display:flex;gap:6px;align-items:center}
                .btn:disabled{background:rgb(255 255 255 / .2);color:#d1d5db;cursor:default}
                .btn:disabled .ic{animation:spin 1s linear infinite}
                @keyframes spin{to{transform:rotate(360deg)}}

                /* Giorni */
                .tabs{display:flex;gap:8px;margin-bottom:20px;flex-wrap:wrap}
                .tab{font:inherit;color:#e5e7eb;background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:9px 14px;cursor:pointer;text-align:left}
                .tab .nm{display:block;font-size:14px;font-weight:700}
                .tab small{display:block;color:var(--muted);font-size:12px;margin-top:1px}
                .tab:hover{background:rgb(255 255 255 / .08)}
                .tab.zero{opacity:.5}
                .tab.on{background:#fff;color:#000;border-color:#fff;opacity:1}.tab.on small{color:#444}
                .panel{display:none}.panel.on{display:block}

                /* Poster */
                .posters{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:20px 18px}
                .pc{outline:none}
                .pc[data-id]{cursor:pointer}
                .pc .img{position:relative;aspect-ratio:2/3;border-radius:12px;overflow:hidden;background:#2a2235;transition:transform .2s ease,box-shadow .2s ease}
                .pc[data-id]:hover .img,.pc[data-id]:focus .img{transform:translateY(-4px);box-shadow:0 14px 30px -12px rgba(0,0,0,.8)}
                .pc .img img{width:100%;height:100%;object-fit:cover;display:block}
                .pc .img::after{content:"";position:absolute;inset:0;background:linear-gradient(to top,rgb(0 0 0 / .85),transparent 45%)}
                .view-all .pc.mine .img{outline:2px solid var(--accent);outline-offset:-2px}
                .view-all .pc.mine .t::before{content:"★ ";color:var(--accent)}
                .badges{position:absolute;top:8px;left:8px;right:8px;display:flex;justify-content:space-between;gap:6px;z-index:1}
                .when{position:absolute;left:10px;bottom:9px;z-index:1;font-weight:700;font-size:15px;font-variant-numeric:tabular-nums}
                .when small{display:block;font-weight:500;color:#d1d5db;font-size:12px}
                .pc .t{margin-top:9px;font-size:15px;font-weight:650;line-height:1.25;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
                .pc:hover .t{color:#fff}
                .nores{color:var(--muted);font-size:14px;padding:12px 2px;display:none}

                .empty,.error{border-radius:14px;padding:20px 22px;background:var(--panel);border:1px solid var(--line);margin-bottom:22px}
                .empty{display:none}
                .empty h2{margin:0 0 6px;font-size:18px}.empty p{margin:0;color:var(--muted)}
                .error{border-color:#7f1d1d;background:rgb(127 29 29 / .25);color:#fecaca}
                .error.warn{border-color:#78350f;background:rgb(120 53 15 / .25);color:#fde68a}
                @media(max-width:700px){body{padding:18px}.hin{flex-direction:column;align-items:flex-start}.hero h2{font-size:24px}}
            </style></head><body class="${isAll ? "view-all" : "view-list"}">
                ${message}${hero}
                <div class="top">
                    <div><h1>Prossimi 7 giorni</h1><div class="sub">${esc(range)} · <span id="total">${items.length}</span> <span id="sum">uscite</span> · aggiornato: ${esc(updated)} <span class="legend">· ★ nella tua lista</span></div></div>
                    <div class="tools">
                        <div class="seg" role="group" aria-label="Quali uscite mostrare">
                            <button class="sg${isAll ? "" : " on"}" data-v="list" title="Solo i titoli della tua lista">La mia lista <span class="n" id="n-list"></span></button>
                            <button class="sg${isAll ? " on" : ""}" data-v="all" title="Tutto il palinsesto AnimeUnity">Tutte <span class="n" id="n-all"></span></button>
                        </div>
                        <span class="sep"></span>
                        <button class="chip on" data-f="all">Tutti</button><button class="chip" data-f="SUB">SUB</button><button class="chip" data-f="ITA">ITA</button>
                        <button class="btn" id="refresh" ${refreshing ? "disabled" : ""}><span class="ic">⟳</span><span class="lb">${refreshing ? "Aggiorno…" : "Aggiorna"}</span></button>
                    </div>
                </div>
                <div class="empty" id="empty"><h2>Nessuna uscita trovata</h2><p id="empty-msg"></p></div>
                <div class="tabs">${tabs.join("")}</div>
                ${panels.join("")}
                <div class="nores">Nessuna uscita con questi filtri in questo giorno.</div>
            ${CLICK_SCRIPT}
            <script>
                (function () {
                    var current = "${todayKey}", filter = "all", view = "${isAll ? "all" : "list"}";
                    var tabs = document.querySelectorAll(".tab"), panels = document.querySelectorAll(".panel");
                    var nores = document.querySelector(".nores");
                    var upcoming = ${upcomingJson};
                    var hero = document.getElementById("hero");
                    var heroIdx = -1;

                    function pad(n) { return (n < 10 ? "0" : "") + n; }
                    function langOk(lang) { return filter === "all" || lang === filter; }
                    function matches(lang, mine) { return langOk(lang) && (view === "all" || mine); }

                    function apply() {
                        document.body.className = view === "all" ? "view-all" : "view-list";
                        document.querySelectorAll(".sg").forEach(function (s) { s.classList.toggle("on", s.getAttribute("data-v") === view); });
                        var visible = 0, total = 0, nList = 0, nAll = 0;
                        panels.forEach(function (p) {
                            var key = p.getAttribute("data-k"), on = key === current, count = 0;
                            p.classList.toggle("on", on);
                            p.querySelectorAll(".pc").forEach(function (c) {
                                var lang = c.getAttribute("data-lang"), mine = c.getAttribute("data-mine") === "1";
                                if (langOk(lang)) { nAll++; if (mine) nList++; }
                                var show = matches(lang, mine);
                                c.style.display = show ? "" : "none";
                                if (show) { count++; total++; if (on) visible++; }
                            });
                            var tab = document.querySelector('.tab[data-k="' + key + '"]');
                            if (tab) {
                                tab.querySelector(".cnt").textContent = count;
                                tab.classList.toggle("zero", !count);
                            }
                        });
                        tabs.forEach(function (t) { t.classList.toggle("on", t.getAttribute("data-k") === current); });
                        document.getElementById("n-list").textContent = nList;
                        document.getElementById("n-all").textContent = nAll;
                        document.getElementById("total").textContent = total;
                        document.getElementById("sum").textContent = view === "all" ? "uscite in totale" : "uscite dalla tua lista";
                        document.getElementById("empty").style.display = total ? "none" : "block";
                        document.getElementById("empty-msg").textContent = view === "all"
                            ? "Il palinsesto AnimeUnity non ha uscite con questi filtri nei prossimi 7 giorni."
                            : "Nessun titolo della tua lista (In corso, Da guardare, In pausa) esce nei prossimi 7 giorni con questi filtri. Premi «Tutte» per vedere l'intero palinsesto.";
                        nores.style.display = total && !visible ? "block" : "none";
                        heroIdx = -1; // il riquadro in alto va ricalcolato con i nuovi filtri
                        tick();
                    }

                    function showHero(idx) {
                        var it = upcoming[idx];
                        heroIdx = idx;
                        if (it.id) hero.setAttribute("data-id", it.id); else hero.removeAttribute("data-id");
                        document.getElementById("h-bg").src = it.image;
                        document.getElementById("h-poster").src = it.image;
                        document.getElementById("h-when").textContent = "Prossima uscita · " + it.when;
                        document.getElementById("h-title").textContent = it.title;
                        var lang = document.getElementById("h-lang");
                        lang.textContent = it.lang; lang.className = "lang " + it.lang;
                        document.getElementById("h-ep").textContent = "Episodio " + it.ep;
                    }
                    function relText(ms) {
                        var m = Math.ceil(ms / 60000);
                        if (m >= 24 * 60) return "";
                        if (m < 60) return "tra " + m + " min";
                        return "tra " + Math.floor(m / 60) + " h " + pad(m % 60) + " min";
                    }
                    // Tempo reale: ogni secondo aggiorna il conto alla rovescia, passa alla
                    // prossima uscita quando quella corrente esce e segna "Disponibile" sui poster.
                    function tick() {
                        var now = Date.now();
                        if (hero) {
                            var idx = -1;
                            for (var i = 0; i < upcoming.length; i++) {
                                if (upcoming[i].ts > now && matches(upcoming[i].lang, upcoming[i].mine)) { idx = i; break; }
                            }
                            if (idx < 0) {
                                hero.style.display = "none";
                            } else {
                                hero.style.display = "";
                                if (idx !== heroIdx) showHero(idx);
                                var s = Math.floor((upcoming[idx].ts - now) / 1000);
                                var d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60), sec = s % 60;
                                document.getElementById("h-count").innerHTML = (d ? '<div><b>' + d + '</b><small>giorni</small></div>' : '') +
                                    '<div><b>' + pad(h) + '</b><small>ore</small></div>' +
                                    '<div><b>' + pad(m) + '</b><small>minuti</small></div>' +
                                    '<div class="sec"><b>' + pad(sec) + '</b><small>secondi</small></div>';
                            }
                        }
                        document.querySelectorAll(".pc[data-ts]").forEach(function (c) {
                            var left = Number(c.getAttribute("data-ts")) - now;
                            var rel = c.querySelector(".rel");
                            if (left <= 0) {
                                var st = c.querySelector(".st");
                                st.textContent = "Disponibile"; st.className = "st ok";
                                if (rel) rel.textContent = "";
                                c.removeAttribute("data-ts");
                            } else if (rel) {
                                rel.textContent = relText(left);
                            }
                        });
                    }

                    tabs.forEach(function (t) { t.addEventListener("click", function () { current = t.getAttribute("data-k"); apply(); }); });
                    document.querySelectorAll(".chip").forEach(function (c) {
                        c.addEventListener("click", function () {
                            filter = c.getAttribute("data-f");
                            document.querySelectorAll(".chip").forEach(function (x) { x.classList.toggle("on", x === c); });
                            apply();
                        });
                    });
                    // Interruttore "La mia lista" / "Tutte": la scelta viene salvata dal plugin.
                    document.querySelectorAll(".sg").forEach(function (s) {
                        s.addEventListener("click", function () {
                            var v = s.getAttribute("data-v");
                            if (v === view) return;
                            view = v;
                            apply();
                            if (window.webview) window.webview.send("set-view", { view: v });
                        });
                    });

                    apply();
                    setInterval(tick, 1000);

                    // Tasto Aggiorna -> il plugin riceve "refresh"
                    var btn = document.getElementById("refresh");
                    btn.addEventListener("click", function () {
                        if (!window.webview || btn.disabled) return;
                        btn.disabled = true;
                        btn.querySelector(".lb").textContent = "Aggiorno…";
                        window.webview.send("refresh", {});
                    });
                })();
            </script></body></html>`;
        }

        // showSpinner: ridisegna subito la pagina con "Aggiorno…".
        // ATTENZIONE: va passato false per il primo aggiornamento, che parte mentre
        // Seanime sta ancora avviando il plugin. Un page.update() in quel momento fa
        // girare il disegno della pagina in parallelo all'avvio sullo stesso motore JS:
        // il plugin si blocca (niente voce nella barra laterale, Seanime si pianta
        // quando lo si disattiva). Dopo il primo "await" non c'è più questo rischio.
        async function refreshCalendar(showSpinner: boolean) {
            if ($store.get(REFRESHING_KEY)) return; // già in corso
            $store.set(REFRESHING_KEY, true);
            if (showSpinner) page.update();
            try {
                const { data: rawCalendar, base } = await fetchCalendar();

                // Se la lista non si legge, il palinsesto si mostra lo stesso (vista "Tutte").
                let index: ReturnType<typeof buildIndex> | null = null;
                let notice = "";
                try {
                    let collection: any;
                    try {
                        collection = await $anilist.getAnimeCollection(true);
                    } catch (_) {
                        // Funziona con account locali e quando AniList non risponde.
                        collection = await $anilist.getAnimeCollection(false);
                    }
                    index = buildIndex(collection);
                    if (index.byId.size === 0) {
                        notice = index.total === 0
                            ? `La lista SeaAnime/AniList risulta vuota (${index.lists} liste lette).`
                            : `Lette ${index.total} voci in ${index.lists} liste, ma nessuna utilizzabile (tutte completate/abbandonate?).`;
                    }
                } catch (e) {
                    notice = `Non riesco a leggere la tua lista (${e instanceof Error ? e.message : String(e)}).`;
                }
                if (notice) notice += " Con «Tutte» vedi comunque l'intero palinsesto.";

                const items = calendarItems(rawCalendar, index, base);
                const now = new Date();
                const updated = `${pad(now.getDate())}/${pad(now.getMonth() + 1)} alle ${timeOf(now)}`;

                $store.set(ITEMS_KEY, items);
                $store.set(UPDATED_KEY, updated);
                $store.set(ERROR_KEY, "");
                $store.set(NOTICE_KEY, notice);
                $storage.set(ITEMS_KEY, items);
                $storage.set(UPDATED_KEY, updated);
            } catch (error) {
                const message = error instanceof Error ? error.message : "Aggiornamento non riuscito.";
                console.error("AnimeUnity calendar page error:", error);
                $store.set(ERROR_KEY, message);
            }
            $store.set(REFRESHING_KEY, false);
            page.update();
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
            $store.get(ERROR_KEY) || "",
            $store.get(NOTICE_KEY) || "",
            !!$store.get(REFRESHING_KEY),
            $storage.get(VIEW_KEY) === "all" ? "all" : "list"
        ));

        // Le viste inviano "open-anime" con l'ID AniList: apriamo la scheda in Seanime.
        const openAnime = (payload: any) => {
            const id = Number(payload?.id);
            if (Number.isFinite(id) && id > 0) {
                ctx.screen.navigateTo("/entry", { id: String(id) });
            }
        };

        page.channel.on("open-anime", openAnime);
        // Tasto "Aggiorna" della pagina.
        page.channel.on("refresh", () => { refreshCalendar(true); });
        // Interruttore "La mia lista"/"Tutte": si salva solo la scelta, senza ridisegnare
        // (la pagina ha già cambiato vista da sola). Vale anche dopo un riavvio.
        page.channel.on("set-view", (payload: any) => {
            $storage.set(VIEW_KEY, payload?.view === "all" ? "all" : "list");
        });

        await refreshCalendar(false);
        ctx.setInterval(() => refreshCalendar(true), 30 * 60 * 1000);
    });
}
