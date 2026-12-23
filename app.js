// ==================== CONFIG ====================
const TMDB_API_KEY = '74f5aefb6bb96d044cbf995d9b1897e2';
const TMDB_IMG = 'https://image.tmdb.org/t/p/w342';
const TMDB_IMG_LARGE = 'https://image.tmdb.org/t/p/w780';
// Testata del modale dei dettagli. w780 e non w1280: l'immagine viene comunque
// velata e sfumata, la risoluzione in più non si vedrebbe.
const TMDB_IMG_BACKDROP = 'https://image.tmdb.org/t/p/w780';
// FIX: via.placeholder.com è offline -> placeholder inline, zero richieste di rete
const PLACEHOLDER_IMG = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='300' height='450'%3E%3Crect width='300' height='450' fill='%23141414'/%3E%3Ctext x='150' y='240' text-anchor='middle' font-family='sans-serif' font-size='48' fill='%23333'%3ETV%3C/text%3E%3C/svg%3E";


// ========== SCHEMA: id stabili, tipo semantico delle categorie, tag ==========
//
// [FIX DATI] La prima stesura di questa migrazione ri-chiavava ratingsData e
// watchData da titolo a UUID. Ma tutto il resto dell'app li legge per titolo
// (ratingsData[show.title], watchData[title]: una quarantina di punti), quindi
// dopo la migrazione voti, date e diario restavano in localStorage ma sparivano
// dall'interfaccia. Inoltre ricostruiva ogni serie da una lista fissa di campi,
// scartando tutto il resto (tmdbId salvati a mano, campi futuri...).
//
// Ora la normalizzazione e' ADDITIVA e idempotente: aggiunge id/type/tags senza
// toccare le chiavi degli store ne' scartare campi sconosciuti. Gli id servono
// alle funzioni nuove (confronto, UID del calendario ICS) e sono pronti per un
// eventuale passaggio futuro a store indicizzati per id, che pero' e' un
// refactor a se' e va fatto in un colpo solo su tutti i punti di lettura.

const generateId = () => (typeof crypto !== 'undefined' && crypto.randomUUID)
  ? crypto.randomUUID()
  : `id-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

// L'ordine conta: "da vedere in futuro" contiene "da vedere".
const CATEGORY_TYPE_RULES = [
  ['watching', 'sto guardando'],
  ['future',   'da vedere in futuro'],
  ['todo',     'da vedere'],
];
const categoryType = (name) => {
  const n = (name || '').toLowerCase();
  const hit = CATEGORY_TYPE_RULES.find(([, needle]) => n.includes(needle));
  return hit ? hit[0] : 'custom';
};

// [v23] Il tipo si puo' scegliere dal menu della categoria (typeChosen): da quel
// momento il nome non conta piu', e rinominare "Sto guardando" in "In corso"
// non le toglie Riprendi da qui, le date del diario e le notifiche. Senza una
// scelta resta quello dedotto dal nome, come prima. E' l'unico punto di
// lettura: nessun controllo sul nome deve sopravvivere fuori da qui.
const CATEGORY_TYPES = ['watching', 'todo', 'future', 'custom'];
const categoryTypeOf = (cat) => {
  if (!cat) return 'custom';
  if (cat.typeChosen && CATEGORY_TYPES.includes(cat.type)) return cat.type;
  return categoryType(cat.name);
};
const isWatchingCat = (cat) => categoryTypeOf(cat) === 'watching';
// Le categorie "di lavoro" (in corso, lista d'attesa, futuro) non entrano nella
// numerazione globale delle card, ne' nell'estrazione di una serie da votare.
const isNumberedCat = (cat) => categoryTypeOf(cat) === 'custom';

// Idempotente: si puo' chiamare a ogni avvio, dopo un'importazione e dopo uno
// snapshot remoto. Ritorna true se ha cambiato qualcosa (quindi vale la pena
// salvare).
// ==================== [v30] ABBINAMENTI CON TMDB ====================
// Una serie e' legata a TMDB da tmdbId (voce fra le serie) oppure da
// tmdbMovieId: alcune docuserie TMDB le cataloga come film, e la ricerca fra le
// serie non le trova. I due numeri vivono in campi separati perche' TMDB riusa
// gli stessi id per serie e film: un id di film in tmdbId aprirebbe un'altra serie.
// tmdbLocked: true vuol dire "scelta a mano", e nessun automatismo la cambia.
const matchKey = (t) => String(t || '').toLowerCase().normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9/]+/g, ' ').trim();

// Titoli che la vecchia ricerca abbinava alla serie sbagliata (vinceva il primo
// omonimo) o non trovava. Valgono solo per le voci non scelte a mano.
const MATCH_FIXES = {
  'the watcher': { tmdbId: 210232 },          // Netflix 2022, non l'omonima precedente
  'la guerra dei mondi': { tmdbId: 86374 },   // Canal+ 2019, non la serie del 1988
  'what if': { tmdbId: 91363 },               // Marvel 2021, non l'omonima araba
  'il mostro di firenze quel silenzio che non tace bugie e verita': { tmdbMovieId: 962826 },
};

// Una locandina incollata a mano resta; quella presa da TMDB segue l'abbinamento.
const isTmdbPoster = (url) => String(url || '').startsWith('https://image.tmdb.org/t/p/');

const setShowMatch = (show, { tmdbId, tmdbMovieId }) => {
  delete show.tmdbId;
  delete show.tmdbMovieId;
  if (tmdbId) show.tmdbId = tmdbId; else show.tmdbMovieId = tmdbMovieId;
  delete show.seasons_count;
  if (isTmdbPoster(show.poster)) delete show.poster;
};

const applyMatchFix = (show) => {
  const fix = !show.tmdbLocked && MATCH_FIXES[matchKey(show.title)];
  if (!fix || (show.tmdbId === fix.tmdbId && show.tmdbMovieId === fix.tmdbMovieId)) return false;
  setShowMatch(show, fix);
  return true;
};

const ensureSchema = () => {
  let changed = false;
  const seenIds = new Set();
  for (const cat of data) {
    if (!cat || !Array.isArray(cat.shows)) continue;
    if (!cat.id) { cat.id = generateId(); changed = true; }
    // Un tipo scelto dall'utente non si ricalcola dal nome.
    const t = categoryTypeOf(cat);
    if (cat.type !== t) { cat.type = t; changed = true; }
    for (const show of cat.shows) {
      if (!show) continue;
      // Un id duplicato e' peggio di un id mancante: confronto e UID del
      // calendario finirebbero a puntare a due serie diverse.
      if (!show.id || seenIds.has(show.id)) { show.id = generateId(); changed = true; }
      seenIds.add(show.id);
      if (!Array.isArray(show.tags)) { show.tags = []; changed = true; }
      if (!show.addedAt) { show.addedAt = new Date().toISOString(); changed = true; }
      if (applyMatchFix(show)) changed = true;
    }
  }
  return changed;
};

// Recupero per chi ha gia' eseguito la migrazione "v3" (quella che spostava le
// chiavi su UUID): rimette voti e schede di visione sotto il titolo. Le chiavi
// che non corrispondono a nessun id noto vengono lasciate dove sono: meglio un
// residuo inerte che una cancellazione.
const repairLegacyIdKeys = () => {
  const titleById = new Map();
  const knownTitles = new Set();
  for (const cat of data) {
    for (const show of (cat?.shows || [])) {
      if (show?.id && show?.title) titleById.set(show.id, show.title);
      if (show?.title) knownTitles.add(show.title);
    }
  }
  let changed = false;
  const remap = (store) => {
    for (const key of Object.keys(store)) {
      if (knownTitles.has(key)) continue;
      const title = titleById.get(key);
      if (!title) continue;
      if (store[title] === undefined) store[title] = store[key];
      delete store[key];
      changed = true;
    }
  };
  remap(ratingsData);
  remap(watchData);
  return changed;
};

// Chiamata unica all'avvio, dopo che data/ratingsData/watchData sono stati
// caricati davvero (prima veniva eseguita in cima al file, e le sue assegnazioni
// venivano poi sovrascritte da loadRatings/loadWatchData/initData).
const normalizeStoredData = async () => {
  const schemaChanged = ensureSchema();
  const repaired = repairLegacyIdKeys();
  if (repaired) { saveRatingsLocal(); saveWatchDataLocal(); }
  // [v17] Id, tag e tipo di categoria sono campi calcolati: salvarli con
  // saveData alzava il timestamp, e dalla v17 l'avvio puo' avvenire gia' nello
  // scomparto di un account. Una libreria locale "normalizzata" sarebbe
  // risultata piu' recente di quella sul cloud, scartandone lo snapshot.
  if (schemaChanged) saveDerivedData();
  if (repaired && !isCreatorView()) { saveRatings(); saveWatchData(); }
};


// ==================== STATE ====================
let currentUser = null;

// ==================== AMBITO DEI DATI (per identita') ====================
// [FIX CRITICO] Prima le chiavi di localStorage erano tre costanti globali al
// dispositivo (tvtracker-data, -ratings, -watchdata) e localDataTimestamp era
// un solo numero, sempre quello, qualunque account fosse attivo. Ma quel
// timestamp viene usato da listenToShows per decidere se accettare uno snapshot
// remoto: un confronto che ha senso DENTRO una identita', non ATTRAVERSO due.
//
// Cosa succedeva:
//   - Accesso: se avevi usato l'app da ospite oggi, il timestamp locale era piu'
//     recente di quello dell'account (scritto magari una settimana fa). Lo
//     snapshot dell'account veniva scartato, in memoria restava la libreria
//     dell'ospite, e il primo salvataggio la scriveva SOPRA l'account.
//   - Uscita: la libreria privata restava in memoria e finiva nell'archivio
//     condiviso, che era scrivibile da chiunque.
//   - In ogni caso, la libreria di un utente restava in localStorage leggibile
//     da chiunque altro usasse quel browser.
//
// Ora ogni identita' ha il suo scomparto: 'guest' finche' non si accede, l'uid
// dopo. Cambiare identita' vuol dire cambiare scomparto e ripartire da un
// timestamp azzerato, non ereditare quello di prima.
//
// [v36] Senza account gli scomparti sono due, e si sceglie all'ingresso:
//   'guest'    la lista di chi sta usando questo browser. Parte vuota.
//   'creator'  le serie di Samuele (data/Samuele-data.json), in sola lettura.
// Prima erano la stessa cosa: l'ospite riceveva una copia modificabile della
// libreria di Samuele, e la sua lista ci finiva mescolata dentro.
const GUEST_SCOPE = 'guest';
const CREATOR_SCOPE = 'creator';
let storeScope = GUEST_SCOPE;
const isLocalScope = (scope) => scope === GUEST_SCOPE || scope === CREATOR_SCOPE;
const isCreatorView = () => storeScope === CREATOR_SCOPE;
let scopeInitialised = false;

const scopedKey = (name, scope = storeScope) => `tvtracker:${scope}:${name}`;

// Chiavi della versione precedente, non namespaced. Vengono spostate una volta
// sola dentro lo scomparto 'guest', cosi' chi apre l'app dopo l'aggiornamento
// ritrova la sua libreria invece di una pagina vuota.
const LEGACY_KEYS = {
  data: 'tvtracker-data',
  'data-ts': 'tvtracker-data-ts',
  ratings: 'tvtracker-ratings',
  watchdata: 'tvtracker-watchdata',
};

const migrateLegacyStorage = () => {
  try {
    if (localStorage.getItem(scopedKey('migrated', GUEST_SCOPE))) return;
    for (const [name, oldKey] of Object.entries(LEGACY_KEYS)) {
      const val = localStorage.getItem(oldKey);
      if (val === null) continue;
      if (localStorage.getItem(scopedKey(name, GUEST_SCOPE)) === null) {
        localStorage.setItem(scopedKey(name, GUEST_SCOPE), val);
      }
      localStorage.removeItem(oldKey);
    }
    localStorage.setItem(scopedKey('migrated', GUEST_SCOPE), '1');
  } catch (e) { console.warn('Migrazione localStorage non riuscita:', e); }
};

let data = [];
const showDetailsCache = new Map(); // title -> details | null (null = "cercato, non trovato")
const watchProvidersCache = new Map(); // tmdbId -> provider info | null
// [PERF] Senza persistenza, ogni ricarica della pagina perdeva tutta la cache
// e doveva rifare una fetch TMDB per OGNI serie solo per sapere quante stagioni
// ha o se c'è un episodio in uscita. Salvandola in localStorage (con scadenza)
// i caricamenti successivi al primo sono quasi istantanei.
const DETAILS_CACHE_KEY = 'tvtracker-details-cache';
// [v17] Niente piu' una scadenza unica di 12 ore. Prima una voce scaduta veniva
// SCARTATA al caricamento: aprendo il sito il giorno dopo, tutte le ~150 serie
// erano scadute insieme e "Riprendi da qui" e "Prossime uscite" restavano vuoti
// finche' non tornavano 150 richieste TMDB, cinque alla volta. In piu' il
// salvataggio riscriveva il timestamp di TUTTE le voci con l'ora corrente, cosi'
// chi apriva l'app spesso non aggiornava mai nulla (episodi nuovi compresi).
//
// Ora la cache e' stale-while-revalidate: ogni voce tiene l'ora in cui e' stata
// scaricata davvero, al caricamento si usano tutte (anche vecchie) per disegnare
// subito, e quelle "da rinfrescare" si riscaricano in background, con prima le
// serie che stai guardando. La freschezza dipende da quanto la serie puo'
// cambiare: vedi detailsMaxAge().
const DETAILS_FRESH_MS = {
  live:    2 * 60 * 60 * 1000,        // in "Sto guardando": episodi e stagioni nuovi
  active:  24 * 60 * 60 * 1000,       // ancora in onda o annunciata
  settled: 14 * 24 * 60 * 60 * 1000,  // finita o cancellata: non cambia quasi piu'
  missing: 3 * 24 * 60 * 60 * 1000,   // cercata su TMDB e non trovata
};
// [PERF] I provider streaming cambiano raramente: TTL più lungo (4 giorni) rispetto ai dettagli.
const PROVIDERS_CACHE_KEY = 'tvtracker-providers-cache';
const PROVIDERS_CACHE_TTL = 4 * 24 * 60 * 60 * 1000;
let ratingsData = {};
// [FIX RESET] Tempo di visione e diario NON stanno più dentro l'oggetto show
// (che viene sovrascritto dal Reset), ma in uno store separato tenuto per
// titolo, esattamente come ratingsData. Struttura: { [title]: { startedAt, finishedAt, journal: [], currentSeason, currentEpisode } }
let watchData = {};
let searchQuery = '';
// [FIX] Prima era un Set di INDICI: ogni riordino o cancellazione di categoria
// richiedeva di rimappare a mano gli indici (due blocchi separati e facili da
// sbagliare). Indicizzando per nome il problema sparisce: i nomi sono già unici,
// lo garantiscono il form di creazione e la fusione in importazione.
// [FIX] ...e non veniva salvato da nessuna parte: chiudere otto categorie su
// dodici e ricaricare le riapriva tutte. Ora vive in localStorage.
const COLLAPSED_KEY = 'tvtracker-collapsed';
let collapsedCategories = new Set();
try {
  const rawCollapsed = localStorage.getItem(COLLAPSED_KEY);
  if (rawCollapsed) collapsedCategories = new Set(JSON.parse(rawCollapsed));
} catch (e) { /* voce corrotta: si riparte da zero, nessun danno */ }
const saveCollapsed = () => {
  try { localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...collapsedCategories])); }
  catch (e) { console.warn('Impossibile salvare le categorie chiuse:', e); }
};

// [v23] Le categorie che non partecipano alla numerazione globale delle card
// si riconoscono dal tipo (isNumberedCat, in cima al file), non piu' dal nome.

// Etichette abbreviate del tooltip sull'anello del voto. Erano ridefinite dentro
// il ciclo di rendering, quindi ricreate una volta per card ad ogni render.
// NB: le etichette sono volutamente più corte di quelle di RATING_CATS.
const RATING_TOOLTIP_CATS = [
  { key: 'cast', label: 'Cast' },
  { key: 'trama', label: 'Trama' },
  { key: 'ambientazione', label: 'Ambienz.' },
  { key: 'colonna_sonora', label: 'Musica' },
  { key: 'coinvolgimento', label: 'Coinvolg.' },
];

// [filtri] vista lista: genere, anno, voto minimo
let listFilters = { genre: '', year: '', minRating: 0, tag: '' };

// [selezione multipla] sposta/elimina più serie in un colpo solo
let bulkMode = false;
let selectedShows = new Set(); // titoli selezionati

// [8] vista griglia/lista + ordinamento
let viewMode = localStorage.getItem('tvtracker-view') === 'list' ? 'list' : 'grid';
let sortState = { key: 'manual', dir: 1 };

// [5] raccomandazioni
let recsCache = null;
let recsLoading = false;

// [2][3] calendario + notifiche
const UPCOMING_WINDOW_DAYS = 30;
// [v18] Il registro delle notifiche gia' mostrate non sta piu' in localStorage
// (il service worker non lo vedrebbe): vive nello stato di notify-core.js. La
// vecchia chiave si legge una volta sola, per non ripetere l'avviso di oggi.
const LEGACY_NOTIFIED_KEY = 'tvtracker-notified';

// render concurrency
let rendering = false;
let renderQueued = false;

// [FIX SYNC] Timestamp logico dell'ultima modifica locale. Serve per non farci
// sovrascrivere da uno snapshot Firestore più vecchio (es. al riavvio dell'app,
// prima che il nostro ultimo salvataggio sia arrivato al server).
let localDataTimestamp = 0; // impostato da applyScope(), che sa quale scomparto leggere
let ratingsTimestamp = 0;
let watchTimestamp = 0;
let pendingShowsWrite = false;

// Firebase sync
let firebaseEnabled = false;
let ratingsDocRef = null;
let watchDataDocRef = null;
let showsDocRef = null;
let applyingRemoteRatings = false;
let applyingRemoteWatchData = false;
let applyingRemoteShows = false;
let lastShowsWrittenJson = null; // FIX #5: guardia contro l'eco delle nostre scritture

// ==================== LOADING BAR ====================
let loadingCount = 0;
const loadingBar = document.getElementById('loadingBar');
const startLoading = () => { loadingCount++; loadingBar.classList.add('active'); };
const stopLoading = () => { loadingCount = Math.max(0, loadingCount - 1); if (!loadingCount) loadingBar.classList.remove('active'); };

// ==================== BANNER OFFLINE ====================
// [PERF] quando siamo offline evitiamo di lanciare fetch destinate a fallire:
// usato più avanti da prefetchDetails.
// [v22] Con l'attributo hidden, come dice index.html: lo style.display scritto
// qui scavalcava hidden, e il test che lo controlla era rosso dalla v20.
const updateOfflineBanner = () => {
  const banner = document.getElementById('offlineBanner');
  if (!banner) return;
  banner.hidden = navigator.onLine;
};
window.addEventListener('online', updateOfflineBanner);
window.addEventListener('offline', updateOfflineBanner);

// ==================== FIREBASE ====================
const FIREBASE_CONFIG = {
  apiKey: "AIzaSyDPlZcNCY14Lkkg6YTsDkq7prmNg-ODbtA",
  authDomain: "serietvtracker.firebaseapp.com",
  projectId: "serietvtracker",
  storageBucket: "serietvtracker.firebasestorage.app",
  messagingSenderId: "51046520782",
  appId: "1:51046520782:web:ea8870a9d9e2deed293d9f",
  measurementId: "G-MC3MZPE900"
};

// [v17 PERF] L'SDK Firebase non sta piu' nell'<head>. Erano tre <script>
// sincroni (app, firestore, auth: qualche centinaio di KB di JavaScript) che il
// browser doveva scaricare ed ESEGUIRE prima di disegnare qualunque cosa, anche
// quando arrivavano dalla cache del service worker. Su un telefono e' la parte
// piu' lunga dell'avvio. Ora la libreria si disegna dai dati locali e l'SDK si
// carica subito dopo, in parallelo con il resto.
// Se si cambia versione, l'URL nuovo finisce in cache da solo (isPinnedAsset in
// sw.js accetta qualunque percorso sotto /firebasejs/).
const FIREBASE_SDK_VERSION = '10.13.1';
const FIREBASE_SDK = ['firebase-app-compat.js', 'firebase-firestore-compat.js', 'firebase-auth-compat.js']
  .map(f => `https://www.gstatic.com/firebasejs/${FIREBASE_SDK_VERSION}/${f}`);
const hasFirebaseSdk = () => typeof firebase !== 'undefined' && !!firebase?.initializeApp;

// Risolve true quando i tre file sono eseguiti, false se uno non arriva
// (offline al primo avvio, blocco pubblicita'): in quel caso initFirebase
// ripiega da sola sulla modalita' locale.
const loadFirebaseSdk = () => new Promise((resolve) => {
  if (hasFirebaseSdk()) { resolve(true); return; }
  let left = FIREBASE_SDK.length;
  let failed = false;
  const done = () => { clearTimeout(timer); resolve(!failed && hasFirebaseSdk()); };
  // Rete appesa: dopo 20 secondi si lavora in locale invece di restare su
  // "Connessione..." per sempre.
  const timer = setTimeout(() => { failed = true; resolve(false); }, 20000);
  for (const src of FIREBASE_SDK) {
    const s = document.createElement('script');
    s.src = src;
    // async=false: gli script inseriti da JavaScript vengono eseguiti NELL'ORDINE
    // di inserimento (app prima di firestore e auth), pur scaricandosi in parallelo.
    s.async = false;
    s.onload = () => { if (--left === 0) done(); };
    s.onerror = () => { failed = true; if (--left === 0) done(); };
    document.head.appendChild(s);
  }
});

const updateSyncStatus = (state) => {
  const el = document.getElementById('syncStatus');
  if (!el) return;
  el.className = `sync-status ${state}`;
  const labels = {
    synced: ['<i class="fas fa-cloud"></i>', 'Sincronizzato'],
    // Senza accesso non si sincronizza piu' con nessuno: i dati vivono in questo
    // browser e basta. Il badge lo dice invece di lasciarlo intuire.
    local: ['<i class="fas fa-hard-drive"></i>', currentUser ? 'Solo locale' : 'Solo questo dispositivo'],
    connecting: ['<i class="fas fa-circle-notch fa-spin"></i>', 'Connessione...'],
    error: ['<i class="fas fa-triangle-exclamation"></i>', 'Errore sync'],
  };
  // [v36] Le serie di Samuele non sono "dati di questo dispositivo".
  if (!currentUser && isCreatorView()) labels.local = ['<i class="fas fa-eye"></i>', 'Sola lettura'];
  const [icon, text] = labels[state] || labels.local;
  el.innerHTML = `${icon}<span>${text}</span>`;
};

// Riferimenti ai documenti personali dell'utente autenticato.
const userDocRefs = (db, uid) => {
  const col = db.collection('users').doc(uid).collection('tvtracker');
  return { shows: col.doc('shows'), ratings: col.doc('ratings'), watch: col.doc('watchdata'), prefs: col.doc('prefs') };
};

let firestoreDb = null;
// onSnapshot restituisce la funzione per disiscriversi. Senza tenerla, ogni
// cambio di account lasciava attivo il listener del precedente: due sorgenti
// che scrivevano sullo stesso stato locale.
let unsubShows = null, unsubRatings = null, unsubWatch = null;
// [v17] true dopo il primo snapshot dell'elenco: prima di allora non si sa se il
// cloud ha una versione piu' recente, e i campi calcolati (vedi saveDerivedData)
// non devono salire a coprirla.
let showsSnapshotSeen = false;
const stopFirestoreListeners = () => {
  showsSnapshotSeen = false;
  if (unsubShows)   { try { unsubShows(); }   catch (e) {} unsubShows = null; }
  if (unsubRatings) { try { unsubRatings(); } catch (e) {} unsubRatings = null; }
  if (unsubWatch)   { try { unsubWatch(); }   catch (e) {} unsubWatch = null; }
  if (unsubPrefs)   { try { unsubPrefs(); }   catch (e) {} unsubPrefs = null; }
};

const countShows = (cats) => Array.isArray(cats)
  ? cats.reduce((n, c) => n + (Array.isArray(c?.shows) ? c.shows.length : 0), 0)
  : 0;

// [v17 PERF] Lo scomparto con cui si apre la pagina. Prima si partiva SEMPRE da
// 'guest' e si passava all'account solo quando Firebase aveva caricato l'SDK e
// risolto la sessione: chi usa un account vedeva per un attimo la libreria
// dell'ospite (o, su un browser mai usato da ospite, aspettava addirittura il
// download di Samuele-data.json), poi tutto veniva ridisegnato. Ora si riapre
// subito l'ultimo scomparto usato, purche' abbia dei dati su questo browser;
// onAuthStateChanged conferma o corregge appena puo'.
const LAST_SCOPE_KEY = 'tvtracker-last-scope';
const rememberScope = (scope) => {
  try { localStorage.setItem(LAST_SCOPE_KEY, scope); } catch (e) {}
};
// "Questo browser ha gia' sincronizzato quell'account": c'e' un timestamp.
const accountKnownLocally = (uid) => {
  try { return (parseInt(localStorage.getItem(scopedKey('data-ts', uid)) || '0', 10) || 0) > 0; }
  catch (e) { return false; }
};
const initialScope = () => {
  try {
    const last = localStorage.getItem(LAST_SCOPE_KEY);
    if (last && !isLocalScope(last) && localStorage.getItem(scopedKey('data', last)) !== null && accountKnownLocally(last)) return last;
  } catch (e) {}
  return localScope();
};

// [v36] Cosa ha scelto chi non ha un account: 'guest', 'creator' o niente.
const LOCAL_CHOICE_KEY = 'tvtracker-local-choice';
const localChoice = () => {
  try { const v = localStorage.getItem(LOCAL_CHOICE_KEY); return isLocalScope(v) ? v : null; }
  catch (e) { return null; }
};
const saveLocalChoice = (scope) => {
  try { if (scope) localStorage.setItem(LOCAL_CHOICE_KEY, scope); else localStorage.removeItem(LOCAL_CHOICE_KEY); }
  catch (e) {}
};
const guestShowCount = () => {
  try { return countShows(JSON.parse(localStorage.getItem(scopedKey('data', GUEST_SCOPE)) || '[]')); }
  catch (e) { return 0; }
};
// Finche' non si e' scelto: la propria lista se c'e' gia', altrimenti le serie
// di Samuele, che fanno da sfondo alla schermata d'ingresso.
const localScope = () => localChoice() || (guestShowCount() ? GUEST_SCOPE : CREATOR_SCOPE);

// Passa allo scomparto di un'identita': carica i suoi dati locali e AZZERA il
// timestamp di riferimento. Senza l'azzeramento, il timestamp dell'identita'
// precedente farebbe scartare il primo snapshot della nuova (vedi il commento
// lungo su GUEST_SCOPE). Va chiamata PRIMA di attaccare i listener Firestore.
const applyScope = (scope) => {
  storeScope = scope;

  const readJson = (name, fallback) => {
    try {
      const raw = localStorage.getItem(scopedKey(name));
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      return parsed ?? fallback;
    } catch (e) { return fallback; }
  };

  data = readJson('data', []);
  if (!Array.isArray(data)) data = [];
  ratingsData = readJson('ratings', {});
  watchData = readJson('watchdata', {});
  localDataTimestamp = parseInt(localStorage.getItem(scopedKey('data-ts')) || '0', 10) || 0;
  ratingsTimestamp = parseInt(localStorage.getItem(scopedKey('ratings-ts')) || '0', 10) || 0;
  watchTimestamp = parseInt(localStorage.getItem(scopedKey('watchdata-ts')) || '0', 10) || 0;

  // Le tre bandierine dell'eco vanno riportate a zero: se un cambio di identita'
  // capita mentre ne era alzata una, ogni salvataggio successivo uscirebbe
  // subito e la nuova libreria non verrebbe mai scritta.
  applyingRemoteShows = false;
  applyingRemoteRatings = false;
  applyingRemoteWatchData = false;
  lastShowsWrittenJson = null;
  pendingShowsWrite = false;

  ensureSchema();
  // [v25] Anche il tema e' per identita': cambiando account cambia con lui.
  loadPrefs();
  applyActiveTheme();
  // showDetailsCache NON si svuota: contiene dati pubblici di TMDB (stagioni,
  // trama, cast), non dati dell'utente. Svuotarla costringerebbe a rifare una
  // fetch per ogni serie a ogni accesso, senza proteggere nulla.
};

// Prima accensione di un account: i documenti sotto /users/{uid} non esistono
// ancora e vengono creati VUOTI.
//
// [SCELTA] La versione precedente li seminava con i dati locali, o con quelli
// dell'archivio condiviso /tvtracker se piu' ricchi. Comodo per la migrazione di
// chi possiede l'archivio, sbagliato per chiunque altro: bastava registrarsi per
// ritrovarsi in casa la libreria di un altro. Un account nuovo e' un account
// nuovo. Chi vuole portarci una lista usa Esporta backup prima e Importa backup
// dopo, che sono operazioni esplicite e sotto il suo controllo.
const createEmptyUserDocs = async () => {
  if (!showsDocRef || !ratingsDocRef || !watchDataDocRef) return false;

  // [CORSA] Le tre bandierine "sto applicando dati remoti" fanno uscire subito
  // saveShowsToFirebase / saveRatings / saveWatchData. Vanno alzate PRIMA della
  // get(): initFirebase parte prima di initData, e un saveData() qualsiasi nel
  // frattempo (basta uno schema da normalizzare all'avvio) scriverebbe la
  // libreria precedente sui documenti dell'account appena creato — che a quel
  // punto risulterebbe gia' esistente, e nascerebbe pieno.
  applyingRemoteShows = true;
  applyingRemoteRatings = true;
  applyingRemoteWatchData = true;
  try {
    const snap = await showsDocRef.get();
    if (snap.exists) return false;

    // Esplicitamente loadEmptyLibrary, non la libreria di partenza dello
    // scomparto: un account nuovo non eredita nulla, nemmeno dall'ospite.
    const emptyLibrary = await loadEmptyLibrary();
    const ts = Date.now();

    // Prima si svuota lo stato locale, poi si scrive: nell'ordine inverso la
    // libreria di prima resterebbe in memoria, visibile e pronta a risalire al
    // primo salvataggio.
    data = emptyLibrary;
    ensureSchema();
    ratingsData = {};
    watchData = {};
    localDataTimestamp = ts;
    ratingsTimestamp = ts;
    watchTimestamp = ts;
    localStorage.setItem(scopedKey('data'), JSON.stringify(data));
    localStorage.setItem(scopedKey('data-ts'), String(ts));
    saveRatingsLocal();
    saveWatchDataLocal();

    const stamp = firebase.firestore.FieldValue.serverTimestamp();
    await Promise.all([
      showsDocRef.set({ data, ts, updatedAt: stamp }),
      ratingsDocRef.set({ data: {}, ts, updatedAt: stamp }),
      watchDataDocRef.set({ data: {}, ts, updatedAt: stamp }),
    ]);
    return true;   // true = account appena creato
  } catch (e) {
    console.error('Creazione del profilo fallita:', e);
    return false;
  } finally {
    applyingRemoteShows = false;
    applyingRemoteRatings = false;
    applyingRemoteWatchData = false;
  }
};

// Codice lungo e facile da sbagliare, usato in tre punti.
const POPUP_UNSUPPORTED = 'auth/operation-not-supported-in-this-environment';

const authErrorMessage = (e) => {
  const code = e?.code || '';
  if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') return null;
  if (code === 'auth/account-exists-with-different-credential') {
    return 'Esiste gia\' un account con questa email ma con un altro metodo di accesso. Entra con quello che avevi usato la prima volta.';
  }
  if (code === 'auth/too-many-requests') {
    return 'Troppi tentativi ravvicinati: Firebase ha bloccato temporaneamente l\'accesso da questo dispositivo. Riprova fra qualche minuto.';
  }
  if (code === 'auth/configuration-not-found' || code === 'auth/internal-error') {
    return 'Autenticazione non ancora attivata su questo progetto Firebase. Apri Console Firebase > Authentication e premi "Inizia", poi abilita i provider Anonimo e Google.';
  }
  if (code === 'auth/operation-not-allowed') {
    return 'Questo metodo di accesso non e\' abilitato. Console Firebase > Authentication > Sign-in method.';
  }
  if (code === 'auth/unauthorized-domain') {
    return `Il dominio ${location.hostname} non e' fra quelli autorizzati. Aggiungilo in Console Firebase > Authentication > Settings > Domini autorizzati.`;
  }
  if (code === 'auth/popup-blocked') {
    return 'Il browser ha bloccato la finestra di accesso: consenti i popup per questo sito e riprova.';
  }
  if (code === 'auth/network-request-failed') {
    return 'Rete non raggiungibile: l\'accesso non e\' andato a buon fine.';
  }
  return `Accesso non riuscito: ${e?.message || e}`;
};

// "Ospite" (dati solo su questo dispositivo), "Serie di Samuele" e il nome
// dell'account (dati sincronizzati). Prima le etichette erano tre — "Ospite",
// "Ospite salvato", "Non collegato" — e nessuna diceva dove finissero i dati.
const updateAccountUi = () => {
  const label = document.getElementById('accountLabel');
  if (label) {
    label.textContent = currentUser
      ? (currentUser.isAnonymous ? 'Account anonimo' : (currentUser.displayName || currentUser.email || 'Il mio account'))
      : (isCreatorView() ? 'Serie di Samuele' : 'Ospite');
  }
  const guest = document.getElementById('authGuest');
  const user  = document.getElementById('authUser');
  if (guest) guest.hidden = !!currentUser;
  if (user)  user.hidden  = !currentUser;

  // [v36] Senza account: quale delle due librerie si sta guardando, e il
  // passaggio all'altra.
  const viewing = !currentUser && isCreatorView();
  document.body.classList.toggle('creator-view', viewing);
  const bar = document.getElementById('creatorBar');
  if (bar) bar.hidden = !viewing;
  const switchBtn = document.getElementById('authSwitchBtn');
  if (switchBtn) {
    switchBtn.hidden = !!currentUser;
    switchBtn.innerHTML = viewing
      ? '<i class="fas fa-hard-drive btn-icon" aria-hidden="true"></i> Vai alla mia lista da ospite'
      : '<i class="fas fa-tv btn-icon" aria-hidden="true"></i> Guarda le serie di Samuele';
  }
  const stateTitle = document.getElementById('authGuestTitle');
  const stateText = document.getElementById('authGuestText');
  if (stateTitle) stateTitle.textContent = viewing ? 'Stai guardando le serie di Samuele' : 'Stai usando l\'app come ospite';
  if (stateText) stateText.textContent = viewing
    ? 'Sono in sola lettura. Per segnare episodi e voti serve una lista tua: da ospite o con un account.'
    : 'La tua lista e\' salvata solo in questo browser. Non viene sincronizzata e non e\' visibile da altri dispositivi.';

  const who = document.getElementById('authUserWho');
  if (who && currentUser) {
    who.textContent = currentUser.isAnonymous
      ? 'Sei entrato con un account anonimo. La libreria e\' sincronizzata, ma legata a questo profilo: se esci non c\'e\' modo di rientrarci.'
      : `Sei entrato come ${currentUser.displayName || currentUser.email || 'utente'}. La libreria e\' sincronizzata su tutti i dispositivi in cui usi questo account.`;
  }
};

const initFirebase = () => {
  // L'SDK arriva da gstatic.com: puo' mancare per un blocco di rete, un blocco
  // pubblicita' aggressivo o una prima visita offline. Non e' un errore di
  // sincronizzazione, e' semplicemente modalita' locale — e senza questa
  // guardia il badge restava fisso su "Errore sync" con l'app perfettamente
  // funzionante.
  if (typeof firebase === 'undefined' || !firebase.initializeApp) {
    firebaseEnabled = false;
    updateSyncStatus('local');
    return;
  }
  if (!FIREBASE_CONFIG.apiKey || FIREBASE_CONFIG.apiKey.includes('INSERISCI_QUI')) {
    firebaseEnabled = false;
    updateSyncStatus('local');
    return;
  }
  try {
    firebase.initializeApp(FIREBASE_CONFIG);
    firestoreDb = firebase.firestore();

    // [FIX PWA] Chi ha fatto l'accesso via redirect (l'unico praticabile
    // nell'app installata su iOS) rientra qui. onAuthStateChanged scatta
    // comunque; questa chiamata serve a intercettare gli errori del giro di
    // ritorno, che altrimenti resterebbero muti.
    firebase.auth().getRedirectResult().catch((e) => {
      const msg = authErrorMessage(e);
      if (msg) showError(msg);
    });

    firebase.auth().onAuthStateChanged(async (user) => {
      const previousScope = storeScope;
      currentUser = user;
      stopFirestoreListeners();
      updateAccountUi();

      try { sessionStorage.removeItem(AUTH_REDIRECT_KEY); } catch (e) {}
      // [v36] Uscita da un account: si torna alla schermata d'ingresso.
      if (!user && !isLocalScope(previousScope)) saveLocalChoice(null);
      if (user) closeWelcome();
      const nextScope = user ? user.uid : localScope();
      // Il cambio di scomparto va fatto SEMPRE prima di toccare i riferimenti ai
      // documenti e i listener: e' quello che azzera il timestamp e carica i dati
      // giusti. Al primo giro previousScope e nextScope coincidono se l'avvio ha
      // gia' aperto lo scomparto giusto (vedi initialScope), quindi la guardia
      // evita una ricarica inutile.
      let scopeChanged = false;
      if (nextScope !== previousScope || !scopeInitialised) {
        applyScope(nextScope);
        scopeInitialised = true;
        scopeChanged = true;
      }
      rememberScope(nextScope);
      // Uscita da un account su un browser in cui lo scomparto locale non era
      // mai stato riempito: riparte come al primo avvio, non da vuoto.
      if (!user && scopeChanged && !data.length) await initData();
      updateAccountUi();   // adesso lo scomparto e' quello giusto

      let isNewAccount = false;
      if (user) {
        const refs = userDocRefs(firestoreDb, user.uid);
        showsDocRef = refs.shows;
        ratingsDocRef = refs.ratings;
        watchDataDocRef = refs.watch;
        prefsDocRef = refs.prefs;
        firebaseEnabled = true;
        updateSyncStatus('connecting');
        // [v17 PERF] Un account che questo browser ha gia' sincronizzato esiste
        // per forza sul cloud: la get() di controllo costava un giro completo
        // di rete PRIMA di attaccare i listener, cioe' prima di vedere i dati
        // aggiornati. Si fa solo per un account mai visto qui.
        isNewAccount = accountKnownLocally(user.uid) ? false : await createEmptyUserDocs();
        listenToRatings();
        listenToWatchData();
        listenToShows();
        listenToPrefs();
        if (isNewAccount) {
          showToast('Account creato: la libreria parte vuota. Per portarci una lista, usa "Importa backup" dal menu ⋮.', 'success');
        }
      } else {
        // [SCELTA] Senza accesso l'app lavora SOLO in locale. Prima continuava a
        // sincronizzare su /tvtracker/*, tre documenti scrivibili da chiunque
        // conoscesse il project id: un ospite vedeva e poteva modificare
        // l'archivio di qualcun altro, e uscendo da un account ci finiva dentro
        // la libreria privata appena lasciata. Ora ospite vuol dire ospite: i
        // dati restano in questo browser, e si sincronizzano solo dopo l'accesso.
        showsDocRef = null;
        ratingsDocRef = null;
        watchDataDocRef = null;
        prefsDocRef = null;
        firebaseEnabled = false;
        updateSyncStatus('local');
      }
      // [v17] Se lo scomparto era gia' quello giusto (avvio nello scomparto
      // ricordato) non c'e' niente da ridisegnare: prima qui partiva sempre un
      // secondo render completo della pagina, uguale al primo. I dati nuovi
      // arrivano con gli snapshot, che ridisegnano da soli.
      if (scopeChanged || isNewAccount) render();
      // Un'altra libreria puo' avere dettagli vecchi diversi da quella di prima.
      if (scopeChanged) refreshStaleDetails({ force: true }).catch(() => {});
      if (!user) openWelcome();
    });

  } catch (e) {
    console.error('Firebase init error:', e);
    firebaseEnabled = false;
    updateSyncStatus('error');
  }
};

// ==================== [v36] INGRESSO SENZA ACCOUNT ====================
// Chi entra senza account sceglie: creare un account, guardare le serie di
// Samuele, usare l'app da ospite con una lista propria. La scelta si ricorda;
// si cambia dal pannello Account o dalla barra sopra la libreria, e si
// ripresenta quando si esce da un account.
//
// Una vecchia voce "Vedi lista pubblica" era stata tolta perche' non si capiva
// di chi fossero i dati a video. Qui le serie di Samuele stanno in uno scomparto
// loro, una barra dice sempre di chi sono, e non si possono modificare.
const AUTH_REDIRECT_KEY = 'tvtracker-auth-redirect';
// Risolta quando i pulsanti del pannello Account sono collegati.
let markAuthReady = () => {};
const authReady = new Promise((resolve) => { markAuthReady = resolve; });

const openAuthModal = () => {
  updateAccountUi();
  const modal = document.getElementById('authModal');
  if (modal) modal.style.display = 'flex';
};

const switchLocalLibrary = async (scope) => {
  saveLocalChoice(scope);
  closeWelcome();
  if (currentUser || scope === storeScope) return;
  applyScope(scope);
  rememberScope(scope);
  selectedShows.clear();
  bulkMode = false;
  compareSelection = [];
  syncCompareUi();
  recsCache = null;
  updateAccountUi();
  updateSyncStatus('local');
  await initData();
  if (storeScope !== scope) return;   // nel frattempo si e' fatto l'accesso
  await render();
  window.scrollTo({ top: 0 });
  refreshCreatorLibrary().then((changed) => { if (changed) render(); }).catch(() => {});
  refreshStaleDetails({ force: true }).catch(() => {});
  requestNotifyCheck();
};

const guestChoiceText = () => {
  const n = guestShowCount();
  if (!n) return 'Crei la tua lista da zero. Resta solo su questo dispositivo.';
  return n === 1 ? 'Ritrovi la serie salvata su questo dispositivo.' : `Ritrovi le ${n} serie salvate su questo dispositivo.`;
};
const entryButtonHtml = (id, icon, title, text, main = false) =>
  `<button type="button" class="entry-choice${main ? ' entry-choice-main' : ''}" id="${id}"><i class="fas ${icon} entry-choice-icon" aria-hidden="true"></i><span class="entry-choice-text"><strong>${title}</strong><span>${escapeHtml(text)}</span></span><i class="fas fa-chevron-right" aria-hidden="true"></i></button>`;

const closeWelcome = () => { document.querySelector('.welcome-modal')?.remove(); };

const wireAccountChoice = (button, modal) => {
  button.onclick = async () => {
    button.disabled = true;
    // Di solito e' gia' pronto; su una rete lenta la rotellina dice che arriva.
    button.querySelector('.entry-choice-icon').className = 'fas fa-circle-notch fa-spin entry-choice-icon';
    await authReady;
    if (!modal.isConnected) return;   // chiusa mentre Firebase arrivava
    modal.remove();
    openAuthModal();
  };
};

const openWelcome = () => {
  if (currentUser || localChoice() || document.querySelector('.welcome-modal')) return;
  if (document.getElementById('authModal')?.style.display === 'flex') return;
  const modal = document.createElement('div');
  modal.className = 'modal-overlay welcome-modal';
  modal.innerHTML = `<div class="modal-content edit-modal"><div class="modal-header"><h2>Come vuoi entrare?</h2></div><div class="entry-choices">
    ${entryButtonHtml('welcomeAccount', 'fa-user-plus', 'Crea un account', 'La tua lista su tutti i tuoi dispositivi. Se ne hai già uno, accedi da qui.', true)}
    ${entryButtonHtml('welcomeCreator', 'fa-tv', 'Guarda le serie di Samuele', 'La libreria di chi ha creato il sito, con voti e diario.')}
    ${entryButtonHtml('welcomeGuest', 'fa-hard-drive', 'Continua come ospite', guestChoiceText())}
    <p class="auth-fineprint">Puoi cambiare quando vuoi dal pulsante Account in alto.</p>
  </div></div>`;
  mountModal(modal);
  wireAccountChoice(modal.querySelector('#welcomeAccount'), modal);
  modal.querySelector('#welcomeCreator').onclick = () => switchLocalLibrary(CREATOR_SCOPE);
  modal.querySelector('#welcomeGuest').onclick = () => switchLocalLibrary(GUEST_SCOPE);
};

// Le serie di Samuele non si modificano. Tutte le modifiche passano da saveData,
// saveRatings o saveWatchData: li' si torna alla copia salvata e si propone una
// lista propria, invece di ripetere il controllo in ogni pulsante.
const rejectCreatorEdit = () => {
  const read = (name, fallback) => {
    try { return JSON.parse(localStorage.getItem(scopedKey(name))) ?? fallback; } catch (e) { return fallback; }
  };
  data = read('data', []);
  ratingsData = read('ratings', {});
  watchData = read('watchdata', {});
  scheduleRender(0);
  if (document.querySelector('.readonly-modal')) return;
  document.querySelectorAll('.modal-overlay:not(#authModal):not(#compareModal)').forEach((m) => {
    if (typeof m.__dismiss === 'function') m.__dismiss(); else m.remove();
  });
  clearToast();
  const modal = document.createElement('div');
  modal.className = 'modal-overlay readonly-modal';
  modal.innerHTML = `<div class="modal-content edit-modal"><div class="modal-header"><h2>Queste serie sono di Samuele</h2><button class="modal-close" aria-label="Chiudi">&times;</button></div><div class="entry-choices">
    <p class="auth-note">Puoi guardarle, non modificarle. Per aggiungere serie, voti ed episodi usa una lista tua.</p>
    ${entryButtonHtml('readonlyAccount', 'fa-user-plus', 'Crea un account', 'La tua lista su tutti i tuoi dispositivi.', true)}
    ${entryButtonHtml('readonlyGuest', 'fa-hard-drive', 'Continua come ospite', guestChoiceText())}
  </div></div>`;
  mountModal(modal);
  wireAccountChoice(modal.querySelector('#readonlyAccount'), modal);
  modal.querySelector('#readonlyGuest').onclick = () => { modal.remove(); switchLocalLibrary(GUEST_SCOPE); };
  modal.querySelector('.modal-close').onclick = () => modal.remove();
  modal.onclick = (e) => { if (e.target === modal) modal.remove(); };
};

const setupAuth = () => {
  const modal = document.getElementById('authModal');
  const btn = document.getElementById('accountBtn');
  if (!modal || !btn) return;
  const close = () => { modal.style.display = 'none'; };
  // Chiusa senza accedere: se non si era ancora scelto, si torna alla scelta.
  const dismiss = () => { close(); openWelcome(); };

  btn.onclick = openAuthModal;
  const closeBtn = document.getElementById('authClose');
  if (closeBtn) closeBtn.onclick = dismiss;
  modal.onclick = (e) => { if (e.target === modal) dismiss(); };
  modal.__dismiss = dismiss;   // Esc
  const switchBtn = document.getElementById('authSwitchBtn');
  if (switchBtn) switchBtn.onclick = () => { close(); switchLocalLibrary(isCreatorView() ? GUEST_SCOPE : CREATOR_SCOPE); };
  const barAccount = document.getElementById('creatorBarAccount');
  if (barAccount) barAccount.onclick = openAuthModal;
  markAuthReady();

  // Se Firebase non e' configurato i pulsanti non devono restare li' a fingere.
  if (!firestoreDb) {
    const guest = document.getElementById('authGuest');
    if (guest) guest.innerHTML = '<p style="color:var(--text-muted);font-size:14px;margin:0;">Sincronizzazione non configurata: l\'app sta lavorando solo in locale su questo dispositivo.</p>';
    return;
  }

  const busy = async (button, fn) => {
    const original = button.innerHTML;
    button.disabled = true;
    button.innerHTML = '<i class="fas fa-circle-notch fa-spin btn-icon"></i> Attendi...';
    try { await fn(); close(); }
    catch (e) {
      console.error('Auth:', e);
      const msg = authErrorMessage(e);
      if (msg) showError(msg);   // null = l'utente ha chiuso il popup, non e' un errore
    }
    finally { button.disabled = false; button.innerHTML = original; }
  };

  const anonBtn = document.getElementById('authAnonBtn');
  if (anonBtn) anonBtn.onclick = () => busy(anonBtn, () => firebase.auth().signInAnonymously());

  const googleBtn = document.getElementById('authGoogleBtn');
  if (googleBtn) googleBtn.onclick = () => busy(googleBtn, async () => {
    const provider = new firebase.auth.GoogleAuthProvider();

    // Se si e' entrati come anonimi, si COLLEGA l'account invece di crearne uno
    // nuovo: altrimenti la libreria costruita da ospite resterebbe orfana.
    if (currentUser?.isAnonymous) {
      try { await currentUser.linkWithPopup(provider); return; }
      catch (e) {
        if (e?.code === 'auth/popup-blocked' || e?.code === POPUP_UNSUPPORTED) {
          await currentUser.linkWithRedirect(provider);
          return;
        }
        if (e?.code !== 'auth/credential-already-in-use' && e?.code !== 'auth/email-already-in-use') throw e;

        // [FIX] Prima si cadeva in silenzio su signInWithPopup: l'utente entrava
        // nell'altro profilo e la libreria costruita da ospite spariva dalla
        // vista senza una parola. Ora glielo si dice, e puo' esportarla prima.
        const proceed = await confirmDialog({
          title: 'Questo Google e\' gia\' collegato a un altro profilo',
          message: 'Non posso unire i due profili. Se continui, entri nell\'altro account e la libreria costruita da ospite resta indietro: e\' salvata su questo dispositivo, ma non la vedrai piu\' nell\'app.\n\nSe ti serve, annulla ed esporta prima un backup dal menu ⋮.',
          confirmLabel: 'Entra nell\'altro account', danger: true,
        });
        if (!proceed) return;
      }
    }

    // [FIX PWA] In standalone su iOS i popup vengono bloccati o si aprono in un
    // contesto che non torna mai indietro: l'accesso con Google era di fatto
    // impossibile dall'app installata. Se il popup non e' praticabile si passa
    // al redirect, che getRedirectResult raccoglie al rientro.
    try {
      await firebase.auth().signInWithPopup(provider);
    } catch (e) {
      if (e?.code === 'auth/popup-blocked' || e?.code === POPUP_UNSUPPORTED) {
        // Al rientro la schermata d'ingresso aspetta l'esito dell'accesso.
        try { sessionStorage.setItem(AUTH_REDIRECT_KEY, '1'); } catch (err) {}
        await firebase.auth().signInWithRedirect(provider);
        return;
      }
      throw e;
    }
  });

  const logoutBtn = document.getElementById('authLogoutBtn');
  if (logoutBtn) logoutBtn.onclick = async () => {
    if (currentUser?.isAnonymous && !await confirmDialog({
      title: 'Esci dall\'account ospite',
      message: 'Questo profilo e\' anonimo: uscendo non c\'e\' modo di rientrarci e la copia nel cloud diventa irraggiungibile.\n\nLa lista da ospite di questo dispositivo e\' un\'altra cosa e resta dov\'e\'.',
      confirmLabel: 'Esci lo stesso', danger: true,
    })) return;
    close();
    await firebase.auth().signOut();
  };

  // [NUOVO] Senza questo, gli account anonimi e i loro documenti restano in
  // Firestore per sempre e l'utente non ha alcun modo di cancellare i propri
  // dati dal cloud.
  const deleteBtn = document.getElementById('authDeleteBtn');
  if (deleteBtn) deleteBtn.onclick = async () => {
    if (!currentUser) return;
    if (!await confirmDialog({
      title: 'Elimina l\'account e i dati nel cloud',
      message: 'Vengono cancellati i documenti di questo account su Firestore (elenco, voti, diario, tema) e l\'account stesso.\n\nLa copia locale di questo dispositivo NON viene toccata: dopo l\'eliminazione la ritrovi usando l\'app come ospite.\n\nL\'operazione non e\' reversibile.',
      confirmLabel: 'Elimina definitivamente', danger: true,
    })) return;
    close();
    try {
      stopFirestoreListeners();
      firebaseEnabled = false;   // niente scritture di coda mentre si cancella
      await Promise.all([
        showsDocRef?.delete(),
        ratingsDocRef?.delete(),
        watchDataDocRef?.delete(),
        // [v25] Il tema: puo' non esistere (mai scelto) e la sua assenza non
        // deve bloccare l'eliminazione del resto.
        prefsDocRef?.delete().catch(() => {}),
      ].filter(Boolean));
      await currentUser.delete();
      showToast('Account eliminato.', 'success');
    } catch (e) {
      console.error('Eliminazione account:', e);
      if (e?.code === 'auth/requires-recent-login') {
        showError('Per sicurezza Firebase chiede un accesso recente: esci, rientra e riprova subito dopo.');
      } else {
        showError(`Eliminazione non riuscita: ${e?.message || e}`);
      }
    }
  };
};

// [FIX] Voti e diario non avevano alcuna protezione temporale: vinceva sempre
// l'ultimo snapshot arrivato, e il ramo "documento assente" spingeva su il
// locale senza guardare niente. Ora seguono la stessa regola di `shows` — campo
// `ts` scritto insieme ai dati e snapshot piu' vecchi del locale ignorati.
const listenToRatings = () => {
  if (!firebaseEnabled || !ratingsDocRef) return;
  unsubRatings = ratingsDocRef.onSnapshot((doc) => {
    if (doc.exists) {
      const remote = doc.data().data || {};
      const remoteTs = doc.data().ts || 0;
      if (JSON.stringify(remote) === JSON.stringify(ratingsData)) { updateSyncStatus('synced'); return; }
      if (remoteTs < ratingsTimestamp) {
        // [v17] Il locale e' piu' recente del cloud e diverso: una modifica fatta
        // prima che la sincronizzazione partisse (o offline) che non e' mai
        // salita. Prima la si ignorava e basta, e restava solo su questo
        // dispositivo finche' non se ne faceva un'altra.
        pushLocalRatings();
        return;
      }
      applyingRemoteRatings = true;
      ratingsData = remote;
      ratingsTimestamp = remoteTs;
      saveRatingsLocal();
      applyingRemoteRatings = false;
      updateSyncStatus('synced');
      scheduleRender();
    } else {
      ratingsDocRef.set({ data: ratingsData, ts: ratingsTimestamp, updatedAt: firebase.firestore.FieldValue.serverTimestamp() })
        .then(() => updateSyncStatus('synced'))
        .catch(() => updateSyncStatus('error'));
    }
  }, (err) => {
    console.error('Firebase listen ratings error:', err);
    updateSyncStatus('error');
  });
};

// [FIX RESET] Sync di tempo di visione + diario, su un documento separato da "shows"
// così un Reset (che sostituisce solo "shows" con i dati di default) non li tocca.
const listenToWatchData = () => {
  if (!firebaseEnabled || !watchDataDocRef) return;
  unsubWatch = watchDataDocRef.onSnapshot((doc) => {
    if (doc.exists) {
      const remote = doc.data().data || {};
      const remoteTs = doc.data().ts || 0;
      if (JSON.stringify(remote) === JSON.stringify(watchData)) return;
      if (remoteTs < watchTimestamp) { pushLocalWatchData(); return; } // [v17] vedi listenToRatings
      applyingRemoteWatchData = true;
      watchData = remote;
      watchTimestamp = remoteTs;
      saveWatchDataLocal();
      applyingRemoteWatchData = false;
      // [v17 FIX] Mancava del tutto: gli episodi segnati su un altro dispositivo
      // arrivavano in memoria ma "Riprendi da qui", le barre di avanzamento e le
      // statistiche restavano quelle vecchie fino al primo render causato da
      // qualcos'altro. E' meta' del "gli episodi aggiornati arrivano tardi".
      scheduleRender();
    } else {
      watchDataDocRef.set({ data: watchData, ts: watchTimestamp, updatedAt: firebase.firestore.FieldValue.serverTimestamp() }).catch(() => {});
    }
  }, (err) => {
    console.error('Firebase listen watchdata error:', err);
  });
};

// FIX #1/#5: non svuotiamo mai la cache in blocco, la potiamo dei titoli non più presenti
const pruneDetailsCache = () => {
  const alive = new Set();
  for (const cat of data) for (const show of cat.shows) alive.add(show.title);
  let removed = false;
  for (const key of [...showDetailsCache.keys()]) if (!alive.has(key)) { showDetailsCache.delete(key); detailsFetchedAt.delete(key); removed = true; }
  if (removed) persistDetailsCache();
};

// [v30] I dettagli in cache sono indicizzati per titolo: se l'abbinamento cambia
// (correzione, scelta a mano, modifica arrivata da un altro dispositivo) quelli
// vecchi sono di un'altra serie e vanno buttati. Con piu' copie dello stesso
// titolo basta che una corrisponda: comparire in due categorie non deve far
// ripartire la fetch a ogni render.
const dropMismatchedDetails = () => {
  const links = new Map();
  for (const cat of data) for (const show of cat.shows) {
    if (!show.tmdbId && !show.tmdbMovieId) continue;
    if (!links.has(show.title)) links.set(show.title, new Set());
    links.get(show.title).add(show.tmdbId ? `tv:${show.tmdbId}` : `movie:${show.tmdbMovieId}`);
  }
  let removed = false;
  for (const [title, wanted] of links) {
    if (!showDetailsCache.has(title)) continue;
    const d = showDetailsCache.get(title);
    // [v34] Un film salvato col vecchio numero di puntate va riscaricato.
    const stalePuntate = d?.movie_id && d.number_of_episodes !== movieEpisodeCount(d.movie_id);
    if (d && !stalePuntate && wanted.has(d.movie_id ? `movie:${d.movie_id}` : `tv:${d.id}`)) continue;
    showDetailsCache.delete(title);
    detailsFetchedAt.delete(title);
    removed = true;
  }
  if (removed) persistDetailsCache();
};

// [v17] Ora di download di ogni voce (title -> ms). E' cio' che decide se una
// voce va rinfrescata, e NON viene toccata dal salvataggio: prima ogni
// persistDetailsCache riscriveva ts = adesso per tutte le voci.
const detailsFetchedAt = new Map();
// Cresce di uno ogni volta che arriva un dato che cambia qualcosa a schermo:
// chi ha lanciato delle fetch confronta il valore prima e dopo per sapere se
// ridisegnare, senza dover confrontare a mano decine di campi.
let detailsVersion = 0;

// Solo i campi che finiscono a schermo fuori dalla scheda dettagli: prossimo
// episodio (badge, Prossime uscite, notifiche), stagioni ed episodi (Riprendi da
// qui, barre di avanzamento, Epopee), locandina, generi (ricerca, consigli).
const detailsSignature = (d) => d ? JSON.stringify([
  d.next_episode_to_air, d.last_episode_to_air?.air_date, d.number_of_seasons, d.number_of_episodes, d.status, d.poster_path,
  (d.seasons || []).map(s => [s.season_number, s.episode_count]), d.genre_ids, d.platforms || null,
]) : 'null';

// Deterministico per titolo, fra 0,8 e 1,2: senza, le voci scaricate tutte
// insieme (primo avvio, aggiornamento dell'app) scadrebbero anche tutte insieme,
// e ogni due settimane si ripresenterebbe la raffica di 150 richieste.
const freshnessJitter = (title) => 0.8 + (parseInt(hashString(String(title)), 16) % 401) / 1000;

const isWatchingTitle = (title) => data.some(c => isWatchingCat(c) && c.shows.some(s => s.title === title));

// Quanto puo' invecchiare una voce prima di andare riscaricata.
const detailsMaxAge = (title, d) => {
  if (d === null) return DETAILS_FRESH_MS.missing;
  if (isWatchingTitle(title)) return DETAILS_FRESH_MS.live;
  const status = d?.status;
  if (status === 'Ended' || status === 'Canceled') return DETAILS_FRESH_MS.settled * freshnessJitter(title);
  return DETAILS_FRESH_MS.active * freshnessJitter(title);
};

const isDetailsStale = (title) => {
  if (!showDetailsCache.has(title)) return true;
  const d = showDetailsCache.get(title);
  // [v24] Scaricata prima che esistessero le piattaforme: va riscaricata una
  // volta, in background e in coda alle altre (vedi refreshStaleDetails).
  if (d && !Array.isArray(d.platforms)) return true;
  // Il "prossimo episodio" e' gia' uscito: il dato e' vecchio per definizione,
  // qualunque sia la sua eta'. E' il caso di "Prossime uscite" che mostra un
  // episodio di ieri invece di quello della settimana prossima.
  const ne = d?.next_episode_to_air?.air_date;
  if (ne) {
    const air = new Date(ne + 'T00:00:00');
    const today = new Date(); today.setHours(0, 0, 0, 0);
    if (!isNaN(air) && air < today) return true;
  }
  const at = detailsFetchedAt.get(title) || 0;
  return (Date.now() - at) > detailsMaxAge(title, d);
};

// Unico punto di scrittura dei dettagli arrivati da TMDB.
const storeDetails = (title, value) => {
  const had = showDetailsCache.has(title);
  const changed = !had || detailsSignature(showDetailsCache.get(title)) !== detailsSignature(value);
  showDetailsCache.set(title, value);
  detailsFetchedAt.set(title, Date.now());
  if (changed) detailsVersion++;
  persistDetailsCache();
};

// [PERF] Cache dettagli TMDB persistente: recupera al boot quello che già sappiamo.
// [v17] Si caricano TUTTE le voci, anche vecchie: una locandina o un elenco di
// stagioni di ieri sono molto meglio di una sezione vuota. Le vecchie vengono
// poi rinfrescate da refreshStaleDetails, senza bloccare il disegno.
const hydrateDetailsCacheFromStorage = () => {
  try {
    const raw = localStorage.getItem(DETAILS_CACHE_KEY);
    if (!raw) return;
    const stored = JSON.parse(raw);
    for (const [title, entry] of Object.entries(stored)) {
      if (!entry || typeof entry !== 'object' || !('data' in entry)) continue;
      showDetailsCache.set(title, entry.data);
      detailsFetchedAt.set(title, Number(entry.ts) || 0);
    }
  } catch (e) { console.warn('Cache dettagli non leggibile, verrà ricreata:', e); }
};

// Le fetch arrivano a gruppi (drag&drop, apertura app...): raggruppiamo i salvataggi
// in uno solo invece di scrivere su localStorage ad ogni singola risposta TMDB.
// [v17] Un secondo invece di 300 ms: durante un aggiornamento in background
// arrivano decine di risposte, e ogni salvataggio serializza l'intera cache.
let detailsCachePersistPending = false;
const persistDetailsCache = () => {
  if (detailsCachePersistPending) return;
  detailsCachePersistPending = true;
  setTimeout(() => {
    detailsCachePersistPending = false;
    try {
      const alive = new Set();
      for (const cat of data) for (const show of cat.shows) alive.add(show.title);
      const out = {};
      for (const [title, value] of showDetailsCache.entries()) {
        if (!alive.has(title)) continue;
        // Anche le voci null ("cercata, non trovata"): prima non si salvavano e
        // la ricerca testuale ripartiva a ogni apertura del sito.
        out[title] = { ts: detailsFetchedAt.get(title) || 0, data: value };
      }
      localStorage.setItem(DETAILS_CACHE_KEY, JSON.stringify(out));
    } catch (e) { console.warn('Impossibile salvare la cache dettagli (spazio pieno?):', e); }
  }, 1000);
};

const listenToShows = () => {
  if (!firebaseEnabled || !showsDocRef) return;
  unsubShows = showsDocRef.onSnapshot((doc) => {
    showsSnapshotSeen = true;
    // [FIX SYNC] Non applicare nulla mentre una nostra scrittura è ancora in corso:
    // eviterebbe di essere sovrascritti da uno snapshot che non riflette ancora
    // l'ultima modifica locale (es. una data appena aggiunta).
    if (pendingShowsWrite) return;
    if (!doc.exists) {
      showsDocRef.set({ data: data, ts: localDataTimestamp, updatedAt: firebase.firestore.FieldValue.serverTimestamp() }).catch(() => {});
      return;
    }
    const remoteData = doc.data().data;
    const remoteTs = doc.data().ts || 0;
    if (!Array.isArray(remoteData)) return;
    const remoteJson = JSON.stringify(remoteData);
    if (remoteJson === lastShowsWrittenJson) { updateSyncStatus('synced'); return; } // eco della nostra scrittura
    if (remoteJson === JSON.stringify(data)) { updateSyncStatus('synced'); return; }  // già allineati
    // [FIX SYNC] Ignora snapshot più vecchi di quello che abbiamo già in locale:
    // questo è il bug che faceva "sparire" le date appena salvate al riavvio.
    // [v17] ...e se il locale e' piu' recente lo si fa salire (vedi listenToRatings).
    if (remoteTs < localDataTimestamp) { saveShowsToFirebase(); return; }
    applyingRemoteShows = true;
    data = remoteData;
    // Uno snapshot scritto da una versione precedente puo' non avere id/tag:
    // senza questo, confronto e tag smetterebbero di funzionare dopo un sync.
    ensureSchema();
    localDataTimestamp = remoteTs;
    localStorage.setItem(scopedKey('data'), JSON.stringify(data));
    localStorage.setItem(scopedKey('data-ts'), String(remoteTs));
    pruneDetailsCache();
    applyingRemoteShows = false;
    updateSyncStatus('synced');
    scheduleRender();
  }, (err) => {
    console.error('Firebase listen shows error:', err);
    updateSyncStatus('error');
  });
};

const saveShowsToFirebase = async () => {
  if (!firebaseEnabled || !showsDocRef || applyingRemoteShows) return true;
  const json = JSON.stringify(data);
  lastShowsWrittenJson = json;
  pendingShowsWrite = true;
  try {
    await showsDocRef.set({ data: JSON.parse(json), ts: localDataTimestamp, updatedAt: firebase.firestore.FieldValue.serverTimestamp() });
    updateSyncStatus('synced');
    return true;
  } catch (e) {
    console.error('Errore salvataggio shows su Firebase:', e);
    lastShowsWrittenJson = null;
    updateSyncStatus('error');
    return false;
  } finally {
    pendingShowsWrite = false;
  }
};

const loadRatings = () => {
  try { const s = localStorage.getItem(scopedKey('ratings')); if (s) ratingsData = JSON.parse(s); } catch(e) { ratingsData = {}; }
};
const saveRatingsLocal = () => {
  localStorage.setItem(scopedKey('ratings'), JSON.stringify(ratingsData));
  localStorage.setItem(scopedKey('ratings-ts'), String(ratingsTimestamp));
};

const saveRatings = async () => {
  if (isCreatorView()) { rejectCreatorEdit(); return; }
  // Il timestamp si alza solo quando la modifica nasce QUI: se stiamo applicando
  // uno snapshot remoto, alzarlo farebbe ignorare gli aggiornamenti successivi
  // dell'altro dispositivo.
  if (!applyingRemoteRatings) ratingsTimestamp = Date.now();
  saveRatingsLocal();
  if (applyingRemoteRatings || !firebaseEnabled || !ratingsDocRef) return;
  try {
    await ratingsDocRef.set({ data: ratingsData, ts: ratingsTimestamp, updatedAt: firebase.firestore.FieldValue.serverTimestamp() });
    updateSyncStatus('synced');
  } catch (e) {
    console.error('Errore salvataggio ratings su Firebase:', e);
    updateSyncStatus('error');
  }
};

// [FIX RESET] Persistenza di watchData (tempo di visione + diario), separata da "shows"
const loadWatchData = () => {
  try { const s = localStorage.getItem(scopedKey('watchdata')); if (s) watchData = JSON.parse(s); } catch(e) { watchData = {}; }
};
const saveWatchDataLocal = () => {
  localStorage.setItem(scopedKey('watchdata'), JSON.stringify(watchData));
  localStorage.setItem(scopedKey('watchdata-ts'), String(watchTimestamp));
};

// [v17] Rimanda su il locale SENZA alzare il timestamp: non e' una modifica
// nuova, e' una vecchia che non era arrivata al cloud.
const pushLocalRatings = () => {
  if (!firebaseEnabled || !ratingsDocRef || applyingRemoteRatings) return;
  ratingsDocRef.set({ data: ratingsData, ts: ratingsTimestamp, updatedAt: firebase.firestore.FieldValue.serverTimestamp() })
    .then(() => updateSyncStatus('synced'))
    .catch((e) => { console.error('Errore invio voti locali:', e); updateSyncStatus('error'); });
};
const pushLocalWatchData = () => {
  if (!firebaseEnabled || !watchDataDocRef || applyingRemoteWatchData) return;
  watchDataDocRef.set({ data: watchData, ts: watchTimestamp, updatedAt: firebase.firestore.FieldValue.serverTimestamp() })
    .catch((e) => console.error('Errore invio diario locale:', e));
};

const saveWatchData = async () => {
  if (isCreatorView()) { rejectCreatorEdit(); return true; }
  if (!applyingRemoteWatchData) watchTimestamp = Date.now();
  saveWatchDataLocal();
  if (applyingRemoteWatchData || !firebaseEnabled || !watchDataDocRef) return true;
  try {
    await watchDataDocRef.set({ data: watchData, ts: watchTimestamp, updatedAt: firebase.firestore.FieldValue.serverTimestamp() });
    return true;
  } catch (e) {
    console.error('Errore salvataggio watchdata su Firebase:', e);
    return false;
  }
};

const calcAverage = (s) => (s.cast + s.trama + s.ambientazione + s.colonna_sonora + s.coinvolgimento) / 5;

// [VOTO PER STAGIONE] Da quando esistono i voti per stagione, una voce di
// ratingsData puo' esistere con le sole `seasons` dentro: chi vota la stagione
// 3 di una serie a cui non ha mai dato un voto complessivo. In quel caso
// `average` non c'e'.
// QUALUNQUE lettura di un voto passa da qui, altrimenti prima o poi si arriva a
// undefined.toFixed(1) — e succederebbe dentro doRender, cioe' a schermo bianco.
const ratingOf = (title) => {
  const e = ratingsData[title];
  return (e && typeof e.average === 'number') ? e : null;
};
const ratedTitles = () => Object.keys(ratingsData).filter(t => ratingOf(t));
const toStars = (val) => { const full = Math.round(val / 2); return '★'.repeat(full) + '☆'.repeat(5 - full); };

// ==================== [7/2] TEMPO DI VISIONE, DIARIO, STREAMING ====================
// Trova il riferimento "vivo" (categoria/indice/oggetto) di una serie a partire dal titolo.
// Serve perché le modali (dettagli) lavorano per titolo, ma per modificare i dati
// (date, note di diario) serve l'oggetto originale dentro `data`.
const findShowRef = (title) => {
  for (let ci = 0; ci < data.length; ci++) {
    const si = data[ci].shows.findIndex(s => s.title === title);
    if (si !== -1) return { catIdx: ci, showIdx: si, show: data[ci].shows[si], cat: data[ci] };
  }
  return null;
};

// [2] Tracciamento automatico: si attiva SOLO quando una serie viene spostata
// esplicitamente (drag&drop o menu "Sposta in...") da/verso la categoria "Sto guardando".
// Le serie già presenti in una categoria (comprese quelle già in "Sto guardando" o già
// viste) NON ricevono date automaticamente: solo un bottone manuale nel dettaglio.
// [FIX RESET] Le date vivono in watchData (per titolo), non sull'oggetto show,
// così un Reset dell'elenco serie non le cancella.
const trackWatchTransition = (show, srcCat, dstCat) => {
  if (!show || !srcCat || !dstCat) return;
  const wasWatching = isWatchingCat(srcCat);
  const willWatch = isWatchingCat(dstCat);
  if (wasWatching === willWatch) return;
  const today = new Date().toISOString().slice(0, 10);
  const entry = watchData[show.title] = watchData[show.title] || {};
  let changed = false;
  if (!wasWatching && willWatch && !entry.startedAt) { entry.startedAt = today; changed = true; }
  else if (wasWatching && !willWatch && !entry.finishedAt) { entry.finishedAt = today; changed = true; }
  if (changed) saveWatchData();
};

const formatWatchDate = (iso) => {
  if (!iso) return '—';
  const d = new Date(iso + 'T00:00:00');
  if (isNaN(d)) return '—';
  return d.toLocaleDateString('it-IT', { day: '2-digit', month: 'short', year: 'numeric' });
};

const computeWatchSummary = (watch) => {
  if (!watch) return null;
  if (watch.startedAt && watch.finishedAt) {
    const start = new Date(watch.startedAt + 'T00:00:00');
    const end = new Date(watch.finishedAt + 'T00:00:00');
    if (isNaN(start) || isNaN(end)) return null;
    const days = Math.max(0, Math.round((end - start) / 86400000));
    return { type: 'done', days };
  }
  if (watch.startedAt && !watch.finishedAt) {
    const start = new Date(watch.startedAt + 'T00:00:00');
    if (isNaN(start)) return null;
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const days = Math.max(0, Math.round((today - start) / 86400000));
    return { type: 'ongoing', days };
  }
  return null;
};

// [4] Progresso episodi. La spunta per singolo episodio (checklist nel dettaglio)
// e' la fonte di verita' quando c'e'; altrimenti si ricade sul vecchio dato
// "stagione/episodio corrente", che resta comunque aggiornato per "Riprendi da
// qui", per la mini barra sulla card e per le notifiche.
const epKey = (s, e) => `${s}x${e}`;
const parseEpKey = (k) => {
  const [s, e] = String(k).split('x').map(Number);
  return (Number.isFinite(s) && Number.isFinite(e)) ? { season: s, episode: e } : null;
};

// [FIX] L'ordinamento lessicografico di Array.prototype.sort mette "10x1" prima
// di "2x1": prendere l'ultimo elemento dopo un sort() semplice riportava la
// serie indietro di otto stagioni. Qui il confronto e' numerico.
const lastWatchedEpisode = (keys) => {
  let best = null;
  for (const k of keys || []) {
    const p = parseEpKey(k);
    if (!p) continue;
    if (!best || p.season > best.season || (p.season === best.season && p.episode > best.episode)) best = p;
  }
  return best;
};

// Checklist implicita per chi aveva gia' impostato stagione/episodio prima che
// esistesse: tutto quello che viene prima risulta visto. Non viene salvata
// finche' l'utente non tocca davvero una casella (vedi markEpisode).
const derivedWatchedKeys = (title) => {
  const w = watchData[title] || {};
  const d = showDetailsCache.get(title);
  const out = [];
  if (!d?.seasons?.length || !w.currentSeason) return out;
  for (const s of d.seasons) {
    const count = s.episode_count || 0;
    if (s.season_number < w.currentSeason) {
      for (let e = 1; e <= count; e++) out.push(epKey(s.season_number, e));
    } else if (s.season_number === w.currentSeason) {
      const upto = Math.min(w.currentEpisode ?? 0, count);
      for (let e = 1; e <= upto; e++) out.push(epKey(s.season_number, e));
    }
  }
  return out;
};

const watchedKeysOf = (title) => {
  const w = watchData[title] || {};
  // Un array vuoto e' una scelta esplicita ("ho tolto tutte le spunte") e non
  // deve far ripartire la derivazione.
  return Array.isArray(w.watchedEpisodes) ? w.watchedEpisodes : derivedWatchedKeys(title);
};

// [v23] Data (locale, AAAA-MM-GG) di ogni spunta, in watchData[titolo].watchedAt
// = { "1x3": "2026-12-02" }. Vive in uno store che esiste gia': backup,
// importazione e Firestore la portano senza modifiche. Gli episodi spuntati
// prima della v23 non hanno data: le statistiche li stimano dal diario
// (inizio e fine della serie) e lo dicono.
const localIsoDate = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const stampEpisode = (w, key, watched, today) => {
  if (watched) {
    w.watchedAt = w.watchedAt || {};
    if (!w.watchedAt[key]) w.watchedAt[key] = today;
  } else if (w.watchedAt) {
    delete w.watchedAt[key];
    if (!Object.keys(w.watchedAt).length) delete w.watchedAt;
  }
};

const markEpisode = (title, season, episode, watched) => {
  const w = watchData[title] = watchData[title] || {};
  const list = new Set(watchedKeysOf(title));
  const key = epKey(season, episode);
  if (watched) list.add(key); else list.delete(key);
  stampEpisode(w, key, watched, localIsoDate());
  w.watchedEpisodes = [...list];
  const last = lastWatchedEpisode(w.watchedEpisodes);
  w.currentSeason = last?.season ?? 1;
  w.currentEpisode = last?.episode ?? 0;
  // [v18] Quando hai toccato per l'ultima volta i progressi di questa serie:
  // le notifiche non ti chiedono "l'hai visto?" se l'hai appena segnato, e
  // "episodi da recuperare" parte solo dopo una settimana di silenzio.
  w.lastMarkedAt = Date.now();
};

const markSeason = (title, seasonNumber, episodeCount, watched) => {
  const w = watchData[title] = watchData[title] || {};
  const list = new Set(watchedKeysOf(title));
  const today = localIsoDate();
  for (let e = 1; e <= episodeCount; e++) {
    const key = epKey(seasonNumber, e);
    if (watched) list.add(key); else list.delete(key);
    stampEpisode(w, key, watched, today);
  }
  w.watchedEpisodes = [...list];
  const last = lastWatchedEpisode(w.watchedEpisodes);
  w.currentSeason = last?.season ?? 1;
  w.currentEpisode = last?.episode ?? 0;
  w.lastMarkedAt = Date.now();
};

const computeEpisodeProgress = (title) => {
  const d = showDetailsCache.get(title);
  if (!d?.seasons?.length) return null;
  const w = watchData[title];
  if (!w) return null;
  if (!Array.isArray(w.watchedEpisodes) && !w.currentSeason) return null;
  const valid = new Set();
  let total = 0;
  for (const s of d.seasons) {
    const count = s.episode_count || 0;
    total += count;
    for (let e = 1; e <= count; e++) valid.add(epKey(s.season_number, e));
  }
  if (!total) return null;
  // Le chiavi che non corrispondono a nessun episodio reale (stagione tolta da
  // TMDB, dato importato male) non devono gonfiare la percentuale.
  const keys = watchedKeysOf(title).filter(k => valid.has(k));
  const last = lastWatchedEpisode(keys);
  const pct = Math.max(0, Math.min(100, Math.round((keys.length / total) * 100)));
  return {
    watched: keys.length,
    total,
    pct,
    season: last?.season ?? (w.currentSeason || 1),
    episode: last?.episode ?? 0,
  };
};

// [PERF] I provider streaming vivevano solo in RAM: persistiamo anche questi
// (TTL più lungo, cambiano raramente) per evitare fetch ripetute ad ogni apertura del dettaglio.
const hydrateProvidersCacheFromStorage = () => {
  try {
    const raw = localStorage.getItem(PROVIDERS_CACHE_KEY);
    if (!raw) return;
    const stored = JSON.parse(raw);
    const now = Date.now();
    for (const [id, entry] of Object.entries(stored)) {
      if (entry && (now - entry.ts) < PROVIDERS_CACHE_TTL) watchProvidersCache.set(Number(id), entry.data);
    }
  } catch (e) { console.warn('Cache provider non leggibile:', e); }
};
let providersCachePersistPending = false;
const persistProvidersCache = () => {
  if (providersCachePersistPending) return;
  providersCachePersistPending = true;
  setTimeout(() => {
    providersCachePersistPending = false;
    try {
      const now = Date.now();
      const out = {};
      for (const [id, value] of watchProvidersCache.entries()) out[id] = { ts: now, data: value };
      localStorage.setItem(PROVIDERS_CACHE_KEY, JSON.stringify(out));
    } catch (e) { console.warn('Impossibile salvare cache provider:', e); }
  }, 300);
};

// [5] Disponibilità streaming: TMDB espone gratuitamente gli stessi dati di JustWatch
// tramite l'endpoint watch/providers, quindi non serve una chiave API separata.
const fetchWatchProviders = async (tmdbId, movieId = null) => {
  const key = movieId ? `movie:${movieId}` : tmdbId;
  if (!key) return null;
  if (watchProvidersCache.has(key)) return watchProvidersCache.get(key);
  try {
    const res = await fetch(`https://api.themoviedb.org/3/${movieId ? `movie/${movieId}` : `tv/${tmdbId}`}/watch/providers?api_key=${TMDB_API_KEY}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j = await res.json();
    const result = j.results?.IT || j.results?.US || null;
    watchProvidersCache.set(key, result);
    persistProvidersCache();
    return result;
  } catch (e) {
    console.warn('Errore fetch watch providers:', e);
    return null; // errore di rete: non mettiamo in cache, si riprova alla prossima apertura
  }
};

const renderProvidersHtml = (prov) => {
  if (!prov) return `<p style="color:var(--text-muted);font-size:13px;margin:8px 0 0;">Non risulta disponibile in streaming/noleggio in Italia al momento.</p>`;
  const groups = [
    { key: 'flatrate', label: 'In abbonamento' },
    { key: 'rent', label: 'Noleggio' },
    { key: 'buy', label: 'Acquisto' },
  ];
  let html = '';
  for (const g of groups) {
    const list = prov[g.key];
    if (!list?.length) continue;
    html += `<div class="wt-provider-group"><div class="wt-provider-group-label">${g.label}</div><div class="wt-provider-logos">${list.map(p => `<img class="wt-provider-logo" src="https://image.tmdb.org/t/p/w45${escapeHtml(p.logo_path || '')}" alt="${escapeHtml(p.provider_name)}" title="${escapeHtml(p.provider_name)}" loading="lazy">`).join('')}</div></div>`;
  }
  if (!html) return `<p style="color:var(--text-muted);font-size:13px;margin:8px 0 0;">Non risulta disponibile in streaming/noleggio in Italia al momento.</p>`;
  html += `<div class="wt-jw-attrib">Dati forniti da JustWatch${prov.link ? ` · <a href="${escapeHtml(prov.link)}" target="_blank" rel="noopener">vedi tutte le opzioni</a>` : ''}</div>`;
  return html;
};

// ==================== [v24] PIATTAFORME ====================
// Su quali piattaforme in abbonamento si trova una serie IN ITALIA. Il dato e'
// quello di JustWatch, che TMDB espone con watch/providers: arriva nella stessa
// chiamata dei dettagli (append_to_response), quindi non costa richieste in
// piu' e si aggiorna con i tempi della cache dettagli (detailsMaxAge).
//
// Contano solo abbonamento, gratis e gratis con pubblicita' (flatrate, free,
// ads): noleggio e acquisto no, altrimenti quasi tutto sarebbe "su Prime
// Video" e "su Apple TV" perche' lo si puo' comprare li'.
//
// Il riconoscimento e' per NOME e non per ID: JustWatch ha un ID diverso per
// ogni variante ("Netflix Standard with Ads", "Paramount+ Amazon Channel") e
// li cambia ai rebrand (Max e' tornato HBO Max). Un canale dentro Prime Video
// conta per la piattaforma del canale, non per Prime Video.
// Le prime sei sono sempre nella riga; le altre (`extra`) solo se almeno una
// serie della libreria ci si trova.
// `mark` sta nel quadrato al posto del logo quando il logo non c'e' (prima
// apertura, offline).
const PLATFORMS = [
  { key: 'netflix',     label: 'Netflix',     mark: 'N',    match: /^netflix\b/ },
  { key: 'disney',      label: 'Disney+',     mark: 'D+',   match: /^disney\s*(\+|plus)/ },
  { key: 'prime',       label: 'Prime Video', mark: 'PV',   match: /^(amazon\s+)?prime\s+video\b/ },
  { key: 'paramount',   label: 'Paramount+',  mark: 'P+',   match: /^paramount\s*(\+|plus)/ },
  { key: 'hbo',         label: 'HBO Max',     mark: 'HBO',  match: /^(hbo\s*)?max\b/ },
  { key: 'now',         label: 'NOW',         mark: 'NOW',  match: /^now(\s*tv)?\b/ },
  { key: 'apple',       label: 'Apple TV',    mark: 'TV',   match: /^apple\s*tv\b/, extra: true },
  { key: 'raiplay',     label: 'RaiPlay',     mark: 'Rai',  match: /^rai\s*play\b/, extra: true },
  { key: 'crunchyroll', label: 'Crunchyroll', mark: 'CR',   match: /^crunchyroll\b/, extra: true },
];
const PLATFORM_BY_KEY = new Map(PLATFORMS.map(p => [p.key, p]));
const PLATFORM_OFFERS = ['flatrate', 'free', 'ads'];
const PLATFORM_LOGOS_KEY = 'tvtracker-platform-logos';
const PLATFORM_LOGOS_MAX_AGE = 30 * 24 * 60 * 60 * 1000;

const platformOfProvider = (name) => {
  const n = String(name || '').trim().toLowerCase();
  return PLATFORMS.find(p => p.match.test(n))?.key || null;
};

// Loghi ufficiali delle piattaforme, come li da' TMDB (logo_path). Si
// raccolgono dalle risposte dei dettagli e, se ne manca qualcuno, dall'elenco
// delle piattaforme italiane (una richiesta, al massimo una volta al mese).
let platformLogos = {};
let platformLogosAt = 0;
try {
  const raw = JSON.parse(localStorage.getItem(PLATFORM_LOGOS_KEY) || 'null');
  if (raw && typeof raw.logos === 'object') { platformLogos = raw.logos || {}; platformLogosAt = Number(raw.at) || 0; }
} catch (e) { /* voce corrotta: si riparte senza loghi */ }
const savePlatformLogos = () => {
  try { localStorage.setItem(PLATFORM_LOGOS_KEY, JSON.stringify({ at: platformLogosAt, logos: platformLogos })); }
  catch (e) { console.warn('Impossibile salvare i loghi delle piattaforme:', e); }
};

// Fra le varianti di una piattaforma vince il logo di quella principale: il
// nome piu' corto ("Netflix" su "Netflix Standard with Ads").
const pickPlatformLogos = (providers) => {
  const best = {};
  for (const pr of providers || []) {
    const key = platformOfProvider(pr.provider_name);
    if (!key || !pr.logo_path) continue;
    const len = String(pr.provider_name).length;
    if (!best[key] || len < best[key].len) best[key] = { len, path: pr.logo_path };
  }
  return Object.fromEntries(Object.entries(best).map(([k, v]) => [k, v.path]));
};

const rememberPlatformLogos = (found) => {
  let changed = false;
  for (const [k, path] of Object.entries(found)) {
    if (platformLogos[k] !== path) { platformLogos[k] = path; changed = true; }
  }
  if (changed) savePlatformLogos();
  return changed;
};

// Dalla risposta watch/providers di una serie (gia' ristretta all'Italia) alle
// chiavi delle piattaforme. [] = in Italia non e' in abbonamento da nessuna
// parte (o solo a noleggio/acquisto).
const platformsFromProviders = (it) => {
  if (!it) return [];
  const all = PLATFORM_OFFERS.flatMap(k => it[k] || []);
  rememberPlatformLogos(pickPlatformLogos(all));
  const keys = new Set(all.map(pr => platformOfProvider(pr.provider_name)).filter(Boolean));
  return PLATFORMS.map(p => p.key).filter(k => keys.has(k));
};

let platformCatalogRun = null;
let platformCatalogTriedAt = 0; // in memoria: se TMDB non risponde, non si ritenta a ogni render
const ensurePlatformLogos = () => {
  if (platformCatalogRun || !navigator.onLine) return;
  const missing = PLATFORMS.some(p => !p.extra && !platformLogos[p.key]);
  if (!missing || Date.now() - platformLogosAt < PLATFORM_LOGOS_MAX_AGE) return;
  if (Date.now() - platformCatalogTriedAt < 60 * 60 * 1000) return;
  platformCatalogTriedAt = Date.now();
  platformCatalogRun = (async () => {
    try {
      const res = await fetch(`https://api.themoviedb.org/3/watch/providers/tv?api_key=${TMDB_API_KEY}&watch_region=IT&language=it-IT`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j = await res.json();
      platformLogosAt = Date.now();
      rememberPlatformLogos(pickPlatformLogos(j.results));
      savePlatformLogos();
      renderPlatformBar();
    } catch (e) { console.warn('Elenco piattaforme non disponibile:', e); }
    finally { platformCatalogRun = null; }
  })();
};

// null = non lo sappiamo ancora (dettagli mai scaricati, o scaricati prima
// della v24 e non ancora rinfrescati); [] = in nessuna piattaforma.
const platformsOfTitle = (title) => {
  const d = showDetailsCache.get(title);
  return Array.isArray(d?.platforms) ? d.platforms : null;
};

// Filtro attivo: piattaforme scelte (una basta: "Netflix o Prime Video").
// Non si salva, come la ricerca: riaprendo l'app si rivede tutta la libreria.
let platformFilter = new Set();

const platformHit = (title) => {
  if (!platformFilter.size) return true;
  const p = platformsOfTitle(title);
  return !!p && p.some(k => platformFilter.has(k));
};

const joinOr = (items) => items.length < 2 ? (items[0] || '') : `${items.slice(0, -1).join(', ')} o ${items[items.length - 1]}`;

// Conteggi per serie, non per copia: Dexter in due categorie conta una volta.
const platformCounts = () => {
  const counts = Object.fromEntries(PLATFORMS.map(p => [p.key, 0]));
  let pending = 0;
  const selectedHits = new Set();
  for (const e of librarySeries().items) {
    const lists = e.titles.map(platformsOfTitle);
    if (lists.every(l => l === null)) {
      // In attesa: TMDB la conosce ma il dato non e' ancora arrivato. Una serie
      // che TMDB non ha (dettagli null, aggiunta a mano) non arrivera' mai.
      if (e.titles.some(t => showDetailsCache.get(t)) || e.copies.some(c => c.show.tmdbId)) pending++;
      continue;
    }
    const keys = new Set(lists.flatMap(l => l || []));
    keys.forEach(k => { counts[k]++; });
    if ([...keys].some(k => platformFilter.has(k))) selectedHits.add(e.key);
  }
  return { counts, pending, selected: selectedHits.size };
};

const renderPlatformBar = () => {
  const bar = document.getElementById('platformBar');
  if (!bar) return;
  if (!data.some(c => c.shows.length)) { bar.hidden = true; bar.innerHTML = ''; return; }
  bar.hidden = false;
  const { counts, pending, selected } = platformCounts();
  const shown = PLATFORMS.filter(p => !p.extra || counts[p.key] > 0 || platformFilter.has(p.key));
  // Una piattaforma scelta che non esiste piu' nella riga non deve restare un
  // filtro invisibile.
  for (const k of [...platformFilter]) if (!shown.some(p => p.key === k)) platformFilter.delete(k);
  // Solo il logo, come un'app sul telefono. Nome e numero si vedono quando la
  // piattaforma e' scelta; altrimenti restano per gli screen reader.
  const chips = shown.map(p => {
    const on = platformFilter.has(p.key);
    const logo = platformLogos[p.key];
    const n = counts[p.key];
    return `<button type="button" class="plat-chip${on ? ' is-on' : ''}" data-platform="${p.key}" aria-pressed="${on}" title="${escapeHtml(p.label)}">`
      + `<span class="plat-logo"><span class="plat-mark" aria-hidden="true">${escapeHtml(p.mark)}</span>`
      + (logo ? `<img src="https://image.tmdb.org/t/p/w154${escapeHtml(logo)}" alt="" decoding="async">` : '')
      + `</span><span class="plat-text${on ? '' : ' sr-only'}"><span class="plat-name">${escapeHtml(p.label)}</span> <span class="plat-count">${fmtInt(n)} serie</span></span></button>`;
  }).join('');
  const names = PLATFORMS.filter(p => platformFilter.has(p.key)).map(p => p.label);
  const waiting = pending ? ` Mancano ancora i dati di ${fmtInt(pending)} serie.` : '';
  const note = platformFilter.size
    ? (selected
      ? `<b>${fmtInt(selected)}</b> serie su ${escapeHtml(joinOr(names))}.${waiting} Dati JustWatch.`
      : `Nessuna serie della libreria su ${escapeHtml(joinOr(names))}.${waiting} Dati JustWatch.`)
    : `Abbonamenti in Italia, dati JustWatch.${waiting}`;
  // "Mostra tutte" sta sotto, accanto al conteggio, e non in coda ai chip: in
  // coda andava a capo su desktop e sul telefono finiva fuori dallo schermo.
  bar.innerHTML = `<div class="plat-row" role="group" aria-label="Filtra per piattaforma">${chips}</div>`
    + `<div class="plat-foot"><p class="plat-note" role="status">${note}</p>`
    + (platformFilter.size ? `<button type="button" class="plat-clear"><i class="fas fa-times" aria-hidden="true"></i> Mostra tutte</button>` : '')
    + `</div>`;
  bar.querySelectorAll('.plat-logo img').forEach(img => img.addEventListener('error', () => img.remove(), { once: true }));
  ensurePlatformLogos();
};

const setPlatformFilter = (next) => {
  const added = [...next].find(k => !platformFilter.has(k));
  platformFilter = next;
  const focusKey = document.activeElement?.closest?.('#platformBar .plat-chip')?.dataset.platform;
  renderPlatformBar();
  // Nome e numero entrano con un'animazione solo sulla piattaforma appena
  // scelta, non a ogni ridisegno.
  if (added) document.querySelector(`#platformBar .plat-chip[data-platform="${added}"]`)?.classList.add('is-opening');
  applySearch();
  // Il riquadro e' stato ridisegnato: il fuoco torna sul chip appena premuto,
  // altrimenti con la tastiera si ricomincia ogni volta dal primo.
  const again = focusKey && document.querySelector(`#platformBar .plat-chip[data-platform="${focusKey}"]`);
  if (again) again.focus({ preventScroll: true });
  else if (!platformFilter.size) document.querySelector('#platformBar .plat-chip')?.focus();
};

document.addEventListener('click', (e) => {
  const chip = e.target.closest?.('#platformBar .plat-chip');
  if (chip) {
    const next = new Set(platformFilter);
    const k = chip.dataset.platform;
    if (next.has(k)) next.delete(k); else next.add(k);
    setPlatformFilter(next);
    return;
  }
  if (e.target.closest?.('#platformBar .plat-clear')) setPlatformFilter(new Set());
});

// ==================== DRAG STATE ====================
// [v20] Vedi la sezione DRAG & DROP piu' sotto: il trascinamento e' ora a
// Pointer Events (funziona con mouse, dito e penna) e non piu' HTML5 DnD.

// ==================== UTIL ====================
// [SEC] Anche l'apice singolo viene escapato: oggi tutti gli attributi generati
// usano le virgolette doppie, ma è una garanzia che costa nulla mantenere.
const escapeHtml = (str) => String(str).replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/'/g,'&#39;').replace(/</g,'&lt;').replace(/>/g,'&gt;');

// Toast unificato: errori (rosso) e conferme (verde, type 'success')
// [FIX] Il timer da 5s era anonimo: due toast ravvicinati e il timer del primo
// svuotava il contenitore cancellando il secondo in anticipo. Ora è uno solo,
// azzerato ad ogni nuovo toast.
let toastTimer = null;
// Se il toast in corso ha una scadenza con effetti (es. "passata la finestra di
// annullamento, ripulisci la cache"), va eseguita anche quando lo si sostituisce
// con un altro toast prima del tempo.
let toastOnExpire = null;

const clearToast = (runExpire = true) => {
  clearTimeout(toastTimer);
  const pending = toastOnExpire;
  toastOnExpire = null;
  const c = document.getElementById('errorContainer');
  if (c) c.innerHTML = '';
  if (runExpire && pending) pending();
};

const showToast = (msg, type = 'error') => {
  // [v36] La modifica e' appena stata rifiutata: chi l'ha chiesta non deve
  // annunciare "Aggiunta" sotto l'avviso che dice il contrario.
  if (document.querySelector('.readonly-modal')) return;
  clearToast();
  const icon = type === 'success' ? 'fa-check-circle' : 'fa-exclamation-triangle';
  document.getElementById('errorContainer').innerHTML =
    `<div class="error-message${type === 'success' ? ' success' : ''}"><i class="fas ${icon}"></i> ${escapeHtml(msg)}</div>`;
  toastTimer = setTimeout(() => clearToast(), 5000);
};
const showError = (msg) => showToast(msg, 'error');

// [UNDO] Toast con un'azione. Sostituisce la conferma preventiva sulle
// eliminazioni: eliminare è immediato, ma per qualche secondo si può tornare
// indietro. Più veloce di un dialogo e più sicuro, perché protegge anche da chi
// il dialogo lo conferma per riflesso.
const UNDO_MS = 8000;
const showActionToast = (msg, actionLabel, onAction, { onExpire = null, ms = UNDO_MS } = {}) => {
  if (document.querySelector('.readonly-modal')) return;
  clearToast();
  const container = document.getElementById('errorContainer');
  container.innerHTML = `<div class="error-message undo" role="alert">
    <i class="fas fa-trash-can" aria-hidden="true"></i>
    <span class="toast-text">${escapeHtml(msg)}</span>
    <button type="button" class="toast-action"><i class="fas fa-rotate-left" aria-hidden="true"></i> ${escapeHtml(actionLabel)}</button>
    <span class="toast-timer" style="animation-duration:${ms}ms"></span>
  </div>`;
  toastOnExpire = onExpire;
  container.querySelector('.toast-action').onclick = () => {
    toastOnExpire = null;      // annullato: la scadenza non deve più scattare
    clearToast(false);
    onAction();
  };
  toastTimer = setTimeout(() => clearToast(), ms);
};

// ==================== [A11Y] MODALI ACCESSIBILI ====================
// Le modali sono create al volo in una decina di punti diversi. Invece di
// ritoccarle una per una, questo helper aggiunge a ciascuna: ruolo dialog,
// intrappolamento del Tab (altrimenti si tabba dietro all'overlay) e ritorno
// del focus all'elemento di partenza alla chiusura.
const FOCUSABLE_SELECTOR = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

const registerModal = (modal, { labelSelector = '.modal-header h2' } = {}) => {
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  const labelEl = modal.querySelector(labelSelector);
  if (labelEl) {
    if (!labelEl.id) labelEl.id = `modal-label-${Math.random().toString(36).slice(2, 9)}`;
    modal.setAttribute('aria-labelledby', labelEl.id);
  }

  // Focus sul contenitore, non sul primo bottone: dà il contesto agli screen
  // reader senza far comparire un anello di focus a chi ha aperto col mouse.
  const content = modal.querySelector('.modal-content') || modal;
  if (!content.hasAttribute('tabindex')) content.setAttribute('tabindex', '-1');

  const previouslyFocused = document.activeElement;

  modal.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return;
    const items = [...modal.querySelectorAll(FOCUSABLE_SELECTOR)].filter(el => el.offsetParent !== null || el === document.activeElement);
    if (!items.length) return;
    const first = items[0], last = items[items.length - 1];
    if (e.shiftKey && (document.activeElement === first || document.activeElement === content)) {
      e.preventDefault(); last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault(); first.focus();
    }
  });

  const originalRemove = modal.remove.bind(modal);
  modal.remove = () => {
    originalRemove();
    if (previouslyFocused && document.contains(previouslyFocused)) {
      try { previouslyFocused.focus({ preventScroll: true }); } catch (e) {}
    }
  };
  return modal;
};

// Il contenitore va messo a fuoco dopo l'inserimento nel DOM.
const mountModal = (modal, opts) => {
  document.body.appendChild(modal);
  registerModal(modal, opts);
  const content = modal.querySelector('.modal-content') || modal;
  setTimeout(() => { try { content.focus({ preventScroll: true }); } catch (e) {} }, 0);
  return modal;
};

// [14] Conferma nello stile dell'app al posto di confirm() nativo.
// Ritorna una Promise<boolean>: chiusura con X, "Annulla", click fuori o Esc = false.
const confirmDialog = ({ title, message, confirmLabel = 'Conferma', danger = false }) => new Promise((resolve) => {
  const modal = document.createElement('div');
  modal.className = 'modal-overlay';
  modal.innerHTML = `<div class="modal-content edit-modal"><div class="modal-header"><h2>${escapeHtml(title)}</h2><button class="modal-close" aria-label="Chiudi">&times;</button></div><div style="padding:24px 28px;"><p style="margin:0;color:var(--text-muted);font-size:14px;line-height:1.55;white-space:pre-line;">${escapeHtml(message)}</p></div><div class="edit-actions"><button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" id="confirmYes">${escapeHtml(confirmLabel)}</button><button class="btn btn-secondary" id="confirmNo">Annulla</button></div></div>`;
  mountModal(modal);
  const close = (result) => { modal.remove(); resolve(result); };
  // letto dall'handler di Esc: senza questo la Promise resterebbe appesa per sempre
  modal.__dismiss = () => close(false);
  modal.querySelector('#confirmYes').onclick = () => close(true);
  modal.querySelector('#confirmNo').onclick = () => close(false);
  modal.querySelector('.modal-close').onclick = () => close(false);
  modal.onclick = (e) => { if (e.target === modal) close(false); };
  // [A11Y] Nelle conferme distruttive il focus iniziale va su "Annulla":
  // un Invio distratto non deve cancellare nulla.
  setTimeout(() => modal.querySelector(danger ? '#confirmNo' : '#confirmYes').focus(), 50);
});

// [13] Esc chiude la modale in cima alla pila (possono impilarsi: dettagli -> stagioni,
// voto -> dettaglio voto). Le modali di conferma passano dal loro __dismiss per
// risolvere la Promise invece di essere solo rimosse dal DOM.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  // [v36] Account e confronto stanno sempre nel DOM, nascoste: contavano come
  // aperte, e un Esc a vuoto toglieva dalla pagina la modale del confronto.
  const modals = [...document.querySelectorAll('.modal-overlay')].filter(m => m.style.display !== 'none');
  if (!modals.length) return;
  const top = modals[modals.length - 1];
  if (typeof top.__dismiss === 'function') top.__dismiss();
  else if (top.id === 'compareModal') top.style.display = 'none';
  else if (!top.classList.contains('welcome-modal')) top.remove();   // li' si sceglie
});

// ==================== MENU FLOTTANTE (⋮) ====================
// [FIX] Il menu della card era un <div> in posizione assoluta DENTRO la card.
// Tre problemi che si sommavano:
//   1. .show-card:hover applica una transform, e una transform crea un contesto
//      di impilamento: passando il mouse su una card vicina, quella card veniva
//      disegnata SOPRA il menu aperto, che quindi diventava incliccabile;
//   2. il sottomenu "Sposta in..." si apriva solo su :hover, cioè mai su touch;
//   3. vicino al bordo inferiore o destro della finestra il pannello usciva
//      dallo schermo, senza modo di raggiungere le ultime voci.
// Qui il pannello viene creato in <body> con position:fixed. Fuori da qualsiasi
// contesto di impilamento e da qualsiasi overflow:hidden, quindi non può essere
// né coperto né tagliato; si posiziona rispetto al pulsante e si ribalta verso
// l'alto se sotto non c'è spazio. Lo usano sia il ⋮ delle card sia quello della
// barra in alto (che è dentro .top-bar, la quale ha overflow:hidden).
let floatingMenuState = null;

const closeFloatingMenu = ({ restoreFocus = false } = {}) => {
  if (!floatingMenuState) return;
  const { el, anchor: btn, teardown } = floatingMenuState;
  floatingMenuState = null;
  teardown();
  el.remove();
  if (btn) {
    btn.setAttribute('aria-expanded', 'false');
    btn.classList.remove('menu-open');
    if (restoreFocus && document.contains(btn)) { try { btn.focus({ preventScroll: true }); } catch (e) {} }
  }
};

const positionFloatingMenu = (el, btn, align) => {
  const r = btn.getBoundingClientRect();
  const gap = 6, margin = 8;
  el.style.maxHeight = 'none';
  const w = el.offsetWidth;
  const wanted = el.offsetHeight;
  const below = window.innerHeight - r.bottom - gap - margin;
  const above = r.top - gap - margin;
  // Si apre verso l'alto solo se sotto non ci sta E sopra c'è più spazio.
  const up = wanted > below && above > below;
  const maxH = Math.max(140, Math.round(up ? above : below));
  el.style.maxHeight = maxH + 'px';
  const h = Math.min(wanted, maxH);
  let top  = up ? r.top - h - gap : r.bottom + gap;
  let left = align === 'start' ? r.left : r.right - w;
  left = Math.max(margin, Math.min(left, window.innerWidth  - w - margin));
  top  = Math.max(margin, Math.min(top,  window.innerHeight - h - margin));
  el.style.left = Math.round(left) + 'px';
  el.style.top  = Math.round(top)  + 'px';
  el.dataset.direction = up ? 'up' : 'down';
};

// items: { icon, label, danger, onSelect } | { type:'submenu', icon, label, items }
//        | { type:'separator' } | { type:'note', label }
const buildMenuButton = (item) => {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'floating-menu-item' + (item.danger ? ' danger' : '');
  // [v23] Voci a scelta singola (tipo di categoria): radio con la spunta.
  const isRadio = typeof item.checked === 'boolean';
  b.setAttribute('role', isRadio ? 'menuitemradio' : 'menuitem');
  if (isRadio) b.setAttribute('aria-checked', String(item.checked));
  const icon = isRadio ? (item.checked ? 'fa-check' : null) : item.icon;
  b.innerHTML = `${icon ? `<i class="fas ${icon}" aria-hidden="true"></i>` : '<span class="floating-menu-icon-slot"></span>'}${item.hint
    ? `<span class="floating-menu-label">${escapeHtml(item.label)}<small class="floating-menu-hint">${escapeHtml(item.hint)}</small></span>`
    : `<span>${escapeHtml(item.label)}</span>`}`;
  if (item.disabled) { b.disabled = true; }
  return b;
};

const openFloatingMenu = (btn, items, { align = 'end' } = {}) => {
  // Secondo click sullo stesso pulsante: chiude (comportamento atteso di un ⋮).
  const wasThis = floatingMenuState && floatingMenuState.anchor === btn;
  closeFloatingMenu();
  if (wasThis) return;

  const el = document.createElement('div');
  el.className = 'floating-menu';
  el.setAttribute('role', 'menu');
  // [v25] Il menu vive in <body>: se nasce dentro una scheda col tema della
  // serie, ne riprende i colori invece di quelli dell'app.
  const scopedTheme = btn.closest('.series-themed')?.dataset.theme;
  if (scopedTheme) el.dataset.theme = scopedTheme;

  const addItems = (list, container, depth) => {
    for (const item of list) {
      if (item.type === 'separator') {
        const hr = document.createElement('div');
        hr.className = 'floating-menu-sep';
        container.appendChild(hr);
        continue;
      }
      if (item.type === 'note') {
        const n = document.createElement('div');
        n.className = 'floating-menu-note';
        n.textContent = item.label;
        container.appendChild(n);
        continue;
      }
      if (item.type === 'submenu') {
        // Fisarmonica dentro allo stesso pannello, non un riquadro a volo che
        // esce lateralmente: funziona identico con mouse, tastiera e dito.
        const wrap = document.createElement('div');
        wrap.className = 'floating-menu-sub';
        const head = buildMenuButton(item);
        head.classList.add('floating-menu-subhead');
        head.setAttribute('aria-expanded', 'false');
        head.insertAdjacentHTML('beforeend', '<i class="fas fa-chevron-down floating-menu-chevron" aria-hidden="true"></i>');
        const body = document.createElement('div');
        body.className = 'floating-menu-subbody';
        body.hidden = true;
        addItems(item.items, body, depth + 1);
        head.onclick = () => {
          const open = !body.hidden;
          body.hidden = open;
          head.setAttribute('aria-expanded', String(!open));
          wrap.classList.toggle('open', !open);
          positionFloatingMenu(el, btn, align);
          if (!open) body.querySelector('.floating-menu-item')?.focus();
        };
        wrap.appendChild(head); wrap.appendChild(body);
        container.appendChild(wrap);
        continue;
      }
      const b = buildMenuButton(item);
      b.onclick = () => { closeFloatingMenu(); item.onSelect?.(); };
      container.appendChild(b);
    }
  };
  addItems(items, el, 0);

  document.body.appendChild(el);
  positionFloatingMenu(el, btn, align);
  btn.setAttribute('aria-expanded', 'true');
  btn.classList.add('menu-open');

  const focusables = () => [...el.querySelectorAll('.floating-menu-item:not([disabled])')].filter(x => x.offsetParent !== null);
  const onDocPointer = (e) => { if (!el.contains(e.target) && !btn.contains(e.target)) closeFloatingMenu(); };
  const onKey = (e) => {
    if (e.key === 'Escape') {
      // Fermato qui: senza stopPropagation l'Esc chiuderebbe ANCHE la modale
      // sottostante (il menu può essere aperto sopra una scheda dettagli).
      e.stopPropagation(); e.preventDefault(); closeFloatingMenu({ restoreFocus: true }); return;
    }
    if (e.key === 'Tab') { closeFloatingMenu(); return; }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return;
    const list = focusables();
    if (!list.length) return;
    e.preventDefault();
    const i = list.indexOf(document.activeElement);
    let next;
    if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = list.length - 1;
    else if (e.key === 'ArrowDown') next = i < 0 ? 0 : (i + 1) % list.length;
    else next = i < 0 ? list.length - 1 : (i - 1 + list.length) % list.length;
    list[next].focus();
  };
  const onReflow = () => { if (floatingMenuState) positionFloatingMenu(el, btn, align); };

  document.addEventListener('pointerdown', onDocPointer, true);
  document.addEventListener('keydown', onKey, true);
  // capture:true intercetta anche lo scroll dei contenitori interni (la lista
  // categorie, il corpo di una modale), non solo quello della finestra.
  window.addEventListener('scroll', onReflow, true);
  window.addEventListener('resize', onReflow);

  floatingMenuState = {
    el, anchor: btn,
    teardown: () => {
      document.removeEventListener('pointerdown', onDocPointer, true);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('scroll', onReflow, true);
      window.removeEventListener('resize', onReflow);
    }
  };
  return el;
};

// ==================== PERSIST ====================
const saveData = async () => {
  if (isCreatorView()) { rejectCreatorEdit(); return true; }
  localDataTimestamp = Date.now();
  localStorage.setItem(scopedKey('data-ts'), String(localDataTimestamp));
  localStorage.setItem(scopedKey('data'), JSON.stringify(data));
  return await saveShowsToFirebase();
};

// [v17] Per i campi che l'app ricava da TMDB (tmdbId, seasons_count,
// locandina): NON sono una modifica dell'utente e non alzano il timestamp.
// Prima passavano da saveData, e il riempimento fatto all'avvio bastava a
// rendere la copia locale "piu' recente" del cloud: lo snapshot con le modifiche
// fatte sul telefono veniva scartato come vecchio, e al primo salvataggio
// sovrascritto. Al cloud salgono solo dopo il primo snapshot, cioe' quando si sa
// che il locale non sta coprendo una versione piu' nuova.
const saveDerivedData = () => {
  try { localStorage.setItem(scopedKey('data'), JSON.stringify(data)); }
  catch (e) { console.warn('Salvataggio locale non riuscito:', e); }
  if (firebaseEnabled && showsSnapshotSeen) saveShowsToFirebase();
};

// ==================== LIBRERIE DI PARTENZA ====================
// Due file, due significati diversi. Non vanno confusi:
//
//   data/default-data.json   Le sole categorie, vuote. E' il punto di partenza
//                            di un account NUOVO e del Reset fatto da dentro un
//                            account: nessuno deve ritrovarsi in casa la lista
//                            di qualcun altro (era il bug corretto in v9).
//   data/Samuele-data.json   La libreria personale del proprietario, nel formato
//                            dei backup v2. Dalla v36 riempie SOLO lo scomparto
//                            'creator', in sola lettura: ne' l'ospite ne' un
//                            account la ricevono in casa.
const DEFAULT_DATA_URL = './data/default-data.json';
const CREATOR_DATA_URL = './data/Samuele-data.json';

// Accetta entrambi i formati grazie a normalizeImport: l'array nudo di categorie
// (default-data.json) e l'oggetto backup con voti e diario (Samuele-data.json).
// Ritorna { cats, ratings, watch }.
const fetchLibraryFile = async (url) => {
  const res = await fetch(`${url}?t=${Date.now()}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  return normalizeImport(JSON.parse(text.replace(/^\uFEFF/, '')));
};

const loadEmptyLibrary = async () => {
  try {
    return (await fetchLibraryFile(DEFAULT_DATA_URL)).cats;
  } catch(err) {
    console.error('Errore caricamento struttura vuota:', err);
    showError(`Impossibile caricare i dati predefiniti: ${err.message}`);
    return [];
  }
};

// ==================== [v36] LE SERIE DI SAMUELE ====================
// Lo scomparto 'creator' e' una copia locale del file, per aprirsi subito e
// anche offline. Si scrive solo da qui: saveData e gli altri la rifiutano.
const stableStringify = (v) => {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).filter(k => v[k] !== undefined).sort()
      .map(k => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v === undefined ? null : v);
};

// FNV-1a a 32 bit: serve un confronto, non una firma crittografica.
const hashString = (str) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16);
};

const seedIdOf = (seed) => hashString(stableStringify({ cats: seed.cats, ratings: seed.ratings, watch: seed.watch }));

// Scarica il file e, se e' cambiato rispetto alla copia locale, la sostituisce.
// Ritorna true se c'e' qualcosa di nuovo da disegnare.
let creatorFresh = false;   // una volta per visita basta
const refreshCreatorLibrary = async () => {
  if (!isCreatorView() || (creatorFresh && data.length)) return false;
  const seed = await fetchLibraryFile(CREATOR_DATA_URL);
  const seedId = seedIdOf(seed);
  // Durante la fetch si puo' aver fatto l'accesso o cambiato lista.
  if (!isCreatorView()) return false;
  creatorFresh = true;
  if (data.length && localStorage.getItem(scopedKey('seed')) === seedId) return false;
  data = seed.cats;
  ratingsData = seed.ratings || {};
  watchData = seed.watch || {};
  ensureSchema();
  try {
    localStorage.setItem(scopedKey('data'), JSON.stringify(data));
    localStorage.setItem(scopedKey('ratings'), JSON.stringify(ratingsData));
    localStorage.setItem(scopedKey('watchdata'), JSON.stringify(watchData));
    localStorage.setItem(scopedKey('seed'), seedId);
  } catch (e) { console.warn('Copia locale delle serie di Samuele non salvata:', e); }
  return true;
};

// Prima della v36 lo scomparto ospite nasceva come copia delle serie di Samuele,
// con un timbro { seed, hash }: l'impronta del contenuto appena copiato. Se il
// contenuto e' ancora quello, l'ospite non ha aggiunto nulla di suo e la copia
// si toglie (il tema scelto resta). Se e' cambiato anche solo un voto, o se il
// timbro manca (copie di prima della v16), e' la sua lista e non si tocca.
const releaseUntouchedGuestCopy = () => {
  const read = (name) => JSON.parse(localStorage.getItem(scopedKey(name, GUEST_SCOPE)) || 'null');
  try {
    const stamp = read('seed');
    if (!stamp) return;
    const hash = hashString(stableStringify({
      lib: (read('data') || []).map(c => [c.name, c.shows.map(s => [s.title, s.progress ?? null, (s.tags || []).join('|'),
        ...(s.tmdbLocked ? [s.tmdbId || `movie:${s.tmdbMovieId}`] : [])])]),
      ratings: read('ratings') || {},
      watch: read('watchdata') || {},
    }));
    if (hash === stamp.hash) {
      for (const name of ['data', 'data-ts', 'ratings', 'ratings-ts', 'watchdata', 'watchdata-ts']) {
        localStorage.removeItem(scopedKey(name, GUEST_SCOPE));
      }
    }
    localStorage.removeItem(scopedKey('seed', GUEST_SCOPE));
  } catch (e) { console.warn('Lista da ospite non controllata:', e); }
};

const initData = async () => {
  const saved = localStorage.getItem(scopedKey('data'));
  if (saved) {
    try { data = JSON.parse(saved); if (Array.isArray(data) && data.length) return; } catch(e) {}
  }
  if (isCreatorView()) {
    try { await refreshCreatorLibrary(); }
    catch (e) {
      console.warn('Serie di Samuele non disponibili:', e);
      showError('Non riesco a caricare le serie di Samuele. Controlla la connessione e ricarica la pagina.');
    }
    return;
  }
  // [v17] Lo scomparto di un account non si riempie mai da qui: la sua libreria
  // e' quella sul cloud, e una libreria di partenza salvata con un timestamp
  // nuovo farebbe scartare lo snapshot vero come "piu' vecchio".
  if (storeScope !== GUEST_SCOPE) { if (!Array.isArray(data)) data = []; return; }
  const empty = await loadEmptyLibrary();
  if (storeScope !== GUEST_SCOPE) return;   // accesso o cambio di lista durante la fetch
  data = empty;
  // Il file di partenza non porta id, tag ne' date di aggiunta: senza questo,
  // confronto fra serie, tag e UID del calendario ICS nascono zoppi.
  ensureSchema();
  if (data.length) saveData();
};

// [FIX BACKUP] Prima qui usciva solo `data`: voti, tempo di visione, diario e
// avanzamento episodi restavano fuori dal file. Un "backup" che, ripristinato,
// riportava solo l'elenco dei titoli. Ora il file contiene i tre store.
const EXPORT_VERSION = 2;

const exportToFile = () => {
  const payload = {
    app: 'tvtracker',
    version: EXPORT_VERSION,
    exportedAt: new Date().toISOString(),
    data,
    ratings: ratingsData,
    watch: watchData,
    // [v25] Il tema e l'opzione "ogni serie col suo tema".
    prefs: themePrefs,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], {type: 'application/json'});
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `tvtracker-backup-${new Date().toISOString().slice(0,19)}.json`;
  // [FIX] Firefox richiede che l'ancora sia nel documento, e revocare l'URL
  // subito dopo il click può interrompere il download prima che parta.
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { a.remove(); URL.revokeObjectURL(url); }, 1000);
};

// Accetta entrambi i formati: l'array nudo dei backup vecchi (solo categorie) e
// il nuovo oggetto con voti e watch data. Normalizza in un'unica forma.
const normalizeImport = (parsed) => {
  let cats, ratings = null, watch = null, prefs = null;
  if (Array.isArray(parsed)) {
    cats = parsed;                       // backup v1: solo l'elenco
  } else if (parsed && Array.isArray(parsed.data)) {
    cats = parsed.data;                  // backup v2
    if (parsed.ratings && typeof parsed.ratings === 'object') ratings = parsed.ratings;
    if (parsed.watch   && typeof parsed.watch   === 'object') watch   = parsed.watch;
    if (parsed.prefs   && typeof parsed.prefs   === 'object') prefs   = normalizePrefs(parsed.prefs);
  } else {
    throw new Error('Formato non riconosciuto: serve un array di categorie o un backup TVTRACKER');
  }
  for (const cat of cats) {
    if (!cat || !cat.name || !Array.isArray(cat.shows)) throw new Error(`Categoria "${cat?.name ?? '?'}" non valida`);
  }
  return { cats, ratings, watch, prefs };
};

const importFromFile = (file) => {
  const reader = new FileReader();
  reader.onload = async (e) => {
    try {
      openImportModeModal(normalizeImport(JSON.parse(e.target.result)));
    } catch(err) { showError(`Importazione fallita: ${err.message}`); }
  };
  reader.readAsText(file);
};

// [12] Unione: le categorie con lo stesso nome (case-insensitive) vengono fuse;
// le serie con lo stesso titolo già presenti nella categoria non vengono duplicate.
const mergeImportedData = ({ cats, ratings, watch }) => {
  for (const importedCat of cats) {
    let targetCat = data.find(c => c.name.toLowerCase() === importedCat.name.toLowerCase());
    if (!targetCat) {
      targetCat = { name: importedCat.name, shows: [] };
      data.push(targetCat);
    }
    const existingTitles = new Set(targetCat.shows.map(s => s.title.toLowerCase()));
    for (const show of importedCat.shows) {
      if (!existingTitles.has(show.title.toLowerCase())) {
        targetCat.shows.push(show);
        existingTitles.add(show.title.toLowerCase());
      }
    }
  }
  // In unione i dati locali vincono: si riempiono solo i buchi. Ripristinare un
  // backup di sei mesi fa non deve sovrascrivere un voto dato ieri.
  if (ratings) for (const [title, entry] of Object.entries(ratings)) {
    if (!entry || typeof entry !== 'object') continue;
    const local = ratingsData[title];
    if (!local) { ratingsData[title] = entry; continue; }
    // [VOTO PER STAGIONE] Prima la voce locale vinceva per intero: con i voti
    // per stagione vuol dire che un backup con le stagioni 1-4 votate, importato
    // dove c'e' solo il voto della serie, perdeva tutte e quattro le stagioni.
    // Anche quelli sono buchi, e si riempiono con la stessa regola: cio' che c'e'
    // in locale non si tocca, cio' che manca arriva dal file.
    let merged = local;
    if (typeof local.average !== 'number' && typeof entry.average === 'number') {
      const { seasons: _fromFile, ...overallOnly } = entry;
      merged = local.seasons ? { ...overallOnly, seasons: local.seasons } : overallOnly;
    }
    if (entry.seasons && typeof entry.seasons === 'object') {
      const seasons = { ...(merged.seasons || {}) };
      for (const [n, v] of Object.entries(entry.seasons)) if (!seasons[n]) seasons[n] = v;
      merged = { ...merged, seasons };
    }
    ratingsData[title] = merged;
  }
  if (watch)   for (const [title, entry] of Object.entries(watch))   if (!watchData[title])   watchData[title]   = entry;
  // Un backup vecchio non ha id ne' tag: senza questo le serie importate non
  // sarebbero confrontabili e non finirebbero nel file .ics con un UID stabile.
  ensureSchema();
};

// [12] Chiede sempre come procedere: sostituire tutto (comportamento di prima,
// rischioso se importato per sbaglio) oppure unire con quello che c'è già.
const openImportModeModal = (bundle) => {
  const { cats, ratings, watch, prefs } = bundle;
  const totalImported = cats.reduce((sum, c) => sum + c.shows.length, 0);
  const extras = [];
  if (ratings) extras.push(`${Object.keys(ratings).length} valutazioni`);
  if (watch)   extras.push(`${Object.keys(watch).length} schede di visione (date e diario)`);
  // [v25] Il tema si prende solo sostituendo: in unione vince quello attuale,
  // come per voti e diario.
  if (prefs)   extras.push(`il tema ${themeById(prefs.theme).name} (solo se sostituisci)`);
  const extrasHtml = extras.length
    ? `<p style="color:var(--text-muted);font-size:13px;margin:0;">Il backup contiene anche <strong>${escapeHtml(extras.join('</strong> e <strong>'))}</strong>.</p>`
    : `<p style="color:var(--text-muted);font-size:13px;margin:0;">Backup in formato vecchio: contiene solo l'elenco, senza voti né diario.</p>`;
  const modal = document.createElement('div');
  modal.className = 'modal-overlay';
  modal.innerHTML = `<div class="modal-content edit-modal"><div class="modal-header"><h2><i class="fas fa-upload"></i> Importa backup</h2><button class="modal-close" aria-label="Chiudi">&times;</button></div><div style="padding:24px 28px;display:flex;flex-direction:column;gap:12px;">
    <p style="color:var(--text-muted);font-size:13px;margin:0;">Il file contiene <strong>${cats.length}</strong> categorie e <strong>${totalImported}</strong> serie.</p>
    ${extrasHtml}
    <button class="btn btn-primary" id="importMerge" style="justify-content:flex-start;"><i class="fas fa-code-merge btn-icon"></i> Unisci con l'elenco attuale</button>
    <button class="btn btn-danger" id="importReplace" style="justify-content:flex-start;"><i class="fas fa-triangle-exclamation btn-icon"></i> Sostituisci tutto</button>
    <button class="btn btn-secondary" id="importCancel">Annulla</button>
  </div></div>`;
  mountModal(modal);
  const closeModal = () => modal.remove();
  modal.querySelector('.modal-close').onclick = closeModal;
  modal.querySelector('#importCancel').onclick = closeModal;
  modal.onclick = (e) => { if (e.target === modal) closeModal(); };

  // Voti e watch data hanno il loro store e la loro sincronizzazione: vanno
  // salvati a parte, altrimenti restano solo in memoria fino al reload.
  const persistExtras = async () => {
    const jobs = [];
    if (ratings) jobs.push(saveRatings());
    if (watch)   jobs.push(saveWatchData());
    if (jobs.length) {
      const results = await Promise.all(jobs);
      if (results.some(ok => ok === false)) showError('Importato in locale, ma la sincronizzazione cloud non è riuscita (verrà ritentata).');
    }
  };

  modal.querySelector('#importReplace').onclick = async () => {
    data = cats;
    if (ratings) ratingsData = ratings;
    if (watch)   watchData   = watch;
    if (prefs) { themePrefs = prefs; applyActiveTheme(); savePrefs(); }
    saveData();
    await persistExtras();
    pruneDetailsCache();
    closeModal();
    await render();
    showToast('Backup ripristinato (sostituito) con successo!', 'success');
  };
  modal.querySelector('#importMerge').onclick = async () => {
    mergeImportedData(bundle);
    saveData();
    await persistExtras();
    pruneDetailsCache();
    closeModal();
    await render();
    showToast('Backup unito con successo!', 'success');
  };
};

// ==================== TMDB API ====================
// [v17] { urgent: true } scavalca la fila: l'aggiornamento in background puo'
// accodare un centinaio di richieste, e la scheda dettagli aperta dall'utente
// non deve aspettare che finiscano.
class RateLimitedQueue {
  constructor(limit = 3) { this.limit = limit; this.running = 0; this.queue = []; }
  async add(fn, { urgent = false } = {}) {
    if (this.running >= this.limit) await new Promise(r => (urgent ? this.queue.unshift(r) : this.queue.push(r)));
    this.running++;
    try { return await fn(); }
    finally { this.running--; if (this.queue.length) this.queue.shift()(); }
  }
}
const apiQueue = new RateLimitedQueue(5);
const inFlightDetails = new Map(); // evita fetch duplicati in parallelo sullo stesso titolo
// [FIX LOOP] tiene traccia di QUANDO una fetch è fallita per un titolo, per non
// ritentarla subito di nuovo (vedi prefetchDetails più sotto e il catch in fetchShowDetails).
const failedFetchAt = new Map(); // title -> timestamp dell'ultimo fallimento
const FAILED_RETRY_COOLDOWN = 5 * 60 * 1000; // aspetta 5 minuti prima di ritentare un titolo fallito

// [FIX TMDB] Distanza di Levenshtein normalizzata (0 = identico, 1 = completamente diverso)
// Per scegliere il risultato TMDB più simile al titolo cercato, invece di fidarsi
// dell'ordinamento TMDB che cambia nel tempo e per popolarità.
const levenshteinDistance = (a, b) => {
  const aL = a.length, bL = b.length;
  const d = Array(bL + 1).fill(0).map((_, i) => i);
  for (let i = 1; i <= aL; i++) {
    const t = [i];
    for (let j = 1; j <= bL; j++) {
      t.push(Math.min(
        d[j] + 1,
        t[j - 1] + 1,
        d[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      ));
    }
    Object.assign(d, t);
  }
  return d[bL] / Math.max(aL, bL);
};

const findBestMatch = (query, results) => {
  if (!results?.length) return null;
  const queryLower = query.toLowerCase().trim();
  // [v30] Fra piu' omonimi (senza contare maiuscole e punteggiatura) vince il
  // piu' votato, non il primo: "The Watcher" e "What If...?" prendevano una
  // serie sconosciuta con lo stesso nome.
  const wanted = matchKey(query);
  const sameName = wanted ? results.filter(r => matchKey(r.name) === wanted || matchKey(r.original_name) === wanted) : [];
  if (sameName.length) return sameName.reduce((a, b) => ((b.vote_count || 0) > (a.vote_count || 0) ? b : a));
  let bestResult = results[0];
  let bestScore = -1;
  for (const r of results) {
    const name = (r.name || '').toLowerCase().trim();
    const original = (r.original_name || '').toLowerCase().trim();
    const nameScore = 1 - levenshteinDistance(queryLower, name);
    const origScore = 1 - levenshteinDistance(queryLower, original);
    const score = Math.max(nameScore, origScore);
    if (score > bestScore && score > 0.8) { // almeno 80% di somiglianza
      bestScore = score;
      bestResult = r;
    }
  }
  return bestResult;
};

// Versione dello schema della cache dettagli. Le voci salvate prima che
// esistessero trailer e cast non hanno quei campi: invece di invalidare tutta la
// cache in blocco (145 rifetch tutte insieme al primo avvio), si ricarica la
// singola serie quando se ne apre la scheda. Vedi openShowDetails.
const DETAILS_SCHEMA_VERSION = 2;

// Un solo trailer, scelto con criterio: prima l'ufficiale italiano, poi
// l'ufficiale inglese, poi qualsiasi trailer, poi un teaser. Solo YouTube,
// perché è l'unico host per cui sappiamo costruire l'URL.
const pickTrailer = (videos) => {
  const yt = (videos || []).filter(v => v.site === 'YouTube' && v.key);
  if (!yt.length) return null;
  const pick =
    yt.find(v => v.type === 'Trailer' && v.official && v.iso_639_1 === 'it') ||
    yt.find(v => v.type === 'Trailer' && v.iso_639_1 === 'it') ||
    yt.find(v => v.type === 'Trailer' && v.official) ||
    yt.find(v => v.type === 'Trailer') ||
    yt.find(v => v.type === 'Teaser') ||
    yt[0];
  return pick ? { key: pick.key, name: pick.name || 'Trailer', lang: pick.iso_639_1 || '' } : null;
};

const slimEpisode = (ep) => ep ? {
  air_date: ep.air_date,
  episode_number: ep.episode_number,
  season_number: ep.season_number,
  name: ep.name,
  still_path: ep.still_path || null,
} : null;

// [v30] Un film ha una risposta fatta diversamente: la si riporta alla forma di
// una serie con una stagione (di solito da un episodio), cosi' il resto dell'app non cambia.
// [v34] TMDB tiene un film solo anche quando la docuserie e' uscita a puntate:
// il numero vero (e i minuti di ciascuna) va scritto qui.
const MOVIE_EPISODES = {
  962826: { count: 2, minutes: 65 }, // Il mostro di Firenze: 2 su Netflix, 2 ore e 10 in tutto
};
const movieEpisodeCount = (movieId) => MOVIE_EPISODES[movieId]?.count || 1;

const movieAsShow = (m, movieId) => ({
  ...m,
  name: m.title, original_name: m.original_title,
  first_air_date: m.release_date,
  number_of_episodes: movieEpisodeCount(movieId),
  seasons: [{ season_number: 1, episode_count: movieEpisodeCount(movieId), name: movieEpisodeCount(movieId) > 1 ? 'Stagione 1' : 'Puntata unica', air_date: m.release_date || null }],
  status: m.status === 'Released' ? 'Ended' : m.status,
  networks: m.production_companies,
  origin_country: m.origin_country || m.production_countries?.map(c => c.iso_3166_1),
  episode_run_time: MOVIE_EPISODES[movieId] ? [MOVIE_EPISODES[movieId].minutes] : (m.runtime ? [m.runtime] : []),
});

// L'abbinamento salvato per un titolo, da qualunque sua copia: se una copia non
// ce l'ha, non deve far partire una ricerca che contraddice le altre.
const savedLinkOf = (title) => {
  for (const cat of data) for (const show of cat.shows) {
    if (show.title === title && (show.tmdbId || show.tmdbMovieId)) return show;
  }
  return null;
};

// [v17] { force: true } riscarica anche se la voce c'e' gia' (aggiornamento in
// background). Se la rete fallisce si tiene e si restituisce la voce vecchia:
// un dato di ieri e' meglio di "Impossibile caricare i dettagli".
const fetchShowDetails = async (title, knownId = null, { force = false, urgent = false } = {}) => {
  if (!title) return null;
  if (!force && showDetailsCache.has(title)) return showDetailsCache.get(title);
  if (inFlightDetails.has(title)) return inFlightDetails.get(title);

  const p = apiQueue.add(async () => {
    try {
      // [PERF] Se conosciamo già l'ID TMDB della serie (salvato dopo il primo
      // fetch, o scelto dall'autocomplete) saltiamo del tutto la ricerca testuale:
      // dimezza le chiamate di rete per le serie già viste in passato.
      const saved = knownId ? null : savedLinkOf(title);
      let tmdbId = knownId || saved?.tmdbId || null;
      const movieId = tmdbId ? null : saved?.tmdbMovieId;
      if (!tmdbId && !movieId) {
        const sr = await fetch(`https://api.themoviedb.org/3/search/tv?api_key=${TMDB_API_KEY}&query=${encodeURIComponent(title)}&language=it-IT`);
        if (!sr.ok) throw new Error(`search HTTP ${sr.status}`);
        const sj = await sr.json();
        if (!sj.results?.length) { storeDetails(title, null); return null; }
        tmdbId = findBestMatch(title, sj.results).id; // [FIX TMDB] fuzzy matching
      }
      // credits e videos arrivano nella STESSA chiamata con append_to_response:
      // trailer e cast non costano quindi nessuna richiesta in più. Di entrambi
      // si conserva solo il minimo indispensabile (vedi sotto): la risposta
      // grezza contiene centinaia di nomi e decine di video, e questa cache
      // finisce in localStorage.
      const dr = await fetch(`https://api.themoviedb.org/3/${movieId ? `movie/${movieId}` : `tv/${tmdbId}`}?api_key=${TMDB_API_KEY}&language=it-IT&append_to_response=credits,videos,watch/providers&include_video_language=it,en,null`);
      if (!dr.ok) throw new Error(`details HTTP ${dr.status}`);
      const raw = await dr.json();
      const details = movieId ? movieAsShow(raw, movieId) : raw;
      const filteredSeasons = (details.seasons||[]).filter(s=>s.season_number>0).sort((a,b)=>a.season_number-b.season_number);
      const showDetails = {
        v: DETAILS_SCHEMA_VERSION,
        // L'id CHIESTO, non quello della risposta: dropMismatchedDetails lo
        // confronta con quello salvato, e una differenza farebbe ripartire la
        // fetch a ogni render.
        id: movieId ? null : tmdbId, ...(movieId ? { movie_id: movieId } : {}), title: details.name, original_title: details.original_name,
        overview: details.overview||'Nessuna descrizione disponibile.',
        poster_path: details.poster_path,
        vote_average: details.vote_average?.toFixed(1)||'N/A',
        first_air_date: details.first_air_date||'Sconosciuta',
        number_of_seasons: filteredSeasons.length,
        number_of_episodes: details.number_of_episodes||0,
        genres: details.genres?.map(g=>g.name).join(', ')||'Nessun genere',
        genre_ids: details.genres?.map(g=>g.id) || [],
        genre_names: details.genres?.map(g=>g.name) || [],
        seasons: filteredSeasons, status: details.status||'Sconosciuto',
        networks: details.networks?.map(n=>n.name).join(', ')||'N/A',
        // [v23] Per il Passaporto della Vetrina.
        origin_country: Array.isArray(details.origin_country) ? details.origin_country : [],
        original_language: details.original_language || null,
        episode_run_time: details.episode_run_time?.length ? details.episode_run_time : [42],
        next_episode_to_air: slimEpisode(details.next_episode_to_air),
        // [v18] Le notifiche "L'hai visto?" e il conto degli episodi da
        // recuperare partono dall'ultimo episodio USCITO; still_path e' il
        // fotogramma dell'episodio, la grande immagine della notifica.
        last_episode_to_air: slimEpisode(details.last_episode_to_air),
        cast: (details.credits?.cast || []).slice(0, 6).map(c => ({
          name: c.name, character: c.character || '', profile_path: c.profile_path || null
        })),
        trailer: pickTrailer(details.videos?.results),
        backdrop_path: details.backdrop_path || null,
        // [v24] Piattaforme in abbonamento in Italia (vedi PLATFORMS).
        platforms: platformsFromProviders(details['watch/providers']?.results?.IT),
      };
      storeDetails(title, showDetails); // [PERF] disponibile subito anche nella prossima sessione
      failedFetchAt.delete(title); // [FIX LOOP] se ora va a buon fine, cancella eventuali fallimenti precedenti
      return showDetails;
    } catch(e) {
      console.warn(`Errore fetch ${title}:`, e);
      // [FIX LOOP] senza questo, una serie che fallisce sempre (rate limit TMDB,
      // errore di rete persistente...) veniva ritentata ad OGNI render, e ogni
      // render la richiamava di nuovo perché prefetchDetails segnalava "novità"
      // anche a fetch fallita: un ciclo infinito che martellava l'API e allagava
      // il DOM di nuovi elementi (form per-categoria ricreati ad ogni giro).
      failedFetchAt.set(title, Date.now());
      // Aggiornamento fallito: resta valida la copia che c'era.
      if (showDetailsCache.has(title)) return showDetailsCache.get(title);
      return null; // errore di rete: NON mettiamo in cache "per sempre", ma non si ritenta a raffica
    } finally {
      inFlightDetails.delete(title);
    }
  }, { urgent });

  inFlightDetails.set(title, p);
  return p;
};

// [FIX PERF] Senza knownId questa funzione registrava per prima la promise in
// inFlightDetails: la chiamata successiva con show.tmdbId riceveva la stessa
// promise e la ricerca testuale veniva fatta comunque, annullando il risparmio.
const fetchPoster = async (title, knownId = null) => {
  if (!title) return null;
  const d = await fetchShowDetails(title, knownId);
  if (d?.poster_path) return TMDB_IMG + d.poster_path;
  return null;
};

// [PERF] Non blocca più il primo disegno a schermo: chi la chiama può scegliere
// di non aspettarla (vedi doRender). Se una serie è già in cache (anche perché
// recuperata da localStorage all'avvio) il backfill di tmdbId/seasons_count
// avviene subito, in modo sincrono, senza nessuna rete.
// Ritorna true se sono arrivati dati nuovi da TMDB (vale la pena ridisegnare).
const prefetchDetails = async () => {
  dropMismatchedDetails(); // [v30]
  const tasks = [];
  let showsUpdated = false;
  const versionBefore = detailsVersion;
  const backfill = (show, cached) => {
    if (!cached) return;
    // [FIX LOOP] controlliamo che il valore in cache sia valido prima di copiarlo:
    // se fosse undefined (es. voce di cache vecchia/malformata), assegnarlo
    // comunque lascerebbe show.tmdbId/seasons_count "ancora da impostare" per
    // sempre, riattivando showsUpdated=true (e quindi il re-render) ad ogni giro.
    if (!show.tmdbId && !show.tmdbMovieId && cached.id) { show.tmdbId = cached.id; showsUpdated = true; }
    if (show.seasons_count === undefined && cached.number_of_seasons !== undefined) { show.seasons_count = cached.number_of_seasons; showsUpdated = true; }
  };
  for (const cat of data) {
    for (const show of cat.shows) {
      if (!show.poster && navigator.onLine) tasks.push(fetchPoster(show.title, show.tmdbId).then(url => { if (url) { show.poster = url; showsUpdated = true; } }));
      if (showDetailsCache.has(show.title)) { backfill(show, showDetailsCache.get(show.title)); continue; }
      if (!navigator.onLine) continue;
      // [FIX LOOP] se questo titolo è fallito di recente, non ritentarlo subito:
      // altrimenti un fallimento persistente (rate limit, errore di rete) faceva
      // ripartire la fetch ad ogni singolo render, all'infinito.
      const lastFail = failedFetchAt.get(show.title);
      if (lastFail && (Date.now() - lastFail) < FAILED_RETRY_COOLDOWN) continue;
      tasks.push(fetchShowDetails(show.title, show.tmdbId).then(d => backfill(show, d)));
    }
  }
  if (!tasks.length) { if (showsUpdated) saveDerivedData(); return showsUpdated; }
  startLoading();
  try { await Promise.all(tasks); } finally { stopLoading(); }
  if (showsUpdated) saveDerivedData();
  // [FIX LOOP] prima si ritornava "true" solo perché erano partite delle fetch,
  // anche se tutte fallite e senza cambiare nulla: questo causava il re-render
  // continuo. Ora si ridisegna solo se è arrivato davvero qualcosa di nuovo.
  // [v17] ...ma "qualcosa di nuovo" comprende anche i dettagli: prima contavano
  // solo tmdbId, seasons_count e locandina. Una serie che aveva gia' tutti e tre
  // (148 su 149 nella libreria di partenza) riceveva stagioni e prossimo episodio
  // senza che nessuno ridisegnasse: "Riprendi da qui" restava su "Dati stagioni
  // non ancora disponibili" fino al render successivo, causato da altro.
  return showsUpdated || detailsVersion !== versionBefore;
};

// ==================== [v17] AGGIORNAMENTO IN BACKGROUND ====================
// Riscarica le voci della cache che sono "vecchie" (isDetailsStale) senza mai
// bloccare il disegno: lo schermo parte da quello che c'e' e si corregge da solo.
//
// Ordine: prima le serie in "Sto guardando" e quelle con un prossimo episodio
// in calendario, cioe' esattamente cio' che mostrano "Riprendi da qui" e
// "Prossime uscite"; appena sono arrivate si ridisegna. Poi tutto il resto, con
// un secondo (e ultimo) ridisegno solo se e' cambiato qualcosa di visibile.
//
// Parte all'avvio, quando la scheda torna in primo piano (sul telefono la PWA
// resta aperta per giorni senza mai ricaricarsi) e ogni ora.
let refreshDetailsRun = null;
let lastDetailsRefreshAt = 0;
const DETAILS_REFRESH_MIN_GAP = 10 * 60 * 1000;

const detailsRefreshPriority = (title) => {
  if (isWatchingTitle(title)) return 0;
  if (showDetailsCache.get(title)?.next_episode_to_air) return 1;
  return 2;
};

const refreshStaleDetails = ({ force = false } = {}) => {
  if (refreshDetailsRun) return refreshDetailsRun;
  if (!navigator.onLine) return Promise.resolve(false);
  if (!force && Date.now() - lastDetailsRefreshAt < DETAILS_REFRESH_MIN_GAP) return Promise.resolve(false);
  lastDetailsRefreshAt = Date.now();

  const seen = new Set();
  const stale = [];
  for (const cat of data) for (const show of cat.shows) {
    if (seen.has(show.title)) continue;
    seen.add(show.title);
    // Le serie mai scaricate le gestisce prefetchDetails (dentro doRender).
    if (!showDetailsCache.has(show.title) || !isDetailsStale(show.title)) continue;
    const lastFail = failedFetchAt.get(show.title);
    if (lastFail && (Date.now() - lastFail) < FAILED_RETRY_COOLDOWN) continue;
    stale.push({ show, prio: detailsRefreshPriority(show.title) });
  }
  if (!stale.length) return Promise.resolve(false);
  stale.sort((a, b) => a.prio - b.prio);

  const refreshOne = ({ show }) => {
    const id = show.tmdbId || showDetailsCache.get(show.title)?.id || null;
    return fetchShowDetails(show.title, id, { force: true }).catch(() => null);
  };

  refreshDetailsRun = (async () => {
    let anyChange = false;
    try {
      const urgent = stale.filter(x => x.prio < 2);
      const rest = stale.filter(x => x.prio === 2);
      for (const batch of [urgent, rest]) {
        if (!batch.length) continue;
        const before = detailsVersion;
        // La barra di caricamento solo per le serie che si vedono in alto: il
        // resto e' manutenzione, non deve sembrare un'attesa.
        if (batch === urgent) startLoading();
        try { await Promise.all(batch.map(refreshOne)); }
        finally { if (batch === urgent) stopLoading(); }
        if (detailsVersion !== before) { anyChange = true; scheduleRender(); }
      }
    } finally {
      refreshDetailsRun = null;
    }
    if (anyChange) requestNotifyCheck();
    return anyChange;
  })();
  return refreshDetailsRun;
};

// Sul telefono la PWA non si ricarica quasi mai: la si riapre dal multitasking
// ore o giorni dopo, e fino alla v16 restava con i dati del giorno in cui era
// stata aperta. Il ritorno in primo piano e' l'equivalente di "entro nel sito".
const setupBackgroundRefresh = () => {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    refreshStaleDetails().catch(() => {});
    // A cavallo della mezzanotte "OGGI" e "DOMANI" cambiano anche senza dati
    // nuovi. Solo allora: ridisegnare a ogni cambio di scheda sarebbe uno spreco.
    if (new Date().toDateString() !== lastRenderedDay) scheduleRender(300);
  });
  window.addEventListener('online', () => { refreshStaleDetails({ force: true }).catch(() => {}); });
  // Scheda lasciata aperta: un giro ogni ora, come il controllo delle notifiche.
  setInterval(() => { refreshStaleDetails().catch(() => {}); }, 60 * 60 * 1000);
};

// ==================== SEARCH ====================
// Un solo campo per due lavori: filtra la libreria a ogni tasto (istantaneo,
// tutto locale) e, con almeno 3 caratteri, interroga TMDB per proporre le serie
// che NON hai ancora. La ricerca globale non e' piu' un secondo campo: e' la
// coda naturale della prima.
const setupSearch = () => {
  const input = document.getElementById('searchInput');
  const clearBtn = document.getElementById('searchClear');
  if (!input || !clearBtn) return;

  const reset = () => {
    input.value = '';
    searchQuery = '';
    clearBtn.classList.remove('visible');
    applySearch();
    closeTmdbSuggestions();
  };

  input.addEventListener('input', () => {
    searchQuery = input.value.trim().toLowerCase();
    clearBtn.classList.toggle('visible', searchQuery.length > 0);
    applySearch();
    queueTmdbSuggestions(input.value.trim());
  });

  input.addEventListener('keydown', (e) => { if (e.key === 'Escape') reset(); });
  clearBtn.addEventListener('click', () => { reset(); input.focus(); });
};

// [1] Ricerca "fuzzy": tollera piccoli refusi (es. "breking bad" trova "Breaking Bad").
// NB: l'esempio nel commento originale era "breakin bd", che in realtà NON ha mai
// funzionato — la guardia qw.length < 3 qui sotto scarta "bd" prima di arrivare
// al confronto. È voluto: sulle parole di una o due lettere il fuzzy produrrebbe
// troppi falsi positivi. Corretto l'esempio, non il comportamento.
// Riusa la stessa levenshteinDistance già usata per il match dei risultati TMDB.
const fuzzyMatch = (query, title) => {
  if (!query) return true;
  const t = title.toLowerCase();
  if (t.includes(query)) return true; // corrispondenza esatta: percorso veloce
  const qWords = query.split(/\s+/).filter(Boolean);
  const tWords = t.split(/\s+/).filter(Boolean);
  if (!qWords.length || !tWords.length) return false;
  return qWords.every(qw => tWords.some(tw => {
    if (tw.includes(qw)) return true;
    // [FIX v15] "La parola cercata contiene una parola del titolo" valeva anche
    // per le parole di una o due lettere: "crime" contiene "i", quindi "I Simpson"
    // rispondeva a qualunque ricerca con una i dentro; "pilota" trovava "Il trono
    // di spade" per via di "il", "diamanti" trovava "La casa di carta" per "di".
    // La soglia e' la stessa del ramo fuzzy qui sotto, e per lo stesso motivo.
    if (tw.length >= 3 && qw.includes(tw)) return true;
    if (qw.length < 3) return false; // parole troppo corte: il fuzzy darebbe troppi falsi positivi
    return levenshteinDistance(qw, tw) <= 0.34;
  }));
};

// [RICERCA GENERI] I nomi dei generi sono già in showDetailsCache (arrivano con
// i dettagli TMDB che l'app scarica comunque) e vengono scritti su data-genres
// al momento del render. Il confronto è quindi puramente locale: zero chiamate
// di rete, zero costi, e in pratica zero tempo — è un includes su una stringa di
// una ventina di caratteri per card.
const genreMatch = (query, genresAttr) => {
  if (!genresAttr) return false;
  return genresAttr.split('|').some(g => g.includes(query) || fuzzyMatch(query, g));
};

// [RICERCA] Attributi che la ricerca legge da una card: titolo, generi (dalla
// cache TMDB) e tag. Le card della griglia li hanno sempre avuti; da v15 li
// portano anche quelle di Riprendi da qui, Prossime uscite ed Epopee, che prima
// durante una ricerca restavano intere sopra i risultati.
const searchAttrs = (show) => {
  const g = showDetailsCache.get(show.title)?.genre_names;
  return ` data-title="${escapeHtml(show.title)}"`
    + (g?.length ? ` data-genres="${escapeHtml(g.join('|').toLowerCase())}"` : '')
    + (show.tags?.length ? ` data-tags="${escapeHtml(show.tags.join('|').toLowerCase())}"` : '');
};

// Una sola regola per tutte le card, nell'ordine di prima: titolo (fuzzy),
// poi genere, poi tag (esatti: sono scritti a mano, niente sorprese).
const searchHit = (title, genresAttr, tagsAttr) => {
  if (fuzzyMatch(searchQuery, (title || '').toLowerCase())) return 'title';
  if (genreMatch(searchQuery, genresAttr)) return 'genre';
  if ((tagsAttr || '').split('|').some(t => t && t.includes(searchQuery))) return 'tag';
  return null;
};

// Sezioni costruite a partire dalla libreria: si filtrano come le categorie,
// e spariscono se non resta nulla. I consigli invece NON sono libreria (sono
// serie che non hai): durante una ricerca si nascondono e basta, i risultati
// TMDB per cio' che non hai ci sono gia' nel menu a tendina della ricerca.
// `sub` e' la frase che enuncia un conteggio ("32 episodi nei prossimi 30
// giorni"): durante una ricerca diventa "2 di 32 ...", altrimenti direbbe una
// cosa smentita dalle card subito sotto.
const SEARCH_SECTIONS = [
  { container: 'resumeContainer',   card: '.resume-card',   sub: '.resume-sub' },
  { container: 'upcomingContainer', card: '.upcoming-card', sub: '.upcoming-sub' },
  { container: 'legendsContainer',  card: '.legend-card' },
];

// [v24] Ricerca e piattaforme sono due filtri che si sommano: una card resta
// se passa entrambi. Tutte e due passano da qui e da applySearch.
const libraryFiltered = () => !!searchQuery || platformFilter.size > 0;

const applySectionSearch = () => {
  for (const { container, card, sub } of SEARCH_SECTIONS) {
    const c = document.getElementById(container);
    if (!c) continue;
    let visible = 0;
    c.querySelectorAll(card).forEach(el => {
      const hit = (!searchQuery || !!searchHit(el.dataset.title, el.dataset.genres, el.dataset.tags)) && platformHit(el.dataset.title);
      el.classList.toggle('search-hidden', !hit);
      if (hit) visible++;
    });
    c.hidden = libraryFiltered() && visible === 0;
    const subEl = sub && c.querySelector(sub);
    if (subEl) {
      // Il testo originale si conserva sull'elemento: la sezione viene
      // ricostruita a ogni render, quindi non resta mai una copia vecchia.
      if (subEl.dataset.full === undefined) subEl.dataset.full = subEl.textContent;
      subEl.textContent = libraryFiltered() ? `${visible} di ${subEl.dataset.full}` : subEl.dataset.full;
    }
  }
  const recs = document.getElementById('recommendationsContainer');
  if (recs) recs.hidden = !!searchQuery;
};

const applySearch = () => {
  const info = document.getElementById('searchResultsInfo');
  if (!info) return;
  applySectionSearch();
  if (!libraryFiltered()) {
    document.querySelectorAll('.show-card, .show-row').forEach(c => c.classList.remove('search-hidden'));
    document.querySelectorAll('.category').forEach(cat => cat.style.display = '');
    info.hidden = true;
    return;
  }
  let totalVisible = 0, byGenre = 0;
  document.querySelectorAll('.category').forEach(catEl => {
    const cards = catEl.querySelectorAll('.show-card, .show-row');
    let catVisible = 0;
    cards.forEach(card => {
      const title = card.dataset.title ?? card.querySelector('.show-title')?.textContent ?? '';
      const found = searchQuery ? searchHit(title, card.dataset.genres, card.dataset.tags) : 'all';
      const hit = !!found && platformHit(title);
      card.classList.toggle('search-hidden', !hit);
      if (hit) catVisible++;
      if (hit && found === 'genre') byGenre++;
    });
    totalVisible += catVisible;
    catEl.style.display = catVisible === 0 ? 'none' : '';
  });
  // Solo piattaforme: il conto lo da' gia' la riga delle piattaforme.
  info.hidden = !searchQuery;
  if (!searchQuery) return;
  // Va detto quante arrivano dal genere: altrimenti cercando "thriller" e
  // vedendo comparire serie senza quella parola nel titolo sembra un errore.
  const genreNote = byGenre ? ` <span class="search-genre-note">(${byGenre} per genere)</span>` : '';
  const head = totalVisible
    ? `<strong>${totalVisible}</strong> nella tua libreria${genreNote}`
    : 'Nessun risultato nella tua libreria';
  info.innerHTML = head;
};

// ==================== AUTOCOMPLETE TMDB ====================
// Anno, paese e titolo originale: cio' che distingue due serie omonime.
const tmdbResultMeta = (r) => {
  const name = r.name || r.title || '';
  const original = r.original_name || r.original_title || '';
  return [
    (r.first_air_date || r.release_date || '').split('-')[0],
    (r.origin_country || []).join(', '),
    original && original !== name ? original : '',
  ].filter(Boolean).join(' · ');
};

// FIX #2b: i timer erano indicizzati con un oggetto DOM come chiave -> tutti gli input
// condividevano la stessa chiave "[object HTMLInputElement]". Ora WeakMap.
const debounceTimers = new WeakMap();
document.addEventListener('input', (e) => {
  if (!e.target.classList.contains('show-title-input')) return;
  // [PERF] se l'utente riscrive a mano, l'ID scelto in precedenza non è più
  // affidabile: lo scartiamo finché non seleziona di nuovo un suggerimento.
  delete e.target.dataset.tmdbId;
  clearTimeout(debounceTimers.get(e.target));
  const query = e.target.value.trim();
  const form = e.target.closest('.add-show-form');
  if (!form) return;
  let dropdown = form.querySelector('.autocomplete-dropdown');
  if (!dropdown) {
    dropdown = document.createElement('div');
    dropdown.className = 'autocomplete-dropdown';
    e.target.parentNode.style.position = 'relative';
    e.target.parentNode.appendChild(dropdown);
  }
  if (query.length < 2) {
    dropdown.innerHTML = '';
    dropdown.style.display = 'none';
    return;
  }
  debounceTimers.set(e.target, setTimeout(async () => {
    try {
      const res = await fetch(`https://api.themoviedb.org/3/search/tv?api_key=${TMDB_API_KEY}&query=${encodeURIComponent(query)}&language=it-IT`);
      const sj = await res.json();
      const results = (sj.results || []).slice(0, 6);
      dropdown.innerHTML = results.map(r => `
        <div class="autocomplete-item" data-title="${escapeHtml(r.name)}" data-poster="${r.poster_path ? TMDB_IMG + r.poster_path : ''}" data-year="${r.first_air_date ? r.first_air_date.split('-')[0] : ''}" data-id="${r.id}">
          <img src="${r.poster_path ? TMDB_IMG + r.poster_path : PLACEHOLDER_IMG}" alt="">
          <div><strong>${escapeHtml(r.name)}</strong><br><small>${escapeHtml(tmdbResultMeta(r))}</small></div>
        </div>
      `).join('');
      dropdown.style.display = results.length ? 'block' : 'none';
    } catch(err) { dropdown.style.display = 'none'; }
  }, 400));
});

document.addEventListener('click', (e) => {
  const item = e.target.closest('.autocomplete-item');
  if (item) {
    const form = item.closest('.add-show-form');
    const titleInput = form.querySelector('.show-title-input');
    // FIX #2: selettore su classe dedicata, non sul testo del placeholder
    const posterInput = form.querySelector('.show-poster-input');
    titleInput.value = item.dataset.title;
    if (posterInput && item.dataset.poster) posterInput.value = item.dataset.poster;
    if (item.dataset.id) titleInput.dataset.tmdbId = item.dataset.id; // [PERF] evita una futura ricerca testuale
    const dropdown = form.querySelector('.autocomplete-dropdown');
    if (dropdown) { dropdown.innerHTML = ''; dropdown.style.display = 'none'; }
  } else {
    document.querySelectorAll('.autocomplete-dropdown').forEach(d => {
      if (!d.contains(e.target)) d.style.display = 'none';
    });
  }
});

// ==================== DRAG & DROP ====================
// [v20] Riscritto con Pointer Events. Il vecchio trascinamento HTML5 aveva
// quattro difetti:
//   - un segnaposto veniva inserito nella griglia ad ogni dragover: le card
//     sotto il cursore si spostavano, il cursore finiva su un'altra card, il
//     segnaposto tornava indietro... da qui lo "scatto";
//   - il punto di inserimento si decideva con una soglia sul solo asse Y, che
//     in una griglia a piu' righe sceglieva la card sbagliata;
//   - dopo il drop, nello stesso gruppo, la posizione veniva corretta DUE volte
//     (il conteggio escludeva gia' la card trascinata e poi si sottraeva 1):
//     spostando in avanti la serie finiva una posizione prima. E' il "bisogna
//     correggere";
//   - il DnD HTML5 non esiste su touch: niente trascinamento su telefono, anche
//     con "sito desktop".
// Ora: la card originale resta dov'e' (sbiadita), una copia segue il dito, e un
// indicatore FISSO mostra dove cadra'. Nessun elemento entra o esce dalla
// griglia durante il trascinamento, quindi nulla si sposta sotto il cursore.
// Mouse: parte dopo 4px. Touch/penna: tenere premuto ~0,3s (cosi' lo scorrimento
// con il dito resta libero). Fra "Sposta in..." e il menu della card, c'e' sempre
// un'alternativa senza trascinamento.
const dnd = {
  state: 'idle',            // idle | pending | dragging
  kind: null,               // 'show' | 'category'
  el: null, catIdx: null, showIdx: null,
  pointerId: null, pointerType: 'mouse',
  startX: 0, startY: 0, x: 0, y: 0, offX: 0, offY: 0,
  timer: null, raf: 0,
  ghost: null, indicator: null, hoverCat: null,
  target: null,             // { catIdx, raw } per le serie, { raw } per le categorie
  suppressClick: false,
};
const DND_MOUSE_THRESHOLD = 4;
const DND_TOUCH_HOLD_MS = 320;
const DND_TOUCH_SLOP = 10;
const DND_EDGE = 90;        // fascia di scorrimento automatico ai bordi dello schermo

const dndClearTimer = () => { clearTimeout(dnd.timer); dnd.timer = null; };

const dndTeardown = () => {
  dndClearTimer();
  cancelAnimationFrame(dnd.raf); dnd.raf = 0;
  dnd.ghost?.remove(); dnd.indicator?.remove();
  dnd.hoverCat?.classList.remove('cat-drag-over');
  dnd.el?.classList.remove('dragging', 'drag-armed');
  document.querySelector('.category.cat-dragging')?.classList.remove('cat-dragging');
  document.body.classList.remove('is-dnd');
  document.removeEventListener('pointermove', dndOnMove);
  document.removeEventListener('pointerup', dndOnUp);
  document.removeEventListener('pointercancel', dndOnCancel);
  dnd.state = 'idle'; dnd.kind = null; dnd.el = null; dnd.ghost = null;
  dnd.indicator = null; dnd.hoverCat = null; dnd.target = null; dnd.pointerId = null;
};

const dndOnPointerDown = (e) => {
  if (dnd.state !== 'idle') return;
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  if (bulkMode && !e.target.closest('.drag-handle-cat')) return;
  const handle = e.target.closest('.drag-handle-cat');
  const card = !handle && e.target.closest('.shows-row > .show-card');
  if (!handle && !card) return;
  if (card && e.target.closest('button, a, input, select, textarea, label, .rating-ring, .card-menu')) return;
  const catEl = (handle || card).closest('.category');
  if (!catEl) return;
  dnd.kind = handle ? 'category' : 'show';
  dnd.el = handle ? catEl : card;
  dnd.catIdx = parseInt(catEl.dataset.catIdx, 10);
  dnd.showIdx = card ? parseInt(card.dataset.showIdx, 10) : null;
  dnd.pointerId = e.pointerId; dnd.pointerType = e.pointerType;
  dnd.startX = dnd.x = e.clientX; dnd.startY = dnd.y = e.clientY;
  dnd.state = 'pending';
  document.addEventListener('pointermove', dndOnMove);
  document.addEventListener('pointerup', dndOnUp);
  document.addEventListener('pointercancel', dndOnCancel);
  // Mouse e maniglia delle categorie partono con la soglia di movimento; il
  // dito sulla card deve invece aspettare, altrimenti ruberebbe lo scorrimento.
  if (e.pointerType !== 'mouse' && card) {
    dnd.timer = setTimeout(() => { dnd.el?.classList.add('drag-armed'); dndStart(); try { navigator.vibrate?.(12); } catch (_) {} }, DND_TOUCH_HOLD_MS);
  }
};

const dndOnMove = (e) => {
  if (e.pointerId !== dnd.pointerId) return;
  dnd.x = e.clientX; dnd.y = e.clientY;
  if (dnd.state === 'pending') {
    const moved = Math.hypot(dnd.x - dnd.startX, dnd.y - dnd.startY);
    const holdFirst = dnd.pointerType !== 'mouse' && dnd.kind === 'show';
    if (holdFirst) { if (moved > DND_TOUCH_SLOP) dndTeardown(); return; }   // il dito scorre la pagina
    if (moved >= DND_MOUSE_THRESHOLD) dndStart();
  }
};

const dndStart = () => {
  if (dnd.state !== 'pending' || !dnd.el) return;
  dndClearTimer();
  dnd.state = 'dragging';
  const rect = dnd.kind === 'show' ? dnd.el.getBoundingClientRect() : dnd.el.querySelector('.category-header').getBoundingClientRect();
  const ghost = dnd.kind === 'show' ? dnd.el.cloneNode(true) : document.createElement('div');
  if (dnd.kind === 'show') {
    ghost.removeAttribute('id'); ghost.removeAttribute('draggable');
    ghost.classList.remove('dragging', 'drag-armed', 'compare-selected');
    ghost.removeAttribute('data-reveal');
    ghost.querySelectorAll('[id]').forEach(n => n.removeAttribute('id'));
    ghost.style.width = rect.width + 'px'; ghost.style.height = rect.height + 'px';
    dnd.offX = Math.min(Math.max(dnd.startX - rect.left, 0), rect.width);
    dnd.offY = Math.min(Math.max(dnd.startY - rect.top, 0), rect.height);
  } else {
    ghost.textContent = dnd.el.querySelector('.category-label')?.textContent || 'Categoria';
    ghost.classList.add('drag-ghost-cat');
    dnd.offX = 24; dnd.offY = 18;
  }
  ghost.classList.add('drag-ghost');
  ghost.setAttribute('aria-hidden', 'true');
  document.body.appendChild(ghost);
  dnd.ghost = ghost;
  const ind = document.createElement('div');
  ind.className = 'drop-indicator' + (dnd.kind === 'category' ? ' drop-indicator-cat' : '');
  ind.hidden = true;
  document.body.appendChild(ind);
  dnd.indicator = ind;
  dnd.el.classList.add(dnd.kind === 'show' ? 'dragging' : 'cat-dragging');
  document.body.classList.add('is-dnd');
  dnd.suppressClick = true;
  const tick = () => {
    if (dnd.state !== 'dragging') return;
    dnd.ghost.style.transform = `translate3d(${dnd.x - dnd.offX}px, ${dnd.y - dnd.offY}px, 0)`;
    // scorrimento automatico ai bordi, proporzionale alla vicinanza
    const vh = window.innerHeight;
    let dy = 0;
    if (dnd.y < DND_EDGE) dy = -Math.ceil(((DND_EDGE - dnd.y) / DND_EDGE) * 22);
    else if (dnd.y > vh - DND_EDGE) dy = Math.ceil(((dnd.y - (vh - DND_EDGE)) / DND_EDGE) * 22);
    if (dy) window.scrollBy(0, dy);
    dndUpdateTarget();
    dnd.raf = requestAnimationFrame(tick);
  };
  dnd.raf = requestAnimationFrame(tick);
};

// Punto di inserimento fra le card di una griglia: la card piu' vicina al
// cursore (distanza dal suo rettangolo), prima o dopo a seconda che il cursore
// stia a sinistra o a destra del suo centro. Funziona su qualunque numero di
// righe e non dipende da dove si trovano gli altri elementi.
const dndPickInRow = (row, x, y) => {
  const cards = [...row.querySelectorAll(':scope > .show-card')].filter(c => c !== dnd.el && c.offsetParent !== null);
  if (!cards.length) return null;
  let best = null, bestD = Infinity, bestC = Infinity;
  for (const c of cards) {
    const r = c.getBoundingClientRect();
    const dx = x < r.left ? r.left - x : x > r.right ? x - r.right : 0;
    const dy = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
    const d = dx * dx + dy * dy;
    const cd = Math.hypot(x - (r.left + r.width / 2), y - (r.top + r.height / 2));
    if (d < bestD || (d === bestD && cd < bestC)) { best = { c, r }; bestD = d; bestC = cd; }
  }
  const after = x >= best.r.left + best.r.width / 2;
  return { card: best.c, rect: best.r, after };
};

const dndShowIndicator = (left, top, width, height) => {
  const ind = dnd.indicator; if (!ind) return;
  ind.hidden = false;
  ind.style.transform = `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0)`;
  ind.style.width = Math.round(width) + 'px'; ind.style.height = Math.round(height) + 'px';
};

const dndUpdateTarget = () => {
  const under = document.elementFromPoint(dnd.x, dnd.y);
  const catEl = under?.closest('.category') || null;
  if (catEl !== dnd.hoverCat) {
    dnd.hoverCat?.classList.remove('cat-drag-over');
    dnd.hoverCat = catEl;
  }
  if (dnd.kind === 'show') {
    dnd.hoverCat?.classList.add('cat-drag-over');
    if (!catEl) { dnd.target = null; if (dnd.indicator) dnd.indicator.hidden = true; return; }
    const dst = parseInt(catEl.dataset.catIdx, 10);
    const row = catEl.querySelector('.shows-row');
    // categoria chiusa: le card sono ritagliate, si accoda alla fine
    const pick = row && !catEl.classList.contains('collapsed') ? dndPickInRow(row, dnd.x, dnd.y) : null;
    if (pick) {
      const idx = parseInt(pick.card.dataset.showIdx, 10);
      dnd.target = { catIdx: dst, raw: idx + (pick.after ? 1 : 0) };
      const r = pick.rect;
      dndShowIndicator((pick.after ? r.right + 8 : r.left - 8) - 1.5, r.top, 3, r.height);
    } else {
      dnd.target = { catIdx: dst, raw: data[dst].shows.length };
      const rr = (catEl.classList.contains('collapsed') ? catEl.querySelector('.category-header') : (row || catEl)).getBoundingClientRect();
      dndShowIndicator(rr.left, rr.top, rr.width && catEl.classList.contains('collapsed') ? rr.width : 3, catEl.classList.contains('collapsed') ? rr.height : Math.min(rr.height || 80, 120));
    }
  } else {
    // categorie: sopra o sotto il bersaglio, giudicando la sola fascia alta
    // (una categoria con 30 serie e' alta metri: il suo centro non e' un bersaglio).
    if (!catEl || catEl === dnd.el) { dnd.target = null; if (dnd.indicator) dnd.indicator.hidden = true; return; }
    const idx = parseInt(catEl.dataset.catIdx, 10);
    const r = catEl.getBoundingClientRect();
    const before = dnd.y < r.top + Math.min(r.height / 2, 90);
    dnd.target = { raw: idx + (before ? 0 : 1) };
    dndShowIndicator(r.left, (before ? r.top : r.bottom) - 2, r.width, 4);
  }
};

const dndCommitShow = async (srcCat, srcIdx, dstCat, raw) => {
  const movedTitle = data[srcCat].shows[srcIdx].title;
  if (srcCat !== dstCat && catHasTitle(data[dstCat], movedTitle)) {
    showToast(`"${movedTitle}" è già presente in "${data[dstCat].name}".`); // [10]
    return;
  }
  // `raw` e' una posizione nell'elenco di destinazione CON la serie ancora al
  // suo posto. Tolta la serie, tutto cio' che la seguiva scala di uno.
  const finalIdx = (srcCat === dstCat && srcIdx < raw) ? raw - 1 : raw;
  if (srcCat === dstCat && finalIdx === srcIdx) return;
  const [movedShow] = data[srcCat].shows.splice(srcIdx, 1);
  if (srcCat !== dstCat) trackWatchTransition(movedShow, data[srcCat], data[dstCat]); // [2] tempo di visione
  data[dstCat].shows.splice(finalIdx, 0, movedShow);
  saveData();
  await render();
  document.querySelectorAll('.show-card').forEach(c => {
    if (c.dataset.title === movedTitle) {
      c.classList.add('just-dropped');
      setTimeout(() => c.classList.remove('just-dropped'), 500);
    }
  });
};

const dndCommitCategory = async (srcIdx, raw) => {
  const finalIdx = srcIdx < raw ? raw - 1 : raw;
  if (finalIdx === srcIdx) return;
  const [movedCat] = data.splice(srcIdx, 1);
  data.splice(finalIdx, 0, movedCat);
  // niente rimappatura: collapsedCategories e' indicizzato per nome
  saveData();
  await render();
};

const dndOnUp = async (e) => {
  if (e.pointerId !== dnd.pointerId) return;
  const wasDragging = dnd.state === 'dragging';
  const { kind, catIdx, showIdx, target } = dnd;
  dndTeardown();
  if (!wasDragging) { dnd.suppressClick = false; return; }
  setTimeout(() => { dnd.suppressClick = false; }, 60);
  if (!target) return;
  if (kind === 'show') await dndCommitShow(catIdx, showIdx, target.catIdx, target.raw);
  else await dndCommitCategory(catIdx, target.raw);
};

const dndOnCancel = (e) => {
  if (e.pointerId !== dnd.pointerId) return;
  const wasDragging = dnd.state === 'dragging';
  dndTeardown();
  if (wasDragging) setTimeout(() => { dnd.suppressClick = false; }, 60);
};

document.addEventListener('pointerdown', dndOnPointerDown);
// Dopo un trascinamento il click che il browser genera sul rilascio non deve
// aprire la scheda della serie.
document.addEventListener('click', (e) => {
  if (dnd.suppressClick) { e.stopPropagation(); e.preventDefault(); }
}, true);
// Con il dito, durante il trascinamento la pagina non deve scorrere. Il
// listener non e' passivo proprio per poter chiamare preventDefault.
document.addEventListener('touchmove', (e) => {
  if (dnd.state === 'dragging' && e.cancelable) e.preventDefault();
}, { passive: false });
// Il tocco prolungato apre il menu di sistema (copia immagine, ecc.): non qui.
document.addEventListener('contextmenu', (e) => {
  if (dnd.state !== 'idle' || (e.target.closest?.('.shows-row > .show-card') && e.pointerType !== 'mouse' && matchMedia('(pointer: coarse)').matches)) e.preventDefault();
});
// Il drag nativo delle immagini (o della card) non deve partire sopra al nostro.
document.addEventListener('dragstart', (e) => {
  if (e.target.closest?.('.show-card, .drag-handle-cat')) e.preventDefault();
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && dnd.state !== 'idle') { const was = dnd.state === 'dragging'; dndTeardown(); if (was) setTimeout(() => { dnd.suppressClick = false; }, 60); } });
window.addEventListener('blur', () => { if (dnd.state !== 'idle') dndTeardown(); });

// ==================== SIDE NAV ====================
const renderCategoryNav = (legendShows) => {
  const list = document.getElementById('sideNavList');
  if (!list) return;
  if (!data.length && (!legendShows || !legendShows.length)) {
    list.innerHTML = `<div class="side-nav-empty">Nessuna categoria disponibile</div>`;
    return;
  }
  let itemsHtml = '';
  if (legendShows && legendShows.length) {
    itemsHtml += `<button class="side-nav-item legend-nav-item" data-nav-target="legends-section"><span><i class="fas fa-crown"></i> Epopee Seriali</span><span class="cat-nav-count">${legendShows.length}</span></button>`;
  }
  itemsHtml += data.map((cat, idx) => `<button class="side-nav-item" data-nav-target="category-${idx}"><span>${escapeHtml(cat.name)}</span><span class="cat-nav-count">${cat.shows.length}</span></button>`).join('');
  list.innerHTML = itemsHtml;
  list.querySelectorAll('[data-nav-target]').forEach(btn => {
    btn.onclick = () => {
      const targetId = btn.dataset.navTarget;
      const target = document.getElementById(targetId);
      if (!target) return;
      if (targetId.startsWith('category-')) {
        const catIdx = parseInt(targetId.replace('category-', ''));
        const catName = data[catIdx]?.name;
        if (catName && collapsedCategories.has(catName)) {
          collapsedCategories.delete(catName);
          saveCollapsed();
          target.classList.remove('collapsed');
        }
      }
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      closeSideNav();
    };
  });
};

const openSideNav = () => {
  document.getElementById('sideNavPanel')?.classList.add('open');
  document.getElementById('sideNavBackdrop')?.classList.add('visible');
  const toggle = document.getElementById('sideNavToggleMobile');
  toggle?.classList.add('active');
  toggle?.setAttribute('aria-expanded', 'true');
};
const closeSideNav = () => {
  document.getElementById('sideNavPanel')?.classList.remove('open');
  document.getElementById('sideNavBackdrop')?.classList.remove('visible');
  const toggle = document.getElementById('sideNavToggleMobile');
  toggle?.classList.remove('active');
  toggle?.setAttribute('aria-expanded', 'false');
};

const setupSideNav = () => {
  const edge = document.getElementById('sideNavEdge');
  const panel = document.getElementById('sideNavPanel');
  const toggleMobile = document.getElementById('sideNavToggleMobile');
  const closeBtn = document.getElementById('sideNavClose');
  const backdrop = document.getElementById('sideNavBackdrop');
  const isDesktop = () => window.matchMedia('(min-width: 901px)').matches;
  edge?.addEventListener('mouseenter', () => { if (isDesktop()) openSideNav(); });
  panel?.addEventListener('mouseleave', () => { if (isDesktop()) closeSideNav(); });
  toggleMobile?.addEventListener('click', () => {
    if (panel.classList.contains('open')) closeSideNav();
    else openSideNav();
  });
  closeBtn?.addEventListener('click', closeSideNav);
  backdrop?.addEventListener('click', closeSideNav);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSideNav(); });
};

// ==================== RIPRENDI DA QUI ====================
// Quello che si apre l'app per fare: vedere a che punto si è e segnare un
// episodio. Prima serviva aprire la scheda, scorrere fino a "Episodio attuale",
// cambiare un numero e salvare. Qui è un pulsante.
// Nessuna chiamata di rete: usa solo watchData e i dettagli già in cache.

// Qual è il prossimo episodio da vedere, dato dove si è arrivati.
// Ritorna { season, episode } | { finished: true } | null (dati insufficienti).
const nextEpisodeOf = (title) => {
  const d = showDetailsCache.get(title);
  if (!d?.seasons?.length) return null;
  const w = watchData[title] || {};
  let season = w.currentSeason || 1;
  let episode = (w.currentEpisode ?? 0) + 1;
  const info = d.seasons.find(x => x.season_number === season);
  // Finita la stagione corrente si passa alla prima della successiva. Le
  // stagioni non sono per forza numerate di seguito (speciali già filtrati,
  // ma capitano buchi), quindi si prende la prima con numero maggiore.
  if (info && episode > (info.episode_count || 0)) {
    const nextSeason = d.seasons.filter(x => x.season_number > season).sort((a,b) => a.season_number - b.season_number)[0];
    if (!nextSeason) return { finished: true };
    season = nextSeason.season_number;
    episode = 1;
  }
  if (!d.seasons.some(x => x.season_number === season)) return { finished: true };
  return { season, episode };
};

const advanceEpisode = async (title) => {
  const next = nextEpisodeOf(title);
  if (!next || next.finished) return;
  // Passa dalla checklist: cosi' l'avanzamento rapido e la spunta per episodio
  // raccontano sempre la stessa storia.
  markEpisode(title, next.season, next.episode, true);
  const ok = await saveWatchData();
  if (!ok) showError('Progresso salvato in locale, ma la sincronizzazione cloud non è riuscita (verrà ritentata).');
  await render(); // aggiorna sia questa sezione sia la mini barra sulla card
};

// ==================== [v23] RITMO, FINE PREVISTA, SERIE FERME ====================
// Tutto calcolato dai dati che ci sono gia': episodi spuntati (con la loro data
// dalla v23), inizio nel diario, prossimo e ultimo episodio usciti su TMDB.
const DAY_MS = 86400000;
const parseIsoDay = (iso) => {
  if (!iso) return null;
  const d = new Date(String(iso).slice(0, 10) + 'T00:00:00');
  return isNaN(d) ? null : d;
};

// Ultimo episodio uscito. Senza last_episode_to_air si usa il prossimo in
// calendario (tutto quello che viene prima e' uscito); senza nessuno dei due
// si considerano usciti tutti gli episodi elencati.
const airedLimitOf = (d) => {
  const last = d?.last_episode_to_air;
  if (last?.season_number) return { s: last.season_number, e: last.episode_number || 0 };
  const next = d?.next_episode_to_air;
  if (next?.season_number) return { s: next.season_number, e: (next.episode_number || 1) - 1 };
  return null;
};
const isAiredEp = (lim, s, e) => !lim || s < lim.s || (s === lim.s && e <= lim.e);

const PACE_WINDOW_DAYS = 28;
const paceOf = (title) => {
  const d = showDetailsCache.get(title);
  if (!d?.seasons?.length) return null;
  const w = watchData[title] || {};
  const watched = new Set(watchedKeysOf(title));
  const lim = airedLimitOf(d);
  let airedLeft = 0, unaired = 0;
  for (const season of d.seasons) {
    for (let e = 1; e <= (season.episode_count || 0); e++) {
      if (watched.has(epKey(season.season_number, e))) continue;
      if (isAiredEp(lim, season.season_number, e)) airedLeft++; else unaired++;
    }
  }
  const today = startOfToday();
  const dated = Object.entries(w.watchedAt || {})
    .filter(([k]) => watched.has(k)).map(([, iso]) => parseIsoDay(iso)).filter(Boolean);
  const recent = dated.filter(x => today - x <= PACE_WINDOW_DAYS * DAY_MS);
  // Ritmo: prima gli episodi con data delle ultime quattro settimane; se non
  // bastano, tutti quelli spuntati dall'inizio nel diario. Mai su meno di una
  // settimana, altrimenti due episodi ieri farebbero "due al giorno".
  let perDay = null, basis = null;
  if (recent.length >= 2) {
    const first = Math.min(...recent.map(x => x.getTime()));
    perDay = recent.length / Math.max(7, Math.round((today - first) / DAY_MS) + 1);
    basis = 'recent';
  } else {
    const start = parseIsoDay(w.startedAt);
    if (start && watched.size >= 2) {
      perDay = watched.size / Math.max(7, Math.round((today - start) / DAY_MS) + 1);
      basis = 'start';
    }
  }
  let eta = null, etaDays = null;
  if (airedLeft > 0 && perDay > 0) {
    etaDays = Math.ceil(airedLeft / perDay);
    eta = new Date(today.getTime() + etaDays * DAY_MS);
  }
  const lastActivity = Math.max(w.lastMarkedAt || 0, ...dated.map(x => x.getTime()), parseIsoDay(w.startedAt)?.getTime() || 0) || null;
  return { airedLeft, unaired, perDay, basis, eta, etaDays, caughtUp: airedLeft === 0, lastActivity };
};

const fmtShortDate = (date) => date.toLocaleDateString('it-IT', {
  day: 'numeric', month: 'short', ...(date.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}),
}).replace('.', '');
const etaLabel = (p) => {
  if (!p) return '';
  if (p.caughtUp) return p.unaired ? 'In pari con le uscite' : '';
  if (!p.eta) return '';
  if (p.etaDays <= 1) return 'Al tuo ritmo la finisci domani';
  return `Al tuo ritmo la finisci verso il ${fmtShortDate(p.eta)}`;
};

// Ferma: in "Sto guardando", con episodi gia' usciti da vedere, e nessuna
// spunta da tre settimane. In pari con le uscite non e' ferma: sta aspettando.
const LIMBO_DAYS = 21;
const limboOf = (title) => {
  const p = paceOf(title);
  if (!p || p.caughtUp || !p.lastActivity) return null;
  const snooze = watchData[title]?.limboSnoozeUntil;
  if (snooze && Date.now() < snooze) return null;
  const days = Math.floor((Date.now() - p.lastActivity) / DAY_MS);
  return days >= LIMBO_DAYS ? { days, weeks: Math.floor(days / 7) } : null;
};

const snoozeLimbo = async (title) => {
  const w = watchData[title] = watchData[title] || {};
  w.limboSnoozeUntil = Date.now() + 30 * DAY_MS;
  await saveWatchData();
  await render();
  showToast(`"${title}" resta in corso: non te la segnalo per un mese.`, 'success');
};

// "Metti da parte": dalla categoria in corso a quella "in futuro" (o alla
// lista d'attesa). Non passa da trackWatchTransition: lasciare una serie a meta'
// non e' finirla, e nel diario non deve comparire una data di fine.
const parkShow = async (title) => {
  const srcCat = data.find(c => isWatchingCat(c) && c.shows.some(s => s.title === title));
  const dstCat = data.find(c => categoryTypeOf(c) === 'future') || data.find(c => categoryTypeOf(c) === 'todo');
  if (!srcCat) return;
  if (!dstCat) { showError('Non c\'è una categoria "Da vedere in futuro" o "Lista d\'attesa" in cui metterla.'); return; }
  const idx = srcCat.shows.findIndex(s => s.title === title);
  const [show] = srcCat.shows.splice(idx, 1);
  if (!catHasTitle(dstCat, title)) dstCat.shows.push(show);
  const w = watchData[title] = watchData[title] || {};
  w.pausedAt = localIsoDate();
  saveData();
  await saveWatchData();
  await render();
  showActionToast(`"${title}" messa da parte in "${dstCat.name}".`, 'Annulla', async () => {
    const back = dstCat.shows.findIndex(s => s.title === title);
    if (back !== -1) dstCat.shows.splice(back, 1);
    srcCat.shows.splice(Math.min(idx, srcCat.shows.length), 0, show);
    delete w.pausedAt;
    saveData();
    await saveWatchData();
    await render();
  });
};

const buildResumeList = () => {
  const out = [];
  for (const cat of data) {
    if (!isWatchingCat(cat)) continue;
    for (const show of cat.shows) {
      out.push({
        show,
        progress: computeEpisodeProgress(show.title),
        next: nextEpisodeOf(show.title),
        pace: paceOf(show.title),
        limbo: limboOf(show.title),
      });
    }
  }
  // In cima chi è più avanti: sono le serie che si sta davvero seguendo. In
  // fondo quelle non ancora iniziate o senza dati stagione.
  return out.sort((a, b) => (b.progress?.pct ?? -1) - (a.progress?.pct ?? -1));
};

const renderResume = () => {
  const container = document.getElementById('resumeContainer');
  if (!container) return;
  const list = buildResumeList();
  if (!list.length) { container.innerHTML = ''; return; }

  const stalled = list.filter(x => x.limbo).length;
  container.innerHTML = `<div class="resume-section">
    <div class="resume-header">
      <i class="fas fa-play resume-header-icon" aria-hidden="true"></i>
      <div class="resume-title">RIPRENDI DA QUI</div>
      <div class="resume-sub">${list.length} serie in corso${stalled ? `, ${stalled} ferm${stalled === 1 ? 'a' : 'e'}` : ''}</div>
    </div>
    <div class="resume-row">${list.map(({ show, progress, next, pace, limbo }) => {
      const poster = escapeHtml(show.poster || PLACEHOLDER_IMG);
      let statusHtml, actionHtml;
      if (!next) {
        statusHtml = `<div class="resume-status muted">Dati stagioni non ancora disponibili</div>`;
        actionHtml = `<button type="button" class="resume-btn ghost" data-open="${escapeHtml(show.title)}">Apri</button>`;
      } else if (next.finished) {
        statusHtml = `<div class="resume-status done"><i class="fas fa-flag-checkered"></i> Arrivato alla fine</div>`;
        actionHtml = `<button type="button" class="resume-btn ghost" data-open="${escapeHtml(show.title)}">Apri</button>`;
      } else {
        statusHtml = `<div class="resume-status"><span class="resume-next">S${next.season}E${next.episode}</span> da vedere</div>`;
        actionHtml = `<button type="button" class="resume-btn" data-advance="${escapeHtml(show.title)}" title="Segna S${next.season}E${next.episode} come visto"><i class="fas fa-check"></i> Visto</button>`;
      }
      const barHtml = progress
        ? `<div class="resume-bar"><div class="resume-bar-fill" style="width:${progress.pct}%"></div></div><div class="resume-bar-label">${progress.watched} di ${progress.total} · ${progress.pct}%</div>`
        : `<div class="resume-bar-label muted">Nessun episodio segnato</div>`;
      // [v23] Ferma da settimane: due scelte al posto della fine prevista.
      const t = escapeHtml(show.title);
      const extraHtml = limbo
        ? `<div class="resume-limbo"><span class="resume-limbo-text"><i class="fas fa-pause" aria-hidden="true"></i> Ferma da ${limbo.weeks} settimane</span>
            <span class="resume-limbo-actions"><button type="button" class="resume-mini" data-park="${t}" title="Spostala nella categoria delle serie da vedere in futuro">Metti da parte</button><button type="button" class="resume-mini" data-snooze="${t}" title="Non segnalarla per un mese">Tienila</button></span></div>`
        : (etaLabel(pace) ? `<div class="resume-eta">${escapeHtml(etaLabel(pace))}</div>` : '');
      return `<div class="resume-card${limbo ? ' is-stalled' : ''}"${searchAttrs(show)}>
        <img class="resume-poster" src="${poster}" alt="" loading="lazy" data-open="${escapeHtml(show.title)}">
        <div class="resume-body">
          <div class="resume-name" data-open="${escapeHtml(show.title)}" title="${escapeHtml(show.title)}">${escapeHtml(show.title)}</div>
          ${statusHtml}
          ${barHtml}
          ${extraHtml}
          ${actionHtml}
        </div>
      </div>`;
    }).join('')}</div>
  </div>`;

  container.querySelectorAll('[data-open]').forEach(el => {
    el.onclick = () => openShowDetails(el.dataset.open);
  });
  container.querySelectorAll('[data-park]').forEach(btn => { btn.onclick = () => parkShow(btn.dataset.park); });
  container.querySelectorAll('[data-snooze]').forEach(btn => { btn.onclick = () => snoozeLimbo(btn.dataset.snooze); });
  container.querySelectorAll('[data-advance]').forEach(btn => {
    btn.onclick = async () => {
      btn.disabled = true; // il salvataggio passa da Firestore: evita il doppio click
      await advanceEpisode(btn.dataset.advance);
    };
  });
};

// ==================== [2] CALENDARIO USCITE ====================
const startOfToday = () => { const d = new Date(); d.setHours(0,0,0,0); return d; };

// [FIX DATE] "2026-03-14" passato a new Date() viene interpretato come UTC,
// mentre startOfToday() è mezzanotte LOCALE: a est di Greenwich il confronto
// sbagliava di un giorno a cavallo della mezzanotte. Aggiungendo 'T00:00:00'
// la data viene letta come locale, coerentemente ovunque.
const parseAirDate = (iso) => {
  if (!iso) return null;
  const d = new Date(iso + 'T00:00:00');
  return isNaN(d) ? null : d;
};

const buildUpcoming = () => {
  const today = startOfToday();
  const limit = new Date(today); limit.setDate(limit.getDate() + UPCOMING_WINDOW_DAYS);
  const seen = new Set();
  const out = [];
  for (const cat of data) {
    for (const show of cat.shows) {
      if (seen.has(show.title)) continue;
      const d = showDetailsCache.get(show.title);
      const ne = d?.next_episode_to_air;
      if (!ne?.air_date) continue;
      const air = parseAirDate(ne.air_date);
      if (!air || air < today || air > limit) continue;
      seen.add(show.title);
      out.push({ show, ne, air, days: Math.round((air - today) / 86400000) });
    }
  }
  return out.sort((a, b) => a.air - b.air);
};

const whenLabel = (days) => days === 0 ? 'OGGI' : days === 1 ? 'DOMANI' : `TRA ${days} GIORNI`;

const renderUpcoming = () => {
  const c = document.getElementById('upcomingContainer');
  if (!c) return;
  const items = buildUpcoming();
  if (!items.length) { c.innerHTML = ''; return; }
  const cards = items.map(({ show, ne, days }) => {
    const dateStr = parseAirDate(ne.air_date).toLocaleDateString('it-IT', { weekday: 'short', day: '2-digit', month: 'short' });
    const epName = ne.name ? ` · ${escapeHtml(ne.name)}` : '';
    return `<div class="upcoming-card${days === 0 ? ' is-today' : ''}"${searchAttrs(show)}>
      <img src="${escapeHtml(show.poster || PLACEHOLDER_IMG)}" alt="" loading="lazy">
      <div class="upcoming-body">
        <div class="upcoming-when${days === 0 ? ' today' : ''}">${whenLabel(days)}</div>
        <div class="upcoming-show">${escapeHtml(show.title)}</div>
        <div class="upcoming-ep">${dateStr} · S${ne.season_number}E${ne.episode_number}${epName}</div>
      </div>
    </div>`;
  }).join('');
  c.innerHTML = `<section class="upcoming-section" id="upcoming-section" aria-labelledby="upcomingTitle">
    <div class="upcoming-header">
      <i class="fas fa-calendar-days" aria-hidden="true"></i>
      <h2 class="upcoming-title" id="upcomingTitle">PROSSIME USCITE</h2>
      <div class="upcoming-sub">${items.length} episodi nei prossimi ${UPCOMING_WINDOW_DAYS} giorni</div>
      <button class="btn btn-secondary btn-sm upcoming-ics" id="exportIcsBtn" title="Scarica un file .ics da importare nel calendario">
        <i class="fas fa-calendar-plus btn-icon" aria-hidden="true"></i> Esporta ICS
      </button>
    </div>
    <div class="upcoming-row">${cards}</div>
  </section>`;
  c.querySelectorAll('.upcoming-card').forEach(el => {
    el.onclick = () => openShowDetails(el.dataset.title);
  });
  const icsBtn = c.querySelector('#exportIcsBtn');
  if (icsBtn) icsBtn.onclick = exportCalendar;
};

// ==================== [ICS] ESPORTA CALENDARIO ====================
// RFC 5545: righe separate da CRLF, ripiegate a 75 ottetti, e nel testo vanno
// protetti backslash, punto e virgola, virgola e a capo. escapeHtml qui NON va
// bene: dentro un .ics trasformerebbe "Rick & Morty" in "Rick &amp; Morty".
const icsEscape = (s) => String(s ?? '')
  .replace(/\\/g, '\\\\')
  .replace(/;/g, '\\;')
  .replace(/,/g, '\\,')
  .replace(/\r?\n/g, '\\n');

// Il limite di riga si misura in OTTETTI, non in caratteri: un accento ne occupa
// due e spezzarlo a meta' produrrebbe un file illeggibile.
const icsEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
const icsFold = (line) => {
  if (!icsEncoder) return line;
  if (icsEncoder.encode(line).length <= 75) return line;
  const chunks = [];
  let cur = '', bytes = 0;
  for (const ch of line) {
    const b = icsEncoder.encode(ch).length;
    // Le righe di continuazione iniziano con uno spazio, che conta nel limite.
    if (bytes + b > (chunks.length ? 74 : 75)) { chunks.push(cur); cur = ''; bytes = 0; }
    cur += ch;
    bytes += b;
  }
  chunks.push(cur);
  return chunks.map((c, i) => (i ? ' ' + c : c)).join('\r\n');
};

const icsDate = (d) => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
const icsStamp = (d) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');

const generateICS = (items) => {
  const now = icsStamp(new Date());
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//TVTRACKER//Calendario uscite//IT',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
  ];
  for (const { show, ne, air } of items) {
    // In un evento su tutto il giorno DTEND e' ESCLUSIVO: con la stessa data di
    // DTSTART l'evento dura zero e diversi calendari non lo disegnano affatto.
    const end = new Date(air);
    end.setDate(end.getDate() + 1);
    const uid = `${show.id || encodeURIComponent(show.title)}-${ne.season_number}-${ne.episode_number}@tvtracker`;
    lines.push(
      'BEGIN:VEVENT',
      `UID:${uid}`,
      `DTSTAMP:${now}`,
      `DTSTART;VALUE=DATE:${icsDate(air)}`,
      `DTEND;VALUE=DATE:${icsDate(end)}`,
      `SUMMARY:${icsEscape(`${show.title} — S${ne.season_number}E${ne.episode_number}`)}`,
      `DESCRIPTION:${icsEscape(ne.name || 'Nuovo episodio')}`,
      'TRANSP:TRANSPARENT',
      'END:VEVENT',
    );
  }
  lines.push('END:VCALENDAR');
  return lines.map(icsFold).join('\r\n') + '\r\n';
};

const exportCalendar = () => {
  const items = buildUpcoming();
  if (!items.length) { showToast('Nessun episodio in uscita da esportare.'); return; }
  const blob = new Blob([generateICS(items)], { type: 'text/calendar;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'tvtracker-calendario.ics';
  a.style.display = 'none';
  // Stessa cautela di exportToFile: l'ancora dev'essere nel documento e l'URL
  // non va revocato prima che il download sia partito.
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { a.remove(); URL.revokeObjectURL(url); }, 1000);
  showToast(`Calendario esportato: ${items.length} episodi.`, 'success');
};

// ==================== [CONFRONTO] DUE SERIE A FIANCO ====================
// La selezione e' per id e non per titolo: due categorie possono contenere lo
// stesso titolo, e in quel caso il confronto mostrerebbe due volte la stessa.
let compareSelection = [];

const findShowById = (showId) => {
  for (const cat of data) {
    const show = cat.shows.find(s => s.id === showId);
    if (show) return { show, cat };
  }
  return null;
};

// Sincronizza badge sulle card e barra in basso senza passare da render():
// un render completo per accendere un contorno sarebbe sproporzionato.
const syncCompareUi = () => {
  document.querySelectorAll('.show-card').forEach(card => {
    card.classList.toggle('compare-selected', compareSelection.includes(card.dataset.showId));
  });
  const container = document.getElementById('compareBarContainer');
  if (!container) return;
  if (!compareSelection.length) { container.innerHTML = ''; return; }
  const names = compareSelection.map(id => findShowById(id)?.show.title).filter(Boolean);
  container.innerHTML = `<div class="compare-bar">
    <span class="compare-bar-count"><i class="fas fa-code-compare"></i> ${escapeHtml(names.join('  vs  '))}</span>
    <button class="btn btn-primary" id="compareOpenBtn" ${compareSelection.length === 2 ? '' : 'disabled'}>
      <i class="fas fa-code-compare btn-icon"></i> ${compareSelection.length === 2 ? 'Confronta' : 'Scegline un\'altra'}
    </button>
    <button class="btn btn-secondary" id="compareClearBtn"><i class="fas fa-times btn-icon"></i> Annulla</button>
  </div>`;
  const openBtn = container.querySelector('#compareOpenBtn');
  if (openBtn) openBtn.onclick = openCompareModal;
  container.querySelector('#compareClearBtn').onclick = () => { compareSelection = []; syncCompareUi(); };
};

const toggleCompare = (showId) => {
  if (!showId) return;
  if (compareSelection.includes(showId)) {
    compareSelection = compareSelection.filter(id => id !== showId);
  } else if (compareSelection.length < 2) {
    compareSelection.push(showId);
  } else {
    // Si sostituisce la piu' vecchia invece di rifiutare: e' quello che ci si
    // aspetta cliccando una terza serie, e non costringe a deselezionare prima.
    compareSelection = [compareSelection[1], showId];
  }
  syncCompareUi();
};

const openCompareModal = async () => {
  if (compareSelection.length !== 2) return;
  const a = findShowById(compareSelection[0]);
  const b = findShowById(compareSelection[1]);
  if (!a || !b) { showToast('Una delle due serie non e\' piu\' in libreria.'); compareSelection = []; syncCompareUi(); return; }

  const modal = document.getElementById('compareModal');
  const body = document.getElementById('compareBody');
  if (!modal || !body) return;
  body.innerHTML = '<div style="grid-column:1/-1;padding:40px;text-align:center;color:var(--text-muted)"><i class="fas fa-circle-notch fa-spin"></i> Carico i dettagli...</div>';
  modal.style.display = 'flex';

  const close = () => { modal.style.display = 'none'; };
  const closeBtn = document.getElementById('compareClose');
  if (closeBtn) closeBtn.onclick = close;
  modal.onclick = (e) => { if (e.target === modal) close(); };

  // La cache puo' non avere ancora i dettagli di una delle due: senza questo
  // il confronto mostrava una colonna di trattini.
  const [d1, d2] = await Promise.all([
    fetchShowDetails(a.show.title, a.show.tmdbId || null),
    fetchShowDetails(b.show.title, b.show.tmdbId || null),
  ]);
  if (modal.style.display !== 'flex') return;

  const r1 = ratingOf(a.show.title);
  const r2 = ratingOf(b.show.title);
  const p1 = computeEpisodeProgress(a.show.title);
  const p2 = computeEpisodeProgress(b.show.title);

  const row = (label, v1, v2) => `<div class="compare-row">
    <div class="compare-cell">${escapeHtml(String(v1 ?? '—'))}</div>
    <div class="compare-key">${escapeHtml(label)}</div>
    <div class="compare-cell">${escapeHtml(String(v2 ?? '—'))}</div>
  </div>`;

  const col = (show, details, rating) => `<div class="compare-col">
    <img src="${escapeHtml(show.poster || (details?.poster_path ? TMDB_IMG + details.poster_path : PLACEHOLDER_IMG))}" alt="${escapeHtml(show.title)}">
    <h3>${escapeHtml(show.title)}</h3>
    ${rating ? `<div class="compare-my-rating ${ratingTier(rating.average)}">${rating.average.toFixed(1)}</div>` : '<div class="compare-my-rating none">Non votata</div>'}
  </div>`;

  body.innerHTML = `${col(a.show, d1, r1)}${col(b.show, d2, r2)}
    <div class="compare-table">
      ${row('Stagioni', d1?.number_of_seasons, d2?.number_of_seasons)}
      ${row('Episodi', d1?.number_of_episodes, d2?.number_of_episodes)}
      ${row('Voto TMDB', d1?.vote_average, d2?.vote_average)}
      ${row('Il mio voto', r1 ? r1.average.toFixed(1) : '—', r2 ? r2.average.toFixed(1) : '—')}
      ${row('Avanzamento', p1 ? `${p1.pct}%` : '—', p2 ? `${p2.pct}%` : '—')}
      ${row('Genere', d1?.genres, d2?.genres)}
      ${row('Stato', d1?.status, d2?.status)}
      ${row('Rete', d1?.networks, d2?.networks)}
      ${row('Categoria', a.cat.name, b.cat.name)}
    </div>`;
};

// ==================== SUGGERIMENTI TMDB (stesso campo di ricerca) ====================
// Non e' piu' una barra a se': si aggancia a #searchInput e compare sotto,
// elencando solo le serie che NON hai gia'. Cosi' "cerco" e "aggiungo" sono lo
// stesso gesto invece di due campi che si somigliano.
let tmdbSuggestTimer = null;
let tmdbSuggestController = null;
let tmdbSuggestSeq = 0;

const closeTmdbSuggestions = () => {
  const dropdown = document.getElementById('searchDropdown');
  const input = document.getElementById('searchInput');
  if (dropdown) { dropdown.style.display = 'none'; dropdown.innerHTML = ''; }
  if (input) input.setAttribute('aria-expanded', 'false');
  tmdbSuggestSeq++;   // invalida qualunque risposta ancora in volo
};

const runTmdbSuggestions = async (q) => {
  const dropdown = document.getElementById('searchDropdown');
  const input = document.getElementById('searchInput');
  if (!dropdown) return;

  const mySeq = ++tmdbSuggestSeq;
  if (tmdbSuggestController) tmdbSuggestController.abort();
  tmdbSuggestController = typeof AbortController !== 'undefined' ? new AbortController() : null;

  dropdown.innerHTML = '<div class="search-dropdown-status"><i class="fas fa-circle-notch fa-spin" aria-hidden="true"></i> Cerco su TMDB...</div>';
  dropdown.style.display = 'block';
  if (input) input.setAttribute('aria-expanded', 'true');

  try {
    const res = await fetch(
      `https://api.themoviedb.org/3/search/tv?api_key=${TMDB_API_KEY}&query=${encodeURIComponent(q)}&language=it-IT`,
      tmdbSuggestController ? { signal: tmdbSuggestController.signal } : undefined,
    );
    if (mySeq !== tmdbSuggestSeq) return;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j = await res.json();
    if (mySeq !== tmdbSuggestSeq) return;

    const owned = (r) => data.some(c => c.shows.some(s =>
      s.tmdbId === r.id || s.title.toLowerCase() === (r.name || '').toLowerCase()));

    // Le serie gia' in libreria sono gia' visibili nella griglia filtrata sopra:
    // ripeterle qui raddoppierebbe lo stesso titolo sullo schermo.
    const results = (j.results || []).filter(r => !owned(r)).slice(0, 6);
    if (!results.length) {
      dropdown.innerHTML = '<div class="search-dropdown-status">Nessun altro risultato su TMDB.</div>';
      return;
    }

    dropdown.innerHTML = `<div class="search-dropdown-head">Aggiungi da TMDB</div>` + results.map(r => {
      const year = r.first_air_date ? r.first_air_date.split('-')[0] : '';
      return `<div class="search-dropdown-item" role="option" tabindex="0"
          data-title="${escapeHtml(r.name || '')}"
          data-poster="${escapeHtml(r.poster_path || '')}"
          data-id="${r.id}">
        <img src="${r.poster_path ? TMDB_IMG + escapeHtml(r.poster_path) : PLACEHOLDER_IMG}" alt="" loading="lazy">
        <div class="search-dropdown-meta">
          <strong>${escapeHtml(r.name || 'Senza titolo')}</strong>
          <small>${escapeHtml(year)}${year && r.vote_average ? ' · ' : ''}${r.vote_average ? `${r.vote_average.toFixed(1)} ★` : ''}</small>
        </div>
        <button type="button" class="search-dropdown-add">Aggiungi</button>
      </div>`;
    }).join('');
    dropdown.style.display = 'block';
  } catch (e) {
    if (e?.name === 'AbortError' || mySeq !== tmdbSuggestSeq) return;
    dropdown.innerHTML = '<div class="search-dropdown-status">Ricerca su TMDB non riuscita.</div>';
  }
};

// Sotto i 3 caratteri non si chiama TMDB: le risposte sarebbero rumore e
// consumerebbero quota a ogni tasto.
const queueTmdbSuggestions = (raw) => {
  clearTimeout(tmdbSuggestTimer);
  const q = (raw || '').trim();
  if (q.length < 3) { closeTmdbSuggestions(); return; }
  tmdbSuggestTimer = setTimeout(() => runTmdbSuggestions(q), 400);
};

const addFromTmdbItem = (item, anchorEl) => {
  const title = item.dataset.title;
  const poster = item.dataset.poster ? TMDB_IMG + item.dataset.poster : undefined;
  const tmdbId = parseInt(item.dataset.id, 10) || undefined;

  // Si chiede SEMPRE la categoria e si aggiunge in QUELLA scelta.
  const items = data.map((cat, i) => ({
    icon: cat.type === 'watching' ? 'fa-play' : cat.type === 'todo' ? 'fa-bookmark' : 'fa-folder',
    label: cat.name,
    onSelect: async () => {
      const target = data[i];
      if (!target) return;
      if (catHasTitle(target, title)) { showToast(`"${title}" e' gia' presente in "${target.name}".`); return; }
      const newShow = { id: generateId(), title, poster, tmdbId, ...(tmdbId ? { tmdbLocked: true } : {}), progress: '0', addedAt: new Date().toISOString(), tags: [] };
      target.shows.push(newShow);
      await saveData();
      const input = document.getElementById('searchInput');
      const clearBtn = document.getElementById('searchClear');
      if (input) input.value = '';
      if (clearBtn) clearBtn.classList.remove('visible');
      searchQuery = '';
      closeTmdbSuggestions();
      await render();
      applySearch();
      flagJustAdded(newShow.id);
      showToast(`"${title}" aggiunta a ${target.name}.`, 'success');
    },
  }));
  openFloatingMenu(anchorEl, items, { align: 'end' });
};

// La legenda dei voti era una striscia sempre presente fra la ricerca e la
// prima categoria. Serve una volta sola, per imparare i colori: ora si apre a
// richiesta e si chiude con Esc, click fuori o un secondo click sul pulsante.
const setupGlobalSearch = () => {
  const dropdown = document.getElementById('searchDropdown');
  const input = document.getElementById('searchInput');
  if (!dropdown || !input) return;

  dropdown.addEventListener('click', (e) => {
    const item = e.target.closest('.search-dropdown-item');
    if (!item) return;
    const addBtn = e.target.closest('.search-dropdown-add');
    if (addBtn) { addFromTmdbItem(item, addBtn); return; }
    openShowDetails(item.dataset.title);
  });

  dropdown.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const item = e.target.closest('.search-dropdown-item');
    if (!item) return;
    e.preventDefault();
    openShowDetails(item.dataset.title);
  });

  document.addEventListener('click', (e) => {
    if (!dropdown.contains(e.target) && e.target !== input) closeTmdbSuggestions();
  });
};

// Evidenzia la card appena creata. Va chiamata DOPO render(), quando la card
// esiste davvero nel DOM.
const flagJustAdded = (showId) => {
  if (!showId || prefersReducedMotion()) return;
  const card = document.querySelector(`.show-card[data-show-id="${showId}"]`);
  if (!card) return;
  card.classList.add('just-added');
  card.addEventListener('animationend', () => card.classList.remove('just-added'), { once: true });
};

// ==================== [3] NOTIFICHE ====================
// [v18] Il motore sta in notify-core.js (window.TVNotify) e lo usa anche il
// service worker: cosi' le notifiche arrivano pure ad app chiusa (Chrome su
// Android, app installata: evento periodicsync) e la pagina e il worker
// decidono allo stesso modo, con un registro unico di cio' che e' gia' stato
// mostrato. Qui restano le parti che hanno bisogno della pagina: la fotografia
// della libreria per il worker, il pannello delle impostazioni e le azioni che
// arrivano da un tocco sulla notifica ("✓ Visto", "Apri la scheda").
//
// Senza notify-core.js (jsdom nei test, un deploy incompleto) tutto questo
// blocco non fa nulla e l'app funziona come prima.
const notifyEngine = () => (typeof TVNotify !== 'undefined' ? TVNotify : null);
const notifyApiAvailable = () => 'Notification' in window && 'serviceWorker' in navigator;
const notifyPermission = () => (notifyApiAvailable() ? Notification.permission : 'unsupported');

// Copia delle preferenze per il menu ⋮, che si costruisce in modo sincrono.
let notifyPrefsCache = null;
// 'periodic' | 'denied' (serve l'app installata) | 'unsupported' | 'unknown'
let notifyBackground = 'unknown';
const NOTIFY_CHECK_DELAY = 1500;
let notifyCheckTimer = null;
let notifyRunning = null;

// Categoria -> tipo di interesse: 'watching' (Sto guardando), 'backlog' (Da
// vedere, Da vedere in futuro: solo i debutti), 'followed' (tutto il resto).
const notifyKindOf = (cat) => cat.type === 'watching' ? 'watching'
  : (cat.type === 'todo' || cat.type === 'future') ? 'backlog' : 'followed';

const notifyShowId = (show) => show.tmdbId ?? showDetailsCache.get(show.title)?.id ?? null;

// Fotografia compatta della libreria attiva, l'unica cosa che il service
// worker sa di te: titolo, id TMDB, tipo, locandina, ultimo episodio visto e
// quando l'hai segnato. Niente voti, niente diario.
const notifyLibrary = () => {
  const seen = new Set();
  const shows = [];
  for (const cat of data) {
    for (const show of cat.shows) {
      if (!show?.title || seen.has(show.title)) continue;
      seen.add(show.title);
      const w = watchData[show.title] || {};
      const last = lastWatchedEpisode(watchedKeysOf(show.title));
      const pos = last ? { s: last.season, e: last.episode }
        : (w.currentSeason ? { s: w.currentSeason, e: w.currentEpisode ?? 0 } : null);
      shows.push({ t: show.title, id: notifyShowId(show), kind: notifyKindOf(cat), poster: show.poster || null, pos, marked: w.lastMarkedAt || 0 });
    }
  }
  return { tmdbKey: TMDB_API_KEY, updatedAt: Date.now(), shows };
};

// Il vecchio registro ("titolo|data" -> ora) diventa quello nuovo per gli
// episodi di oggi; poi la chiave sparisce.
const migrateLegacyNotified = (state) => {
  let old = null;
  try { old = JSON.parse(localStorage.getItem(LEGACY_NOTIFIED_KEY) || 'null'); } catch (e) {}
  if (old === null) return;
  for (const [key, at] of Object.entries(old || {})) {
    const cut = key.lastIndexOf('|');
    const title = key.slice(0, cut), day = key.slice(cut + 1);
    const ne = showDetailsCache.get(title)?.next_episode_to_air;
    if (!ne || ne.air_date !== day) continue;
    const ref = findShowRef(title);
    const id = ref ? notifyShowId(ref.show) : null;
    state.log[`ep|${id != null ? `id${id}` : `t${title}`}|${ne.season_number}x${ne.episode_number}`] = at;
  }
  try { localStorage.removeItem(LEGACY_NOTIFIED_KEY); } catch (e) {}
};

const notifyDetails = (s) => showDetailsCache.get(s.t) || null;

// Il controllo vero e proprio. Con la pagina in secondo piano non parte: ci
// pensa il service worker, e due controlli insieme si pesterebbero i piedi.
const checkEpisodeNotifications = async ({ force = false } = {}) => {
  const engine = notifyEngine();
  if (!engine || notifyPermission() !== 'granted') return 0;
  if (!force && document.visibilityState === 'hidden') return 0;
  if (notifyRunning) return notifyRunning;
  notifyRunning = (async () => {
    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg) return 0;
    return engine.updateState(async (state) => {
      migrateLegacyNotified(state);
      state.library = notifyLibrary();
      notifyPrefsCache = state.prefs;
      const now = new Date();
      const res = engine.evaluate({ library: state.library, details: notifyDetails, state, now });
      const shown = await engine.deliver(reg, res.notes, state, now);
      state.lastRun = now.getTime();
      await engine.setBadge(navigator, state.prefs, state.prefs.enabled ? res.badge : 0);
      return shown;
    });
  })().catch((e) => { console.warn('Controllo notifiche non riuscito:', e); return 0; })
    .finally(() => { notifyRunning = null; });
  return notifyRunning;
};

// Render, aggiornamenti in background e ritorno in primo piano chiedono un
// controllo anche dieci volte in pochi secondi: ne parte uno solo, a dati fermi.
const requestNotifyCheck = () => {
  clearTimeout(notifyCheckTimer);
  notifyCheckTimer = setTimeout(() => { checkEpisodeNotifications().catch(() => {}); }, NOTIFY_CHECK_DELAY);
};

// Il controllo ad app chiusa. Chrome lo concede solo all'app installata e
// decide da se' la frequenza (di solito ogni 12-24 ore, in base all'uso).
const PERIODIC_MIN_INTERVAL = 6 * 60 * 60 * 1000;
const registerBackgroundCheck = async (enabled = true) => {
  const engine = notifyEngine();
  if (!engine || !('serviceWorker' in navigator)) return (notifyBackground = 'unsupported');
  try {
    const reg = await navigator.serviceWorker.ready;
    if (!reg || !('periodicSync' in reg)) return (notifyBackground = 'unsupported');
    if (!enabled) { await reg.periodicSync.unregister(engine.SYNC_TAG).catch(() => {}); return notifyBackground; }
    let perm = 'granted';
    try { perm = (await navigator.permissions.query({ name: 'periodic-background-sync' })).state; } catch (e) {}
    if (perm !== 'granted') return (notifyBackground = 'denied');
    await reg.periodicSync.register(engine.SYNC_TAG, { minInterval: PERIODIC_MIN_INTERVAL });
    return (notifyBackground = 'periodic');
  } catch (e) { return (notifyBackground = 'unsupported'); }
};

const updateNotifyPrefs = async (mutate) => {
  const engine = notifyEngine();
  if (!engine) return null;
  const st = await engine.updateState((state) => { mutate(state.prefs); });
  notifyPrefsCache = st.prefs;
  return st;
};

const requestNotificationPermission = async () => {
  if (!notifyApiAvailable()) return 'unsupported';
  const p = await Notification.requestPermission();
  if (p === 'granted') {
    await updateNotifyPrefs((prefs) => { prefs.enabled = true; });
    await registerBackgroundCheck(true);
    await checkEpisodeNotifications({ force: true });
  }
  return p;
};

// ---------- Azioni arrivate da una notifica ----------
// Dal service worker: con l'app gia' aperta arriva un messaggio, altrimenti
// l'app si apre con ?tvn=... nell'indirizzo.
const scrollToSection = (section) => {
  const id = section === 'resume' ? 'resumeContainer' : section === 'upcoming' ? 'upcomingContainer' : '';
  const el = id && document.getElementById(id);
  if (el && el.firstElementChild) el.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'start' });
};

const handleNotifyAction = async (msg) => {
  if (!msg || !msg.op) return;
  const title = msg.title || '';
  if (msg.op === 'mark') {
    if (msg.s == null || msg.e == null) { showToast('Era solo una prova: nessun episodio segnato.', 'success'); return; }
    if (!findShowRef(title)) { showToast(`"${title}" non è più nella libreria.`); return; }
    const code = `S${msg.s}E${msg.e}`;
    if (watchedKeysOf(title).includes(epKey(msg.s, msg.e))) { showToast(`${title} ${code} era già segnato.`, 'success'); return; }
    markEpisode(title, msg.s, msg.e, true);
    const ok = await saveWatchData();
    await render();
    if (!ok) showError('Segnato in locale, ma la sincronizzazione cloud non è riuscita (verrà ritentata).');
    else showToast(`Segnato: ${title} ${code}.`, 'success');
    requestNotifyCheck();   // il numero sull'icona scende subito
    return;
  }
  if (title && findShowRef(title)) { openShowDetails(title); return; }
  scrollToSection(msg.section);
};

const consumeNotifyUrl = () => {
  let params;
  try { params = new URLSearchParams(location.search); } catch (e) { return null; }
  const op = params.get('tvn');
  if (!op) return null;
  const num = (k) => { const v = parseInt(params.get(k) || '', 10); return Number.isFinite(v) ? v : null; };
  const msg = { op, title: params.get('t') || '', section: params.get('sec') || '', s: num('s'), e: num('e') };
  ['tvn', 't', 'sec', 's', 'e'].forEach(k => params.delete(k));
  const rest = params.toString();
  // Ricaricando la pagina l'episodio non deve essere segnato una seconda volta.
  try { history.replaceState(null, '', `${location.pathname}${rest ? `?${rest}` : ''}${location.hash}`); } catch (e) {}
  return msg;
};

// ---------- Pannello impostazioni ----------
const NOTIFY_TOPICS = [
  { key: 'episodes',  icon: 'fa-tv',             title: 'Episodi in uscita',     desc: 'Il giorno dell\'uscita. Debutti, ritorni e finali di stagione hanno un avviso tutto loro.' },
  { key: 'reminders', icon: 'fa-circle-check',   title: 'L\'hai visto?',          desc: 'Il giorno dopo l\'uscita del tuo prossimo episodio, con il pulsante per segnarlo al volo.' },
  { key: 'seasons',   icon: 'fa-clapperboard',   title: 'Nuove stagioni',         desc: 'Quando viene annunciata una stagione o ne viene fissata la data di debutto.' },
  { key: 'status',    icon: 'fa-flag-checkered', title: 'Fine o cancellazione',   desc: 'Quando una serie che segui si conclude o viene cancellata.' },
  { key: 'backlog',   icon: 'fa-hourglass-half', title: 'Episodi da recuperare',  desc: 'Una volta a settimana, se resti indietro su una serie in corso.' },
  { key: 'digest',    icon: 'fa-calendar-week',  title: 'La tua settimana',       desc: 'Il lunedì, le uscite dei prossimi sette giorni in un solo avviso.' },
];
const NOTIFY_BEHAVIOUR = [
  { key: 'badge', icon: 'fa-circle-dot', title: 'Numero sull\'icona', desc: 'Quante serie in corso hanno episodi già usciti da vedere.' },
  { key: 'quiet', icon: 'fa-moon',       title: 'Silenzio notturno',  desc: 'Nessun avviso ad app chiusa fra le 23 e le 8: arriva tutto al mattino.' },
];
const NOTIFY_PREVIEWS = [
  { kind: 'episode',  label: 'Uscita' },
  { kind: 'reminder', label: 'L\'hai visto?' },
  { kind: 'season',   label: 'Nuova stagione' },
];

const timeAgo = (ms) => {
  const min = Math.round((Date.now() - ms) / 60000);
  if (min < 1) return 'adesso';
  if (min < 60) return `${min} min fa`;
  const h = Math.round(min / 60);
  if (h < 24) return h === 1 ? '1 ora fa' : `${h} ore fa`;
  const d = Math.round(h / 24);
  return d === 1 ? 'ieri' : `${d} giorni fa`;
};

const notifySwitch = (key, on, labelId, disabled = false) =>
  `<button type="button" class="ntf-switch" role="switch" aria-checked="${on}" aria-labelledby="${labelId}" data-pref="${key}"${disabled ? ' disabled' : ''}><span class="ntf-switch-knob" aria-hidden="true"></span></button>`;

const notifyRow = ({ key, icon, title, desc }, prefs, disabled) => `<div class="ntf-row">
    <span class="ntf-row-icon"><i class="fas ${icon}" aria-hidden="true"></i></span>
    <span class="ntf-row-text"><span class="ntf-row-title" id="ntf-l-${key}">${escapeHtml(title)}</span><span class="ntf-row-desc">${escapeHtml(desc)}</span></span>
    ${notifySwitch(key, !!prefs[key], `ntf-l-${key}`, disabled)}
  </div>`;

// La notifica disegnata come la mostra un telefono Android, con i dati veri.
const notifyMockHtml = (note) => {
  if (!note) {
    return `<div class="ntf-mock ntf-mock-empty"><i class="fas fa-bell" aria-hidden="true"></i><span>L'anteprima usa una serie di "Sto guardando": aggiungine una e la vedrai qui.</span></div>`;
  }
  const [lead, ...more] = String(note.body || '').split('\n');
  const actions = (note.actions || []).slice(0, 2).map(a => notifyEngine().ACTION_LABELS[a] || a);
  return `<div class="ntf-mock" aria-hidden="true">
    <div class="ntf-mock-head">
      <img class="ntf-mock-app" src="icon-192.png" alt="">
      <span class="ntf-mock-appname">TVTracker</span><span class="ntf-mock-time">· ora</span>
      <i class="fas fa-chevron-up ntf-mock-chevron"></i>
    </div>
    <div class="ntf-mock-main">
      <div class="ntf-mock-text">
        <div class="ntf-mock-title">${escapeHtml(note.title)}</div>
        <div class="ntf-mock-msg">${escapeHtml(lead)}${more.length ? `<br>${more.map(escapeHtml).join('<br>')}` : ''}</div>
      </div>
      ${note.icon && note.icon !== './icon-192.png' ? `<img class="ntf-mock-icon" src="${escapeHtml(note.icon)}" alt="">` : ''}
    </div>
    ${note.image ? `<img class="ntf-mock-image" src="${escapeHtml(note.image)}" alt="" loading="lazy">` : ''}
    ${actions.length ? `<div class="ntf-mock-actions">${actions.map(a => `<span class="ntf-mock-action">${escapeHtml(a)}</span>`).join('')}</div>` : ''}
  </div>`;
};

const notifyBackgroundNote = () => {
  if (notifyBackground === 'periodic') {
    return { icon: 'fa-moon', text: 'Controllo anche ad app chiusa, più volte al giorno: la frequenza la decide il telefono in base a quanto usi l\'app.' };
  }
  if (notifyBackground === 'denied') {
    return { icon: 'fa-mobile-screen', text: 'Per gli avvisi ad app chiusa installa TVTracker sulla schermata Home (menu del browser → Installa app). Intanto ti avviso ogni volta che la apri.' };
  }
  return { icon: 'fa-mobile-screen', text: 'Questo browser non permette controlli ad app chiusa (succede su iPhone e su Firefox): gli avvisi arrivano quando apri l\'app. Su Android, con Chrome e l\'app installata, arrivano anche a app chiusa.' };
};

const openNotificationSettings = async () => {
  const engine = notifyEngine();
  if (!engine) return;
  let state = await engine.loadState();
  notifyPrefsCache = state.prefs;
  if (notifyPermission() === 'granted' && notifyBackground === 'unknown') await registerBackgroundCheck(state.prefs.enabled);
  let previewKind = 'episode';

  const modal = document.createElement('div');
  modal.className = 'modal-overlay';
  modal.innerHTML = `<div class="modal-content ntf-modal">
    <div class="modal-header"><h2><i class="fas fa-bell" aria-hidden="true"></i> Notifiche</h2><button class="modal-close" aria-label="Chiudi">&times;</button></div>
    <div class="ntf-body"></div>
  </div>`;
  const body = modal.querySelector('.ntf-body');

  const heroHtml = () => {
    const perm = notifyPermission();
    if (perm === 'unsupported') {
      return `<section class="ntf-hero is-warn">
        <span class="ntf-hero-icon"><i class="fas fa-mobile-screen" aria-hidden="true"></i></span>
        <div class="ntf-hero-text"><div class="ntf-hero-title">Notifiche non disponibili qui</div>
        <p class="ntf-hero-desc">Su iPhone e iPad funzionano solo dall'app installata: in Safari tocca Condividi → Aggiungi a Home, poi apri TVTracker dall'icona e torna qui.</p></div>
      </section>`;
    }
    if (perm === 'denied') {
      return `<section class="ntf-hero is-warn">
        <span class="ntf-hero-icon"><i class="fas fa-bell-slash" aria-hidden="true"></i></span>
        <div class="ntf-hero-text"><div class="ntf-hero-title">Bloccate dal browser</div>
        <p class="ntf-hero-desc">Le hai rifiutate in passato. Riattivale dalle impostazioni del sito (il lucchetto accanto all'indirizzo, o Impostazioni → Notifiche sul telefono), poi riapri questo pannello.</p></div>
      </section>`;
    }
    if (perm !== 'granted') {
      return `<section class="ntf-hero">
        <span class="ntf-hero-icon"><i class="fas fa-bell" aria-hidden="true"></i></span>
        <div class="ntf-hero-text"><div class="ntf-hero-title">Non perdere più un episodio</div>
        <p class="ntf-hero-desc">Ti avviso quando esce un episodio, quando arriva una stagione nuova e quando c'è qualcosa da segnare come visto.</p></div>
        <button type="button" class="btn btn-primary ntf-enable" id="ntfEnable"><i class="fas fa-bell btn-icon" aria-hidden="true"></i> Attiva notifiche</button>
      </section>`;
    }
    const on = !!state.prefs.enabled;
    return `<section class="ntf-hero${on ? ' is-on' : ''}">
      <span class="ntf-hero-icon"><i class="fas ${on ? 'fa-bell' : 'fa-bell-slash'}" aria-hidden="true"></i></span>
      <div class="ntf-hero-text"><div class="ntf-hero-title" id="ntf-l-enabled">${on ? 'Notifiche attive' : 'Notifiche in pausa'}</div>
      <p class="ntf-hero-desc">${on ? 'Su questo dispositivo, per la libreria che stai guardando.' : 'Nessun avviso finché non le riattivi.'}</p></div>
      ${notifySwitch('enabled', on, 'ntf-l-enabled')}
    </section>`;
  };

  const historyHtml = () => {
    const items = (state.history || []).slice(0, 8);
    if (!items.length) return '';
    return `<section class="ntf-group">
      <h3 class="ntf-group-title">Ultime notifiche</h3>
      <ul class="ntf-history">${items.map(h => `<li>
        <button type="button" class="ntf-history-item"${h.show ? ` data-title="${escapeHtml(h.show)}"` : ''}>
          ${h.icon && h.icon !== './icon-192.png' ? `<img class="ntf-history-icon" src="${escapeHtml(h.icon)}" alt="" loading="lazy">` : '<span class="ntf-history-icon is-app"><i class="fas fa-bell" aria-hidden="true"></i></span>'}
          <span class="ntf-history-text"><span class="ntf-history-title">${escapeHtml(h.title)}</span><span class="ntf-history-body">${escapeHtml(String(h.body || '').split('\n')[0])}</span></span>
          <span class="ntf-history-time">${escapeHtml(timeAgo(h.at))}</span>
        </button></li>`).join('')}</ul>
    </section>`;
  };

  const mutedHtml = () => {
    const muted = state.prefs.muted || [];
    if (!muted.length) return '';
    const names = new Map(notifyLibrary().shows.filter(s => s.id != null).map(s => [String(s.id), s.t]));
    return `<section class="ntf-group">
      <h3 class="ntf-group-title">Serie silenziate</h3>
      <div class="ntf-muted">${muted.map(id => `<button type="button" class="ntf-muted-chip" data-unmute="${escapeHtml(String(id))}" aria-label="Riattiva le notifiche di ${escapeHtml(names.get(String(id)) || 'questa serie')}">
        <i class="fas fa-volume-xmark" aria-hidden="true"></i> ${escapeHtml(names.get(String(id)) || `Serie #${id}`)} <i class="fas fa-xmark ntf-muted-x" aria-hidden="true"></i></button>`).join('')}</div>
    </section>`;
  };

  const paint = () => {
    const granted = notifyPermission() === 'granted';
    const live = granted && state.prefs.enabled;
    const library = notifyLibrary();
    const note = engine.preview(library, notifyDetails, previewKind);
    const bg = notifyBackgroundNote();
    body.classList.toggle('is-off', !live);
    body.innerHTML = `${heroHtml()}
      <section class="ntf-group ntf-preview">
        <div class="ntf-preview-head">
          <h3 class="ntf-group-title">Anteprima</h3>
          <div class="ntf-tabs" role="group" aria-label="Tipo di notifica">${NOTIFY_PREVIEWS.map(p =>
            `<button type="button" class="ntf-tab" data-preview="${p.kind}" aria-pressed="${p.kind === previewKind}">${escapeHtml(p.label)}</button>`).join('')}</div>
        </div>
        ${notifyMockHtml(note)}
        <button type="button" class="btn btn-secondary ntf-test" id="ntfTest"${granted ? '' : ' disabled'}><i class="fas fa-paper-plane btn-icon" aria-hidden="true"></i> Inviane una di prova</button>
      </section>
      <section class="ntf-group">
        <h3 class="ntf-group-title">Cosa ti avviso</h3>
        ${NOTIFY_TOPICS.map(t => notifyRow(t, state.prefs, !live)).join('')}
      </section>
      <section class="ntf-group">
        <h3 class="ntf-group-title">Come</h3>
        ${NOTIFY_BEHAVIOUR.map(t => notifyRow(t, state.prefs, !live)).join('')}
      </section>
      ${mutedHtml()}
      ${historyHtml()}
      ${granted ? `<p class="ntf-foot"><i class="fas ${bg.icon}" aria-hidden="true"></i><span>${escapeHtml(bg.text)}</span></p>` : ''}`;
  };

  const savePref = async (key) => {
    state = await engine.updateState((st) => { st.prefs[key] = !st.prefs[key]; });
    notifyPrefsCache = state.prefs;
    if (key === 'enabled') {
      await registerBackgroundCheck(state.prefs.enabled);
      if (!state.prefs.enabled) await engine.setBadge(navigator, state.prefs, 0);
    }
    if (key === 'enabled' || key === 'badge') checkEpisodeNotifications({ force: true }).catch(() => {});
    paint();
  };

  body.addEventListener('click', async (e) => {
    const sw = e.target.closest('.ntf-switch');
    if (sw && !sw.disabled) { sw.disabled = true; await savePref(sw.dataset.pref); body.querySelector(`.ntf-switch[data-pref="${sw.dataset.pref}"]`)?.focus(); return; }
    const tab = e.target.closest('.ntf-tab');
    if (tab) { previewKind = tab.dataset.preview; paint(); body.querySelector(`.ntf-tab[data-preview="${previewKind}"]`)?.focus(); return; }
    const unmute = e.target.closest('[data-unmute]');
    if (unmute) {
      state = await engine.updateState((st) => { st.prefs.muted = st.prefs.muted.filter(m => String(m) !== unmute.dataset.unmute); });
      notifyPrefsCache = state.prefs;
      paint();
      return;
    }
    if (e.target.closest('#ntfEnable')) {
      const p = await requestNotificationPermission();
      state = await engine.loadState();
      if (p === 'denied') showToast('Permesso negato: puoi cambiarlo dalle impostazioni del sito.');
      paint();
      return;
    }
    if (e.target.closest('#ntfTest')) {
      const reg = await navigator.serviceWorker.getRegistration();
      const note = engine.preview(notifyLibrary(), notifyDetails, previewKind) || engine.sample(notifyLibrary(), notifyDetails);
      if (!reg || !note) return;
      // Una prova non entra nel registro e il suo "✓ Visto" non segna nulla.
      const [title, opts] = engine.toNotification({ ...note, key: `test|${Date.now()}`, mark: null });
      try { await reg.showNotification(title, opts); showToast('Notifica di prova inviata.', 'success'); }
      catch (err) { showError(`Il browser ha rifiutato la notifica: ${err?.message || err}`); }
      return;
    }
    const item = e.target.closest('.ntf-history-item[data-title]');
    if (item && findShowRef(item.dataset.title)) { modal.remove(); openShowDetails(item.dataset.title); }
  });

  modal.querySelector('.modal-close').onclick = () => modal.remove();
  modal.onclick = (e) => { if (e.target === modal) modal.remove(); };
  paint();
  mountModal(modal);
};

// Voce del menu ⋮: c'e' sempre quando il motore c'e', anche su iPhone senza
// app installata — e' proprio li' che serve sapere come attivarle.
const notificationMenuState = () => {
  if (!notifyEngine()) return null;
  const on = notifyPermission() === 'granted' && notifyPrefsCache?.enabled !== false;
  return { icon: on ? 'fa-bell' : 'fa-bell-slash', label: on ? 'Notifiche' : 'Notifiche (spente)', onSelect: openNotificationSettings };
};

// Da chiamare UNA volta all'avvio.
const setupNotifications = () => {
  if (!notifyEngine()) return;
  notifyEngine().loadState().then((st) => { notifyPrefsCache = st.prefs; }).catch(() => {});
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', (e) => {
      if (e.data?.type === 'tvtracker-notify') handleNotifyAction(e.data);
    });
  }
  if (notifyPermission() === 'granted') {
    notifyEngine().loadState().then((st) => registerBackgroundCheck(st.prefs.enabled)).catch(() => {});
  }
  // Scheda lasciata aperta: un giro ogni ora (a cavallo della mezzanotte).
  setInterval(requestNotifyCheck, 3600000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') requestNotifyCheck(); });
};

// ==================== [8] VISTA LISTA ====================
// [v16] Un solo punto di lettura del campo "visioni" (show.progress), che e'
// testo libero: "3", "0", "0.5", "0,75", oppure assente (= vista una volta).
// null vuol dire "non indicato", 0 "da vedere".
const viewsOf = (show) => {
  if (!show || show.progress === undefined || show.progress === null || show.progress === '') return null;
  const v = parseFloat(String(show.progress).replace(',', '.'));
  return Number.isFinite(v) && v >= 0 ? v : null;
};

// "Visto: 0.50 volte" diventa "Visto al 50%", "Visto: 1 volte" diventa
// "Visto 1 volta", e i decimali escono con la virgola come il resto dell'app.
const formatViews = (v) => {
  if (!(v > 0)) return '';
  if (v < 1) return `al ${Math.round(v * 100)}%`;
  const n = v.toLocaleString('it-IT', { maximumFractionDigits: 2 });
  return `${n} ${v === 1 ? 'volta' : 'volte'}`;
};

const getShowMeta = (show) => {
  const d = showDetailsCache.get(show.title);
  const views = viewsOf(show);
  return {
    rating: ratingOf(show.title)?.average ?? null,
    seasons: show.seasons_count ?? d?.number_of_seasons ?? null,
    year: d?.first_air_date && /^\d{4}/.test(d.first_air_date) ? parseInt(d.first_air_date.slice(0, 4)) : null,
    genreNames: d?.genre_names || [],
    tags: Array.isArray(show.tags) ? show.tags : [],
    views,
  };
};

// Tutti i tag in uso, ordinati. Serve al filtro della vista lista e al
// suggerimento nella modale di modifica.
const allTags = () => {
  const set = new Set();
  for (const cat of data) for (const show of cat.shows) (show.tags || []).forEach(t => set.add(t));
  return [...set].sort((a, b) => a.localeCompare(b, 'it'));
};

// I tag arrivano da un campo di testo libero: si normalizzano una volta sola,
// qui, invece che in tre punti diversi.
const parseTagsInput = (raw) => {
  const seen = new Set();
  const out = [];
  for (const piece of String(raw || '').split(',')) {
    const t = piece.trim().replace(/\s+/g, ' ');
    if (!t) continue;
    const k = t.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(t.slice(0, 32));
  }
  return out.slice(0, 12);
};

// [2] Filtri vista lista: genere/anno/voto minimo, calcolati sulle serie note
const renderListFilters = () => {
  const container = document.getElementById('listFiltersContainer');
  if (!container) return;
  if (viewMode !== 'list') { container.innerHTML = ''; return; }
  const genresSet = new Set();
  const yearsSet = new Set();
  for (const cat of data) {
    for (const show of cat.shows) {
      const meta = getShowMeta(show);
      if (meta.year) yearsSet.add(meta.year);
      meta.genreNames.forEach(g => genresSet.add(g));
    }
  }
  const genres = [...genresSet].sort((a, b) => a.localeCompare(b));
  const years = [...yearsSet].sort((a, b) => b - a);
  const tags = allTags();
  const hasActiveFilters = listFilters.genre || listFilters.year || listFilters.minRating || listFilters.tag;
  container.innerHTML = `<div class="list-filters">
    <div class="list-filter-group"><label>Genere</label><select id="filterGenre"><option value="">Tutti</option>${genres.map(g => `<option value="${escapeHtml(g)}" ${listFilters.genre === g ? 'selected' : ''}>${escapeHtml(g)}</option>`).join('')}</select></div>
    <div class="list-filter-group"><label>Anno</label><select id="filterYear"><option value="">Tutti</option>${years.map(y => `<option value="${y}" ${String(listFilters.year) === String(y) ? 'selected' : ''}>${y}</option>`).join('')}</select></div>
    <div class="list-filter-group"><label>Voto minimo</label><select id="filterMinRating">
      <option value="0" ${listFilters.minRating === 0 ? 'selected' : ''}>Tutti</option>
      <option value="6" ${listFilters.minRating === 6 ? 'selected' : ''}>6+</option>
      <option value="7" ${listFilters.minRating === 7 ? 'selected' : ''}>7+</option>
      <option value="8" ${listFilters.minRating === 8 ? 'selected' : ''}>8+</option>
      <option value="9" ${listFilters.minRating === 9 ? 'selected' : ''}>9+</option>
    </select></div>
    ${tags.length ? `<div class="list-filter-group"><label>Tag</label><select id="filterTag"><option value="">Tutti</option>${tags.map(t => `<option value="${escapeHtml(t)}" ${listFilters.tag === t ? 'selected' : ''}>${escapeHtml(t)}</option>`).join('')}</select></div>` : ''}
    ${hasActiveFilters ? `<button class="list-filter-reset" id="filterReset"><i class="fas fa-times"></i> Reset filtri</button>` : ''}
  </div>`;
  container.querySelector('#filterGenre').onchange = (e) => { listFilters.genre = e.target.value; render(); };
  container.querySelector('#filterYear').onchange = (e) => { listFilters.year = e.target.value; render(); };
  container.querySelector('#filterMinRating').onchange = (e) => { listFilters.minRating = parseFloat(e.target.value); render(); };
  const tagSelect = container.querySelector('#filterTag');
  if (tagSelect) tagSelect.onchange = (e) => { listFilters.tag = e.target.value; render(); };
  const resetBtn = container.querySelector('#filterReset');
  if (resetBtn) resetBtn.onclick = () => { listFilters = { genre: '', year: '', minRating: 0, tag: '' }; render(); };
};

// [voti] soglie: >=8 verde, 6-7.9 ambra, 3.1-5.9 rosso, <=3.0 rosso scuro
const ratingTier = (v) => v <= 3 ? 'awful' : (v >= 8 ? 'good' : (v >= 6 ? 'mid' : 'bad'));

const TABLE_COLS = [
  { key: 'title',   label: 'Titolo' },
  { key: 'rating',  label: 'Voto' },
  { key: 'seasons', label: 'Stagioni' },
  { key: 'year',    label: 'Anno' },
  { key: 'views',   label: 'Visioni' },
];

const buildShowsTable = (cat, catIdx, legendTitles) => {
  const wrap = document.createElement('div');
  wrap.className = 'shows-table-wrap';
  let rows = cat.shows.map((show, i) => ({ show, i, ...getShowMeta(show) }));
  // [2] applica i filtri attivi della vista lista
  if (listFilters.genre) rows = rows.filter(r => r.genreNames.includes(listFilters.genre));
  if (listFilters.year) rows = rows.filter(r => String(r.year) === String(listFilters.year));
  if (listFilters.minRating) rows = rows.filter(r => (r.rating ?? 0) >= listFilters.minRating);
  if (listFilters.tag) rows = rows.filter(r => r.tags.includes(listFilters.tag));
  if (sortState.key !== 'manual') {
    const k = sortState.key;
    rows.sort((a, b) => {
      const va = k === 'title' ? a.show.title.toLowerCase() : a[k];
      const vb = k === 'title' ? b.show.title.toLowerCase() : b[k];
      if (va === null || va === undefined) return 1;
      if (vb === null || vb === undefined) return -1;
      if (va < vb) return -sortState.dir;
      if (va > vb) return sortState.dir;
      return 0;
    });
  }
  if (!rows.length) {
    wrap.innerHTML = `<div class="empty-msg"><i class="fas fa-filter"></i> Nessuna serie corrisponde ai filtri selezionati.</div>`;
    return wrap;
  }
  const arrow = (k) => sortState.key === k ? (sortState.dir === 1 ? ' ▲' : ' ▼') : '';
  const headCells = TABLE_COLS.map(c => `<th data-sort="${c.key}" class="${sortState.key === c.key ? 'sorted' : ''}">${c.label}${arrow(c.key)}</th>`).join('');
  const bulkHeadCell = bulkMode ? `<th style="width:36px"></th>` : '';
  const bodyRows = rows.map((r, pos) => `<tr class="show-row" data-show-idx="${r.i}" data-title="${escapeHtml(r.show.title)}" data-genres="${escapeHtml((showDetailsCache.get(r.show.title)?.genre_names || []).join('|').toLowerCase())}"${r.tags.length ? ` data-tags="${escapeHtml(r.tags.join('|').toLowerCase())}"` : ''}>
    ${bulkMode ? `<td><input type="checkbox" class="bulk-row-checkbox" name="bulk-select" data-title="${escapeHtml(r.show.title)}" ${selectedShows.has(r.show.title) ? 'checked' : ''}></td>` : ''}
    <td class="col-idx">${legendTitles.has(r.show.title) ? '<i class="fas fa-crown legend-crown" aria-hidden="true"></i> ' : ''}${pos + 1}</td>
    <td class="show-title">${escapeHtml(r.show.title)}${r.tags.length ? `<div class="show-tags-inline">${r.tags.map(t => `<span class="show-tag">${escapeHtml(t)}</span>`).join('')}</div>` : ''}</td>
    <td>${r.rating != null ? `<span class="tbl-rating ${ratingTier(r.rating)}">${r.rating.toFixed(1)}</span>` : '<span style="color:var(--text-muted)">—</span>'}</td>
    <td>${r.seasons ?? '—'}</td>
    <td>${r.year ?? '—'}</td>
    <td>${r.views != null ? r.views.toLocaleString('it-IT') : '—'}</td>
    <td class="col-actions">
      <button data-act="details" title="Dettagli"><i class="fas fa-info-circle"></i></button>
      <button data-act="rate" title="Vota"><i class="fas fa-star"></i></button>
      <button data-act="share" title="Condividi"><i class="fas fa-share-nodes"></i></button>
      <button data-act="edit" title="Modifica"><i class="fas fa-edit"></i></button>
      <button data-act="del" title="Elimina"><i class="fas fa-trash"></i></button>
    </td></tr>`).join('');
  wrap.innerHTML = `<table class="shows-table"><thead><tr>${bulkHeadCell}<th class="col-idx">#</th>${headCells}<th class="col-actions"></th></tr></thead><tbody>${bodyRows}</tbody></table>`;

  wrap.querySelectorAll('th[data-sort]').forEach(th => {
    th.onclick = () => {
      const k = th.dataset.sort;
      if (sortState.key === k) {
        if (sortState.dir === 1) sortState.dir = -1;
        else { sortState.key = 'manual'; sortState.dir = 1; } // terzo click = ordine manuale
      } else { sortState.key = k; sortState.dir = 1; }
      render();
    };
  });
  wrap.querySelectorAll('.bulk-row-checkbox').forEach(cb => {
    cb.onclick = (e) => e.stopPropagation();
    cb.onchange = () => toggleShowSelection(cb.dataset.title);
  });
  wrap.querySelectorAll('tr.show-row').forEach(tr => {
    const sIdx = parseInt(tr.dataset.showIdx);
    // FIX CLICK: prima si apriva la scheda solo cliccando esattamente sul testo
    // del titolo; ora risponde tutta la riga (i bottoni azione e la checkbox
    // hanno già il loro stopPropagation, quindi restano azioni separate).
    tr.onclick = () => openShowDetails(cat.shows[sIdx].title);
    // [A11Y] stesso discorso della griglia, per la vista lista
    tr.tabIndex = 0;
    tr.onkeydown = (e) => {
      if (e.target !== tr) return;
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      openShowDetails(cat.shows[sIdx].title);
    };
    tr.querySelectorAll('[data-act]').forEach(btn => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        const s = cat.shows[sIdx];
        if (!s) return;
        switch (btn.dataset.act) {
          case 'details': openShowDetails(s.title); break;
          case 'rate':    openRatingModal(s.title, s.poster); break;
          case 'share':   shareShowCard(s.title); break;
          case 'edit':    openEditModal(catIdx, sIdx); break;
          case 'del':     deleteShow(catIdx, sIdx); break; // [UNDO] niente conferma: si annulla dal toast
        }
      };
    });
  });
  return wrap;
};

const setupViewToggle = () => {
  const tg = document.getElementById('viewToggle');
  if (!tg) return;
  const sync = () => tg.querySelectorAll('button').forEach(b => b.classList.toggle('active', b.dataset.view === viewMode));
  sync();
  tg.querySelectorAll('button').forEach(b => {
    b.onclick = async () => {
      if (viewMode === b.dataset.view) return;
      viewMode = b.dataset.view;
      localStorage.setItem('tvtracker-view', viewMode);
      if (viewMode === 'grid') sortState = { key: 'manual', dir: 1 };
      sync();
      await render();
    };
  });
};

// ==================== [5] RACCOMANDAZIONI ====================
const buildTasteProfile = () => {
  const vec = {};
  for (const title of ratedTitles()) {
    const entry = ratingsData[title];
    const d = showDetailsCache.get(title);
    if (!d?.genre_ids?.length) continue;
    const w = entry.average - 5; // sotto il 5 il genere viene penalizzato
    for (const g of d.genre_ids) vec[String(g)] = (vec[String(g)] || 0) + w;
  }
  return vec;
};

const cosineSim = (a, b) => {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  let dot = 0, na = 0, nb = 0;
  for (const k of keys) { const x = a[k] || 0, y = b[k] || 0; dot += x * y; na += x * x; nb += y * y; }
  return (na && nb) ? dot / Math.sqrt(na * nb) : 0;
};

const GENRE_NAMES_BY_ID = {};
const rememberGenreNames = () => {
  for (const d of showDetailsCache.values()) {
    if (!d?.genre_ids) continue;
    d.genre_ids.forEach((id, i) => { if (d.genre_names?.[i]) GENRE_NAMES_BY_ID[String(id)] = d.genre_names[i]; });
  }
};

const RECS_CACHE_TTL = 24 * 60 * 60 * 1000;
const fetchRecommendations = async ({ forceNetwork = false } = {}) => {
  rememberGenreNames();
  const profile = buildTasteProfile();
  const topGenres = Object.entries(profile).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([g]) => g);
  if (!topGenres.length) return { items: [], genres: [] };

  const owned = new Set();
  for (const cat of data) for (const s of cat.shows) owned.add(s.title.trim().toLowerCase());

  // [v17 PERF] Due richieste discover in serie a OGNI apertura del sito, in
  // gara con quelle dei dettagli per la stessa banda. Il risultato dipende solo
  // dai generi preferiti e dalle serie gia' in libreria: se nessuno dei due e'
  // cambiato, la lista di ieri e' ancora giusta. "Aggiorna" la ricalcola.
  const recsSig = hashString(`${topGenres.join(',')}|${[...owned].sort().join('|')}`);
  if (!forceNetwork) {
    try {
      const stored = JSON.parse(localStorage.getItem(scopedKey('recs')) || 'null');
      if (stored?.sig === recsSig && Date.now() - (stored.ts || 0) < RECS_CACHE_TTL && Array.isArray(stored.items)) {
        return { items: stored.items, genres: stored.genres || [] };
      }
    } catch (e) { /* voce corrotta: si ricalcola */ }
  }

  const pages = [1, 2];
  const results = [];
  for (const page of pages) {
    const url = `https://api.themoviedb.org/3/discover/tv?api_key=${TMDB_API_KEY}&language=it-IT&sort_by=vote_average.desc&vote_count.gte=300&with_genres=${topGenres.join(',')}&page=${page}`;
    const res = await fetch(url);
    if (!res.ok) break;
    const j = await res.json();
    results.push(...(j.results || []));
  }

  // Due pagine di discover ordinate per voto: quando due serie hanno lo stesso
  // punteggio TMDB non garantisce l'ordine fra una richiesta e l'altra, e la
  // stessa serie puo' comparire in fondo alla pagina 1 e in cima alla 2.
  const seenIds = new Set();
  const scored = results
    .filter(r => r.id != null && !seenIds.has(r.id) && seenIds.add(r.id))
    .filter(r => r.name && !owned.has(r.name.trim().toLowerCase()))
    .map(r => {
      const cv = {};
      (r.genre_ids || []).forEach(g => { cv[String(g)] = 1; });
      return { ...r, sim: cosineSim(profile, cv) };
    })
    .filter(r => r.sim > 0)
    .sort((a, b) => (b.sim - a.sim) || (b.vote_average - a.vote_average))
    .slice(0, 12);

  const out = { items: scored, genres: topGenres.map(g => GENRE_NAMES_BY_ID[g] || `#${g}`) };
  // Si salva solo una risposta piena: una lista vuota per un errore di rete non
  // deve restare in cache un giorno intero. Solo i campi che servono alla card.
  if (results.length) {
    try {
      const slim = out.items.map(({ id, name, poster_path, first_air_date, vote_average, sim }) => ({ id, name, poster_path, first_air_date, vote_average, sim }));
      localStorage.setItem(scopedKey('recs'), JSON.stringify({ sig: recsSig, ts: Date.now(), items: slim, genres: out.genres }));
    } catch (e) { /* spazio pieno: pazienza, si ricalcola la prossima volta */ }
  }
  return out;
};

const addRecommendedShow = async (title, posterPath, tmdbId) => {
  // [v23] Per tipo: prima la lista d'attesa, poi "in futuro".
  let targetIdx = data.findIndex(c => categoryTypeOf(c) === 'todo');
  if (targetIdx === -1) targetIdx = data.findIndex(c => categoryTypeOf(c) === 'future');
  if (targetIdx === -1) targetIdx = 0;
  if (targetIdx < 0 || !data[targetIdx]) { showError('Crea prima una categoria.'); return; }
  data[targetIdx].shows.push({
    title,
    progress: '0',
    poster: posterPath ? TMDB_IMG + posterPath : undefined,
    tmdbId, // [PERF] già noto dal motore di raccomandazione, niente ricerca testuale futura
    addedAt: new Date().toISOString()
  });
  saveData();
  recsCache = null; // il profilo cambia, ricalcoliamo alla prossima apertura
  await render();
};

const renderRecommendations = async (force = false) => {
  const c = document.getElementById('recommendationsContainer');
  if (!c) return;
  const header = (extra = '') => `<div class="recs-header"><i class="fas fa-wand-magic-sparkles" aria-hidden="true"></i><h2 class="recs-title" id="recsTitle">TI POTREBBE PIACERE</h2>${extra}</div>`;
  const ratedCount = ratedTitles().length;

  if (ratedCount < 3) {
    c.innerHTML = `<section class="recs-section" aria-labelledby="recsTitle">${header()}<div class="recs-empty">Vota almeno 3 serie per attivare i consigli — al momento ne hai valutate <strong>${ratedCount}</strong>.</div></section>`;
    return;
  }

  if (recsLoading) return;
  if (!recsCache || force) {
    recsLoading = true;
    c.innerHTML = `<section class="recs-section" aria-labelledby="recsTitle">${header()}<div class="recs-empty"><i class="fas fa-circle-notch fa-spin"></i> Calcolo dei consigli in base ai tuoi voti...</div></section>`;
    try { recsCache = await fetchRecommendations({ forceNetwork: force }); }
    catch (e) { console.error('Errore raccomandazioni:', e); recsCache = { items: [], genres: [] }; }
    finally { recsLoading = false; }
  }

  const refreshBtn = `<button class="recs-refresh" id="recsRefresh"><i class="fas fa-rotate"></i> Aggiorna</button>`;
  if (!recsCache.items.length) {
    c.innerHTML = `<section class="recs-section" aria-labelledby="recsTitle">${header(refreshBtn)}<div class="recs-empty">Nessun consiglio disponibile. Vota qualche altra serie con voti alti per definire meglio il tuo profilo.</div></section>`;
  } else {
    const cards = recsCache.items.map(r => {
      const poster = r.poster_path ? TMDB_IMG + r.poster_path : PLACEHOLDER_IMG;
      const year = r.first_air_date ? r.first_air_date.slice(0, 4) : '—';
      const match = Math.round(Math.max(0, Math.min(1, r.sim)) * 100);
      return `<div class="rec-card">
        <div class="rec-poster-wrap">
          <img src="${poster}" alt="${escapeHtml(r.name)}" loading="lazy">
          <div class="rec-match">${match}% match</div>
          <div class="rec-tmdb"><i class="fas fa-star"></i>${(r.vote_average || 0).toFixed(1)}</div>
        </div>
        <div class="rec-body">
          <div class="rec-name">${escapeHtml(r.name)}</div>
          <div class="rec-year">${year}</div>
          <button class="rec-add" data-title="${escapeHtml(r.name)}" data-poster="${r.poster_path || ''}" data-id="${r.id}"><i class="fas fa-plus"></i> Aggiungi</button>
        </div>
      </div>`;
    }).join('');
    const basis = recsCache.genres.length ? `<div class="recs-basis">In base ai tuoi generi preferiti: ${recsCache.genres.map(escapeHtml).join(' · ')} — ${ratedCount} serie valutate</div>` : '';
    c.innerHTML = `<section class="recs-section" aria-labelledby="recsTitle">${header(refreshBtn)}${basis}<div class="recs-row">${cards}</div></section>`;
    c.querySelectorAll('.rec-add').forEach(btn => {
      btn.onclick = async () => {
        btn.className = 'rec-add added';
        btn.innerHTML = '<i class="fas fa-check"></i> Aggiunta';
        await addRecommendedShow(btn.dataset.title, btn.dataset.poster || null, btn.dataset.id ? parseInt(btn.dataset.id, 10) : undefined);
      };
    });
  }
  const rb = document.getElementById('recsRefresh');
  if (rb) rb.onclick = () => renderRecommendations(true);
};

// [v23] Che cosa fa ogni tipo, detto con le parole di chi usa l'app.
const CATEGORY_TYPE_META = {
  watching: { label: 'In corso', icon: 'fa-play', hint: 'Riprendi da qui, diario, notifiche degli episodi' },
  todo:     { label: 'Lista d\'attesa', icon: 'fa-bookmark', hint: 'Qui finiscono i consigli aggiunti' },
  future:   { label: 'Da vedere in futuro', icon: 'fa-hourglass-half', hint: 'Serie che devono ancora uscire' },
  custom:   { label: 'Serie viste', icon: 'fa-folder', hint: 'Numerate nella libreria' },
};
const setCategoryType = async (catIdx, type) => {
  const cat = data[catIdx];
  if (!cat || !CATEGORY_TYPES.includes(type)) return;
  const before = categoryTypeOf(cat);
  cat.type = type;
  cat.typeChosen = true;
  saveData();
  await render();
  if (before !== type) showToast(`"${cat.name}" ora è di tipo "${CATEGORY_TYPE_META[type].label}".`, 'success');
};
const buildCategoryTypeMenu = (catIdx) => {
  const current = categoryTypeOf(data[catIdx]);
  return [
    { type: 'note', label: 'Che cosa contiene questa categoria?' },
    ...CATEGORY_TYPES.map(t => ({
      label: CATEGORY_TYPE_META[t].label, hint: CATEGORY_TYPE_META[t].hint,
      checked: t === current, onSelect: () => setCategoryType(catIdx, t),
    })),
  ];
};

// Voci del menu ⋮ di una card. Costruite alla richiesta e non ad ogni render:
// con N serie e M categorie il vecchio sottomenu "Sposta in..." creava N×M
// pulsanti invisibili ad ogni singolo disegno della griglia.
const buildCardMenuItems = (catIdx, showIdx, show) => {
  const moveTargets = data
    .map((c, i) => ({ c, i }))
    .filter(({ i }) => i !== catIdx)
    .map(({ c, i }) => ({
      icon: 'fa-arrow-right',
      label: c.name,
      onSelect: () => moveShow(catIdx, showIdx, i),
    }));
  return [
    { icon: 'fa-info-circle',  label: 'Dettagli',  onSelect: () => openShowDetails(show.title) },
    { icon: 'fa-edit',         label: 'Modifica',  onSelect: () => openEditModal(catIdx, showIdx) },
    { icon: 'fa-link',         label: 'Serie sbagliata?', onSelect: () => openMatchModal(show.title) },
    { icon: 'fa-star',         label: 'Vota',      onSelect: () => openRatingModal(show.title, show.poster) },
    { icon: 'fa-share-nodes',  label: 'Condividi', onSelect: () => shareShowCard(show.title) },
    { icon: 'fa-code-compare', label: compareSelection.includes(show.id) ? 'Togli dal confronto' : 'Confronta', onSelect: () => toggleCompare(show.id) },
    moveTargets.length
      ? { type: 'submenu', icon: 'fa-folder-open', label: 'Sposta in...', items: moveTargets }
      : { type: 'note', label: 'Nessun\'altra categoria in cui spostarla' },
    { type: 'separator' },
    { icon: 'fa-trash', label: 'Elimina', danger: true, onSelect: () => deleteShow(catIdx, showIdx) },
  ];
};

// ==================== RENDER ====================
// ============================================================
// PRESENTAZIONE: MOSAICO, ALONI, ENTRATA SCAGLIONATA
//
// Tutto quello che sta in questo blocco è decorativo. È scritto in modo che ogni
// singolo pezzo possa fallire senza portarsi dietro nient'altro: se
// IntersectionObserver non c'è le card compaiono subito, se il canvas non è
// leggibile l'alone resta rosso, se non ci sono locandine il mosaico non parte.
// ============================================================

// Va letta ogni volta e non salvata in una costante: la preferenza si può
// cambiare a sistema mentre la pagina è aperta.
const prefersReducedMotion = () => {
  try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; }
  catch (e) { return false; }
};

// ---------- Colore dominante della locandina ----------
// Serve per l'alone colorato in hover. La lettura passa da un <img> separato con
// crossOrigin="anonymous": se il CDN non manda gli header CORS quel caricamento
// fallisce, ma la locandina VISIBILE (che non ha crossOrigin) resta intatta.
// Non si tocca mai l'immagine che l'utente vede.
const POSTER_COLOR_KEY = 'tvtracker-poster-colors';
const POSTER_COLOR_MAX = 400;
let posterColors = {};        // url -> "r, g, b"
let posterColorOff = false;   // interruttore generale, vedi sotto
// [CORS] Il CDN di TMDB manda Access-Control-Allow-Origin solo quando la
// richiesta porta l'header Origin. Il <img> della card non lo manda (non ha
// crossorigin: aggiungerglielo farebbe sparire la locandina se l'header manca
// davvero), quindi il CDN memorizza la variante SENZA header; la richiesta in
// modalita' CORS dell'estrazione colore se la ritrova davanti e viene bloccata.
// Al primo fallimento si riprova una volta sola con una query diversa, che salta
// quella voce di cache. Se fallisce anche quella il problema e' a monte.
let posterColorBust = false;
let posterColorFails = 0;
let posterColorSaveTimer = null;

const hydratePosterColors = () => {
  try {
    const raw = localStorage.getItem(POSTER_COLOR_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    if (parsed && typeof parsed === 'object') posterColors = parsed;
  } catch (e) { posterColors = {}; }
};

const persistPosterColors = () => {
  try {
    let entries = Object.entries(posterColors);
    // Le chiavi degli oggetti mantengono l'ordine di inserimento: tagliando in
    // testa si buttano le locandine più vecchie, che sono anche quelle di serie
    // probabilmente non più in libreria.
    if (entries.length > POSTER_COLOR_MAX) entries = entries.slice(-POSTER_COLOR_MAX);
    posterColors = Object.fromEntries(entries);
    localStorage.setItem(POSTER_COLOR_KEY, JSON.stringify(posterColors));
  } catch (e) { /* quota piena: l'alone è decorativo, si può perdere */ }
};

const schedulePosterColorSave = () => {
  clearTimeout(posterColorSaveTimer);
  posterColorSaveTimer = setTimeout(persistPosterColors, 1200);
};

const rgbToHsl = (r, g, b) => {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h;
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
  else if (max === g) h = ((b - r) / d + 2) / 6;
  else h = ((r - g) / d + 4) / 6;
  return [h, s, l];
};

const hslToRgb = (h, s, l) => {
  if (s === 0) { const v = Math.round(l * 255); return [v, v, v]; }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const channel = (t) => {
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  return [channel(h + 1 / 3), channel(h), channel(h - 1 / 3)].map(v => Math.round(v * 255));
};

// La media di una locandina tende sempre al fango: molte locandine sono scure e
// desaturate. Qui la tinta si tiene e si spingono saturazione e luminosità a un
// minimo, altrimenti l'alone sarebbe un grigio indistinguibile dall'ombra.
const vividify = ([r, g, b]) => {
  const [h, s, l] = rgbToHsl(r, g, b);
  return hslToRgb(h, Math.min(1, Math.max(s, 0.58)), Math.min(0.68, Math.max(l, 0.52)));
};

const extractPosterColor = (url) => new Promise((resolve) => {
  let settled = false;
  const finish = (v) => { if (!settled) { settled = true; resolve(v); } };
  let img;
  try { img = new Image(); } catch (e) { finish(null); return; }
  img.crossOrigin = 'anonymous';
  img.onerror = () => finish(null);
  img.onload = () => {
    try {
      // 12x18 mantiene il rapporto 2:3 del poster ed è abbastanza per una media:
      // leggere la locandina a piena risoluzione costerebbe ~150.000 pixel per card.
      const W = 12, H = 18;
      const canvas = document.createElement('canvas');
      canvas.width = W; canvas.height = H;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) { finish(null); return; }
      ctx.drawImage(img, 0, 0, W, H);
      // getImageData su un canvas "contaminato" da un'immagine senza CORS lancia
      // SecurityError: è il caso che gestisce il catch qui sotto.
      const px = ctx.getImageData(0, 0, W, H).data;
      let wr = 0, wg = 0, wb = 0, total = 0;
      for (let i = 0; i < px.length; i += 4) {
        if (px[i + 3] < 200) continue;
        const r = px[i], g = px[i + 1], b = px[i + 2];
        const max = Math.max(r, g, b), min = Math.min(r, g, b);
        const sat = max === 0 ? 0 : (max - min) / max;
        const lum = max / 255;
        // I pixel quasi neri e quasi bianchi (bordi, scritte, cieli) non dicono
        // nulla sull'identità cromatica della locandina: pesano quasi zero.
        const inRange = lum > 0.16 && lum < 0.94 ? 1 : 0.04;
        const weight = sat * sat * inRange + 0.015;
        wr += r * weight; wg += g * weight; wb += b * weight; total += weight;
      }
      if (!total) { finish(null); return; }
      finish(vividify([wr / total, wg / total, wb / total].map(v => Math.round(v))));
    } catch (e) {
      finish(null); // canvas contaminato, o niente supporto canvas
    }
  };
  // Se il caricamento resta appeso non si tiene occupato uno slot della coda.
  setTimeout(() => finish(null), 8000);
  img.src = posterColorBust ? url + (url.includes('?') ? '&' : '?') + 'tvt=1' : url;
});

// Al massimo due decodifiche in parallelo: con 150 card in libreria, lanciarle
// tutte insieme bloccherebbe il thread principale allo scroll.
let paletteActive = 0;
const paletteQueue = [];
const pumpPaletteQueue = () => {
  while (paletteActive < 2 && paletteQueue.length) {
    const job = paletteQueue.shift();
    paletteActive++;
    extractPosterColor(job.url).then((rgb) => {
      paletteActive--;
      job.done(rgb);
      pumpPaletteQueue();
    });
  }
};

const applyPosterGlow = (el, retried = false) => {
  const url = el?.dataset?.posterUrl;
  if (!url) return;
  const cached = posterColors[url];
  if (cached) { el.style.setProperty('--card-glow', cached); return; }
  if (posterColorOff) return;
  paletteQueue.push({
    url,
    done: (rgb) => {
      if (!rgb) {
        // Un solo tentativo con la query anti-cache, vedi posterColorBust.
        if (!posterColorBust && !retried) {
          posterColorBust = true;
          applyPosterGlow(el, true);
          return;
        }
        // Tre fallimenti consecutivi significano quasi sempre una cosa sola: su
        // questo dominio il canvas non è leggibile. Continuare vorrebbe dire
        // scaricare ogni locandina una seconda volta per niente, quindi si
        // spegne la funzione per il resto della sessione e si tiene il rosso.
        if (++posterColorFails >= 3) {
          posterColorOff = true;
          paletteQueue.length = 0;
          // Un messaggio solo, invece di lasciare in console decine di errori
          // di rete senza spiegazione.
          console.info('TVTRACKER: colore dominante delle locandine disattivato — il CDN di TMDB non espone gli header CORS. Le card usano il rosso di accento. Nessun altro effetto sull\'app.');
        }
        return;
      }
      posterColorFails = 0;
      const value = rgb.join(', ');
      posterColors[url] = value;
      schedulePosterColorSave();
      // L'elemento può nel frattempo essere stato sostituito da un nuovo render:
      // in quel caso non importa, la card nuova legge il valore dalla cache
      // appena riempita e lo applica subito.
      el.style.setProperty('--card-glow', value);
    }
  });
  pumpPaletteQueue();
};

// ---------- Anello del voto ----------
const countUpTo = (el, target, duration) => {
  const start = performance.now();
  const step = (now) => {
    const t = Math.min(1, (now - start) / duration);
    // Stessa forma della curva con cui si riempie l'arco: numero e cerchio
    // arrivano al valore finale insieme.
    const eased = 1 - Math.pow(1 - t, 3);
    el.textContent = (target * eased).toFixed(1);
    if (t < 1) requestAnimationFrame(step);
    else el.textContent = target.toFixed(1);
  };
  requestAnimationFrame(step);
};

// L'anello viene disegnato con stroke-dasharray="0 100" e il voto a 0.0: qui si
// scrive il valore vero. Il riempimento dell'arco è già una transizione CSS
// (.ring-fg ha transition: stroke-dasharray 0.7s), basta scriverlo in un frame
// successivo perché parta invece di applicarsi di scatto.
const settleRatingRing = (ring, animate) => {
  if (!ring || ring.dataset.ringDone === '1') return;
  ring.dataset.ringDone = '1';
  const fg = ring.querySelector('.ring-fg');
  const valEl = ring.querySelector('.ring-val');
  const dash = parseFloat(ring.dataset.dash);
  const target = parseFloat(ring.dataset.val);
  if (!fg || !isFinite(dash)) return;
  if (!animate || prefersReducedMotion() || typeof requestAnimationFrame !== 'function') {
    fg.style.strokeDasharray = `${dash} 100`;
    if (valEl && isFinite(target)) valEl.textContent = target.toFixed(1);
    return;
  }
  requestAnimationFrame(() => { fg.style.strokeDasharray = `${dash} 100`; });
  if (valEl && isFinite(target)) countUpTo(valEl, target, 800);
};

// ---------- Entrata scaglionata ----------
// Le card entrano solo quando arrivano davvero a schermo, sfalsate di poche
// decine di millisecondi. L'animazione usa la Web Animations API e non una
// classe CSS perché ogni card ha un ritardo diverso: con il CSS servirebbe una
// regola per indice. Finita l'animazione non resta nessuno stile addosso alla
// card, quindi il transform dell'hover funziona come prima.
const revealedOnce = new Set();
let revealObserver = null;

const finishReveal = (el, animate) => {
  el.removeAttribute('data-reveal');
  el.style.removeProperty('opacity');
  settleRatingRing(el.querySelector?.('.rating-ring'), animate);
  applyPosterGlow(el);
};

const revealElement = (el, indexInBatch) => {
  if (revealObserver) revealObserver.unobserve(el);
  if (el.dataset.revealKey) revealedOnce.add(el.dataset.revealKey);
  if (prefersReducedMotion() || typeof el.animate !== 'function') { finishReveal(el, false); return; }
  let anim;
  try {
    anim = el.animate(
      [{ opacity: 0, transform: 'translateY(22px) scale(0.97)' }, { opacity: 1, transform: 'none' }],
      // fill:'backwards' tiene la card invisibile anche DURANTE il ritardo:
      // senza, lampeggerebbe visibile prima di iniziare a entrare.
      { duration: 560, delay: Math.min(indexInBatch, 11) * 45, easing: 'cubic-bezier(0.16, 1, 0.3, 1)', fill: 'backwards' }
    );
  } catch (e) { finishReveal(el, false); return; }
  // Sia onfinish sia oncancel: se la card viene rimossa a metà animazione non
  // deve poter restare invisibile.
  anim.onfinish = () => finishReveal(el, true);
  anim.oncancel = () => finishReveal(el, false);
};

const ensureRevealObserver = () => {
  if (revealObserver) return revealObserver;
  if (typeof IntersectionObserver !== 'function') return null;
  revealObserver = new IntersectionObserver((entries) => {
    const visible = entries.filter(e => e.isIntersecting);
    // L'ordine di consegna delle entries non è garantito dalla specifica: si
    // riordina per posizione, altrimenti lo sfalsamento sembra casuale.
    visible.sort((a, b) => (a.boundingClientRect.top - b.boundingClientRect.top) || (a.boundingClientRect.left - b.boundingClientRect.left));
    visible.forEach((entry, i) => revealElement(entry.target, i));
  }, { rootMargin: '90px 0px', threshold: 0.01 });
  return revealObserver;
};

const observeReveal = (el, key) => {
  const obs = ensureRevealObserver();
  // Niente IntersectionObserver, oppure card già entrata in questa sessione (un
  // secondo render non deve rianimare tutta la griglia): si mostra e basta.
  if (!obs || revealedOnce.has(key)) { finishReveal(el, false); return; }
  el.dataset.revealKey = key;
  el.dataset.reveal = 'pending';
  obs.observe(el);
};

// Rete di sicurezza: se per qualsiasi motivo l'observer non scatta (categoria
// dentro un contenitore a altezza zero, bug del browser, scheda in background al
// momento sbagliato) dopo qualche secondo si mostra comunque tutto. Meglio
// perdere l'animazione che lasciare una card invisibile.
let revealSafetyTimer = null;
const flushPendingReveals = () => {
  document.querySelectorAll('[data-reveal="pending"]').forEach(el => revealElement(el, 0));
};

// ---------- [v23] Locandina mancante ----------
// Prima, se l'immagine non arrivava, restava il testo alternativo in alto a
// sinistra su un riquadro vuoto. Ora sotto ogni locandina c'e' un segnaposto
// con le iniziali su una tinta ricavata dal titolo (sempre la stessa per la
// stessa serie): resta coperto finche' l'immagine c'e', si vede quando manca o
// non si carica. Il titolo vero e' gia' scritto sotto, nella card.
const TITLE_STOPWORDS = new Set(['the', 'a', 'an', 'il', 'lo', 'la', 'i', 'gli', 'le', 'un', 'uno', 'una', 'of', 'di', 'de', 'del', 'and', 'e']);
const titleInitials = (title) => {
  const words = String(title).replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean);
  const strong = words.filter(w => (w.length > 1 || /\d/.test(w)) && !TITLE_STOPWORDS.has(w.toLowerCase()));
  const pick = (strong.length ? strong : words).slice(0, 2).map(w => w[0]).join('');
  return pick.toUpperCase() || 'TV';
};
const posterFallbackHtml = (title) =>
  `<div class="poster-fallback" aria-hidden="true" style="--ph-h:${parseInt(hashString(String(title)), 16) % 360}"><span>${escapeHtml(titleInitials(title))}</span></div>`;
// Una locandina che non si carica si nasconde e lascia vedere il segnaposto.
document.addEventListener('error', (e) => {
  const img = e.target;
  if (img?.tagName === 'IMG' && img.matches?.('.poster, .legend-poster, .resume-poster')) img.classList.add('is-missing');
}, true);

// ---------- Mosaico dell'intestazione ----------
let heroSignature = '';
const HERO_TILE_PX = 108;

const renderHeroMosaic = () => {
  const art = document.getElementById('heroArt');
  const strip = document.getElementById('heroStrip');
  if (!art || !strip) return;

  const posters = [];
  const seen = new Set();
  for (const cat of data) {
    for (const show of cat.shows) {
      const p = show.poster;
      // Solo http(s), e nessuna virgoletta o parentesi: l'URL finisce dentro una
      // url("...") in CSS, dove un apice chiuso a metà romperebbe la regola.
      if (!p || !/^https?:\/\//i.test(p) || /["'()\\]/.test(p) || seen.has(p)) continue;
      seen.add(p);
      posters.push(p);
      if (posters.length >= 26) break;
    }
    if (posters.length >= 26) break;
  }

  if (!posters.length) {
    art.classList.remove('ready');
    strip.innerHTML = '';
    heroSignature = '';
    return;
  }

  const signature = posters.join('|');
  // doRender gira più volte (scheletro, dati, prefetch): senza questo controllo
  // il mosaico verrebbe ricostruito ogni volta e l'animazione ripartirebbe da capo.
  if (signature === heroSignature) return;
  heroSignature = signature;

  // La striscia va ripetuta un numero PARI di volte: l'animazione la trasla del
  // 50% della propria larghezza, quindi a fine ciclo la seconda metà si trova
  // esattamente dove stava la prima e il ritorno a capo non si vede.
  const barWidth = art.offsetWidth || 1440;
  const setWidth = posters.length * HERO_TILE_PX;
  let reps = 2 * Math.ceil((barWidth * 1.2) / Math.max(setWidth, 1));
  reps = Math.max(2, Math.min(reps, 12));

  const frag = document.createDocumentFragment();
  for (let r = 0; r < reps; r++) {
    for (const url of posters) {
      const tile = document.createElement('span');
      tile.className = 'hero-tile';
      tile.style.backgroundImage = `url("${url}")`;
      frag.appendChild(tile);
    }
  }
  strip.innerHTML = '';
  strip.appendChild(frag);
  art.classList.add('ready');
};

hydratePosterColors();

// Il sottotitolo diceva "Gestisci le tue serie TV con drag & drop": descriveva
// un'interazione invece della libreria. Il conto e' gia' in memoria, non costa
// una sola chiamata di rete.
const updateLibrarySubtitle = () => {
  const el = document.getElementById('librarySubtitle');
  if (!el) return;
  const cats = data.length;
  const shows = countShows(data);
  if (!shows) { el.textContent = themeCopy('emptyLibrary', 'Libreria vuota'); return; }
  const rated = ratedTitles().length;
  // [v21] Tre misure con il numero in evidenza, non una stringa in maiuscolo
  // con i punti in mezzo: il numero e' cio' che si cerca con lo sguardo.
  const parts = [
    [shows, 'serie'],
    [cats, cats === 1 ? 'categoria' : 'categorie'],
  ];
  if (rated) parts.push([rated, rated === 1 ? 'valutata' : 'valutate']);
  // [v22] Separate da uno spazio: senza, il testo letto da uno screen reader
  // (e il textContent) era "3 serie1 categoria1 valutata". Fra elementi flex e
  // grid lo spazio non occupa posto, quindi a schermo non cambia nulla.
  el.innerHTML = parts.map(([n, label]) => `<span class="sub-stat"><b>${n.toLocaleString('it-IT')}</b> ${label}</span>`).join(' ');
};

let lastRenderedDay = '';
// [v23] Form "aggiungi a mano" aperti: restano aperti dopo un ridisegno (chi ne
// aggiunge una di solito ne aggiunge altre). Solo in memoria.
const openAddForms = new Set();
const doRender = async () => {
  await new Promise(r => requestAnimationFrame(r));
  lastRenderedDay = new Date().toDateString();
  const container = document.getElementById('categoriesContainer');
  const legendsContainer = document.getElementById('legendsContainer');
  if (!container) return;

  if (!container.children.length) {
    // [TEMA] gli stili dello scheletro erano scritti a mano qui dentro, con
    // esadecimali scuri fissi: in tema chiaro erano barre nere su fondo crema.
    // Ora sono classi in styles.css che seguono i token del tema.
    container.innerHTML = data.slice(0,3).map(() => `<div class="skeleton-cat"><div class="skeleton-cat-title"></div><div class="skeleton-grid">${Array(5).fill(0).map(()=>`<div class="skeleton-card"><div class="skeleton-poster"></div><div class="skeleton-body"><div class="skeleton-line"></div><div class="skeleton-line short"></div></div></div>`).join('')}</div></div>`).join('');
  }

  // [PERF] non aspettiamo più la rete prima di disegnare: con la cache persistente
  // quasi tutto è già disponibile e il backfill sincrono (dentro prefetchDetails)
  // è già avvenuto a questo punto. Quel che manca (serie mai viste prima) arriva
  // poco dopo e riattiva un secondo render mirato (vedi in fondo alla funzione).
  const detailsPromise = prefetchDetails();

  renderHeroMosaic(); // mosaico di locandine dietro l'intestazione (si ricostruisce solo se cambia la libreria)
  updateLibrarySubtitle();
  refreshActionsBadge();
  renderResume();  // "Riprendi da qui": serie in corso, con avanzamento in un click
  // [2] calendario uscite (con quel che è già in cache)
  renderUpcoming();
  renderListFilters(); // [2] filtri vista lista (genere/anno/voto)
  renderPlatformBar(); // [v24] filtro per piattaforma, con i conteggi aggiornati

  const legendShows = [];
  const legendTitles = new Set();
  for (const cat of data) {
    if (isWatchingCat(cat)) continue;
    for (const show of cat.shows) {
      const seasons = show.seasons_count || 0;
      if (seasons >= 8 && viewsOf(show) !== 0) {
        legendTitles.add(show.title);
        legendShows.push({ ...show, category: cat.name });
      }
    }
  }
  legendShows.sort((a,b) => (b.seasons_count||0) - (a.seasons_count||0));

  if (!legendShows.length) {
    legendsContainer.innerHTML = '';
  } else {
    legendsContainer.innerHTML = `<section class="legends-section" id="legends-section" aria-labelledby="legendsTitle"><div class="legends-header"><div class="crown-row"><div class="crown-line"></div><div class="crown-center"><i class="fas fa-crown crown-icon" aria-hidden="true"></i></div><div class="crown-line right"></div></div><h2 class="legends-title" id="legendsTitle">EPOPEE SERIALI</h2><p class="legends-subtitle">Le grandi serie con 8+ stagioni · ordinate per stagioni</p></div><div class="legends-row" id="legendsRow"></div></section>`;
    const legendsRow = document.getElementById('legendsRow');
    for (const show of legendShows) {
      const card = document.createElement('div');
      card.className = 'legend-card';
      card.dataset.title = show.title;
      const legendGenres = showDetailsCache.get(show.title)?.genre_names;
      if (legendGenres?.length) card.dataset.genres = legendGenres.join('|').toLowerCase();
      if (show.tags?.length) card.dataset.tags = show.tags.join('|').toLowerCase();
      card.onclick = () => openShowDetails(show.title);
      if (show.poster) card.dataset.posterUrl = show.poster;
      observeReveal(card, `legend:${show.title}`);
      card.innerHTML = `<div class="legend-poster-wrap${show.poster ? '' : ' no-poster'}">${posterFallbackHtml(show.title)}${show.poster ? `<img class="legend-poster" src="${escapeHtml(show.poster)}" alt="${escapeHtml(show.title)}" loading="lazy">` : ''}<div class="legend-overlay"></div><div class="legend-seasons-badge"><i class="fas fa-layer-group" style="font-size:9px"></i> ${show.seasons_count} stagioni</div><div class="legend-info"><div class="legend-badge-row"><i class="fas fa-crown legend-crown-mini"></i><span class="legend-label">Epopea</span></div><div class="legend-title">${escapeHtml(show.title)}</div>${viewsOf(show) > 0 ? `<div class="legend-progress">Visto ${escapeHtml(formatViews(viewsOf(show)))}</div>` : ''}</div></div>`;
      legendsRow.appendChild(card);
    }
  }

  if (!data.length) {
    container.innerHTML = `<div class="empty-msg"><i class="fas fa-tv"></i><h3>Nessuna serie TV disponibile</h3><p>Aggiungi delle serie o importa un backup</p></div>`;
    renderCategoryNav(legendShows);
    return;
  }

  container.innerHTML = '';
  let globalCounter = 1;
  const today = new Date(); today.setHours(0,0,0,0);

  for (let catIdx = 0; catIdx < data.length; catIdx++) {
    const cat = data[catIdx];
    const numbered = isNumberedCat(cat);
    const isCollapsed = collapsedCategories.has(cat.name);
    const catDiv = document.createElement('div');
    catDiv.className = 'category' + (isCollapsed ? ' collapsed' : '');
    catDiv.dataset.catIdx = catIdx;
    catDiv.id = `category-${catIdx}`;
    const headerDiv = document.createElement('div');
    headerDiv.className = 'category-header';
    // [A11Y] Il nome della categoria e' un heading (era un <div>) e il comando
    // che apre/chiude e' un <button> (era un listener di click su un div: da
    // tastiera la categoria non si poteva ne' aprire ne' chiudere).
    // I pulsanti delle azioni restano FUORI dal button: annidarli sarebbe HTML
    // non valido e il click risalirebbe sul comando sbagliato.
    const bodyId = `category-body-${catIdx}`;
    const titleDiv = document.createElement('h2');
    titleDiv.className = 'category-title';
    titleDiv.innerHTML = `<button type="button" class="category-toggle" aria-expanded="${!isCollapsed}" aria-controls="${bodyId}"><span class="category-label">${escapeHtml(cat.name)}</span><span class="category-count">${cat.shows.length}<span class="sr-only"> serie</span></span><i class="fas fa-chevron-down category-collapse-icon" aria-hidden="true"></i></button>`;
    const toggleBtn = titleDiv.querySelector('.category-toggle');
    const actionsDiv = document.createElement('div');
    actionsDiv.className = 'category-actions';
    const dragHandleBtn = document.createElement('span');
    dragHandleBtn.className = 'drag-handle-cat';
    dragHandleBtn.innerHTML = '<i class="fas fa-grip-lines"></i>';
    dragHandleBtn.title = 'Trascina per riordinare';
    dragHandleBtn.setAttribute('role', 'img');
    dragHandleBtn.setAttribute('aria-label', 'Trascina per riordinare la categoria');
    // [v23] Tipo della categoria: scelto qui, non piu' dedotto dal nome.
    const typeBtn = document.createElement('button');
    typeBtn.type = 'button';
    typeBtn.className = 'category-action-btn cat-type-btn';
    typeBtn.innerHTML = `<i class="fas ${CATEGORY_TYPE_META[categoryTypeOf(cat)].icon}" aria-hidden="true"></i>`;
    typeBtn.title = `Tipo: ${CATEGORY_TYPE_META[categoryTypeOf(cat)].label}`;
    typeBtn.setAttribute('aria-label', `Tipo della categoria ${cat.name}: ${CATEGORY_TYPE_META[categoryTypeOf(cat)].label}. Cambia`);
    typeBtn.setAttribute('aria-haspopup', 'menu');
    typeBtn.setAttribute('aria-expanded', 'false');
    typeBtn.onclick = (e) => { e.stopPropagation(); openFloatingMenu(typeBtn, buildCategoryTypeMenu(catIdx)); };
    const deleteCatBtn = document.createElement('button');
    deleteCatBtn.className = 'category-action-btn delete-cat-btn';
    deleteCatBtn.innerHTML = '<i class="fas fa-trash"></i>';
    deleteCatBtn.title = 'Elimina categoria';
    deleteCatBtn.onclick = (e) => { e.stopPropagation(); deleteCategory(catIdx); };
    actionsDiv.appendChild(dragHandleBtn);
    actionsDiv.appendChild(typeBtn);
    actionsDiv.appendChild(deleteCatBtn);
    headerDiv.appendChild(titleDiv);
    headerDiv.appendChild(actionsDiv);
    toggleBtn.addEventListener('click', () => {
      const nowCollapsed = !collapsedCategories.has(cat.name);
      if (nowCollapsed) collapsedCategories.add(cat.name);
      else collapsedCategories.delete(cat.name);
      saveCollapsed();
      catDiv.classList.toggle('collapsed', nowCollapsed);
      // aria-expanded deve seguire lo stato, altrimenti lo screen reader
      // annuncia "espanso" su una categoria chiusa.
      toggleBtn.setAttribute('aria-expanded', String(!nowCollapsed));
    });
    catDiv.appendChild(headerDiv);
    const bodyDiv = document.createElement('div');
    bodyDiv.className = 'category-body';
    bodyDiv.id = bodyId;
    const showsRow = document.createElement('div');
    showsRow.className = 'shows-row';
    showsRow.dataset.catIdx = catIdx;
    if (!cat.shows.length) {
      // Il suggerimento cambia in base al TIPO della categoria (non al nome
      // esatto): "Sto guardando" vuota e "Da vedere" vuota non hanno lo stesso
      // problema, e dire "aggiungine una" a entrambe non aiuta nessuna delle due.
      const HINTS = {
        watching: 'Trascina qui una serie da "Da vedere" per iniziare a seguirla.',
        todo: 'La lista d\'attesa e\' vuota: cerca una serie qui sopra e aggiungila.',
        future: 'Nessuna serie in programma. Metti qui quelle che devono ancora uscire.',
        custom: 'Nessuna serie in questa categoria. Cercala qui sopra o aggiungila a mano.',
      };
      const emptyMsg = document.createElement('div');
      emptyMsg.className = 'empty-msg empty-msg-rich';
      emptyMsg.innerHTML = `<svg width="56" height="56" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
          <rect x="2" y="2" width="20" height="20" rx="5"/><path d="M7 2v20M17 2v20M2 12h20"/>
        </svg>
        <div class="empty-msg-title">${escapeHtml(themeCopy('emptyTitle', 'Nessuna serie qui'))}</div>
        <div class="empty-msg-hint">${escapeHtml(HINTS[cat.type] || HINTS.custom)}</div>`;
      showsRow.appendChild(emptyMsg);
    } else if (viewMode === 'list') {
      // [8] in vista lista le card non vengono costruite: si usa la tabella
    } else {
      for (let showIdx = 0; showIdx < cat.shows.length; showIdx++) {
        const show = cat.shows[showIdx];
        const isLegend = legendTitles.has(show.title);
        const card = document.createElement('div');
        card.className = 'show-card';
        card.dataset.catIdx = catIdx;
        card.dataset.showIdx = showIdx;
        card.dataset.title = show.title;
        card.dataset.showId = show.id || '';
        if (compareSelection.includes(show.id)) card.classList.add('compare-selected');
        // usato dalla ricerca per genere: minuscolo e separato da | (nessun
        // genere TMDB contiene la pipe, a differenza della virgola)
        const cachedGenres = showDetailsCache.get(show.title)?.genre_names;
        if (cachedGenres?.length) card.dataset.genres = cachedGenres.join('|').toLowerCase();
        if (show.tags?.length) card.dataset.tags = show.tags.join('|').toLowerCase();
        if (isLegend) card.dataset.isLegend = 'true';
        const posterUrl = show.poster || PLACEHOLDER_IMG;
        const ratingEntry = ratingOf(show.title);
        const detailsCached = showDetailsCache.get(show.title);
        const nextEp = detailsCached?.next_episode_to_air;
        const nextEpAir = nextEp ? parseAirDate(nextEp.air_date) : null;
        const isFutureEpisode = !!(nextEpAir && nextEpAir >= today);
        let numberHtml;
        if (numbered) {
          numberHtml = isLegend ? `<i class="fas fa-crown legend-crown" aria-hidden="true"></i> ${globalCounter}.` : `${globalCounter}.`;
          globalCounter++;
        } else {
          numberHtml = isLegend ? `<i class="fas fa-crown legend-crown" aria-hidden="true"></i>` : '';
        }
        // [SEC] progress è testo libero (modale di modifica, JSON importato, Firestore):
// va escapato come tutto il resto prima di finire in innerHTML.
const showViews = viewsOf(show);
        const progressHtml = showViews > 0 ? `<div class="show-progress">Visto ${escapeHtml(formatViews(showViews))}</div>` : (showViews === 0 ? `<div class="show-progress unseen">Da vedere</div>` : '');
        // [6] anello di progresso colorato al posto del badge testuale
        let ratingRingHtml = '';
        if (ratingEntry) {
          const avg = ratingEntry.average;
          const tier = ratingTier(avg);
          card.dataset.ratingTier = tier;
          const dash = (avg / 10 * 100).toFixed(1);
          const tooltipRows = RATING_TOOLTIP_CATS.map(c => `<div class="rating-tooltip-row"><span class="rating-tooltip-label">${c.label}</span><span class="rating-tooltip-val">${ratingEntry[c.key]}</span></div>`).join('');
          // L'anello nasce vuoto (0 100) e con il voto a 0.0: settleRatingRing lo
          // riempie quando la card entra a schermo, così l'arco si disegna e il
          // numero sale invece di comparire già fatto. Con movimento ridotto, o
          // se la card era già stata mostrata, il valore viene scritto subito.
          ratingRingHtml = `<div class="rating-ring ${tier}" role="button" tabindex="0" aria-label="Voto medio ${avg.toFixed(1)} su 10 per ${escapeHtml(show.title)}. Apri il dettaglio dei voti." data-show-title="${escapeHtml(show.title)}" data-dash="${dash}" data-val="${avg.toFixed(1)}">
            <svg viewBox="0 0 36 36"><circle class="ring-bg" cx="18" cy="18" r="15.915"/><circle class="ring-fg" cx="18" cy="18" r="15.915" stroke-dasharray="0 100"/></svg>
            <span class="ring-val">0.0</span>
            <div class="rating-tooltip" aria-hidden="true">${tooltipRows}<div class="rating-tooltip-divider"></div><div class="rating-tooltip-avg-row"><span class="rating-tooltip-avg-label">Media</span><span class="rating-tooltip-avg-val">${avg.toFixed(1)}</span></div></div>
          </div>`;
        }
        let nextEpisodeBadgeHtml = '';
        if (isFutureEpisode) {
          const dateFormatted = nextEpAir.toLocaleDateString('it-IT', { day:'2-digit', month:'short' });
          nextEpisodeBadgeHtml = `<div class="next-episode-badge" title="S${nextEp.season_number}E${nextEp.episode_number}"><i class="fas fa-clock"></i> Prossimo ep. ${dateFormatted}</div>`;
        }
        // [4] Barra di avanzamento episodi, solo per la categoria "Sto guardando"
        let epProgressMiniHtml = '';
        if (isWatchingCat(cat)) {
          const epProgress = computeEpisodeProgress(show.title);
          if (epProgress) {
            epProgressMiniHtml = `<div class="ep-progress-mini"><div class="ep-progress-mini-bar"><div class="ep-progress-mini-fill" style="width:${epProgress.pct}%"></div></div><div class="ep-progress-mini-label">S${epProgress.season}E${epProgress.episode} · ${epProgress.pct}%</div></div>`;
          }
        }
        // [PERF] La lista "Sposta in..." veniva generata per OGNI card: con N serie
        // e M categorie sono N×M pulsanti creati ad ogni render, tutti invisibili
        // finché non si apre il menu. Ora il contenitore nasce vuoto e viene
        // riempito alla prima apertura del menu di quella card.
        const tagsHtml = (show.tags || []).length
          ? `<div class="show-tags">${show.tags.map(t => `<span class="show-tag">${escapeHtml(t)}</span>`).join('')}</div>`
          : '';
        const isSelected = selectedShows.has(show.title);
        if (bulkMode) card.classList.add('bulk-selectable');
        if (isSelected) card.classList.add('bulk-selected');
        const bulkCheckboxHtml = bulkMode ? `<div class="bulk-checkbox ${isSelected ? 'checked' : ''}"><i class="fas fa-check"></i></div>` : '';
        // FIX: show-number, card-menu, rating-ring e poster-info sono ora FUORI da .poster-wrap
        // (che ha overflow:hidden per l'effetto zoom sul poster). Prima erano dentro,
        // quindi il tooltip del voto medio veniva tagliato dal bordo della card.
        card.innerHTML = `<div class="poster-wrap${show.poster ? '' : ' no-poster'}">${posterFallbackHtml(show.title)}${show.poster ? `<img class="poster" src="${escapeHtml(posterUrl)}" alt="${escapeHtml(show.title)}" loading="lazy">` : ''}<div class="poster-overlay"></div></div>${numberHtml ? `<div class="show-number">${numberHtml}</div>` : ''}${bulkCheckboxHtml}<button type="button" class="card-menu" aria-haspopup="menu" aria-expanded="false" aria-label="Altre azioni per ${escapeHtml(show.title)}"><i class="fas fa-ellipsis-vertical" aria-hidden="true"></i></button>${ratingRingHtml}<div class="poster-info${ratingEntry ? ' has-rating-space' : ''}"><div class="show-title">${escapeHtml(show.title)}</div>${tagsHtml}${progressHtml}${epProgressMiniHtml}${nextEpisodeBadgeHtml}</div>`;
        const openOrSelect = (e) => {
          if (bulkMode) toggleShowSelection(show.title);
          else openShowDetails(show.title);
        };
        // FIX CLICK: prima il click funzionava solo se si colpiva esattamente il
        // poster o il testo del titolo. Il resto della card (bordi, spazio vuoto,
        // badge) mostrava comunque il cursore "afferra" (per il drag&drop) dando
        // l'illusione di essere cliccabile, ma non lo era. Ora risponde tutta la
        // card; menu ⋮, anello voto e checkbox hanno il loro stopPropagation e
        // restano quindi azioni separate dal click di apertura.
        card.onclick = openOrSelect;
        // [A11Y] La card è un div: senza tabindex e gestione di Invio/Spazio
        // l'intera griglia era inutilizzabile da tastiera.
        card.tabIndex = 0;
        card.setAttribute('role', 'button');
        card.setAttribute('aria-label', show.title);
        card.onkeydown = (e) => {
          if (e.target !== card) return; // lasciamo passare i tasti dei controlli interni
          if (e.key !== 'Enter' && e.key !== ' ') return;
          e.preventDefault();
          openOrSelect(e);
        };
        const bulkCheckboxEl = card.querySelector('.bulk-checkbox');
        if (bulkCheckboxEl) bulkCheckboxEl.onclick = (e) => { e.stopPropagation(); toggleShowSelection(show.title); };
        const menuBtn = card.querySelector('.card-menu');
        // La card intera apre la scheda al click: senza stopPropagation il ⋮
        // farebbe scattare anche quella.
        menuBtn.onclick = (e) => { e.stopPropagation(); openFloatingMenu(menuBtn, buildCardMenuItems(catIdx, showIdx, show)); };
        menuBtn.onkeydown = (e) => e.stopPropagation(); // Invio/Spazio li gestisce già <button>

        if (ratingEntry) card.querySelector('.rating-ring').onclick = (e) => { e.stopPropagation(); openRatingDetails(show.title); };
        if (ratingEntry) card.querySelector('.rating-ring').onkeydown = (e) => {
          // Un role="button" deve rispondere a Invio E a Spazio (WCAG 2.1.1).
          // preventDefault su Spazio impedisce che la pagina scorra.
          if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
            e.preventDefault(); e.stopPropagation();
            openRatingDetails(show.title);
          }
        };
        // Entrata scaglionata + alone del colore della locandina. La chiave è il
        // titolo e non la posizione: spostando una serie di categoria non deve
        // rientrare da capo, e soprattutto un riordino non deve far rianimare
        // card diverse da quelle davvero nuove.
        if (posterUrl !== PLACEHOLDER_IMG) card.dataset.posterUrl = posterUrl;
        observeReveal(card, `show:${show.title}`);
        showsRow.appendChild(card);
      }
    }
    if (viewMode === 'list' && cat.shows.length) bodyDiv.appendChild(buildShowsTable(cat, catIdx, legendTitles));
    else bodyDiv.appendChild(showsRow);
    // [v23] Il form per aggiungere a mano era ripetuto, aperto, sotto ognuna
    // delle categorie: tre campi per dodici. Con la ricerca unificata serve di
    // rado, quindi sta chiuso dietro a un pulsante e si apre dove serve.
    const formId = `add-form-${catIdx}`;
    const foot = document.createElement('div');
    foot.className = 'category-foot';
    foot.innerHTML = `<button type="button" class="add-show-toggle" aria-expanded="false" aria-controls="${formId}"><i class="fas fa-plus" aria-hidden="true"></i> Aggiungi a mano</button><span class="drop-hint">Trascina per riordinare (su touch: tieni premuto)</span>`;
    const addForm = document.createElement('form');
    addForm.className = 'add-show-form';
    addForm.id = formId;
    // FIX #2: classi dedicate sugli input, niente più selettori basati sul placeholder
    addForm.innerHTML = `<div style="position:relative"><input type="text" class="show-title-input" name="show-title" placeholder="Titolo serie..." aria-label="Titolo della serie" autocomplete="off" /></div><input type="text" class="show-progress-input" name="show-progress" placeholder="Volte viste (0 = da vedere)" aria-label="Volte viste" /><input type="text" class="show-poster-input" name="show-poster" placeholder="URL poster (opzionale)" aria-label="Indirizzo della locandina" /><button type="submit" class="btn btn-secondary"><i class="fas fa-plus btn-icon"></i> Aggiungi</button>`;
    const formOpen = openAddForms.has(cat.name);
    addForm.hidden = !formOpen;
    const addToggle = foot.querySelector('.add-show-toggle');
    addToggle.setAttribute('aria-expanded', String(formOpen));
    addToggle.onclick = () => {
      const open = addForm.hidden;
      addForm.hidden = !open;
      addToggle.setAttribute('aria-expanded', String(open));
      if (open) { openAddForms.add(cat.name); addForm.querySelector('.show-title-input').focus(); }
      else openAddForms.delete(cat.name);
    };
    addForm.onsubmit = async (e) => {
      e.preventDefault();
      const titleInput = addForm.querySelector('.show-title-input');
      const progressInput = addForm.querySelector('.show-progress-input');
      const posterInput = addForm.querySelector('.show-poster-input');
      const title = titleInput.value.trim();
      if (!title) return;
      if (data[catIdx].shows.some(s => s.title.toLowerCase() === title.toLowerCase())) {
        showToast(`"${title}" è già presente in questa categoria.`);
        return;
      }
      let progress = progressInput.value.trim().replace(',', '.');
      const poster = posterInput.value.trim() || undefined;
      const tmdbId = titleInput.dataset.tmdbId ? parseInt(titleInput.dataset.tmdbId, 10) : undefined; // [PERF]
      const matched = progress.match(/[\d.]+/);
      progress = matched ? matched[0] : (progress ? progress : undefined);
      const newShow = { id: generateId(), title, progress: progress || undefined, poster, tmdbId, ...(tmdbId ? { tmdbLocked: true } : {}), addedAt: new Date().toISOString(), tags: [] };
      data[catIdx].shows.push(newShow);
      saveData();
      delete titleInput.dataset.tmdbId;
      titleInput.value = ''; progressInput.value = ''; posterInput.value = '';
      const dropdown = addForm.querySelector('.autocomplete-dropdown');
      if (dropdown) { dropdown.innerHTML = ''; dropdown.style.display = 'none'; }
      await render();
      flagJustAdded(newShow.id);
    };
    bodyDiv.appendChild(foot);
    bodyDiv.appendChild(addForm);
    catDiv.appendChild(bodyDiv);
    container.appendChild(catDiv);
  }
  renderCategoryNav(legendShows);
  applySearch();
  renderRecommendations(); // [5] non bloccante
  renderBulkBar(); // [3] barra azioni multiple
  syncCompareUi(); // le card sono state ricostruite: rimette badge e barra confronto

  // Rete di sicurezza dell'entrata scaglionata: se dopo tre secondi qualche card
  // è ancora in attesa (observer che non è scattato, scheda in secondo piano al
  // momento del render) la si mostra comunque. Una card invisibile è un bug,
  // un'animazione persa no.
  clearTimeout(revealSafetyTimer);
  revealSafetyTimer = setTimeout(flushPendingReveals, 3000);

  // [PERF] quando arrivano dati nuovi da TMDB (episodi in uscita, stagioni di
  // serie mai viste prima), ridisegna una volta sola; il primo disegno intanto
  // non ha aspettato nulla. Aggiorna anche le notifiche episodi con i dati freschi.
  detailsPromise.then((changed) => {
    if (changed) scheduleRender();
    requestNotifyCheck();
  });
};

// FIX: prima un render concorrente veniva semplicemente scartato (renderScheduled).
// Ora viene accodato ed eseguito subito dopo.
let scheduledRenderTimer = null; // vedi scheduleRender
const render = async () => {
  clearTimeout(scheduledRenderTimer); // un render vero assorbe quello programmato
  scheduledRenderTimer = null;
  if (rendering) { renderQueued = true; return; }
  rendering = true;
  try {
    await doRender();
  } catch (e) {
    console.error('Errore di render:', e);
  } finally {
    rendering = false;
    if (renderQueued) { renderQueued = false; await render(); }
  }
};

// [v17] Per tutto cio' che NON nasce da un gesto dell'utente: snapshot
// Firestore, dettagli TMDB arrivati in background. All'avvio ne arrivano diversi
// a pochi millisecondi l'uno dall'altro (voti, diario, elenco, prima ondata di
// dettagli) e ognuno ricostruiva l'intera pagina; cosi' diventano uno solo.
// I gesti dell'utente continuano a chiamare render() direttamente: devono
// vedersi subito.
const scheduleRender = (ms = 120) => {
  if (scheduledRenderTimer) return;
  scheduledRenderTimer = setTimeout(() => { scheduledRenderTimer = null; render(); }, ms);
};

// [UNDO] Niente più dialogo di conferma: si elimina subito e per otto secondi
// si può annullare dal toast. La serie viene reinserita nella stessa categoria
// (cercata per NOME, non per indice: nel frattempo l'ordine può essere cambiato)
// e nella stessa posizione.
const deleteShow = async (catIdx, showIdx) => {
  const cat = data[catIdx];
  if (!cat) return;
  const [removed] = cat.shows.splice(showIdx, 1);
  if (!removed) return;
  const catName = cat.name;
  selectedShows.delete(removed.title); // [FIX] restava selezionata: contatore della barra bulk sfasato
  if (removed.id && compareSelection.includes(removed.id)) {
    compareSelection = compareSelection.filter(id => id !== removed.id);
    syncCompareUi();
  }
  saveData();
  await render();
  showActionToast(`"${removed.title}" eliminata.`, 'Annulla', async () => {
    const target = data.find(c => c.name === catName);
    if (!target) { showError('La categoria di origine non esiste più: impossibile annullare.'); return; }
    target.shows.splice(Math.min(showIdx, target.shows.length), 0, removed);
    saveData();
    await render();
    showToast(`"${removed.title}" ripristinata.`, 'success');
  }, {
    // La voce di cache si butta solo quando l'annullamento non è più possibile:
    // altrimenti ripristinare la serie costerebbe una fetch TMDB inutile.
    onExpire: () => {
      const stillUsed = data.some(c => c.shows.some(x => x.title === removed.title));
      if (!stillUsed) showDetailsCache.delete(removed.title);
    }
  });
};
// [10] La destinazione contiene già una serie con questo titolo? Spostarla creerebbe
// un duplicato che condividerebbe voto, date e diario (indicizzati per titolo).
const catHasTitle = (cat, title) => cat.shows.some(s => s.title.toLowerCase() === title.toLowerCase());

const moveShow = async (srcCatIdx, srcShowIdx, dstCatIdx) => {
  const srcCatRef = data[srcCatIdx];
  const dstCatRef = data[dstCatIdx];
  if (srcCatIdx !== dstCatIdx && catHasTitle(dstCatRef, srcCatRef.shows[srcShowIdx].title)) {
    showToast(`"${srcCatRef.shows[srcShowIdx].title}" è già presente in "${dstCatRef.name}".`);
    return;
  }
  const [movedShow] = srcCatRef.shows.splice(srcShowIdx, 1);
  trackWatchTransition(movedShow, srcCatRef, dstCatRef); // [2] tempo di visione
  dstCatRef.shows.push(movedShow);
  saveData();
  await render();
};
const deleteCategory = async (catIdx) => {
  const cat = data[catIdx];
  // Qui la conferma resta: si porta via N serie in un colpo solo. L'annullamento
  // è la seconda rete di sicurezza, non la sostituisce.
  const msg = cat.shows.length ? `La categoria "${cat.name}" contiene ${cat.shows.length} serie: verranno eliminate insieme a lei.` : `La categoria "${cat.name}" è vuota.`;
  if (!await confirmDialog({ title: 'Elimina categoria', message: msg, confirmLabel: 'Elimina', danger: true })) return;
  const [removedCat] = data.splice(catIdx, 1);
  const wasCollapsed = collapsedCategories.delete(cat.name);
  saveCollapsed();
  saveData();
  await render();
  showActionToast(`Categoria "${removedCat.name}" eliminata${removedCat.shows.length ? ` con ${removedCat.shows.length} serie` : ''}.`, 'Annulla', async () => {
    data.splice(Math.min(catIdx, data.length), 0, removedCat);
    if (wasCollapsed) { collapsedCategories.add(removedCat.name); saveCollapsed(); }
    saveData();
    await render();
    showToast(`Categoria "${removedCat.name}" ripristinata.`, 'success');
  }, { onExpire: () => pruneDetailsCache() }); // la cache si pulisce solo a annullamento scaduto
};

// ==================== [3] SELEZIONE MULTIPLA (BULK) ====================
// [PERF] Prima ogni spunta ricostruiva l'INTERO DOM (tutte le card, i loro
// listener, la nav laterale) solo per accendere una checkbox. Ora si aggiornano
// i pochi elementi interessati e la sola barra delle azioni multiple.
const toggleShowSelection = (title) => {
  if (selectedShows.has(title)) selectedShows.delete(title); else selectedShows.add(title);
  const isSelected = selectedShows.has(title);
  document.querySelectorAll('.show-card').forEach(card => {
    if (card.dataset.title !== title) return;
    card.classList.toggle('bulk-selected', isSelected);
    card.querySelector('.bulk-checkbox')?.classList.toggle('checked', isSelected);
  });
  document.querySelectorAll('.bulk-row-checkbox').forEach(cb => {
    if (cb.dataset.title === title) cb.checked = isSelected;
  });
  renderBulkBar();
};

const bulkMoveTo = async (dstCatIdx) => {
  const dstCat = data[dstCatIdx];
  if (!dstCat) return;
  let skipped = 0;
  for (const title of selectedShows) {
    const ref = findShowRef(title);
    if (!ref) continue;
    if (ref.cat === dstCat) continue; // già lì: niente da fare
    if (catHasTitle(dstCat, title)) { skipped++; continue; } // [10] eviterebbe un duplicato
    const [movedShow] = ref.cat.shows.splice(ref.showIdx, 1);
    trackWatchTransition(movedShow, ref.cat, dstCat); // [2] tempo di visione
    dstCat.shows.push(movedShow);
  }
  selectedShows.clear();
  saveData();
  await render();
  if (skipped) showToast(skipped === 1
    ? `1 serie non spostata: era già presente in "${dstCat.name}".`
    : `${skipped} serie non spostate: erano già presenti in "${dstCat.name}".`);
};

const bulkDelete = async () => {
  const count = selectedShows.size;
  if (!await confirmDialog({ title: 'Elimina serie selezionate', message: `Stai per eliminare ${count} serie.`, confirmLabel: 'Elimina', danger: true })) return;
  // Si annota da dove veniva ognuna, così l'annullamento le rimette al loro posto
  // e non tutte in fondo alla prima categoria.
  const removed = [];
  for (const title of selectedShows) {
    const ref = findShowRef(title);
    if (!ref) continue;
    const [show] = ref.cat.shows.splice(ref.showIdx, 1);
    removed.push({ show, catName: ref.cat.name, showIdx: ref.showIdx });
  }
  selectedShows.clear();
  saveData();
  await render();
  if (!removed.length) return;
  showActionToast(`${removed.length} serie eliminate.`, 'Annulla', async () => {
    // In ordine inverso: reinserendo dall'ultimo indice al primo, gli indici
    // annotati restano validi mano a mano che la categoria si ripopola.
    for (const { show, catName, showIdx } of removed.slice().reverse()) {
      const target = data.find(c => c.name === catName);
      if (target) target.shows.splice(Math.min(showIdx, target.shows.length), 0, show);
    }
    saveData();
    await render();
    showToast(`${removed.length} serie ripristinate.`, 'success');
  }, { onExpire: () => pruneDetailsCache() });
};

const renderBulkBar = () => {
  const container = document.getElementById('bulkBarContainer');
  if (!container) return;
  if (!bulkMode || !selectedShows.size) { container.innerHTML = ''; return; }
  container.innerHTML = `<div class="bulk-bar">
    <span class="bulk-bar-count"><i class="fas fa-check-double"></i> ${selectedShows.size} selezionate</span>
    <select id="bulkMoveTarget"><option value="">Sposta in...</option>${data.map((c, i) => `<option value="${i}">${escapeHtml(c.name)}</option>`).join('')}</select>
    <button class="btn btn-danger" id="bulkDeleteBtn"><i class="fas fa-trash btn-icon"></i> Elimina</button>
    <button class="btn btn-secondary" id="bulkCancelBtn"><i class="fas fa-times btn-icon"></i> Deseleziona</button>
  </div>`;
  container.querySelector('#bulkMoveTarget').onchange = async (e) => {
    if (e.target.value === '') return;
    await bulkMoveTo(parseInt(e.target.value, 10));
  };
  container.querySelector('#bulkDeleteBtn').onclick = bulkDelete;
  container.querySelector('#bulkCancelBtn').onclick = () => { selectedShows.clear(); render(); };
};

// La modalità selezione si attiva dal menu ⋮; il suo stato è visibile dalla
// barra azioni in basso e dalle checkbox sulle card, non più da un bottone acceso.
const toggleBulkMode = () => {
  bulkMode = !bulkMode;
  if (!bulkMode) selectedShows.clear();
  render();
  showToast(bulkMode ? 'Modalità selezione attiva: tocca le serie da selezionare.' : 'Modalità selezione disattivata.', 'success');
};

const openEditModal = (catIdx, showIdx) => {
  const targetShow = data[catIdx].shows[showIdx];
  if (!targetShow) return;
  const oldTitle = targetShow.title;
  const modal = document.createElement('div');
  modal.className = 'modal-overlay';
  modal.innerHTML = `<div class="modal-content edit-modal"><div class="modal-header"><h2>Modifica serie</h2><button class="modal-close" aria-label="Chiudi">&times;</button></div><div class="edit-form"><label>Titolo</label><input id="editTitle" type="text" class="form-input" value="${escapeHtml(targetShow.title)}" /><label>Progresso (0 = da vedere)</label><input id="editProgress" type="text" class="form-input" value="${escapeHtml(targetShow.progress || '')}" /><label>Poster URL</label><input id="editPoster" type="text" class="form-input" value="${escapeHtml(targetShow.poster || '')}" /><label>Tag (separati da virgola)</label><input id="editTags" type="text" class="form-input" list="tagSuggestions" value="${escapeHtml((targetShow.tags || []).join(', '))}" placeholder="es. Netflix, Da finire, Doppiato..." /><datalist id="tagSuggestions">${allTags().map(t => `<option value="${escapeHtml(t)}"></option>`).join('')}</datalist></div><div class="edit-actions"><button class="btn btn-primary" id="saveEdit"><i class="fas fa-save btn-icon"></i> Salva</button><button class="btn btn-secondary" id="cancelEdit">Annulla</button></div></div>`;
  mountModal(modal);
  const closeModal = () => modal.remove();
  modal.querySelector('.modal-close').onclick = closeModal;
  modal.querySelector('#cancelEdit').onclick = closeModal;
  modal.onclick = (e) => { if (e.target === modal) closeModal(); };
  setTimeout(() => modal.querySelector('#editTitle').focus(), 50);
  modal.querySelector('#saveEdit').onclick = async () => {
    const newTitle = modal.querySelector('#editTitle').value.trim();
    let newProgress = modal.querySelector('#editProgress').value.trim().replace(',', '.');
    const newPoster = modal.querySelector('#editPoster').value.trim();
    const match = newProgress.match(/[\d.]+/);
    newProgress = match ? match[0] : (newProgress ? newProgress : undefined);
    if (newTitle && newTitle !== oldTitle && data[catIdx].shows.some((s, i) => i !== showIdx && s.title.toLowerCase() === newTitle.toLowerCase())) {
      showToast(`"${newTitle}" è già presente in questa categoria.`);
      return;
    }
    targetShow.title = newTitle || targetShow.title;
    targetShow.progress = newProgress || undefined;
    targetShow.poster = newPoster || undefined;
    targetShow.tags = parseTagsInput(modal.querySelector('#editTags').value);
    if (newTitle && newTitle !== oldTitle) {
      targetShow.seasons_count = undefined;
      showDetailsCache.delete(oldTitle);
      // voti, date e diario sono indicizzati per titolo: senza migrazione
      // resterebbero appesi al vecchio nome e sparirebbero dalla UI
      if (ratingsData[oldTitle] && !ratingsData[newTitle]) {
        ratingsData[newTitle] = ratingsData[oldTitle];
        delete ratingsData[oldTitle];
        saveRatings();
      }
      if (watchData[oldTitle] && !watchData[newTitle]) {
        // Qui dentro c'e' anche watchedEpisodes: senza lo spostamento la
        // checklist della serie rinominata ripartirebbe da zero.
        watchData[newTitle] = watchData[oldTitle];
        delete watchData[oldTitle];
        saveWatchData();
      }
    }
    saveData();
    await render();
    closeModal();
  };
};

// ==================== [v30] CAMBIA SERIE ABBINATA ====================
// Titolo, voti, date e diario restano dove sono: cambia solo la voce TMDB da cui
// arrivano trama, cast, stagioni e locandina.
const relinkShow = async (title, link) => {
  // Una fetch gia' in volo scriverebbe in cache i dettagli della serie vecchia.
  await inFlightDetails.get(title);
  for (const cat of data) for (const show of cat.shows) {
    if (show.title !== title) continue;
    setShowMatch(show, link);
    show.tmdbLocked = true;
  }
  showDetailsCache.delete(title);
  detailsFetchedAt.delete(title);
  failedFetchAt.delete(title);
  await saveData();
  await render();
};

// "https://www.themoviedb.org/tv/91363-what-if" -> { kind: 'tv', id: 91363 }
const parseTmdbLink = (text) => {
  const m = String(text).match(/themoviedb\.org\/(tv|movie)\/(\d+)/i);
  return m ? { kind: m[1].toLowerCase(), id: Number(m[2]) } : null;
};

const searchMatches = async (query) => {
  const get = async (path, params = '') => {
    const res = await fetch(`https://api.themoviedb.org/3/${path}?api_key=${TMDB_API_KEY}&language=it-IT${params}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  };
  const link = parseTmdbLink(query);
  if (link) {
    const one = [await get(`${link.kind}/${link.id}`)];
    return link.kind === 'tv' ? { tv: one, movie: [] } : { tv: [], movie: one };
  }
  const q = `&query=${encodeURIComponent(query)}`;
  const [tv, movie] = await Promise.all([get('search/tv', q), get('search/movie', q)]);
  return { tv: (tv.results || []).slice(0, 10), movie: (movie.results || []).slice(0, 4) };
};

const openMatchModal = (title) => {
  const ref = findShowRef(title);
  if (!ref) return;
  const modal = document.createElement('div');
  modal.className = 'modal-overlay';
  modal.innerHTML = `<div class="modal-content edit-modal match-modal"><div class="modal-header"><h2>Scegli la serie giusta</h2><button class="modal-close" aria-label="Chiudi">&times;</button></div>
    <div class="edit-form"><label for="matchQuery">Titolo o link di TMDB</label><input id="matchQuery" type="text" class="form-input" value="${escapeHtml(title)}" autocomplete="off" />
    <p class="match-note">Titolo, voti, date e diario restano i tuoi: cambiano trama, cast, stagioni e locandina.</p></div>
    <div class="match-results" id="matchResults" aria-live="polite"></div></div>`;
  mountModal(modal);
  const closeModal = () => modal.remove();
  modal.querySelector('.modal-close').onclick = closeModal;
  modal.onclick = (e) => { if (e.target === modal) closeModal(); };
  const input = modal.querySelector('#matchQuery');
  const box = modal.querySelector('#matchResults');

  const itemHtml = (kind) => (r) => {
    const current = Number(kind === 'tv' ? ref.show.tmdbId : ref.show.tmdbMovieId) === r.id;
    return `<button type="button" class="search-dropdown-item match-item" data-kind="${kind}" data-id="${r.id}"${current ? ' aria-current="true"' : ''}>
      <img src="${r.poster_path ? TMDB_IMG + escapeHtml(r.poster_path) : PLACEHOLDER_IMG}" alt="" loading="lazy">
      <span class="search-dropdown-meta"><strong>${escapeHtml(r.name || r.title || 'Senza titolo')}</strong>
        <small>${escapeHtml(tmdbResultMeta(r))}${current ? ' · abbinata ora' : ''}</small>
        ${r.overview ? `<small class="match-overview">${escapeHtml(r.overview)}</small>` : ''}</span></button>`;
  };
  const status = (text) => { box.innerHTML = `<div class="search-dropdown-status">${escapeHtml(text)}</div>`; };

  let seq = 0;
  const run = async () => {
    const mine = ++seq;
    const query = input.value.trim();
    if (query.length < 2) { status('Scrivi almeno due lettere.'); return; }
    if (!navigator.onLine) { status('Serve la connessione per cercare su TMDB.'); return; }
    status('Cerco su TMDB...');
    try {
      const { tv, movie } = await searchMatches(query);
      if (mine !== seq) return;
      if (!tv.length && !movie.length) { status('Nessun risultato. Prova con meno parole, con il titolo originale o incollando il link della pagina TMDB.'); return; }
      box.innerHTML = (tv.length ? tv.map(itemHtml('tv')).join('') : '<div class="search-dropdown-status">Nessuna serie con questo titolo.</div>')
        + (movie.length ? `<div class="search-dropdown-head">Catalogate come film su TMDB</div>${movie.map(itemHtml('movie')).join('')}` : '');
    } catch (e) {
      if (mine === seq) status('Ricerca su TMDB non riuscita.');
    }
  };
  let timer = null;
  input.oninput = () => { clearTimeout(timer); timer = setTimeout(run, 400); };
  box.onclick = async (e) => {
    const item = e.target.closest('.match-item');
    if (!item || box.classList.contains('is-saving')) return;
    box.classList.add('is-saving');
    const id = Number(item.dataset.id);
    await relinkShow(title, item.dataset.kind === 'tv' ? { tmdbId: id } : { tmdbMovieId: id });
    closeModal();
    showToast(`Abbinamento di "${title}" aggiornato.`, 'success');
    openShowDetails(title);
  };
  run();
};

const openShowDetails = async (title) => {
  const modal = document.createElement('div');
  modal.className = 'modal-overlay';
  modal.innerHTML = `<div class="modal-content"><div class="modal-header"><h2>${escapeHtml(title)}</h2><button class="modal-close" aria-label="Chiudi">&times;</button></div><div class="modal-body"><div style="padding:40px;text-align:center;grid-column:1/-1">Caricamento dettagli...</div></div></div>`;
  mountModal(modal);
  const closeModal = () => modal.remove();
  modal.querySelector('.modal-close').onclick = closeModal;
  modal.onclick = (e) => { if (e.target === modal) closeModal(); };
  // Se in cache c'è una voce salvata prima di trailer e cast, la si butta e si
  // ricarica SOLO questa serie: una richiesta, solo quando serve davvero.
  dropMismatchedDetails(); // [v30]
  const cachedEntry = showDetailsCache.get(title);
  if (cachedEntry && cachedEntry.v !== DETAILS_SCHEMA_VERSION) showDetailsCache.delete(title);
  const knownId = findShowRef(title)?.show.tmdbId || cachedEntry?.id || null;
  // [v25] Dexter si apre col tema Dexter, anche se l'app ne usa un altro.
  applySeriesTheme(modal, knownId);
  let details;
  if (showDetailsCache.has(title) && isDetailsStale(title) && navigator.onLine) {
    // [v17] Voce vecchia: si chiede quella nuova (davanti alla fila) ma si
    // aspetta al massimo un secondo e mezzo; se la rete e' lenta si apre con
    // quella che c'e', e l'aggiornamento finisce in cache comunque.
    const fresh = fetchShowDetails(title, knownId, { force: true, urgent: true });
    const before = detailsVersion;
    fresh.then(() => { if (detailsVersion !== before) scheduleRender(); }).catch(() => {});
    details = await Promise.race([fresh, new Promise(r => setTimeout(() => r(showDetailsCache.get(title)), 1500))]);
  } else {
    details = await fetchShowDetails(title, knownId, { urgent: true });
  }
  if (!document.body.contains(modal)) return;
  if (!details) {
    modal.querySelector('.modal-body').innerHTML = `<div style="padding:40px;text-align:center;grid-column:1/-1">Impossibile caricare i dettagli${findShowRef(title) ? '<br><button class="btn btn-secondary match-open-btn" id="matchDetailsBtn"><i class="fas fa-link btn-icon"></i> Cerca la serie giusta</button>' : ''}</div>`;
    const matchBtn = modal.querySelector('#matchDetailsBtn');
    if (matchBtn) matchBtn.onclick = () => { closeModal(); openMatchModal(title); };
    return;
  }

  // Testata cinematografica. backdrop_path era già dentro la cache dei dettagli
  // (lo salva fetchShowDetails) e non veniva mostrato da nessuna parte: qui non
  // si aggiunge nessuna chiamata di rete, si usa un dato che c'era già.
  if (details.backdrop_path) {
    const content = modal.querySelector('.modal-content');
    if (content && !content.querySelector('.modal-backdrop-art')) {
      content.classList.add('has-backdrop');
      const art = document.createElement('div');
      art.className = 'modal-backdrop-art';
      art.setAttribute('aria-hidden', 'true'); // decorativa: il titolo è già nell'intestazione
      const img = document.createElement('img');
      img.src = TMDB_IMG_BACKDROP + details.backdrop_path;
      img.alt = '';
      // Se il backdrop non arriva si torna all'intestazione normale invece di
      // lasciare 250px di vuoto sopra al titolo.
      img.onerror = () => { content.classList.remove('has-backdrop'); art.remove(); };
      const veil = document.createElement('span');
      veil.className = 'modal-backdrop-veil';
      art.appendChild(img);
      art.appendChild(veil);
      content.insertBefore(art, content.firstChild);
    }
  }

  // [2] Tempo di visione: date di inizio/fine, modificabili, con bottone "aggiungi" se assenti
  const renderWatchTimeBlock = (justSavedField = null) => {
    const container = modal.querySelector('#watchTimeContainer');
    if (!container) return;
    const watch = watchData[title] || {};
    const summary = computeWatchSummary(watch);
    const row = (field, label) => {
      const val = watch[field];
      if (val) {
        return `<div class="wt-row" data-field="${field}"><span class="wt-label">${label}</span><span class="wt-value">${formatWatchDate(val)}</span><button class="wt-edit-btn" data-field="${field}" title="Modifica data"><i class="fas fa-pen"></i></button><button class="wt-clear-btn" data-field="${field}" title="Rimuovi data"><i class="fas fa-times"></i></button></div>`;
      }
      return `<div class="wt-row" data-field="${field}"><span class="wt-label">${label}</span><span class="wt-value wt-empty">Non impostata</span><button class="wt-add-btn" data-field="${field}"><i class="fas fa-plus"></i> Aggiungi</button></div>`;
    };
    let summaryHtml = '';
    if (summary?.type === 'done') summaryHtml = `<div class="wt-summary wt-summary-done"><i class="fas fa-hourglass-end"></i> Guardata in <strong>${summary.days}</strong> giorn${summary.days === 1 ? 'o' : 'i'}</div>`;
    else if (summary?.type === 'ongoing') summaryHtml = `<div class="wt-summary wt-summary-ongoing"><i class="fas fa-hourglass-half"></i> In corso da <strong>${summary.days}</strong> giorn${summary.days === 1 ? 'o' : 'i'}</div>`;
    container.innerHTML = `<h4><i class="fas fa-stopwatch"></i> Tempo di visione</h4><div class="wt-rows">${row('startedAt', 'Inizio')}${row('finishedAt', 'Fine')}</div>${summaryHtml}`;

    // [FIX SALVATAGGIO] Flash verde di conferma sulla riga appena salvata
    if (justSavedField) {
      const savedRow = container.querySelector(`.wt-row[data-field="${justSavedField}"]`);
      if (savedRow) {
        savedRow.classList.add('wt-just-saved');
        setTimeout(() => savedRow.classList.remove('wt-just-saved'), 1200);
      }
    }

    container.querySelectorAll('.wt-clear-btn').forEach(btn => {
      btn.onclick = async () => {
        const field = btn.dataset.field;
        if (!watchData[title]) return;
        delete watchData[title][field];
        btn.disabled = true;
        const ok = await saveWatchData();
        if (!ok) showError('Data rimossa in locale, ma la sincronizzazione cloud non è riuscita (verrà ritentata).');
        renderWatchTimeBlock();
      };
    });
    container.querySelectorAll('.wt-edit-btn, .wt-add-btn').forEach(btn => {
      btn.onclick = () => {
        const field = btn.dataset.field;
        const rowEl = btn.closest('.wt-row');
        const currentVal = watch[field] || new Date().toISOString().slice(0, 10);
        rowEl.innerHTML = `<input type="date" class="wt-date-input" name="watch-date" value="${currentVal}"><button class="wt-save-btn" title="Salva"><i class="fas fa-check"></i></button><button class="wt-cancel-btn" title="Annulla"><i class="fas fa-times"></i></button>`;
        const input = rowEl.querySelector('.wt-date-input');
        input.focus();
        rowEl.querySelector('.wt-save-btn').onclick = async () => {
          if (!input.value) return;
          watchData[title] = watchData[title] || {};
          watchData[title][field] = input.value;
          const saveBtn = rowEl.querySelector('.wt-save-btn');
          if (saveBtn) { saveBtn.disabled = true; saveBtn.innerHTML = '<i class="fas fa-circle-notch fa-spin"></i>'; }
          const ok = await saveWatchData();
          if (!ok) showError('Data salvata in locale, ma la sincronizzazione cloud non è riuscita (verrà ritentata).');
          renderWatchTimeBlock(ok ? field : null);
        };
        rowEl.querySelector('.wt-cancel-btn').onclick = () => renderWatchTimeBlock();
      };
    });
  };

  // [7] Diario di visione: note libere con timeline, per ogni rewatch/momento
  // [FIX RESET] Le note vivono in watchData[title].journal, non sull'oggetto show.
  const renderJournalBlock = () => {
    const container = modal.querySelector('#journalContainer');
    if (!container) return;
    const today = new Date().toISOString().slice(0, 10);
    const entries = (watchData[title]?.journal || []).slice().sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.createdAt || '').localeCompare(a.createdAt || ''));
    const entriesHtml = entries.length ? entries.map(e => `<div class="journal-entry" data-id="${e.id}"><div class="journal-entry-dot"></div><div class="journal-entry-body"><div class="journal-entry-head"><span class="journal-entry-date">${formatWatchDate(e.date)}</span><button class="journal-entry-del" title="Elimina nota"><i class="fas fa-trash"></i></button></div><div class="journal-entry-text">${escapeHtml(e.text)}</div></div></div>`).join('') : `<p class="journal-empty">Nessuna nota ancora. Scrivi la prima!</p>`;
    container.innerHTML = `<h4><i class="fas fa-feather-pointed"></i> Diario di visione</h4><form class="journal-add-form"><input type="date" class="journal-date-input" name="journal-date" value="${today}" max="${today}"><textarea class="journal-text-input" name="journal-text" placeholder="Una nota, un pensiero, la scena preferita..." rows="2"></textarea><button type="submit" class="btn btn-secondary btn-sm"><i class="fas fa-plus"></i> Aggiungi nota</button></form><div class="journal-timeline">${entriesHtml}</div>`;

    container.querySelector('.journal-add-form').onsubmit = async (e) => {
      e.preventDefault();
      const dateInput = container.querySelector('.journal-date-input');
      const textInput = container.querySelector('.journal-text-input');
      const submitBtn = container.querySelector('.journal-add-form button[type="submit"]');
      const text = textInput.value.trim();
      if (!text) return;
      watchData[title] = watchData[title] || {};
      watchData[title].journal = watchData[title].journal || [];
      watchData[title].journal.push({ id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, date: dateInput.value || today, text, createdAt: new Date().toISOString() });
      if (submitBtn) { submitBtn.disabled = true; submitBtn.innerHTML = '<i class="fas fa-circle-notch fa-spin"></i>'; }
      const ok = await saveWatchData();
      if (!ok) showError('Nota salvata in locale, ma la sincronizzazione cloud non è riuscita (verrà ritentata).');
      renderJournalBlock();
    };
    container.querySelectorAll('.journal-entry-del').forEach(btn => {
      btn.onclick = async () => {
        const id = btn.closest('.journal-entry').dataset.id;
        if (!watchData[title]) return;
        watchData[title].journal = (watchData[title].journal || []).filter(e => e.id !== id);
        await saveWatchData();
        renderJournalBlock();
      };
    });
  };

  // [4] Avanzamento episodi — visibile SOLO se la serie e' attualmente nella
  // categoria "Sto guardando". Il dato vive in watchData (non nell'oggetto show)
  // per restare coerente con tempo di visione e diario.
  const watchRef = findShowRef(title);
  const isCurrentlyWatching = !!(watchRef && isWatchingCat(watchRef.cat));

  // Un tocco su una casella non deve far ripartire un render completo dell'app
  // (tutte le categorie, tutte le card, la nav laterale): spuntando una stagione
  // intera sarebbero decine di ricostruzioni del DOM di fila.
  let outerRenderTimer = null;
  const scheduleOuterRender = () => {
    clearTimeout(outerRenderTimer);
    outerRenderTimer = setTimeout(() => render(), 400);
  };

  const renderEpisodeChecklist = () => {
    const container = modal.querySelector('#episodeChecklistContainer');
    if (!container) return;
    // Le stagioni in cache sono gia' filtrate a season_number > 0 da
    // fetchShowDetails: gli speciali non entrano nel conteggio.
    const seasons = details.seasons || [];
    if (!seasons.length) {
      container.innerHTML = '<h4><i class="fas fa-list-check"></i> Avanzamento episodi</h4><p style="color:var(--text-muted);font-size:12px;margin-top:8px;">TMDB non fornisce l\'elenco delle stagioni per questa serie.</p>';
      return;
    }
    const watched = new Set(watchedKeysOf(title));
    const openSeasons = new Set(
      [...container.querySelectorAll('.ep-season.open')].map(el => el.dataset.season)
    );

    let totalWatched = 0, totalEpisodes = 0;
    const seasonsHtml = seasons.map(season => {
      const sNum = season.season_number;
      const epCount = season.episode_count || 0;
      totalEpisodes += epCount;
      let seasonWatched = 0;
      let epsHtml = '';
      for (let ep = 1; ep <= epCount; ep++) {
        const key = epKey(sNum, ep);
        const isWatched = watched.has(key);
        if (isWatched) seasonWatched++;
        const seenOn = isWatched && watchData[title]?.watchedAt?.[key];
        epsHtml += `<label class="ep-check ${isWatched ? 'watched' : ''}" title="S${sNum}E${ep}${seenOn ? `, visto il ${escapeHtml(formatWatchDate(seenOn))}` : ''}">
          <input type="checkbox" name="ep-${sNum}-${ep}" data-season="${sNum}" data-episode="${ep}" ${isWatched ? 'checked' : ''}>
          <span>${ep}</span>
        </label>`;
      }
      totalWatched += seasonWatched;
      const pct = epCount ? Math.round((seasonWatched / epCount) * 100) : 0;
      const isOpen = openSeasons.has(String(sNum));
      const allDone = epCount > 0 && seasonWatched === epCount;
      return `<div class="ep-season${isOpen ? ' open' : ''}" data-season="${sNum}">
        <div class="ep-season-header" role="button" tabindex="0" aria-expanded="${isOpen}">
          <span class="ep-season-name">${escapeHtml(season.name || `Stagione ${sNum}`)}</span>
          <span class="ep-season-progress">${seasonWatched}/${epCount} · ${pct}%</span>
          <button type="button" class="ep-season-all" data-season="${sNum}" data-count="${epCount}" data-mark="${allDone ? 'off' : 'on'}" title="${allDone ? 'Togli la spunta a tutta la stagione' : 'Segna tutta la stagione come vista'}">
            <i class="fas ${allDone ? 'fa-rotate-left' : 'fa-check-double'}" aria-hidden="true"></i>
          </button>
          <i class="fas fa-chevron-down ep-season-chevron" aria-hidden="true"></i>
        </div>
        <div class="ep-season-body">${epsHtml || '<span class="ep-season-empty">Nessun episodio noto.</span>'}</div>
      </div>`;
    }).join('');

    const totalPct = totalEpisodes ? Math.round((totalWatched / totalEpisodes) * 100) : 0;
    container.innerHTML = `<h4><i class="fas fa-list-check"></i> Avanzamento episodi</h4>
      <div class="ep-total-bar"><div class="ep-total-fill" style="width:${totalPct}%"></div></div>
      <div class="ep-total-label">${totalWatched} di ${totalEpisodes} episodi · ${totalPct}%</div>
      <div class="ep-checklist">${seasonsHtml}</div>`;

    // Apri/chiudi stagione. Niente onclick inline nel markup: sarebbe l'unico
    // gestore in linea rimasto in tutto il file e non passerebbe una CSP.
    container.querySelectorAll('.ep-season-header').forEach(header => {
      const toggle = () => {
        const box = header.parentElement;
        const open = box.classList.toggle('open');
        header.setAttribute('aria-expanded', String(open));
      };
      header.onclick = (e) => { if (!e.target.closest('.ep-season-all')) toggle(); };
      header.onkeydown = (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        if (e.target.closest('.ep-season-all')) return;
        e.preventDefault();
        toggle();
      };
    });

    container.querySelectorAll('.ep-season-all').forEach(btn => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        const sNum = parseInt(btn.dataset.season, 10);
        const count = parseInt(btn.dataset.count, 10) || 0;
        markSeason(title, sNum, count, btn.dataset.mark === 'on');
        const ok = await saveWatchData();
        if (!ok) showError('Avanzamento salvato in locale, ma la sincronizzazione cloud non e\' riuscita (verra\' ritentata).');
        renderEpisodeChecklist();
        scheduleOuterRender();
      };
    });

    container.querySelectorAll('.ep-check input[type="checkbox"]').forEach(cb => {
      cb.onchange = async () => {
        markEpisode(title, parseInt(cb.dataset.season, 10), parseInt(cb.dataset.episode, 10), cb.checked);
        const ok = await saveWatchData();
        if (!ok) showError('Avanzamento salvato in locale, ma la sincronizzazione cloud non e\' riuscita (verra\' ritentata).');
        renderEpisodeChecklist();
        scheduleOuterRender();
      };
    });
  };

  // [5] Dove guardarla: disponibilità streaming/noleggio/acquisto (dati JustWatch via TMDB)
  const loadProviders = async () => {
    const body = modal.querySelector('#providersBody');
    if (!body) return;
    const prov = await fetchWatchProviders(details.id, details.movie_id);
    if (!document.body.contains(modal)) return;
    body.innerHTML = renderProvidersHtml(prov);
  };

  // [17/18] Confronto voto: il mio (se presente) vs quello della community TMDB,
  // sempre etichettati chiaramente per non confonderli. Mostrato solo qui nel
  // dettaglio, non sulla copertina/card in griglia.
  const myRatingEntry = ratingOf(title);
  const tmdbScoreNum = parseFloat(details.vote_average);
  const tmdbScore = isNaN(tmdbScoreNum) ? null : tmdbScoreNum;
  const myScore = myRatingEntry ? myRatingEntry.average : null;
  let ratingDeltaHtml = '';
  if (tmdbScore !== null && myScore !== null) {
    const delta = myScore - tmdbScore;
    const deltaAbs = Math.abs(delta).toFixed(1);
    if (Math.abs(delta) < 0.3) ratingDeltaHtml = `<div class="rating-compare-delta neutral">In linea con TMDB</div>`;
    else if (delta > 0) ratingDeltaHtml = `<div class="rating-compare-delta higher">+${deltaAbs} rispetto a TMDB — più generoso</div>`;
    else ratingDeltaHtml = `<div class="rating-compare-delta lower">-${deltaAbs} rispetto a TMDB — più severo</div>`;
  }
  const ratingCompareHtml = `<div class="detail-item rating-compare-item">
    <h4>Voto</h4>
    <div class="rating-compare-row">
      <div class="rating-compare-col"><div class="rating-compare-label"><i class="fas fa-globe"></i> TMDB</div><div class="rating-compare-value tmdb">${details.vote_average}<span>/10</span></div></div>
      <div class="rating-compare-divider"></div>
      <div class="rating-compare-col"><div class="rating-compare-label"><i class="fas fa-user"></i> Il mio voto</div><div class="rating-compare-value mine">${myScore !== null ? myScore.toFixed(1) : '—'}<span>${myScore !== null ? '/10' : ''}</span></div></div>
    </div>
    ${ratingDeltaHtml}
  </div>`;

  // [CAST] Sei nomi, con la foto quando c'è: abbastanza per riconoscere la serie,
  // non tanti da trasformare la scheda in un elenco.
  const castHtml = details.cast?.length ? `<div class="detail-row"><div class="detail-item"><h4><i class="fas fa-users"></i> Cast principale</h4><div class="cast-row">${details.cast.map(c => `<div class="cast-member">
      ${c.profile_path
        ? `<img class="cast-photo" src="https://image.tmdb.org/t/p/w185${escapeHtml(c.profile_path)}" alt="" loading="lazy">`
        : `<div class="cast-photo cast-photo-empty"><i class="fas fa-user"></i></div>`}
      <div class="cast-name">${escapeHtml(c.name)}</div>
      ${c.character ? `<div class="cast-character">${escapeHtml(c.character)}</div>` : ''}
    </div>`).join('')}</div></div></div>` : '';

  // [TRAILER] Nessun iframe incorporato: caricherebbe il player YouTube (e i suoi
  // cookie) all'apertura di ogni scheda. Si apre in una scheda nuova al click.
  const trailerHtml = details.trailer ? `<a class="trailer-link" href="https://www.youtube.com/watch?v=${encodeURIComponent(details.trailer.key)}" target="_blank" rel="noopener">
      <span class="trailer-play"><i class="fas fa-play"></i></span>
      <span class="trailer-text"><strong>Guarda il trailer</strong><span>${escapeHtml(details.trailer.name)}${details.trailer.lang === 'it' ? ' · in italiano' : ''}</span></span>
      <i class="fas fa-external-link-alt trailer-ext"></i>
    </a>` : '';

  const posterUrl = details.poster_path ? TMDB_IMG_LARGE + details.poster_path : PLACEHOLDER_IMG;
  modal.querySelector('.modal-body').innerHTML = `<div class="modal-poster-col"><img class="modal-poster" src="${escapeHtml(posterUrl)}" alt="${escapeHtml(title)}">${trailerHtml}</div><div class="modal-details"><div class="detail-row">${ratingCompareHtml}<div class="detail-item clickable" id="seasonsDetailItem"><h4>Stagioni</h4><p>${details.number_of_seasons}</p><div class="detail-hint"><i class="fas fa-list-ol"></i> Vedi episodi</div></div><div class="detail-item"><h4>Episodi</h4><p>${details.number_of_episodes}</p></div></div><div class="detail-row"><div class="detail-item"><h4>Genere</h4><p>${escapeHtml(details.genres)}</p></div><div class="detail-item"><h4>Stato</h4><p>${escapeHtml(details.status)}</p></div></div><div class="detail-row"><div class="detail-item"><h4>Trama</h4><p class="overview">${escapeHtml(details.overview)}</p></div></div>${castHtml}<div class="detail-row"><div class="detail-item" id="watchTimeContainer"></div></div>${isCurrentlyWatching ? `<div class="detail-row"><div class="detail-item" id="episodeChecklistContainer"></div></div>` : ''}<div class="detail-row"><div class="detail-item" id="providersContainer"><h4><i class="fas fa-tv"></i> Dove guardarla</h4><div id="providersBody" class="wt-providers-body"><i class="fas fa-circle-notch fa-spin"></i> Ricerca piattaforme...</div></div></div><div class="detail-row"><div class="detail-item" id="journalContainer"></div></div></div>`;
  const footer = document.createElement('div');
  footer.className = 'modal-footer';
  footer.innerHTML = `<a href="https://www.themoviedb.org/${details.movie_id ? `movie/${details.movie_id}` : `tv/${details.id}`}" target="_blank" rel="noopener" class="external-link"><i class="fas fa-external-link-alt"></i> Vedi su TMDB</a><div style="display:flex;gap:10px;">${findShowRef(title) ? '<button class="btn btn-secondary" id="matchDetailsBtn"><i class="fas fa-link btn-icon"></i> Serie sbagliata?</button>' : ''}<button class="btn btn-secondary" id="shareDetailsBtn"><i class="fas fa-share-nodes btn-icon"></i> Condividi</button><button class="btn btn-primary" id="closeDetailsBtn">Chiudi</button></div>`;
  modal.querySelector('.modal-content').appendChild(footer);
  footer.querySelector('#closeDetailsBtn').onclick = closeModal;
  const matchBtn = footer.querySelector('#matchDetailsBtn');
  if (matchBtn) matchBtn.onclick = () => { closeModal(); openMatchModal(title); };
  footer.querySelector('#shareDetailsBtn').onclick = () => shareShowCard(title);
  const seasonsItem = modal.querySelector('#seasonsDetailItem');
  if (seasonsItem) seasonsItem.onclick = () => openSeasonsBreakdown(details, title);

  renderWatchTimeBlock();
  renderJournalBlock();
  if (isCurrentlyWatching) renderEpisodeChecklist();
  loadProviders();
};

// [VOTO PER STAGIONE] Il riepilogo stagioni e' il punto naturale da cui votarle:
// e' l'unico posto dell'app in cui le stagioni sono gia' in fila una per una.
// Ogni riga mostra il voto (se c'e') e una stella che apre la modale di voto
// gia' impostata su quella stagione.
const openSeasonsBreakdown = (details, showTitle) => {
  const modal = document.createElement('div');
  modal.className = 'modal-overlay';
  const seasons = (details.seasons || []).filter(x => x.season_number > 0);
  const perSeason = seasons.length > 1; // stessa regola della modale voto
  const seasonsHtml = seasons.length ? seasons.map(x => {
    const name = x.name || `Stagione ${x.season_number}`;
    const r = seasonRatingOf(showTitle, x.season_number);
    const pill = r && typeof r.average === 'number'
      ? `<span class="season-item-rating ${SEASON_TIER_CLASS[ratingTier(r.average)]}" title="Il tuo voto per questa stagione">${r.average.toFixed(1)}</span>`
      : '';
    return `<div class="season-item">
      <div class="season-item-head"><div class="season-item-name">${escapeHtml(name)}</div>${pill}</div>
      <div class="season-item-right">
        <div class="season-item-episodes">${x.episode_count ?? '—'}<span>episodi</span></div>
        ${perSeason ? `<button type="button" class="season-rate-btn" data-season="${x.season_number}"
          aria-label="${r ? 'Modifica il voto di' : 'Vota'} ${escapeHtml(name)}"
          title="${r ? 'Modifica il voto' : 'Vota questa stagione'}">
          <i class="fas fa-star" aria-hidden="true"></i>
        </button>` : ''}
      </div>
    </div>`;
  }).join('') : `<div class="seasons-empty">Nessuna informazione sulle stagioni disponibile</div>`;

  const summary = seasonRatingSummary(showTitle);
  const summaryHtml = summary
    ? `<p class="seasons-summary">${summary.count} ${summary.count === 1 ? 'stagione votata' : 'stagioni votate'} · media ${summary.avg.toFixed(1)}${summary.count > 1 ? ` · migliore la ${summary.best.season}, peggiore la ${summary.worst.season}` : ''}</p>`
    : (perSeason ? `<p class="seasons-summary">Tocca la stella per votare una singola stagione.</p>` : '');

  modal.innerHTML = `<div class="modal-content seasons-modal"><div class="modal-header"><h2><i class="fas fa-layer-group" aria-hidden="true"></i> ${escapeHtml(showTitle)}</h2><button class="modal-close" aria-label="Chiudi">&times;</button></div><div class="seasons-list">${seasonsHtml}</div>${summaryHtml}<div class="modal-footer" style="justify-content:flex-end;"><button class="btn btn-primary" id="closeSeasonsBtn">Chiudi</button></div></div>`;
  mountModal(modal);
  const closeModal = () => modal.remove();
  modal.querySelector('.modal-close').onclick = closeModal;
  modal.querySelector('#closeSeasonsBtn').onclick = closeModal;
  modal.onclick = (e) => { if (e.target === modal) closeModal(); };
  modal.querySelectorAll('.season-rate-btn').forEach(btn => {
    btn.onclick = () => {
      closeModal();
      openRatingModal(showTitle, null, btn.dataset.season);
    };
  });
};

const RATING_CATS = [
  { key: 'cast', label: 'Cast', icon: 'fa-users' },
  { key: 'trama', label: 'Trama', icon: 'fa-book-open' },
  { key: 'ambientazione', label: 'Ambientazione', icon: 'fa-map-location-dot' },
  { key: 'colonna_sonora', label: 'Colonna Sonora', icon: 'fa-music' },
  { key: 'coinvolgimento', label: 'Coinvolgimento', icon: 'fa-fire' },
];

// ==================== [VOTO PER STAGIONE] ====================
// Una serie da otto stagioni aveva un solo voto. I cinque assi restano quelli
// (cast, trama, ambientazione, colonna sonora, coinvolgimento): cambia solo
// l'AMBITO a cui si riferiscono.
//
// Dove finiscono: ratingsData[titolo].seasons = { "1": {...5 assi, average,
// savedAt}, "2": {...} }. Dentro uno store gia' esistente, quindi:
//   - il backup li porta con se' senza toccare exportToFile/normalizeImport
//     (la convenzione del README vale: niente quarto store, niente nuova
//     chiave da aggiungere in due punti);
//   - la sincronizzazione Firestore li scrive gia', perche' salva il documento
//     ratings per intero;
//   - ratingsData resta indicizzato per TITOLO, come tutto il resto dell'app.
//
// Sono OPZIONALI e non entrano mai nella media generale: chi non li usa vede
// esattamente quello che vedeva prima. Il campo `average` della voce continua a
// essere il voto della serie, ed e' quello che leggono anelli, statistiche,
// consigli, confronto e ricerca.
const OVERALL_SCOPE = 'overall';

const seasonRatingsOf = (title) => {
  const entry = ratingsData[title];
  return (entry && entry.seasons && typeof entry.seasons === 'object') ? entry.seasons : {};
};

const seasonRatingOf = (title, seasonNumber) => seasonRatingsOf(title)[String(seasonNumber)] || null;

// L'ordinamento lessicografico mette "10" prima di "2": stesso inciampo di
// lastWatchedEpisode, stessa soluzione.
const seasonRatingEntries = (title) => Object.entries(seasonRatingsOf(title))
  .filter(([, v]) => v && typeof v.average === 'number')
  .sort((a, b) => parseInt(a[0], 10) - parseInt(b[0], 10));

// Nomi di classe scritti per intero e non composti con `season-rating-${tier}`:
// cosi' una ricerca nel codice (e il test sulle classi morte) collega ogni
// regola del foglio al punto che la usa.
const SEASON_TIER_CLASS = {
  good:  'season-rating-good',
  mid:   'season-rating-mid',
  bad:   'season-rating-bad',
  awful: 'season-rating-awful',
};

const seasonRatingSummary = (title) => {
  const entries = seasonRatingEntries(title);
  if (!entries.length) return null;
  const vals = entries.map(([, v]) => v.average);
  const best = entries[vals.indexOf(Math.max(...vals))];
  const worst = entries[vals.indexOf(Math.min(...vals))];
  return {
    count: entries.length,
    avg: vals.reduce((a, b) => a + b, 0) / vals.length,
    best: { season: best[0], average: best[1].average },
    worst: { season: worst[0], average: worst[1].average },
  };
};

const getVotableShows = () => {
  const shows = [];
  for (const cat of data) {
    // [v23] Per tipo: in corso, lista d'attesa e futuro non si votano a caso.
    if (!isNumberedCat(cat)) continue;
    for (const show of cat.shows) shows.push({ ...show, category: cat.name });
  }
  return shows;
};

// scope: OVERALL_SCOPE oppure il numero di stagione da cui partire.
const openRatingModal = async (title, posterOverride = null, scope = OVERALL_SCOPE) => {
  const overall = ratingsData[title] || {};
  const posterUrl = posterOverride || (await fetchPoster(title)) || PLACEHOLDER_IMG;

  // L'elenco delle stagioni arriva dalla cache dei dettagli: se la serie non e'
  // mai stata aperta il selettore non compare e la modale resta quella di
  // prima. Nessuna chiamata di rete in piu' solo per votare.
  const details = showDetailsCache.get(title);
  const seasonList = (details?.seasons || []).filter(x => x.season_number > 0);

  const scoresFor = (sc) => (sc === OVERALL_SCOPE ? (ratingsData[title] || {}) : (seasonRatingOf(title, sc) || {}));
  // Con una sola stagione (miniserie) "la stagione 1" e "la serie" sono la
  // stessa cosa: due voti per lo stesso oggetto sarebbero solo un modo di
  // contraddirsi. Il selettore compare da due stagioni in su.
  const perSeason = seasonList.length > 1;
  let currentScope = perSeason && seasonList.some(x => String(x.season_number) === String(scope)) ? String(scope) : OVERALL_SCOPE;

  const modal = document.createElement('div');
  modal.className = 'modal-overlay';
  const existing = scoresFor(currentScope);
  const slidersHtml = RATING_CATS.map(cat => {
    const val = existing[cat.key] !== undefined ? existing[cat.key] : 7;
    return `<div class="rating-category"><div class="rating-cat-header"><div class="rating-cat-label"><i class="fas ${cat.icon}"></i>${cat.label}</div><div class="rating-cat-value" id="val-${cat.key}">${val}</div></div><input type="range" class="rating-slider" id="slider-${cat.key}" min="0" max="10" step="1" value="${val}" aria-label="${cat.label}"><div class="rating-track-labels"><span>0</span><span>5</span><span>10</span></div></div>`;
  }).join('');
  const scopeHtml = perSeason ? `<div class="rating-scope">
      <label class="rating-scope-label" for="ratingScope">Cosa stai votando</label>
      <select id="ratingScope">
        <option value="${OVERALL_SCOPE}"${currentScope === OVERALL_SCOPE ? ' selected' : ''}>Serie intera${overall.average !== undefined ? ` — ${overall.average.toFixed(1)}` : ''}</option>
        ${seasonList.map(x => {
          const r = seasonRatingOf(title, x.season_number);
          const label = escapeHtml(x.name || `Stagione ${x.season_number}`);
          return `<option value="${x.season_number}"${currentScope === String(x.season_number) ? ' selected' : ''}>${label}${r ? ` — ${r.average.toFixed(1)}` : ''}</option>`;
        }).join('')}
      </select>
      <p class="rating-scope-note">I voti per stagione sono facoltativi e non entrano nella media della serie: quella resta il voto che dai alla serie intera.</p>
    </div>` : '';
  const initAvg = existing.average !== undefined ? existing.average.toFixed(1) : (RATING_CATS.reduce((s,c) => s + (existing[c.key] !== undefined ? existing[c.key] : 7), 0) / RATING_CATS.length).toFixed(1);
  modal.innerHTML = `<div class="modal-content rating-modal"><div class="modal-header"><h2><i class="fas fa-star"></i> Valuta Serie</h2><button class="modal-close" aria-label="Chiudi">&times;</button></div><div class="rating-modal-body"><div class="rating-show-header"><img class="rating-show-poster" src="${escapeHtml(posterUrl)}" alt="${escapeHtml(title)}"><div class="rating-show-meta"><h3>${escapeHtml(title)}</h3><p>Assegna un voto da 0 a 10 per ogni categoria</p><p class="rating-already" id="ratingAlready" ${overall.savedAt ? '' : 'hidden'}><i class="fas fa-check-circle" aria-hidden="true"></i> <span id="ratingAlreadyText">${overall.savedAt ? `Già valutata il ${new Date(overall.savedAt).toLocaleDateString('it-IT')}` : ''}</span></p></div></div>${scopeHtml}<div class="rating-categories" id="ratingCategories">${slidersHtml}</div><div class="rating-average-box"><div class="rating-average-label">Media voti</div><div class="rating-average-value" id="ratingAvgPreview">${initAvg}</div><div class="rating-average-stars" id="ratingAvgStars">${toStars(parseFloat(initAvg))}</div></div></div><div class="modal-footer"><button class="btn btn-secondary" id="cancelRating">Annulla</button><button class="btn btn-primary" id="saveRating"><i class="fas fa-save"></i> Salva Valutazione</button></div></div>`;
  mountModal(modal);
  const closeModal = () => modal.remove();
  modal.querySelector('.modal-close').onclick = closeModal;
  modal.querySelector('#cancelRating').onclick = closeModal;
  modal.onclick = (e) => { if (e.target === modal) closeModal(); };

  // [CSP] Prima gli slider usavano un attributo oninput inline che chiamava una
  // funzione globale su window: bastava a rendere impossibile una CSP severa, e
  // gli id (#slider-cast...) erano cercati su tutto il documento, quindi due
  // modali voto aperte insieme si sarebbero pestate i piedi. Ora i listener sono
  // agganciati qui e le ricerche sono limitate a questa modale.
  const updateAvgPreview = () => {
    const avg = RATING_CATS.reduce((sum, c) => sum + parseInt(modal.querySelector(`#slider-${c.key}`).value, 10), 0) / RATING_CATS.length;
    modal.querySelector('#ratingAvgPreview').textContent = avg.toFixed(1);
    modal.querySelector('#ratingAvgStars').textContent = toStars(avg);
  };
  for (const cat of RATING_CATS) {
    const slider = modal.querySelector(`#slider-${cat.key}`);
    slider.addEventListener('input', () => {
      modal.querySelector(`#val-${cat.key}`).textContent = slider.value;
      updateAvgPreview();
    });
  }

  // Cambiare ambito ricarica i cinque cursori con i voti di QUELL'ambito (o
  // con il 7 di default se non e' mai stato votato). Non salva: si salva col
  // pulsante, un ambito per volta, come prima.
  const loadScope = (sc) => {
    const vals = scoresFor(sc);
    for (const cat of RATING_CATS) {
      const v = vals[cat.key] !== undefined ? vals[cat.key] : 7;
      modal.querySelector(`#slider-${cat.key}`).value = v;
      modal.querySelector(`#val-${cat.key}`).textContent = v;
    }
    updateAvgPreview();
    const heading = modal.querySelector('.modal-header h2');
    if (heading) heading.innerHTML = `<i class="fas fa-star" aria-hidden="true"></i> ${sc === OVERALL_SCOPE ? 'Valuta Serie' : `Valuta Stagione ${escapeHtml(String(sc))}`}`;
    const already = modal.querySelector('#ratingAlready');
    const text = modal.querySelector('#ratingAlreadyText');
    if (already && text) {
      if (vals.savedAt) {
        text.textContent = `${sc === OVERALL_SCOPE ? 'Serie' : `Stagione ${sc}`} già valutata il ${new Date(vals.savedAt).toLocaleDateString('it-IT')}`;
        already.hidden = false;
      } else {
        already.hidden = true;
      }
    }
  };

  const scopeSelect = modal.querySelector('#ratingScope');
  if (scopeSelect) {
    scopeSelect.addEventListener('change', () => {
      currentScope = scopeSelect.value;
      loadScope(currentScope);
    });
    loadScope(currentScope);
  }

  modal.querySelector('#saveRating').onclick = async () => {
    const scores = {};
    for (const cat of RATING_CATS) scores[cat.key] = parseInt(modal.querySelector(`#slider-${cat.key}`).value);
    scores.average = calcAverage(scores);
    scores.savedAt = new Date().toISOString();

    if (currentScope === OVERALL_SCOPE) {
      // I voti per stagione vivono DENTRO questa voce: riscriverla senza
      // riportarli li cancellerebbe tutti a ogni rivalutazione della serie.
      const seasons = ratingsData[title]?.seasons;
      ratingsData[title] = seasons ? { ...scores, seasons } : scores;
    } else {
      // Votare una stagione non deve inventare un voto alla serie: se la serie
      // non e' mai stata valutata, resta senza voto e senza anello sulla card.
      const base = ratingsData[title] || {};
      ratingsData[title] = { ...base, seasons: { ...(base.seasons || {}), [currentScope]: scores } };
    }

    await saveRatings();
    closeModal();
    await render();
  };
};

// Riga "Stagione 3 — 8,4" con barra. Usata sia nel dettaglio voti sia nel
// riepilogo stagioni: stesse soglie di colore degli anelli sulle card.
const seasonRatingRowsHtml = (title, seasonList = null) => {
  const rated = seasonRatingsOf(title);
  const list = seasonList && seasonList.length
    ? seasonList.map(x => ({ n: String(x.season_number), name: x.name || `Stagione ${x.season_number}` }))
    : seasonRatingEntries(title).map(([n]) => ({ n, name: `Stagione ${n}` }));
  if (!list.length) return '';
  return list.map(({ n, name }) => {
    const r = rated[n];
    if (!r || typeof r.average !== 'number') {
      return `<div class="season-rating-row"><span class="season-rating-name">${escapeHtml(name)}</span><span class="season-rating-val season-rating-none">non votata</span></div>`;
    }
    const tier = ratingTier(r.average);
    return `<div class="season-rating-row ${SEASON_TIER_CLASS[tier]}">
      <span class="season-rating-name">${escapeHtml(name)}</span>
      <span class="season-rating-track"><span class="season-rating-fill" style="width:${(r.average * 10).toFixed(0)}%"></span></span>
      <span class="season-rating-val">${r.average.toFixed(1)}</span>
    </div>`;
  }).join('');
};

const openRatingDetails = (title) => {
  const entry = ratingOf(title);
  // Una serie puo' avere solo voti di stagione: in quel caso non c'e' un
  // dettaglio "generale" da mostrare, si va dritti alla modale di voto aperta
  // sulla prima stagione valutata.
  if (!entry) {
    const first = seasonRatingEntries(title)[0];
    if (first) { openRatingModal(title, null, first[0]); }
    return;
  }
  const modal = document.createElement('div');
  modal.className = 'modal-overlay';
  const summary = seasonRatingSummary(title);
  // Con i dettagli in cache si elencano TUTTE le stagioni, anche quelle non
  // votate: vedere quali mancano e' meta' dell'informazione. Senza, solo le
  // votate.
  const knownSeasons = (showDetailsCache.get(title)?.seasons || []).filter(x => x.season_number > 0);
  const ofTotal = knownSeasons.length ? ` su ${knownSeasons.length}` : '';
  const seasonsBlock = summary ? `<div class="season-ratings">
      <div class="season-ratings-title">Voti per stagione — ${summary.count}${ofTotal} ${summary.count === 1 ? 'votata' : 'votate'}, media ${summary.avg.toFixed(1)}${summary.count > 1 ? ` · migliore la ${summary.best.season} (${summary.best.average.toFixed(1)}), peggiore la ${summary.worst.season} (${summary.worst.average.toFixed(1)})` : ''}</div>
      ${seasonRatingRowsHtml(title, knownSeasons.length > 1 ? knownSeasons : null)}
    </div>` : '';
  const itemsHtml = RATING_CATS.map(cat => `<div class="rating-detail-item"><div class="rating-detail-item-label"><i class="fas ${cat.icon}"></i>${cat.label}</div><div class="rating-detail-item-value">${entry[cat.key]}<span style="font-size:14px;color:var(--text-muted)">/10</span></div><div class="rating-detail-bar"><div class="rating-detail-bar-fill" style="width:${entry[cat.key]*10}%"></div></div></div>`).join('');
  modal.innerHTML = `<div class="modal-content rating-modal"><div class="modal-header"><h2>${escapeHtml(title)}</h2><button class="modal-close" aria-label="Chiudi">&times;</button></div><div style="padding:24px 28px;"><p style="color:var(--text-muted);font-size:13px;margin:0 0 8px 0;">${entry.savedAt ? `Valutata il ${new Date(entry.savedAt).toLocaleDateString('it-IT', {day:'2-digit',month:'long',year:'numeric'})}` : ''}</p><div class="rating-detail-grid">${itemsHtml}</div><div class="rating-big-avg"><div class="rating-average-stars" style="font-size:20px;letter-spacing:3px;">${toStars(entry.average)}</div><div class="rating-big-avg-val">${entry.average.toFixed(1)}</div><div class="rating-big-avg-label">Media generale</div></div>${seasonsBlock}</div><div class="modal-footer" style="justify-content:flex-end;gap:10px;"><button class="btn btn-secondary" id="reRateBtn"><i class="fas fa-edit"></i> Modifica</button><button class="btn btn-primary" id="closeRatingDetail">Chiudi</button></div></div>`;
  mountModal(modal);
  const closeModal = () => modal.remove();
  modal.querySelector('.modal-close').onclick = closeModal;
  modal.querySelector('#closeRatingDetail').onclick = closeModal;
  modal.onclick = (e) => { if (e.target === modal) closeModal(); };
  modal.querySelector('#reRateBtn').onclick = () => { closeModal(); openRatingModal(title); };
};

const openRandomRating = async () => {
  const shows = getVotableShows();
  if (!shows.length) {
    showError('Nessuna serie disponibile per la valutazione.');
    return;
  }
  // Escludi le serie già valutate
  const unratedShows = shows.filter(show => !ratingOf(show.title));
  if (!unratedShows.length) {
    showToast('Tutte le serie sono state valutate!', 'success');
    return;
  }
  const picked = unratedShows[Math.floor(Math.random() * unratedShows.length)];
  await openRatingModal(picked.title, picked.poster || null);
};

// ==================== STATISTICS ====================
// [v16] Riscritta. La versione precedente aveva tre errori di conto e uno di
// impaginazione:
//   - una serie con progresso "0" partiva da views = 1 e non veniva mai
//     azzerata: le serie "da vedere" risultavano viste una volta e aggiungevano
//     al tempo di visione TUTTI i loro episodi (le 4.810 ore erano gonfiate);
//   - "Sto guardando" contava la serie intera, non gli episodi visti;
//   - "Serie aggiunte per mese" leggeva addedAt, che ensureSchema imposta a
//     "adesso" per ogni serie che non ce l'ha: 148 serie su 149 risultavano
//     aggiunte lo stesso giorno. Il grafico mensile ora legge il diario;
//   - due colonne scritte inline (style="grid-template-columns:1fr 1fr"), che
//     nessuna media query poteva annullare: su telefono "Piu' viste" usciva
//     dal bordo.
// Il calcolo (computeStatistics) e' separato dal disegno, cosi' i test lo
// verificano senza passare dall'HTML.
//
// [v22] "Osservatorio": stesso calcolo, disegno e interazione nuovi.
//   - In apertura il Nucleo: un anello col tempo (visto, rewatch, resta, lista
//     d'attesa) e attorno un raggio per ogni serie vista o in corso, lungo
//     quanto il tempo che ci hai passato e colorato col tuo voto. Il centro e'
//     il lettore: passando (o toccando, o scorrendo con le frecce) su un raggio
//     mostra quella serie; un clic apre la scheda.
//   - Voti: spettro a colonne cliccabili (mostra le serie di quella fascia),
//     impronta a cinque assi su cui si sovrappone la serie su cui passi.
//   - Tu e il pubblico: dispersione voto tuo / voto TMDB, la diagonale e' "la
//     pensiamo uguale".
//   - Generi, reti, decenni, tag e mesi del diario si aprono sulle serie che
//     contengono.
//   - Il calcolo resta in computeStatistics; aggiunge solo i titoli dietro a
//     ogni conteggio (orbit, titles, distTitles, finishedTitles...).
//   - Niente stile inline oltre a larghezze e altezze delle barre: le forme
//     sono SVG con attributi, il resto passa da styles.css.

const STATS_CAT_ICON = { watching: 'fa-play', future: 'fa-hourglass-half', todo: 'fa-bookmark', custom: 'fa-folder' };

// Una serie e' in uno di tre stati. La categoria "Sto guardando" vince su
// tutto; poi conta il numero di visioni (0 = da vedere); una serie senza
// numero in "Da vedere"/"Da vedere in futuro" e' in attesa, altrove e' vista.
const libraryStateOf = (show, catType) => {
  if (catType === 'watching') return 'watching';
  const v = viewsOf(show);
  if (v === 0) return 'todo';
  if (v === null && (catType === 'future' || catType === 'todo')) return 'todo';
  return 'seen';
};

const TMDB_STATUS_GROUP = { 'Ended': 'ended', 'Returning Series': 'returning', 'Canceled': 'canceled', 'In Production': 'returning' };

const fmtInt = (n) => Math.round(n).toLocaleString('it-IT');
const fmtDec = (n, digits = 1) => Number(n).toLocaleString('it-IT', { minimumFractionDigits: digits, maximumFractionDigits: digits });
const fmtHours = (min) => {
  const h = min / 60;
  return h >= 100 ? `${fmtInt(h)} h` : `${fmtDec(h, h < 10 ? 1 : 0)} h`;
};
const monthKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;

// [v19] Visioni intere di una serie vista: ogni giro iniziato conta. "3" sono
// 3 visioni, "1,5" sono 2 (il secondo giro e' a meta'), "0,5" e' 1 (la serie e'
// gia' fra le viste, quindi non puo' pesare meno di una). Cosi' le visioni non
// sono mai meno delle serie viste e il totale resta un numero intero.
const viewingsOf = (v) => Math.max(1, Math.ceil(v ?? 1));

// Fasce dello spettro: <=4, 5, 6, 7, 8, 9, 10. Un 7,9 e' un 7: si legge come "da sette".
const ratingBand = (v) => (v < 5 ? 0 : Math.min(6, Math.floor(v) - 4));

// [v24] La libreria raccolta per serie, non per copia. Una serie e' la stessa
// se ha lo stesso ID TMDB, oppure (senza ID) lo stesso titolo a meno delle
// maiuscole. Per ogni serie: le sue copie, la prima vista, la prima in corso,
// i titoli con cui compare e l'unione dei tag. byCategory tiene le copie per
// categoria (una sola per serie dentro la stessa categoria), per le righe
// della tabella Categorie.
const librarySeries = ({ includeFuture = true, includeWatching = true } = {}) => {
  const idByTitle = new Map();
  for (const cat of data) for (const show of cat.shows) {
    if (show.tmdbId) idByTitle.set(String(show.title).trim().toLowerCase(), show.tmdbId);
  }
  const keyOf = (show) => {
    const t = String(show.title).trim().toLowerCase();
    const id = show.tmdbId || idByTitle.get(t);
    return id ? `tmdb:${id}` : `t:${t}`;
  };
  const byKey = new Map();
  const byCategory = [];
  for (const cat of data) {
    const catType = categoryTypeOf(cat);
    if (!includeFuture && catType === 'future') continue;
    if (!includeWatching && catType === 'watching') continue;
    const inCat = new Set();
    const copies = [];
    for (const show of cat.shows) {
      const key = keyOf(show);
      if (inCat.has(key)) continue;
      inCat.add(key);
      const copy = { show, cat, catType, state: libraryStateOf(show, catType) };
      copies.push(copy);
      let e = byKey.get(key);
      if (!e) { e = { key, copies: [], first: copy, seen: null, watching: null, titles: [], tags: new Set() }; byKey.set(key, e); }
      e.copies.push(copy);
      if (copy.state === 'seen' && !e.seen) e.seen = copy;
      if (copy.state === 'watching' && !e.watching) e.watching = copy;
      if (!e.titles.includes(show.title)) e.titles.push(show.title);
      (show.tags || []).forEach(t => e.tags.add(t));
    }
    byCategory.push({ cat, catType, copies });
  }
  return { items: [...byKey.values()], byCategory };
};

const computeStatistics = ({ includeFuture = true, includeWatching = true } = {}) => {
  const st = {
    shows: 0, seen: 0, watching: 0, todo: 0, missingDetails: 0,
    uniqueEpisodes: 0, rewatchEpisodes: 0, seasonsSeen: 0, totalViews: 0,
    viewings: 0, rewatchViews: 0, rewatchedShows: 0,
    // [v31] Cio' che i filtri aggiungono ai due numeri grandi della Panoramica:
    // serie in corso mai finite, serie "in futuro" mai viste, giri iniziati.
    ongoingNew: 0, futureNew: 0, ongoingViews: 0,
    seenMin: 0, rewatchMin: 0, remainingMin: 0, backlogMin: 0,
    // Serie con visioni a 0 dentro una categoria numerata: hanno il numerino
    // sul poster ma non sono "viste" (badge "Da vedere"). Spiega lo scarto
    // fra l'ultimo numerino della libreria e "Serie viste".
    todoInNumbered: [],
    // [v24] Serie gia' viste che sono di nuovo in "Sto guardando": contano sia
    // fra le viste sia fra quelle in corso (watching), una volta sola in shows.
    rewatching: [],
    categories: [], rewatched: [], inProgress: [],
    genres: new Map(), networks: new Map(), decades: new Map(), tags: new Map(),
    tmdbStatus: { ended: 0, returning: 0, canceled: 0, other: 0 },
    awaitingSeason: 0, withNewEpisodes: 0,
    rated: [], seasonRated: [],
    finished: [], startedByMonth: {}, finishedByMonth: {},
    // [v22] Un elemento per ogni serie vista o in corso, nell'ordine della
    // libreria: e' l'orbita del Nucleo.
    orbit: [],
  };
  const startedTitles = {}, finishedTitles = {};
  const bump = (map, key, rating, title) => {
    const e = map.get(key) || { count: 0, ratingSum: 0, rated: 0, titles: [] };
    e.count++;
    if (typeof rating === 'number') { e.ratingSum += rating; e.rated++; }
    if (title) e.titles.push(title);
    map.set(key, e);
  };
  const push = (obj, key, value) => { (obj[key] = obj[key] || []).push(value); };

  // [v24] Una serie puo' stare in piu' categorie: Dexter vista quattro volte in
  // "Serial killer" e di nuovo in "Sto guardando" per il quinto giro. Fino alla
  // v23 contava solo la PRIMA copia incontrata: con "Sto guardando" acceso
  // Dexter era "in corso" e usciva dalle serie viste (149), spento tornava vista
  // (150), e le sue quattro visioni sparivano dal tempo totale. Ora le copie si
  // raccolgono prima per serie e lo stato si decide guardandole tutte: vista se
  // almeno una copia lo dice, e se in piu' sta in "Sto guardando" e' un rewatch
  // in corso. Cosi' accendere un filtro non puo' mai togliere una serie vista.
  // La serie e' la stessa anche con due titoli scritti diversi ("Dexter
  // resurrection" e "Dexter: Resurrection"): conta l'ID TMDB.
  const series = librarySeries({ includeFuture, includeWatching });
  for (const { cat, catType, copies } of series.byCategory) {
    const catAgg = { name: cat.name, type: catType, shows: 0, seen: 0, views: 0, ratingSum: 0, rated: 0 };
    for (const { show, state } of copies) {
      catAgg.shows++;
      if (state === 'seen') { catAgg.seen++; catAgg.views += viewingsOf(viewsOf(show) ?? 1); }
      const rating = ratingOf(show.title)?.average;
      if (typeof rating === 'number') { catAgg.ratingSum += rating; catAgg.rated++; }
    }
    if (catAgg.shows) st.categories.push(catAgg);
  }

  for (const e of series.items) {
    st.shows++;
    // La copia che da' titolo, categoria e numero di visioni: quella vista,
    // altrimenti quella in corso, altrimenti la prima.
    const main = e.seen || e.watching || e.first;
    const title = main.show.title;
    const titles = e.titles;
    const d = titles.map(t => showDetailsCache.get(t)).find(Boolean) || null;
    if (!d) st.missingDetails++;
    const runtime = d?.episode_run_time?.[0] || 42;
    const episodes = d?.number_of_episodes || 0;
    const ratingTitle = [title, ...titles].find(t => ratingOf(t)) || title;
    const rating = ratingOf(ratingTitle)?.average;
    let showMin = 0;
    let showViews = null;

    if (e.seen) {
      const show = e.seen.show;
      st.seen++;
      const v = viewsOf(show) ?? 1;
      showViews = v;
      st.totalViews += v;
      // [v19] Serie viste e visioni: due serie viste tre volte sono 2 e 6.
      const n = viewingsOf(v);
      st.viewings += n;
      if (n > 1) { st.rewatchViews += n - 1; st.rewatchedShows++; }
      const unique = episodes * Math.min(v, 1);
      const rewatch = episodes * Math.max(0, v - 1);
      st.uniqueEpisodes += unique; st.rewatchEpisodes += rewatch;
      st.seenMin += unique * runtime; st.rewatchMin += rewatch * runtime;
      showMin = (unique + rewatch) * runtime;
      st.seasonsSeen += Math.round((d?.number_of_seasons || show.seasons_count || 0) * Math.min(v, 1));
      if (v > 1) st.rewatched.push({ title, views: v, cat: e.seen.cat.name });
      const group = TMDB_STATUS_GROUP[d?.status] || (d ? 'other' : null);
      if (group) st.tmdbStatus[group]++;
      if (group === 'returning') st.awaitingSeason++;
    }
    if (e.watching) {
      // Gli episodi spuntati stanno sotto il titolo della copia in corso.
      const wTitle = e.watching.show.title;
      const prog = computeEpisodeProgress(wTitle);
      const watched = prog?.watched || 0;
      const total = prog?.total || episodes;
      st.watching++;
      if (!e.seen) st.ongoingNew++;
      // Il giro in corso e' una visione in piu', salvo quando le visioni della
      // serie sono gia' a meta' ("1,5"): li' viewingsOf l'ha gia' contato.
      if (!e.seen || Number.isInteger(viewsOf(e.seen.show) ?? 1)) st.ongoingViews++;
      if (e.seen) {
        // Gia' fra le viste: rewatch o stagione nuova, in entrambi i casi gli
        // episodi spuntati sono tempo in piu' sopra le visioni gia' contate.
        st.rewatching.push(wTitle);
        st.rewatchEpisodes += watched;
        st.rewatchMin += watched * runtime;
      } else {
        st.uniqueEpisodes += watched;
        st.seenMin += watched * runtime;
      }
      showMin += watched * runtime;
      const left = Math.max(0, total - watched) * runtime;
      st.remainingMin += left;
      st.inProgress.push({ title: wTitle, watched, total, pct: total ? Math.round((watched / total) * 100) : 0, leftMin: left, eta: etaLabel(paceOf(wTitle)), rewatch: !!e.seen });
    }
    if (!e.seen && !e.watching) {
      st.todo++;
      st.backlogMin += episodes * runtime;
      if (e.copies.some(c => c.catType === 'future')) st.futureNew++;
      if (e.copies.some(c => c.catType === 'custom')) st.todoInNumbered.push(title);
    }

    if (e.seen || e.watching) {
      st.orbit.push({ title, cat: main.cat.name, min: showMin, rating: typeof rating === 'number' ? rating : null, live: !!e.watching, views: showViews });
      if (d?.next_episode_to_air) st.withNewEpisodes++;
      (d?.genre_names || []).forEach(g => bump(st.genres, g, rating, title));
      String(d?.networks || '').split(', ').filter(n => n && n !== 'N/A').forEach(n => bump(st.networks, n, rating, title));
      const year = parseInt(String(d?.first_air_date || '').slice(0, 4), 10);
      if (year > 1900) bump(st.decades, Math.floor(year / 10) * 10, rating, title);
    }
    e.tags.forEach(t => bump(st.tags, t, rating, title));

    if (typeof rating === 'number') {
      const r = ratingOf(ratingTitle);
      const tmdb = parseFloat(d?.vote_average);
      st.rated.push({ title: ratingTitle, avg: rating, cat: main.cat.name, entry: r, tmdb: Number.isFinite(tmdb) && tmdb > 0 ? tmdb : null });
    }
    for (const t of titles) {
      for (const [season, v] of seasonRatingEntries(t)) st.seasonRated.push({ title: t, season, avg: v.average, entry: v });
      const w = watchData[t];
      if (w?.startedAt) { const m = w.startedAt.slice(0, 7); st.startedByMonth[m] = (st.startedByMonth[m] || 0) + 1; push(startedTitles, m, t); }
      if (w?.finishedAt) { const m = w.finishedAt.slice(0, 7); st.finishedByMonth[m] = (st.finishedByMonth[m] || 0) + 1; push(finishedTitles, m, t); }
      const sum = computeWatchSummary(w);
      if (sum?.type === 'done') {
        const days = Math.max(1, sum.days);
        st.finished.push({ title: t, days, episodes, perDay: episodes ? episodes / days : null });
      }
    }
  }

  // [v31] I numeri grandi seguono i filtri; seen e viewings restano puliti.
  st.seenShown = st.seen + st.ongoingNew + st.futureNew;
  st.viewingsShown = st.viewings + st.ongoingViews + st.futureNew;

  // ---- derivati sui voti ----
  const vals = st.rated.map(r => r.avg).sort((a, b) => a - b);
  st.ratingMean = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
  st.ratingMedian = vals.length
    ? (vals.length % 2 ? vals[(vals.length - 1) / 2] : (vals[vals.length / 2 - 1] + vals[vals.length / 2]) / 2)
    : null;
  st.distribution = [0, 0, 0, 0, 0, 0, 0];
  st.distTitles = st.distribution.map(() => []);
  for (const r of st.rated) { const b = ratingBand(r.avg); st.distribution[b]++; st.distTitles[b].push(r); }
  st.axes = RATING_CATS.map(c => {
    const withAxis = st.rated.filter(r => typeof r.entry?.[c.key] === 'number');
    return { ...c, avg: withAxis.length ? withAxis.reduce((a, r) => a + r.entry[c.key], 0) / withAxis.length : null };
  });
  const byRating = [...st.rated].sort((a, b) => b.avg - a.avg || a.title.localeCompare(b.title));
  st.topRated = byRating.slice(0, 5);
  st.bottomRated = byRating.length > 8 ? byRating.slice(-3).reverse() : [];
  const vsTmdb = st.rated.filter(r => r.tmdb !== null).map(r => ({ ...r, diff: r.avg - r.tmdb }));
  st.vsTmdb = {
    count: vsTmdb.length,
    meanDiff: vsTmdb.length ? vsTmdb.reduce((a, r) => a + r.diff, 0) / vsTmdb.length : null,
    above: [...vsTmdb].filter(r => r.diff > 0).sort((a, b) => b.diff - a.diff).slice(0, 3),
    below: [...vsTmdb].filter(r => r.diff < 0).sort((a, b) => a.diff - b.diff).slice(0, 3),
    all: vsTmdb,
  };
  st.seasonRated.sort((a, b) => b.avg - a.avg);

  // ---- derivati sul diario ----
  st.rewatched.sort((a, b) => b.views - a.views || a.title.localeCompare(b.title));
  st.inProgress.sort((a, b) => b.pct - a.pct);
  st.avgDaysToFinish = st.finished.length ? st.finished.reduce((a, f) => a + f.days, 0) / st.finished.length : null;
  st.fastestBinge = st.finished.filter(f => f.perDay).sort((a, b) => b.perDay - a.perDay)[0] || null;
  const now = new Date();
  st.months = [];
  for (let i = 11; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const key = monthKey(d);
    st.months.push({
      key,
      label: d.toLocaleString('it-IT', { month: 'short' }).replace('.', ''),
      long: d.toLocaleString('it-IT', { month: 'long', year: 'numeric' }),
      finished: st.finishedByMonth[key] || 0,
      started: st.startedByMonth[key] || 0,
      finishedTitles: finishedTitles[key] || [],
      startedTitles: startedTitles[key] || [],
    });
  }
  return st;
};

// ---------- pezzi di disegno ----------
const STATS_TIER_CLASS = { good: 'stx-good', mid: 'stx-mid', bad: 'stx-bad', awful: 'stx-awful' };
const statsTier = (v) => (typeof v === 'number' ? STATS_TIER_CLASS[ratingTier(v)] : 'stx-none');
// Voti con la virgola, come il resto dei numeri delle statistiche.
const fmtVote = (v) => fmtDec(v, 1);
const statsPill = (v, title = '') => `<span class="stx-pill ${statsTier(v)}"${title ? ` title="${escapeHtml(title)}"` : ''}>${fmtVote(v)}</span>`;
const STATS_EMPTY = '<p class="stx-empty">Nessun dato ancora.</p>';

// Unita' del lettore centrale: il tempo si legge meglio in giorni o settimane
// quando le ore sono migliaia.
const STATS_UNITS = [
  { key: 'h', label: 'ore', per: 60 },
  { key: 'd', label: 'giorni', per: 1440 },
  { key: 'w', label: 'settimane', per: 10080 },
];
const fmtSpan = (min, unit) => {
  const v = min / unit.per;
  return v >= 100 ? fmtInt(v) : fmtDec(v, v < 10 ? 1 : 0);
};

// ---- geometria SVG (angolo 0 in alto, senso orario) ----
const polarXY = (cx, cy, r, a) => [cx + r * Math.sin(a), cy - r * Math.cos(a)];
const round1 = (n) => Math.round(n * 10) / 10;
const arcPath = (cx, cy, r, a0, a1) => {
  // Un arco da 360 gradi ha inizio e fine coincidenti e non si disegna:
  // si spezza in due meta'.
  if (a1 - a0 >= Math.PI * 2 - 1e-4) return `${arcPath(cx, cy, r, a0, a0 + Math.PI)}${arcPath(cx, cy, r, a0 + Math.PI, a0 + Math.PI * 2 - 1e-4).replace(/^M[^A]+/, '')}`;
  const [x0, y0] = polarXY(cx, cy, r, a0);
  const [x1, y1] = polarXY(cx, cy, r, a1);
  return `M${round1(x0)} ${round1(y0)}A${r} ${r} 0 ${a1 - a0 > Math.PI ? 1 : 0} 1 ${round1(x1)} ${round1(y1)}`;
};
// Curva monotona (Fritsch-Carlson): passa per i punti senza scendere sotto lo
// zero fra un mese e l'altro, come farebbe una Catmull-Rom.
const smoothPath = (pts) => {
  const n = pts.length;
  if (n < 2) return '';
  const dx = [], m = [];
  for (let i = 0; i < n - 1; i++) { dx[i] = pts[i + 1][0] - pts[i][0]; m[i] = (pts[i + 1][1] - pts[i][1]) / dx[i]; }
  const t = [m[0]];
  for (let i = 1; i < n - 1; i++) t[i] = m[i - 1] * m[i] <= 0 ? 0 : (m[i - 1] + m[i]) / 2;
  t[n - 1] = m[n - 2];
  for (let i = 0; i < n - 1; i++) {
    if (m[i] === 0) { t[i] = 0; t[i + 1] = 0; continue; }
    const a = t[i] / m[i], b = t[i + 1] / m[i], s = a * a + b * b;
    if (s > 9) { const k = 3 / Math.sqrt(s); t[i] = k * a * m[i]; t[i + 1] = k * b * m[i]; }
  }
  let d = `M${round1(pts[0][0])} ${round1(pts[0][1])}`;
  for (let i = 0; i < n - 1; i++) {
    const h = dx[i] / 3;
    d += `C${round1(pts[i][0] + h)} ${round1(pts[i][1] + t[i] * h)} ${round1(pts[i + 1][0] - h)} ${round1(pts[i + 1][1] - t[i + 1] * h)} ${round1(pts[i + 1][0])} ${round1(pts[i + 1][1])}`;
  }
  return d;
};

// ---- contenitori ----
const statsSection = (id, title, body, { sub = '', quiet = false } = {}) => `
  <section class="stx-section" id="stx-sec-${id}" aria-labelledby="stx-h-${id}">
    <div class="stx-section-head${quiet ? ' sr-only' : ''}">
      <h3 class="stx-section-title" id="stx-h-${id}">${title}</h3>
      ${sub ? `<p class="stx-section-sub">${sub}</p>` : ''}
    </div>
    ${body}
  </section>`;

const statsPlate = (title, body, { sub = '', wide = false, drill = false } = {}) => `
  <div class="stx-plate${wide ? ' stx-wide' : ''}">
    ${title ? `<h4 class="stx-plate-title">${title}${sub ? `<span class="stx-plate-sub">${sub}</span>` : ''}</h4>` : ''}
    ${body}
    ${drill ? '<div class="stx-drill" hidden></div>' : ''}
  </div>`;

// Lettura con il numero grande, l'etichetta sopra e, se c'e', un indicatore
// che dice "quanto" di quel numero (quota, media su 10...).
const statsKpi = (label, value, sub = '', { meter = null, meterLabel = '', tier = '' } = {}) => `
  <div class="stx-kpi">
    <span class="stx-kpi-label">${label}</span>
    <span class="stx-kpi-value">${value}</span>
    ${sub ? `<span class="stx-kpi-sub">${sub}</span>` : ''}
    ${meter != null ? `<span class="stx-meter${tier ? ` ${tier}` : ''}" role="img" aria-label="${escapeHtml(meterLabel)}" title="${escapeHtml(meterLabel)}"><span class="stx-meter-fill" style="width:${Math.max(0, Math.min(100, meter * 100))}%"></span></span>` : ''}
  </div>`;

// Barre orizzontali cliccabili: ognuna apre le serie che conta.
const statsBars = (rows, drillKey) => {
  if (!rows.length) return STATS_EMPTY;
  const max = Math.max(...rows.map(r => r.value), 1);
  return `<div class="stx-bars">${rows.map((r, i) => `
    <button type="button" class="stx-bar-row" data-drill="${drillKey}:${i}" aria-expanded="false"
      aria-label="${escapeHtml(`${r.label}: ${r.value} serie${r.rating != null ? `, voto medio ${fmtVote(r.rating)}` : ''}. Mostra le serie`)}">
      <span class="stx-bar-label">${escapeHtml(r.label)}</span>
      <span class="stx-bar-track"><span class="stx-bar-fill" style="width:${(r.value / max) * 100}%"></span></span>
      <span class="stx-bar-value">${fmtInt(r.value)}</span>
      ${r.rating != null ? statsPill(r.rating, 'Voto medio') : '<span class="stx-pill stx-pill-empty">—</span>'}
    </button>`).join('')}</div>`;
};

// Colonne luminose (spettro dei voti, decenni). Una colonna vuota non si apre.
const statsPillars = (cols, label) => {
  const max = Math.max(...cols.map(c => c.value), 1);
  return `<div class="stx-pillars" role="group" aria-label="${escapeHtml(label)}">${cols.map(c => `
    <button type="button" class="stx-pillar${c.cls ? ` ${c.cls}` : ''}" ${c.value ? `data-drill="${c.drill}" aria-expanded="false"` : 'disabled'} aria-label="${escapeHtml(c.aria)}">
      <span class="stx-pillar-value">${c.value ? fmtInt(c.value) : ''}</span>
      <span class="stx-pillar-track"><span class="stx-pillar-fill" style="height:${(c.value / max) * 100}%"></span></span>
      <span class="stx-pillar-label">${escapeHtml(c.label)}</span>
    </button>`).join('')}</div>`;
};

// Barra impilata con legenda. `parts`: { label, value, display, cls }.
const statsStack = (parts, label) => {
  const total = parts.reduce((a, p) => a + p.value, 0);
  if (!total) return STATS_EMPTY;
  return `<div class="stx-stack" role="img" aria-label="${escapeHtml(label)}">${parts.filter(p => p.value > 0)
    .map(p => `<span class="stx-stack-seg ${p.cls}" style="flex-grow:${p.value}" title="${escapeHtml(p.label)}: ${p.display}"></span>`).join('')}</div>
    <ul class="stx-legend">${parts.map(p => `<li><span class="stx-dot ${p.cls}" aria-hidden="true"></span>${escapeHtml(p.label)}<b>${p.display}</b></li>`).join('')}</ul>`;
};

// Elenco di serie: ogni titolo apre la scheda dei dettagli sopra le statistiche.
// `axes` (i cinque voti) fa comparire la serie sull'impronta quando ci passi.
const statsList = (items, { ordered = true } = {}) => {
  if (!items.length) return STATS_EMPTY;
  const tag = ordered ? 'ol' : 'ul';
  return `<${tag} class="stx-list">${items.map((it, i) => `
    <li class="stx-list-item"${it.axes ? ` data-axes="${it.axes.join(',')}" data-axes-label="${escapeHtml(it.axesLabel || it.title)}"` : ''}>
      ${ordered ? `<span class="stx-rank">${i + 1}</span>` : ''}
      <button type="button" class="stx-list-main" data-title="${escapeHtml(it.title)}">
        <span class="stx-list-title">${escapeHtml(it.title)}</span>
        ${it.sub ? `<span class="stx-list-sub">${it.sub}</span>` : ''}
      </button>
      ${it.value ?? ''}
    </li>`).join('')}</${tag}>`;
};
const axesOf = (entry) => {
  if (!entry) return null;
  const v = RATING_CATS.map(c => entry[c.key]);
  return v.every(x => typeof x === 'number') ? v : null;
};

// ---- il Nucleo ----
const NUCLEUS = { c: 300, guide: 112, ring: 146, catR: 168, orbit0: 178, orbitMax: 280 };

const timeSegments = (st) => [
  { key: 'seen', label: 'Visto', min: st.seenMin, cls: 'stx-seg-seen' },
  { key: 'rewatch', label: 'Rewatch', min: st.rewatchMin, cls: 'stx-seg-rewatch' },
  { key: 'left', label: 'Resta sulle serie in corso', min: st.remainingMin, cls: 'stx-seg-left' },
  { key: 'todo', label: "Lista d'attesa", min: st.backlogMin, cls: 'stx-seg-todo' },
];

const layoutRing = (segs) => {
  const total = segs.reduce((s, x) => s + x.min, 0);
  const live = segs.filter(s => s.min > 0).length;
  const gap = live > 1 ? 0.04 : 0;
  const avail = Math.PI * 2 - gap * live;
  let a = gap / 2;
  return segs.map(s => {
    if (!(s.min > 0) || !total) return { ...s, a0: null, a1: null, pct: 0 };
    const span = (avail * s.min) / total;
    const out = { ...s, a0: a, a1: a + span, pct: s.min / total };
    a += span + gap;
    return out;
  });
};

// Raggi raggruppati per categoria, nell'ordine della libreria; dentro una
// categoria dal piu' lungo al piu' corto. La lunghezza segue la radice del
// tempo: una serie da 200 ore non schiaccia a zero un film-evento da 2.
const layoutOrbit = (orbit) => {
  const groups = [];
  for (const o of orbit) {
    let g = groups[groups.length - 1];
    if (!g || g.cat !== o.cat) { g = { cat: o.cat, items: [] }; groups.push(g); }
    g.items.push(o);
  }
  groups.forEach(g => g.items.sort((a, b) => b.min - a.min || a.title.localeCompare(b.title)));
  const n = orbit.length;
  const gap = groups.length > 1 ? Math.min(0.07, (Math.PI * 2 * 0.22) / groups.length) : 0;
  const step = n ? (Math.PI * 2 - gap * groups.length) / n : 0;
  const maxMin = Math.max(1, ...orbit.map(o => o.min));
  const span = NUCLEUS.orbitMax - NUCLEUS.orbit0 - 6;
  const spikes = [], arcs = [];
  let a = gap / 2;
  groups.forEach((g, gi) => {
    const start = a;
    for (const o of g.items) {
      spikes.push({ ...o, a: a + step / 2, len: 6 + Math.sqrt(o.min / maxMin) * span, group: gi });
      a += step;
    }
    arcs.push({ cat: g.cat, a0: start, a1: a, count: g.items.length, min: g.items.reduce((s, o) => s + o.min, 0) });
    a += gap;
  });
  return { spikes, arcs, step };
};

const renderNucleus = (st, unit) => {
  const { c } = NUCLEUS;
  const orbit = layoutOrbit(st.orbit);
  const ring = layoutRing(timeSegments(st));
  const total = st.seenMin + st.rewatchMin;
  const spikeLine = (s, i, withData) => {
    const [x0, y0] = polarXY(c, c, NUCLEUS.orbit0, s.a);
    const [x1, y1] = polarXY(c, c, NUCLEUS.orbit0 + s.len, s.a);
    return `<line class="stx-spike ${statsTier(s.rating)}"${withData ? ` data-i="${i}"` : ''} x1="${round1(x0)}" y1="${round1(y0)}" x2="${round1(x1)}" y2="${round1(y1)}"/>`;
  };
  const lines = (withData) => orbit.spikes.map((s, i) => spikeLine(s, i, withData)).join('');
  const liveDots = orbit.spikes.map(s => {
    if (!s.live) return '';
    const [x, y] = polarXY(c, c, NUCLEUS.orbit0 + s.len + 7, s.a);
    return `<circle class="stx-live-dot" cx="${round1(x)}" cy="${round1(y)}" r="3"/>`;
  }).join('');
  const catArcs = orbit.arcs.map((g, gi) => `<path class="stx-cat-arc" data-g="${gi}" d="${arcPath(c, c, NUCLEUS.catR, g.a0 + 0.006, Math.max(g.a0 + 0.012, g.a1 - 0.006))}"/>`).join('');
  const segs = (withData) => ring.map((s, i) => (s.a0 == null ? ''
    : `<path class="stx-tseg ${s.cls}"${withData ? ` data-seg="${i}"` : ''} d="${arcPath(c, c, NUCLEUS.ring, s.a0, s.a1)}"/>`)).join('');
  const guides = [NUCLEUS.guide, NUCLEUS.orbitMax + 12].map(r => `<circle class="stx-guide" cx="${c}" cy="${c}" r="${r}"/>`).join('');
  // Tacche del quadrante: una ogni 10 gradi, piu' lunghe ai quarti.
  const ticks = Array.from({ length: 36 }, (_, k) => {
    const a = (k * Math.PI) / 18;
    const [x0, y0] = polarXY(c, c, NUCLEUS.guide - (k % 9 ? 4 : 9), a);
    const [x1, y1] = polarXY(c, c, NUCLEUS.guide, a);
    return `<line class="stx-tick" x1="${round1(x0)}" y1="${round1(y0)}" x2="${round1(x1)}" y2="${round1(y1)}"/>`;
  }).join('');

  st.ui.orbit = orbit;
  st.ui.ring = ring;

  return `
  <div class="stx-nucleus" data-nucleus>
    <div class="stx-bezel" aria-hidden="true"></div>
    <div class="stx-orbit-wrap" tabindex="0" role="group" aria-roledescription="grafico"
      aria-label="${escapeHtml(`Orbita di ${orbit.spikes.length} serie: ogni raggio è una serie, lungo quanto il tempo che ci hai passato e colorato secondo il tuo voto. Usa le frecce per scorrerle e Invio per aprire la scheda.`)}">
      <svg class="stx-orbit" viewBox="0 0 600 600" aria-hidden="true" focusable="false">
        <defs><filter id="stxBloom" x="-10%" y="-10%" width="120%" height="120%"><feGaussianBlur stdDeviation="5"/></filter></defs>
        <g class="stx-guides">${guides}${ticks}</g>
        <g class="stx-cat-arcs">${catArcs}</g>
        <g class="stx-tring-glow" filter="url(#stxBloom)">${segs(false)}</g>
        <g class="stx-tring">${segs(true)}</g>
        <g class="stx-spikes-glow" filter="url(#stxBloom)">${lines(false)}</g>
        <g class="stx-spikes">${lines(true)}${liveDots}</g>
      </svg>
    </div>
    <div class="stx-readout" aria-live="polite">
      <span class="stx-readout-title" data-r="title" hidden></span>
      <span class="stx-readout-value" data-r="value">${fmtSpan(total, unit)}</span>
      <button type="button" class="stx-unit" data-unit aria-label="Unità: ${unit.label}. Cambia unità">${unit.label}</button>
      <span class="stx-readout-sub" data-r="sub">di visione, rewatch compresi</span>
    </div>
  </div>`;
};

// ---- impronta a cinque assi ----
const RADAR = { w: 440, h: 300, cx: 220, cy: 156, r: 96 };
const radarPoints = (vals) => vals
  .map((v, k) => polarXY(RADAR.cx, RADAR.cy, (RADAR.r * Math.max(0, Math.min(10, v || 0))) / 10, (k * 2 * Math.PI) / vals.length))
  .map(([x, y]) => `${round1(x)},${round1(y)}`).join(' ');

const renderRadar = (axes) => {
  const n = axes.length;
  const ang = (k) => (k * 2 * Math.PI) / n;
  const grid = [2, 4, 6, 8, 10].map(l => `<polygon class="stx-radar-grid${l === 10 ? ' is-outer' : ''}" points="${radarPoints(Array(n).fill(l))}"/>`).join('');
  const spokes = axes.map((_, k) => {
    const [x, y] = polarXY(RADAR.cx, RADAR.cy, RADAR.r, ang(k));
    return `<line class="stx-radar-spoke" x1="${RADAR.cx}" y1="${RADAR.cy}" x2="${round1(x)}" y2="${round1(y)}"/>`;
  }).join('');
  const vals = axes.map(a => a.avg ?? 0);
  const dots = vals.map((v, k) => {
    const [x, y] = polarXY(RADAR.cx, RADAR.cy, (RADAR.r * v) / 10, ang(k));
    return `<circle class="stx-radar-dot" cx="${round1(x)}" cy="${round1(y)}" r="3.5"/>`;
  }).join('');
  const labels = axes.map((a, k) => {
    const s = Math.sin(ang(k)), co = Math.cos(ang(k));
    const [x, y] = polarXY(RADAR.cx, RADAR.cy, RADAR.r + 18, ang(k));
    const anchor = Math.abs(s) < 0.2 ? 'middle' : (s > 0 ? 'start' : 'end');
    const yy = co > 0.5 ? y - 22 : (co < -0.5 ? y + 8 : y - 8);
    return `<text class="stx-radar-label" x="${round1(x)}" y="${round1(yy)}" text-anchor="${anchor}">${escapeHtml(a.label)}<tspan class="stx-radar-num" x="${round1(x)}" dy="1.35em" data-axis="${k}">${a.avg != null ? fmtVote(a.avg) : '—'}</tspan></text>`;
  }).join('');
  return `<div class="stx-radar">
    <svg viewBox="0 0 ${RADAR.w} ${RADAR.h}" role="img" aria-label="${escapeHtml(`Media per aspetto: ${axes.map(a => `${a.label} ${a.avg != null ? fmtVote(a.avg) : 'senza voti'}`).join(', ')}`)}">
      <defs><filter id="stxRadarBloom" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="6"/></filter></defs>
      ${grid}${spokes}
      <polygon class="stx-radar-avg-glow" filter="url(#stxRadarBloom)" points="${radarPoints(vals)}"/>
      <polygon class="stx-radar-avg" points="${radarPoints(vals)}"/>
      <polygon class="stx-radar-ghost" points="${radarPoints(vals)}"/>
      ${dots}${labels}
    </svg>
    <p class="stx-radar-key">
      <span class="stx-key stx-key-avg" aria-hidden="true"></span><span>La tua media</span>
      <span class="stx-key stx-key-ghost" aria-hidden="true"></span><span data-ghost-label>Passa su una serie in classifica per confrontarla</span>
    </p>
  </div>`;
};

// ---- tu e il pubblico ----
const SCATTER = { w: 640, h: 360, l: 38, r: 14, t: 14, b: 34 };
const renderScatter = (pts, ui) => {
  const { w, h, l, r, t, b } = SCATTER;
  const vals = pts.flatMap(p => [p.avg, p.tmdb]);
  const lo = Math.max(0, Math.floor(Math.min(...vals) - 0.4));
  const hi = 10;
  const sx = (v) => l + ((v - lo) / (hi - lo)) * (w - l - r);
  const sy = (v) => h - b - ((v - lo) / (hi - lo)) * (h - t - b);
  const grid = [];
  for (let v = lo; v <= hi; v++) {
    grid.push(`<line class="stx-sc-grid" x1="${round1(sx(v))}" y1="${t}" x2="${round1(sx(v))}" y2="${h - b}"/>`);
    grid.push(`<line class="stx-sc-grid" x1="${l}" y1="${round1(sy(v))}" x2="${w - r}" y2="${round1(sy(v))}"/>`);
    grid.push(`<text class="stx-sc-tick" x="${round1(sx(v))}" y="${h - b + 18}" text-anchor="middle">${v}</text>`);
    grid.push(`<text class="stx-sc-tick" x="${l - 10}" y="${round1(sy(v) + 4)}" text-anchor="end">${v}</text>`);
  }
  // Fascia "la pensiamo uguale": mezzo punto sopra e sotto la diagonale.
  const band = [[lo, lo + 0.5], [hi - 0.5, hi], [hi, hi], [hi, hi - 0.5], [lo + 0.5, lo], [lo, lo]]
    .map(([x, y]) => `${round1(sx(x))},${round1(sy(y))}`).join(' ');
  ui.scatter = pts.map(p => ({ ...p, x: sx(p.tmdb), y: sy(p.avg) }));
  const dots = ui.scatter.map((p, i) => `<circle class="stx-sc-dot ${p.diff > 0.5 ? 'stx-up' : (p.diff < -0.5 ? 'stx-down' : 'stx-even')}" data-i="${i}" cx="${round1(p.x)}" cy="${round1(p.y)}" r="5"/>`).join('');
  return `<div class="stx-scatter">
    <svg viewBox="0 0 ${w} ${h}" role="img" aria-label="${escapeHtml(`Il tuo voto contro quello di TMDB per ${pts.length} serie. Sopra la diagonale le serie che ti piacciono più che al pubblico, sotto quelle che ti piacciono meno.`)}">
      ${grid.join('')}
      <polygon class="stx-sc-band" points="${band}"/>
      <line class="stx-sc-diag" x1="${round1(sx(lo))}" y1="${round1(sy(lo))}" x2="${round1(sx(hi))}" y2="${round1(sy(hi))}"/>
      <text class="stx-sc-zone" x="${l + 12}" y="${t + 18}">Ti piacciono più che al pubblico</text>
      <text class="stx-sc-zone" x="${w - r - 12}" y="${h - b - 12}" text-anchor="end">Ti piacciono meno</text>
      <g class="stx-sc-dots">${dots}</g>
      <circle class="stx-sc-focus" cx="-20" cy="-20" r="11"/>
    </svg>
    <p class="stx-axis-note">In orizzontale il voto TMDB, in verticale il tuo. Ogni punto apre la sua serie.</p>
  </div>`;
};

// ---- diario ----
const DIARY = { w: 640, h: 180, t: 24, b: 8 };
const renderDiary = (months, ui) => {
  const { w, h, t, b } = DIARY;
  const step = w / months.length;
  const xs = (i) => step * (i + 0.5);
  const max = Math.max(1, ...months.map(m => Math.max(m.finished, m.started)));
  const y = (v) => h - b - (v / max) * (h - t - b);
  const fin = months.map((m, i) => [xs(i), y(m.finished)]);
  const sta = months.map((m, i) => [xs(i), y(m.started)]);
  const finLine = smoothPath(fin);
  const area = `${finLine}L${round1(xs(months.length - 1))} ${h - b}L${round1(xs(0))} ${h - b}Z`;
  const levels = [max, max / 2].map(v => `<line class="stx-dy-grid" x1="0" y1="${round1(y(v))}" x2="${w}" y2="${round1(y(v))}"/>`).join('');
  ui.months = months.map((m, i) => ({ ...m, x: xs(i) }));
  // Il grafico si allarga col contenitore e resta alto uguale
  // (preserveAspectRatio="none", tratti con vector-effect): i numeri e i mesi
  // stanno sotto, in HTML, dove il testo non si deforma.
  return `<div class="stx-diary">
    <svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" role="img" aria-label="${escapeHtml(`Serie finite e iniziate negli ultimi 12 mesi: ${months.map(m => `${m.long} ${m.finished} finite, ${m.started} iniziate`).join('; ')}`)}">
      <defs>
        <linearGradient id="stxDiaryFill" x1="0" y1="0" x2="0" y2="1"><stop class="stx-dy-stop-top" offset="0"/><stop class="stx-dy-stop-bottom" offset="1"/></linearGradient>
      </defs>
      ${levels}
      <line class="stx-dy-base" x1="0" y1="${h - b}" x2="${w}" y2="${h - b}"/>
      <path class="stx-dy-area" d="${area}" fill="url(#stxDiaryFill)"/>
      <path class="stx-dy-started" d="${smoothPath(sta)}"/>
      <path class="stx-dy-line" d="${finLine}"/>
      <line class="stx-dy-scrub" x1="-10" y1="${t - 14}" x2="-10" y2="${h - b}"/>
    </svg>
    <div class="stx-months" role="group" aria-label="Mesi">${months.map((m, i) => `<button type="button" class="stx-month" ${m.finished || m.started ? `data-drill="month:${i}" aria-expanded="false"` : 'disabled'} aria-label="${escapeHtml(`${m.long}: ${m.finished} finite, ${m.started} iniziate`)}"><b>${m.finished || ''}</b><span>${escapeHtml(m.label)}</span></button>`).join('')}</div>
    <p class="stx-radar-key"><span class="stx-key stx-key-avg" aria-hidden="true"></span><span>Finite</span><span class="stx-key stx-key-dash" aria-hidden="true"></span><span>Iniziate</span></p>
  </div>`;
};

const mapRows = (map, limit) => [...map.entries()]
  .sort((a, b) => b[1].count - a[1].count || String(a[0]).localeCompare(String(b[0])))
  .slice(0, limit)
  .map(([label, e]) => ({ label: String(label), value: e.count, rating: e.rated ? e.ratingSum / e.rated : null, titles: e.titles }));

const renderStatisticsBody = (st, { unit = STATS_UNITS[0] } = {}) => {
  // Cio' che il disegno lascia ai gestori degli eventi: geometria dei grafici
  // e, per ogni elemento che si apre, l'elenco delle serie dietro al numero.
  st.ui = { drill: {} };
  const rated = new Map(st.rated.map(r => [r.title, r.avg]));
  const drill = (key, label, titles) => {
    st.ui.drill[key] = {
      label,
      items: [...new Set(titles)].map(t => ({ title: t, rating: rated.get(t) ?? null }))
        .sort((a, b) => (b.rating ?? -1) - (a.rating ?? -1) || a.title.localeCompare(b.title)),
    };
  };

  // ---- Panoramica ----
  const toWatch = st.backlogMin + st.remainingMin;
  const everything = st.seenMin + st.rewatchMin + toWatch;
  const totalEpisodes = st.uniqueEpisodes + st.rewatchEpisodes;
  // [v31] Il numero grande comprende cio' che i filtri includono, sotto c'e'
  // quello pulito con le aggiunte: la somma torna sempre. Le serie gia' viste
  // e di nuovo in "Sto guardando" sono gia' fra le viste, quindi fra le serie
  // non si aggiungono; fra le visioni si', perche' e' un giro in piu'.
  const rw = st.rewatching;
  const extrasText = (ongoing) => [
    ongoing ? `${fmtInt(ongoing)} in corso` : '',
    st.futureNew ? `${fmtInt(st.futureNew)} da vedere` : '',
  ].filter(Boolean).join(' e ');
  const seriesExtras = extrasText(st.ongoingNew);
  const viewsExtras = extrasText(st.ongoingViews);
  const seriesSub = seriesExtras
    ? `${fmtInt(st.seen)} già vist${st.seen === 1 ? 'a' : 'e'}, più ${seriesExtras}`
    : 'solo quelle già viste';
  const rewatchText = st.rewatchViews
    ? `${fmtInt(st.rewatchViews)} rewatch su ${fmtInt(st.rewatchedShows)} serie rivist${st.rewatchedShows === 1 ? 'a' : 'e'}`
    : 'nessun rewatch';
  const viewsSub = viewsExtras
    ? `${fmtInt(st.viewings)} già fatt${st.viewings === 1 ? 'a' : 'e'} (${rewatchText}), più ${viewsExtras}`
    : st.rewatchViews ? `di cui ${rewatchText}` : rewatchText;
  const kpis = `<div class="stx-kpis">
    ${statsKpi('Serie viste', fmtInt(st.seenShown), seriesSub,
      { meter: st.shows ? st.seen / st.shows : 0, meterLabel: `${fmtInt(st.seen)} viste su ${fmtInt(st.shows)}` })}
    ${statsKpi('Visioni totali', fmtInt(st.viewingsShown), viewsSub,
      { meter: st.viewings ? st.rewatchViews / st.viewings : 0, meterLabel: `Quota di rewatch: ${fmtInt(st.viewings ? (st.rewatchViews / st.viewings) * 100 : 0)}%`, tier: 'stx-meter-gold' })}
    ${statsKpi('Episodi visti', fmtInt(totalEpisodes), st.rewatchEpisodes ? `di cui ${fmtInt(st.rewatchEpisodes)} in rewatch` : 'nessuno in rewatch',
      { meter: totalEpisodes ? st.rewatchEpisodes / totalEpisodes : 0, meterLabel: `Episodi in rewatch: ${fmtInt(totalEpisodes ? (st.rewatchEpisodes / totalEpisodes) * 100 : 0)}%`, tier: 'stx-meter-gold' })}
    ${statsKpi('Stagioni viste', fmtInt(st.seasonsSeen), st.seen ? `in media ${fmtDec(st.seasonsSeen / st.seen, 1)} per serie` : 'nessuna ancora')}
    ${statsKpi('Voto medio', st.ratingMean != null ? fmtVote(st.ratingMean) : '—', st.rated.length ? `${fmtInt(st.rated.length)} serie votate, mediana ${fmtVote(st.ratingMedian)}` : 'nessun voto',
      st.ratingMean != null ? { meter: st.ratingMean / 10, meterLabel: `${fmtVote(st.ratingMean)} su 10`, tier: `stx-meter-tier ${statsTier(st.ratingMean)}` } : {})}
    ${statsKpi('Da recuperare', fmtHours(toWatch), `${fmtInt(st.todo)} in attesa e ${fmtInt(st.watching)} in corso`,
      { meter: everything ? toWatch / everything : 0, meterLabel: `${fmtInt(everything ? (toWatch / everything) * 100 : 0)}% del tempo totale della libreria` })}
  </div>`;

  const ring = timeSegments(st);
  const ringTotal = ring.reduce((a, s) => a + s.min, 0);
  const orbitKey = `
    <div class="stx-orbit-key">
      <span class="stx-orbit-key-item"><span class="stx-key-ray stx-good" aria-hidden="true"></span>8 e più</span>
      <span class="stx-orbit-key-item"><span class="stx-key-ray stx-mid" aria-hidden="true"></span>6-7</span>
      <span class="stx-orbit-key-item"><span class="stx-key-ray stx-bad" aria-hidden="true"></span>4-5</span>
      <span class="stx-orbit-key-item"><span class="stx-key-ray stx-awful" aria-hidden="true"></span>fino a 3</span>
      <span class="stx-orbit-key-item"><span class="stx-key-ray stx-none" aria-hidden="true"></span>senza voto</span>
      <span class="stx-orbit-key-item"><span class="stx-key-live" aria-hidden="true"></span>in corso</span>
    </div>
    <p class="stx-orbit-hint"><span class="stx-hint-hover">Passa sui raggi: ognuno è una serie, lungo quanto il tempo che ci hai passato. Clic per aprirla.</span><span class="stx-hint-touch">Tocca un raggio per leggerlo, toccalo di nuovo per aprire la serie.</span></p>`;

  const tLegend = `<ul class="stx-tlegend">${ring.map((s, i) => `
    <li><button type="button" class="stx-tlegend-item" data-seg="${i}" ${s.min > 0 ? '' : 'disabled'}>
      <span class="stx-dot ${s.cls}" aria-hidden="true"></span>
      <span class="stx-tlegend-label">${escapeHtml(s.label)}</span>
      <b>${fmtHours(s.min)}</b>
      <span class="stx-tlegend-pct">${ringTotal ? `${fmtInt((s.min / ringTotal) * 100)}%` : '—'}</span>
    </button></li>`).join('')}</ul>
    <p class="stx-note">Episodi TMDB per durata media dell'episodio. Una serie vista due volte conta due volte; "Sto guardando" conta solo gli episodi spuntati.</p>`;

  const inProgress = st.inProgress.length ? `<ul class="stx-progress-list">${st.inProgress.map(p => `
      <li>
        <button type="button" class="stx-list-main" data-title="${escapeHtml(p.title)}"><span class="stx-list-title">${escapeHtml(p.title)}</span>
        <span class="stx-list-sub">${p.rewatch ? 'Già vista, ' : ''}${fmtInt(p.watched)} di ${fmtInt(p.total)} episodi, ${fmtHours(p.leftMin)} alla fine</span>
        ${p.eta ? `<span class="stx-list-sub stx-eta">${escapeHtml(p.eta)}</span>` : ''}</button>
        <span class="stx-progress-pct">${fmtInt(p.pct)}%</span>
        <span class="stx-mini-track"><span class="stx-mini-fill" style="width:${p.pct}%"></span></span>
      </li>`).join('')}</ul>` : '<p class="stx-empty">Niente in "Sto guardando" in questo momento.</p>';

  const overview = statsSection('overview', 'Panoramica', `
    <div class="stx-hero">
      <div class="stx-hero-instrument">${renderNucleus(st, unit)}${orbitKey}</div>
      ${kpis}
    </div>
    <div class="stx-grid">
      ${statsPlate('Dove va il tempo', tLegend)}
      ${statsPlate('In corso', inProgress, { sub: st.inProgress.length ? `${fmtInt(st.inProgress.length)} serie` : '' })}
    </div>`, { quiet: true });

  // ---- Voti ----
  const DIST_LABELS = ['≤4', '5', '6', '7', '8', '9', '10'];
  const DIST_TIER = [4, 5, 6, 7, 8, 9, 10];
  st.distTitles.forEach((list, i) => drill(`dist:${i}`, `Voto ${DIST_LABELS[i]}`, list.map(r => r.title)));
  const listOf = (rows, sub) => rows.map(r => ({ title: r.title, sub: sub(r), value: statsPill(r.avg), axes: axesOf(r.entry) }));
  const meanDiff = st.vsTmdb.meanDiff;
  const ratings = st.rated.length ? statsSection('ratings', 'Voti', `
    <div class="stx-facts">
      <div class="stx-fact"><b>${fmtVote(st.ratingMean)}</b><span>media</span></div>
      <div class="stx-fact"><b>${fmtVote(st.ratingMedian)}</b><span>mediana</span></div>
      ${meanDiff != null ? `<div class="stx-fact"><b>${meanDiff >= 0.05 ? '+' : ''}${fmtVote(meanDiff)}</b><span>rispetto a TMDB: ${Math.abs(meanDiff) < 0.05 ? 'in linea con il pubblico' : meanDiff > 0 ? 'sei più generoso' : 'sei più severo'}</span></div>` : ''}
      ${st.seasonRated.length ? `<div class="stx-fact"><b>${fmtInt(st.seasonRated.length)}</b><span>stagioni votate</span></div>` : ''}
    </div>
    <div class="stx-grid">
      ${statsPlate('Spettro', statsPillars(st.distribution.map((v, i) => ({
        label: DIST_LABELS[i], value: v, cls: statsTier(DIST_TIER[i]), drill: `dist:${i}`,
        aria: `Voto ${DIST_LABELS[i]}: ${v} serie${v ? '. Mostra le serie' : ''}`,
      })), 'Distribuzione dei voti'), { sub: 'tocca una colonna', drill: true })}
      ${statsPlate('Impronta', renderRadar(st.axes), { sub: 'media per aspetto' })}
    </div>
    <div class="stx-grid">
      ${statsPlate('Le migliori', statsList(listOf(st.topRated, r => escapeHtml(r.cat))))}
      ${statsPlate('Le peggiori', statsList(listOf(st.bottomRated, r => escapeHtml(r.cat))))}
    </div>
    ${st.seasonRated.length ? statsPlate('Stagioni meglio votate',
      statsList(st.seasonRated.slice(0, 3).map(r => ({ title: r.title, sub: `Stagione ${escapeHtml(r.season)}`, value: statsPill(r.avg), axes: axesOf(r.entry), axesLabel: `${r.title}, stagione ${r.season}` }))), { wide: true }) : ''}`)
    : statsSection('ratings', 'Voti', '<p class="stx-empty">Nessuna serie votata ancora.</p>');

  // ---- Tu e il pubblico ----
  const diffPill = (d) => `<span class="stx-diff ${d > 0 ? 'stx-diff-up' : 'stx-diff-down'}">${d > 0 ? '+' : ''}${fmtVote(d)}</span>`;
  const vsLine = (r) => `tu ${fmtVote(r.avg)}, TMDB ${fmtVote(r.tmdb)}`;
  const vs = st.vsTmdb.count ? statsSection('vs', 'Tu e il pubblico', `
    <div class="stx-grid stx-grid-feature">
      ${statsPlate('', renderScatter(st.vsTmdb.all, st.ui))}
      <div class="stx-col">
        ${statsPlate('Ti piacciono più che al pubblico', statsList(st.vsTmdb.above.map(r => ({ title: r.title, sub: vsLine(r), value: diffPill(r.diff) })), { ordered: false }))}
        ${statsPlate('Ti piacciono meno', statsList(st.vsTmdb.below.map(r => ({ title: r.title, sub: vsLine(r), value: diffPill(r.diff) })), { ordered: false }))}
      </div>
    </div>`, { sub: `${fmtInt(st.vsTmdb.count)} serie a confronto` }) : '';

  // ---- Gusti ----
  const genreRows = mapRows(st.genres, 8);
  const networkRows = mapRows(st.networks, 8);
  genreRows.forEach((r, i) => drill(`genre:${i}`, r.label, r.titles));
  networkRows.forEach((r, i) => drill(`net:${i}`, r.label, r.titles));
  const decades = [...st.decades.entries()].sort((a, b) => a[0] - b[0]);
  decades.forEach(([dec, e], i) => drill(`dec:${i}`, `Anni ${dec}`, e.titles));
  const tastes = statsSection('tastes', 'Gusti', `
    <div class="stx-grid">
      ${statsPlate('Generi', statsBars(genreRows, 'genre'), { sub: 'serie e voto medio', drill: true })}
      ${statsPlate('Reti e piattaforme', statsBars(networkRows, 'net'), { sub: 'serie e voto medio', drill: true })}
    </div>
    ${statsPlate('Anno di uscita', decades.length
      ? statsPillars(decades.map(([dec, e], i) => ({
        label: `'${String(dec).slice(2)}`, value: e.count, drill: `dec:${i}`,
        aria: `Anni ${dec}: ${e.count} serie${e.rated ? `, voto medio ${fmtVote(e.ratingSum / e.rated)}` : ''}. Mostra le serie`,
      })), 'Serie per decennio di uscita')
      : STATS_EMPTY, { sub: 'per decennio', wide: true, drill: true })}`);

  // ---- Diario ----
  st.months.forEach((m, i) => drill(`month:${i}`, m.long, [...m.finishedTitles, ...m.startedTitles]));
  const hasDiary = st.finished.length || Object.keys(st.startedByMonth).length;
  const diary = statsSection('diary', 'Diario', hasDiary ? `
    ${statsPlate('Ultimi 12 mesi', renderDiary(st.months, st.ui), { sub: 'tocca un mese per le serie', wide: true, drill: true })}
    <div class="stx-facts">
      ${st.avgDaysToFinish != null ? `<div class="stx-fact"><b>${fmtInt(st.avgDaysToFinish)}</b><span>giorni in media per finire una serie</span></div>` : ''}
      ${st.fastestBinge ? `<div class="stx-fact"><b>${fmtDec(st.fastestBinge.perDay, 1)}</b><span>episodi al giorno: il binge più rapido, <button type="button" class="stx-note-link" data-title="${escapeHtml(st.fastestBinge.title)}">${escapeHtml(st.fastestBinge.title)}</button></span></div>` : ''}
    </div>` : '<p class="stx-empty">Il diario si riempie da solo quando sposti una serie dentro e fuori da "Sto guardando".</p>');

  // ---- Libreria ----
  const tags = mapRows(st.tags, 20);
  tags.forEach((t, i) => drill(`tag:${i}`, `Tag "${t.label}"`, t.titles));
  const library = statsSection('library', 'Libreria', `
    <div class="stx-grid">
      ${statsPlate('Stato', `${statsStack([
        { label: 'Viste', value: st.seen, display: fmtInt(st.seen), cls: 'stx-seg-seen' },
        { label: 'In corso', value: st.watching - rw.length, display: fmtInt(st.watching - rw.length), cls: 'stx-seg-left' },
        { label: 'Da vedere', value: st.todo, display: fmtInt(st.todo), cls: 'stx-seg-todo' },
      ], 'Serie viste, in corso e da vedere')}
      ${rw.length ? `<p class="stx-note">${rw.map(t => `<button type="button" class="stx-note-link" data-title="${escapeHtml(t)}">${escapeHtml(t)}</button>`).join(rw.length === 2 ? ' e ' : ', ')} ${rw.length === 1 ? 'è già fra le viste ed è' : 'sono già fra le viste e sono'} di nuovo in "Sto guardando": in questa barra contano fra le viste.</p>` : ''}
      ${st.todoInNumbered.length ? `<p class="stx-note">Hanno il numerino sul poster ma <b>visioni a 0</b>, quindi non contano fra le viste: ${st.todoInNumbered.map(t => `<button type="button" class="stx-note-link" data-title="${escapeHtml(t)}">${escapeHtml(t)}</button>`).join(', ')}. Se le hai viste, metti 1 nelle visioni.</p>` : ''}`)}
      ${statsPlate('Le serie che hai visto, su TMDB', `${statsStack([
        { label: 'Concluse', value: st.tmdbStatus.ended, display: fmtInt(st.tmdbStatus.ended), cls: 'stx-seg-seen' },
        { label: 'Ancora in produzione', value: st.tmdbStatus.returning, display: fmtInt(st.tmdbStatus.returning), cls: 'stx-seg-rewatch' },
        { label: 'Cancellate', value: st.tmdbStatus.canceled, display: fmtInt(st.tmdbStatus.canceled), cls: 'stx-seg-todo' },
        { label: 'Altro', value: st.tmdbStatus.other, display: fmtInt(st.tmdbStatus.other), cls: 'stx-seg-left' },
      ], 'Stato di produzione delle serie viste')}
      <div class="stx-facts">
        <div class="stx-fact"><b>${fmtInt(st.awaitingSeason)}</b><span>serie viste aspettano una nuova stagione</span></div>
        <div class="stx-fact"><b>${fmtInt(st.withNewEpisodes)}</b><span>hanno già un episodio annunciato</span></div>
      </div>`)}
    </div>
    ${statsPlate('Categorie', `<div class="stx-table-wrap"><table class="stx-table">
      <thead><tr><th scope="col">Categoria</th><th scope="col">Serie</th><th scope="col">Viste</th><th scope="col" title="Rewatch compresi">Visioni</th><th scope="col">Voto</th></tr></thead>
      <tbody>${st.categories.map(c => `<tr>
        <th scope="row"><i class="fas ${STATS_CAT_ICON[c.type] || STATS_CAT_ICON.custom}" aria-hidden="true"></i>${escapeHtml(c.name)}</th>
        <td>${fmtInt(c.shows)}</td>
        <td><span class="stx-mini-track"><span class="stx-mini-fill" style="width:${c.shows ? (c.seen / c.shows) * 100 : 0}%"></span></span>${fmtInt(c.seen)}</td>
        <td>${c.views ? fmtInt(c.views) : '—'}</td>
        <td>${c.rated ? statsPill(c.ratingSum / c.rated) : '—'}</td>
      </tr>`).join('')}</tbody>
    </table></div>`, { wide: true })}
    <div class="stx-grid">
      ${statsPlate('Le più riviste', statsList(st.rewatched.slice(0, 6).map(r => ({ title: r.title, sub: escapeHtml(r.cat), value: `<span class="stx-count">${escapeHtml(formatViews(r.views).replace(' volte', '×'))}</span>` }))),
        { sub: st.rewatchedShows ? `${fmtInt(st.rewatchedShows)} serie, ${fmtInt(st.rewatchViews)} rewatch` : '', wide: !tags.length })}
      ${tags.length ? statsPlate('Tag', `<div class="stx-chips">${tags.map((t, i) => `<button type="button" class="stx-chip-static" data-drill="tag:${i}" aria-expanded="false">${escapeHtml(t.label)}<b>${fmtInt(t.value)}</b></button>`).join('')}</div>`, { drill: true }) : ''}
    </div>`);

  return `${overview}${ratings}${vs}${tastes}${diary}${library}`;
};

// ---------- interazione ----------
// Un solo suggerimento a comparsa, in <body> con position:fixed come i menu
// (vedi openFloatingMenu): dentro la modale lo taglierebbe lo scorrimento.
const statsTip = (() => {
  let el = null;
  const ensure = () => {
    if (!el) {
      el = document.createElement('div');
      el.className = 'stx-tip';
      el.setAttribute('aria-hidden', 'true');
      el.hidden = true;
      document.body.appendChild(el);
    }
    return el;
  };
  return {
    show(html, x, y) {
      const tip = ensure();
      tip.innerHTML = html;
      tip.hidden = false;
      const w = tip.offsetWidth, h = tip.offsetHeight;
      const vw = window.innerWidth, vh = window.innerHeight;
      let left = x + 16, top = y - h - 14;
      if (left + w > vw - 8) left = x - w - 16;
      if (top < 8) top = y + 18;
      tip.style.left = `${Math.max(8, Math.min(left, vw - w - 8))}px`;
      tip.style.top = `${Math.max(8, Math.min(top, vh - h - 8))}px`;
    },
    hide() { if (el) el.hidden = true; },
    destroy() { el?.remove(); el = null; },
  };
})();

// Coordinate del puntatore nel sistema del viewBox (gli SVG si scalano col
// contenitore; il calcolo dal riquadro non dipende da getScreenCTM).
const svgPoint = (svg, e, w, h) => {
  const r = svg.getBoundingClientRect();
  return { x: ((e.clientX - r.left) / r.width) * w, y: ((e.clientY - r.top) / r.height) * h };
};

const wireNucleus = (root, st, state) => {
  const nucleus = root.querySelector('[data-nucleus]');
  if (!nucleus) return;
  const svg = nucleus.querySelector('.stx-orbit');
  const wrap = nucleus.querySelector('.stx-orbit-wrap');
  const out = {
    title: nucleus.querySelector('[data-r="title"]'),
    value: nucleus.querySelector('[data-r="value"]'),
    sub: nucleus.querySelector('[data-r="sub"]'),
    unit: nucleus.querySelector('[data-unit]'),
  };
  const { spikes, arcs } = st.ui.orbit;
  const ring = st.ui.ring;
  const spikeEls = [...svg.querySelectorAll('.stx-spikes .stx-spike')];
  const segEls = [...svg.querySelectorAll('.stx-tring .stx-tseg')];
  const arcEls = [...svg.querySelectorAll('.stx-cat-arc')];
  const legendEls = [...root.querySelectorAll('.stx-tlegend-item')];
  const ringTotal = ring.reduce((a, s) => a + s.min, 0);
  let active = null; // { kind: 'spike'|'seg', i }

  const paintReadout = () => {
    const unit = STATS_UNITS[state.unit];
    out.unit.textContent = unit.label;
    out.unit.setAttribute('aria-label', `Unità: ${unit.label}. Cambia unità`);
    if (active?.kind === 'spike') {
      const s = spikes[active.i];
      out.title.hidden = false;
      out.title.textContent = s.title;
      out.value.textContent = s.min ? fmtSpan(s.min, unit) : '—';
      const bits = [s.cat];
      if (s.live) bits.push('in corso');
      else if (s.views && s.views > 1) bits.push(formatViews(s.views));
      out.sub.innerHTML = `${typeof s.rating === 'number' ? statsPill(s.rating) : ''}<span>${escapeHtml(bits.join(', '))}</span>`;
    } else if (active?.kind === 'seg') {
      const s = ring[active.i];
      out.title.hidden = false;
      out.title.textContent = s.label;
      out.value.textContent = fmtSpan(s.min, unit);
      out.sub.textContent = ringTotal ? `${fmtInt((s.min / ringTotal) * 100)}% del tempo della libreria` : '';
    } else {
      out.title.hidden = true;
      out.title.textContent = '';
      out.value.textContent = fmtSpan(st.seenMin + st.rewatchMin, unit);
      out.sub.textContent = 'di visione, rewatch compresi';
    }
  };

  const setActive = (next) => {
    if (active?.kind === next?.kind && active?.i === next?.i) return;
    spikeEls.forEach(el => el.classList.remove('is-active'));
    segEls.forEach(el => el.classList.remove('is-active'));
    arcEls.forEach(el => el.classList.remove('is-active'));
    legendEls.forEach(el => el.classList.remove('is-active'));
    active = next;
    svg.classList.toggle('has-active', !!next);
    svg.classList.toggle('has-spike', next?.kind === 'spike');
    if (next?.kind === 'spike') {
      spikeEls[next.i]?.classList.add('is-active');
      arcEls[spikes[next.i].group]?.classList.add('is-active');
    } else if (next?.kind === 'seg') {
      segEls.find(el => Number(el.dataset.seg) === next.i)?.classList.add('is-active');
      legendEls[next.i]?.classList.add('is-active');
    }
    paintReadout();
  };

  const TAU = Math.PI * 2;
  const hitTest = (e) => {
    const p = svgPoint(svg, e, 600, 600);
    const dx = p.x - NUCLEUS.c, dy = p.y - NUCLEUS.c;
    const r = Math.hypot(dx, dy);
    let a = Math.atan2(dx, -dy);
    if (a < 0) a += TAU;
    if (r >= NUCLEUS.ring - 16 && r <= NUCLEUS.ring + 14) {
      const i = ring.findIndex(s => s.a0 != null && a >= s.a0 && a <= s.a1);
      return i >= 0 ? { kind: 'seg', i } : null;
    }
    if (r > NUCLEUS.catR - 8 && r <= NUCLEUS.orbitMax + 24 && spikes.length) {
      let best = -1, bestD = Infinity;
      spikes.forEach((s, i) => {
        const d = Math.min(Math.abs(s.a - a), TAU - Math.abs(s.a - a));
        if (d < bestD) { bestD = d; best = i; }
      });
      // Nel varco fra due categorie non si accende nulla.
      return bestD <= Math.max(st.ui.orbit.step, 0.02) ? { kind: 'spike', i: best } : null;
    }
    return null;
  };

  let lastPointer = 'mouse';
  svg.addEventListener('pointerdown', (e) => { lastPointer = e.pointerType; });
  svg.addEventListener('pointermove', (e) => {
    if (e.pointerType === 'touch') return;
    const hit = hitTest(e);
    setActive(hit);
    svg.classList.toggle('is-pointing', hit?.kind === 'spike');
  });
  svg.addEventListener('pointerleave', (e) => { if (e.pointerType !== 'touch') setActive(null); });
  svg.addEventListener('click', (e) => {
    const hit = hitTest(e);
    if (!hit) { setActive(null); return; }
    if (hit.kind === 'seg') { setActive(hit); return; }
    // Su touch il primo tocco legge, il secondo apre: non c'e' un "passare sopra".
    if (lastPointer === 'touch' && !(active?.kind === 'spike' && active.i === hit.i)) { setActive(hit); return; }
    openShowDetails(spikes[hit.i].title);
  });

  wrap.addEventListener('keydown', (e) => {
    if (!spikes.length) return;
    const cur = active?.kind === 'spike' ? active.i : -1;
    let next = null;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = (cur + 1) % spikes.length;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = cur <= 0 ? spikes.length - 1 : cur - 1;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = spikes.length - 1;
    else if ((e.key === 'Enter' || e.key === ' ') && cur >= 0) { e.preventDefault(); openShowDetails(spikes[cur].title); return; }
    if (next === null) return;
    e.preventDefault();
    setActive({ kind: 'spike', i: next });
  });
  wrap.addEventListener('blur', () => setActive(null));

  out.unit.addEventListener('click', (e) => {
    e.stopPropagation();
    state.unit = (state.unit + 1) % STATS_UNITS.length;
    paintReadout();
  });

  legendEls.forEach((btn, i) => {
    const on = () => setActive({ kind: 'seg', i });
    btn.addEventListener('pointerenter', on);
    btn.addEventListener('focus', on);
    btn.addEventListener('pointerleave', () => setActive(null));
    btn.addEventListener('blur', () => setActive(null));
    btn.addEventListener('click', on);
  });
};

const wireRadar = (root) => {
  const ghost = root.querySelector('.stx-radar-ghost');
  const label = root.querySelector('[data-ghost-label]');
  if (!ghost || !label) return;
  const idle = label.textContent;
  const show = (li) => {
    const axes = li.dataset.axes.split(',').map(Number);
    ghost.setAttribute('points', radarPoints(axes));
    ghost.classList.add('is-on');
    label.textContent = li.dataset.axesLabel;
    label.classList.add('is-on');
  };
  const hide = () => { ghost.classList.remove('is-on'); label.textContent = idle; label.classList.remove('is-on'); };
  root.querySelectorAll('li[data-axes]').forEach(li => {
    li.addEventListener('pointerenter', () => show(li));
    li.addEventListener('pointerleave', hide);
    li.addEventListener('focusin', () => show(li));
    li.addEventListener('focusout', hide);
  });
};

const wireScatter = (root, st) => {
  const box = root.querySelector('.stx-scatter');
  const pts = st.ui.scatter;
  if (!box || !pts?.length) return;
  const svg = box.querySelector('svg');
  const ring = svg.querySelector('.stx-sc-focus');
  const dotEls = [...svg.querySelectorAll('.stx-sc-dot')];
  let active = -1, lastPointer = 'mouse';
  const nearest = (e) => {
    const p = svgPoint(svg, e, SCATTER.w, SCATTER.h);
    // Raggio di presa di circa 22 pixel veri: sul telefono il grafico e' a
    // meta' scala e un dito non e' un puntatore.
    let best = -1, bestD = 22 * Math.max(1, SCATTER.w / (svg.getBoundingClientRect().width || SCATTER.w));
    pts.forEach((q, i) => { const d = Math.hypot(q.x - p.x, q.y - p.y); if (d < bestD) { bestD = d; best = i; } });
    return best;
  };
  const set = (i, e) => {
    if (i === active && i < 0) return;
    dotEls.forEach(el => el.classList.remove('is-active'));
    active = i;
    svg.classList.toggle('has-active', i >= 0);
    if (i < 0) { ring.setAttribute('cx', -20); ring.setAttribute('cy', -20); statsTip.hide(); return; }
    const q = pts[i];
    dotEls[i]?.classList.add('is-active');
    ring.setAttribute('cx', round1(q.x)); ring.setAttribute('cy', round1(q.y));
    statsTip.show(`<b>${escapeHtml(q.title)}</b><span>Tu ${statsPill(q.avg)} TMDB <span class="stx-pill stx-none">${fmtVote(q.tmdb)}</span></span><span class="${q.diff >= 0 ? 'stx-diff-up' : 'stx-diff-down'}">${q.diff > 0 ? '+' : ''}${fmtVote(q.diff)} rispetto al pubblico</span>`, e.clientX, e.clientY);
  };
  svg.addEventListener('pointerdown', (e) => { lastPointer = e.pointerType; });
  svg.addEventListener('pointermove', (e) => { if (e.pointerType !== 'touch') set(nearest(e), e); });
  svg.addEventListener('pointerleave', (e) => { if (e.pointerType !== 'touch') set(-1, e); });
  svg.addEventListener('click', (e) => {
    const i = nearest(e);
    if (i < 0) { set(-1, e); return; }
    if (lastPointer === 'touch' && active !== i) { set(i, e); return; }
    statsTip.hide();
    openShowDetails(pts[i].title);
  });
};

const wireDiary = (root, st) => {
  const box = root.querySelector('.stx-diary');
  const months = st.ui.months;
  if (!box || !months?.length) return;
  const svg = box.querySelector('svg');
  const scrub = svg.querySelector('.stx-dy-scrub');
  const btns = [...box.querySelectorAll('.stx-month')];
  const set = (i, e) => {
    btns.forEach(b => b.classList.remove('is-hover'));
    if (i < 0) { scrub.classList.remove('is-on'); statsTip.hide(); return; }
    const m = months[i];
    scrub.setAttribute('x1', round1(m.x)); scrub.setAttribute('x2', round1(m.x));
    scrub.classList.add('is-on');
    btns[i]?.classList.add('is-hover');
    const names = m.finishedTitles.slice(0, 4).map(t => `<i>${escapeHtml(t)}</i>`).join('');
    const more = m.finishedTitles.length > 4 ? `<i>e altre ${m.finishedTitles.length - 4}</i>` : '';
    const r = svg.getBoundingClientRect();
    statsTip.show(`<b>${escapeHtml(m.long)}</b><span>${m.finished} finite, ${m.started} iniziate</span>${names}${more}`,
      r.left + (m.x / DIARY.w) * r.width, e ? e.clientY : r.top + r.height / 2);
  };
  const pick = (e) => {
    const p = svgPoint(svg, e, DIARY.w, DIARY.h);
    return Math.max(0, Math.min(months.length - 1, Math.floor(p.x / (DIARY.w / months.length))));
  };
  svg.addEventListener('pointermove', (e) => set(pick(e), e));
  svg.addEventListener('pointerleave', () => set(-1));
  btns.forEach((b, i) => {
    b.addEventListener('pointerenter', (e) => set(i, e));
    b.addEventListener('pointerleave', () => set(-1));
  });
};

// Apertura delle serie dietro a un numero: il riquadro sotto il grafico si
// riempie con un pulsante per serie (data-title, quindi apre la scheda).
const toggleStatsDrill = (btn, st) => {
  const plate = btn.closest('.stx-plate');
  const box = plate?.querySelector('.stx-drill');
  const entry = st.ui.drill[btn.dataset.drill];
  if (!box || !entry) return;
  const wasOpen = btn.getAttribute('aria-expanded') === 'true';
  plate.querySelectorAll('[data-drill]').forEach(b => { b.setAttribute('aria-expanded', 'false'); b.classList.remove('is-open'); });
  if (wasOpen) { box.hidden = true; box.innerHTML = ''; return; }
  if (!box.id) box.id = `stx-drill-${Math.random().toString(36).slice(2, 8)}`;
  btn.setAttribute('aria-controls', box.id);
  btn.setAttribute('aria-expanded', 'true');
  btn.classList.add('is-open');
  box.innerHTML = `<p class="stx-drill-head"><b>${escapeHtml(entry.label)}</b><span>${fmtInt(entry.items.length)} serie</span></p>
    <div class="stx-drill-list">${entry.items.map(it => `<button type="button" class="stx-drill-chip" data-title="${escapeHtml(it.title)}"><span>${escapeHtml(it.title)}</span>${typeof it.rating === 'number' ? statsPill(it.rating) : ''}</button>`).join('')}</div>`;
  box.hidden = false;
};

// La modale si apre SUBITO con i dettagli gia' in cache; prefetchDetails gira
// dopo e, se porta dati nuovi, ridisegna solo il corpo. Prima si aspettava la
// fine delle fetch TMDB prima di mostrare qualunque cosa.
// I due filtri non ridisegnano piu' l'intera modale (il focus da tastiera
// finiva sul nulla): cambia solo il corpo.
// [v22] L'ingresso (il Nucleo che si accende in senso orario, i numeri che
// emergono) avviene una volta sola: i ridisegni dopo un filtro o dopo i dati
// TMDB sono istantanei.
const showStatistics = () => {
  const opts = { includeFuture: true, includeWatching: true };
  const ui = { unit: 0 };
  let st = null;
  const modal = document.createElement('div');
  modal.className = 'modal-overlay stx-overlay';
  modal.innerHTML = `<div class="modal-content stx-modal">
    <div class="modal-header"><h2><i class="fas fa-chart-simple" aria-hidden="true"></i> Statistiche</h2><button class="modal-close" aria-label="Chiudi">&times;</button></div>
    <div class="stx-toolbar">
      <span class="stx-toolbar-label">Includi</span>
      <button type="button" class="stx-chip" data-opt="includeWatching" aria-pressed="true"><i class="fas fa-play" aria-hidden="true"></i> Sto guardando</button>
      <button type="button" class="stx-chip" data-opt="includeFuture" aria-pressed="true"><i class="fas fa-hourglass-half" aria-hidden="true"></i> Da vedere in futuro</button>
      <span class="stx-status" role="status"></span>
      <nav class="stx-index" aria-label="Sezioni delle statistiche">
        <button type="button" data-goto="ratings">Voti</button>
        <button type="button" data-goto="vs">Tu e il pubblico</button>
        <button type="button" data-goto="tastes">Gusti</button>
        <button type="button" data-goto="diary">Diario</button>
        <button type="button" data-goto="library">Libreria</button>
      </nav>
    </div>
    <div class="stx-body is-entering"></div>
  </div>`;
  const body = modal.querySelector('.stx-body');
  const status = modal.querySelector('.stx-status');
  const paint = () => {
    st = computeStatistics(opts);
    body.innerHTML = renderStatisticsBody(st, { unit: STATS_UNITS[ui.unit] });
    status.textContent = st.missingDetails
      ? `Dati TMDB mancanti per ${st.missingDetails} serie: i tempi sono parziali`
      : '';
    statsTip.hide();
    wireNucleus(body, st, ui);
    wireRadar(body);
    wireScatter(body, st);
    wireDiary(body, st);
    modal.querySelectorAll('[data-goto]').forEach(b => { b.hidden = !body.querySelector(`#stx-sec-${b.dataset.goto}`); });
  };
  modal.querySelectorAll('.stx-chip').forEach(btn => {
    btn.onclick = () => {
      opts[btn.dataset.opt] = !opts[btn.dataset.opt];
      btn.setAttribute('aria-pressed', String(opts[btn.dataset.opt]));
      paint();
    };
  });
  modal.querySelector('.stx-index').addEventListener('click', (e) => {
    const b = e.target.closest('[data-goto]');
    const sec = b && body.querySelector(`#stx-sec-${b.dataset.goto}`);
    if (sec) sec.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'start' });
  });
  body.addEventListener('click', (e) => {
    const d = e.target.closest('[data-drill]');
    if (d && st) { toggleStatsDrill(d, st); return; }
    const t = e.target.closest('[data-title]');
    if (t) { statsTip.hide(); openShowDetails(t.dataset.title); }
  });
  modal.querySelector('.modal-close').onclick = () => modal.remove();
  modal.onclick = (e) => { if (e.target === modal) modal.remove(); };
  paint();
  mountModal(modal);
  // registerModal ha gia' avvolto remove() per restituire il focus: qui si
  // aggiunge la pulizia del suggerimento, che vive in <body>.
  const removeModal = modal.remove;
  modal.remove = () => { statsTip.destroy(); removeModal(); };
  setTimeout(() => body.classList.remove('is-entering'), 2400);
  if (navigator.onLine) {
    status.textContent = 'Aggiorno i dati TMDB…';
    prefetchDetails().catch(() => {}).then(() => { if (document.body.contains(modal)) paint(); });
  }
};

// ==================== [v23] VETRINA ====================
// Dieci schede da guardare piu' che da consultare, aperte dal pulsante
// "Vetrina" (o dal menu ⋮ su telefono): Videoteca 3D (v35), Rewind dell'anno, calendario delle
// visioni, linea del tempo, muro di locandine per colore, costellazione degli
// attori, DNA dei gusti, generi contro il pubblico, passaporto, indovina la
// serie. Stesso linguaggio delle statistiche (classi stx- riusate dove
// coincidono, vtr- per il resto) e stesse regole: niente stile inline oltre
// alle misure, grafici SVG con attributi, suggerimento a comparsa in <body>.
//
// Il tempo nell'anno viene dalle date di ogni spunta (watchedAt, dalla v23) e,
// per quello che c'era prima, da una stima: gli episodi senza data di una
// serie si distribuiscono fra inizio e fine nel diario. Ogni scheda che usa la
// stima lo dice.

const runtimeOf = (title) => showDetailsCache.get(title)?.episode_run_time?.[0] || 42;
const libraryEntries = () => {
  const seen = new Set(), out = [];
  for (const cat of data) for (const show of cat.shows) {
    if (seen.has(show.title)) continue;
    seen.add(show.title);
    out.push({ show, cat, type: categoryTypeOf(cat) });
  }
  return out;
};
const dayAfter = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);

// giorno ISO -> { exact, est, titles: Map(titolo -> episodi) }
const viewingDays = () => {
  const days = new Map();
  const add = (iso, title, n, exact) => {
    let e = days.get(iso);
    if (!e) { e = { exact: 0, est: 0, titles: new Map() }; days.set(iso, e); }
    if (exact) e.exact += n; else e.est += n;
    e.titles.set(title, (e.titles.get(title) || 0) + n);
  };
  for (const { show } of libraryEntries()) {
    const title = show.title;
    const w = watchData[title];
    if (!w) continue;
    const keys = new Set(watchedKeysOf(title));
    let stamped = 0;
    for (const [k, iso] of Object.entries(w.watchedAt || {})) {
      if (!keys.has(k) || !parseIsoDay(iso)) continue;
      add(String(iso).slice(0, 10), title, 1, true);
      stamped++;
    }
    const start = parseIsoDay(w.startedAt);
    const finish = parseIsoDay(w.finishedAt);
    const end = finish || (w.lastMarkedAt ? parseIsoDay(localIsoDate(new Date(w.lastMarkedAt))) : null);
    if (!start || !end || end < start) continue;
    const total = finish ? Math.max(keys.size, showDetailsCache.get(title)?.number_of_episodes || 0) : keys.size;
    const undated = Math.max(0, total - stamped);
    const span = Math.round((end - start) / DAY_MS) + 1;
    // Oltre due anni fra inizio e fine la stima non direbbe nulla.
    if (!undated || span > 730) continue;
    for (let i = 0; i < span; i++) add(localIsoDate(dayAfter(start, i)), title, undated / span, false);
  }
  return days;
};

const vetrinaYears = (days) => {
  const now = new Date().getFullYear();
  const ys = new Set([now]);
  for (const iso of days.keys()) ys.add(+iso.slice(0, 4));
  for (const w of Object.values(watchData)) for (const k of ['startedAt', 'finishedAt']) if (w?.[k]) ys.add(+String(w[k]).slice(0, 4));
  return [...ys].filter(y => y > 1990 && y <= now).sort((a, b) => b - a);
};

const MONTHS_IT = Array.from({ length: 12 }, (_, i) => new Date(2026, i, 1).toLocaleString('it-IT', { month: 'long' }));
const MONTHS_SHORT_IT = MONTHS_IT.map(m => m.slice(0, 3));
const fmtEpisodes = (n) => (n >= 10 || Number.isInteger(n) ? fmtInt(n) : fmtDec(n, 1));

const yearChips = (years, current) => years.length > 1 ? `<div class="vtr-years" role="group" aria-label="Anno">${years.map(y =>
  `<button type="button" class="stx-chip" data-year="${y}" aria-pressed="${y === current}">${y}</button>`).join('')}</div>` : '';

const estimateNote = (exact, total) => (total - exact > 0.5
  ? `<p class="stx-note">${exact ? `${fmtInt(exact)} episodi hanno la data della spunta; gli altri ${fmtEpisodes(total - exact)}` : `Tutti gli ${fmtEpisodes(total)} episodi`} sono stimati dal diario (inizio e fine di ogni serie). Dalla v23 ogni spunta ha la sua data, e la stima si assottiglia da sola.</p>`
  : '');

// ---------- 1. Videoteca ----------
// [v35] Le serie come cofanetti su scaffali. Sullo scaffale ogni serie e' un
// dorso, largo quanto le sue stagioni; un tocco lo estrae e apre un cofanetto
// 3D vero (sei facce in CSS, nessuna libreria) da girare col dito: davanti la
// locandina, dietro i voti, di taglio una custodia per stagione.
// Un solo elemento per scaffale sta nell'ordine di tabulazione: dentro ci si
// muove con le frecce, altrimenti servirebbero 150 Tab per uscirne.
const SHELF_ORDERS = [
  { id: 'cat', label: 'Per categoria' },
  { id: 'vote', label: 'Per voto' },
  { id: 'color', label: 'Per colore' },
];
const SHELF_VOTES = [[9, 'Da 9 in su'], [8, 'Da 8 a 9'], [7, 'Da 7 a 8'], [6, 'Da 6 a 7'], [0, 'Sotto il 6']];
const SHELF_HUES = [[0.045, 'Rossi'], [0.115, 'Arancioni'], [0.19, 'Gialli'], [0.44, 'Verdi'], [0.55, 'Azzurri'], [0.71, 'Blu'], [0.82, 'Viola'], [0.94, 'Rosa'], [1.01, 'Rossi']];

const seasonsOf = (show) => Math.max(1, parseInt(showDetailsCache.get(show.title)?.number_of_seasons || show.seasons_count, 10) || 1);
const spineWidth = (seasons) => Math.round(Math.min(84, 26 + (seasons - 1) * 5));

const shelfItems = () => libraryEntries()
  .filter(x => x.type !== 'todo' && x.type !== 'future')
  .map(({ show, cat, type }) => ({
    title: show.title, poster: show.poster || null, cat: cat.name, watching: type === 'watching',
    seasons: seasonsOf(show), rating: ratingOf(show.title)?.average ?? null,
  }));

const shelvesOf = (items, order) => {
  const byVote = (a, b) => (b.rating ?? -1) - (a.rating ?? -1) || a.title.localeCompare(b.title);
  const groups = new Map();
  const put = (key, x) => { if (!groups.has(key)) groups.set(key, []); groups.get(key).push(x); };
  if (order === 'vote') {
    for (const x of [...items].sort(byVote)) put(x.rating === null ? 'Senza voto' : SHELF_VOTES.find(([min]) => x.rating >= min)[1], x);
  } else if (order === 'color') {
    const hue = (x) => (x.poster && posterColors[x.poster] ? hueOf(posterColors[x.poster]) % 1 : null);
    SHELF_HUES.forEach(([, label]) => { if (!groups.has(label)) groups.set(label, []); });
    for (const x of [...items].sort((a, b) => (hue(a) ?? 9) - (hue(b) ?? 9))) {
      const h = hue(x);
      put(h === null ? 'Senza colore' : SHELF_HUES.find(([max]) => h < max)[1], x);
    }
  } else {
    for (const x of items) put(x.cat, x);
  }
  return [...groups].filter(([, list]) => list.length).map(([label, list]) => ({ label, items: list }));
};

const spineTint = (poster) => (poster && posterColors[poster] ? ` --tile-rgb:${escapeHtml(posterColors[poster])};` : '');
const spineHtml = (x) => `${x.poster ? `<img class="poster" src="${escapeHtml(smallPoster(x.poster))}" alt="" loading="lazy" draggable="false">` : ''}
  <span class="vtk-spine-title">${escapeHtml(x.title)}</span><span class="vtk-spine-vote">${x.rating === null ? '' : fmtVote(x.rating)}</span>`;

const renderShelf = (panel, ctx) => {
  const items = shelfItems();
  if (!items.length) {
    panel.innerHTML = '<div class="vtr-empty"><p>Gli scaffali sono vuoti.</p><p>Aggiungi una serie che hai visto o che stai guardando e qui troverai il suo cofanetto.</p></div>';
    return;
  }
  const seasons = items.reduce((n, x) => n + x.seasons, 0);
  let order = ctx.ui.shelfOrder || 'cat';
  let flat = [];
  let alive = true, reading = false;
  const boxes = () => [...panel.querySelectorAll('.vtk-box')];
  const boxOf = (title) => boxes().find(b => flat[+b.dataset.box]?.title === title) || null;

  const paint = () => {
    const shelves = shelvesOf(items, order);
    flat = shelves.flatMap(s => s.items);
    const unread = items.filter(x => x.poster && !posterColors[x.poster]).length;
    let i = 0;
    panel.innerHTML = `<p class="vtr-lead"><b>${fmtInt(items.length)}</b> ${items.length === 1 ? 'cofanetto' : 'cofanetti'}, <b>${fmtInt(seasons)}</b> ${seasons === 1 ? 'stagione' : 'stagioni'}: più è spesso il dorso, più è lunga la serie. Toccane uno per tirarlo fuori.${
      order === 'color' && unread && (reading || posterColorOff) ? (posterColorOff ? ' Non riesco a leggere i colori di alcune locandine.' : ` Sto ancora leggendo i colori: ne ${unread === 1 ? 'manca 1' : `mancano ${fmtInt(unread)}`}.`) : ''}</p>
      <div class="vtk-orders" role="group" aria-label="Ordine degli scaffali">${SHELF_ORDERS.map(o =>
        `<button type="button" class="stx-chip" data-order="${o.id}" aria-pressed="${o.id === order}">${o.label}</button>`).join('')}</div>
      <div class="vtk-case">${shelves.map(s => `<section class="vtk-shelf" aria-label="${escapeHtml(s.label)}">
        <div class="vtk-bay">${s.items.map((x, k) => `<button type="button" class="vtk-box${x.watching ? ' is-watching' : ''}" data-box="${i++}" tabindex="${k ? -1 : 0}"
          aria-label="${escapeHtml(`${x.title}, ${x.seasons} ${x.seasons === 1 ? 'stagione' : 'stagioni'}${x.rating === null ? '' : `, voto ${fmtVote(x.rating)}`}${x.watching ? ', in corso' : ''}`)}"
          style="--w:${spineWidth(x.seasons)}px; --lift:${parseInt(hashString(x.title), 16) % 4}; --k:${Math.min(k, 24)};${spineTint(x.poster)}"><span class="vtk-solid"><span class="vtk-spine">${spineHtml(x)}</span></span></button>`).join('')}</div>
        <h3 class="vtk-plate"><span>${escapeHtml(s.label)}</span><small>${fmtInt(s.items.length)}</small></h3>
      </section>`).join('')}</div>`;
  };

  // Col mouse o col focus il dorso si sporge e mostra di sbieco la locandina.
  // La copertina si crea solo in quel momento: 150 facce 3D ferme peserebbero.
  let peeked = null;
  const unpeek = () => {
    if (!peeked) return;
    const box = peeked;
    peeked = null;
    box.classList.remove('is-peek');
    setTimeout(() => { if (!box.classList.contains('is-peek')) box.querySelector('.vtk-peek')?.remove(); }, 320);
  };
  const peek = (box) => {
    if (box === peeked) return;
    unpeek();
    const x = box && flat[+box.dataset.box];
    if (!x) return;
    peeked = box;
    if (!box.querySelector('.vtk-peek')) {
      const cover = document.createElement('span');
      cover.className = 'vtk-peek';
      cover.innerHTML = `${posterFallbackHtml(x.title)}${x.poster ? `<img class="poster" src="${escapeHtml(smallPoster(x.poster))}" alt="" draggable="false">` : ''}`;
      box.querySelector('.vtk-solid').appendChild(cover);
      void box.offsetWidth; // parte da ferma, altrimenti la transizione salta
    }
    box.classList.add('is-peek');
  };
  const onOver = (e) => { if (e.pointerType === 'mouse') peek(e.target.closest('.vtk-box')); };
  const onLeave = () => unpeek();
  const onFocus = (e) => {
    const box = e.target.closest('.vtk-box');
    if (box && box.matches(':focus-visible')) peek(box);
  };

  const onClick = (e) => {
    const o = e.target.closest('[data-order]');
    if (o) {
      order = ctx.ui.shelfOrder = o.dataset.order;
      peeked = null;
      if (order === 'color') readColors();
      paint();
      panel.querySelector(`[data-order="${order}"]`)?.focus();
      return;
    }
    const box = e.target.closest('.vtk-box');
    if (!box) return;
    unpeek();
    openBoxSet(flat, +box.dataset.box, boxOf);
  };
  const onKey = (e) => {
    const box = e.target.closest?.('.vtk-box');
    if (!box) return;
    const mates = [...box.parentElement.children];
    const at = mates.indexOf(box);
    const bays = [...panel.querySelectorAll('.vtk-bay')];
    const bay = bays.indexOf(box.parentElement);
    let to = null;
    if (e.key === 'ArrowRight') to = mates[at + 1] || bays[bay + 1]?.firstElementChild;
    else if (e.key === 'ArrowLeft') to = mates[at - 1] || bays[bay - 1]?.lastElementChild;
    else if (e.key === 'ArrowDown') to = bays[bay + 1]?.children[Math.min(at, bays[bay + 1].children.length - 1)];
    else if (e.key === 'ArrowUp') to = bays[bay - 1]?.children[Math.min(at, bays[bay - 1].children.length - 1)];
    else if (e.key === 'Home') to = mates[0];
    else if (e.key === 'End') to = mates[mates.length - 1];
    else return;
    e.preventDefault();
    if (!to) return;
    [...to.parentElement.children].forEach(b => { b.tabIndex = b === to ? 0 : -1; });
    to.focus();
  };

  // I colori servono tutti solo per l'ordine per colore; negli altri casi
  // bastano quelli gia' letti dalle card.
  const readColors = () => {
    const missing = items.filter(x => x.poster && !posterColors[x.poster]);
    if (reading || !missing.length || posterColorOff) return;
    reading = true;
    let done = 0, timer = null;
    missing.forEach(x => posterColorOf(x.poster).then(() => {
      done++;
      if (done === missing.length) reading = false;
      if (alive && !timer) timer = setTimeout(() => {
        timer = null;
        if (!alive || order !== 'color' || !ctx.isCurrent('shelf')) return;
        const focused = flat[+panel.querySelector('.vtk-box:focus')?.dataset.box]?.title;
        peeked = null;
        paint();
        if (focused) boxOf(focused)?.focus({ preventScroll: true });
      }, 900);
    }));
  };

  // I dettagli TMDB possono arrivare dopo e ridisegnare la scheda: si torna
  // dov'era lo scorrimento.
  const onScroll = () => { ctx.ui.shelfScroll = panel.scrollTop; };
  if (order === 'color') readColors();
  paint();
  panel.scrollTop = ctx.ui.shelfScroll || 0;
  const events = [['pointerover', onOver], ['pointerleave', onLeave], ['focusin', onFocus], ['focusout', onLeave], ['click', onClick], ['keydown', onKey], ['scroll', onScroll]];
  events.forEach(([n, f]) => panel.addEventListener(n, f));
  return () => { alive = false; events.forEach(([n, f]) => panel.removeEventListener(n, f)); };
};

// Il cofanetto estratto. `sourceOf(titolo)` restituisce il dorso sullo scaffale:
// il volo parte da li' e ci ritorna, anche se nel frattempo si e' passati a
// un'altra serie o gli scaffali sono stati ridisegnati.
const BOX_FRONT = 28;
const BOX_BACK = 194;
const openBoxSet = (list, index, sourceOf) => {
  const still = prefersReducedMotion();
  const modal = document.createElement('div');
  modal.className = 'modal-overlay vtk-view';
  modal.innerHTML = `<div class="modal-content vtk-stage">
    <div class="modal-header"><h2></h2><button class="modal-close" aria-label="Rimetti a posto">&times;</button></div>
    <div class="vtk-scene"><div class="vtk-fly"><div class="vtk-cube"></div></div><div class="vtk-floor" aria-hidden="true"></div></div>
    <div class="vtk-info" aria-live="polite"></div>
    <div class="vtk-controls">
      <button type="button" class="btn btn-secondary vtk-step" data-step="-1" aria-label="Cofanetto precedente"><i class="fas fa-chevron-left" aria-hidden="true"></i></button>
      <button type="button" class="btn btn-secondary" data-flip><i class="fas fa-rotate btn-icon" aria-hidden="true"></i> Gira</button>
      <button type="button" class="btn btn-primary" data-open><i class="fas fa-circle-info btn-icon" aria-hidden="true"></i> Apri la scheda</button>
      <button type="button" class="btn btn-secondary vtk-step" data-step="1" aria-label="Cofanetto successivo"><i class="fas fa-chevron-right" aria-hidden="true"></i></button>
    </div>
  </div>`;
  const $ = (s) => modal.querySelector(s);
  const scene = $('.vtk-scene'), fly = $('.vtk-fly'), cube = $('.vtk-cube');
  let ry = BOX_FRONT, rx = -6, closing = false, hidden = null;

  const showsFront = () => Math.cos(ry * Math.PI / 180) >= 0;
  const turn = (y, x = rx) => {
    ry = y; rx = Math.max(-28, Math.min(28, x));
    cube.style.setProperty('--ry', `${round1(ry)}deg`);
    cube.style.setProperty('--rx', `${round1(rx)}deg`);
    $('[data-flip]').setAttribute('aria-label', showsFront() ? 'Gira: mostra i voti' : 'Gira: mostra la copertina');
  };
  const flip = () => {
    const goal = showsFront() ? BOX_BACK : BOX_FRONT;
    let next = Math.floor(ry / 360) * 360 + goal;
    while (next <= ry + 20) next += 360;
    turn(next, -6);
  };
  const hideSource = (title) => {
    hidden?.classList.remove('is-out');
    hidden = sourceOf(title);
    hidden?.classList.add('is-out');
    return hidden;
  };
  // Trasformazione che sovrappone il dorso del cofanetto al dorso sullo scaffale.
  const shelfPose = (src) => {
    const a = src?.getBoundingClientRect?.(), b = fly.getBoundingClientRect();
    if (!a || !a.height || !b.height) return 'translate(0px, 40px) scale(0.6)';
    return `translate(${round1(a.left + a.width / 2 - b.left - b.width / 2)}px, ${round1(a.top + a.height / 2 - b.top - b.height / 2)}px) scale(${(a.height / b.height).toFixed(3)})`;
  };

  const fill = () => {
    const x = list[index];
    const d = showDetailsCache.get(x.title);
    const vote = ratingOf(x.title);
    const w = watchData[x.title];
    const span = computeWatchSummary(w);
    const year = String(d?.first_air_date || '').slice(0, 4);
    const nets = d?.networks && d.networks !== 'N/A' ? d.networks : '';
    const notes = (w?.journal || []).slice().sort((a, b) => (b.date || '').localeCompare(a.date || '')).slice(0, 3);
    const rows = RATING_TOOLTIP_CATS.filter(c => typeof vote?.[c.key] === 'number');
    $('.modal-header h2').textContent = x.title;
    modal.style.setProperty('--n', Math.min(x.seasons, 14));
    modal.style.setProperty('--d', `${Math.round(spineWidth(x.seasons) * 1.25)}px`);
    if (x.poster && posterColors[x.poster]) modal.style.setProperty('--tile-rgb', posterColors[x.poster]);
    else {
      modal.style.removeProperty('--tile-rgb');
      if (x.poster) posterColorOf(x.poster).then(rgb => { if (rgb && list[index] === x) modal.style.setProperty('--tile-rgb', rgb); });
    }
    cube.innerHTML = `
      <div class="vtk-face vtk-front">${posterFallbackHtml(x.title)}${x.poster ? `<img class="poster" src="${escapeHtml(x.poster)}" alt="Locandina di ${escapeHtml(x.title)}" draggable="false">` : ''}</div>
      <div class="vtk-face vtk-back">
        <span class="vtk-back-vote">${vote ? fmtVote(vote.average) : '—'}</span>
        <span class="vtk-back-label">${vote ? 'il tuo voto' : 'ancora senza voto'}</span>
        ${rows.map(c => `<span class="vtk-back-row"><span>${escapeHtml(c.label)}</span><b>${fmtInt(vote[c.key])}</b><i><i class="${statsTier(vote[c.key])}" style="width:${vote[c.key] * 10}%"></i></i></span>`).join('')}
        <span class="vtk-back-foot">${fmtInt(x.seasons)} ${x.seasons === 1 ? 'stagione' : 'stagioni'}</span>
      </div>
      <div class="vtk-face vtk-left" aria-hidden="true"><span class="vtk-spine">${spineHtml(x)}</span></div>
      <div class="vtk-face vtk-right" aria-hidden="true"></div>
      <div class="vtk-face vtk-top" aria-hidden="true"></div>
      <div class="vtk-face vtk-bottom" aria-hidden="true"></div>`;
    $('.vtk-info').innerHTML = `
      <p class="vtk-meta">${[year, `${fmtInt(x.seasons)} ${x.seasons === 1 ? 'stagione' : 'stagioni'}`, nets].filter(Boolean).map(escapeHtml).join(' · ')}</p>
      <p class="vtk-vote">${vote ? `${statsPill(vote.average)} <span>il tuo voto</span>` : '<span>Non l\'hai ancora votata</span>'}</p>
      <h3>Diario</h3>
      ${w?.startedAt || w?.finishedAt ? `<p>${w.startedAt ? `Iniziata il ${escapeHtml(formatWatchDate(w.startedAt))}` : ''}${w.startedAt && w.finishedAt ? ', finita' : w.finishedAt ? 'Finita' : ''}${w.finishedAt ? ` il ${escapeHtml(formatWatchDate(w.finishedAt))}` : ''}${span?.type === 'done' ? ` (${fmtInt(span.days)} ${span.days === 1 ? 'giorno' : 'giorni'})` : ''}.</p>` : ''}
      ${notes.map(n => `<blockquote class="vtk-note">${escapeHtml(n.text)}<footer>${escapeHtml(formatWatchDate(n.date))}</footer></blockquote>`).join('')}
      ${!notes.length && !w?.startedAt && !w?.finishedAt ? '<p>Nessuna nota: puoi scriverla dalla scheda della serie.</p>' : ''}`;
    $('[data-step="-1"]').disabled = index === 0;
    $('[data-step="1"]').disabled = index === list.length - 1;
  };

  // Il dorso guarda chi legge (90 gradi), poi il cofanetto si apre di tre quarti.
  const enter = (from) => {
    modal.classList.add('is-placing');
    fly.style.transform = from;
    turn(90, 0);
    void cube.offsetWidth;
    modal.classList.remove('is-placing');
    fly.style.transform = '';
    turn(BOX_FRONT, -6);
  };
  const step = (n) => {
    const to = index + n;
    if (closing || to < 0 || to >= list.length) return;
    index = to;
    fill();
    hideSource(list[index].title)?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    enter(still ? '' : `translate(${n * 60}px, 0px) scale(0.92)`);
  };

  const finish = () => { hidden?.classList.remove('is-out'); modal.remove(); };
  const close = () => {
    if (closing) return;
    closing = true;
    if (still) { finish(); return; }
    const src = sourceOf(list[index].title);
    const to = shelfPose(src);
    modal.classList.add('is-closing');
    fly.style.transform = to;
    turn(Math.round((ry - 90) / 360) * 360 + 90, 0);
    setTimeout(finish, 460);
  };
  modal.__dismiss = close; // Esc

  let drag = null;
  scene.addEventListener('pointerdown', (e) => {
    if (e.button || closing) return;
    drag = { x: e.clientX, y: e.clientY, ry, rx, t: e.timeStamp, lastX: e.clientX, v: 0, moved: false, id: e.pointerId };
    try { scene.setPointerCapture(e.pointerId); } catch (err) { /* puntatore gia' rilasciato */ }
  });
  scene.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < 6) return;
    if (!drag.moved) { drag.moved = true; modal.classList.add('is-dragging'); }
    drag.v = (e.clientX - drag.lastX) / Math.max(1, e.timeStamp - drag.t);
    drag.lastX = e.clientX; drag.t = e.timeStamp;
    turn(drag.ry + dx * 0.55, drag.rx - dy * 0.25);
  });
  const drop = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const { moved, v, t } = drag;
    drag = null;
    modal.classList.remove('is-dragging');
    if (e.type === 'pointercancel') return;
    if (!moved) { flip(); return; }
    // Rilasciato in corsa: continua a girare un po' e si ferma da solo.
    if (!still && e.timeStamp - t < 60) turn(ry + Math.max(-240, Math.min(240, v * 130)), rx);
  };
  scene.addEventListener('pointerup', drop);
  scene.addEventListener('pointercancel', drop);

  modal.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft') { e.preventDefault(); step(-1); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); step(1); }
  });
  modal.querySelectorAll('[data-step]').forEach(b => { b.onclick = () => step(+b.dataset.step); });
  $('[data-flip]').onclick = flip;
  $('[data-open]').onclick = () => openShowDetails(list[index].title);
  $('.modal-close').onclick = close;
  modal.onclick = (e) => { if (e.target === modal) close(); };

  fill();
  mountModal(modal);
  const src = sourceOf(list[index].title);
  const from = still ? '' : shelfPose(src);
  hideSource(list[index].title);
  enter(from);
};

// ---------- 2. Rewind ----------
const rewindOf = (year, days) => {
  const y = String(year);
  const perTitle = new Map(), perMonth = Array(12).fill(0);
  let episodes = 0, exact = 0, minutes = 0;
  for (const [iso, d] of days) {
    if (!iso.startsWith(y)) continue;
    const n = d.exact + d.est;
    episodes += n; exact += d.exact;
    perMonth[+iso.slice(5, 7) - 1] += n;
    for (const [t, c] of d.titles) { perTitle.set(t, (perTitle.get(t) || 0) + c); minutes += c * runtimeOf(t); }
  }
  const lib = libraryEntries().map(x => x.show.title);
  const inYear = (iso) => !!iso && String(iso).startsWith(y);
  const finished = lib.filter(t => inYear(watchData[t]?.finishedAt));
  const started = lib.filter(t => inYear(watchData[t]?.startedAt));
  const votes = lib.filter(t => inYear(ratingOf(t)?.savedAt)).length;
  const candidates = [...new Set([...finished, ...perTitle.keys()])]
    .map(t => ({ t, r: ratingOf(t)?.average })).filter(x => typeof x.r === 'number')
    .sort((a, b) => b.r - a.r || (perTitle.get(b.t) || 0) - (perTitle.get(a.t) || 0));
  const weigh = (keysOf) => {
    const m = new Map();
    for (const [t, c] of perTitle) for (const k of keysOf(t)) m.set(k, (m.get(k) || 0) + c);
    return [...m].sort((a, b) => b[1] - a[1]);
  };
  const genres = weigh(t => showDetailsCache.get(t)?.genre_names || []);
  const nets = weigh(t => String(showDetailsCache.get(t)?.networks || '').split(', ').filter(n => n && n !== 'N/A'));
  const binge = finished.map(t => {
    const s = computeWatchSummary(watchData[t]);
    const eps = showDetailsCache.get(t)?.number_of_episodes || 0;
    return s?.type === 'done' && eps ? { t, perDay: eps / Math.max(1, s.days), eps } : null;
  }).filter(Boolean).sort((a, b) => b.perDay - a.perDay)[0] || null;
  const busiest = perMonth.some(v => v > 0.5) ? perMonth.indexOf(Math.max(...perMonth)) : -1;
  const top = [...perTitle].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([t, c]) => ({ t, eps: c, min: c * runtimeOf(t) }));
  return { year, episodes, exact, minutes, perMonth, finished, started, votes, best: candidates[0] || null,
    genre: genres[0]?.[0] || null, net: nets[0]?.[0] || null, binge, busiest, top, shows: perTitle.size };
};

const renderRewind = (panel, ctx) => {
  const rw = rewindOf(ctx.year, ctx.days());
  const hours = rw.minutes / 60;
  if (!rw.episodes && !rw.finished.length && !rw.started.length) {
    panel.innerHTML = `${yearChips(ctx.years(), ctx.year)}<div class="vtr-empty"><p>Nel ${rw.year} il diario è vuoto.</p><p>Il Rewind si riempie con le serie che sposti dentro e fuori da "Sto guardando" e con gli episodi che spunti.</p></div>`;
    return;
  }
  const highlight = (label, body) => `<div class="vtr-hl"><span class="vtr-hl-label">${label}</span>${body}</div>`;
  const titleBtn = (t) => `<button type="button" class="vtr-hl-title" data-title="${escapeHtml(t)}">${escapeHtml(t)}</button>`;
  const maxMonth = Math.max(1, ...rw.perMonth);
  const maxTop = Math.max(1, ...rw.top.map(x => x.min));
  panel.innerHTML = `${yearChips(ctx.years(), ctx.year)}
    <div class="vtr-rw-cover">
      <span class="vtr-rw-year" aria-hidden="true">${rw.year}</span>
      <h3 class="vtr-rw-lead">Nel ${rw.year} hai passato <b>${fmtInt(hours)} ore</b> con <b>${fmtInt(rw.shows)} serie</b>: <b>${fmtInt(rw.episodes)} episodi</b>${rw.finished.length ? `, <b>${fmtInt(rw.finished.length)}</b> ${rw.finished.length === 1 ? 'finita' : 'finite'}` : ''}.</h3>
    </div>
    <div class="vtr-hls">
      ${rw.best ? highlight('La migliore', `${titleBtn(rw.best.t)}${statsPill(rw.best.r)}`) : ''}
      ${rw.genre ? highlight("Il genere dell'anno", `<b>${escapeHtml(rw.genre)}</b>`) : ''}
      ${rw.net ? highlight("La piattaforma dell'anno", `<b>${escapeHtml(rw.net)}</b>`) : ''}
      ${rw.binge ? highlight('Il binge più rapido', `${titleBtn(rw.binge.t)}<span>${fmtDec(rw.binge.perDay, 1)} episodi al giorno</span>`) : ''}
      ${rw.busiest >= 0 ? highlight('Il mese più intenso', `<b>${MONTHS_IT[rw.busiest]}</b><span>${fmtEpisodes(rw.perMonth[rw.busiest])} episodi</span>`) : ''}
      ${highlight('Iniziate e finite', `<b>${fmtInt(rw.started.length)} e ${fmtInt(rw.finished.length)}</b>${rw.votes ? `<span>${fmtInt(rw.votes)} voti dati</span>` : ''}`)}
    </div>
    <div class="stx-grid">
      <div class="stx-plate"><h4 class="stx-plate-title">Mese per mese<span class="stx-plate-sub">episodi</span></h4>
        <div class="stx-pillars vtr-rw-months" role="img" aria-label="${escapeHtml(`Episodi per mese nel ${rw.year}: ${rw.perMonth.map((v, i) => `${MONTHS_IT[i]} ${fmtEpisodes(v)}`).join(', ')}`)}">${rw.perMonth.map((v, i) => `
          <div class="stx-pillar"><span class="stx-pillar-value">${v >= 0.5 ? fmtInt(v) : ''}</span><span class="stx-pillar-track"><span class="stx-pillar-fill" style="height:${(v / maxMonth) * 100}%"></span></span><span class="stx-pillar-label">${MONTHS_SHORT_IT[i]}</span></div>`).join('')}
        </div>
      </div>
      <div class="stx-plate"><h4 class="stx-plate-title">Le tue serie dell'anno<span class="stx-plate-sub">ore</span></h4>
        ${rw.top.length ? `<ol class="stx-list">${rw.top.map((x, i) => `<li class="stx-list-item"><span class="stx-rank">${i + 1}</span>
          <button type="button" class="stx-list-main" data-title="${escapeHtml(x.t)}"><span class="stx-list-title">${escapeHtml(x.t)}</span>
          <span class="stx-mini-track vtr-rw-bar"><span class="stx-mini-fill" style="width:${(x.min / maxTop) * 100}%"></span></span></button>
          <span class="stx-count">${fmtInt(x.min / 60)} h</span></li>`).join('')}</ol>` : STATS_EMPTY}
      </div>
    </div>
    ${estimateNote(rw.exact, rw.episodes)}
    <div class="vtr-actions"><button type="button" class="btn btn-primary" data-rw-share><i class="fas fa-share-nodes btn-icon" aria-hidden="true"></i> Condividi il tuo ${rw.year}</button></div>`;
  panel.querySelector('[data-rw-share]').onclick = () => shareRewind(rw);
};

// Immagine verticale 1080x1350 (formato delle storie e dei post): disegnata a
// mano su canvas come la card singola, nessuna immagine esterna.
const drawRewindImage = async (rw) => {
  try { await Promise.all(['200 100px Unbounded', '600 40px Sora', '400 40px Sora'].map(f => document.fonts?.load?.(f))); } catch (e) { /* si ripiega sul font di sistema */ }
  const W = 1080, H = 1350;
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d');
  const c = {
    bg: cssVar('--stx-void', '#000000'), text: cssVar('--text', '#ededed'), muted: cssVar('--text-muted', '#8a8a8a'),
    accent: cssVar('--accent', '#e0323c'), accentLight: cssVar('--accent-light', '#f0555f'), gold: cssVar('--gold', '#d4af37'),
    line: cssVar('--surface-strong', 'rgba(255,255,255,0.07)'), rgb: cssVar('--accent-rgb', '224, 50, 60'),
  };
  const disp = "Unbounded, 'Segoe UI', sans-serif", body = "Sora, 'Segoe UI', sans-serif";
  ctx.fillStyle = c.bg; ctx.fillRect(0, 0, W, H);
  const glow = ctx.createRadialGradient(260, 260, 10, 260, 260, 760);
  glow.addColorStop(0, `rgba(${c.rgb}, 0.32)`); glow.addColorStop(1, `rgba(${c.rgb}, 0)`);
  ctx.fillStyle = glow; ctx.fillRect(0, 0, W, H);
  const P = 84;
  ctx.fillStyle = c.muted; ctx.font = `400 40px ${body}`;
  ctx.fillText('Il mio anno in serie', P, 150);
  ctx.save(); ctx.shadowColor = `rgba(${c.rgb}, 0.8)`; ctx.shadowBlur = 40;
  ctx.fillStyle = c.text; ctx.font = `200 250px ${disp}`;
  ctx.fillText(String(rw.year), P - 10, 390); ctx.restore();
  ctx.fillStyle = c.accentLight; ctx.font = `300 112px ${disp}`;
  ctx.fillText(`${fmtInt(rw.minutes / 60)} ore`, P, 560);
  ctx.fillStyle = c.muted; ctx.font = `400 34px ${body}`;
  ctx.fillText(`davanti allo schermo, ${fmtInt(rw.episodes)} episodi`, P, 615);
  const facts = [
    [fmtInt(rw.shows), 'serie guardate'], [fmtInt(rw.finished.length), rw.finished.length === 1 ? 'finita' : 'finite'],
    [rw.best ? fmtVote(rw.best.r) : '—', 'la migliore'], [rw.busiest >= 0 ? MONTHS_SHORT_IT[rw.busiest] : '—', 'il mese top'],
  ];
  facts.forEach(([v, l], i) => {
    const x = P + i * 232;
    ctx.fillStyle = c.text; ctx.font = `300 64px ${disp}`; ctx.fillText(v, x, 760);
    ctx.fillStyle = c.muted; ctx.font = `400 28px ${body}`; ctx.fillText(l, x, 805);
  });
  let y = 900;
  const row = (label, value) => {
    ctx.fillStyle = c.muted; ctx.font = `400 30px ${body}`; ctx.fillText(label, P, y);
    ctx.fillStyle = c.text; ctx.font = `600 38px ${body}`;
    wrapCanvasText(ctx, value, P + 330, y, W - P * 2 - 330, 44, 1);
    y += 66;
  };
  if (rw.best) row('La migliore', rw.best.t);
  if (rw.genre) row('Il genere', rw.genre);
  if (rw.net) row('La piattaforma', rw.net);
  if (rw.top[0]) row('La più vista', rw.top[0].t);
  ctx.fillStyle = c.line; ctx.fillRect(P, H - 150, W - P * 2, 2);
  ctx.fillStyle = c.accent; ctx.font = `600 34px ${disp}`;
  ctx.fillText('TVTRACKER', P, H - 84);
  return canvas;
};

// Condivisione di un canvas: foglio di condivisione del telefono se c'e',
// altrimenti download. Era dentro shareShowCard; ora la usano in due.
const shareCanvasImage = (canvas, baseName, title) => new Promise((resolve) => {
  canvas.toBlob(async (blob) => {
    if (!blob) { showError('Non sono riuscito a generare l\'immagine.'); resolve(false); return; }
    const safeName = baseName.replace(/[^a-z0-9]+/gi, '_').toLowerCase();
    const file = new File([blob], `${safeName}.png`, { type: 'image/png' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title }); resolve(true); return; }
      catch (e) { /* annullato o fallito: si prosegue col download */ }
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = `${safeName}.png`;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { a.remove(); URL.revokeObjectURL(url); }, 1000);
    resolve(true);
  }, 'image/png');
});

const shareRewind = async (rw) => {
  try {
    const canvas = await drawRewindImage(rw);
    await shareCanvasImage(canvas, `tvtracker_rewind_${rw.year}`, `Il mio ${rw.year} in serie`);
  } catch (e) {
    console.error('Errore immagine Rewind:', e);
    showError('Non sono riuscito a generare l\'immagine del Rewind.');
  }
};

// ---------- 3. Calendario ----------
const HM = { cell: 15, left: 30, top: 22 };
const renderHeatmap = (panel, ctx) => {
  const year = ctx.year, days = ctx.days();
  const first = new Date(year, 0, 1);
  const offset = (first.getDay() + 6) % 7; // settimane da lunedi'
  const total = Math.round((new Date(year + 1, 0, 1) - first) / DAY_MS);
  const today = startOfToday();
  const cells = [];
  let max = 0;
  for (let i = 0; i < total; i++) {
    const d = dayAfter(first, i), iso = localIsoDate(d);
    const e = days.get(iso);
    const v = e ? e.exact + e.est : 0;
    if (v > max) max = v;
    cells.push({ i, d, iso, e, v, col: Math.floor((i + offset) / 7), row: (i + offset) % 7, future: d > today });
  }
  max = Math.max(1, max);
  const W = HM.left + 54 * HM.cell, H = HM.top + 7 * HM.cell + 6;
  const dots = cells.map(c => {
    const cx = HM.left + c.col * HM.cell + HM.cell / 2, cy = HM.top + c.row * HM.cell + HM.cell / 2;
    const r = c.v > 0 ? 1.8 + Math.sqrt(c.v / max) * 4.7 : 1.3;
    const cls = c.future ? 'vtr-hm-future' : !c.v ? 'vtr-hm-zero' : c.e.exact > 0 ? 'vtr-hm-on' : 'vtr-hm-est';
    return `<circle class="vtr-hm ${cls}" cx="${round1(cx)}" cy="${round1(cy)}" r="${round1(r)}"/>`;
  }).join('');
  const months = MONTHS_SHORT_IT.map((m, k) => {
    const c = cells.find(x => x.d.getMonth() === k && x.d.getDate() === 1);
    return `<text class="vtr-axis" x="${round1(HM.left + c.col * HM.cell + 2)}" y="12">${m}</text>`;
  }).join('');
  const wd = [['lun', 0], ['mer', 2], ['ven', 4]].map(([l, r]) => `<text class="vtr-axis" x="0" y="${HM.top + r * HM.cell + 11}">${l}</text>`).join('');
  // Giorni attivi: almeno una spunta, o almeno un episodio intero di stima.
  const active = cells.filter(c => c.e && (c.e.exact > 0 || c.e.est >= 1));
  const record = [...cells].sort((a, b) => b.v - a.v)[0];
  let streak = 0, run = 0, streakEnd = null;
  for (const c of cells) {
    if (c.e && (c.e.exact > 0 || c.e.est >= 1)) { run++; if (run > streak) { streak = run; streakEnd = c.d; } } else run = 0;
  }
  const exact = cells.reduce((a, c) => a + (c.e?.exact || 0), 0);
  const all = cells.reduce((a, c) => a + c.v, 0);
  ctx.ui.heatmap = { cells, W, H };
  panel.innerHTML = `${yearChips(ctx.years(), year)}
    <div class="stx-facts vtr-facts">
      <div class="stx-fact"><b>${fmtInt(active.length)}</b><span>giorni con almeno un episodio</span></div>
      ${record?.v ? `<div class="stx-fact"><b>${fmtEpisodes(record.v)}</b><span>episodi il ${escapeHtml(record.d.toLocaleDateString('it-IT', { day: 'numeric', month: 'long' }))}, il giorno record</span></div>` : ''}
      ${streak > 1 ? `<div class="stx-fact"><b>${fmtInt(streak)}</b><span>giorni di fila, fino al ${escapeHtml(streakEnd.toLocaleDateString('it-IT', { day: 'numeric', month: 'long' }))}</span></div>` : ''}
    </div>
    <div class="stx-plate"><div class="vtr-hm-scroll">
      <svg class="vtr-hm-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${escapeHtml(`Calendario delle visioni del ${year}: ${fmtInt(active.length)} giorni attivi su ${total}`)}">${months}${wd}<g class="vtr-hm-dots">${dots}</g><circle class="vtr-hm-focus" cx="-20" cy="-20" r="8"/></svg>
    </div>
    <p class="stx-radar-key"><span class="vtr-key-dot is-on" aria-hidden="true"></span><span>Episodi con la data della spunta</span><span class="vtr-key-dot is-est" aria-hidden="true"></span><span>Stima dal diario</span></p></div>
    ${estimateNote(exact, all)}`;
  // Sul telefono il calendario scorre di lato: per l'anno in corso si parte
  // dalle settimane piu' recenti.
  const scroller = panel.querySelector('.vtr-hm-scroll');
  if (year === today.getFullYear() && scroller) scroller.scrollLeft = scroller.scrollWidth;
  const svg = panel.querySelector('.vtr-hm-svg');
  const focus = svg.querySelector('.vtr-hm-focus');
  const pick = (e) => {
    const p = svgPoint(svg, e, W, H);
    const col = Math.floor((p.x - HM.left) / HM.cell), row = Math.floor((p.y - HM.top) / HM.cell);
    return cells.find(c => c.col === col && c.row === row) || null;
  };
  svg.addEventListener('pointermove', (e) => {
    const c = pick(e);
    if (!c || c.future) { statsTip.hide(); focus.setAttribute('cx', -20); return; }
    focus.setAttribute('cx', round1(HM.left + c.col * HM.cell + HM.cell / 2));
    focus.setAttribute('cy', round1(HM.top + c.row * HM.cell + HM.cell / 2));
    const titles = c.e ? [...c.e.titles].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([t]) => `<i>${escapeHtml(t)}</i>`).join('') : '';
    const what = !c.e ? 'nessun episodio' : `${c.e.exact ? `${fmtInt(c.e.exact)} con la data` : ''}${c.e.exact && c.e.est ? ', ' : ''}${c.e.est ? `circa ${fmtEpisodes(c.e.est)} stimati` : ''}`;
    statsTip.show(`<b>${escapeHtml(c.d.toLocaleDateString('it-IT', { weekday: 'long', day: 'numeric', month: 'long' }))}</b><span>${what}</span>${titles}`, e.clientX, e.clientY);
  });
  svg.addEventListener('pointerleave', () => { statsTip.hide(); focus.setAttribute('cx', -20); });
};

// ---------- 4. Linea del tempo ----------
const TL = { left: 8, right: 8, top: 26, row: 9 };
const renderTimeline = (panel, ctx) => {
  const now = new Date().getFullYear();
  const rows = libraryEntries().map(({ show, type }) => {
    const d = showDetailsCache.get(show.title);
    const from = parseInt(String(d?.first_air_date || '').slice(0, 4), 10);
    if (!(from > 1900) || type === 'todo' || type === 'future') return null;
    const lastAir = parseInt(String(d?.last_episode_to_air?.air_date || '').slice(0, 4), 10);
    const ended = d?.status === 'Ended' || d?.status === 'Canceled';
    const to = ended ? (lastAir > 1900 ? lastAir : from) : now;
    return { title: show.title, from, to: Math.max(from, to), live: !ended, rating: ratingOf(show.title)?.average, seasons: d?.number_of_seasons || show.seasons_count || 0 };
  }).filter(Boolean).sort((a, b) => a.from - b.from || a.to - b.to || a.title.localeCompare(b.title));
  if (!rows.length) { panel.innerHTML = `<div class="vtr-empty"><p>Servono i dati TMDB delle serie viste: riapri la Vetrina quando sono arrivati.</p></div>`; return; }
  const y0 = Math.min(...rows.map(r => r.from)), y1 = now + 1;
  const W = 900, H = TL.top + rows.length * TL.row + 10;
  const sx = (y) => TL.left + ((y - y0) / (y1 - y0)) * (W - TL.left - TL.right);
  const step = (y1 - y0) > 40 ? 10 : 5;
  const ticks = [];
  for (let y = Math.ceil(y0 / step) * step; y <= y1; y += step) {
    ticks.push(`<line class="vtr-tl-grid" x1="${round1(sx(y))}" y1="${TL.top - 6}" x2="${round1(sx(y))}" y2="${H}"/><text class="vtr-axis" x="${round1(sx(y))}" y="14" text-anchor="middle">${y}</text>`);
  }
  const bars = rows.map((r, i) => {
    const y = TL.top + i * TL.row;
    const x1 = sx(r.from), x2 = Math.max(x1 + 3, sx(r.to + 1));
    return `<rect class="vtr-tl-bar ${statsTier(r.rating)}${r.live ? ' is-live' : ''}" x="${round1(x1)}" y="${y}" width="${round1(x2 - x1)}" height="${TL.row - 3}" rx="2"/>${r.live ? `<circle class="vtr-tl-live" cx="${round1(x2 + 4)}" cy="${y + (TL.row - 3) / 2}" r="2.4"/>` : ''}`;
  }).join('');
  const longest = [...rows].sort((a, b) => (b.to - b.from) - (a.to - a.from))[0];
  ctx.ui.timeline = { rows, W, H };
  panel.innerHTML = `<div class="stx-facts vtr-facts">
      <div class="stx-fact"><b>${y0}</b><span>l'anno della più vecchia, <button type="button" class="stx-note-link" data-title="${escapeHtml(rows[0].title)}">${escapeHtml(rows[0].title)}</button></span></div>
      <div class="stx-fact"><b>${fmtInt(longest.to - longest.from + 1)} anni</b><span>in onda: la più lunga, <button type="button" class="stx-note-link" data-title="${escapeHtml(longest.title)}">${escapeHtml(longest.title)}</button></span></div>
      <div class="stx-fact"><b>${fmtInt(rows.filter(r => r.live).length)}</b><span>ancora in onda</span></div>
    </div>
    <div class="stx-plate"><h4 class="stx-plate-title">Le tue serie nella storia della TV<span class="stx-plate-sub">dal primo all'ultimo anno in onda</span></h4>
      <svg class="vtr-tl-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${escapeHtml(`Linea del tempo di ${rows.length} serie, dal ${y0} a oggi`)}">${ticks.join('')}<g class="vtr-tl-bars">${bars}</g><rect class="vtr-tl-hover" x="0" y="-20" width="${W}" height="${TL.row}"/></svg>
      <p class="stx-axis-note">Ogni riga è una serie: colore del tuo voto, puntino se è ancora in onda. Clic per aprirla.</p>
    </div>`;
  const svg = panel.querySelector('.vtr-tl-svg');
  const hover = svg.querySelector('.vtr-tl-hover');
  const pick = (e) => rows[Math.floor((svgPoint(svg, e, W, H).y - TL.top) / TL.row)] || null;
  svg.addEventListener('pointermove', (e) => {
    const r = pick(e);
    if (!r) { statsTip.hide(); hover.setAttribute('y', -20); return; }
    hover.setAttribute('y', TL.top + rows.indexOf(r) * TL.row - 1);
    statsTip.show(`<b>${escapeHtml(r.title)}</b><span>${r.from}${r.to > r.from ? `–${r.live ? 'oggi' : r.to}` : ''}${r.seasons ? `, ${r.seasons} ${r.seasons === 1 ? 'stagione' : 'stagioni'}` : ''}</span>${typeof r.rating === 'number' ? `<span>Il tuo voto ${statsPill(r.rating)}</span>` : ''}`, e.clientX, e.clientY);
  });
  svg.addEventListener('pointerleave', () => { statsTip.hide(); hover.setAttribute('y', -20); });
  svg.addEventListener('click', (e) => { const r = pick(e); if (r) { statsTip.hide(); openShowDetails(r.title); } });
};

// ---------- 5. Muro dei colori ----------
// Il colore viene dalla stessa estrazione dell'alone delle card (cache in
// localStorage, coda con al massimo due decodifiche). Se il CDN non lascia
// leggere le immagini, il muro si ordina per voto e lo dice.
const posterColorOf = (url) => new Promise((resolve) => {
  if (posterColors[url]) { resolve(posterColors[url]); return; }
  if (posterColorOff) { resolve(null); return; }
  paletteQueue.push({ url, done: (rgb) => {
    if (!rgb) { if (++posterColorFails >= 3) { posterColorOff = true; paletteQueue.length = 0; } resolve(null); return; }
    posterColorFails = 0;
    posterColors[url] = rgb.join(', ');
    schedulePosterColorSave();
    resolve(posterColors[url]);
  } });
  pumpPaletteQueue();
});
const hueOf = (rgbStr) => {
  const [r, g, b] = String(rgbStr).split(',').map(Number);
  const [h, s] = rgbToHsl(r, g, b);
  return s < 0.18 ? 2 + h : h; // i quasi grigi in fondo
};
const smallPoster = (url) => String(url).replace('/w342/', '/w154/');

const renderWall = (panel, ctx) => {
  const items = libraryEntries().filter(x => x.type !== 'todo' && x.type !== 'future').map(({ show }) => ({ title: show.title, poster: show.poster || null }));
  const paint = () => {
    const colored = items.filter(x => x.poster && posterColors[x.poster]);
    const byHue = posterColorOff || !colored.length;
    const sorted = [...items].sort((a, b) => {
      if (byHue) return (ratingOf(b.title)?.average ?? -1) - (ratingOf(a.title)?.average ?? -1);
      const ha = a.poster && posterColors[a.poster] ? hueOf(posterColors[a.poster]) : 9;
      const hb = b.poster && posterColors[b.poster] ? hueOf(posterColors[b.poster]) : 9;
      return ha - hb;
    });
    const pending = items.filter(x => x.poster && !posterColors[x.poster]).length;
    panel.innerHTML = `<p class="vtr-lead">${byHue
      ? (posterColorOff ? 'Non riesco a leggere i colori delle locandine (il CDN di TMDB non lo permette, o sei offline): qui sono in ordine di voto.' : 'Le locandine in ordine di voto, mentre leggo i colori.')
      : `${fmtInt(items.length)} locandine in ordine di colore${pending && !posterColorOff ? `: ne leggo ancora ${fmtInt(pending)}` : ''}.`}</p>
      <div class="vtr-wall">${sorted.map(x => `<button type="button" class="vtr-wall-item" data-title="${escapeHtml(x.title)}" title="${escapeHtml(x.title)}"${x.poster && posterColors[x.poster] ? ` style="--tile-rgb:${escapeHtml(posterColors[x.poster])}"` : ''}>
        ${posterFallbackHtml(x.title)}${x.poster ? `<img class="poster" src="${escapeHtml(smallPoster(x.poster))}" alt="${escapeHtml(x.title)}" loading="lazy">` : ''}
      </button>`).join('')}</div>`;
  };
  paint();
  let alive = true;
  const missing = items.filter(x => x.poster && !posterColors[x.poster]);
  if (missing.length && !posterColorOff) {
    let done = 0, timer = null;
    missing.forEach(x => posterColorOf(x.poster).then(() => {
      done++;
      // Si ridisegna a gruppi, non a ogni locandina.
      if (alive && (done === missing.length || !timer)) timer = setTimeout(() => { timer = null; if (alive && ctx.isCurrent('wall')) paint(); }, 600);
    }));
  }
  return () => { alive = false; };
};

// ---------- 6. Costellazione ----------
const castGraph = () => {
  const actors = new Map();
  const shows = libraryEntries().filter(x => x.type !== 'todo' && x.type !== 'future');
  for (const { show } of shows) {
    for (const p of showDetailsCache.get(show.title)?.cast || []) {
      if (!p?.name) continue;
      const a = actors.get(p.name) || { name: p.name, titles: new Set() };
      a.titles.add(show.title);
      actors.set(p.name, a);
    }
  }
  const shared = [...actors.values()].filter(a => a.titles.size >= 2).sort((a, b) => b.titles.size - a.titles.size || a.name.localeCompare(b.name)).slice(0, 40);
  const seriesSet = new Set(shared.flatMap(a => [...a.titles]));
  const nodes = [
    ...[...seriesSet].map(t => ({ id: `s:${t}`, kind: 'series', label: t, rating: ratingOf(t)?.average })),
    ...shared.map(a => ({ id: `a:${a.name}`, kind: 'actor', label: a.name, count: a.titles.size })),
  ];
  const index = new Map(nodes.map((n, i) => [n.id, i]));
  const links = shared.flatMap(a => [...a.titles].map(t => [index.get(`a:${a.name}`), index.get(`s:${t}`)]));
  return { nodes, links, actors: shared };
};

// Disposizione a molle, deterministica (partenza su una spirale), calcolata
// una volta all'apertura: con qualche decina di nodi bastano pochi millisecondi.
const layoutGraph = (nodes, links, W, H) => {
  const n = nodes.length;
  nodes.forEach((d, i) => {
    const a = i * 2.399963, r = 30 + 9 * Math.sqrt(i);
    d.x = W / 2 + r * Math.cos(a); d.y = H / 2 + r * Math.sin(a);
  });
  const k = Math.sqrt((W * H) / Math.max(1, n)) * 0.42;
  for (let it = 0; it < 260; it++) {
    const t = 1 - it / 260;
    const fx = new Float64Array(n), fy = new Float64Array(n);
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
      let dx = nodes[i].x - nodes[j].x, dy = nodes[i].y - nodes[j].y;
      const d2 = Math.max(16, dx * dx + dy * dy), f = (k * k) / d2;
      fx[i] += dx * f; fy[i] += dy * f; fx[j] -= dx * f; fy[j] -= dy * f;
    }
    for (const [a, b] of links) {
      const dx = nodes[a].x - nodes[b].x, dy = nodes[a].y - nodes[b].y;
      const d = Math.max(1, Math.hypot(dx, dy)), f = (d * d) / k / d * 0.6;
      fx[a] -= dx * f; fy[a] -= dy * f; fx[b] += dx * f; fy[b] += dy * f;
    }
    for (let i = 0; i < n; i++) {
      fx[i] += (W / 2 - nodes[i].x) * 0.03; fy[i] += (H / 2 - nodes[i].y) * 0.04;
      const m = Math.hypot(fx[i], fy[i]) || 1, lim = 12 * t + 0.5;
      nodes[i].x += (fx[i] / m) * Math.min(m, lim);
      nodes[i].y += (fy[i] / m) * Math.min(m, lim);
    }
  }
  // Niente bordi durante la simulazione (i nodi si schiaccerebbero in fila
  // contro il margine): a fine giro la nuvola si adatta al riquadro.
  const xs = nodes.map(d => d.x), ys = nodes.map(d => d.y);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  const M = 36, sc = Math.min((W - 2 * M) / Math.max(1, x1 - x0), (H - 2 * M) / Math.max(1, y1 - y0));
  const ox = (W - (x1 - x0) * sc) / 2, oy = (H - (y1 - y0) * sc) / 2;
  nodes.forEach(d => { d.x = ox + (d.x - x0) * sc; d.y = oy + (d.y - y0) * sc; });
};

const renderConstellation = (panel, ctx) => {
  const g = castGraph();
  if (!g.actors.length) {
    panel.innerHTML = `<div class="vtr-empty"><p>Nessun attore compare in due delle tue serie, fra i primi sei del cast.</p><p>Il cast arriva con i dati TMDB: più serie in libreria, più stelle in cielo.</p></div>`;
    return;
  }
  const W = 820, H = 560;
  layoutGraph(g.nodes, g.links, W, H);
  const lines = g.links.map(([a, b], i) => `<line class="vtr-cg-link" data-l="${i}" x1="${round1(g.nodes[a].x)}" y1="${round1(g.nodes[a].y)}" x2="${round1(g.nodes[b].x)}" y2="${round1(g.nodes[b].y)}"/>`).join('');
  const nodes = g.nodes.map((d, i) => d.kind === 'series'
    ? `<circle class="vtr-cg-series ${statsTier(d.rating)}" data-n="${i}" cx="${round1(d.x)}" cy="${round1(d.y)}" r="${round1(typeof d.rating === 'number' ? 4 + d.rating * 0.5 : 5)}"/>`
    : `<circle class="vtr-cg-actor" data-n="${i}" cx="${round1(d.x)}" cy="${round1(d.y)}" r="${round1(2.5 + d.count)}"/>`).join('');
  // Etichette solo per gli attori piu' ricorrenti: tutte insieme sarebbero rumore.
  const named = new Set(g.actors.slice(0, 8).map(a => a.name));
  const labels = g.nodes.map((d) => (d.kind === 'actor' && named.has(d.label))
    ? `<text class="vtr-cg-label" x="${round1(d.x)}" y="${round1(d.y - 8 - d.count)}" text-anchor="middle">${escapeHtml(d.label)}</text>` : '').join('');
  panel.innerHTML = `<p class="vtr-lead">${fmtInt(g.actors.length)} volti che ritornano in ${fmtInt(g.nodes.length - g.actors.length)} delle tue serie. In oro gli attori, colorate col tuo voto le serie.</p>
    <div class="vtr-cg">
      <div class="stx-plate vtr-cg-stage"><svg class="vtr-cg-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${escapeHtml(`Costellazione: ${g.actors.slice(0, 10).map(a => `${a.name} in ${a.titles.size} serie`).join(', ')}`)}">
        <defs><filter id="vtrCgBloom" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="3"/></filter></defs>
        <g class="vtr-cg-links">${lines}</g><g class="vtr-cg-glow" filter="url(#vtrCgBloom)">${nodes.replace(/ data-n="\d+"/g, '')}</g><g class="vtr-cg-nodes">${nodes}</g><g class="vtr-cg-labels" aria-hidden="true">${labels}</g>
      </svg></div>
      <div class="stx-plate vtr-cg-side"><h4 class="stx-plate-title">Volti ricorrenti</h4>
        <ul class="vtr-cg-list">${g.actors.slice(0, 18).map(a => `<li><button type="button" class="vtr-cg-actor-btn" data-actor="${escapeHtml(a.name)}"><b>${escapeHtml(a.name)}</b><span>${fmtInt(a.titles.size)} serie</span></button></li>`).join('')}</ul>
      </div>
    </div>`;
  const svg = panel.querySelector('.vtr-cg-svg');
  const nodeEls = [...svg.querySelectorAll('.vtr-cg-nodes [data-n]')];
  const linkEls = [...svg.querySelectorAll('.vtr-cg-link')];
  const focusNode = (i, e) => {
    svg.classList.toggle('has-focus', i >= 0);
    nodeEls.forEach(el => el.classList.remove('is-near', 'is-focus'));
    linkEls.forEach(el => el.classList.remove('is-near'));
    if (i < 0) { statsTip.hide(); return; }
    const near = new Set([i]);
    g.links.forEach(([a, b], li) => { if (a === i || b === i) { near.add(a); near.add(b); linkEls[li].classList.add('is-near'); } });
    near.forEach(n => nodeEls[n]?.classList.add('is-near'));
    nodeEls[i]?.classList.add('is-focus');
    const d = g.nodes[i];
    const others = [...near].filter(n => n !== i).map(n => g.nodes[n].label);
    const html = d.kind === 'actor'
      ? `<b>${escapeHtml(d.label)}</b><span>in ${others.length} delle tue serie</span>${others.slice(0, 6).map(t => `<i>${escapeHtml(t)}</i>`).join('')}`
      : `<b>${escapeHtml(d.label)}</b>${typeof d.rating === 'number' ? `<span>Il tuo voto ${statsPill(d.rating)}</span>` : ''}<span>con ${others.slice(0, 4).map(escapeHtml).join(', ')}</span>`;
    if (e) statsTip.show(html, e.clientX, e.clientY);
    else { const r = nodeEls[i].getBoundingClientRect(); statsTip.show(html, r.right, r.top); }
  };
  const nearest = (e) => {
    const p = svgPoint(svg, e, W, H);
    let best = -1, bd = 18 * Math.max(1, W / (svg.getBoundingClientRect().width || W));
    g.nodes.forEach((d, i) => { const dd = Math.hypot(d.x - p.x, d.y - p.y); if (dd < bd) { bd = dd; best = i; } });
    return best;
  };
  svg.addEventListener('pointermove', (e) => focusNode(nearest(e), e));
  svg.addEventListener('pointerleave', () => focusNode(-1));
  svg.addEventListener('click', (e) => {
    const i = nearest(e);
    if (i >= 0 && g.nodes[i].kind === 'series') { statsTip.hide(); openShowDetails(g.nodes[i].label); }
  });
  panel.querySelectorAll('[data-actor]').forEach(btn => {
    const i = g.nodes.findIndex(d => d.id === `a:${btn.dataset.actor}`);
    btn.addEventListener('pointerenter', () => focusNode(i));
    btn.addEventListener('focus', () => focusNode(i));
    btn.addEventListener('pointerleave', () => focusNode(-1));
    btn.addEventListener('blur', () => focusNode(-1));
    btn.addEventListener('click', () => focusNode(i));
  });
};

// ---------- 7. DNA dei gusti ----------
const renderDna = (panel, ctx) => {
  const st = ctx.stats();
  const rows = mapRows(st.genres, 10);
  if (rows.length < 3) { panel.innerHTML = `<div class="vtr-empty"><p>Servono almeno tre generi fra le serie viste, con i dati TMDB.</p></div>`; return; }
  const total = rows.reduce((a, r) => a + r.value, 0);
  const max = Math.max(...rows.map(r => r.value));
  const C = 230, R0 = 62, R1 = 196, n = rows.length, gap = 0.05;
  const span = (Math.PI * 2) / n;
  const petals = rows.map((r, i) => {
    const a0 = i * span + gap / 2, a1 = (i + 1) * span - gap / 2;
    const rr = R0 + Math.sqrt(r.value / max) * (R1 - R0);
    const [x0, y0] = polarXY(C, C, R0, a0), [x1, y1] = polarXY(C, C, rr, a0), [x2, y2] = polarXY(C, C, rr, a1), [x3, y3] = polarXY(C, C, R0, a1);
    const d = `M${round1(x0)} ${round1(y0)}L${round1(x1)} ${round1(y1)}A${round1(rr)} ${round1(rr)} 0 0 1 ${round1(x2)} ${round1(y2)}L${round1(x3)} ${round1(y3)}A${R0} ${R0} 0 0 0 ${round1(x0)} ${round1(y0)}Z`;
    const [lx, ly] = polarXY(C, C, rr + 16, (a0 + a1) / 2);
    const s = Math.sin((a0 + a1) / 2);
    return { r, i, d, lx, ly, anchor: Math.abs(s) < 0.25 ? 'middle' : s > 0 ? 'start' : 'end' };
  });
  const rated = rows.filter(r => r.rating != null).sort((a, b) => b.rating - a.rating);
  const fav = rated[0], least = rated.length > 2 ? rated[rated.length - 1] : null;
  // Il colore e' relativo ai TUOI generi: con medie tutte fra 7 e 8 le soglie
  // assolute degli anelli darebbero un fiore tutto arancione. Il terzo che
  // premi di piu', quello di mezzo, quello che premi di meno.
  const relTier = new Map(rated.map((r, i) => [r.label, i < rated.length / 3 ? 'stx-good' : i < (rated.length * 2) / 3 ? 'stx-mid' : 'stx-bad']));
  const tierOf = (r) => relTier.get(r.label) || 'stx-none';
  ctx.ui.dna = rows;
  panel.innerHTML = `<p class="vtr-lead vtr-dna-sentence">Guardi soprattutto <b>${escapeHtml(rows[0].label)}</b> e <b>${escapeHtml(rows[1].label)}</b>${fav ? `; il genere che premi di più è <b>${escapeHtml(fav.label)}</b> (${fmtVote(fav.rating)})` : ''}${least && least !== fav ? `, quello che ti convince meno <b>${escapeHtml(least.label)}</b> (${fmtVote(least.rating)})` : ''}.</p>
    <div class="stx-grid stx-grid-feature">
      <div class="stx-plate"><svg class="vtr-dna-svg" viewBox="-90 -6 ${C * 2 + 180} ${C * 2 + 12}" role="img" aria-label="${escapeHtml(`Generi delle serie viste: ${rows.map(r => `${r.label} ${r.value}`).join(', ')}`)}">
        <defs><filter id="vtrDnaBloom" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="5"/></filter></defs>
        <circle class="stx-guide" cx="${C}" cy="${C}" r="${R0 - 8}"/><circle class="stx-guide" cx="${C}" cy="${C}" r="${R1 + 2}"/>
        <g filter="url(#vtrDnaBloom)" class="vtr-dna-glow">${petals.map(p => `<path class="vtr-dna-petal ${tierOf(p.r)}" d="${p.d}"/>`).join('')}</g>
        <g>${petals.map(p => `<path class="vtr-dna-petal ${tierOf(p.r)}" data-g="${p.i}" d="${p.d}"/>`).join('')}</g>
        ${petals.map(p => `<text class="vtr-dna-label" x="${round1(p.lx)}" y="${round1(p.ly + 4)}" text-anchor="${p.anchor}">${escapeHtml(p.r.label)}</text>`).join('')}
        <text class="vtr-dna-center" x="${C}" y="${C - 4}" text-anchor="middle">${fmtInt((rows[0].value / total) * 100)}%</text>
        <text class="vtr-dna-center-sub" x="${C}" y="${C + 18}" text-anchor="middle">${escapeHtml(rows[0].label)}</text>
      </svg></div>
      <div class="stx-plate"><h4 class="stx-plate-title">Generi<span class="stx-plate-sub">serie e voto medio</span></h4>${statsBars(rows, 'dna')}<div class="stx-drill" hidden></div></div>
    </div>
    <p class="stx-radar-key"><span class="vtr-key-dot is-good" aria-hidden="true"></span><span>I generi che premi di più</span><span class="vtr-key-dot is-mid" aria-hidden="true"></span><span>Nella media</span><span class="vtr-key-dot is-bad" aria-hidden="true"></span><span>Quelli che premi di meno</span></p>
    <p class="stx-axis-note">Lunghezza: quante serie di quel genere hai visto. Colore: il voto medio, rispetto agli altri tuoi generi. Una serie può avere più generi.</p>`;
  rows.forEach((r, i) => { ctx.drill[`dna:${i}`] = { label: r.label, titles: r.titles }; });
  const svg = panel.querySelector('.vtr-dna-svg');
  svg.querySelectorAll('[data-g]').forEach(el => {
    const r = rows[+el.dataset.g];
    el.addEventListener('pointermove', (e) => statsTip.show(`<b>${escapeHtml(r.label)}</b><span>${fmtInt(r.value)} serie, ${fmtInt((r.value / total) * 100)}% delle presenze</span>${r.rating != null ? `<span>Voto medio ${statsPill(r.rating)}</span>` : ''}`, e.clientX, e.clientY));
    el.addEventListener('pointerleave', () => statsTip.hide());
    el.addEventListener('click', () => panel.querySelector(`[data-drill="dna:${el.dataset.g}"]`)?.click());
  });
};

// ---------- 8. Tu e il mondo ----------
const renderWorld = (panel, ctx) => {
  const st = ctx.stats();
  const byGenre = new Map();
  for (const r of st.rated) {
    if (r.tmdb == null) continue;
    for (const gname of showDetailsCache.get(r.title)?.genre_names || []) {
      const e = byGenre.get(gname) || { label: gname, mine: 0, world: 0, n: 0, titles: [] };
      e.mine += r.avg; e.world += r.tmdb; e.n++; e.titles.push(r.title);
      byGenre.set(gname, e);
    }
  }
  const rows = [...byGenre.values()].filter(e => e.n >= 2).map(e => ({ ...e, mine: e.mine / e.n, world: e.world / e.n, diff: (e.mine - e.world) / e.n }))
    .sort((a, b) => b.diff - a.diff);
  if (!rows.length) { panel.innerHTML = `<div class="vtr-empty"><p>Servono almeno due serie votate per genere, con il voto TMDB.</p></div>`; return; }
  const lo = Math.max(0, Math.floor(Math.min(...rows.flatMap(r => [r.mine, r.world])) - 0.5)), hi = 10;
  const W = 640, L = 150, Rr = 70, row = 34, T = 28, H = T + rows.length * row + 8;
  const sx = (v) => L + ((v - lo) / (hi - lo)) * (W - L - Rr);
  const grid = [];
  for (let v = lo; v <= hi; v++) grid.push(`<line class="vtr-tl-grid" x1="${round1(sx(v))}" y1="${T - 8}" x2="${round1(sx(v))}" y2="${H}"/><text class="vtr-axis" x="${round1(sx(v))}" y="14" text-anchor="middle">${v}</text>`);
  const bells = rows.map((r, i) => {
    const y = T + i * row + row / 2;
    const up = r.diff >= 0;
    return `<g class="vtr-db" data-r="${i}">
      <text class="vtr-db-label" x="${L - 14}" y="${y + 4}" text-anchor="end">${escapeHtml(r.label)}</text>
      <line class="vtr-db-line ${up ? 'stx-up' : 'stx-down'}" x1="${round1(sx(r.world))}" y1="${y}" x2="${round1(sx(r.mine))}" y2="${y}"/>
      <circle class="vtr-db-world" cx="${round1(sx(r.world))}" cy="${y}" r="5"/>
      <circle class="vtr-db-mine ${up ? 'stx-up' : 'stx-down'}" cx="${round1(sx(r.mine))}" cy="${y}" r="6"/>
      <text class="vtr-db-diff ${up ? 'stx-up' : 'stx-down'}" x="${W - 8}" y="${y + 4}" text-anchor="end">${up ? '+' : ''}${fmtVote(r.diff)}</text>
    </g>`;
  }).join('');
  const most = rows[0], least = rows[rows.length - 1];
  panel.innerHTML = `<p class="vtr-lead">${most.diff > 0.05 ? `Con <b>${escapeHtml(most.label)}</b> sei più generoso del pubblico (${fmtVote(most.diff)} punti in più)` : 'In nessun genere sei più generoso del pubblico'}${least.diff < -0.05 ? `, con <b>${escapeHtml(least.label)}</b> più severo (${fmtVote(-least.diff)} in meno)` : ''}.</p>
    <div class="stx-plate"><svg class="vtr-db-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${escapeHtml(`Voto medio tuo e di TMDB per genere: ${rows.map(r => `${r.label} tu ${fmtVote(r.mine)}, TMDB ${fmtVote(r.world)}`).join('; ')}`)}">${grid.join('')}${bells}</svg>
      <p class="stx-radar-key"><span class="vtr-key-dot is-world" aria-hidden="true"></span><span>TMDB, sulle stesse serie</span><span class="vtr-key-dot is-on" aria-hidden="true"></span><span>Tu</span></p></div>
    <p class="stx-axis-note">Solo i generi con almeno due serie votate. Il voto TMDB è la media del pubblico sulle stesse serie che hai votato tu.</p>`;
  panel.querySelectorAll('.vtr-db').forEach(el => {
    const r = rows[+el.dataset.r];
    el.addEventListener('pointermove', (e) => statsTip.show(`<b>${escapeHtml(r.label)}</b><span>Tu ${statsPill(r.mine)} TMDB <span class="stx-pill stx-none">${fmtVote(r.world)}</span></span><span>${fmtInt(r.n)} serie votate</span>`, e.clientX, e.clientY));
    el.addEventListener('pointerleave', () => statsTip.hide());
  });
};

// ---------- 9. Passaporto ----------
// Il paese d'origine (origin_country) entra nella cache dei dettagli dalla v23:
// le serie scaricate prima non lo hanno finche' non vengono aggiornate. Il
// pulsante "Completa" lo chiede subito a TMDB, sei serie alla volta.
const regionName = (() => {
  let dn = null;
  try { dn = new Intl.DisplayNames(['it'], { type: 'region' }); } catch (e) { dn = null; }
  return (code) => { try { return dn?.of(code) || code; } catch (e) { return code; } };
})();
const languageName = (() => {
  let dn = null;
  try { dn = new Intl.DisplayNames(['it'], { type: 'language' }); } catch (e) { dn = null; }
  return (code) => { try { return dn?.of(code) || code; } catch (e) { return code; } };
})();

const renderPassport = (panel, ctx) => {
  const lib = libraryEntries().filter(x => x.type !== 'todo' && x.type !== 'future');
  const countries = new Map(), langs = new Map();
  const missing = [];
  for (const { show } of lib) {
    const d = showDetailsCache.get(show.title);
    if (!d) continue;
    if (!Array.isArray(d.origin_country)) { missing.push(show); continue; }
    for (const code of d.origin_country.length ? d.origin_country : []) {
      const e = countries.get(code) || { code, titles: [], sum: 0, rated: 0 };
      e.titles.push(show.title);
      const r = ratingOf(show.title)?.average;
      if (typeof r === 'number') { e.sum += r; e.rated++; }
      countries.set(code, e);
    }
    if (d.original_language) langs.set(d.original_language, (langs.get(d.original_language) || 0) + 1);
  }
  const list = [...countries.values()].sort((a, b) => b.titles.length - a.titles.length || a.code.localeCompare(b.code));
  list.forEach((c, i) => { ctx.drill[`country:${i}`] = { label: regionName(c.code), titles: c.titles }; });
  const tilt = (code) => ((parseInt(hashString(code), 16) % 9) - 4);
  panel.innerHTML = `<p class="vtr-lead">${list.length ? `<b>${fmtInt(list.length)}</b> ${list.length === 1 ? 'paese' : 'paesi'} di produzione${langs.size ? ` e <b>${fmtInt(langs.size)}</b> ${langs.size === 1 ? 'lingua originale' : 'lingue originali'}` : ''} fra le serie che hai visto.` : 'Nessun paese ancora: i dati arrivano da TMDB.'}</p>
    ${missing.length ? `<div class="vtr-actions"><button type="button" class="btn btn-secondary" data-complete><i class="fas fa-earth-europe btn-icon" aria-hidden="true"></i> Completa i paesi (${fmtInt(missing.length)} serie)</button><span class="vtr-progress" role="status"></span></div>` : ''}
    <div class="stx-plate"><div class="vtr-stamps">${list.map((c, i) => `
      <button type="button" class="vtr-stamp${i % 3 === 1 ? ' is-gold' : ''}" data-drill="country:${i}" aria-expanded="false" style="--tilt:${tilt(c.code)}deg"
        aria-label="${escapeHtml(`${regionName(c.code)}: ${c.titles.length} serie${c.rated ? `, voto medio ${fmtVote(c.sum / c.rated)}` : ''}. Mostra le serie`)}">
        <span class="vtr-stamp-code">${escapeHtml(c.code)}</span>
        <span class="vtr-stamp-name">${escapeHtml(regionName(c.code))}</span>
        <span class="vtr-stamp-count">${fmtInt(c.titles.length)} serie${c.rated ? `, media ${fmtVote(c.sum / c.rated)}` : ''}</span>
      </button>`).join('')}</div><div class="stx-drill" hidden></div></div>
    ${langs.size ? `<div class="stx-plate"><h4 class="stx-plate-title">Lingue originali</h4><div class="stx-chips">${[...langs].sort((a, b) => b[1] - a[1]).map(([l, n]) => `<span class="vtr-lang">${escapeHtml(languageName(l))}<b>${fmtInt(n)}</b></span>`).join('')}</div></div>` : ''}`;
  const btn = panel.querySelector('[data-complete]');
  if (btn) btn.onclick = async () => {
    if (!navigator.onLine) { showError('Serve la connessione per chiedere i paesi a TMDB.'); return; }
    btn.disabled = true;
    const status = panel.querySelector('.vtr-progress');
    let done = 0;
    for (let i = 0; i < missing.length; i += 6) {
      if (!ctx.isCurrent('passport')) return;
      await Promise.all(missing.slice(i, i + 6).map(show => fetchShowDetails(show.title, showDetailsCache.get(show.title)?.id || show.tmdbId || null, { force: true }).catch(() => null)));
      done = Math.min(missing.length, i + 6);
      status.textContent = `${done} di ${missing.length}…`;
    }
    if (ctx.isCurrent('passport')) ctx.refresh();
  };
};

// ---------- 10. Indovina la serie ----------
const GUESS_ROUNDS = 10;
const GUESS_BLUR = [28, 18, 11, 5, 0];
const renderGuess = (panel, ctx) => {
  const pool = libraryEntries().filter(x => x.show.poster).map(x => x.show);
  if (pool.length < 4) { panel.innerHTML = `<div class="vtr-empty"><p>Servono almeno quattro serie con la locandina.</p></div>`; return; }
  const bestKey = scopedKey('guess-best');
  const game = { round: 0, score: 0, used: new Set(), step: 0, timer: null, answered: false, current: null, options: [] };
  const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
  const stop = () => { clearInterval(game.timer); game.timer = null; };
  const setBlur = () => panel.querySelector('.vtr-guess-poster')?.setAttribute('data-step', String(game.step));
  const next = () => {
    stop();
    if (game.round >= GUESS_ROUNDS) return end();
    game.round++; game.step = 0; game.answered = false;
    const candidates = pool.filter(s => !game.used.has(s.title));
    game.current = candidates[Math.floor(Math.random() * candidates.length)] || pool[0];
    game.used.add(game.current.title);
    game.options = shuffle([game.current, ...shuffle(pool.filter(s => s.title !== game.current.title)).slice(0, 3)]);
    panel.innerHTML = `<div class="vtr-guess">
      <div class="vtr-guess-head"><span>Round <b>${game.round}</b> di ${GUESS_ROUNDS}</span><span>Punti <b data-score>${game.score}</b></span></div>
      <div class="vtr-guess-stage">
        <div class="vtr-guess-poster" data-step="0">${posterFallbackHtml(game.current.title)}<img class="poster" src="${escapeHtml(game.current.poster)}" alt="Locandina da indovinare" draggable="false"></div>
        <div class="vtr-guess-side">
          <p class="vtr-lead">Quale serie è? Prima rispondi, più punti prendi: la locandina si schiarisce da sola.</p>
          <div class="vtr-guess-options">${game.options.map((s, i) => `<button type="button" class="vtr-guess-opt" data-opt="${i}"><kbd>${i + 1}</kbd><span>${escapeHtml(s.title)}</span></button>`).join('')}</div>
          <div class="vtr-guess-feedback" role="status"></div>
        </div>
      </div></div>`;
    panel.querySelectorAll('[data-opt]').forEach(b => { b.onclick = () => answer(+b.dataset.opt); });
    game.timer = setInterval(() => {
      if (!ctx.isCurrent('guess')) { stop(); return; }
      if (game.step < GUESS_BLUR.length - 2) { game.step++; setBlur(); } else stop();
    }, 2600);
  };
  const answer = (i) => {
    if (game.answered) return;
    game.answered = true; stop();
    const right = game.options[i] === game.current;
    const points = right ? GUESS_BLUR.length - 1 - game.step : 0;
    game.score += points;
    game.step = GUESS_BLUR.length - 1; setBlur();
    panel.querySelectorAll('[data-opt]').forEach((b, k) => {
      b.disabled = true;
      if (game.options[k] === game.current) b.classList.add('is-right');
      else if (k === i) b.classList.add('is-wrong');
    });
    panel.querySelector('[data-score]').textContent = String(game.score);
    panel.querySelector('.vtr-guess-feedback').innerHTML = `${right ? `Giusto: <b>+${points}</b>` : `Era <b>${escapeHtml(game.current.title)}</b>`}
      <button type="button" class="btn btn-primary vtr-guess-next">${game.round >= GUESS_ROUNDS ? 'Vedi il risultato' : 'Prossima'}</button>`;
    const nb = panel.querySelector('.vtr-guess-next');
    nb.onclick = next;
    nb.focus();
  };
  const end = () => {
    stop();
    const max = GUESS_ROUNDS * (GUESS_BLUR.length - 1);
    let best = 0;
    try { best = parseInt(localStorage.getItem(bestKey), 10) || 0; } catch (e) { best = 0; }
    const record = game.score > best;
    if (record) { try { localStorage.setItem(bestKey, String(game.score)); } catch (e) { /* spazio pieno */ } }
    panel.innerHTML = `<div class="vtr-guess vtr-guess-end">
      <span class="vtr-rw-year" aria-hidden="true">${game.score}</span>
      <h3 class="vtr-rw-lead">${game.score} punti su ${max}${record ? ': il tuo record' : best ? `. Il record è ${best}` : ''}.</h3>
      <div class="vtr-actions"><button type="button" class="btn btn-primary" data-again><i class="fas fa-rotate-right btn-icon" aria-hidden="true"></i> Gioca ancora</button></div></div>`;
    panel.querySelector('[data-again]').onclick = () => { game.round = 0; game.score = 0; game.used.clear(); next(); };
  };
  const onKey = (e) => {
    if (!ctx.isCurrent('guess') || !panel.isConnected) return;
    if (/^[1-4]$/.test(e.key) && !game.answered && game.options.length) { e.preventDefault(); answer(+e.key - 1); }
  };
  document.addEventListener('keydown', onKey);
  next();
  return () => { stop(); document.removeEventListener('keydown', onKey); };
};

const VTR_PANELS = [
  { id: 'shelf',    label: 'Videoteca',         hint: 'I tuoi cofanetti in 3D',     icon: 'fa-box-archive',    render: renderShelf },
  { id: 'rewind',   label: 'Rewind',            hint: "L'anno in serie",            icon: 'fa-backward',       render: renderRewind },
  { id: 'heatmap',  label: 'Calendario',        hint: 'Giorno per giorno',          icon: 'fa-calendar-days',  render: renderHeatmap },
  { id: 'timeline', label: 'Linea del tempo',   hint: 'Le serie nella storia',      icon: 'fa-bars-staggered', render: renderTimeline },
  { id: 'wall',     label: 'Muro dei colori',   hint: 'Locandine per tinta',        icon: 'fa-palette',        render: renderWall },
  { id: 'cast',     label: 'Costellazione',     hint: 'Attori che ritornano',       icon: 'fa-circle-nodes',   render: renderConstellation },
  { id: 'dna',      label: 'DNA dei gusti',     hint: 'I tuoi generi',              icon: 'fa-dna',            render: renderDna },
  { id: 'world',    label: 'Tu e il mondo',     hint: 'Generi contro il pubblico',  icon: 'fa-scale-unbalanced', render: renderWorld },
  { id: 'passport', label: 'Passaporto',        hint: 'Paesi e lingue',             icon: 'fa-passport',       render: renderPassport },
  { id: 'guess',    label: 'Indovina la serie', hint: 'Dieci locandine sfocate',    icon: 'fa-eye-slash',      render: renderGuess },
];

const openVetrina = (startId = 'shelf') => {
  const modal = document.createElement('div');
  modal.className = 'modal-overlay stx-overlay vtr-overlay';
  modal.innerHTML = `<div class="modal-content stx-modal vtr-modal">
    <div class="modal-header"><h2><i class="fas fa-gem" aria-hidden="true"></i> Vetrina</h2><button class="modal-close" aria-label="Chiudi">&times;</button></div>
    <div class="vtr-layout">
      <div class="vtr-tabs" role="tablist" aria-label="Schede della Vetrina" aria-orientation="vertical">${VTR_PANELS.map(p => `
        <button type="button" class="vtr-tab" role="tab" id="vtr-tab-${p.id}" data-panel="${p.id}" aria-controls="vtr-panel" aria-selected="false" tabindex="-1">
          <i class="fas ${p.icon}" aria-hidden="true"></i><span class="vtr-tab-text"><b>${p.label}</b><small>${p.hint}</small></span>
        </button>`).join('')}</div>
      <div class="vtr-panel stx-body" id="vtr-panel" role="tabpanel" tabindex="0"></div>
    </div>
  </div>`;
  const panel = modal.querySelector('.vtr-panel');
  const tabs = [...modal.querySelectorAll('.vtr-tab')];
  let current = null, cleanup = null, enterTimer = null;
  let daysCache = null, statsCache = null;
  const ctx = {
    year: new Date().getFullYear(),
    ui: {}, drill: {},
    days: () => (daysCache = daysCache || viewingDays()),
    years: () => vetrinaYears(ctx.days()),
    stats: () => (statsCache = statsCache || computeStatistics()),
    isCurrent: (id) => current === id && document.body.contains(modal),
    refresh: () => { daysCache = null; statsCache = null; show(current, { keepFocus: true }); },
  };
  const show = (id, { keepFocus = false } = {}) => {
    const p = VTR_PANELS.find(x => x.id === id) || VTR_PANELS[0];
    if (cleanup) { try { cleanup(); } catch (e) { /* niente */ } cleanup = null; }
    statsTip.hide();
    current = p.id;
    ctx.drill = {};
    tabs.forEach(t => {
      const on = t.dataset.panel === p.id;
      t.setAttribute('aria-selected', String(on));
      t.tabIndex = on ? 0 : -1;
    });
    panel.setAttribute('aria-labelledby', `vtr-tab-${p.id}`);
    panel.dataset.panel = p.id;
    panel.scrollTop = 0;
    try { cleanup = p.render(panel, ctx) || null; }
    catch (e) { console.error('Vetrina:', e); panel.innerHTML = '<div class="vtr-empty"><p>Questa scheda non si è potuta disegnare.</p></div>'; }
    // Ingresso una volta per scheda; un cambio d'anno ridisegna e basta.
    clearTimeout(enterTimer);
    panel.classList.toggle('is-entering', !keepFocus);
    if (!keepFocus) enterTimer = setTimeout(() => panel.classList.remove('is-entering'), 1600);
  };
  modal.querySelector('.vtr-tabs').addEventListener('click', (e) => {
    const t = e.target.closest('.vtr-tab');
    if (t) show(t.dataset.panel);
  });
  modal.querySelector('.vtr-tabs').addEventListener('keydown', (e) => {
    const i = tabs.indexOf(document.activeElement);
    if (i < 0) return;
    let n = null;
    if (e.key === 'ArrowDown' || e.key === 'ArrowRight') n = (i + 1) % tabs.length;
    else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') n = (i - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') n = 0;
    else if (e.key === 'End') n = tabs.length - 1;
    if (n === null) return;
    e.preventDefault();
    tabs[n].focus();
    show(tabs[n].dataset.panel);
  });
  panel.addEventListener('click', (e) => {
    const y = e.target.closest('[data-year]');
    if (y) { ctx.year = +y.dataset.year; show(current, { keepFocus: true }); return; }
    const d = e.target.closest('[data-drill]');
    if (d) {
      const entry = ctx.drill[d.dataset.drill];
      if (entry) toggleStatsDrill(d, { ui: { drill: { [d.dataset.drill]: {
        label: entry.label,
        items: [...new Set(entry.titles)].map(t => ({ title: t, rating: ratingOf(t)?.average ?? null }))
          .sort((a, b) => (b.rating ?? -1) - (a.rating ?? -1) || a.title.localeCompare(b.title)),
      } } } });
      return;
    }
    const t = e.target.closest('[data-title]');
    if (t) { statsTip.hide(); openShowDetails(t.dataset.title); }
  });
  modal.querySelector('.modal-close').onclick = () => modal.remove();
  modal.onclick = (e) => { if (e.target === modal) modal.remove(); };
  mountModal(modal);
  const removeModal = modal.remove;
  modal.remove = () => { if (cleanup) { try { cleanup(); } catch (e) { /* niente */ } } statsTip.destroy(); removeModal(); };
  show(startId);
  if (navigator.onLine) prefetchDetails().catch(() => {}).then((changed) => { if (changed && document.body.contains(modal)) ctx.refresh(); });
};

const PRINT_STYLES = `
  @page { margin: 16mm 14mm; }
  * { box-sizing: border-box; }
  body {
    font-family: "Iowan Old Style", Georgia, "Times New Roman", serif;
    color: #111; background: #fff;
    margin: 0; font-size: 10.5pt; line-height: 1.45;
  }
  header { border-bottom: 2px solid #111; padding-bottom: 8px; margin-bottom: 20px; }
  h1 { font-size: 20pt; letter-spacing: 1px; margin: 0; text-transform: uppercase; }
  .meta { font-size: 8.5pt; color: #555; margin-top: 4px; }
  section { break-inside: avoid; margin-bottom: 18px; }
  h2 {
    font-size: 11pt; text-transform: uppercase; letter-spacing: 1.2px;
    margin: 0 0 6px; padding-bottom: 3px; border-bottom: 1px solid #bbb;
  }
  ul { list-style: none; margin: 0; padding: 0; columns: 2; column-gap: 22px; }
  li { break-inside: avoid; padding: 1.5px 0; }
  .num { color: #777; font-variant-numeric: tabular-nums; }
  .note { color: #555; font-size: 9pt; }
  .score { font-weight: 700; font-variant-numeric: tabular-nums; }
  .crown { letter-spacing: 1px; }
  footer { margin-top: 22px; padding-top: 8px; border-top: 1px solid #bbb; font-size: 8pt; color: #555; }
  @media screen { body { max-width: 780px; margin: 30px auto; padding: 0 20px; } }
`;

// Prima questa funzione apriva una scheda con un <pre> monospace bianco su
// fondo nero e si fermava li': non chiamava nemmeno print(). Su carta era mezza
// cartuccia di toner per un output che sembrava un log. Ora e' un documento
// vero — impaginato su due colonne, su fondo bianco — e la stampa parte da sola.
const printList = () => {
  let globalCounter = 1;
  const sections = data.map((cat) => {
    const numbered = isNumberedCat(cat);
    if (!cat.shows.length) return '';
    const rows = cat.shows.map((show) => {
      const isLegend = (show.seasons_count || 0) >= 8;
      const num = numbered ? `<span class="num">${globalCounter++}.</span> ` : '';
      const crown = isLegend ? '<span class="crown">&#9819;</span> ' : '';
      const r = ratingOf(show.title);
      const rating = r ? ` <span class="score">${r.average.toFixed(1)}</span>` : '';
      const v = viewsOf(show);
      const seen = v > 0
        ? ` <span class="note">&middot; visto ${escapeHtml(formatViews(v))}</span>`
        : (v === 0 ? ' <span class="note">&middot; da vedere</span>' : '');
      return `<li>${num}${crown}${escapeHtml(show.title)}${rating}${seen}</li>`;
    }).join('');
    return `<section><h2>${escapeHtml(cat.name)} (${cat.shows.length})</h2><ul>${rows}</ul></section>`;
  }).join('');

  const total = countShows(data);
  const stamp = new Date().toLocaleDateString('it-IT', { day: '2-digit', month: 'long', year: 'numeric' });
  const doc = `<!DOCTYPE html><html lang="it"><head><meta charset="UTF-8">`
    + `<title>TVTRACKER — la mia libreria</title><style>${PRINT_STYLES}</style></head><body>`
    + `<header><h1>TVTRACKER</h1><div class="meta">${total} serie in ${data.length} categorie &middot; ${stamp}</div></header>`
    + (sections || '<p>Libreria vuota.</p>')
    + `<footer>Dati e locandine forniti da The Movie Database (TMDB). `
    + `Questo prodotto utilizza le API di TMDB ma non e' approvato ne' certificato da TMDB.</footer>`
    + `</body></html>`;

  const win = window.open('', '_blank');
  if (!win) { showToast('Popup bloccato dal browser: consenti i popup per questo sito per stampare la lista.'); return; }
  win.document.write(doc);
  win.document.close();
  // Il dialogo di stampa va chiesto dopo che il documento e' stato disegnato:
  // con document.write il contenuto c'e' gia', ma i font di sistema no, e su
  // WebKit una print() immediata stampa una pagina bianca.
  const fire = () => { try { win.focus(); win.print(); } catch (e) { /* la scheda resta aperta: si stampa a mano */ } };
  if (win.document.readyState === 'complete') setTimeout(fire, 120);
  else win.addEventListener('load', () => setTimeout(fire, 120));
};

// ==================== [5] CONDIVISIONE LISTA (leggibile, per amici) ====================
const buildShareText = () => {
  let out = `📺 Le mie serie TV\n\n`;
  for (const cat of data) {
    if (!cat.shows.length) continue;
    out += `▸ ${cat.name}\n`;
    for (const show of cat.shows) {
      const r = ratingOf(show.title);
    const rating = r ? ` — ⭐ ${r.average.toFixed(1)}` : '';
      const legend = (show.seasons_count || 0) >= 8 ? ' 👑' : '';
      out += `  • ${show.title}${legend}${rating}\n`;
    }
    out += `\n`;
  }
  out += `Generato con TVTRACKER`;
  return out;
};

const shareList = async () => {
  const text = buildShareText();
  if (navigator.share) {
    try { await navigator.share({ title: 'Le mie serie TV', text }); return; }
    catch (e) { /* utente ha annullato, o non supportato: proseguiamo col fallback sotto */ }
  }
  try {
    await navigator.clipboard.writeText(text);
    showToast('Lista copiata negli appunti, pronta da incollare!', 'success');
  } catch (e) {
    const win = window.open('', '_blank');
    if (!win) { showToast('Impossibile condividere: appunti non disponibili e popup bloccato dal browser.'); return; }
    // Ultimo ripiego: niente condivisione nativa, niente appunti. La scheda
    // serve a selezionare e copiare il testo a mano, quindi resta un <pre> —
    // ma leggibile, con lo stesso impianto della stampa invece del vecchio
    // bianco su nero monospace.
    win.document.write(`<!DOCTYPE html><html lang="it"><head><meta charset="UTF-8"><title>TVTRACKER — lista da copiare</title><style>${PRINT_STYLES} pre { white-space: pre-wrap; font: inherit; margin: 0; }</style></head><body><header><h1>TVTRACKER</h1><div class="meta">Seleziona il testo e copialo</div></header><pre>${escapeHtml(text)}</pre></body></html>`);
    win.document.close();
  }
};

// ==================== [11] CONDIVISIONE CARD SINGOLA (immagine) ====================
// Disegnata interamente su canvas (nessuna immagine esterna caricata): evita ogni
// problema di CORS con le immagini TMDB e funziona sempre, anche offline.
const wrapCanvasText = (ctx, text, x, y, maxWidth, lineHeight, maxLines = 2) => {
  const words = text.split(' ');
  let line = '', curY = y, lines = 0;
  for (const word of words) {
    const test = line + word + ' ';
    if (ctx.measureText(test).width > maxWidth && line) {
      ctx.fillText(line.trim(), x, curY);
      line = word + ' ';
      curY += lineHeight;
      lines++;
      if (lines >= maxLines - 1) break;
    } else line = test;
  }
  ctx.fillText(line.trim(), x, curY);
};

// I colori dell'immagine di condivisione erano otto esadecimali ricopiati a mano
// da styles.css: una seconda palette, invisibile, che sarebbe rimasta indietro
// al primo ritocco dei token. Il canvas non capisce var(), quindi il valore va
// risolto prima — ma va LETTO dal foglio, non riscritto qui.
const cssVar = (name, fallback) => {
  try {
    const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return v || fallback;
  } catch { return fallback; }
};

const generateShowShareImage = (title) => {
  const rating = ratingOf(title);
  const ref = findShowRef(title);
  const details = showDetailsCache.get(title);
  const W = 800, H = 420;
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d');

  // I fallback servono a jsdom e ai contesti senza foglio applicato: senza,
  // fillStyle riceverebbe stringa vuota e il canvas uscirebbe nero su nero.
  const cBgTop     = cssVar('--panel-solid', '#151515');
  const cBg        = cssVar('--bg', '#0a0a0a');
  const cAccent    = cssVar('--accent', '#e0323c');
  const cAccentDk  = cssVar('--accent-dark', '#b8121b');
  const cText      = cssVar('--text', '#ededed');
  const cMuted     = cssVar('--text-muted', '#8a8a8a');
  const cGold      = cssVar('--gold', '#d4af37');

  const bgGrad = ctx.createLinearGradient(0, 0, W, H);
  bgGrad.addColorStop(0, cBgTop); bgGrad.addColorStop(1, cBg);
  ctx.fillStyle = bgGrad; ctx.fillRect(0, 0, W, H);

  const accentGrad = ctx.createLinearGradient(0, 0, W, 0);
  accentGrad.addColorStop(0, cAccent); accentGrad.addColorStop(1, cAccentDk);
  ctx.fillStyle = accentGrad; ctx.fillRect(0, 0, W, 6);

  ctx.fillStyle = cText;
  ctx.font = '700 42px sans-serif';
  wrapCanvasText(ctx, title, 48, 110, W - 96, 50, 2);

  ctx.fillStyle = cMuted;
  ctx.font = '500 20px sans-serif';
  ctx.fillText(details?.genres || ref?.cat?.name || '', 48, 175);

  if (rating) {
    ctx.fillStyle = cGold;
    ctx.font = '700 56px sans-serif';
    ctx.fillText(`★ ${rating.average.toFixed(1)}`, 48, 280);
    ctx.fillStyle = cMuted;
    ctx.font = '500 18px sans-serif';
    ctx.fillText('il mio voto su 10', 48, 312);
  } else {
    ctx.fillStyle = cMuted;
    ctx.font = '500 20px sans-serif';
    ctx.fillText('Non ancora valutata', 48, 260);
  }

  ctx.fillStyle = cAccent;
  ctx.font = '700 24px sans-serif';
  ctx.fillText('📺 TVTRACKER', 48, H - 36);

  return canvas;
};

const shareShowCard = async (title) => {
  try {
    await shareCanvasImage(generateShowShareImage(title), title, title);
  } catch (e) {
    console.error('Errore generazione immagine condivisione:', e);
    showError('Non sono riuscito a generare l\'immagine da condividere.');
  }
};

// [SCELTA] Reset vuol dire svuotare, per l'ospite come per un account. Fino alla
// v35 l'ospite tornava alla libreria di Samuele: dalla v36 quella ha uno
// scomparto suo, dove il Reset non compare.
const resetData = async () => {
  const prompt = { title: 'Svuota la libreria',
    message: 'Tutte le serie e le categorie vengono rimosse: resta solo la struttura vuota.\n\nVoti, tempo di visione e diario NON vengono toccati, e tornano visibili se riaggiungi le stesse serie.\n\nSe non hai un backup recente, annulla ed esporta prima.',
    confirmLabel: 'Svuota', danger: true };

  if (!(await confirmDialog(prompt))) return;

  localStorage.removeItem(scopedKey('data'));
  collapsedCategories.clear();
  saveCollapsed();

  data = await loadEmptyLibrary();
  // Il file di partenza non porta id, tag ne' date di aggiunta.
  ensureSchema();

  // [PERF] Toglie solo i dettagli delle serie che non ci sono piu'.
  pruneDetailsCache();

  if (data.length) saveData();
  await render();
};

// ==================== [v23] DATI ORFANI ====================
// Eliminando una serie, voto e diario restano (riaggiungendola si ritrovano):
// e' voluto, ma prima non c'era modo di vederli ne' di toglierli. Qui si
// elencano le voci di ratingsData e watchData senza una serie in libreria, e
// per ognuna si puo' riaggiungere la serie o cancellare i dati.
const orphanEntries = () => {
  const alive = new Set();
  for (const c of data) for (const show of c.shows) alive.add(show.title);
  const out = new Map();
  const slot = (t) => { if (!out.has(t)) out.set(t, { title: t }); return out.get(t); };
  // Tutte le voci, anche quelle con i soli voti per stagione: sono dati anche loro.
  for (const t in ratingsData) if (!alive.has(t) && ratingsData[t]) slot(t).rating = ratingsData[t];
  for (const [t, w] of Object.entries(watchData)) if (!alive.has(t) && w) slot(t).watch = w;
  return [...out.values()].sort((a, b) => a.title.localeCompare(b.title));
};
const describeOrphan = (o) => {
  const bits = [];
  if (typeof o.rating?.average === 'number') bits.push(`voto ${o.rating.average.toFixed(1).replace('.', ',')}`);
  const seasons = Object.keys(o.rating?.seasons || {}).length;
  if (seasons) bits.push(`${seasons} ${seasons === 1 ? 'stagione votata' : 'stagioni votate'}`);
  const notes = o.watch?.journal?.length || 0;
  if (notes) bits.push(`${notes} ${notes === 1 ? 'nota' : 'note'} di diario`);
  const eps = o.watch?.watchedEpisodes?.length || 0;
  if (eps) bits.push(`${eps} episodi spuntati`);
  if (o.watch?.startedAt || o.watch?.finishedAt) bits.push('date di visione');
  return bits.join(', ') || 'nessun dato utile';
};
const forgetOrphans = async (titles) => {
  const backup = titles.map(t => ({ t, r: ratingsData[t], w: watchData[t] }));
  for (const t of titles) { delete ratingsData[t]; delete watchData[t]; }
  await Promise.all([saveRatings(), saveWatchData()]);
  return async () => {
    for (const { t, r, w } of backup) { if (r) ratingsData[t] = r; if (w) watchData[t] = w; }
    await Promise.all([saveRatings(), saveWatchData()]);
  };
};
const openOrphansPanel = () => {
  const modal = document.createElement('div');
  modal.className = 'modal-overlay';
  modal.innerHTML = `<div class="modal-content edit-modal orphan-modal">
    <div class="modal-header"><h2><i class="fas fa-broom" aria-hidden="true"></i> Dati orfani</h2><button class="modal-close" aria-label="Chiudi">&times;</button></div>
    <div class="orphan-body"></div>
  </div>`;
  const body = modal.querySelector('.orphan-body');
  const paint = () => {
    const list = orphanEntries();
    if (!list.length) {
      body.innerHTML = '<p class="orphan-empty">Nessun dato orfano: ogni voto e ogni scheda di visione appartengono a una serie della libreria.</p>';
      return;
    }
    body.innerHTML = `<p class="orphan-intro">Voti e diario di serie che non sono più in libreria. Riaggiungendo una serie li ritrovi; cancellandoli spariscono anche dal cloud.</p>
      <ul class="orphan-list">${list.map(o => `<li class="orphan-item">
        <div class="orphan-text"><b>${escapeHtml(o.title)}</b><span>${escapeHtml(describeOrphan(o))}</span></div>
        <button type="button" class="btn btn-secondary orphan-readd" data-title="${escapeHtml(o.title)}" aria-haspopup="menu" aria-expanded="false"><i class="fas fa-rotate-left btn-icon" aria-hidden="true"></i> Riaggiungi</button>
        <button type="button" class="btn btn-secondary orphan-forget" data-title="${escapeHtml(o.title)}" aria-label="Cancella i dati di ${escapeHtml(o.title)}"><i class="fas fa-trash" aria-hidden="true"></i></button>
      </li>`).join('')}</ul>
      <div class="orphan-foot"><button type="button" class="btn btn-danger orphan-forget-all"><i class="fas fa-trash btn-icon" aria-hidden="true"></i> Cancella tutti (${list.length})</button></div>`;
    body.querySelectorAll('.orphan-forget').forEach(btn => {
      btn.onclick = async () => {
        const t = btn.dataset.title;
        const undo = await forgetOrphans([t]);
        paint(); refreshActionsBadge();
        showActionToast(`Dati di "${t}" cancellati.`, 'Annulla', async () => { await undo(); paint(); refreshActionsBadge(); });
      };
    });
    body.querySelectorAll('.orphan-readd').forEach(btn => {
      btn.onclick = () => openFloatingMenu(btn, [
        { type: 'note', label: 'In quale categoria?' },
        ...data.map((c, i) => ({ icon: CATEGORY_TYPE_META[categoryTypeOf(c)].icon, label: c.name, onSelect: async () => {
          data[i].shows.push({ id: generateId(), title: btn.dataset.title, tags: [], addedAt: new Date().toISOString() });
          saveData();
          paint(); refreshActionsBadge();
          await render();
          showToast(`"${btn.dataset.title}" è di nuovo in "${c.name}", con i suoi dati.`, 'success');
        } })),
      ]);
    });
    body.querySelector('.orphan-forget-all').onclick = async () => {
      const titles = list.map(o => o.title);
      const ok = await confirmDialog({ title: 'Cancella tutti i dati orfani',
        message: `Voti e diario di ${titles.length} serie che non sono in libreria vengono cancellati, anche dal cloud.`,
        confirmLabel: 'Cancella', danger: true });
      if (!ok) return;
      const undo = await forgetOrphans(titles);
      paint(); refreshActionsBadge();
      showActionToast(`Cancellati i dati di ${titles.length} serie.`, 'Annulla', async () => { await undo(); paint(); refreshActionsBadge(); });
    };
  };
  paint();
  modal.querySelector('.modal-close').onclick = () => modal.remove();
  modal.onclick = (e) => { if (e.target === modal) modal.remove(); };
  mountModal(modal);
};

document.getElementById('printListBtn').onclick = printList;
document.getElementById('statsBtn').onclick      = showStatistics;
document.getElementById('vetrinaBtn').onclick    = () => openVetrina();
document.getElementById('importFileInput').onchange = (e) => { if(e.target.files[0]) importFromFile(e.target.files[0]); e.target.value = ''; };

// ==================== [v25] TEMI ISPIRATI ALLE SERIE ====================
// Oltre al Noir di sempre, temi costruiti sulle serie: non solo la palette,
// ma una scena di fondo, oggetti dei protagonisti, ornamenti dei componenti e
// qualche testo. Il tema chiaro resta escluso (contrasti fino a 1,44:1): ogni
// tema e' scuro e i test controllano il contrasto AA di ogni coppia.
//
// Come e' fatto
//   - themes/<id>.css: token in [data-theme="<id>"] e ornamenti dentro
//     @scope ([data-theme="<id>"]) to (:scope [data-theme]). Il limite del
//     @scope serve al tema automatico: una scheda Dexter aperta mentre l'app
//     usa HIMYM non eredita gli ornamenti di HIMYM, solo i suoi.
//   - assets/themes/<id>/: immagini. Le scarica il browser solo se il tema e'
//     attivo; il service worker le tiene in una cache sua (vedi sw.js).
//   - THEMES (qui sotto): nome, serie del tema automatico, motto, testi, e gli
//     elementi decorativi da creare. La scena sta in <body>, fissa e dietro
//     tutto; gli oggetti stanno nei contenitori che non si ridisegnano mai
//     (barra in alto, piede). Quello che si ridisegna (card, categorie) si
//     decora con gli pseudo-elementi del CSS del tema.
//   - Preferenza per identita' (scopedKey('prefs')), su Firestore nel
//     documento prefs e nel backup. THEME_BOOT_KEY e' solo lo specchio che lo
//     script nell'<head> legge prima del primo disegno.
const THEME_DEFAULT = 'noir';
const THEME_BOOT_KEY = 'tvtracker-theme-boot';
// Stessa versione di app.js (?v=), che i test legano alla VERSION di sw.js: i
// fogli dei temi passano dal ramo cache-first del service worker come gli altri.
const ASSET_V = (() => {
  try { return new URL(document.currentScript.src).searchParams.get('v') || ''; }
  catch (e) { return ''; }
})();

// ready:false = disegnato nel piano (claude/temi-serie.md) ma non ancora
// costruito: compare fra quelli "in arrivo" e non si puo' scegliere.
// tmdb: serie (e spin-off) che aprono la scheda con il tema.
// scene: livelli della scena di fondo. decor: { selettore: [oggetti] }.
const THEMES = [
  {
    id: 'noir', name: 'Noir', ready: true, tmdb: [],
    tagline: 'Il tema di sempre: nero, rosso del marchio e oro delle epopee.',
  },
  {
    id: 'dexter', name: 'Dexter', ready: true,
    tmdb: [1405, 131927, 219937, 259909, 49530],
    tagline: 'La stanza della plastica: colate di sangue, vetrini e il rotolo dei coltelli.',
    motto: 'Ogni serie lascia una traccia.',
    scene: ['plastic', 'strings'],
    decor: { '.top-bar': ['drips', 'slide', 'knife'], '.site-footer': ['tools'] },
    copy: {
      emptyTitle: 'Nessun vetrino in questa scatola',
      emptyLibrary: 'La scatola dei vetrini è vuota',
    },
  },
  {
    id: 'himym', name: 'How I Met Your Mother', ready: true,
    tmdb: [1100],
    tagline: 'Il bar sotto casa, New York di notte, il corno francese blu e l\'ombrello giallo.',
    motto: 'Ragazzi, questa è la storia di tutte le serie che ho visto.',
    scene: ['city', 'lamps'],
    decor: { '.top-bar': ['horn', 'rail'], '.site-footer': ['shelf'] },
    copy: {
      emptyTitle: 'Questa storia deve ancora cominciare',
      emptyLibrary: 'Ragazzi, qui non c\'è ancora nessuna storia',
    },
  },
  // [v27] Gli altri cinque temi del piano (claude/temi-serie.md), con le
  // immagini renderizzate da .claude/skills/tvtracker-theme-assets/scripts.
  {
    id: 'prison', name: 'Prison Break', ready: true,
    tmdb: [2288],
    tagline: 'Fox River: muro di cemento, filo spinato, la gru di origami e la pianta del piano di fuga.',
    motto: 'Ogni serie ha un piano di fuga.',
    scene: ['concrete', 'plan', 'fence'],
    decor: { '.top-bar': ['barbed', 'beam', 'crane'] },
    copy: {
      emptyTitle: 'Cella vuota',
      emptyLibrary: 'Nessuna serie in questo braccio',
    },
  },
  {
    id: 'rick', name: 'Rick and Morty', ready: true,
    tmdb: [60625],
    tagline: 'Il garage del multiverso: melma verde, la beuta che fa luce, pianeti e un vortice di energia.',
    motto: 'Il multiverso è grande, la watchlist di più.',
    scene: ['space', 'vortex'],
    decor: { '.top-bar': ['slime', 'flask'] },
    copy: {
      emptyTitle: 'Questa dimensione è vuota',
      emptyLibrary: 'Nessuna serie in questa dimensione',
    },
  },
  {
    id: 'disincanto', name: 'Disincanto', ready: true,
    tmdb: [73021],
    tagline: 'Il regno di Dreamland: stendardi, il boccale di peltro, il castello sotto la luna, titoli gotici.',
    motto: "C'era una volta una watchlist…",
    scene: ['sky', 'castle'],
    decor: { '.top-bar': ['bunting', 'tankard'] },
    copy: {
      emptyTitle: 'Nessuna leggenda su questo scaffale',
      emptyLibrary: 'Il regno è ancora deserto',
    },
  },
  {
    id: 'twd', name: 'The Walking Dead', ready: true,
    tmdb: [1402, 62286, 94305, 136248, 194583, 206586, 211684],
    tagline: 'Dopo la caduta: città in rovina, assi inchiodate, la katana e i segni dei sopravvissuti.',
    motto: "Sopravvivi a un'altra stagione.",
    scene: ['ruins', 'marks'],
    decor: { '.top-bar': ['boardA', 'boardB', 'katana'] },
    copy: {
      emptyTitle: 'Nessun sopravvissuto qui',
      emptyLibrary: 'Non è rimasto nessuno',
    },
  },
  {
    id: 'shield', name: 'Agents of S.H.I.E.L.D.', ready: true,
    tmdb: [1403],
    tagline: 'Il centro operativo: globo olografico, griglia e scanner, mirini e il fascicolo riservato.',
    motto: 'Accesso autorizzato. Bentornato, agente.',
    scene: ['hex', 'scan'],
    decor: { '.top-bar': ['globe', 'hud', 'rail'], '.site-footer': ['folder'] },
    copy: {
      emptyTitle: 'Fascicolo vuoto',
      emptyLibrary: 'Nessun fascicolo aperto',
    },
  },
];
const themeById = (id) => THEMES.find(t => t.id === id && t.ready) || THEMES[0];
// Il tema "automatico" di una serie, se ce n'e' uno pronto.
const themeForTmdb = (tmdbId) => {
  const n = Number(tmdbId);
  if (!n) return null;
  return THEMES.find(t => t.ready && t.tmdb.includes(n)) || null;
};
// Testo del tema attivo, con ripiego su quello di sempre.
const themeCopy = (key, fallback) => themeById(themePrefs.theme).copy?.[key] || fallback;

let themePrefs = { theme: THEME_DEFAULT, autoTheme: true };
let prefsTimestamp = 0;
let prefsDocRef = null;
let unsubPrefs = null;
let applyingRemotePrefs = false;
let appliedTheme = null;

// Solo il tipo dei campi: un id che qui non e' (ancora) pronto, arrivato da un
// dispositivo con una versione piu' nuova, si conserva cosi' com'e'. Lo si
// mostra come Noir (themeById) ma non lo si sovrascrive nel cloud.
const normalizePrefs = (p) => ({
  theme: p && typeof p.theme === 'string' && /^[a-z]{2,20}$/.test(p.theme) ? p.theme : THEME_DEFAULT,
  autoTheme: p && typeof p.autoTheme === 'boolean' ? p.autoTheme : true,
});

const loadPrefs = () => {
  let raw = null;
  try { raw = JSON.parse(localStorage.getItem(scopedKey('prefs')) || 'null'); } catch (e) {}
  themePrefs = normalizePrefs(raw);
  prefsTimestamp = parseInt(localStorage.getItem(scopedKey('prefs-ts')) || '0', 10) || 0;
};
const savePrefsLocal = () => {
  try {
    localStorage.setItem(scopedKey('prefs'), JSON.stringify(themePrefs));
    localStorage.setItem(scopedKey('prefs-ts'), String(prefsTimestamp));
  } catch (e) { console.warn('Preferenze non salvate in locale:', e); }
};
// Il documento prefs e' nuovo: finche' le regole Firestore pubblicate non lo
// conoscono, la scrittura viene rifiutata. Il tema resta valido in locale e
// non si accende l'errore di sincronizzazione della libreria, che non c'entra.
const savePrefs = async () => {
  if (!applyingRemotePrefs) prefsTimestamp = Date.now();
  savePrefsLocal();
  if (applyingRemotePrefs || !firebaseEnabled || !prefsDocRef) return true;
  try {
    await prefsDocRef.set({ data: themePrefs, ts: prefsTimestamp, updatedAt: firebase.firestore.FieldValue.serverTimestamp() });
    return true;
  } catch (e) {
    console.warn('Tema non sincronizzato (regole Firestore da aggiornare?):', e?.code || e);
    return false;
  }
};
const pushLocalPrefs = () => {
  if (!firebaseEnabled || !prefsDocRef || applyingRemotePrefs) return;
  prefsDocRef.set({ data: themePrefs, ts: prefsTimestamp, updatedAt: firebase.firestore.FieldValue.serverTimestamp() })
    .catch((e) => console.warn('Tema non sincronizzato:', e?.code || e));
};
const listenToPrefs = () => {
  if (!firebaseEnabled || !prefsDocRef) return;
  unsubPrefs = prefsDocRef.onSnapshot((doc) => {
    if (!doc.exists) {
      // Nessun documento ancora: sale il tema scelto qui, se e' stato scelto.
      if (prefsTimestamp > 0) pushLocalPrefs();
      return;
    }
    const remote = normalizePrefs(doc.data().data);
    const remoteTs = doc.data().ts || 0;
    if (JSON.stringify(remote) === JSON.stringify(themePrefs)) return;
    if (remoteTs < prefsTimestamp) { pushLocalPrefs(); return; }
    applyingRemotePrefs = true;
    themePrefs = remote;
    prefsTimestamp = remoteTs;
    savePrefsLocal();
    applyingRemotePrefs = false;
    applyActiveTheme();
  }, (err) => console.warn('Tema non sincronizzato (regole Firestore da aggiornare?):', err?.code || err));
};

// ---------- fogli dei temi ----------
const themeCssLoads = new Map();
const ensureThemeCss = (id) => {
  if (!id || id === THEME_DEFAULT) return Promise.resolve(true);
  if (themeCssLoads.has(id)) return themeCssLoads.get(id);
  const job = new Promise((resolve) => {
    // Lo script dell'<head> l'ha gia' messo (e il browser l'ha gia' applicato):
    // stesso id, nessun secondo download.
    let link = document.getElementById(`theme-css-${id}`);
    if (link && link.sheet) { resolve(true); return; }
    if (!link) {
      link = document.createElement('link');
      link.rel = 'stylesheet';
      link.id = `theme-css-${id}`;
      link.href = `themes/${id}.css${ASSET_V ? `?v=${ASSET_V}` : ''}`;
      document.head.appendChild(link);
    }
    link.addEventListener('load', () => resolve(true), { once: true });
    link.addEventListener('error', () => resolve(false), { once: true });
    setTimeout(() => resolve(false), 6000);
  });
  themeCssLoads.set(id, job);
  return job;
};

// Colore della barra del browser (Android, PWA installata): il fondo del tema.
const syncThemeColor = () => {
  const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
  if (!/^#[0-9a-f]{6}$/i.test(bg)) return;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', bg);
  try { localStorage.setItem(THEME_BOOT_KEY, `${appliedTheme} ${bg}`); } catch (e) {}
};

// Scena di fondo e oggetti. Si ricreano a ogni cambio di tema: le animazioni
// d'ingresso (il sangue che scende, il corno che oscilla) partono cosi' una
// volta sola, quando il tema arriva.
const mountThemeDecor = (theme) => {
  document.querySelectorAll('.theme-scene, .theme-decor, .theme-motto').forEach(el => el.remove());
  if (theme.scene?.length) {
    const scene = document.createElement('div');
    scene.className = 'theme-scene';
    scene.setAttribute('aria-hidden', 'true');
    scene.innerHTML = theme.scene.map(n => `<div class="ts-layer ts-${n}"></div>`).join('');
    document.body.prepend(scene);
  }
  for (const [selector, names] of Object.entries(theme.decor || {})) {
    const host = document.querySelector(selector);
    if (!host) continue;
    for (const n of names) {
      const el = document.createElement('div');
      el.className = `theme-decor td-${n}`;
      el.setAttribute('aria-hidden', 'true');
      host.appendChild(el);
    }
  }
  // Decorativo: il titolo resta TVTRACKER, il motto e' solo colore.
  if (theme.motto) {
    document.querySelector('.top-bar .logo')?.insertAdjacentHTML('afterend',
      `<p class="theme-motto" aria-hidden="true">${escapeHtml(theme.motto)}</p>`);
  }
};

const applyTheme = (id) => {
  const theme = themeById(id);
  if (appliedTheme === theme.id) return;
  const wasApplied = appliedTheme !== null;
  appliedTheme = theme.id;
  const root = document.documentElement;
  if (theme.id === THEME_DEFAULT) root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', theme.id);
  mountThemeDecor(theme);
  try { localStorage.setItem(THEME_BOOT_KEY, theme.id); } catch (e) {}
  ensureThemeCss(theme.id).then(() => { if (appliedTheme === theme.id) syncThemeColor(); });
  // I testi del tema (stati vuoti) stanno dentro la libreria disegnata.
  if (wasApplied && scopeInitialised) { updateLibrarySubtitle(); scheduleRender(); }
};
const applyActiveTheme = () => applyTheme(themePrefs.theme);

const setTheme = async (id) => {
  const theme = themeById(id);
  themePrefs = { ...themePrefs, theme: theme.id };
  applyTheme(theme.id);
  await savePrefs();
};
const setAutoTheme = async (on) => {
  themePrefs = { ...themePrefs, autoTheme: !!on };
  await savePrefs();
};

// La scheda di una serie con un tema suo si veste da sola (se l'opzione e'
// accesa e l'app non usa gia' quel tema). Gli attributi bastano: i token si
// ereditano dal contenitore piu' vicino, e @scope tiene separati gli ornamenti.
const applySeriesTheme = (modal, tmdbId) => {
  if (!themePrefs.autoTheme) return;
  const theme = themeForTmdb(tmdbId);
  if (!theme || theme.id === appliedTheme) return;
  modal.dataset.theme = theme.id;
  modal.classList.add('series-themed');
  ensureThemeCss(theme.id);
};

// ---------- pannello di scelta ----------
const openThemePanel = () => {
  const ready = THEMES.filter(t => t.ready);
  const upcoming = THEMES.filter(t => !t.ready).map(t => t.name);
  const current = themeById(themePrefs.theme).id;
  const tile = (t) => `<label class="theme-tile${t.id === current ? ' is-current' : ''}">
      <input type="radio" class="sr-only" name="tvtheme" value="${t.id}"${t.id === current ? ' checked' : ''}>
      <img class="theme-tile-art" src="assets/themes/${t.id}/preview.webp${ASSET_V ? `?v=${ASSET_V}` : ''}" alt="" width="320" height="180" loading="lazy">
      <span class="theme-tile-text"><span class="theme-tile-name">${escapeHtml(t.name)}</span><span class="theme-tile-tag">${escapeHtml(t.tagline || '')}</span></span>
      <i class="fas fa-check theme-tile-check" aria-hidden="true"></i>
    </label>`;
  const modal = document.createElement('div');
  modal.className = 'modal-overlay';
  modal.innerHTML = `<div class="modal-content theme-modal">
    <div class="modal-header"><h2><i class="fas fa-palette" aria-hidden="true"></i> Tema</h2><button class="modal-close" aria-label="Chiudi">&times;</button></div>
    <div class="theme-body">
      <p class="theme-intro">Ogni tema cambia colori, illustrazioni e qualche testo. Puoi tornare al Noir quando vuoi: la scelta segue il tuo account ed entra nel backup.</p>
      <fieldset class="theme-grid"><legend class="sr-only">Tema dell'app</legend>${ready.map(tile).join('')}</fieldset>
      ${upcoming.length ? `<p class="theme-upcoming"><i class="fas fa-hourglass-half" aria-hidden="true"></i> In arrivo: ${escapeHtml(upcoming.join(', ').replace(/\.?$/, '.'))}</p>` : ''}
      <div class="ntf-row theme-auto-row">
        <span class="ntf-row-icon"><i class="fas fa-wand-magic-sparkles" aria-hidden="true"></i></span>
        <span class="ntf-row-text"><span class="ntf-row-title" id="themeAutoLabel">Apri ogni serie col suo tema</span><span class="ntf-row-desc">La scheda di una serie che ha un tema si apre con quel tema, anche se l'app ne usa un altro.</span></span>
        <button type="button" class="ntf-switch" role="switch" aria-checked="${themePrefs.autoTheme}" aria-labelledby="themeAutoLabel" id="themeAutoSwitch"><span class="ntf-switch-knob" aria-hidden="true"></span></button>
      </div>
    </div>
  </div>`;
  mountModal(modal);
  const closeModal = () => modal.remove();
  modal.querySelector('.modal-close').onclick = closeModal;
  modal.onclick = (e) => { if (e.target === modal) closeModal(); };
  modal.querySelectorAll('input[name="tvtheme"]').forEach((input) => {
    input.addEventListener('change', () => {
      if (!input.checked) return;
      modal.querySelectorAll('.theme-tile').forEach(l => l.classList.toggle('is-current', l.contains(input)));
      setTheme(input.value);
    });
  });
  const sw = modal.querySelector('#themeAutoSwitch');
  sw.onclick = () => {
    const on = sw.getAttribute('aria-checked') !== 'true';
    sw.setAttribute('aria-checked', String(on));
    setAutoTheme(on);
  };
};

// ==================== MENU AZIONI DELLA BARRA ====================
// Un solo ⋮, subito a destra dello switch griglia/lista. Su schermi larghi
// raccoglie le cinque azioni meno frequenti; sotto i 768px la barra nasconde
// anche Stampa, Statistiche e Reset, che quindi finiscono qui in cima. Prima
// erano due menu distinti (barra desktop + FAB mobile) con handler duplicati.
// [v23] Reset non sta piu' nella barra: e' distruttivo e stava accanto alle
// azioni di tutti i giorni. Vive in fondo a questo menu, in rosso.
const COMPACT_BAR = '(max-width: 768px)';
const buildActionsMenuItems = () => {
  const items = [];
  if (window.matchMedia(COMPACT_BAR).matches) {
    items.push(
      { icon: 'fa-chart-bar',  label: 'Statistiche',  onSelect: showStatistics },
      { icon: 'fa-gem',        label: 'Vetrina',      onSelect: () => openVetrina() },
      { icon: 'fa-print',      label: 'Stampa lista', onSelect: printList },
      { type: 'separator' },
    );
  }
  // [v36] Le serie di Samuele si guardano e basta: niente voci che modificano.
  const readOnly = isCreatorView();
  if (!readOnly) items.push(
    // Il form "nuova categoria" e' nel pannello Categorie, che su desktop si
    // apre sfiorando il bordo sinistro: non e' un gesto che si scopre da soli.
    // Questa voce ce lo porta e mette il cursore nel campo.
    { icon: 'fa-folder-plus',  label: 'Nuova categoria', onSelect: () => {
      openSideNav();
      const field = document.getElementById('newCategoryName');
      if (field) setTimeout(() => field.focus(), 320); // dopo la transizione del pannello
    } },
    { type: 'separator' },
  );
  items.push(
    // [v25] Il nome del tema attuale come suggerimento: si vede cosa c'e'
    // senza aprire il pannello.
    { icon: 'fa-palette',      label: 'Tema', hint: themeById(themePrefs.theme).name, onSelect: openThemePanel },
    { type: 'separator' },
    { icon: 'fa-share-nodes',  label: 'Condividi lista', onSelect: shareList },
  );
  if (!readOnly) items.push(
    { icon: 'fa-check-double', label: bulkMode ? 'Esci dalla selezione' : 'Seleziona più serie', onSelect: toggleBulkMode },
    { type: 'separator' },
    { icon: 'fa-download',     label: 'Esporta backup', onSelect: exportToFile },
    { icon: 'fa-upload',       label: 'Importa backup', onSelect: () => document.getElementById('importFileInput').click() },
  );
  const orphans = readOnly ? 0 : orphanEntries().length;
  if (orphans) items.push({ icon: 'fa-broom', label: `Dati orfani (${orphans})`, onSelect: openOrphansPanel });
  const notif = notificationMenuState();
  if (notif) items.push({ type: 'separator' }, notif);
  if (!readOnly) items.push({ type: 'separator' }, { icon: 'fa-redo', label: 'Reset: svuota la libreria', danger: true, onSelect: resetData });
  return items;
};
const actionsMenuBtn = document.getElementById('actionsMenuBtn');
actionsMenuBtn.onclick = () => openFloatingMenu(actionsMenuBtn, buildActionsMenuItems());
// Il ⋮ dice se c'e' qualcosa da sistemare dentro (dati orfani), senza aprirlo.
const refreshActionsBadge = () => {
  const n = isCreatorView() ? 0 : orphanEntries().length;
  actionsMenuBtn.classList.toggle('has-badge', n > 0);
  actionsMenuBtn.setAttribute('aria-label', n ? `Altre azioni (${n} dati orfani da sistemare)` : 'Altre azioni');
};

document.getElementById('addCategoryForm').onsubmit = async (e) => {
  e.preventDefault();
  const name = document.getElementById('newCategoryName').value.trim();
  if (!name) return;
  if (data.some(c => c.name.toLowerCase() === name.toLowerCase())) {
    showToast(`La categoria "${name}" esiste già.`);
    return;
  }
  data.push({ id: generateId(), name, type: categoryType(name), shows: [] });
  // Il tipo si cambia poi dal pulsante sull'intestazione della categoria.
  saveData();
  document.getElementById('newCategoryName').value = '';
  closeSideNav(); // il form vive nel pannello: lasciarlo aperto nasconde il risultato
  await render();
};
document.getElementById('ratingFab').onclick = openRandomRating;

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js')
    .then(reg => console.log('Service Worker registrato', reg))
    .catch(err => console.log('SW registrazione fallita', err));
}

(async () => {
  // Deve venire prima di qualunque lettura: sposta le chiavi non namespaced
  // della versione precedente dentro lo scomparto 'guest'.
  migrateLegacyStorage();
  releaseUntouchedGuestCopy(); // [v36] prima di initialScope, che guarda se l'ospite ha una lista
  // [v17] L'ultimo scomparto usato, non sempre 'guest': vedi initialScope.
  applyScope(initialScope());
  scopeInitialised = true;

  loadRatings();
  loadWatchData();
  hydrateDetailsCacheFromStorage(); // [PERF] recupera i dettagli TMDB già noti, niente rifetch inutili
  hydrateProvidersCacheFromStorage(); // [6] idem per i provider streaming
  updateOfflineBanner(); // [20] mostra subito se si parte offline
  // SDK gia' presente (un <script> aggiunto a mano, i test): si parte come
  // prima. Altrimenti lo si carica DOPO il primo disegno, qui sotto.
  const sdkAtBoot = hasFirebaseSdk();
  if (sdkAtBoot) initFirebase();
  await initData();

  // [FIX ORDINE] La normalizzazione dello schema deve venire DOPO initData e
  // loadRatings/loadWatchData. Nella versione precedente girava in cima al file,
  // quindi le sue assegnazioni a data/ratingsData/watchData venivano subito
  // sovrascritte da quelle funzioni: non aveva alcun effetto sulla memoria, solo
  // su localStorage.
  await normalizeStoredData();
  // [FIX] listenTo* non si chiamano piu' qui: li attiva onAuthStateChanged
  // quando (e solo se) c'e' un account. Chiamandoli anche qui si registravano
  // due snapshot listener sullo stesso documento.
  setupSearch();
  setupGlobalSearch();
  if (sdkAtBoot) setupAuth();

  // [A11Y] Le due modali scritte a mano in index.html non passavano da
  // registerModal: niente role=dialog, niente Tab intrappolato, niente ritorno
  // del focus. Tutte le altre, create al volo, ci passavano gia'.
  ['authModal', 'compareModal'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) registerModal(el);
  });
  setupSideNav();
  setupViewToggle();
  setupNotifications();
  updateAccountUi();
  document.getElementById('creatorBarGuest').onclick = () => switchLocalLibrary(GUEST_SCOPE);
  // [v36] Chi non ha un account sceglie subito, senza aspettare Firebase. Se si
  // era in un account (o si rientra da un accesso con redirect) decide
  // onAuthStateChanged, che sa se la sessione vale ancora.
  let backFromRedirect = false;
  try { backFromRedirect = sessionStorage.getItem(AUTH_REDIRECT_KEY) === '1'; } catch (e) {}
  if (isLocalScope(storeScope) && !backFromRedirect) openWelcome();
  await render();
  // [v17] Da qui in poi niente blocca piu' lo schermo: sincronizzazione, vetrina
  // e dettagli TMDB arrivano in background e ridisegnano solo se cambia qualcosa.
  if (!sdkAtBoot) {
    loadFirebaseSdk().then(() => {
      initFirebase();
      setupAuth();
      // Firebase non e' arrivato: nessuno dira' com'e' finito l'accesso.
      if (!firestoreDb && isLocalScope(storeScope)) openWelcome();
    });
  }
  // Non blocca il primo disegno: le serie di Samuele aggiornate arrivano dopo.
  refreshCreatorLibrary().then((changed) => { if (changed) render(); }).catch(() => {});
  refreshStaleDetails({ force: true }).catch(() => {});
  setupBackgroundRefresh();
  // [v18] Tocco su una notifica con l'app chiusa: l'app si apre con ?tvn=...
  // (segna l'episodio, apre la scheda o porta alla sezione giusta).
  const fromNotification = consumeNotifyUrl();
  if (fromNotification) handleNotifyAction(fromNotification);
  requestNotifyCheck(); // eventuali dati mancanti arrivano poco dopo in background e la richiamano di nuovo
})();
