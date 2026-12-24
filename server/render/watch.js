'use strict';
/**
 * A watch in words. Every page that shows a watch, an extraction, a condition or a check state says
 * what it means in plain sentences instead of printing the JSON the contract carries — the README's
 * honesty rule applied to the site: the words are derived from the stored watch and the recorded
 * state, never a guess, and everything goes through the escaping `html` tag.
 */
const { html, time } = require('./html');

const CADENCES = [
    { sec: 900, label: 'every 15 minutes' },
    { sec: 3600, label: 'every hour' },
    { sec: 21600, label: 'every 6 hours' },
    { sec: 86400, label: 'every day' },
];
/** The cadences the form offers a person; the contract's floor is 30 s, the site's floor is 15 min. */
const CADENCE_OPTIONS = CADENCES.map((c) => c.sec);
const MIN_CADENCE_SEC = 900;

function everyWords(sec) {
    const n = Number(sec);
    if (!Number.isFinite(n) || n <= 0) return 'on no cadence';
    const known = CADENCES.find((c) => c.sec === n);
    if (known) return known.label;
    if (n % 86400 === 0) return `every ${n / 86400} day${n / 86400 === 1 ? '' : 's'}`;
    if (n % 3600 === 0) return `every ${n / 3600} hour${n / 3600 === 1 ? '' : 's'}`;
    if (n % 60 === 0) return `every ${n / 60} minute${n / 60 === 1 ? '' : 's'}`;
    return `every ${n} seconds`;
}

const host = (url) => { try { return new URL(url).host; } catch { return url ? String(url) : 'an unnamed source'; } };
const short = (s, n = 80) => { const t = String(s == null ? '' : s); return t.length <= n ? t : `${t.slice(0, n - 1)}…`; };

/** The extracted value, as text, shortened. Objects are shown as their JSON, escaped. */
function valueWords(value, max = 90) {
    if (value === undefined || value === null) return html`<span class="muted">nothing stated</span>`;
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    return html`<code title="${String(text).slice(0, 200)}">${short(text, max)}</code>`;
}

/**
 * The evidence one alert carries, in words: the value before and after, the source address and when
 * the value was fetched. A part the watch did not store is left out, never filled in.
 */
function evidenceWords(evidence) {
    if (!evidence) return '';
    const before = evidence.before == null ? html`<span class="muted">nothing recorded</span>` : valueWords(evidence.before, 60);
    const after = evidence.after == null ? html`<span class="muted">nothing stated</span>` : valueWords(evidence.after, 60);
    const from = evidence.source_url ? html`, from <code>${evidence.source_url}</code>` : '';
    const fetched = evidence.fetched_at ? html`, fetched ${time(evidence.fetched_at)}` : '';
    return html`<span class="muted small">Before ${before}; after ${after}${from}${fetched}.</span>`;
}

function extractionWords(extraction) {
    const e = extraction || {};
    if (e.kind === 'text') return 'the page text';
    if (e.kind === 'html' || e.kind === 'css') return e.selector ? html`the text of <code>${e.selector}</code>` : 'the page text';
    if (e.kind === 'regex') return html`the first match of <code>${e.selector}</code>`;
    if (e.kind === 'json' || e.kind === 'jsonpath') return e.value_path ? html`the value at <code>${e.value_path}</code>` : 'the value';
    if (e.kind === 'ai') return 'an AI reading (not supported yet)';
    return 'the value';
}

function conditionWords(condition, { forSec = true } = {}) {
    const c = condition || {};
    const v = c.value;
    let core;
    switch (c.op) {
        case 'changed': core = 'changes'; break;
        case 'gt': core = html`goes above <b>${v}</b>`; break;
        case 'gte': core = html`reaches <b>${v}</b> or more`; break;
        case 'lt': core = html`drops below <b>${v}</b>`; break;
        case 'lte': core = html`is <b>${v}</b> or less`; break;
        case 'eq': core = html`equals <b>${v}</b>`; break;
        case 'ne': core = html`is not <b>${v}</b>`; break;
        case 'contains': core = html`contains “${v}”`; break;
        case 'matches': core = html`matches <code>${v}</code>`; break;
        case 'exists': core = 'is present'; break;
        case 'absent': core = 'is absent'; break;
        default: core = 'meets its condition';
    }
    if (forSec && Number.isInteger(c.for_sec) && c.for_sec > 0) {
        const sec = c.for_sec;
        const dur = sec % 3600 === 0 ? `${sec / 3600} hour${sec / 3600 === 1 ? '' : 's'}` : sec % 60 === 0 ? `${sec / 60} minute${sec / 60 === 1 ? '' : 's'}` : `${sec} seconds`;
        return html`${core} and stays that way for ${dur}`;
    }
    return core;
}

/** What the watch reads, as words: "the text of .price on shop.example". */
function subjectWords(watch) {
    const source = watch.source || {};
    const e = watch.extraction || {};
    const path = (e.kind === 'json' || e.kind === 'jsonpath') && e.value_path ? e.value_path : null;
    if (source.kind === 'feed') {
        return e.value_path ? html`${extractionWords(watch.extraction)} of the newest item of the feed` : 'the newest item of the feed';
    }
    if (source.kind === 'webhook') {
        return path ? html`the value at <code>${path}</code> in a webhook delivery` : (e.kind === 'text' ? 'what a webhook delivery says' : 'a webhook delivery');
    }
    if (source.kind === 'node') {
        const target = (source.probe && source.probe.target) || '';
        return /^tcp:/.test(target) ? html`<b>${host(target)}</b>, seen from your computer` : html`${extractionWords(watch.extraction)} on <b>${host(target)}</b>, seen from your computer`;
    }
    if (source.kind === 'event') {
        return path ? html`the value at <code>${path}</code> of a <b>${source.pattern}</b> event` : html`a <b>${source.pattern}</b> event`;
    }
    if (source.kind === 'usage') return html`what is left of your <b>AI plan</b>, read from your computers`;
    return html`${extractionWords(watch.extraction)} on <b>${host(source.url)}</b>`;
}

/**
 * The structured condition as one sentence without the request around it:
 * "the text of .price on shop.example drops below 20". The watch list and the watch page both use it.
 */
function conditionSentence(watch) {
    const source = watch.source || {};
    const c = watch.condition || {};
    // Your AI plan usage (carriers/usage.js): "your Claude Code's weekly window resets within 12 hours with at least 15% left".
    if (source.kind === 'usage') {
        const AGENT = { 'claude-code': 'Claude Code', codex: 'Codex', opencode: 'OpenCode', 'command-code': 'Command Code', 'minimax-code': 'MiniMax Code' };
        const who = source.agent ? `your ${AGENT[source.agent] || source.agent}’s` : 'one of your coding agents’';
        const win = source.window === '5h' ? '5-hour window' : source.window === 'week' ? 'weekly window' : 'plan window';
        const within = Number.isInteger(source.reset_within_hours) ? ` resets within ${source.reset_within_hours} hour${source.reset_within_hours === 1 ? '' : 's'}` : ' resets';
        const left = c.op === 'gte' && c.value != null ? ` with at least ${c.value}% left` : '';
        return html`${who} <b>${win}</b>${within}${left}`;
    }
    if (source.kind === 'node' && /^tcp:/.test((source.probe && source.probe.target) || '') && c.op === 'eq' && c.value === 'down') {
        return html`<b>${host(source.probe.target)}</b> stops answering, seen from your computer`;
    }
    return html`${subjectWords(watch)} ${conditionWords(watch.condition)}`;
}

/** The watch as one sentence: "Tell me when … on …, checked every …". */
function inWords(watch) {
    const every = watch.cadence ? `, checked ${everyWords(watch.cadence.every_sec)}` : '';
    return html`Tell me when ${conditionSentence(watch)}${every}.`;
}

/** The plain words for one check state; `run` supplies the HTTP status a failure answered with. */
function stateWords(state, run = null) {
    switch (state) {
        case 'ok': return 'Read, nothing new';
        case 'not_modified': return 'No change (the site said so)';
        case 'no_change': return 'No change';
        case 'changed': return 'Changed';
        case 'condition_met': return 'Condition met';
        case 'http_error': return run && run.http_status ? `The site answered ${run.http_status}` : 'The site answered an error';
        case 'timeout': return 'The site did not answer in time';
        case 'parse_error': return 'The answer could not be read';
        case 'rate_limited': return 'The site asked us to wait';
        case 'budget_exceeded': return "The watch's budget was reached";
        case 'skipped': return 'This kind of check is not run yet';
        case 'disabled': return 'The watch is not active';
        default: return state ? String(state) : 'No state recorded';
    }
}

/** How a check state is pill-coloured. */
function stateKind(state) {
    if (state === 'changed' || state === 'condition_met') return 'ok';
    if (state === 'http_error' || state === 'timeout' || state === 'parse_error' || state === 'rate_limited' || state === 'budget_exceeded') return 'bad';
    if (state === 'skipped' || state === 'disabled') return 'warn';
    return '';
}

const STATUS_WORDS = { active: 'Active', paused: 'Paused', disabled: 'Disabled', failed: 'Failing' };
const statusWords = (status) => STATUS_WORDS[status] || String(status || 'unknown');
const statusKind = (status) => (status === 'active' ? 'ok' : status === 'paused' ? 'warn' : status === 'failed' ? 'bad' : '');

/** A wait in rounded words: "40 minutes", "2 hours", "3 days". */
function durationWords(ms) {
    const min = Math.max(1, Math.round(Number(ms) / 60000));
    const unit = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
    if (min < 60) return unit(min, 'minute');
    if (min < 48 * 60) return unit(Math.round(min / 6) / 10, 'hour');
    return unit(Math.round(min / 1440), 'day');
}

/** The source kinds whose checks send the site's own ETag/Last-Modified back (carriers/http.js conditionalGet). */
const CONDITIONAL_KINDS = new Set(['http', 'feed', 'api']);

/**
 * Whether the site's latest answer was a good one: a check that succeeded stamps last_success_at and the endpoint's
 * last_fetch_at with the same instant. A HEAD source keeps no body hash, so this is how its good answer is known.
 */
function goodLastAnswer(health, endpoint) {
    if (!health.last_success_at || !endpoint || !endpoint.last_fetch_at) return false;
    return Date.parse(health.last_success_at) === Date.parse(endpoint.last_fetch_at);
}

/**
 * How a watch checks, for its owner only: the validator Watch holds for the source and the wait before the next
 * check, from the recorded state (never recomputed). `endpoint` is check.endpointOf()'s answer, `undefined` when
 * that lookup failed (said as such, never as "none"). → [[term, html], …]; empty for a watch that does not poll.
 */
function checkingFacts(view, endpoint, now = Date.now()) {
    const facts = [];
    const h = view.health || {};
    if (!view.cadence || !view.cadence.every_sec) return facts;
    if (CONDITIONAL_KINDS.has(view.source.kind) && view.source.url) {
        let words;
        if (view.source.conditional === false) words = 'Off for this watch: every check reads the whole answer.';
        else if (endpoint === undefined) words = 'Could not be read just now. Reload to try again.';
        else if (endpoint && (endpoint.etag || endpoint.last_modified)) {
            // A held validator is what the next check sends, whether or not a body was hashed (a HEAD source never has one).
            const which = endpoint.etag && endpoint.last_modified ? 'its ETag and Last-Modified' : (endpoint.etag ? 'its ETag' : 'its Last-Modified date');
            words = `Yes, with ${which}: the next check asks “changed?” first, and “not modified” costs no body.`;
        } else if (!endpoint || !(endpoint.read || goodLastAnswer(h, endpoint))) {
            words = 'Not known yet: the first good answer shows whether the site gives an ETag or Last-Modified.';
        } else words = 'No: the site gave no ETag or Last-Modified, so each check reads the whole answer.';
        facts.push(['Asks first', html`${words}${endpoint && endpoint.last_fetch_at
            ? html`<br><span class="muted small">The site last answered${endpoint.last_status != null ? ` HTTP ${endpoint.last_status}` : ''} at ${time(endpoint.last_fetch_at)}.</span>` : ''}`]);
    }
    if (view.status !== 'active') return facts;
    const notBefore = h.not_before ? Date.parse(h.not_before) : 0;
    const failures = Number(h.consecutive_failures) || 0;
    const every = view.cadence.every_sec * 1000;
    if (notBefore > now) {
        // A 429 waits ten minutes when the site names no time (carriers/http.js); a 503 waits only on its Retry-After.
        facts.push(['Waiting', h.last_state === 'rate_limited'
            ? html`The site answered HTTP 429 (too many requests): no check before ${time(h.not_before)}.`
            : html`The site asked Watch to wait (<code>Retry-After</code>): no check before ${time(h.not_before)}.`]);
    } else if (failures > 0 && h.last_check_at && h.next_due_at) {
        // health.next_due_at is the later of the armed check and the site's wait: when it is the site's wait, that wait
        // has passed and the check is due now, so there is no backoff to explain.
        if (notBefore && Date.parse(h.next_due_at) === notBefore) return facts;
        // Any change of an active watch re-arms it on its cadence from that moment (registry.update): the wait after it
        // is not the backoff the failed checks set.
        if (view.updated_at && Date.parse(view.updated_at) > Date.parse(h.last_check_at)) {
            facts.push(['Backoff', html`Not now: the watch was changed after its last check, so the next check keeps ${everyWords(view.cadence.every_sec)}. If it fails too, the wait grows again; five failures in a row pause the watch.`]);
            return facts;
        }
        const gap = Date.parse(h.next_due_at) - Date.parse(h.last_check_at);
        facts.push(['Backoff', gap > every
            ? html`The next check waits ${durationWords(gap)}, not ${durationWords(every)}, because the last ones failed. One good answer goes back to ${everyWords(view.cadence.every_sec)}; five failures in a row pause the watch.`
            : html`Not yet: the next check keeps ${everyWords(view.cadence.every_sec)}. Another failure doubles the wait; five in a row pause the watch.`]);
    }
    return facts;
}

module.exports = {
    checkingFacts, durationWords,
    inWords, conditionSentence, conditionWords, extractionWords, valueWords, evidenceWords, everyWords, stateWords, stateKind,
    statusWords, statusKind, host, short, CADENCES, CADENCE_OPTIONS, MIN_CADENCE_SEC,
};
