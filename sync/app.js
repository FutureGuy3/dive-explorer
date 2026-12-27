// DIVE EXPLORER を同期につなぐ部分。index.html の関数(dbPut など)を使う。
import { createSync } from './sync.js';

// 前回の同期の状態。セッションの保管庫(DiveExplorerDB)とは別にする
function stateStore(mode, act) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('DiveExplorerSync', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('kv');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction('kv', mode);
      const req = act(tx.objectStore('kv'));
      tx.oncomplete = () => { open.result.close(); resolve(req.result); };
      tx.onabort = tx.onerror = () => { open.result.close(); reject(tx.error); };
    };
  });
}

const sync = createSync({
  appId: 'dive-explorer',
  appName: 'DIVE EXPLORER',
  fields: ['memo', 'primarySwimmer', 'referencedSwimmers', 'order', 'youtubeUrl'], // あとから変わる項目。ほかは最初の1回だけ送る
  orderField: 'order',
  ids: async () => { await window.reloadSessions(); return window.dbGetAllKeys(); },
  get: (id) => window.dbGetLight(id), // 画像を含まない軽いデータ
  getFull: (id) => window.dbGetOne(id),
  put: (s) => window.dbPut(s),
  remove: (id) => window.dbDelete(id),
  sourceKey: (s) => (s.daPayload?.exportedAt ? `${s.daPayload.exportedAt}|${s.daPayload.videoFileName || ''}` : ''),
  fileName: (s) => String(s.sourceFileName || 'session').replace(/\.html?$/i, ''),
  /** 同じ html を2台で読み込んでいたとき。片方だけにある編集を残す */
  mergeDuplicate: (mine, theirs) => ({
    memo: !mine.memo || (theirs.memo || '').includes(mine.memo) ? theirs.memo || '' : [theirs.memo, mine.memo].filter(Boolean).join('\n'),
    primarySwimmer: mine.primarySwimmer !== mine.detectedSwimmer && theirs.primarySwimmer === mine.detectedSwimmer ? mine.primarySwimmer : theirs.primarySwimmer,
    referencedSwimmers: [...new Set([...(theirs.referencedSwimmers || []), ...(mine.referencedSwimmers || [])])],
    ...(theirs.youtubeUrl || mine.youtubeUrl ? { youtubeUrl: theirs.youtubeUrl || mine.youtubeUrl } : {}),
  }),
  appValues: () => ({ tabOrder: window.loadTabOrder() }),
  setAppValues: (v) => { if (v.tabOrder) window.saveTabOrder(v.tabOrder); },
  loadState: () => stateStore('readonly', (s) => s.get('state')),
  saveState: (state) => stateStore('readwrite', (s) => s.put(state, 'state')),
  changed: async () => { await window.reloadSessions(); await window.render(); },
});

window.deSync = sync;
sync.start({ button: document.getElementById('syncBtn'), statusBox: document.getElementById('syncStatus') });
