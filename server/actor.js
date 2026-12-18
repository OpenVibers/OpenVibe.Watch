'use strict';
/**
 * OpenVibe.Actor, for a watch's actor-task and actor-agent actions: run work FOR the watch's owner.
 *
 *   const actor = createActorTasks(client, { baseUrl, tokenProvider }); // Watch's SDK client and service token provider
 *   await actor.create({ subjectId, task, budgetUsd, idempotencyKey })  → { id, state }
 *   await actor.runAgent({ subjectId, agentId, input, watchId, triggerId, idempotencyKey, beforeDispatch }) → { id, state }
 *
 * POST <actor>/api/v1/tasks with Watch's own token (actor.task.create, audience openvibe.actor), or
 * POST <actor>/api/v1/me/agents/:agentId/run (actor.agent.run), with the owner in
 * X-OV-Subject: Actor makes the task the person's (their allowance, their daily budget, their task list) and records
 * Watch as `via` (Actor#25). The idempotency key makes a retried delivery the same task, never a second one. The call
 * is made once; the action worker retries on its own backoff. Actor's refusals arrive as openvibe-sdk OpenVibeError
 * (status, code).
 */

function createActorTasks(client, { baseUrl, tokenProvider = null }) {
    const audience = 'openvibe.actor';
    const tokenContext = { service: 'actor', audience };
    const post = (path, subjectId, json, token) => client.json({
        ...tokenContext, baseUrl, method: 'POST', path,
        headers: { 'X-OV-Subject': subjectId }, json, retries: 0, idempotencyKey: false,
        ...(token === undefined ? {} : { token }),
    });
    async function create({ subjectId, task, budgetUsd = null, idempotencyKey }) {
        const json = { task, idempotency_key: idempotencyKey, ...(budgetUsd == null ? {} : { budget: { per_task_usd: budgetUsd } }) };
        const out = await post('/api/v1/tasks', subjectId, json);
        return { id: out && out.id, state: out && out.state };
    }
    async function runAgent({ subjectId, agentId, input, watchId = null, triggerId = null, idempotencyKey = null, beforeDispatch = null }) {
        const path = `/api/v1/me/agents/${encodeURIComponent(agentId)}/run`;
        const json = {
            input, ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
            ...(watchId ? { watch_id: watchId } : {}), ...(triggerId ? { trigger_id: triggerId } : {}),
        };
        const guarded = beforeDispatch && tokenProvider;
        const send = async (reauthenticated = false) => {
            // Use an explicit token for guarded calls: the SDK otherwise fetches auth and may
            // refresh it on 401 after the guard has already passed.
            const token = guarded ? await tokenProvider.getToken(tokenContext) : undefined;
            if (beforeDispatch) await beforeDispatch();
            try {
                return await post(path, subjectId, json, token);
            } catch (err) {
                if (reauthenticated || !guarded || typeof tokenProvider.invalidate !== 'function' || !err || err.status !== 401) throw err;
                await tokenProvider.invalidate(tokenContext);
                // An Actor 401 rejected the call. Re-acquire auth and recheck the watch before trying once more.
                return send(true);
            }
        };
        const out = await send();
        return { id: out && (out.task_id || (out.task && out.task.id) || out.id), state: out && out.state };
    }
    return { create, runAgent };
}

module.exports = { createActorTasks };
