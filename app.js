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

// Idempotente: si puo' chiamare a ogni avvio, dopo un'importazione e dopo uno
// snapshot remoto. Ritorna true se ha cambiato qualcosa (quindi vale la pena
// salvare).
const ensureSchema = () => {
  let changed = false;
  const seenIds = new Set();
  for (const cat of data) {
    if (!cat || !Array.isArray(cat.shows)) continue;
    if (!cat.id) { cat.id = generateId(); changed = true; }
    const t = categoryType(cat.name);
    if (cat.type !== t) { cat.type = t; changed = true; }
    for (const show of cat.shows) {
      if (!show) continue;
      // Un id duplicato e' peggio di un id mancante: confronto e UID del
      // calendario finirebbero a puntare a due serie diverse.
      if (!show.id || seenIds.has(show.id)) { show.id = generateId(); changed = true; }
      seenIds.add(show.id);
      if (!Array.isArray(show.tags)) { show.tags = []; changed = true; }
      if (!show.addedAt) { show.addedAt = new Date().toISOString(); changed = true; }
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
  if (repaired) { saveRatings(); saveWatchData(); }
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
const GUEST_SCOPE = 'guest';
let storeScope = GUEST_SCOPE;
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

// Categorie che non partecipano alla numerazione globale delle card.
// Era duplicata in doRender e in printList: due copie da tenere allineate a mano.
const UNNUMBERED_CATS = ['sto guardando', 'da vedere'];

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
  const [icon, text] = labels[state] || labels.local;
  el.innerHTML = `${icon}<span>${text}</span>`;
};

// Riferimenti ai documenti personali dell'utente autenticato.
const userDocRefs = (db, uid) => {
  const col = db.collection('users').doc(uid).collection('tvtracker');
  return { shows: col.doc('shows'), ratings: col.doc('ratings'), watch: col.doc('watchdata') };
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
    if (last && last !== GUEST_SCOPE && localStorage.getItem(scopedKey('data', last)) !== null && accountKnownLocally(last)) return last;
  } catch (e) {}
  return GUEST_SCOPE;
};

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

// Due stati e due soli: "Ospite" (dati solo su questo dispositivo) e il nome
// dell'account (dati sincronizzati). Prima le etichette erano tre — "Ospite",
// "Ospite salvato", "Non collegato" — e nessuna diceva dove finissero i dati.
const updateAccountUi = () => {
  const label = document.getElementById('accountLabel');
  if (label) {
    label.textContent = currentUser
      ? (currentUser.isAnonymous ? 'Account anonimo' : (currentUser.displayName || currentUser.email || 'Il mio account'))
      : 'Ospite';
  }
  const guest = document.getElementById('authGuest');
  const user  = document.getElementById('authUser');
  if (guest) guest.hidden = !!currentUser;
  if (user)  user.hidden  = !currentUser;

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

      const nextScope = user ? user.uid : GUEST_SCOPE;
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
      // Uscita da un account su un browser in cui l'ospite non era mai stato
      // riempito (dalla v17 l'avvio apre direttamente lo scomparto dell'account):
      // l'ospite riparte dalla sua libreria come al primo avvio, non da vuoto.
      if (!user && scopeChanged && !data.length) {
        await initData();
        if (pendingSeedId) { markSeedApplied(pendingSeedId); pendingSeedId = null; }
      }

      let isNewAccount = false;
      if (user) {
        const refs = userDocRefs(firestoreDb, user.uid);
        showsDocRef = refs.shows;
        ratingsDocRef = refs.ratings;
        watchDataDocRef = refs.watch;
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
    });

  } catch (e) {
    console.error('Firebase init error:', e);
    firebaseEnabled = false;
    updateSyncStatus('error');
  }
};

// [RIMOSSO] "Vedi lista pubblica" sostituiva a schermo la libreria con un elenco
// preconfezionato senza salvarlo: una terza identita' apparente, oltre a ospite
// e account, che rendeva impossibile capire di chi fossero i dati a video. Con
// due soli stati — ospite locale e account sincronizzato — la domanda non si
// pone piu'. La collezione /public non e' piu' letta da nessuna parte.

const setupAuth = () => {
  const modal = document.getElementById('authModal');
  const btn = document.getElementById('accountBtn');
  if (!modal || !btn) return;
  const close = () => { modal.style.display = 'none'; };

  btn.onclick = () => {
    updateAccountUi();
    modal.style.display = 'flex';
  };
  const closeBtn = document.getElementById('authClose');
  if (closeBtn) closeBtn.onclick = close;
  modal.onclick = (e) => { if (e.target === modal) close(); };
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && modal.style.display === 'flex') close();
  });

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
      message: 'Questo profilo e\' anonimo: uscendo non c\'e\' modo di rientrarci e la copia nel cloud diventa irraggiungibile.\n\nTornerai a vedere la libreria locale di questo dispositivo, che e\' un\'altra cosa.',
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
      message: 'Vengono cancellati i tre documenti di questo account su Firestore (elenco, voti, diario) e l\'account stesso.\n\nLa copia locale di questo dispositivo NON viene toccata: dopo l\'eliminazione tornerai a vederla come ospite.\n\nL\'operazione non e\' reversibile.',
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
      ].filter(Boolean));
      await currentUser.delete();
      showToast('Account eliminato. Stai vedendo la libreria locale di questo dispositivo.', 'success');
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
  (d.seasons || []).map(s => [s.season_number, s.episode_count]), d.genre_ids,
]) : 'null';

// Deterministico per titolo, fra 0,8 e 1,2: senza, le voci scaricate tutte
// insieme (primo avvio, aggiornamento dell'app) scadrebbero anche tutte insieme,
// e ogni due settimane si ripresenterebbe la raffica di 150 richieste.
const freshnessJitter = (title) => 0.8 + (parseInt(hashString(String(title)), 16) % 401) / 1000;

const isWatchingTitle = (title) => data.some(c => isWatchingCat(c.name) && c.shows.some(s => s.title === title));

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

const isWatchingCat = (name) => (name || '').toLowerCase().includes('sto guardando');

// [2] Tracciamento automatico: si attiva SOLO quando una serie viene spostata
// esplicitamente (drag&drop o menu "Sposta in...") da/verso la categoria "Sto guardando".
// Le serie già presenti in una categoria (comprese quelle già in "Sto guardando" o già
// viste) NON ricevono date automaticamente: solo un bottone manuale nel dettaglio.
// [FIX RESET] Le date vivono in watchData (per titolo), non sull'oggetto show,
// così un Reset dell'elenco serie non le cancella.
const trackWatchTransition = (show, srcCat, dstCat) => {
  if (!show || !srcCat || !dstCat) return;
  const wasWatching = isWatchingCat(srcCat.name);
  const willWatch = isWatchingCat(dstCat.name);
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

const markEpisode = (title, season, episode, watched) => {
  const w = watchData[title] = watchData[title] || {};
  const list = new Set(watchedKeysOf(title));
  const key = epKey(season, episode);
  if (watched) list.add(key); else list.delete(key);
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
  for (let e = 1; e <= episodeCount; e++) {
    const key = epKey(seasonNumber, e);
    if (watched) list.add(key); else list.delete(key);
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
const fetchWatchProviders = async (tmdbId) => {
  if (!tmdbId) return null;
  if (watchProvidersCache.has(tmdbId)) return watchProvidersCache.get(tmdbId);
  try {
    const res = await fetch(`https://api.themoviedb.org/3/tv/${tmdbId}/watch/providers?api_key=${TMDB_API_KEY}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j = await res.json();
    const result = j.results?.IT || j.results?.US || null;
    watchProvidersCache.set(tmdbId, result);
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
  const modals = document.querySelectorAll('.modal-overlay');
  if (!modals.length) return;
  const top = modals[modals.length - 1];
  if (typeof top.__dismiss === 'function') top.__dismiss();
  else top.remove();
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
  b.setAttribute('role', 'menuitem');
  b.innerHTML = `${item.icon ? `<i class="fas ${item.icon}" aria-hidden="true"></i>` : '<span class="floating-menu-icon-slot"></span>'}<span>${escapeHtml(item.label)}</span>`;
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
//                            dei backup v2. Vale SOLO per lo scomparto 'guest',
//                            che e' questo browser e basta: li' "riparti da capo"
//                            vuol dire tornare a questa lista, non al vuoto.
//
// La scelta dipende SEMPRE dallo scomparto attivo (storeScope), mai da chi
// chiama: e' l'unica regola che impedisce alla libreria dell'ospite di finire
// dentro l'account di qualcun altro.
const DEFAULT_DATA_URL = './data/default-data.json';
const GUEST_SEED_URL   = './data/Samuele-data.json';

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

// Se il file non c'e' (fork del progetto, deploy senza la cartella data, prima
// visita offline) si ripiega sulle categorie vuote: meglio partire spogli che
// non partire affatto.
// { fallback: false } serve al controllo della vetrina (refreshGuestSeedIfPristine):
// li' un file irraggiungibile vuol dire "non cambiare nulla", non "svuota".
const loadGuestSeed = async ({ fallback = true } = {}) => {
  try {
    return await fetchLibraryFile(GUEST_SEED_URL);
  } catch(err) {
    if (!fallback) throw err;
    console.warn('Libreria iniziale non disponibile, uso le categorie vuote:', err);
    return { cats: await loadEmptyLibrary(), ratings: null, watch: null };
  }
};

// Voti e diario del file di partenza vengono AGGIUNTI, mai sovrascritti: quello
// che c'e' gia' in questo browser vince sempre. Dalla v16 Samuele-data.json e'
// un backup completo, voti e diario compresi: e' la vetrina pubblica.
const mergeSeedSideStores = ({ ratings, watch }) => {
  const fill = (target, source) => {
    let touched = false;
    if (!source) return touched;
    for (const [key, value] of Object.entries(source)) {
      if (target[key] === undefined) { target[key] = value; touched = true; }
    }
    return touched;
  };
  if (fill(ratingsData, ratings)) saveRatings();
  if (fill(watchData, watch)) saveWatchData();
};

// Ospite: si riparte dalla libreria personale. Account: si riparte vuoti.
// Stessa regola del Reset, applicata al primo avvio di uno scomparto.
const loadStartingLibrary = async () => {
  if (storeScope !== GUEST_SCOPE) return await loadEmptyLibrary();
  const seed = await loadGuestSeed();
  mergeSeedSideStores(seed);
  // Solo se il file c'era davvero: il ripiego sulle categorie vuote non e' la
  // vetrina e non va timbrato come tale.
  if (seed.ratings !== null || seed.watch !== null || seed.cats.some(c => c.shows.length)) {
    pendingSeedId = seedIdOf(seed);
  }
  return seed.cats;
};

// ==================== [v16] VETRINA DELL'OSPITE SEMPRE AGGIORNATA ====================
// Chi apriva il sito una volta restava per sempre con la copia di quel giorno:
// initData legge prima localStorage, e Samuele-data.json non veniva piu'
// riscaricato. Ogni aggiornamento della libreria sul repo arrivava solo a chi
// non era mai passato.
//
// Ora, quando lo scomparto ospite viene riempito dal file, si salva un timbro:
// l'impronta del file e l'impronta del contenuto subito dopo. A ogni avvio, se
// il contenuto e' ancora identico a quel momento (l'ospite non ha toccato
// nulla) e il file sul sito e' cambiato, si passa alla versione nuova.
// Se invece l'ospite ha modificato anche solo un voto, la sua copia vince e
// non viene mai sovrascritta: il Reset resta il modo esplicito di tornare
// alla vetrina.
//
// Riguarda SOLO lo scomparto 'guest'. Gli account non leggono mai questo file.
let pendingSeedId = null;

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

// Solo cio' che l'utente puo' cambiare: categorie, titoli, visioni, tag, voti,
// diario. id, addedAt, tmdbId, poster e seasons_count li riempie l'app da sola
// e non devono far credere che l'ospite abbia modificato qualcosa.
const guestContentHash = () => hashString(stableStringify({
  lib: data.map(c => [c.name, c.shows.map(s => [s.title, s.progress ?? null, (s.tags || []).join('|')])]),
  ratings: ratingsData,
  watch: watchData,
}));

const markSeedApplied = (seedId) => {
  if (storeScope !== GUEST_SCOPE || !seedId) return;
  try { localStorage.setItem(scopedKey('seed'), JSON.stringify({ seed: seedId, hash: guestContentHash() })); }
  catch (e) { console.warn('Timbro della libreria iniziale non salvato:', e); }
};

const refreshGuestSeedIfPristine = async () => {
  if (storeScope !== GUEST_SCOPE || !navigator.onLine) return false;
  let stamp = null;
  try { stamp = JSON.parse(localStorage.getItem(scopedKey('seed')) || 'null'); } catch (e) {}
  if (!stamp?.seed || !stamp?.hash) return false;       // copia di prima della v16: non si sa, non si tocca
  if (guestContentHash() !== stamp.hash) return false;  // l'ospite ha modificato qualcosa
  let seed;
  try { seed = await loadGuestSeed({ fallback: false }); } catch (e) { return false; }
  const seedId = seedIdOf(seed);
  if (seedId === stamp.seed) return false;
  // Durante la fetch si puo' aver fatto l'accesso o toccato qualcosa.
  if (storeScope !== GUEST_SCOPE || guestContentHash() !== stamp.hash) return false;
  data = seed.cats;
  ratingsData = seed.ratings || {};
  watchData = seed.watch || {};
  ensureSchema();
  saveData(); saveRatings(); saveWatchData();
  markSeedApplied(seedId);
  return true;
};

const initData = async () => {
  const saved = localStorage.getItem(scopedKey('data'));
  if (saved) {
    try { data = JSON.parse(saved); if (Array.isArray(data) && data.length) return; } catch(e) {}
  }
  // [v17] Lo scomparto di un account non si riempie mai da qui: la sua libreria
  // e' quella sul cloud, e una libreria di partenza salvata con un timestamp
  // nuovo farebbe scartare lo snapshot vero come "piu' vecchio".
  if (storeScope !== GUEST_SCOPE) { if (!Array.isArray(data)) data = []; return; }
  data = await loadStartingLibrary();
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
  let cats, ratings = null, watch = null;
  if (Array.isArray(parsed)) {
    cats = parsed;                       // backup v1: solo l'elenco
  } else if (parsed && Array.isArray(parsed.data)) {
    cats = parsed.data;                  // backup v2
    if (parsed.ratings && typeof parsed.ratings === 'object') ratings = parsed.ratings;
    if (parsed.watch   && typeof parsed.watch   === 'object') watch   = parsed.watch;
  } else {
    throw new Error('Formato non riconosciuto: serve un array di categorie o un backup TVTRACKER');
  }
  for (const cat of cats) {
    if (!cat || !cat.name || !Array.isArray(cat.shows)) throw new Error(`Categoria "${cat?.name ?? '?'}" non valida`);
  }
  return { cats, ratings, watch };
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
  const { cats, ratings, watch } = bundle;
  const totalImported = cats.reduce((sum, c) => sum + c.shows.length, 0);
  const extras = [];
  if (ratings) extras.push(`${Object.keys(ratings).length} valutazioni`);
  if (watch)   extras.push(`${Object.keys(watch).length} schede di visione (date e diario)`);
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
  let bestResult = results[0];
  let bestScore = -1;
  for (const r of results) {
    const name = (r.name || '').toLowerCase().trim();
    const original = (r.original_name || '').toLowerCase().trim();
    // Priorità: exact match > 95% simile > primo risultato
    if (name === queryLower || original === queryLower) return r;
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
      let tmdbId = knownId;
      if (!tmdbId) {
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
      const dr = await fetch(`https://api.themoviedb.org/3/tv/${tmdbId}?api_key=${TMDB_API_KEY}&language=it-IT&append_to_response=credits,videos&include_video_language=it,en,null`);
      if (!dr.ok) throw new Error(`details HTTP ${dr.status}`);
      const details = await dr.json();
      const filteredSeasons = (details.seasons||[]).filter(s=>s.season_number>0).sort((a,b)=>a.season_number-b.season_number);
      const showDetails = {
        v: DETAILS_SCHEMA_VERSION,
        id: details.id, title: details.name, original_title: details.original_name,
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
        backdrop_path: details.backdrop_path || null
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
  const tasks = [];
  let showsUpdated = false;
  const versionBefore = detailsVersion;
  const backfill = (show, cached) => {
    if (!cached) return;
    // [FIX LOOP] controlliamo che il valore in cache sia valido prima di copiarlo:
    // se fosse undefined (es. voce di cache vecchia/malformata), assegnarlo
    // comunque lascerebbe show.tmdbId/seasons_count "ancora da impostare" per
    // sempre, riattivando showsUpdated=true (e quindi il re-render) ad ogni giro.
    if (!show.tmdbId && cached.id) { show.tmdbId = cached.id; showsUpdated = true; }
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
    const id = showDetailsCache.get(show.title)?.id || show.tmdbId || null;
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

const applySectionSearch = () => {
  for (const { container, card, sub } of SEARCH_SECTIONS) {
    const c = document.getElementById(container);
    if (!c) continue;
    let visible = 0;
    c.querySelectorAll(card).forEach(el => {
      const hit = !searchQuery || !!searchHit(el.dataset.title, el.dataset.genres, el.dataset.tags);
      el.classList.toggle('search-hidden', !hit);
      if (hit) visible++;
    });
    c.hidden = !!searchQuery && visible === 0;
    const subEl = sub && c.querySelector(sub);
    if (subEl) {
      // Il testo originale si conserva sull'elemento: la sezione viene
      // ricostruita a ogni render, quindi non resta mai una copia vecchia.
      if (subEl.dataset.full === undefined) subEl.dataset.full = subEl.textContent;
      subEl.textContent = searchQuery ? `${visible} di ${subEl.dataset.full}` : subEl.dataset.full;
    }
  }
  const recs = document.getElementById('recommendationsContainer');
  if (recs) recs.hidden = !!searchQuery;
};

const applySearch = () => {
  const info = document.getElementById('searchResultsInfo');
  if (!info) return;
  applySectionSearch();
  if (!searchQuery) {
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
      const titleEl = card.querySelector('.show-title');
      const hit = searchHit(titleEl ? titleEl.textContent : '', card.dataset.genres, card.dataset.tags);
      card.classList.toggle('search-hidden', !hit);
      if (hit) catVisible++;
      if (hit === 'genre') byGenre++;
    });
    totalVisible += catVisible;
    catEl.style.display = catVisible === 0 ? 'none' : '';
  });
  info.hidden = false;
  // Va detto quante arrivano dal genere: altrimenti cercando "thriller" e
  // vedendo comparire serie senza quella parola nel titolo sembra un errore.
  const genreNote = byGenre ? ` <span class="search-genre-note">(${byGenre} per genere)</span>` : '';
  const head = totalVisible
    ? `<strong>${totalVisible}</strong> nella tua libreria${genreNote}`
    : 'Nessun risultato nella tua libreria';
  info.innerHTML = head;
};

// ==================== AUTOCOMPLETE TMDB ====================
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
          <div><strong>${escapeHtml(r.name)}</strong><br><small>${r.first_air_date ? r.first_air_date.split('-')[0] : ''}</small></div>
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

const buildResumeList = () => {
  const out = [];
  for (const cat of data) {
    if (!isWatchingCat(cat.name)) continue;
    for (const show of cat.shows) {
      out.push({
        show,
        progress: computeEpisodeProgress(show.title),
        next: nextEpisodeOf(show.title),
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

  container.innerHTML = `<div class="resume-section">
    <div class="resume-header">
      <i class="fas fa-play resume-header-icon" aria-hidden="true"></i>
      <div class="resume-title">RIPRENDI DA QUI</div>
      <div class="resume-sub">${list.length} ${list.length === 1 ? 'serie in corso' : 'serie in corso'}</div>
    </div>
    <div class="resume-row">${list.map(({ show, progress, next }) => {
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
      return `<div class="resume-card"${searchAttrs(show)}>
        <img class="resume-poster" src="${poster}" alt="" loading="lazy" data-open="${escapeHtml(show.title)}">
        <div class="resume-body">
          <div class="resume-name" data-open="${escapeHtml(show.title)}" title="${escapeHtml(show.title)}">${escapeHtml(show.title)}</div>
          ${statusHtml}
          ${barHtml}
          ${actionHtml}
        </div>
      </div>`;
    }).join('')}</div>
  </div>`;

  container.querySelectorAll('[data-open]').forEach(el => {
    el.onclick = () => openShowDetails(el.dataset.open);
  });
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
      const newShow = { id: generateId(), title, poster, tmdbId, progress: '0', addedAt: new Date().toISOString(), tags: [] };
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
  const bodyRows = rows.map((r, pos) => `<tr class="show-row" data-show-idx="${r.i}" data-genres="${escapeHtml((showDetailsCache.get(r.show.title)?.genre_names || []).join('|').toLowerCase())}">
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
  let targetIdx = data.findIndex(c => c.name.toLowerCase().includes('da vedere'));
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
  if (!shows) { el.textContent = 'Libreria vuota'; return; }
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
  renderResume();  // "Riprendi da qui": serie in corso, con avanzamento in un click
  // [2] calendario uscite (con quel che è già in cache)
  renderUpcoming();
  renderListFilters(); // [2] filtri vista lista (genere/anno/voto)

  const legendShows = [];
  const legendTitles = new Set();
  for (const cat of data) {
    if (cat.name.toLowerCase().includes('sto guardando')) continue;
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
      card.innerHTML = `<div class="legend-poster-wrap"><img class="legend-poster" src="${escapeHtml(show.poster || PLACEHOLDER_IMG)}" alt="${escapeHtml(show.title)}" loading="lazy"><div class="legend-overlay"></div><div class="legend-seasons-badge"><i class="fas fa-layer-group" style="font-size:9px"></i> ${show.seasons_count} stagioni</div><div class="legend-info"><div class="legend-badge-row"><i class="fas fa-crown legend-crown-mini"></i><span class="legend-label">Epopea</span></div><div class="legend-title">${escapeHtml(show.title)}</div>${viewsOf(show) > 0 ? `<div class="legend-progress">Visto ${escapeHtml(formatViews(viewsOf(show)))}</div>` : ''}</div></div>`;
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
    const catLower = cat.name.toLowerCase();
    const isNumberedCat = !UNNUMBERED_CATS.some(e => catLower.includes(e));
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
    const deleteCatBtn = document.createElement('button');
    deleteCatBtn.className = 'category-action-btn delete-cat-btn';
    deleteCatBtn.innerHTML = '<i class="fas fa-trash"></i>';
    deleteCatBtn.title = 'Elimina categoria';
    deleteCatBtn.onclick = (e) => { e.stopPropagation(); deleteCategory(catIdx); };
    actionsDiv.appendChild(dragHandleBtn);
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
        custom: 'Nessuna serie in questa categoria. Aggiungine una qui sotto.',
      };
      const emptyMsg = document.createElement('div');
      emptyMsg.className = 'empty-msg empty-msg-rich';
      emptyMsg.innerHTML = `<svg width="56" height="56" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
          <rect x="2" y="2" width="20" height="20" rx="5"/><path d="M7 2v20M17 2v20M2 12h20"/>
        </svg>
        <div class="empty-msg-title">Nessuna serie qui</div>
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
        if (isNumberedCat) {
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
        if (isWatchingCat(cat.name)) {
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
        card.innerHTML = `<div class="poster-wrap"><img class="poster" src="${escapeHtml(posterUrl)}" alt="${escapeHtml(show.title)}" loading="lazy"><div class="poster-overlay"></div></div>${numberHtml ? `<div class="show-number">${numberHtml}</div>` : ''}${bulkCheckboxHtml}<button type="button" class="card-menu" aria-haspopup="menu" aria-expanded="false" aria-label="Altre azioni per ${escapeHtml(show.title)}"><i class="fas fa-ellipsis-vertical" aria-hidden="true"></i></button>${ratingRingHtml}<div class="poster-info${ratingEntry ? ' has-rating-space' : ''}"><div class="show-title">${escapeHtml(show.title)}</div>${tagsHtml}${progressHtml}${epProgressMiniHtml}${nextEpisodeBadgeHtml}</div>`;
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
    const addForm = document.createElement('form');
    addForm.className = 'add-show-form';
    // FIX #2: classi dedicate sugli input, niente più selettori basati sul placeholder
    addForm.innerHTML = `<div style="position:relative"><input type="text" class="show-title-input" name="show-title" placeholder="Titolo serie..." autocomplete="off" /></div><input type="text" class="show-progress-input" name="show-progress" placeholder="Volte viste (0 = da vedere)" /><input type="text" class="show-poster-input" name="show-poster" placeholder="URL poster (opzionale)" /><button type="submit" class="btn btn-secondary"><i class="fas fa-plus btn-icon"></i> Aggiungi</button><span class="drop-hint">Trascina per riordinare (su touch: tieni premuto)</span>`;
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
      const newShow = { id: generateId(), title, progress: progress || undefined, poster, tmdbId, addedAt: new Date().toISOString(), tags: [] };
      data[catIdx].shows.push(newShow);
      saveData();
      delete titleInput.dataset.tmdbId;
      titleInput.value = ''; progressInput.value = ''; posterInput.value = '';
      const dropdown = addForm.querySelector('.autocomplete-dropdown');
      if (dropdown) { dropdown.innerHTML = ''; dropdown.style.display = 'none'; }
      await render();
      flagJustAdded(newShow.id);
    };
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
  const cachedEntry = showDetailsCache.get(title);
  if (cachedEntry && cachedEntry.v !== DETAILS_SCHEMA_VERSION) showDetailsCache.delete(title);
  const knownId = cachedEntry?.id || findShowRef(title)?.show.tmdbId || null;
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
    modal.querySelector('.modal-body').innerHTML = `<div style="padding:40px;text-align:center;grid-column:1/-1">Impossibile caricare i dettagli</div>`;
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
  const isCurrentlyWatching = !!(watchRef && isWatchingCat(watchRef.cat.name));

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
        epsHtml += `<label class="ep-check ${isWatched ? 'watched' : ''}" title="S${sNum}E${ep}">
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
    const prov = await fetchWatchProviders(details.id);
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
  footer.innerHTML = `<a href="https://www.themoviedb.org/tv/${details.id}" target="_blank" rel="noopener" class="external-link"><i class="fas fa-external-link-alt"></i> Vedi su TMDB</a><div style="display:flex;gap:10px;"><button class="btn btn-secondary" id="shareDetailsBtn"><i class="fas fa-share-nodes btn-icon"></i> Condividi</button><button class="btn btn-primary" id="closeDetailsBtn">Chiudi</button></div>`;
  modal.querySelector('.modal-content').appendChild(footer);
  footer.querySelector('#closeDetailsBtn').onclick = closeModal;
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

const EXCLUDED_CATEGORIES = ['da vedere', 'sto guardando'];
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
    const cl = cat.name.toLowerCase();
    if (EXCLUDED_CATEGORIES.some(e => cl.includes(e))) continue;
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

const computeStatistics = ({ includeFuture = true, includeWatching = true } = {}) => {
  const st = {
    shows: 0, seen: 0, watching: 0, todo: 0, missingDetails: 0,
    uniqueEpisodes: 0, rewatchEpisodes: 0, seasonsSeen: 0, totalViews: 0,
    viewings: 0, rewatchViews: 0, rewatchedShows: 0,
    seenMin: 0, rewatchMin: 0, remainingMin: 0, backlogMin: 0,
    // Serie con visioni a 0 dentro una categoria numerata: hanno il numerino
    // sul poster ma non sono "viste" (badge "Da vedere"). Spiega lo scarto
    // fra l'ultimo numerino della libreria e "Serie viste".
    todoInNumbered: [],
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
  const seenTitles = new Set();
  const startedTitles = {}, finishedTitles = {};
  const bump = (map, key, rating, title) => {
    const e = map.get(key) || { count: 0, ratingSum: 0, rated: 0, titles: [] };
    e.count++;
    if (typeof rating === 'number') { e.ratingSum += rating; e.rated++; }
    if (title) e.titles.push(title);
    map.set(key, e);
  };
  const push = (obj, key, value) => { (obj[key] = obj[key] || []).push(value); };

  for (const cat of data) {
    const catType = categoryType(cat.name);
    if (!includeFuture && catType === 'future') continue;
    if (!includeWatching && catType === 'watching') continue;
    const catAgg = { name: cat.name, type: catType, shows: 0, seen: 0, views: 0, ratingSum: 0, rated: 0 };

    for (const show of cat.shows) {
      // Una serie ripetuta in due categorie si conta una volta sola.
      if (seenTitles.has(show.title)) continue;
      seenTitles.add(show.title);
      st.shows++; catAgg.shows++;

      const d = showDetailsCache.get(show.title) || null;
      if (!d) st.missingDetails++;
      const runtime = d?.episode_run_time?.[0] || 42;
      const episodes = d?.number_of_episodes || 0;
      const state = libraryStateOf(show, catType);
      const rating = ratingOf(show.title)?.average;
      let showMin = 0;
      let showViews = null;

      if (state === 'seen') {
        st.seen++; catAgg.seen++;
        const v = viewsOf(show) ?? 1;
        showViews = v;
        st.totalViews += v;
        // [v19] Serie viste e visioni: due serie viste tre volte sono 2 e 6.
        const n = viewingsOf(v);
        st.viewings += n; catAgg.views += n;
        if (n > 1) { st.rewatchViews += n - 1; st.rewatchedShows++; }
        const unique = episodes * Math.min(v, 1);
        const rewatch = episodes * Math.max(0, v - 1);
        st.uniqueEpisodes += unique; st.rewatchEpisodes += rewatch;
        st.seenMin += unique * runtime; st.rewatchMin += rewatch * runtime;
        showMin = (unique + rewatch) * runtime;
        st.seasonsSeen += Math.round((d?.number_of_seasons || show.seasons_count || 0) * Math.min(v, 1));
        if (v > 1) st.rewatched.push({ title: show.title, views: v, cat: cat.name });
        const group = TMDB_STATUS_GROUP[d?.status] || (d ? 'other' : null);
        if (group) st.tmdbStatus[group]++;
        if (group === 'returning') st.awaitingSeason++;
      } else if (state === 'watching') {
        st.watching++;
        const prog = computeEpisodeProgress(show.title);
        const watched = prog?.watched || 0;
        const total = prog?.total || episodes;
        st.uniqueEpisodes += watched;
        st.seenMin += watched * runtime;
        showMin = watched * runtime;
        const left = Math.max(0, total - watched) * runtime;
        st.remainingMin += left;
        st.inProgress.push({ title: show.title, watched, total, pct: total ? Math.round((watched / total) * 100) : 0, leftMin: left });
      } else {
        st.todo++;
        st.backlogMin += episodes * runtime;
        if (catType === 'custom') st.todoInNumbered.push(show.title);
      }

      if (state !== 'todo') {
        st.orbit.push({ title: show.title, cat: cat.name, min: showMin, rating: typeof rating === 'number' ? rating : null, live: state === 'watching', views: showViews });
        if (d?.next_episode_to_air) st.withNewEpisodes++;
        (d?.genre_names || []).forEach(g => bump(st.genres, g, rating, show.title));
        String(d?.networks || '').split(', ').filter(n => n && n !== 'N/A').forEach(n => bump(st.networks, n, rating, show.title));
        const year = parseInt(String(d?.first_air_date || '').slice(0, 4), 10);
        if (year > 1900) bump(st.decades, Math.floor(year / 10) * 10, rating, show.title);
      }
      (show.tags || []).forEach(t => bump(st.tags, t, rating, show.title));

      if (typeof rating === 'number') {
        catAgg.ratingSum += rating; catAgg.rated++;
        const r = ratingOf(show.title);
        const tmdb = parseFloat(d?.vote_average);
        st.rated.push({ title: show.title, avg: rating, cat: cat.name, entry: r, tmdb: Number.isFinite(tmdb) && tmdb > 0 ? tmdb : null });
      }
      for (const [season, v] of seasonRatingEntries(show.title)) st.seasonRated.push({ title: show.title, season, avg: v.average, entry: v });

      const w = watchData[show.title];
      if (w?.startedAt) { const m = w.startedAt.slice(0, 7); st.startedByMonth[m] = (st.startedByMonth[m] || 0) + 1; push(startedTitles, m, show.title); }
      if (w?.finishedAt) { const m = w.finishedAt.slice(0, 7); st.finishedByMonth[m] = (st.finishedByMonth[m] || 0) + 1; push(finishedTitles, m, show.title); }
      const sum = computeWatchSummary(w);
      if (sum?.type === 'done') {
        const days = Math.max(1, sum.days);
        st.finished.push({ title: show.title, days, episodes, perDay: episodes ? episodes / days : null });
      }
    }
    if (catAgg.shows) st.categories.push(catAgg);
  }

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
  const kpis = `<div class="stx-kpis">
    ${statsKpi('Serie viste', fmtInt(st.seen), `su ${fmtInt(st.shows)} in libreria, ${fmtInt(st.watching)} in corso e ${fmtInt(st.todo)} da vedere`,
      { meter: st.shows ? st.seen / st.shows : 0, meterLabel: `${fmtInt(st.seen)} viste su ${fmtInt(st.shows)}` })}
    ${statsKpi('Visioni totali', fmtInt(st.viewings), st.rewatchViews ? `di cui ${fmtInt(st.rewatchViews)} rewatch su ${fmtInt(st.rewatchedShows)} serie rivist${st.rewatchedShows === 1 ? 'a' : 'e'}` : 'nessun rewatch',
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
        <span class="stx-list-sub">${fmtInt(p.watched)} di ${fmtInt(p.total)} episodi, ${fmtHours(p.leftMin)} alla fine</span></button>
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
        { label: 'In corso', value: st.watching, display: fmtInt(st.watching), cls: 'stx-seg-left' },
        { label: 'Da vedere', value: st.todo, display: fmtInt(st.todo), cls: 'stx-seg-todo' },
      ], 'Serie viste, in corso e da vedere')}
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
    const isNumberedCat = !UNNUMBERED_CATS.some(e => cat.name.toLowerCase().includes(e));
    if (!cat.shows.length) return '';
    const rows = cat.shows.map((show) => {
      const isLegend = (show.seasons_count || 0) >= 8;
      const num = isNumberedCat ? `<span class="num">${globalCounter++}.</span> ` : '';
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
    const canvas = generateShowShareImage(title);
    canvas.toBlob(async (blob) => {
      if (!blob) { showError('Non sono riuscito a generare l\'immagine.'); return; }
      const safeName = title.replace(/[^a-z0-9]+/gi, '_').toLowerCase();
      const file = new File([blob], `${safeName}.png`, { type: 'image/png' });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        try { await navigator.share({ files: [file], title }); return; }
        catch (e) { /* annullato o fallito: proseguiamo col download */ }
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = `${safeName}.png`;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      setTimeout(() => { a.remove(); URL.revokeObjectURL(url); }, 1000);
    }, 'image/png');
  } catch (e) {
    console.error('Errore generazione immagine condivisione:', e);
    showError('Non sono riuscito a generare l\'immagine da condividere.');
  }
};

// [SCELTA] Il Reset non vuol dire la stessa cosa nei due scomparti, e per
// questo si comporta in due modi diversi:
//
//   - Ospite: i dati vivono solo in questo browser e la libreria di riferimento
//     e' quella versionata in data/Samuele-data.json. Qui "reset" vuol dire
//     tornare a quel file, non restare con niente in mano.
//   - Account: la libreria e' di chi ha fatto l'accesso. Ripopolarla con la
//     lista di un altro sarebbe esattamente il bug corretto in v9, quando
//     default-data.json era una libreria vera. Qui "reset" vuol dire svuotare,
//     e per recuperare una lista c'e' Importa backup.
const resetData = async () => {
  const isGuest = storeScope === GUEST_SCOPE;
  const prompt = isGuest
    ? { title: 'Ripristina la libreria iniziale',
        message: 'Serie e categorie di questo browser vengono sostituite da quelle del file data/Samuele-data.json.\n\nVoti, tempo di visione e diario NON vengono toccati, e tornano visibili sulle serie ripristinate.\n\nSe hai aggiunto serie che in quel file non ci sono, annulla ed esporta prima un backup.',
        confirmLabel: 'Ripristina', danger: true }
    : { title: 'Svuota la libreria',
        message: 'Tutte le serie e le categorie vengono rimosse: resta solo la struttura vuota.\n\nVoti, tempo di visione e diario NON vengono toccati, e tornano visibili se riaggiungi le stesse serie.\n\nSe non hai un backup recente, annulla ed esporta prima.',
        confirmLabel: 'Svuota', danger: true };

  if (!(await confirmDialog(prompt))) return;

  localStorage.removeItem(scopedKey('data'));
  collapsedCategories.clear();
  saveCollapsed();

  if (isGuest) {
    const seed = await loadGuestSeed();
    data = seed.cats;
    mergeSeedSideStores(seed);
    pendingSeedId = seedIdOf(seed);
  } else {
    data = await loadEmptyLibrary();
  }
  // Il file di partenza non porta id, tag ne' date di aggiunta.
  ensureSchema();

  // [PERF] Prima qui c'era showDetailsCache.clear(). Con l'ospite che ritrova
  // ~150 serie, svuotare la cache vorrebbe dire una fetch TMDB per ognuna subito
  // dopo il Reset. pruneDetailsCache toglie solo i dettagli delle serie che non
  // ci sono piu': con la libreria vuota di un account il risultato e' identico
  // a prima, con quella dell'ospite si evitano centinaia di richieste inutili.
  pruneDetailsCache();

  if (data.length) saveData();
  if (isGuest && pendingSeedId) { markSeedApplied(pendingSeedId); pendingSeedId = null; }
  await render();
};

document.getElementById('printListBtn').onclick = printList;
document.getElementById('statsBtn').onclick      = showStatistics;
document.getElementById('resetBtn').onclick      = resetData;
document.getElementById('importFileInput').onchange = (e) => { if(e.target.files[0]) importFromFile(e.target.files[0]); e.target.value = ''; };

// ==================== MENU AZIONI DELLA BARRA ====================
// Un solo ⋮, subito a destra dello switch griglia/lista. Su schermi larghi
// raccoglie le cinque azioni meno frequenti; sotto i 768px la barra nasconde
// anche Stampa, Statistiche e Reset, che quindi finiscono qui in cima. Prima
// erano due menu distinti (barra desktop + FAB mobile) con handler duplicati.
const COMPACT_BAR = '(max-width: 768px)';
const buildActionsMenuItems = () => {
  const items = [];
  if (window.matchMedia(COMPACT_BAR).matches) {
    items.push(
      { icon: 'fa-print',      label: 'Stampa lista', onSelect: printList },
      { icon: 'fa-chart-bar',  label: 'Statistiche',  onSelect: showStatistics },
      { icon: 'fa-redo',       label: 'Reset',        onSelect: resetData },
      { type: 'separator' },
    );
  }
  items.push(
    // Il form "nuova categoria" e' nel pannello Categorie, che su desktop si
    // apre sfiorando il bordo sinistro: non e' un gesto che si scopre da soli.
    // Questa voce ce lo porta e mette il cursore nel campo.
    { icon: 'fa-folder-plus',  label: 'Nuova categoria', onSelect: () => {
      openSideNav();
      const field = document.getElementById('newCategoryName');
      if (field) setTimeout(() => field.focus(), 320); // dopo la transizione del pannello
    } },
    { type: 'separator' },
    { icon: 'fa-share-nodes',  label: 'Condividi lista', onSelect: shareList },
    { icon: 'fa-check-double', label: bulkMode ? 'Esci dalla selezione' : 'Seleziona più serie', onSelect: toggleBulkMode },
    { type: 'separator' },
    { icon: 'fa-download',     label: 'Esporta backup', onSelect: exportToFile },
    { icon: 'fa-upload',       label: 'Importa backup', onSelect: () => document.getElementById('importFileInput').click() },
  );
  const notif = notificationMenuState();
  if (notif) items.push({ type: 'separator' }, notif);
  return items;
};
const actionsMenuBtn = document.getElementById('actionsMenuBtn');
actionsMenuBtn.onclick = () => openFloatingMenu(actionsMenuBtn, buildActionsMenuItems());

document.getElementById('addCategoryForm').onsubmit = async (e) => {
  e.preventDefault();
  const name = document.getElementById('newCategoryName').value.trim();
  if (!name) return;
  if (data.some(c => c.name.toLowerCase() === name.toLowerCase())) {
    showToast(`La categoria "${name}" esiste già.`);
    return;
  }
  data.push({ id: generateId(), name, type: categoryType(name), shows: [] });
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
  // Il timbro si prende adesso, a normalizzazione finita: e' lo stato che
  // l'avvio successivo trovera' in localStorage se l'ospite non tocca nulla.
  if (pendingSeedId) { markSeedApplied(pendingSeedId); pendingSeedId = null; }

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
  await render();
  // [v17] Da qui in poi niente blocca piu' lo schermo: sincronizzazione, vetrina
  // e dettagli TMDB arrivano in background e ridisegnano solo se cambia qualcosa.
  if (!sdkAtBoot) {
    loadFirebaseSdk().then(() => { initFirebase(); setupAuth(); });
  }
  // Non blocca il primo disegno: la vetrina aggiornata arriva un attimo dopo.
  refreshGuestSeedIfPristine().then((changed) => { if (changed) render(); }).catch(() => {});
  refreshStaleDetails({ force: true }).catch(() => {});
  setupBackgroundRefresh();
  // [v18] Tocco su una notifica con l'app chiusa: l'app si apre con ?tvn=...
  // (segna l'episodio, apre la scheda o porta alla sezione giusta).
  const fromNotification = consumeNotifyUrl();
  if (fromNotification) handleNotifyAction(fromNotification);
  requestNotifyCheck(); // eventuali dati mancanti arrivano poco dopo in background e la richiamano di nuovo
})();
