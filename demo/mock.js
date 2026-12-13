// Local demonstration only. Never loaded by manifest.json.
const listeners = [];
const values = { snapPromptFabHidden: false, snapPromptStructured: true, snapPromptHistory: [{ id: 'legacy', imageUrl: '', description: '旧版历史描述：原有结果仍可复制。', tags: ['legacy'], ts: 1 }] };
window.demoState = { mode: 'success', calls: 0, copied: '', pending: new Map() };
const samplePromise = fetch('sample-result.json').then(res => res.json());
window.chrome = {
  runtime: {
    onMessage: { addListener(fn) { listeners.push(fn); } },
    sendMessage: async message => {
      if (message.type === 'SNAPPROMPT_ANALYZE') {
        demoState.calls++;
        document.getElementById('count').textContent = `模拟调用：${demoState.calls}`;
        if (demoState.mode === 'disconnect') throw new Error('Extension context invalidated');
        if (demoState.mode === 'fail') return { ok: false, error: '请求失败（HTTP 429）：模拟限流，请稍后重试。' };
        if (demoState.mode === 'hang') return new Promise(resolve => demoState.pending.set(message.requestId, resolve));
        const sample = structuredClone(await samplePromise);
        return { ok: true, ...sample, description: sample.reproduction_prompt, lang: message.lang };
      }
      if (message.type === 'SNAPPROMPT_CANCEL') { demoState.pending.get(message.requestId)?.({ ok: false, cancelled: true }); demoState.pending.delete(message.requestId); }
      if (message.type === 'SNAPPROMPT_HISTORY_SAVE') {
        if (demoState.mode === 'storage-fail') throw new Error('quota');
        values.snapPromptHistory.unshift({ ...message.entry, id: crypto.randomUUID() }); return { ok: true };
      }
      if (message.type === 'SNAPPROMPT_HISTORY_CLEAR') { values.snapPromptHistory = []; return { ok: true }; }
      if (message.type === 'SNAPPROMPT_HISTORY_DELETE') { values.snapPromptHistory = values.snapPromptHistory.filter(x => x.id !== message.id); return { ok: true }; }
    }
  },
  storage: { local: { get: async () => structuredClone(values), set: async v => Object.assign(values, v) }, onChanged: { addListener() {} } }
};
window.demoOpen = (mode = 'success') => {
  demoState.mode = mode;
  listeners.forEach(fn => fn({ type: 'SNAPPROMPT_SHOW', imageUrl: 'data:image/png;base64,aGVsbG8=' }));
};
document.getElementById('start').onclick = () => demoOpen();
document.getElementById('fail').onclick = () => demoOpen('fail');
document.getElementById('hang').onclick = () => demoOpen('hang');
