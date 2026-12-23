// Smoke test di TVTRACKER. Richiede jsdom: npm install
//   node tests/run.js
//
// Copre due famiglie di controlli:
//   1. Statici: si legge il sorgente e si verifica che certe cose ci siano (o
//      NON ci siano piu'). Servono a impedire il ritorno dei bug gia' corretti.
//   2. Comportamentali: si carica app.js in jsdom con un finto Firebase e si
//      guarda cosa fa davvero al cambio di identita'.
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

let pass = 0, fail = 0;
const results = [];
const check = (name, cond, detail = '') => {
  if (cond) { pass++; results.push(`  ok   ${name}`); }
  else { fail++; results.push(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`); }
};
const group = (name) => results.push(`\n${name}`);

const appJs = read('app.js');
const css = read('styles.css');
const html = read('index.html');
const rules = read('firestore.rules');
const sw = read('sw.js');
const gitignore = read('.gitignore');

const SEED_PATH = path.join(ROOT, 'data/Samuele-data.json');
const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { return null; } };
const SEED_JSON = readJson(SEED_PATH);
const DEFAULT_JSON = readJson(path.join(ROOT, 'data/default-data.json'));

// ============================================================
// [v20] I file devono essere interi. Il caricamento manuale della v19 ha
// troncato app.js, styles.css e questo file a ~100 KB: app.js non partiva e il
// CSS perdeva la regola che nasconde il banner "Sei offline". Va controllato
// per primo, prima di qualunque test che darebbe errori meno chiari.
group('0. File interi (nessun troncamento)');
// ============================================================
{
  const vm = require('vm');
  for (const f of ['app.js', 'notify-core.js', 'sw.js']) {
    let err = '';
    try { new vm.Script(read(f), { filename: f }); } catch (e) { err = e.message; }
    check(`${f} si compila`, !err, err ? `${err} — file troncato o rotto?` : '');
  }
  // Graffe del CSS bilanciate, senza contare commenti e stringhe.
  const bare = css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""');
  let depth = 0, neg = false;
  for (const ch of bare) { if (ch === '{') depth++; else if (ch === '}' && --depth < 0) neg = true; }
  check('styles.css ha le graffe bilanciate', depth === 0 && !neg, `profondita' finale ${depth}`);
  check('styles.css arriva fino in fondo', /\}\s*$/.test(bare));
  // [v20] I file statici sono cache-first nel service worker: l'URL deve
  // cambiare a ogni VERSION, o il telefono usa la copia vecchia.
  const swVersion = (sw.match(/const VERSION = 'v(\d+)'/) || [])[1];
  const assetVersions = ['styles.css', 'notify-core.js', 'app.js']
    .map(f => (html.match(new RegExp(`(?:href|src)="${f.replace('.', '\\.')}\\?v=(\\d+)"`)) || [])[1]);
  check('styles.css, notify-core.js e app.js hanno ?v= uguale alla VERSION di sw.js',
    swVersion && assetVersions.every(v => v === swVersion),
    `sw.js v${swVersion}, index.html: ${assetVersions.map(v => v ?? 'mancante').join(' / ')} — aggiorna i ?v= in index.html`);
  check('il banner offline e\' nascosto anche senza CSS',
    /<div class="offline-banner" id="offlineBanner"[^>]*\shidden[\s>]/.test(html)
    && /\.offline-banner \{\s*display: none/.test(css)
    && /banner\.hidden = navigator\.onLine/.test(appJs));
}

// ============================================================
group('1. Identita\' e ambito dei dati');
// ============================================================
check('LEGACY_SHARED_SYNC rimosso', !appJs.includes('LEGACY_SHARED_SYNC'));
check('legacyDocRefs rimosso', !appJs.includes('legacyDocRefs'));
// Deve sparire la collezione di PRIMO livello db.collection('tvtracker').
// users/{uid}.collection('tvtracker') e' un'altra cosa: e' il ramo personale.
check('nessun riferimento alla collezione condivisa di primo livello',
  !/(?<!doc\(uid\)\.)(?<!\.doc\(user\.uid\)\.)\bdb\.collection\(['"]tvtracker['"]\)/.test(appJs)
  && !/firestoreDb\.collection\(['"]tvtracker['"]\)/.test(appJs));
check('scopedKey definita', /const scopedKey = /.test(appJs));
check('applyScope definita', /const applyScope = /.test(appJs));
check('applyScope azzera il timestamp leggendolo dallo scomparto',
  /applyScope[\s\S]{0,1400}?localDataTimestamp = parseInt\(localStorage\.getItem\(scopedKey\('data-ts'\)\)/.test(appJs));
check('migrazione delle chiavi non namespaced presente', /const migrateLegacyStorage = /.test(appJs));
check('migrateLegacyStorage chiamata all\'avvio prima di ogni lettura',
  appJs.indexOf('migrateLegacyStorage();') < appJs.indexOf('loadRatings();\n  loadWatchData();'));
check('nessuna scrittura sulle vecchie chiavi globali',
  !/localStorage\.setItem\('tvtracker-(data|ratings|watchdata)/.test(appJs));
check('la lista pubblica non viene piu\' letta', !appJs.includes('loadPublicList'));
check('isPublicView rimosso', !appJs.includes('isPublicView'));

// ============================================================
group('2. Sincronizzazione');
// ============================================================
check('ratings ha un timestamp', /ratingsTimestamp/.test(appJs));
check('watchdata ha un timestamp', /watchTimestamp/.test(appJs));
check('listener ratings con guardia temporale',
  /listenToRatings[\s\S]{0,600}?remoteTs < ratingsTimestamp/.test(appJs));
check('listener watchdata con guardia temporale',
  /listenToWatchData[\s\S]{0,600}?remoteTs < watchTimestamp/.test(appJs));
check('ratings scrive il campo ts', /ratingsDocRef\.set\(\{ data: ratingsData, ts: ratingsTimestamp/.test(appJs));
check('watchdata scrive il campo ts', /watchDataDocRef\.set\(\{ data: watchData, ts: watchTimestamp/.test(appJs));
check('il timestamp non si alza applicando dati remoti',
  /if \(!applyingRemoteRatings\) ratingsTimestamp = Date\.now\(\)/.test(appJs));
check('createEmptyUserDocs inizializza tutti e tre i ts',
  /ratingsDocRef\.set\(\{ data: \{\}, ts, updatedAt/.test(appJs));

// ============================================================
group('3. Autenticazione');
// ============================================================
check('fallback a redirect per il popup bloccato', /signInWithRedirect/.test(appJs));
check('link con redirect per l\'account anonimo', /linkWithRedirect/.test(appJs));
check('getRedirectResult raccolto all\'avvio', /getRedirectResult/.test(appJs));
check('credential-already-in-use avvisa invece di procedere in silenzio',
  /credential-already-in-use[\s\S]{0,900}?confirmDialog/.test(appJs));
check('eliminazione account presente', /authDeleteBtn/.test(appJs) && /currentUser\.delete\(\)/.test(appJs));
check('requires-recent-login gestito', /requires-recent-login/.test(appJs));
check('account-exists-with-different-credential tradotto',
  /account-exists-with-different-credential/.test(appJs));
check('too-many-requests tradotto', /too-many-requests/.test(appJs));
check('badge esplicito per lo stato ospite', /Solo questo dispositivo/.test(appJs));

// ============================================================
group('4. Regole Firestore');
// ============================================================
check('nessun match sulla collezione condivisa', !/match \/tvtracker\/\{/.test(rules));
check('nessuna scrittura non autenticata',
  !/allow create, update: if docId in/.test(rules));
check('delete consentito solo al proprietario',
  /allow delete: if request\.auth != null && request\.auth\.uid == userId/.test(rules));
check('scrittura vincolata alle tre chiavi', /hasOnly\(\['data', 'ts', 'updatedAt'\]\)/.test(rules));
check('chiusura generale presente', /match \/\{document=\*\*\}[\s\S]{0,80}allow read, write: if false/.test(rules));

// ============================================================
group('5. Ricerca unificata');
// ============================================================
check('un solo campo di ricerca nell\'HTML',
  (html.match(/id="searchInput"/g) || []).length === 1 && !html.includes('globalSearchInput'));
check('vecchia barra TMDB rimossa dall\'HTML', !html.includes('global-search-wrap'));
check('nessun riferimento residuo in app.js', !/globalSearch(Input|Dropdown|Wrap)/.test(appJs));
check('il dropdown esiste nell\'HTML', html.includes('id="searchDropdown"'));
check('i suggerimenti partono da 3 caratteri', /q\.length < 3/.test(appJs));
check('le serie gia\' in libreria sono escluse dai suggerimenti',
  /filter\(r => !owned\(r\)\)/.test(appJs));
check('debounce sulle chiamate TMDB', /setTimeout\(\(\) => runTmdbSuggestions\(q\), 400\)/.test(appJs));
check('richiesta precedente annullata', /tmdbSuggestController\.abort\(\)/.test(appJs));
check('CSS del dropdown presente', css.includes('.search-dropdown-item'));

// ============================================================
group('6. Design system');
// ============================================================
check('scala tipografica definita', /--fs-2xs:/.test(css) && /--fs-3xl:/.test(css));
check('scala in rem, non px', /--fs-md:\s*0\.875rem/.test(css));
check('scala degli spazi definita', /--space-1:/.test(css) && /--space-8:/.test(css));
check('scala dei raggi definita', /--radius-xs:/.test(css));
check('--accent-rgb definito', /--accent-rgb:\s*224, 50, 60/.test(css));
check('--gold-rgb definito', /--gold-rgb:\s*212, 175, 55/.test(css));

const rootEnd = css.indexOf('}\n* { box-sizing');
const cssBody = css.slice(rootEnd);
const hardAccent = (cssBody.match(/rgba\(224\s*,\s*50\s*,\s*60/g) || []).length;
const hardGold = (cssBody.match(/rgba\(212\s*,\s*175\s*,\s*55/g) || []).length;
check('nessun accento rgba scritto a mano fuori da :root', hardAccent === 0, `trovati ${hardAccent}`);
check('nessun oro rgba scritto a mano fuori da :root', hardGold === 0, `trovati ${hardGold}`);

const halfPx = (css.match(/font-size:\s*\d+\.5px/g) || []).length;
check('nessun font-size a mezzo pixel', halfPx === 0, `trovati ${halfPx}`);

const pxSizes = (cssBody.match(/font-size:\s*\d+px/g) || []).length;
check('quasi nessun font-size in px residuo', pxSizes <= 5, `trovati ${pxSizes}`);

check('transizione non piu\' su "all"', !/--transition:\s*all /.test(css));
check('token di testo dorato definito', /--gold-text:/.test(css));

// ============================================================
group('7. Layout e accessibilita\'');
// ============================================================
check('nessuna barra sticky', !/is-stuck|is-compact/.test(css) && !/setupStickyBar/.test(appJs));
check('intestazioni di categoria non sticky',
  !/\.category-header\s*\{[\s\S]{0,200}position: sticky/.test(css));
check('nessun backdrop-filter aggiunto alla barra',
  !/\.top-bar[^{]*\{[^}]*backdrop-filter/.test(css));
check('legenda voti rimossa',
  !/rating-legend/.test(css) && !/ratingLegend/.test(html) && !/setupRatingLegend/.test(appJs));
check('nessun pannello figlio della barra (ha overflow:hidden)',
  !/legend-pop-wrap/.test(css));
check('le due modali statiche passano da registerModal',
  /\['authModal', 'compareModal'\][\s\S]{0,200}registerModal/.test(appJs));
check('nessuno stile inline residuo nella modale account',
  !/id="authGuest"[\s\S]{0,200}style=/.test(html));
check('input a 16px per non far zoomare iOS',
  /\.search-input\s*\{[\s\S]{0,400}font-size: var\(--fs-lg\)/.test(css));
check('prefers-reduced-motion ancora rispettato', /@media \(prefers-reduced-motion: reduce\)/.test(css));
check('combobox annunciato', /role="combobox"/.test(html));

// ============================================================
group('7b. Temi: tutti scuri (v25)');
// ============================================================
// [v25] Fino alla v24 qui si controllava che di temi non ce ne fosse nessuno:
// il tema chiaro era stato tolto per contrasti fino a 1,44:1. Ora ci sono i
// temi delle serie, e la decisione che resta da proteggere e' quella: niente
// tema chiaro, ogni tema e' scuro e passa AA (vedi 9i).
const THEME_DIR = path.join(ROOT, 'themes');
const themeFiles = fs.existsSync(THEME_DIR) ? fs.readdirSync(THEME_DIR).filter(f => f.endsWith('.css')) : [];
const themeCss = Object.fromEntries(themeFiles.map(f => [f.replace(/\.css$/, ''), read(`themes/${f}`)]));
check('nessun tema chiaro', ![css, ...Object.values(themeCss)].some(t => /\[data-theme="light"\]/.test(t)));
check('styles.css non nomina nessun tema: il Noir sono i token di :root', !/\[data-theme=/.test(css));
check('THEME_KEY rimosso', !/THEME_KEY/.test(appJs));
check('nessuno script che segue il chiaro/scuro di sistema', !/prefers-color-scheme/.test(html));
check('color-scheme dichiarato solo dark', /content="dark"/.test(html));
check('ogni tema dichiara color-scheme: dark',
  themeFiles.length > 0 && Object.values(themeCss).every(t => /color-scheme:\s*dark/.test(t)));
check('theme-color unico', (html.match(/<meta name="theme-color"/g) || []).length === 1);
check('i token di superficie restano', /--panel:/.test(css) && /--pop:/.test(css) && /--surface:/.test(css));

// ============================================================
group('8. Struttura del progetto');
// ============================================================
check('la Cloud Function sta in functions/', fs.existsSync(path.join(ROOT, 'functions/index.js')));
check('non c\'e\' piu\' un index.js alla radice', !fs.existsSync(path.join(ROOT, 'index.js')));
// [CAMBIO v13] Prima qui si controllava che data/Samuele-data.json NON ci
// fosse. Ora e' il contrario: e' la libreria di partenza dello scomparto
// ospite, l'app la scarica a runtime e senza di lei il Reset da ospite non ha
// niente da ripristinare. Resta pero' un file PUBBLICO: puo' contenere titoli e
// avanzamento, non voti ne' diario.
check('la libreria di partenza dell\'ospite esiste', fs.existsSync(SEED_PATH));
check('default-data.json conservato', fs.existsSync(path.join(ROOT, 'data/default-data.json')));
check('default-data.json non contiene serie',
  DEFAULT_JSON !== null && Array.isArray(DEFAULT_JSON)
  && DEFAULT_JSON.every(c => Array.isArray(c.shows) && c.shows.length === 0),
  'le categorie predefinite devono essere vuote: e\' il punto di partenza dei nuovi account');
check('la libreria di partenza e\' un backup valido',
  SEED_JSON !== null && Array.isArray(SEED_JSON.data) && SEED_JSON.data.length > 0
  && SEED_JSON.data.every(c => c && typeof c.name === 'string' && Array.isArray(c.shows)));
// [CAMBIO v16] Decisione del proprietario: Samuele-data.json e' la vetrina
// pubblica e contiene anche voti e diario (e' un backup completo). La regola
// che conta resta l'altra: un account non riceve MAI niente da questo file.
// Qui si verifica che, se voti e diario ci sono, siano nel formato giusto.
check('la vetrina, se ha voti, li ha nel formato dell\'app',
  SEED_JSON !== null
  && Object.values(SEED_JSON.ratings || {}).every(r => r && (typeof r.average === 'number' || typeof r.seasons === 'object')),
  'ogni voce dei voti deve avere average o seasons');
check('le serie di Samuele entrano solo nello scomparto creator',
  /const refreshCreatorLibrary = async \(\) => \{\s*\n\s*if \(!isCreatorView\(\)/.test(appJs)
  && (appJs.match(/fetchLibraryFile\(CREATOR_DATA_URL\)/g) || []).length === 1);
check('la libreria di partenza e\' versionata (.gitignore)',
  /^!data\/Samuele-data\.json$/m.test(gitignore),
  'senza l\'eccezione il file non viene pubblicato e le serie di Samuele non si vedono');
check('.gitignore presente', fs.existsSync(path.join(ROOT, '.gitignore')));
check('package.json presente', fs.existsSync(path.join(ROOT, 'package.json')));
check('VERSION del service worker incrementata', /const VERSION = 'v36'/.test(sw));
// [v16] Caricando dall'interfaccia web di GitHub le cartelle si perdono: run.js
// e index.js erano finiti alla radice e npm test non partiva piu'.
check('i test stanno in tests/', fs.existsSync(path.join(ROOT, 'tests/run.js')) && !fs.existsSync(path.join(ROOT, 'run.js')));
check('niente .gitignore doppione senza punto', !fs.existsSync(path.join(ROOT, 'gitignore')));
check('nessun file .patch pubblicato', !fs.readdirSync(ROOT).some(f => f.endsWith('.patch')));

// ============================================================
group('8b. Conformita\' legale e accessibilita\'');

const privacy = read('privacy.html');
const cookie  = read('cookie.html');
const termini = read('termini.html');

check('le tre pagine legali esistono',
  ['privacy.html', 'cookie.html', 'termini.html', 'legal.css', 'LICENSE']
    .every(f => fs.existsSync(path.join(ROOT, f))));

// I termini d'uso delle API di TMDB impongono questa frase in modo visibile.
// Se sparisce, il progetto viola la licenza che gli permette di esistere.
const TMDB_NOTICE = /non\s+e'\s+approvato\s+ne'\s+certificato\s+da\s+TMDB/;
check('attribuzione TMDB nel piede di pagina dell\'app', TMDB_NOTICE.test(html));
check('attribuzione TMDB nelle pagine legali',
  [privacy, cookie, termini].every(p => TMDB_NOTICE.test(p)));

check('il piede di pagina rimanda alle tre pagine legali',
  ['privacy.html', 'cookie.html', 'termini.html'].every(f => html.includes(`href="${f}"`)));

// Le pagine legali non devono dipendere da app.js: vanno lette anche a
// JavaScript spento o se l'app va in errore.
check('le pagine legali non caricano app.js',
  ![privacy, cookie, termini].some(p => p.includes('app.js')));

// I segnaposto del titolare vanno sostituiti prima della pubblicazione:
// un'informativa senza contatti impedisce di esercitare i diritti GDPR.
const placeholders = /\[NOME E COGNOME\]|\[INDIRIZZO EMAIL\]/;
check('PROMEMORIA: segnaposto del titolare sostituiti',
  !placeholders.test(privacy) && !placeholders.test(termini),
  'sostituisci [NOME E COGNOME] e [INDIRIZZO EMAIL] in privacy.html e termini.html');

// Guardia sul contrasto. --accent (#e0323c) da' 4.42:1 sul fondo scuro, sotto
// la soglia AA di 4.5:1 per il testo normale: come colore di TESTO va usato
// --accent-text. Su bordi e sfondi --accent resta legittimo (soglia 3:1).
const bareAccentText = css.match(/(^|[;{\s])color: var\(--accent\)/gm) || [];
check('nessun testo usa --accent al posto di --accent-text',
  bareAccentText.length === 0,
  `${bareAccentText.length} dichiarazioni da convertire`);

check('--accent-text supera il contrasto AA', /--accent-text:\s*#ff6b73/.test(css));

// Una modale senza role="dialog" viene annunciata come un div qualsiasi.
check('le modali statiche dichiarano role="dialog"',
  (html.match(/role="dialog"/g) || []).length >= 2 &&
  (html.match(/aria-modal="true"/g) || []).length >= 2);

// L'anello del voto apre un pannello al click: deve essere raggiungibile con
// Tab e attivabile con Invio/Spazio, non solo col mouse.
check('l\'anello del voto e\' attivabile da tastiera',
  /rating-ring \$\{tier\}" role="button" tabindex="0"/.test(appJs) &&
  /\.rating-ring'\)\.onkeydown/.test(appJs));

check('indicatore di focus visibile definito', /:focus-visible\s*\{[^}]*outline:/.test(css));
check('rispetto di prefers-reduced-motion', /prefers-reduced-motion:\s*reduce/.test(css));

// Nessuno strumento di analisi: e' cio' che permette di non avere il banner
// dei cookie. Se rientra, la cookie policy diventa falsa.
check('nessuno strumento di analisi o tracciamento',
  !/gtag\(|googletagmanager|google-analytics|plausible\.io|matomo|hotjar|clarity\.ms|fbq\(/i
    .test(html + appJs + sw));

// Un iframe di YouTube imposta cookie di terze parti all'apertura di ogni
// scheda: il trailer deve restare un link.
check('nessun iframe di YouTube incorporato',
  !/<iframe[^>]*youtube/i.test(appJs + html));

// ============================================================
group('8c. Libreria di partenza: ospite vs account');
// ============================================================
// La regola in una riga: ospite e account partono vuoti, le serie di Samuele
// stanno in uno scomparto loro e non si modificano. Se la distinzione si perde
// si torna al bug della v9 (la lista di qualcuno dentro l'account di un altro).
check('le due librerie di partenza hanno costanti distinte',
  /const DEFAULT_DATA_URL = '\.\/data\/default-data\.json'/.test(appJs)
  && /const CREATOR_DATA_URL = '\.\/data\/Samuele-data\.json'/.test(appJs));
check('il percorso delle serie di Samuele compare solo in refreshCreatorLibrary',
  (appJs.match(/CREATOR_DATA_URL/g) || []).length === 2);
check('cambio di scomparto durante la fetch: non si scrive nulla',
  /fetchLibraryFile\(CREATOR_DATA_URL\);[\s\S]{0,200}if \(!isCreatorView\(\)\) return false;/.test(appJs));
for (const fn of ['saveData', 'saveRatings', 'saveWatchData']) {
  check(`${fn} rifiuta le modifiche alle serie di Samuele`,
    new RegExp(`const ${fn} = async \\(\\) => \\{\\s*\\n\\s*if \\(isCreatorView\\(\\)\\) \\{ rejectCreatorEdit\\(\\);`).test(appJs));
}
check('un account nuovo parte dalla struttura vuota',
  /createEmptyUserDocs[\s\S]{0,1600}loadEmptyLibrary\(\)/.test(appJs)
  && !/createEmptyUserDocs[\s\S]{0,1600}CREATOR_DATA_URL/.test(appJs),
  'createEmptyUserDocs non deve vedere le serie di Samuele');
check('il Reset svuota, e nelle serie di Samuele non compare',
  /const resetData = async[\s\S]{0,900}data = await loadEmptyLibrary\(\);\s*\n[\s\S]{0,120}ensureSchema\(\);/.test(appJs)
  && /if \(!readOnly\) items\.push\([^\n]*Reset: svuota/.test(appJs));
check('il Reset non svuota piu\' la cache dei dettagli TMDB',
  !/showDetailsCache\.clear\(\);/.test(appJs) && /pruneDetailsCache\(\);\n/.test(appJs),
  'con ~150 serie ripristinate sarebbero altrettante fetch TMDB immediate');
check('il service worker tratta tutta la cartella data/ come rete-prima',
  /const isDataFile = /.test(sw) && /isDataFile\(url\)/.test(sw)
  && !/endsWith\('default-data\.json'\)/.test(sw));
check('il fallback offline ignora la query string',
  /caches\.match\(req, \{ ignoreSearch: true \}\)/.test(sw),
  'la fetch aggiunge ?t=<ora>: senza ignoreSearch la copia in cache non si trova mai');

// ============================================================
group('9. Convenzioni del progetto (README)');
// ============================================================
check('il backup esporta ancora i tre store',
  /version: EXPORT_VERSION[\s\S]{0,400}data[\s\S]{0,200}ratings[\s\S]{0,200}watch/.test(appJs));
check('ensureSchema non ri-chiavia voti e diario',
  !/ratingsData\[.*generateId/.test(appJs));
check('i menu passano da openFloatingMenu', /openFloatingMenu\(anchorEl, items/.test(appJs));
check('escapeHtml usato nel dropdown dei suggerimenti',
  /search-dropdown-item[\s\S]{0,400}escapeHtml/.test(appJs));

// Le due famiglie che fino alla v14 non avevano alcun token: il blu delle
// prossime uscite e il viola dei consigli.
//
// [v15] Non basta piu' che i token esistano: devono restare NEUTRI. Si vedevano
// sette tinte su una schermata sola (rosso, oro, azzurro, viola e i quattro
// colori degli anelli voto) e il rosso del marchio non era piu' distinguibile
// dal resto. Il test lega la decisione, non il valore: se qualcuno rimette una
// tinta satura in --info o --rec, qui si accorge del perche' era stata tolta.
check('--info definito', /--info:\s*#[0-9a-f]{6}/i.test(css));
check('--rec definito', /--rec:\s*#[0-9a-f]{6}/i.test(css));

const neutrality = (token) => {
  const m = css.match(new RegExp(`--${token}:\\s*#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})`, 'i'));
  if (!m) return 255;
  const [r, g, b] = m.slice(1).map(h => parseInt(h, 16));
  return Math.max(r, g, b) - Math.min(r, g, b);
};
check('la famiglia "informazione" e\' neutra', neutrality('info') <= 28,
  `scarto R/G/B di ${neutrality('info')}: oltre 28 torna a leggersi come una tinta`);
check('la famiglia "consigli" e\' neutra', neutrality('rec') <= 28,
  `scarto R/G/B di ${neutrality('rec')}: oltre 28 torna a leggersi come una tinta`);

// Una sola filettatura in cima: era su .top-bar, .legends-section,
// .upcoming-section, .recs-section e .stat-card.
// La firma e' precisa: pseudo-elemento ancorato ai tre lati alti e alto 2-3px.
// Non basta contare i ::before, che servono anche a pallini ed elenchi.
const topRules = (css.match(/::before \{[^}]*top: 0; left: 0; right: 0;[^}]*height: [23]px/g) || []).length;
check('una sola riga-gradiente in cima ai pannelli', topRules === 1, `trovate ${topRules}`);

// L'oro con alpha come colore del TESTO non passa AA a 10-12px: il caso
// peggiore stava a 2,40:1. Sui bordi e sugli sfondi l'alpha resta legittima.
const goldAlphaText = (css.match(/[;{ ]color:\s*rgba\(var\(--gold-rgb\)/g) || []).length;
check('nessun testo dorato con alpha al posto di --gold-text',
  goldAlphaText === 0, `${goldAlphaText} dichiarazioni da convertire`);
check('--gold-text-soft usato davvero',
  (css.match(/var\(--gold-text-soft\)/g) || []).length >= 3);

check('--on-accent definito', /--on-accent:\s*#ffffff/.test(css));
check('--fs-4xl definito per il wordmark', /--fs-4xl:/.test(css));

const hardInfo = (cssBody.match(/#7fd4ff|#40a9ff|rgba\(64\s*,\s*169\s*,\s*255/g) || []).length;
const hardRec  = (cssBody.match(/#c98bdd|#e5c5f0|rgba\(155\s*,\s*89\s*,\s*182/g) || []).length;
const hardGreen = (cssBody.match(/rgba\(46\s*,\s*204\s*,\s*113/g) || []).length;
check('nessun blu delle uscite scritto a mano fuori da :root', hardInfo === 0, `trovati ${hardInfo}`);
check('nessun viola dei consigli scritto a mano fuori da :root', hardRec === 0, `trovati ${hardRec}`);
check('nessun verde rgba scritto a mano fuori da :root', hardGreen === 0, `trovati ${hardGreen}`);

// I colori non devono rientrare dalla finestra: app.js genera HTML, e uno
// style="color:..." inline scavalca i token senza che il foglio se ne accorga.
// Le righe con win.document.write sono escluse a ragion veduta: scrivono in una
// finestra NUOVA, che non carica styles.css — li' var(--...) non risolverebbe
// nulla e il <pre> uscirebbe con i colori di default del browser.
const appJsInDocument = appJs
  .split('\n')
  .filter(l => !l.includes('win.document.write'))
  .join('\n');
const inlineColor = (appJsInDocument.match(/style="[^"]*color:\s*(#|rgba?\()/g) || []).length;
check('nessun colore inline nei template di app.js', inlineColor === 0, `trovati ${inlineColor}`);

// L'immagine di condivisione e' un canvas: non capisce var(), quindi il valore
// va risolto — ma leggendolo dal foglio, non ricopiandolo.
check('i colori del canvas si leggono dai token', /const cssVar = /.test(appJs)
  && /cssVar\('--accent'/.test(appJs));
check('nessun esadecimale ricopiato nel canvas di condivisione',
  !/ctx\.fillStyle = '#/.test(appJs));

// ============================================================
group('9b. Gerarchia e semantica (v15)');
// ============================================================
check('la barra e\' un <header>', /<header class="top-bar">/.test(html));
check('il wordmark e\' un <h1>', /<h1 class="logo">/.test(html) && !/<div class="logo">/.test(html));
check('il contenuto sta in un <main>', /<main>[\s\S]*id="categoriesContainer"[\s\S]*<\/main>/.test(html));
check('skip link verso la libreria', /class="skip-link" href="#categoriesContainer"/.test(html));
check('sottotitolo informativo, riempito dal codice',
  /id="librarySubtitle"/.test(html) && /const updateLibrarySubtitle = /.test(appJs)
  && !/drag &amp; drop\s*<\/div>/.test(html));
check('il form "nuova categoria" non e\' piu\' nella barra',
  html.indexOf('id="addCategoryForm"') > html.indexOf('</header>'));
check('il form "nuova categoria" sta nel pannello Categorie',
  /id="sideNavPanel"[\s\S]*id="addCategoryForm"/.test(html));
check('il menu ⋮ porta al form della categoria', /label: 'Nuova categoria'/.test(appJs));
check('intestazione di categoria = <h2><button aria-expanded>',
  /document\.createElement\('h2'\)/.test(appJs)
  && /class="category-toggle" aria-expanded="\$\{!isCollapsed\}" aria-controls=/.test(appJs)
  && /toggleBtn\.setAttribute\('aria-expanded'/.test(appJs));
check('nessun listener di click sul div dell\'intestazione',
  !/headerDiv\.addEventListener\('click'/.test(appJs));
check('.sr-only ha un uso reale', /class="sr-only"/.test(appJs));
check('sezioni con nome accessibile',
  /<section class="legends-section"[^>]*aria-labelledby="legendsTitle"/.test(appJs)
  && /<section class="upcoming-section"[^>]*aria-labelledby="upcomingTitle"/.test(appJs)
  && (appJs.match(/<section class="recs-section" aria-labelledby="recsTitle">/g) || []).length === 4);
check('le affordance solo-hover hanno un ripiego touch',
  /@media \(hover: none\) \{[^}]*\.category-actions \{ opacity: 1; \}[^}]*\.journal-entry-del \{ opacity: 1; \}/.test(css));
// Due per riga sotto i 480px c'era gia': qui si blocca, cosi' nessuno lo toglie
// credendolo un doppione del blocco 768 (che mette tre per riga).
check('due card per riga sotto i 480px',
  /@media \(max-width: 480px\) \{\s*\.shows-row \{ grid-template-columns: repeat\(2, 1fr\)/.test(css));
check('anello del voto ridotto dove le card sono tre per riga',
  /@media \(max-width: 768px\) \{[\s\S]*?\.rating-ring \{ width: 34px; height: 34px; \}/.test(css));
check('font di ripiego con size-adjust',
  /font-family: 'Sora Fallback';[\s\S]{0,160}size-adjust/.test(css)
  && /font-family: 'Unbounded Fallback';[\s\S]{0,160}size-adjust/.test(css)
  && /--font-body: 'Sora', 'Sora Fallback'/.test(css));
{
  const printFn = (appJs.match(/const printList = \(\) => \{[\s\S]*?\n\};/) || [''])[0];
  check('la stampa apre il dialogo e non e\' piu\' un <pre>',
    /win\.print\(\)/.test(printFn) && !/<pre/.test(printFn));
}
check('nessuna finestra di testo bianco su nero',
  !/background:#000;color:#fff/.test(appJs));
check('foglio @media print presente', /@media print \{/.test(css));

// La guardia del contrasto su --accent cercava "color: var(--accent)" con lo
// spazio: `.show-tag` scriveva "color:var(--accent)" e passava. Ora lo spazio
// e' facoltativo.
const bareAccentAny = css.match(/(^|[;{\s])color:\s*var\(--accent\)/gm) || [];
check('nessun testo usa --accent, con o senza spazio', bareAccentAny.length === 0,
  `${bareAccentAny.length} dichiarazioni da convertire`);

// Nessuna classe definita nel foglio senza un uso: erano 18.
{
  const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const defined = [...new Set((cssNoComments.match(/\.[a-zA-Z][\w-]*/g) || []).map(c => c.slice(1)))];
  const usedIn = appJs + html + read('legal.css');
  const dead = defined.filter(c => !new RegExp(`\\b${c}\\b`).test(usedIn));
  check('nessuna classe CSS morta', dead.length === 0, dead.join(', '));
}

// ============================================================
group('9c. Voto per stagione (struttura)');
// ============================================================
check('un solo punto di lettura del voto della serie',
  /const ratingOf = \(title\) => \{[\s\S]{0,120}typeof e\.average === 'number'/.test(appJs));
// Il bug che questa guardia previene: una voce con le sole stagioni ha
// `average` undefined, e doRender la leggeva con .toFixed() -> schermo bianco.
check('nessun .average letto direttamente da ratingsData[...]',
  !/ratingsData\[[^\]]+\]\??\.average/.test(appJs));
check('nessun conteggio dei voti che includa le voci solo-stagioni',
  !/Object\.keys\(ratingsData\)\.length/.test(appJs) && !/Object\.entries\(ratingsData\)/.test(appJs));
check('le stagioni vivono dentro ratingsData, non in un quarto store',
  /ratingsData\[title\] = \{ \.\.\.base, seasons: \{/.test(appJs)
  && !/seasonRatingsData|tvtracker:[^']*season/.test(appJs));
check('rivalutare la serie non cancella le stagioni',
  /const seasons = ratingsData\[title\]\?\.seasons;\s*\n\s*ratingsData\[title\] = seasons \? \{ \.\.\.scores, seasons \} : scores;/.test(appJs));
check('le stagioni si ordinano per numero, non come stringhe',
  /seasonRatingEntries[\s\S]{0,200}parseInt\(a\[0\], 10\) - parseInt\(b\[0\], 10\)/.test(appJs));
check('select dell\'ambito a 16px (niente zoom su iOS)',
  /\.rating-scope select \{[\s\S]{0,300}font-size: var\(--fs-lg\)/.test(css));

// ============================================================
group('9d. Statistiche (v16)');
// ============================================================
{
  const statsFn = (appJs.match(/const showStatistics = \(\) => \{[\s\S]*?\n\};/) || [''])[0];
  const statsRender = (appJs.match(/const renderStatisticsBody = [\s\S]*?\n\};/) || [''])[0];
  check('le statistiche non aspettano TMDB per aprirsi',
    statsFn && !/await prefetchDetails/.test(statsFn) && /prefetchDetails\(\)[\s\S]{0,120}paint\(\)/.test(statsFn));
  check('i filtri ridisegnano solo il corpo, non la modale',
    statsFn && !/modalContent\.innerHTML/.test(statsFn) && /body\.innerHTML = renderStatisticsBody/.test(statsFn));
  check('nessun layout inline nelle statistiche',
    statsRender && !/grid-template-columns|style="(?!(width|height|flex-grow):)/.test(statsRender + statsFn));
  check('il grafico mensile non legge addedAt',
    !/addedAt/.test((appJs.match(/const computeStatistics = [\s\S]*?\n\};/) || [''])[0]),
    'ensureSchema imposta addedAt a "adesso": il dato non dice quando la serie e\' stata aggiunta');
  check('le visioni si leggono da un solo punto',
    /const viewsOf = /.test(appJs) && !/parseFloat\(show\.progress\)/.test(appJs));
  check('niente piu\' "Visto: N volte" col numero grezzo', !/Visto: \$\{escapeHtml\(show\.progress\)\}/.test(appJs));
  check('griglie delle statistiche con minmax(0, 1fr)',
    /\.stx-grid \{[^}]*minmax\(0, 1fr\)/.test(css) && /\.stx-kpis \{[^}]*minmax\(0, 1fr\)/.test(css),
    'con 1fr semplice un titolo lungo allarga la colonna oltre la modale');
  check('le barre animate rispettano prefers-reduced-motion',
    /@media \(prefers-reduced-motion: reduce\) \{[^}]*\.stx-bar-fill/.test(css));
}
check('Prossime uscite scorre in orizzontale su telefono',
  /@media \(max-width: 768px\) \{[\s\S]*?\.upcoming-row \{[^}]*grid-auto-flow: column/.test(css));

// ============================================================
group('9d-bis. Statistiche: Osservatorio (v22)');
// ============================================================
{
  const block = (name) => (appJs.match(new RegExp(`const ${name} = [\\s\\S]*?\\n\\};`)) || [''])[0];
  const drawing = ['renderNucleus', 'renderRadar', 'renderScatter', 'renderDiary', 'statsKpi', 'statsBars', 'statsPillars', 'statsPlate', 'statsSection']
    .map(block).join('\n');
  check('i grafici sono SVG con attributi, senza layout inline',
    drawing.length > 2000 && !/grid-template-columns|style="(?!(width|height|flex-grow):)/.test(drawing));
  check('nessun colore scritto a mano nei grafici', !/(fill|stroke)="#|(fill|stroke)="rgb/.test(drawing),
    'i colori dei grafici passano dalle classi stx- e quindi dai token');
  check('il suggerimento a comparsa vive in <body>',
    /const statsTip = [\s\S]{0,400}document\.body\.appendChild\(el\)/.test(appJs)
    && /\.stx-tip \{[^}]*position: fixed/.test(css));
  check('chiudendo le statistiche il suggerimento sparisce',
    /modal\.remove = \(\) => \{ statsTip\.destroy\(\); removeModal\(\); \};/.test(appJs));
  check("l'ingresso animato avviene una volta sola",
    /class="stx-body is-entering"/.test(appJs) && /body\.classList\.remove\('is-entering'\)/.test(appJs)
    && /\.is-entering \.stx-orbit-wrap \{/.test(css));
  check('movimento ridotto: niente ingresso ne\' quadrante che ruota',
    /@media \(prefers-reduced-motion: reduce\) \{[^}]*\.stx-orbit-wrap[^}]*\.stx-bezel/.test(css));
  check('il quadrante ruota su un <div> a se\', non dentro l\'SVG con il filtro',
    /<div class="stx-bezel" aria-hidden="true"><\/div>/.test(appJs) && /\.stx-bezel \{[^}]*animation: stxSpin/.test(css));
  check('il Nucleo si usa da tastiera (frecce e Invio)',
    /class="stx-orbit-wrap" tabindex="0"/.test(appJs) && /e\.key === 'ArrowRight'/.test(appJs) && /e\.key === 'Enter'/.test(appJs));
  check('su touch il primo tocco legge e il secondo apre',
    (appJs.match(/lastPointer === 'touch' && /g) || []).length >= 2);
  check('Unbounded caricato con i pesi sottili',
    /font-family: 'Unbounded';[^}]*font-weight: 200 900/.test(css));
  check('fondo nero vero solo nelle statistiche', /--stx-void: #000000/.test(css)
    && (css.match(/var\(--stx-void\)/g) || []).length >= 1 && !/body \{[^}]*--stx-void/.test(css));
  check('testo degli SVG in rem, non in px', !/\.stx-(radar|sc)-[a-z]+ \{[^}]*font-size: \d+px/.test(css));
}


// ============================================================
group('9g. v23: libreria, font in locale, Vetrina (struttura)');
// ============================================================
{
  const exists = (f) => fs.existsSync(path.join(ROOT, f));
  check('il tipo di categoria si legge da un punto solo',
    /const categoryTypeOf = \(cat\) => \{/.test(appJs)
    && !/includes\('sto guardando'\)|includes\('da vedere'\)/.test(appJs.replace(/const CATEGORY_TYPE_RULES[\s\S]*?\];/, ''))
    && !/UNNUMBERED_CATS|EXCLUDED_CATEGORIES/.test(appJs),
    'nessun controllo sul nome fuori da CATEGORY_TYPE_RULES');
  check('un tipo scelto non viene ricalcolato dal nome',
    /if \(cat\.typeChosen && CATEGORY_TYPES\.includes\(cat\.type\)\) return cat\.type;/.test(appJs)
    && /const t = categoryTypeOf\(cat\);\s*\n\s*if \(cat\.type !== t\)/.test(appJs));
  check('ogni spunta ha la sua data (episodio e stagione)',
    /const markEpisode = [\s\S]{0,400}stampEpisode\(w, key, watched, localIsoDate\(\)\)/.test(appJs)
    && /const markSeason = [\s\S]{0,500}stampEpisode\(w, key, watched, today\)/.test(appJs));
  check('le date vivono in watchData, non in un quarto store',
    /w\.watchedAt = w\.watchedAt \|\| \{\}/.test(appJs) && !/scopedKey\('watched-?at'\)/i.test(appJs));
  check('Reset non sta piu\' nella barra', !/id="resetBtn"/.test(html) && /label: 'Reset: svuota/.test(appJs));
  check('Statistiche e\' il pulsante pieno della barra',
    /class="btn btn-primary bar-action"\s*\n\s*id="statsBtn"/.test(html) && /class="btn btn-secondary bar-action"\s*\n\s*id="printListBtn"/.test(html));
  check('il form "aggiungi a mano" parte chiuso dietro al suo pulsante',
    /class="add-show-toggle" aria-expanded="false" aria-controls=/.test(appJs) && /addForm\.hidden = !formOpen;/.test(appJs)
    && /\.add-show-form\[hidden\] \{ display: none; \}/.test(css));
  check('segnaposto sotto ogni locandina, mostrato se l\'immagine manca',
    /posterFallbackHtml\(show\.title\)/.test(appJs) && /img\.matches\?\.\('\.poster, \.legend-poster, \.resume-poster'\)\) img\.classList\.add\('is-missing'\)/.test(appJs)
    && /\.poster\.is-missing[^{]*\{ visibility: hidden; \}/.test(css));
  check('niente Google Fonts ne\' cdnjs nella pagina',
    !/fonts\.googleapis\.com|fonts\.gstatic\.com|cdnjs\.cloudflare\.com/.test(html));
  check('font e icone sono nel repo, con le licenze',
    ['fonts/sora-latin.woff2', 'fonts/unbounded-latin.woff2', 'fonts/OFL-Sora.txt', 'fonts/OFL-Unbounded.txt',
      'vendor/fontawesome/css/fontawesome.min.css', 'vendor/fontawesome/css/solid.min.css',
      'vendor/fontawesome/webfonts/fa-solid-900.woff2', 'vendor/fontawesome/LICENSE.txt'].every(exists));
  check('@font-face locali per Sora e Unbounded',
    /font-family: 'Sora';[^}]*src: url\(fonts\/sora-latin\.woff2\)/.test(css) && /font-family: 'Unbounded';[^}]*src: url\(fonts\/unbounded-latin\.woff2\)/.test(css));
  check('la cookie policy non elenca piu\' Google Fonts e cdnjs',
    !/fonts\.googleapis\.com|cdnjs\.cloudflare\.com/.test(read('cookie.html')));
  check('dieci schede nella Vetrina', (appJs.match(/^const VTR_PANELS = \[[\s\S]*?^\];/m)?.[0].match(/^  \{ id: '[a-z]+', +label: /gm) || []).length === 10);
  check('Videoteca: ogni tema ha i suoi ripiani', fs.readdirSync(path.join(ROOT, 'themes')).filter(f => f.endsWith('.css')).every(f =>
    ['wall', 'edge', 'board', 'board-dark', 'plate', 'plate-text'].every(k => read(`themes/${f}`).includes(`--shelf-${k}:`))));
  check('Videoteca: movimento ridotto', /prefers-reduced-motion: reduce\) \{[^@]*\.vtk-solid, \.vtk-fly, \.vtk-cube \{ animation: none !important; transition: none !important/.test(css));
  check('la Vetrina e\' un elenco di schede accessibile',
    /role="tablist" aria-label="Schede della Vetrina"/.test(appJs) && /role="tab" id="vtr-tab-\$\{p\.id\}"/.test(appJs)
    && /role="tabpanel"/.test(appJs) && /e\.key === 'ArrowDown' \|\| e\.key === 'ArrowRight'/.test(appJs));
  check('chiudendo la Vetrina si fermano gioco e suggerimento',
    /modal\.remove = \(\) => \{ if \(cleanup\) \{ try \{ cleanup\(\); \} catch \(e\) \{ \/\* niente \*\/ \} \} statsTip\.destroy\(\); removeModal\(\); \};/.test(appJs));
  check('il paese d\'origine entra nei dettagli TMDB', /origin_country: Array\.isArray\(details\.origin_country\)/.test(appJs));
  check('"Metti da parte" non scrive una data di fine nel diario',
    /const parkShow = [\s\S]*?\n\};/.test(appJs) && !/trackWatchTransition/.test((appJs.match(/const parkShow = [\s\S]*?\n\};/) || [''])[0]));
  check('i dati orfani si possono riprendere (Annulla)', /const forgetOrphans = [\s\S]{0,600}return async \(\) =>/.test(appJs));
}

// ============================================================
group('9h. v24: piattaforme e serie in piu\' categorie (struttura)');
// ============================================================
{
  check('le piattaforme arrivano con i dettagli, senza richieste in piu\'',
    /append_to_response=credits,videos,watch\/providers/.test(appJs)
    && /platforms: platformsFromProviders\(details\['watch\/providers'\]\?\.results\?\.IT\)/.test(appJs));
  check('contano solo abbonamento e gratis, non noleggio e acquisto',
    /const PLATFORM_OFFERS = \['flatrate', 'free', 'ads'\];/.test(appJs));
  check('le sei piattaforme richieste ci sono tutte, sempre in vista',
    ['Netflix', 'Disney\\+', 'Prime Video', 'Paramount\\+', 'HBO Max', 'NOW'].every(n => new RegExp(`label: '${n}',\\s+mark: '[^']+',\\s+match:[^\\n]*\\}`).test(appJs))
    && (appJs.match(/extra: true \}/g) || []).length === 3);
  check('una voce senza piattaforme si riscarica una volta',
    /if \(d && !Array\.isArray\(d\.platforms\)\) return true;/.test(appJs));
  check('un cambio di piattaforme fa ridisegnare',
    /d\.genre_ids, d\.platforms \|\| null,/.test(appJs));
  check('ricerca e piattaforme passano dallo stesso filtro',
    /const libraryFiltered = \(\) => !!searchQuery \|\| platformFilter\.size > 0;/.test(appJs)
    && /&& platformHit\(el\.dataset\.title\)/.test(appJs) && /const hit = !!found && platformHit\(title\);/.test(appJs));
  check('attribuzione JustWatch accanto al filtro', /Dati JustWatch/.test(appJs) && /dati JustWatch/.test(appJs));
  check('la riga delle piattaforme sta nella pagina e sparisce in stampa',
    /<div class="plat-bar" id="platformBar" hidden><\/div>/.test(html)
    && /@media print \{ \.plat-bar \{ display: none !important; \} \}/.test(css));
  check('loghi centrati che vanno a capo, da almeno 44px',
    /\.plat-row \{\s*display: flex; flex-wrap: wrap; justify-content: center;/.test(css) && [...css.matchAll(/--plat-size: (\d+)px/g)].every(m => Number(m[1]) >= 44)
    && /width: var\(--plat-size\); min-height: var\(--plat-size\)/.test(css));
  check('statistiche: le copie di una serie si raccolgono prima di contarle',
    /const librarySeries = \(/.test(appJs) && /const series = librarySeries\(\{ includeFuture, includeWatching \}\);/.test(appJs)
    && !/seenTitles/.test(appJs));
}
// ============================================================
group('9i. v25: temi ispirati alle serie (struttura e contrasto)');
// ============================================================
// Il registro dei temi e' un array di soli letterali: si legge com'e' scritto.
let THEMES_SRC = null;
try {
  const m = appJs.match(/const THEMES = (\[[\s\S]*?\n\]);/);
  THEMES_SRC = m ? new Function(`return ${m[1]}`)() : null;
} catch (e) { THEMES_SRC = null; }
check('registro THEMES leggibile', Array.isArray(THEMES_SRC) && THEMES_SRC.length >= 3);
const readyThemes = (THEMES_SRC || []).filter(t => t.ready);
check('il Noir e\' il primo tema e il ripiego', THEMES_SRC?.[0]?.id === 'noir' && /const THEME_DEFAULT = 'noir'/.test(appJs));
check('tutti e sette i temi delle serie sono pronti',
  ['dexter', 'himym', 'prison', 'rick', 'disincanto', 'twd', 'shield'].every(id => readyThemes.some(t => t.id === id)));
// Le anteprime del pannello sono screenshot veri del tema (WebP 640x360).
check('ogni tema pronto ha la sua anteprima',
  readyThemes.every(t => fs.existsSync(path.join(ROOT, `assets/themes/${t.id}/preview.webp`))));
check('le anteprime pesano poco (<= 20 KB l\'una)',
  readyThemes.every(t => { const f = path.join(ROOT, `assets/themes/${t.id}/preview.webp`); return fs.existsSync(f) && fs.statSync(f).size <= 20 * 1024; }));
check('il pannello usa le anteprime WebP', /preview\.webp/.test(appJs) && !/preview\.svg/.test(appJs));
check('ogni tema pronto (tranne il Noir) ha il suo foglio',
  readyThemes.filter(t => t.id !== 'noir').every(t => themeCss[t.id]));
check('nessun foglio di tema senza voce nel registro',
  Object.keys(themeCss).every(id => (THEMES_SRC || []).some(t => t.id === id)));
const allTmdb = (THEMES_SRC || []).flatMap(t => t.tmdb || []);
check('una serie apre al massimo un tema', new Set(allTmdb).size === allTmdb.length);
check('tema automatico: Dexter 1405 e HIMYM 1100',
  (THEMES_SRC || []).find(t => t.id === 'dexter')?.tmdb.includes(1405)
  && (THEMES_SRC || []).find(t => t.id === 'himym')?.tmdb.includes(1100));

// Il contratto dei token: tutto cio' che il Noir definisce come colore, ogni
// tema lo ridefinisce. I derivati (--accent-glow, --gold-glow) vanno riscritti
// anche loro: una var() dentro un token si risolve dove il token e' dichiarato,
// quindi nella scheda col tema della serie resterebbero quelli dell'app.
const THEME_TOKENS = ['--bg', '--bg-soft', '--bg-card', '--accent', '--accent-hover', '--accent-light', '--accent-dark',
  '--accent-rgb', '--accent-glow', '--accent-text', '--on-accent', '--gold', '--gold-dark', '--gold-light', '--gold-rgb',
  '--gold-glow', '--gold-text', '--gold-text-soft', '--text', '--text-muted', '--info', '--info-deep', '--info-rgb',
  '--rec', '--rec-strong', '--rec-rgb', '--panel', '--panel-modal', '--panel-nav', '--panel-border',
  '--panel-border-strong', '--pop', '--pop-alt', '--pop-border', '--pop-border-soft', '--panel-solid',
  '--panel-solid-rgb', '--row-hover', '--legend-panel', '--legend-title-color', '--skeleton-a', '--skeleton-b',
  '--scrollbar', '--card-glow', '--hero-filter', '--modal-art-0', '--modal-art-1', '--modal-art-2'];
const hexLum = (h) => {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255)
    .map(c => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a, b) => { const [x, y] = [hexLum(a), hexLum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
const rgbOf = (h) => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16)).join(', ');
const PAIRS = [
  ['--text', '--bg', 4.5], ['--text', '--bg-card', 4.5], ['--text', '--pop', 4.5],
  ['--text-muted', '--bg', 4.5], ['--text-muted', '--bg-card', 4.5], ['--text-muted', '--pop', 4.5],
  ['--accent-text', '--bg', 4.5], ['--accent-text', '--bg-card', 4.5], ['--accent-text', '--pop', 4.5],
  ['--gold-text', '--bg', 4.5], ['--gold-text', '--bg-card', 4.5], ['--gold-text-soft', '--pop', 4.5],
  ['--info', '--bg-card', 4.5], ['--rec', '--bg-card', 4.5],
  ['--on-accent', '--accent', 4.5], ['--accent', '--bg', 3],
];
for (const [id, text] of Object.entries(themeCss)) {
  const block = (text.match(new RegExp(`\\[data-theme="${id}"\\]\\s*\\{([^}]*)\\}`)) || [])[1] || '';
  const tok = Object.fromEntries([...block.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)].map(m => [m[1], m[2].trim()]));
  const missing = THEME_TOKENS.filter(k => !(k in tok));
  check(`${id}: definisce tutti i token del contratto`, missing.length === 0, missing.join(', '));
  const isHex = (k) => /^#[0-9a-f]{6}$/i.test(tok[k] || '');
  check(`${id}: e' un tema scuro`, isHex('--bg') && hexLum(tok['--bg']) < 0.03);
  const fails = PAIRS.filter(([a, b]) => isHex(a) && isHex(b)).filter(([a, b, min]) => ratio(tok[a], tok[b]) < min)
    .map(([a, b, min]) => `${a} su ${b} ${ratio(tok[a], tok[b]).toFixed(2)}:1 (serve ${min})`);
  const unchecked = PAIRS.filter(([a, b]) => !isHex(a) || !isHex(b)).map(([a, b]) => `${a}/${b}`);
  check(`${id}: ogni coppia testo/fondo passa AA`, fails.length === 0 && unchecked.length === 0, [...fails, ...unchecked].join('; '));
  check(`${id}: le terne RGB corrispondono ai colori`,
    ['accent', 'gold', 'panel-solid'].every(k => isHex(`--${k}`) && (tok[`--${k}-rgb`] || '').replace(/\s+/g, ' ') === rgbOf(tok[`--${k}`])));
  // Fuori dal blocco dei token solo @keyframes, @font-face e il @scope con il
  // limite: una regola libera finirebbe anche dentro la scheda con il tema di
  // un'altra serie. (@font-face non applica niente: dichiara solo il font.)
  const outer = text.replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/@font-face\s*\{[^}]*\}/g, '')
    .replace(new RegExp(`\\[data-theme="${id}"\\]\\s*\\{[^}]*\\}`), '')
    .replace(/@keyframes [\w-]+\s*\{(?:[^{}]*\{[^}]*\})*\s*\}/g, '');
  const scopeOpen = outer.indexOf(`@scope ([data-theme="${id}"]) to (:scope [data-theme]) {`);
  check(`${id}: ornamenti dentro @scope con il limite`, scopeOpen >= 0 && outer.slice(0, scopeOpen).trim() === '');
  const frames = [...text.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/@keyframes ([\w-]+)/g)].map(m => m[1]);
  const prefix = frames[0]?.split('-')[0];
  check(`${id}: @keyframes con un prefisso suo`, frames.every(f => f.startsWith(`${prefix}-`))
    && Object.entries(themeCss).filter(([other]) => other !== id).every(([, t]) => !new RegExp(`@keyframes ${prefix}-`).test(t)));
  const urls = [...text.matchAll(/url\(([^)]+)\)/g)].map(m => m[1].replace(/['"]/g, ''));
  const broken = urls.filter(u => !fs.existsSync(path.join(THEME_DIR, u)));
  check(`${id}: ogni illustrazione esiste`, urls.length > 0 && broken.length === 0, broken.join(', '));
  check(`${id}: il FAB cambia glifo restando nel set di icone`, /\.rating-fab \.fa-star::before \{ content: "\\f[0-9a-f]{3}"; \}/.test(text));
  check(`${id}: movimento ridotto coperto dalla regola generale (niente !important nelle animazioni)`, !/animation[^;]*!important/.test(text));
}

// [v25] Standard degli asset dei temi (skill tvtracker-theme-assets, par. 7)
const ASSET_DIR = path.join(ROOT, 'assets/themes');
const dirSize = (d) => fs.existsSync(d) ? fs.readdirSync(d).reduce((n, f) => n + fs.statSync(path.join(d, f)).size, 0) : 0;
for (const id of Object.keys(themeCss)) {
  const kb = Math.round(dirSize(path.join(ASSET_DIR, id)) / 1024);
  check(`${id}: immagini entro 400 KB`, kb <= 400, `${kb} KB`);
  const manifestPath = path.join(ASSET_DIR, id, 'manifest.json');
  if (fs.existsSync(manifestPath)) {
    const man = readJson(manifestPath);
    const files = (man?.assets || []).flatMap(a => a.files || []);
    check(`${id}: ogni file del manifest esiste`, man && files.every(f => fs.existsSync(path.join(ASSET_DIR, id, f))));
  }
  check(`${id}: nessun URL assoluto verso gli asset`, !/url\(\s*["']?\//.test(themeCss[id]));
  check(`${id}: regola di movimento ridotto per le sue animazioni`, /@media \(prefers-reduced-motion: reduce\)/.test(themeCss[id]));
}
check('livelli decorativi non cliccabili', /\.theme-scene \{[^}]*pointer-events: none/.test(css) && /\.theme-decor \{[^}]*pointer-events: none/.test(css));
check('immagini dei temi solo sotto assets/themes/', !fs.readdirSync(THEME_DIR).some(f => fs.statSync(path.join(THEME_DIR, f)).isDirectory()));
check('service worker: cache dei temi a parte, limitata, nessuna precache',
  /const THEME_CACHE = `tvtracker-themes-\$\{VERSION\}`/.test(sw) && /THEME_CACHE_MAX/.test(sw) && !/addAll\(/.test(sw));
check('.asset-src fuori dal repository', /^\.asset-src\/$/m.test(gitignore));

// Il motore
check('foglio del tema caricato su richiesta', /const ensureThemeCss = /.test(appJs) && /themes\/\$\{id\}\.css/.test(appJs));
check('script prima del primo disegno, con la stessa versione del service worker',
  /tvtracker-theme-boot/.test(html) && new RegExp(`themes/' \\+ m\\[1\\] \\+ '\\.css\\?v=${(sw.match(/const VERSION = 'v(\d+)'/) || [])[1]}`).test(html));
check('lo script dell\'<head> accetta solo lettere minuscole come id', /\/\^\(\[a-z\]\{2,20\}\)/.test(html));
check('applyScope carica il tema dello scomparto', /applyScope = \(scope\) => \{[\s\S]{0,2600}loadPrefs\(\);\s*\n\s*applyActiveTheme\(\);/.test(appJs));
check('preferenze per identita\'', /scopedKey\('prefs'\)/.test(appJs) && /scopedKey\('prefs-ts'\)/.test(appJs));
check('documento prefs fra quelli dell\'utente', /prefs: col\.doc\('prefs'\)/.test(appJs));
check('regole Firestore: prefs ammesso, stessa forma degli altri',
  (rules.match(/docId in \['shows', 'ratings', 'watchdata', 'prefs'\]/g) || []).length === 2);
check('listener del tema chiuso al cambio d\'identita\'', /if \(unsubPrefs\)/.test(appJs));
check('un tema non sincronizzato non accende l\'errore della libreria',
  /const savePrefs = [\s\S]{0,700}catch \(e\) \{\s*\n\s*console\.warn/.test(appJs) && !/const savePrefs = [\s\S]{0,700}updateSyncStatus\('error'\)/.test(appJs));
check('eliminazione dell\'account: il tema non la blocca', /prefsDocRef\?\.delete\(\)\.catch\(\(\) => \{\}\)/.test(appJs));
check('backup: esporta il tema', /watch: watchData,\s*\n\s*\/\/[^\n]*\n\s*prefs: themePrefs,/.test(appJs));
check('backup: il tema si prende solo sostituendo', /importReplace[\s\S]{0,300}if \(prefs\) \{ themePrefs = prefs;/.test(appJs));
check('voce "Tema" nel menu ⋮', /label: 'Tema', hint: themeById\(themePrefs\.theme\)\.name, onSelect: openThemePanel/.test(appJs));
check('la scheda della serie prende il suo tema', /applySeriesTheme\(modal, knownId\)/.test(appJs));
check('il menu flottante segue il tema della scheda', /closest\('\.series-themed'\)\?\.dataset\.theme/.test(appJs));
check('testo sulle locandine: --on-image, non --on-accent',
  /--on-image:\s*#ffffff/.test(css) && /\.show-title \{[\s\S]{0,200}color: var\(--on-image\)/.test(css));
check('pulsanti pieni: testo da --on-accent, non bianco fisso',
  /\.btn-primary \{[\s\S]{0,160}color: var\(--on-accent\)/.test(css) && /\.rating-fab \{[\s\S]{0,400}color: var\(--on-accent\)/.test(css));
check('cookie.html elenca le chiavi del tema', /tvtracker-theme-boot/.test(read('cookie.html')) && /:prefs/.test(read('cookie.html')));

// ============================================================
group('9e. Avvio e dati aggiornati (v17)');
// ============================================================
{
  const fnBody = (name) => (appJs.match(new RegExp(`const ${name} = [\\s\\S]*?\\n\\};`)) || [''])[0];
  const hydrate = fnBody('hydrateDetailsCacheFromStorage');
  const persist = fnBody('persistDetailsCache');
  const prefetch = fnBody('prefetchDetails');
  const watchListener = fnBody('listenToWatchData');
  check('la cache dei dettagli non scarta le voci vecchie al caricamento',
    hydrate && !/DETAILS_CACHE_TTL|<\s*DETAILS_/.test(hydrate) && /detailsFetchedAt\.set/.test(hydrate),
    'una voce vecchia si usa per disegnare e poi si rinfresca: scartarla lascia vuote le sezioni');
  check('il salvataggio non riscrive l\'ora di download delle voci',
    persist && /detailsFetchedAt\.get\(title\)/.test(persist) && !/ts: now/.test(persist));
  check('le voci "non trovata" vengono salvate', persist && !/if \(value && alive/.test(persist));
  check('prefetchDetails segnala anche i dettagli arrivati, non solo tmdbId',
    /detailsVersion !== versionBefore/.test(prefetch));
  check('i campi calcolati non alzano il timestamp della libreria',
    /saveDerivedData\(\)/.test(prefetch) && !/saveData\(\)/.test(prefetch)
    && !/localDataTimestamp/.test(fnBody('saveDerivedData')));
  check('il diario arrivato da un altro dispositivo ridisegna',
    /watchData = remote;[\s\S]{0,600}scheduleRender\(\)/.test(watchListener));
  check('le serie in "Sto guardando" si aggiornano per prime',
    /const detailsRefreshPriority = [\s\S]{0,120}isWatchingTitle\(title\)\) return 0/.test(appJs));
  check('aggiornamento al ritorno in primo piano', /visibilitychange[\s\S]{0,200}refreshStaleDetails/.test(appJs));
  check('nessun SDK Firebase sincrono nell\'<head>', !/<script[^>]+firebasejs/.test(html));
  check('l\'SDK si carica in ordine (async = false)', /const loadFirebaseSdk = [\s\S]{0,1400}s\.async = false/.test(appJs));
  check('l\'SDK si carica DOPO il primo disegno',
    /await render\(\);[\s\S]{0,400}loadFirebaseSdk\(\)/.test(appJs));
  check('niente get() di controllo per un account gia\' sincronizzato qui',
    /accountKnownLocally\(user\.uid\) \? false : await createEmptyUserDocs\(\)/.test(appJs));
  check('lo scomparto di un account non si riempie dal file di partenza',
    /const initData = [\s\S]{0,700}if \(storeScope !== GUEST_SCOPE\)/.test(appJs));
  check('preconnect verso le API TMDB', /rel="preconnect" href="https:\/\/api\.themoviedb\.org" crossorigin/.test(html));
}

// ============================================================
group('9f. Notifiche (struttura, v18)');
// ============================================================
{
  const core = fs.existsSync(path.join(ROOT, 'notify-core.js')) ? read('notify-core.js') : '';
  check('notify-core.js esiste', !!core);
  check('index.html carica il motore PRIMA di app.js',
    html.search(/<script src="notify-core\.js(\?v=\w+)?"><\/script>/) > -1
    && html.search(/<script src="notify-core\.js(\?v=\w+)?"><\/script>/) < html.search(/<script src="app\.js(\?v=\w+)?"><\/script>/));
  check('il service worker importa lo stesso motore, senza poter fallire',
    /try \{ importScripts\('\.\/notify-core\.js'\); \} catch/.test(sw));
  check('il cambio di VERSION non cancella lo stato delle notifiche',
    /keys\.filter\(k => k !== CACHE && (k !== THEME_CACHE && )?k !== NOTIFY_CACHE\)/.test(sw));
  check('controllo ad app chiusa con periodicsync', /addEventListener\('periodicsync'/.test(sw) && /runInBackground\(self\)/.test(sw));
  check('il motore non usa localStorage (il service worker non lo vede)',
    core && !/\blocalStorage\s*[.[]/.test(core.replace(/\/\/.*$/gm, '')));
  check('il vecchio registro in localStorage non viene piu\' scritto',
    !/localStorage\.setItem\(LEGACY_NOTIFIED_KEY/.test(appJs) && !/NOTIF_STORE_KEY/.test(appJs));
  check('badge monocromatico per la barra di stato', fs.existsSync(path.join(ROOT, 'badge-96.png')));
  check('la cookie policy elenca lo stato delle notifiche', /tvtracker-notify/.test(read('cookie.html')));
  check('markEpisode e markSeason registrano l\'ora della spunta',
    (appJs.match(/w\.lastMarkedAt = Date\.now\(\);/g) || []).length === 2);
  check('i dettagli TMDB conservano l\'ultimo episodio uscito', /last_episode_to_air: slimEpisode\(details\.last_episode_to_air\)/.test(appJs));
  check('la fotografia per il worker non contiene voti ne\' diario',
    (() => { const f = (appJs.match(/const notifyLibrary = [\s\S]*?\n\};/) || [''])[0]; return f && !/ratingsData|journal/.test(f); })());
  check('un controllo con la pagina in secondo piano lo lascia al worker',
    /checkEpisodeNotifications = async[\s\S]{0,300}visibilityState === 'hidden'/.test(appJs));
  check('il pannello passa da mountModal', /const openNotificationSettings = [\s\S]*?mountModal\(modal\);/.test(appJs));
  check('interruttori accessibili (role="switch" + aria-checked)', /role="switch" aria-checked="\$\{on\}"/.test(appJs));
  check('le animazioni delle notifiche rispettano prefers-reduced-motion',
    /@media \(prefers-reduced-motion: reduce\) \{[^}]*\.ntf-mock/.test(css));
}

// ============================================================
group('10. Comportamento in jsdom (accesso, seed, voto per stagione, ricerca, consigli)');
// ============================================================
let jsdomOk = true;
try { require.resolve('jsdom'); } catch (e) { jsdomOk = false; }

if (!jsdomOk) {
  results.push('  --   jsdom non installato: i controlli dinamici sono saltati (npm install)');
} else {
  const { JSDOM } = require('jsdom');

  const authCallbacks = [];
  const writes = { shows: [], ratings: [], watch: [], prefs: [] };
  const makeDoc = (bucket) => ({
    get: async () => ({ exists: true, data: () => ({ data: [], ts: 1 }) }),
    set: async (payload) => { writes[bucket].push(payload); },
    delete: async () => {},
    onSnapshot: () => () => {},
  });

  const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://example.test/' });
  const w = dom.window;

  // Finto SDK Firebase: abbastanza da far girare initFirebase e catturare il
  // callback di onAuthStateChanged, che e' quello che vogliamo pilotare.
  w.firebase = {
    initializeApp: () => {},
    firestore: Object.assign(() => ({
      collection: () => ({ doc: () => ({ collection: () => ({ doc: (id) => makeDoc(id === 'shows' ? 'shows' : id === 'ratings' ? 'ratings' : id === 'prefs' ? 'prefs' : 'watch') }) }) }),
    }), { FieldValue: { serverTimestamp: () => 'TS' } }),
    auth: Object.assign(() => ({
      onAuthStateChanged: (cb) => { authCallbacks.push(cb); },
      getRedirectResult: () => Promise.resolve(null),
      signOut: async () => {},
    }), { GoogleAuthProvider: function () {} }),
  };
  w.fetch = async () => ({ ok: true, json: async () => ({ results: [] }), text: async () => '[]' });
  w.matchMedia = () => ({ matches: false, addEventListener: () => {} });
  w.IntersectionObserver = function () { this.observe = () => {}; this.disconnect = () => {}; };
  w.requestAnimationFrame = (fn) => setTimeout(fn, 0);

  // Libreria "dell'ospite" gia' presente, con un timestamp recente: e' lo
  // scenario esatto che prima distruggeva la libreria dell'account.
  const GUEST_LIB = [{ name: 'Sto guardando', shows: [{ title: 'Serie ospite' }] }];
  w.localStorage.setItem('tvtracker-data', JSON.stringify(GUEST_LIB));
  w.localStorage.setItem('tvtracker-data-ts', String(Date.now()));
  w.localStorage.setItem('tvtracker-ratings', JSON.stringify({ 'Serie ospite': { average: 9 } }));

  try {
    w.eval(appJs);
  } catch (e) {
    results.push(`  FAIL app.js non si carica in jsdom — ${e.message}`);
    fail++;
  }

  const ls = w.localStorage;

  check('le vecchie chiavi sono state migrate in guest',
    ls.getItem('tvtracker:guest:data') === JSON.stringify(GUEST_LIB));
  check('le vecchie chiavi sono state rimosse', ls.getItem('tvtracker-data') === null);
  check('i voti sono stati migrati', ls.getItem('tvtracker:guest:ratings') !== null);
  check('onAuthStateChanged registrato', authCallbacks.length === 1);

  // Secondo avvio, browser pulito: la schermata d'ingresso con dietro le serie
  // di Samuele, e le due strade senza account.
  const seedBootTest = async () => {
    if (!SEED_JSON) { results.push('  --   data/Samuele-data.json assente: test del seed saltato'); return; }

    const dom2 = new JSDOM(html, { runScripts: 'outside-only', url: 'https://example.test/' });
    const w2 = dom2.window;
    const asked = [];
    w2.firebase = undefined;   // niente SDK: l'app resta in locale, ed e' quello che ci serve
    w2.fetch = async (url) => {
      asked.push(String(url));
      if (String(url).includes('Samuele-data.json')) return { ok: true, text: async () => JSON.stringify(SEED_JSON) };
      if (String(url).includes('default-data.json')) return { ok: true, text: async () => JSON.stringify(DEFAULT_JSON || []) };
      return { ok: true, json: async () => ({ results: [] }), text: async () => '[]' };
    };
    w2.matchMedia = () => ({ matches: false, addEventListener: () => {} });
    w2.IntersectionObserver = function () { this.observe = () => {}; this.disconnect = () => {}; };
    w2.requestAnimationFrame = (fn) => setTimeout(fn, 0);

    try { w2.eval(appJs); } catch (e) { check('app.js si carica con lo storage vuoto', false, e.message); return; }
    await new Promise(r => setTimeout(r, 120));   // initData e' asincrona

    let stored = null;
    try { stored = JSON.parse(w2.localStorage.getItem('tvtracker:creator:data')); } catch (e) {}
    const titles = (cats) => (cats || []).flatMap(c => (c.shows || []).map(sh => sh.title));

    check('il primo avvio chiede le serie di Samuele', asked.some(u => u.includes('Samuele-data.json')));
    check('le serie di Samuele finiscono nel loro scomparto',
      Array.isArray(stored) && titles(stored).length === titles(SEED_JSON.data).length && titles(stored).length > 0,
      `attese ${titles(SEED_JSON.data).length} serie, trovate ${stored ? titles(stored).length : 'nessuna'}`);
    check('hanno id e tag',
      Array.isArray(stored) && stored.every(c => c.id && c.shows.every(sh => sh.id && Array.isArray(sh.tags))));
    check('nessuno scomparto di account viene creato dall\'ospite',
      !Object.keys(w2.localStorage).some(k => /^tvtracker:(?!creator:)/.test(k) && k.endsWith(':data')));

    // [v36] La schermata d'ingresso.
    const wait2 = (ms) => new Promise(r => setTimeout(r, ms));
    const d2 = w2.document;
    const L2 = w2.localStorage;
    check('ingresso: tre scelte, nell\'ordine chiesto',
      [...d2.querySelectorAll('.welcome-modal .entry-choice strong')].map(x => x.textContent).join('|')
        === 'Crea un account|Guarda le serie di Samuele|Continua come ospite');
    d2.dispatchEvent(new w2.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    check('ingresso: Esc non salta la scelta, il confronto resta nel DOM',
      !!d2.querySelector('.welcome-modal') && !!d2.getElementById('compareModal'));
    // jsdom non scarica l'SDK: si simula Firebase irraggiungibile.
    d2.querySelectorAll('script[src*="firebasejs"]').forEach(x => x.onerror?.());
    d2.getElementById('welcomeAccount').click();
    await wait2(20);
    check('"Crea un account" apre il pannello Account',
      !d2.querySelector('.welcome-modal') && d2.getElementById('authModal').style.display === 'flex');
    d2.getElementById('authClose').click();
    check('chiuso senza accedere: si torna alla scelta', !!d2.querySelector('.welcome-modal'));

    d2.getElementById('welcomeCreator').click();
    await wait2(60);
    check('serie di Samuele: barra ed etichetta lo dicono',
      !d2.getElementById('creatorBar').hidden && d2.getElementById('accountLabel').textContent === 'Serie di Samuele');
    const creatorBefore = ['data', 'ratings', 'watchdata'].map(k => L2.getItem(`tvtracker:creator:${k}`)).join();
    const cards = () => d2.querySelectorAll('.show-card').length;
    const n0 = cards();
    d2.getElementById('newCategoryName').value = 'Intrusa';
    d2.getElementById('addCategoryForm').dispatchEvent(new w2.Event('submit', { bubbles: true, cancelable: true }));
    await wait2(200);
    check('serie di Samuele: la modifica e\' rifiutata e spiegata',
      !!d2.querySelector('.readonly-modal') && cards() === n0 && n0 > 0 && !/Intrusa/.test(d2.getElementById('categoriesContainer').textContent)
      && ['data', 'ratings', 'watchdata'].map(k => L2.getItem(`tvtracker:creator:${k}`)).join() === creatorBefore);

    d2.getElementById('readonlyGuest').click();
    await wait2(200);
    check('ospite: lista propria, vuota', cards() === 0 && d2.getElementById('creatorBar').hidden
      && JSON.parse(L2.getItem('tvtracker:guest:data')).every(c => c.shows.length === 0)
      && L2.getItem('tvtracker:guest:ratings') === null);
    d2.getElementById('newCategoryName').value = 'Mia';
    d2.getElementById('addCategoryForm').dispatchEvent(new w2.Event('submit', { bubbles: true, cancelable: true }));
    await wait2(100);
    check('ospite: le modifiche si salvano nella sua lista',
      /Mia/.test(L2.getItem('tvtracker:guest:data')) && !/"Mia"/.test(L2.getItem('tvtracker:creator:data')));
    d2.getElementById('authSwitchBtn').click();
    await wait2(200);
    check('dal pannello Account si torna alle serie di Samuele', cards() === n0 && L2.getItem('tvtracker-local-choice') === 'creator');
  };

  // [v36] Accesso e uscita con la schermata d'ingresso, su un Firebase finto.
  const welcomeAuthTest = async () => {
    const d = new JSDOM(html, { runScripts: 'outside-only', url: 'https://example.test/' });
    const win = d.window;
    const cbs = [];
    const col = { doc: () => ({ collection: () => col, get: async () => ({ exists: false }), set: async () => {}, onSnapshot: () => () => {} }) };
    win.firebase = {
      initializeApp: () => {},
      firestore: Object.assign(() => ({ collection: () => col }), { FieldValue: { serverTimestamp: () => 'TS' } }),
      auth: Object.assign(() => ({ onAuthStateChanged: (cb) => cbs.push(cb), getRedirectResult: () => Promise.resolve(null) }), { GoogleAuthProvider: function () {} }),
    };
    const cats = (n) => JSON.stringify([{ name: 'Drama', shows: n ? [{ title: 'Di Samuele' }] : [] }]);
    win.fetch = async (url) => ({ ok: true, json: async () => ({ results: [] }), text: async () => cats(String(url).includes('Samuele-data')) });
    win.matchMedia = () => ({ matches: false, addEventListener: () => {} });
    win.IntersectionObserver = function () { this.observe = () => {}; this.unobserve = () => {}; this.disconnect = () => {}; };
    win.requestAnimationFrame = (fn) => setTimeout(fn, 0);
    win.scrollTo = () => {};
    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    const open = () => !!win.document.querySelector('.welcome-modal');
    try {
      win.eval(appJs);
      await wait(120);
      await cbs[0](null);
      check('senza account: una sola schermata d\'ingresso', win.document.querySelectorAll('.welcome-modal').length === 1);
      await cbs[0]({ uid: 'nuovo', isAnonymous: false, displayName: 'T' });
      await wait(50);
      check('accesso: la schermata si chiude e l\'account nasce vuoto', !open()
        && !win.document.querySelector('.show-card') && !/Di Samuele/.test(win.localStorage.getItem('tvtracker:nuovo:data')));
      await cbs[0](null);
      await wait(50);
      check('uscita dall\'account: si sceglie di nuovo', open());
      win.document.getElementById('welcomeGuest').click();
      await wait(80);
      await cbs[0](null);
      check('scelta fatta: non si ripresenta', !open() && !win.document.querySelector('.show-card'));
    } catch (e) { check('test dell\'ingresso con Firebase completato', false, e.message); }
  };

  // [VOTO PER STAGIONE] Il flusso vero, sul codice vero: modale, selettore
  // d'ambito, salvataggi, render e import. Le funzioni interne sono const
  // dentro l'eval: le si espone con un gancio accodato allo stesso sorgente.
  const seasonRatingTest = async () => {
    const dom3 = new JSDOM(html, { runScripts: 'outside-only', url: 'https://example.test/' });
    const w3 = dom3.window;
    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    w3.firebase = undefined;
    w3.fetch = async () => ({ ok: true, json: async () => ({ results: [] }), text: async () => '[]' });
    w3.matchMedia = () => ({ matches: false, addEventListener: () => {} });
    w3.IntersectionObserver = function () { this.observe = () => {}; this.disconnect = () => {}; };
    w3.requestAnimationFrame = (fn) => setTimeout(fn, 0);

    const axes = (v) => ({ cast: v, trama: v, ambientazione: v, colonna_sonora: v, coinvolgimento: v, average: v });
    w3.localStorage.setItem('tvtracker:guest:data', JSON.stringify([
      { name: 'Drama', shows: [
        { title: 'Serie lunga', seasons_count: 3 },
        { title: 'Solo stagioni', seasons_count: 3 },
        { title: 'Mini', seasons_count: 1 },
      ] },
    ]));
    w3.localStorage.setItem('tvtracker:guest:ratings', JSON.stringify({
      'Serie lunga': { ...axes(8), seasons: { '1': axes(9), '2': axes(6), '10': axes(7) } },
      'Solo stagioni': { seasons: { '2': axes(7) } },
    }));

    const HOOK = `\n;window.__t = { ratingOf, ratedTitles, seasonRatingSummary, seasonRatingEntries,
      mergeImportedData, openRatingModal, showDetailsCache, getRatings: () => ratingsData };`;
    try { w3.eval(appJs + HOOK); }
    catch (e) { check('app.js si carica con voti per stagione in memoria', false, e.message); return; }
    await wait(200);
    const t = w3.__t;
    const doc = w3.document;

    // --- lettura ---
    check('una voce con le sole stagioni non e\' un voto della serie', t.ratingOf('Solo stagioni') === null);
    check('ratedTitles conta solo i voti della serie',
      JSON.stringify(t.ratedTitles()) === JSON.stringify(['Serie lunga']));
    check('le stagioni si ordinano come numeri (2 prima di 10)',
      JSON.stringify(t.seasonRatingEntries('Serie lunga').map(e => e[0])) === '["1","2","10"]');
    const sum = t.seasonRatingSummary('Serie lunga');
    check('riepilogo: conteggio, media, migliore e peggiore',
      sum && sum.count === 3 && sum.avg.toFixed(2) === '7.33' && sum.best.season === '1' && sum.worst.season === '2');

    // --- render: il crash che la guardia previene ---
    const cards = [...doc.querySelectorAll('.show-card')];
    const cardOf = (title) => cards.find(c => c.dataset.title === title);
    check('il render regge una voce senza average', cards.length === 3,
      `card disegnate: ${cards.length}`);
    check('nessun anello sulla serie votata solo per stagione',
      !!cardOf('Solo stagioni') && !cardOf('Solo stagioni').querySelector('.rating-ring'));
    check('l\'anello c\'e\' sulla serie votata', !!cardOf('Serie lunga')?.querySelector('.rating-ring'));
    // [v22] Dalla v21 sono tre <span class="sub-stat"> e non una stringa con i
    // punti: il controllo segue il testo vero (spazi fra le misure compresi,
    // senza i quali uno screen reader leggeva "3 serie1 categoria").
    check('il sottotitolo conta solo le serie davvero valutate',
      /^3 serie 1 categoria 1 valutata$/.test((doc.getElementById('librarySubtitle')?.textContent || '').replace(/\s+/g, ' ').trim()),
      doc.getElementById('librarySubtitle')?.textContent);

    const seasons3 = { seasons: [1, 2, 3].map(n => ({ season_number: n, name: `Stagione ${n}` })) };
    t.showDetailsCache.set('Serie lunga', seasons3);
    t.showDetailsCache.set('Solo stagioni', seasons3);
    t.showDetailsCache.set('Mini', { seasons: [{ season_number: 1, name: 'Stagione 1' }] });

    const openModal = async (title, scope) => {
      await t.openRatingModal(title, 'x.jpg', scope);
      return doc.querySelector('.rating-modal')?.closest('.modal-overlay');
    };
    const setAll = (modal, v) => modal.querySelectorAll('.rating-slider').forEach(sl => {
      sl.value = String(v); sl.dispatchEvent(new w3.Event('input'));
    });
    const save = async (modal) => { modal.querySelector('#saveRating').click(); await wait(80); };

    // --- votare una stagione nuova ---
    let m = await openModal('Serie lunga');
    const sel = m?.querySelector('#ratingScope');
    check('il selettore d\'ambito compare da due stagioni in su', !!sel && sel.options.length === 4);
    sel.value = '3'; sel.dispatchEvent(new w3.Event('change'));
    check('cambiare ambito ricarica i cursori (stagione mai votata: 7)',
      [...m.querySelectorAll('.rating-slider')].every(x => x.value === '7'));
    check('il titolo della modale segue l\'ambito', /Valuta Stagione 3/.test(m.querySelector('.modal-header h2').textContent));
    sel.value = '1'; sel.dispatchEvent(new w3.Event('change'));
    check('...e mostra i voti gia\' dati (stagione 1: 9)',
      [...m.querySelectorAll('.rating-slider')].every(x => x.value === '9'));
    sel.value = '3'; sel.dispatchEvent(new w3.Event('change'));
    setAll(m, 10); await save(m);
    let r = t.getRatings()['Serie lunga'];
    check('il voto di stagione finisce in seasons[n]', r.seasons['3']?.average === 10);
    check('votare una stagione non tocca il voto della serie', r.average === 8);
    check('...ne\' le altre stagioni', r.seasons['1'].average === 9 && r.seasons['2'].average === 6);

    // --- rivalutare la serie ---
    m = await openModal('Serie lunga');
    setAll(m, 5); await save(m);
    r = t.getRatings()['Serie lunga'];
    check('rivalutare la serie cambia la media', r.average === 5);
    check('rivalutare la serie non cancella le stagioni', Object.keys(r.seasons).length === 4);

    // --- serie mai votata: la stagione non inventa un voto alla serie ---
    m = await openModal('Solo stagioni', '3');
    check('la modale si apre direttamente sulla stagione richiesta',
      m.querySelector('#ratingScope')?.value === '3');
    setAll(m, 4); await save(m);
    check('votare una stagione non inventa il voto della serie', t.ratingOf('Solo stagioni') === null);
    check('le stagioni della serie non votata si accumulano',
      JSON.stringify(Object.keys(t.getRatings()['Solo stagioni'].seasons).sort()) === '["2","3"]');

    // --- miniserie ---
    m = await openModal('Mini', '1');
    check('nessun selettore per una serie di una sola stagione', !m.querySelector('#ratingScope'));
    setAll(m, 6); await save(m);
    check('...e il voto va alla serie, non alla stagione 1',
      t.ratingOf('Mini')?.average === 6 && !t.getRatings()['Mini'].seasons);

    // --- import in unione: si riempiono i buchi, anche dentro la voce ---
    t.mergeImportedData({ cats: [], watch: null, ratings: {
      'Serie lunga':   { ...axes(1), seasons: { '1': axes(2), '4': axes(9) } },
      'Solo stagioni': { ...axes(8), seasons: { '2': axes(1) } },
    } });
    r = t.getRatings();
    check('unione: il voto locale della serie vince', r['Serie lunga'].average === 5);
    check('unione: la stagione locale vince', r['Serie lunga'].seasons['1'].average === 9);
    check('unione: la stagione mancante arriva dal file', r['Serie lunga'].seasons['4']?.average === 9);
    check('unione: il voto della serie riempie il buco, le stagioni locali restano',
      r['Solo stagioni'].average === 8 && r['Solo stagioni'].seasons['2'].average === 7 && r['Solo stagioni'].seasons['3'].average === 4);

    // --- persistenza: tutto nello store esistente ---
    const stored = JSON.parse(w3.localStorage.getItem('tvtracker:guest:ratings') || '{}');
    check('i voti per stagione sono salvati nello store dei voti', stored['Serie lunga']?.seasons?.['3']?.average === 10);
    check('nessuna chiave di storage nuova per le stagioni',
      !Object.keys(w3.localStorage).some(k => /season/i.test(k)));
  };

  // [RICERCA] Le sezioni costruite dalla libreria devono seguire la ricerca;
  // i consigli (che non sono libreria) spariscono.
  const searchSectionsTest = async () => {
    const dom4 = new JSDOM(html, { runScripts: 'outside-only', url: 'https://example.test/' });
    const w4 = dom4.window;
    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    w4.firebase = undefined;
    w4.fetch = async () => ({ ok: true, json: async () => ({ results: [] }), text: async () => '[]' });
    w4.matchMedia = () => ({ matches: false, addEventListener: () => {} });
    w4.IntersectionObserver = function () { this.observe = () => {}; this.disconnect = () => {}; };
    w4.requestAnimationFrame = (fn) => setTimeout(fn, 0);
    w4.localStorage.setItem('tvtracker:guest:data', JSON.stringify([
      { name: 'Sto guardando', shows: [{ title: 'Breaking Bad', tags: ['crime'] }, { title: 'Friends' }] },
      { name: 'Animazione', shows: [{ title: 'I Simpson', seasons_count: 35, progress: '1' }] },
    ]));
    const HOOK = `\n;window.__s = { showDetailsCache, render, fetchRecommendations, fuzzyMatch,
      setRatings: (r) => { ratingsData = r; } };`;
    try { w4.eval(appJs + HOOK); }
    catch (e) { check('app.js si carica per il test della ricerca', false, e.message); return; }
    await wait(150);
    const t = w4.__s, doc = w4.document;
    const inDays = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };
    t.showDetailsCache.set('Breaking Bad', { genre_names: ['Dramma'], next_episode_to_air: { air_date: inDays(1), season_number: 5, episode_number: 9, name: 'x' } });
    t.showDetailsCache.set('I Simpson',    { genre_names: ['Animazione'], next_episode_to_air: { air_date: inDays(3), season_number: 36, episode_number: 2, name: 'y' } });
    await t.render(); await wait(60);

    // Il falso positivo che il test sulle sezioni ha fatto emergere, presente
    // gia' nella v14 e anche nella griglia: le parole di una o due lettere del
    // titolo ("i", "il", "di") "contenute" nella parola cercata.
    const fz = (q, title) => t.fuzzyMatch(q, title.toLowerCase());
    check('ricerca: "crime" non trova "I Simpson"', !fz('crime', 'I Simpson'));
    check('ricerca: "pilota" non trova "Il trono di spade"', !fz('pilota', 'Il trono di spade'));
    check('ricerca: "diamanti" non trova "La casa di carta"', !fz('diamanti', 'La casa di carta'));
    check('ricerca: i refusi funzionano ancora ("breking" -> Breaking Bad)', fz('breking', 'Breaking Bad'));
    check('ricerca: parole in ordine sparso ("casa carta")', fz('casa carta', 'La casa di carta'));
    check('ricerca: parola cercata che ne contiene una del titolo ("breakingbad")', fz('breakingbad', 'Breaking Bad'));

    const input = doc.getElementById('searchInput');
    const search = async (q) => { input.value = q; input.dispatchEvent(new w4.Event('input')); await wait(20); };
    const shown = (sel) => [...doc.querySelectorAll(sel)].filter(el => !el.classList.contains('search-hidden')).map(el => el.dataset.title);
    const hidden = (id) => doc.getElementById(id).hidden;

    check('senza ricerca le tre sezioni sono piene',
      shown('.resume-card').length === 2 && shown('.upcoming-card').length === 2 && shown('.legend-card').length === 1);

    await search('simpson');
    check('ricerca: "Riprendi da qui" sparisce se non resta nulla', hidden('resumeContainer'));
    check('ricerca: le uscite si filtrano per titolo',
      JSON.stringify(shown('.upcoming-card')) === '["I Simpson"]' && !hidden('upcomingContainer'));
    check('ricerca: le epopee si filtrano per titolo',
      JSON.stringify(shown('.legend-card')) === '["I Simpson"]' && !hidden('legendsContainer'));
    check('ricerca: i consigli si nascondono', hidden('recommendationsContainer'));
    check('ricerca: la frase di conteggio delle uscite segue il filtro',
      /^1 di 2 episodi/i.test(doc.querySelector('.upcoming-sub')?.textContent || ''),
      doc.querySelector('.upcoming-sub')?.textContent);

    await search('crime');
    check('ricerca per tag anche nelle sezioni', JSON.stringify(shown('.resume-card')) === '["Breaking Bad"]');
    check('...e l\'epopea senza quel tag sparisce con la sua sezione', hidden('legendsContainer'));

    await search('dramma');
    check('ricerca per genere anche nelle sezioni', JSON.stringify(shown('.upcoming-card')) === '["Breaking Bad"]');

    await t.render(); await wait(60);
    check('il filtro sopravvive a un nuovo render', JSON.stringify(shown('.upcoming-card')) === '["Breaking Bad"]');

    await search('');
    check('cancellando la ricerca la frase torna quella di prima',
      /^2 episodi/i.test(doc.querySelector('.upcoming-sub')?.textContent || ''));
    check('cancellando la ricerca torna tutto',
      !hidden('resumeContainer') && !hidden('upcomingContainer') && !hidden('legendsContainer') && !hidden('recommendationsContainer')
      && shown('.resume-card').length === 2 && shown('.legend-card').length === 1);

    // [CONSIGLI] due pagine di discover che si sovrappongono
    t.showDetailsCache.set('Breaking Bad', { genre_ids: [18], genre_names: ['Dramma'] });
    t.setRatings({ 'Breaking Bad': { cast: 9, trama: 9, ambientazione: 9, colonna_sonora: 9, coinvolgimento: 9, average: 9 } });
    const page = [1, 2, 3].map(id => ({ id, name: `Serie ${id}`, genre_ids: [18], vote_average: 8 }));
    w4.fetch = async () => ({ ok: true, json: async () => ({ results: page }) });
    const recs = await t.fetchRecommendations();
    const ids = recs.items.map(r => r.id);
    check('consigli senza doppioni fra le pagine', ids.length === 3 && new Set(ids).size === 3,
      `ids: ${JSON.stringify(ids)}`);
  };

  // [SERVICE WORKER] Eseguito davvero, in una sandbox con cache e fetch finti.
  // [v16] Statistiche: il conto vero, sul codice vero.
  const statsTest = async () => {
    group('10b. Statistiche e vetrina dell\'ospite (v16)');
    const dom5 = new JSDOM(html, { runScripts: 'outside-only', url: 'https://example.test/' });
    const w5 = dom5.window;
    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    w5.firebase = undefined;
    w5.fetch = async () => ({ ok: false, status: 503, json: async () => ({}), text: async () => '' });
    w5.matchMedia = () => ({ matches: false, addEventListener: () => {} });
    w5.IntersectionObserver = function () { this.observe = () => {}; this.disconnect = () => {}; };
    w5.requestAnimationFrame = (fn) => setTimeout(fn, 0);
    w5.localStorage.setItem('tvtracker:guest:data', JSON.stringify([
      { name: 'Sto guardando', shows: [{ title: 'W' }] },
      { name: 'Drama', shows: [{ title: 'A' }, { title: 'B', progress: '2' }, { title: 'Z', progress: '0' }] },
      { name: 'Da vedere in futuro', shows: [{ title: 'F' }] },
    ]));
    w5.localStorage.setItem('tvtracker:guest:watchdata', JSON.stringify({
      W: { watchedEpisodes: ['1x1', '1x2', '1x3'] },
      A: { startedAt: '2026-01-01', finishedAt: '2026-01-06' },
    }));
    w5.localStorage.setItem('tvtracker:guest:ratings', JSON.stringify({
      A: { cast: 8, trama: 8, ambientazione: 8, colonna_sonora: 8, coinvolgimento: 8, average: 8 },
      B: { cast: 6, trama: 6, ambientazione: 6, colonna_sonora: 6, coinvolgimento: 6, average: 6 },
      Rimossa: { cast: 1, trama: 1, ambientazione: 1, colonna_sonora: 1, coinvolgimento: 1, average: 1 },
    }));
    const HOOK = `\n;window.__st = { computeStatistics, showStatistics, formatViews, viewsOf, viewingsOf, showDetailsCache };`;
    try { w5.eval(appJs + HOOK); }
    catch (e) { check('app.js si carica per il test delle statistiche', false, e.message); return; }
    await wait(150);
    const t = w5.__st, doc = w5.document;
    const det = (status, vote) => ({ number_of_episodes: 10, number_of_seasons: 1, episode_run_time: [60],
      seasons: [{ season_number: 1, episode_count: 10 }], genre_names: ['Dramma'], networks: 'HBO',
      first_air_date: '2010-05-01', status, vote_average: vote });
    ['W', 'A', 'B', 'Z', 'F'].forEach((k, i) => t.showDetailsCache.set(k, det(i % 2 ? 'Ended' : 'Returning Series', '7.0')));

    const st = t.computeStatistics();
    check('stati: 2 viste, 1 in corso, 2 da vedere', st.seen === 2 && st.watching === 1 && st.todo === 2,
      `${st.seen}/${st.watching}/${st.todo}`);
    check('progresso "0" non e\' una visione', st.totalViews === 3, `visioni ${st.totalViews}`);
    // [v19] Serie viste e visioni con i rewatch: A una volta, B due.
    check('visioni totali con i rewatch: 2 serie, 3 visioni',
      st.seen === 2 && st.viewings === 3 && st.rewatchViews === 1 && st.rewatchedShows === 1,
      `${st.seen} serie, ${st.viewings} visioni, ${st.rewatchViews} rewatch su ${st.rewatchedShows}`);
    check('visioni anche per categoria', st.categories.find(c => c.name === 'Drama')?.views === 3);
    check('visioni intere: 2 serie viste 3 volte fanno 6', [3, 3].reduce((a, v) => a + t.viewingsOf(v), 0) === 6);
    check('visioni intere: ogni giro iniziato conta, mai meno di una',
      t.viewingsOf(null) === 1 && t.viewingsOf(0.5) === 1 && t.viewingsOf(1) === 1 && t.viewingsOf(1.5) === 2 && t.viewingsOf(4) === 4);
    check('episodi unici: 10 + 10 + 3 spuntati', st.uniqueEpisodes === 23, String(st.uniqueEpisodes));
    check('il rewatch e\' contato a parte', st.rewatchEpisodes === 10 && st.rewatchMin === 600);
    check('tempo visto senza le serie da vedere', st.seenMin === 23 * 60, String(st.seenMin));
    check('tempo rimasto sulle serie in corso', st.remainingMin === 7 * 60, String(st.remainingMin));
    check('lista d\'attesa separata', st.backlogMin === 20 * 60, String(st.backlogMin));
    check('i voti di serie non piu\' in libreria non contano', st.rated.length === 2 && st.ratingMean === 7);
    check('confronto con TMDB', st.vsTmdb.count === 2 && Math.abs(st.vsTmdb.meanDiff) < 1e-9);
    check('il diario alimenta le serie finite', st.finished.length === 1 && st.avgDaysToFinish === 5);
    const noFuture = t.computeStatistics({ includeFuture: false, includeWatching: false });
    check('i filtri escludono le categorie', noFuture.shows === 3 && noFuture.watching === 0 && noFuture.backlogMin === 600);

    check('visioni: 0,5 diventa "al 50%"', t.formatViews(0.5) === 'al 50%');
    check('visioni: 1 volta, al singolare', t.formatViews(1) === '1 volta');
    check('visioni: decimali con la virgola', t.formatViews(1.5) === '1,5 volte');
    check('viewsOf accetta la virgola', t.viewsOf({ progress: '0,75' }) === 0.75 && t.viewsOf({}) === null);

    t.showStatistics();
    await wait(30);
    const modal = [...doc.querySelectorAll('.modal-overlay')].pop();
    check('la modale delle statistiche si apre', !!modal?.querySelector('.stx-kpis'));
    const kpi = (label) => [...(modal?.querySelectorAll('.stx-kpi') || [])]
      .find(k => k.querySelector('.stx-kpi-label')?.textContent === label)?.querySelector('.stx-kpi-value')?.textContent;
    check('KPI separati: serie viste e visioni totali', kpi('Serie viste') === '4' && kpi('Visioni totali') === '5',
      `serie viste ${kpi('Serie viste')}, visioni ${kpi('Visioni totali')}`);
    const chip = modal?.querySelector('.stx-chip[data-opt="includeFuture"]');
    chip?.click();
    check('il filtro resta nella stessa modale e cambia stato',
      chip && chip.isConnected && chip.getAttribute('aria-pressed') === 'false');
    // [v31] I numeri grandi seguono i filtri, sotto resta quello pulito.
    const kpiSub = (label) => [...(modal?.querySelectorAll('.stx-kpi') || [])]
      .find(k => k.querySelector('.stx-kpi-label')?.textContent === label)?.querySelector('.stx-kpi-sub')?.textContent || '';
    check('senza "Da vedere in futuro" i numeri grandi scendono', kpi('Serie viste') === '3' && kpi('Visioni totali') === '4',
      `${kpi('Serie viste')} / ${kpi('Visioni totali')}`);
    check('...e sotto resta il numero pulito', /^2 già viste, più 1 in corso$/.test(kpiSub('Serie viste')) && /^3 già fatte .*più 1 in corso$/.test(kpiSub('Visioni totali')),
      `${kpiSub('Serie viste')} | ${kpiSub('Visioni totali')}`);
    const chipW = modal?.querySelector('.stx-chip[data-opt="includeWatching"]');
    chipW?.click();
    check('con i filtri spenti restano solo le viste', kpi('Serie viste') === '2' && kpi('Visioni totali') === '3',
      `${kpi('Serie viste')} / ${kpi('Visioni totali')}`);
    chipW?.click();
    check('i titoli delle statistiche sono pulsanti', !!modal?.querySelector('button.stx-list-main[data-title]'));

    // [v22] Osservatorio
    const st2 = t.computeStatistics();
    check('orbita: una voce per ogni serie vista o in corso', st2.orbit.length === 3
      && st2.orbit.some(o => o.title === 'W' && o.live) && !st2.orbit.some(o => o.title === 'Z' || o.title === 'F'),
      st2.orbit.map(o => o.title).join(','));
    check('orbita: il tempo di ogni serie (rewatch compreso)',
      st2.orbit.find(o => o.title === 'B')?.min === 1200 && st2.orbit.find(o => o.title === 'W')?.min === 180);
    check('generi con i titoli dietro al conteggio',
      (st2.genres.get('Dramma')?.titles || []).sort().join(',') === 'A,B,W');
    check('spettro con i titoli per fascia', st2.distTitles[4].map(r => r.title).join() === 'A' && st2.distTitles[2].map(r => r.title).join() === 'B');
    check('diario: i titoli finiti per mese', Array.isArray(st2.months[0].finishedTitles) && Array.isArray(st2.months[0].startedTitles));

    const spikes = modal?.querySelectorAll('.stx-spikes .stx-spike[data-i]') || [];
    check('il Nucleo disegna un raggio per serie', spikes.length === 3, `raggi: ${spikes.length}`);
    check("l'anello del tempo ha i suoi pezzi", (modal?.querySelectorAll('.stx-tring .stx-tseg[data-seg]') || []).length >= 2);
    const wrap = modal?.querySelector('.stx-orbit-wrap');
    const readTitle = () => modal?.querySelector('[data-r="title"]');
    wrap?.dispatchEvent(new w5.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    check('frecce sul Nucleo: il lettore mostra la serie', readTitle()?.textContent === 'W' && !readTitle()?.hidden,
      readTitle()?.textContent);
    check('...e la serie e\' accesa', !!modal?.querySelector('.stx-spikes .stx-spike.is-active')
      && modal?.querySelector('.stx-orbit')?.classList.contains('has-spike'));
    wrap?.dispatchEvent(new w5.FocusEvent('blur'));
    check('uscendo dal Nucleo torna il totale', readTitle()?.hidden === true);
    const unitBtn = modal?.querySelector('[data-unit]');
    unitBtn?.click();
    check("l'unita' del lettore cambia (ore, giorni, settimane)", unitBtn?.textContent === 'giorni');

    const pillar = modal?.querySelector('.stx-pillar[data-drill="dist:4"]');
    pillar?.click();
    const drillBox = pillar?.closest('.stx-plate')?.querySelector('.stx-drill');
    check('una colonna dello spettro apre le sue serie',
      drillBox && !drillBox.hidden && [...drillBox.querySelectorAll('.stx-drill-chip[data-title]')].map(b => b.dataset.title).join() === 'A'
      && pillar.getAttribute('aria-expanded') === 'true');
    pillar?.click();
    check('...e un secondo clic la richiude', drillBox?.hidden === true && pillar?.getAttribute('aria-expanded') === 'false');
    check('le colonne vuote non si aprono', !!modal?.querySelector('.stx-pillar[disabled]'));
    const genreRow = modal?.querySelector('.stx-bar-row[data-drill^="genre:"]');
    genreRow?.click();
    check('un genere apre le sue serie',
      (genreRow?.closest('.stx-plate')?.querySelectorAll('.stx-drill-chip') || []).length === 3);

    const ranked = modal?.querySelector('li[data-axes]');
    ranked?.dispatchEvent(new w5.Event('focusin', { bubbles: true }));
    check("l'impronta mostra la serie in classifica",
      modal?.querySelector('.stx-radar-ghost')?.classList.contains('is-on')
      && modal?.querySelector('[data-ghost-label]')?.textContent === ranked?.dataset.axesLabel);
    check('indice delle sezioni', [...(modal?.querySelectorAll('.stx-index [data-goto]') || [])]
      .filter(b => !b.hidden).every(b => modal.querySelector(`#stx-sec-${b.dataset.goto}`)));
    modal?.remove();
    check('nessun suggerimento orfano dopo la chiusura', !doc.querySelector('.stx-tip'));
  };


  // [v24] Serie in piu' categorie e filtro per piattaforma.
  const v24Test = async () => {
    group('10d. v24 in jsdom (serie viste, piattaforme)');
    const d7 = new JSDOM(html, { runScripts: 'outside-only', url: 'https://example.test/' });
    const w7 = d7.window;
    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    w7.firebase = undefined;
    let lastUrl = '';
    w7.fetch = async () => ({ ok: false, status: 503, json: async () => ({}), text: async () => '' });
    w7.matchMedia = () => ({ matches: false, addEventListener: () => {} });
    w7.IntersectionObserver = function () { this.observe = () => {}; this.disconnect = () => {}; };
    w7.requestAnimationFrame = (fn) => setTimeout(fn, 0);
    // Dexter: vista quattro volte, di nuovo in corso, e anche fra le future.
    // Resurrection: stessa serie (stesso ID TMDB) con due titoli diversi.
    w7.localStorage.setItem('tvtracker:guest:data', JSON.stringify([
      { name: 'Sto guardando', shows: [{ title: 'Dexter', tmdbId: 1 }, { title: 'Res a', tmdbId: 2 }, { title: 'Nuova', tmdbId: 3 }] },
      { name: 'Crime', shows: [{ title: 'Dexter', tmdbId: 1, progress: '4' }, { title: 'Res: A', tmdbId: 2, progress: '2' }, { title: 'Sola', tmdbId: 4 }] },
      { name: 'Da vedere in futuro', shows: [{ title: 'Dexter', tmdbId: 1, progress: '0' }, { title: 'Attesa', tmdbId: 5 }, { title: 'A mano' }] },
    ]));
    w7.localStorage.setItem('tvtracker:guest:watchdata', JSON.stringify({
      Dexter: { watchedEpisodes: ['1x1', '1x2', '1x3'] },
      'Res a': { watchedEpisodes: ['1x1'] },
      Nuova: { watchedEpisodes: ['1x1', '1x2'] },
    }));
    const HOOK = `\n;window.__p = { data: () => data, showDetailsCache, computeStatistics, platformOfProvider, platformsFromProviders, isDetailsStale,
      fetchShowDetails, renderPlatformBar, applySearch, render, platformFilter: () => platformFilter };`;
    try { w7.eval(appJs + HOOK); }
    catch (e) { check('app.js si carica per il test v24', false, e.message); return; }
    await wait(200);
    const t = w7.__p, doc = w7.document;
    const det = (id, platforms) => ({ id, number_of_episodes: 10, number_of_seasons: 1, episode_run_time: [60], seasons: [{ season_number: 1, episode_count: 10 }],
      genre_names: ['Crime'], networks: 'HBO', first_air_date: '2010-01-01', status: 'Ended', vote_average: '7.0', platforms });
    t.showDetailsCache.set('Dexter', det(1, ['netflix', 'now']));
    t.showDetailsCache.set('Res a', det(2, ['paramount']));
    t.showDetailsCache.set('Res: A', det(2, ['paramount']));
    t.showDetailsCache.set('Nuova', det(3, ['hbo']));
    t.showDetailsCache.set('Sola', det(4, []));
    t.showDetailsCache.set('Attesa', det(5, undefined));

    // ---- serie viste ----
    const on = t.computeStatistics();
    const off = t.computeStatistics({ includeWatching: false });
    check('serie viste uguali con e senza "Sto guardando"', on.seen === off.seen && on.seen === 3, `${on.seen} / ${off.seen}`);
    check('visioni uguali con e senza "Sto guardando"', on.viewings === off.viewings && on.viewings === 7, `${on.viewings} / ${off.viewings}`);
    check('numeri grandi: un rewatch in corso e\' una visione in piu\', non una serie in piu\'',
      on.seenShown === 6 && on.viewingsShown === 12 && off.seenShown === 5 && off.viewingsShown === 9,
      `${on.seenShown}/${on.viewingsShown}, senza in corso ${off.seenShown}/${off.viewingsShown}`);
    check('una serie in tre categorie conta una volta, anche con due titoli', on.shows === 6, `libreria ${on.shows}`);
    check('gia\' viste e di nuovo in corso: elencate a parte', on.rewatching.join() === 'Dexter,Res a' && on.watching === 3,
      `${on.rewatching.join()} / in corso ${on.watching}`);
    check('i conti tornano: viste + in corso mai finite + da vedere = libreria',
      on.seen + (on.watching - on.rewatching.length) + on.todo === on.shows, `${on.seen}+${on.watching - on.rewatching.length}+${on.todo} vs ${on.shows}`);
    check('il giro in corso di una serie vista e\' tempo di rewatch',
      on.rewatchEpisodes - off.rewatchEpisodes === 4 && on.uniqueEpisodes - off.uniqueEpisodes === 2,
      `rewatch +${on.rewatchEpisodes - off.rewatchEpisodes}, unici +${on.uniqueEpisodes - off.uniqueEpisodes}`);
    check('la tabella Categorie conta Dexter anche in Crime', on.categories.find(c => c.name === 'Crime')?.seen === 3);

    // ---- nomi delle piattaforme ----
    const map = {
      'Netflix': 'netflix', 'Netflix Standard with Ads': 'netflix', 'Amazon Prime Video': 'prime', 'Amazon Prime Video with Ads': 'prime',
      'Amazon Video': null, 'Disney Plus': 'disney', 'Paramount Plus': 'paramount', 'Paramount+ Amazon Channel': 'paramount',
      'HBO Max': 'hbo', 'Max': 'hbo', 'HBO Max Amazon Channel': 'hbo', 'Now TV': 'now', 'NOW': 'now', 'Apple TV Plus': 'apple',
      'Rai Play': 'raiplay', 'Crunchyroll': 'crunchyroll', 'Sky Go': null, 'Timvision': null, 'Maxdome': null,
    };
    const wrong = Object.entries(map).filter(([n, k]) => t.platformOfProvider(n) !== k);
    check('nomi JustWatch riconosciuti (varianti, canali, rebrand)', !wrong.length, wrong.map(([n]) => `${n} -> ${t.platformOfProvider(n)}`).join(', '));
    const pv = (n) => ({ provider_name: n, logo_path: `/${n}.jpg` });
    check('noleggio e acquisto non contano', JSON.stringify(t.platformsFromProviders({
      flatrate: [pv('Netflix')], ads: [pv('Rai Play')], rent: [pv('Apple TV')], buy: [pv('Amazon Video'), pv('Disney Plus')] })) === '["netflix","raiplay"]');
    check('nessuna offerta in Italia: lista vuota, non "non so"', JSON.stringify(t.platformsFromProviders(undefined)) === '[]');
    check('una voce senza piattaforme e\' da riscaricare', t.isDetailsStale('Attesa') === true);

    w7.fetch = async (url) => { lastUrl = String(url); return { ok: true, json: async () => ({ id: 9, name: 'Remota', seasons: [], genres: [],
      'watch/providers': { results: { IT: { flatrate: [pv('Netflix'), pv('HBO Max')] }, US: { flatrate: [pv('Hulu')] } } } }) }; };
    const fresh = await t.fetchShowDetails('Remota', 9, { force: true });
    check('i dettagli chiedono anche le piattaforme', /append_to_response=[^&]*watch\/providers/.test(lastUrl), lastUrl);
    check('...e salvano quelle italiane', JSON.stringify(fresh?.platforms) === '["netflix","hbo"]', JSON.stringify(fresh?.platforms));
    t.showDetailsCache.delete('Remota');
    w7.fetch = async () => ({ ok: false, status: 503, json: async () => ({}) });

    // ---- riga dei filtri ----
    await t.render();
    await wait(50);
    const bar = doc.getElementById('platformBar');
    const chipKeys = [...bar.querySelectorAll('.plat-chip')].map(c => c.dataset.platform);
    check('sei piattaforme sempre, le altre solo se servono', chipKeys.join() === 'netflix,disney,prime,paramount,hbo,now', chipKeys.join());
    const count = (k) => bar.querySelector(`.plat-chip[data-platform="${k}"] .plat-count`)?.textContent.replace(/\D/g, '');
    check('conteggio per serie, non per copia', count('netflix') === '1' && count('paramount') === '1', `${count('netflix')} / ${count('paramount')}`);
    check('attribuzione JustWatch visibile', /JustWatch/.test(bar.querySelector('.plat-note')?.textContent || ''));
    check('nota: i dati in arrivo', /Mancano ancora i dati di 1 serie/.test(bar.querySelector('.plat-note')?.textContent || ''), bar.querySelector('.plat-note')?.textContent);

    const visible = () => [...doc.querySelectorAll('#categoriesContainer .show-card')]
      .filter(c => !c.classList.contains('search-hidden') && c.closest('.category').style.display !== 'none').map(c => c.dataset.title);
    const written = () => [...doc.querySelectorAll('#platformBar .plat-chip')]
      .filter(c => !c.querySelector('.plat-text').classList.contains('sr-only')).map(c => c.dataset.platform).join();
    check('nessuna piattaforma scelta: solo loghi, il nome resta agli screen reader', written() === ''
      && /Netflix\s+1 serie/.test(bar.querySelector('.plat-chip[data-platform="netflix"]').textContent), written());
    const nf = bar.querySelector('.plat-chip[data-platform="netflix"]');
    nf.focus(); nf.click();
    await wait(20);
    check('un chip filtra la libreria, sempre per categorie', visible().join() === 'Dexter,Dexter,Dexter', visible().join());
    check('il chip premuto si vede premuto', doc.querySelector('#platformBar .plat-chip[data-platform="netflix"]')?.getAttribute('aria-pressed') === 'true');
    check('...e tiene il fuoco', doc.activeElement?.dataset?.platform === 'netflix');
    check('nome e numero solo sulla piattaforma scelta', written() === 'netflix', written());
    doc.querySelector('#platformBar .plat-chip[data-platform="hbo"]').click();
    await wait(20);
    check('piu\' chip: una qualsiasi delle piattaforme', visible().join() === 'Dexter,Nuova,Dexter,Dexter', visible().join());
    check('categorie senza risultati nascoste', [...doc.querySelectorAll('#categoriesContainer .category')].filter(c => c.style.display === 'none').length === 0
      && /2<\/b> serie su Netflix o HBO Max/.test(doc.querySelector('.plat-note').innerHTML), doc.querySelector('.plat-note').innerHTML);
    const input = doc.getElementById('searchInput');
    input.value = 'nuo'; input.dispatchEvent(new w7.Event('input'));
    await wait(20);
    check('ricerca e piattaforme si sommano', visible().join() === 'Nuova', visible().join());
    input.value = ''; input.dispatchEvent(new w7.Event('input'));
    await wait(20);
    doc.querySelector('#platformBar .plat-clear').click();
    await wait(20);
    check('"Mostra tutte" toglie il filtro', t.platformFilter().size === 0 && visible().length === 9 && !doc.querySelector('#platformBar .plat-clear'), `${visible().length}`);
    doc.querySelector('#platformBar .plat-chip[data-platform="disney"]').click();
    await wait(20);
    check('piattaforma senza serie: libreria vuota e frase chiara', visible().length === 0
      && /Nessuna serie della libreria su Disney\+/.test(doc.querySelector('.plat-note').textContent));
    doc.querySelector('#platformBar .plat-clear').click();
    t.showDetailsCache.set('Sola', det(4, ['crunchyroll']));
    t.renderPlatformBar();
    check('una piattaforma in piu\' compare quando serve', !!doc.querySelector('#platformBar .plat-chip[data-platform="crunchyroll"]'));
    d7.window.close();
  };

  // [v23] Tipo di categoria, date delle spunte, ritmo, serie ferme, dati
  // orfani, Vetrina: sul codice vero, in jsdom.
  const v23Test = async () => {
    group('10c. v23 in jsdom (libreria, ritmo, orfani, Vetrina)');
    const d6 = new JSDOM(html, { runScripts: 'outside-only', url: 'https://example.test/' });
    const w6 = d6.window;
    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    w6.firebase = undefined;
    w6.fetch = async () => ({ ok: false, status: 503, json: async () => ({}), text: async () => '' });
    w6.matchMedia = () => ({ matches: false, addEventListener: () => {} });
    w6.IntersectionObserver = function () { this.observe = () => {}; this.disconnect = () => {}; };
    w6.requestAnimationFrame = (fn) => setTimeout(fn, 0);
    const iso = (daysAgo) => { const x = new Date(); x.setDate(x.getDate() - daysAgo); return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`; };
    w6.localStorage.setItem('tvtracker:guest:data', JSON.stringify([
      { name: 'In corso adesso', type: 'watching', typeChosen: true, shows: [{ title: 'Veloce', poster: 'https://x/v.jpg' }, { title: 'Ferma', poster: 'https://x/f.jpg' }, { title: 'In pari', poster: 'https://x/p.jpg' }] },
      { name: 'Drama', shows: [{ title: 'Vista', progress: '1', poster: 'https://x/a.jpg' }, { title: 'Altra', progress: '2', poster: 'https://x/b.jpg' }] },
      { name: 'Da vedere in futuro', shows: [] },
    ]));
    w6.localStorage.setItem('tvtracker:guest:watchdata', JSON.stringify({
      Veloce: { watchedEpisodes: ['1x1', '1x2', '1x3', '1x4'], watchedAt: { '1x1': iso(6), '1x2': iso(5), '1x3': iso(4), '1x4': iso(3) }, startedAt: iso(6), lastMarkedAt: Date.now() - 3 * 86400000 },
      Ferma: { watchedEpisodes: ['1x1', '1x2'], startedAt: iso(90), lastMarkedAt: Date.now() - 40 * 86400000 },
      'In pari': { watchedEpisodes: ['1x1', '1x2'], startedAt: iso(10), lastMarkedAt: Date.now() - 30 * 86400000 },
      Vista: { startedAt: iso(20), finishedAt: iso(10) },
      Sparita: { journal: [{ date: iso(1), text: 'nota', id: 'n1' }] },
    }));
    w6.localStorage.setItem('tvtracker:guest:ratings', JSON.stringify({
      Vista: { cast: 8, trama: 8, ambientazione: 8, colonna_sonora: 8, coinvolgimento: 8, average: 8, savedAt: new Date().toISOString() },
      Altra: { cast: 6, trama: 6, ambientazione: 6, colonna_sonora: 6, coinvolgimento: 6, average: 6 },
      Rimossa: { cast: 5, trama: 5, ambientazione: 5, colonna_sonora: 5, coinvolgimento: 5, average: 5 },
    }));
    const HOOK = `\n;window.__v = { data: () => data, watch: () => watchData, ratings: () => ratingsData, showDetailsCache, categoryTypeOf, ensureSchema, markEpisode, markSeason,
      paceOf, etaLabel, limboOf, orphanEntries, forgetOrphans, viewingDays, rewindOf, openVetrina, shelfItems, buildActionsMenuItems, render, titleInitials, VTR_PANELS };`;
    try { w6.eval(appJs + HOOK); }
    catch (e) { check('app.js si carica per il test v23', false, e.message); return; }
    await wait(200);
    const t = w6.__v, doc = w6.document;
    const det = (n, extra = {}) => ({ number_of_episodes: n, number_of_seasons: 1, episode_run_time: [30], seasons: [{ season_number: 1, episode_count: n }],
      genre_names: ['Dramma', 'Crime'], networks: 'HBO', first_air_date: '2015-01-01', status: 'Ended', vote_average: '7.0',
      cast: [{ name: 'Attrice Ricorrente' }, { name: 'Altro' }], origin_country: ['IT'], original_language: 'it', ...extra });
    t.showDetailsCache.set('Veloce', det(10));
    t.showDetailsCache.set('Ferma', det(10));
    t.showDetailsCache.set('In pari', det(4, { status: 'Returning Series', last_episode_to_air: { season_number: 1, episode_number: 2, air_date: iso(20) }, next_episode_to_air: { season_number: 1, episode_number: 3, air_date: iso(-7) } }));
    t.showDetailsCache.set('Vista', det(8));
    t.showDetailsCache.set('Altra', det(6, { origin_country: ['US'], original_language: 'en' }));

    const lib = t.data();
    check('tipo scelto: vale anche se il nome non lo dice', t.categoryTypeOf(lib[0]) === 'watching');
    lib[0].name = 'Rinominata';
    t.ensureSchema();
    check('...e sopravvive a ensureSchema e a una rinomina', lib[0].type === 'watching' && t.categoryTypeOf(lib[0]) === 'watching');
    check('senza scelta il tipo si deduce ancora dal nome', t.categoryTypeOf(lib[2]) === 'future' && t.categoryTypeOf(lib[1]) === 'custom');

    t.markEpisode('Vista', 1, 1, true);
    const today = iso(0);
    check('la spunta salva la data di oggi', t.watch().Vista.watchedAt?.['1x1'] === today);
    t.markEpisode('Vista', 1, 1, false);
    check('togliendo la spunta sparisce anche la data', !t.watch().Vista.watchedAt);
    t.markSeason('Altra', 1, 3, true);
    check('la stagione intera prende la data di oggi', Object.values(t.watch().Altra.watchedAt || {}).length === 3);

    const pace = t.paceOf('Veloce');
    check('ritmo dalle spunte recenti', pace && pace.basis === 'recent' && pace.airedLeft === 6 && pace.eta, JSON.stringify(pace));
    check('fine prevista a parole', /^Al tuo ritmo la finisci verso il |domani/.test(t.etaLabel(pace)), t.etaLabel(pace));
    check('serie ferma da settimane', t.limboOf('Ferma')?.weeks >= 5);
    check('in pari con le uscite non e\' ferma', t.limboOf('In pari') === null && t.etaLabel(t.paceOf('In pari')) === 'In pari con le uscite');
    check('una serie seguita adesso non e\' ferma', t.limboOf('Veloce') === null);

    const orphans = t.orphanEntries().map(o => o.title).sort().join(',');
    check('dati orfani: voti e diario senza serie', orphans === 'Rimossa,Sparita', orphans);
    const undo = await t.forgetOrphans(['Rimossa']);
    check('cancellati...', !t.ratings().Rimossa && t.orphanEntries().length === 1);
    await undo();
    check('...e ripresi con Annulla', !!t.ratings().Rimossa && t.orphanEntries().length === 2);
    const menu = t.buildActionsMenuItems();
    check('menu ⋮: dati orfani e, in fondo, Reset in rosso',
      menu.some(i => i.label === 'Dati orfani (2)') && menu[menu.length - 1].danger && /^Reset/.test(menu[menu.length - 1].label));

    const days = t.viewingDays();
    const veloceDays = [...days.values()].filter(d => d.titles.has('Veloce') && d.exact > 0).length;
    check('calendario: le spunte con data contano come esatte', veloceDays === 4, String(veloceDays));
    const vistaEst = [...days.values()].reduce((a, d) => a + (d.titles.get('Vista') || 0), 0);
    check('calendario: gli episodi senza data si stimano dal diario', Math.abs(vistaEst - 8) < 1e-6, String(vistaEst));
    const rw = t.rewindOf(new Date().getFullYear(), days);
    check('Rewind: la serie finita e il voto dell\'anno', rw.finished.includes('Vista') && rw.best?.t === 'Vista' && rw.votes >= 1);
    check('iniziali del segnaposto', t.titleInitials('The Walking Dead') === 'WD' && t.titleInitials('I Simpson') === 'S');

    await t.render();
    await wait(50);
    const resume = doc.getElementById('resumeContainer');
    check('Riprendi da qui segue il tipo, non il nome', (resume?.querySelectorAll('.resume-card') || []).length === 3);
    check('Riprendi da qui: la fine prevista', /Al tuo ritmo la finisci/.test(resume?.textContent || ''));
    check('Riprendi da qui: la serie ferma con le due scelte',
      !!resume?.querySelector('.resume-card.is-stalled [data-park="Ferma"]') && !!resume?.querySelector('[data-snooze="Ferma"]'));
    check('il pulsante del tipo sta nell\'intestazione di ogni categoria', doc.querySelectorAll('.cat-type-btn').length === 3);
    check('form "aggiungi a mano" chiuso', [...doc.querySelectorAll('.add-show-form')].every(f => f.hidden));
    doc.querySelector('.add-show-toggle')?.click();
    check('...si apre dal suo pulsante', doc.querySelector('.add-show-form')?.hidden === false
      && doc.querySelector('.add-show-toggle')?.getAttribute('aria-expanded') === 'true');

    t.openVetrina();
    await wait(30);
    const vm = [...doc.querySelectorAll('.modal-overlay')].pop();
    const tabs = [...(vm?.querySelectorAll('.vtr-tab') || [])];
    check('Vetrina: dieci schede', tabs.length === 10);
    const broken = [];
    for (const tab of tabs) {
      tab.click();
      await wait(5);
      const panel = vm.querySelector('.vtr-panel');
      if (tab.getAttribute('aria-selected') !== 'true' || !panel.textContent.trim() || /non si è potuta disegnare/.test(panel.textContent)) broken.push(tab.dataset.panel);
    }
    check('Vetrina: ogni scheda si disegna', !broken.length, broken.join(', '));
    tabs[0].click(); await wait(5);
    const vbox = [...vm.querySelectorAll('.vtk-box')];
    check('Videoteca: un cofanetto per serie vista o in corso, nessuna da vedere',
      vbox.length === t.shelfItems().length && vbox.length > 0 && t.shelfItems().every(x => !/da vedere|futuro/i.test(x.cat)));
    check('...un solo punto di Tab per scaffale', [...vm.querySelectorAll('.vtk-bay')].every(b => b.querySelectorAll('[tabindex="0"]').length === 1));
    vm.querySelector('[data-order="vote"]').click();
    check('...per voto: le stesse serie, su altri scaffali', vm.querySelectorAll('.vtk-box').length === vbox.length && vm.querySelector('[data-order="vote"]').getAttribute('aria-pressed') === 'true');
    const vista = [...vm.querySelectorAll('.vtk-box')].find(b => /^Vista,/.test(b.getAttribute('aria-label')));
    vista.click(); await wait(5);
    const view = doc.querySelector('.vtk-view');
    check('...un tocco estrae il cofanetto: sei facce, voto sul retro',
      view?.querySelectorAll('.vtk-face').length === 6 && /il tuo voto/.test(view.querySelector('.vtk-back').textContent) && vista.classList.contains('is-out'));
    doc.dispatchEvent(new w6.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await wait(520);
    check('...Esc lo rimette a posto e la Vetrina resta aperta', !doc.querySelector('.vtk-view') && !vista.classList.contains('is-out') && doc.body.contains(vm));
    tabs[1].click(); await wait(5);
    check('Rewind: l\'anno e la serie migliore', /Nel \d{4} hai passato/.test(vm.textContent) && !!vm.querySelector('.vtr-hl-title[data-title="Vista"]'));
    tabs.find(x => x.dataset.panel === 'passport').click(); await wait(5);
    check('Passaporto: un timbro per paese', vm.querySelectorAll('.vtr-stamp').length === 2);
    vm.querySelector('.vtr-stamp')?.click();
    check('...che apre le sue serie', (vm.querySelector('.vtr-stamps')?.closest('.stx-plate')?.querySelectorAll('.stx-drill-chip') || []).length >= 1);
    tabs.find(x => x.dataset.panel === 'guess').click(); await wait(5);
    const opts = [...vm.querySelectorAll('.vtr-guess-opt')];
    check('Indovina: quattro risposte', opts.length === 4);
    opts[0]?.click();
    check('...una risposta rivela quella giusta', !!vm.querySelector('.vtr-guess-opt.is-right') && !!vm.querySelector('.vtr-guess-next'));
    tabs[1].focus();
    tabs[1].dispatchEvent(new w6.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    check('Vetrina: le frecce cambiano scheda', tabs[2].getAttribute('aria-selected') === 'true');
    vm.remove();
    check('chiusa la Vetrina non resta nulla in <body>', !doc.querySelector('.stx-tip') && !doc.querySelector('.vtr-modal'));
  };

  // [v36] Le serie di Samuele seguono il file sul sito. La copia che l'ospite
  // riceveva prima della v36 si toglie solo se non l'aveva toccata.
  const seedRefreshTest = async () => {
    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    const seedA = { app: 'tvtracker', version: 2, data: [{ name: 'Drama', shows: [{ title: 'Uno' }] }],
      ratings: { Uno: { cast: 7, trama: 7, ambientazione: 7, colonna_sonora: 7, coinvolgimento: 7, average: 7 } }, watch: {} };
    const seedB = JSON.parse(JSON.stringify(seedA));
    seedB.data[0].shows.push({ title: 'Due' });
    const seedC = JSON.parse(JSON.stringify(seedB));
    seedC.data[0].shows.push({ title: 'Tre' });
    const boot = async (seed, storage = {}) => {
      const d = new JSDOM(html, { runScripts: 'outside-only', url: 'https://example.test/' });
      const win = d.window;
      win.firebase = undefined;
      win.fetch = async (url) => String(url).includes('Samuele-data.json')
        ? { ok: true, text: async () => JSON.stringify(seed) }
        : { ok: false, status: 503, json: async () => ({}), text: async () => '' };
      win.matchMedia = () => ({ matches: false, addEventListener: () => {} });
      win.IntersectionObserver = function () { this.observe = () => {}; this.disconnect = () => {}; };
      win.requestAnimationFrame = (fn) => setTimeout(fn, 0);
      for (const [k, v] of Object.entries(storage)) win.localStorage.setItem(k, v);
      win.eval(appJs);
      await wait(250);
      const out = {};
      for (let i = 0; i < win.localStorage.length; i++) { const k = win.localStorage.key(i); out[k] = win.localStorage.getItem(k); }
      return out;
    };
    const titles = (store, scope = 'creator') => JSON.parse(store[`tvtracker:${scope}:data`] || '[]').flatMap(c => c.shows.map(s => s.title));
    try {
      const s1 = await boot(seedA);
      check('primo avvio: serie di Samuele caricate e timbrate', titles(s1).join() === 'Uno' && !!s1['tvtracker:creator:seed']);
      const s2 = await boot(seedB, s1);
      check('file cambiato: la copia locale si aggiorna', titles(s2).join() === 'Uno,Due', titles(s2).join());

      // Copia della v35, intatta: l'impronta 'hash' e' quella calcolata allora.
      const v35 = {
        'tvtracker:guest:migrated': '1',
        'tvtracker:guest:data': JSON.stringify([{ name: 'Drama', id: 'c', type: 'normal', shows: [{ title: 'Uno', id: 's', tags: [], addedAt: '2026-01-01' }] }]),
        'tvtracker:guest:ratings': JSON.stringify(seedA.ratings),
        'tvtracker:guest:watchdata': '{}',
        'tvtracker:guest:seed': JSON.stringify({ seed: 'x', hash: '6820451a' }),
      };
      const s3 = await boot(seedC, v35);
      check('copia v35 mai toccata: l\'ospite riparte dalle serie di Samuele',
        titles(s3).join() === 'Uno,Due,Tre' && s3['tvtracker:guest:data'] === undefined && s3['tvtracker:guest:ratings'] === undefined);
      const touched = { ...v35, 'tvtracker:guest:ratings': JSON.stringify({ Uno: { ...seedA.ratings.Uno, average: 9 } }) };
      const s4 = await boot(seedC, touched);
      check('copia v35 con un voto cambiato: resta la lista dell\'ospite',
        titles(s4, 'guest').join() === 'Uno' && JSON.parse(s4['tvtracker:guest:ratings']).Uno.average === 9 && !s4['tvtracker:creator:data']);
      const { 'tvtracker:guest:seed': _stamp, ...legacy } = v35;
      const s5 = await boot(seedB, legacy);
      check('copia senza timbro (prima della v16): non si tocca', titles(s5, 'guest').join() === 'Uno');
    } catch (e) { check('test della vetrina completato', false, e.message); }
  };


  // [v17] Avvio con la cache dei dettagli vecchia: si disegna SUBITO con quella,
  // poi si rinfrescano in background le serie in corso e si ridisegna.
  const startupTest = async () => {
    group('12. Avvio veloce e dati aggiornati (v17)');
    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    const DAY = 86400000;
    const inDays = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };
    const tmdb = (id, eps, extra = {}) => ({
      id, name: `S${id}`, overview: '', poster_path: `/p${id}.jpg`, vote_average: 8, first_air_date: '2020-01-01',
      number_of_episodes: eps, genres: [], status: 'Returning Series', networks: [], episode_run_time: [40],
      seasons: [{ season_number: 1, episode_count: eps, name: 'Stagione 1' }],
      next_episode_to_air: { air_date: inDays(5), season_number: 1, episode_number: eps, name: 'nuovo' },
      credits: { cast: [] }, videos: { results: [] }, ...extra,
    });
    const boot = async (storage, routes) => {
      const d = new JSDOM(html, { runScripts: 'outside-only', url: 'https://example.test/' });
      const win = d.window;
      const asked = [];
      win.firebase = undefined;
      win.fetch = async (url) => {
        const u = String(url);
        asked.push(u);
        for (const [needle, body] of routes) if (u.includes(needle)) return { ok: true, json: async () => body, text: async () => JSON.stringify(body) };
        return { ok: true, json: async () => ({ results: [] }), text: async () => '[]' };
      };
      win.matchMedia = () => ({ matches: false, addEventListener: () => {} });
      win.IntersectionObserver = function () { this.observe = () => {}; this.disconnect = () => {}; };
      win.requestAnimationFrame = (fn) => setTimeout(fn, 0);
      for (const [k, v] of Object.entries(storage)) win.localStorage.setItem(k, v);
      win.eval(appJs);
      return { win, doc: win.document, asked };
    };
    const old = Date.now() - 2 * DAY;
    const recent = Date.now() - 1 * DAY;
    const lib = [
      { name: 'Sto guardando', shows: [
        { title: 'In corso', tmdbId: 1, seasons_count: 1, poster: 'https://x/p1.jpg' },
        { title: 'Mai scaricata', tmdbId: 3, seasons_count: 1, poster: 'https://x/p3.jpg' },
      ] },
      { name: 'Finite', shows: [{ title: 'Chiusa', tmdbId: 2, seasons_count: 1, poster: 'https://x/p2.jpg' }] },
    ];
    const cache = {
      'In corso': { ts: old, data: { v: 2, id: 1, title: 'In corso', seasons: [{ season_number: 1, episode_count: 8 }], status: 'Returning Series', next_episode_to_air: null, genre_ids: [], platforms: [] } },
      'Chiusa':   { ts: recent, data: { v: 2, id: 2, title: 'Chiusa', seasons: [{ season_number: 1, episode_count: 6 }], status: 'Ended', next_episode_to_air: null, genre_ids: [], platforms: [] } },
    };
    try {
      const { win, doc, asked } = await boot({
        'tvtracker:guest:migrated': '1',
        'tvtracker:guest:data': JSON.stringify(lib),
        'tvtracker:guest:watchdata': JSON.stringify({ 'In corso': { currentSeason: 1, currentEpisode: 3 }, 'Mai scaricata': { currentSeason: 1, currentEpisode: 1 } }),
        'tvtracker-details-cache': JSON.stringify(cache),
      }, [['/tv/1?', tmdb(1, 10)], ['/tv/3?', tmdb(3, 4)]]);

      await wait(30);
      const label = (title) => [...doc.querySelectorAll('.resume-card')].find(c => c.dataset.title === title)?.querySelector('.resume-bar-label')?.textContent || '';
      check('primo disegno con la cache vecchia, senza aspettare la rete', /3 di 8/.test(label('In corso')), label('In corso'));

      await wait(500);
      check('la serie in corso viene riscaricata', asked.some(u => u.includes('/tv/1?')));
      check('una serie finita scaricata ieri non viene riscaricata', !asked.some(u => u.includes('/tv/2?')));
      check('...e ridisegnata con gli episodi nuovi', /3 di 10/.test(label('In corso')), label('In corso'));
      check('dettagli di una serie con tmdbId gia\' noto: "Riprendi da qui" si aggiorna',
        /1 di 4/.test(label('Mai scaricata')), label('Mai scaricata') || 'nessuna barra');
      check('il prossimo episodio compare in "Prossime uscite"', doc.querySelectorAll('.upcoming-card').length === 2);

      await wait(1100); // salvataggio raggruppato della cache
      const stored = JSON.parse(win.localStorage.getItem('tvtracker-details-cache') || '{}');
      check('l\'ora di download si aggiorna solo per le voci riscaricate',
        stored['In corso']?.ts > old && stored['Chiusa']?.ts === recent,
        `In corso: ${stored['In corso']?.ts}, Chiusa: ${stored['Chiusa']?.ts} (attesa ${recent})`);
    } catch (e) { check('test dell\'avvio con cache vecchia completato', false, e.message); }

    // Ultimo account usato: si apre il suo scomparto, non quello dell'ospite,
    // e non si scarica la libreria di partenza.
    try {
      const accLib = [{ name: 'Drama', shows: [{ title: 'Serie account', poster: 'https://x/a.jpg' }] }];
      const { win, doc, asked } = await boot({
        'tvtracker:guest:migrated': '1',
        'tvtracker-last-scope': 'u1',
        'tvtracker:u1:data': JSON.stringify(accLib),
        'tvtracker:u1:data-ts': '123',
        'tvtracker-details-cache': JSON.stringify({ 'Serie account': { ts: Date.now(), data: { v: 2, id: 77, seasons: [], status: 'Ended', genre_ids: [], platforms: [] } } }),
      }, []);
      await wait(150);
      const titles = [...doc.querySelectorAll('.show-card')].map(c => c.dataset.title);
      check('avvio nello scomparto dell\'ultimo account', JSON.stringify(titles) === '["Serie account"]', JSON.stringify(titles));
      check('...senza scaricare la libreria dell\'ospite', !asked.some(u => u.includes('Samuele-data.json')));
      await wait(50);
      check('il riempimento di tmdbId non alza il timestamp della libreria',
        win.localStorage.getItem('tvtracker:u1:data-ts') === '123'
        && JSON.parse(win.localStorage.getItem('tvtracker:u1:data'))[0].shows[0].tmdbId === 77);
    } catch (e) { check('test dello scomparto ricordato completato', false, e.message); }

    // Sincronizzazione nello scomparto ricordato: niente get() di controllo,
    // diario remoto piu' nuovo -> ridisegno; locale piu' nuovo -> rimandato su.
    try {
      const d = new JSDOM(html, { runScripts: 'outside-only', url: 'https://example.test/' });
      const win = d.window;
      const snaps = {}; const sets = { shows: [], ratings: [], watch: [] }; let gets = 0; const authCbs = [];
      const doc = (id) => ({
        get: async () => { gets++; return { exists: true, data: () => ({ data: [], ts: 1 }) }; },
        set: async (payload) => { sets[id].push(payload); },
        delete: async () => {},
        onSnapshot: (cb) => { snaps[id] = cb; return () => {}; },
      });
      win.firebase = {
        initializeApp: () => {},
        firestore: Object.assign(() => ({ collection: () => ({ doc: () => ({ collection: () => ({ doc: (id) => doc(id === 'watchdata' ? 'watch' : id) }) }) }) }),
          { FieldValue: { serverTimestamp: () => 'TS' } }),
        auth: Object.assign(() => ({ onAuthStateChanged: (cb) => authCbs.push(cb), getRedirectResult: () => Promise.resolve(null), signOut: async () => {} }),
          { GoogleAuthProvider: function () {} }),
      };
      win.fetch = async () => ({ ok: true, json: async () => ({ results: [] }), text: async () => '[]' });
      win.matchMedia = () => ({ matches: false, addEventListener: () => {} });
      win.IntersectionObserver = function () { this.observe = () => {}; this.disconnect = () => {}; };
      win.requestAnimationFrame = (fn) => setTimeout(fn, 0);
      const lib = [{ name: 'Sto guardando', shows: [{ id: 'a', title: 'Serie X', tags: [], addedAt: '2026-01-01', tmdbId: 9, seasons_count: 1, poster: 'https://x/9.jpg' }], id: 'c', type: 'watching' }];
      const ls = win.localStorage;
      ls.setItem('tvtracker:guest:migrated', '1');
      ls.setItem('tvtracker-last-scope', 'u9');
      ls.setItem('tvtracker:u9:data', JSON.stringify(lib));
      ls.setItem('tvtracker:u9:data-ts', '500');
      ls.setItem('tvtracker:u9:ratings', '{}'); ls.setItem('tvtracker:u9:ratings-ts', '900');
      ls.setItem('tvtracker:u9:watchdata', JSON.stringify({ 'Serie X': { currentSeason: 1, currentEpisode: 1 } }));
      ls.setItem('tvtracker:u9:watchdata-ts', '500');
      ls.setItem('tvtracker-details-cache', JSON.stringify({ 'Serie X': { ts: Date.now(), data: { v: 2, id: 9, seasons: [{ season_number: 1, episode_count: 10 }], status: 'Returning Series', genre_ids: [], platforms: [] } } }));
      win.eval(appJs);
      await wait(80);
      await authCbs[0]({ uid: 'u9', isAnonymous: false, displayName: 'T' });
      check('account gia\' noto: nessuna get() prima dei listener', gets === 0 && !!snaps.watch && !!snaps.shows);
      const label = () => win.document.querySelector('.resume-bar-label')?.textContent || '';
      await wait(250); // qualunque render dovuto all'accesso e' finito
      // Episodi segnati sul telefono: snapshot piu' recente del locale.
      snaps.watch({ exists: true, data: () => ({ data: { 'Serie X': { currentSeason: 1, currentEpisode: 6 } }, ts: 800 }) });
      await wait(250);
      check('episodi segnati altrove: la pagina si ridisegna da sola', /6 di 10/.test(label()), label());
      // Voti cambiati qui prima che partisse la sincronizzazione: il cloud e' piu' vecchio.
      snaps.ratings({ exists: true, data: () => ({ data: { Vecchia: { average: 5 } }, ts: 100 }) });
      await wait(30);
      check('modifica locale piu\' recente del cloud: viene rimandata su',
        sets.ratings.length === 1 && sets.ratings[0].ts === 900 && JSON.stringify(sets.ratings[0].data) === '{}');
    } catch (e) { check('test della sincronizzazione nello scomparto ricordato completato', false, e.message); }

    // Scomparto ricordato senza dati su questo browser: si torna all'ospite.
    try {
      const { win } = await boot({ 'tvtracker:guest:migrated': '1', 'tvtracker-last-scope': 'sconosciuto',
        'tvtracker:guest:data': JSON.stringify([{ name: 'X', shows: [{ title: 'Ospite' }] }]) }, []);
      await wait(100);
      check('scomparto ricordato senza dati: si apre l\'ospite',
        [...win.document.querySelectorAll('.show-card')].map(c => c.dataset.title).join() === 'Ospite');
    } catch (e) { check('test dello scomparto sconosciuto completato', false, e.message); }
  };

  const serviceWorkerTest = async () => {
    group('11. Service worker (eseguito in una sandbox)');
    const vm = require('vm');
    const store = new Map();
    const noSearch = (u) => u.split('?')[0];
    const cache = {
      put: async (req, res) => { store.set(req.url, res); },
      match: async (req) => store.get(req.url),
    };
    const cachesMock = {
      open: async () => cache,
      match: async (req, opts = {}) => opts.ignoreSearch
        ? [...store.entries()].find(([k]) => noSearch(k) === noSearch(req.url))?.[1]
        : store.get(req.url),
      keys: async () => [], delete: async () => true,
    };
    let net = async () => { throw new Error('offline'); };
    const listeners = {};
    const sandbox = {
      self: { addEventListener: (t, fn) => { listeners[t] = fn; }, skipWaiting() {}, clients: { claim: async () => {} } },
      caches: cachesMock, fetch: (req) => net(req), URL, Request, Response, console, setTimeout,
    };
    vm.createContext(sandbox);
    try { vm.runInContext(sw, sandbox); }
    catch (e) { check('sw.js si carica', false, e.message); return; }

    const dispatch = async (url, accept = '*/*') => {
      const req = new Request(url, { headers: { accept } });
      let responded = null; const waits = [];
      listeners.fetch({ request: req, respondWith: (p) => { responded = Promise.resolve(p); }, waitUntil: (p) => waits.push(p) });
      const res = responded ? await responded : undefined;
      await Promise.all(waits);
      return res;
    };
    // Risposta opaca: e' quello che arriva a <link>/<script> senza crossorigin.
    const opaque = (tag) => ({ ok: false, type: 'opaque', status: 0, tag, clone() { return this; } });
    const ok = (body) => new Response(body, { status: 200 });

    // [v23] Font e icone sono file del sito: ramo cache-first degli asset.
    // Google Fonts e cdnjs non vengono piu' contattati.
    const FA   = 'https://example.test/vendor/fontawesome/css/solid.min.css';
    const WOFF = 'https://example.test/fonts/sora-latin.woff2';
    const FB   = 'https://www.gstatic.com/firebasejs/10.13.1/firebase-app-compat.js';
    const FS   = 'https://firestore.googleapis.com/google.firestore.v1.Firestore/Listen/channel?x=1';
    const AUTH = 'https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=k';
    const settle = () => new Promise(r => setTimeout(r, 5));

    net = async (req) => req.url.startsWith('https://example.test/') ? ok('asset') : (req.url.includes('googleapis.com/') ? ok('api') : opaque('v1'));
    await dispatch(FA); await dispatch(WOFF); await dispatch(FB);
    await dispatch(FS); await dispatch(AUTH);
    await settle();
    check('le icone (file del sito) finiscono in cache', store.has(FA));
    check('i file dei font finiscono in cache', store.has(WOFF));
    check('l\'SDK Firebase finisce in cache', store.has(FB));
    check('Firestore resta fuori dalla cache', !store.has(FS));
    check('l\'autenticazione resta fuori dalla cache', !store.has(AUTH));
    check('Google Fonts e cdnjs non sono piu\' asset fissati',
      !/fonts\.googleapis\.com|fonts\.gstatic\.com|cdnjs\.cloudflare\.com/.test(sw.replace(/\/\/.*$/gm, '')));

    net = async () => { throw new Error('offline'); };
    const offFA = await dispatch(FA), offFB = await dispatch(FB);
    check('offline: icone e SDK arrivano dalla cache', !!offFA && offFA.status !== 504 && offFB?.tag === 'v1');
    const offFS = await dispatch(FS);
    check('offline: Firestore riceve un 503, non una copia vecchia', offFS?.status === 503);

    // stale-while-revalidate sull'SDK: si serve la copia, intanto la si aggiorna
    net = async () => opaque('v2');
    const stale = await dispatch(FB);
    check('si serve subito la copia in cache', stale?.tag === 'v1');
    check('...e intanto la cache si aggiorna', store.get(FB)?.tag === 'v2');

    const other = 'https://www.gstatic.com/qualcosaltro.js';
    net = async () => opaque('x');
    await dispatch(other);
    check('su gstatic solo /firebasejs/ e\' considerato fisso', !store.has(other));
  };

  // [v18] Il motore delle notifiche, eseguito davvero in una sandbox: date,
  // testi, registro, fotografia delle stagioni, silenzio notturno, raccolta in
  // un riepilogo, stato in Cache Storage, click e giro in background.
  const coreSrc = fs.existsSync(path.join(ROOT, 'notify-core.js')) ? read('notify-core.js') : '';
  const fakeCaches = () => {
    const stores = new Map();
    return {
      stores,
      open: async (name) => {
        if (!stores.has(name)) stores.set(name, new Map());
        const m = stores.get(name);
        // Come la Cache vera: ogni match restituisce una Response nuova (il
        // corpo di una Response si legge una volta sola).
        return { match: async (u) => (m.has(String(u)) ? new Response(m.get(String(u))) : undefined), put: async (u, r) => { m.set(String(u), await r.text()); } };
      },
      keys: async () => [...stores.keys()],
      delete: async (n) => stores.delete(n),
      match: async () => undefined,
    };
  };
  const loadCore = (extra = {}) => {
    const ctx = { console, URL, URLSearchParams, Response, Request, setTimeout, location: { href: 'https://example.test/tv/index.html' }, ...extra };
    ctx.self = ctx;
    require('vm').createContext(ctx);
    require('vm').runInContext(coreSrc, ctx);
    return ctx;
  };
  const isoIn = (n, base = new Date()) => { const d = new Date(base); d.setDate(d.getDate() + n); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  const at = (y, m, d, h = 12) => new Date(y, m - 1, d, h, 0, 0);

  const notifyEngineTest = async () => {
    group('13. Notifiche: il motore (v18)');
    if (!coreSrc) { check('notify-core.js presente per i test del motore', false); return; }
    const T = loadCore().TVNotify;
    const NOW = at(2026, 10, 14, 12);                     // mercoledi'
    const d = (n) => isoIn(n, NOW);
    const ep = (s, e, day, name = '') => ({ air_date: d(day), season_number: s, episode_number: e, name, still_path: '/st.jpg' });
    const seasons = (...counts) => counts.map((c, i) => ({ season_number: i + 1, episode_count: c, air_date: d(-300 + i) }));
    const run = (shows, details, state = T.normalizeState({}), opts = {}) =>
      ({ state, ...T.evaluate({ library: { shows }, details: (s) => details[s.t] || null, state, now: opts.now || NOW, background: !!opts.background }) });
    const titles = (r) => r.notes.map(n => n.title);

    // --- conti di base ---
    const det4 = { seasons: seasons(10, 10), last_episode_to_air: ep(2, 5, -3) };
    check('nextAfter passa alla stagione successiva', JSON.stringify(T.nextAfter({ s: 1, e: 10 }, det4)) === '{"s":2,"e":1}');
    check('nextAfter: fine serie = null', T.nextAfter({ s: 2, e: 10 }, det4) === null);
    check('airedAfter conta gli usciti dopo la posizione', T.airedAfter({ s: 1, e: 8 }, det4) === 7, String(T.airedAfter({ s: 1, e: 8 }, det4)));
    check('airedAfter: in pari = 0', T.airedAfter({ s: 2, e: 5 }, det4) === 0);
    check('relativeDay: ieri, domani, giorno della settimana',
      T.relativeDay(d(-1), NOW) === 'ieri' && T.relativeDay(d(1), NOW) === 'domani' && T.relativeDay(d(-2), NOW) === 'lunedì');

    // --- episodio di oggi: quattro testi diversi ---
    const W = (t, id, pos, extra = {}) => ({ t, id, kind: 'watching', pos, marked: 0, poster: `https://img/${id}.jpg`, ...extra });
    let r = run([
      W('Pari', 1, { s: 2, e: 4 }),
      W('Indietro', 2, { s: 2, e: 1 }),
      W('Ritorno', 3, { s: 1, e: 8 }),
      { t: 'Debutto', id: 4, kind: 'backlog', pos: null },
    ], {
      Pari:     { seasons: seasons(8, 10), next_episode_to_air: ep(2, 5, 0, 'Uno'), last_episode_to_air: ep(2, 4, -7) },
      Indietro: { seasons: seasons(8, 10), next_episode_to_air: ep(2, 5, 0, 'Episodio 5'), last_episode_to_air: ep(2, 4, -7) },
      Ritorno:  { seasons: seasons(8, 10), next_episode_to_air: ep(2, 1, 0, 'Si riparte'), last_episode_to_air: ep(1, 8, -300) },
      Debutto:  { seasons: seasons(8), next_episode_to_air: ep(1, 1, 0, 'Pilota') },
    });
    const byTitle = (r, piece) => r.notes.find(n => n.title.includes(piece));
    check('uscita normale: S2E5 e "sei in pari"', /S2E5 «Uno»[\s\S]*Sei in pari/.test(byTitle(r, 'Pari')?.body || ''), byTitle(r, 'Pari')?.body);
    check('uscita: "ti mancano N episodi" se sei indietro', /mancano 3 episodi/.test(byTitle(r, 'Indietro')?.body || ''));
    check('il titolo generico "Episodio 5" non viene ripetuto', !/«Episodio 5»/.test(byTitle(r, 'Indietro')?.body || ''));
    check('ritorno di stagione: testo dedicato', /è tornata/.test(byTitle(r, 'Ritorno')?.title || '') && /stagione 2/.test(byTitle(r, 'Ritorno')?.body || ''));
    check('debutto da "Da vedere": avvisato', /Debutta oggi: Debutto/.test(titles(r).join('|')));
    check('immagine grande dal fotogramma, locandina come icona',
      byTitle(r, 'Pari')?.image === 'https://image.tmdb.org/t/p/w780/st.jpg' && byTitle(r, 'Pari')?.icon === 'https://img/1.jpg');
    check('badge: serie in corso con episodi usciti da vedere', r.badge === 1, String(r.badge));

    r = run([W('Finale', 5, { s: 1, e: 9 }), { t: 'Futura', id: 6, kind: 'backlog' }], {
      Finale: { seasons: seasons(10), next_episode_to_air: ep(1, 10, 0, 'Fine'), last_episode_to_air: ep(1, 9, -7) },
      Futura: { seasons: seasons(10), next_episode_to_air: ep(1, 4, 0) },
    });
    check('finale di stagione: testo dedicato', /Finale di stagione: Finale/.test(titles(r).join('|')));
    check('"Da vedere": un episodio qualsiasi non si notifica', !titles(r).some(t => t.includes('Futura')));

    // --- "L'hai visto?" ---
    const remindDet = { seasons: seasons(10), last_episode_to_air: ep(1, 5, -1, 'Ieri sera') };
    r = run([W('Visto', 7, { s: 1, e: 4 })], { Visto: remindDet });
    const rem = r.notes.find(n => n.kind === 'reminder');
    check('promemoria il giorno dopo l\'uscita del tuo prossimo episodio', !!rem && /ieri/.test(rem.body), rem?.body);
    check('...con i pulsanti "Visto" e "Non ancora" e l\'episodio da segnare',
      rem && rem.actions.join() === 'mark,later' && rem.mark.s === 1 && rem.mark.e === 5);
    r = run([W('Visto', 7, { s: 1, e: 4 }, { marked: NOW.getTime() - 3600000 })], { Visto: remindDet });
    check('niente promemoria se hai segnato qualcosa dopo l\'uscita', !r.notes.some(n => n.kind === 'reminder'));
    r = run([W('Visto', 7, { s: 1, e: 3 })], { Visto: remindDet });
    check('niente promemoria se l\'episodio uscito non e\' il tuo prossimo', !r.notes.some(n => n.kind === 'reminder'));
    r = run([W('Visto', 7, { s: 1, e: 4 })], { Visto: { ...remindDet, last_episode_to_air: ep(1, 5, -9) } });
    check('niente promemoria oltre i sette giorni', !r.notes.some(n => n.kind === 'reminder'));

    // --- stagioni: fotografia, novita', data, stato ---
    const st = T.normalizeState({});
    const followed = [{ t: 'Seguita', id: 9, kind: 'followed', pos: null }];
    r = run(followed, { Seguita: { status: 'Returning Series', seasons: seasons(8, 8) } }, st);
    check('prima volta che si vede una serie: nessun annuncio', r.notes.length === 0 && !!st.baseline[9]);
    r = run(followed, { Seguita: { status: 'Returning Series', seasons: [...seasons(8, 8), { season_number: 3, episode_count: 0, air_date: null }] } }, st);
    check('stagione nuova annunciata, senza data', /arriva la stagione 3/.test(titles(r).join()) && /data non c'è ancora/.test(r.notes[0]?.body || ''));
    await T.deliver({ showNotification: async () => {} }, r.notes, st, NOW);
    r = run(followed, { Seguita: { status: 'Returning Series', seasons: [...seasons(8, 8), { season_number: 3, episode_count: 0, air_date: d(20) }] } }, st);
    check('la stessa stagione non si annuncia due volte', !titles(r).some(t => /arriva la stagione 3/.test(t)));
    check('...ma la data appena fissata si', /la stagione 3 ha una data/.test(titles(r).join()), titles(r).join());
    r = run(followed, { Seguita: { status: 'Returning Series', seasons: seasons(8, 8) } }, st);
    check('una copia vecchia dei dettagli non cancella la stagione dalla fotografia', '3' in st.baseline[9].seasons);
    r = run(followed, { Seguita: { status: 'Canceled', seasons: seasons(8, 8) } }, st);
    check('serie cancellata: avviso dedicato', /è stata cancellata/.test(titles(r).join()));

    // --- silenziata, silenzio notturno, preferenze ---
    const st2 = T.normalizeState({ prefs: { muted: [9] } });
    st2.baseline[9] = { seasons: { 1: '', 2: '' }, status: 'Returning Series' };
    r = run(followed, { Seguita: { status: 'Returning Series', seasons: seasons(8, 8, 8), next_episode_to_air: ep(3, 1, 0) } }, st2);
    check('serie silenziata: nessun avviso', r.notes.length === 0);
    check('...ma la fotografia si aggiorna lo stesso', '3' in st2.baseline[9].seasons);
    const st3 = T.normalizeState({});
    st3.baseline[9] = { seasons: { 1: '', 2: '' }, status: 'Returning Series' };
    r = run(followed, { Seguita: { status: 'Returning Series', seasons: seasons(8, 8, 8) } }, st3, { background: true, now: at(2026, 10, 14, 23) });
    check('silenzio notturno in background: nessun avviso e fotografia intatta', r.notes.length === 0 && !('3' in st3.baseline[9].seasons));
    r = run(followed, { Seguita: { status: 'Returning Series', seasons: seasons(8, 8, 8) } }, st3, { now: at(2026, 10, 14, 23) });
    check('con l\'app aperta il silenzio notturno non vale', r.notes.length === 1);
    const off = T.normalizeState({ prefs: { episodes: false } });
    r = run([W('Pari', 1, { s: 2, e: 4 })], { Pari: { seasons: seasons(8, 10), next_episode_to_air: ep(2, 5, 0) } }, off);
    check('un tipo spento non produce avvisi', r.notes.length === 0);

    // --- arretrati e riepilogo ---
    const lazy = W('Lenta', 11, { s: 1, e: 2 }, { marked: NOW.getTime() - 10 * 86400000 });
    const lazyDet = { Lenta: { seasons: seasons(10), last_episode_to_air: ep(1, 6, -2) } };
    r = run([lazy], lazyDet);
    check('episodi da recuperare dopo una settimana senza spunte', /Lenta: 4 episodi da recuperare/.test(titles(r).join()), titles(r).join());
    r = run([{ ...lazy, marked: 0 }], lazyDet);
    check('...non per chi non ha mai segnato con questa versione', !r.notes.some(n => n.kind === 'backlog'));
    const monday = at(2026, 10, 12, 9);
    const wk = (n) => ({ air_date: isoIn(n, monday), season_number: 1, episode_number: 2 });
    r = run([W('A', 21, null), W('B', 22, null)], { A: { seasons: seasons(8), next_episode_to_air: wk(2) }, B: { seasons: seasons(8), next_episode_to_air: wk(5) } }, T.normalizeState({}), { now: monday });
    const dig = r.notes.find(n => n.kind === 'digest');
    check('riepilogo del lunedi\' con le uscite della settimana', !!dig && /2 uscite/.test(dig.title) && /Mer · A S1E2/.test(dig.body), dig?.body);
    check('...e non il mercoledi\'', !run([W('A', 21, null)], { A: { seasons: seasons(8), next_episode_to_air: ep(1, 2, 2) } }).notes.some(n => n.kind === 'digest'));

    // --- troppe in un colpo: riepilogo ---
    const many = Array.from({ length: 6 }, (_, i) => W(`S${i}`, 100 + i, { s: 1, e: 1 }));
    const manyDet = Object.fromEntries(many.map(s => [s.t, { seasons: seasons(8), next_episode_to_air: ep(1, 2, 0) }]));
    const stM = T.normalizeState({});
    r = run(many, manyDet, stM);
    check('oltre quattro avvisi: tre piu\' un riepilogo', r.notes.length === 4 && r.notes[3].kind === 'summary' && /Altre 3 novità/.test(r.notes[3].title));
    const shown = [];
    await T.deliver({ showNotification: async (t, o) => { shown.push([t, o]); } }, r.notes, stM, NOW);
    check('il registro contiene anche quelle riassunte', Object.keys(stM.log).filter(k => k.startsWith('ep|')).length === 6);
    check('la cronologia le elenca tutte, senza il riepilogo', stM.history.length === 6);
    check('al giro dopo non torna nulla', run(many, manyDet, stM).notes.length === 0);
    const [, opts] = shown[0];
    check('notifica: badge monocromatico, lingua, tag = chiave del registro',
      opts.badge === './badge-96.png' && opts.lang === 'it' && opts.tag.startsWith('ep|'));
    check('notifica: al massimo due pulsanti, con etichette in italiano',
      opts.actions.length === 2 && opts.actions[0].title === 'Apri la scheda');

    // --- anteprima costruita col motore vero ---
    const lib = { shows: [W('Vera', 1, { s: 1, e: 3 })] };
    const pd = () => ({ seasons: seasons(8, 8), backdrop_path: '/bd.jpg', status: 'Returning Series' });
    const pe = T.preview(lib, pd, 'episode', NOW), pr = T.preview(lib, pd, 'reminder', NOW), ps = T.preview(lib, pd, 'season', NOW);
    check('anteprima: tre tipi, sulla serie vera',
      /Vera/.test(pe?.title || '') && /Hai visto Vera/.test(pr?.title || '') && /arriva la stagione 3/.test(ps?.title || ''),
      [pe?.title, pr?.title, ps?.title].join(' | '));
    check('anteprima senza serie: null (il pannello mostra un invito)', T.preview({ shows: [] }, () => null, 'episode', NOW) === null);
  };

  const notifyStateTest = async () => {
    group('13b. Notifiche: stato condiviso, click e giro in background');
    if (!coreSrc) return;
    const caches = fakeCaches();
    const shownBg = [];
    const opened = [];
    const posted = [];
    let visible = false;
    let fetched = [];
    const NOW = new Date(); NOW.setHours(12, 0, 0, 0);
    const iso = (n) => isoIn(n, NOW);
    const ctx = loadCore({
      caches,
      fetch: async (u) => { fetched.push(String(u)); const id = Number(String(u).split('/tv/')[1].split('?')[0]);
        return { ok: true, json: async () => ({ id, status: 'Returning Series', backdrop_path: '/b.jpg',
          seasons: [{ season_number: 0, episode_count: 1 }, { season_number: 1, episode_count: 8, air_date: '2025-01-01' }],
          next_episode_to_air: { air_date: iso(0), season_number: 1, episode_number: 6, name: 'Oggi', still_path: '/s.jpg' },
          last_episode_to_air: { air_date: iso(-8), season_number: 1, episode_number: 5, name: 'X' } }) }; },
    });
    const T = ctx.TVNotify;
    await T.updateState((st) => { st.prefs.digest = false; st.library = { tmdbKey: 'k', shows: [
      { t: 'In corso', id: 1, kind: 'watching', pos: { s: 1, e: 4 }, marked: 0 },
      { t: 'Finita', id: 2, kind: 'followed', pos: null },
    ] }; st.baseline[2] = { seasons: { 1: '' }, status: 'Ended' }; st.log.vecchia = Date.now() - 200 * 86400000; });
    let st = await T.loadState();
    check('lo stato sta in Cache Storage, nella cache che sopravvive a VERSION', caches.stores.has('tvtracker-notify') && st.library.shows.length === 2);
    check('il registro si ripulisce delle voci oltre i 120 giorni', !('vecchia' in st.log));

    // updateState in fila: due scritture contemporanee non si perdono
    await Promise.all([
      T.updateState((s) => { s.log.a = Date.now(); }),
      T.updateState((s) => { s.log.b = Date.now(); }),
    ]);
    st = await T.loadState();
    check('due scritture contemporanee non si cancellano a vicenda', 'a' in st.log && 'b' in st.log);

    const sw = {
      registration: { showNotification: async (t, o) => { shownBg.push([t, o]); } },
      clients: {
        matchAll: async () => (visible ? [{ visibilityState: 'visible', postMessage: (m) => posted.push(m), focus: async () => {} }] : []),
        openWindow: async (u) => { opened.push(u); },
      },
      navigator: { setAppBadge: async (n) => { sw.badge = n; }, clearAppBadge: async () => { sw.badge = 0; } },
      Notification: { permission: 'granted' },
    };
    visible = true;
    const skipped = await T.runInBackground(sw, { now: NOW });
    check('giro in background con l\'app visibile: saltato', skipped.skipped === 'visible' && !fetched.length);
    visible = false;
    const night = new Date(NOW); night.setHours(2);
    const nightRun = await T.runInBackground(sw, { now: night });
    check('giro in background di notte: saltato', nightRun.skipped === 'quiet' && !fetched.length, JSON.stringify(nightRun));
    const res = await T.runInBackground(sw, { now: NOW });
    check('giro in background: interroga TMDB solo per le serie vive', fetched.length === 1 && /\/tv\/1\?api_key=k/.test(fetched[0]), fetched.join());
    check('...e mostra la notifica', shownBg.length === 1 && /Nuovo episodio oggi · S1E6/.test(shownBg[0][1].body) && res.shown === 1);
    check('...e imposta il numero sull\'icona', sw.badge === 1);
    st = await T.loadState();
    check('...e lo registra, con l\'ora del giro', !!st.log['ep|id1|1x6'] && typeof st.lastBackground === 'number' && st.history[0].show === 'In corso');
    await T.runInBackground(sw, { now: NOW });
    check('un secondo giro non ripete l\'avviso', shownBg.length === 1);

    // click
    await T.handleClick(sw, 'mute', { id: 1, title: 'In corso' });
    st = await T.loadState();
    check('"Silenzia serie" si risolve nel worker', st.prefs.muted.map(String).join() === '1' && !opened.length && !posted.length);
    check('"Non ancora" non apre nulla', (await T.handleClick(sw, 'later', {})) === 'later' && !opened.length);
    await T.handleClick(sw, 'mark', { title: 'In corso', s: 1, e: 6 });
    check('"Visto" ad app chiusa: si apre con ?tvn=mark', opened[0] === './?tvn=mark&t=In+corso&s=1&e=6', opened[0]);
    visible = true;
    await T.handleClick(sw, '', { title: 'In corso' });
    check('tocco con l\'app aperta: messaggio alla pagina, nessuna finestra nuova',
      posted.length === 1 && posted[0].type === 'tvtracker-notify' && posted[0].op === 'open' && opened.length === 1);
  };

  // La pagina vera, con il motore caricato, un service worker finto e il
  // permesso concesso.
  const notifyPageTest = async () => {
    group('13c. Notifiche nella pagina');
    if (!coreSrc) return;
    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    const d = new JSDOM(html, { runScripts: 'outside-only', url: 'https://example.test/?tvn=open&t=Inesistente&keep=1', pretendToBeVisual: true });
    const win = d.window;
    const shown = [];
    const reg = { showNotification: async (t, o) => { shown.push([t, o]); }, periodicSync: { register: async () => {}, unregister: async () => {} } };
    const listeners = {};
    Object.defineProperty(win.navigator, 'serviceWorker', { configurable: true, value: {
      register: async () => reg, getRegistration: async () => reg, ready: Promise.resolve(reg),
      addEventListener: (t, fn) => { listeners[t] = fn; }, controller: null,
    } });
    win.Notification = { permission: 'granted', requestPermission: async () => 'granted' };
    win.firebase = undefined;
    win.fetch = async () => ({ ok: true, json: async () => ({ results: [] }), text: async () => '[]' });
    win.matchMedia = () => ({ matches: false, addEventListener: () => {} });
    win.IntersectionObserver = function () { this.observe = () => {}; this.disconnect = () => {}; };
    win.requestAnimationFrame = (fn) => setTimeout(fn, 0);
    const today = isoIn(0);
    const ls = win.localStorage;
    ls.setItem('tvtracker:guest:migrated', '1');
    ls.setItem('tvtracker:guest:data', JSON.stringify([
      { name: 'Sto guardando', shows: [{ title: 'Serie A', tmdbId: 1, poster: 'https://x/a.jpg' }, { title: 'Serie B', tmdbId: 2 }] },
      { name: 'Da vedere', shows: [{ title: 'Serie C', tmdbId: 3 }] },
    ]));
    ls.setItem('tvtracker:guest:watchdata', JSON.stringify({ 'Serie A': { watchedEpisodes: ['1x1', '1x2'] }, 'Serie B': { watchedEpisodes: ['1x1'] } }));
    ls.setItem('tvtracker:guest:ratings', JSON.stringify({ 'Serie A': { average: 9 } }));
    const det = (id, ne, le) => ({ v: 2, id, seasons: [{ season_number: 1, episode_count: 8 }], status: 'Returning Series', genre_ids: [], platforms: [], next_episode_to_air: ne, last_episode_to_air: le });
    ls.setItem('tvtracker-details-cache', JSON.stringify({
      'Serie A': { ts: Date.now(), data: det(1, { air_date: today, season_number: 1, episode_number: 3, name: 'Tre' }, null) },
      'Serie B': { ts: Date.now(), data: det(2, null, { air_date: isoIn(-1), season_number: 1, episode_number: 2, name: 'Due' }) },
      'Serie C': { ts: Date.now(), data: det(3, { air_date: today, season_number: 1, episode_number: 4 }, null) },
    }));
    // Il vecchio registro dice che "Serie A" di oggi e' gia' stata notificata.
    ls.setItem('tvtracker-notified', JSON.stringify({ [`Serie A|${today}`]: Date.now() }));
    const HOOK = `\n;window.__n = { checkEpisodeNotifications, handleNotifyAction, notifyLibrary, openNotificationSettings, buildActionsMenuItems, getWatch: () => watchData };`;
    try { win.eval(coreSrc); win.eval(appJs + HOOK); }
    catch (e) { check('app.js si carica con il motore delle notifiche', false, e.message); return; }
    await wait(250);
    const t = win.__n, doc = win.document;

    check('l\'indirizzo arrivato da una notifica viene ripulito', win.location.search === '?keep=1', win.location.search);
    const libSnap = t.notifyLibrary();
    check('fotografia: tipi e ultimo episodio visto',
      JSON.stringify(libSnap.shows.map(s => [s.t, s.kind, s.pos && `${s.pos.s}x${s.pos.e}`])) === '[["Serie A","watching","1x2"],["Serie B","watching","1x1"],["Serie C","backlog",null]]');
    check('fotografia: niente voti', !JSON.stringify(libSnap).includes('average'));

    await t.checkEpisodeNotifications({ force: true });
    const got = shown.map(([title]) => title);
    check('il vecchio registro evita di ripetere l\'avviso di oggi', !got.some(x => x.includes('Serie A')), got.join(' | '));
    check('promemoria "L\'hai visto?" mostrato', got.some(x => x === '👀 Hai visto Serie B?'), got.join(' | '));
    check('"Da vedere": un episodio non d\'esordio non si notifica', !got.some(x => x.includes('Serie C')));
    check('la vecchia chiave di localStorage sparisce', ls.getItem('tvtracker-notified') === null);
    const before = shown.length;
    await t.checkEpisodeNotifications({ force: true });
    check('un secondo controllo non ripete nulla', shown.length === before);

    // "✓ Visto" arrivato dal service worker
    listeners.message?.({ data: { type: 'tvtracker-notify', op: 'mark', title: 'Serie B', s: 1, e: 2 } });
    await wait(150);
    const wB = t.getWatch()['Serie B'];
    check('"Visto" dalla notifica segna l\'episodio', wB.watchedEpisodes.includes('1x2') && wB.currentEpisode === 2 && wB.lastMarkedAt > 0);
    check('...e lo dice', /Segnato: Serie B S1E2/.test(doc.getElementById('errorContainer').textContent));
    await t.handleNotifyAction({ op: 'mark', title: 'Serie B', s: null, e: null });
    check('il "Visto" di una notifica di prova non segna nulla', /prova/.test(doc.getElementById('errorContainer').textContent));

    // menu e pannello
    const item = t.buildActionsMenuItems().find(i => i.label === 'Notifiche');
    check('voce "Notifiche" nel menu ⋮', !!item && item.icon === 'fa-bell');
    await t.openNotificationSettings();
    await wait(30);
    const modal = doc.querySelector('.ntf-modal');
    check('il pannello delle notifiche si apre', !!modal);
    check('nove interruttori, tutti accesi', modal && modal.querySelectorAll('.ntf-switch[data-pref]').length === 9
      && [...modal.querySelectorAll('.ntf-switch')].every(s => s.getAttribute('aria-checked') === 'true'));
    check('anteprima sulla serie vera', /Serie A|Serie B/.test(modal?.querySelector('.ntf-mock-title')?.textContent || ''));
    modal.querySelector('.ntf-tab[data-preview="reminder"]').click();
    await wait(30);
    check('le linguette cambiano l\'anteprima', /Hai visto/.test(doc.querySelector('.ntf-mock-title')?.textContent || ''));
    doc.querySelector('.ntf-switch[data-pref="digest"]').click();
    await wait(60);
    const state = await win.TVNotify.loadState();
    check('un interruttore salva la preferenza', state.prefs.digest === false
      && doc.querySelector('.ntf-switch[data-pref="digest"]').getAttribute('aria-checked') === 'false');
    check('la cronologia mostra gli avvisi gia\' arrivati', doc.querySelectorAll('.ntf-history-item').length >= 1);
    doc.querySelector('.ntf-switch[data-pref="enabled"]').click();
    await wait(60);
    check('spegnere tutto attenua le righe', doc.querySelector('.ntf-body').classList.contains('is-off'));
    doc.querySelector('.ntf-modal')?.closest('.modal-overlay')?.remove();
  };

  const notifySwTest = async () => {
    group('13d. Service worker con il motore');
    if (!coreSrc) return;
    const vm = require('vm');
    const listeners = {};
    const caches = fakeCaches();
    caches.stores.set('tvtracker-v1', new Map());
    caches.stores.set('tvtracker-notify', new Map());
    const opened = [];
    const sandbox = {
      caches, URL, URLSearchParams, Request, Response, console, setTimeout, fetch: async () => { throw new Error('offline'); },
      location: { href: 'https://example.test/sw.js' },
      clients: { claim: async () => {}, matchAll: async () => [], openWindow: async (u) => { opened.push(u); } },
      registration: { showNotification: async () => {} },
      addEventListener: (t, fn) => { listeners[t] = fn; }, skipWaiting() {},
    };
    sandbox.self = sandbox;
    sandbox.importScripts = (p) => { if (p === './notify-core.js') vm.runInContext(coreSrc, sandbox); };
    vm.createContext(sandbox);
    try { vm.runInContext(sw, sandbox); } catch (e) { check('sw.js si carica con il motore', false, e.message); return; }
    check('il worker trova il motore', !!sandbox.TVNotify);
    const waits = [];
    listeners.activate({ waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
    check('attivazione: le vecchie cache spariscono, lo stato delle notifiche resta',
      !caches.stores.has('tvtracker-v1') && caches.stores.has('tvtracker-notify'));
    const w2 = [];
    let closed = false;
    listeners.notificationclick({ action: 'mark', notification: { data: { title: 'Serie', s: 2, e: 3 }, close: () => { closed = true; } }, waitUntil: (p) => w2.push(p) });
    await Promise.all(w2);
    check('click su "Visto": notifica chiusa e app aperta sull\'azione', closed && opened[0] === './?tvn=mark&t=Serie&s=2&e=3', opened[0]);
    const w3 = [];
    listeners.periodicsync({ tag: 'altro', waitUntil: (p) => w3.push(p) });
    check('periodicsync con un altro tag: ignorato', w3.length === 0);
    listeners.periodicsync({ tag: 'tvtracker-notify', waitUntil: (p) => w3.push(p) });
    const out = await w3[0];
    check('periodicsync: giro avviato (senza libreria, si ferma subito)', out?.skipped === 'empty', JSON.stringify(out));
  };

  // [v30] Serie abbinate male su TMDB: correzioni automatiche, omonimi, scelta a mano.
  const matchTest = async () => {
    group('10f. Abbinamenti con TMDB in jsdom (v30)');
    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    try {
      const d = new JSDOM(html, { runScripts: 'outside-only', url: 'https://example.test/' });
      const win = d.window, doc = win.document;
      const asked = [];
      const tv = (id, name, extra = {}) => ({ id, name, original_name: name, overview: `trama ${id}`, poster_path: `/p${id}.jpg`, vote_average: 7,
        first_air_date: '2021-08-11', number_of_episodes: 9, genres: [], status: 'Ended', networks: [], episode_run_time: [30],
        seasons: [{ season_number: 1, episode_count: 9 }], credits: { cast: [] }, videos: { results: [] }, ...extra });
      const movie = { id: 962826, title: 'Il mostro', original_title: 'Il mostro', overview: 'trama film', poster_path: '/m.jpg', vote_average: 7,
        release_date: '2021-12-09', genres: [], status: 'Released', production_companies: [], runtime: 100, credits: { cast: [] }, videos: { results: [] } };
      win.firebase = undefined;
      win.fetch = async (url) => {
        const u = String(url); asked.push(u);
        let body = { results: [] };
        const one = u.match(/\/3\/(tv|movie)\/(\d+)\?/);
        if (one) body = one[1] === 'movie' ? movie : tv(Number(one[2]), `S${one[2]}`);
        else if (u.includes('/search/tv')) body = { results: [tv(11, 'Omonima', { vote_count: 2 }), tv(12, 'Omonima', { vote_count: 900 })] };
        else if (u.includes('/search/movie')) body = { results: [movie] };
        return { ok: true, json: async () => body, text: async () => JSON.stringify(body) };
      };
      win.matchMedia = () => ({ matches: false, addEventListener: () => {} });
      win.IntersectionObserver = function () { this.observe = () => {}; this.disconnect = () => {}; };
      win.requestAnimationFrame = (fn) => setTimeout(fn, 0);
      const mostro = 'Il Mostro Di Firenze: Quel Silenzio Che Non Tace Bugie E Verita';
      const ls = win.localStorage;
      ls.setItem('tvtracker:guest:migrated', '1');
      ls.setItem('tvtracker:guest:data', JSON.stringify([{ name: 'Viste', shows: [
        { title: 'What If...?', tmdbId: 155386, seasons_count: 1, poster: 'https://image.tmdb.org/t/p/w342/araba.jpg' },
        { title: 'The Watcher', tmdbId: 9836, seasons_count: 1, poster: 'https://altrove.test/mia.jpg' },
        { title: 'La Guerra dei Mondi', tmdbId: 2255, tmdbLocked: true, seasons_count: 2, poster: 'https://image.tmdb.org/t/p/w342/1988.jpg' },
        { title: mostro }, { title: 'Omonima' },
      ] }]));
      ls.setItem('tvtracker:guest:ratings', JSON.stringify({ 'La Guerra dei Mondi': { average: 8 } }));
      ls.setItem('tvtracker-details-cache', JSON.stringify({
        'What If...?': { ts: Date.now(), data: { v: 2, id: 155386, seasons: [], status: 'Ended', genre_ids: [], platforms: [] } },
        [mostro]: { ts: Date.now(), data: null },
      }));
      win.eval(appJs + `\n;window.__m = { data: () => data, render, showDetailsCache, openShowDetails, openMatchModal, findBestMatch, parseTmdbLink, notifyShowId, matchKey, ratings: () => ratingsData };`);
      await wait(900);
      const t = win.__m;
      const show = (title) => t.data()[0].shows.find(s => s.title === title);
      check('What If...? passa alla serie Marvel, con locandina e dettagli nuovi',
        show('What If...?').tmdbId === 91363 && show('What If...?').poster.endsWith('/p91363.jpg') && t.showDetailsCache.get('What If...?')?.id === 91363, JSON.stringify(show('What If...?')));
      check('The Watcher corretto, la locandina messa a mano resta',
        show('The Watcher').tmdbId === 210232 && show('The Watcher').poster === 'https://altrove.test/mia.jpg');
      check('una scelta fatta a mano non viene mai corretta', show('La Guerra dei Mondi').tmdbId === 2255);
      check('Il mostro di Firenze: voce di film, mai salvata come id di serie',
        show(mostro).tmdbMovieId === 962826 && !show(mostro).tmdbId && t.showDetailsCache.get(mostro)?.overview === 'trama film'
        && t.showDetailsCache.get(mostro).number_of_episodes === 2 && t.showDetailsCache.get(mostro).episode_run_time[0] === 65 && t.notifyShowId(show(mostro)) === null, JSON.stringify(show(mostro)));
      check('fra omonimi vince la piu\' votata', show('Omonima').tmdbId === 12);
      check('"What/If" non e\' "What If...?"', t.matchKey('What/If') !== t.matchKey('What If...?'));
      // Chi ha gia' aperto la v30 ha in cache la versione da una puntata.
      t.showDetailsCache.set(mostro, { ...t.showDetailsCache.get(mostro), number_of_episodes: 1 });
      await t.render(); await wait(300);
      check('Il mostro di Firenze: la cache da una puntata si aggiorna a 2', t.showDetailsCache.get(mostro)?.number_of_episodes === 2);
      const calls = asked.length;
      await wait(500);
      check('nessuna fetch in ciclo dopo le correzioni', asked.length === calls, `${asked.length - calls} richieste in piu'`);

      await t.openShowDetails(mostro);
      check('scheda: il link porta alla pagina del film', !!doc.querySelector('.modal-footer a[href="https://www.themoviedb.org/movie/962826"]'));
      doc.querySelector('#closeDetailsBtn').click();

      await t.openShowDetails('La Guerra dei Mondi');
      doc.querySelector('#matchDetailsBtn').click();
      const input = doc.querySelector('#matchQuery');
      check('"Serie sbagliata?" apre la ricerca col titolo gia\' scritto', input?.value === 'La Guerra dei Mondi');
      await wait(30);
      check('serie prima, film sotto la loro etichetta', doc.querySelectorAll('.match-item[data-kind="tv"]').length === 2 && doc.querySelectorAll('.match-item[data-kind="movie"]').length === 1);
      input.value = 'https://www.themoviedb.org/tv/86374-la-guerre-des-mondes';
      input.dispatchEvent(new win.Event('input'));
      await wait(500);
      doc.querySelector('.match-item').click();
      await wait(300);
      const g = show('La Guerra dei Mondi');
      check('scelta dal link: abbinamento cambiato e bloccato, voto intatto',
        g.tmdbId === 86374 && g.tmdbLocked === true && g.poster.endsWith('/p86374.jpg') && t.ratings()['La Guerra dei Mondi'].average === 8, JSON.stringify(g));
      check('...e la scheda si riapre con la trama giusta', /trama 86374/.test(doc.querySelector('.overview')?.textContent || ''));
      win.close();
    } catch (e) { check('test degli abbinamenti completato', false, e.stack); }
  };

  // [v25] Temi: applicazione, cambio, ritorno al Noir, pannello, tema
  // automatico nella scheda di una serie, backup.
  const themesTest = async () => {
    group('10e. Temi ispirati alle serie in jsdom (v25)');
    const wait = (ms) => new Promise(r => setTimeout(r, ms));
    const boot = async (storage = {}) => {
      const d = new JSDOM(html, { runScripts: 'outside-only', url: 'https://example.test/' });
      const win = d.window;
      win.firebase = undefined;
      win.fetch = async () => ({ ok: false, status: 503, json: async () => ({}), text: async () => '' });
      win.matchMedia = () => ({ matches: false, addEventListener: () => {} });
      win.IntersectionObserver = function () { this.observe = () => {}; this.disconnect = () => {}; };
      win.requestAnimationFrame = (fn) => setTimeout(fn, 0);
      win.localStorage.setItem('tvtracker:guest:data', JSON.stringify([{ name: 'Sto guardando', shows: [{ title: 'Dexter', tmdbId: 1405 }] }]));
      win.localStorage.setItem('tvtracker:guest:data-ts', '1');
      win.localStorage.setItem('tvtracker:guest:migrated', '1');
      for (const [k, v] of Object.entries(storage)) win.localStorage.setItem(k, v);
      win.eval(appJs + `\n;window.__t = { themeCopy, setTheme, setAutoTheme, applySeriesTheme, openThemePanel, buildActionsMenuItems, normalizeImport, normalizePrefs };`);
      await wait(200);
      return win;
    };
    try {
      const w1 = await boot({ 'tvtracker:guest:prefs': JSON.stringify({ theme: 'dexter', autoTheme: true }) });
      const doc1 = w1.document;
      check('avvio col tema dello scomparto', doc1.documentElement.getAttribute('data-theme') === 'dexter');
      check('...il suo foglio entra nella pagina', !!doc1.getElementById('theme-css-dexter'));
      check('...scena di fondo dietro tutto, nascosta agli screen reader',
        !!doc1.querySelector('body > .theme-scene[aria-hidden="true"] .ts-plastic'));
      check('...colate e oggetti nella barra', !!doc1.querySelector('.top-bar > .td-drips') && !!doc1.querySelector('.top-bar > .td-knife'));
      check('...motto sotto il titolo', doc1.querySelector('.theme-motto')?.textContent === 'Ogni serie lascia una traccia.');
      check('...specchio per lo script dell\'<head>', /^dexter/.test(w1.localStorage.getItem('tvtracker-theme-boot') || ''));
      check('...testi del tema negli stati vuoti', w1.__t.themeCopy('emptyTitle', 'x') === 'Nessun vetrino in questa scatola');

      await w1.__t.setTheme('himym');
      check('cambio tema: attributo aggiornato', doc1.documentElement.getAttribute('data-theme') === 'himym');
      check('cambio tema: gli oggetti del tema di prima spariscono',
        !doc1.querySelector('.td-drips') && !!doc1.querySelector('.top-bar > .td-horn') && !!doc1.querySelector('.site-footer > .td-shelf'));
      check('cambio tema: un solo motto', doc1.querySelectorAll('.theme-motto').length === 1);
      const saved = JSON.parse(w1.localStorage.getItem('tvtracker:guest:prefs') || '{}');
      check('cambio tema: salvato nello scomparto con il suo timestamp',
        saved.theme === 'himym' && Number(w1.localStorage.getItem('tvtracker:guest:prefs-ts')) > 0);

      await w1.__t.setTheme('noir');
      check('ritorno al Noir: nessun attributo, nessuna scena, nessun oggetto',
        !doc1.documentElement.hasAttribute('data-theme') && !doc1.querySelector('.theme-scene, .theme-decor, .theme-motto'));
      check('ritorno al Noir: lo specchio dice noir', /^noir/.test(w1.localStorage.getItem('tvtracker-theme-boot') || ''));

      // Tema automatico nella scheda
      const auto = (tmdbId) => { const m = doc1.createElement('div'); w1.__t.applySeriesTheme(m, tmdbId); return m.dataset.theme || ''; };
      check('scheda di Dexter: tema Dexter anche con l\'app in Noir', auto(1405) === 'dexter');
      check('scheda di uno spin-off: stesso tema', auto(131927) === 'dexter');
      check('scheda di una serie senza tema: niente', auto(999999) === '');
      check('scheda di Prison Break: tema Prison Break', auto(2288) === 'prison');
      check('scheda di Rick and Morty, Disincanto, TWD, S.H.I.E.L.D.: il loro tema',
        auto(60625) === 'rick' && auto(73021) === 'disincanto' && auto(1402) === 'twd' && auto(1403) === 'shield');
      await w1.__t.setAutoTheme(false);
      check('opzione spenta: la scheda resta col tema dell\'app', auto(1405) === '');
      await w1.__t.setAutoTheme(true); await w1.__t.setTheme('dexter');
      check('con l\'app gia\' in Dexter non serve un secondo attributo', auto(1405) === '');

      // Pannello
      w1.__t.openThemePanel();
      const panel = doc1.querySelector('.theme-modal');
      const radios = panel ? [...panel.querySelectorAll('input[name="tvtheme"]')] : [];
      check('pannello: un radio per ogni tema pronto, quello attivo selezionato',
        radios.length === readyThemes.length && radios.find(r => r.checked)?.value === 'dexter');
      check('pannello: tutti i temi pronti, nessuna riga "In arrivo"',
        !panel?.querySelector('.theme-upcoming') && ['prison', 'rick', 'disincanto', 'twd', 'shield'].every(id => radios.some(r => r.value === id)));
      check('pannello: le anteprime sono decorative', [...(panel?.querySelectorAll('.theme-tile-art') || [])].every(i => i.getAttribute('alt') === ''));
      const himymRadio = radios.find(r => r.value === 'himym');
      if (himymRadio) { himymRadio.checked = true; himymRadio.dispatchEvent(new w1.Event('change')); }
      await wait(30);
      check('pannello: scegliere un tema lo applica subito', doc1.documentElement.getAttribute('data-theme') === 'himym');
      const sw2 = panel?.querySelector('#themeAutoSwitch');
      sw2?.click();
      await wait(30);
      check('pannello: l\'interruttore spegne il tema automatico',
        sw2?.getAttribute('aria-checked') === 'false' && JSON.parse(w1.localStorage.getItem('tvtracker:guest:prefs')).autoTheme === false);
      check('menu ⋮: voce Tema con il nome del tema attuale',
        w1.__t.buildActionsMenuItems().some(i => i.label === 'Tema' && i.hint === 'How I Met Your Mother'));

      // Backup
      const imported = w1.__t.normalizeImport({ data: [{ name: 'X', shows: [] }], prefs: { theme: 'dexter', autoTheme: false } }).prefs;
      check('backup: il tema si legge dal file', imported?.theme === 'dexter' && imported?.autoTheme === false);
      const junk = w1.__t.normalizePrefs({ theme: '<img src=x>', autoTheme: 'si' });
      check('backup: un tema non valido torna al Noir', junk.theme === 'noir' && junk.autoTheme === true);

      // Un tema non ancora pronto su questo dispositivo (arrivato da una
      // versione piu' nuova) si mostra come Noir ma non si cancella.
      const w2 = await boot({ 'tvtracker:guest:prefs': JSON.stringify({ theme: 'futurama', autoTheme: true }) });
      check('tema sconosciuto: si vede il Noir', !w2.document.documentElement.hasAttribute('data-theme'));
      check('tema sconosciuto: la scelta resta salvata', JSON.parse(w2.localStorage.getItem('tvtracker:guest:prefs')).theme === 'futurama');

      const w3 = await boot();
      check('nessuna scelta: Noir, nessuna scena', !w3.document.documentElement.hasAttribute('data-theme') && !w3.document.querySelector('.theme-scene'));
    } catch (e) { check('test dei temi completato', false, e.message); }
  };

  // Login: lo scomparto deve cambiare e il timestamp ripartire da zero.
  if (authCallbacks.length) {
    const before = ls.getItem('tvtracker:guest:data');
    return Promise.resolve(authCallbacks[0]({ uid: 'utente-123', isAnonymous: false, displayName: 'Test' }))
      .catch(() => {})
      .then(() => {
        check('lo scomparto ospite non e\' stato toccato dall\'accesso',
          ls.getItem('tvtracker:guest:data') === before);
        check('nessuna scrittura della libreria ospite sui documenti dell\'account',
          !writes.shows.some(p => JSON.stringify(p.data) === JSON.stringify(GUEST_LIB)),
          'la libreria dell\'ospite e\' finita sull\'account');
      })
      .then(seedBootTest)
      .then(welcomeAuthTest)
      .then(seasonRatingTest)
      .then(searchSectionsTest)
      .then(statsTest)
      .then(v23Test)
      .then(v24Test)
      .then(seedRefreshTest)
      .then(serviceWorkerTest)
      .then(startupTest)
      .then(notifyEngineTest)
      .then(notifyStateTest)
      .then(notifyPageTest)
      .then(notifySwTest)
      .then(themesTest).then(matchTest)
      .then(report, (e) => { check('test dinamici completati', false, e.message); report(); });
  }
  return seedBootTest().then(seasonRatingTest).then(searchSectionsTest).then(statsTest).then(v23Test).then(v24Test).then(seedRefreshTest).then(serviceWorkerTest).then(startupTest)
    .then(notifyEngineTest).then(notifyStateTest).then(notifyPageTest).then(notifySwTest).then(themesTest).then(matchTest)
    .then(report, (e) => { check('test dinamici completati', false, e.message); report(); });
}

function report() {
  console.log(results.join('\n'));
  console.log(`\n${pass} passati, ${fail} falliti su ${pass + fail}`);
  process.exit(fail ? 1 : 0);
}

if (!jsdomOk) report();
