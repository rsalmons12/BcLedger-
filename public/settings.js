// Business profile, people and access, and the site admin's user list.
import { $, $$, esc, niceDate, api, toast, ctx, can, B, dialog, closeDialog } from './lib.js';

const ROLES = {
  owner: ['Owner', 'Everything, including adding owners and deleting the business'],
  manager: ['Manager', 'Everything except owner-only actions: budgets, categories, business details, adding people'],
  bookkeeper: ['Bookkeeper', 'Import statements, file transactions, invoices, receipts. No settings or people'],
  viewer: ['View only', 'Can look at everything and download reports. Can\'t change anything'],
};

export async function show(el, opts) {
  if (opts.view === 'admin') return admin(el);
  const [{ book }, { members }] = await Promise.all([api(B()), api(B('/members'))]);
  const edit = can('settings');
  const roleOpts = sel => Object.entries(ROLES).filter(([k]) => k !== 'owner' || can('owner')).map(([k, [l]]) => `<option value="${k}"${k === sel ? ' selected' : ''}>${l}</option>`).join('');
  el.innerHTML = `
    <div class="viewhead"><h1>${esc(book.name)}</h1></div>
    <div class="cols2">
      <div class="panel">
        <div class="ph"><h2>People</h2><span class="hint">Who can sign in to this business</span></div>
        <ul class="list people">${members.map(m => `<li data-uid="${m.id}">
          <span><b>${esc(m.name || m.email)}</b>${m.id === ctx.me.id ? ' <small>(you)</small>' : ''}<span class="sub">${esc(m.email)}${m.pending ? ' · hasn\'t signed in yet' : ''}</span></span>
          ${edit && m.id !== ctx.me.id && (m.role !== 'owner' || can('owner')) ? `<select class="rolesel" aria-label="Access for ${esc(m.email)}">${roleOpts(m.role)}</select><button class="x" data-rm>Remove</button>`
            : `<span class="state">${ROLES[m.role][0]}</span>${m.id === ctx.me.id && members.length > 1 ? '<button class="x" data-rm>Leave</button>' : ''}`}
        </li>`).join('')}</ul>
        ${edit ? `<form class="dlgform" id="addperson">
          <h3>Add a person</h3>
          <div class="grid2"><label class="field">Email<input type="email" id="pemail" required></label><label class="field">Name<input id="pname" placeholder="Optional"></label></div>
          <label class="field">Access<select id="prole">${roleOpts('bookkeeper')}</select></label>
          <p class="hint" id="rolehelp"></p>
          <button class="btn primary">Add and create login</button>
        </form>` : ''}
        <details class="roles"><summary>What each access level can do</summary><dl>${Object.values(ROLES).map(([l, d]) => `<dt>${l}</dt><dd>${d}</dd>`).join('')}</dl></details>
      </div>
      <div class="panel">
        <div class="ph"><h2>Business details</h2><span class="hint">Shown on your invoices</span></div>
        <form class="dlgform" id="bizform">
          <label class="field">Name in Ledger<input id="bname" required maxlength="80" value="${esc(book.name)}" ${edit ? '' : 'disabled'}></label>
          <label class="field">Legal name<input id="blegal" value="${esc(book.legal_name)}" placeholder="As it should appear on invoices" ${edit ? '' : 'disabled'}></label>
          <label class="field">Address<textarea id="baddr" rows="3" ${edit ? '' : 'disabled'}>${esc(book.address)}</textarea></label>
          <div class="grid2"><label class="field">Email<input id="bemail" type="email" value="${esc(book.email)}" ${edit ? '' : 'disabled'}></label>
          <label class="field">Phone<input id="bphone" value="${esc(book.phone)}" ${edit ? '' : 'disabled'}></label></div>
          <label class="field">Invoice footer<textarea id="bfoot" rows="2" placeholder="e.g. Make checks payable to… / Thank you for your business" ${edit ? '' : 'disabled'}>${esc(book.invoice_footer)}</textarea></label>
          <label class="field">Next invoice number<input id="bnext" type="number" min="1" value="${book.next_invoice_no}" ${edit ? '' : 'disabled'}></label>
          ${edit ? '<button class="btn primary">Save details</button>' : ''}
        </form>
        <div id="squarePanel"></div>
        ${can('owner') ? `<details class="danger"><summary>Delete this business</summary>
          <p>This permanently deletes every transaction, invoice, receipt and person's access in <b>${esc(book.name)}</b>. Download your CSVs first.</p>
          <form id="delbiz" class="addrow"><input id="delname" placeholder="Type the business name to confirm" aria-label="Business name"><button class="btn ghost danger">Delete forever</button></form>
        </details>` : ''}
      </div>
    </div>`;

  square($('#squarePanel', el), opts);

  const help = () => { const r = $('#prole', el); if (r) $('#rolehelp', el).textContent = ROLES[r.value][1]; };
  $('#prole', el)?.addEventListener('change', help); help();

  $('#addperson', el)?.addEventListener('submit', async e => {
    e.preventDefault();
    try {
      const r = await api(B('/members'), { json: { email: $('#pemail', el).value, name: $('#pname', el).value, role: $('#prole', el).value } });
      await show(el, opts);
      if (r.tempPassword) {
        const site = location.origin;
        const msg = `You've been added to ${book.name} on Ledger.\nSign in at ${site}\nEmail: ${r.email}\nTemporary password: ${r.tempPassword}\nYou'll choose your own password when you first sign in.`;
        const d = dialog(`<h2>Login created</h2>
          <p>Send these to <b>${esc(r.email)}</b>. The password is shown only once. They'll pick their own the first time they sign in.</p>
          <pre class="creds" id="credtext">${esc(msg)}</pre>
          <div class="dlgfoot"><button class="btn ghost" id="copycreds">Copy</button><button class="btn primary" data-close>Done</button></div>`);
        $('#copycreds', d).onclick = async () => { await navigator.clipboard.writeText(msg).catch(() => {}); toast('Copied. Paste it into a text or email.'); };
      } else toast(`${r.email} already had a login. They now have access to ${book.name}.`);
    } catch (err) { toast(err.message); }
  });

  $$('.rolesel', el).forEach(s => s.onchange = async () => {
    const uid = s.closest('li').dataset.uid;
    try { await api(B(`/members/${uid}`), { method: 'PATCH', json: { role: s.value } }); toast(`Access changed to ${ROLES[s.value][0]}.`); }
    catch (e) { toast(e.message); await show(el, opts); }
  });
  $$('[data-rm]', el).forEach(b => b.onclick = async () => {
    const li = b.closest('li'), uid = Number(li.dataset.uid), self = uid === ctx.me.id;
    if (!confirm(self ? `Leave ${book.name}? You'll lose access.` : 'Remove this person\'s access? Their login stays for any other businesses.')) return;
    try {
      await api(B(`/members/${uid}`), { method: 'DELETE' });
      if (self) { location.hash = '#overview'; await opts.refreshMe(null); toast(`You left ${book.name}.`); }
      else { toast('Access removed.'); await show(el, opts); }
    } catch (e) { toast(e.message); }
  });

  $('#bizform', el).onsubmit = async e => {
    e.preventDefault();
    if (!edit) return;
    try {
      await api(B(), { method: 'PATCH', json: { name: $('#bname', el).value, legal_name: $('#blegal', el).value, address: $('#baddr', el).value,
        email: $('#bemail', el).value, phone: $('#bphone', el).value, invoice_footer: $('#bfoot', el).value, next_invoice_no: $('#bnext', el).value } });
      await opts.refreshMe(ctx.book.id);
      toast('Saved.');
    } catch (err) { toast(err.message); }
  };
  $('#delbiz', el)?.addEventListener('submit', async e => {
    e.preventDefault();
    try {
      await api(B(), { method: 'DELETE', json: { confirm: $('#delname', el).value } });
      location.hash = '#overview';
      localStorage.removeItem('ledger.book');
      await opts.refreshMe(null);
      toast(`${book.name} was deleted.`);
    } catch (err) { toast(err.message); }
  });
}

async function admin(el) {
  const { users } = await api('/api/admin/users');
  el.innerHTML = `
    <div class="viewhead"><h1>Site admin</h1></div>
    <p class="hint">Everyone with a login on this site. To give someone access, add them from “Business &amp; people” inside a business.</p>
    <div class="scroll"><table class="tx">
      <thead><tr><th>Person</th><th>Businesses</th><th>Last sign-in</th><th></th></tr></thead>
      <tbody>${users.map(u => `<tr data-uid="${u.id}">
        <td><b>${esc(u.name || u.email)}</b>${u.is_admin ? ' <span class="state">Admin</span>' : ''}<span class="meta">${esc(u.email)}${u.pending ? ' · hasn\'t set a password yet' : ''}</span></td>
        <td>${u.books.map(b => `${esc(b.name)} <small class="hint">(${ROLES[b.role][0]})</small>`).join('<br>') || '<span class="hint">None</span>'}</td>
        <td class="dt">${u.last_sign_in ? niceDate(String(u.last_sign_in).slice(0, 10)) : '—'}</td>
        <td class="acts">${u.id === ctx.me.id ? '<span class="hint">You</span>' : `<button class="notebtn" data-a="reset">Reset password</button>
          <button class="notebtn" data-a="admin">${u.is_admin ? 'Remove admin' : 'Make admin'}</button>
          <button class="notebtn danger" data-a="del">Delete login</button>`}</td></tr>`).join('')}</tbody>
    </table></div>`;
  $$('[data-a]', el).forEach(b => b.onclick = async () => {
    const uid = b.closest('tr').dataset.uid, u = users.find(x => String(x.id) === uid);
    try {
      if (b.dataset.a === 'reset') {
        if (!confirm(`Reset the password for ${u.email}? They'll be signed out everywhere.`)) return;
        const r = await api(`/api/admin/users/${uid}/reset-password`, { json: {} });
        const msg = `Your Ledger password was reset.\nSign in at ${location.origin}\nEmail: ${u.email}\nTemporary password: ${r.tempPassword}`;
        const d = dialog(`<h2>New temporary password</h2><pre class="creds">${esc(msg)}</pre><div class="dlgfoot"><button class="btn ghost" id="cp">Copy</button><button class="btn primary" data-close>Done</button></div>`);
        $('#cp', d).onclick = () => navigator.clipboard.writeText(msg).then(() => toast('Copied.'));
      }
      if (b.dataset.a === 'admin') { await api(`/api/admin/users/${uid}`, { method: 'PATCH', json: { is_admin: !u.is_admin } }); await admin(el); }
      if (b.dataset.a === 'del') {
        if (!confirm(`Delete the login for ${u.email}? They lose access to every business.`)) return;
        await api(`/api/admin/users/${uid}`, { method: 'DELETE' }); toast('Login deleted.'); await admin(el);
      }
    } catch (e) { toast(e.message); }
  });
}

// Square: connect with an access token, then sales sync on their own.
async function square(el, opts) {
  const st = await api(B('/square'));
  const edit = can('settings');
  if (!st.connected) {
    el.innerHTML = `<div class="sqbox"><h3>Square</h3>
      <p class="hint">Bring in your Square sales automatically: each day's sales as income, Square's fees as an expense, and payouts to your bank marked as transfers so nothing is counted twice.</p>
      ${edit ? `<details><summary>How to get your Square access token</summary><ol class="steps">
        <li>On a computer, go to <b>developer.squareup.com</b> and sign in with your normal Square login.</li>
        <li>Click <b>+ Create an app</b> (or open one), name it “Ledger”.</li>
        <li>At the top, switch from <b>Sandbox</b> to <b>Production</b>.</li>
        <li>Under <b>Credentials</b>, copy the <b>Production Access token</b> (starts with EAAA).</li>
        <li>Paste it below. Only this server can read it; it's stored encrypted.</li></ol></details>
      <form id="sqform" class="dlgform"><label class="field">Square access token<input id="sqtoken" type="password" autocomplete="off" required placeholder="EAAA…"></label>
      <label class="field">Bring in sales starting<input type="date" id="sqfrom" value="${new Date().getFullYear()}-01-01"></label>
      <p class="err" id="sqerr" role="alert"></p><button class="btn primary">Connect Square</button></form>` : '<p class="hint">An owner or manager can connect it.</p>'}</div>`;
    $('#sqform', el)?.addEventListener('submit', async e => {
      e.preventDefault();
      const btn = $('button', e.target); btn.disabled = true; btn.textContent = 'Connecting and bringing in sales…';
      try {
        const r = await api(B('/square'), { json: { token: $('#sqtoken', el).value, from: $('#sqfrom', el).value } });
        await opts.reload();
        toast(r.summary ? `Connected to ${r.account_name}. Brought in ${r.summary.days} days of sales (${new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(r.summary.sales)}).` : `Connected, but: ${r.error}`);
        await square(el, opts);
      } catch (err) { $('#sqerr', el).textContent = err.message; btn.disabled = false; btn.textContent = 'Connect Square'; }
    });
    return;
  }
  el.innerHTML = `<div class="sqbox connected"><h3>Square <span class="state paid">Connected</span></h3>
    <p><b>${esc(st.account_name)}</b>${st.settings?.locations?.length ? ` · ${esc(st.settings.locations.join(', '))}` : ''}</p>
    <p class="hint">${st.last_sync_at ? `Last synced ${new Date(st.last_sync_at).toLocaleString()}, through ${niceDate(st.synced_through)}.` : 'Not synced yet.'} Syncs by itself every few hours. ${st.transactions} entries in the “Square” account.</p>
    ${st.last_error ? `<p class="err">Last sync failed: ${esc(st.last_error)}</p>` : ''}
    <div class="addrow">${can('write') ? '<button class="btn" id="sqsync">Sync now</button>' : ''}${edit ? '<button class="btn ghost danger" id="sqoff">Disconnect</button>' : ''}</div></div>`;
  $('#sqsync', el)?.addEventListener('click', async e => {
    e.target.disabled = true; e.target.textContent = 'Syncing…';
    try { const r = await api(B('/square/sync'), { json: {} }); await opts.reload(); toast(`Square synced: ${r.days} days updated.`); } catch (err) { toast(err.message); }
    await square(el, opts);
  });
  $('#sqoff', el)?.addEventListener('click', async () => {
    if (!confirm('Disconnect Square? Sales already brought in stay in your books.')) return;
    await api(B('/square'), { method: 'DELETE', json: {} });
    await square(el, opts);
  });
}
