{
const $ = s => document.querySelector(s);
let mode = 'login', signupOpen = false, tempPw = '';

function setMode(m) {
  mode = m;
  const signup = m === 'signup', setpw = m === 'setpw';
  $('#title').textContent = signup ? 'Create your account' : setpw ? 'Choose your own password' : 'Sign in';
  $('#submit').textContent = signup ? 'Create account' : setpw ? 'Save and continue' : 'Sign in';
  $('#email').closest('label').hidden = setpw;
  $('#password').closest('label').firstChild.textContent = setpw ? 'Temporary password' : 'Password';
  $('#password').closest('label').hidden = setpw && !!tempPw;
  $('#password').autocomplete = signup ? 'new-password' : 'current-password';
  $('#newwrap').hidden = !setpw;
  $('#pwhint').hidden = !(signup || setpw);
  $('#err').textContent = '';
  const sw = $('#switch');
  sw.hidden = !signupOpen || setpw;
  sw.innerHTML = signup ? 'Already have an account? <a href="#" id="sw">Sign in</a>' : 'New here? <a href="#" id="sw">Create an account</a>';
  const link = $('#sw');
  if (link) link.onclick = e => { e.preventDefault(); setMode(signup ? 'login' : 'signup'); };
  (setpw ? (tempPw ? $('#newpw') : $('#password')) : $('#email')).focus();
}

const post = async (url, body) => {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Ledger': '1' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Something went wrong.');
  return data;
};
const status = () => fetch('/api/auth/status').then(r => r.json());

status().then(s => {
  signupOpen = s.signupOpen;
  if (s.signedIn && s.mustChangePassword) return setMode('setpw');
  if (s.signedIn) { location.href = '/'; return; }
  setMode(s.signupOpen && location.hash === '#signup' ? 'signup' : 'login');
}).catch(() => setMode('login'));

$('#form').onsubmit = async e => {
  e.preventDefault();
  const btn = $('#submit');
  btn.disabled = true;
  $('#err').textContent = '';
  try {
    if (mode === 'setpw') {
      await post('/api/auth/password', { current: tempPw || $('#password').value, next: $('#newpw').value });
      location.href = '/';
      return;
    }
    await post(`/api/auth/${mode === 'signup' ? 'signup' : 'login'}`, { email: $('#email').value, password: $('#password').value });
    const s = await status();
    if (s.mustChangePassword) { tempPw = $('#password').value; btn.disabled = false; setMode('setpw'); return; }
    location.href = '/';
  } catch (err) {
    $('#err').textContent = err.message;
    btn.disabled = false;
  }
};
}
