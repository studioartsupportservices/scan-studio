// Studio Suite app contract, version 1. Every app in the launcher uses this one small module to say what it is,
// take a part, hand a part on, and read the shared project. On its own (no launcher) every call still works:
// receive never fires, save goes to the platform's save, project is null.
//
//   import { connect } from './lib/suite-app.js';
//   const app = connect({ id: 'contour', name: 'Contour Studio', version: '0.5.0',
//     accepts: ['3dm', 'json', 'step', 'stl', 'obj'],            // file kinds it can open
//     produces: ['model', 'sheets', 'print'],                    // part types it makes
//     functions: [{ id: 'ribs', name: 'Contour into ribs', in: ['mesh'], out: ['parts'] }],   // for the node view, later
//     persists: true });                                         // it restores its own work after a reload
//   app.onReceive(part => openFile(part.file));                  // part: { id, type, name, units, from, project, file, meta }
//   await app.save({ filename, data, part: { type: 'model', units: 'mm', meta: { ribs: 15 } } });
//
// A part is a file plus what it is: type (model | mesh | sheets | print | pack | project | file), units, the app and
// version that made it, the project it belongs to, and free-form meta. Messages go between frames with postMessage
// to the same origin only; nothing reaches into another frame's page.
export const CONTRACT = 1;

export function connect(decl) {
  const shell = typeof window !== 'undefined' && window.parent !== window ? window.parent : null;
  const origin = typeof location !== 'undefined' ? location.origin : '*';
  const st = { inShell: false, project: null, shell: null, receive: [], projectFns: [], dl: undefined };
  let done; const ready = new Promise((r) => (done = r));
  const fire = (list, v) => { for (const f of list) { try { f(v); } catch (e) { console.warn('suite-app handler', e); } } };
  const api = {
    contract: CONTRACT, decl, ready,
    get inShell() { return st.inShell; },
    get project() { return st.project; },
    get shell() { return st.shell; },
    onReceive(fn) { st.receive.push(fn); return api; },
    onProject(fn) { st.projectFns.push(fn); if (st.project) fn(st.project); return api; },
    // Save a file. In the launcher it also lands on the parts shelf, described by `part`.
    // Resolves { status, tray? } when saved; rejects with { code, message, tray? } when not (the platform's contract).
    async save({ filename, data, part }) {
      if (st.dl === undefined) {
        let ns = null;
        try { ns = window.claude && window.claude.use ? await Promise.race([window.claude.use('downloads'), new Promise((r) => setTimeout(() => r(null), 60000))]) : null; } catch (e) { ns = null; }
        st.dl = ns;
      }
      if (!st.dl) { const e = new Error('Saving is not available in this view.'); e.code = 'unavailable'; throw e; }
      const p = { type: 'file', ...(part || {}), from: { app: decl.id, name: decl.name, version: decl.version }, project: (part && part.project) || (st.project && st.project.name) || null };
      return st.dl.save(st.inShell ? { filename, data, part: p } : { filename, data });
    },
    // Tell the shell something changed that it may show (e.g. a status line). Ignored outside the launcher.
    notify(text) { if (st.inShell) { try { shell.postMessage({ suite: 'notify', app: decl.id, text: String(text) }, origin); } catch (e) { /* ignore */ } } },
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('message', (e) => {
      if (!shell || e.source !== shell || e.origin !== origin) return;
      const m = e.data; if (!m || typeof m !== 'object' || !m.suite) return;
      if (m.suite === 'welcome') { st.inShell = true; st.shell = m.shell || {}; st.project = m.project || null; done(api); fire(st.projectFns, st.project); }
      else if (m.suite === 'project') { st.project = m.project || null; fire(st.projectFns, st.project); }
      else if (m.suite === 'receive' && m.part) fire(st.receive, m.part);
    });
    // a shell from before the contract hands files to this function
    window.sassReceive = (files) => { for (const f of files || []) fire(st.receive, { type: 'file', name: f.name, file: f }); };
    if (shell) { try { shell.postMessage({ suite: 'hello', contract: CONTRACT, app: decl }, origin); } catch (e) { /* not the same origin: on its own */ } setTimeout(() => done(api), 1500); }
    else done(api);
  } else done(api);
  return api;
}
