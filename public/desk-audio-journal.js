'use strict';

// One database per backend and room. IndexedDB commits the full PCM block or
// the box metadata before the corresponding promise resolves.
class DeskAudioJournal {
  constructor(dbName) {
    this.dbName = dbName;
    this.opening = null;
  }

  open() {
    if (this.opening) return this.opening;
    const opened = new Promise((resolve, reject) => {
      if (!globalThis.indexedDB) {
        reject(new Error('端末内の音声保存を利用できません。'));
        return;
      }
      const request = indexedDB.open(this.dbName, 1);
      let blocked = false;
      request.onupgradeneeded = () => {
        // PCM uses [session, exclusive end] as its primary key so an
        // acknowledgement can delete exactly one prefix without reading PCM.
        request.result.createObjectStore('pcm');
        const boxes = request.result.createObjectStore('boxes', {autoIncrement: true});
        boxes.createIndex('key', 'key', {unique: true});
      };
      request.onblocked = () => {
        blocked = true;
        reject(new Error('別の画面が音声の保存領域を使用しています。'));
      };
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        if (blocked) {
          db.close();
          return;
        }
        const reset = () => {
          if (this.opening === opened) this.opening = null;
        };
        db.onversionchange = () => { db.close(); reset(); };
        db.onclose = reset;
        resolve(db);
      };
    });
    this.opening = opened;
    opened.catch(() => {
      if (this.opening === opened) this.opening = null;
    });
    return opened;
  }

  async transaction(names, mode, operation) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(names, mode);
      let result;
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(tx.error || new Error('音声の端末内保存が中断されました。'));
      try {
        result = operation(tx);
      } catch (error) {
        tx.abort();
        reject(error);
      }
    });
  }

  putPcm(session, start, pcm, startsRun=false) {
    if (typeof session !== 'string' || !session ||
        !Number.isSafeInteger(start) || start < 0 || !(pcm instanceof Int16Array) ||
        pcm.length === 0 || !Number.isSafeInteger(start + pcm.length)) {
      return Promise.reject(new TypeError('録音区間が正しくありません。'));
    }
    const samples = pcm.slice();
    return this.transaction('pcm', 'readwrite', tx => {
      tx.objectStore('pcm').put({session, start, pcm: samples, startsRun}, [session, start + samples.length]);
    });
  }

  ackPcm(session, end) {
    if (typeof session !== 'string' || !session || !Number.isSafeInteger(end) || end < 0) {
      return Promise.reject(new TypeError('音声の受領位置が正しくありません。'));
    }
    return this.transaction('pcm', 'readwrite', tx => {
      tx.objectStore('pcm').delete(IDBKeyRange.bound([session, 0], [session, end]));
    });
  }

  putBox(meta) {
    // Save only the publishBox payload fields. Room tokens, API keys and socket
    // objects must never be placed in the recovery journal.
    if (!meta?.key || !meta.audioRange?.session) {
      return Promise.reject(new TypeError('箱の録音情報が正しくありません。'));
    }
    const {key, version, text, approx, forReview} = meta;
    const {session, start, end, playStart, silenceOnly} = meta.audioRange;
    const box = {key, version, text, approx, forReview, audioRange: {session, start, end, playStart, silenceOnly}};
    if (meta.recognition) {
      const {text, engine, partial, approximate} = meta.recognition;
      box.recognition = {text, engine, partial, approximate};
    }
    return this.transaction('boxes', 'readwrite', tx => {
      const store = tx.objectStore('boxes');
      const existing = store.index('key').getKey(key);
      existing.onsuccess = () => {
        // Keep insertion order when the desk updates an existing record.
        if (existing.result === undefined) store.add(box);
        else store.put(box, existing.result);
      };
    });
  }

  ackBox(key) {
    return this.transaction('boxes', 'readwrite', tx => {
      const store = tx.objectStore('boxes');
      const existing = store.index('key').getKey(key);
      existing.onsuccess = () => {
        if (existing.result !== undefined) store.delete(existing.result);
      };
    });
  }

  restore() {
    return this.transaction(['pcm', 'boxes'], 'readonly', tx => {
      const recovered = {chunks: [], boxes: []};
      const chunks = tx.objectStore('pcm').getAll();
      const boxes = tx.objectStore('boxes').getAll();
      chunks.onsuccess = () => { recovered.chunks = chunks.result; };
      boxes.onsuccess = () => { recovered.boxes = boxes.result; };
      return recovered;
    });
  }

  clear() {
    return this.transaction(['pcm', 'boxes'], 'readwrite', tx => {
      tx.objectStore('pcm').clear();
      tx.objectStore('boxes').clear();
    });
  }
}
if (typeof window !== 'undefined') window.DeskAudioJournal = DeskAudioJournal;
if (typeof module !== 'undefined' && module.exports) module.exports = DeskAudioJournal;
