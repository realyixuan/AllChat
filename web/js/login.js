/**
 * Sign-in and registration.
 *
 * The relay owns accounts: this page only collects credentials, posts them, and
 * lets the browser keep the HttpOnly session cookie it gets back.
 */
import { applyStatic, initLocale, localeInfo, nextLocale, onLocaleChange, setLocale, t } from './i18n.js';

initLocale();
applyStatic();

const loginForm = document.getElementById('login-form');
const registerForm = document.getElementById('register-form');
const tabLogin = document.getElementById('tab-login');
const tabRegister = document.getElementById('tab-register');
const loginHint = document.getElementById('login-hint');
const registerHint = document.getElementById('register-hint');

function setTab(tab) {
  const isLogin = tab === 'login';
  tabLogin.classList.toggle('is-active', isLogin);
  tabRegister.classList.toggle('is-active', !isLogin);
  tabLogin.setAttribute('aria-selected', String(isLogin));
  tabRegister.setAttribute('aria-selected', String(!isLogin));
  loginForm.hidden = !isLogin;
  registerForm.hidden = isLogin;
  (isLogin ? loginHint : registerHint).textContent = '';
  document.title = `AllChat · ${t(isLogin ? 'auth.signIn' : 'auth.register')}`;
}

tabLogin.addEventListener('click', () => setTab('login'));
tabRegister.addEventListener('click', () => setTab('register'));

const langBtn = document.getElementById('lang-btn');
const syncLang = () => {
  langBtn.textContent = localeInfo().short;
  langBtn.title = `${t('lang.label')}: ${localeInfo().label}`;
};
syncLang();
langBtn.addEventListener('click', () => setLocale(nextLocale()));
onLocaleChange(() => {
  syncLang();
  applyStatic();
  setTab(registerForm.hidden ? 'login' : 'register');
});

async function post(path, body) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { error: { message: text } };
  }
  if (!response.ok) {
    throw new Error(data?.error?.message || `Request failed (${response.status})`);
  }
  return data;
}

// Already signed in? Go straight to the app.
fetch('/api/auth/session')
  .then((response) => response.json())
  .then((data) => {
    if (data.authenticated) location.replace('/');
  })
  .catch(() => {});

loginForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  loginHint.textContent = '';
  loginHint.classList.remove('is-error');
  const button = loginForm.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    await post('/api/auth/login', {
      handle: document.getElementById('login-handle').value.trim(),
      password: document.getElementById('login-password').value,
    });
    location.replace('/');
  } catch (error) {
    loginHint.classList.add('is-error');
    loginHint.textContent = error.message;
  } finally {
    button.disabled = false;
  }
});

const agentEnabled = document.getElementById('reg-agent-enabled');
const agentFields = document.getElementById('agent-fields');
agentEnabled.addEventListener('change', () => {
  agentFields.hidden = !agentEnabled.checked;
});

registerForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  registerHint.textContent = '';
  registerHint.classList.remove('is-error');
  const button = registerForm.querySelector('button[type="submit"]');
  button.disabled = true;
  const handle = document.getElementById('reg-handle').value.trim().toLowerCase();
  const password = document.getElementById('reg-password').value;
  if (!/^[a-z0-9][a-z0-9_-]{1,31}$/.test(handle)) {
    registerHint.classList.add('is-error');
    registerHint.textContent = t('auth.handleRule');
    button.disabled = false;
    return;
  }
  if (password.length < 8) {
    registerHint.classList.add('is-error');
    registerHint.textContent = t('auth.passwordRule');
    button.disabled = false;
    return;
  }
  const body = {
    teamCode: document.getElementById('reg-team').value.trim().toLowerCase(),
    displayName: document.getElementById('reg-name').value.trim(),
    handle,
    password,
    role: document.getElementById('reg-role').value.trim(),
    avatar: { emoji: document.getElementById('reg-avatar').value.trim() || '🙂', color: '#7c5cff' },
  };
  if (agentEnabled.checked) {
    body.agent = {
      enabled: true,
      url: document.getElementById('reg-agent-url').value.trim(),
      username: document.getElementById('reg-agent-username').value.trim(),
      password: document.getElementById('reg-agent-password').value,
      directory: document.getElementById('reg-agent-directory').value.trim(),
    };
  }
  try {
    await post('/api/auth/register', body);
    location.replace('/');
  } catch (error) {
    registerHint.classList.add('is-error');
    registerHint.textContent = error.message;
  } finally {
    button.disabled = false;
  }
});
