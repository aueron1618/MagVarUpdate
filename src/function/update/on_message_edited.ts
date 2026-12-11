import { handleVariablesInMessage } from '@/function/update_variables';
import { loadInitVarData } from '@/function/initvar/variable_init';
import { cleanUpMetadata, generateSchema } from '@/function/schema';
import { tr } from '@/i18n';
import { useDataStore } from '@/store';
import { getLastValidMessageId, getLastValidVariable } from '@/util';
import { isMvuData, MvuData, variable_events } from '@/variable_def';
import { correctlyMerge, parseString } from '@util/common';
import { klona } from 'klona';

const editVersions = new WeakMap<SillyTavern.ChatMessage, number>();
export const getMessageEditVersion = (message: SillyTavern.ChatMessage) =>
    editVersions.get(message) ?? 0;
export function markMessageEdited(message_id: number) {
    if (!Number.isInteger(message_id) || message_id < 0) return;
    // Later requests were built from the old history and must not write back after replay.
    for (const message of SillyTavern.chat.slice(message_id)) {
        editVersions.set(message, getMessageEditVersion(message) + 1);
    }
}

/** Replay current swipes from the edited floor, never re-requesting an extra model. */
export async function onMessageEdited(message_id: number, signal?: AbortSignal) {
    if (!Number.isInteger(message_id) || message_id < 0 || !SillyTavern.chat[message_id]) return;
    const chat_id = SillyTavern.getCurrentChatId();
    const chat = SillyTavern.chat;
    const isCurrentChat = () =>
        !signal?.aborted &&
        useDataStore().should_enable &&
        SillyTavern.getCurrentChatId() === chat_id &&
        SillyTavern.chat === chat;
    const first = chat[message_id];
    const log = _.get(first, ['variables', first.swipe_id ?? 0, '_mvu_edit_log']);
    // Old chats have no journal. A predecessor snapshot is sufficient except at floor zero.
    let baseline: MvuData | undefined = getLastValidVariable(message_id);
    const start = baseline ? getLastValidMessageId(message_id) + 1 : message_id;
    if (!baseline && log?.version === 1 && isMvuData(log.before ?? {})) baseline = log.before;
    if (!baseline) {
        toastr.warning(tr('runtime.variableUpdate.editBaselineMissing'));
        return;
    }
    for (let id = start; id < chat.length && isCurrentChat(); id++) {
        const message = chat[id];
        const swipe_id = message.swipe_id ?? 0;
        const version = getMessageEditVersion(message);
        const isCurrent = () =>
            isCurrentChat() &&
            chat[id] === message &&
            (message.swipe_id ?? 0) === swipe_id &&
            getMessageEditVersion(message) === version;
        const journalBaseline = klona(baseline);
        if (id === 0) {
            // Greeting init blocks replace worldbook state, just as in initial initialization.
            baseline = klona(baseline);
            const blocks = [
                ...message.mes.matchAll(/<(initvar)>(?:\s*```.*)?([\s\S]*?)(?:```\s*)?<\/\1>/gim),
            ];
            if (blocks.length > 0) {
                const stat_data = {};
                for (const block of blocks)
                    correctlyMerge(stat_data, parseString(substitudeMacros(block[2])));
                baseline.stat_data = stat_data;
                baseline.initialized_lorebooks = {
                    [getCharWorldbookNames('current').primary ?? 'unknown']: [],
                };
                await loadInitVarData(baseline);
                baseline.schema = generateSchema(klona(baseline.stat_data)) as MvuData['schema'];
                Object.assign(
                    baseline.schema,
                    _.pick(baseline.stat_data.$meta, [
                        'strictTemplate',
                        'concatTemplateArray',
                        'strictSet',
                    ])
                );
                cleanUpMetadata(baseline.stat_data);
            }
            await eventEmit(variable_events.VARIABLE_INITIALIZED, baseline, swipe_id);
            if (!isCurrent()) return;
        }
        const applied = await handleVariablesInMessage(id, {
            baseline,
            journalBaseline,
            replay: true,
            isCurrent,
            refresh: async () => {
                if (isCurrent())
                    await setChatMessages([{ message_id: id }], { refresh: 'affected' });
            },
        });
        if (!isCurrent() || !applied) return;
        const data = _.get(message, ['variables', swipe_id], {});
        if (!isMvuData(data)) return;
        baseline = data;
    }
}
