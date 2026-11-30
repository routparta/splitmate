import { TRANSLATIONS } from './translations.js?v=20261130-2';
import { initializeApp, deleteApp } from "https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js";
import {
  getAuth,
  signInAnonymously,
  onAuthStateChanged,
  signOut,
  createUserWithEmailAndPassword,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  updatePassword,
  reauthenticateWithCredential,
  EmailAuthProvider
} from "https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js";
import {
  getFirestore,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  getDocsFromServer,
  setDoc,
  deleteDoc,
  collection,
  onSnapshot,
  serverTimestamp,
  runTransaction,
  updateDoc,
  writeBatch,
  Timestamp,
  arrayUnion,
  arrayRemove
} from "https://www.gstatic.com/firebasejs/11.0.2/firebase-firestore.js";
import JSZip from "https://cdn.jsdelivr.net/npm/jszip@3.10.1/+esm";

const firebaseConfig = {
  apiKey: "AIzaSyD4g6UIsqaR-Ca3uFF97I2j3LrJ6PBY-0k",
  authDomain: "splitmate-friends.firebaseapp.com",
  projectId: "splitmate-friends",
  storageBucket: "splitmate-friends.firebasestorage.app",
  messagingSenderId: "135857427067",
  appId: "1:135857427067:web:62b59d61cef267fa74c8de"
};

let db = null;
let auth = null;
let cloudReady = false;
let cloudOnline = false;
let unsubscribeRoom = null;
let unsubscribeMonths = null;
let unsubscribeArchives = null;
let roomSnapshotServerAvailable = false;
let monthsSnapshotServerAvailable = false;
let archivesSnapshotServerAvailable = false;
let pendingSyncInProgress = false;
let pendingConflict = null;
let pendingStorageErrorShown = false;

// Data model v2:
//   splitmate_rooms/{CODE}                  -> group meta (name, currency, members, managers, ...)
//   splitmate_rooms/{CODE}/months/{YYYY-MM} -> { month, expenses: [...] } for that month
// Data model v3:
//   splitmate_rooms/{CODE}/active_expenses/{ID} -> one editable expense per document
//   splitmate_rooms/{CODE}/expense_archives/{YEAR}_{CHUNK} -> bounded annual expense list
let roomMeta = null;        // meta of the open group
let monthsCache = {};       // { 'YYYY-MM': [expense, ...] }
let legacyExpenses = null;  // only set while a pre-v2 group is not migrated yet
let activeExpensesCache = {}; // { expenseId: expense }
let archiveBucketsCache = {}; // { archiveId: { year, chunk, expenses } }

const DEFAULT_EXPENSE_EDIT_WINDOW_MINUTES = 7 * 24 * 60;
const MIN_EXPENSE_EDIT_WINDOW_MINUTES = 1;
const MAX_EXPENSE_EDIT_WINDOW_MINUTES = 30 * 24 * 60;
const ARCHIVE_DOCUMENT_MAX_BYTES = 800 * 1024;

function expenseEditWindowMinutes(room = currentRoom) {
  const minutes = room && room.expenseEditWindowMinutes;
  return Number.isInteger(minutes)
    && minutes >= MIN_EXPENSE_EDIT_WINDOW_MINUTES
    && minutes <= MAX_EXPENSE_EDIT_WINDOW_MINUTES
    ? minutes
    : DEFAULT_EXPENSE_EDIT_WINDOW_MINUTES;
}

function expenseEditWindowMs(room = currentRoom) {
  return expenseEditWindowMinutes(room) * 60 * 1000;
}

// Expense history is loaded lazily (only when a row's history is opened)
const historyCache = {};            // expenseId -> { key, entries, error }
const expandedHistory = new Set();  // expense ids whose history panel is open
const historyLoading = new Set();
const expensesPerPage = 15;
let expensePage = 1;
let lastExpenseFilterKey = null;
let settlementsCollapsed = true;
let memberBalancesCollapsed = true;

const CATEGORY_TRANSLATION_KEY = {
  "Food & Drinks": "catFood",
  "Transport": "catTransport",
  "Accommodation": "catAccommodation",
  "Activities": "catActivities",
  "Groceries": "catGroceries",
  "Other": "catOther",
  "Settlement": "catSettlement"
};

let currentLang = localStorage.getItem('splitmate_lang') || 'cs';
if (!['en', 'cs'].includes(currentLang)) currentLang = 'cs';

function t(key, vars = {}) {
  const dict = TRANSLATIONS[currentLang] || TRANSLATIONS.en;
  let str = dict[key] || TRANSLATIONS.en[key] || key;
  Object.entries(vars).forEach(([k, v]) => {
    str = str.split('{' + k + '}').join(String(v));
  });
  return str;
}

function updateCloudBadge() {
  const badge = document.getElementById('cloudStatusBadge');
  if (!badge) return;
  if (cloudReady && (!currentRoom || (cloudOnline && navigator.onLine))) {
    badge.title = t('cloudConnected');
    badge.setAttribute('aria-label', t('cloudConnected'));
    badge.className = "ml-1 sm:ml-1.5 inline-block w-2.5 h-2.5 rounded-full bg-emerald-500 border border-emerald-600";
  } else {
    badge.title = t('cloudOffline');
    badge.setAttribute('aria-label', t('cloudOffline'));
    badge.className = "ml-1 sm:ml-1.5 inline-block w-2.5 h-2.5 rounded-full bg-amber-500 border border-amber-600";
  }
}

function applyStaticTranslations() {
  document.documentElement.lang = currentLang;

  const enBtn = document.getElementById('langBtnEn');
  const csBtn = document.getElementById('langBtnCs');
  if (enBtn && csBtn) {
    if (currentLang === 'en') {
      enBtn.className = "px-2 py-1 rounded-lg text-xs font-bold bg-white dark:bg-slate-700 text-indigo-600 dark:text-indigo-300 shadow-sm transition";
      csBtn.className = "px-2 py-1 rounded-lg text-xs font-bold text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-white transition";
    } else {
      csBtn.className = "px-2 py-1 rounded-lg text-xs font-bold bg-white dark:bg-slate-700 text-indigo-600 dark:text-indigo-300 shadow-sm transition";
      enBtn.className = "px-2 py-1 rounded-lg text-xs font-bold text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-white transition";
    }
  }

  document.querySelectorAll('[data-i18n]').forEach(el => {
    const key = el.getAttribute('data-i18n');
    el.textContent = t(key);
  });

  document.querySelectorAll('[data-i18n-placeholder]').forEach(el => {
    const key = el.getAttribute('data-i18n-placeholder');
    el.setAttribute('placeholder', t(key));
  });

  updateCloudBadge();
  renderAuthHeader();
}

window.setLanguage = function(lang) {
  if (!['en', 'cs'].includes(lang)) return;
  currentLang = lang;
  localStorage.setItem('splitmate_lang', lang);
  applyStaticTranslations();
  renderDraftMembers();
  renderRecentRooms();
  if (currentRoom) {
    renderDashboard();
    if (!document.getElementById('groupManageModal').classList.contains('hidden')) {
      renderGroupManagersModal();
    }
    if (!document.getElementById('expenseModal').classList.contains('hidden')) {
      renderSplitDetails();
      updateConversionPreview();
    }
  }
};

// --- Authentication State & Helpers (Firebase Authentication) ---
// currentUser = { uid, username, email, isAdmin } for an approved user, otherwise null (guest).
// Approval = a profile document splitmate_profiles/{uid} created by an admin.
let currentUser = null;

function setCurrentUser(user) {
  currentUser = user;
  if (user) profilePhotoCache[String(user.username).toLowerCase()] = user.photoUrl || '';
  renderAuthHeader();
  if (currentRoom) renderDashboard();
  updatePendingSyncButton();
}

async function resolveRegisteredUser(fbUser) {
  if (!fbUser || fbUser.isAnonymous) return null;
  try {
    const snap = await getDoc(doc(db, 'splitmate_profiles', fbUser.uid));
    if (!snap.exists()) return null;
    const p = snap.data();
    if (!p.username) return null;
    return {
      uid: fbUser.uid,
      username: String(p.username).trim().toLowerCase(),
      email: p.email || fbUser.email || '',
      isAdmin: p.role === 'admin',
      photoUrl: p.photoUrl || ''
    };
  } catch (err) {
    console.warn("Could not load user profile:", err);
    return null;
  }
}

async function handleAuthStateChange(fbUser) {
  if (!fbUser) {
    setCurrentUser(null);
    // Guests get an anonymous session so they can read shared groups (rules require sign-in)
    try {
      await signInAnonymously(auth);
    } catch (err) {
      console.warn("Anonymous sign-in failed (enable it in Firebase Authentication):", err);
    }
    return;
  }
  setCurrentUser(await resolveRegisteredUser(fbUser));
}

function authErrorMessage(err) {
  const c = err && err.code;
  if (['auth/invalid-credential', 'auth/user-not-found', 'auth/wrong-password', 'auth/invalid-login-credentials'].includes(c)) return t('invalidCredentials');
  if (c === 'auth/invalid-email') return t('invalidEmailError');
  if (c === 'auth/too-many-requests') return t('tooManyAttempts');
  if (c === 'auth/network-request-failed') return t('networkError');
  if (c === 'auth/weak-password') return t('weakPasswordError');
  if (c === 'auth/email-already-in-use') return t('toastEmailInUse');
  if (c === 'auth/operation-not-allowed') return t('authNotEnabled');
  return (err && err.message) || String(err);
}

function requireSignedIn() {
  if (!currentUser) {
    showToast(t('toastSignInRequired'), "🔒");
    openSignInModal();
    return false;
  }
  return true;
}

// --- Group Manager & Admin Helpers ---
function normalizeManagers(room) {
  if (!room) return [];
  const set = new Set();
  if (Array.isArray(room.managers)) {
    room.managers.forEach(m => {
      if (typeof m === 'string' && m.trim()) set.add(m.trim().toLowerCase());
    });
  }
  if (typeof room.createdBy === 'string' && room.createdBy.trim()) {
    set.add(room.createdBy.trim().toLowerCase());
  }
  return Array.from(set);
}

function membersByManagerAndName(room) {
  const managers = new Set(normalizeManagers(room));
  return [...(room.members || [])].sort((a, b) => {
    const aIsManager = managers.has(a.trim().toLowerCase());
    const bIsManager = managers.has(b.trim().toLowerCase());
    if (aIsManager !== bIsManager) return aIsManager ? -1 : 1;
    return a.localeCompare(b, currentLang, { sensitivity: 'base' });
  });
}

function membersAlphabetically(room) {
  return [...(room.members || [])].sort((a, b) =>
    a.localeCompare(b, currentLang, { sensitivity: 'base' })
  );
}

function normalizeInactiveMembers(room) {
  const active = new Set((room.members || []).map(member => String(member).trim().toLowerCase()));
  const inactive = new Map();
  (Array.isArray(room.inactiveMembers) ? room.inactiveMembers : []).forEach(member => {
    if (typeof member !== 'string' || !member.trim()) return;
    const name = member.trim();
    const key = name.toLowerCase();
    if (!active.has(key) && !inactive.has(key)) inactive.set(key, name);
  });
  return Array.from(inactive.values());
}

function allRoomMembers(room) {
  return Array.from(new Set([
    ...(room.members || []),
    ...normalizeInactiveMembers(room)
  ]));
}

function memberHasPendingSettlement(member, expenses) {
  const key = String(member).toLowerCase();
  return (expenses || []).some(expense => {
    if (!expense.isSettlement || expense.settlementStatus !== 'pending') return false;
    return String(expense.paidBy || '').toLowerCase() === key
      || Object.keys(expense.splits || {}).some(name => name.toLowerCase() === key);
  });
}

function isSiteAdmin(user = currentUser) {
  return Boolean(user && user.isAdmin);
}

function isGroupManager(room, user = currentUser) {
  if (!user || !room) return false;
  if (isSiteAdmin(user)) return true;
  const managers = normalizeManagers(room);
  return managers.includes(user.username.trim().toLowerCase());
}

function canImportRoomBackup() {
  return isSiteAdmin();
}

const profilePhotoCache = {};

function profileInitialColor(username) {
  const name = String(username || '').trim().toLowerCase();
  let hash = 0;
  for (let i = 0; i < name.length; i++) {
    hash = ((hash * 31) + name.charCodeAt(i)) >>> 0;
  }
  const colors = [
    'bg-indigo-100 dark:bg-indigo-950 text-indigo-700 dark:text-indigo-300',
    'bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300',
    'bg-amber-100 dark:bg-amber-950 text-amber-700 dark:text-amber-300',
    'bg-rose-100 dark:bg-rose-950 text-rose-700 dark:text-rose-300',
    'bg-cyan-100 dark:bg-cyan-950 text-cyan-700 dark:text-cyan-300',
    'bg-violet-100 dark:bg-violet-950 text-violet-700 dark:text-violet-300',
    'bg-orange-100 dark:bg-orange-950 text-orange-700 dark:text-orange-300',
    'bg-teal-100 dark:bg-teal-950 text-teal-700 dark:text-teal-300',
    'bg-fuchsia-100 dark:bg-fuchsia-950 text-fuchsia-700 dark:text-fuchsia-300',
    'bg-sky-100 dark:bg-sky-950 text-sky-700 dark:text-sky-300'
  ];
  return colors[hash % colors.length];
}

function profileAvatarHtml(username, sizeClass = 'w-7 h-7', tooltipName = true) {
  const name = String(username || '?');
  const photoUrl = profilePhotoCache[name.toLowerCase()];
  const titleAttr = tooltipName ? ` title="${escapeHtml(name)}"` : '';
  if (photoUrl) {
    return `<img src="${escapeHtml(photoUrl)}" alt="${escapeHtml(name)}"${titleAttr} class="${sizeClass} rounded-full object-cover border border-slate-200 dark:border-slate-700" />`;
  }
  return `<span${titleAttr} class="${sizeClass} rounded-full ${profileInitialColor(name)} flex items-center justify-center text-xs font-bold">${escapeHtml(name.charAt(0).toUpperCase())}</span>`;
}

async function loadProfilePhoto(username) {
  const key = String(username || '').trim().toLowerCase();
  if (!key || !(cloudReady && db) || Object.prototype.hasOwnProperty.call(profilePhotoCache, key)) return;
  profilePhotoCache[key] = '';
  try {
    const nameSnap = await getDoc(doc(db, 'splitmate_usernames', key));
    if (!nameSnap.exists()) return;
    const profileSnap = await getDoc(doc(db, 'splitmate_profiles', nameSnap.data().uid));
    if (profileSnap.exists()) profilePhotoCache[key] = String(profileSnap.data().photoUrl || '');
  } catch (err) {
    console.warn("Could not load profile photo:", err);
  }
  if (currentRoom) renderDashboard();
}

function renderAuthHeader() {
  const container = document.getElementById('authHeaderControls');
  if (!container) return;

  if (!currentUser) {
    container.innerHTML = `
      <button onclick="openSignInModal()"
        class="inline-flex items-center justify-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold shadow-sm transition"
        title="${t('signInBtn')}">
        <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" d="M11 16l-4-4m0 0l4-4m-4 4h14m-5 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h7a3 3 0 013 3v1" />
        </svg>
        <span class="hidden sm:inline">${t('signInBtn')}</span>
      </button>
    `;
  } else {
    const adminBtnHtml = currentUser.isAdmin ? `
      <button onclick="openAdminModal()"
        class="inline-flex items-center justify-center gap-1 w-8 h-8 sm:w-auto sm:h-auto px-0 sm:px-2.5 sm:py-1.5 rounded-xl bg-amber-100 hover:bg-amber-200 dark:bg-amber-950 dark:hover:bg-amber-900 text-amber-800 dark:text-amber-200 text-xs font-semibold transition"
        title="${t('manageUsersBtn')}">
        <span>👑</span>
        <span class="hidden sm:inline">${t('manageUsersBtn')}</span>
      </button>
    ` : '';

    container.innerHTML = `
      ${adminBtnHtml}
      <button onclick="openChangePasswordModal()" title="${t('changePwdModalTitle')}"
        class="inline-flex items-center justify-center gap-1.5 w-8 h-8 sm:w-auto sm:h-auto px-0 sm:px-2.5 sm:py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-200 transition">
        ${profileAvatarHtml(currentUser.username, 'w-6 h-6')}
        <span class="hidden sm:inline max-w-[85px] truncate">${escapeHtml(currentUser.username)}</span>
        <span class="hidden sm:inline text-[10px] text-slate-400">🔑</span>
      </button>
      <button onclick="handleSignOut()"
        class="w-8 h-8 inline-flex items-center justify-center rounded-xl text-slate-500 hover:text-rose-600 dark:text-slate-400 dark:hover:text-rose-400 hover:bg-slate-100 dark:hover:bg-slate-800 transition"
        title="${t('signOutBtn')}">
        <svg class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24" aria-hidden="true">
          <path stroke-linecap="round" stroke-linejoin="round" d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1" />
        </svg>
      </button>
    `;
  }
}

window.openSignInModal = function() {
  document.getElementById('loginUsernameInput').value = '';
  document.getElementById('loginPasswordInput').value = '';
  document.getElementById('signInError').classList.add('hidden');
  document.getElementById('signInModal').classList.remove('hidden');
  setTimeout(() => document.getElementById('loginUsernameInput').focus(), 50);
};

window.closeSignInModal = function() {
  document.getElementById('signInModal').classList.add('hidden');
};

function showSignInError(msg) {
  const errEl = document.getElementById('signInError');
  errEl.textContent = msg;
  errEl.classList.remove('hidden');
}

function emailForLogin(identifier) {
  return identifier.includes('@') ? identifier : `${identifier}@splitmate.com`;
}

window.handleSignInSubmit = async function(e) {
  e.preventDefault();
  const identifier = document.getElementById('loginUsernameInput').value.trim().toLowerCase();
  const password = document.getElementById('loginPasswordInput').value;
  document.getElementById('signInError').classList.add('hidden');
  if (!identifier || !password) return;
  if (!(cloudReady && auth)) {
    showSignInError(t('authUnavailable'));
    return;
  }

  const btn = document.getElementById('signInSubmitBtn');
  btn.disabled = true;
  try {
    const cred = await signInWithEmailAndPassword(auth, emailForLogin(identifier), password);
    const user = await resolveRegisteredUser(cred.user);
    if (!user) {
      // Valid login, but no admin-approved profile: no write access
      const uid = cred.user.uid;
      await signOut(auth);
      showSignInError(t('noAccessError', { uid }));
      return;
    }
    setCurrentUser(user);
    closeSignInModal();
    showToast(t('toastSignedIn', { user: user.username }));
  } catch (err) {
    console.warn("Sign-in failed:", err);
    showSignInError(authErrorMessage(err));
  } finally {
    btn.disabled = false;
  }
};

window.handleForgotPassword = async function() {
  const identifier = document.getElementById('loginUsernameInput').value.trim().toLowerCase();
  document.getElementById('signInError').classList.add('hidden');
  if (!identifier) {
    showSignInError(t('enterEmailFirst'));
    return;
  }
  if (!(cloudReady && auth)) {
    showSignInError(t('authUnavailable'));
    return;
  }
  const email = emailForLogin(identifier);
  try {
    await sendPasswordResetEmail(auth, email);
    showToast(t('toastResetEmailSent', { email }), "✉️");
  } catch (err) {
    console.warn("Password reset failed:", err);
    showSignInError(authErrorMessage(err));
  }
};

window.handleSignOut = async function() {
  closeGroupManageModal();
  setCurrentUser(null);
  try {
    await signOut(auth);
  } catch (err) {
    console.warn("Sign-out failed:", err);
  }
  showToast(t('toastSignedOut'), "👋");
};

window.openChangePasswordModal = function() {
  if (!currentUser) return;
  document.getElementById('currentPwdInput').value = '';
  document.getElementById('newPwdInput').value = '';
  document.getElementById('confirmPwdInput').value = '';
  document.getElementById('changePwdError').classList.add('hidden');
  const preview = document.getElementById('profilePhotoPreview');
  if (currentUser.photoUrl) {
    preview.innerHTML = `<img src="${escapeHtml(currentUser.photoUrl)}" alt="${escapeHtml(currentUser.username)}" class="w-full h-full object-cover" />`;
  } else {
    preview.innerHTML = escapeHtml(currentUser.username.charAt(0).toUpperCase());
  }
  document.getElementById('profilePhotoInput').value = '';
  document.getElementById('changePasswordModal').classList.remove('hidden');
};

window.handleProfilePhotoSelected = async function(event) {
  if (!currentUser || !db) return;
  const file = event.target.files && event.target.files[0];
  if (!file) return;
  if (!file.type.startsWith('image/')) return;
  try {
    const bitmap = await createImageBitmap(file);
    const size = 256;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const context = canvas.getContext('2d');
    const scale = Math.max(size / bitmap.width, size / bitmap.height);
    const width = bitmap.width * scale;
    const height = bitmap.height * scale;
    context.drawImage(bitmap, (size - width) / 2, (size - height) / 2, width, height);
    const photoUrl = canvas.toDataURL('image/jpeg', 0.78);
    await updateDoc(doc(db, 'splitmate_profiles', currentUser.uid), { photoUrl });
    currentUser.photoUrl = photoUrl;
    profilePhotoCache[currentUser.username.toLowerCase()] = photoUrl;
    document.getElementById('profilePhotoPreview').innerHTML =
      `<img src="${escapeHtml(photoUrl)}" alt="${escapeHtml(currentUser.username)}" class="w-full h-full object-cover" />`;
    renderAuthHeader();
    if (currentRoom) renderDashboard();
    showToast(t('photoUpdated'), "📷");
  } catch (err) {
    console.error("Could not update profile photo:", err);
    showToast(t('toastCloudSaveFailed'), "⚠️");
  }
};

window.removeProfilePhoto = async function() {
  if (!currentUser || !db) return;
  try {
    await updateDoc(doc(db, 'splitmate_profiles', currentUser.uid), { photoUrl: '' });
    currentUser.photoUrl = '';
    profilePhotoCache[currentUser.username.toLowerCase()] = '';
    document.getElementById('profilePhotoPreview').innerHTML =
      escapeHtml(currentUser.username.charAt(0).toUpperCase());
    document.getElementById('profilePhotoInput').value = '';
    renderAuthHeader();
    if (currentRoom) renderDashboard();
    showToast(t('photoUpdated'), "📷");
  } catch (err) {
    console.error("Could not remove profile photo:", err);
    showToast(t('toastCloudSaveFailed'), "⚠️");
  }
};

window.closeChangePasswordModal = function() {
  document.getElementById('changePasswordModal').classList.add('hidden');
};

window.handleChangeOwnPassword = async function(e) {
  e.preventDefault();
  if (!currentUser || !auth || !auth.currentUser) return;
  const curPwd = document.getElementById('currentPwdInput').value;
  const newPwd = document.getElementById('newPwdInput').value;
  const confPwd = document.getElementById('confirmPwdInput').value;
  const errEl = document.getElementById('changePwdError');
  errEl.classList.add('hidden');

  const fail = (msg) => { errEl.textContent = msg; errEl.classList.remove('hidden'); };
  if (newPwd !== confPwd) return fail(t('pwdMismatchError'));
  if (newPwd.length < 6) return fail(t('weakPasswordError'));

  try {
    const fbUser = auth.currentUser;
    const cred = EmailAuthProvider.credential(fbUser.email, curPwd);
    await reauthenticateWithCredential(fbUser, cred);
    await updatePassword(fbUser, newPwd);
  } catch (err) {
    console.warn("Password change failed:", err);
    const wrong = ['auth/wrong-password', 'auth/invalid-credential', 'auth/invalid-login-credentials'].includes(err && err.code);
    return fail(wrong ? t('currentPwdWrongError') : authErrorMessage(err));
  }

  closeChangePasswordModal();
  showToast(t('toastPwdUpdated'));
};

// --- Admin Panel Functions ---
window.openAdminModal = async function() {
  if (!currentUser || !currentUser.isAdmin) return;
  document.getElementById('adminNewUsername').value = '';
  document.getElementById('adminNewEmail').value = '';
  document.getElementById('adminNewPassword').value = '';
  document.getElementById('adminModal').classList.remove('hidden');
  await loadAllUsersForAdmin();
};

window.closeAdminModal = function() {
  document.getElementById('adminModal').classList.add('hidden');
};

window.loadAllUsersForAdmin = async function() {
  const listEl = document.getElementById('adminUsersList');
  listEl.innerHTML = `<div class="text-xs text-slate-400 py-3 text-center">...</div>`;

  const users = [];
  try {
    const snap = await getDocs(collection(db, 'splitmate_profiles'));
    snap.forEach(d => users.push(d.data()));
  } catch (err) {
    console.warn("Could not list users:", err);
    showToast(t('toastNoPermission'), "🔒");
  }

  users.sort((a, b) => {
    if ((a.role === 'admin') !== (b.role === 'admin')) return a.role === 'admin' ? -1 : 1;
    return String(a.username).localeCompare(String(b.username));
  });

  listEl.innerHTML = users.map(u => {
    const isAdm = u.role === 'admin';
    const isSelf = currentUser && u.uid === currentUser.uid;
    return `
      <div class="flex items-center justify-between gap-2 p-3 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700">
        <div class="flex items-center gap-2 min-w-0">
          ${u.photoUrl
            ? `<img src="${escapeHtml(u.photoUrl)}" alt="${escapeHtml(u.username)}" class="w-7 h-7 rounded-full object-cover border border-slate-200 dark:border-slate-700 shrink-0" />`
            : `<span class="w-7 h-7 rounded-full bg-indigo-100 dark:bg-indigo-950 text-indigo-600 dark:text-indigo-300 text-xs font-bold flex items-center justify-center shrink-0">${escapeHtml(String(u.username || '?').charAt(0).toUpperCase())}</span>`}
          <div class="min-w-0">
            <div class="flex items-center gap-1.5">
              <span class="text-sm font-semibold truncate">${escapeHtml(u.username)}</span>
              ${isAdm ? `<span class="text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-950 text-amber-700 dark:text-amber-300">${t('adminBadge')}</span>` : ''}
            </div>
            <div class="text-[11px] text-slate-400 truncate">${escapeHtml(u.email || '')}</div>
          </div>
        </div>
        <div class="flex items-center gap-1.5 shrink-0">
          <button type="button" onclick="adminResetUserPassword(${jsArg(u.email)}, ${jsArg(u.username)})"
            class="px-2.5 py-1 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 hover:border-indigo-400 text-xs font-semibold text-slate-700 dark:text-slate-200 transition">
            ${t('resetPwdBtn')}
          </button>
          ${!isAdm && !isSelf ? `
            <button type="button" onclick="adminDeleteUser(${jsArg(u.uid)}, ${jsArg(u.username)})"
              class="px-2 py-1 rounded-lg text-xs font-semibold text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/60 transition">
              ${t('deleteUserBtn')}
            </button>
          ` : ''}
        </div>
      </div>
    `;
  }).join('');
};

window.handleAdminCreateUser = async function(e) {
  e.preventDefault();
  if (!currentUser || !currentUser.isAdmin) return;
  const username = document.getElementById('adminNewUsername').value.trim().toLowerCase();
  const email = document.getElementById('adminNewEmail').value.trim();
  const password = document.getElementById('adminNewPassword').value;
  if (!username || !email || !password) return;

  if (!/^[a-z0-9._-]{2,30}$/.test(username)) {
    showToast(t('usernameInvalidError'), "⚠️");
    return;
  }
  if (password.length < 6) {
    showToast(t('weakPasswordError'), "⚠️");
    return;
  }

  try {
    const taken = await getDoc(doc(db, 'splitmate_usernames', username));
    if (taken.exists()) {
      showToast(t('toastUserExists', { user: username }), "⚠️");
      return;
    }
  } catch (err) {
    showToast(t('toastNoPermission'), "🔒");
    return;
  }

  // Create the login in a throw-away secondary app so the admin stays signed in
  let secondaryApp = null;
  let newUid = null;
  try {
    secondaryApp = initializeApp(firebaseConfig, 'secondary-' + Date.now());
    const secondaryAuth = getAuth(secondaryApp);
    const cred = await createUserWithEmailAndPassword(secondaryAuth, email, password);
    newUid = cred.user.uid;
    await signOut(secondaryAuth);
  } catch (err) {
    console.warn("Account creation failed:", err);
    showToast(authErrorMessage(err), "⚠️");
    return;
  } finally {
    if (secondaryApp) { try { await deleteApp(secondaryApp); } catch (e2) { /* ignore */ } }
  }

  try {
    const batch = writeBatch(db);
    batch.set(doc(db, 'splitmate_profiles', newUid), {
      uid: newUid,
      username,
      email,
      role: 'user',
      createdAt: Date.now(),
      createdBy: currentUser.username
    });
    batch.set(doc(db, 'splitmate_usernames', username), { uid: newUid });
    await batch.commit();
  } catch (err) {
    console.error("Saving profile failed:", err);
    showToast(t('toastCloudSaveFailed'), "⚠️");
    return;
  }

  document.getElementById('adminNewUsername').value = '';
  document.getElementById('adminNewEmail').value = '';
  document.getElementById('adminNewPassword').value = '';
  showToast(t('toastUserCreated', { user: username }));
  await loadAllUsersForAdmin();
};

window.adminResetUserPassword = async function(email, username) {
  if (!currentUser || !currentUser.isAdmin || !email) return;
  if (!confirm(t('confirmSendReset', { user: username }))) return;
  try {
    await sendPasswordResetEmail(auth, email);
    showToast(t('toastUserPwdReset', { user: username }), "✉️");
  } catch (err) {
    console.warn("Reset email failed:", err);
    showToast(authErrorMessage(err), "⚠️");
  }
};

window.adminDeleteUser = async function(uid, username) {
  if (!currentUser || !currentUser.isAdmin) return;
  if (currentUser.uid === uid) return;
  if (!confirm(t('confirmDeleteUser', { user: username }))) return;
  try {
    const batch = writeBatch(db);
    batch.delete(doc(db, 'splitmate_profiles', uid));
    batch.delete(doc(db, 'splitmate_usernames', String(username).toLowerCase()));
    await batch.commit();
    showToast(t('toastUserDeleted'), "🗑️");
  } catch (err) {
    console.error("Deleting user failed:", err);
    showToast(t('toastNoPermission'), "🔒");
  }
  await loadAllUsersForAdmin();
};

// --- Group Management Modal Functions ---
window.openGroupManageModal = async function() {
  if (!currentRoom) return;
  if (!isGroupManager(currentRoom)) {
    showToast(t('toastGroupManagerRequired'), "🔒");
    return;
  }
  document.getElementById('promoteUsernameInput').value = '';
  document.getElementById('groupCurrencyMode').value = currentRoom.currencyMode === 'separate' ? 'separate' : 'base';
  document.getElementById('expenseEditWindowMinutes').value = expenseEditWindowMinutes(currentRoom);
  document.getElementById('groupManageModal').classList.remove('hidden');

  const usernames = new Set((currentRoom.members || []).map(m => String(m).toLowerCase()));
  if (cloudReady && db) {
    try {
      const snap = await getDocs(collection(db, 'splitmate_usernames'));
      snap.forEach(d => usernames.add(d.id));
    } catch (err) {
      console.warn("Could not load usernames for datalist:", err);
    }
  }
  const datalist = document.getElementById('registeredUsernamesDatalist');
  datalist.innerHTML = Array.from(usernames)
    .filter(Boolean)
    .sort()
    .map(u => `<option value="${escapeHtml(u)}"></option>`)
    .join('');

  renderGroupManagersModal();
};

window.closeGroupManageModal = function() {
  document.getElementById('groupManageModal').classList.add('hidden');
};

window.saveGroupCurrencyMode = async function() {
  if (!currentRoom || !isGroupManager(currentRoom)) return;
  const currencyMode = document.getElementById('groupCurrencyMode').value === 'separate'
    ? 'separate'
    : 'base';
  if (currencyMode === (currentRoom.currencyMode === 'separate' ? 'separate' : 'base')) return;
  const saved = await updateRoomMeta(
    { currencyMode },
    meta => { meta.currencyMode = currencyMode; }
  );
  if (saved) showToast(t('toastCurrencyModeSaved'));
};

window.saveExpenseEditWindow = async function() {
  if (!currentRoom || !isGroupManager(currentRoom)) return;
  const input = document.getElementById('expenseEditWindowMinutes');
  const minutes = Number(input.value);
  if (!Number.isInteger(minutes)
    || minutes < MIN_EXPENSE_EDIT_WINDOW_MINUTES
    || minutes > MAX_EXPENSE_EDIT_WINDOW_MINUTES) {
    showToast(t('expenseEditWindowInvalid'), "⚠️");
    input.focus();
    return;
  }
  if (minutes === expenseEditWindowMinutes(currentRoom)) return;
  const saved = await updateRoomMeta(
    { expenseEditWindowMinutes: minutes },
    meta => { meta.expenseEditWindowMinutes = minutes; }
  );
  if (saved) showToast(t('expenseEditWindowSaved'));
};

function renderGroupManagersModal() {
  if (!currentRoom) return;
  const creator = currentRoom.createdBy ? currentRoom.createdBy.trim().toLowerCase() : '';
  const managers = normalizeManagers(currentRoom);
  const editWindowInput = document.getElementById('expenseEditWindowMinutes');
  const editWindowSetting = document.getElementById('expenseEditWindowSetting');
  if (editWindowSetting) editWindowSetting.classList.toggle('hidden', currentRoom.schemaVersion !== 3);
  if (editWindowInput && document.activeElement !== editWindowInput) {
    editWindowInput.value = expenseEditWindowMinutes(currentRoom);
  }
  const archiveSection = document.getElementById('archiveExpensesSection');
  if (archiveSection) {
    const isV3 = currentRoom.schemaVersion === 3;
    archiveSection.classList.toggle('hidden', !isV3);
    if (isV3) {
      const cutoff = Date.now() - expenseEditWindowMs(currentRoom);
      const count = Object.values(activeExpensesCache).filter(expense =>
        tsMillis(expense.createdAt) > 0 && tsMillis(expense.createdAt) <= cutoff
      ).length;
      document.getElementById('archiveExpiredExpenseCount').textContent =
        t('archiveExpensesCount', { count });
    }
  }

  const infoBox = document.getElementById('groupManagersInfoBox');
  infoBox.innerHTML = creator
    ? t('groupCreatorInfo', { creator: escapeHtml(creator) })
    : t('groupCreatorUnknown');

  const listEl = document.getElementById('groupManagersList');
  if (managers.length === 0) {
    listEl.innerHTML = `<div class="text-xs text-slate-400 py-3 text-center">${t('noManagersYet')}</div>`;
    return;
  }

  listEl.innerHTML = managers.map(mgr => {
    const isCreator = creator && mgr === creator;
    const canRemove = !(currentUser && mgr === currentUser.username && managers.length === 1);
    return `
      <div class="flex items-center justify-between gap-2 p-3 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700">
        <div class="flex items-center gap-2 min-w-0">
          <span class="w-7 h-7 rounded-lg bg-violet-100 dark:bg-violet-950 text-violet-700 dark:text-violet-300 text-xs font-bold flex items-center justify-center shrink-0">
            ${escapeHtml(mgr.charAt(0).toUpperCase())}
          </span>
          <span class="text-sm font-semibold truncate">${escapeHtml(mgr)}</span>
          ${isCreator ? `<span class="text-[10px] font-bold px-1.5 py-0.5 rounded bg-indigo-100 dark:bg-indigo-950 text-indigo-700 dark:text-indigo-300">${t('creatorLabel')}</span>` : ''}
        </div>
        ${canRemove ? `
          <button type="button" onclick="demoteGroupManager(${jsArg(mgr)})"
            class="px-2.5 py-1 rounded-lg text-xs font-semibold text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/60 transition shrink-0">
            ${t('demoteBtn')}
          </button>
        ` : ''}
      </div>
    `;
  }).join('');
}

window.archiveExpiredExpenses = async function() {
  if (!currentRoom || currentRoom.schemaVersion !== 3 || !isGroupManager(currentRoom)) return;
  if (!(cloudReady && cloudOnline && db && navigator.onLine)) {
    showToast(t('archiveExpensesOnlineRequired'), "⚠️");
    return;
  }
  const button = document.getElementById('archiveExpiredExpensesBtn');
  if (button.disabled) return;
  button.disabled = true;
  const code = currentRoom.code;
  try {
    const activeRef = collection(db, 'splitmate_rooms', code, 'active_expenses');
    const archiveRef = collection(db, 'splitmate_rooms', code, 'expense_archives');
    const [activeSnapshot, archiveSnapshot] = await Promise.all([
      getDocsFromServer(activeRef),
      getDocsFromServer(archiveRef)
    ]);
    const cutoff = Date.now() - expenseEditWindowMs(currentRoom);
    const expired = activeSnapshot.docs
      .map(snapshot => ({ ref: snapshot.ref, expense: snapshot.data() }))
      .filter(({ expense }) => {
        const createdAt = tsMillis(expense.createdAt);
        return createdAt > 0 && createdAt <= cutoff;
      });
    if (!expired.length) {
      showToast(t('archiveExpensesNone'), "ℹ️");
      return;
    }
    if (!confirm(t('confirmArchiveExpenses', { count: expired.length }))) return;

    const existingBuckets = {};
    archiveSnapshot.forEach(snapshot => { existingBuckets[snapshot.id] = snapshot.data(); });
    const expiredById = new Map(expired.map(item => [item.expense.id, item]));
    const plan = buildArchiveBucketPlan(expired.map(({ expense }) => expense), existingBuckets);
    const archivedIds = new Set();
    for (const bucket of plan) {
      const moving = bucket.expenses.filter(expense =>
        expiredById.has(expense.id)
      );
      for (let offset = 0; offset < moving.length; offset += 240) {
        const page = moving.slice(offset, offset + 240);
        const archiveDoc = doc(db, 'splitmate_rooms', code, 'expense_archives', bucket.id);
        const result = await runTransaction(db, async transaction => {
          const [archiveSnapshot, activeSnapshots] = await Promise.all([
            transaction.get(archiveDoc),
            Promise.all(page.map(expense => transaction.get(expiredById.get(expense.id).ref)))
          ]);
          const currentBucket = archiveSnapshot.exists()
            ? archiveSnapshot.data()
            : { year: bucket.year, chunk: bucket.chunk, expenses: [] };
          const currentById = new Map((currentBucket.expenses || []).map(expense => [expense.id, expense]));
          const toArchive = activeSnapshots
            .filter(snapshot => snapshot.exists())
            .map(snapshot => snapshot.data())
            .filter(expense => {
              const createdAt = tsMillis(expense.createdAt);
              return createdAt > 0 && createdAt <= cutoff;
            });
          if (!toArchive.length) return { bucket: currentBucket, ids: [] };

          const toArchiveIds = new Set(toArchive.map(expense => expense.id));
          toArchive.forEach(expense => currentById.set(expense.id, expense));
          const nextExpenses = Array.from(currentById.values());
          if (estimateArchiveDocumentBytes(bucket.year, bucket.chunk, nextExpenses) > ARCHIVE_DOCUMENT_MAX_BYTES) {
            throw errWithCode('archive-plan-stale');
          }
          activeSnapshots.forEach(snapshot => {
            if (!snapshot.exists()) return;
            const expense = snapshot.data();
            if (!toArchiveIds.has(expense.id)) return;
            transaction.delete(snapshot.ref);
            transaction.set(doc(db, 'splitmate_rooms', code, 'archived_expense_ids', expense.id), {
              archiveId: bucket.id
            });
          });
          const nextBucket = {
            year: bucket.year,
            chunk: bucket.chunk,
            expenses: nextExpenses
          };
          transaction.set(archiveDoc, { ...nextBucket, updatedAt: serverTimestamp() });
          return { bucket: nextBucket, ids: toArchive.map(expense => expense.id) };
        });
        archiveBucketsCache[bucket.id] = result.bucket;
        result.ids.forEach(id => archivedIds.add(id));
      }
    }
    archivedIds.forEach(id => { delete activeExpensesCache[id]; });
    rebuildCurrentRoom();
    showToast(t('archiveExpensesSuccess', { count: archivedIds.size }), "📦");
  } catch (error) {
    console.error('Expense archive failed:', error);
    if (error && error.code === 'archive-expense-too-large') {
      showToast(t('archiveExpenseTooLarge'), "⚠️");
    } else {
      showToast(t('archiveExpensesFailed'), "⚠️");
    }
  } finally {
    button.disabled = false;
  }
};

window.handlePromoteManagerSubmit = async function(e) {
  e.preventDefault();
  if (!currentRoom || !isGroupManager(currentRoom)) return;
  const targetUser = document.getElementById('promoteUsernameInput').value.trim().toLowerCase();
  if (!targetUser) {
    showToast(t('toastEnterUsername'), "⚠️");
    return;
  }

  const saved = await updateRoomMeta(
    { managers: arrayUnion(targetUser) },
    meta => { meta.managers = Array.from(new Set([...(meta.managers || []), targetUser])); }
  );
  if (!saved) return;
  document.getElementById('promoteUsernameInput').value = '';
  renderGroupManagersModal();
  renderDashboard();
  showToast(t('toastManagerPromoted', { user: targetUser }), "🛡️");
};

window.demoteGroupManager = async function(targetUser) {
  if (!currentRoom || !isGroupManager(currentRoom)) return;
  const clean = targetUser.trim().toLowerCase();
  if (!confirm(t('confirmDemoteManager', { user: clean }))) return;

  const saved = await updateRoomMeta(
    { managers: arrayRemove(clean) },
    meta => { meta.managers = (meta.managers || []).filter(m => m !== clean); }
  );
  if (!saved) return;
  renderGroupManagersModal();
  renderDashboard();
  showToast(t('toastManagerDemoted', { user: clean }), "👤");
};

// --- Currency Metadata & Exchange Rates ---
const CURRENCY_META = {
  'Kč': { code: 'CZK', after: true },
  '€': { code: 'EUR', after: false },
  '$': { code: 'USD', after: false },
  '£': { code: 'GBP', after: false },
  'CHF': { code: 'CHF', after: false },
  '¥': { code: 'JPY', after: false },
  'CA$': { code: 'CAD', after: false },
  'A$': { code: 'AUD', after: false }
};

const APPROX_USD_RATES = {
  USD: 1.0,
  EUR: 0.92,
  CZK: 23.2,
  GBP: 0.79,
  CHF: 0.88,
  JPY: 154.0,
  CAD: 1.39,
  AUD: 1.53
};

const fxCache = {};

function getCurrencyCode(symbol) {
  return (CURRENCY_META[symbol] && CURRENCY_META[symbol].code) || symbol;
}

function getFallbackRate(fromSym, toSym) {
  if (fromSym === toSym) return 1;
  const fromCode = getCurrencyCode(fromSym);
  const toCode = getCurrencyCode(toSym);
  const fromUsd = APPROX_USD_RATES[fromCode];
  const toUsd = APPROX_USD_RATES[toCode];
  if (fromUsd && toUsd) {
    return Number((toUsd / fromUsd).toFixed(4));
  }
  return 1;
}

async function fetchExchangeRate(fromSym, toSym) {
  if (fromSym === toSym) return { rate: 1, source: 'same' };
  const fromCode = getCurrencyCode(fromSym);
  const toCode = getCurrencyCode(toSym);
  const cacheKey = `${fromCode}_${toCode}`;
  if (fxCache[cacheKey]) {
    return { rate: fxCache[cacheKey], source: 'live' };
  }
  try {
    const res = await fetch(`https://open.er-api.com/v6/latest/${encodeURIComponent(fromCode)}`);
    if (res.ok) {
      const data = await res.json();
      if (data && data.rates && typeof data.rates[toCode] === 'number') {
        const rate = Number(data.rates[toCode].toFixed(4));
        fxCache[cacheKey] = rate;
        return { rate, source: 'live' };
      }
    }
  } catch (err) {
    console.warn("FX fetch failed, using fallback rate:", err);
  }
  return { rate: getFallbackRate(fromSym, toSym), source: 'fallback' };
}

// --- State Management ---
let draftMembers = [];
let currentRoom = null;
let currentSplitMode = 'equal';

const CATEGORY_ICONS = {
  'Food & Drinks': '🍔',
  'Transport': '🚕',
  'Accommodation': '🏨',
  'Activities': '🎟️',
  'Groceries': '🛒',
  'Other': '🧾',
  'Settlement': '🤝'
};

// --- Theme Initialization ---
if (localStorage.getItem('splitmate_theme') === 'dark' ||
   (!localStorage.getItem('splitmate_theme') && window.matchMedia('(prefers-color-scheme: dark)').matches)) {
  document.documentElement.classList.add('dark');
}

window.toggleDarkMode = function() {
  const isDark = document.documentElement.classList.toggle('dark');
  localStorage.setItem('splitmate_theme', isDark ? 'dark' : 'light');
};

let toastTimer = null;
function showToast(msg, icon = "✓") {
  const toast = document.getElementById('toast');
  document.getElementById('toastMessage').textContent = msg;
  document.getElementById('toastIcon').textContent = icon;
  toast.classList.remove('translate-y-4', 'opacity-0');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.classList.add('translate-y-4', 'opacity-0');
  }, 3000);
}

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return code;
}

function formatMoney(amount, currency) {
  const num = Number(amount || 0);
  const locale = currentLang === 'cs' ? 'cs-CZ' : 'en-US';
  const formattedNum = num.toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const meta = CURRENCY_META[currency];
  if (meta && meta.after) {
    return `${formattedNum} ${currency}`;
  }
  return `${currency}${formattedNum}`;
}

function formatDisplayDate(dateStr) {
  if (!dateStr) return '';
  const dateOnly = String(dateStr).slice(0, 10);
  const parts = dateOnly.split('-');
  if (parts.length !== 3) return dateStr;
  const d = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
  if (isNaN(d.getTime())) return dateStr;
  const dateText = d.toLocaleDateString(currentLang === 'cs' ? 'cs-CZ' : 'en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric'
  });
  const timeMatch = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(:\d{2})?$/.exec(String(dateStr));
  return timeMatch ? `${dateText} ${timeMatch[2]}` : dateText;
}

function formatExpenseDate(dateStr) {
  if (!dateStr) return '';
  const dateText = formatDisplayDate(dateStr);
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr))) return `${dateText} 00:00`;
  return dateText;
}

function expenseSplitTooltip(exp, displayValues, room) {
  const splits = exp.originalSplits && Object.keys(exp.originalSplits).length
    ? exp.originalSplits
    : exp.splits || {};
  const currency = exp.originalCurrency || displayValues.currency;
  const entries = Object.entries(splits).filter(([, amount]) => Number(amount) !== 0);
  if (!entries.length) return '';
  return entries
    .map(([member, amount]) => `${member}: ${formatMoney(Number(amount), currency)}`)
    .join('\n');
}

function formatTimestamp(ts) {
  if (!ts) return '';
  const d = new Date(Number(ts));
  if (isNaN(d.getTime())) return '';
  const locale = currentLang === 'cs' ? 'cs-CZ' : 'en-US';
  return d.toLocaleString(locale, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function getCategoryLabel(cat) {
  const key = CATEGORY_TRANSLATION_KEY[cat];
  return key ? t(key) : cat;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Safe string argument for inline onclick="" handlers (handles names like O'Brien)
function jsArg(str) {
  return escapeHtml(JSON.stringify(String(str ?? '')));
}

// --- Cloud Initialization ---
async function initCloud() {
  try {
    const app = initializeApp(firebaseConfig);
    auth = getAuth(app);
    db = getFirestore(app);
    cloudReady = true;
    updateCloudBadge();
    // Wait until Firebase has restored (or created) the session before the app reads data
    await new Promise((resolve) => {
      let resolved = false;
      onAuthStateChanged(auth, async (fbUser) => {
        try {
          await handleAuthStateChange(fbUser);
        } catch (err) {
          console.warn("Auth state handling failed:", err);
        }
        if (!resolved) { resolved = true; resolve(); }
      });
    });
  } catch (err) {
    console.warn("Firebase init error, using local fallback:", err);
    cloudReady = false;
    updateCloudBadge();
  }
}

// --- Storage Abstraction (Firestore + LocalStorage Mirror) ---
function saveRoomToLocalCache(roomData) {
  const { _legacy, ...cacheable } = roomData;
  localStorage.setItem(`splitmate_room_${roomData.code}`, JSON.stringify(cacheable));
  const recents = JSON.parse(localStorage.getItem('splitmate_recents') || '[]');
  const filtered = recents.filter(r => r.code !== roomData.code);
  filtered.unshift({
    code: roomData.code,
    name: roomData.name,
    currency: roomData.currency,
    memberCount: roomData.members.length
  });
  localStorage.setItem('splitmate_recents', JSON.stringify(filtered.slice(0, 6)));
}

function removeRoomFromLocalCache(code) {
  localStorage.removeItem(`splitmate_room_${code}`);
  try {
    const recents = JSON.parse(localStorage.getItem('splitmate_recents') || '[]');
    localStorage.setItem('splitmate_recents', JSON.stringify(recents.filter(r => r.code !== code)));
  } catch (e) { /* ignore */ }
}

// --- Monthly sharding helpers ---
function monthKeyFromDate(dateStr) {
  return /^\d{4}-\d{2}/.test(dateStr || '') ? dateStr.slice(0, 7) : new Date().toISOString().slice(0, 7);
}

function expenseEventTimestamp(expense) {
  const dateStr = String(expense && expense.date || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    const midnight = new Date(`${dateStr}T00:00:00`);
    return isNaN(midnight.getTime()) ? tsMillis(expense.createdAt) : midnight.getTime();
  }
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(dateStr)) {
    const eventDate = new Date(dateStr.replace(' ', 'T'));
    return isNaN(eventDate.getTime()) ? tsMillis(expense.createdAt) : eventDate.getTime();
  }
  return tsMillis(expense.createdAt);
}

function compareExpensesNewestFirst(a, b) {
  const eventDiff = expenseEventTimestamp(b) - expenseEventTimestamp(a);
  if (eventDiff !== 0) return eventDiff;
  const createdDiff = tsMillis(b.createdAt) - tsMillis(a.createdAt);
  if (createdDiff !== 0) return createdDiff;
  return String(b.id || '').localeCompare(String(a.id || ''));
}

function groupByMonth(expenses) {
  const map = {};
  (expenses || []).forEach(exp => {
    const key = monthKeyFromDate(exp.date);
    (map[key] = map[key] || []).push(exp);
  });
  return map;
}

function archivedExpensesFromCache() {
  return Object.values(archiveBucketsCache).flatMap(bucket => bucket.expenses || []);
}

function findArchiveBucketForExpense(id, buckets = archiveBucketsCache) {
  return Object.entries(buckets).find(([, bucket]) =>
    (bucket.expenses || []).some(expense => expense.id === id)
  ) || null;
}

function archiveYearForExpense(expense, fallbackMs = Date.now()) {
  const createdAt = tsMillis(expense.createdAt) || fallbackMs;
  return new Date(createdAt).getUTCFullYear();
}

function estimateArchiveDocumentBytes(year, chunk, expenses) {
  const json = JSON.stringify({ year, chunk, expenses }, (_key, value) =>
    value && typeof value.toMillis === 'function' ? value.toMillis() : value
  );
  return new TextEncoder().encode(json).length;
}

function buildArchiveBucketPlan(expenses, existingBuckets = {}) {
  const buckets = new Map(Object.entries(existingBuckets).map(([id, bucket]) => [
    id,
    {
      year: Number(bucket.year),
      chunk: Number(bucket.chunk),
      expenses: [...(bucket.expenses || [])]
    }
  ]));
  const changed = new Set();
  const orderedExpenses = [...expenses].sort((a, b) =>
    tsMillis(a.createdAt) - tsMillis(b.createdAt)
  );

  for (const expense of orderedExpenses) {
    const year = archiveYearForExpense(expense);
    const yearChunks = Array.from(buckets.entries())
      .filter(([, bucket]) => bucket.year === year)
      .sort((a, b) => a[1].chunk - b[1].chunk);
    const existingTarget = yearChunks.find(([, bucket]) =>
      bucket.expenses.some(item => item.id === expense.id)
    );
    let target = existingTarget || yearChunks[yearChunks.length - 1] || [
      `${year}_1`,
      { year, chunk: 1, expenses: [] }
    ];
    let [id, bucket] = target;
    const existingIndex = bucket.expenses.findIndex(item => item.id === expense.id);
    const candidateExpenses = [...bucket.expenses];
    if (existingIndex >= 0) candidateExpenses[existingIndex] = expense;
    else candidateExpenses.push(expense);

    if (estimateArchiveDocumentBytes(year, bucket.chunk, candidateExpenses) > ARCHIVE_DOCUMENT_MAX_BYTES) {
      const nextChunk = (yearChunks.at(-1)?.[1].chunk || 0) + 1;
      id = `${year}_${nextChunk}`;
      bucket = { year, chunk: nextChunk, expenses: [] };
      target = [id, bucket];
      if (estimateArchiveDocumentBytes(year, nextChunk, [expense]) > ARCHIVE_DOCUMENT_MAX_BYTES) {
        throw errWithCode('archive-expense-too-large');
      }
      bucket.expenses.push(expense);
    } else {
      bucket.expenses = candidateExpenses;
    }
    buckets.set(...target);
    changed.add(id);
  }

  return Array.from(changed, id => ({ id, ...buckets.get(id) }));
}

// Flatten month map -> sorted list (newest first); de-duplicates by id (newest edit wins).
// mode 'active' hides soft-deleted expenses, mode 'deleted' returns only those.
function assembleExpenses(map, mode = 'active') {
  if (!map) map = monthsCache;
  const useLegacy = Boolean(legacyExpenses) && map === monthsCache;
  const lists = useLegacy ? [legacyExpenses] : Object.values(map);
  const byId = new Map();
  const stamp = x => tsMillis(x.updatedAt) || tsMillis(x.createdAt);
  lists.forEach(list => (list || []).forEach(e => {
    const prev = byId.get(e.id);
    if (!prev || stamp(e) >= stamp(prev)) byId.set(e.id, e);
  }));
  return Array.from(byId.values())
    .filter(e => mode === 'deleted' ? Boolean(e.deleted) : !e.deleted)
    .sort(compareExpensesNewestFirst);
}

function pruneEmptyMonths(map) {
  Object.keys(map).forEach(k => { if (!map[k] || !map[k].length) delete map[k]; });
}

function applyChangeToMonthMap(map, change) {
  const id = change.type === 'delete' ? change.id : change.expense.id;
  Object.keys(map).forEach(k => { map[k] = (map[k] || []).filter(e => e.id !== id); });
  if (change.type === 'upsert') {
    const key = monthKeyFromDate(change.expense.date);
    (map[key] = map[key] || []).push(change.expense);
  }
}

function pendingChangesPrefix(code) {
  return `splitmate_pending_${code}_`;
}

function readPendingChanges(code) {
  const prefix = pendingChangesPrefix(code);
  const changes = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(prefix)) continue;
      const change = JSON.parse(localStorage.getItem(key));
      if (!change || typeof change.id !== 'string' || !change.expense || !change.expense.id) {
        throw new Error(`Invalid pending change stored at ${key}`);
      }
      changes.push(change);
    }
    pendingStorageErrorShown = false;
    return changes.sort((a, b) => a.queuedAt - b.queuedAt || a.id.localeCompare(b.id));
  } catch (err) {
    console.error("Could not read pending changes:", err);
    if (!pendingStorageErrorShown) showToast(t('pendingQueueReadFailed'), "⚠️");
    pendingStorageErrorShown = true;
    return null;
  }
}

function writePendingChange(code, change) {
  try {
    localStorage.setItem(
      `${pendingChangesPrefix(code)}${change.id}`,
      JSON.stringify(change)
    );
    pendingStorageErrorShown = false;
    updatePendingSyncButton();
    return true;
  } catch (err) {
    console.error("Could not store pending change:", err);
    showToast(t('pendingQueueWriteFailed'), "⚠️");
    return false;
  }
}

function removePendingChange(code, changeId) {
  try {
    localStorage.removeItem(`${pendingChangesPrefix(code)}${changeId}`);
    return true;
  } catch (err) {
    console.error("Could not remove pending change:", err);
    showToast(t('pendingQueueWriteFailed'), "⚠️");
    return false;
  }
}

function cloneExpense(expense) {
  return expense == null ? null : JSON.parse(JSON.stringify(expense));
}

function canonicalExpenseValue(value) {
  if (value == null || typeof value !== 'object') return value;
  if (typeof value.toMillis === 'function') return { __timestamp: value.toMillis() };
  if (value.nanoseconds !== undefined && Number.isFinite(Number(value.seconds))) {
    return {
      __timestamp: Number(value.seconds) * 1000 + Number(value.nanoseconds || 0) / 1000000
    };
  }
  if (value._nanoseconds !== undefined && Number.isFinite(Number(value._seconds))) {
    return {
      __timestamp: Number(value._seconds) * 1000 + Number(value._nanoseconds || 0) / 1000000
    };
  }
  if (Array.isArray(value)) return value.map(canonicalExpenseValue);
  return Object.keys(value).sort().reduce((result, key) => {
    result[key] = canonicalExpenseValue(value[key]);
    return result;
  }, {});
}

function expensesMatch(a, b) {
  if (a == null || b == null) return a == null && b == null;
  return JSON.stringify(canonicalExpenseValue(a)) === JSON.stringify(canonicalExpenseValue(b));
}

function visibleMonthMap(code) {
  const isCurrentV3Room = roomMeta && roomMeta.code === code && roomMeta.schemaVersion === 3;
  const base = isCurrentV3Room
    ? groupByMonth([...Object.values(activeExpensesCache), ...archivedExpensesFromCache()])
    : legacyExpenses && roomMeta && roomMeta.code === code
      ? groupByMonth(legacyExpenses)
      : monthsCache;
  const map = {};
  Object.entries(base || {}).forEach(([key, expenses]) => { map[key] = [...expenses]; });
  const pending = readPendingChanges(code) || [];
  pending.forEach(change => applyChangeToMonthMap(map, {
    type: 'upsert',
    expense: change.expense
  }));
  pruneEmptyMonths(map);
  return map;
}

function queueExpenseChange(code, expense, action, before) {
  const id = `op_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  const queued = {
    id,
    action,
    before: cloneExpense(before),
    expense: cloneExpense(expense),
    actorUid: currentUser && currentUser.uid,
    actorUsername: currentUser && currentUser.username,
    queuedAt: Date.now()
  };
  if (!writePendingChange(code, queued)) return false;
  rebuildCurrentRoom();
  return 'queued';
}

function setCloudOnline(online) {
  cloudOnline = Boolean(online && cloudReady && navigator.onLine);
  updateCloudBadge();
  updatePendingSyncButton();
}

function updatePendingSyncButton() {
  const button = document.getElementById('syncPendingChangesBtn');
  if (!button) return;
  if (!currentRoom) {
    button.disabled = true;
    return;
  }

  const pending = readPendingChanges(currentRoom.code);
  const isOnline = Boolean(cloudReady && cloudOnline && navigator.onLine);
  if (pending === null) {
    button.textContent = t('syncButtonQueueError');
    button.disabled = true;
  } else if (pendingConflict) {
    button.textContent = t('syncButtonConflict');
    button.disabled = true;
  } else if (pendingSyncInProgress) {
    button.textContent = t('syncButtonSyncing');
    button.disabled = true;
  } else if (!pending.length) {
    button.textContent = isOnline ? t('syncButtonSynced') : t('syncButtonOffline');
    button.disabled = true;
  } else if (!isOnline) {
    button.textContent = t('syncButtonPendingOffline', { count: pending.length });
    button.disabled = true;
  } else if (!currentUser) {
    button.textContent = t('syncButtonSignIn', { count: pending.length });
    button.disabled = true;
  } else {
    button.textContent = t('syncButtonReady', { count: pending.length });
    button.disabled = false;
  }
}

window.addEventListener('offline', () => {
  roomSnapshotServerAvailable = false;
  monthsSnapshotServerAvailable = false;
  archivesSnapshotServerAvailable = false;
  setCloudOnline(false);
});

window.addEventListener('online', () => {
  if (currentRoom && cloudReady && db) {
    getDocFromServer(doc(db, 'splitmate_rooms', currentRoom.code))
      .then(() => {
        roomSnapshotServerAvailable = true;
        setCloudOnline(true);
      })
      .catch(err => {
        console.warn("Cloud reconnect check failed:", err);
        roomSnapshotServerAvailable = false;
        monthsSnapshotServerAvailable = false;
        archivesSnapshotServerAvailable = false;
        setCloudOnline(false);
      });
  } else {
    setCloudOnline(false);
  }
});

window.addEventListener('storage', event => {
  if (!currentRoom || !event.key
    || !event.key.startsWith(pendingChangesPrefix(currentRoom.code))) return;
  rebuildCurrentRoom();
});

function findMonthKeyOfExpense(id) {
  const activeExpense = activeExpensesCache[id];
  if (activeExpense) return monthKeyFromDate(activeExpense.date);
  const archived = findArchiveBucketForExpense(id);
  if (archived) {
    const expense = archived[1].expenses.find(item => item.id === id);
    return monthKeyFromDate(expense.date);
  }
  for (const [key, list] of Object.entries(monthsCache)) {
    if ((list || []).some(e => e.id === id)) return key;
  }
  return null;
}

// Rebuild the flat currentRoom object from meta + months, then re-render
function rebuildCurrentRoom() {
  if (!roomMeta) return;
  const visible = visibleMonthMap(roomMeta.code);
  currentRoom = {
    ...roomMeta,
    managers: normalizeManagers(roomMeta),
    inactiveMembers: normalizeInactiveMembers(roomMeta),
    expenses: assembleExpenses(visible),
    deletedExpenses: assembleExpenses(visible, 'deleted'),
    _legacy: Boolean(legacyExpenses)
  };
  saveRoomToLocalCache({
    ...currentRoom,
    _activeExpenses: Object.values(activeExpensesCache),
    _archiveBuckets: archiveBucketsCache
  });
  renderDashboard();
  updatePendingSyncButton();
  const manageModal = document.getElementById('groupManageModal');
  if (manageModal && !manageModal.classList.contains('hidden')) {
    if (!isGroupManager(currentRoom)) {
      closeGroupManageModal();
    } else {
      renderGroupManagersModal();
    }
  }
}

// One-time conversion of a pre-v2 group (expenses inside the room doc) to month docs
async function migrateLegacyRoom(code) {
  const roomRef = doc(db, 'splitmate_rooms', code);
  return await runTransaction(db, async (tx) => {
    const snap = await tx.get(roomRef);
    if (!snap.exists()) return null;
    const data = snap.data();
    if (!Array.isArray(data.expenses)) return null;
    const { expenses, ...meta } = data;
    const groups = groupByMonth(expenses);
    Object.entries(groups).forEach(([key, list]) => {
      tx.set(doc(db, 'splitmate_rooms', code, 'months', key), {
        month: key,
        expenses: list,
        updatedAt: serverTimestamp()
      });
    });
    tx.set(roomRef, {
      ...meta,
      schemaVersion: 2,
      updatedAt: serverTimestamp()
    });
    return groups;
  });
}

async function ensureMigrated() {
  if (!currentRoom || !currentRoom._legacy) return true;
  if (!(cloudReady && db)) return true;
  try {
    const groups = await migrateLegacyRoom(currentRoom.code);
    if (groups) {
      monthsCache = groups;
      legacyExpenses = null;
      rebuildCurrentRoom();
    }
    return true;
  } catch (err) {
    console.error("Migration failed:", err);
    showToast(t('toastCloudSaveFailed'), "⚠️");
    return false;
  }
}

// Create a new group; expenses are stored as individual documents.
async function persistRoomMeta(roomData) {
  const { expenses, deletedExpenses, _legacy, ...meta } = roomData;
  const normalized = {
    ...meta,
    createdBy: meta.createdBy || null,
    managers: normalizeManagers(meta),
    inactiveMembers: normalizeInactiveMembers(meta),
    currencyMode: meta.currencyMode === 'separate' ? 'separate' : 'base',
    expenseEditWindowMinutes: expenseEditWindowMinutes(meta),
    schemaVersion: 3
  };
  saveRoomToLocalCache({
    ...normalized,
    expenses: expenses || [],
    deletedExpenses: deletedExpenses || [],
    _activeExpenses: [],
    _archiveBuckets: {}
  });
  if (cloudReady && db) {
    try {
      await setDoc(doc(db, 'splitmate_rooms', normalized.code), {
        ...normalized,
        updatedAt: serverTimestamp()
      });
    } catch (err) {
      console.error("Cloud save failed:", err);
      showToast(t('toastCloudSaveFailed'), "⚠️");
      return false;
    }
  }
  return true;
}

// Imports are immutable archives from the outset; only managers/admins can change them.
async function replaceRoomFromBackup(room, historyEntries = []) {
  if (!canImportRoomBackup()) {
    showToast(t('toastImportAdminRequired'), "🔒");
    return false;
  }
  const { expenses, deletedExpenses, _legacy, _activeExpenses, _archiveBuckets, ...meta } = room;
  meta.expenseEditWindowMinutes = expenseEditWindowMinutes(meta);
  room.expenseEditWindowMinutes = meta.expenseEditWindowMinutes;
  const importedAt = Date.now();
  const importedExpenses = [...(expenses || []), ...(deletedExpenses || [])].map(expense => {
    const createdAt = tsMillis(expense.createdAt) || importedAt;
    return {
      ...expense,
      id: String(expense.id || `exp_${createdAt}_${Math.random().toString(36).slice(2, 8)}`),
      createdAt: Timestamp.fromMillis(createdAt)
    };
  });
  const archivePlan = buildArchiveBucketPlan(importedExpenses);
  room.schemaVersion = 3;
  room.expenses = importedExpenses;
  room.deletedExpenses = [];
  room._activeExpenses = [];
  room._archiveBuckets = Object.fromEntries(archivePlan.map(bucket => [
    bucket.id,
    { year: bucket.year, chunk: bucket.chunk, expenses: bucket.expenses }
  ]));
  if (!(cloudReady && db) && historyEntries.some(item => item.entries.length)) {
    showToast(t('historyOffline'), "⚠️");
    return false;
  }
  saveRoomToLocalCache(room);
  if (!(cloudReady && db)) return true;
  try {
    const roomPath = ['splitmate_rooms', room.code];
    const [existingMonths, existingActive, existingArchives] = await Promise.all([
      getDocs(collection(db, ...roomPath, 'months')),
      getDocs(collection(db, ...roomPath, 'active_expenses')),
      getDocs(collection(db, ...roomPath, 'expense_archives'))
    ]);
    const writes = [];
    const roomRef = doc(db, ...roomPath);
    writes.push(batch => batch.set(roomRef, {
      ...meta,
      managers: normalizeManagers(meta),
      inactiveMembers: normalizeInactiveMembers(meta),
      schemaVersion: 3,
      lastBackupImportAt: serverTimestamp(),
      updatedAt: serverTimestamp()
    }));
    archivePlan.forEach(bucket => {
      bucket.expenses.forEach(expense => {
        const markerRef = doc(db, ...roomPath, 'archived_expense_ids', expense.id);
        writes.push(batch => batch.set(markerRef, { archiveId: bucket.id }));
      });
    });
    [existingMonths, existingActive, existingArchives].forEach(snapshot => {
      snapshot.forEach(d => writes.push(batch => batch.delete(d.ref)));
    });
    archivePlan.forEach(bucket => {
      const archiveRef = doc(db, ...roomPath, 'expense_archives', bucket.id);
      writes.push(batch => batch.set(archiveRef, {
        year: bucket.year,
        chunk: bucket.chunk,
        expenses: bucket.expenses,
        updatedAt: serverTimestamp()
      }));
    });
    historyEntries.forEach(({ expenseId, entries }) => {
      entries.forEach(entry => {
        const entryRef = doc(db, ...roomPath, 'history', expenseId, 'entries', entry.id);
        writes.push(batch => batch.set(entryRef, {
          expenseId,
          action: entry.action,
          actor: currentUser.username,
          title: entry.title,
          involvedMembers: entry.involvedMembers,
          changes: entry.changes,
          snapshot: entry.snapshot,
          at: serverTimestamp()
        }));
      });
    });
    for (let i = 0; i < writes.length; i += 450) {
      const batch = writeBatch(db);
      writes.slice(i, i + 450).forEach(write => write(batch));
      await batch.commit();
    }
    return true;
  } catch (err) {
    console.error("Cloud import failed:", err);
    showToast(t('toastCloudSaveFailed'), "⚠️");
    return false;
  }
}

// Small meta changes (members / managers). cloudPatch may use arrayUnion/arrayRemove.
async function updateRoomMeta(cloudPatch, mutateMeta) {
  if (!currentRoom || !roomMeta) return false;
  if (!cloudReady || !db || !cloudOnline) {
    showToast(t('memberManagementCloudRequired'), "⚠️");
    return false;
  }
  try {
    await updateDoc(doc(db, 'splitmate_rooms', currentRoom.code), {
      ...cloudPatch,
      updatedAt: serverTimestamp()
    });
  } catch (err) {
    console.error("Cloud update failed:", err);
    showToast(t('toastCloudSaveFailed'), "⚠️");
    return false;
  }
  mutateMeta(roomMeta);
  rebuildCurrentRoom();
  return true;
}

function errWithCode(code) {
  const e = new Error(code);
  e.code = code;
  return e;
}

function findExpenseInMap(map, id) {
  for (const list of Object.values(map)) {
    const hit = (list || []).find(e => e.id === id);
    if (hit) return hit;
  }
  return null;
}

// Who may edit or delete an expense: site admin, group manager, or the person who created it
function canModifyExpense(exp, user = currentUser) {
  if (!user || !exp) return false;
  if (isGroupManager(currentRoom, user)) return true;
  if (currentRoom && currentRoom.schemaVersion === 3) {
    if (findArchiveBucketForExpense(exp.id)) return false;
    const createdAt = tsMillis(exp.createdAt);
    if (!createdAt || Date.now() >= createdAt + expenseEditWindowMs(currentRoom)) return false;
    if (exp.isSettlement && exp.settlementStatus === 'pending') {
      const receiver = Object.keys(exp.originalSplits && Object.keys(exp.originalSplits).length
        ? exp.originalSplits
        : exp.splits || {})[0];
      if (receiver && String(receiver).toLowerCase() === String(user.username).toLowerCase()) return true;
    }
    const creator = String(exp.createdBy || '').trim().toLowerCase();
    return creator !== '' && creator === String(user.username).trim().toLowerCase();
  }
  return false;
}

// --- Expense history (audit log) ---
function expenseAmountLabel(e, roomCurrency) {
  const orig = e.originalAmount !== undefined ? e.originalAmount : e.amount;
  const cur = e.originalCurrency || roomCurrency;
  let label = `${Number(orig || 0).toFixed(2)} ${cur}`;
  if (cur !== roomCurrency) label += ` (${Number(e.amount || 0).toFixed(2)} ${roomCurrency})`;
  return label;
}

function expenseSplitsLabel(e) {
  const src = (e.originalSplits && Object.keys(e.originalSplits).length) ? e.originalSplits : (e.splits || {});
  return Object.entries(src).map(([m, v]) => `${m} ${Number(v || 0).toFixed(2)}`).join(', ');
}

function diffExpenses(before, after) {
  const room = currentRoom ? currentRoom.currency : '';
  const rows = [
    ['title', before.title, after.title],
    ['amount', expenseAmountLabel(before, room), expenseAmountLabel(after, room)],
    ['date', before.date, after.date],
    ['paidBy', before.paidBy, after.paidBy],
    ['category', before.category, after.category],
    ['splitMode', before.splitMode, after.splitMode],
    ['splits', expenseSplitsLabel(before), expenseSplitsLabel(after)]
  ];
  return rows
    .filter(([, a, b]) => String(a ?? '') !== String(b ?? ''))
    .map(([field, a, b]) => ({ field, from: String(a ?? ''), to: String(b ?? '') }));
}

function buildHistoryEntry(action, before, after) {
  const involvedMembers = new Set();
  [before, after].filter(Boolean).forEach(expense => {
    if (expense.paidBy) involvedMembers.add(expense.paidBy);
    Object.keys(expense.splits || {}).forEach(member => involvedMembers.add(member));
  });
  return {
    expenseId: after.id,
    action,
    actor: currentUser ? currentUser.username : '',
    title: String(after.title || ''),
    involvedMembers: Array.from(involvedMembers),
    changes: (action === 'edited' && before) ? diffExpenses(before, after) : [],
    snapshot: after
  };
}

async function commitExpenseDocumentChange(code, change, historyEntry = null, expectedBefore = undefined) {
  const expenseId = change.type === 'delete' ? change.id : change.expense.id;
  const activeRef = doc(db, 'splitmate_rooms', code, 'active_expenses', expenseId);
  const archiveEntry = findArchiveBucketForExpense(expenseId);
  const archiveRef = archiveEntry
    ? doc(db, 'splitmate_rooms', code, 'expense_archives', archiveEntry[0])
    : null;

  const result = await runTransaction(db, async tx => {
    const activeSnap = await tx.get(activeRef);
    const archiveSnap = archiveRef ? await tx.get(archiveRef) : null;
    const archiveData = archiveSnap && archiveSnap.exists() ? archiveSnap.data() : null;
    const archiveExpense = archiveData
      ? (archiveData.expenses || []).find(expense => expense.id === expenseId)
      : null;
    const existing = activeSnap.exists() ? activeSnap.data() : archiveExpense;
    const isArchived = !activeSnap.exists() && Boolean(archiveExpense);

    if (expectedBefore !== undefined && !expensesMatch(existing, expectedBefore)) {
      if (expensesMatch(existing, change.expense)) return { alreadyApplied: true };
      const conflict = errWithCode('conflict');
      conflict.serverExpense = cloneExpense(existing);
      conflict.serverArchiveBucketId = isArchived ? archiveEntry[0] : null;
      throw conflict;
    }
    if (existing && !canModifyExpense(existing)) throw errWithCode('forbidden');
    if (existing && existing.deleted) throw errWithCode('gone');

    if (change.type === 'upsert' && change.expense.isSettlement && !change.expense.deleted) {
      const roomRef = doc(db, 'splitmate_rooms', code);
      const [roomSnap, activeExpensesSnap, archiveBucketsSnap] = await Promise.all([
        tx.get(roomRef),
        tx.get(collection(db, 'splitmate_rooms', code, 'active_expenses')),
        tx.get(collection(db, 'splitmate_rooms', code, 'expense_archives'))
      ]);
      if (!roomSnap.exists()) throw errWithCode('settlement-limit');
      const freshExpenses = activeExpensesSnap.docs.map(snapshot => snapshot.data());
      archiveBucketsSnap.forEach(snapshot => {
        freshExpenses.push(...(snapshot.data().expenses || []));
      });
      const freshRoom = {
        ...roomSnap.data(),
        members: roomSnap.data().members || [],
        expenses: freshExpenses
      };
      const payment = expenseValuesForBalance(change.expense, freshRoom);
      const paymentStatus = change.expense.settlementStatus === 'pending' ? 'pending' : 'confirmed';
      const existingPending = freshExpenses.some(exp =>
        exp.id === change.expense.id && exp.settlementStatus === 'pending'
      );
      const creditor = Object.keys(payment.splits)[0];
      if (paymentStatus === 'pending') {
        const availableTransfer = computeBalancesAndDebts(freshRoom).settlements.find(item =>
          item.from === change.expense.paidBy
          && item.to === creditor
          && item.currency === payment.currency
        );
        if (!creditor || !availableTransfer || payment.amount > availableTransfer.amount + 0.001) {
          throw errWithCode('settlement-limit');
        }
      } else if (paymentStatus === 'confirmed' && !existingPending) {
        const availableTransfer = computeBalancesAndDebts({
          ...freshRoom,
          expenses: freshExpenses.filter(exp => exp.id !== change.expense.id)
        }).settlements.find(item =>
          item.from === change.expense.paidBy
          && item.to === creditor
          && item.currency === payment.currency
        );
        if (!creditor || !availableTransfer || payment.amount > availableTransfer.amount + 0.001) {
          throw errWithCode('settlement-limit');
        }
      }
    }

    const savedExpense = {
      ...change.expense,
      id: expenseId,
      createdBy: existing ? existing.createdBy : currentUser.username,
      createdAt: existing ? existing.createdAt : serverTimestamp(),
      updatedBy: existing ? currentUser.username : null,
      updatedAt: existing ? serverTimestamp() : null
    };
    if (isArchived && archiveData && archiveRef) {
      const expenses = (archiveData.expenses || []).map(expense =>
        expense.id === expenseId ? savedExpense : expense
      );
      tx.set(archiveRef, { ...archiveData, expenses, updatedAt: serverTimestamp() });
    } else {
      tx.set(activeRef, savedExpense);
    }
    if (historyEntry) {
      tx.set(doc(collection(db, 'splitmate_rooms', code, 'history', expenseId, 'entries')), {
        ...historyEntry,
        at: serverTimestamp()
      });
    }
    return { alreadyApplied: false, savedExpense, archiveData, isArchived };
  });

  if (result.alreadyApplied) return result;
  const cachedExpense = {
    ...change.expense,
    createdBy: result.savedExpense.createdBy,
    createdAt: tsMillis(result.savedExpense.createdAt) || Date.now(),
    updatedBy: result.savedExpense.updatedBy || null,
    updatedAt: result.savedExpense.updatedAt ? Date.now() : null
  };
  if (result.isArchived && archiveEntry && result.archiveData) {
    archiveBucketsCache[archiveEntry[0]] = {
      ...result.archiveData,
      expenses: (result.archiveData.expenses || []).map(expense =>
        expense.id === expenseId ? cachedExpense : expense
      )
    };
  } else {
    activeExpensesCache[expenseId] = cachedExpense;
  }
  if (currentRoom && currentRoom.code === code) rebuildCurrentRoom();
  return result;
}

// Transactional write and history update for a single expense document.
async function commitMonthChange(code, keys, change, historyEntry = null, expectedBefore = undefined) {
  if (roomMeta && roomMeta.code === code && roomMeta.schemaVersion === 3) {
    return commitExpenseDocumentChange(code, change, historyEntry, expectedBefore);
  }
  const uniqueKeys = Array.from(new Set(keys.filter(Boolean)));
  const refFor = (k) => doc(db, 'splitmate_rooms', code, 'months', k);
  const result = await runTransaction(db, async (tx) => {
    const allKeys = Array.from(new Set([
      ...uniqueKeys,
      ...Object.keys(monthsCache || {})
    ].filter(Boolean)));
    const snaps = await Promise.all(allKeys.map(k => tx.get(refFor(k))));
    const map = {};
    uniqueKeys.forEach((k, i) => {
      map[k] = snaps[i].exists() ? [...(snaps[i].data().expenses || [])] : [];
    });
    const id = change.type === 'delete' ? change.id : change.expense.id;
    const existing = findExpenseInMap(map, id);
    if (expectedBefore !== undefined && !expensesMatch(existing, expectedBefore)) {
      if (expensesMatch(existing, change.expense)) {
        return { map, alreadyApplied: true };
      }
      const conflict = errWithCode('conflict');
      conflict.serverExpense = cloneExpense(existing);
      conflict.serverMonths = {};
      allKeys.forEach((key, index) => {
        conflict.serverMonths[key] = snaps[index].exists()
          ? [...(snaps[index].data().expenses || [])]
          : null;
      });
      throw conflict;
    }
    if (change.type === 'upsert' && change.expense.isSettlement && !change.expense.deleted) {
      const roomSnap = await tx.get(doc(db, 'splitmate_rooms', code));
      if (!roomSnap.exists()) throw errWithCode('settlement-limit');
      const freshMonthMap = {};
      allKeys.forEach((key, index) => {
        if (snaps[index].exists()) {
          freshMonthMap[key] = [...(snaps[index].data().expenses || [])];
        }
      });
      const freshRoom = {
        ...roomSnap.data(),
        members: roomSnap.data().members || [],
        expenses: assembleExpenses(freshMonthMap)
      };
      const payment = expenseValuesForBalance(change.expense, freshRoom);
      const paymentStatus = change.expense.settlementStatus === 'pending' ? 'pending' : 'confirmed';
      const existingPending = assembleExpenses(freshMonthMap).some(exp =>
        exp.id === change.expense.id && exp.settlementStatus === 'pending'
      );
      if (paymentStatus === 'pending') {
        freshRoom.expenses = assembleExpenses(freshMonthMap);
      } else {
        freshMonthMap[monthKeyFromDate(change.expense.date)] =
          (freshMonthMap[monthKeyFromDate(change.expense.date)] || [])
            .map(exp => exp.id === change.expense.id ? change.expense : exp);
        freshRoom.expenses = assembleExpenses(freshMonthMap);
      }
      const creditor = Object.keys(payment.splits)[0];
      if (paymentStatus === 'pending') {
        const availableTransfer = computeBalancesAndDebts({
          ...freshRoom,
          expenses: assembleExpenses(freshMonthMap)
        }).settlements.find(item =>
          item.from === change.expense.paidBy
          && item.to === creditor
          && item.currency === payment.currency
        );
        if (!creditor || !availableTransfer || payment.amount > availableTransfer.amount + 0.001) {
          throw errWithCode('settlement-limit');
        }
      } else if (paymentStatus === 'confirmed' && !existingPending) {
        const availableTransfer = computeBalancesAndDebts({
          ...freshRoom,
          expenses: (freshRoom.expenses || []).filter(exp => exp.id !== change.expense.id)
        }).settlements.find(item =>
          item.from === change.expense.paidBy
          && item.to === creditor
          && item.currency === payment.currency
        );
        if (!creditor || !availableTransfer || payment.amount > availableTransfer.amount + 0.001) {
          throw errWithCode('settlement-limit');
        }
      }
    }
    if (existing) {
      if (!canModifyExpense(existing)) throw errWithCode('forbidden');
      if (existing.deleted) throw errWithCode('gone');
    }
    applyChangeToMonthMap(map, change);
    uniqueKeys.forEach(k => {
      if (map[k].length) {
        tx.set(refFor(k), { month: k, expenses: map[k], updatedAt: serverTimestamp() });
      } else {
        tx.delete(refFor(k));
      }
    });
    if (historyEntry) {
      tx.set(doc(collection(db, 'splitmate_rooms', code, 'history', id, 'entries')), {
        ...historyEntry,
        at: serverTimestamp()
      });
    }
    return { map, alreadyApplied: false };
  });
  if (currentRoom && currentRoom.code === code) {
    Object.entries(result.map).forEach(([k, list]) => {
      if (list.length) monthsCache[k] = list; else delete monthsCache[k];
    });
    rebuildCurrentRoom();
  }
  return result;
}

function isNetworkError(err) {
  const code = String(err && err.code || '').split('/').pop();
  return !navigator.onLine
    || ['unavailable', 'deadline-exceeded', 'network-request-failed'].includes(code);
}

function showPendingConflict(change, serverExpense) {
  pendingConflict = { change, serverExpense: cloneExpense(serverExpense) };
  const localVersion = document.getElementById('mergeConflictLocalVersion');
  const cloudVersion = document.getElementById('mergeConflictCloudVersion');
  localVersion.innerHTML = renderConflictExpense(change.expense);
  cloudVersion.innerHTML = renderConflictExpense(serverExpense, true);
  document.getElementById('mergeConflictModal').classList.remove('hidden');
  updatePendingSyncButton();
}

function renderConflictExpense(expense, showCloudEditor = false) {
  if (!expense) {
    return `<p class="text-sm text-slate-500 dark:text-slate-400">${t('mergeConflictMissing')}</p>`;
  }
  const roomCurrency = (currentRoom && currentRoom.currency) || expense.originalCurrency || '';
  const rows = [
    [t('descriptionLabel'), expense.title || ''],
    [t('amountLabel'), expenseAmountLabel(expense, roomCurrency)],
    [t('dateTimeLabel'), expense.date || ''],
    [t('paidByLabel'), expense.paidBy || ''],
    [t('categoryLabel'), getCategoryLabel(expense.category || '')],
    [t('splitMethodLabel'), expenseSplitsLabel(expense)]
  ];
  const details = `<dl class="space-y-1.5">${rows.map(([label, value]) => `
    <div class="grid grid-cols-[auto_1fr] gap-3 text-xs">
      <dt class="text-slate-500 dark:text-slate-400">${escapeHtml(label)}</dt>
      <dd class="text-right font-medium break-words">${escapeHtml(value)}</dd>
    </div>
  `).join('')}</dl>`;
  const updatedAt = tsMillis(expense.updatedAt);
  const editor = updatedAt
    ? expense.updatedBy
    : (expense.createdBy || expense.addedBy);
  const editedAt = updatedAt || tsMillis(expense.createdAt);
  const attribution = showCloudEditor
    ? `<div class="mt-3 pt-2 border-t border-indigo-200 dark:border-indigo-800 text-[11px] text-indigo-800 dark:text-indigo-200">
        ${escapeHtml(t('mergeConflictLastChangedBy', {
          user: editor || t('mergeConflictUnknownUser'),
          time: editedAt ? formatTimestamp(editedAt) : t('mergeConflictUnknownTime')
        }))}
      </div>`
    : '';
  return `${details}${attribution}`;
}

window.resolvePendingConflict = async function(choice) {
  if (!pendingConflict || !currentRoom) return;
  const { change, serverExpense } = pendingConflict;
  if (choice === 'later') {
    pendingConflict = null;
    document.getElementById('mergeConflictModal').classList.add('hidden');
    updatePendingSyncButton();
    return;
  }
  const pending = readPendingChanges(currentRoom.code);
  if (!pending) return;
  document.getElementById('mergeConflictModal').classList.add('hidden');
  pendingConflict = null;

  if (choice === 'local') {
    change.before = cloneExpense(serverExpense);
    if (change.action !== 'deleted') change.action = serverExpense ? 'edited' : 'created';
    if (!writePendingChange(currentRoom.code, change)) {
      showPendingConflict(change, serverExpense);
      return;
    }
    rebuildCurrentRoom();
    await window.syncPendingChanges();
    return;
  }

  const related = pending.filter(item => item.expense.id === change.expense.id);
  let removed = true;
  for (const item of related) {
    removed = removePendingChange(currentRoom.code, item.id) && removed;
  }
  if (!removed) {
    showPendingConflict(change, serverExpense);
    return;
  }
  rebuildCurrentRoom();
  showToast(t('mergeConflictKeptCloud'), "☁️");
  await window.syncPendingChanges();
};

window.syncPendingChanges = async function() {
  if (!currentRoom || pendingSyncInProgress || pendingConflict) return false;
  if (!requireSignedIn()) return false;
  if (!cloudReady || !db || !navigator.onLine) {
    setCloudOnline(false);
    return false;
  }

  const code = currentRoom.code;
  pendingSyncInProgress = true;
  updatePendingSyncButton();
  try {
    const roomSnap = await getDocFromServer(doc(db, 'splitmate_rooms', code));
    if (!roomSnap.exists()) {
      showToast(t('pendingRoomMissing'), "⚠️");
      return false;
    }
    roomSnapshotServerAvailable = true;
    setCloudOnline(true);
    if (!(await ensureMigrated())) return false;

    while (true) {
      const pending = readPendingChanges(code);
      if (!pending) return false;
      if (!pending.length) break;
      const change = pending[0];
      if (change.actorUid !== currentUser.uid) {
        showToast(t('syncDifferentAccount'), "🔒");
        return false;
      }
      const keys = [
        monthKeyFromDate(change.expense.date),
        change.before ? monthKeyFromDate(change.before.date) : null,
        findMonthKeyOfExpense(change.expense.id)
      ];
      try {
        await commitMonthChange(
          code,
          keys,
          { type: 'upsert', expense: change.expense },
          buildHistoryEntry(change.action, change.before, change.expense),
          change.before
        );
      } catch (err) {
        if (err && err.code === 'conflict') {
          if (roomMeta && roomMeta.schemaVersion === 3) {
            if (err.serverArchiveBucketId && archiveBucketsCache[err.serverArchiveBucketId]) {
              const bucket = archiveBucketsCache[err.serverArchiveBucketId];
              archiveBucketsCache[err.serverArchiveBucketId] = {
                ...bucket,
                expenses: (bucket.expenses || []).map(expense =>
                  expense.id === change.expense.id ? err.serverExpense : expense
                )
              };
            } else if (err.serverExpense) {
              activeExpensesCache[change.expense.id] = err.serverExpense;
            } else {
              delete activeExpensesCache[change.expense.id];
            }
          } else {
            Object.entries(err.serverMonths || {}).forEach(([key, expenses]) => {
              if (expenses && expenses.length) monthsCache[key] = expenses;
              else delete monthsCache[key];
            });
          }
          rebuildCurrentRoom();
          showPendingConflict(change, err.serverExpense);
          return false;
        }
        throw err;
      }
      if (!removePendingChange(code, change.id)) return false;
      rebuildCurrentRoom();
    }
    showToast(t('pendingSyncComplete'));
    return true;
  } catch (err) {
    console.error("Could not sync pending changes:", err);
    if (isNetworkError(err)) {
      roomSnapshotServerAvailable = false;
      monthsSnapshotServerAvailable = false;
      setCloudOnline(false);
      showToast(t('toastCloudSaveFailed'), "⚠️");
    } else {
      showToast(t('pendingSyncFailed'), "⚠️");
    }
    return false;
  } finally {
    pendingSyncInProgress = false;
    updatePendingSyncButton();
  }
};

function reportSaveError(err) {
  console.error("Saving expense failed:", err);
  if (err && (err.code === 'forbidden' || String(err.code || '').endsWith('permission-denied'))) {
    showToast(t('toastNotAllowedExpense'), "🔒");
  }
  else if (err && err.code === 'gone') showToast(t('toastExpenseGone'), "⚠️");
  else if (err && err.code === 'settlement-limit') showToast(t('settlementAmountLimitError'), "⚠️");
  else showToast(t('toastCloudSaveFailed'), "⚠️");
}

async function saveExpense(expense, { action = null, before = null } = {}) {
  if (!currentRoom) return false;
  const roomCode = currentRoom.code;
  if (!before) before = (currentRoom.expenses || []).find(e => e.id === expense.id) || null;
  if (!action) action = before ? 'edited' : 'created';
  if (before && !canModifyExpense(before)) {
    showToast(t('toastNotAllowedExpense'), "🔒");
    return false;
  }
  const change = { type: 'upsert', expense };
  const pending = readPendingChanges(roomCode);
  if (!pending) return false;
  if (cloudReady && db && cloudOnline && pending.length > 0) {
    const shouldSync = window.confirm(t('pendingChangesBeforeSave', { count: pending.length }));
    if (!shouldSync) return queueExpenseChange(roomCode, expense, action, before);
    const queued = queueExpenseChange(roomCode, expense, action, before);
    if (queued !== 'queued') return false;
    const synced = await window.syncPendingChanges();
    return synced ? true : 'queued';
  }
  if (!(cloudReady && db && cloudOnline && pending.length === 0)) {
    return queueExpenseChange(roomCode, expense, action, before);
  }
  if (!(await ensureMigrated())) return false;
  if (cloudReady && db) {
    try {
      await commitMonthChange(
        roomCode,
        [monthKeyFromDate(expense.date), findMonthKeyOfExpense(expense.id)],
        change,
        buildHistoryEntry(action, before, expense)
      );
      if (roomMeta && roomMeta.schemaVersion === 3) return true;
      try {
        const savedMonth = await getDocFromServer(doc(
          db,
          'splitmate_rooms',
          roomCode,
          'months',
          monthKeyFromDate(expense.date)
        ));
        const persisted = savedMonth.exists()
          && (savedMonth.data().expenses || []).some(item => item.id === expense.id);
        if (!persisted) {
          showToast(t('toastExpenseVerifyFailed'), "⚠️");
          return false;
        }
      } catch (verifyError) {
        console.error("Could not verify saved expense:", verifyError);
        if (isNetworkError(verifyError)) {
          roomSnapshotServerAvailable = false;
          monthsSnapshotServerAvailable = false;
          setCloudOnline(false);
          return queueExpenseChange(roomCode, expense, action, before);
        }
        showToast(t('toastExpenseVerifyFailed'), "⚠️");
        return false;
      }
      return true;
    } catch (err) {
      if (isNetworkError(err)) {
        roomSnapshotServerAvailable = false;
        monthsSnapshotServerAvailable = false;
        setCloudOnline(false);
        return queueExpenseChange(roomCode, expense, action, before);
      }
      reportSaveError(err);
      return false;
    }
  }
  return false;
}

// Soft delete: the expense stays in the database, flagged as deleted (not counted, not shown)
async function deleteExpenseFromRoom(id) {
  if (!currentRoom) return false;
  const existing = (currentRoom.expenses || []).find(e => e.id === id);
  if (!existing) return false;
  if (!canModifyExpense(existing)) {
    showToast(t('toastNotAllowedExpense'), "🔒");
    return false;
  }
  const nowMs = Date.now();
  const actor = currentUser ? currentUser.username : '';
  const softDeleted = {
    ...existing,
    deleted: true,
    deletedBy: actor,
    deletedAt: nowMs,
    updatedBy: actor,
    updatedAt: nowMs
  };
  return await saveExpense(softDeleted, { action: 'deleted', before: existing });
}

// --- Lazy-loaded history panel ---
function tsMillis(v) {
  if (!v) return 0;
  if (typeof v.toMillis === 'function') return v.toMillis();
  if (typeof v === 'object' && Number.isFinite(Number(v.seconds))) {
    return Number(v.seconds) * 1000 + Number(v.nanoseconds || 0) / 1000000;
  }
  if (typeof v === 'object' && Number.isFinite(Number(v._seconds))) {
    return Number(v._seconds) * 1000 + Number(v._nanoseconds || 0) / 1000000;
  }
  return Number(v) || 0;
}

function historyKeyOf(exp) {
  return String(tsMillis(exp.updatedAt) || tsMillis(exp.createdAt) || 0);
}

function renderHistoryInner(id) {
  const exp = currentRoom && (currentRoom.expenses || []).find(e => e.id === id);
  const c = historyCache[id];
  if (!exp || !c || c.key !== historyKeyOf(exp)) {
    return `<div class="text-xs text-slate-400">${t('historyLoading')}</div>`;
  }
  if (c.error) return `<div class="text-xs text-rose-500">${t('historyLoadError')}</div>`;
  const creatorName = exp.createdBy || exp.addedBy || '';
  const createdTimeStr = formatTimestamp(tsMillis(exp.createdAt));
  const editorName = exp.updatedBy || '';
  const editedTimeStr = formatTimestamp(tsMillis(exp.updatedAt));
  const auditParts = [];
  if (creatorName || createdTimeStr) {
    auditParts.push(t('createdMeta', {
      user: creatorName ? `<strong>${escapeHtml(creatorName)}</strong>` : '—',
      time: createdTimeStr || formatExpenseDate(exp.date)
    }));
  }
  if (tsMillis(exp.updatedAt) && (editorName || editedTimeStr)) {
    auditParts.push(t('editedMeta', {
      user: editorName ? `<strong>${escapeHtml(editorName)}</strong>` : '—',
      time: editedTimeStr
    }));
  }
  const auditHtml = auditParts.length
    ? `<div class="text-[11px] text-slate-400 dark:text-slate-500 mb-1 space-y-0.5">${auditParts.map(part => `<div>${part}</div>`).join('')}</div>`
    : '';
  if (!c.entries.length) {
    return auditHtml;
  }
  const labels = { created: 'histCreated', edited: 'histEdited', deleted: 'histDeleted' };
  return `<div class="space-y-1">${c.entries.map(en => {
    const when = formatTimestamp(tsMillis(en.at));
    const changes = (en.changes || []).map(ch => `
      <div class="text-[11px] text-slate-500 dark:text-slate-400 ml-3">
        • ${escapeHtml(t('histField_' + ch.field))}:
        <span class="line-through opacity-70">${escapeHtml(ch.from || '—')}</span>
        → <strong>${escapeHtml(ch.to || '—')}</strong>
      </div>`).join('');
    return `
      <div class="py-1.5 border-b border-slate-200/70 dark:border-slate-700/70 last:border-0">
        <div class="text-xs">
          <strong>${escapeHtml(en.actor || '—')}</strong> ${t(labels[en.action] || 'histEdited')}
          <span class="text-slate-400"> • ${escapeHtml(when)}</span>
        </div>
        ${changes}
      </div>`;
  }).join('')}</div>`;
}

function paintHistory(id) {
  const el = Array.from(document.querySelectorAll('[data-hist-id]')).find(x => x.dataset.histId === id);
  if (el) el.innerHTML = renderHistoryInner(id);
}

async function ensureHistoryLoaded(id) {
  const exp = currentRoom && (currentRoom.expenses || []).find(e => e.id === id);
  if (!exp) return;
  const key = historyKeyOf(exp);
  if (historyCache[id] && historyCache[id].key === key) return;
  if (historyLoading.has(id)) return;
  historyLoading.add(id);
  try {
    if (!(cloudReady && db)) {
      historyCache[id] = { key, entries: [] };
    } else {
      const snap = await getDocs(collection(db, 'splitmate_rooms', currentRoom.code, 'history', id, 'entries'));
      const entries = [];
      snap.forEach(d => entries.push({ id: d.id, ...d.data() }));
      entries.sort((a, b) => tsMillis(b.at) - tsMillis(a.at));
      historyCache[id] = { key, entries };
    }
  } catch (err) {
    console.warn("Could not load expense history:", err);
    historyCache[id] = { key, entries: [], error: true };
  } finally {
    historyLoading.delete(id);
  }
  paintHistory(id);
}

window.toggleExpenseHistory = function(id) {
  if (expandedHistory.has(id)) expandedHistory.delete(id);
  else expandedHistory.add(id);
  renderDashboard();
};

window.handleExpenseDateModeChange = function() {
  const mode = document.getElementById('expenseDateMode').value;
  document.getElementById('expenseRecentDaysControl').classList.toggle('hidden', mode !== 'recent');
  document.getElementById('expenseDateRangeControls').classList.toggle('hidden', mode !== 'range');
  renderDashboard();
};

window.toggleGroupSpendBreakdown = function() {
  const button = document.getElementById('groupSpendButton');
  const breakdown = document.getElementById('groupSpendBreakdown');
  const isOpen = button.getAttribute('aria-expanded') === 'true';
  button.setAttribute('aria-expanded', String(!isOpen));
  breakdown.classList.toggle('hidden', isOpen);
  document.getElementById('groupSpendBreakdownChevron').classList.toggle('rotate-180', !isOpen);
};

function getExpenseDateBounds(mode, daysValue, fromValue, toValue) {
  if (mode === 'range') {
    const fromDate = fromValue || '';
    const toDate = toValue || '';
    return { fromDate, toDate, valid: !fromDate || !toDate || fromDate <= toDate };
  }
  if (mode !== 'recent') return { fromDate: '', toDate: '', valid: true };

  const days = Number(daysValue);
  if (!Number.isInteger(days) || days < 1 || days > 365000) {
    return { fromDate: '', toDate: '', valid: false };
  }
  const toDate = new Date().toISOString().slice(0, 10);
  const from = new Date(`${toDate}T00:00:00.000Z`);
  from.setUTCDate(from.getUTCDate() - days + 1);
  return { fromDate: from.toISOString().slice(0, 10), toDate, valid: true };
}

let historyPageRequest = 0;
let historyPageEventsByExpense = new Map();
const expandedHistoryPageEntries = new Set();

function expenseInvolvesMember(expense, member) {
  return Boolean(expense && (
    expense.paidBy === member
    || Object.prototype.hasOwnProperty.call(expense.splits || {}, member)
  ));
}

function historyEntryInvolvesMember(entry, expense, member) {
  if (Array.isArray(entry.involvedMembers) && entry.involvedMembers.includes(member)) return true;
  if (expenseInvolvesMember(expense, member) || expenseInvolvesMember(entry.snapshot, member)) return true;
  if (entry.actor === member) return true;
  return (entry.changes || []).some(change => {
    if (change.field === 'paidBy') return change.from === member || change.to === member;
    if (change.field !== 'splits') return false;
    const escaped = member.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const memberAmount = new RegExp(`(?:^|, )${escaped} -?\\d+(?:\\.\\d+)?(?:,|$)`);
    return memberAmount.test(change.from || '') || memberAmount.test(change.to || '');
  });
}

function renderHistoryPageChanges(changes) {
  return (changes || []).map(change => `
    <div class="text-xs text-slate-500 dark:text-slate-400 mt-1">
      ${escapeHtml(t('histField_' + change.field))}:
      <span class="line-through opacity-70">${escapeHtml(change.from || '—')}</span>
      → <strong>${escapeHtml(change.to || '—')}</strong>
    </div>`).join('');
}

function renderHistoryExpenseSnapshot(expense) {
  if (!expense) return '';
  const roomCurrency = currentRoom?.currency || expense.originalCurrency || '';
  const details = [];
  if (expense.amount !== undefined || expense.originalAmount !== undefined) {
    details.push([t('amountLabel'), expenseAmountLabel(expense, roomCurrency)]);
  }
  if (expense.paidBy) details.push([t('paidByLabel'), expense.paidBy]);
  if (expense.date) details.push([t('dateLabel'), formatExpenseDate(expense.date)]);
  if (expense.category) details.push([t('categoryLabel'), getCategoryLabel(expense.category)]);
  const splits = expenseSplitsLabel(expense);
  if (splits) details.push([t('histField_splits'), splits]);
  if (!details.length) return '';
  return `<div class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 mt-2 text-xs">
    ${details.map(([label, value]) => `
      <span class="text-slate-400">${escapeHtml(label)}</span>
      <span class="text-slate-700 dark:text-slate-300">${escapeHtml(value)}</span>
    `).join('')}
  </div>`;
}

function renderRelatedExpenseHistory(events) {
  const labels = { created: 'histCreated', edited: 'histEdited', deleted: 'histDeleted' };
  return events.map(({ entry, expense }) => `
    <div class="p-3 rounded-lg bg-white/70 dark:bg-slate-900/50 border border-slate-200/70 dark:border-slate-700/70">
      <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
        <span><strong>${escapeHtml(entry.actor || '—')}</strong> ${t(labels[entry.action] || 'histEdited')}</span>
        <span>${escapeHtml(formatTimestamp(tsMillis(entry.at)))}</span>
      </div>
      ${renderHistoryExpenseSnapshot(entry.snapshot || expense)}
      ${renderHistoryPageChanges(entry.changes)}
    </div>`).join('');
}

function renderHistoryPageEvents(events, member) {
  const filtered = member
    ? events.filter(event => historyEntryInvolvesMember(event.entry, event.expense, member))
    : events;
  if (!filtered.length) {
    return `<div class="text-sm text-slate-400 py-8 text-center">${t('historyPageEmpty')}</div>`;
  }

  const labels = { created: 'histCreated', edited: 'histEdited', deleted: 'histDeleted' };
  return filtered.map(({ entry, expense }) => {
    const when = formatTimestamp(tsMillis(entry.at));
    const title = entry.snapshot?.title || expense.title || t('settlementPaymentTitle');
    const expandedKey = JSON.stringify([expense.id, entry.id]);
    const detailsOpen = expandedHistoryPageEntries.has(expandedKey);
    return `
      <article data-history-entry-card data-history-expense-id="${escapeHtml(expense.id)}"
        data-history-entry-id="${escapeHtml(entry.id)}"
        class="p-4 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200/70 dark:border-slate-700/70">
        <div class="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-1">
          <div class="min-w-0">
            <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
              <button type="button" onclick="window.openExpenseFromHistory(${jsArg(expense.id)})"
                class="font-semibold text-sm truncate text-left text-indigo-600 dark:text-indigo-400 hover:underline" title="${escapeHtml(t('openExpenseLink'))}">
                ${escapeHtml(title)}
              </button>
              <button type="button" data-history-entry-toggle
                onclick="window.toggleHistoryEntryDetails(${jsArg(expense.id)}, ${jsArg(entry.id)})"
                aria-expanded="${detailsOpen}" aria-label="${escapeHtml(t(detailsOpen ? 'hideRelatedExpenseHistory' : 'viewRelatedExpenseHistory'))}"
                title="${escapeHtml(t(detailsOpen ? 'hideRelatedExpenseHistory' : 'viewRelatedExpenseHistory'))}"
                class="text-xs font-semibold text-slate-500 hover:text-indigo-600 dark:text-slate-400 dark:hover:text-indigo-300 underline underline-offset-2">
                ${t(detailsOpen ? 'hideRelatedExpenseHistory' : 'viewRelatedExpenseHistory')}
              </button>
            </div>
            <div class="text-xs text-slate-500 dark:text-slate-400 mt-1">
              <strong>${escapeHtml(entry.actor || '—')}</strong>
              ${t(labels[entry.action] || 'histEdited')}
            </div>
          </div>
          <span class="text-xs text-slate-400 shrink-0">${escapeHtml(when)}</span>
        </div>
        ${renderHistoryPageChanges(entry.changes)}
        <div data-history-related-details class="${detailsOpen ? 'mt-4 pt-3 border-t border-slate-200 dark:border-slate-700 space-y-2' : 'hidden'}">
          ${detailsOpen ? `
            <h3 class="text-xs font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400">${t('relatedExpenseHistoryTitle')}</h3>
            ${renderRelatedExpenseHistory(historyPageEventsByExpense.get(expense.id) || [])}
          ` : ''}
        </div>
      </article>`;
  }).join('');
}

async function openHistoryPage(member = null) {
  if (!currentRoom) return;
  const roomCode = currentRoom.code;
  const expenses = [...(currentRoom.expenses || []), ...(currentRoom.deletedExpenses || [])];
  const requestId = ++historyPageRequest;
  historyPageEventsByExpense = new Map();
  expandedHistoryPageEntries.clear();
  document.getElementById('groupView').classList.add('hidden');
  document.getElementById('historyView').classList.remove('hidden');
  document.getElementById('historyPageTitle').textContent = member
    ? t('memberHistoryTitle', { member })
    : t('groupHistoryTitle');
  const content = document.getElementById('historyPageContent');
  content.innerHTML = `<div class="text-sm text-slate-400 py-8 text-center">${t('historyPageLoading')}</div>`;

  if (!(cloudReady && db)) {
    content.innerHTML = `<div class="text-sm text-slate-400 py-8 text-center">${t('historyOffline')}</div>`;
    return;
  }

  try {
    const uniqueExpenses = Array.from(new Map(expenses.map(expense => [expense.id, expense])).values());
    const events = [];
    for (let i = 0; i < uniqueExpenses.length; i += 10) {
      const batch = uniqueExpenses.slice(i, i + 10);
      const snapshots = await Promise.all(batch.map(expense =>
        getDocs(collection(db, 'splitmate_rooms', roomCode, 'history', expense.id, 'entries'))
      ));
      batch.forEach((expense, index) => {
        snapshots[index].forEach(snapshot => {
          events.push({ expense, entry: { id: snapshot.id, ...snapshot.data() } });
        });
      });
      if (requestId !== historyPageRequest) return;
    }
    events.sort((a, b) => tsMillis(b.entry.at) - tsMillis(a.entry.at));
    if (requestId === historyPageRequest) {
      historyPageEventsByExpense = new Map();
      events.forEach(event => {
        const expenseEvents = historyPageEventsByExpense.get(event.expense.id) || [];
        expenseEvents.push(event);
        historyPageEventsByExpense.set(event.expense.id, expenseEvents);
      });
      content.innerHTML = renderHistoryPageEvents(events, member);
    }
  } catch (err) {
    console.error("Could not load group history:", err);
    if (requestId === historyPageRequest) {
      content.innerHTML = `<div class="text-sm text-rose-500 py-8 text-center">${t('historyPageError')}</div>`;
    }
  }
}

window.openGroupHistory = function() {
  openHistoryPage();
};

window.closeHistoryPage = function() {
  historyPageRequest++;
  historyPageEventsByExpense = new Map();
  expandedHistoryPageEntries.clear();
  document.getElementById('historyView').classList.add('hidden');
  document.getElementById('groupView').classList.remove('hidden');
};

window.toggleHistoryEntryDetails = function(expenseId, entryId) {
  const card = Array.from(document.querySelectorAll('[data-history-entry-card]')).find(element =>
    element.dataset.historyExpenseId === expenseId
    && element.dataset.historyEntryId === entryId
  );
  if (!card) return;

  const key = JSON.stringify([expenseId, entryId]);
  const opening = !expandedHistoryPageEntries.has(key);
  if (opening) expandedHistoryPageEntries.add(key);
  else expandedHistoryPageEntries.delete(key);

  const toggle = card.querySelector('[data-history-entry-toggle]');
  const details = card.querySelector('[data-history-related-details]');
  const labelKey = opening ? 'hideRelatedExpenseHistory' : 'viewRelatedExpenseHistory';
  toggle.setAttribute('aria-expanded', String(opening));
  toggle.setAttribute('aria-label', t(labelKey));
  toggle.title = t(labelKey);
  toggle.textContent = t(labelKey);
  details.classList.toggle('hidden', !opening);
  details.classList.toggle('mt-4', opening);
  details.classList.toggle('pt-3', opening);
  details.classList.toggle('border-t', opening);
  details.classList.toggle('border-slate-200', opening);
  details.classList.toggle('dark:border-slate-700', opening);
  details.classList.toggle('space-y-2', opening);
  details.innerHTML = opening
    ? `<h3 class="text-xs font-bold uppercase tracking-wide text-slate-500 dark:text-slate-400">${t('relatedExpenseHistoryTitle')}</h3>
      ${renderRelatedExpenseHistory(historyPageEventsByExpense.get(expenseId) || [])}`
    : '';
};

window.openExpenseFromHistory = function(expenseId) {
  if (!currentRoom) return;
  const expense = (currentRoom.expenses || []).find(exp => exp.id === expenseId);
  closeHistoryPage();
  if (!expense) {
    showToast(t('toastExpenseGone'), "⚠️");
    return;
  }

  document.getElementById('expenseSearch').value = '';
  document.getElementById('categoryFilter').value = 'all';
  document.getElementById('expenseDateMode').value = 'all';
  document.getElementById('expenseDateFrom').value = '';
  document.getElementById('expenseDateTo').value = '';
  document.getElementById('expenseRecentDaysControl').classList.add('hidden');
  document.getElementById('expenseDateRangeControls').classList.add('hidden');
  lastExpenseFilterKey = JSON.stringify([
    currentRoom.code,
    '',
    'all',
    'all',
    document.getElementById('expenseRecentDays').value,
    '',
    ''
  ]);
  const expenseIndex = [...currentRoom.expenses]
    .sort(compareExpensesNewestFirst)
    .findIndex(exp => exp.id === expenseId);
  expensePage = Math.floor(expenseIndex / expensesPerPage) + 1;
  expandedHistory.add(expenseId);
  renderDashboard();
  setTimeout(() => {
    const historyElement = Array.from(document.querySelectorAll('[data-hist-id]'))
      .find(el => el.dataset.histId === expenseId);
    historyElement?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, 100);
};

async function loadRoomByCode(code, { withExpenses = true } = {}) {
  const cleanCode = code.trim().toUpperCase();
  if (cloudReady && db) {
    try {
      const roomRef = doc(db, 'splitmate_rooms', cleanCode);
      let snap = await getDoc(roomRef);
      if (snap.exists()) {
        let data = snap.data();
        let legacy = Array.isArray(data.expenses) ? data.expenses : null;
        if (legacy) {
          try {
            await migrateLegacyRoom(cleanCode);
            snap = await getDoc(roomRef);
            data = snap.data();
            legacy = Array.isArray(data.expenses) ? data.expenses : null;
          } catch (mErr) {
            console.warn("Auto-migration failed, showing legacy data:", mErr);
          }
        }
        const { expenses: _ignored, ...meta } = data;
        let expenses = [];
        let deletedExpenses = [];
        let activeExpenses = [];
        let archiveBuckets = {};
        if (legacy) {
          expenses = legacy;
        } else if (withExpenses) {
          if (data.schemaVersion === 3) {
            const [activeSnap, archiveSnap] = await Promise.all([
              getDocs(collection(db, 'splitmate_rooms', cleanCode, 'active_expenses')),
              getDocs(collection(db, 'splitmate_rooms', cleanCode, 'expense_archives'))
            ]);
            activeSnap.forEach(d => activeExpenses.push(d.data()));
            archiveSnap.forEach(d => { archiveBuckets[d.id] = d.data(); });
            const map = groupByMonth([
              ...activeExpenses,
              ...Object.values(archiveBuckets).flatMap(bucket => bucket.expenses || [])
            ]);
            expenses = assembleExpenses(map);
            deletedExpenses = assembleExpenses(map, 'deleted');
          } else {
            const monthsSnap = await getDocs(collection(db, 'splitmate_rooms', cleanCode, 'months'));
            const map = {};
            monthsSnap.forEach(d => { map[d.id] = d.data().expenses || []; });
            expenses = assembleExpenses(map);
            deletedExpenses = assembleExpenses(map, 'deleted');
          }
        }
        return {
          ...meta,
          managers: normalizeManagers(meta),
          inactiveMembers: normalizeInactiveMembers(meta),
          expenses,
          deletedExpenses,
          _activeExpenses: activeExpenses,
          _archiveBuckets: archiveBuckets,
          _legacy: Boolean(legacy)
        };
      }
      // Cloud reachable but group doesn't exist (e.g. DB was wiped): forget stale cache
      removeRoomFromLocalCache(cleanCode);
      return null;
    } catch (err) {
      console.warn("Cloud fetch failed, checking local cache:", err);
      showToast(t('toastCloudReadFailed'), "⚠️");
    }
  }
  const cached = localStorage.getItem(`splitmate_room_${cleanCode}`);
  if (!cached) return null;
  const parsed = JSON.parse(cached);
  return {
    ...parsed,
    managers: normalizeManagers(parsed),
    inactiveMembers: normalizeInactiveMembers(parsed),
    expenses: parsed.expenses || [],
    _activeExpenses: parsed._activeExpenses || [],
    _archiveBuckets: parsed._archiveBuckets || {}
  };
}

function subscribeToRoom(code) {
  if (unsubscribeRoom) { unsubscribeRoom(); unsubscribeRoom = null; }
  if (unsubscribeMonths) { unsubscribeMonths(); unsubscribeMonths = null; }
  if (unsubscribeArchives) { unsubscribeArchives(); unsubscribeArchives = null; }
  roomSnapshotServerAvailable = false;
  monthsSnapshotServerAvailable = false;
  archivesSnapshotServerAvailable = false;
  setCloudOnline(false);
  if (!(cloudReady && db)) return;
  activeExpensesCache = {};
  archiveBucketsCache = {};
  if (roomMeta && roomMeta.schemaVersion === 3) monthsCache = {};

  unsubscribeRoom = onSnapshot(doc(db, 'splitmate_rooms', code), { includeMetadataChanges: true }, (snap) => {
    roomSnapshotServerAvailable = !snap.metadata.fromCache;
    setCloudOnline(roomSnapshotServerAvailable || monthsSnapshotServerAvailable);
    if (!snap.exists()) return;
    const { expenses: legacy, ...meta } = snap.data();
    roomMeta = meta;
    legacyExpenses = Array.isArray(legacy) ? legacy : null;
    rebuildCurrentRoom();
  }, (err) => {
    console.warn("Realtime listener error (room):", err);
    roomSnapshotServerAvailable = false;
    setCloudOnline(monthsSnapshotServerAvailable);
  });

  if (roomMeta && roomMeta.schemaVersion === 3) {
    unsubscribeMonths = onSnapshot(
      collection(db, 'splitmate_rooms', code, 'active_expenses'),
      { includeMetadataChanges: true },
      snap => {
        monthsSnapshotServerAvailable = !snap.metadata.fromCache;
        setCloudOnline(roomSnapshotServerAvailable || monthsSnapshotServerAvailable || archivesSnapshotServerAvailable);
        const fresh = {};
        snap.forEach(d => { fresh[d.id] = d.data(); });
        activeExpensesCache = fresh;
        rebuildCurrentRoom();
      },
      err => {
        console.warn("Realtime listener error (active expenses):", err);
        monthsSnapshotServerAvailable = false;
        setCloudOnline(roomSnapshotServerAvailable || archivesSnapshotServerAvailable);
        showToast(t('toastCloudReadFailed'), "⚠️");
      }
    );
    unsubscribeArchives = onSnapshot(
      collection(db, 'splitmate_rooms', code, 'expense_archives'),
      { includeMetadataChanges: true },
      snap => {
        archivesSnapshotServerAvailable = !snap.metadata.fromCache;
        setCloudOnline(roomSnapshotServerAvailable || monthsSnapshotServerAvailable || archivesSnapshotServerAvailable);
        const fresh = {};
        snap.forEach(d => { fresh[d.id] = d.data(); });
        archiveBucketsCache = fresh;
        rebuildCurrentRoom();
      },
      err => {
        console.warn("Realtime listener error (expense archives):", err);
        archivesSnapshotServerAvailable = false;
        setCloudOnline(roomSnapshotServerAvailable || monthsSnapshotServerAvailable);
        showToast(t('toastCloudReadFailed'), "⚠️");
      }
    );
  } else {
    unsubscribeMonths = onSnapshot(collection(db, 'splitmate_rooms', code, 'months'), { includeMetadataChanges: true }, (snap) => {
      monthsSnapshotServerAvailable = !snap.metadata.fromCache;
      setCloudOnline(roomSnapshotServerAvailable || monthsSnapshotServerAvailable);
      const fresh = {};
      snap.forEach(d => { fresh[d.id] = d.data().expenses || []; });
      monthsCache = fresh;
      rebuildCurrentRoom();
    }, (err) => {
      console.warn("Realtime listener error (months):", err);
      monthsSnapshotServerAvailable = false;
      setCloudOnline(roomSnapshotServerAvailable);
      showToast(t('toastCloudReadFailed'), "⚠️");
    });
  }
}

// --- Export & Import Group Backups ---
window.toggleTransferMenu = function() {
  document.getElementById('transferMenu').classList.toggle('hidden');
};
window.closeTransferMenu = function() {
  document.getElementById('transferMenu').classList.add('hidden');
};
let leftAltPressed = false;
window.addEventListener('keydown', event => {
  if (event.code === 'AltLeft') leftAltPressed = true;
});
window.addEventListener('keyup', event => {
  if (event.code === 'AltLeft') leftAltPressed = false;
});
window.addEventListener('blur', () => { leftAltPressed = false; });

const modalDismissActions = {
  groupStatsModal: () => window.closeGroupStats(),
  settlementModal: () => window.closeSettlementModal(),
  memberActionsModal: () => window.closeMemberActions(),
  groupManageModal: () => window.closeGroupManageModal(),
  signInModal: () => window.closeSignInModal(),
  changePasswordModal: () => window.closeChangePasswordModal(),
  adminModal: () => window.closeAdminModal(),
  expenseModal: () => window.closeExpenseModal(),
  addMemberModal: () => window.closeAddMemberModal()
};

window.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  const currencyMenu = document.getElementById('expCurrencyMenu');
  if (currencyMenu && !currencyMenu.classList.contains('hidden')) {
    event.preventDefault();
    currencyMenu.classList.add('hidden');
    document.getElementById('expCurrencyButton').setAttribute('aria-expanded', 'false');
    return;
  }
  const transferMenu = document.getElementById('transferMenu');
  if (transferMenu && !transferMenu.classList.contains('hidden')) {
    event.preventDefault();
    closeTransferMenu();
    return;
  }
  const modalId = Object.keys(modalDismissActions).reverse().find(id => {
    const modal = document.getElementById(id);
    return modal && !modal.classList.contains('hidden');
  });
  if (!modalId) return;
  event.preventDefault();
  modalDismissActions[modalId]();
});

function exportTimestamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

async function collectRoomHistory(room) {
  if (!(cloudReady && db)) throw new Error('Expense history requires a Firebase connection.');
  const expenses = [...(room.expenses || []), ...(room.deletedExpenses || [])];
  const uniqueExpenses = Array.from(new Map(expenses.map(expense => [expense.id, expense])).values());
  const history = [];
  for (let i = 0; i < uniqueExpenses.length; i += 10) {
    const batch = uniqueExpenses.slice(i, i + 10);
    const snapshots = await Promise.all(batch.map(expense =>
      getDocs(collection(db, 'splitmate_rooms', room.code, 'history', expense.id, 'entries'))
    ));
    batch.forEach((expense, index) => {
      const entries = [];
      snapshots[index].forEach(snapshot => {
        const data = snapshot.data();
        entries.push({
          id: snapshot.id,
          expenseId: data.expenseId,
          action: data.action,
          actor: data.actor,
          title: data.title,
          involvedMembers: data.involvedMembers || [],
          changes: data.changes || [],
          snapshot: data.snapshot,
          at: tsMillis(data.at) ? new Date(tsMillis(data.at)).toISOString() : null
        });
      });
      history.push({ expenseId: expense.id, entries });
    });
  }
  return history;
}

window.exportGroupBackup = async function() {
  if (!currentRoom) return;
  const room = currentRoom;
  try {
    showToast(t('exportHistoryLoading'), "⏳");
    const exportPayload = {
      app: "SplitMate",
      version: 2,
      exportedAt: new Date().toISOString(),
      group: {
        code: room.code,
        name: room.name,
        currency: room.currency,
        currencyMode: room.currencyMode === 'separate' ? 'separate' : 'base',
        createdBy: room.createdBy || null,
        managers: normalizeManagers(room),
        members: room.members || [],
        inactiveMembers: normalizeInactiveMembers(room),
        expenses: room.expenses || [],
        deletedExpenses: room.deletedExpenses || []
      },
      history: await collectRoomHistory(room)
    };
    const zip = new JSZip();
    zip.file('splitmate-backup.json', JSON.stringify(exportPayload, null, 2));
    const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
    const fileName = `splitmate-${groupExportBaseName(room)}-${exportTimestamp()}.zip`;
    const savedFileName = await saveExportFile(fileName, blob, 'application/zip');
    if (savedFileName) showToast(t('toastBackupExported', { file: savedFileName }), "💾");
  } catch (error) {
    console.error("Could not create group backup:", error);
    showToast(t('toastExportFailed'), "⚠️");
  }
};

function csvCell(value) {
  return `"${String(value ?? '').replace(/"/g, '""')}"`;
}

function groupExportBaseName(room = currentRoom) {
  return (room.name || 'group')
    .toLowerCase()
    .replace(/[^a-z0-9À-ſ]+/gi, '-')
    .replace(/^-+|-+$/g, '') || 'group';
}

async function saveExportFile(fileName, blob, mimeType) {
  try {
    if (leftAltPressed) {
      if (typeof window.showSaveFilePicker === 'function') {
        const extension = fileName.slice(fileName.lastIndexOf('.') + 1);
        const handle = await window.showSaveFilePicker({
          suggestedName: fileName,
          types: [{
            description: mimeType === 'application/json' ? 'JSON file'
              : mimeType === 'application/zip' ? 'ZIP archive' : 'CSV file',
            accept: { [mimeType]: [`.${extension}`] }
          }]
        });
        const writable = await handle.createWritable();
        await writable.write(blob);
        await writable.close();
        return handle.name || fileName;
      }

      const enteredName = window.prompt(t('exportFileNamePrompt'), fileName);
      if (enteredName === null) return false;
      const extension = fileName.slice(fileName.lastIndexOf('.') + 1);
      const chosenName = enteredName.trim();
      if (chosenName) {
        fileName = chosenName.toLowerCase().endsWith(`.${extension.toLowerCase()}`)
          ? chosenName
          : `${chosenName}.${extension}`;
      }
    }

    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    return fileName;
  } catch (error) {
    if (error && error.name === 'AbortError') return false;
    console.error("Could not save export:", error);
    showToast(t('toastExportFailed'), "⚠️");
    return false;
  }
}

async function downloadCsv(fileName, rows) {
  const csv = '\uFEFF' + rows.map(row => row.map(csvCell).join(',')).join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const savedFileName = await saveExportFile(fileName, blob, 'text/csv');
  if (savedFileName) showToast(t('toastCsvExported', { file: savedFileName }), "📄");
}

window.exportCurrentExpensesCsv = function() {
  if (!currentRoom) return;
  const rows = [[
    'group_name', 'group_currency', 'date', 'description', 'amount',
    'paid_by', 'category', 'split_mode', 'splits', 'original_currency',
    'original_amount', 'exchange_rate', 'is_settlement'
  ]];
  (currentRoom.expenses || []).filter(exp => !exp.deleted).forEach(exp => {
    rows.push([
      currentRoom.name,
      currentRoom.currency,
      exp.date,
      exp.title,
      exp.amount,
      exp.paidBy,
      exp.category,
      exp.splitMode,
      JSON.stringify(exp.splits || {}),
      exp.originalCurrency || currentRoom.currency,
      exp.originalAmount ?? exp.amount,
      exp.exchangeRate ?? 1,
      Boolean(exp.isSettlement)
    ]);
  });
  const fileName = `splitmate-${groupExportBaseName()}-expenses-${exportTimestamp()}.csv`;
  downloadCsv(fileName, rows);
};

window.exportSettlementCsv = function() {
  if (!currentRoom) return;
  const { settlements } = computeBalancesAndDebts(currentRoom);
  const now = new Date();
  const today = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  const rows = [[
    'type', 'format', 'group_name', 'group_currency', 'group_members',
    'currency_mode', 'date', 'description', 'amount', 'paid_by', 'split_member',
    'split_amount', 'settlement_currency'
  ], [
    'group', 'splitmate-settlement-v2', currentRoom.name, currentRoom.currency,
    JSON.stringify(currentRoom.members || []), currentRoom.currencyMode === 'separate' ? 'separate' : 'base',
    '', '', '', '', '', '', ''
  ]];

  settlements.forEach(({ from, to, amount, currency }) => {
    rows.push([
      'expense',
      'splitmate-settlement-v2',
      '',
      '',
      '',
      '',
      today,
      t('settlementCsvTitle', { payer: to, member: from }),
      amount.toFixed(2),
      to,
      from,
      amount.toFixed(2),
      currency
    ]);
  });

  const fileName = `splitmate-${groupExportBaseName()}-settlement-${exportTimestamp()}.csv`;
  downloadCsv(fileName, rows);
};

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (char === '"') {
        quoted = false;
      } else {
        field += char;
      }
    } else if (char === '"' && field === '') {
      quoted = true;
    } else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\n' || char === '\r') {
      row.push(field);
      if (row.some(value => value !== '')) rows.push(row);
      row = [];
      field = '';
      if (char === '\r' && text[i + 1] === '\n') i++;
    } else {
      field += char;
    }
  }
  if (quoted) throw new Error('Unclosed quoted CSV field');
  row.push(field);
  if (row.some(value => value !== '')) rows.push(row);
  return rows;
}

function parseSettlementCsv(text) {
  const rows = parseCsv(text.replace(/^\uFEFF/, ''));
  const v1Header = [
    'type', 'format', 'group_name', 'group_currency', 'group_members',
    'date', 'description', 'amount', 'paid_by', 'split_member', 'split_amount'
  ];
  const v2Header = [
    'type', 'format', 'group_name', 'group_currency', 'group_members', 'currency_mode',
    'date', 'description', 'amount', 'paid_by', 'split_member', 'split_amount', 'settlement_currency'
  ];
  const isV2 = rows.length > 0 && rows[0].length === v2Header.length
    && v2Header.every((column, i) => rows[0][i] === column);
  const header = isV2 ? v2Header : v1Header;
  if (!rows.length || header.some((column, i) => rows[0][i] !== column) || rows[0].length !== header.length) {
    throw new Error('Unsupported settlement CSV columns');
  }

  const metadata = rows.slice(1).find(row => row[0] === 'group');
  const expectedFormat = isV2 ? 'splitmate-settlement-v2' : 'splitmate-settlement-v1';
  if (!metadata || metadata[1] !== expectedFormat || !metadata[2] || !metadata[3]) {
    throw new Error('Missing settlement group metadata');
  }
  if (isV2 && !['base', 'separate'].includes(metadata[5])) {
    throw new Error('Invalid settlement currency mode');
  }
  const members = JSON.parse(metadata[4]);
  if (!Array.isArray(members) || members.length < 2
    || members.some(member => typeof member !== 'string' || !member.trim())
    || new Set(members.map(member => member.trim().toLowerCase())).size !== members.length) {
    throw new Error('Invalid settlement group members');
  }
  const expenses = rows.slice(1).filter(row => row[0] === 'expense').map((row, index) => {
    if (row.length !== header.length || row[1] !== expectedFormat) {
      throw new Error('Invalid settlement expense row');
    }
    const date = row[isV2 ? 6 : 5];
    const description = row[isV2 ? 7 : 6];
    const amount = Number(row[isV2 ? 8 : 7]);
    const paidBy = row[isV2 ? 9 : 8].trim();
    const splitMember = row[isV2 ? 10 : 9].trim();
    const splitAmount = Number(row[isV2 ? 11 : 10]);
    const expenseCurrency = isV2 ? row[12] : metadata[3];
    if (!Number.isFinite(amount) || amount <= 0 || !Number.isFinite(splitAmount)
      || Math.round(amount * 100) !== Math.round(splitAmount * 100)
      || !/^\d{4}-\d{2}-\d{2}$/.test(date)
      || !description || !Object.prototype.hasOwnProperty.call(CURRENCY_META, expenseCurrency)
      || !members.includes(paidBy) || !members.includes(splitMember)
      || paidBy === splitMember) {
      throw new Error('Invalid settlement expense data');
    }
    const now = Date.now() + index;
    const rate = expenseCurrency === metadata[3] ? 1 : getFallbackRate(expenseCurrency, metadata[3]);
    const baseAmount = Math.round(amount * rate * 100) / 100;
    const baseSplit = Math.round(splitAmount * rate * 100) / 100;
    return {
      id: `exp_${now}_${Math.random().toString(36).slice(2, 7)}`,
      title: description,
      amount: baseAmount,
      originalAmount: Math.round(amount * 100) / 100,
      originalCurrency: expenseCurrency,
      exchangeRate: rate,
      date,
      paidBy,
      category: 'Settlement',
      splitMode: 'exact',
      splits: { [splitMember]: baseSplit },
      originalSplits: { [splitMember]: Math.round(splitAmount * 100) / 100 },
      createdBy: currentUser.username,
      createdAt: now,
      updatedBy: null,
      updatedAt: null,
      isSettlement: true
    };
  });

  const actor = currentUser.username.trim().toLowerCase();
  return {
    code: generateRoomCode(),
    name: metadata[2].trim(),
    currency: metadata[3],
    currencyMode: isV2 && metadata[5] === 'separate' ? 'separate' : 'base',
    createdBy: actor,
    managers: [actor],
    members: members.map(member => member.trim()),
    expenses
  };
}

async function parseZipBackup(file) {
  const zip = await JSZip.loadAsync(file, { checkCRC32: true });
  const manifestFile = zip.file('splitmate-backup.json');
  if (!manifestFile) throw new Error('Backup manifest is missing.');
  const backup = JSON.parse(await manifestFile.async('string'));
  const group = backup && backup.group;
  if (backup.app !== 'SplitMate' || backup.version !== 2
    || !group || !Array.isArray(backup.history)) {
    throw new Error('Unsupported SplitMate ZIP backup.');
  }

  const expenses = [...(group.expenses || []), ...(group.deletedExpenses || [])];
  const expenseIds = new Set(expenses.map(expense => expense && expense.id).filter(id => typeof id === 'string'));
  const historyExpenseIds = new Set();
  const history = backup.history.map(item => {
    if (!item || typeof item.expenseId !== 'string' || !expenseIds.has(item.expenseId)
      || item.expenseId.includes('/') || historyExpenseIds.has(item.expenseId)
      || !Array.isArray(item.entries)) {
      throw new Error('Invalid expense history in ZIP backup.');
    }
    historyExpenseIds.add(item.expenseId);
    const entryIds = new Set();
    const entries = item.entries.map(entry => {
      if (!entry || typeof entry.id !== 'string' || !entry.id || entry.id.includes('/')
        || entryIds.has(entry.id)
        || !['created', 'edited', 'deleted'].includes(entry.action)
        || typeof entry.actor !== 'string'
        || typeof entry.title !== 'string'
        || !Array.isArray(entry.changes)
        || !entry.snapshot || typeof entry.snapshot !== 'object' || Array.isArray(entry.snapshot)) {
        throw new Error('Invalid expense history entry in ZIP backup.');
      }
      entryIds.add(entry.id);
      return {
        id: entry.id,
        action: entry.action,
        actor: entry.actor,
        title: entry.title,
        involvedMembers: Array.isArray(entry.involvedMembers) ? entry.involvedMembers : [],
        changes: entry.changes,
        snapshot: entry.snapshot,
        at: typeof entry.at === 'string' ? entry.at : null
      };
    });
    return { expenseId: item.expenseId, entries };
  });

  if (typeof group.name !== 'string' || !Array.isArray(group.members) || group.members.length < 1
    || group.members.some(member => typeof member !== 'string' || !member.trim())
    || (group.inactiveMembers !== undefined && (!Array.isArray(group.inactiveMembers)
      || group.inactiveMembers.some(member => typeof member !== 'string' || !member.trim())))
    || new Set([...group.members, ...(group.inactiveMembers || [])]
      .map(member => member.trim().toLowerCase())).size < 2
    || !Array.isArray(group.expenses) || !Array.isArray(group.deletedExpenses)) {
    throw new Error('Invalid group data in ZIP backup.');
  }
  return { group, history };
}

window.triggerImportFile = function() {
  if (!requireSignedIn()) return;
  if (!canImportRoomBackup()) {
    showToast(t('toastImportAdminRequired'), "🔒");
    return;
  }
  const input = document.getElementById('importFileInput');
  input.value = '';
  input.click();
};

window.handleImportFile = async function(event) {
  const file = event.target.files && event.target.files[0];
  if (!file) return;
  if (!requireSignedIn()) return;
  if (!canImportRoomBackup()) {
    showToast(t('toastImportAdminRequired'), "🔒");
    return;
  }

  try {
    const isZipBackup = file.name.toLowerCase().endsWith('.zip');
    let historyEntries = [];
    let parsed;
    if (isZipBackup) {
      const backup = await parseZipBackup(file);
      const importedName = window.prompt(t('importGroupNamePrompt'), backup.group.name);
      if (importedName === null) return;
      if (!importedName.trim()) {
        showToast(t('toastInvalidBackup'), "⚠️");
        return;
      }
      parsed = { group: { ...backup.group, name: importedName.trim() } };
      historyEntries = backup.history;
    } else {
      const text = await file.text();
      if (file.name.toLowerCase().endsWith('.csv')) {
        const settlementRoom = parseSettlementCsv(text);
        while (await loadRoomByCode(settlementRoom.code, { withExpenses: false })) {
          settlementRoom.code = generateRoomCode();
        }
        const imported = await replaceRoomFromBackup(settlementRoom);
        if (!imported) return;
        openRoom(settlementRoom);
        showToast(t('toastSettlementCsvImported', { name: settlementRoom.name }), "📂");
        return;
      }
      parsed = JSON.parse(text);
    }
    const groupData = parsed && parsed.group ? parsed.group : parsed;

    if (!groupData || typeof groupData.name !== 'string' || !Array.isArray(groupData.members)
      || groupData.members.length < 1
      || groupData.members.some(member => typeof member !== 'string' || !member.trim())
      || (groupData.inactiveMembers !== undefined && (!Array.isArray(groupData.inactiveMembers)
        || groupData.inactiveMembers.some(member => typeof member !== 'string' || !member.trim())))
      || new Set([...groupData.members, ...(groupData.inactiveMembers || [])]
        .map(member => member.trim().toLowerCase())).size < 2) {
      showToast(t('toastInvalidBackup'), "⚠️");
      return;
    }

    let cleanCode;
    if (isZipBackup) {
      do {
        cleanCode = generateRoomCode();
      } while (await loadRoomByCode(cleanCode, { withExpenses: false }));
    } else {
      cleanCode = (typeof groupData.code === 'string' && groupData.code.trim().length >= 4)
        ? groupData.code.trim().toUpperCase().slice(0, 6)
        : generateRoomCode();
    }

    const existing = isZipBackup ? null : await loadRoomByCode(cleanCode, { withExpenses: false });
    if (existing) {
      const ok = confirm(t('confirmOverwriteImport', { name: existing.name, code: cleanCode }));
      if (!ok) return;
    }

    const actor = currentUser.username;
    const createdBy = existing
      ? (existing.createdBy || groupData.createdBy || actor)
      : (isSiteAdmin() ? (groupData.createdBy || actor) : actor);

    const managersSet = new Set();
    if (existing) {
      normalizeManagers(existing).forEach(m => managersSet.add(m));
    }
    if (Array.isArray(groupData.managers)) {
      groupData.managers.forEach(m => {
        if (typeof m === 'string' && m.trim()) managersSet.add(m.trim().toLowerCase());
      });
    }
    if (createdBy) managersSet.add(String(createdBy).trim().toLowerCase());
    managersSet.add(actor.toLowerCase());

    const sanitizedRoom = {
      code: cleanCode,
      name: groupData.name.trim() || "Imported Group",
      currency: groupData.currency || "Kč",
      currencyMode: groupData.currencyMode === 'separate' ? 'separate' : 'base',
      expenseEditWindowMinutes: groupData.expenseEditWindowMinutes,
      createdBy: String(createdBy).trim().toLowerCase(),
      managers: Array.from(managersSet),
      members: groupData.members.map(m => String(m).trim()).filter(Boolean),
      expenses: [
        ...(Array.isArray(groupData.expenses) ? groupData.expenses : []),
        ...(Array.isArray(groupData.deletedExpenses) ? groupData.deletedExpenses : [])
      ]
    };

    const imported = await replaceRoomFromBackup(sanitizedRoom, historyEntries);
    if (!imported) return;
    openRoom(sanitizedRoom);
    showToast(t('toastBackupImported', { name: sanitizedRoom.name }), "📂");
  } catch (err) {
    console.error("Failed to import backup:", err);
    showToast(file.name.toLowerCase().endsWith('.csv')
      ? t('toastInvalidSettlementCsv')
      : t('toastInvalidBackup'), "⚠️");
  }
};

// --- Lobby / Draft Members Logic ---
window.addDraftMember = function() {
  const input = document.getElementById('memberNameInput');
  const name = input.value.trim();
  if (!name) return;
  if (name.length > 24) {
    showToast(t('toastInvalidName'), "⚠️");
    return;
  }
  if (draftMembers.some(m => m.toLowerCase() === name.toLowerCase())) {
    showToast(t('toastAlreadyAdded'), "⚠️");
    return;
  }
  draftMembers.push(name);
  input.value = '';
  renderDraftMembers();
};

window.removeDraftMember = function(index) {
  draftMembers.splice(index, 1);
  renderDraftMembers();
};

function renderDraftMembers() {
  const list = document.getElementById('draftMembersList');
  const count = document.getElementById('draftMemberCount');
  count.textContent = t('membersCountSuffix', { n: draftMembers.length });

  if (draftMembers.length === 0) {
    list.innerHTML = `<span class="text-xs text-slate-400 self-center px-1">${t('noMembersYet')}</span>`;
    return;
  }

  list.innerHTML = draftMembers.map((name, idx) => `
    <span class="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-indigo-50 dark:bg-indigo-950/80 text-indigo-700 dark:text-indigo-300 text-xs font-semibold border border-indigo-200 dark:border-indigo-800">
      ${escapeHtml(name)}
      <button type="button" onclick="removeDraftMember(${idx})" class="hover:text-rose-500 font-bold">×</button>
    </span>
  `).join('');
}

window.handleCreateGroup = async function(e) {
  e.preventDefault();
  if (!currentUser) {
    showToast(t('toastCreateGroupSignInRequired'), "🔒");
    openSignInModal();
    return;
  }
  if (draftMembers.length < 2) {
    showToast(t('toastMinTwoMembers'), "⚠️");
    return;
  }
  const btn = document.getElementById('createGroupBtn');
  btn.disabled = true;
  btn.textContent = t('creatingBtn');

  const name = document.getElementById('newGroupName').value.trim();
  const currency = document.getElementById('newGroupCurrency').value;
  const currencyMode = document.getElementById('newGroupCurrencyMode').value === 'separate' ? 'separate' : 'base';
  const code = generateRoomCode();
  const creatorUsername = currentUser.username.trim().toLowerCase();

  const newRoom = {
    code,
    name,
    currency,
    currencyMode,
    schemaVersion: 3,
    expenseEditWindowMinutes: DEFAULT_EXPENSE_EDIT_WINDOW_MINUTES,
    createdBy: creatorUsername,
    managers: [creatorUsername],
    members: [...draftMembers],
    inactiveMembers: [],
    expenses: []
  };

  try {
    if (!(await persistRoomMeta(newRoom))) return;
  } finally {
    btn.disabled = false;
    btn.textContent = t('createGroupBtn');
  }
  openRoom(newRoom);
  showToast(t('toastGroupCreated'));
};

window.handleJoinGroup = async function(e) {
  e.preventDefault();
  const code = document.getElementById('joinCodeInput').value.trim().toUpperCase();
  if (code.length < 4) {
    showToast(t('toastEnter6Code'), "⚠️");
    return;
  }
  const room = await loadRoomByCode(code);
  if (!room) {
    showToast(t('toastGroupNotFound'), "⚠️");
    return;
  }
  openRoom(room);
};

function renderRecentRooms() {
  const recents = JSON.parse(localStorage.getItem('splitmate_recents') || '[]');
  const card = document.getElementById('recentRoomsCard');
  const list = document.getElementById('recentRoomsList');
  if (!recents.length) {
    card.classList.add('hidden');
    return;
  }
  card.classList.remove('hidden');
  list.innerHTML = recents.map(r => `
    <button onclick="openRoomByCode(${jsArg(r.code)})"
      class="w-full flex items-center justify-between p-3 rounded-xl bg-slate-50 hover:bg-slate-100 dark:bg-slate-800/60 dark:hover:bg-slate-800 border border-slate-200/70 dark:border-slate-700/70 text-left transition">
      <div>
        <div class="font-semibold text-sm">${escapeHtml(r.name)}</div>
        <div class="text-xs text-slate-400">${r.memberCount} ${t('membersLabel')} • ${r.currency}</div>
      </div>
      <span class="font-mono text-xs font-bold px-2.5 py-1 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700">${escapeHtml(r.code)}</span>
    </button>
  `).join('');
}

window.openRoomByCode = async function(code) {
  const room = await loadRoomByCode(code);
  if (room) openRoom(room);
  else showToast(t('toastGroupNotFound'), "⚠️");
};

function openRoom(room) {
  historyPageRequest++;
  selectedMember = null;
  const {
    expenses,
    deletedExpenses,
    _legacy,
    _activeExpenses,
    _archiveBuckets,
    ...meta
  } = room;
  const useLegacy = Boolean(_legacy) && cloudReady && db;
  roomMeta = {
    ...meta,
    managers: normalizeManagers(meta),
    inactiveMembers: normalizeInactiveMembers(meta)
  };
  legacyExpenses = useLegacy ? (expenses || []) : null;
  if (roomMeta.schemaVersion === 3) {
    activeExpensesCache = Object.fromEntries(
      (_activeExpenses || []).map(expense => [expense.id, expense])
    );
    archiveBucketsCache = _archiveBuckets || {};
    monthsCache = {};
  } else {
    activeExpensesCache = {};
    archiveBucketsCache = {};
    monthsCache = useLegacy ? {} : groupByMonth([...(expenses || []), ...(deletedExpenses || [])]);
  }
  const visible = visibleMonthMap(roomMeta.code);
  expandedHistory.clear();
  Object.keys(historyCache).forEach(k => delete historyCache[k]);
  currentRoom = {
    ...roomMeta,
    expenses: assembleExpenses(visible),
    deletedExpenses: assembleExpenses(visible, 'deleted'),
    _legacy: useLegacy
  };
  saveRoomToLocalCache({
    ...currentRoom,
    _activeExpenses: Object.values(activeExpensesCache),
    _archiveBuckets: archiveBucketsCache
  });
  try { window.history.replaceState({}, '', `?room=${currentRoom.code}`); } catch (e) { /* e.g. file:// */ }

  document.getElementById('lobbyView').classList.add('hidden');
  document.getElementById('historyView').classList.add('hidden');
  document.getElementById('groupView').classList.remove('hidden');

  subscribeToRoom(currentRoom.code);
  renderDashboard();
}

window.goHome = function() {
  if (unsubscribeRoom) { unsubscribeRoom(); unsubscribeRoom = null; }
  if (unsubscribeMonths) { unsubscribeMonths(); unsubscribeMonths = null; }
  if (unsubscribeArchives) { unsubscribeArchives(); unsubscribeArchives = null; }
  currentRoom = null;
  historyPageRequest++;
  selectedMember = null;
  roomMeta = null;
  monthsCache = {};
  legacyExpenses = null;
  activeExpensesCache = {};
  archiveBucketsCache = {};
  expandedHistory.clear();
  Object.keys(historyCache).forEach(k => delete historyCache[k]);
  try { window.history.replaceState({}, '', window.location.pathname); } catch (e) { /* e.g. file:// */ }
  document.getElementById('groupView').classList.add('hidden');
  document.getElementById('historyView').classList.add('hidden');
  document.getElementById('lobbyView').classList.remove('hidden');
  document.getElementById('headerRoomBadge').classList.add('hidden');
  document.getElementById('headerRoomBadge').classList.remove('inline-flex');
  updatePendingSyncButton();
  renderRecentRooms();
};

window.copyShareLink = function() {
  if (!currentRoom) return;
  const url = `${window.location.origin}${window.location.pathname}?room=${currentRoom.code}`;
  const done = () => showToast(t('toastShareCopied'));
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(url).then(done).catch(() => { window.prompt('Link:', url); });
  } else {
    window.prompt('Link:', url);
  }
};

// --- Add Member to Active Room ---
window.openAddMemberModal = function() {
  if (!requireSignedIn()) return;
  if (!isGroupManager(currentRoom)) {
    showToast(t('memberManagementManagerOnly'), "🔒");
    return;
  }
  if (!cloudReady || !db || !cloudOnline) {
    showToast(t('memberManagementCloudRequired'), "⚠️");
    return;
  }
  document.getElementById('newGroupMemberName').value = '';
  document.getElementById('addMemberModal').classList.remove('hidden');
};
window.closeAddMemberModal = function() {
  document.getElementById('addMemberModal').classList.add('hidden');
};
window.handleAddMemberToGroup = async function(e) {
  e.preventDefault();
  if (!requireSignedIn()) return;
  if (!isGroupManager(currentRoom)) {
    showToast(t('memberManagementManagerOnly'), "🔒");
    return;
  }
  if (!cloudReady || !db || !cloudOnline) {
    showToast(t('memberManagementCloudRequired'), "⚠️");
    return;
  }
  const name = document.getElementById('newGroupMemberName').value.trim();
  if (!name) return;
  if (currentRoom.members.some(m => m.toLowerCase() === name.toLowerCase())) {
    showToast(t('toastAlreadyInGroup'), "⚠️");
    return;
  }
  const inactiveName = normalizeInactiveMembers(currentRoom)
    .find(member => member.toLowerCase() === name.toLowerCase());
  if (inactiveName) {
    if (!confirm(t('confirmReactivateMember', { name: inactiveName }))) return;
  }
  const patch = inactiveName
    ? { members: arrayUnion(inactiveName), inactiveMembers: arrayRemove(inactiveName) }
    : { members: arrayUnion(name) };
  const saved = await updateRoomMeta(patch, meta => {
    meta.members = [...(meta.members || []), inactiveName || name];
    if (inactiveName) {
      meta.inactiveMembers = (meta.inactiveMembers || []).filter(member => member !== inactiveName);
    }
  });
  if (!saved) return;
  closeAddMemberModal();
  renderDashboard();
  showToast(inactiveName
    ? t('toastMemberReactivated', { name: inactiveName })
    : t('toastFriendAdded', { name }));
};

window.deactivateGroupMember = async function(member) {
  if (!currentRoom || !isGroupManager(currentRoom)) {
    showToast(t('memberManagementManagerOnly'), "🔒");
    return;
  }
  const requestedName = currentRoom.members.find(name => name.toLowerCase() === member.toLowerCase());
  if (!requestedName || currentRoom.members.length <= 1) return;
  if (!confirm(t('confirmDeactivateMember', { name: requestedName }))) return;
  if (!cloudReady || !db || !cloudOnline) {
    showToast(t('memberManagementCloudRequired'), "⚠️");
    return;
  }
  const roomCode = currentRoom.code;
  try {
    const monthsCollection = collection(db, 'splitmate_rooms', roomCode, 'months');
    const monthsSnapshot = await getDocs(monthsCollection);
    const monthRefsById = new Map(monthsSnapshot.docs.map(monthSnap => [monthSnap.id, monthSnap.ref]));
    const currentMonthKey = monthKeyFromDate(new Date().toISOString());
    if (!monthRefsById.has(currentMonthKey)) {
      monthRefsById.set(currentMonthKey, doc(db, 'splitmate_rooms', roomCode, 'months', currentMonthKey));
    }
    const monthRefs = Array.from(monthRefsById.values());
    const result = await runTransaction(db, async tx => {
      const roomRef = doc(db, 'splitmate_rooms', roomCode);
      const [roomSnap, monthsSnap] = await Promise.all([
        tx.get(roomRef),
        Promise.all(monthRefs.map(monthRef => tx.get(monthRef)))
      ]);
      if (!roomSnap.exists()) throw errWithCode('room-not-found');
      const freshMeta = roomSnap.data();
      const freshMonths = {};
      monthsSnap.forEach(monthSnap => {
        freshMonths[monthSnap.id] = monthSnap.data().expenses || [];
      });
      const freshRoom = {
        ...freshMeta,
        members: Array.isArray(freshMeta.members) ? freshMeta.members : [],
        inactiveMembers: normalizeInactiveMembers(freshMeta),
        expenses: assembleExpenses(freshMonths)
      };
      if (!isGroupManager(freshRoom)) throw errWithCode('manager-only');
      const target = freshRoom.members.find(name => name.toLowerCase() === member.toLowerCase());
      if (!target || freshRoom.members.length <= 1) throw errWithCode('member-not-eligible');

      const { balancesByCurrency } = computeBalancesAndDebts(freshRoom);
      const hasOutstandingBalance = Object.values(balancesByCurrency).some(currencyBalances =>
        Math.round(Number(currencyBalances[target] || 0) * 100) !== 0
      );
      if (hasOutstandingBalance || memberHasPendingSettlement(target, freshRoom.expenses)) {
        throw errWithCode('member-not-settled');
      }

      tx.update(roomRef, {
        members: arrayRemove(target),
        inactiveMembers: arrayUnion(target),
        updatedAt: serverTimestamp()
      });
      return {
        activeName: target,
        members: freshRoom.members.filter(name => name !== target),
        inactiveMembers: normalizeInactiveMembers({
          ...freshRoom,
          inactiveMembers: [...freshRoom.inactiveMembers, target]
        })
      };
    });
    if (currentRoom && currentRoom.code === roomCode) {
      roomMeta.members = result.members;
      roomMeta.inactiveMembers = result.inactiveMembers;
      rebuildCurrentRoom();
    }
    showToast(t('toastMemberDeactivated', { name: result.activeName }));
  } catch (err) {
    if (err.code === 'member-not-settled') {
      showToast(t('memberNotSettled'), "⚠️");
    } else if (err.code === 'member-not-eligible') {
      showToast(t('memberNotEligible'), "⚠️");
    } else if (err.code === 'manager-only') {
      showToast(t('memberManagementManagerOnly'), "🔒");
    } else {
      console.error("Member deactivation failed:", err);
      showToast(t('toastCloudSaveFailed'), "⚠️");
    }
  }
};

// --- Expense & Settlement Calculations ---
function expenseValuesForBalance(expense, room) {
  if (room.currencyMode === 'separate') {
    return {
      currency: expense.originalCurrency || room.currency,
      amount: Number(expense.originalAmount ?? expense.amount ?? 0),
      splits: (expense.originalSplits && Object.keys(expense.originalSplits).length)
        ? expense.originalSplits
        : (expense.splits || {})
    };
  }
  return {
    currency: room.currency,
    amount: Number(expense.amount || 0),
    splits: expense.splits || {}
  };
}

function formatCurrencyAmounts(amounts, includeZeros = false) {
  const entries = Object.entries(amounts || {})
    .filter(([, amount]) => includeZeros || Math.abs(Number(amount || 0)) > 0.009)
    .sort(([currencyA], [currencyB]) => currencyA.localeCompare(currencyB));
  return entries.map(([currency, amount]) => formatMoney(amount, currency)).join(' · ');
}

function formatCurrencyTotals(amounts, fallbackCurrency) {
  return formatCurrencyAmounts(amounts) || formatMoney(0, fallbackCurrency);
}

function computeBalancesAndDebts(room) {
  const balanceCentsByCurrency = {};
  const totalSpendCentsByCurrency = {};
  let regularExpenseCount = 0;

  (room.expenses || []).forEach(exp => {
    const values = expenseValuesForBalance(exp, room);
    const currency = values.currency || room.currency;
    const amountCents = Math.round(Number(values.amount || 0) * 100);
    const splits = Object.entries(values.splits)
      .map(([member, amount]) => [member, Math.round(Number(amount || 0) * 100)]);

    const balances = balanceCentsByCurrency[currency] || (balanceCentsByCurrency[currency] = {});
    new Set([
      ...allRoomMembers(room),
      exp.paidBy,
      ...Object.keys(values.splits)
    ]).forEach(member => {
      if (balances[member] === undefined) balances[member] = 0;
    });
    if (exp.isSettlement) {
      if (exp.settlementStatus !== 'pending') {
        balances[exp.paidBy] += amountCents;
        const receiver = splits[0]?.[0];
        if (receiver) balances[receiver] -= amountCents;
      }
    } else {
      totalSpendCentsByCurrency[currency] = (totalSpendCentsByCurrency[currency] || 0) + amountCents;
      regularExpenseCount += 1;
      balances[exp.paidBy] += amountCents;
      splits.forEach(([member, shareCents]) => {
        balances[member] -= shareCents;
      });
    }
  });

  const balancesByCurrency = Object.fromEntries(Object.entries(balanceCentsByCurrency).map(([currency, balances]) => [
    currency,
    Object.fromEntries(Object.entries(balances).map(([member, cents]) => [member, cents / 100]))
  ]));
  const totalSpendByCurrency = Object.fromEntries(Object.entries(totalSpendCentsByCurrency)
    .map(([currency, cents]) => [currency, cents / 100]));
  const pendingReservations = {};
  (room.expenses || []).forEach(exp => {
    if (!exp.isSettlement || exp.settlementStatus !== 'pending') return;
    const values = expenseValuesForBalance(exp, room);
    const currency = values.currency || room.currency;
    const receiver = Object.keys(values.splits)[0];
    if (!receiver) return;
    const key = `${exp.paidBy}::${receiver}`;
    const reservations = pendingReservations[currency] || (pendingReservations[currency] = {});
    reservations[key] = (reservations[key] || 0) + Math.round(Number(values.amount || 0) * 100);
  });
  const settlements = [];
  Object.entries(balanceCentsByCurrency).forEach(([currency, balances]) => {
    const debtors = [];
    const creditors = [];
    Object.entries(balances).forEach(([member, cents]) => {
      if (cents < 0) debtors.push({ member, cents: -cents });
      else if (cents > 0) creditors.push({ member, cents });
    });

    debtors.sort((a, b) => b.cents - a.cents);
    creditors.sort((a, b) => b.cents - a.cents);

    let i = 0, j = 0;
    while (i < debtors.length && j < creditors.length) {
      const rawTransferCents = Math.min(debtors[i].cents, creditors[j].cents);
      const reservationKey = `${debtors[i].member}::${creditors[j].member}`;
      const reservedCents = pendingReservations[currency]?.[reservationKey] || 0;
      const availableCents = Math.max(0, rawTransferCents - reservedCents);
      if (availableCents > 0) {
        settlements.push({
          from: debtors[i].member,
          to: creditors[j].member,
          amount: availableCents / 100,
          currency
        });
      }
      debtors[i].cents -= rawTransferCents;
      creditors[j].cents -= rawTransferCents;
      if (debtors[i].cents === 0) i++;
      if (creditors[j].cents === 0) j++;
    }
  });

  const balances = balancesByCurrency[room.currency]
    || Object.fromEntries(allRoomMembers(room).map(member => [member, 0]));
  const totalSpend = totalSpendByCurrency[room.currency] || 0;
  return { balances, balancesByCurrency, settlements, totalSpend, totalSpendByCurrency, regularExpenseCount };
}

let statsChartMember = null;

function localDateKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function statsPeriodBuckets(fromValue, toValue) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const parsedFrom = /^\d{4}-\d{2}-\d{2}$/.test(fromValue || '')
    ? new Date(`${fromValue}T00:00:00`)
    : new Date(today.getFullYear(), today.getMonth(), today.getDate() - 29);
  const parsedTo = /^\d{4}-\d{2}-\d{2}$/.test(toValue || '')
    ? new Date(`${toValue}T00:00:00`)
    : today;
  const from = Number.isNaN(parsedFrom.getTime()) ? new Date(today.getFullYear(), today.getMonth(), today.getDate() - 29) : parsedFrom;
  const to = Number.isNaN(parsedTo.getTime()) ? today : parsedTo;
  if (from > to) return [];
  const spanDays = Math.floor((to.getTime() - from.getTime()) / 86400000) + 1;
  const buckets = [];
  if (spanDays <= 62) {
    for (let cursor = new Date(from); cursor <= to;) {
      const start = new Date(cursor);
      const end = new Date(cursor);
      end.setDate(end.getDate() + 1);
      buckets.push({ key: localDateKey(start), start, end });
      cursor = end;
    }
  } else if (spanDays <= 220) {
    for (let cursor = new Date(from); cursor <= to;) {
      const start = new Date(cursor);
      const end = new Date(cursor);
      end.setDate(end.getDate() + 7);
      buckets.push({ key: localDateKey(start), start, end });
      cursor = end;
    }
  } else {
    let cursor = new Date(from.getFullYear(), from.getMonth(), 1);
    while (cursor <= to) {
      const start = new Date(cursor);
      const end = new Date(start.getFullYear(), start.getMonth() + 1, 1);
      buckets.push({ key: `${start.getFullYear()}-${String(start.getMonth() + 1).padStart(2, '0')}`, start, end });
      cursor = end;
    }
  }
  return buckets;
}

function statsBucketKey(date, buckets) {
  const dateKey = String(date || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) return null;
  for (const bucket of buckets) {
    const startKey = localDateKey(bucket.start);
    const endKey = localDateKey(bucket.end);
    if (dateKey >= startKey && dateKey < endKey) return bucket.key;
  }
  return null;
}

function statsBucketLabel(bucket) {
  const options = bucket.end
    ? { month: 'short', day: 'numeric' }
    : { month: 'short' };
  return new Intl.DateTimeFormat(currentLang === 'cs' ? 'cs-CZ' : 'en-US', options).format(bucket.start);
}

function renderStatsTrendChart(series, currency) {
  const values = series.map(bucket => bucket.amount);
  const maxAmount = Math.max(...values, 0);
  if (maxAmount <= 0) return `<div class="text-sm text-slate-400 py-8 text-center">${t('statsNoChartData')}</div>`;

  const width = 600;
  const height = 190;
  const left = 46;
  const right = 12;
  const top = 10;
  const bottom = 34;
  const chartWidth = width - left - right;
  const chartHeight = height - top - bottom;
  const points = values.map((value, index) => {
    const x = left + index * chartWidth / Math.max(1, values.length - 1);
    const y = top + chartHeight * (1 - value / maxAmount);
    return { x, y };
  });
  const line = points.map(point => `${point.x},${point.y}`).join(' ');
  const area = `${left},${top + chartHeight} ${line} ${left + chartWidth},${top + chartHeight}`;
  const labels = [0, 0.5, 1].map(fraction => {
    const amount = maxAmount * fraction;
    const y = top + chartHeight * (1 - fraction);
    return `<line x1="${left}" y1="${y}" x2="${left + chartWidth}" y2="${y}" stroke="currentColor" stroke-opacity="0.1" />
      <text x="${left - 7}" y="${y + 4}" text-anchor="end" fill="currentColor" fill-opacity="0.55" font-size="10">${escapeHtml(formatMoney(amount, currency))}</text>`;
  }).join('');
  const tickIndexes = Array.from(new Set([0, Math.round((values.length - 1) / 4), Math.round((values.length - 1) / 2), Math.round(3 * (values.length - 1) / 4), values.length - 1]));
  const ticks = tickIndexes.map(index => {
    const x = left + index * chartWidth / Math.max(1, values.length - 1);
    return `<text x="${x}" y="${height - 7}" text-anchor="${index === 0 ? 'start' : index === values.length - 1 ? 'end' : 'middle'}" fill="currentColor" fill-opacity="0.55" font-size="10">${escapeHtml(statsBucketLabel(series[index]))}</text>`;
  }).join('');
  const dots = points.map((point, index) => `<circle cx="${point.x}" cy="${point.y}" r="${values.length > 15 ? 2 : 3}" fill="#6366f1"><title>${escapeHtml(statsBucketLabel(series[index]))}: ${escapeHtml(formatMoney(values[index], currency))}</title></circle>`).join('');
  return `<svg class="w-full h-44 text-slate-500 dark:text-slate-400" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="img" aria-label="${escapeHtml(t('statsTrendTitle'))}">
    ${labels}
    <polygon points="${area}" fill="#6366f1" fill-opacity="0.10"></polygon>
    <polyline points="${line}" fill="none" stroke="#6366f1" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"></polyline>
    ${dots}${ticks}
  </svg>`;
}

function renderStatsPieChart(categories, currency) {
  const total = categories.reduce((sum, [, amount]) => sum + amount, 0);
  if (total <= 0) return `<div class="text-sm text-slate-400 py-8 text-center">${t('statsNoChartData')}</div>`;
  const colors = ['#6366f1', '#8b5cf6', '#0ea5e9', '#10b981', '#f59e0b', '#f43f5e', '#06b6d4', '#84cc16'];
  let cumulative = 0;
  const stops = categories.map(([, amount], index) => {
    const start = cumulative / total * 100;
    cumulative += amount;
    const end = cumulative / total * 100;
    return `${colors[index % colors.length]} ${start}% ${end}%`;
  }).join(', ');
  return `
    <div class="flex flex-col sm:flex-row items-center gap-5">
      <div class="relative shrink-0 w-36 h-36 rounded-full shadow-sm" role="img"
        aria-label="${escapeHtml(t('statsCategoryChartTitle'))}"
        style="background:conic-gradient(${stops})">
        <div class="absolute inset-[24%] rounded-full bg-slate-50 dark:bg-slate-800/50"></div>
      </div>
      <div class="w-full space-y-2">
        ${categories.map(([category, amount], index) => `
          <div class="flex items-center justify-between gap-3 text-xs">
            <span class="flex items-center gap-2 min-w-0">
              <span class="w-2.5 h-2.5 rounded-full shrink-0" style="background:${colors[index % colors.length]}"></span>
              <span class="truncate">${escapeHtml(getCategoryLabel(category))}</span>
            </span>
            <span class="font-semibold shrink-0">${escapeHtml(formatMoney(amount, currency))}</span>
          </div>
        `).join('')}
      </div>
    </div>`;
}

function renderStatsChartBody(expenses, member, fromValue, toValue, currency) {
  const buckets = statsPeriodBuckets(fromValue, toValue);
  const startKey = buckets.length ? localDateKey(buckets[0].start) : fromValue;
  const toKey = toValue || localDateKey(new Date());
  const seriesByKey = new Map(buckets.map(bucket => [bucket.key, { ...bucket, amount: 0 }]));
  const categoryTotals = new Map();
  expenses.forEach(expense => {
    const dateKey = String(expense.date || '').slice(0, 10);
    if (dateKey < startKey || dateKey > toKey) return;
    const bucketKey = statsBucketKey(dateKey, buckets);
    if (!bucketKey) return;
    const values = expenseValuesForBalance(expense, currentRoom);
    const amount = member ? Number(values.splits[member] || 0) : values.amount;
    if (values.currency !== currency || !Number.isFinite(amount) || amount <= 0) return;
    const bucket = seriesByKey.get(bucketKey);
    if (bucket) bucket.amount += amount;
    const category = expense.category || 'Other';
    categoryTotals.set(category, (categoryTotals.get(category) || 0) + amount);
  });
  const series = buckets.map(bucket => seriesByKey.get(bucket.key));
  const categories = [...categoryTotals.entries()].sort((a, b) => b[1] - a[1]);
  return `
    <div class="grid gap-4">
      <section class="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200/70 dark:border-slate-700/70">
        <div class="flex items-center justify-between gap-2 mb-2">
          <h4 class="text-sm font-bold">${t('statsTrendTitle')}</h4>
          <span class="text-[11px] text-slate-400">${escapeHtml(currency)}</span>
        </div>
        ${renderStatsTrendChart(series, currency)}
      </section>
      <section class="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200/70 dark:border-slate-700/70">
        <div class="flex items-center justify-between gap-2 mb-3">
          <h4 class="text-sm font-bold">${t('statsCategoryChartTitle')}</h4>
        </div>
        ${renderStatsPieChart(categories, currency)}
      </section>
    </div>`;
}

function renderStatsChartsSection(expenses, member = null) {
  statsChartMember = member;
  const currencies = Array.from(new Set(expenses.map(expense => expenseValuesForBalance(expense, currentRoom).currency).filter(Boolean))).sort();
  const selectedCurrency = currencies.includes(currentRoom.currency) ? currentRoom.currency : (currencies[0] || currentRoom.currency);
  const currencyControl = currencies.length > 1
    ? `<label class="inline-flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
        <span>${t('statsCurrencyLabel')}</span>
        <select id="statsCurrencyFilter" onchange="window.refreshStatsCharts()" class="px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-100">${currencies.map(currency => `<option value="${escapeHtml(currency)}"${currency === selectedCurrency ? ' selected' : ''}>${escapeHtml(currency)}</option>`).join('')}</select>
      </label>`
    : '';
  const dateKeys = expenses.map(expense => String(expense.date || '').slice(0, 10)).filter(date => /^\d{4}-\d{2}-\d{2}$/.test(date)).sort();
  const defaultFrom = dateKeys[0] || localDateKey(new Date());
  const defaultTo = dateKeys[dateKeys.length - 1] || localDateKey(new Date());
  return `
    <section class="space-y-3">
      <div class="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-2">
        <div>
          <h3 class="text-base font-bold">${t('statsChartsTitle')}</h3>
          <p class="text-xs text-slate-500 dark:text-slate-400 mt-0.5">${member ? t('statsMemberChartHelp') : t('statsChartsHelp')}</p>
        </div>
        <div class="flex flex-wrap items-end gap-2">
          <label class="text-xs text-slate-500 dark:text-slate-400">
            <span class="block mb-1">${t('statsDateFrom')}</span>
            <input type="date" id="statsDateFrom" value="${escapeHtml(defaultFrom)}" onchange="window.refreshStatsCharts()"
              class="px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-100 text-xs" />
          </label>
          <label class="text-xs text-slate-500 dark:text-slate-400">
            <span class="block mb-1">${t('statsDateTo')}</span>
            <input type="date" id="statsDateTo" value="${escapeHtml(defaultTo)}" onchange="window.refreshStatsCharts()"
              class="px-2.5 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-100 text-xs" />
          </label>
          ${currencyControl}
        </div>
      </div>
      <div id="statsChartsBody">${renderStatsChartBody(expenses, member, defaultFrom, defaultTo, selectedCurrency)}</div>
    </section>`;
}

window.refreshStatsCharts = function() {
  if (!currentRoom) return;
  const fromValue = document.getElementById('statsDateFrom')?.value || '';
  const toValue = document.getElementById('statsDateTo')?.value || '';
  if (fromValue && toValue && fromValue > toValue) {
    document.getElementById('statsChartsBody').innerHTML = `<div class="text-sm text-rose-500 py-8 text-center">${t('statsDateRangeInvalid')}</div>`;
    return;
  }
  const activeExpenses = (currentRoom.expenses || []).filter(expense => !expense.deleted && !expense.isSettlement);
  const chartExpenses = statsChartMember
    ? activeExpenses.filter(expense => expenseInvolvesMember(expense, statsChartMember))
    : activeExpenses;
  const currencies = Array.from(new Set(chartExpenses.map(expense => expenseValuesForBalance(expense, currentRoom).currency).filter(Boolean)));
  const selectedCurrency = currencies.includes(document.getElementById('statsCurrencyFilter')?.value)
    ? document.getElementById('statsCurrencyFilter').value
    : (currencies.includes(currentRoom.currency) ? currentRoom.currency : currencies[0] || currentRoom.currency);
  const body = document.getElementById('statsChartsBody');
  if (body) body.innerHTML = renderStatsChartBody(chartExpenses, statsChartMember, fromValue, toValue, selectedCurrency);
};

window.openGroupStats = function() {
  if (!currentRoom) return;
  const activeExpenses = (currentRoom.expenses || []).filter(exp => !exp.deleted && !exp.isSettlement);
  const { totalSpendByCurrency, regularExpenseCount } = computeBalancesAndDebts(currentRoom);
  document.getElementById('groupStatsTitle').textContent = t('groupStatsTitle');
  const memberPayments = {};
  activeExpenses.forEach(exp => {
    const values = expenseValuesForBalance(exp, currentRoom);
    const amount = values.amount;
    const memberAmounts = memberPayments[exp.paidBy] || (memberPayments[exp.paidBy] = {});
    memberAmounts[values.currency] = (memberAmounts[values.currency] || 0) + amount;
  });

  const payments = membersAlphabetically(currentRoom)
    .map(member => [member, memberPayments[member] || {}]);

  document.getElementById('groupStatsContent').innerHTML = `
    <div class="grid grid-cols-2 gap-3">
      <div class="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/70">
        <div class="text-xs text-slate-500">${t('totalSpendByCurrencyLabel')}</div>
        <div class="font-extrabold mt-1">${escapeHtml(formatCurrencyTotals(totalSpendByCurrency, currentRoom.currency))}</div>
      </div>
      <div class="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/70">
        <div class="text-xs text-slate-500">${t('statsExpenseCount')}</div>
        <div class="font-extrabold mt-1">${regularExpenseCount}</div>
      </div>
    </div>
    ${renderStatsChartsSection(activeExpenses)}
    <div>
      <div class="text-xs font-semibold uppercase tracking-wider text-slate-400 mb-2">${t('statsMemberPayments')}</div>
      <div class="space-y-2">${payments.map(([member, amount]) => `
        <div class="flex justify-between gap-3 text-sm">
          <span>${escapeHtml(member)}</span>
          <span class="font-semibold">${escapeHtml(formatCurrencyAmounts(amount) || formatMoney(0, currentRoom.currency))}</span>
        </div>
      `).join('')}</div>
    </div>
  `;
  document.getElementById('groupStatsModal').classList.remove('hidden');
};

window.closeGroupStats = function() {
  document.getElementById('groupStatsModal').classList.add('hidden');
};

let selectedMember = null;
function quickSplitStorageKey() {
  return currentRoom ? `splitmate_quick_split_${currentRoom.code}` : null;
}

function getQuickSplitMembers() {
  const key = quickSplitStorageKey();
  if (!key) return [];
  try {
    const saved = JSON.parse(localStorage.getItem(key) || '[]');
    return Array.isArray(saved)
      ? saved.filter(member => typeof member === 'string' && (currentRoom.members || []).includes(member))
      : [];
  } catch (error) {
    console.warn("Could not read quick split members:", error);
    return [];
  }
}

function saveQuickSplitMembers(members) {
  const key = quickSplitStorageKey();
  if (!key) return;
  try {
    localStorage.setItem(key, JSON.stringify(members));
  } catch (error) {
    console.warn("Could not save quick split members:", error);
  }
}

window.toggleQuickSplitMember = function(member) {
  if (!currentRoom || !(currentRoom.members || []).includes(member)) return;
  const selected = new Set(getQuickSplitMembers());
  if (selected.has(member)) selected.delete(member);
  else selected.add(member);
  saveQuickSplitMembers(Array.from(selected));
  renderDashboard();
};

window.openMemberActions = function(member) {
  if (!currentRoom || !currentRoom.members.includes(member)) return;
  selectedMember = member;
  document.getElementById('memberActionsTitle').textContent = t('memberActionsTitle', { member });
  document.getElementById('memberActionsModal').classList.remove('hidden');
};

window.closeMemberActions = function() {
  document.getElementById('memberActionsModal').classList.add('hidden');
};

window.showMemberStats = function() {
  if (!currentRoom || !selectedMember) return;
  const member = selectedMember;
  const activeExpenses = (currentRoom.expenses || []).filter(expense => !expense.deleted && !expense.isSettlement);
  const { balancesByCurrency } = computeBalancesAndDebts(currentRoom);
  const memberExpenses = activeExpenses.filter(expense => expenseInvolvesMember(expense, member));
  const paid = {};
  const share = {};
  memberExpenses.forEach(expense => {
    const values = expenseValuesForBalance(expense, currentRoom);
    const paidAmount = expense.paidBy === member ? values.amount : 0;
    const shareAmount = Number(values.splits[member] || 0);
    paid[values.currency] = (paid[values.currency] || 0) + paidAmount;
    share[values.currency] = (share[values.currency] || 0) + shareAmount;
  });
  const balanceLabels = Object.entries(balancesByCurrency).flatMap(([currency, balances]) => {
    const balance = Math.round((balances[member] || 0) * 100) / 100;
    if (Math.abs(balance) <= 0.009) return [];
    return [balance > 0
      ? `${t('getsBackLabel')} ${formatMoney(balance, currency)}`
      : `${t('owesLabel')} ${formatMoney(Math.abs(balance), currency)}`];
  });

  document.getElementById('memberActionsModal').classList.add('hidden');
  document.getElementById('groupStatsTitle').textContent = t('memberStatsTitle', { member });
  document.getElementById('groupStatsContent').innerHTML = `
    <div class="grid grid-cols-2 gap-3">
      <div class="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/70">
        <div class="text-xs text-slate-500">${t('memberPaidTotal')}</div>
        <div class="font-extrabold mt-1">${escapeHtml(formatCurrencyTotals(paid, currentRoom.currency))}</div>
      </div>
      <div class="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/70">
        <div class="text-xs text-slate-500">${t('memberShareTotal')}</div>
        <div class="font-extrabold mt-1">${escapeHtml(formatCurrencyTotals(share, currentRoom.currency))}</div>
      </div>
      <div class="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/70">
        <div class="text-xs text-slate-500">${t('memberExpenseCount')}</div>
        <div class="font-extrabold mt-1">${memberExpenses.length}</div>
      </div>
      <div class="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/70">
        <div class="text-xs text-slate-500">${t('memberCurrentBalance')}</div>
        <div class="font-extrabold mt-1">${balanceLabels.length ? balanceLabels.join(' · ') : t('settledLabel')}</div>
      </div>
    </div>
    ${renderStatsChartsSection(memberExpenses, member)}
  `;
  document.getElementById('groupStatsModal').classList.remove('hidden');
};

window.openMemberHistory = function() {
  if (!selectedMember) return;
  const member = selectedMember;
  closeMemberActions();
  openHistoryPage(member);
};

// --- Render Active Group Dashboard ---
window.changeExpensePage = function(delta) {
  expensePage = Math.max(1, expensePage + Number(delta));
  window.renderDashboard();
};

window.goToExpensePage = function(page) {
  const requestedPage = Number(page);
  if (!Number.isInteger(requestedPage)) {
    document.getElementById('expensePageInput').value = expensePage;
    return;
  }
  expensePage = Math.max(1, requestedPage);
  window.renderDashboard();
};

window.toggleDashboardCard = function(card) {
  if (card === 'settlements') settlementsCollapsed = !settlementsCollapsed;
  else if (card === 'balances') memberBalancesCollapsed = !memberBalancesCollapsed;
  else return;
  window.renderDashboard();
};

window.renderDashboard = function() {
  if (!currentRoom) return;
  updatePendingSyncButton();
  (currentRoom.members || []).forEach(member => loadProfilePhoto(member));
  const curr = currentRoom.currency;
  const isSignedIn = Boolean(currentUser);
  const userIsManager = isGroupManager(currentRoom);
  const managers = normalizeManagers(currentRoom);

  const banner = document.getElementById('guestReadOnlyBanner');
  const addExpenseBtn = document.getElementById('mainAddExpenseBtn');
  const manageGroupBtn = document.getElementById('manageGroupBtn');
  const roleBadge = document.getElementById('groupRoleBadge');

  addExpenseBtn.title = t('addExpenseBtn');
  addExpenseBtn.setAttribute('aria-label', t('addExpenseBtn'));

  if (isSignedIn) {
    banner.classList.add('hidden');
    addExpenseBtn.classList.remove('opacity-60');
    roleBadge.classList.remove('hidden');
    if (isSiteAdmin()) {
      roleBadge.textContent = t('roleAdminBadge');
    } else if (userIsManager) {
      roleBadge.textContent = t('roleManagerBadge');
    } else {
      roleBadge.textContent = t('roleMemberBadge');
    }
  } else {
    banner.classList.remove('hidden');
    addExpenseBtn.classList.add('opacity-60');
    roleBadge.classList.add('hidden');
  }

  if (userIsManager) {
    manageGroupBtn.classList.remove('hidden');
    manageGroupBtn.classList.add('inline-flex');
  } else {
    manageGroupBtn.classList.add('hidden');
    manageGroupBtn.classList.remove('inline-flex');
  }

  document.getElementById('groupTitle').textContent = currentRoom.name;
  document.getElementById('groupCurrencyBadge').textContent = `${curr} (${getCurrencyCode(curr)})`;
  document.getElementById('groupCurrencyModeBadge').textContent = currentRoom.currencyMode === 'separate'
    ? t('currencyModeSeparateBadge')
    : t('currencyModeBaseBadge', { currency: getCurrencyCode(curr) });

  const orderedMembers = membersByManagerAndName(currentRoom);
  const alphabetizedMembers = membersAlphabetically(currentRoom);
  const quickSplitMembers = getQuickSplitMembers();
  document.getElementById('groupMembersBar').innerHTML = orderedMembers.map(m => {
    const isMgrMember = managers.includes(m.trim().toLowerCase());
    const pinned = quickSplitMembers.includes(m);
    return `
      <span class="inline-flex items-center rounded-lg bg-slate-100 dark:bg-slate-800 text-xs font-medium text-slate-700 dark:text-slate-300 overflow-hidden">
        <button type="button" onclick="openMemberActions(${jsArg(m)})" title="${t('memberActionsTitle', { member: escapeHtml(m) })}"
          class="inline-flex items-center gap-1.5 pl-2.5 pr-1.5 py-1 hover:bg-indigo-100 dark:hover:bg-indigo-950 transition">
          ${profileAvatarHtml(m, 'w-5 h-5')}
          ${escapeHtml(m)}
          ${isMgrMember ? `<span title="${t('roleManagerBadge')}" class="text-[10px] text-violet-600 dark:text-violet-400">🛡️</span>` : ''}
        </button>
        <button type="button" onclick="toggleQuickSplitMember(${jsArg(m)})"
          title="${pinned ? escapeHtml(`− ${m}`) : escapeHtml(`+ ${m}`)}"
          class="self-stretch px-1.5 text-sm font-black ${pinned ? 'text-indigo-600 dark:text-indigo-300 bg-indigo-100 dark:bg-indigo-950' : 'text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-300'} border-l border-slate-200 dark:border-slate-700 transition">
          ${pinned ? '−' : '+'}
        </button>
      </span>
    `;
  }).join('') + (userIsManager ? `
    <button type="button" onclick="openAddMemberModal()"
      class="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-600 text-xs font-bold text-white shadow-sm transition"
      title="${escapeHtml(t('addFriendBtn'))}">
      <span>${escapeHtml(t('addFriendBtn'))}</span>
    </button>
  ` : '');

  const quickSplitBar = document.getElementById('quickSplitBar');
  if (quickSplitMembers.length) {
    quickSplitBar.classList.remove('hidden');
    quickSplitBar.innerHTML = `
      <span class="text-[10px] uppercase tracking-wider font-semibold text-slate-400">${t('quickSplitLabel')}</span>
      ${quickSplitMembers.map(member => `
        <button type="button" onclick="toggleQuickSplitMember(${jsArg(member)})"
          class="inline-flex items-center gap-1.5 px-2 py-1 rounded-lg bg-indigo-50 dark:bg-indigo-950/60 border border-indigo-200 dark:border-indigo-800 text-xs font-semibold text-indigo-700 dark:text-indigo-300">
          ${profileAvatarHtml(member, 'w-4 h-4')}
          ${escapeHtml(member)}
          <span aria-hidden="true" class="text-indigo-400">×</span>
        </button>
      `).join('')}
    `;
  } else {
    quickSplitBar.classList.add('hidden');
    quickSplitBar.innerHTML = '';
  }

  const { balancesByCurrency, settlements } = computeBalancesAndDebts(currentRoom);

  const regularExpenses = (currentRoom.expenses || []).filter(exp => !exp.deleted && !exp.isSettlement);
  const totalSpendMainCurrency = regularExpenses.reduce((total, exp) => total + Number(exp.amount || 0), 0);
  const spendByCurrency = {};
  regularExpenses.forEach(exp => {
    const currency = exp.originalCurrency || curr;
    const amount = Number(exp.originalAmount ?? exp.amount ?? 0);
    spendByCurrency[currency] = (spendByCurrency[currency] || 0) + amount;
  });
  const formattedMainTotal = formatMoney(totalSpendMainCurrency, curr);
  document.getElementById('groupTotalSpend').textContent = formattedMainTotal;
  document.getElementById('groupSpendButton').setAttribute(
    'aria-label',
    `${t('totalGroupSpendLabel')}: ${formattedMainTotal}`
  );
  const spendBreakdown = document.getElementById('groupSpendBreakdown');
  spendBreakdown.setAttribute('aria-label', t('totalSpendByCurrencyLabel'));
  const currencyTotals = Object.entries(spendByCurrency).sort(([a], [b]) => a.localeCompare(b));
  spendBreakdown.innerHTML = currencyTotals.length
    ? currencyTotals.map(([currency, amount]) => `
        <div class="flex items-center justify-between gap-3 text-sm">
          <span class="text-slate-500 dark:text-slate-400">${escapeHtml(currency)} (${escapeHtml(getCurrencyCode(currency))})</span>
          <span class="font-semibold text-slate-900 dark:text-white">${formatMoney(amount, currency)}</span>
        </div>
      `).join('')
    : `<div class="text-sm text-slate-400">${t('statsNoData')}</div>`;

  const settlementsEl = document.getElementById('settlementsList');
  if (settlements.length === 0) {
    settlementsEl.innerHTML = `
      <div class="text-center py-6 px-4 rounded-xl bg-emerald-50/70 dark:bg-emerald-950/30 border border-emerald-200/60 dark:border-emerald-800/50">
        <div class="text-2xl mb-1">🎉</div>
        <div class="text-sm font-semibold text-emerald-800 dark:text-emerald-300">${t('noDebtsMessage')}</div>
      </div>
    `;
  } else {
    settlementsEl.innerHTML = settlements.map(s => {
      const namesLength = String(s.from).length + String(s.to).length;
      const nameSize = namesLength > 22 ? 'text-[10px]' : namesLength > 15 ? 'text-[11px]' : 'text-xs';
      const canSettle = isSignedIn
        && [String(s.from).toLowerCase(), String(s.to).toLowerCase()].includes(String(currentUser.username).toLowerCase());
      return `
        <div class="flex flex-col gap-2 p-3 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200/80 dark:border-slate-700/80">
          <div class="flex items-center gap-1 min-w-0 whitespace-nowrap ${nameSize}">
            ${profileAvatarHtml(s.from, 'w-7 h-7 shrink-0')}
            <span title="${escapeHtml(s.from)}" class="min-w-0 flex-1 truncate font-bold text-slate-900 dark:text-white">${escapeHtml(s.from)}</span>
            <span class="shrink-0 text-slate-400">${t('paysLabel')}</span>
            <span class="ml-auto min-w-0 max-w-[45%] flex items-center justify-end gap-1">
              <span title="${escapeHtml(s.to)}" class="min-w-0 truncate font-bold text-slate-900 dark:text-white">${escapeHtml(s.to)}</span>
              ${profileAvatarHtml(s.to, 'w-7 h-7 shrink-0')}
            </span>
          </div>
          <div class="flex items-center justify-between gap-2">
            <div class="text-xs font-extrabold text-indigo-600 dark:text-indigo-400">${formatMoney(s.amount, s.currency)}</div>
            ${canSettle ? `
              <button onclick="openSettlementModal(${jsArg(s.from)}, ${jsArg(s.to)}, ${s.amount}, ${jsArg(s.currency)})"
                class="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold transition shrink-0">
                ${t('settleUpBtn')}
              </button>
            ` : ''}
          </div>
        </div>
      `;
    }).join('');
  }
  updateCollapsibleDashboardCard('settlements', settlementsCollapsed);

  const balancesEl = document.getElementById('memberBalancesList');
  balancesEl.innerHTML = alphabetizedMembers.map(m => {
    const memberBalances = Object.entries(balancesByCurrency).flatMap(([currency, currencyBalances]) => {
      const balance = Math.round((currencyBalances[m] || 0) * 100) / 100;
      if (Math.abs(balance) <= 0.009) return [];
      const positive = balance > 0;
      return [`<span class="px-2.5 py-1 rounded-lg text-xs font-bold ${positive
        ? 'text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/80'
        : 'text-rose-700 dark:text-rose-300 bg-rose-50 dark:bg-rose-950/80'}">${positive ? t('getsBackLabel') : t('owesLabel')} ${formatMoney(Math.abs(balance), currency)}</span>`];
    });
    const isSettled = Object.values(balancesByCurrency).every(currencyBalances =>
      Math.round(Number(currencyBalances[m] || 0) * 100) === 0
    );
    const canDeactivate = userIsManager
      && cloudOnline
      && currentRoom.members.length > 1
      && isSettled
      && !memberHasPendingSettlement(m, currentRoom.expenses);
    return `
      <div class="flex items-center justify-between gap-2 text-sm">
        <span class="flex items-center gap-2 min-w-0 font-medium text-slate-700 dark:text-slate-300">
          ${profileAvatarHtml(m, 'w-6 h-6')}
          <span class="truncate">${escapeHtml(m)}</span>
        </span>
        <span class="flex flex-wrap items-center justify-end gap-1">
          ${memberBalances.length ? memberBalances.join('') : `<span class="px-2.5 py-1 rounded-lg text-xs font-bold text-slate-500 bg-slate-100 dark:bg-slate-800">${t('settledLabel')}</span>`}
          ${canDeactivate ? `<button type="button" onclick="deactivateGroupMember(${jsArg(m)})"
            class="px-2 py-1 rounded-lg text-[11px] font-semibold text-rose-600 hover:bg-rose-50 dark:text-rose-300 dark:hover:bg-rose-950/60 transition"
            title="${escapeHtml(t('deactivateMemberBtn'))}">${escapeHtml(t('deactivateMemberBtn'))}</button>` : ''}
        </span>
      </div>
    `;
  }).join('');
  updateCollapsibleDashboardCard('balances', memberBalancesCollapsed);

  const query = document.getElementById('expenseSearch').value.trim().toLowerCase();
  const catFilter = document.getElementById('categoryFilter').value;
  const dateBounds = getExpenseDateBounds(
    document.getElementById('expenseDateMode').value,
    document.getElementById('expenseRecentDays').value,
    document.getElementById('expenseDateFrom').value,
    document.getElementById('expenseDateTo').value
  );
  document.getElementById('expenseDateFilterError').classList.toggle('hidden', dateBounds.valid);
  const expenses = [...(currentRoom.expenses || [])].sort(compareExpensesNewestFirst).filter(exp => {
    if (!dateBounds.valid) return false;
    const expenseDate = exp.date || '';
    if (dateBounds.fromDate && (!expenseDate || expenseDate < dateBounds.fromDate)) return false;
    if (dateBounds.toDate && (!expenseDate || expenseDate > dateBounds.toDate)) return false;
    if (catFilter !== 'all' && exp.category !== catFilter) return false;
    if (query && !exp.title.toLowerCase().includes(query) && !exp.paidBy.toLowerCase().includes(query)) return false;
    return true;
  });
  const filterKey = JSON.stringify([
    currentRoom.code,
    query,
    catFilter,
    document.getElementById('expenseDateMode').value,
    document.getElementById('expenseRecentDays').value,
    document.getElementById('expenseDateFrom').value,
    document.getElementById('expenseDateTo').value
  ]);
  if (filterKey !== lastExpenseFilterKey) {
    expensePage = 1;
    lastExpenseFilterKey = filterKey;
  }
  const pageCount = Math.ceil(expenses.length / expensesPerPage);
  expensePage = Math.min(expensePage, Math.max(1, pageCount));

  const feedEl = document.getElementById('expensesFeed');
  if (expenses.length === 0) {
    document.getElementById('expensePagination').classList.add('hidden');
    feedEl.innerHTML = `
      <div class="text-center py-12 px-4 border-2 border-dashed border-slate-200 dark:border-slate-800 rounded-2xl">
        <div class="text-3xl mb-2">🧾</div>
        <p class="text-sm font-semibold text-slate-600 dark:text-slate-300">${t('noActivityTitle')}</p>
        <p class="text-xs text-slate-400 mt-1">${t('noActivitySub')}</p>
      </div>
    `;
    return;
  }

  const firstVisibleExpense = (expensePage - 1) * expensesPerPage;
  const visibleExpenses = expenses.slice(firstVisibleExpense, firstVisibleExpense + expensesPerPage);
  const pagination = document.getElementById('expensePagination');
  pagination.classList.toggle('hidden', pageCount <= 1);
  document.getElementById('expensePaginationLabel').textContent = t('expensePaginationCount', {
    start: firstVisibleExpense + 1,
    end: Math.min(firstVisibleExpense + expensesPerPage, expenses.length),
    total: expenses.length
  });
  const pageInput = document.getElementById('expensePageInput');
  pageInput.max = pageCount;
  pageInput.value = expensePage;
  document.getElementById('expensePageCount').textContent = pageCount;
  document.getElementById('expensePreviousPage').disabled = expensePage <= 1;
  document.getElementById('expenseNextPage').disabled = expensePage >= pageCount;

  feedEl.innerHTML = visibleExpenses.map(exp => {
    const isSettle = exp.isSettlement;
    const displayValues = expenseValuesForBalance(exp, currentRoom);
    const splitMembers = Object.keys(exp.splits || {});
    const receiver = splitMembers[0] || '';
    const separateCurrency = currentRoom.currencyMode === 'separate'
      && displayValues.currency !== curr;
    const hasForeignCurrency = currentRoom.currencyMode !== 'separate'
      && exp.originalCurrency && exp.originalCurrency !== curr && exp.originalAmount;
    const foreignSubtitle = hasForeignCurrency
      ? `<span class="block text-[11px] font-medium text-indigo-600 dark:text-indigo-400 mt-0.5">${formatMoney(exp.originalAmount, exp.originalCurrency)} @ ${exp.exchangeRate}</span>`
      : separateCurrency
        ? `<span class="block text-[11px] font-medium text-indigo-600 dark:text-indigo-400 mt-0.5">${t('separateCurrencyLabel')}</span>`
        : '';

    const historyOpen = expandedHistory.has(exp.id);
    const canModify = isSignedIn && canModifyExpense(exp);
    const expenseActionLayout = canModify
      ? (isSettle ? 'has-delete-only' : 'has-edit-delete')
      : '';
    const splitTooltip = expenseSplitTooltip(exp, displayValues);
    const pendingSettlement = exp.isSettlement && exp.settlementStatus === 'pending';
    const receiverName = splitMembers[0] || '';
    const canConfirmSettlement = pendingSettlement
      && isSignedIn
      && String(receiverName).toLowerCase() === String(currentUser.username).toLowerCase();
    return `
      <div>
      <div class="group expense-row ${expenseActionLayout} relative flex items-center gap-2 sm:gap-3 p-2.5 sm:p-3.5 rounded-xl bg-slate-50/80 hover:bg-slate-100/80 dark:bg-slate-800/40 dark:hover:bg-slate-800/80 border border-slate-200/70 dark:border-slate-800 transition">
        <button type="button" aria-label="${escapeHtml(exp.title || getCategoryLabel(exp.category))}" aria-expanded="${historyOpen}"
          onclick="toggleExpenseHistory(${jsArg(exp.id)})"
          class="flex flex-1 min-w-0 items-center justify-between gap-2 sm:gap-3 pr-0 transition-transform duration-200 text-left rounded-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500">
          <span class="flex items-center gap-2 sm:gap-3 min-w-0 flex-1">
            ${profileAvatarHtml(exp.paidBy, 'w-8 h-8 sm:w-10 sm:h-10')}
            <span class="min-w-0 leading-tight">
              <span class="block text-[10px] sm:text-[11px] text-slate-400">${escapeHtml(formatExpenseDate(exp.date))}</span>
              <span class="block font-bold text-[13px] sm:text-sm text-slate-900 dark:text-white truncate mt-0.5">
                ${escapeHtml(exp.title || (isSettle ? t('settlementPaymentTitle') : ''))}
              </span>
              <span class="block text-[11px] sm:text-xs text-slate-500 dark:text-slate-400 truncate mt-0.5">
                ${isSettle
                  ? `${escapeHtml(exp.paidBy)} → ${escapeHtml(receiver)}`
                  : `<span class="inline-flex items-center gap-1.5">
                      <span>${escapeHtml(t('paidForLabel'))}</span>
                      <span class="inline-flex items-center">
                        ${splitMembers.slice(0, 5).map(member => `
                          <span class="-ml-1 first:ml-0">${profileAvatarHtml(member, 'w-5 h-5')}</span>
                        `).join('')}
                        ${splitMembers.length > 5 ? `<span class="ml-1 text-[10px]">+${splitMembers.length - 5}</span>` : ''}
                      </span>
                    </span>`
                }
              </span>
            </span>
          </span>

          <span class="expense-row-amount text-right shrink-0 transition-transform duration-200" ${splitTooltip ? `title="${escapeHtml(splitTooltip)}"` : ''}>
            <span class="block font-extrabold text-[13px] sm:text-sm ${isSettle ? 'text-emerald-600 dark:text-emerald-400' : 'text-slate-900 dark:text-white'}">
              ${formatMoney(displayValues.amount, displayValues.currency)}
            </span>
            ${foreignSubtitle}
            <span class="block text-[10px] sm:text-[11px] text-slate-400">${escapeHtml(getCategoryLabel(exp.category))}</span>
            ${pendingSettlement
              ? `<span class="block mt-1 px-1.5 py-0.5 rounded-md bg-amber-100 dark:bg-amber-950 text-[10px] font-semibold text-amber-700 dark:text-amber-300">${t('settlementPendingLabel')}</span>`
              : ''}
          </span>
        </button>

        ${canConfirmSettlement ? `
          <button type="button" onclick="confirmPendingSettlement(${jsArg(exp.id)})"
            class="px-2.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-semibold shrink-0 transition">
            ${t('settlementConfirmBtn')}
          </button>
        ` : ''}
        ${canModify ? `
          <div class="expense-row-actions flex items-center justify-end gap-0.5 shrink-0 w-16 sm:absolute sm:right-3.5 sm:top-1/2 sm:-translate-y-1/2 sm:w-auto transition-opacity duration-150">
            ${!isSettle ? `
              <button onclick="openExpenseModal(${jsArg(exp.id)})" title="${t('editTitle')}" class="w-8 h-8 flex items-center justify-center rounded-lg hover:bg-white dark:hover:bg-slate-700 text-slate-500 hover:text-indigo-600">
                ✏️
              </button>
            ` : '<span class="w-0 h-8 shrink-0" aria-hidden="true"></span>'}
            <button onclick="deleteExpense(${jsArg(exp.id)})" title="${t('deleteTitle')}" class="w-8 h-8 flex items-center justify-center rounded-lg hover:bg-white dark:hover:bg-slate-700 text-slate-500 hover:text-rose-600">
              🗑️
            </button>
          </div>
        ` : ''}
      </div>
      <div data-hist-id="${escapeHtml(exp.id)}" class="${historyOpen ? '' : 'hidden'} mt-1 ml-4 pl-3 border-l-2 border-slate-200 dark:border-slate-700 py-1">${historyOpen ? renderHistoryInner(exp.id) : ''}</div>
      </div>
    `;
  }).join('');

  // Load history lazily, only for rows the user has opened
  expandedHistory.forEach(id => ensureHistoryLoaded(id));
};

function updateCollapsibleDashboardCard(card, collapsed) {
  const list = document.getElementById(card === 'settlements' ? 'settlementsList' : 'memberBalancesList');
  const toggle = document.getElementById(`${card}CardToggle`);
  const more = document.getElementById(`${card}CardMore`);
  list.classList.toggle('max-h-40', collapsed);
  list.classList.toggle('overflow-hidden', collapsed);
  const hasHiddenContent = collapsed && list.scrollHeight > list.clientHeight;
  more.classList.toggle('hidden', !hasHiddenContent);
  more.classList.toggle('flex', hasHiddenContent);
  more.setAttribute('aria-label', t('expandCard'));
  more.setAttribute('aria-expanded', String(!collapsed));
  toggle.setAttribute('aria-expanded', String(!collapsed));
  toggle.setAttribute('aria-controls', list.id);
  toggle.setAttribute('aria-label', t(collapsed ? 'expandCard' : 'collapseCard'));
  toggle.title = t(collapsed ? 'expandCard' : 'collapseCard');
  toggle.textContent = collapsed ? '⌄' : '⌃';
}

// --- Expense Modal & Multi-Currency Splitting Logic ---
function getExpenseCurrency() {
  return document.getElementById('expCurrency').value || currentRoom.currency;
}

function syncExpenseCurrencyButton(currency) {
  const button = document.getElementById('expCurrencyButton');
  if (button) button.textContent = currency;
}

window.toggleExpenseCurrencyMenu = function() {
  const menu = document.getElementById('expCurrencyMenu');
  const button = document.getElementById('expCurrencyButton');
  const opening = menu.classList.contains('hidden');
  menu.classList.toggle('hidden', !opening);
  button.setAttribute('aria-expanded', String(opening));
};

window.selectExpenseCurrency = async function(currency) {
  const select = document.getElementById('expCurrency');
  select.value = currency;
  syncExpenseCurrencyButton(currency);
  document.getElementById('expCurrencyMenu').classList.add('hidden');
  document.getElementById('expCurrencyButton').setAttribute('aria-expanded', 'false');
  await handleExpenseCurrencyChange();
};

function getExpenseExchangeRate() {
  const expCurr = getExpenseCurrency();
  if (!currentRoom || expCurr === currentRoom.currency) return 1;
  const rate = parseFloat(document.getElementById('expExchangeRate').value);
  return (!isNaN(rate) && rate > 0) ? rate : 0;
}

window.handleExpenseCurrencyChange = async function(presetRate = null, rateSource = null) {
  if (!currentRoom) return;
  const groupCurr = currentRoom.currency;
  const expCurr = getExpenseCurrency();
  const fxBox = document.getElementById('fxRateBox');
  const rateInput = document.getElementById('expExchangeRate');
  const statusEl = document.getElementById('fxRateStatus');
  const modeNote = document.getElementById('fxCurrencyModeNote');

  if (expCurr === groupCurr) {
    fxBox.classList.add('hidden');
    modeNote.classList.add('hidden');
    rateInput.value = '1';
    updateConversionPreview();
    renderSplitDetails();
    return;
  }

  fxBox.classList.remove('hidden');
  modeNote.textContent = t('currencyModeRateNote');
  modeNote.classList.toggle('hidden', currentRoom.currencyMode !== 'separate');
  document.getElementById('fxRateTitle').textContent = t('exchangeRateTitle');
  document.getElementById('fxUnitPrefix').textContent = `1 ${getCurrencyCode(expCurr)} =`;
  document.getElementById('fxUnitSuffix').textContent = getCurrencyCode(groupCurr);

  if (presetRate !== null) {
    rateInput.value = presetRate;
    statusEl.textContent = rateSource || t('savedRateStatus');
    updateConversionPreview();
    renderSplitDetails();
    return;
  }

  statusEl.textContent = t('fetchingRateStatus');
  const { rate, source } = await fetchExchangeRate(expCurr, groupCurr);
  if (getExpenseCurrency() === expCurr) {
    rateInput.value = rate;
    statusEl.textContent = source === 'live' ? t('liveRateStatus') : t('defaultRateStatus');
    updateConversionPreview();
    renderSplitDetails();
  }
};

window.updateConversionPreview = function() {
  if (!currentRoom) return;
  const expCurr = getExpenseCurrency();
  const groupCurr = currentRoom.currency;
  if (expCurr === groupCurr) return;
  const rawAmt = parseFloat(document.getElementById('expAmount').value) || 0;
  const rate = getExpenseExchangeRate();
  const converted = rawAmt * rate;
  document.getElementById('fxConvertedPreview').textContent = `≈ ${formatMoney(converted, groupCurr)}`;
};

window.openExpenseModal = async function(editId = null) {
  if (!requireSignedIn()) return;
  const modal = document.getElementById('expenseModal');
  document.getElementById('editingExpenseId').value = editId || '';
  document.getElementById('splitValidationMsg').classList.add('hidden');

  const paidBySelect = document.getElementById('expPaidBy');
  paidBySelect.innerHTML = membersAlphabetically(currentRoom).map(m =>
    `<option value="${escapeHtml(m)}">${escapeHtml(m)}</option>`
  ).join('');

  if (editId) {
    const exp = currentRoom.expenses.find(x => x.id === editId);
    if (!exp) return;
    if (!canModifyExpense(exp)) {
      showToast(t('toastNotAllowedExpense'), "🔒");
      return;
    }
    document.getElementById('expenseModalTitle').textContent = t('editExpenseModalTitle');
    document.getElementById('saveExpenseBtn').textContent = t('updateExpenseBtn');
    document.getElementById('expTitle').value = exp.title;

    const expCurr = exp.originalCurrency || currentRoom.currency;
    const expAmt = exp.originalAmount !== undefined ? exp.originalAmount : exp.amount;
    document.getElementById('expCurrency').value = expCurr;
    syncExpenseCurrencyButton(expCurr);
    document.getElementById('expAmount').value = expAmt;
    const editDate = /^\d{4}-\d{2}-\d{2}$/.test(exp.date || '')
      ? `${exp.date}T00:00`
      : String(exp.date || '').replace(' ', 'T').slice(0, 16);
    document.getElementById('expDate').value = editDate;
    document.getElementById('expPaidBy').value = exp.paidBy;
    document.getElementById('expCategory').value = exp.category;

    await handleExpenseCurrencyChange(
      expCurr !== currentRoom.currency ? (exp.exchangeRate || getFallbackRate(expCurr, currentRoom.currency)) : 1,
      t('savedRateStatus')
    );

    const mode = exp.splitMode || 'equal';
    setSplitMode(mode, exp.originalSplits || exp.splits);
  } else {
    document.getElementById('expenseModalTitle').textContent = t('addExpenseModalTitle');
    document.getElementById('saveExpenseBtn').textContent = t('saveExpenseBtn');
    document.getElementById('expTitle').value = '';
    document.getElementById('expCurrency').value = currentRoom.currency;
    syncExpenseCurrencyButton(currentRoom.currency);
    document.getElementById('expAmount').value = '';
    const now = new Date();
    const localNow = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    document.getElementById('expDate').value = localNow;
    document.getElementById('expCategory').value = 'Transport';

    if (currentUser) {
      const matchedMember = currentRoom.members.find(m => m.toLowerCase() === currentUser.username.toLowerCase());
      if (matchedMember) paidBySelect.value = matchedMember;
    }

    await handleExpenseCurrencyChange();
    const quickSplitMembers = getQuickSplitMembers();
    const quickSplitSelection = quickSplitMembers.length
      ? Object.fromEntries(quickSplitMembers.map(member => [member, true]))
      : null;
    setSplitMode('selected', quickSplitSelection);
  }

  modal.classList.remove('hidden');
};

window.closeExpenseModal = function() {
  document.getElementById('expenseModal').classList.add('hidden');
};

window.setSplitMode = function(mode, existingSplits = null) {
  currentSplitMode = mode;
  ['equal', 'selected', 'exact'].forEach(m => {
    const btn = document.getElementById(`tabSplit${m.charAt(0).toUpperCase() + m.slice(1)}`);
    if (m === mode) {
      btn.className = "py-1.5 px-2 rounded-lg text-xs font-semibold bg-white dark:bg-slate-700 shadow-sm text-indigo-600 dark:text-indigo-300 transition";
    } else {
      btn.className = "py-1.5 px-2 rounded-lg text-xs font-semibold text-slate-600 dark:text-slate-400 transition";
    }
  });
  const repeatButton = document.getElementById('repeatSelectedSplitBtn');
  repeatButton.classList.toggle('hidden', mode !== 'selected' || getPreviousSplitSelection().length === 0);
  renderSplitDetails(existingSplits);
};

function previousSplitSelectionStorageKey() {
  if (!currentRoom || !currentUser || !currentUser.username) return null;
  return `splitmate_last_selected_split_${currentRoom.code}_${currentUser.username.toLowerCase()}`;
}

function getPreviousSplitSelection() {
  const key = previousSplitSelectionStorageKey();
  if (!key) return [];
  try {
    const saved = JSON.parse(localStorage.getItem(key) || '[]');
    return Array.isArray(saved)
      ? saved.filter(member => typeof member === 'string' && currentRoom.members.includes(member))
      : [];
  } catch (error) {
    console.warn("Could not read previous expense split selection:", error);
    return [];
  }
}

function savePreviousSplitSelection(members) {
  const key = previousSplitSelectionStorageKey();
  if (!key) return;
  try {
    localStorage.setItem(key, JSON.stringify(members));
  } catch (error) {
    console.warn("Could not save previous expense split selection:", error);
  }
}

window.applyPreviousSplitSelection = function() {
  const selection = new Set(getPreviousSplitSelection());
  document.querySelectorAll('.split-member-checkbox').forEach(checkbox => {
    checkbox.checked = selection.has(checkbox.value);
  });
  updateSplitPreview();
};

function renderSplitDetails(existingSplits = null) {
  const container = document.getElementById('splitDetailsContainer');
  const members = membersAlphabetically(currentRoom);
  const expCurr = getExpenseCurrency();
  const total = parseFloat(document.getElementById('expAmount').value) || 0;

  if (currentSplitMode === 'equal') {
    const perPerson = members.length ? total / members.length : 0;
    container.innerHTML = `
      <div class="text-xs text-slate-500 dark:text-slate-400 mb-2">${t('splitEquallyAmongAll', { n: members.length })}</div>
      ${members.map(m => `
        <div class="flex justify-between text-xs py-1 border-b border-slate-200/50 dark:border-slate-700/50 last:border-0">
          <span class="font-medium">${escapeHtml(m)}</span>
          <span class="font-bold text-slate-700 dark:text-slate-200">${formatMoney(perPerson, expCurr)}</span>
        </div>
      `).join('')}
    `;
  } else if (currentSplitMode === 'selected') {
    const preselected = existingSplits ? Object.keys(existingSplits) : [];
    container.innerHTML = members.map(m => {
      const checked = preselected.includes(m) ? 'checked' : '';
      return `
        <label class="flex items-center justify-between text-xs py-1.5 cursor-pointer">
          <span class="flex items-center gap-2 font-medium">
            <input type="checkbox" value="${escapeHtml(m)}" ${checked} onchange="updateSplitPreview()"
              class="split-member-checkbox rounded text-indigo-600 focus:ring-indigo-500" />
            ${escapeHtml(m)}
          </span>
          <span class="selected-share-amount font-bold text-slate-500">0.00</span>
        </label>
      `;
    }).join('');
    updateSplitPreview();
  } else if (currentSplitMode === 'exact') {
    container.innerHTML = `
      <div class="flex justify-between items-center text-xs text-slate-500 mb-2">
        <span>${t('enterExactShares', { curr: expCurr, total: formatMoney(total, expCurr) })}</span>
      </div>
      ${members.map(m => {
        const val = existingSplits && existingSplits[m] !== undefined ? existingSplits[m] : '';
        return `
          <div class="flex items-center justify-between gap-2 text-xs py-1">
            <span class="font-medium">${escapeHtml(m)}</span>
            <div class="flex items-center gap-1">
              <span class="text-slate-400">${expCurr}</span>
              <input type="number" step="0.01" min="0" data-member="${escapeHtml(m)}" value="${val}" placeholder="0.00"
                oninput="updateSplitPreview()"
                class="exact-share-input w-24 px-2 py-1 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-right font-semibold" />
            </div>
          </div>
        `;
      }).join('')}
      <div id="exactRemainingIndicator" class="text-right text-xs font-bold pt-1 text-slate-500"></div>
    `;
    updateSplitPreview();
  }
}

window.updateSplitPreview = function() {
  if (!currentRoom) return;
  const expCurr = getExpenseCurrency();
  const total = parseFloat(document.getElementById('expAmount').value) || 0;

  if (currentSplitMode === 'equal') {
    renderSplitDetails();
  } else if (currentSplitMode === 'selected') {
    const checkboxes = Array.from(document.querySelectorAll('.split-member-checkbox'));
    const checkedCount = checkboxes.filter(cb => cb.checked).length;
    const share = checkedCount > 0 ? total / checkedCount : 0;
    checkboxes.forEach(cb => {
      const label = cb.closest('label').querySelector('.selected-share-amount');
      label.textContent = cb.checked ? formatMoney(share, expCurr) : formatMoney(0, expCurr);
    });
  } else if (currentSplitMode === 'exact') {
    const inputs = Array.from(document.querySelectorAll('.exact-share-input'));
    const sum = inputs.reduce((acc, inp) => acc + (parseFloat(inp.value) || 0), 0);
    const diff = Math.round((total - sum) * 100) / 100;
    const ind = document.getElementById('exactRemainingIndicator');
    if (ind) {
      if (Math.abs(diff) < 0.01) {
        ind.textContent = t('exactMatchLabel');
        ind.className = "text-right text-xs font-bold pt-1 text-emerald-600 dark:text-emerald-400";
      } else if (diff > 0) {
        ind.textContent = `${t('remainingLabel')} ${formatMoney(diff, expCurr)}`;
        ind.className = "text-right text-xs font-bold pt-1 text-amber-600 dark:text-amber-400";
      } else {
        ind.textContent = `${t('overByLabel')} ${formatMoney(Math.abs(diff), expCurr)}`;
        ind.className = "text-right text-xs font-bold pt-1 text-rose-500";
      }
    }
  }
};

window.handleSaveExpense = async function(e) {
  e.preventDefault();
  if (!requireSignedIn()) return;
  const editId = document.getElementById('editingExpenseId').value;
  const title = document.getElementById('expTitle').value.trim();
  const expCurr = getExpenseCurrency();
  const groupCurr = currentRoom.currency;
  const originalAmount = Math.round((parseFloat(document.getElementById('expAmount').value) || 0) * 100) / 100;
  const date = document.getElementById('expDate').value;
  const paidBy = document.getElementById('expPaidBy').value;
  const category = document.getElementById('expCategory').value;

  if (originalAmount <= 0 || !title) return;

  const rate = expCurr === groupCurr ? 1 : getExpenseExchangeRate();
  if (rate <= 0) {
    showToast(t('toastValidExchangeRate'), "⚠️");
    return;
  }

  const originalSplits = {};
  let selectedSplitMembers = [];
  if (currentSplitMode === 'equal') {
    const n = currentRoom.members.length;
    const base = Math.floor((originalAmount / n) * 100) / 100;
    let remainder = Math.round((originalAmount - base * n) * 100);
    currentRoom.members.forEach((m) => {
      originalSplits[m] = Math.round((base + (remainder > 0 ? 0.01 : 0)) * 100) / 100;
      if (remainder > 0) remainder--;
    });
  } else if (currentSplitMode === 'selected') {
    selectedSplitMembers = Array.from(document.querySelectorAll('.split-member-checkbox'))
      .filter(cb => cb.checked)
      .map(cb => cb.value);
    if (selectedSplitMembers.length === 0) {
      showToast(t('toastSelectOneFriend'), "⚠️");
      return;
    }
    const n = selectedSplitMembers.length;
    const base = Math.floor((originalAmount / n) * 100) / 100;
    let remainder = Math.round((originalAmount - base * n) * 100);
    selectedSplitMembers.forEach(m => {
      originalSplits[m] = Math.round((base + (remainder > 0 ? 0.01 : 0)) * 100) / 100;
      if (remainder > 0) remainder--;
    });
  } else if (currentSplitMode === 'exact') {
    const inputs = Array.from(document.querySelectorAll('.exact-share-input'));
    let sum = 0;
    inputs.forEach(inp => {
      const val = Math.round((parseFloat(inp.value) || 0) * 100) / 100;
      if (val > 0) {
        originalSplits[inp.dataset.member] = val;
        sum += val;
      }
    });
    if (Math.abs(sum - originalAmount) > 0.01) {
      showToast(t('toastExactMismatch', {
        sum: formatMoney(sum, expCurr),
        total: formatMoney(originalAmount, expCurr)
      }), "⚠️");
      return;
    }
  }

  const groupAmount = expCurr === groupCurr
    ? originalAmount
    : Math.round(originalAmount * rate * 100) / 100;

  const groupSplits = {};
  if (expCurr === groupCurr) {
    Object.assign(groupSplits, originalSplits);
  } else {
    const entries = Object.entries(originalSplits);
    let allocated = 0;
    entries.forEach(([member, origShare], idx) => {
      if (idx === entries.length - 1) {
        groupSplits[member] = Math.round((groupAmount - allocated) * 100) / 100;
      } else {
        const convertedShare = Math.round(origShare * rate * 100) / 100;
        groupSplits[member] = convertedShare;
        allocated = Math.round((allocated + convertedShare) * 100) / 100;
      }
    });
  }

  const nowMs = Date.now();
  const actor = currentUser ? currentUser.username : '';

  const existingExp = editId ? (currentRoom.expenses || []).find(x => x.id === editId) : null;
  let expenseObj;
  if (editId) {
    expenseObj = {
      ...(existingExp || {}),
      id: editId,
      title,
      amount: groupAmount,
      originalAmount,
      originalCurrency: expCurr,
      exchangeRate: rate,
      date,
      paidBy,
      category,
      splitMode: currentSplitMode,
      splits: groupSplits,
      originalSplits,
      createdBy: (existingExp && (existingExp.createdBy || existingExp.addedBy)) || actor,
      createdAt: (existingExp && existingExp.createdAt) || nowMs,
      updatedBy: actor,
      updatedAt: nowMs,
      isSettlement: false
    };
  } else {
    expenseObj = {
      id: `exp_${nowMs}_${Math.random().toString(36).slice(2, 6)}`,
      title,
      amount: groupAmount,
      originalAmount,
      originalCurrency: expCurr,
      exchangeRate: rate,
      date,
      paidBy,
      category,
      splitMode: currentSplitMode,
      splits: groupSplits,
      originalSplits,
      createdBy: actor,
      createdAt: nowMs,
      updatedBy: null,
      updatedAt: null,
      isSettlement: false
    };
  }

  const submitBtn = e && e.target ? e.target.querySelector('button[type="submit"]') : null;
  if (submitBtn) submitBtn.disabled = true;
  let saved = false;
  try {
    saved = await saveExpense(expenseObj);
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
  if (!saved) return;
  if (currentSplitMode === 'selected') savePreviousSplitSelection(selectedSplitMembers);
  showToast(saved === 'queued'
    ? t('toastChangesQueued')
    : (editId ? t('toastExpenseUpdated') : t('toastExpenseAdded')));
  closeExpenseModal();
  renderDashboard();
};

let pendingSettlement = null;

window.openSettlementModal = async function(from, to, amount, currency) {
  if (!requireSignedIn() || !currentRoom) return;
  const username = String(currentUser.username).toLowerCase();
  const debtor = String(from).toLowerCase() === username;
  const creditor = String(to).toLowerCase() === username;
  if (!debtor && !creditor) return;
  const currentSettlements = computeBalancesAndDebts(currentRoom).settlements;
  const currencies = currentRoom.currencyMode === 'separate'
    ? Array.from(new Set(currentSettlements
      .filter(settlement => settlement.from === from && settlement.to === to)
      .map(settlement => settlement.currency)))
    : Object.keys(CURRENCY_META);
  if (!currencies.includes(currency)) currencies.unshift(currency);
  pendingSettlement = { from, to, baseCap: amount, maxAmount: amount, rate: 1 };
  pendingSettlement.mode = debtor && !creditor ? 'pending' : 'confirmed';
  document.getElementById('settlementRequestBtn').classList.toggle('hidden', pendingSettlement.mode !== 'pending');
  document.getElementById('settlementSaveBtn').classList.toggle('hidden', pendingSettlement.mode !== 'confirmed');
  document.getElementById('settlementFrom').textContent = from;
  document.getElementById('settlementTo').textContent = to;
  document.getElementById('settlementTitle').value = t('settlementDefaultTitle', { from, to });
  const currencySelect = document.getElementById('settlementCurrency');
  currencySelect.innerHTML = currencies.map(item =>
    `<option value="${escapeHtml(item)}">${escapeHtml(item)} (${escapeHtml(getCurrencyCode(item))})</option>`
  ).join('');
  currencySelect.value = currency;
  document.getElementById('settlementAmount').value = amount.toFixed(2);
  document.getElementById('settlementModal').classList.remove('hidden');
  await handleSettlementCurrencyChange();
};

window.closeSettlementModal = function() {
  pendingSettlement = null;
  document.getElementById('settlementModal').classList.add('hidden');
};

window.handleSettlementCurrencyChange = async function() {
  if (!pendingSettlement || !currentRoom) return;
  const state = pendingSettlement;
  const currency = document.getElementById('settlementCurrency').value;
  const requestId = state.rateRequest = (state.rateRequest || 0) + 1;
  const saveButton = document.getElementById('settlementSaveBtn');
  saveButton.disabled = true;
  const currencyMode = currentRoom.currencyMode === 'separate' ? 'separate' : 'base';
  let nativeDebt = state.baseCap;
  if (currencyMode === 'separate') {
    const transfer = computeBalancesAndDebts(currentRoom).settlements.find(settlement =>
      settlement.from === state.from && settlement.to === state.to && settlement.currency === currency
    );
    if (!transfer) {
      state.maxAmount = 0;
      document.getElementById('settlementAmount').value = '';
      document.getElementById('settlementMaxHint').textContent = t('settlementCurrencyUnavailable');
      return;
    }
    nativeDebt = transfer.amount;
  }

  const rateResult = currency === currentRoom.currency
    ? { rate: 1, source: 'same' }
    : await fetchExchangeRate(currency, currentRoom.currency);
  if (!pendingSettlement || pendingSettlement !== state || state.rateRequest !== requestId) return;
  saveButton.disabled = false;
  state.rate = rateResult.rate;
  state.maxAmount = currencyMode === 'separate'
    ? nativeDebt
    : Math.floor((nativeDebt / rateResult.rate + 1e-8) * 100) / 100;

  const fxBox = document.getElementById('settlementFxBox');
  const showRate = currency !== currentRoom.currency && currencyMode === 'base';
  fxBox.classList.toggle('hidden', !showRate);
  if (showRate) {
    document.getElementById('settlementFxLabel').textContent = t('settlementFxRateLabel');
    document.getElementById('settlementFxStatus').textContent = rateResult.source === 'live'
      ? t('settlementFxLive')
      : t('settlementFxFallback');
    document.getElementById('settlementFxFrom').textContent = `1 ${getCurrencyCode(currency)} =`;
    document.getElementById('settlementExchangeRate').value = rateResult.rate;
    document.getElementById('settlementFxTo').textContent = getCurrencyCode(currentRoom.currency);
  }
  document.getElementById('settlementAmount').value = state.maxAmount.toFixed(2);
  updateSettlementAmountLimit();
};

window.updateSettlementAmountLimit = function() {
  if (!pendingSettlement) return;
  const currency = document.getElementById('settlementCurrency').value;
  const rateInput = document.getElementById('settlementExchangeRate');
  const rate = currency === currentRoom.currency || currentRoom.currencyMode === 'separate'
    ? pendingSettlement.rate
    : Number(rateInput.value);
  if (!Number.isFinite(rate) || rate <= 0) return;
  if (currentRoom.currencyMode !== 'separate') {
    pendingSettlement.rate = rate;
    pendingSettlement.maxAmount = Math.floor((pendingSettlement.baseCap / rate + 1e-8) * 100) / 100;
  }
  const cap = pendingSettlement.maxAmount;
  document.getElementById('settlementAmount').max = cap.toFixed(2);
  document.getElementById('settlementMaxHint').textContent = t('settlementMaxHint', {
    amount: formatMoney(cap, currency)
  });
};

window.saveSettlementPayment = async function(event, requestedStatus = null) {
  if (event && event.preventDefault) event.preventDefault();
  if (!requireSignedIn() || !currentRoom || !pendingSettlement) return;
  const state = pendingSettlement;
  const status = requestedStatus || 'confirmed';
  const username = String(currentUser.username).toLowerCase();
  if (status === 'pending' && String(state.to).toLowerCase() === username) return;
  if (status === 'confirmed' && String(state.from).toLowerCase() !== username && String(state.to).toLowerCase() !== username) return;
  const from = state.from;
  const to = state.to;
  const currency = document.getElementById('settlementCurrency').value;
  const amount = Math.round(Number(document.getElementById('settlementAmount').value) * 100) / 100;
  const title = document.getElementById('settlementTitle').value.trim();
  const rate = currency === currentRoom.currency || currentRoom.currencyMode === 'separate'
    ? state.rate
    : Number(document.getElementById('settlementExchangeRate').value);
  const baseAmount = Math.round(amount * rate * 100) / 100;
  if (!title || !Number.isFinite(amount) || amount <= 0 || !Number.isFinite(rate) || rate <= 0
    || amount > state.maxAmount + 0.001
    || (currentRoom.currencyMode !== 'separate' && baseAmount > state.baseCap + 0.001)) {
    showToast(t('settlementAmountLimitError'), "⚠️");
    return;
  }


  const nowMs = Date.now();
  const actor = currentUser ? currentUser.username : '';
  const settlementObj = {
    id: `settle_${nowMs}_${Math.random().toString(36).slice(2, 6)}`,
    title,
    amount: baseAmount,
    originalAmount: amount,
    originalCurrency: currency,
    exchangeRate: rate,
    date: (() => {
      const now = new Date();
      return new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    })(),
    paidBy: from,
    category: 'Settlement',
    splitMode: 'exact',
    splits: { [to]: baseAmount },
    originalSplits: { [to]: amount },
    createdBy: actor,
    createdAt: nowMs,
    updatedBy: null,
    updatedAt: null,
    isSettlement: true,
    settlementStatus: status,
    settlementRequestedBy: status === 'pending' ? actor : '',
    settlementConfirmedBy: status === 'confirmed' ? actor : '',
    settlementConfirmedAt: status === 'confirmed' ? nowMs : null
  };
  const submit = event.submitter;
  if (submit) submit.disabled = true;
  let saved = false;
  try {
    saved = await saveExpense(settlementObj);
  } finally {
    if (submit) submit.disabled = false;
  }
  if (!saved) return;
  closeSettlementModal();
  renderDashboard();
  if (saved === 'queued') {
    showToast(t('toastChangesQueued'));
    return;
  }
  if (status === 'pending') {
    showToast(t('settlementRequestSent'), "⏳");
  } else {
    showToast(t('toastSettlementPartialRecorded', {
      from,
      to,
      amount: formatMoney(amount, currency)
    }), "🤝");
  }
};

window.confirmPendingSettlement = async function(id) {
  if (!requireSignedIn() || !currentRoom) return;
  const existing = (currentRoom.expenses || []).find(exp => exp.id === id);
  if (!existing || !existing.isSettlement || existing.settlementStatus !== 'pending') return;
  const receiver = Object.keys(existing.originalSplits && Object.keys(existing.originalSplits).length
    ? existing.originalSplits
    : existing.splits || {})[0];
  if (!receiver || String(receiver).toLowerCase() !== String(currentUser.username).toLowerCase()) return;
  const nowMs = Date.now();
  const confirmed = {
    ...existing,
    settlementStatus: 'confirmed',
    settlementConfirmedBy: currentUser.username,
    settlementConfirmedAt: nowMs,
    updatedBy: currentUser.username,
    updatedAt: nowMs
  };
  const saved = await saveExpense(confirmed, { action: 'edited', before: existing });
  if (!saved) return;
  showToast(saved === 'queued' ? t('toastChangesQueued') : t('settlementConfirmed'), "🤝");
  renderDashboard();
};

window.deleteExpense = async function(id) {
  if (!requireSignedIn()) return;
  if (!confirm(t('confirmDeleteEntry'))) return;
  const deleted = await deleteExpenseFromRoom(id);
  if (!deleted) return;
  renderDashboard();
  showToast(deleted === 'queued' ? t('toastChangesQueued') : t('toastEntryDeleted'), "🗑️");
};

// --- Boot App ---
(async function boot() {
  applyStaticTranslations();
  // Remove leftovers of the old browser-side login (saved session, cached password hashes)
  localStorage.removeItem('splitmate_user');
  localStorage.removeItem('splitmate_users_local');
  await initCloud();

  // Drop recent groups that no longer exist in the cloud
  if (cloudReady && db) {
    const recents = JSON.parse(localStorage.getItem('splitmate_recents') || '[]');
    for (const r of recents) {
      await loadRoomByCode(r.code, { withExpenses: false });
    }
  }
  renderDraftMembers();
  renderRecentRooms();

  const params = new URLSearchParams(window.location.search);
  const roomCode = params.get('room');
  if (roomCode) {
    const room = await loadRoomByCode(roomCode);
    if (room) {
      openRoom(room);
    } else {
      showToast(t('toastGroupNotFound'), "⚠️");
    }
  }
})();
