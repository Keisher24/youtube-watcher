const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];
const native = window.webkit?.messageHandlers?.watcher;
const token = location.hash.slice(1);
if (!native) history.replaceState(null, '', location.pathname);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'})[c]);

function applyTheme(name) {
  const root = document.documentElement;
  root.toggleAttribute('data-switching', true);
  root.dataset.theme = name;
  $$('button[data-theme]').forEach(button => {
    button.setAttribute('aria-pressed', button.dataset.theme === name);
  });
  // Reading every style applies the new colors before transitions come back on.
  $$('*').forEach(el => getComputedStyle(el).color);
  root.removeAttribute('data-switching');
}
let theme = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
try {
  const saved = localStorage.getItem('watcher-theme');
  if ($$('button[data-theme]').some(button => button.dataset.theme === saved)) theme = saved;
} catch {}
applyTheme(theme);
$$('button[data-theme]').forEach(button => button.onclick = () => {
  applyTheme(button.dataset.theme);
  try { localStorage.setItem('watcher-theme', button.dataset.theme); } catch {}
});

const PROVIDERS = ['codex', 'claude'];
const LABEL = {codex: 'Codex', claude: 'Claude', none: 'No AI'};
const MODELS = {
  codex: {
    'gpt-6.3-astra': 'GPT-6.3 Astra',
    'gpt-6.2-astra': 'GPT-6.2 Astra',
    'gpt-6.2-sol': 'GPT-6.2 Sol',
    'gpt-6.1-sol': 'GPT-6.1 Sol'
  },
  claude: {
    'claude-sonnet-5-6': 'Sonnet 5.6',
    'claude-opus-5-6': 'Opus 5.6',
    'claude-sonnet-5-5': 'Sonnet 5.5',
    'claude-opus-5-5': 'Opus 5.5',
    'claude-fable-5-2': 'Fable 5.2'
  }
};
const preferences = {};
for (const provider of PROVIDERS) {
  let saved;
  try { saved = JSON.parse(localStorage.getItem('watcher-model-' + provider)); } catch {}
  const models = MODELS[provider];
  preferences[provider] = {
    model: Object.hasOwn(models, saved?.model) ? saved.model : Object.keys(models)[0],
    effort: saved?.effort === 'high' ? 'high' : 'medium'
  };
}

function modelPicker(container, provider) {
  container.replaceChildren();
  container.hidden = !PROVIDERS.includes(provider) || Boolean(state.demo);
  if (container.hidden) return;
  const choice = preferences[provider];
  const fields = {model: MODELS[provider], effort: {medium: 'Medium', high: 'High'}};
  for (const [name, options] of Object.entries(fields)) {
    const label = document.createElement('label');
    label.textContent = name === 'model' ? 'Model' : 'Reasoning effort';
    const select = document.createElement('select');
    select.name = name;
    for (const [value, title] of Object.entries(options)) select.add(new Option(title, value));
    select.value = choice[name];
    select.onchange = () => {
      choice[name] = select.value;
      try { localStorage.setItem('watcher-model-' + provider, JSON.stringify(choice)); } catch {}
    };
    label.append(select);
    container.append(label);
  }
}

const PENDING = ['queued', 'running'];
const DETAIL = [['balanced', 'Up to 100 frames'], ['efficient', 'Up to 50 frames'], ['transcript', 'Transcript only']];

let state = {
  page: 'create', modes: [], runs: [], status: {}, providers: [], setup: {status: 'idle'},
  obsidian: {vault: '', folders: []}, defaultEngine: 'local', defaultAnalysis: 'claude',
  selectedModes: new Set(['summary']), draft: blankDraft(), shortFormUrl: '', run: null, tab: 'notes', busy: false, filter: '', source: 'all', askDrafts: {}
};
let toastTimer, polling = false, pollTimer, missed = 0;

function blankDraft(keep = {}) {
  return {url: '', goal: '', start: '', end: '', engine: 'local', analysis: 'claude',
    detail: 'balanced', outputType: 'chat', folder: '', ...keep};
}

/* ---------- Bridge ---------- */
function toast(text) {
  const el = $('#toast');
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3500);
}
async function rawApi(url, options = {}) {
  if (native) return await native.postMessage({route: '/api' + url, method: options.method || 'GET', ...(options.body ? {body: JSON.parse(options.body)} : {})});
  const res = await fetch('/api' + url, {...options, headers: {'Content-Type': 'application/json', 'X-Watcher-Token': token, ...options.headers}});
  const text = await res.text();
  return {status: res.status, body: res.headers.get('content-type')?.startsWith('application/json') ? JSON.parse(text) : text};
}
async function api(url, options = {}) {
  const res = await rawApi(url, options);
  if (res.status >= 400) throw Error(res.body.error || 'The request failed.');
  return res.body;
}
async function post(url, body = {}) {
  const result = await api(url, {method: 'POST', body: JSON.stringify(body)});
  schedulePoll(2000); // This may have started work, so stop waiting at the slower idle pace.
  return result;
}
async function copyText(text) { if (native) await native.postMessage({action: 'copy', text}); else await navigator.clipboard.writeText(text); }
async function pasteText() { return native ? await native.postMessage({action: 'paste'}) : await navigator.clipboard.readText(); }
function openExternal(url) {
  if (state.demo && url.startsWith(state.demo.url)) { toast('The sample video is not on YouTube.'); return; }
  window.open(url, '_blank', 'noopener,noreferrer');
}

/* ---------- Helpers ---------- */
const provider = id => state.providers.find(p => p.id === id);
const providerReady = id => id === 'none' || Boolean(provider(id)?.available);
const preferredProvider = () => providerReady(state.defaultAnalysis) ? state.defaultAnalysis : PROVIDERS.find(providerReady) || state.defaultAnalysis || 'claude';
const modeName = id => id === 'short-form' ? 'Short-form lesson' : state.modes.find(m => m.id === id)?.name || id;
const modeNames = ids => ids.map(modeName).join(', ');
const thumb = r => r.kind === 'short-form' ? '/icon.svg' : state.demo ? `/api/runs/${r.id}/frame?index=0&token=${esc(token)}` : `https://i.ytimg.com/vi/${encodeURIComponent(r.videoId)}/mqdefault.jpg`;
const hasAI = r => r.engine === 'gemini' || PROVIDERS.includes(r.analysis);
function titleOf(r) { return r.title || (PENDING.includes(r.status) ? 'Getting video title…' : `${r.kind === 'short-form' ? 'Short-form video' : 'YouTube video'} ${r.videoId}`); }
function dateOf(value) {
  const d = new Date(value), now = new Date();
  return d.toLocaleDateString(undefined, {month: 'short', day: 'numeric', ...(d.getFullYear() !== now.getFullYear() ? {year: 'numeric'} : {})});
}
function engineOf(r) {
  if (r.engine === 'gemini') return 'Gemini';
  if (!PROVIDERS.includes(r.analysis)) return 'No AI';
  const model = MODELS[r.analysis][r.model] || r.model;
  const effort = r.effort && (r.effort === 'high' ? 'High' : 'Medium');
  return [LABEL[r.analysis], model, effort].filter(Boolean).join(' · ');
}
// One line of stage timings for a finished run, to see where the time went.
function seconds(ms) { return ms >= 60000 ? `${Math.floor(ms / 60000)}m ${Math.round(ms % 60000 / 1000)}s` : `${(ms / 1000).toFixed(1)}s`; }
function sizeOf(bytes) { return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.round(bytes / 1e3)} KB`; }
function countOf(n) { return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n); }
function timingsOf(r) {
  const t = r.timings;
  if (!t || PENDING.includes(r.status)) return '';
  const parts = [
    t.evidenceReused ? 'Evidence: reused' : typeof t.evidenceMs === 'number' && `Transcript + frames: ${seconds(t.evidenceMs)}`,
    typeof t.prepareMs === 'number' && `Prepare: ${seconds(t.prepareMs)}`,
    typeof t.startupMs === 'number' && `CLI startup: ${seconds(t.startupMs)}`,
    typeof t.apiMs === 'number' && `Model: ${seconds(t.apiMs)}`,
    typeof t.cliMs === 'number' && `${LABEL[t.provider] || 'AI'} total: ${seconds(t.cliMs)}`
  ].filter(Boolean);
  if (!parts.length) return '';
  const stage = t.stages?.ms || {}, reused = t.stages?.reused || {};
  const saved = [['media', 'download'], ['transcript', 'transcript'], ['frames', 'frames']].filter(([key]) => reused[key]).map(([, label]) => label);
  const details = [
    saved.length && `Reused from an earlier run: ${saved.join(', ')}`,
    ...[['metadataCaptions', 'Captions'], ['download', 'Download'], ['frameExtraction', 'Frames'], ['transcription', 'Transcription']]
      .map(([key, label]) => typeof stage[key] === 'number' && `${label}: ${seconds(stage[key])}`),
    typeof t.frames === 'number' && `${t.frames} frames${t.imageBytes ? ` (${sizeOf(t.imageBytes)})` : ''}`,
    typeof t.payloadBytes === 'number' && `${sizeOf(t.payloadBytes)} sent`,
    typeof t.inputTokens === 'number' && `${countOf(t.inputTokens)} tokens in${t.cachedTokens ? ` (${countOf(t.cachedTokens)} cached)` : ''}`,
    typeof t.outputTokens === 'number' && `${countOf(t.outputTokens)} out`
  ].filter(Boolean);
  return `<details class="timings"><summary>Timing · ${esc(parts.join(' · '))}</summary>${details.length ? `<p>${esc(details.join(' · '))}</p>` : ''}</details>`;
}
// Versions before December 24, 2026 could drop the whole transcript while hiding file paths, if it contained a slash.
// Such notes were written from the frames alone. OLD_PATHS is that faulty pattern. Newer runs record promptBytes.
const OLD_PATHS = /`[^`]*(?:\/|\\)[^`]*`/g, SPEECH_LINE = /^\[\d+:\d\d(?::\d\d)?\] \S/m;
function lostTranscript(r) {
  const t = r.timings || {}, report = r.report || '';
  if (PENDING.includes(r.status) || r.engine !== 'local' || !PROVIDERS.includes(r.analysis) || !r.content || t.promptBytes !== undefined) return false;
  if (t.payloadBytes >= report.length) return false;
  return SPEECH_LINE.test(report) && !SPEECH_LINE.test(report.replace(OLD_PATHS, ''));
}
// The steps of a run in progress. `phase` is the step being worked on, saved by the server.
function stepList(r) {
  const steps = [['queued', 'Waiting'], ['evidence', r.engine === 'gemini' ? 'Gemini watches the video' : r.timings?.evidenceReused ? 'Transcript and frames (reused)' : 'Transcript and frames']];
  if (r.engine === 'local' && PROVIDERS.includes(r.analysis)) steps.push(['analyze', `Notes from ${LABEL[r.analysis]}`]);
  if (r.output?.type === 'obsidian') steps.push(['export', 'Save to Obsidian']);
  const at = r.status === 'queued' ? 0 : Math.max(1, steps.findIndex(([id]) => id === r.phase));
  return steps.map(([, label], i) => `<li ${i === at ? 'aria-current="step"' : i < at ? 'class="done"' : ''}>${esc(label)}</li>`).join('');
}
// What a stopped run still has, so the person knows what Resume will and will not repeat.
function resumeNote(r) {
  if (!canResume(r)) return '';
  if (r.phase === 'export' && r.content) return 'Your notes are saved. Resuming only finishes the last step.';
  if (r.phase === 'analyze' && r.report) return 'The transcript and frames are saved. Resuming goes straight to the AI step.';
  return 'Resuming starts this video again. A finished download is reused.';
}
function evidenceLine(r) {
  const e = r.evidence;
  if (!e || PENDING.includes(r.status)) return '';
  const from = {captions: ' from captions', whisperx: ' from WhisperX'}[e.source] || '';
  const parts = [
    e.lines ? `transcript${from}, ${e.from} to ${e.to}` : e.noSpeech ? 'no speech found' : 'no transcript',
    e.frames ? `${e.frames} ${e.frames === 1 ? 'frame' : 'frames'}` : 'no frames',
    e.mediaBytes ? `downloaded file (${sizeOf(e.mediaBytes)})` : ''
  ].filter(Boolean);
  const gaps = e.gaps.length ? ` Speech could not be transcribed at ${e.gaps.map(([a, b]) => `${a} to ${b}`).join(', ')}.` : '';
  return `<p class="hint evidence">Saved evidence: ${esc(parts.join(' · '))}.${esc(gaps)}</p>`;
}
function statusPill(r) {
  if (PENDING.includes(r.status)) return '<span class="pill warn"><span class="status-dot warn"></span>Working</span>';
  if (r.status === 'failed') return '<span class="pill bad">Failed</span>';
  if (r.status === 'cancelled') return '<span class="pill">Cancelled</span>';
  if (r.status === 'interrupted') return '<span class="pill">Interrupted</span>';
  if (r.note) return '<span class="pill">In Obsidian</span>';
  return '';
}
// `npm run demo`. Every answer comes from a stand-in, so the page says so and hides the model choice.
function startDemo() {
  $('#demoNote').hidden = false;
  for (const id of PROVIDERS) { LABEL[id] += ' (stand-in)'; preferences[id] = {model: '', effort: ''}; }
}
function hideBrokenThumbs(root = document) { $$('img.thumb', root).forEach(img => { img.onerror = () => { img.style.visibility = 'hidden'; }; }); }
function connectionDot(id) {
  const p = provider(id);
  return p?.available ? (p.connection === 'connected' ? 'ok' : 'warn') : 'warn';
}

/* ---------- Navigation ---------- */
function saveDraft() {
  const form = $('#createForm');
  if (form) for (const key of ['url', 'goal', 'start', 'end', 'engine', 'detail', 'folder']) {
    const el = form.elements[key];
    if (el) state.draft[key] = el.value;
  }
  try { localStorage.setItem('watcher-draft-v2', JSON.stringify({...state.draft, selectedModes: [...state.selectedModes]})); } catch {}
}
function navigate(page) {
  saveDraft();
  state.page = page;
  state.run = null;
  render();
  $('#page').focus({preventScroll: true});
  $('.scroll').scrollTop = 0;
}
function render() {
  ({create: renderCreate, shortForm: renderShortForm, library: renderLibrary, settings: renderSettings, result: renderResult})[state.page]?.();
  $('#currentPage').textContent = pageNames[state.page];
  $$('[data-page]').forEach(el => {
    if (el.dataset.page === state.page) el.setAttribute('aria-current', 'page');
    else el.removeAttribute('aria-current');
  });
  sidebar();
}
let recentMarkup;
function sidebar() {
  const ready = state.status.local?.ready;
  $('#localStatus').textContent = ready ? 'Local processing ready' : 'Set up processing';
  $('#localStatus').dataset.ready = String(Boolean(ready));
  const runs = [...state.runs].reverse();
  $('#libraryCount').textContent = runs.length || '';
  const recent = runs.slice(0, 12).map(r =>
    `<button class="recent-item ${state.run?.id === r.id ? 'active' : ''}" data-run="${r.id}" title="${esc(titleOf(r))}">${PENDING.includes(r.status) ? '<span class="dot"></span>' : ''}${esc(titleOf(r))}</button>`
  ).join('') || '<p class="recent-empty">Your recent videos will appear here.</p>';
  // Preserve keyboard focus and scroll position across unchanged polling responses.
  const list = $('#recentRuns');
  if (recentMarkup === recent) return;
  recentMarkup = recent;
  list.innerHTML = recent;
  $$('[data-run]', list).forEach(el => el.onclick = () => openRun(el.dataset.run));
}

/* ---------- Create ---------- */
const iconPaths = {
  panel: 'M5 3h14q2 0 2 2v14q0 2-2 2H5q-2 0-2-2V5q0-2 2-2M9 3v18',
  create: 'M6 5h12q4 0 4 4v6q0 4-4 4H6q-4 0-4-4V9q0-4 4-4M10 9l5 3-5 3z',
  shortForm: 'M8 2h8q2 0 2 2v16q0 2-2 2H8q-2 0-2-2V4q0-2 2-2M10 9l5 3-5 3z',
  library: 'M4 4v16M8 4v16M12 6v14M16 4l4 16',
  settings: 'M3 7h4m6 0h8M3 17h9m6 0h3M7 7a3 3 0 1 0 6 0 3 3 0 1 0-6 0M12 17a3 3 0 1 0 6 0 3 3 0 1 0-6 0',
  link: 'M10 13a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-2 2M14 11a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l2-2',
  paste: 'M9 5H6q-2 0-2 2v13q0 2 2 2h12q2 0 2-2V7q0-2-2-2h-3M9 3h6v4H9z',
  summary: 'M6 2h9l5 5v13q0 2-2 2H6q-2 0-2-2V4q0-2 2-2M14 2v6h6M8 12h8M8 16h6',
  teach: 'M2 8l10-5 10 5-10 5zM6 10v6q6 5 12 0v-6M22 8v8',
  playbook: 'M4 6l2 2 3-4M12 6h8M4 13l2 2 3-4M12 13h8M4 20h16',
  skill: 'M7 6l-5 6 5 6M17 6l5 6-5 6M14 3l-4 18',
  podcast: 'M9 6a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0zM5 11a7 7 0 0 0 14 0M12 18v4M9 22h6',
  trading: 'M3 4v16h18M6 15l5-6 4 3 6-8M16 4h5v5'
};
function modeIcon(id) {
  return `<svg aria-hidden="true" viewBox="0 0 24 24"><path d="${iconPaths[id]}"/></svg>`;
}

const pageNames = {create: 'YouTube Watch', shortForm: 'Reels & TikTok', library: 'Library', settings: 'Settings', result: 'Video notes'};
for (const button of $$('[data-page]')) {
  button.insertAdjacentHTML('afterbegin', modeIcon(button.dataset.page));
}
$('#localStatus').onclick = () => navigate('settings');
const toggle = $('#toggleNav');
toggle.innerHTML = modeIcon('panel');
toggle.onclick = () => {
  const collapsed = $('.shell').toggleAttribute('data-collapsed');
  toggle.setAttribute('aria-expanded', String(!collapsed));
};

// Blip, the play-button mascot. Moods: idle, happy (valid link), busy (processing), sleepy (nothing here).
function mascot(mood = 'idle') {
  return `<svg class="mascot" data-mood="${mood}" aria-hidden="true" viewBox="0 0 168 136">
    <rect class="bar" x="4" y="52" width="10" height="30" rx="5"/><rect class="bar" x="21" y="38" width="12" height="58" rx="6"/>
    <rect class="bar" x="135" y="38" width="12" height="58" rx="6"/><rect class="bar" x="154" y="52" width="10" height="30" rx="5"/>
    <path class="foot" d="M60 114h14v10a7 7 0 0 1-14 0zM94 114h14v10a7 7 0 0 1-14 0z"/>
    <path class="body" d="M42 56Q42 14 84 14T126 56V78Q126 120 84 120T42 78Z"/>
    <circle class="cheek" cx="58" cy="74" r="7"/><circle class="cheek" cx="110" cy="74" r="7"/>
    <ellipse class="eye" cx="66" cy="55" rx="6" ry="8"/><ellipse class="eye" cx="102" cy="55" rx="6" ry="8"/>
    <path class="lid up" d="M58 58q8-11 16 0M94 58q8-11 16 0"/><path class="lid down" d="M58 54q8 8 16 0M94 54q8 8 16 0"/>
    <path class="play" d="M75 73q0-6 5-3l17 10q5 3 0 6L80 96q-5 3-5-3z"/>
  </svg>`;
}
const equalizer = `<svg class="equalizer" aria-hidden="true" viewBox="0 0 400 240" preserveAspectRatio="xMaxYMax slice">${
  [40, 84, 60, 128, 96, 170, 132, 206, 150, 110].map((h, i) => `<rect x="${i * 40 + 6}" y="${240 - h}" width="28" height="${h + 20}" rx="14"/>`).join('')}</svg>`;
const tags = r => `<div class="tags">${r.modes.map(id => `<span class="tag">${esc(modeName(id))}</span>`).join('')}</div>`;

function renderCreate() {
  const d = state.draft, folders = state.obsidian.folders || [];
  if (d.outputType === 'obsidian' && !folders.includes(d.folder)) d.folder = '';
  $('#page').innerHTML = `
  ${!state.status.local?.ready ? '<div class="notice warn stack">Local video processing isn’t set up yet. <button type="button" class="link" data-go="settings">Set it up</button></div>' : ''}
  ${storageNotices()}
  <form id="createForm" class="create" autocomplete="off">
    <section class="hero">${equalizer}
      <div>
        <h1>What are we watching?</h1>
        <p class="lead">Turn a video into notes you can use.</p>
        <label class="label" for="videoUrl">YouTube link</label>
        <div class="url-row">${modeIcon('link')}
          <input id="videoUrl" name="url" type="url" required placeholder="Paste a YouTube URL" value="${esc(d.url)}">
          <button type="button" class="button" id="pasteUrl">${modeIcon('paste')}Paste</button>
        </div>
        <details class="more" ${d.start || d.end ? 'open' : ''}><summary>Choose a time range</summary>
          <div class="more-body">
            <label>Start<input name="start" placeholder="0:00" value="${esc(d.start)}"></label>
            <label>End<input name="end" placeholder="End of video" value="${esc(d.end)}"></label>
          </div>
        </details>
      </div>
      ${mascot()}
    </section>
    <div class="create-main">
      <section>
        <div class="card-head"><h2>Note formats</h2><span class="hint">Select one or more</span></div>
        <div class="modes">${state.modes.map(m => `
          <button type="button" class="mode" data-mode="${m.id}" aria-pressed="${state.selectedModes.has(m.id)}">
            <span class="box" aria-hidden="true"></span>${modeIcon(m.id)}<b>${esc(m.name)}</b><small>${esc(m.description)}</small>
          </button>`).join('')}
        </div>
      </section>
      <section>
        <div class="field">
          <label class="label" for="goal">Your goal <small>Recommended</small></label>
          <input id="goal" name="goal" maxlength="2000" placeholder="What would you like to learn or apply?" value="${esc(d.goal)}">
        </div>
        <p class="hint" id="visualHint"></p>
      </section>
    </div>
    <aside class="card side">
      <h2>Analysis options</h2>
      <div class="field">
        <span class="field-label">AI provider</span>
        <div class="segmented" role="radiogroup" aria-label="AI provider">${PROVIDERS.map(id => `
          <button type="button" role="radio" data-provider="${id}" aria-checked="${d.analysis === id}"><span class="status-dot ${connectionDot(id)}"></span>${LABEL[id]}</button>`).join('')}
        </div>
        <div class="model-picker" id="newModel"></div>
        <p class="provider-note" id="providerNote"></p>
      </div>
      <div class="field">
        <span class="field-label">Save to</span>
        <div class="segmented" role="radiogroup" aria-label="Save to">
          <button type="button" role="radio" data-output="chat" aria-checked="${d.outputType === 'chat'}">This app</button>
          <button type="button" role="radio" data-output="obsidian" aria-checked="${d.outputType === 'obsidian'}">Obsidian</button>
        </div>
        ${d.outputType !== 'obsidian' ? '' : folders.length
          ? `<fieldset class="destinations">
              <legend title="${esc(state.obsidian.vault)}">${esc(state.obsidian.vault.split('/').filter(Boolean).at(-1))}</legend>
              ${folders.map(f => `<label><input type="radio" name="folder" required value="${esc(f)}" ${f === d.folder ? 'checked' : ''}><span>${esc(f)}</span></label>`).join('')}
            </fieldset>`
          : '<p class="provider-note">No folders available. <button type="button" class="link" data-go="settings">Check vault folder</button></p>'}
      </div>
      <details class="more"><summary>Advanced</summary>
        <div class="more-body">
          <label>Video processing<select name="engine">
            <option value="local" ${d.engine === 'local' ? 'selected' : ''}>On this Mac (captions or WhisperX)</option>
            <option value="gemini" ${d.engine === 'gemini' ? 'selected' : ''}>Gemini (needs your key)</option>
          </select></label>
          <label>Frames<select name="detail">${DETAIL.map(([v, n]) => `<option value="${v}" ${d.detail === v ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
          <label class="check-line"><input type="checkbox" id="noAi" ${d.analysis === 'none' ? 'checked' : ''}>Transcript and frames only (no AI)</label>
        </div>
      </details>
      <button class="button primary go" type="submit" id="submitRun">${state.busy ? 'Starting…' : 'Analyze video'}</button>
      <p class="kbd-hint" role="status"></p>
    </aside>
  </form>`;

  const advanced = $('.side details');
  advanced.open = d.analysis === 'none' || d.engine !== 'local' || d.detail !== 'balanced';
  const form = $('#createForm');
  modelPicker($('#newModel'), d.analysis);
  form.onsubmit = submitRun;
  form.oninput = () => { saveDraft(); updateCreate(); };
  form.onchange = () => { saveDraft(); updateCreate(); };
  $$('[data-go]').forEach(el => el.onclick = () => navigate(el.dataset.go));
  $$('[data-mode]').forEach(el => el.onclick = () => {
    const id = el.dataset.mode;
    state.selectedModes.has(id) ? state.selectedModes.delete(id) : state.selectedModes.add(id);
    el.setAttribute('aria-pressed', state.selectedModes.has(id));
    saveDraft(); updateCreate();
  });
  function changeOption(patch, focusSelector) {
    saveDraft();
    Object.assign(state.draft, patch);
    const expanded = advanced.open;
    renderCreate();
    if (expanded) $('.side details').open = true;
    saveDraft();
    $(focusSelector).focus();
  }
  $$('[data-provider]').forEach(el => el.onclick = () =>
    changeOption({analysis: el.dataset.provider}, '[data-provider][aria-checked="true"]'));
  $$('[data-output]').forEach(el => el.onclick = () =>
    changeOption({outputType: el.dataset.output}, '[data-output][aria-checked="true"]'));
  $('#noAi').onchange = e => changeOption({analysis: e.target.checked ? 'none' : preferredProvider()}, '#noAi');
  $('#pasteUrl').onclick = async () => {
    try { $('#videoUrl').value = (await pasteText()).trim(); saveDraft(); updateCreate(); }
    catch { toast('Click the link field and press ⌘V to paste.'); $('#videoUrl').focus(); }
  };
  updateCreate();
}
function createBlocker() {
  const d = state.draft;
  if (state.busy) return 'busy';
  if (!state.selectedModes.size) return 'Choose at least one output.';
  if (d.engine === 'local' && !state.status.local?.ready) return 'Set up local video processing in Settings first.';
  if (d.engine === 'local' && !providerReady(d.analysis)) return `${LABEL[d.analysis]} isn’t connected yet.`;
  if (d.outputType === 'obsidian' && !d.folder) return 'Choose an Obsidian folder.';
  if (d.outputType === 'obsidian' && d.engine === 'local' && d.analysis === 'none') return 'Choose Codex or Claude to save a note to Obsidian.';
  return null;
}
function updateCreate() {
  const d = state.draft, note = $('#providerNote');
  if (!note) return;
  const link = $('#videoUrl');
  $('.hero .mascot').dataset.mood = link.value.trim() && link.validity.valid ? 'happy' : 'idle';
  const visualMode = ['playbook', 'trading'].some(id => state.selectedModes.has(id));
  const hint = $('#visualHint');
  hint.hidden = !visualMode;
  hint.textContent = d.engine === 'gemini' || d.detail === 'transcript' || d.analysis === 'none'
    ? 'For illustrated notes, use local processing with frames and choose Codex or Claude.'
    : 'Relevant video frames will appear alongside the steps they explain.';
  $('#newModel').hidden = d.engine !== 'local' || !PROVIDERS.includes(d.analysis);
  const p = provider(d.analysis);
  note.className = 'provider-note';
  $$('[data-provider]').forEach(el => { el.disabled = d.engine === 'gemini'; });
  if (d.engine === 'gemini') note.textContent = 'Gemini watches the video and writes the notes itself.';
  else if (d.analysis === 'none') note.textContent = 'Only the transcript and frames are saved. You can run AI on them later.';
  else if (!p?.available) {
    note.className = 'provider-note warn';
    note.innerHTML = `${esc(p?.connection === 'missing' ? `${LABEL[d.analysis]} isn’t installed.` : p?.message || 'Not signed in.')} <button type="button" class="link" data-go="settings">Connect</button>`;
    $$('[data-go]', note).forEach(el => el.onclick = () => navigate('settings'));
  } else note.textContent = p.connection === 'connected'
    ? `Connected to ${LABEL[d.analysis]}.`
    : `Check your ${LABEL[d.analysis]} sign-in before starting.`;
  const blocker = createBlocker();
  $('.kbd-hint').textContent = state.busy ? 'Starting…' : blocker || '⌘ Enter to analyze';
  $('#submitRun').disabled = Boolean(blocker);
  $('#submitRun').title = blocker && blocker !== 'busy' ? blocker : '';
}
async function submitRun(e) {
  e?.preventDefault();
  saveDraft();
  const blocked = createBlocker();
  if (blocked) { if (blocked !== 'busy') toast(blocked); return; }
  const d = state.draft;
  state.busy = true; updateCreate();
  try {
    const run = await post('/runs', {
      url: d.url.trim(), goal: d.goal, start: d.start, end: d.end, engine: d.engine,
      analysis: d.analysis, ...(d.engine === 'local' ? preferences[d.analysis] : {}), detail: d.detail, modes: [...state.selectedModes], prompts: [],
      output: d.outputType === 'obsidian' ? {type: 'obsidian', folder: d.folder} : {type: 'chat'}
    });
    state.runs.push(run); state.version = null;
    state.draft = blankDraft({engine: d.engine, analysis: d.analysis, detail: d.detail, outputType: d.outputType, folder: d.folder});
    saveDraft();
    state.busy = false;
    await openRun(run.id);
  } catch (error) { toast(error.message); }
  finally { state.busy = false; if (state.page === 'create') updateCreate(); }
}

/* ---------- Short-form ---------- */
function renderShortForm() {
  const analysis = PROVIDERS.includes(state.defaultAnalysis) && providerReady(state.defaultAnalysis)
    ? state.defaultAnalysis : PROVIDERS.find(providerReady);
  const localReady = Boolean(state.status.local?.ready);
  const clips = state.runs.filter(r => r.kind === 'short-form').slice(-3).reverse();
  $('#page').innerHTML = `
    <section class="hero">${equalizer}
    <form id="shortForm" autocomplete="off">
      <h1>Got a clip worth keeping?</h1>
      <p class="lead">Turn a Reel or TikTok into a practical lesson.</p>
      <label class="label" for="shortFormUrl">Instagram Reel or TikTok link</label>
      <div class="url-row">${modeIcon('link')}
        <input id="shortFormUrl" name="url" type="url" required placeholder="https://www.instagram.com/reel/…" value="${esc(state.shortFormUrl)}">
        <button class="button" type="button" id="pasteShortForm">${modeIcon('paste')}Paste</button>
      </div>
      <p class="provider-note">${!localReady
        ? 'Set up local video processing to watch clips. <button type="button" class="link" id="shortFormSettings">Open Settings</button>'
        : !analysis
          ? 'Connect Codex or Claude to analyze clips. <button type="button" class="link" id="shortFormSettings">Open Settings</button>'
          : `Analyzes with ${LABEL[analysis]} and saves the lesson in Library.`}</p>
      <button class="button primary" type="submit" ${!localReady || !analysis || state.busy ? 'disabled' : ''}>Analyze clip</button>
    </form>
    ${mascot()}
    </section>
    ${clips.length ? `<section class="recent-clips"><h2>Recent clips</h2><div class="list">${clips.map(runCard).join('')}</div></section>` : ''}`;
  $$('.recent-clips [data-run]').forEach(el => el.onclick = () => openRun(el.dataset.run));
  const form = $('#shortForm'), field = $('#shortFormUrl');
  const settingsButton = $('#shortFormSettings');
  if (settingsButton) settingsButton.onclick = () => navigate('settings');
  field.oninput = () => { state.shortFormUrl = field.value; };
  $('#pasteShortForm').onclick = async () => {
    try {
      const value = (await pasteText()).trim();
      if (form.isConnected) state.shortFormUrl = field.value = value;
    } catch { if (form.isConnected) field.focus(); }
  };
  form.onsubmit = async e => {
    e.preventDefault();
    if (state.busy || !analysis || !localReady) return;
    const button = $('button[type="submit"]', form);
    state.busy = button.disabled = true;
    button.textContent = 'Starting…';
    try {
      const run = await post('/runs', {kind: 'short-form', url: field.value.trim(), analysis, ...preferences[analysis]});
      state.runs.push(run); state.version = null;
      state.shortFormUrl = '';
      if (state.page === 'shortForm') await openRun(run.id);
      else sidebar();
    } catch (error) { toast(error.message); }
    finally {
      state.busy = false;
      if (state.page === 'shortForm') renderShortForm();
      else if (state.page === 'create') updateCreate();
    }
  };
}

/* ---------- Library ---------- */
function renderLibrary() {
  $('#page').innerHTML = `
  <header class="page-head split"><div><h1>Library</h1><p>Every video you’ve analyzed, newest first.</p></div>
    <input id="librarySearch" class="search" type="search" aria-label="Search library" placeholder="Search titles, channels, goals…" value="${esc(state.filter)}">
  </header>
  ${storageNotices()}
  <div class="sources" role="group" aria-label="Video source">
    ${['all', 'create', 'shortForm'].map(id => `<button data-source="${id}" aria-pressed="${state.source === id}">${id === 'all' ? 'All videos' : pageNames[id]}</button>`).join('')}
  </div>
  <div id="libraryResults"></div>`;
  $$('[data-source]').forEach(button => button.onclick = () => {
    state.source = button.dataset.source;
    $$('[data-source]').forEach(b => b.setAttribute('aria-pressed', String(b === button)));
    libraryResults();
  });
  $('#librarySearch').oninput = e => { state.filter = e.target.value; libraryResults(); };
  libraryResults();
}
function runCard(r) {
  return `<button class="row" data-run="${r.id}">
      <span class="thumb-box"><img class="thumb" src="${thumb(r)}" alt="" loading="lazy"></span>
      <div class="row-text">
        <h3>${esc(titleOf(r))}</h3>
        <div class="meta">${[r.channel, dateOf(r.createdAt), engineOf(r)].filter(Boolean).map(esc).join(' · ')}</div>
        ${tags(r)}
      </div>
      ${statusPill(r)}
    </button>`;
}
function libraryResults() {
  const q = state.filter.trim().toLowerCase();
  const runs = [...state.runs].reverse()
    .filter(r => state.source === 'all' || (r.kind === 'short-form' ? 'shortForm' : 'create') === state.source)
    .filter(r => `${r.title || ''} ${r.channel || ''} ${r.videoId} ${modeNames(r.modes)} ${r.goal || ''}`.toLowerCase().includes(q));
  $('#libraryResults').innerHTML = runs.length ? `<div class="list">${runs.map(runCard).join('')}</div>`
    : `<div class="empty">${mascot('sleepy')}<h2>${state.runs.length ? 'No matches' : 'No videos yet'}</h2><p>${state.runs.length ? 'Try a different search or source.' : 'Analyze a video and it will show up here.'}</p>${state.runs.length ? '' : '<button class="button" data-go="create">New video</button>'}</div>`;
  $$('[data-run]', $('#libraryResults')).forEach(el => el.onclick = () => openRun(el.dataset.run));
  $$('[data-go]', $('#libraryResults')).forEach(el => el.onclick = () => navigate(el.dataset.go));
  hideBrokenThumbs($('#libraryResults'));
}

/* ---------- Result ---------- */
async function openRun(id) {
  saveDraft();
  try {
    state.run = await api(`/runs/${id}`);
    state.page = 'result';
    state.tab = 'notes';
    render();
    $('.scroll').scrollTop = 0;
  } catch (e) { toast(e.message); }
}
// The server decides which images belong to a run. Text from the video is never searched for file paths.
const frameList = r => r.frames || [];
const canAsk = r => !PENDING.includes(r.status) && r.engine === 'local' && Boolean(r.report) && Boolean(r.evidenceReady || r.status === 'completed');
const askPending = r => (r.questions || []).some(q => PENDING.includes(q.status));
function canRerun(r) { return !PENDING.includes(r.status) && r.engine === 'local' && r.report && (r.evidenceReady || r.status === 'completed' || r.stage === 'Processing stopped.'); }
const canResume = r => ['interrupted', 'failed', 'cancelled'].includes(r.status);
const storageNotices = () => [state.storage?.error, ...(state.storage?.notices || [])].filter(Boolean).map(text => `<div class="notice warn stack" role="status">${esc(text)}</div>`).join('');
function otherProvider(r) { return r.analysis === 'codex' ? 'claude' : r.analysis === 'claude' ? 'codex' : preferredProvider(); }
function obsidianUrl(note) { return `obsidian://open?vault=${encodeURIComponent(note.vault)}&file=${encodeURIComponent(note.path.replace(/\.md$/, ''))}`; }

function renderResult() {
  const r = state.run;
  if (!r) return;
  const pending = PENDING.includes(r.status), rerun = canRerun(r), other = otherProvider(r);
  const folders = state.obsidian.folders || [];
  const canSave = r.status === 'completed' && Boolean(r.content) && hasAI(r) && folders.length;
  const frames = frameList(r).length;
  const asked = (r.questions || []).length;
  const tabList = [['notes', 'Notes'], canAsk(r) && ['ask', asked ? `Ask (${asked})` : 'Ask'], frames && ['frames', `Frames (${frames})`]].filter(Boolean);
  if (!tabList.some(([id]) => id === state.tab)) state.tab = 'notes';
  $('#page').innerHTML = `
  <button class="back" id="back">← Library</button>
  <header class="result-head">
    <span class="thumb-box"><img class="thumb" src="${thumb(r)}" alt=""></span>
    <div>
      <h1>${esc(titleOf(r))}</h1>
      <div class="meta">${[r.channel, dateOf(r.createdAt), engineOf(r)].filter(Boolean).map(x => `<span>${esc(x)}</span>`).join('')}${statusPill(r)}</div>
      ${tags(r)}
      ${r.goal ? `<p class="goal hint"><strong>Goal:</strong> ${esc(r.goal)}</p>` : ''}
      <div class="toolbar">
        <button class="button small" id="openSource">Open video ↗</button>
        ${r.content || r.report ? '<button class="button small" id="copyOutput">Copy</button><button class="button small" id="exportOutput">Export .md</button>' : ''}
        ${canSave ? `<span class="inline-form"><select id="noteFolder" aria-label="Obsidian folder">${folders.map(f => `<option ${f === r.output?.folder ? 'selected' : ''}>${esc(f)}</option>`).join('')}</select><button class="button small" id="saveNote">Save to Obsidian</button></span>` : ''}
        ${canResume(r) ? `<button class="button small" id="resumeRun" title="Continue from the last saved step">${r.status === 'failed' ? 'Try again' : 'Resume'}</button>` : ''}
        ${rerun ? `<span class="rerun-controls"><select id="rerunProvider" aria-label="Provider">${PROVIDERS.map(id => `<option value="${id}" ${id === other ? 'selected' : ''}>${LABEL[id]}</option>`).join('')}</select><span class="model-picker" id="rerunModel"></span><button class="button small" id="rerun">Rerun</button></span>` : ''}
        <span class="spacer"></span>
        ${pending ? '<button class="button small danger" id="cancelRun">Cancel</button>' : '<button class="button small danger" id="deleteRun">Delete</button>'}
      </div>
    </div>
  </header>
  <div class="stack">
    ${pending ? `<div class="progress">${mascot('busy')}<div><strong id="progressStage">${esc(r.stage)}</strong><ol class="steps" id="progressSteps" aria-label="Steps">${stepList(r)}</ol><p>Long videos and local transcription can take several minutes. You can keep using the app.</p></div></div>` : ''}
    ${r.error ? `<div class="error-box">${esc(r.error)}</div>` : ''}
    ${r.damaged ? '<div class="error-box">Some saved text for this video is missing or damaged. The files have not been changed.</div>' : ''}
    ${resumeNote(r) ? `<div class="notice">${esc(resumeNote(r))}</div>` : ''}
    ${lostTranscript(r) ? '<div class="notice warn">An earlier version of YT Watcher sent only the frames for this video, not what was said. These notes probably miss a lot. Press Rerun to write them again with the full transcript.</div>' : ''}
    ${timingsOf(r)}
    ${evidenceLine(r)}
    ${r.note ? `<div class="notice"><span>Saved to Obsidian: <strong>${esc(r.note.path)}</strong></span><button class="link" id="openNote">Open in Obsidian ↗</button></div>` : ''}
    ${r.noteError ? `<div class="error-box">Couldn’t save to Obsidian: ${esc(r.noteError)}</div>` : ''}
    ${!pending && r.engine === 'local' && !PROVIDERS.includes(r.analysis) ? '<div class="notice">Only the transcript and frames were saved. Choose Codex or Claude and press Rerun to get notes.</div>' : ''}
    ${r.skill ? `<div class="card skill-card">
      <div><h3>Agent skill · <code>${esc(r.skill.name)}</code></h3><p>${esc(r.skill.description)}</p><p>Your assistant will follow these instructions. You’ll see the full text before anything is added.</p></div>
      <div class="toolbar"><button class="button small" data-install="claude">Add to Claude Code</button><button class="button small" data-install="codex">Add to Codex</button><button class="button small" id="copySkill">Copy SKILL.md</button></div>
    </div>` : ''}
  </div>
  ${tabList.length > 1 ? `<div class="tabs" role="tablist" aria-label="Video output">${tabList.map(([id, label]) => `<button role="tab" aria-selected="${state.tab === id}" data-tab="${id}" class="${state.tab === id ? 'active' : ''}">${label}</button>`).join('')}</div>` : ''}
  <div id="resultBody"></div>`;

  hideBrokenThumbs($('#page'));
  $('#back').onclick = () => navigate('library');
  $('#openSource').onclick = () => openExternal(r.url);
  if ($('#copyOutput')) $('#copyOutput').onclick = async () => {
    try { await copyText(r.content || r.report); toast('Copied.'); } catch { toast('Clipboard unavailable. Use Export instead.'); }
  };
  if ($('#exportOutput')) $('#exportOutput').onclick = exportRun;
  if ($('#saveNote')) $('#saveNote').onclick = async e => {
    e.target.disabled = true;
    try { state.run = {...await post(`/runs/${r.id}/obsidian`, {folder: $('#noteFolder').value}), skill: r.skill}; renderResult(); toast('Saved to Obsidian.'); await refreshRuns(); }
    catch (error) { toast(error.message); e.target.disabled = false; }
  };
  if ($('#openNote')) $('#openNote').onclick = () => openExternal(obsidianUrl(r.note));
  if (rerun) {
    const selector = $('#rerunProvider');
    selector.onchange = () => modelPicker($('#rerunModel'), selector.value);
    selector.onchange();
    $('#rerun').onclick = () => rerunWith(selector.value);
  }
  if ($('#cancelRun')) $('#cancelRun').onclick = async () => {
    try { state.run = await post(`/runs/${r.id}/cancel`); renderResult(); await refreshRuns(); } catch (e) { toast(e.message); }
  };
  if ($('#resumeRun')) $('#resumeRun').onclick = async e => {
    e.target.disabled = true;
    try { state.run = await post(`/runs/${r.id}/resume`); renderResult(); await refreshRuns(); } catch (error) { toast(error.message); e.target.disabled = false; }
  };
  if ($('#deleteRun')) $('#deleteRun').onclick = async () => {
    const count = (r.questions || []).length;
    if (!confirm(`Delete this video and its saved transcript and frames${count ? `, including ${count === 1 ? 'your question' : `your ${count} questions`} about it` : ''}?`)) return;
    try { await api(`/runs/${r.id}`, {method: 'DELETE'}); await refreshRuns(); navigate('library'); toast('Deleted.'); } catch (e) { toast(e.message); }
  };
  $$('[data-install]').forEach(el => el.onclick = () => installSkill(el));
  if ($('#copySkill')) $('#copySkill').onclick = async () => {
    const body = (r.content || '').match(/^````skill[ \t]*\r?\n([\s\S]*?)\r?\n````[ \t]*$/m)?.[1];
    try { await copyText(body.trim() + '\n'); toast('SKILL.md copied.'); } catch { toast('Clipboard unavailable.'); }
  };
  $$('[data-tab]').forEach(el => el.onclick = () => {
    state.tab = el.dataset.tab;
    $$('[data-tab]').forEach(b => {
      b.classList.toggle('active', b === el);
      b.setAttribute('aria-selected', String(b === el));
    });
    renderResultBody();
  });
  renderResultBody();
}
async function rerunWith(analysis) {
  const r = state.run;
  try {
    const next = await post(`/runs/${r.id}/regenerate`, {analysis, ...preferences[analysis]});
    await refreshRuns();
    if (state.run?.id === r.id) await openRun(next.id);
  } catch (error) { toast(error.message); }
}
// Same characters that src/skill-install.mjs counts. Showing them keeps hidden text from passing review.
const HIDDEN = /[\p{Cf}\p{Zl}\p{Zp}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\ufe00-\ufe0e\u{e0100}-\u{e01ef}]|\r(?!\n)/gu;
const showHidden = text => esc(text).replace(HIDDEN, c => `<mark>U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}</mark>`);
const homePath = file => file.replace(/^\/Users\/[^/]+/, '~');

// Nothing is written until the user approves this exact text: the server checks the hash it sent.
async function installSkill(button, message = '') {
  const run = state.run, target = button.dataset.install, assistant = target === 'claude' ? 'Claude Code' : 'Codex';
  let skill;
  button.disabled = true;
  try { skill = await api(`/runs/${run.id}/skill?target=${target}`); }
  catch (e) { toast(e.message); return; }
  finally { button.disabled = false; }
  if (!button.isConnected) return;

  const dialog = openDialog('skill', `
    <h2 id="dialogTitle">Add ${esc(skill.name)} to ${assistant}?</h2>
    <p class="hint">An AI wrote this from a video. ${assistant} will follow it as instructions, so read all of it first.</p>
    <div class="error-box" role="alert" ${message ? '' : 'hidden'}>${esc(message)}</div>
    ${skill.warnings.length ? `<div class="notice warn"><div><strong>Worth checking</strong><ul>${skill.warnings.map(w => `<li>${esc(w.message)}</li>`).join('')}</ul>These hints are automatic and can miss things.</div></div>` : ''}
    <pre tabindex="0" autofocus role="region" aria-label="Full skill text">${showHidden(skill.body)}</pre>
    <p class="hint">Saves to <code>${esc(homePath(skill.path))}</code></p>
    ${skill.exists ? `<p class="hint">${skill.unchanged ? 'This exact version is already there.' : 'A skill with this name is already there. The current version is kept beside it as a backup.'}</p>` : ''}
    <div class="toolbar"><button class="button" data-close>${skill.unchanged ? 'Close' : 'Cancel'}</button>${skill.unchanged ? '' : `<button class="button primary" data-approve>${skill.exists ? 'Replace existing skill' : `Add to ${assistant}`}</button>`}</div>`);
  const approve = $('[data-approve]', dialog);
  if (approve) approve.onclick = async () => {
    approve.disabled = true;
    try {
      const res = await rawApi(`/runs/${run.id}/skill`, {method: 'POST', body: JSON.stringify({target, sha256: skill.sha256, overwrite: skill.exists})});
      if (res.status === 409) {
        // The skill or the destination changed since this preview, so show the new state for approval.
        dialog.close();
        await installSkill(button, res.body.error);
        return;
      }
      if (res.status >= 400) throw Error(res.body.error || 'Could not add the skill.');
      dialog.close();
      button.textContent = `Added to ${assistant} ✓`;
      toast(`Saved to ${homePath(res.body.path)}`);
    } catch (e) {
      const box = $('.error-box', dialog);
      box.textContent = e.message;
      box.hidden = false;
      approve.disabled = false;
    }
  };
}
async function exportRun() {
  const r = state.run;
  try {
    const res = await rawApi(`/runs/${r.id}/export`);
    if (res.status !== 200) throw Error('Could not export this video.');
    const filename = `${(r.title || r.videoId).replace(/[\\/:*?"<>|]/g, ' ').trim().slice(0, 120)}.md`;
    await saveText(res.body, filename, 'text/markdown');
  } catch (e) { toast(e.message); }
}
/** False when the person closed the save panel. */
async function saveText(text, filename, type) {
  if (native) return native.postMessage({action: 'export', text, filename});
  const url = URL.createObjectURL(new Blob([text], {type})), a = document.createElement('a');
  a.href = url; a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
function renderResultBody() {
  const r = state.run, body = $('#resultBody');
  if (state.tab === 'frames') {
    body.innerHTML = `<div class="frames">${frameList(r).map((f, i) => `<figure><img src="/api/runs/${r.id}/frame?index=${i}&token=${esc(token)}" alt="Frame at ${esc(f.time)}" loading="lazy"><figcaption>${esc(f.time)}</figcaption></figure>`).join('')}</div>`;
    return;
  }
  if (state.tab === 'ask') { renderAsk(body); return; }
  const text = r.content || r.report;
  body.innerHTML = text ? `${citationNote(r.citations)}<div class="reading"><article class="markdown">${markdown(text, r.url, r)}</article></div>`
    : `<p class="hint">${PENDING.includes(r.status) ? 'Your notes will appear here when processing finishes.' : 'No notes are available for this video.'}</p>`;
  contents(body);
}
// Times are compared with the saved transcript and frames. This finds invented times, not wrong claims.
function citationNote(c) {
  if (!c?.unmatched?.length) return '';
  const n = c.unmatched.length;
  return `<div class="notice warn stack">${n === 1 ? 'One time' : `${n} times`} cited here ${n === 1 ? 'has' : 'have'} no saved transcript or frame nearby, so check ${n === 1 ? 'it' : 'them'} in the video: ${esc(c.unmatched.join(', '))}.</div>`;
}

/* ---------- Check a cited time ---------- */
const stampSeconds = text => text.trim().split(/\s*[-–]\s*/).map(time => time.split(':').reduce((n, part) => n * 60 + Number(part), 0));
// Clicking a time shows the saved words and picture behind it. ⌘-click, or a run without saved evidence, opens the video.
$('#page').addEventListener('click', e => {
  const link = e.target.closest('a.ts'), r = state.run;
  if (!link || !r || r.engine !== 'local' || !r.report || (!state.demo && (e.metaKey || e.ctrlKey || e.shiftKey)) || !TIMESTAMP.test(link.textContent.trim())) return;
  e.preventDefault();
  showSource(r, link);
});
async function showSource(r, link) {
  const stamp = link.textContent.trim(), [at, to = at] = stampSeconds(stamp);
  let source;
  try { source = await api(`/runs/${r.id}/source?at=${at}&to=${to}`); }
  catch (error) { toast(error.message); return; }
  if (!link.isConnected) return;
  const {frame, lines} = source, away = frame?.away ? `, ${Math.round(frame.away)} s ${frame.before ? 'before' : 'after'}` : '';
  const dialog = openDialog('source', `
    <h2 id="dialogTitle">At ${esc(stamp)}</h2>
    ${frame ? `<figure><img src="/api/runs/${r.id}/frame?index=${frame.index}&token=${esc(token)}" alt="Video frame at ${esc(frame.time)}"><figcaption>Frame at ${esc(frame.time)}${away}</figcaption></figure>` : ''}
    ${lines.length ? `<div class="transcript" tabindex="0" role="region" aria-label="Transcript">${lines.map(l => `<p ${l.cited ? 'class="cited"' : ''}><span>${esc(l.time)}</span>${esc(l.text)}</p>`).join('')}</div>${source.more ? '<p class="hint">This is the start of a longer part.</p>' : ''}`
      : `<p class="hint">${source.hasTranscript ? 'Nothing was said in the saved transcript around this time.' : 'No transcript was saved for this video.'}</p>`}
    ${!frame ? '<p class="hint">No frame was saved within a minute of this time.</p>' : ''}
    <div class="toolbar"><button class="button" data-close autofocus>Close</button><button class="button primary" data-play>Open video at ${esc(stamp.split(/\s*[-–]\s*/)[0])} ↗</button></div>`);
  // Bring the cited words into view, below the lines that lead up to them.
  const box = $('.transcript', dialog), cited = box && $('.cited', box);
  if (cited) box.scrollTop = cited.offsetTop - box.offsetTop - 40;
  $('[data-play]', dialog).onclick = () => openExternal(link.href);
  $('img', dialog)?.addEventListener('error', e => e.target.closest('figure').remove());
}
function openDialog(name, html) {
  const dialog = document.createElement('dialog');
  dialog.className = `card dialog ${name}-dialog`;
  dialog.setAttribute('aria-labelledby', 'dialogTitle');
  dialog.innerHTML = html;
  // Keep app-wide shortcuts such as ⌘N from changing the page behind the dialog.
  dialog.onkeydown = e => e.stopPropagation();
  dialog.onclose = () => dialog.remove();
  $$('[data-close]', dialog).forEach(el => el.onclick = () => dialog.close());
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}

/* ---------- Ask about this video ---------- */
function questionCard(q, r) {
  const pending = PENDING.includes(q.status), part = q.selection && !q.selection.whole && q.selection.partsTotal;
  const run = {...r, frames: frameList(r).map(({time}, i) => ({time, sent: Boolean(q.framesSent?.includes(i + 1))}))};
  return `<article class="card question" data-question="${esc(q.id)}">
    <h3>${esc(q.question)}</h3>
    <div class="meta">${[engineOf({engine: 'local', ...q}), dateOf(q.createdAt)].filter(Boolean).map(esc).join(' · ')}</div>
    ${pending ? `<p class="hint" role="status">${esc(q.stage)}</p>` : ''}
    ${q.error ? `<div class="error-box">${esc(q.error)}</div>` : ''}
    ${!pending && !q.content && !q.error ? '<p class="hint">Stopped before it was answered.</p>' : ''}
    ${q.content ? `${citationNote(q.citations)}<div class="markdown answer">${markdown(q.content, r.url, run)}</div>` : ''}
    ${q.content && part ? `<p class="hint">Long transcript: this answer used ${q.selection.parts} of ${q.selection.partsTotal} parts, chosen to match your question.</p>` : ''}
    <div class="toolbar">${pending ? '<button class="button small danger" data-ask="cancel">Cancel</button>'
      : `${q.content ? '<button class="button small" data-ask="copy">Copy</button>' : '<button class="button small" data-ask="resume">Try again</button>'}<button class="button small danger" data-ask="delete">Delete</button>`}</div>
  </article>`;
}
function renderQuestions() {
  const r = state.run, list = $('#questions');
  if (!list) return;
  list.innerHTML = r.questions.map(q => questionCard(q, r)).join('');
  const act = {
    copy: async q => { await copyText(q.content); toast('Copied.'); },
    cancel: q => post(`/runs/${q.id}/cancel`),
    resume: q => post(`/runs/${q.id}/resume`),
    delete: async q => { if (confirm('Delete this question and its answer?')) await api(`/runs/${q.id}`, {method: 'DELETE'}); }
  };
  $$('[data-ask]', list).forEach(el => el.onclick = async () => {
    const q = r.questions.find(item => item.id === el.closest('[data-question]').dataset.question);
    el.disabled = true;
    try { await act[el.dataset.ask](q); if (el.dataset.ask !== 'copy') await refreshQuestions(); }
    catch (e) { toast(e.message); }
    el.disabled = false;
  });
  const tab = $('[data-tab="ask"]');
  if (tab) tab.textContent = r.questions.length ? `Ask (${r.questions.length})` : 'Ask';
}
async function refreshQuestions() {
  const id = state.run.id, run = await api(`/runs/${id}`);
  if (state.page !== 'result' || state.run?.id !== id) return;
  const changed = JSON.stringify(state.run.questions) !== JSON.stringify(run.questions);
  state.run = run;
  if (changed) renderQuestions(); // Leaves the question being typed alone.
}
function renderAsk(body) {
  const r = state.run, chosen = preferredProvider();
  body.innerHTML = `<div class="ask">
    <div id="questions"></div>
    <form class="card" id="askForm">
      <label class="label" for="askText">Ask about this video</label>
      <textarea id="askText" rows="3" maxlength="2000" required placeholder="What did they say about…?">${esc(state.askDrafts[r.id] || '')}</textarea>
      <p class="hint">Answers come from the saved transcript and frames, so nothing is downloaded again. The AI you choose receives your question, matching parts of the transcript, some frames, and recent questions and notes when useful.</p>
      <div class="toolbar"><select id="askProvider" aria-label="Provider">${PROVIDERS.map(id => `<option value="${id}" ${id === chosen ? 'selected' : ''} ${providerReady(id) ? '' : 'disabled'}>${LABEL[id]}</option>`).join('')}</select><span class="model-picker" id="askModel"></span><span class="spacer"></span><button class="button primary" type="submit">Ask</button></div>
    </form></div>`;
  renderQuestions();
  const form = $('#askForm'), text = $('#askText'), selector = $('#askProvider'), button = $('[type=submit]', form);
  selector.onchange = () => modelPicker($('#askModel'), selector.value);
  selector.onchange();
  text.oninput = () => { state.askDrafts[r.id] = text.value; };
  form.onsubmit = async e => {
    e.preventDefault();
    if (button.disabled || !text.value.trim()) return;
    button.disabled = true;
    try {
      const run = await post(`/runs/${r.id}/ask`, {question: text.value, analysis: selector.value, ...preferences[selector.value]});
      state.askDrafts[r.id] = '';
      if (state.run?.id === r.id) {
        state.run = run;
        if (text.isConnected) { text.value = ''; renderQuestions(); $('#questions').lastElementChild?.scrollIntoView({block: 'nearest'}); }
      }
    } catch (error) { toast(error.message); }
    button.disabled = false;
  };
}
// Long notes get a clickable outline built from their section headings.
function contents(body) {
  const headings = $$('.markdown h2', body);
  if (headings.length < 3) return;
  const nav = document.createElement('nav');
  nav.className = 'toc';
  nav.setAttribute('aria-label', 'In these notes');
  nav.innerHTML = '<p>In these notes</p>';
  for (const heading of headings) {
    const button = document.createElement('button');
    const label = heading.cloneNode(true);
    $$('.ts', label).forEach(stamp => stamp.remove());
    button.textContent = label.textContent.trim() || heading.textContent;
    button.onclick = () => {
      const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
      heading.tabIndex = -1;
      heading.focus({preventScroll: true});
      heading.scrollIntoView({behavior: still ? 'auto' : 'smooth'});
    };
    nav.append(button);
  }
  $('.reading', body).append(nav);
}

/* ---------- Markdown ---------- */
// Transcripts count minutes past an hour, so [125:10] is a valid time too.
const TIMESTAMP = /^(?:\d{1,2}:)?\d{1,3}:[0-5]\d(?:\s*[-–]\s*(?:\d{1,2}:)?\d{1,3}:[0-5]\d)?$/;
function inline(source, url) {
  const codes = [];
  let t = String(source).replace(/`([^`]+)`/g, (_, code) => { codes.push(code); return `\u0000${codes.length - 1}\u0000`; });
  t = esc(t);
  t = t.replace(/\[((?:\d{1,2}:)?\d{1,3}:[0-5]\d(?:\s*[-–]\s*(?:\d{1,2}:)?\d{1,3}:[0-5]\d)?)\](?!\()/g, (all, stamp) => {
    if (!url?.startsWith('https://www.youtube.com/watch?v=')) return all;
    const seconds = stamp.split(/\s*[-–]\s*/)[0].split(':').reduce((n, p) => n * 60 + Number(p), 0);
    return `<a class="ts" href="${esc(url)}&amp;t=${seconds}s" target="_blank" rel="noopener noreferrer">${stamp}</a>`;
  });
  t = t.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, href) => `<a ${TIMESTAMP.test(label) ? 'class="ts" ' : ''}href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`);
  t = t.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  t = t.replace(/(^|[^*\w])\*(?!\s)([^*]+?)\*(?!\*)/g, '$1<em>$2</em>');
  return t.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${esc(codes[i])}</code>`);
}
// An escaped \| stays inside its cell. Written without lookbehind, which macOS 13.0 to 13.2 cannot read.
function cells(line) {
  return line.trim().replace(/\\\|/g, '\u0001').replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.replaceAll('\u0001', '\\|').trim());
}
function markdown(source, url, run) {
  const frames = frameList(run);
  const lines = String(source).split('\n'), stack = [];
  let html = '', para = [], quote = [], i = 0;
  const flushPara = () => { if (para.length) { html += `<p>${inline(para.join(' '), url)}</p>`; para = []; } };
  const flushQuote = () => { if (quote.length) { html += `<blockquote>${inline(quote.join(' '), url)}</blockquote>`; quote = []; } };
  const closeLists = (indent = -1) => { while (stack.length && stack.at(-1).indent > indent) html += `</li></${stack.pop().type}>`; };
  const flushAll = () => { flushPara(); flushQuote(); closeLists(); };
  while (i < lines.length) {
    const line = lines[i];
    const image = line.match(/^\s*<!--frame:(\d+)-->\s*$/);
    if (image) {
      flushAll();
      const index = Number(image[1]) - 1;
      const frame = frames[index];
      if (frame && frame.sent !== false) html += `<img class="note-frame" loading="lazy" src="/api/runs/${run.id}/frame?index=${index}&token=${esc(token)}" alt="Video frame at ${esc(frame.time)}">`;
      i++;
      continue;
    }
    const fence = line.match(/^\s*(`{3,}|~{3,})\s*([\w.-]*)\s*$/);
    if (fence) {
      flushAll();
      const [marker, lang] = [fence[1], fence[2]], code = [];
      i++;
      while (i < lines.length && !(lines[i].trim().startsWith(marker[0].repeat(marker.length)) && /^\s*[`~]+\s*$/.test(lines[i]))) code.push(lines[i++]);
      i++;
      if (lang === 'skill') html += '<div class="code-label">SKILL.md</div>';
      html += `<pre><code>${esc(code.join('\n'))}</code></pre>`;
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line) && /^\s*\|?\s*:?-{3,}/.test(lines[i + 1] || '')) {
      flushAll();
      const head = cells(line);
      i += 2;
      let rows = '';
      while (i < lines.length && /^\s*\|/.test(lines[i])) rows += `<tr>${cells(lines[i++]).map(c => `<td>${inline(c, url)}</td>`).join('')}</tr>`;
      html += `<table><thead><tr>${head.map(c => `<th>${inline(c, url)}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table>`;
      continue;
    }
    const heading = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    const item = line.match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
    if (heading) { flushAll(); const n = Math.min(heading[1].length, 4); html += `<h${n}>${inline(heading[2], url)}</h${n}>`; }
    else if (item) {
      flushPara(); flushQuote();
      const indent = item[1].replace(/\t/g, '  ').length, type = /\d/.test(item[2]) ? 'ol' : 'ul';
      let content = item[3], cls = '';
      const task = content.match(/^\[([ xX])\]\s+(.*)$/);
      if (task) { cls = ' class="task"'; content = `<input type="checkbox" disabled ${task[1] !== ' ' ? 'checked' : ''}>${inline(task[2], url)}`; }
      else content = inline(content, url);
      if (!stack.length || indent > stack.at(-1).indent) { html += `<${type}>`; stack.push({type, indent}); }
      else {
        closeLists(indent);
        if (stack.length && stack.at(-1).type !== type) { html += `</li></${stack.pop().type}><${type}>`; stack.push({type, indent}); }
        else if (stack.length) html += '</li>';
        else { html += `<${type}>`; stack.push({type, indent}); }
      }
      html += `<li${cls}>${content}`;
    }
    else if (!line.trim()) { flushPara(); flushQuote(); }
    else if (stack.length && /^\s+\S/.test(line)) html += ` ${inline(line.trim(), url)}`;
    else if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { flushAll(); html += '<hr>'; }
    else if (/^\s*>/.test(line)) { flushPara(); closeLists(); quote.push(line.replace(/^\s*>\s?/, '')); }
    else { flushQuote(); closeLists(); para.push(line.trim()); }
    i++;
  }
  flushAll();
  return html;
}

/* ---------- Settings ---------- */
async function saveSettings(patch) {
  const result = await api('/settings', {method: 'PUT', body: JSON.stringify({
    defaultEngine: state.defaultEngine, defaultAnalysis: state.defaultAnalysis,
    ...patch
  })});
  state.defaultEngine = result.defaultEngine;
  state.defaultAnalysis = result.defaultAnalysis;
  state.obsidian = result.obsidian;
}
function providerSetting(id) {
  const p = provider(id) || {}, connected = p.available && p.connection === 'connected';
  const status = {connected: 'Connected', missing: 'Not installed', 'sign-in': 'Sign-in needed', expired: 'Sign-in expired', unknown: 'Status unknown'}[p.connection] || 'Checking…';
  const install = id === 'codex' ? 'npm install -g @openai/codex' : 'curl -fsSL https://claude.ai/install.sh | bash';
  const login = id === 'codex' ? 'codex login' : `${p.command || 'claude'} auth login`;
  const about = id === 'codex' ? 'Uses the Codex CLI with your ChatGPT account.'
    : `Uses Claude Code with your Claude account.${p.bundled ? ' Found inside the Claude desktop app.' : ' If you have the Claude desktop app, its built-in copy is found automatically.'}`;
  const command = c => `<div class="command"><code>${esc(c)}</code><button class="link" data-copy="${esc(c)}">Copy</button></div>`;
  return `<div class="setting"><div><h3>${LABEL[id]}</h3><p>${about}</p>
    ${connected ? '' : `<div class="commands">${p.connection === 'missing' ? command(install) : ''}${command(login)}<p class="hint">Run these in Terminal, then press Refresh.</p></div>`}
  </div><span class="pill ${connected ? 'ok' : 'warn'}"><span class="status-dot ${connected ? 'ok' : 'warn'}"></span>${status}</span></div>`;
}
function renderSettings() {
  const s = state.status, local = s.local || {}, setup = state.setup || {}, installing = setup.status === 'running', o = state.obsidian;
  $('#page').innerHTML = `
  <header class="page-head split"><div><h1>Settings</h1><p>Connect your AI accounts, Obsidian, and local video processing.</p></div><button class="button" id="refreshSetup">Refresh</button></header>
  <div class="settings">
    <section class="card">
      <div class="card-head"><h2>AI accounts</h2></div>
      ${PROVIDERS.map(providerSetting).join('')}
      <div class="setting"><div><h3>Default for new videos</h3><p>You can switch on each video, or rerun a saved one with the other.</p></div>
        <select aria-label="Default AI provider" id="defaultAnalysis">${PROVIDERS.map(id => `<option value="${id}" ${id === state.defaultAnalysis ? 'selected' : ''}>${LABEL[id]}</option>`).join('')}</select></div>
    </section>
    <section class="card">
      <div class="card-head"><h2>Obsidian</h2></div>
      <label class="label" for="vaultPath">Vault folder</label>
      <div class="vault-row"><input id="vaultPath" value="${esc(o.vault)}" placeholder="/Users/you/Documents/My Vault"><button class="button" id="saveVault">Save</button></div>
      <p class="hint">Each video becomes a new note named after the video. Existing notes are never changed.</p>
      <label class="label mt" for="hiddenFolders">Folders to hide <small>One per line</small></label>
      <div class="vault-row"><textarea id="hiddenFolders" rows="3" aria-describedby="hiddenHint">${esc((o.excluded || []).join('\n'))}</textarea><button class="button" id="saveHidden">Save</button></div>
      <p class="hint" id="hiddenHint">Hidden folders are not offered when you save a note.</p>
    </section>
    <section class="card">
      <div class="card-head"><h2>Video processing</h2><span class="pill ${local.ready ? 'ok' : 'warn'}">${local.platformError ? 'Unsupported Mac' : local.ready ? 'Ready' : 'Setup needed'}</span></div>
      <p class="hint">Captions are used first. Videos without captions are transcribed on this Mac with WhisperX.</p>
      <div class="tags mt">${Object.entries(s.tools || {}).map(([name, ok]) => `<span class="tag">${esc(name)} ${ok ? '✓' : '— missing'}</span>`).join('')}<span class="tag">WhisperX ${local.whisperxReady ? '✓' : '— not installed'}</span></div>
      ${local.platformError ? `<div class="error-box mt">${esc(local.platformError)}</div>` : !local.ready || installing ? `
        <label class="consent"><input type="checkbox" id="setupConsent" ${installing ? 'disabled' : ''}> Download and install the local tools and WhisperX model (about 1.5 GB, needs 3 GB free).</label>
        <button class="button primary" id="installLocal" ${installing ? 'disabled' : ''}>${installing ? 'Installing…' : 'Install'}</button>
        ${installing ? '<button class="button danger" id="cancelSetup">Cancel</button>' : ''}` : ''}
      <p class="hint" id="setupStage" role="status">${esc(setup.stage || '')}</p>
      ${setup.error ? `<div class="error-box">${esc(setup.error)}</div>` : ''}
      ${setup.logs?.length ? `<details class="log"><summary>Installation log</summary><pre id="setupLog">${esc(setup.logs.join('\n'))}</pre></details>` : ''}
      <div class="setting mt"><div><h3>Default processing</h3><p>Gemini is optional and needs your own key.</p></div>
        <select id="defaultEngine"><option value="local" ${state.defaultEngine === 'local' ? 'selected' : ''}>On this Mac</option><option value="gemini" ${state.defaultEngine === 'gemini' ? 'selected' : ''}>Gemini</option></select></div>
    </section>
    <section class="card" id="storageCard" aria-live="polite"></section>
    <section class="card">
      <div class="card-head"><h2>Help</h2></div>
      <div class="setting"><div><h3>Diagnostics report</h3><p>A text file with versions, settings, sizes, timings and errors, for asking for help. It leaves out titles, links, transcripts and notes, and you see it before saving. Nothing is sent anywhere.</p></div>
        <button class="button" id="diagnostics">Create report</button></div>
    </section>
  </div>`;
  renderStorage();
  loadStorage();
  $('#diagnostics').onclick = showDiagnostics;
  $('#refreshSetup').onclick = refreshSetup;
  $$('[data-copy]').forEach(el => el.onclick = async () => { try { await copyText(el.dataset.copy); toast('Copied.'); } catch (e) { toast(e.message); } });
  $('#defaultAnalysis').onchange = async e => {
    try { await saveSettings({defaultAnalysis: e.target.value}); state.draft.analysis = state.defaultAnalysis; saveDraft(); toast('Default updated.'); } catch (error) { toast(error.message); }
  };
  $('#defaultEngine').onchange = async e => {
    try { await saveSettings({defaultEngine: e.target.value}); state.draft.engine = state.defaultEngine; saveDraft(); toast('Default updated.'); } catch (error) { toast(error.message); }
  };
  // Both buttons save both fields, so refreshing the page never drops an unsaved edit in the other one.
  const saveObsidian = message => async () => {
    try {
      await saveSettings({
        obsidianVault: $('#vaultPath').value.trim(), obsidianFolders: [],
        obsidianExcluded: $('#hiddenFolders').value.split('\n').map(name => name.trim()).filter(Boolean)
      });
      renderSettings();
      toast(message);
    } catch (e) { toast(e.message); }
  };
  $('#saveVault').onclick = saveObsidian('Vault saved. Choose a folder when saving your notes.');
  $('#saveHidden').onclick = saveObsidian('Hidden folders saved.');
  if ($('#installLocal')) $('#installLocal').onclick = async () => {
    if (!$('#setupConsent').checked) { toast('Tick the box to confirm the download first.'); return; }
    try { state.setup = await post('/setup', {consent: true}); renderSettings(); } catch (e) { toast(e.message); }
  };
  if ($('#cancelSetup')) $('#cancelSetup').onclick = async () => { try { await post('/setup/cancel'); toast('Stopping setup…'); } catch (e) { toast(e.message); } };
}
async function loadStorage() {
  try { state.disk = await api('/storage'); } catch (error) { state.disk = {error: error.message}; }
  renderStorage();
}
function renderStorage() {
  const card = $('#storageCard'), d = state.disk;
  if (!card) return;
  if (!d || d.error) { card.innerHTML = `<div class="card-head"><h2>Storage</h2></div><p class="hint">${d ? esc(d.error) : 'Measuring…'}</p>`; return; }
  const old = d.oldHistory, total = Object.values(d.size).reduce((sum, n) => sum + n, 0) + (old?.bytes || 0);
  const row = (title, bytes, about, button = '') => `<div class="setting"><div><h3>${title} <span class="size">${sizeOf(bytes)}</span></h3><p>${about}</p></div>${button}</div>`;
  card.innerHTML = `<div class="card-head"><h2>Storage</h2><span class="hint">${sizeOf(total)} on this Mac</span></div>
    ${row('Downloaded videos', d.size.media, 'Only needed to process the same video again. Your notes, transcripts and frames don’t use them.', d.videos.length ? '<button class="button" id="cleanVideos">Choose what to remove</button>' : '')}
    ${row('Frames', d.size.frames, 'The pictures shown in your notes. Removed when you delete a video.')}
    ${row('Transcripts, notes and history', d.size.text, 'Removed when you delete a video.')}
    ${d.leftovers.folders ? row('Unused files', d.size.leftovers, d.leftovers.removable ? 'Left behind by videos that are no longer in your library.' : 'Kept, because some saved videos are damaged and may need them.', d.leftovers.removable ? '<button class="button" id="cleanLeftovers">Remove</button>' : '') : ''}
    ${old ? row('Old history file', old.bytes, old.keep ? esc(old.keep) : 'A copy of your history from before build 109. This version doesn’t use it.', old.keep ? '' : '<button class="button" id="cleanHistory">Remove</button>') : ''}`;
  if ($('#cleanVideos')) $('#cleanVideos').onclick = chooseVideos;
  if ($('#cleanLeftovers')) $('#cleanLeftovers').onclick = () => confirmClean({leftovers: true}, 'Remove unused files?', `<p>This frees ${sizeOf(d.size.leftovers)}. No video in your library uses these files.</p>`);
  if ($('#cleanHistory')) $('#cleanHistory').onclick = () => confirmClean({oldHistory: true}, 'Remove the old history file?',
    `<p>This frees ${sizeOf(old.bytes)}. Every video in it that you kept is already saved in the new format. Text from videos you deleted is removed for good.</p><p><strong>Build 108 and older only read this file.</strong> If you open one of those, its library will be empty.</p>`);
}
function chooseVideos() {
  const videos = state.disk.videos;
  const dialog = confirmClean(() => ({videos: picked().map(v => v.key)}), 'Remove downloaded videos', `
    <p>Your notes, transcripts and frames stay, and Rerun and Ask keep working. Analyzing one of these videos again later will download it again.</p>
    <div class="pick"><label><input type="checkbox" id="pickAll" autofocus><strong>Select all</strong></label>
      ${videos.map((v, i) => `<label><input type="checkbox" data-pick="${i}"><span>${esc(v.title || `Video ${v.videoId}`)}</span><span class="size">${sizeOf(v.bytes)}</span></label>`).join('')}</div>`);
  const boxes = $$('[data-pick]', dialog), all = $('#pickAll', dialog), button = $('[data-approve]', dialog);
  const picked = () => boxes.filter(box => box.checked).map(box => videos[box.dataset.pick]);
  const update = () => {
    const chosen = picked();
    all.checked = chosen.length === videos.length;
    all.indeterminate = Boolean(chosen.length) && !all.checked;
    button.disabled = !chosen.length;
    button.textContent = chosen.length ? `Remove ${chosen.length} (${sizeOf(chosen.reduce((sum, v) => sum + v.bytes, 0))})` : 'Remove';
  };
  all.onchange = () => { boxes.forEach(box => { box.checked = all.checked; }); update(); };
  boxes.forEach(box => { box.onchange = update; });
  update();
}
function confirmClean(request, title, html) {
  const dialog = openDialog('clean', `<h2 id="dialogTitle">${title}</h2>${html}<div class="error-box" role="alert" hidden></div>
    <div class="toolbar"><button class="button" data-close>Cancel</button><button class="button danger" data-approve>Remove</button></div>`);
  const button = $('[data-approve]', dialog);
  button.onclick = async () => {
    button.disabled = true;
    try {
      const {freed, ...disk} = await post('/storage/clean', typeof request === 'function' ? request() : request);
      state.disk = disk;
      dialog.close();
      renderStorage();
      toast(`Freed ${sizeOf(freed)}.`);
    } catch (error) {
      const box = $('.error-box', dialog);
      box.textContent = error.message;
      box.hidden = false;
      button.disabled = false;
      loadStorage();
    }
  };
  return dialog;
}
async function showDiagnostics(e) {
  const button = e.target;
  let text;
  button.disabled = true;
  try { ({text} = await api('/diagnostics')); } catch (error) { toast(error.message); return; } finally { button.disabled = false; }
  if (!button.isConnected) return;
  const dialog = openDialog('report', `<h2 id="dialogTitle">Diagnostics report</h2><p class="hint">Read it before you share it. Error messages are cleaned automatically, which can miss something.</p>
    <pre tabindex="0" role="region" aria-label="Report">${esc(text)}</pre>
    <div class="toolbar"><button class="button" data-close>Close</button><button class="button" data-copy-report>Copy</button><button class="button primary" data-save>Save</button></div>`);
  $('[data-copy-report]', dialog).onclick = async () => { try { await copyText(text); dialog.close(); toast('Copied.'); } catch { toast('Clipboard unavailable. Use Save instead.'); } };
  $('[data-save]', dialog).onclick = async () => { try { if (await saveText(text, 'yt-watcher-diagnostics.txt', 'text/plain') !== false) dialog.close(); } catch (error) { toast(error.message); } };
}
async function refreshSetup() {
  try {
    Object.assign(state, await api('/setup'));
    if (state.page === 'settings') renderSettings(); else if (state.page === 'create') renderCreate();
    toast('Checks refreshed.');
  } catch (e) { toast(e.message); }
}

/* ---------- Polling ---------- */
async function refreshRuns() {
  const {version, runs} = await api(`/runs?known=${state.version || ''}`);
  state.version = version;
  if (runs) state.runs = runs;
  sidebar();
}
// Every 2 seconds while something is happening, every 10 when nothing is.
function working() {
  const young = r => !r.title && Date.now() - Date.parse(r.createdAt) < 60000;
  return missed > 0 || state.setup?.status === 'running' || state.runs.some(r => PENDING.includes(r.status) || young(r)) || Boolean(state.run && askPending(state.run));
}
function schedulePoll(ms) { clearTimeout(pollTimer); pollTimer = setTimeout(poll, ms); }
function connection(error) {
  missed = error ? missed + 1 : 0;
  const el = $('#connection');
  el.hidden = missed < 2; // One missed answer is not worth a warning.
  el.textContent = missed < 2 ? '' : /^Reopen YT Watcher/.test(error.message) ? error.message : 'Not responding. Trying again…';
}
// A request to a service that stopped may never be answered, and polling must not wait for it forever.
const answered = promise => {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Error('No answer.')), 30000); })]).finally(() => clearTimeout(timer));
};
async function poll() {
  if (polling || document.hidden) return; // Showing the window again starts it at once.
  polling = true;
  try { await answered(refresh()); connection(null); }
  catch (error) { connection(error); }
  finally { polling = false; schedulePoll(working() ? 2000 : 10000); }
}
async function refresh() {
  if (state.setup?.status === 'running') {
    const previous = state.setup.status;
    Object.assign(state, await api('/setup'));
    if (state.page === 'settings') {
      if (state.setup.status !== previous) renderSettings();
      else { if ($('#setupStage')) $('#setupStage').textContent = state.setup.stage; if ($('#setupLog')) $('#setupLog').textContent = (state.setup.logs || []).join('\n'); }
    }
  }
  const signature = () => JSON.stringify(state.runs.map(r => [r.status, r.title]));
  const before = signature();
  await refreshRuns();
  const r = state.run;
  if (state.page === 'result' && r && (PENDING.includes(r.status) || !r.title)) {
    const run = await api(`/runs/${r.id}`);
    if (state.page === 'result' && state.run?.id === run.id) {
      const changed = r.status !== run.status || r.title !== run.title;
      state.run = run;
      if (changed) renderResult();
      else if ($('#progressStage')) { $('#progressStage').textContent = run.stage; $('#progressSteps').innerHTML = stepList(run); }
    }
  } else if (state.page === 'result' && r && askPending(r)) await refreshQuestions();
  else if (state.page === 'library' && before !== signature()) libraryResults();
}

/* ---------- Start ---------- */
$$('[data-page]').forEach(el => el.onclick = () => navigate(el.dataset.page));
$('.brand').onclick = e => { e.preventDefault(); navigate('create'); };
document.addEventListener('keydown', e => {
  if (e.target.matches('[role="radio"], [role="tab"]') && ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) {
    e.preventDefault();
    const items = $$('button:enabled', e.target.parentElement);
    const next = items.indexOf(e.target) + (e.key === 'ArrowRight' ? 1 : -1);
    const button = items[e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : (next + items.length) % items.length];
    button.focus();
    button.click();
    return;
  }
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
    const form = $('#createForm') || $('#shortForm') || $('#askForm');
    if (form) { e.preventDefault(); form.requestSubmit(); }
  }
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'n') { e.preventDefault(); navigate('create'); $('#videoUrl')?.focus(); }
});
window.addEventListener('beforeunload', saveDraft);
async function init() {
  $('#page').innerHTML = '<div class="loading">Opening…</div>';
  try {
    Object.assign(state, await api('/bootstrap'));
    if (state.demo) startDemo();
    state.draft = blankDraft({engine: state.defaultEngine, analysis: preferredProvider()});
    try {
      const saved = JSON.parse(localStorage.getItem('watcher-draft-v2'));
      if (saved) {
        const {selectedModes} = saved;
        for (const key of Object.keys(state.draft)) {
          if (typeof saved[key] === 'string') state.draft[key] = saved[key];
        }
        const modes = (selectedModes || []).filter(x => state.modes.some(m => m.id === x));
        if (modes.length) state.selectedModes = new Set(modes);
      }
    } catch {}
    if (state.demo) state.draft.url ||= state.demo.url;
    if (!state.status.local?.ready) navigate('settings'); else render();
    schedulePoll(2000);
    document.addEventListener('visibilitychange', poll);
  } catch (e) {
    $('#page').innerHTML = `<div class="error-box">${esc(e.message)}<p>Close this window and reopen YT Watcher.</p></div>`;
  }
}
init();
