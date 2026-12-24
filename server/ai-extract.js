'use strict';
/**
 * The `ai` extraction (plan T18, card 388): one bounded reading of a check's own evidence by OpenVibe.AI, for the
 * watch's owner. Off unless WATCH_AI_EXTRACTION=1; while off a check of an `ai` watch is `skipped` with
 * watch.extraction_unavailable and nothing is fetched (the behaviour before this module).
 *
 *   const ai = createAiExtraction({ db, ai: createAiClient(client), config });
 *   const gate = await ai.gate(watch, owner, startedAt);    // before anything is fetched
 *   gate.refused  → { state, code, detail }                 // record it, fetch nothing
 *   gate.capUsd   → the most this one reading may cost
 *   const r = await ai.read({ watch, owner, out, capUsd, key, recheck });
 *   r.fail        → { state, code, detail }, r.costUsd      // recorded, no value stated
 *   r.value, r.snapshot, r.costUsd                          // the value AI read
 *
 * Separately authorized: the operator's switch, the watch's own `extraction.ai.authorized: true` and a monthly AI
 * budget (`budget.usd_per_month` > 0). A watch made before this module has none of them, so it stays refused.
 * Scope: only a person's own watch of a public http, feed or api source fetched without a credential, own headers or
 * a project; only the capped text the selector picked (or the carrier's mapped record) and the owner's prompt leave,
 * and only to OpenVibe.AI on the owner's behalf. The URL, the name and the rest of the watch never do.
 * Budget: what this watch's runs cost since the first of the month (UTC) is read from check_runs; a lookup that fails
 * throws (never "nothing spent"). A reading whose answer is lost or late is cancelled and counted at its cap.
 */
const { extract } = require('./extract');

const PERSON = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const PUBLIC_PULL = new Set(['http', 'feed', 'api']);
const SCHEMA = { type: 'object', properties: { value: { type: ['string', 'number', 'boolean', 'null'] } }, required: ['value'] };
const OFF_DETAIL = 'ai extraction is an AI action, not a check (plan T18 step 10). Nothing was fetched.';

const monthStart = (ms) => { const d = new Date(ms); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1); };
const usd = (n) => Math.round(n * 1e6) / 1e6;
const refused = (state, code, detail) => ({ refused: { state, code, detail } });
const fail = (state, code, detail, costUsd) => ({ fail: { state, code, detail }, costUsd });

function createAiExtraction({ db, ai = null, config, log = console }) {
    const cfg = config.aiExtraction;
    const spent = db.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS spent FROM check_runs WHERE watch_id = ? AND started_at >= ?');

    /** Why this watch may not be read by AI now, or the cap of this one reading. Checked before any fetch. */
    async function gate(watch, owner, at) {
        if (!cfg.enabled) return refused('skipped', 'watch.extraction_unavailable', OFF_DETAIL);
        if (!ai) return refused('skipped', 'watch.extraction_unavailable', 'AI readings are on, but this Watch has no service credentials for OpenVibe.AI. Nothing was fetched.');
        const a = (watch.extraction && watch.extraction.ai) || {};
        if (a.authorized !== true) return refused('skipped', 'watch.ai_not_authorized', 'An AI reading needs its own yes: extraction.ai.authorized must be true. Nothing was fetched.');
        if (typeof a.prompt !== 'string' || !a.prompt.trim()) return refused('skipped', 'watch.ai_prompt_missing', 'An AI reading needs extraction.ai.prompt: what to read. Nothing was fetched.');
        const s = watch.source || {};
        const credential = s.auth && s.auth.mode && s.auth.mode !== 'none';
        if (!PERSON.test(String(owner)) || !PUBLIC_PULL.has(s.kind) || credential || (s.headers && Object.keys(s.headers).length) || watch.project_id) {
            return refused('skipped', 'watch.ai_ineligible', "AI may read only a person's own watch of a public page, feed or API fetched without a credential, own headers or a project. Nothing was fetched.");
        }
        const budget = watch.budget && watch.budget.usd_per_month;
        if (!(typeof budget === 'number' && budget > 0)) return refused('skipped', 'watch.ai_budget_required', 'An AI reading needs a monthly budget: budget.usd_per_month above 0. Nothing was fetched.');
        const row = await spent.get(watch.id, monthStart(at));
        const left = usd(budget - Number(row.spent));
        if (!(left > 0)) return refused('budget_exceeded', 'watch.ai_budget_spent', `This month's AI budget ($${budget}) is spent. Nothing was fetched.`);
        return { capUsd: usd(Math.min(left, cfg.maxUsdPerCheck)) };
    }

    /** The evidence AI may see: the selector's text, the carrier's mapped record, or the page's text; capped. */
    function evidence(watch, out) {
        let text;
        if (out.document !== undefined && !watch.extraction.selector) text = JSON.stringify(out.document);
        else {
            const kind = watch.extraction.selector ? 'css' : (/html/i.test(String(out.content_type || '')) ? 'html' : 'text');
            text = extract({ kind, selector: watch.extraction.selector || null }, { body: out.body === undefined ? null : out.body, contentType: out.content_type || null }).value;
        }
        text = text == null ? '' : String(text).trim();
        return text.length > cfg.maxChars ? text.slice(0, cfg.maxChars) : text;
    }

    async function read({ watch, owner, out, capUsd, key, recheck }) {
        const text = evidence(watch, out);   // an unsupported selector throws ExtractError, before anything is sent
        if (!text) return fail('parse_error', 'watch.ai_no_evidence', 'There was no text for AI to read. Nothing was sent.', 0);
        // The watch may have been paused, edited, given away or deleted while its page was fetched: ask again.
        if (!(await recheck())) return fail('skipped', 'watch.changed_during_check', 'The watch changed while it was checked. Nothing was sent to AI.', 0);
        let run;
        try {
            ({ run } = await ai.runs.create('ai.extract', {
                text, schema: SCHEMA, instructions: watch.extraction.ai.prompt.trim().slice(0, 2000), max_cost_usd: capUsd,
            }, { onBehalfOf: { type: 'user', id: owner }, idempotencyKey: key, wait: cfg.timeoutMs, timeoutMs: cfg.timeoutMs + 2000, deadlineMs: cfg.timeoutMs + 2000 }));
        } catch (err) {
            const status = err && Number(err.status);
            if (status === 429) return fail('rate_limited', 'watch.ai_rate_limited', 'OpenVibe.AI asked to wait. Nothing was charged.', 0);
            if (status >= 400 && status < 500 && status !== 408) {
                return fail('skipped', 'watch.ai_refused', `OpenVibe.AI refused the reading (${String(err.code || status).slice(0, 80)}). Nothing was charged.`, 0);
            }
            log.warn(`[ai-extract] ${watch.id}: ${err && (err.code || err.message)}`);
            return fail('timeout', 'watch.ai_unreachable', `The AI reading's answer was lost; it is counted at its cap ($${capUsd}).`, capUsd);
        }
        const cost = run && run.usage && Number.isFinite(Number(run.usage.cost_usd)) ? Math.max(0, Number(run.usage.cost_usd)) : null;
        if (!run || !['succeeded', 'cached', 'failed', 'cancelled'].includes(run.status)) {
            // Still running after the wait: stop it, so a late answer can neither be applied nor charged unseen.
            if (run && run.id) ai.runs.cancel(run.id).catch(() => { });
            return fail('timeout', 'watch.ai_timeout', `The AI reading did not finish in time; it was cancelled and counted at its cap ($${capUsd}).`, capUsd);
        }
        const costUsd = cost == null ? capUsd : cost;
        if (run.status !== 'succeeded' && run.status !== 'cached') {
            return fail('parse_error', 'watch.ai_failed', `The AI reading failed (${String((run.error && run.error.code) || run.status).slice(0, 80)}).`, costUsd);
        }
        // An answer without a value of the asked shape is unreadable, never a null: a null would be kept as a change.
        const data = run.output && run.output.data;
        const value = data && typeof data === 'object' && !Array.isArray(data) && Object.prototype.hasOwnProperty.call(data, 'value') ? data.value : undefined;
        if (!(value === null || ['string', 'number', 'boolean'].includes(typeof value))) {
            return fail('parse_error', 'watch.ai_unreadable', 'The AI reading answered without a value; nothing was kept.', costUsd);
        }
        // Asked again after the answer: a watch that changed meanwhile keeps no value it no longer asked for.
        if (!(await recheck())) return fail('skipped', 'watch.changed_during_check', 'The watch changed while AI read it; the reading was not kept.', costUsd);
        return { value, snapshot: text.slice(0, config.observations.snapshotMax), costUsd };
    }

    return { gate, read, enabled: cfg.enabled };
}

module.exports = { createAiExtraction, monthStart };
