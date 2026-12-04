window.__ModuleLoader__.load({
  id: '@dsh-workbench/dsh-chat-folders',
  factory(require) {
    const { createElement: h, useEffect, useRef, useState, useSyncExternalStore } = require('react');
    const panel = 'workbench-chat-folders';
    const storageKey = 'dsh.topic-folders.v1';
    const migratedFolders = {}; // Local installations can supply the legacy folder seed.

    function guardHistoryOpening(SessionEventStream) {
      const prototype = SessionEventStream?.prototype;
      // rc.3 inherits its unbounded open from RemoteJournalStream.
      if (!prototype || Object.hasOwn(prototype, 'open') ||
          typeof prototype.open !== 'function' || typeof prototype.dispose !== 'function' ||
          !Object.isExtensible(prototype)) return () => {};
      const open = prototype.open;
      function historyError(message) {
        return Object.assign(new Error(message), {
          name: 'RemoteError', code: 'gateway/internal', details: {}, isDSHRemoteError: true,
        });
      }
      async function openWithDeadline(request) {
        let timer;
        const deadline = new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(historyError('Chat history took too long to load. Close and reopen the chat to retry.'));
            // Disposal cancels the native transport. Do not wait for it to settle the UI.
            void Promise.resolve().then(() => this.dispose()).catch(() => {});
          }, 30000);
        });
        try {
          await Promise.race([Promise.resolve().then(() => open.call(this, request)), deadline]);
        } catch (error) {
          if (error?.isDSHRemoteError === true && typeof error.code === 'string') throw error;
          throw historyError('Chat history could not be loaded. Close and reopen the chat to retry.');
        } finally {
          clearTimeout(timer);
        }
      }
      Object.defineProperty(prototype, 'open', {
        configurable: true, writable: true, value: openWithDeadline,
      });
      return () => {
        if (prototype.open === openWithDeadline) delete prototype.open;
      };
    }
    function readFolders() {
      try {
        const saved = JSON.parse(localStorage.getItem(storageKey) ?? '{}');
        return Object.fromEntries(Object.entries({ ...migratedFolders, ...saved }).filter(([, rows]) => Array.isArray(rows)).map(([id, rows]) => [
          id, rows.filter(row => row && typeof row.id === 'string' && typeof row.label === 'string' && Array.isArray(row.sessions)),
        ]));
      } catch { return migratedFolders; }
    }
    const useSource = source => useSyncExternalStore(
      listener => source.subscribe(listener), () => source.getSnapshot(),
    );
    function History({ id, title, remote, close, closeLabel = 'Back to folders' }) {
      const [state, setState] = useState({});
      const request = useRef(null);
      async function read(previous) {
        request.current?.abort();
        const control = new AbortController();
        request.current = control;
        setState({ ...previous, loading: true, error: false });
        const deadline = AbortSignal.timeout(15000);
        try {
          const reply = await remote.events({
            address: { kind: 'session', sessionId: id }, maxMessages: 30,
            ...(previous?.before === undefined ? {} : { beforeSeq: previous.before, throughSeq: previous.cursor }),
          }, AbortSignal.any([control.signal, deadline]));
          if (!reply.ok) throw Error('History unavailable');
          const page = reply.value;
          if (control.signal.aborted) return;
          const messages = page.records.flatMap(({ event }) => {
            if (!['user/message', 'assistant/message'].includes(event.type)) return [];
            const message = event.data.message ?? event.data;
            if (message.role === 'user' && !['user','message-edit-cut'].includes(message.source?.kind)) return [];
            const text = message.content?.filter(part => part.type === 'text').map(part => part.text).join('\n');
            return text ? [{ seq: event.seq, role: message.role, text }] : [];
          });
          const before = page.records[0]?.event.seq;
          setState({ messages: [...messages, ...(previous?.messages ?? [])], cursor: page.cursor,
            before: page.hasMore && Number.isInteger(before) && before > 0 && before !== previous?.before ? before : undefined });
        } catch {
          if (!control.signal.aborted) setState({ ...previous, error: true });
        }
      }
      useEffect(() => { void read(); return () => request.current?.abort(); }, []);
      return h('section', { className: 'dcf-history' }, h('button', { onClick: close }, closeLabel),
        h('h2', null, title),
        state.loading && h('p', { role: 'status' }, 'Loading history…'),
        state.error && h('p', { role: 'alert' }, 'Could not load history. ', h('button', { onClick: () => void read(state) }, 'Retry')),
        state.before !== undefined && !state.loading && !state.error &&
          h('button', { onClick: () => void read(state) }, 'Older messages'),
        state.messages?.map(message => h('article', { key: message.seq },
          h('strong', null, message.role === 'user' ? 'You' : 'Assistant'), h('p', null, message.text))),
        state.messages?.length === 0 && !state.loading && h('p', null, 'No text messages on this page.'));
    }
    function Folders({ sessions, workspaces, navigation, remote }) {
      const catalog = useSource(sessions.list);
      const workspaceList = useSource(workspaces.list);
      const [selected, select] = useState('');
      const [folders, setFolders] = useState(readFolders);
      const [archive, setArchive] = useState(false);
      const [search, setSearch] = useState('');
      const [name, setName] = useState('');
      const [status, setStatus] = useState('');
      const [preview, setPreview] = useState(null);
      const workspace = workspaceList.items.find(item => item.workspaceId === selected) ?? workspaceList.items[0];
      if (preview) return h(History, { ...preview, remote, close: () => setPreview(null) });
      if (!workspace) return h('p', { role: 'status' }, workspaceList.state === 'error'
        ? 'Could not load workspaces.' : workspaceList.phase === 'pending' ? 'Loading workspaces…' : 'No workspaces available.');
      const rows = folders[workspace.workspaceId] ?? [];
      const archived = new Set(workspaceList.archivedSessionIds);
      const ids = [...(workspace.sessionIds ?? [])].filter(id => {
        const chat = catalog.byId[id];
        return chat && !chat.blank && chat.origin !== 'subagent' && archived.has(id) === archive
          && (chat.displayTitle || 'Untitled').toLowerCase().includes(search.trim().toLowerCase());
      }).sort((a, b) => catalog.byId[b].updatedAt - catalog.byId[a].updatedAt);
      const filed = new Set(rows.flatMap(row => row.sessions));
      function save(next) {
        const value = { ...folders, [workspace.workspaceId]: next };
        try {
          localStorage.setItem(storageKey, JSON.stringify(value));
          setFolders(value);
          setStatus('');
        } catch { setStatus('Could not save your folders.'); }
      }
      function move(id, destination) {
        save(rows.map(row => ({ ...row, sessions: row.id === destination
          ? [...new Set([...row.sessions, id])] : row.sessions.filter(value => value !== id) })));
      }
      function chatRow(id) {
        const title = catalog.byId[id].displayTitle || 'Untitled';
        return h('li', { key: id }, h('button', { onClick: () => archive
          ? setPreview({ id, title }) : navigation.openSession(id) }, title),
        !archive && h('button', { onClick: () => setPreview({ id, title }) }, 'Read history'),
        h('select', { 'aria-label': 'Move ' + title, value: rows.find(row => row.sessions.includes(id))?.id ?? '',
          onChange: event => move(id, event.target.value) },
          h('option', { value: '' }, 'Unfiled'), rows.map(row => h('option', { key: row.id, value: row.id }, row.label))));
      }
      return h('section', { className: 'dcf-panel' },
        h('h2', null, 'Chat Folders'),
        h('div', { className: 'dcf-controls' },
          h('select', { 'aria-label': 'Workspace', value: workspace.workspaceId, onChange: event => select(event.target.value) },
            workspaceList.items.map(item => h('option', { key: item.workspaceId, value: item.workspaceId }, item.title || item.path))),
          h('input', { 'aria-label': 'Search chat titles', placeholder: 'Search chat titles', value: search,
            onChange: event => setSearch(event.target.value) }),
          h('label', null, h('input', { type: 'checkbox', checked: archive, onChange: event => setArchive(event.target.checked) }), ' Archived')),
        h('form', { className: 'dcf-controls', onSubmit: event => {
          event.preventDefault();
          const label = name.trim();
          if (!label) return;
          save([...rows, { id: crypto.randomUUID(), label, sessions: [] }]);
          setName('');
        } }, h('input', { 'aria-label': 'New folder name', placeholder: 'New folder name', value: name, maxLength: 80,
          onChange: event => setName(event.target.value) }), h('button', { disabled: !name.trim() }, 'Add folder')),
        status && h('p', { role: 'alert' }, status),
        rows.map(row => h('details', { key: row.id }, h('summary', null, row.label),
          h('input', { key: row.label, defaultValue: row.label, maxLength: 80, 'aria-label': 'Rename ' + row.label,
            onBlur: event => {
              const label = event.target.value.trim();
              if (!label) event.target.value = row.label;
              else if (label !== row.label) save(rows.map(item => item.id === row.id ? { ...item, label } : item));
            },
            onKeyDown: event => { if (event.key === 'Enter') event.currentTarget.blur(); } }),
          h('ul', null, ids.filter(id => row.sessions.includes(id)).map(chatRow)))),
        h('details', { open: true }, h('summary', null, 'Unfiled'), h('ul', null, ids.filter(id => !filed.has(id)).map(chatRow))));
    }
    function HistoryDialog({ entry, close, remote }) {
      const dialog = useRef(null);
      useEffect(() => {
        const element = dialog.current;
        element.showModal();
        return () => element.close();
      }, []);
      return h('dialog', {
        ref: dialog, className: 'dcf-dialog', 'aria-label': 'Read chat history',
        onCancel: event => { event.preventDefault(); close(); },
      }, h(History, { ...entry, remote, close, closeLabel: 'Close history' }));
    }
    return {
      inject: ['slots', 'sessions', 'workspaces', 'uiWorkspace', 'remote', 'contextMenus'],
      apply(ctx) {
        const { SessionEventStream } = require('@deepseek-ai/dsh-api-session-controller');
        ctx.effect(() => guardHistoryOpening(SessionEventStream));
        let entry = null;
        const listeners = new Set();
        const setEntry = value => {
          entry = value;
          for (const listener of listeners) listener();
        };
        const previewSource = {
          getSnapshot: () => entry,
          subscribe(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
        };
        function Preview() {
          const current = useSource(previewSource);
          return current && h(HistoryDialog, {
            key: current.id, entry: current, close: () => setEntry(null), remote: ctx.get('remote.session'),
          });
        }
        function ReadHistory({ sessionId, displayTitle }) {
          return h('button', { type: 'button', role: 'menuitem', onClick: () => {
            ctx.get('contextMenus').close();
            setEntry({ id: sessionId, title: displayTitle || 'Untitled chat' });
          } }, 'Read history');
        }
        ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register({
          name: 'sidebar.workspaces.session.menu.item', id: 'chat-folders-read-history', order: 12,
        }, ReadHistory));
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay', id: 'chat-folders-history', order: 92,
        }, Preview));
        const style = document.createElement('style');
        style.textContent = '.dcf-dialog{width:min(900px,92vw);height:min(760px,85vh);margin:auto;padding:0;color:inherit;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);border-radius:12px}.dcf-panel,.dcf-history{max-width:900px;margin:0 auto;padding:24px;overflow:auto;height:100%;box-sizing:border-box}.dcf-controls,.dcf-panel li{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:8px 0}.dcf-panel details{padding:8px 0}.dcf-panel summary{cursor:pointer}.dcf-panel button,.dcf-panel input,.dcf-panel select,.dcf-history button{font:inherit;color:inherit;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);border-radius:6px;padding:5px 8px}.dcf-history article{margin:16px 0}.dcf-history article p{white-space:pre-wrap;overflow-wrap:anywhere}';
        document.head.appendChild(style);
        ctx.effect(() => () => style.remove());
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: panel, inject: () => ({
          sessions: ctx.get('sessions'), workspaces: ctx.get('workspaces'), navigation: ctx.get('uiWorkspace'),
          remote: ctx.get('remote.session'),
        }) }, Folders));
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: panel, label: 'Chat Folders', order: 35 },
          ({ size = 20 }) => h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, 'aria-hidden': true },
            h('path', { d: 'M3 6h7l2 2h9v11H3z' }))));
      },
    };
  },
});
