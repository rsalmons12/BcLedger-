{
const $ = s => document.querySelector(s);
let mode = 'login', signupOpen = false;

function setMode(m) {
  mode = m;
  const signup = m === 'signup';
  $('#title').textContent = signup ? 'Create your account' : 'Sign in';
  $('#submit').textContent = signup ? 'Create account' : 'Sign in';
  $('#password').autocomplete = signup ? 'new-password' : 'current-password';
  $('#pwhint').hidden = !signup;
  $('#err').textContent = '';
  const sw = $('#switch');
  sw.hidden = !signupOpen;
  sw.innerHTML = signup ? 'Already have an account? <a href="#" id="sw">Sign in</a>' : 'New here? <a href="#" id="sw">Create an account</a>';
  const link = $('#sw');
  if (link) link.onclick = e => { e.preventDefault(); setMode(signup ? 'login' : 'signup'); };
}

fetch('/api/auth/status').then(r => r.json()).then(s => {
  if (s.signedIn) { location.href = '/'; return; }
  signupOpen = s.signupOpen;
  setMode(s.signupOpen && location.hash === '#signup' ? 'signup' : 'login');
}).catch(() => setMode('login'));

$('#form').onsubmit = async e => {
  e.preventDefault();
  const btn = $('#submit');
  btn.disabled = true;
  $('#err').textContent = '';
  try {
    const res = await fetch(`/api/auth/${mode === 'signup' ? 'signup' : 'login'}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Ledger': '1' },
      body: JSON.stringify({ email: $('#email').value, password: $('#password').value }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || 'Something went wrong.');
    location.href = '/';
  } catch (err) {
    $('#err').textContent = err.message;
    btn.disabled = false;
  }
};
}
