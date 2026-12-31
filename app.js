/**
 * Security Work Schedule
 * Production Web Portal Application
 * Complete implementation for Continental Tyres Security Schedule
 */

const { createApp, ref, computed, watch, onMounted, onBeforeUnmount } = Vue;

// อ่าน localStorage แบบปลอดภัย: ถ้าข้อมูลเสีย/อ่านไม่ได้ ให้ใช้ค่า fallback แทนที่จะทำให้ทั้งเว็บล่ม
function safeParse(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch (e) {
    console.warn('ข้อมูลใน localStorage เสียหาย (' + key + ') ใช้ค่าเริ่มต้นแทน', e);
    return fallback;
  }
}

// มาตรฐาน GDDL 5/2: ทำงานไม่เกิน 5 วัน และไม่เกิน 60 ชั่วโมงต่อสัปดาห์ (จันทร์-อาทิตย์)
const GDDL_MAX_WEEK_HOURS = 60;
const GDDL_MAX_WEEK_DAYS = 5;

// รหัส PIN ก่อนเข้าดูตาราง (หน้าล็อกฝั่งเบราว์เซอร์ เปลี่ยนรหัสได้ที่นี่)
const ACCESS_PIN = '5353';
const PIN_REMEMBER_DAYS = 30; // ถ้าติ๊ก "จำเครื่องนี้" จะไม่ต้องใส่ซ้ำกี่วัน
const PIN_MAX_FAILS = 5;      // ใส่ผิดเกินนี้จะถูกหน่วงเวลา
const PIN_LOCK_SECONDS = 30;

// =========================================================================
// FIREBASE (ระบบกลาง) — เปิดใช้เมื่อโหลด Firebase SDK + firebase-config.js สำเร็จ
// ถ้าไม่มี/โหลดไม่ได้ ระบบจะกลับไปทำงานแบบเดิม คือเก็บใน localStorage ของเครื่องนั้น
// =========================================================================
const FB_WINDOW = typeof window !== 'undefined' ? window : {};
let CLOUD_ENABLED = !!(FB_WINDOW.firebase && FB_WINDOW.FIREBASE_CONFIG && FB_WINDOW.FIREBASE_CONFIG.apiKey);
let fbAuth = null;
let fbDb = null;
if (CLOUD_ENABLED) {
  try {
    FB_WINDOW.firebase.initializeApp(FB_WINDOW.FIREBASE_CONFIG);
    fbAuth = FB_WINDOW.firebase.auth();
    fbDb = FB_WINDOW.firebase.firestore();
  } catch (e) {
    console.error('เริ่มต้น Firebase ไม่สำเร็จ ใช้โหมดเครื่องนี้แทน', e);
    CLOUD_ENABLED = false;
  }
}
// Firebase Auth ต้องใช้อีเมล: แปลง username -> username@sws.local (ไม่ใช่อีเมลจริง)
const EMAIL_DOMAIN = 'sws.local';
const USERNAME_RE = /^[a-z0-9._-]{3,30}$/;
const usernameToEmail = u => `${String(u).trim().toLowerCase()}@${EMAIL_DOMAIN}`;
// แปลงเป็น object ธรรมดา (ตัด Vue proxy / undefined) ก่อนส่งเข้า Firestore
const plain = x => JSON.parse(JSON.stringify(x));

createApp({
  setup() {
    // Current Active Tab
    const currentTab = ref('schedule'); 
    // Tabs: 'schedule' | 'leave_replace' | 'permanent_roster' | 'personal' | 'billing' | 'admin_settings'

    // =========================================================================
    // 0. PIN GATE (หน้าใส่รหัสก่อนเข้าดูตาราง)
    // =========================================================================
    const pinUnlocked = ref((() => {
      const ok = safeParse('sws_pin_ok', null);
      return !!(ok && ok.until > Date.now());
    })());
    const pinInput = ref('');
    const pinError = ref('');
    const pinRemember = ref(true);
    let pinFails = 0;
    let pinLockedUntil = 0;

    function submitPin() {
      const now = Date.now();
      if (now < pinLockedUntil) {
        pinError.value = `ใส่รหัสผิดหลายครั้ง กรุณารออีก ${Math.ceil((pinLockedUntil - now) / 1000)} วินาที`;
        return;
      }
      if (pinInput.value.trim() === ACCESS_PIN) {
        pinFails = 0;
        pinError.value = '';
        pinInput.value = '';
        pinUnlocked.value = true;
        if (pinRemember.value) {
          localStorage.setItem('sws_pin_ok', JSON.stringify({ until: now + PIN_REMEMBER_DAYS * 86400000 }));
        }
        return;
      }
      pinInput.value = '';
      pinFails++;
      if (pinFails >= PIN_MAX_FAILS) {
        pinFails = 0;
        pinLockedUntil = now + PIN_LOCK_SECONDS * 1000;
        pinError.value = `ใส่รหัสผิดหลายครั้ง กรุณารอ ${PIN_LOCK_SECONDS} วินาที`;
      } else {
        pinError.value = '❌ รหัส PIN ไม่ถูกต้อง';
      }
    }

    function lockApp() {
      if (!finishScheduleEditBeforeNavigation()) return;
      localStorage.removeItem('sws_pin_ok');
      pinUnlocked.value = false;
      pinInput.value = '';
      pinError.value = '';
      currentTab.value = 'schedule';
    }

    // =========================================================================
    // 4. USER AUTHENTICATION & RBAC (Admin & Supervisor Approval Flow)
    // =========================================================================
    const currentUser = ref(null); // null = General Guard (View only)
    const showLoginModal = ref(false);
    const showRegisterModal = ref(false);
    const loginForm = ref({ username: '', password: '' });
    const registerForm = ref({ username: '', password: '', code: '', name: '', role: 'SUPERVISOR', phone: '' });

    // Seeded Users in LocalStorage
    const defaultUsers = [
      {
        username: 'admin',
        password: 'password', // Default Site Manager password
        name: 'นายอัครเดช เจริญสุข',
        code: 'SE2403575',
        role: 'ADMIN',
        position: 'Site Manager',
        status: 'ACTIVE',
        approvedAt: '2026-01-01'
      },
      {
        username: 'sup_usman',
        password: 'password',
        name: 'นายอุสมาน แลยะลี',
        code: 'SE2400110',
        role: 'SUPERVISOR',
        position: 'Senior Supervisor',
        status: 'ACTIVE',
        approvedAt: '2026-01-01'
      }
    ];

    const userAccounts = ref([]);
    const cloudStatus = ref(CLOUD_ENABLED ? 'connecting' : 'local'); // local | connecting | online | error
    const authReady = ref(!CLOUD_ENABLED);
    let suppressAuthEvents = false;
    let unsubUsers = null;

    function initUsers() {
      if (CLOUD_ENABLED) {
        // โหมดระบบกลาง: ไม่มีบัญชี/รหัสผ่านฝังในโค้ด ล็อกอินผ่าน Firebase Authentication
        userAccounts.value = [];
        fbAuth.onAuthStateChanged(async fbUser => {
          if (suppressAuthEvents) return;
          if (fbUser) {
            await establishSession(fbUser, false);
          } else {
            currentUser.value = null;
            refreshUsersSubscription();
          }
          authReady.value = true;
        });
        return;
      }

      const saved = safeParse('sws_user_accounts', null);
      if (Array.isArray(saved) && saved.length) {
        userAccounts.value = saved;
      } else {
        userAccounts.value = defaultUsers;
        saveUsers();
      }

      // Restore session: เก็บเฉพาะ username (ไม่เก็บรหัสผ่านไว้ใน session) แล้วค้นหาบัญชีล่าสุดทุกครั้ง
      // บัญชีที่ถูกระงับ/ลบ จะไม่ถูกกู้สิทธิ์กลับมา (รองรับ session แบบเก่าที่เก็บเป็น object ด้วย)
      const rawSession = safeParse('sws_active_session', null);
      const sessionUsername = typeof rawSession === 'string' ? rawSession : (rawSession && rawSession.username);
      if (sessionUsername) {
        const u = userAccounts.value.find(a => a.username === sessionUsername && a.status === 'ACTIVE');
        if (u) {
          currentUser.value = u;
        } else {
          localStorage.removeItem('sws_active_session');
        }
      }
    }

    function saveUsers() {
      localStorage.setItem('sws_user_accounts', JSON.stringify(userAccounts.value));
    }

    const isAdmin = computed(() => currentUser.value && currentUser.value.role === 'ADMIN');
    const isSupervisor = computed(() => currentUser.value && (currentUser.value.role === 'SUPERVISOR' || currentUser.value.role === 'ADMIN'));
    const isGuardViewer = computed(() => !currentUser.value);

    // Admin เท่านั้นที่ฟังรายชื่อบัญชีทั้งหมดได้ (Rules บังคับอีกชั้น)
    function refreshUsersSubscription() {
      if (!CLOUD_ENABLED) return;
      if (unsubUsers) { unsubUsers(); unsubUsers = null; }
      if (isAdmin.value) {
        unsubUsers = fbDb.collection('users').onSnapshot(snap => {
          userAccounts.value = snap.docs
            .map(d => ({ uid: d.id, ...d.data() }))
            .sort((x, y) => String(x.username).localeCompare(String(y.username)));
        }, err => console.warn('อ่านรายชื่อบัญชีไม่ได้', err));
      } else {
        userAccounts.value = [];
      }
    }

    // ตรวจสิทธิ์จากเอกสาร users/{uid} ใน Firestore แล้วตั้ง currentUser (ใช้ทั้งตอนล็อกอินและตอนเปิดเว็บซ้ำ)
    async function establishSession(fbUser, interactive) {
      let profile = null;
      try {
        const snap = await fbDb.collection('users').doc(fbUser.uid).get();
        profile = snap.exists ? { uid: fbUser.uid, ...snap.data() } : null;
      } catch (e) {
        console.warn('อ่านข้อมูลสิทธิ์ไม่ได้', e);
      }
      let problem = null;
      if (!profile) problem = '❌ บัญชีนี้ยังไม่มีข้อมูลสิทธิ์ในระบบ กรุณาติดต่อ Site Manager';
      else if (profile.status === 'PENDING') problem = '⏳ บัญชี Supervisor นี้กำลังรอการอนุมัติจาก Admin (Site Manager)\nกรุณาติดต่อ Site Manager เพื่อเปิดใช้งานระบบ';
      else if (profile.status !== 'ACTIVE') problem = '🚫 บัญชีนี้ถูกระงับสิทธิ์การใช้งาน กรุณาติดต่อ Site Manager';

      if (problem) {
        try { await fbAuth.signOut(); } catch (e) { /* ignore */ }
        currentUser.value = null;
        refreshUsersSubscription();
        if (interactive) alert(problem);
        return false;
      }
      currentUser.value = profile;
      refreshUsersSubscription();
      return true;
    }

    function handleLogin() {
      return CLOUD_ENABLED ? handleLoginCloud() : handleLoginLocal();
    }

    async function handleLoginCloud() {
      const username = loginForm.value.username.trim().toLowerCase();
      const password = loginForm.value.password;
      if (!username || !password) {
        alert('⚠️ กรุณากรอกชื่อผู้ใช้และรหัสผ่าน');
        return;
      }
      suppressAuthEvents = true;
      try {
        const cred = await fbAuth.signInWithEmailAndPassword(usernameToEmail(username), password);
        const ok = await establishSession(cred.user, true);
        if (ok) {
          showLoginModal.value = false;
          loginForm.value = { username: '', password: '' };
          alert(`✅ ยินดีต้อนรับคุณ ${currentUser.value.name} เข้าสู่ระบบ (${currentUser.value.role === 'ADMIN' ? 'Site Manager / Admin' : 'Supervisor'})`);
        }
      } catch (e) {
        const code = e && e.code;
        if (code === 'auth/too-many-requests') alert('🚫 ลองผิดหลายครั้งเกินไป กรุณารอสักครู่แล้วลองใหม่');
        else if (code === 'auth/network-request-failed') alert('📡 เชื่อมต่ออินเทอร์เน็ตไม่ได้ กรุณาลองใหม่');
        else alert('❌ ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง');
      } finally {
        suppressAuthEvents = false;
        authReady.value = true;
      }
    }

    function handleLoginLocal() {
      const u = userAccounts.value.find(
        acc => acc.username.toLowerCase() === loginForm.value.username.trim().toLowerCase() && 
               acc.password === loginForm.value.password.trim()
      );

      if (!u) {
        alert('❌ ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง');
        return;
      }

      if (u.status === 'PENDING') {
        alert('⏳ บัญชี Supervisor นี้กำลังรอการอนุมัติจาก Admin (Site Manager)\nกรุณาติดต่อ Site Manager เพื่อเปิดใช้งานระบบ');
        return;
      }

      if (u.status === 'SUSPENDED') {
        alert('🚫 บัญชีนี้ถูกระงับสิทธิ์การใช้งาน กรุณาติดต่อ Site Manager');
        return;
      }

      currentUser.value = u;
      localStorage.setItem('sws_active_session', JSON.stringify(u.username));
      showLoginModal.value = false;
      loginForm.value = { username: '', password: '' };
      alert(`✅ ยินดีต้อนรับคุณ ${u.name} เข้าสู่ระบบ (${u.role === 'ADMIN' ? 'Site Manager / Admin' : 'Supervisor'})`);
    }

    function handleRegister() {
      return CLOUD_ENABLED ? handleRegisterCloud() : handleRegisterLocal();
    }

    async function handleRegisterCloud() {
      const f = registerForm.value;
      const username = f.username.trim().toLowerCase();
      if (!username || !f.password || !f.code.trim() || !f.name.trim()) {
        alert('⚠️ กรุณากรอกข้อมูลให้ครบทุกช่อง');
        return;
      }
      if (!USERNAME_RE.test(username)) {
        alert('⚠️ ชื่อผู้ใช้ต้องเป็นตัวอักษรภาษาอังกฤษพิมพ์เล็ก ตัวเลข จุด ขีดกลาง หรือขีดล่าง ความยาว 3-30 ตัว (เช่น sup_somchai)');
        return;
      }
      if (f.password.length < 6) {
        alert('⚠️ รหัสผ่านต้องยาวอย่างน้อย 6 ตัวอักษร');
        return;
      }
      suppressAuthEvents = true;
      try {
        const cred = await fbAuth.createUserWithEmailAndPassword(usernameToEmail(username), f.password);
        await fbDb.collection('users').doc(cred.user.uid).set({
          username,
          name: f.name.trim(),
          code: f.code.trim(),
          role: 'SUPERVISOR',
          position: 'Supervisor',
          phone: (f.phone || '').trim(),
          status: 'PENDING', // ต้องให้ Admin อนุมัติ
          registeredAt: new Date().toISOString()
        });
        await fbAuth.signOut();
        showRegisterModal.value = false;
        registerForm.value = { username: '', password: '', code: '', name: '', role: 'SUPERVISOR', phone: '' };
        alert('📝 ลงทะเบียน Supervisor สำเร็จเรียบร้อย!\nสถานะปัจจุบัน: "รอการอนุมัติ (Pending)"\nกรุณาแจ้ง Site Manager (Admin) เพื่อทำการอนุมัติบัญชีของคุณ');
      } catch (e) {
        const code = e && e.code;
        if (code === 'auth/email-already-in-use') alert('❌ ชื่อผู้ใช้นี้มีในระบบแล้ว กรุณาใช้ชื่ออื่น');
        else if (code === 'auth/weak-password') alert('⚠️ รหัสผ่านง่ายเกินไป (ต้องยาวอย่างน้อย 6 ตัวอักษร)');
        else if (code === 'auth/network-request-failed') alert('📡 เชื่อมต่ออินเทอร์เน็ตไม่ได้ กรุณาลองใหม่');
        else alert('⚠️ ลงทะเบียนไม่สำเร็จ กรุณาแจ้ง Site Manager\n(' + ((e && (e.code || e.message)) || 'unknown') + ')');
        try { await fbAuth.signOut(); } catch (e2) { /* ignore */ }
      } finally {
        suppressAuthEvents = false;
      }
    }

    function handleRegisterLocal() {
      if (!registerForm.value.username || !registerForm.value.password || !registerForm.value.code || !registerForm.value.name) {
        alert('⚠️ กรุณากรอกข้อมูลให้ครบทุกช่อง');
        return;
      }

      const exists = userAccounts.value.some(
        acc => acc.username.toLowerCase() === registerForm.value.username.trim().toLowerCase()
      );
      if (exists) {
        alert('❌ ชื่อผู้ใช้นี้มีในระบบแล้ว กรุณาใช้ชื่ออื่น');
        return;
      }

      const newUser = {
        username: registerForm.value.username.trim(),
        password: registerForm.value.password.trim(),
        code: registerForm.value.code.trim(),
        name: registerForm.value.name.trim(),
        role: 'SUPERVISOR',
        position: 'Supervisor',
        phone: registerForm.value.phone.trim(),
        status: 'PENDING', // Requires Admin approval
        registeredAt: new Date().toISOString()
      };

      userAccounts.value.push(newUser);
      saveUsers();
      showRegisterModal.value = false;
      registerForm.value = { username: '', password: '', code: '', name: '', role: 'SUPERVISOR', phone: '' };
      alert('📝 ลงทะเบียน Supervisor สำเร็จเรียบร้อย!\nสถานะปัจจุบัน: "รอการอนุมัติ (Pending)"\nกรุณาแจ้ง Site Manager (Admin) เพื่อทำการอนุมัติบัญชีของคุณ');
    }

    function approveSupervisor(user) {
      if (CLOUD_ENABLED) {
        fbDb.collection('users').doc(user.uid).update({ status: 'ACTIVE', approvedAt: new Date().toISOString() })
          .then(() => alert(`✅ อนุมัติสิทธิ์ Supervisor ให้คุณ ${user.name} สำเร็จ!`))
          .catch(cloudWriteError);
        return;
      }
      user.status = 'ACTIVE';
      user.approvedAt = new Date().toISOString();
      saveUsers();
      alert(`✅ อนุมัติสิทธิ์ Supervisor ให้คุณ ${user.name} สำเร็จ!`);
    }

    function suspendSupervisor(user) {
      const next = user.status === 'ACTIVE' ? 'SUSPENDED' : 'ACTIVE';
      if (CLOUD_ENABLED) {
        fbDb.collection('users').doc(user.uid).update({ status: next }).catch(cloudWriteError);
        return;
      }
      user.status = next;
      saveUsers();
    }

    function deleteSupervisor(user) {
      if (!confirm(`คุณต้องการลบบัญชีของ ${user.name} หรือไม่?`)) return;
      if (CLOUD_ENABLED) {
        // ลบเฉพาะข้อมูลสิทธิ์ (users/{uid}) ทำให้ล็อกอินไม่ได้ ส่วนบัญชีใน Authentication ลบได้ที่ Firebase Console
        fbDb.collection('users').doc(user.uid).delete()
          .then(() => alert('✅ ลบสิทธิ์ผู้ใช้แล้ว (ถ้าต้องการลบบัญชีล็อกอินจริง ให้ลบใน Firebase Console → Authentication)'))
          .catch(cloudWriteError);
        return;
      }
      userAccounts.value = userAccounts.value.filter(u => u.username !== user.username);
      saveUsers();
    }

    function logout() {
      if (!finishScheduleEditBeforeNavigation()) return;
      if (CLOUD_ENABLED) {
        fbAuth.signOut().catch(e => console.warn('signOut ไม่สำเร็จ', e));
      }
      currentUser.value = null;
      localStorage.removeItem('sws_active_session');
      currentTab.value = 'schedule';
      refreshUsersSubscription();
      alert('👋 ออกจากระบบเรียบร้อยแล้ว (กลับสู่โหมด รปภ. ทั่วไป)');
    }

    // =========================================================================
    // เปลี่ยนรหัสผ่าน (Change Password)
    // =========================================================================
    const showChangePasswordModal = ref(false);
    const changePasswordForm = ref({ oldPassword: '', newPassword: '', confirmPassword: '' });
    const changePasswordError = ref('');
    const changePasswordLoading = ref(false);

    function openChangePasswordModal() {
      changePasswordForm.value = { oldPassword: '', newPassword: '', confirmPassword: '' };
      changePasswordError.value = '';
      showChangePasswordModal.value = true;
    }

    async function handleChangePassword() {
      const f = changePasswordForm.value;
      changePasswordError.value = '';

      // ตรวจสอบข้อมูลเบื้องต้น
      if (!f.newPassword || !f.confirmPassword) {
        changePasswordError.value = '⚠️ กรุณากรอกรหัสผ่านใหม่และยืนยันรหัสผ่าน';
        return;
      }
      if (f.newPassword.length < 6) {
        changePasswordError.value = '⚠️ รหัสผ่านใหม่ต้องยาวอย่างน้อย 6 ตัวอักษร';
        return;
      }
      if (f.newPassword !== f.confirmPassword) {
        changePasswordError.value = '❌ รหัสผ่านใหม่และยืนยันรหัสผ่านไม่ตรงกัน';
        return;
      }

      changePasswordLoading.value = true;

      // โหมด Firebase
      if (CLOUD_ENABLED) {
        try {
          const user = fbAuth.currentUser;
          if (!user) {
            changePasswordError.value = '❌ ไม่พบข้อมูลผู้ใช้ กรุณาล็อกอินใหม่';
            changePasswordLoading.value = false;
            return;
          }
          // Re-authenticate ก่อนเปลี่ยนรหัสผ่าน (Firebase กำหนด)
          if (!f.oldPassword) {
            changePasswordError.value = '⚠️ กรุณาใส่รหัสผ่านเดิม (จำเป็นเพื่อยืนยันตัวตน)';
            changePasswordLoading.value = false;
            return;
          }
          const credential = FB_WINDOW.firebase.auth.EmailAuthProvider.credential(user.email, f.oldPassword);
          await user.reauthenticateWithCredential(credential);
          await user.updatePassword(f.newPassword);
          showChangePasswordModal.value = false;
          alert('✅ เปลี่ยนรหัสผ่านสำเร็จแล้ว กรุณาใช้รหัสผ่านใหม่ในการล็อกอินครั้งต่อไป');
        } catch (e) {
          const code = e && e.code;
          if (code === 'auth/wrong-password' || code === 'auth/invalid-credential') {
            changePasswordError.value = '❌ รหัสผ่านเดิมไม่ถูกต้อง';
          } else if (code === 'auth/too-many-requests') {
            changePasswordError.value = '🚫 ลองผิดหลายครั้งเกินไป กรุณารอสักครู่แล้วลองใหม่';
          } else if (code === 'auth/network-request-failed') {
            changePasswordError.value = '📡 เชื่อมต่ออินเทอร์เน็ตไม่ได้ กรุณาลองใหม่';
          } else {
            changePasswordError.value = '⚠️ เปลี่ยนรหัสผ่านไม่สำเร็จ: ' + ((e && (e.message || e.code)) || 'unknown');
          }
        } finally {
          changePasswordLoading.value = false;
        }
        return;
      }

      // โหมด localStorage
      const u = userAccounts.value.find(a => a.username === currentUser.value.username);
      if (!u) {
        changePasswordError.value = '❌ ไม่พบข้อมูลบัญชี';
        changePasswordLoading.value = false;
        return;
      }
      if (f.oldPassword !== u.password) {
        changePasswordError.value = '❌ รหัสผ่านเดิมไม่ถูกต้อง';
        changePasswordLoading.value = false;
        return;
      }
      u.password = f.newPassword;
      currentUser.value = u;
      saveUsers();
      changePasswordLoading.value = false;
      showChangePasswordModal.value = false;
      alert('✅ เปลี่ยนรหัสผ่านสำเร็จแล้ว กรุณาใช้รหัสผ่านใหม่ในการล็อกอินครั้งต่อไป');
    }

    // =========================================================================
    // 6. WORK HOURS SPECIFICATION BY POSITION
    // =========================================================================
    function getPositionWorkHours(position, shiftType = 'D') {
      if (position.includes('Site manager') || position.includes('Fire Man')) {
        return { text: '08:00 - 20:00 (12 ชม.)', hours: 12, start: '08:00', end: '20:00' };
      }
      if (position.includes('Reception')) {
        return { text: '07:00 - 17:00 (10 ชม.)', hours: 10, start: '07:00', end: '17:00' };
      }
      // Other shift-based roles
      if (shiftType === 'D') {
        return { text: '06:30 - 18:30 (12 ชม.)', hours: 12, start: '06:30', end: '18:30' };
      } else if (shiftType === 'N') {
        return { text: '18:30 - 06:30 (12 ชม.)', hours: 12, start: '18:30', end: '06:30' };
      }
      return { text: 'วันหยุด (H)', hours: 0, start: '-', end: '-' };
    }

    // ชั่วโมงทำงานของกะหนึ่งๆ (D / PH นับเป็นกะเช้า, N = กะดึก, H / L = 0)
    function shiftHours(position, shift) {
      if (shift === 'D' || shift === 'PH') return getPositionWorkHours(position, 'D').hours;
      if (shift === 'N') return getPositionWorkHours(position, 'N').hours;
      return 0;
    }

    // GDDL counts only actual D/N shifts. PH may be paid, but is not a worked day here.
    function gddlShiftHours(position, shift) {
      if (shift === 'D') return getPositionWorkHours(position, 'D').hours;
      if (shift === 'N') return getPositionWorkHours(position, 'N').hours;
      return 0; // H, R, PH, L and '-' are not GDDL workdays.
    }

    // =========================================================================
    // 7. PUBLIC HOLIDAYS (Admin Managed)
    // =========================================================================
    const defaultHolidays = [
      { date: '2026-12-05', name: 'วันคล้ายวันพระบรมราชสมภพ ร.9 / วันพ่อแห่งชาติ' },
      { date: '2026-12-10', name: 'วันรัฐธรรมนูญ' },
      { date: '2026-12-31', name: 'วันสิ้นปี' },
      { date: '2027-01-01', name: 'วันขึ้นปีใหม่' },
      { date: '2027-01-02', name: 'วันหยุดชดเชยวันขึ้นปีใหม่' }
    ];

    const publicHolidays = ref([]);
    const newHoliday = ref({ date: '', name: '' });

    // ลดจำนวนจุดที่ต้องปฏิบัติงาน เฉพาะวันที่/กะนั้น โดยให้ Admin เป็นผู้กำหนด
    const dailyReductions = ref({});
    const dailyReductionsReady = ref(!CLOUD_ENABLED);
    const showDailyReductionModal = ref(false);
    const dailyReductionForm = ref({ date: '', D: [], N: [] });

    function initDailyReductions() {
      if (CLOUD_ENABLED) {
        dailyReductions.value = {};
        dailyReductionsReady.value = false;
        return;
      }
      const saved = safeParse('sws_daily_reductions', {});
      dailyReductions.value = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
      dailyReductionsReady.value = true;
    }

    function dailyReductionKey(dateString, shiftType) {
      return `${dateString}|${shiftType}`;
    }

    function getDailyReductionCodes(dateString, shiftType) {
      const record = dailyReductions.value[dailyReductionKey(dateString, shiftType)];
      const codes = Array.isArray(record) ? record : (record && Array.isArray(record.codes) ? record.codes : []);
      return [...new Set(codes)];
    }

    function getDailyReductionStaffNo(dateString, shiftType, code) {
      const record = dailyReductions.value[dailyReductionKey(dateString, shiftType)];
      const no = record && !Array.isArray(record) && record.staffByCode ? Number(record.staffByCode[code]) : 0;
      return no > 0 ? no : null;
    }

    const dailyReductionRowCache = new Map();
    function getReducedPostCodeForStaff(dateString, shiftType, guardNo) {
      const codes = getDailyReductionCodes(dateString, shiftType);
      if (!codes.length || !dateString) return null;

      // Backfill older reduction records that stored only the code list (or skipped a vacant slot).
      // Resolve against the un-reduced board so an earlier R cannot hide another reduced position.
      const date = parseDate(dateString);
      if (isNaN(date.getTime()) || !codes.length) return null;
      const cycleId = cycleIdForDate(date);
      const ctx = getCycleContext(cycleId);
      if (!ctx) return null;
      const dayIdx = utcDayNum(date.getFullYear(), date.getMonth(), date.getDate()) - ctx.startDayNum;
      const signature = ctx.rows.map(row => {
        const person = rowOnDate(row, dateString);
        return `${row.no}:${row.shifts?.[dayIdx] ?? ''}:${person?.isSpare ? 1 : 0}`;
      }).join('|');
      const swapSig = positionSwaps.value.filter(s => s.date === dateString && s.shift === shiftType)
        .map(s => `${s.id}:${s.fromGuardNo}>${s.toPositionNo}:${s.dailywork || ''}`).join(',');
      const spareSig = (arrivalsIndex.value[`${dateString}|${shiftType}`] || []).map(a => `${a.id}:${a.positionNo}:${a.dailywork || ''}`).join(',');
      const leaveSig = ctx.rows.map(row => leaveShiftIndex.value[`${row.no}|${dateString}`] || '').join('');
      const cacheKey = `${dateString}|${shiftType}|${codes.join(',')}|${signature}|${swapSig}|${spareSig}|${leaveSig}`;
      let assignments = dailyReductionRowCache.get(cacheKey);
      if (!assignments) {
        if (dailyReductionRowCache.size > 400) dailyReductionRowCache.clear();
        const board = buildDayShiftBoard(date, dateString, shiftType, ctx.rows, dayIdx, null, [], true);
        assignments = Object.fromEntries(codes.map(code => {
          const slot = board.slots.find(item => item.dailywork === code);
          // A reduced vacant position still has a row in the schedule.
          // Mark that row R even when no permanent worker occupies it.
          return [code, slot && ['regular', 'vacant', 'required_open'].includes(slot.kind) ? slot.no : null];
        }));
        dailyReductionRowCache.set(cacheKey, assignments);
      }
      return codes.find(code => assignments[code] != null && Number(assignments[code]) === Number(guardNo)) || null;
    }

    async function saveDailyReductions() {
      if (!isAdmin.value) return false;
      if (CLOUD_ENABLED) {
        try {
          await fbDb.collection('settings').doc('daily_reductions').set({ records: plain(dailyReductions.value) });
        } catch (e) {
          cloudWriteError(e);
          return false;
        }
      } else {
        localStorage.setItem('sws_daily_reductions', JSON.stringify(dailyReductions.value));
      }
      return true;
    }

    function openDailyReductionModal() {
      if (!isAdmin.value || !scheduleEditMode.value) return;
      if (!dailyReductionsReady.value) { alert('⏳ กำลังโหลดข้อมูลการลดจุด กรุณารอสักครู่'); return; }
      const date = selectedDateStr.value >= adminEditStartDate.value && selectedDateStr.value <= adminEditEndDate.value
        ? selectedDateStr.value : adminEditStartDate.value;
      dailyReductionForm.value = {
        date,
        D: [...getDailyReductionCodes(date, 'D')],
        N: [...getDailyReductionCodes(date, 'N')]
      };
      showDailyReductionModal.value = true;
    }

    function changeDailyReductionDate() {
      const date = dailyReductionForm.value.date;
      dailyReductionForm.value.D = [...getDailyReductionCodes(date, 'D')];
      dailyReductionForm.value.N = [...getDailyReductionCodes(date, 'N')];
    }

    function getDailyReductionOptions(dateString, shiftType) {
      if (!dateString) return [];
      const date = parseDate(dateString);
      if (isNaN(date.getTime())) return [];
      return getFixedSlotGroups(date, shiftType).flatMap(group =>
        (DAILYWORK_CODES[shiftType][group.key] || []).slice(0, group.count).map(code => ({
          code,
          label: `${group.label} (${code})`
        }))
      );
    }

    async function saveDailyReductionForm() {
      if (!isAdmin.value) return;
      if (!dailyReductionsReady.value) { alert('⏳ กำลังโหลดข้อมูลการลดจุด กรุณารอสักครู่'); return; }
      const date = dailyReductionForm.value.date;
      if (!date || isNaN(parseDate(date).getTime())) { alert('⚠️ กรุณาเลือกวันที่'); return; }
      const parsedDate = parseDate(date);
      if (!await loadCyclesForDays([{ date: parsedDate }])) { alert('⚠️ โหลดตารางของวันที่เลือกไม่สำเร็จ กรุณาลองใหม่'); return; }
      const recordCycleId = cycleIdForDate(parsedDate);
      if (CLOUD_ENABLED && recordCycleId === currentCycle.value.id && !scheduleRowsReady.value) { alert('⏳ กำลังโหลดตารางเวรของวันที่เลือก กรุณารอสักครู่'); return; }
      const ctx = getCycleContext(recordCycleId);
      if (!ctx) { alert('⚠️ ไม่พบตารางเวรของวันที่เลือก'); return; }
      const dayIdx = utcDayNum(parsedDate.getFullYear(), parsedDate.getMonth(), parsedDate.getDate()) - ctx.startDayNum;
      const next = { ...dailyReductions.value };
      const normalized = {};
      const reducedWorkers = { D: [], N: [] };
      const occupiedReductionConflicts = [];
      ['D', 'N'].forEach(shift => {
        const allowed = new Set(getDailyReductionOptions(date, shift).map(option => option.code));
        const codes = [...new Set(dailyReductionForm.value[shift] || [])].filter(code => allowed.has(code));
        normalized[shift] = codes;
        const key = dailyReductionKey(date, shift);
        const previousRecord = next[key];
        const previousCodes = Array.isArray(previousRecord) ? previousRecord : (previousRecord && previousRecord.codes) || [];
        const staffByCode = { ...((previousRecord && !Array.isArray(previousRecord) && previousRecord.staffByCode) || {}) };
        Object.keys(staffByCode).forEach(code => { if (!codes.includes(code)) delete staffByCode[code]; });
        if (codes.length) {
          const board = buildDayShiftBoard(parsedDate, date, shift, ctx.rows, dayIdx);
          const baseBoard = buildDayShiftBoard(parsedDate, date, shift, ctx.rows, dayIdx, null, [], true);
          codes.forEach(code => {
            if (previousCodes.includes(code) && staffByCode[code]) return;
            if (!previousCodes.includes(code)) {
              const occupied = board.slots.find(item => item.dailywork === code);
              if (occupied && (occupied.kind === 'spare_in' || occupied.kind === 'swapped_in')) {
                occupiedReductionConflicts.push(`${shift} ${code} มี${occupied.kind === 'spare_in' ? 'สแปร์' : 'การสลับจุด'}ลงอยู่แล้ว`);
                return;
              }
            }
            const slot = baseBoard.slots.find(item => item.dailywork === code)
              || board.slots.find(item => item.dailywork === code);
            if (slot) staffByCode[code] = Number(slot.no);
          });
          next[key] = { codes, staffByCode };
          reducedWorkers[shift] = codes.map(code => {
            const no = Number(staffByCode[code]);
            const workerRow = ctx.rows.find(row => Number(row.no) === no);
            const worker = workerRow && rowOnDate(workerRow, date);
            return { code, name: worker ? worker.name : 'ไม่มีคนประจำลงจุดนี้' };
          });
        } else delete next[key];
      });
      if (occupiedReductionConflicts.length) {
        alert(`⚠️ ลดจุดไม่ได้ เพราะมีรายการลงปฏิบัติงานอยู่แล้ว:\n${occupiedReductionConflicts.join('\n')}\nกรุณายกเลิกรายการสแปร์/สลับจุดก่อน แล้วจึงลดจุด`);
        return;
      }
      const summary = ['D', 'N'].map(shift => {
        const base = getFixedSlotGroups(parseDate(date), shift).reduce((sum, group) => sum + group.count, 0);
        const count = base - normalized[shift].length;
        return `${shift === 'D' ? 'เช้า' : 'ดึก'} ${count} จุด${normalized[shift].length ? ` (ลด ${normalized[shift].length})` : ''}`;
      }).join(' · ');
      const marked = ['D', 'N'].flatMap(shift => reducedWorkers[shift].map(worker => `${shift} · ${worker.code} → ${worker.name}${worker.name === 'ไม่มีคนประจำลงจุดนี้' ? '' : ' (R)'}`));
      const reducedCount = normalized.D.length + normalized.N.length;
      if (!confirm(`ยืนยันลดจุดตามวันที่ ${formatDisplayDate(date)} หรือไม่?\n${summary}\nเลือกทั้งหมด ${reducedCount} จุด${marked.length ? `\n\nรายการจุดและผู้ได้รับสถานะ R:\n${marked.join('\n')}` : ''}\n\nจุดที่เลือกจะไม่ถูกนับเป็นตำแหน่งขาดและไม่ต้องขอสแปร์`)) return;
      const previous = dailyReductions.value;
      dailyReductions.value = next;
      if (!await saveDailyReductions()) {
        dailyReductions.value = previous;
        return;
      }
      showDailyReductionModal.value = false;
      alert(`✅ บันทึกการลดจุดแล้ว\n${formatDisplayDate(date)} · ${summary}`);
    }

    function initHolidays() {
      if (CLOUD_ENABLED) {
        publicHolidays.value = plain(defaultHolidays);
        return;
      }
      const saved = safeParse('sws_public_holidays', null);
      if (Array.isArray(saved)) {
        publicHolidays.value = saved;
      } else {
        publicHolidays.value = defaultHolidays;
        saveHolidays();
      }
    }

    function saveHolidays() {
      if (CLOUD_ENABLED) {
        cloudWrite(fbDb.collection('settings').doc('holidays').set({ list: plain(publicHolidays.value) }));
        return;
      }
      localStorage.setItem('sws_public_holidays', JSON.stringify(publicHolidays.value));
    }

    function addHoliday() {
      if (!newHoliday.value.date || !newHoliday.value.name) {
        alert('⚠️ กรุณาระบุวันที่และชื่อวันนักขัตฤกษ์');
        return;
      }
      publicHolidays.value.push({
        date: newHoliday.value.date,
        name: newHoliday.value.name.trim()
      });
      // Sort chronologically
      publicHolidays.value.sort((a, b) => new Date(a.date) - new Date(b.date));
      saveHolidays();
      newHoliday.value = { date: '', name: '' };
      alert('✅ เพิ่มวันนักขัตฤกษ์เรียบร้อยแล้ว');
    }

    function removeHoliday(index) {
      if (confirm('คุณต้องการลบวันนักขัตฤกษ์นี้หรือไม่?')) {
        publicHolidays.value.splice(index, 1);
        saveHolidays();
      }
    }

    function isPublicHoliday(dateString) {
      return publicHolidays.value.some(h => h.date === dateString);
    }

    function getHolidayName(dateString) {
      const h = publicHolidays.value.find(h => h.date === dateString);
      return h ? h.name : '';
    }

    // =========================================================================
    // 2 & 3. PERMANENT ROSTER MANAGEMENT (39 Positions, Code, Name, Vacancy, Add/Delete)
    // =========================================================================
    const defaultRoster = [
      { no: 1, position: 'Site manager', code: 'SE2403575', name: 'นายอัครเดช เจริญสุข', startDate: '2024-03-01', isVacant: false, workHoursType: '08:00 - 20:00' },
      { no: 2, position: 'Security Fire Man 1', code: 'SE2402366', name: 'น.ส.ปณิตา โอละลึก', startDate: '2024-02-15', isVacant: false, workHoursType: '08:00 - 20:00' },
      { no: 3, position: 'Security Fire Man 2', code: 'SE2601481', name: 'น.ส.พรธิตา ศรีกุลวงษ์', startDate: '2026-01-10', isVacant: false, workHoursType: '08:00 - 20:00' },
      { no: 4, position: 'Security Fire Man 3', code: 'SE2604787', name: 'นายจิรโชติ ธงชัย', startDate: '2026-04-01', isVacant: false, workHoursType: '08:00 - 20:00' },
      { no: 5, position: 'Security Fire Man 4', code: 'SE2303758', name: 'นายสมชาย ทุสุนา', startDate: '2023-03-20', isVacant: false, workHoursType: '08:00 - 20:00' },
      { no: 6, position: 'Senior Supervisor', code: 'SE2400110', name: 'นายอุสมาน แลยะลี', startDate: '2024-01-05', isVacant: false, workHoursType: '06:30 - 18:30' },
      { no: 7, position: 'Supervisor', code: 'SE2303757', name: 'นายอนุสรณ์ ศิริวัฒนกุล', startDate: '2023-03-15', isVacant: false, workHoursType: '06:30 - 18:30 / 18:30 - 06:30' },
      { no: 8, position: 'Supervisor', code: 'SE2500652', name: 'นายปิยวัฒน์ บุญเฮง', startDate: '2025-01-12', isVacant: false, workHoursType: '06:30 - 18:30 / 18:30 - 06:30' },
      { no: 9, position: 'Supervisor', code: 'SE2400890', name: 'นายธีรวัฒน์ ศรีนนท์เคน', startDate: '2024-08-01', isVacant: false, workHoursType: '06:30 - 18:30 / 18:30 - 06:30' },
      { no: 10, position: 'Ass. Supervisor', code: 'SE2400595', name: 'นายจักรพงษ์ ตระกูลดี', startDate: '2024-05-10', isVacant: false, workHoursType: '06:30 - 18:30 / 18:30 - 06:30' },
      { no: 11, position: 'Ass. Supervisor', code: 'SE2400593', name: 'นายพรชัย ใจตรง', startDate: '2024-05-08', isVacant: false, workHoursType: '06:30 - 18:30 / 18:30 - 06:30' },
      { no: 12, position: 'Ass. Supervisor', code: 'SE2504781', name: 'นายเสกสรร เสนนอก', startDate: '2025-04-20', isVacant: false, workHoursType: '06:30 - 18:30 / 18:30 - 06:30' },
      { no: 13, position: 'CCTV', code: 'SE2401588', name: 'นายรัชชานนท์ พรมวงค์', startDate: '2024-01-25', isVacant: false, workHoursType: '06:30 - 18:30 / 18:30 - 06:30' },
      { no: 14, position: 'CCTV', code: 'SE2501019', name: 'น.ส. สุภาวดี หมายจันทึก', startDate: '2025-01-18', isVacant: false, workHoursType: '06:30 - 18:30 / 18:30 - 06:30' },
      { no: 15, position: 'CCTV', code: 'SE2501861', name: 'น.ส.นัทธมน เสนานิคม', startDate: '2025-01-20', isVacant: false, workHoursType: '06:30 - 18:30 / 18:30 - 06:30' },
      { no: 16, position: 'Emergency Driver', code: 'SE2402957', name: 'นายณัฏฐสิทธิ์ มงคลดี', startDate: '2024-02-28', isVacant: false, workHoursType: '06:30 - 18:30 / 18:30 - 06:30' },
      { no: 17, position: 'Emergency Driver', code: 'SE2303770', name: 'นายอดิสรณ์ ขาวงาม', startDate: '2023-03-25', isVacant: false, workHoursType: '06:30 - 18:30 / 18:30 - 06:30' },
      { no: 18, position: 'Emergency Driver', code: 'SE2500083', name: 'นายเรืองฤทธิ์ คำผง', startDate: '2025-01-02', isVacant: false, workHoursType: '06:30 - 18:30 / 18:30 - 06:30' },
      { no: 19, position: 'Admin Day - Gate 1', code: 'SE2303764', name: 'น.ส.วิเชียร แมดพิมาย', startDate: '2023-03-18', isVacant: false, workHoursType: '06:30 - 18:30' },
      { no: 20, position: 'Admin Day - Gate 2', code: 'SE2500239', name: 'น.ส. อรนุช สายปัญญา', startDate: '2025-01-05', isVacant: false, workHoursType: '06:30 - 18:30' },
      { no: 21, position: 'Guard', code: '', name: '', startDate: '', isVacant: true, workHoursType: '06:30 - 18:30 / 18:30 - 06:30' }, // Vacant
      { no: 22, position: 'Guard', code: 'SE172615', name: 'นายประเสริฐ มูลฤทธิ์', startDate: '2017-06-15', isVacant: false, workHoursType: '06:30 - 18:30 / 18:30 - 06:30' },
      { no: 23, position: 'Guard', code: 'SE2503274', name: 'นายวัลลภ พิรักษา', startDate: '2025-03-10', isVacant: false, workHoursType: '06:30 - 18:30 / 18:30 - 06:30' },
      { no: 24, position: 'Guard', code: 'SE2504780', name: 'นายจุลชาติ แถลงกัณฑ์', startDate: '2025-04-18', isVacant: false, workHoursType: '06:30 - 18:30 / 18:30 - 06:30' },
      { no: 25, position: 'Guard', code: 'SE2401151', name: 'นายสินณรงค์กร ทองเกษร', startDate: '2024-01-19', isVacant: false, workHoursType: '06:30 - 18:30 / 18:30 - 06:30' },
      { no: 26, position: 'Guard', code: 'SE2303133', name: 'นายดำรงพร วงศ์สมบัติ', startDate: '2023-03-05', isVacant: false, workHoursType: '06:30 - 18:30 / 18:30 - 06:30' },
      { no: 27, position: 'Guard', code: 'SE2602602', name: 'นายสุทธิพงษ์ ปัญญาพรม', startDate: '2026-02-14', isVacant: false, workHoursType: '06:30 - 18:30 / 18:30 - 06:30' },
      { no: 28, position: 'Guard', code: 'SE2501573', name: 'นายสรยุทธ หอมสมบัติ', startDate: '2025-01-22', isVacant: false, workHoursType: '06:30 - 18:30 / 18:30 - 06:30' },
      { no: 29, position: 'Guard', code: 'SE2605554', name: 'นายวันชัย ช่วยปัด', startDate: '2026-05-12', isVacant: false, workHoursType: '06:30 - 18:30 / 18:30 - 06:30' },
      { no: 30, position: 'Guard', code: 'SE2503503', name: 'นายถาวร ไชยโคตร', startDate: '2025-03-15', isVacant: false, workHoursType: '06:30 - 18:30 / 18:30 - 06:30' },
      { no: 31, position: 'Guard', code: '', name: '', startDate: '', isVacant: true, workHoursType: '06:30 - 18:30 / 18:30 - 06:30' }, // Vacant
      { no: 32, position: 'Guard', code: 'SE2402657', name: 'นายอดิเทพ อุระเพ็ญ', startDate: '2024-02-20', isVacant: false, workHoursType: '06:30 - 18:30 / 18:30 - 06:30' },
      { no: 33, position: 'Guard', code: 'SE2403015', name: 'นายพรชัย จิตรสม', startDate: '2024-03-05', isVacant: false, workHoursType: '06:30 - 18:30 / 18:30 - 06:30' },
      { no: 34, position: 'Guard', code: 'SE2500612', name: 'นายสุรศักดิ์  อักษรพิมพ์', startDate: '2025-01-10', isVacant: false, workHoursType: '06:30 - 18:30 / 18:30 - 06:30' },
      { no: 35, position: 'Guard', code: 'SE2603922', name: 'นายภานุวัฒน์ ใบบัวดง', startDate: '2026-03-22', isVacant: false, workHoursType: '06:30 - 18:30 / 18:30 - 06:30' },
      { no: 36, position: 'Guard', code: '', name: '', startDate: '', isVacant: true, workHoursType: '06:30 - 18:30 / 18:30 - 06:30' }, // Vacant
      { no: 37, position: 'Guard', code: 'SE2603850', name: 'นายอานนท์ สาริกุล', startDate: '2026-03-20', isVacant: false, workHoursType: '06:30 - 18:30 / 18:30 - 06:30' },
      { no: 38, position: 'Reception Staff', code: 'SE2303772', name: 'น.ส.ปรียมน วสะหลาย', startDate: '2023-03-22', isVacant: false, workHoursType: '07:00 - 17:00' },
      { no: 39, position: 'Reception Staff', code: '', name: '', startDate: '', isVacant: true, workHoursType: '07:00 - 17:00' } // Vacant
    ];

    const permanentStaff = ref([]);
    const formerStaff = ref([]);
    const showFormerStaff = ref(false);
    const showEndEmploymentModal = ref(false);
    const endingStaff = ref(null);
    const endEmploymentDate = ref(fmtDate(new Date()));
    const editingStaff = ref(null);
    const showStaffModal = ref(false);

    function initFormerStaff() {
      const saved = safeParse('sws_former_staff', []);
      formerStaff.value = Array.isArray(saved) ? saved : [];
    }

    function initPermanentStaff() {
      if (CLOUD_ENABLED) {
        // เริ่มจากค่าเริ่มต้นก่อน แล้วระบบกลางจะส่งข้อมูลล่าสุดมาทับ (ดู startCloudListeners)
        permanentStaff.value = plain(defaultRoster);
        return;
      }
      const saved = safeParse('sws_permanent_staff', null);
      if (Array.isArray(saved) && saved.length) {
        permanentStaff.value = saved;
        // ย้ายข้อมูลเก่า: Fireman ที่หยุด อ-พ (No.5) ต้องเป็นลำดับ 4, อีก 3 คนหมุนเวียนเป็น Fireman 1-3
        // No.21 ว่าง (ลบรายชื่อเดิมออกตาม Draft Rev002)
        const s21 = permanentStaff.value.find(x => x.no === 21);
        if (s21 && s21.code === 'SE2500384') {
          s21.code = ''; s21.name = ''; s21.startDate = ''; s21.isVacant = true;
          savePermanentStaff();
        }
        const s4 = permanentStaff.value.find(x => x.no === 4);
        const s5 = permanentStaff.value.find(x => x.no === 5);
        if (s4 && s5 && s4.position === 'Security Fire Man 4' && s5.position === 'Security Fire Man 3') {
          s4.position = 'Security Fire Man 3';
          s5.position = 'Security Fire Man 4';
          savePermanentStaff();
        }
      } else {
        permanentStaff.value = defaultRoster;
        savePermanentStaff();
      }
    }

    function savePermanentStaff() {
      if (CLOUD_ENABLED) {
        cloudWrite(fbDb.collection('roster').doc('main').set({ staff: plain(permanentStaff.value) }));
        return;
      }
      localStorage.setItem('sws_permanent_staff', JSON.stringify(permanentStaff.value));
    }

    function openEditStaff(staff) {
      editingStaff.value = JSON.parse(JSON.stringify(staff));
      if (editingStaff.value.isVacant && !editingStaff.value.startDate) editingStaff.value.startDate = fmtDate(new Date());
      showStaffModal.value = true;
    }

    function saveStaffModal() {
      if (!editingStaff.value.code || !editingStaff.value.name) {
        alert('⚠️ กรุณากรอกรหัสพนักงาน และชื่อ-สกุล');
        return;
      }
      if (!editingStaff.value.startDate) {
        alert('⚠️ กรุณาระบุวันที่เริ่มงาน เพื่อให้ระบบไม่นับวันก่อนเริ่มงาน');
        return;
      }
      const idx = permanentStaff.value.findIndex(s => s.no === editingStaff.value.no);
      if (idx !== -1) {
        const existing = permanentStaff.value[idx];
        if (existing.isVacant) {
          const clash = formerStaff.value.find(p => Number(p.no) === Number(existing.no) && p.endDate && p.endDate >= editingStaff.value.startDate);
          if (clash) {
            alert(`⚠️ วันที่เริ่มงานต้องอยู่หลังวันที่สิ้นสุดงานของ ${clash.name} (${formatDisplayDate(clash.endDate)}) ในตำแหน่งเดียวกัน กรุณาตรวจสอบวันที่เริ่มงาน`);
            return;
          }
        }
        if (!existing.isVacant && (existing.code !== editingStaff.value.code.trim() || existing.name !== editingStaff.value.name.trim())) {
          alert('⚠️ ห้ามเขียนทับข้อมูลบุคคลเดิม กรุณาใช้ “สิ้นสุดการจ้าง” เพื่อเก็บประวัติก่อน แล้วจึงบรรจุพนักงานใหม่ในตำแหน่งว่าง');
          return;
        }
        permanentStaff.value[idx].code = editingStaff.value.code.trim();
        permanentStaff.value[idx].name = editingStaff.value.name.trim();
        permanentStaff.value[idx].startDate = editingStaff.value.startDate;
        permanentStaff.value[idx].isVacant = false;
        savePermanentStaff();
        syncStaffToSchedule();
        showStaffModal.value = false;
        alert(`✅ บันทึกข้อมูล รปภ.ประจำ No.${editingStaff.value.no} สำเร็จ`);
      }
    }

    function openEndEmployment(staff) {
      if (!staff || staff.isVacant || !isAdmin.value) return;
      endingStaff.value = staff;
      endEmploymentDate.value = fmtDate(new Date());
      showEndEmploymentModal.value = true;
    }

    async function vacateStaff(staff) {
      if (!isAdmin.value || !staff || staff.isVacant || !endEmploymentDate.value) return;
      if (staff.startDate && endEmploymentDate.value < staff.startDate) { alert('⚠️ วันที่สิ้นสุดงานต้องไม่ก่อนวันที่เริ่มงาน'); return; }
      if (!confirm(`ยืนยันสิ้นสุดการจ้างของ ${staff.name} (${staff.code}) วันที่ ${formatDisplayDate(endEmploymentDate.value)}?\n\nข้อมูลพนักงานจะถูกเก็บไว้ในประวัติพนักงาน และตำแหน่ง No.${staff.no} จะเปลี่ยนเป็นว่างเพื่อให้ระบบจัดสแปร์`)) return;
      const record = {
        archiveId: `${staff.code || 'staff'}_${Date.now()}`,
        no: Number(staff.no), position: staff.position,
        code: staff.code, name: staff.name,
        startDate: staff.startDate || '', endDate: endEmploymentDate.value,
        workHoursType: staff.workHoursType || '', status: 'ENDED'
      };
      const nextFormerStaff = [record, ...formerStaff.value];
      const nextPermanentStaff = permanentStaff.value.map(item => Number(item.no) === Number(staff.no)
        ? { ...item, isVacant: true, name: '', code: '', startDate: '' } : { ...item });
      try {
        if (CLOUD_ENABLED) {
          const batch = fbDb.batch();
          batch.set(fbDb.collection('roster').doc('history'), { staff: plain(nextFormerStaff) });
          batch.set(fbDb.collection('roster').doc('main'), { staff: plain(nextPermanentStaff) });
          await batch.commit();
        } else {
          localStorage.setItem('sws_former_staff', JSON.stringify(nextFormerStaff));
          localStorage.setItem('sws_permanent_staff', JSON.stringify(nextPermanentStaff));
        }
      } catch (e) {
        cloudWriteError(e);
        alert('⚠️ บันทึกประวัติพนักงานไม่สำเร็จ ยังไม่ได้เปลี่ยนตำแหน่ง');
        return;
      }
      formerStaff.value = nextFormerStaff;
      permanentStaff.value = nextPermanentStaff;
      syncStaffToSchedule();
      showEndEmploymentModal.value = false;
      endingStaff.value = null;
      alert(`✅ เก็บประวัติ ${record.name} แล้ว และปรับตำแหน่ง No.${staff.no} เป็นตำแหน่งว่าง`);
    }

    // ซิงก์ ตำแหน่ง/รหัส/ชื่อ/สถานะว่าง จากทะเบียน รปภ.ประจำ ลงในแถวตารางเวร (รองรับหลายคนในตำแหน่งเดียวกันภายในรอบ)
    function syncRowsWithRoster(rows) {
      const cycleDays = getCycleDays(currentCycle.value);
      permanentStaff.value.forEach(p => {
        const row = rows.find(s => s.no === p.no);
        if (!row) return;
        applyRosterSegmentsToRow(row, p, cycleDays);
      });
    }

    function syncStaffToSchedule() {
      syncRowsWithRoster(scheduleData.value);
      // โหมดระบบกลาง: ชื่อ/ตำแหน่งอ้างอิงจากทะเบียน (roster) ทุกครั้งที่โหลด จึงไม่ต้องเขียนตารางซ้ำ
      if (!CLOUD_ENABLED) saveSchedule();
    }

    // =========================================================================
    // ช่วงการครองตำแหน่งในรอบ (รองรับคนเข้า/ออกกลางรอบ)
    // 1 ตำแหน่ง (slot) ในรอบหนึ่งอาจมีหลายคนต่อเนื่องกัน เช่น A ถึง 5 ธ.ค. → ว่าง → B ตั้งแต่ 10 ธ.ค.
    // ตารางเวรยังเก็บ 1 แถวต่อตำแหน่ง (แพทเทิร์นกะเป็นของตำแหน่ง) แต่ "ใครทำ" ดูจาก row.segments ตามวันที่
    // =========================================================================
    const SEGMENT_FAR_PAST = '0000-01-01';
    function buildSlotSegments(slot, cycleDays) {
      const people = formerStaff.value
        .filter(p => Number(p.no) === Number(slot.no))
        .map((p, i) => ({ ...p, _order: i + 1 }));
      if (!slot.isVacant) people.push({ ...slot, endDate: '', _order: 0 }); // คนปัจจุบันมาก่อนในลำดับเสมอกัน
      const personKey = p => `${String(p.code || '').trim()}|${String(p.name || '').trim()}|${p.startDate || ''}`;
      const segs = [];
      cycleDays.forEach(day => {
        const ds = day.dateString;
        const cands = people.filter(p => (p.startDate || SEGMENT_FAR_PAST) <= ds && (!p.endDate || p.endDate >= ds));
        // ถ้าช่วงเวลาซ้อนกัน คนที่เริ่มงานทีหลังสุดถือว่าครองตำแหน่ง
        cands.sort((a, b) => String(b.startDate || SEGMENT_FAR_PAST).localeCompare(String(a.startDate || SEGMENT_FAR_PAST)) || a._order - b._order);
        const p = cands[0] || null;
        const key = p ? personKey(p) : 'VACANT';
        const last = segs[segs.length - 1];
        if (last && last.key === key) { last.endDate = ds; return; }
        segs.push(p
          ? { key, isVacant: false, code: p.code || '', name: p.name || '', position: p.position || slot.position,
              workHoursType: p.workHoursType || slot.workHoursType, empStart: p.startDate || '', empEnd: p.endDate || '', startDate: ds, endDate: ds }
          : { key, isVacant: true, code: '', name: '[ตำแหน่งว่าง - รอสแปร์]', position: slot.position,
              workHoursType: slot.workHoursType, empStart: '', empEnd: '', startDate: ds, endDate: ds });
      });
      return segs;
    }

    function applyRosterSegmentsToRow(row, slot, cycleDays) {
      const segs = buildSlotSegments(slot, cycleDays);
      row.segments = segs;
      if (!segs.length) return;
      if (segs.length === 1) {
        const seg = segs[0];
        row.position = seg.position || slot.position;
        row.code = seg.isVacant ? '' : seg.code;
        row.name = seg.name;
        row.startDate = seg.isVacant ? '' : seg.empStart;
        row.endDate = seg.isVacant ? '' : seg.empEnd;
        row.isSpare = seg.isVacant;
        row.workHoursType = seg.workHoursType || row.workHoursType;
        return;
      }
      // หลายคนในรอบเดียว: ฟิลด์ระดับแถวเป็นข้อมูลของคนล่าสุด (ใช้เป็นค่าอ้างอิง) ส่วนการคำนวณรายวันใช้ rowOnDate()
      const main = [...segs].reverse().find(seg => !seg.isVacant) || segs[segs.length - 1];
      row.position = slot.position;
      row.code = main.isVacant ? '' : main.code;
      row.name = main.name;
      row.startDate = '';
      row.endDate = '';
      row.isSpare = segs.every(seg => seg.isVacant);
      row.workHoursType = main.workHoursType || row.workHoursType;
    }

    // มุมมองของแถวตำแหน่ง ณ วันที่หนึ่ง (ชื่อ/รหัส/สถานะว่างตามผู้ครองตำแหน่งวันนั้น)
    function rowOnDate(row, dateString) {
      const segs = row && row.segments;
      if (!segs || segs.length < 2 || !dateString) return row;
      const seg = segs.find(x => dateString >= x.startDate && dateString <= x.endDate);
      if (!seg) return row;
      return {
        ...row, segments: null, position: seg.position || row.position, code: seg.code, name: seg.name,
        isSpare: seg.isVacant, startDate: '', endDate: '', workHoursType: seg.workHoursType || row.workHoursType
      };
    }

    // แยกแถวตำแหน่งเป็นรายบุคคล (ตำแหน่งที่มีคนเดียวคืนแถวเดิม / มีหลายคนในรอบคืนแถวจำลองจำกัดวันตามช่วงที่ครองตำแหน่ง)
    function personRowsOf(row) {
      const segs = row && row.segments;
      if (!segs || segs.length < 2) return [row];
      return segs.map((seg, i) => ({
        ...row, segments: null, key: `${row.no}#${i}`, segIndex: i,
        position: seg.position || row.position, code: seg.code, name: seg.name, isSpare: seg.isVacant,
        startDate: '', endDate: '', segStart: seg.startDate, segEnd: seg.endDate,
        workHoursType: seg.workHoursType || row.workHoursType
      }));
    }

    function samePerson(a, b) {
      const ca = String(a.code || '').trim(), cb = String(b.code || '').trim();
      if (ca && cb) return ca === cb;
      return String(a.name || '').trim() === String(b.name || '').trim();
    }

    // หาแถวตำแหน่งที่บุคคลนี้ครองอยู่ในวันที่ระบุ (ใช้คำนวณ GDDL ข้ามรอบ/ข้ามตำแหน่ง)
    function findPersonRow(rows, person, dateString) {
      for (const r of rows) {
        const eff = rowOnDate(r, dateString);
        if (!eff.isSpare && samePerson(eff, person)) return r;
      }
      return null;
    }

    function applyRosterHistoryToCycle(rows, cycle) {
      const days = getCycleDays(cycle);
      if (!days.length) return rows;
      rows.forEach(row => {
        if (row.no < 1 || row.no > 39) return;
        const slot = permanentStaff.value.find(person => Number(person.no) === Number(row.no));
        if (!slot) return;
        applyRosterSegmentsToRow(row, slot, days);
      });
      return rows;
    }

    // =========================================================================
    // DATE HELPERS (local-time safe: toISOString() shifts the day by -1 in UTC+7)
    // =========================================================================
    function fmtDate(d) {
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, '0');
      const day = String(d.getDate()).padStart(2, '0');
      return `${y}-${m}-${day}`;
    }
    function parseDate(str) {
      const [y, m, d] = str.split('-').map(Number);
      return new Date(y, m - 1, d);
    }
    // Display all ISO calendar dates as day/month/year; keep ISO values in data,
    // comparisons, Firestore documents and native date inputs unchanged.
    function formatDisplayDate(value) {
      if (!value) return '';
      const match = String(value).match(/^(\d{4})-(\d{2})-(\d{2})/);
      if (!match) return String(value);
      return `${match[3]}/${match[2]}/${match[1]}`;
    }
    function formatActionTimestamp(value) {
      if (!value) return '';
      const d = new Date(value);
      if (Number.isNaN(d.getTime())) return '';
      const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Bangkok', year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
      }).formatToParts(d).reduce((out, part) => (out[part.type] = part.value, out), {});
      return `${parts.day}/${parts.month}/${parts.year} ${parts.hour}:${parts.minute}`;
    }

    // =========================================================================
    // 11. PAYROLL CYCLES & SCHEDULE CONTINUITY ENGINE
    // =========================================================================
    // รอบเงินเดือน 23 -> 22 ของเดือนถัดไป สร้างอัตโนมัติ (ตั้งชื่อตามเดือนที่รอบสิ้นสุด, จ่ายวันที่ 1 ของเดือนถัดจากนั้น)
    const THAI_MONTHS = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];
    function buildPayrollCycles(fromYear, fromMonth, count) {
      const list = [];
      for (let i = 0; i < count; i++) {
        const endIdx = fromYear * 12 + (fromMonth - 1) + i;        // เดือนที่รอบสิ้นสุด
        const endYear = Math.floor(endIdx / 12);
        const endMonthNum = (endIdx % 12) + 1;
        const startIdx = endIdx - 1;
        const startYear = Math.floor(startIdx / 12);
        const startMonthNum = (startIdx % 12) + 1;
        const payIdx = endIdx + 1;
        const payYear = Math.floor(payIdx / 12);
        const payMonthNum = (payIdx % 12) + 1;
        list.push({
          id: `${endYear}-${String(endMonthNum).padStart(2, '0')}`,
          name: `รอบ ${THAI_MONTHS[endMonthNum - 1]} ${endYear}`,
          startYear, startMonthNum, startMonth: THAI_MONTHS[startMonthNum - 1],
          endYear, endMonthNum, endMonth: THAI_MONTHS[endMonthNum - 1],
          payDateMonth: `${THAI_MONTHS[payMonthNum - 1]} ${payYear}`
        });
      }
      return list;
    }
    // พ.ย. 2026 ถึง ธ.ค. 2027 (14 รอบ)
    const payrollCycles = ref(buildPayrollCycles(2026, 11, 14));
    // จำรอบล่าสุดบนเบราว์เซอร์นี้ โดยใช้รหัสรอบเพื่อให้ตรงแม้ลำดับรายการเปลี่ยน
    function lastSelectedCycleIndex() {
      let id = '';
      try { id = localStorage.getItem('sws_selected_cycle') || ''; } catch (e) {}
      const found = payrollCycles.value.findIndex(c => c.id === id);
      return found >= 0 ? found : Math.max(0, payrollCycles.value.findIndex(c => c.id === '2026-12'));
    }
    const selectedCycleIndex = ref(lastSelectedCycleIndex());
    const currentCycle = computed(() => payrollCycles.value[selectedCycleIndex.value]);

    // วันทั้งหมดของรอบเงินเดือนหนึ่งๆ (23 -> 22)
    function getCycleDays(cycle) {
      const days = [];
      const dayNamesTH = ['อา', 'จ', 'อ', 'พ', 'พฤ', 'ศ', 'ส'];

      let cur = new Date(cycle.startYear, cycle.startMonthNum - 1, 23);
      const end = new Date(cycle.endYear, cycle.endMonthNum - 1, 22);

      while (cur <= end) {
        const dateStr = fmtDate(cur);
        days.push({
          date: new Date(cur),
          dateString: dateStr,
          dayNumber: cur.getDate(),
          dayName: dayNamesTH[cur.getDay()],
          isHoliday: isPublicHoliday(dateStr),
          holidayName: getHolidayName(dateStr)
        });
        cur.setDate(cur.getDate() + 1);
      }
      return days;
    }

    const currentCycleDays = computed(() => getCycleDays(currentCycle.value));

    // Exact Master December Baseline (Golden Roster)
    const masterBaselineShifts = [
      "D,D,D,D,D,H,H,D,D,D,D,D,H,H,D,D,D,D,D,H,H,D,D,D,D,D,H,H,D,D", // 1 Site Mgr
      "H,D,D,D,D,H,D,D,D,D,D,D,H,H,D,D,D,D,D,H,H,D,D,D,D,D,H,H,D,D", // 2 Fireman 1 (หมุนเวียนรายเดือน)
      "D,D,D,D,H,D,H,H,D,D,D,D,D,H,H,D,D,D,D,D,H,H,D,D,D,D,D,H,H,D", // 3 Fireman 2 (หมุนเวียนรายเดือน)
      "D,D,D,D,D,H,H,D,D,D,D,H,H,D,D,D,D,D,H,H,D,D,D,D,D,H,H,D,D,D", // 4 Fireman 3 (หมุนเวียนรายเดือน)
      "D,H,H,D,D,D,D,D,H,H,D,D,D,D,D,H,H,D,D,D,D,D,H,H,D,D,D,D,D,H", // 5 Fireman 4 (หยุด อ-พ คงที่)
      "D,D,D,H,H,D,D,D,D,D,H,H,D,D,D,D,D,H,H,D,D,D,D,D,H,H,D,D,D,D", // 6 Snr Sup
      "D,D,D,H,H,D,N,N,N,N,H,H,D,D,D,D,D,H,H,D,N,N,N,N,H,H,D,D,D,D", // 7 Sup
      "N,H,H,D,D,D,D,D,H,H,N,N,N,N,N,H,H,D,D,D,D,D,H,H,N,N,N,N,N,H", // 8 Sup
      "H,N,N,N,N,N,H,H,D,D,D,D,D,H,H,N,N,N,N,N,H,H,D,D,D,D,D,H,H,N", // 9 Sup
      "N,N,N,N,N,H,H,D,D,D,D,D,H,H,N,N,N,N,N,H,H,D,D,D,D,D,H,H,N,N", // 10 Ass Sup
      "H,H,D,D,D,D,D,H,H,N,N,N,N,N,H,H,D,D,D,D,D,H,H,N,N,N,N,N,H,H", // 11 Ass Sup
      "D,D,H,H,D,N,N,N,N,H,H,D,D,D,D,D,H,H,D,N,N,N,N,H,H,D,D,D,D,D", // 12 Ass Sup
      "D,D,D,D,D,H,H,N,N,N,N,N,H,H,D,D,D,D,D,H,H,N,N,N,N,N,H,H,D,D", // 13 CCTV
      "N,N,H,H,D,D,D,D,D,H,H,N,N,N,N,N,H,H,D,D,D,D,D,H,H,N,N,N,N,N", // 14 CCTV
      "H,H,N,N,N,N,N,H,H,D,D,D,D,D,H,H,N,N,N,N,N,H,H,D,D,D,D,D,H,H", // 15 CCTV
      "D,D,D,D,D,H,H,N,N,N,N,N,H,H,D,D,D,D,D,H,H,N,N,N,N,N,H,H,D,D", // 16 Driver
      "N,N,N,H,H,D,D,D,D,D,H,H,N,N,N,N,N,H,H,D,D,D,D,D,H,H,N,N,N,N", // 17 Driver
      "D,H,H,N,N,N,N,N,H,H,D,D,D,D,D,H,H,N,N,N,N,N,H,H,D,D,D,D,D,H", // 18 Driver
      "H,D,D,D,D,D,H,H,D,D,D,D,D,H,H,D,D,D,D,D,H,H,D,D,D,D,D,H,H,D", // 19 Admin Gate 1
      "D,D,D,D,H,H,D,D,D,D,D,H,H,D,D,D,D,D,H,H,D,D,D,D,D,H,H,D,D,D", // 20 Admin Gate 2
      "D,D,H,H,D,D,D,D,D,H,H,D,D,D,D,D,H,H,D,D,D,D,D,H,H,D,D,D,D,D", // 21 Guard (ว่าง/สแปร์)
      "N,H,H,D,D,D,D,D,H,H,N,N,N,N,N,H,H,D,D,D,D,D,H,H,N,N,N,N,N,H", // 22 Guard
      "N,N,H,H,D,D,D,D,D,H,H,N,N,N,N,N,H,H,D,D,D,D,D,H,H,N,N,N,N,N", // 23 Guard
      "N,N,N,H,H,D,D,D,D,D,H,H,N,N,N,N,N,H,H,D,D,D,D,D,H,H,N,N,N,N", // 24 Guard
      "N,N,N,N,N,H,H,D,D,D,D,D,H,H,N,N,N,N,N,H,H,D,D,D,D,D,H,H,N,N", // 25 Guard
      "H,N,N,N,N,N,H,H,D,D,D,D,D,H,H,N,N,N,N,N,H,H,D,D,D,D,D,H,H,N", // 26 Guard
      "H,H,N,N,N,N,N,H,H,D,D,D,D,D,H,H,N,N,N,N,N,H,H,D,D,D,D,D,H,H", // 27 Guard
      "D,H,H,N,N,N,N,N,H,H,D,D,D,D,D,H,H,N,N,N,N,N,H,H,D,D,D,D,D,H", // 28 Guard
      "D,D,H,H,N,N,N,N,N,H,H,D,D,D,D,D,H,H,N,N,N,N,N,H,H,D,D,D,D,D", // 29 Guard
      "D,D,D,H,H,N,N,N,N,N,H,H,D,D,D,D,D,H,H,N,N,N,N,N,H,H,D,D,D,D", // 30 Guard
      "H,D,D,D,D,D,H,H,N,N,N,N,N,H,H,D,D,D,D,D,H,H,N,N,N,N,N,H,H,D", // 31 Guard (Spare)
      "H,H,D,D,D,D,D,H,H,N,N,N,N,N,H,H,D,D,D,D,D,H,H,N,N,N,N,N,H,H", // 32 Guard
      "D,D,D,D,H,H,N,N,N,N,N,H,H,D,D,D,D,D,H,H,N,N,N,N,N,H,H,D,D,D", // 33 Guard
      "N,N,N,H,H,D,D,D,N,N,H,H,D,D,N,N,N,H,H,D,D,D,N,N,H,H,D,D,N,N", // 34 Guard
      "D,D,D,D,H,H,N,N,N,N,N,H,H,D,D,D,D,D,H,H,N,N,N,N,N,H,H,D,D,D", // 35 Guard
      "N,H,H,D,D,D,D,D,H,H,N,N,N,N,N,H,H,D,D,D,D,D,H,H,N,N,N,N,N,H", // 36 Guard (Spare)
      "H,N,N,N,N,N,H,H,D,D,D,D,D,H,H,N,N,N,N,N,H,H,D,D,D,D,D,H,H,N", // 37 Guard
      "D,D,D,D,D,H,H,D,D,D,D,D,H,H,D,D,D,D,D,H,H,D,D,D,D,D,H,H,D,D", // 38 Reception
      "D,D,D,D,D,H,H,D,D,D,D,D,H,H,D,D,D,D,D,H,H,D,D,D,D,D,H,H,D,D", // 39 Reception (Spare)
      "H,H,D,N,H,H,D,H,H,D,D,H,H,N,H,H,D,N,H,H,D,H,H,D,D,H,H,N,H,H"  // 40 Spare Relief Pool
    ];

    // =========================================================================
    // WEEKDAY-ANCHORED PATTERN ENGINE
    // วันหยุด/ลำดับกะของแต่ละตำแหน่งยึด "วันในสัปดาห์" ไม่ใช่ "วันที่"
    // - Draft เริ่มจันทร์ 23 พ.ย. 2026 (offset 0) ยาว 30 วัน
    // - ทุกตำแหน่งวนซ้ำทุก 14 วัน (D/N สลับสัปดาห์) ใช้ช่วงที่นิ่งแล้วของ Draft (วันที่ 14-27) เป็นแม่แบบ
    // - ยกเว้น Fireman 1-3 ที่หมุนวันหยุดทุกรอบเงินเดือน (ดูด้านล่าง) ส่วน Fireman 4 หยุด อ-พ คงที่
    // =========================================================================
    const PATTERN_ANCHOR_UTC = Date.UTC(2026, 10, 23); // Monday 23 Nov 2026
    const DRAFT_LENGTH = 30;
    const draftRows = masterBaselineShifts.map(r => r.split(','));
    const weeklyCycles = draftRows.map(r => r.slice(14, 28)); // 14-day steady-state cycle

    function dayOffsetFromAnchor(dateObj) {
      const utc = Date.UTC(dateObj.getFullYear(), dateObj.getMonth(), dateObj.getDate());
      return Math.round((utc - PATTERN_ANCHOR_UTC) / 86400000);
    }

    // ---- Fireman 1-3: หมุนเวียนทุกรอบเงินเดือน  หยุด ศ-ส (A) -> อา-จ (B) -> ส-อา (C) -> ศ-ส (A) ...
    // ลำดับสัปดาห์ (จันทร์..อาทิตย์)
    const FIREMAN_STEADY = [
      ['D','D','D','D','H','H','D'], // A: หยุด ศ-ส
      ['H','D','D','D','D','D','H'], // B: หยุด อา-จ
      ['D','D','D','D','D','H','H']  // C: หยุด ส-อา
    ];
    // สัปดาห์เปลี่ยนผ่าน (สัปดาห์แรกที่เริ่มสลับ) ตาม Draft ธ.ค. 2026 — index = รูปแบบเดิมก่อนสลับ
    const FIREMAN_TRANSITION = [
      ['D','D','D','D','H','D','H'], // A -> B
      ['H','D','D','D','D','H','D'], // B -> C
      ['D','D','D','D','D','H','H']  // C -> A
    ];
    // รูปแบบของแต่ละแถวในรอบ ธ.ค. 2026 (รอบที่ k = 0): แถว Fireman1 = C, Fireman2 = B, Fireman3 = A
    const FIREMAN_START = { 1: 2, 2: 1, 3: 0 };

    const mod = (n, m) => ((n % m) + m) % m;
    const utcDayNum = (y, m, d) => Math.round(Date.UTC(y, m, d) / 86400000);
    // วันจันทร์แรก (หรือวันเริ่มรอบเอง ถ้าตรงกับวันจันทร์) นับจากวันที่ 23 ของรอบที่ k  (k=0 → 23 พ.ย. 2026)
    function cyclePivot(k) {
      const start = utcDayNum(2026, 10 + k, 23);
      const monIdx = mod(start + 3, 7); // 1970-01-01 = Thu → Mon = 0
      return start + mod(7 - monIdx, 7);
    }

    function getFiremanShift(rowIdx, dateObj) {
      const day = utcDayNum(dateObj.getFullYear(), dateObj.getMonth(), dateObj.getDate());
      const weekday = mod(day + 3, 7); // Mon = 0 ... Sun = 6
      let k = (dateObj.getFullYear() * 12 + dateObj.getMonth()) - (2026 * 12 + 10) + 1;
      while (cyclePivot(k) > day) k--;
      const week = Math.floor((day - cyclePivot(k)) / 7);
      const now = mod(FIREMAN_START[rowIdx] + k, 3);
      if (week === 0) return FIREMAN_TRANSITION[mod(now - 1, 3)][weekday];
      return FIREMAN_STEADY[now][weekday];
    }

    function getPatternShift(rowIdx, dateObj) {
      if (FIREMAN_START[rowIdx] !== undefined) return getFiremanShift(rowIdx, dateObj);
      const off = dayOffsetFromAnchor(dateObj);
      if (off >= 0 && off < DRAFT_LENGTH) return draftRows[rowIdx][off];
      return weeklyCycles[rowIdx][mod(off, 14)];
    }

    const scheduleData = ref([]);
    const scheduleFullscreenRoot = ref(null);
    const scheduleFullscreen = ref(false);
    const scheduleFullscreenFallback = ref(false);
    const scheduleTableZoom = ref(1);
    function syncScheduleFullscreen() {
      const nativeFullscreen = document.fullscreenElement === scheduleFullscreenRoot.value;
      const fallbackFullscreen = document.body.classList.contains('schedule-fullscreen-fallback');
      scheduleFullscreen.value = nativeFullscreen || fallbackFullscreen;
      scheduleFullscreenFallback.value = fallbackFullscreen;
    }
    async function toggleScheduleFullscreen() {
      if (scheduleFullscreen.value) {
        if (document.fullscreenElement) {
          try { await document.exitFullscreen(); } catch (_) { /* fallback cleanup below */ }
        }
        document.body.classList.remove('schedule-fullscreen-fallback');
        document.getElementById('app')?.classList.remove('schedule-fullscreen-fallback-active');
        scheduleFullscreenFallback.value = false;
        syncScheduleFullscreen();
        return;
      }
      const root = scheduleFullscreenRoot.value;
      if (root?.requestFullscreen) {
        try {
          await root.requestFullscreen();
          return;
        } catch (_) { /* Some mobile browsers block element fullscreen; use the fixed overlay. */ }
      }
      document.body.classList.add('schedule-fullscreen-fallback');
      document.getElementById('app')?.classList.add('schedule-fullscreen-fallback-active');
      scheduleFullscreen.value = true;
      scheduleFullscreenFallback.value = true;
    }
    function zoomScheduleTable(amount) {
      scheduleTableZoom.value = Math.min(1.5, Math.max(0.7, Math.round((scheduleTableZoom.value + amount) * 10) / 10));
    }
    const scheduleAdminRowsCache = ref({});
    const scheduleEditHistory = ref([]);
    const scheduleEditHistoryError = ref('');
    // Draft library is isolated from the live schedule. A draft only becomes
    // operational after a later, explicit review and schedule save.
    const scheduleDrafts = ref([]);
    const scheduleDraftsReady = ref(false);
    const scheduleDraftBusy = ref(false);
    const scheduleDraftName = ref('Draft 2026_29 Person/Day');
    const scheduleDraftImportName = ref('Draft 2027_28 Person/Day');
    const scheduleDraftEffectiveDate = ref('2027-02-01');
    const scheduleDraftUseUntilDate = ref('');
    const scheduleDraftContinuous = ref(true);
    const approvedSchedulePlan = ref(null);
    const approvedSchedulePlanHistory = ref([]);
    const scheduleDraftFile = ref(null);
    const scheduleDraftMessage = ref('');
    const scheduleDraftStageSummary = ref('');
    const expandedScheduleDraftId = ref('');
    const positionTransfers = ref([]);
    const transferDrafts = ref([]);
    const transferDate = ref('');
    const transferDateMin = computed(() => {
      const today = fmtDate(new Date());
      const lastPlanned = [...transferDrafts.value].map(move => move.effectiveDate).filter(Boolean).sort().at(-1) || '';
      const rangeStart = adminEditStartDate.value || today;
      return [today, rangeStart, lastPlanned].sort().at(-1);
    });
    const transferFromNo = ref('');
    const transferToNo = ref('');
    const gddlBoundaryLoaded = ref(!CLOUD_ENABLED);
    const scheduleRowsReady = ref(!CLOUD_ENABLED);
    const scheduleEditMode = ref(false);
    const scheduleEditOriginal = ref(null);
    const scheduleEditDirty = ref(false);
    const adminEditStartDate = ref(fmtDate(new Date(currentCycle.value.startYear, currentCycle.value.startMonthNum - 1, 23)));
    const adminEditEndDate = ref(fmtDate(new Date(currentCycle.value.endYear, currentCycle.value.endMonthNum - 1, 22)));
    const adminEditDraftRows = ref({});
    const adminEditOriginalRows = ref({});
    const adminEditLastChange = ref(null);
    const adminPastEditConfirmed = ref(false);
    const scheduleEditRollbackTarget = computed(() => {
      const rolledBack = new Set(scheduleEditHistory.value.filter(item => item.action === 'ROLLBACK' && item.rollbackOf).map(item => item.rollbackOf));
      return scheduleEditHistory.value.filter(item => item.action === 'EDIT' && !rolledBack.has(item.revisionId))
        .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))[0] || null;
    });
    const adminEditSelectedNameDate = computed(() => selectedDateStr.value && selectedDateStr.value >= adminEditStartDate.value && selectedDateStr.value <= adminEditEndDate.value ? selectedDateStr.value : adminEditStartDate.value);
    const adminEditDays = computed(() => {
      const out = []; let d = parseDate(adminEditStartDate.value), end = parseDate(adminEditEndDate.value);
      if (!d || !end || isNaN(d.getTime()) || isNaN(end.getTime()) || end < d) return out;
      for (let i = 0; d <= end && i < 62; i++, d.setDate(d.getDate() + 1)) {
        const dateString = fmtDate(d);
        out.push({ date: new Date(d), dateString, dayName: ['อา','จ','อ','พ','พฤ','ศ','ส'][d.getDay()] });
      }
      return out;
    });
    const adminEditCycleIds = computed(() => [...new Set(adminEditDays.value.map(d => cycleIdForDate(d.date)))]);
    function adminEditRowForCell(rowNo, dateString) {
      const id = cycleIdForDate(parseDate(dateString));
      const rows = transferDrafts.value.length ? draftTransferRowsForCycle(id) : (adminEditDraftRows.value[id] || getCycleContext(id)?.rows || []);
      return rows.find(r => Number(r.no) === Number(rowNo)) || null;
    }
    function adminEditPerson(rowNo, dateString) {
      const row = adminEditRowForCell(rowNo, dateString);
      return row ? rowOnDate(row, dateString) : null;
    }
    function adminEmployeeGddlMetrics(code, includeTransferPreview = true) {
      if (!code || !adminEditDays.value.length) return { maxWeekDays: 0, maxWeekHours: 0, maxConsecutiveDays: 0, weeks: {}, sevenDayStarts: [] };
      const start = parseDate(adminEditDays.value[0].dateString), end = parseDate(adminEditDays.value.at(-1).dateString);
      start.setDate(start.getDate() - 6); end.setDate(end.getDate() + 6);
      const weeks = {}, work = [];
      for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
        const date = fmtDate(d), cycleId = cycleIdForDate(d), cycle = payrollCycles.value.find(c => c.id === cycleId);
        let rows = adminEditDraftRows.value[cycleId] || getCycleContext(cycleId)?.rows || [];
        if (includeTransferPreview && transferDrafts.value.length) rows = draftTransferRowsForCycle(cycleId);
        let hours = 0;
        if (cycle) {
          for (const row of rows) {
            const person = rowOnDate(row, date);
            if (person && !person.isSpare && String(person.code || '').trim() === String(code).trim()) {
              const index = utcDayNum(d.getFullYear(), d.getMonth(), d.getDate()) - utcDayNum(cycle.startYear, cycle.startMonthNum - 1, 23);
              hours = gddlShiftHours(person.position, getEffectiveShift(row, index, date));
              break;
            }
          }
        }
        const monday = new Date(d); monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
        const key = fmtDate(monday), aggregate = weeks[key] || (weeks[key] = { days: 0, hours: 0, dates: [] });
        if (hours > 0) { aggregate.days++; aggregate.hours += hours; aggregate.dates.push(date); }
        work.push({ date, hours });
      }
      let run = 0, maxConsecutiveDays = 0;
      const sevenDayStarts = [];
      work.forEach((day, index) => {
        run = day.hours > 0 ? run + 1 : 0;
        maxConsecutiveDays = Math.max(maxConsecutiveDays, run);
        if (run >= 7) sevenDayStarts.push(work[index - 6].date);
      });
      const weekValues = Object.values(weeks);
      return {
        maxWeekDays: Math.max(0, ...weekValues.map(w => w.days)),
        maxWeekHours: Math.max(0, ...weekValues.map(w => w.hours)),
        maxConsecutiveDays,
        weeks,
        sevenDayStarts
      };
    }
    function adminGddlViolationWorsened(before, after) {
      for (const [week, value] of Object.entries(after.weeks || {})) {
        const old = before.weeks?.[week] || { days: 0, hours: 0 };
        const exceeds = value.days > GDDL_MAX_WEEK_DAYS || value.hours > GDDL_MAX_WEEK_HOURS;
        if (exceeds && (value.days > old.days || value.hours > old.hours)) return true;
      }
      const priorStarts = new Set(before.sevenDayStarts || []);
      return (after.sevenDayStarts || []).some(start => !priorStarts.has(start));
    }
    const adminEditGridRows = computed(() => {
      const result = [];
      (scheduleAdminPreviewRows.value || []).forEach(slotRow => {
        let previous = null;
        adminEditDays.value.forEach(day => {
          const person = adminEditPerson(slotRow.no, day.dateString);
          const vacant = !person || !!person.isSpare;
          const code = vacant ? '' : String(person.code || '').trim();
          const name = vacant ? '[ตำแหน่งว่าง - รอสแปร์]' : String(person.name || '');
          const identity = vacant ? 'VACANT' : `${code}|${name}`;
          if (previous && previous.identity === identity && previous.endDate < day.dateString) {
            previous.endDate = day.dateString;
          } else {
            previous = {
              key: `${slotRow.no}|${identity}|${day.dateString}`,
              id: `${slotRow.no}|${identity}|${day.dateString}`,
              no: slotRow.no,
              position: person?.position || slotRow.position,
              code, name, isSpare: vacant, identity,
              startDate: day.dateString, endDate: day.dateString
            };
            result.push(previous);
          }
        });
      });
      return result;
    });
    function adminEditRowsForDate(dateString) {
      const id = cycleIdForDate(parseDate(dateString));
      const rows = adminEditDraftRows.value[id] || getCycleContext(id)?.rows || [];
      return transferDrafts.value.length ? draftTransferRowsForCycle(id) : rows;
    }
    function adminEditShift(rowNo, dateString) {
      if (!scheduleEditMode.value || !isAdmin.value) return;
      const cycleId = cycleIdForDate(parseDate(dateString));
      const cycle = payrollCycles.value.find(c => c.id === cycleId);
      const ctx = getCycleContext(cycleId);
      const rows = adminEditDraftRows.value[cycleId];
      if (!cycle || !ctx || !rows) { alert('ยังโหลดตารางของวันที่นี้ไม่ครบ กรุณารอสักครู่'); return; }
      const row = rows.find(r => Number(r.no) === Number(rowNo));
      if (!row) return;
      const previewRow = adminEditRowForCell(rowNo, dateString) || row;
      const person = rowOnDate(previewRow, dateString);
      if (Number(rowNo) === 40) { alert('แถวสแปร์หมุนเวียนไม่ใช่แพทเทิร์นกะประจำ จึงแก้จากหน้านี้ไม่ได้'); return; }
      const idx = utcDayNum(parseDate(dateString).getFullYear(), parseDate(dateString).getMonth(), parseDate(dateString).getDate()) - ctx.startDayNum;
      if (getEffectiveShift(row, idx, dateString) === 'R') { alert('วันนี้ถูกลดจุดและแสดงเป็น R แล้ว กรุณายกเลิกการลดจุดก่อน'); return; }
      if (!person.isSpare && leaveShiftIndex.value[`${rowNo}|${dateString}`]) { alert('วันที่นี้มีรายการแจ้งลาอยู่ กรุณาแก้ไขหรือยกเลิกรายการลาก่อน'); return; }
      const today = fmtDate(new Date());
      if (dateString < today && !adminPastEditConfirmed.value) {
        if (!confirm(`วันที่ ${formatDisplayDate(dateString)} เป็นวันย้อนหลัง\nยืนยันให้แก้ตารางย้อนหลังหรือไม่? การอนุญาตนี้จะใช้กับการแก้ย้อนหลังครั้งอื่นในโหมดนี้ด้วย`)) return;
        adminPastEditConfirmed.value = true;
      }
      const choices = ['D','N','H'];
      const oldValue = row.shifts[idx] ?? null;
      const before = oldValue || '-';
      const beforeMetrics = !person.isSpare ? adminEmployeeGddlMetrics(person.code) : null;
      row.shifts[idx] = choices[(choices.indexOf(row.shifts[idx]) + 1) % choices.length];
      adminEditDraftRows.value = { ...adminEditDraftRows.value, [cycleId]: rows };
      if (beforeMetrics) {
        const afterMetrics = adminEmployeeGddlMetrics(person.code);
        const exceeds = afterMetrics.maxWeekDays > GDDL_MAX_WEEK_DAYS || afterMetrics.maxWeekHours > GDDL_MAX_WEEK_HOURS || afterMetrics.maxConsecutiveDays >= 7;
        if (exceeds && adminGddlViolationWorsened(beforeMetrics, afterMetrics)) {
          row.shifts[idx] = oldValue;
          adminEditDraftRows.value = { ...adminEditDraftRows.value, [cycleId]: rows };
          alert(`⚠️ เปลี่ยนกะไม่ได้ เพราะจะทำให้ ${person.name} เกิน GDDL\nสัปดาห์สูงสุด ${afterMetrics.maxWeekDays}/5 วัน · ${afterMetrics.maxWeekHours}/60 ชม. · ทำงานต่อเนื่อง ${afterMetrics.maxConsecutiveDays} วัน`);
          return;
        }
      }
      adminEditLastChange.value = { no: rowNo, date: dateString, name: person.name, before, after: row.shifts[idx] };
      scheduleEditDirty.value = true;
    }
    function adminEditDisplayShift(row, dateString) {
      if (dateString < row.startDate || dateString > row.endDate) return '-';
      row = adminEditRowForCell(row.no, dateString) || row;
      const cycle = payrollCycles.value.find(c => c.id === cycleIdForDate(parseDate(dateString)));
      if (!cycle) return '-';
      const idx = utcDayNum(parseDate(dateString).getFullYear(), parseDate(dateString).getMonth(), parseDate(dateString).getDate()) - utcDayNum(cycle.startYear, cycle.startMonthNum - 1, 23);
      // Use the same daily reduction lookup for vacant and occupied rows.
      return getEffectiveShift(row, idx, dateString) || '-';
    }
    function adminEditColumnTotal(dateString, shift) {
      // Count from the same date-segmented rows shown in the editor. Raw cycle
      // rows do not carry startDate/endDate, so passing them to
      // adminEditDisplayShift made every cell look like '-' and totals stayed 0.
      return adminEditGridRows.value.reduce((total, row) => {
        if (dateString < row.startDate || dateString > row.endDate || row.isSpare) return total;
        return total + (adminEditDisplayShift(row, dateString) === shift ? 1 : 0);
      }, 0);
    }
    function scrollAdminSchedule(direction) {
      const el = document.querySelector('#printableAdminScheduleArea .admin-schedule-scroll');
      if (el) el.scrollBy({ left: Math.sign(Number(direction) || 1) * Math.max(420, Math.floor(el.clientWidth * 0.75)), behavior: 'smooth' });
    }
    function updateAdminStickyOffset() {
      const scroller = document.querySelector('#printableAdminScheduleArea .admin-schedule-scroll');
      if (!scroller) return;
      const nav = document.getElementById('mainNavigationBar');
      const navBottom = nav ? nav.getBoundingClientRect().bottom : 0;
      const scrollerTop = scroller.getBoundingClientRect().top;
      // When the grid scrolls beneath the fixed navigation, move its sticky
      // date/header row down to the visible edge instead of letting it vanish.
      const headerHeight = scroller.querySelector('thead')?.getBoundingClientRect().height || 48;
      const maxTop = Math.max(0, scroller.clientHeight - headerHeight);
      const top = Math.min(maxTop, Math.max(0, Math.ceil(navBottom - scrollerTop)));
      scroller.style.setProperty('--admin-sticky-top', `${top}px`);
    }

    // สร้างแถวตารางเวรของรอบหนึ่งจากแพทเทิร์น Master (ไม่บันทึกลง localStorage)
    function buildCycleRows(cycle) {
      const cycleDays = getCycleDays(cycle);

      const rows = permanentStaff.value.map((slot, idx) => {
        // ลำดับใน permanentStaff ตรงกับแถวใน Draft (No.1 = แถว 1 ... No.39 = แถว 39)
        const shifts = cycleDays.map(d => getPatternShift(idx, d.date));
        const row = {
          id: slot.no,
          no: slot.no,
          position: slot.position,
          code: slot.code,
          name: slot.name,
          startDate: '',
          endDate: '',
          isSpare: !!slot.isVacant,
          workHoursType: slot.workHoursType,
          replacementName: null,
          replacementType: null,
          shifts
        };
        applyRosterSegmentsToRow(row, slot, cycleDays);
        return row;
      });

      // Add Row 40 Relief Pool
      rows.push({
        id: 40,
        no: 40,
        position: 'Spare Relief Pool (โควตาสแปร์หมุนเวียน)',
        code: 'SPARE-RELIEF',
        name: 'รปภ. สแปร์หมุนเวียนตามสัญญา',
        isSpare: true,
        isReliefPool: true,
        workHoursType: '06:30 - 18:30 / 18:30 - 06:30',
        replacementName: null,
        replacementType: null,
        shifts: cycleDays.map(d => getPatternShift(39, d.date))
      });

      return applyApprovedRecurringDraft(rows, cycle);
    }

    function adminShiftOverrideMap(adminDoc, cycle, rowNo) {
      if (!adminDoc || !cycle) return {};
      if (adminDoc.shiftOverrides && typeof adminDoc.shiftOverrides === 'object' && !Array.isArray(adminDoc.shiftOverrides)) return { ...adminDoc.shiftOverrides };
      // Compatibility: older versions saved the whole row. Treat only cells
      // that differ from the normal Draft pattern as explicit Admin overrides.
      const legacy = Array.isArray(adminDoc.shifts) ? adminDoc.shifts : [];
      const draft = buildCycleRows(cycle).find(row => Number(row.no) === Number(rowNo));
      if (!draft) return {};
      const days = getCycleDays(cycle), overrides = {};
      legacy.forEach((shift, index) => {
        if (days[index] && shift !== draft.shifts[index]) overrides[days[index].dateString] = shift;
      });
      return overrides;
    }

    function applyAdminScheduleOverrides(rows, adminDocs, cycle) {
      if (!Array.isArray(rows) || !Array.isArray(adminDocs) || !adminDocs.length || !cycle) return rows;
      const days = getCycleDays(cycle);
      adminDocs.forEach(doc => {
        const target = rows.find(row => Number(row.no) === Number(doc.no));
        if (!target || Number(doc.no) < 1 || Number(doc.no) > 39) return;
        const overrides = adminShiftOverrideMap(doc, cycle, doc.no);
        Object.entries(overrides).forEach(([date, shift]) => {
          const index = days.findIndex(day => day.dateString === date);
          if (index >= 0 && target.shifts && ['D', 'N', 'H', 'PH', 'L'].includes(shift)) target.shifts[index] = shift;
        });
      });
      return rows;
    }

    function applyLocalAdminOverrides(rows, cycle) {
      const docs = safeParse(`sws_admin_schedule_${cycle.id}`, []);
      return applyAdminScheduleOverrides(rows, Array.isArray(docs) ? docs : [], cycle);
    }

    function subscribeApprovedSchedulePlan() {
      if (!CLOUD_ENABLED || unsubApprovedSchedulePlan) return;
      unsubApprovedSchedulePlan = fbDb.collection('settings').doc('schedule_drafts').onSnapshot(snap => {
        approvedSchedulePlan.value = snap.exists ? (snap.data()?.approvedPlan || null) : null;
        if (scheduleRowsReady.value && !scheduleEditMode.value) initSchedule();
      }, error => console.warn('อ่านแม่แบบ Draft ที่อนุมัติแล้วไม่ได้', error));
    }

    function initSchedule() {
      const cycle = currentCycle.value;
      if (CLOUD_ENABLED) {
        // แสดงค่าจากแพทเทิร์นทันที แล้วนำแถวที่ถูกแก้ไขในระบบกลางมาทับแบบเรียลไทม์
        scheduleRowsReady.value = false;
        scheduleData.value = buildCycleRows(cycle);
        subscribeCycleRows(cycle);
        return;
      }
      const saved = safeParse(`sws_schedule_v3_${cycle.id}`, null);
      if (Array.isArray(saved) && saved.length) {
        // รอบปัจจุบันใช้ทะเบียนล่าสุด และคุมการนับย้อนหลังด้วยวันที่เริ่มงาน
        applyRosterHistoryToCycle(saved, cycle);
        syncRowsWithRoster(saved);
        applyApprovedRecurringDraft(saved, cycle);
        scheduleData.value = applyLocalAdminOverrides(saved, cycle);
        scheduleRowsReady.value = true;
        return;
      }
      scheduleData.value = applyLocalAdminOverrides(buildCycleRows(cycle), cycle);
      scheduleRowsReady.value = true;
      saveSchedule();
    }

    function saveSchedule(onlyRow) {
      if (CLOUD_ENABLED) {
        cloudSaveRows(currentCycle.value.id, onlyRow ? [onlyRow] : scheduleData.value);
        return;
      }
      const cycle = currentCycle.value;
      const storageKey = `sws_schedule_v3_${cycle.id}`;
      localStorage.setItem(storageKey, JSON.stringify(scheduleData.value));
    }

    async function resetScheduleToMaster() {
      if (!isAdmin.value) {
        alert('🔒 ปุ่มรีเซ็ต Master ใช้ได้เฉพาะ Admin (Site Manager) เท่านั้น');
        return;
      }
      if (!confirm('⚠️ ต้องการรีเซ็ตตารางเวรของรอบนี้กลับสู่ Master Draft ดั้งเดิมหรือไม่?\n(ข้อมูลการสลับกะที่เคยแก้ไขด้วยมือจะถูกแทนที่)')) return;
      const cycle = currentCycle.value;
      if (CLOUD_ENABLED) {
        try {
          const snap = await fbDb.collection('schedules').doc(cycle.id).collection('rows').get();
          await commitOps(snap.docs.map(d => batch => batch.delete(d.ref)));
          initSchedule();
          alert('✅ รีเซ็ตตารางเวรกลับสู่ค่าเริ่มต้นเรียบร้อยแล้ว');
        } catch (e) {
          cloudWriteError(e);
        }
        return;
      }
      localStorage.removeItem(`sws_schedule_v3_${cycle.id}`);
      initSchedule();
      alert('✅ รีเซ็ตตารางเวรกลับสู่ค่าเริ่มต้นเรียบร้อยแล้ว');
    }

    // =========================================================================
    // 1 & 3. LEAVE & REPLACEMENT SYSTEM (With Employee Code & Name for Both)
    // =========================================================================
    const leaveRecords = ref([]);
    const leaveRecordsReady = ref(!CLOUD_ENABLED);
    const showLeaveModal = ref(false);
    const editingLeaveId = ref(null);
    const leaveForm = ref({
      guardNo: 1,
      guardCode: '',
      guardName: '',
      date: fmtDate(new Date()),
      reason: 'ลากิจ'
    });

    const leaveReasons = ['ลากิจ', 'ลาป่วย', 'ลาพักร้อน'];
    function leaveDisplayStatus(reason) {
      return String(reason || '').trim() === 'ลาพักร้อน' ? 'PH' : 'L';
    }

    function initLeaveRecords() {
      if (CLOUD_ENABLED) {
        leaveRecords.value = [];
        return;
      }
      const saved = safeParse('sws_leave_records', []);
      leaveRecords.value = Array.isArray(saved) ? saved : [];
    }

    function saveLeaveRecords() {
      localStorage.setItem('sws_leave_records', JSON.stringify(leaveRecords.value));
    }

    function persistLeaveAdd(record) {
      if (CLOUD_ENABLED) {
        cloudWrite(fbDb.collection('leaveRecords').doc(String(record.id)).set(plain(record)));
      } else {
        saveLeaveRecords();
      }
    }

    function persistLeaveUpdate(record) {
      if (CLOUD_ENABLED) {
        cloudWrite(fbDb.collection('leaveRecords').doc(String(record.id)).set(plain(record)));
      } else {
        saveLeaveRecords();
      }
    }

    async function loadScheduleRowForCycle(cycleId, guardNo) {
      const cycle = payrollCycles.value.find(c => c.id === cycleId);
      if (!cycle) return null;
      if (cycleId === currentCycle.value.id) {
        const rows = scheduleData.value;
        return { cycle, rows, row: rows.find(r => Number(r.no) === Number(guardNo)), current: true };
      }
      if (CLOUD_ENABLED) {
        const ref = fbDb.collection('schedules').doc(cycleId).collection('rows').doc(String(guardNo));
        const snap = await ref.get();
        const row = snap.exists ? snap.data() : (buildCycleRows(cycle).find(r => Number(r.no) === Number(guardNo)) || null);
        return { cycle, rows: null, row, ref, current: false };
      }
      const key = `sws_schedule_v3_${cycleId}`;
      const saved = safeParse(key, null);
      const rows = Array.isArray(saved) && saved.length ? saved : buildCycleRows(cycle);
      return { cycle, rows, row: rows.find(r => Number(r.no) === Number(guardNo)), key, current: false };
    }

    function persistScheduleRowForCycle(cycleId, row, rows, key, ref) {
      if (cycleId === currentCycle.value.id) {
        saveSchedule(row);
      } else if (CLOUD_ENABLED) {
        cloudWrite(ref.set(plain(row)));
      } else {
        const list = rows || safeParse(key || `sws_schedule_v3_${cycleId}`, []);
        const i = list.findIndex(r => Number(r.no) === Number(row.no));
        if (i >= 0) list[i] = row;
        localStorage.setItem(key || `sws_schedule_v3_${cycleId}`, JSON.stringify(list));
      }
    }

    function persistLeaveRemove(record) {
      if (CLOUD_ENABLED) {
        cloudWrite(fbDb.collection('leaveRecords').doc(String(record.id)).delete());
      } else {
        saveLeaveRecords();
      }
    }

    function openLeaveModal(guardNo = null) {
      editingLeaveId.value = null;
      leaveForm.value.reason = 'ลากิจ';
      leaveForm.value.date = fmtDate(new Date());
      if (guardNo) {
        const staff = permanentStaff.value.find(s => s.no === guardNo);
        if (staff) {
          leaveForm.value.guardNo = staff.no;
          leaveForm.value.guardCode = staff.code;
          leaveForm.value.guardName = staff.name;
        }
      } else {
        const first = permanentStaff.value.find(s => !s.isVacant) || permanentStaff.value[0];
        leaveForm.value.guardNo = first.no;
        leaveForm.value.guardCode = first.code;
        leaveForm.value.guardName = first.name;
      }
      showLeaveModal.value = true;
    }

    function openEditLeaveModal(record) {
      editingLeaveId.value = record.id;
      leaveForm.value = {
        guardNo: record.guardNo, guardCode: record.guardCode || '', guardName: record.guardName || '',
        date: record.date, reason: record.reason || ''
      };
      showLeaveModal.value = true;
    }

    // รายชื่อผู้ครองตำแหน่ง ณ วันที่ลา (กรณีคนเข้า/ออกกลางรอบ จะได้ตัวคนที่ถูกต้องของวันนั้น)
    const leavePeopleOnDate = computed(() => {
      const f = leaveForm.value;
      const d = f.date ? parseDate(f.date) : null;
      if (!d || isNaN(d.getTime())) return [];
      const ctx = getCycleContext(cycleIdForDate(d));
      if (!ctx) return [];
      return ctx.rows.filter(r => r.no >= 1 && r.no <= 39).map(r => rowOnDate(r, f.date)).filter(r => !r.isSpare)
        .map(r => ({ no: r.no, code: r.code || '', name: r.name, position: r.position }));
    });

    function onLeaveGuardChange() {
      const person = leavePeopleOnDate.value.find(p => Number(p.no) === Number(leaveForm.value.guardNo))
        || permanentStaff.value.find(s => s.no === leaveForm.value.guardNo);
      if (person) {
        leaveForm.value.guardCode = person.code;
        leaveForm.value.guardName = person.name;
      }
    }

    // สร้างข้อความ "แทน: ..." ใต้ชื่อในตาราง จากรายการลาจริงของคนนั้นในรอบนั้น
    // (เดิมเก็บเป็นค่าเดียวต่อแถว ทำให้ลาหลายวันแล้วชื่อคนแทนทับกัน/ยกเลิกวันหนึ่งแล้วหายหมด)
    function refreshReplacementLabel(row, cycleId) {
      const recs = leaveRecords.value
        .filter(r => cycleIdForRecordDate(r.date) === cycleId && r.guardNo === row.no && r.replacementName)
        .sort((a, b) => a.date.localeCompare(b.date));
      if (!recs.length) {
        row.replacementName = null;
        row.replacementType = null;
        return;
      }
      row.replacementName = recs
        .map(r => `${r.replacementName} (${r.replacementCode || '-'}) [${r.date.slice(8)}]`)
        .join(', ');
      row.replacementType = recs[recs.length - 1].replaceType;
    }

    // แจ้งคนลา: บันทึกว่าคนประจำคนไหนลาวันไหน -> ระบบนับเป็นยอดที่ต้องขอสแปร์
    // ผูกกับรอบเงินเดือนตาม "วันที่ลา" โดยอัตโนมัติ ไม่ว่าหน้าจอกำลังดูรอบไหนอยู่
    async function submitLeave() {
      const f = leaveForm.value;
      const editRecord = editingLeaveId.value ? leaveRecords.value.find(r => r.id === editingLeaveId.value) : null;
      if (editingLeaveId.value && !editRecord) {
        alert('⚠️ ไม่พบรายการลาที่ต้องการแก้ไข กรุณาปิดหน้าต่างแล้วเปิดใหม่');
        return;
      }
      if (!f.guardName) {
        alert('⚠️ กรุณาระบุชื่อพนักงานที่ลา');
        return;
      }
      if (!f.date) {
        alert('⚠️ กรุณาระบุวันที่ลา');
        return;
      }
      if (!f.reason) { alert('⚠️ กรุณาเลือกเหตุผลการลา'); return; }
      const dateObj = parseDate(f.date);
      const cycleId = cycleIdForDate(dateObj);
      const cycle = payrollCycles.value.find(c => c.id === cycleId);
      if (!cycle) {
        const list = payrollCycles.value;
        alert(`⚠️ วันที่ ${formatDisplayDate(f.date)} อยู่นอกช่วงรอบเงินเดือนที่ระบบรองรับ (${list[0].name} ถึง ${list[list.length - 1].name})`);
        return;
      }
      const dayIdx = utcDayNum(dateObj.getFullYear(), dateObj.getMonth(), dateObj.getDate())
        - utcDayNum(cycle.startYear, cycle.startMonthNum - 1, 23);
      const isCurrent = cycleId === currentCycle.value.id;

      // หาแถวของคนลาในรอบที่วันที่นั้นสังกัดอยู่
      let row = null;
      let allRows = null;
      let cloudRef = null;
      try {
        if (isCurrent) {
          row = scheduleData.value.find(r => r.no === f.guardNo);
        } else if (CLOUD_ENABLED) {
          cloudRef = fbDb.collection('schedules').doc(cycleId).collection('rows').doc(String(f.guardNo));
          const snap = await cloudRef.get();
          row = snap.exists ? snap.data() : (buildCycleRows(cycle).find(r => r.no === f.guardNo) || null);
        } else {
          const saved = safeParse(`sws_schedule_v3_${cycleId}`, null);
          allRows = Array.isArray(saved) && saved.length ? saved : buildCycleRows(cycle);
          row = allRows.find(r => r.no === f.guardNo);
        }
      } catch (e) {
        cloudWriteError(e);
        return;
      }
      if (!row || !Array.isArray(row.shifts) || dayIdx < 0 || dayIdx >= row.shifts.length) {
        alert('⚠️ ไม่พบตำแหน่ง/วันที่ที่เลือกในตารางเวร');
        return;
      }

      // ตำแหน่งที่เปลี่ยนคนกลางรอบ: ผู้ลาต้องตรงกับผู้ครองตำแหน่งในวันที่ลา
      if (row.segments && row.segments.length > 1) {
        const onDay = rowOnDate(row, f.date);
        if (onDay.isSpare) { alert(`⚠️ วันที่ ${formatDisplayDate(f.date)} ตำแหน่ง No.${f.guardNo} เป็นตำแหน่งว่าง ไม่มีผู้ปฏิบัติงานให้บันทึกลา`); return; }
        if (!samePerson(onDay, { code: f.guardCode, name: f.guardName })) {
          alert(`⚠️ วันที่ ${formatDisplayDate(f.date)} ผู้ครองตำแหน่ง No.${f.guardNo} คือ ${onDay.name} (${onDay.code || '-'}) ไม่ตรงกับผู้ลาที่เลือก กรุณาเลือกใหม่`);
          return;
        }
      }
      const prevShift = getEffectiveShift(row, dayIdx, f.date);
      if (prevShift === 'H') {
        alert(`⚠️ วันที่ ${formatDisplayDate(f.date)} เป็นวันหยุด (H) ของ ${f.guardName} อยู่แล้ว`);
        return;
      }
      if (prevShift === 'R') {
        alert(`⚠️ วันที่ ${formatDisplayDate(f.date)} ของ ${f.guardName} ถูกกำหนดเป็น R (ลดจุด) อยู่แล้ว ไม่ต้องบันทึกเป็นวันลา`);
        return;
      }
      const sameLeaveDate = !!editRecord && f.date === editRecord.date;
      if ((prevShift === 'L' || leaveShiftIndex.value[`${f.guardNo}|${f.date}`]) && !sameLeaveDate) {
        alert(`⚠️ วันที่ ${formatDisplayDate(f.date)} มีบันทึกลาของ ${f.guardName} อยู่แล้ว`);
        return;
      }

      const staff = permanentStaff.value.find(s => s.no === f.guardNo);
      if (editRecord) {
        let oldCycleId = cycleIdForRecordDate(editRecord.date) || editRecord.cycleId;
        let oldCtx = null;
        if (!sameLeaveDate) {
          oldCtx = oldCycleId === cycleId ? { cycle, rows: allRows, row, key: isCurrent ? null : (CLOUD_ENABLED ? null : `sws_schedule_v3_${cycleId}`), ref: cloudRef }
            : await loadScheduleRowForCycle(oldCycleId, editRecord.guardNo);
          const oldDayIdx = oldCtx ? getCycleDays(oldCtx.cycle).findIndex(d => d.dateString === editRecord.date) : -1;
          if (!oldCtx || !oldCtx.row || oldDayIdx < 0 || !['L', 'PH'].includes(getEffectiveShift(oldCtx.row, oldDayIdx, editRecord.date))) {
            alert('⚠️ ไม่สามารถย้ายรายการลาได้ เพราะสถานะตารางเวรเดิมเปลี่ยนไปแล้ว กรุณาตรวจสอบตารางก่อน');
            return;
          }
          oldCtx.row.shifts[oldDayIdx] = editRecord.originalShift || editRecord.shift;
          row.shifts[dayIdx] = leaveDisplayStatus(f.reason);
          editRecord.date = f.date;
          editRecord.shift = prevShift === 'N' ? 'N' : 'D';
          editRecord.originalShift = prevShift;
          editRecord.cycleId = cycleId;
          if (oldCycleId !== cycleId) {
            refreshReplacementLabel(oldCtx.row, oldCycleId);
            persistScheduleRowForCycle(oldCycleId, oldCtx.row, oldCtx.rows, oldCtx.key, oldCtx.ref);
          }
          refreshReplacementLabel(row, cycleId);
          persistScheduleRowForCycle(cycleId, row, allRows, isCurrent ? null : (CLOUD_ENABLED ? null : `sws_schedule_v3_${cycleId}`), cloudRef);
        }
        editRecord.guardNo = f.guardNo;
        editRecord.guardCode = f.guardCode;
        editRecord.guardName = f.guardName;
        editRecord.position = staff ? staff.position : row.position;
        editRecord.reason = f.reason;
        editRecord.updatedAt = new Date().toISOString();
        editRecord.updatedBy = currentUser.value ? currentUser.value.name : 'Supervisor';
        persistLeaveUpdate(editRecord);
        showLeaveModal.value = false;
        editingLeaveId.value = null;
        alert(`✅ แก้ไขรายการลาเรียบร้อยแล้ว\nผู้ลา: ${f.guardName}\nวันที่ ${formatDisplayDate(editRecord.date)} กะ${editRecord.shift === 'N' ? 'ดึก' : 'เช้า'}`);
        return;
      }

      row.shifts[dayIdx] = leaveDisplayStatus(f.reason);
      const shift = prevShift === 'N' ? 'N' : 'D';

      const newRecord = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, // ไม่ซ้ำแม้บันทึกพร้อมกันในมิลลิวินาทีเดียว
        cycleId,
        date: f.date,
        shift,
        originalShift: prevShift, // เก็บกะเดิมไว้คืนค่าเมื่อยกเลิก (เช่น PH)
        guardNo: f.guardNo,
        guardCode: f.guardCode,
        guardName: f.guardName,
        position: staff ? staff.position : row.position,
        reason: f.reason,
        loggedBy: currentUser.value ? currentUser.value.name : 'Supervisor',
        timestamp: new Date().toISOString()
      };

      leaveRecords.value.unshift(newRecord);
      persistLeaveAdd(newRecord);
      if (isCurrent) {
        saveSchedule(row);
      } else if (CLOUD_ENABLED) {
        cloudWrite(cloudRef.set(plain(row)));
      } else {
        localStorage.setItem(`sws_schedule_v3_${cycleId}`, JSON.stringify(allRows));
      }
      showLeaveModal.value = false;
      alert(`✅ บันทึกคนลาสำเร็จ\nผู้ลา: ${f.guardName}\nวันที่ ${formatDisplayDate(newRecord.date)} กะ${shift === 'N' ? 'ดึก' : 'เช้า'} (${cycle.name})\nระบบนับเป็นยอดที่ต้องขอสแปร์ 1 อัตรา`);
    }

    function cancelLeave(record) {
      if (!confirm(`คุณต้องการยกเลิกการลาของ ${record.guardName} วันที่ ${formatDisplayDate(record.date)} หรือไม่?`)) return;

      leaveRecords.value = leaveRecords.value.filter(r => r.id !== record.id);
      persistLeaveRemove(record);
      const restoreShift = record.originalShift || record.shift;

      const recordCycleId = cycleIdForRecordDate(record.date) || record.cycleId;
      if (recordCycleId === currentCycle.value.id) {
        // รอบที่เปิดอยู่: คืนกะในตารางที่แสดงอยู่
        const dayIdx = currentCycleDays.value.findIndex(d => d.dateString === record.date);
        const row = scheduleData.value.find(s => s.no === record.guardNo);
        if (row && dayIdx !== -1) {
          row.shifts[dayIdx] = restoreShift;
          refreshReplacementLabel(row, recordCycleId);
          saveSchedule(row);
        }
      } else {
        // รายการลาของรอบอื่น: แก้ในตารางที่บันทึกไว้ของรอบนั้นโดยตรง
        const cycle = payrollCycles.value.find(c => c.id === recordCycleId);
        if (cycle) {
          const patch = row => {
            const idx = getCycleDays(cycle).findIndex(d => d.dateString === record.date);
            if (idx === -1) return false;
            row.shifts[idx] = restoreShift;
            refreshReplacementLabel(row, recordCycleId);
            return true;
          };
          if (CLOUD_ENABLED) {
            cloudPatchRow(recordCycleId, record.guardNo, patch);
          } else {
            const key = `sws_schedule_v3_${recordCycleId}`;
            const rows = safeParse(key, null);
            if (Array.isArray(rows)) {
              const row = rows.find(r => r.no === record.guardNo);
              if (row && patch(row)) localStorage.setItem(key, JSON.stringify(rows));
            }
          }
        }
      }
      alert('✅ ยกเลิกรายการลาเรียบร้อยแล้ว');
    }

    // =========================================================================
    // SPARE REQUESTS & ARRIVALS (ขอสแปร์ / สแปร์ที่มาปฏิบัติงาน)
    //   ยอดขอสแปร์ของแต่ละกะ = ตำแหน่งว่าง (รอสแปร์) ที่มีกะทำงานวันนั้น + คนประจำที่แจ้งลา
    //   คนประจำที่ไม่ได้ลา = ไม่ต้องขอสแปร์ / สแปร์ที่มาจริงบันทึกแยกเป็นรายกะ (ไม่ผูกกับคนลาคนใด)
    //   พอกะสิ้นสุด ถ้าสแปร์มาไม่ครบ = จุดขาด
    // =========================================================================
    const SPARE_TYPE = 'สแปร์ บ.ต้นสังกัด'; // สแปร์มีประเภทเดียว (แทนเฉพาะกะนั้นของวันนั้น) / คนประจำคนใหม่ให้บรรจุในทะเบียน รปภ.ประจำ

    // =========================================================================
    // สแปร์ประจำ (รายชื่อที่มาบ่อยๆ เพื่อเลือกกรอกฟอร์มได้เลย)
    // =========================================================================
    const regularSpares = ref([]);
    const regularSparesReady = ref(!CLOUD_ENABLED);
    const regularSparesLoadError = ref('');
    const showRegularSpareMgr = ref(false);
    const regularSpareForm = ref({ code: '', name: '' });
    const sparePeople = ref([]);
    const sparePeopleReady = ref(!CLOUD_ENABLED);
    const sparePeopleLoadError = ref('');
    const sparePersonForm = ref({ code: '', name: '' });
    const editingSparePersonId = ref(null);
    const sparePersonSearch = ref('');
    const spareMergeSourceId = ref('');
    const spareMergeTargetId = ref('');
    const spareRegistryBusy = ref(false);
    const spareArrivalsLoadError = ref('');
    const spareRegistryRetrying = ref(false);
    const legacySpareReviewItems = ref([]);

    function normalizeSpareName(name) {
      return String(name || '').trim().toLowerCase().replace(/[\s.\-_/()]+/g, '');
    }
    function normalizeSpareCode(code) {
      return String(code || '').trim().toUpperCase().replace(/\s+/g, '');
    }
    function spareNamesLikelySame(first, second) {
      const a = Array.from(normalizeSpareName(first)), b = Array.from(normalizeSpareName(second));
      if (!a.length || !b.length) return false;
      if (a.join('') === b.join('')) return true;
      if (Math.min(a.length, b.length) < 8 || Math.abs(a.length - b.length) > 1) return false;
      let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
      for (let i = 1; i <= a.length; i++) {
        const row = [i];
        for (let j = 1; j <= b.length; j++) row[j] = Math.min(row[j - 1] + 1, prev[j] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        prev = row;
      }
      return prev[b.length] <= 1;
    }
    function createSparePerson(code, name, extra = {}) {
      const now = new Date().toISOString();
      return {
        id: 'sp-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
        code: String(code || '').trim(), name: String(name || '').trim(), status: 'ACTIVE',
        aliases: [], createdAt: now, updatedAt: now,
        createdBy: currentUser.value ? currentUser.value.name : 'Supervisor', ...extra
      };
    }
    function upsertSparePersonLocal(person) {
      const index = sparePeople.value.findIndex(p => String(p.id) === String(person.id));
      if (index < 0) sparePeople.value.push(person);
      else sparePeople.value[index] = person;
    }
    const activeSparePeople = computed(() => sparePeople.value
      .filter(p => p.status !== 'MERGED' && p.status !== 'INACTIVE')
      .slice().sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'th')));
    const filteredSparePeople = computed(() => {
      const q = normalizeSpareName(sparePersonSearch.value);
      const codeQuery = normalizeSpareCode(sparePersonSearch.value);
      return sparePeople.value.filter(p => p.status !== 'MERGED'
        && (!q || normalizeSpareName(p.name).includes(q) || normalizeSpareCode(p.code).includes(codeQuery)))
        .slice().sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'th'));
    });
    function spareMergedIntoLabel(person) {
      const target = sparePeople.value.find(p => String(p.id) === String(person?.mergedInto));
      return target ? `${target.name} (${target.code || 'ไม่มีรหัส'})` : 'ทะเบียนหลักไม่พบ';
    }
    function sparePersonAliasLabels(person) {
      const seen = new Set();
      return (person?.aliases || []).filter(alias => {
        const key = JSON.stringify([normalizeSpareCode(alias.code), normalizeSpareName(alias.name)]);
        if (seen.has(key)) return false;
        seen.add(key); return true;
      }).map(alias => (alias.name || '-') + ' (' + (alias.code || 'ไม่มีรหัส') + ')').join(' · ') || '-';
    }
    const spareDuplicateGroups = computed(() => {
      const people = sparePeople.value.filter(p => p.status !== 'MERGED');
      const parents = people.map((_, i) => i);
      const find = i => parents[i] === i ? i : (parents[i] = find(parents[i]));
      const join = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parents[rb] = ra; };
      for (let i = 0; i < people.length; i++) for (let j = i + 1; j < people.length; j++) {
        const sameCode = normalizeSpareCode(people[i].code) && normalizeSpareCode(people[i].code) === normalizeSpareCode(people[j].code);
        if (sameCode || spareNamesLikelySame(people[i].name, people[j].name)) join(i, j);
      }
      const groups = new Map();
      people.forEach((person, i) => {
        const root = find(i);
        if (!groups.has(root)) groups.set(root, []);
        groups.get(root).push(person);
      });
      return [...groups.values()].filter(group => group.length > 1);
    });
    const unlinkedSpareCount = computed(() => spareArrivals.value.filter(r => r.name && !r.personId).length);
    function initSparePeople() {
      if (CLOUD_ENABLED) { sparePeople.value = []; sparePeopleReady.value = false; return; }
      const saved = safeParse('sws_spare_people', []);
      sparePeople.value = Array.isArray(saved) ? saved : [];
      sparePeopleReady.value = true;
    }
    function persistSparePeople() {
      if (CLOUD_ENABLED) return commitOps(sparePeople.value.map(p =>
        batch => batch.set(fbDb.collection('sparePeople').doc(String(p.id)), plain(p))));
      localStorage.setItem('sws_spare_people', JSON.stringify(sparePeople.value));
      return Promise.resolve();
    }
    async function saveSparePersonRecord(person) {
      if (CLOUD_ENABLED) return fbDb.collection('sparePeople').doc(String(person.id)).set(plain(person));
      localStorage.setItem('sws_spare_people', JSON.stringify(sparePeople.value));
    }
    function openNewSparePerson() {
      editingSparePersonId.value = null;
      sparePersonForm.value = { code: '', name: '' };
    }
    function editSparePerson(person) {
      if (!isAdmin.value || person.status === 'MERGED') return;
      editingSparePersonId.value = person.id;
      sparePersonForm.value = { code: person.code || '', name: person.name || '' };
    }
    function cancelSparePersonEdit() {
      editingSparePersonId.value = null;
      sparePersonForm.value = { code: '', name: '' };
    }
    async function saveSparePerson() {
      if (!isAdmin.value) return;
      const code = String(sparePersonForm.value.code || '').trim();
      const name = String(sparePersonForm.value.name || '').trim();
      if (!name) { alert('⚠️ กรุณากรอกชื่อ-สกุลสแปร์'); return; }
      const duplicate = activeSparePeople.value.find(p => p.id !== editingSparePersonId.value
        && normalizeSpareCode(p.code) === normalizeSpareCode(code)
        && normalizeSpareName(p.name) === normalizeSpareName(name));
      if (duplicate) {
        if (editingSparePersonId.value) {
          const source = sparePeople.value.find(p => p.id === editingSparePersonId.value);
          if (!source || source.status === 'MERGED') return;
          await mergeSparePeople(source.id, duplicate.id, true);
        } else {
          alert('⚠️ มีทะเบียนข้อมูลเดียวกันอยู่แล้ว: ' + duplicate.name + ' (' + (duplicate.code || 'ไม่มีรหัส') + ')');
        }
        return;
      }
      const now = new Date().toISOString();
      if (editingSparePersonId.value) {
        const old = sparePeople.value.find(p => p.id === editingSparePersonId.value);
        if (!old) return;
        const aliases = [...(old.aliases || [])];
        if (old.code !== code || old.name !== name) aliases.push({ code: old.code || '', name: old.name || '', changedAt: now });
        const updated = { ...old, code, name, aliases, updatedAt: now, updatedBy: currentUser.value?.name || 'Admin' };
        const records = spareArrivals.value.filter(r => r.personId === old.id).map(r => ({
          ...r, code, name, updatedAt: now, updatedBy: currentUser.value?.name || 'Admin',
          identityChange: { previousCode: r.code || '', previousName: r.name || '', at: now }
        }));
        try {
          if (CLOUD_ENABLED) {
            await commitOpsSequential([
              ...records.map(r => batch => batch.set(fbDb.collection('spareArrivals').doc(String(r.id)), plain(r))),
              batch => batch.set(fbDb.collection('sparePeople').doc(String(updated.id)), plain(updated))
            ]);
          } else {
            const idx = sparePeople.value.findIndex(p => p.id === old.id); sparePeople.value[idx] = updated;
            records.forEach(r => { const i = spareArrivals.value.findIndex(x => x.id === r.id); if (i >= 0) spareArrivals.value[i] = r; });
            localStorage.setItem('sws_spare_people', JSON.stringify(sparePeople.value)); saveSpareArrivals();
          }
          if (CLOUD_ENABLED) {
            const idx = sparePeople.value.findIndex(p => p.id === old.id); if (idx >= 0) sparePeople.value[idx] = updated;
            records.forEach(r => { const i = spareArrivals.value.findIndex(x => x.id === r.id); if (i >= 0) spareArrivals.value[i] = r; });
          }
          regularSpares.value = regularSpares.value.map(p => p.personId === old.id ? { ...p, code, name } : p);
          saveRegularSpares();
        } catch (e) { cloudWriteError(e); return; }
      } else {
        const sameName = activeSparePeople.value.filter(p => spareNamesLikelySame(p.name, name));
        if (!sparePeopleReady.value || sparePeopleLoadError.value) {
          if (!confirm('ทะเบียนสแปร์เดิมยังโหลดไม่ครบ จึงตรวจรหัส/ชื่อซ้ำไม่ได้\n\nยืนยันว่าเป็นสแปร์รายใหม่ที่ยังไม่มีในระบบ และต้องการเพิ่มต่อหรือไม่?')) return;
        }
        if (sameName.length && !confirm('พบชื่อเหมือน/ใกล้เคียงในทะเบียน: '
          + sameName.map(p => p.name + ' (' + (p.code || 'ไม่มีรหัส') + ')').join(', ')
          + '\n\nยืนยันว่าเป็นคนละคนและเพิ่มทะเบียนใหม่หรือไม่?')) return;
        const person = createSparePerson(code, name);
        try {
          if (CLOUD_ENABLED) await fbDb.collection('sparePeople').doc(person.id).set(plain(person));
          upsertSparePersonLocal(person);
          if (!CLOUD_ENABLED) localStorage.setItem('sws_spare_people', JSON.stringify(sparePeople.value));
        } catch (e) { cloudWriteError(e); return; }
      }
      cancelSparePersonEdit();
    }
    function setSparePersonActive(person, active) {
      if (!isAdmin.value || !person || person.status === 'MERGED') return;
      const updated = { ...person, status: active ? 'ACTIVE' : 'INACTIVE', updatedAt: new Date().toISOString(), updatedBy: currentUser.value?.name || 'Admin' };
      const i = sparePeople.value.findIndex(p => p.id === person.id);
      if (i < 0) return;
      sparePeople.value[i] = updated;
      if (!active) {
        regularSpares.value = regularSpares.value.filter(p => p.personId !== person.id);
        saveRegularSpares();
      }
      saveSparePersonRecord(updated).catch(cloudWriteError);
    }

    async function migrateLegacySparePeople() {
      if (!isAdmin.value || !spareArrivalsReady.value || spareRegistryBusy.value) return;
      const approved = legacySpareReviewItems.value.filter(item => item.confirmed);
      if (!approved.length) { alert('กรุณาตรวจและทำเครื่องหมายยืนยันอย่างน้อย 1 รายการ'); return; }
      if (approved.some(item => !String(item.name || '').trim())) { alert('กรุณาระบุชื่อ-สกุลให้ครบในรายการที่ยืนยัน'); return; }

      const registryReadable = sparePeopleReady.value && !sparePeopleLoadError.value;
      if (!registryReadable && !confirm('ระบบอ่านทะเบียนสแปร์เดิมได้ไม่ครบ (หน้าจอแสดง ' + sparePeople.value.length + ' รายการ)\n\nจะสร้างทะเบียนจากรายการประวัติที่คุณตรวจแล้ว หากมีทะเบียนเดิมซ่อนอยู่ อาจต้องตรวจและรวมรายการซ้ำภายหลัง\n\nยืนยันดำเนินการต่อหรือไม่?')) return;
      if (!confirm('ยืนยันสร้างทะเบียนและผูกประวัติเฉพาะรายการที่คุณทำเครื่องหมายไว้หรือไม่?\n\nระบบจะเพิ่ม personId ให้ประวัติโดยเก็บรหัสและชื่อเดิมในแต่ละรายการไว้ ไม่แก้ทับข้อมูลเดิม')) return;

      spareRegistryBusy.value = true;
      try {
        const people = sparePeople.value.map(person => ({ ...person }));
        const arrivals = spareArrivals.value.map(record => ({ ...record }));
        const finalIdentityKey = (code, name) => JSON.stringify([
          String(code || '').trim().toUpperCase().replace(/\s+/g, ''),
          String(name || '').normalize('NFC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('th')
        ]);
        const groups = new Map();
        const personByIdentity = new Map();
        approved.forEach(item => {
          const code = String(item.code || '').trim(), name = String(item.name || '').trim();
          const key = finalIdentityKey(code, name);
          if (!groups.has(key)) groups.set(key, { code, name, items: [] });
          groups.get(key).items.push(item);
        });

        const created = [];
        const updatesById = new Map();
        for (const [key, group] of groups) {
          let person = people.find(p => p.status !== 'MERGED' && finalIdentityKey(p.code, p.name) === key);
          if (!person) {
            const stableId = 'sp-legacy-reviewed-' + encodeURIComponent(key);
            const aliases = group.items
              .filter(item => finalIdentityKey(item.originalCode, item.originalName) !== key)
              .map(item => ({ code: item.originalCode || '', name: item.originalName || '', changedAt: new Date().toISOString(), source: 'legacy-review' }));
            person = createSparePerson(group.code, group.name, { id: stableId, migrationSource: 'legacy-review', aliases });
            people.push(person);
            created.push(person);
          }
          group.items.forEach(item => item.arrivalIds.forEach(id => {
            const record = arrivals.find(entry => String(entry.id) === String(id));
            if (!record || record.personId) return;
            record.personId = person.id;
            record.personLinkedAt = new Date().toISOString();
            record.personLinkedBy = currentUser.value?.name || 'Admin';
            updatesById.set(String(record.id), record);
          }));
          group.items.forEach(item => {
            const sourceKey = JSON.stringify([
              String(item.originalCode || '').trim().toUpperCase().replace(/\s+/g, ''),
              String(item.originalName || '').normalize('NFC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('th')
            ]);
            personByIdentity.set(sourceKey, person.id);
            personByIdentity.set(key, person.id);
          });
        }
        if (!updatesById.size) { alert('รายการที่เลือกถูกผูกทะเบียนไปแล้ว กรุณาโหลดรายการใหม่'); return; }

        const regularLoaded = regularSparesReady.value && !regularSparesLoadError.value;
        const regular = regularLoaded ? regularSpares.value.map(item => {
          const key = JSON.stringify([
            String(item.code || '').trim().toUpperCase().replace(/\s+/g, ''),
            String(item.name || '').normalize('NFC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('th')
          ]);
          const personId = item.personId || personByIdentity.get(key);
          return personId && personId !== item.personId ? { ...item, personId } : item;
        }) : null;
        const regularChanged = regular && regular.some((item, index) => item.personId !== regularSpares.value[index]?.personId);

        if (CLOUD_ENABLED) {
          const ops = created.map(person => batch => batch.set(fbDb.collection('sparePeople').doc(String(person.id)), plain(person)));
          [...updatesById.values()].forEach(record => ops.push(batch => batch.set(fbDb.collection('spareArrivals').doc(String(record.id)), plain(record))));
          await commitOpsSequential(ops);
          if (regularChanged) await fbDb.collection('settings').doc('regular_spares').set({ list: plain(regular) });
        } else {
          localStorage.setItem('sws_spare_people', JSON.stringify(people));
          localStorage.setItem('sws_spare_arrivals', JSON.stringify(arrivals));
          if (regular) localStorage.setItem('sws_regular_spares', JSON.stringify(regular));
        }
        sparePeople.value = people;
        spareArrivals.value = arrivals;
        // หลัง Admin ยืนยันและเขียนทะเบียนจากประวัติที่โหลดได้แล้ว ใช้ชุดที่เพิ่งบันทึกใน session นี้ได้ทันที
        sparePeopleReady.value = true;
        if (regular) regularSpares.value = regular;
        legacySpareReviewItems.value = legacySpareReviewItems.value.filter(item => !item.confirmed);
        alert('✅ ผูกประวัติของรายการที่ยืนยันแล้วเรียบร้อย\nชื่อและรหัสเดิมในประวัติยังคงอยู่ ระบบสร้างทะเบียนกลางและ personId สำหรับเชื่อมข้อมูลแล้ว');
      } catch (e) { cloudWriteError(e); }
      finally { spareRegistryBusy.value = false; }
    }
    async function mergeSparePeople(sourceIdArg, targetIdArg, fromEdit = false) {
      // ปุ่มรวมประวัติเรียกฟังก์ชันด้วย MouseEvent ส่วนการแก้ทะเบียนส่งรหัสต้นทาง/ปลายทางโดยตรง
      const directIds = typeof sourceIdArg === 'string' && typeof targetIdArg === 'string';
      if (!isAdmin.value) return false;
      if (!fromEdit && unlinkedSpareCount.value) {
        alert('⚠️ กรุณาเชื่อมรายการสแปร์เก่ากับทะเบียนก่อน เพื่อให้ระบบนับรายการที่จะได้รับผลกระทบได้ครบ');
        return false;
      }
      const source = sparePeople.value.find(p => p.id === (directIds ? sourceIdArg : spareMergeSourceId.value));
      const target = sparePeople.value.find(p => p.id === (directIds ? targetIdArg : spareMergeTargetId.value));
      if (!source || !target || source.id === target.id || target.status === 'MERGED') {
        alert('⚠️ กรุณาเลือกทะเบียนต้นทางและทะเบียนหลักให้ถูกต้อง'); return false;
      }
      const affected = spareArrivals.value.filter(r => r.personId === source.id || (!r.personId && sparePersonMatches(r, source)));
      const dates = spareArrivals.value.filter(r => r.personId === source.id || r.personId === target.id
        || (!r.personId && (sparePersonMatches(r, source) || sparePersonMatches(r, target)))).map(r => r.date).filter(Boolean).sort();
      const combined = dates.length ? getSpareWeeklyGddlStats({ ...target, date: dates[dates.length - 1], shift: 'D', positionName: 'Guard' }, null, source, false) : null;
      const warning = combined && (combined.maxWeekDays > GDDL_MAX_WEEK_DAYS || combined.maxWeek > GDDL_MAX_WEEK_HOURS || combined.maxConsecutiveDays >= 7)
        ? '\n\n⚠️ ประวัติรวมพบช่วงเกิน GDDL: สูงสุด ' + combined.maxWeekDays + ' วัน / ' + combined.maxWeek + ' ชม. / ติดกัน ' + combined.maxConsecutiveDays + ' วัน กรุณาตรวจสอบ' : '';
      const confirmText = fromEdit
        ? 'ข้อมูลที่แก้ไขตรงกับทะเบียนที่มีอยู่แล้ว\n\nต้องการรวม "' + source.name + ' (' + (source.code || 'ไม่มีรหัส')
          + ')" เข้าเป็นทะเบียนหลัก "' + target.name + ' (' + (target.code || 'ไม่มีรหัส') + ')" หรือไม่?'
          + '\n\nประวัติที่จะย้าย: ' + affected.length + ' รายการ\nระบบจะปิดทะเบียนต้นทาง เก็บชื่อ/รหัสเดิมไว้ตรวจสอบ และใช้ทะเบียนหลักเพียงรายการเดียว' + warning
        : 'ยืนยันรวม "' + source.name + ' (' + (source.code || 'ไม่มีรหัส') + ')" เข้าเป็น "'
          + target.name + ' (' + (target.code || 'ไม่มีรหัส') + ')"?\n\nประวัติที่จะเปลี่ยนทะเบียน: ' + affected.length
          + ' รายการ' + warning + '\nระบบเก็บชื่อ/รหัสเดิมใน aliases';
      if (!confirm(confirmText)) return false;
      const now = new Date().toISOString();
      const mergedAliases = [...(target.aliases || []), ...(source.aliases || []),
        { code: source.code || '', name: source.name || '', mergedAt: now, mergedFrom: source.id }];
      const seenAliases = new Set();
      const aliases = mergedAliases.filter(alias => {
        const key = JSON.stringify([normalizeSpareCode(alias.code), normalizeSpareName(alias.name)]);
        if (seenAliases.has(key)) return false;
        seenAliases.add(key); return true;
      });
      const updatedTarget = { ...target, aliases,
        updatedAt: now, updatedBy: currentUser.value?.name || 'Admin' };
      const archivedSource = { ...source, status: 'MERGED', mergedInto: target.id, mergedAt: now, updatedAt: now, updatedBy: currentUser.value?.name || 'Admin' };
      const updatedRecords = affected.map(r => ({ ...r, personId: target.id, code: target.code || '', name: target.name,
        identityMerge: { fromPersonId: source.id, fromCode: r.code || source.code || '', fromName: r.name || source.name || '', intoPersonId: target.id, at: now, by: currentUser.value?.name || 'Admin' },
        updatedAt: now, updatedBy: currentUser.value?.name || 'Admin' }));
      const updatedRegularSpares = regularSpares.value.map(p => p.personId === source.id
        ? { ...p, personId: target.id, code: target.code || '', name: target.name } : p);
      try {
        if (CLOUD_ENABLED) {
          await commitOpsSequential([
            ...updatedRecords.map(r => batch => batch.set(fbDb.collection('spareArrivals').doc(String(r.id)), plain(r))),
            batch => batch.set(fbDb.collection('sparePeople').doc(String(updatedTarget.id)), plain(updatedTarget)),
            batch => batch.set(fbDb.collection('sparePeople').doc(String(archivedSource.id)), plain(archivedSource)),
            batch => batch.set(fbDb.collection('settings').doc('regular_spares'), { list: plain(updatedRegularSpares) })
          ]);
        } else {
          localStorage.setItem('sws_spare_people', JSON.stringify(sparePeople.value.map(p => p.id === target.id ? updatedTarget : (p.id === source.id ? archivedSource : p))));
          localStorage.setItem('sws_spare_arrivals', JSON.stringify(spareArrivals.value.map(r => updatedRecords.find(u => u.id === r.id) || r)));
          localStorage.setItem('sws_regular_spares', JSON.stringify(updatedRegularSpares));
        }
        sparePeople.value = sparePeople.value.map(p => p.id === target.id ? updatedTarget : (p.id === source.id ? archivedSource : p));
        spareArrivals.value = spareArrivals.value.map(r => updatedRecords.find(u => u.id === r.id) || r);
        regularSpares.value = updatedRegularSpares;
        spareMergeSourceId.value = ''; spareMergeTargetId.value = '';
        if (!fromEdit) alert('✅ รวมประวัติแล้ว ' + updatedRecords.length + ' รายการ ชื่อ/รหัสเดิมยังดูได้ใน aliases');
        if (fromEdit) cancelSparePersonEdit();
        return true;
      } catch (e) { cloudWriteError(e); return false; }
    }

    function initRegularSpares() {
      if (CLOUD_ENABLED) {
        // ระบบกลาง: โหลดจาก Firestore ผ่าน startCloudListeners (listener เพิ่มด้านล่าง)
        regularSpares.value = [];
        regularSparesReady.value = false;
        return;
      }
      const saved = safeParse('sws_regular_spares', []);
      regularSpares.value = Array.isArray(saved) ? saved : [];
      regularSparesReady.value = true;
    }

    function saveRegularSpares() {
      if (CLOUD_ENABLED) {
        cloudWrite(fbDb.collection('settings').doc('regular_spares').set({ list: plain(regularSpares.value) }));
        return;
      }
      localStorage.setItem('sws_regular_spares', JSON.stringify(regularSpares.value));
    }

    async function addRegularSpare() {
      const code = regularSpareForm.value.code.trim();
      const name = regularSpareForm.value.name.trim();
      if (!name) { alert('⚠️ กรุณากรอกชื่อ-สกุลสแปร์ประจำ'); return; }
      if (regularSpares.value.some(s => s.name === name)) {
        alert('⚠️ มีชื่อนี้ในรายการสแปร์ประจำอยู่แล้ว');
        return;
      }
      let person = code ? activeSparePeople.value.find(p => normalizeSpareCode(p.code) === normalizeSpareCode(code)
        && normalizeSpareName(p.name) === normalizeSpareName(name)) : null;
      if (!person) {
        const sameName = activeSparePeople.value.filter(p => spareNamesLikelySame(p.name, name));
        if (sameName.length && !confirm('พบชื่อเดียวกันในทะเบียนแต่รหัสต่างกัน ยืนยันว่าเป็นสแปร์อีกคนและเพิ่มแยกหรือไม่?')) return;
        person = createSparePerson(code, name);
        try {
          if (CLOUD_ENABLED) await fbDb.collection('sparePeople').doc(person.id).set(plain(person));
          upsertSparePersonLocal(person);
          if (!CLOUD_ENABLED) localStorage.setItem('sws_spare_people', JSON.stringify(sparePeople.value));
        } catch (e) { cloudWriteError(e); return; }
      }
      regularSpares.value.push({ code: person.code || code, name: person.name || name, personId: person.id });
      regularSpareForm.value = { code: '', name: '' };
      saveRegularSpares();
    }

    function removeRegularSpare(idx) {
      if (confirm(`ลบสแปร์ประจำ "${regularSpares.value[idx].name}" หรือไม่?`)) {
        regularSpares.value.splice(idx, 1);
        saveRegularSpares();
      }
    }

    function pickRegularSpare(sp) {
      spareForm.value.code = sp.code;
      spareForm.value.name = sp.name;
      const registered = activeSparePeople.value.find(p => p.id === sp.personId)
        || activeSparePeople.value.find(p => normalizeSpareCode(p.code) === normalizeSpareCode(sp.code) && normalizeSpareName(p.name) === normalizeSpareName(sp.name));
      spareForm.value.personId = registered ? registered.id : '';
      showRegularSpareMgr.value = false;
    }

    // =========================================================================
    // Admin แก้ไขรายการสแปร์ที่บันทึกไว้แล้ว (แก้ชื่อ/รหัสย้อนหลังกรณีพิมพ์ผิด)
    // =========================================================================
    const editingSpareId = ref(null);
    const spareEditForm = ref({ code: '', name: '' });

    function startEditSpare(sp) {
      editingSpareId.value = sp.id;
      spareEditForm.value = { code: sp.code || '', name: sp.name || '' };
    }

    function cancelEditSpare() {
      editingSpareId.value = null;
      spareEditForm.value = { code: '', name: '' };
    }

    async function saveEditSpare() {
      if (!isAdmin.value) return;
      const name = spareEditForm.value.name.trim();
      if (!name) { alert('⚠️ กรุณากรอกชื่อ-สกุลสแปร์'); return; }
      const idx = spareArrivals.value.findIndex(s => s.id === editingSpareId.value);
      if (idx !== -1) {
        const current = spareArrivals.value[idx];
        const code = spareEditForm.value.code.trim();
        let person = activeSparePeople.value.find(p => normalizeSpareCode(p.code) === normalizeSpareCode(code)
          && normalizeSpareName(p.name) === normalizeSpareName(name));
        let isNewPerson = false;
        if (!person) { person = createSparePerson(code, name); isNewPerson = true; }
        const candidate = { ...current, personId: person.id, code: person.code || code, name: person.name || name };
        const stats = getSpareWeeklyGddlStats(candidate, current.id, current);
        const previousStats = getSpareWeeklyGddlStats(current);
        if (stats.violationScore > previousStats.violationScore) {
          alert(`⚠️ แก้ไขไม่ได้: สัปดาห์ ${formatDisplayDate(stats.weekStart)} ถึง ${formatDisplayDate(stats.weekEnd)} จะเป็น ${stats.weekDays} วัน / ${stats.weekHours} ชม. (เกณฑ์ไม่เกิน ${GDDL_MAX_WEEK_DAYS} วัน และ ${GDDL_MAX_WEEK_HOURS} ชม.)`);
          return;
        }
        try {
          if (isNewPerson) {
            const similar = activeSparePeople.value.filter(p => spareNamesLikelySame(p.name, name));
            if (similar.length && !confirm('พบชื่อเดียวกันแต่รหัสต่างกัน ยืนยันว่ารายการนี้เป็นคนละบุคคลหรือไม่?')) return;
            if (CLOUD_ENABLED) await fbDb.collection('sparePeople').doc(person.id).set(plain(person));
            upsertSparePersonLocal(person);
            if (!CLOUD_ENABLED) localStorage.setItem('sws_spare_people', JSON.stringify(sparePeople.value));
          }
        } catch (e) { cloudWriteError(e); return; }
        spareArrivals.value[idx].code = candidate.code;
        spareArrivals.value[idx].name = candidate.name;
        spareArrivals.value[idx].personId = candidate.personId;
        spareArrivals.value[idx].editedAt = new Date().toISOString();
        spareArrivals.value[idx].editedBy = currentUser.value ? currentUser.value.name : 'admin';
        spareArrivals.value[idx].updatedAt = spareArrivals.value[idx].editedAt;
        spareArrivals.value[idx].updatedBy = spareArrivals.value[idx].editedBy;
        persistSpareAdd(spareArrivals.value[idx]);
      }
      cancelEditSpare();
      alert('✅ แก้ไขข้อมูลสแปร์เรียบร้อยแล้ว');
    }
    const SHIFT_END = { D: { h: 18, m: 30, nextDay: false }, N: { h: 6, m: 30, nextDay: true } }; // เช้าจบ 18:30 / ดึกจบ 06:30 วันถัดไป
    const nowTick = ref(Date.now());
    const spareArrivals = ref([]);
    const spareArrivalsReady = ref(!CLOUD_ENABLED);
    const legacySpareReviewCandidates = computed(() => {
      const groups = new Map();
      spareArrivals.value.forEach(record => {
        if (!record || !record.name || record.personId) return;
        const codeKey = String(record.code || '').trim().toUpperCase().replace(/\s+/g, '');
        const nameKey = String(record.name || '').normalize('NFC').trim().replace(/\s+/g, ' ').toLocaleLowerCase('th');
        const key = JSON.stringify([codeKey, nameKey]);
        if (!groups.has(key)) groups.set(key, { key, code: String(record.code || '').trim(), name: String(record.name || '').trim(), arrivalIds: [] });
        groups.get(key).arrivalIds.push(record.id);
      });
      return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name, 'th') || a.code.localeCompare(b.code));
    });
    function openLegacySpareReview() {
      if (!isAdmin.value || !spareArrivalsReady.value) { alert('ประวัติสแปร์ยังโหลดไม่พร้อม กรุณารอแล้วลองอีกครั้ง'); return; }
      if (!legacySpareReviewCandidates.value.length) { alert('ไม่พบประวัติสแปร์ที่ยังไม่ผูกทะเบียน'); return; }
      const previous = new Map(legacySpareReviewItems.value.map(item => [item.key, item]));
      legacySpareReviewItems.value = legacySpareReviewCandidates.value.map(candidate => {
        const old = previous.get(candidate.key);
        return { ...candidate, originalCode: candidate.code, originalName: candidate.name,
          code: old ? old.code : candidate.code, name: old ? old.name : candidate.name,
          confirmed: old ? old.confirmed : false };
      });
    }
    function closeLegacySpareReview() {
      if (!spareRegistryBusy.value) legacySpareReviewItems.value = [];
    }
    const showSpareModal = ref(false);
    const editingSpareArrivalId = ref(null);
    const spareForm = ref({ date: fmtDate(new Date()), shift: 'D', type: SPARE_TYPE, positionNo: '', personId: '', code: '', name: '', note: '' });
    const activeStaff = computed(() => permanentStaff.value.filter(s => !s.isVacant));

    function initSpareArrivals() {
      if (CLOUD_ENABLED) {
        spareArrivals.value = [];
        spareArrivalsReady.value = false;
        return;
      }
      const saved = safeParse('sws_spare_arrivals', []);
      spareArrivals.value = Array.isArray(saved) ? saved : [];
      spareArrivalsReady.value = true;
    }

    function saveSpareArrivals() {
      localStorage.setItem('sws_spare_arrivals', JSON.stringify(spareArrivals.value));
    }

    function persistSpareAdd(rec) {
      if (CLOUD_ENABLED) {
        cloudWrite(fbDb.collection('spareArrivals').doc(String(rec.id)).set(plain(rec)));
      } else {
        saveSpareArrivals();
      }
    }

    function persistSpareUpdate(rec) {
      if (CLOUD_ENABLED) {
        cloudWrite(fbDb.collection('spareArrivals').doc(String(rec.id)).set(plain(rec)));
      } else {
        saveSpareArrivals();
      }
    }

    function persistSpareRemove(rec) {
      if (CLOUD_ENABLED) {
        cloudWrite(fbDb.collection('spareArrivals').doc(String(rec.id)).delete());
      } else {
        saveSpareArrivals();
      }
    }

    function sortSpareArrivals() {
      spareArrivals.value.sort((a, b) =>
        String(b.date).localeCompare(String(a.date)) || String(b.timestamp || '').localeCompare(String(a.timestamp || '')));
    }

    function sparePersonMatches(a, b) {
      const idA = String(a.personId || '');
      const idB = String(b.personId || '');
      if (idA && idB) return idA === idB;
      const codeA = String(a.code || '').trim().toUpperCase();
      const codeB = String(b.code || '').trim().toUpperCase();
      if (codeA && codeB) return codeA === codeB;
      const nameA = normalizeSpareName(a.name);
      const nameB = normalizeSpareName(b.name);
      return !!nameA && nameA === nameB;
    }

    // นับชั่วโมงและวันของสแปร์จากทุกกะในสัปดาห์เดียวกัน (จันทร์-อาทิตย์) รวมรายการข้ามรอบเงินเดือน
    function getSpareWeeklyGddlStats(person, excludeId = null, previousIdentity = null, includePerson = true) {
      if (!person || !person.date) return { maxWeek: 0, maxWeekDays: 0, maxConsecutiveDays: 0, violationScore: 0, weekViolations: {}, consecutiveViolations: {}, targetWeekHours: 0, targetWeekDays: 0, targetConsecutiveDays: 0, weekHours: 0, weekDays: 0, weekStart: '', weekEnd: '' };
      const records = spareArrivals.value.filter(a => String(a.id) !== String(excludeId)
        && (sparePersonMatches(a, person) || (previousIdentity && sparePersonMatches(a, previousIdentity))));
      if (includePerson) records.push(person);
      const byShift = new Map();
      records.forEach(rec => {
        if (!rec.date || !['D', 'N'].includes(rec.shift)) return;
        const key = `${rec.date}|${rec.shift}`;
        const hours = getPositionWorkHours(rec.positionName || rec.positionText || '', rec.shift).hours || 12;
        byShift.set(key, Math.max(byShift.get(key) || 0, hours));
      });
      const weeks = new Map();
      byShift.forEach((hours, key) => {
        const dateString = key.slice(0, 10);
        const date = parseDate(dateString);
        if (isNaN(date.getTime())) return;
        const monday = new Date(date);
        monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
        const weekKey = fmtDate(monday);
        const week = weeks.get(weekKey) || { hours: 0, days: new Set() };
        week.hours += hours;
        week.days.add(dateString);
        weeks.set(weekKey, week);
      });
      let maxWeek = 0, maxWeekDays = 0, violationScore = 0;
      const weekViolations = {};
      weeks.forEach((week, weekStart) => {
        maxWeek = Math.max(maxWeek, week.hours);
        maxWeekDays = Math.max(maxWeekDays, week.days.size);
        const score = Math.max(0, week.hours - GDDL_MAX_WEEK_HOURS) + (Math.max(0, week.days.size - GDDL_MAX_WEEK_DAYS) * 12);
        weekViolations[weekStart] = score;
        violationScore += score;
      });
      const workedDates = new Set([...byShift.keys()].map(key => key.slice(0, 10)));
      const sortedWorkedDates = [...workedDates].sort();
      const consecutiveViolations = {};
      let maxConsecutiveDays = 0, consecutiveDays = 0, previousDate = null;
      sortedWorkedDates.forEach(dateString => {
        const date = parseDate(dateString);
        const isNextDay = previousDate && date.getTime() - previousDate.getTime() === 86400000;
        consecutiveDays = isNextDay ? consecutiveDays + 1 : 1;
        maxConsecutiveDays = Math.max(maxConsecutiveDays, consecutiveDays);
        if (consecutiveDays >= 7) {
          const windowStart = new Date(date);
          windowStart.setDate(windowStart.getDate() - 6);
          consecutiveViolations[fmtDate(windowStart)] = 1;
        }
        previousDate = date;
      });
      const recordDate = parseDate(person.date);
      recordDate.setDate(recordDate.getDate() - ((recordDate.getDay() + 6) % 7));
      const weekStart = fmtDate(recordDate);
      const weekEndDate = new Date(recordDate);
      weekEndDate.setDate(weekEndDate.getDate() + 6);
      const targetWeek = weeks.get(weekStart) || { hours: 0, days: new Set() };
      let targetConsecutiveDays = 0;
      for (const date of [...workedDates].sort().reverse()) {
        if (date > person.date) continue;
        if (!targetConsecutiveDays) {
          if (date !== person.date) break;
          targetConsecutiveDays = 1;
          continue;
        }
        const expected = parseDate(person.date);
        expected.setDate(expected.getDate() - targetConsecutiveDays);
        if (date !== fmtDate(expected)) break;
        targetConsecutiveDays++;
      }
      // แสดงยอดสะสมถึงวันที่ของแถวนี้ เพื่อให้ 2 ธ.ค. เป็น 1/5, 3 ธ.ค. เป็น 2/5 ฯลฯ
      let weekHours = 0;
      const workedDatesToDate = new Set();
      byShift.forEach((hours, key) => {
        const dateString = key.slice(0, 10);
        if (dateString >= weekStart && dateString <= person.date) {
          weekHours += hours;
          workedDatesToDate.add(dateString);
        }
      });
      return {
        maxWeek, maxWeekDays, maxConsecutiveDays, violationScore, weekViolations, consecutiveViolations,
        weekStart, weekEnd: fmtDate(weekEndDate),
        targetWeekHours: targetWeek.hours, targetWeekDays: targetWeek.days.size, targetConsecutiveDays,
        weekHours, weekDays: workedDatesToDate.size
      };
    }

    function getSpareNextAvailableDates(person, limit = 3) {
      if (!person || !person.date) return [];
      const stats = getSpareWeeklyGddlStats(person);
      const weekEnd = parseDate(stats.weekEnd);
      if (isNaN(weekEnd.getTime())) return [];
      const earliest = new Date(weekEnd);
      earliest.setDate(earliest.getDate() + 1);
      const results = [];
      const before = getSpareWeeklyGddlStats(person, null, null, false);
      for (let offset = 0; offset < 21 && results.length < limit; offset++) {
        const date = new Date(earliest);
        date.setDate(date.getDate() + offset);
        const dateString = fmtDate(date);
        if (spareArrivals.value.some(a => sparePersonMatches(a, person) && a.date === dateString)) continue;
        const canWorkOnDate = ['D', 'N'].some(shift => {
          const candidate = { date: dateString, shift,
            positionName: person.positionName || person.positionText || 'Guard', code: person.code || '', name: person.name || '' };
          const after = getSpareWeeklyGddlStats(candidate);
          const addsWeeklyViolation = Object.entries(after.weekViolations || {}).some(([week, score]) => score > (before.weekViolations || {})[week]);
          const addsConsecutiveViolation = Object.entries(after.consecutiveViolations || {}).some(([start, score]) => score > (before.consecutiveViolations || {})[start]);
          return !addsWeeklyViolation && !addsConsecutiveViolation
            && after.targetWeekDays <= GDDL_MAX_WEEK_DAYS && after.targetWeekHours <= GDDL_MAX_WEEK_HOURS;
        });
        if (canWorkOnDate) results.push(dateString);
      }
      return results;
    }

    function formatSpareAvailableDate(dateString) {
      return formatDisplayDate(dateString);
    }

    // เปิดหน้าต่างบันทึกสแปร์ (กำหนดวันที่/กะ/จุดที่เข้าแทน ล่วงหน้าได้ เช่น กดจากรายการจุดขาด)
    function openSpareModal(date, shift, positionNo) {
      editingSpareArrivalId.value = null;
      spareForm.value = { date: date || fmtDate(new Date()), shift: shift || 'D', type: SPARE_TYPE, positionNo: positionNo || '', personId: '', code: '', name: '', note: '' };
      showSpareModal.value = true;
    }

    function openEditSpareModal(record) {
      editingSpareArrivalId.value = record.id;
      spareForm.value = { date: record.date, shift: record.shift, type: record.type || SPARE_TYPE, positionNo: record.positionNo || '', personId: record.personId || '', code: record.code || '', name: record.name || '', note: record.note || '' };
      showSpareModal.value = true;
    }

    function onSparePersonChange() {
      const person = activeSparePeople.value.find(p => p.id === spareForm.value.personId);
      if (!person) return;
      spareForm.value.code = person.code || '';
      spareForm.value.name = person.name || '';
    }

    async function resolveSparePerson(form, existingRecord) {
      if (!sparePeopleReady.value) throw new Error('กำลังโหลดทะเบียนสแปร์ กรุณารอสักครู่');
      let person = activeSparePeople.value.find(p => p.id === form.personId);
      const code = String(form.code || '').trim(), name = String(form.name || '').trim();
      if (!person && existingRecord?.personId) person = activeSparePeople.value.find(p => p.id === existingRecord.personId);
      if (!person && normalizeSpareCode(code)) {
        person = activeSparePeople.value.find(p => (normalizeSpareCode(p.code) === normalizeSpareCode(code)
          || (p.aliases || []).some(alias => normalizeSpareCode(alias.code) === normalizeSpareCode(code)))
          && (normalizeSpareName(p.name) === normalizeSpareName(name)
            || (p.aliases || []).some(alias => normalizeSpareName(alias.name) === normalizeSpareName(name))));
      }
      if (person) return person;
      const similar = activeSparePeople.value.filter(p => spareNamesLikelySame(p.name, name));
      if (similar.length && !confirm('พบชื่อเดียวกันในทะเบียนแต่รหัสไม่ตรง: '
        + similar.map(p => p.name + ' (' + (p.code || 'ไม่มีรหัส') + ')').join(', ')
        + '\n\nถ้าเป็นคนเดิมให้ยกเลิกแล้วเลือกทะเบียนเดิมจากรายการ ถ้าเป็นคนละคนให้ยืนยันเพิ่มทะเบียนใหม่')) {
        throw new Error('กรุณาเลือกทะเบียนเดิม หรือยืนยันว่าเป็นบุคคลคนละคน');
      }
      person = createSparePerson(code, name);
      if (CLOUD_ENABLED) await fbDb.collection('sparePeople').doc(person.id).set(plain(person));
      upsertSparePersonLocal(person);
      if (!CLOUD_ENABLED) localStorage.setItem('sws_spare_people', JSON.stringify(sparePeople.value));
      return person;
    }

    async function submitSpare() {
      if (!spareArrivalsReady.value) { alert('⏳ กำลังโหลดประวัติการทำงานของสแปร์ กรุณารอสักครู่ก่อนบันทึก'); return; }
      if (!sparePeopleReady.value) { alert('⏳ กำลังโหลดทะเบียนสแปร์ กรุณารอสักครู่ก่อนบันทึก'); return; }
      const f = spareForm.value;
      const editRecord = editingSpareArrivalId.value ? spareArrivals.value.find(a => a.id === editingSpareArrivalId.value) : null;
      if (editingSpareArrivalId.value && !editRecord) {
        alert('⚠️ ไม่พบรายการสแปร์ที่ต้องการแก้ไข กรุณาปิดหน้าต่างแล้วเปิดใหม่');
        return;
      }
      const selectedPerson = activeSparePeople.value.find(p => p.id === f.personId);
      if (selectedPerson) { f.code = selectedPerson.code || ''; f.name = selectedPerson.name || ''; }
      const name = (f.name || '').trim();
      if (!name) {
        alert('⚠️ กรุณาระบุชื่อ-สกุล ของสแปร์ที่มาปฏิบัติงาน');
        return;
      }
      if (!f.date) {
        alert('⚠️ กรุณาระบุวันที่');
        return;
      }
      if (f.shift !== 'D' && f.shift !== 'N') {
        alert('⚠️ กรุณาเลือกกะ (เช้า/ดึก)');
        return;
      }
      const posNo = Number(f.positionNo);
      if (!posNo) {
        alert('⚠️ กรุณาเลือกจุดที่สแปร์เข้าแทน');
        return;
      }
      const d = parseDate(f.date);
      const ctx = !isNaN(d.getTime()) ? getCycleContext(cycleIdForDate(d)) : null;
      const rows = ctx ? ctx.rows : scheduleData.value;
      const posRowRaw = rows.find(r => r.no === posNo);
      const posRow = posRowRaw && rowOnDate(posRowRaw, f.date);
      if (!posRow) {
        alert('⚠️ ไม่พบตำแหน่งที่เลือก');
        return;
      }
      // Rebuild the fixed daily board at save time so a stale modal cannot assign
      // a spare to a position that has since been filled or is outside the contract.
      const idx = ctx ? utcDayNum(d.getFullYear(), d.getMonth(), d.getDate()) - ctx.startDayNum : -1;
      const board = ctx && idx >= 0
        ? buildDayShiftBoard(d, f.date, f.shift, rows, idx, editRecord ? editRecord.id : null)
        : null;
      const targetSlot = board && board.openSlots.find(slot => Number(slot.no) === posNo);
      if (!targetSlot) {
        const assigned = spareArrivals.value.find(a => a.date === f.date && a.shift === f.shift && Number(a.positionNo) === posNo);
        const swapped = positionSwaps.value.find(s => s.date === f.date && s.shift === f.shift && Number(s.toPositionNo) === posNo);
        const occupant = assigned ? `สแปร์ "${assigned.name}"` : (swapped ? `รปภ.ประจำ "${swapped.fromGuardName}"` : `ตำแหน่ง ${posRow.position}`);
        alert(`⚠️ บันทึกไม่ได้: จุด No.${posNo} ไม่ใช่ตำแหน่งว่างตามจำนวนที่ Fix ไว้ หรือมีผู้ปฏิบัติงานแล้ว (${occupant})`);
        return;
      }
      const candidateRecord = {
        ...(editRecord || {}), date: f.date, shift: f.shift, positionName: posRow.position,
        dailywork: targetSlot.dailywork || '', personId: selectedPerson?.id || editRecord?.personId || '',
        code: (f.code || '').trim(), name
      };
      const dup = spareArrivals.value.some(a => a.id !== (editRecord && editRecord.id) && a.date === f.date && a.shift === f.shift && sparePersonMatches(a, candidateRecord));
      if (dup) {
        alert('⚠️ มีสแปร์คนนี้ (รหัส/ชื่อเดียวกัน) บันทึกไว้ในกะนี้แล้ว');
        return;
      }
      const gddl = getSpareWeeklyGddlStats(candidateRecord, editRecord ? editRecord.id : null, editRecord);
      const previousGddl = editRecord
        ? getSpareWeeklyGddlStats(editRecord)
        : getSpareWeeklyGddlStats(candidateRecord, null, null, false);
      const beforeLimits = { ...Object.fromEntries(Object.entries(previousGddl.weekViolations || {}).map(([week, score]) => [`week:${week}`, score])), ...Object.fromEntries(Object.entries(previousGddl.consecutiveViolations || {}).map(([start, score]) => [`consecutive:${start}`, score])) };
      const afterLimits = { ...Object.fromEntries(Object.entries(gddl.weekViolations || {}).map(([week, score]) => [`week:${week}`, score])), ...Object.fromEntries(Object.entries(gddl.consecutiveViolations || {}).map(([start, score]) => [`consecutive:${start}`, score])) };
      const worsenedLimit = [...new Set([...Object.keys(beforeLimits), ...Object.keys(afterLimits)])]
        .find(key => (afterLimits[key] || 0) > (beforeLimits[key] || 0));
      if (worsenedLimit) {
        if (worsenedLimit.startsWith('consecutive:')) {
          alert(`⚠️ บันทึกไม่ได้: ${name} จะทำงานต่อเนื่องครบ 7 วัน (เริ่ม ${worsenedLimit.slice('consecutive:'.length)}) ซึ่งเกินเกณฑ์`);
          return;
        }
        alert(`⚠️ บันทึกไม่ได้: ${name} จะทำงาน ${gddl.targetWeekDays} วัน / ${gddl.targetWeekHours} ชม. ในสัปดาห์ ${formatDisplayDate(gddl.weekStart)} ถึง ${formatDisplayDate(gddl.weekEnd)} (เกณฑ์ไม่เกิน ${GDDL_MAX_WEEK_DAYS} วัน และ ${GDDL_MAX_WEEK_HOURS} ชม.)`);
        return;
      }
      const taken = spareArrivals.value.find(a => a.id !== (editRecord && editRecord.id) && a.date === f.date && a.shift === f.shift && Number(a.positionNo) === posNo);
      if (taken) {
        alert(`⚠️ ห้ามวางทับ! จุด No.${posNo} ${posRow.position} มีสแปร์ "${taken.name}" เข้าแทนอยู่แล้ว`);
        return;
      }
      const takenBySwap = positionSwaps.value.find(s => s.date === f.date && s.shift === f.shift && Number(s.toPositionNo) === posNo);
      if (takenBySwap) {
        alert(`⚠️ ห้ามวางทับ! จุด No.${posNo} ${posRow.position} มี รปภ.ประจำ "${takenBySwap.fromGuardName}" สลับจุดมาลงอยู่แล้ว`);
        return;
      }
      let sparePerson;
      try { sparePerson = await resolveSparePerson(f, editRecord); }
      catch (e) { alert('⚠️ ' + e.message); return; }
      const finalName = sparePerson.name || name;
      if (editRecord) {
        Object.assign(editRecord, {
          date: f.date, shift: f.shift, type: SPARE_TYPE, positionNo: posNo,
          personId: sparePerson.id,
          dailywork: targetSlot.dailywork || '',
          positionText: spotText(posRow), positionName: posRow.position,
          positionPerson: posRow.isReliefPool ? 'โควตาสแปร์' : (posRow.isSpare ? 'ตำแหน่งว่าง' : posRow.name),
          code: sparePerson.code || '', name: finalName, note: (f.note || '').trim(),
          updatedAt: new Date().toISOString(), updatedBy: currentUser.value ? currentUser.value.name : 'Supervisor'
        });
        sortSpareArrivals();
        persistSpareUpdate(editRecord);
        showSpareModal.value = false;
        editingSpareArrivalId.value = null;
        alert(`✅ แก้ไขรายการสแปร์เรียบร้อยแล้ว\n${name} · ${formatDisplayDate(f.date)} กะ${f.shift === 'N' ? 'ดึก' : 'เช้า'}\nแทนจุด: ${editRecord.positionText}`);
        return;
      }
      const rec = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        date: f.date,
        shift: f.shift,
        type: SPARE_TYPE,
        positionNo: posNo,
        personId: sparePerson.id,
        dailywork: targetSlot.dailywork || '',
        positionText: spotText(posRow),
        positionName: posRow.position,
        positionPerson: posRow.isReliefPool ? 'โควตาสแปร์' : (posRow.isSpare ? 'ตำแหน่งว่าง' : posRow.name),
        code: sparePerson.code || '',
        name: finalName,
        note: (f.note || '').trim(),
        loggedBy: currentUser.value ? currentUser.value.name : 'Supervisor',
        timestamp: new Date().toISOString()
      };
      spareArrivals.value.unshift(rec);
      sortSpareArrivals();
      persistSpareAdd(rec);
      showSpareModal.value = false;
      alert(`✅ บันทึกสแปร์ที่มาปฏิบัติงานแล้ว\n${name} · ${formatDisplayDate(rec.date)} กะ${rec.shift === 'N' ? 'ดึก' : 'เช้า'}\nแทนจุด: ${rec.positionText}`);
    }

    function cancelSpare(rec) {
      if (!confirm(`ลบรายการสแปร์ ${rec.name} วันที่ ${formatDisplayDate(rec.date)} กะ${rec.shift === 'N' ? 'ดึก' : 'เช้า'} หรือไม่?`)) return;
      spareArrivals.value = spareArrivals.value.filter(a => a.id !== rec.id);
      persistSpareRemove(rec);
    }

    // สแปร์ที่มาจริง แยกตาม วันที่|กะ
    const arrivalsIndex = computed(() => {
      const m = {};
      spareArrivals.value.forEach(a => {
        const k = `${a.date}|${a.shift}`;
        (m[k] = m[k] || []).push(a);
      });
      return m;
    });

    // กะเดิมของคนลา (D/N) ดูจากบันทึกลา ถ้าไม่มีบันทึก (เช่น คลิกเซลล์เป็น L เอง) ใช้กะตามแพทเทิร์น
    const leaveShiftIndex = computed(() => {
      const m = {};
      leaveRecords.value.forEach(r => {
        m[`${r.guardNo}|${r.date}`] = (r.originalShift === 'N' || r.shift === 'N') ? 'N' : 'D';
      });
      return m;
    });
    const leaveStatusIndex = computed(() => {
      const index = {};
      leaveRecords.value.forEach(r => { index[`${r.guardNo}|${r.date}`] = leaveDisplayStatus(r.reason); });
      return index;
    });

    function leaveShiftOf(row, date, dateString) {
      const hit = leaveShiftIndex.value[`${row.no}|${dateString}`];
      if (hit) return hit;
      const idx = row.no <= 39 ? row.no - 1 : 39;
      return getPatternShift(idx, date) === 'N' ? 'N' : 'D';
    }

    // รายการลาเป็นข้อมูลอ้างอิงร่วมสำหรับทุกหน้าที่คำนวณกะ เพื่อให้ตรงกันแม้เอกสารตารางเวรซิงก์ช้า
    function getEffectiveShift(row, dayIdx, dateString, ignoreDailyReduction = false) {
      if (!row || !Array.isArray(row.shifts)) return null;
      // แถวจำลองรายบุคคล (personRowsOf) จำกัดวันตามช่วงที่ครองตำแหน่ง
      if (dateString && ((row.segStart && dateString < row.segStart) || (row.segEnd && dateString > row.segEnd))) return null;
      const eff = rowOnDate(row, dateString);
      if (!eff.isSpare && dateString && ((eff.startDate && dateString < eff.startDate) || (eff.endDate && dateString > eff.endDate))) return null;
      if (!eff.isSpare && leaveStatusIndex.value[`${row.no}|${dateString}`]) return leaveStatusIndex.value[`${row.no}|${dateString}`];
      const scheduledShift = row.shifts[dayIdx] ?? null;
      if (!ignoreDailyReduction && (eff.isSpare || scheduledShift === 'H' || !scheduledShift) && dateString) {
        if (getReducedPostCodeForStaff(dateString, 'D', row.no) || getReducedPostCodeForStaff(dateString, 'N', row.no)) return 'R';
      }
      const reducedShift = (scheduledShift === 'D' || scheduledShift === 'PH') ? 'D' : (scheduledShift === 'N' ? 'N' : null);
      if (!ignoreDailyReduction && reducedShift && getReducedPostCodeForStaff(dateString, reducedShift, row.no)) return 'R';
      return scheduledShift;
    }

    function shiftEndMs(dateString, type) {
      const [y, m, d] = dateString.split('-').map(Number);
      const e = SHIFT_END[type];
      return new Date(y, m - 1, d + (e.nextDay ? 1 : 0), e.h, e.m).getTime();
    }

    // none = ไม่ต้องขอ, ok = ทุกจุดมีสแปร์แล้ว, pending = กะยังไม่จบ/ยังรอ, short = กะจบแล้วแต่ยังมีจุดไม่มีสแปร์ (จุดขาด)
    function spareStatus(requested, missing, dateString, type) {
      const ended = nowTick.value >= shiftEndMs(dateString, type);
      if (!ended) return requested === 0 && missing === 0 ? 'none' : 'pending';
      return missing === 0 ? 'ok' : 'short';
    }

    // ข้อความบอกจุด เช่น "No.7 นายอนุสรณ์ ศิริวัฒนกุล (Supervisor)" / "No.21 Guard (ตำแหน่งว่าง)"
    function spotText(row) {
      if (row.isReliefPool) return `No.${row.no} Spare Relief Pool (โควตาสแปร์)`;
      if (row.isSpare) return `No.${row.no} ${row.position} (ตำแหน่งว่าง)`;
      return `No.${row.no} ${row.name} (${row.position})`;
    }

      function resolveDayShiftSwaps(dateString, shiftType) {
        const list = positionSwaps.value.filter(s => s.date === dateString && s.shift === shiftType);
        const movedOut = new Set();
        const movedInByTarget = new Map();
        const swapByFrom = new Map();
        list.forEach(s => {
          movedOut.add(Number(s.fromGuardNo));
          movedInByTarget.set(Number(s.toPositionNo), s);
          swapByFrom.set(Number(s.fromGuardNo), s);
        });
        return { movedOut, movedInByTarget, swapByFrom };
      }

      // กรองรายการคนลา / สแปร์ / สลับจุด เฉพาะที่มีวันที่อยู่ในรอบเงินเดือนที่กำลังเปิดดู
      function isDateInCurrentCycle(dateStr) {
        if (!dateStr) return false;
        const d = parseDate(dateStr);
        if (isNaN(d.getTime())) return false;
        return cycleIdForDate(d) === currentCycle.value.id;
      }
      const currentCycleLeaves = computed(() => leaveRecords.value.filter(r => isDateInCurrentCycle(r.date)));
      const currentCycleSpares = computed(() => spareArrivals.value.filter(r => isDateInCurrentCycle(r.date)));
      const currentCycleSwaps = computed(() => positionSwaps.value.filter(s => isDateInCurrentCycle(s.date)));

      // สรุปยอดขอสแปร์ของวันหนึ่งๆ (ใช้ buildDayShiftBoard เดียวกับใบลงชื่อ/สลับจุด เพื่อให้ทุกหน้าตรงกัน 100%)
    function spareStatsFor(rows, dayIdx, date, dateString) {
      const out = {};
      ['D', 'N'].forEach(t => {
        const board = buildDayShiftBoard(date, dateString, t, rows, dayIdx);
        const arrs = arrivalsIndex.value[`${dateString}|${t}`] || [];
        const hasPos = a => a.positionNo !== undefined && a.positionNo !== null && a.positionNo !== '';
        const unassigned = arrs.filter(a => !hasPos(a)).length;

        // จุดที่ต้องใช้สแปร์ = ช่องที่ Fix ไว้ที่ยังไม่มีคนประจำ/สลับจุดลง (รวมทั้งช่องที่สแปร์ลงแล้วและช่องที่ยังว่าง)
        const needSlots = board.slots.filter(sl => sl.kind !== 'regular' && sl.kind !== 'swapped_in');
        const allSpots = needSlots.map(sl => ({
          no: sl.no,
          kind: sl.kind,
          text: sl.label || `No.${sl.no} ${sl.position}`
        }));

        let uncovered = board.openSlots.map(sl => ({
          no: sl.no,
          kind: sl.kind,
          text: sl.label || `No.${sl.no} ${sl.position}`
        }));
        // หักลบจำนวนคนประจำที่เข้าเวรเกินตำแหน่งหลัก (ยังไม่สลับจุด) และสแปร์ที่ยังไม่ระบุจุด ออกจากยอดค้างขอสแปร์
        const autoOffset = Math.min(unassigned + board.excessWorkers.length, uncovered.length);
        uncovered = uncovered.slice(autoOffset);

        const requested = Math.max(0, allSpots.length - board.excessWorkers.length);
        out[t] = {
          vacant: allSpots.filter(sp => sp.kind !== 'leave').length,
          leave: allSpots.filter(sp => sp.kind === 'leave').length,
          requested,
          arrived: arrs.length,
          spots: allSpots,
          uncovered,
          missing: uncovered.length,
          status: spareStatus(requested, uncovered.length, dateString, t)
        };
      });
      return out;
    }

    function spareStatusText(o) {
      if (!o || o.status === 'none') return '-';
      if (o.status === 'ok') return '✓ ครบ';
      if (o.status === 'short') return `⚠️ ขาด ${o.missing}`;
      return o.missing === 0 ? '⏳ รอกะจบ' : `⏳ รอ ${o.missing}`;
    }

    function spareStatusClass(o) {
      if (!o || o.status === 'none') return 'text-slate-300';
      if (o.status === 'ok') return 'bg-emerald-100 text-emerald-800 font-semibold';
      if (o.status === 'short') return 'bg-red-100 text-red-800 font-bold';
      return 'bg-amber-100 text-amber-800 font-semibold';
    }

    const DAILYWORK_CODES = {
      D: { siteManager: ['D01'], fireman: ['D13', 'D14', 'D24'], seniorSup: ['D02'], supervisor: ['D03'], asstSup: ['D04'], cctv: ['D05'], driver: ['D06'], admin1: ['D07'], admin2: ['D08'], guard: ['D09', 'D10', 'D11', 'D12', 'D17', 'D18'], reception: ['D15', 'D16'] },
      N: { supervisor: ['N01'], asstSup: ['N02'], cctv: ['N14'], driver: ['N03'], guard: ['N04', 'N05', 'N06', 'N07', 'N08', 'N09'] }
    };

    // กำหนดตำแหน่งฐานก่อน Draft อนุมัติ (จ-ศ: D=19, เสาร์: D=17, อาทิตย์: D=16, กะดึก N=10)
    function getFixedSlotGroups(date, shiftType) {
      const dow = date.getDay(); // 0=อา, 1..5=จ-ศ, 6=ส
      let groups;
      if (shiftType === 'N') {
        groups = [
          { key: 'supervisor', label: 'Supervisor', count: 1, match: r => r.no >= 7 && r.no <= 9 },
          { key: 'asstSup', label: 'Ass. Supervisor', count: 1, match: r => r.no >= 10 && r.no <= 12 },
          { key: 'cctv', label: 'CCTV', count: 1, match: r => r.no >= 13 && r.no <= 15 },
          { key: 'driver', label: 'Emergency Driver', count: 1, match: r => r.no >= 16 && r.no <= 18 },
          { key: 'guard', label: 'Guard', count: 6, match: r => r.no >= 21 && r.no <= 37 }
        ];
      } else {
        groups = [
          { key: 'siteManager', label: 'Site manager', count: dow === 0 ? 0 : 1, match: r => r.no === 1 },
          { key: 'fireman', label: 'Security Fire Man', count: 3, match: r => r.no >= 2 && r.no <= 5 },
          { key: 'seniorSup', label: 'Senior Supervisor', count: 1, match: r => r.no === 6 },
          { key: 'supervisor', label: 'Supervisor', count: 1, match: r => r.no >= 7 && r.no <= 9 },
          { key: 'asstSup', label: 'Ass. Supervisor', count: 1, match: r => r.no >= 10 && r.no <= 12 },
          { key: 'cctv', label: 'CCTV', count: 1, match: r => r.no >= 13 && r.no <= 15 },
          { key: 'driver', label: 'Emergency Driver', count: 1, match: r => r.no >= 16 && r.no <= 18 },
          { key: 'admin1', label: 'Admin Day - Gate 1', count: 1, match: r => r.no === 19 },
          { key: 'admin2', label: 'Admin Day - Gate 2', count: 1, match: r => r.no === 20 },
          { key: 'guard', label: 'Guard', count: 6, match: r => r.no >= 21 && r.no <= 37 },
          { key: 'reception', label: 'Reception Staff', count: (dow >= 1 && dow <= 5) ? 2 : 0, match: r => r.no === 38 || r.no === 39 }
        ];
      }
      // An approved Draft may change the contracted daily headcount. Reduce or
      // expand the Guard group accordingly so spare, sign-sheet, billing and
      // dailywork slots all use the same effective target. The removed D Guard
      // is the final Guard daywork code (D18); Night Guard remains unchanged.
      const planned = approvedDraftHeadcount(fmtDate(date), shiftType);
      if (planned !== null) {
        const base = groups.reduce((sum, group) => sum + group.count, 0);
        const difference = base - planned;
        const guardGroup = groups.find(group => group.key === 'guard');
        const codeCapacity = (DAILYWORK_CODES[shiftType]?.guard || []).length;
        if (guardGroup && difference > 0) guardGroup.count = Math.max(0, guardGroup.count - difference);
        else if (guardGroup && difference < 0) guardGroup.count = Math.min(codeCapacity, guardGroup.count - difference);
      }
      return groups;
    }

    // สร้างบอร์ดตำแหน่งคงที่ของ 1 วัน/กะ: จับคู่คนประจำ, สลับจุด, และสแปร์ ลงในช่องที่ Fix ไว้
    // คืน: { slots, openSlots, occupiedNos, excessWorkers }
    function buildDayShiftBoard(date, dateString, shiftType, rows, dayIdx, excludeSpareId = null, reductionOverride = null, ignoreDailyReduction = false) {
      // Assign codes on the full board first. Removing codes before assigning
      // workers shifts the remaining codes to different people.
      const selectedReductions = reductionOverride || getDailyReductionCodes(dateString, shiftType);
      if (!ignoreDailyReduction && selectedReductions.length) {
        const base = buildDayShiftBoard(date, dateString, shiftType, rows, dayIdx, excludeSpareId, [], true);
        const removed = new Set(selectedReductions);
        return {
          ...base,
          slots: base.slots.filter(slot => !removed.has(slot.dailywork)),
          openSlots: base.openSlots.filter(slot => !removed.has(slot.dailywork))
        };
      }
      rows = rows.map(r => rowOnDate(r, dateString)); // ผู้ครองตำแหน่งตามวัน (รองรับคนเข้า/ออกกลางรอบ)
      const resolved = resolveDayShiftSwaps(dateString, shiftType);
      const arrs = (arrivalsIndex.value[`${dateString}|${shiftType}`] || []).filter(a => String(a.id) !== String(excludeSpareId));
      const spareByPosNo = new Map();
      arrs.forEach(a => {
        if (a.positionNo !== undefined && a.positionNo !== null && a.positionNo !== '') {
          spareByPosNo.set(Number(a.positionNo), a);
        }
      });

      const slots = [];
      const openSlots = [];
      const occupiedNos = new Set();
      const excessWorkers = [];

      const reductions = new Set(reductionOverride || getDailyReductionCodes(dateString, shiftType));
      const groups = getFixedSlotGroups(date, shiftType).map(group => {
        const slotCodes = (DAILYWORK_CODES[shiftType][group.key] || []).slice(0, group.count).filter(code => !reductions.has(code));
        return { ...group, count: slotCodes.length, slotCodes };
      });
      groups.forEach(g => {
        if (g.count <= 0) return;
        const cands = rows.filter(r => g.match(r) && (
          getEffectiveShift(r, dayIdx, dateString, ignoreDailyReduction) !== 'R'
          || resolved.movedInByTarget.has(Number(r.no))
          || spareByPosNo.has(Number(r.no))
        )).map(r => {
          const s = (r.shifts && dayIdx >= 0 && dayIdx < r.shifts.length) ? getEffectiveShift(r, dayIdx, dateString, ignoreDailyReduction) : null;
          const swIn = resolved.movedInByTarget.get(r.no) || null;
          const spIn = spareByPosNo.get(r.no) || null;
          const isMovedOut = resolved.movedOut.has(r.no);
          // ใช้รายการลาโดยตรงด้วย เผื่อข้อมูลรายการลาบันทึกแล้ว แต่สถานะ L ในตารางเวรยังไม่ซิงก์
          const recordedLeaveShift = leaveShiftIndex.value[`${r.no}|${dateString}`];
          const isLeave = !r.isSpare && (recordedLeaveShift === shiftType || (s === 'L' && leaveShiftOf(r, date, dateString) === shiftType));
          const isWorkingHere = !r.isSpare && (shiftType === 'N' ? s === 'N' : (s === 'D' || s === 'PH')) && !isMovedOut && !isLeave;
          const isVacantSched = r.isSpare && (shiftType === 'N' ? s === 'N' : (s === 'D' || s === 'PH'));
          const basePrio = isWorkingHere ? 0
            : (isLeave ? 1 : (isVacantSched ? 2 : (isMovedOut ? 3 : (s === 'H' ? 4 : 5))));
          const prio = (swIn || spIn) ? 0 : basePrio;
          return { r, s, swIn, spIn, isMovedOut, isWorkingHere, isLeave, isVacantSched, prio, basePrio };
        });

        cands.sort((a, b) => a.prio - b.prio || a.r.no - b.r.no);
        const picked = cands.slice(0, g.count);
        const overflow = cands.slice(g.count);

        overflow.forEach(c => {
          if (c.isWorkingHere) {
            occupiedNos.add(c.r.no);
            excessWorkers.push(c.r);
          }
        });

        // Keep an incoming worker's chosen Dailywork code. Legacy assignments
        // without a saved code recover it from the order before the worker was moved to the front.
        const originalOrder = [...cands].sort((a, b) => a.basePrio - b.basePrio || a.r.no - b.r.no);
        const legacyIncomingCodes = new Map();
        originalOrder.slice(0, g.count).forEach((c, index) => {
          const incoming = c.swIn || c.spIn;
          if (incoming && !incoming.dailywork) legacyIncomingCodes.set(Number(c.r.no), g.slotCodes[index] || '');
        });
        const incomingCodeFor = c => {
          const incoming = c.swIn || c.spIn;
          return incoming && (incoming.dailywork || legacyIncomingCodes.get(Number(c.r.no)));
        };
        const reservedCodes = new Set(picked
          .map(incomingCodeFor)
          .filter(code => code && g.slotCodes.includes(code)));
        const usedCodes = new Set();
        let nextCodeIndex = 0;
        const dailyworkByRow = new Map();
        picked.forEach(c => {
          const savedCode = incomingCodeFor(c);
          let dailywork = savedCode && g.slotCodes.includes(savedCode) && !usedCodes.has(savedCode) ? savedCode : '';
          if (!dailywork) {
            while (nextCodeIndex < g.slotCodes.length
              && (reservedCodes.has(g.slotCodes[nextCodeIndex]) || usedCodes.has(g.slotCodes[nextCodeIndex]))) nextCodeIndex++;
            dailywork = g.slotCodes[nextCodeIndex++] || '';
          }
          if (dailywork) usedCodes.add(dailywork);
          dailyworkByRow.set(Number(c.r.no), dailywork);
        });

        picked.forEach((c, slotIndex) => {
          const { r, s, swIn, spIn, isMovedOut, isWorkingHere, isLeave } = c;
          const posLabel = r.position;
          const dailywork = dailyworkByRow.get(Number(r.no)) || g.slotCodes[slotIndex] || '';
          if (swIn) {
            occupiedNos.add(r.no);
            slots.push({
              no: r.no,
              code: swIn.fromGuardCode || '',
              name: `${swIn.fromGuardName} (ย้ายจุด)`,
              position: posLabel,
              dailywork,
              kind: 'swapped_in',
              groupKey: g.key,
              leaveName: isLeave ? (r.name || '') : '',
              swapNote: `ย้ายมาจาก ${swIn.fromPositionName} (${swIn.fromGuardName})`
            });
          } else if (spIn) {
            occupiedNos.add(r.no);
            slots.push({
              no: r.no,
              code: spIn.code || '',
              name: `${spIn.name} (สแปร์)`,
              position: posLabel,
              dailywork,
              kind: 'spare_in',
              groupKey: g.key,
              leaveName: isLeave ? (r.name || '') : '',
              swapNote: `สแปร์เข้าแทน (${spIn.name})`
            });
          } else if (isWorkingHere) {
            occupiedNos.add(r.no);
            slots.push({
              no: r.no,
              code: r.code || '',
              name: r.name || '',
              position: posLabel,
              dailywork,
              kind: 'regular',
              groupKey: g.key,
              leaveName: '',
              swapNote: ''
            });
          } else {
            const kind = isLeave ? 'leave' : (isMovedOut ? 'moved_out' : (r.isSpare ? 'vacant' : 'required_open'));
            const swOut = isMovedOut ? resolved.swapByFrom.get(r.no) : null;
            const statusTag = isLeave ? 'ลา' : (isMovedOut ? 'ย้ายออก' : (r.isSpare ? 'ว่าง' : 'ตัวประจำหยุด - ต้องมีตำแหน่ง'));
            const swapNote = isMovedOut
              ? `${r.name} ย้ายไปแทน ${swOut ? swOut.toPositionName : 'จุดอื่น'}`
              : (kind === 'required_open' ? `ตัวประจำหยุด (${r.name}) รอสลับขึ้นแทน / สแปร์` : '');
            const slotObj = {
              no: r.no,
              code: '',
              name: '',
              position: posLabel,
              dailywork,
              kind,
              groupKey: g.key,
              leaveName: isLeave ? (r.name || '') : '',
              swapNote,
              statusTag,
              label: `No.${r.no} ${posLabel} [${statusTag}]${!r.isSpare ? ' - ' + r.name : ''}`
            };
            slots.push(slotObj);
            openSlots.push(slotObj);
          }
        });
      });

      // รวมคนที่เข้าเวรแต่ไม่ถูกวางลง slot ใดเลย (เช่น กลุ่มตำแหน่งที่ปิดตามวัน)
      rows.forEach(r => {
        const shiftValue = (r.shifts && dayIdx >= 0 && dayIdx < r.shifts.length) ? getEffectiveShift(r, dayIdx, dateString, ignoreDailyReduction) : null;
        const recordedLeaveShift = leaveShiftIndex.value[`${r.no}|${dateString}`];
        const isLeave = !r.isSpare && (recordedLeaveShift === shiftType || (shiftValue === 'L' && leaveShiftOf(r, date, dateString) === shiftType));
        const isWorking = !r.isSpare && (shiftType === 'N' ? shiftValue === 'N' : (shiftValue === 'D' || shiftValue === 'PH')) && !isLeave;
        if (isWorking && !occupiedNos.has(r.no) && !resolved.movedOut.has(r.no)) {
          occupiedNos.add(r.no);
          if (!excessWorkers.some(w => w.no === r.no)) excessWorkers.push(r);
        }
      });

      return { slots, openSlots, occupiedNos, excessWorkers };
    }

    // ตัวเลือก "เข้าแทนจุดไหน" ของฟอร์มบันทึกสแปร์: เฉพาะจุดที่ Fix ไว้และยังว่างอยู่ (ป้องกันวางทับคนที่มีชื่อแล้ว)
    const spareSpotOptions = computed(() => {
      const f = spareForm.value;
      const d = f.date ? parseDate(f.date) : null;
      const ctx = d && !isNaN(d.getTime()) ? getCycleContext(cycleIdForDate(d)) : null;
      const rows = ctx ? ctx.rows : scheduleData.value;
      let needed = [];
      let occupied = new Set();
      if (ctx) {
        const idx = utcDayNum(d.getFullYear(), d.getMonth(), d.getDate()) - ctx.startDayNum;
        const board = buildDayShiftBoard(d, f.date, f.shift === 'N' ? 'N' : 'D', rows, idx, editingSpareArrivalId.value);
        needed = board.openSlots.map(sp => ({ no: sp.no, text: sp.label }));
        occupied = board.occupiedNos;
      }
      return { needed, occupied: [...occupied] };
    });

    // สรุปทุกวันในรอบที่เปิดอยู่ (ใช้ในหน้าสรุปการขอสแปร์)
    const spareDayStats = computed(() =>
      currentCycleDays.value.map((day, i) => spareStatsFor(scheduleData.value, i, day.date, day.dateString)));

    const spareTotals = computed(() => {
      const t = { reqD: 0, reqN: 0, arrD: 0, arrN: 0, shortShifts: 0, shortPeople: 0, pendingShifts: 0, pendingPeople: 0 };
      spareDayStats.value.forEach(st => {
        ['D', 'N'].forEach(k => {
          const o = st[k];
          t['req' + k] += o.requested;
          t['arr' + k] += o.arrived;
          if (o.status === 'short') { t.shortShifts++; t.shortPeople += o.missing; }
          if (o.status === 'pending') { t.pendingShifts++; t.pendingPeople += o.missing; }
        });
      });
      return t;
    });

    // รายการจุดขาด (กะที่จบแล้วสแปร์ไม่ครบ) และกะที่ยังรอสแปร์
    const spareShortagePoints = computed(() => {
      const pts = [];
      currentCycleDays.value.forEach((day, i) => {
        const st = spareDayStats.value[i];
        ['D', 'N'].forEach(k => {
          const o = st[k];
          if (o.status === 'short' || o.status === 'pending') {
            pts.push({ dateString: day.dateString, dayName: day.dayName, shift: k, requested: o.requested, arrived: o.arrived, missing: o.missing, status: o.status, uncovered: o.uncovered });
          }
        });
      });
      return pts;
    });

    // วันที่เลือกดูในแท็บตารางเวรและแท็บสรุปการขอสแปร์ (เพื่อให้ไฮไลต์คอลัมน์/แถวได้ชัดเจน)
    const selectedDateStr = ref(null);
    function toggleSelectDate(dateStr) {
      selectedDateStr.value = selectedDateStr.value === dateStr ? null : dateStr;
    }
    // เข้ากันได้กับชื่อเดิม (selectedSpareDate)
    const selectedSpareDate = selectedDateStr;
    function selectSpareDate(dateStr) {
      toggleSelectDate(dateStr);
    }

    // แถว รปภ. ที่เลือกคลิกดูในแท็บตารางเวรรวม (ไฮไลต์แนวนอนทั้งแถวค้างไว้)
    const selectedGuardId = ref(null);
    function toggleSelectGuard(id) {
      selectedGuardId.value = selectedGuardId.value === id ? null : id;
    }

    // =========================================================================
    // 8 & 9. BILLING SUMMARY & EXPORT (Admin Only & 4 Signature Blocks)
    // =========================================================================
    const billingStartDate = ref(fmtDate(new Date(currentCycle.value.startYear, currentCycle.value.startMonthNum - 1, 23)));
    const billingEndDate = ref(fmtDate(new Date(currentCycle.value.endYear, currentCycle.value.endMonthNum - 1, 22)));

    const billingDays = computed(() => {
      const days = [];
      let cur = parseDate(billingStartDate.value);
      const end = parseDate(billingEndDate.value);
      const dayNamesTH = ['อา', 'จ', 'อ', 'พ', 'พฤ', 'ศ', 'ส'];

      while (cur <= end) {
        const dateStr = fmtDate(cur);
        days.push({
          date: new Date(cur),
          dateString: dateStr,
          dayNumber: cur.getDate(),
          dayName: dayNamesTH[cur.getDay()]
        });
        cur.setDate(cur.getDate() + 1);
      }
      return days;
    });

    // รอบเงินเดือนที่วันที่หนึ่งๆ สังกัดอยู่ (วันที่ 23 เป็นต้นไป = รอบที่สิ้นสุดเดือนถัดไป)
    function cycleIdForDate(d) {
      let y = d.getFullYear();
      let m = d.getMonth();
      if (d.getDate() >= 23) {
        m += 1;
        if (m > 11) { m = 0; y += 1; }
      }
      return `${y}-${String(m + 1).padStart(2, '0')}`;
    }

    // The selected payroll cycle is determined from each record's work date,
    // even if an older record has a missing or stale cycleId field.
    function cycleIdForRecordDate(dateString) {
      if (!dateString) return null;
      const date = parseDate(dateString);
      return isNaN(date.getTime()) ? null : cycleIdForDate(date);
    }

    // ตารางเวรของรอบใดก็ได้ (รอบที่เปิดอยู่ใช้ข้อมูลสด, รอบอื่นอ่านจากที่บันทึกไว้ ถ้าไม่มีให้คำนวณจากแพทเทิร์น)
    function getCycleContext(cycleId) {
      const cycle = payrollCycles.value.find(c => c.id === cycleId);
      if (!cycle) return null;
      const startDayNum = utcDayNum(cycle.startYear, cycle.startMonthNum - 1, 23);
      if (cycleId === currentCycle.value.id) return { rows: scheduleData.value, startDayNum };
      if (CLOUD_ENABLED) {
        // รอบอื่น: ใช้ข้อมูลที่โหลดจากระบบกลางไว้แล้ว (ดู loadBillingCycles) ถ้ายังไม่โหลดใช้ค่าจากแพทเทิร์นไปก่อน
        const cached = cloudCycleCache.value[cycleId];
        return { rows: cached || buildCycleRows(cycle), startDayNum };
      }
      const saved = safeParse(`sws_schedule_v3_${cycleId}`, null);
      if (Array.isArray(saved) && saved.length) {
        applyRosterHistoryToCycle(saved, cycle);
        return { rows: applyLocalAdminOverrides(saved, cycle), startDayNum };
      }
      return { rows: applyLocalAdminOverrides(buildCycleRows(cycle), cycle), startDayNum };
    }

    const billingGuardSummaries = computed(() => {
      const ctxCache = {};
      const ctxFor = id => (id in ctxCache ? ctxCache[id] : (ctxCache[id] = getCycleContext(id)));
      const acc = new Map();

      // วนตามวัน: ผู้ครองตำแหน่งของแต่ละวัน (รองรับคนเข้า/ออกกลางรอบ และข้ามรอบเงินเดือน)
      billingDays.value.forEach(bDay => {
        const ctx = ctxFor(cycleIdForDate(bDay.date));
        if (!ctx) return;
        const idx = utcDayNum(bDay.date.getFullYear(), bDay.date.getMonth(), bDay.date.getDate()) - ctx.startDayNum;
        ctx.rows.forEach(row => {
          const eff = rowOnDate(row, bDay.dateString);
          const key = `${row.no}|${eff.isSpare ? 'VACANT' : `${eff.code || ''}|${eff.name || ''}`}`;
          let sum = acc.get(key);
          if (!sum) {
            sum = { key, no: row.no, position: eff.position, code: eff.code, name: eff.name, isSpare: eff.isSpare, isReliefPool: row.isReliefPool,
              dayShifts: 0, nightShifts: 0, offDays: 0, reducedDays: 0, phDays: 0, totalWorkDays: 0, totalHours: 0 };
            acc.set(key, sum);
          }
          const shift = getEffectiveShift(row, idx, bDay.dateString);
          if (shift === 'D') sum.dayShifts++;
          else if (shift === 'N') sum.nightShifts++;
          else if (shift === 'H') sum.offDays++;
          else if (shift === 'R') sum.reducedDays++;
          else if (shift === 'PH') sum.phDays++;
          sum.totalHours += shiftHours(eff.position, shift);
        });
      });

      return [...acc.values()].sort((a, b) => a.no - b.no).map((sum, index) => ({
        ...sum, displayNo: index + 1, totalWorkDays: sum.dayShifts + sum.nightShifts + sum.phDays
      }));
    });

    const billingSpareDispatches = computed(() => {
      const inRange = d => d >= billingStartDate.value && d <= billingEndDate.value;
      // สแปร์ที่มาปฏิบัติงานจริง (ไม่ผูกกับตำแหน่ง เพราะ บ.ต้นสังกัดเป็นผู้จัด)
      const arrivals = spareArrivals.value.filter(r => inRange(r.date)).map(r => ({
        id: r.id, date: r.date, shift: r.shift, replaceType: r.type,
        replacementCode: r.code, replacementName: r.name,
        position: r.positionName || 'ไม่ระบุ', guardName: r.positionPerson || 'บ.ต้นสังกัดจัด',
        loggedBy: r.loggedBy, timestamp: r.timestamp, updatedBy: r.updatedBy, updatedAt: r.updatedAt
      }));
      // ข้อมูลเก่าที่เคยบันทึกชื่อคนแทนไว้กับรายการลา
      const legacy = leaveRecords.value.filter(r => r.replacementName && inRange(r.date));
      return [...legacy, ...arrivals].sort((a, b) =>
        String(a.date).localeCompare(String(b.date)) || String(a.shift).localeCompare(String(b.shift)));
    });

    function printBilling() {
      const d = billingDays.value;
      printNamedReport(reportName('สรุปยอดวางบิล','รวม',d[0]?.dateString,d[d.length-1]?.dateString));
    }

    // รายงานวางบิลใช้จุดปฏิบัติงานรายกะชุดเดียวกับบอร์ดประจำวัน
    const invoice = Vue.reactive(createInvoiceSummary({
      ref, computed, days: currentCycleDays, cycleContext: getCycleContext,
      cycleId: cycleIdForDate, dayNumber: utcDayNum, groups: getFixedSlotGroups,
      codes: DAILYWORK_CODES, board: buildDayShiftBoard, reductions: getDailyReductionCodes,
      shiftEnded: (date, shift) => nowTick.value >= shiftEndMs(date, shift),
      dataReady: () => scheduleRowsReady.value && leaveRecordsReady.value && positionSwapsReady.value && spareArrivalsReady.value && dailyReductionsReady.value
        && (!CLOUD_ENABLED || !!fbDb),
      loadConfig: async () => {
        if (!CLOUD_ENABLED) return safeParse('sws_invoice_config', null);
        const snap = await fbDb.collection('settings').doc('invoice_contract').get();
        return snap.exists ? snap.data() : null;
      },
      saveConfig: async config => {
        if (!CLOUD_ENABLED) { localStorage.setItem('sws_invoice_config', JSON.stringify(config)); return; }
        await fbDb.collection('settings').doc('invoice_contract').set(plain(config));
      }
    }));

    // =========================================================================
    // หน้า "ตารางเวรรวม (พิมพ์/Export)": เลือกช่วงวันที่ได้ พิมพ์/ส่งออกได้ มีช่องลายเซ็น (ข้ามรอบเงินเดือนได้)
    // =========================================================================
    const schedStartDate = ref(fmtDate(new Date(currentCycle.value.startYear, currentCycle.value.startMonthNum - 1, 23)));
    const schedEndDate = ref(fmtDate(new Date(currentCycle.value.endYear, currentCycle.value.endMonthNum - 1, 22)));
    const SCHED_MAX_DAYS = 62;

    const schedRange = computed(() => {
      const days = [];
      let truncated = false;
      const dayNamesTH = ['อา', 'จ', 'อ', 'พ', 'พฤ', 'ศ', 'ส'];
      let cur = parseDate(schedStartDate.value);
      const end = parseDate(schedEndDate.value);
      while (cur <= end) {
        if (days.length >= SCHED_MAX_DAYS) { truncated = true; break; }
        const dateStr = fmtDate(cur);
        days.push({
          date: new Date(cur),
          dateString: dateStr,
          dayNumber: cur.getDate(),
          monthNumber: cur.getMonth() + 1,
          dayName: dayNamesTH[cur.getDay()],
          isHoliday: isPublicHoliday(dateStr)
        });
        cur.setDate(cur.getDate() + 1);
      }
      return { days, truncated };
    });
    const schedRangeDays = computed(() => schedRange.value.days);
    const schedRangeTruncated = computed(() => schedRange.value.truncated);

    const schedPrint = computed(() => {
      const days = schedRangeDays.value;
      const ctxCache = {};
      const ctxFor = id => {
        if (!(id in ctxCache)) {
          const c = getCycleContext(id);
          ctxCache[id] = c ? { ...c, byNo: Object.fromEntries(c.rows.map(r => [r.no, r])) } : null;
        }
        return ctxCache[id];
      };
      const cells = days.map(day => {
        const ctx = ctxFor(cycleIdForDate(day.date));
        if (!ctx) return null;
        const idx = utcDayNum(day.date.getFullYear(), day.date.getMonth(), day.date.getDate()) - ctx.startDayNum;
        return { ctx, idx };
      });

      // วนตามวัน: บุคคลที่ครองตำแหน่งแต่ละวัน (ตำแหน่งที่เปลี่ยนคนกลางช่วงจะแยกเป็นหลายแถว)
      const personMap = new Map();
      cells.forEach((c, cellIdx) => {
        if (!c) return;
        const dateString = days[cellIdx].dateString;
        c.ctx.rows.forEach(r => {
          const eff = rowOnDate(r, dateString);
          const key = `${r.no}|${eff.isSpare ? 'VACANT' : `${eff.code || ''}|${eff.name || ''}`}`;
          let p = personMap.get(key);
          if (!p) {
            p = { key, no: r.no, position: eff.position, code: eff.code, name: eff.name, isSpare: eff.isSpare, isReliefPool: r.isReliefPool, shifts: days.map(() => '-') };
            personMap.set(key, p);
          }
          p.shifts[cellIdx] = getEffectiveShift(r, c.idx, dateString) || '-';
        });
      });
      const rows = [...personMap.values()].sort((a, b) => a.no - b.no).map((p, index) => {
        const cnt = ch => p.shifts.filter(x => x === ch).length;
        const d = cnt('D'), n = cnt('N'), ph = cnt('PH');
        return { ...p, displayNo: index + 1, d, n, ph, h: cnt('H'), r: cnt('R'), l: cnt('L'), workDays: d + n + ph };
      });
      const stats = days.map((day, i) => {
        const c = cells[i];
        if (!c) return null;
        const summary = spareStatsFor(c.ctx.rows, c.idx, day.date, day.dateString);
        summary.reductions = { D: [], N: [] };
        ['D', 'N'].forEach(shift => {
          const codes = getDailyReductionCodes(day.dateString, shift);
          if (!codes.length) return;
          const baseBoard = buildDayShiftBoard(day.date, day.dateString, shift, c.ctx.rows, c.idx, null, [], true);
          summary.reductions[shift] = codes.map(code => {
            const slot = baseBoard.slots.find(item => item.dailywork === code);
            const label = slot?.kind === 'regular' ? slot.name
              : (slot?.kind === 'vacant' ? 'ตำแหน่งว่าง'
                : (slot?.leaveName ? `ลา: ${slot.leaveName}`
                  : ((slot?.kind === 'spare_in' || slot?.kind === 'swapped_in') ? slot.name
                    : (slot?.kind === 'moved_out' ? (slot.swapNote || 'ย้ายออก') : 'ไม่มีผู้ปฏิบัติงาน'))));
            return { code, position: slot?.position || '', label };
          });
        });
        return summary;
      });
      return { days, rows, stats };
    });

    const schedLeaveInRange = computed(() => leaveRecords.value
      .filter(r => r.date >= schedStartDate.value && r.date <= schedEndDate.value)
      .slice().sort((a, b) => String(a.date).localeCompare(String(b.date))));
    const schedSpareInRange = computed(() => spareArrivals.value
      .filter(r => r.date >= schedStartDate.value && r.date <= schedEndDate.value)
      .slice().sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.shift).localeCompare(String(b.shift))));
    const schedSpareRoster = computed(() => {
      const people = new Map();
      schedSpareInRange.value.forEach(rec => {
        const code = String(rec.code || '').trim();
        const name = String(rec.name || '').trim();
        const key = rec.personId ? 'person:' + rec.personId
          : (code ? 'code:' + normalizeSpareCode(code) : 'name:' + normalizeSpareName(name));
        if (!people.has(key)) people.set(key, { id: rec.personId || key, code, name, shiftsByDate: new Map() });
        const person = people.get(key);
        if (!person.name && name) person.name = name;
        if (!person.code && code) person.code = code;
        const shifts = person.shiftsByDate.get(rec.date) || new Set();
        if (rec.shift === 'D' || rec.shift === 'N') shifts.add(rec.shift);
        person.shiftsByDate.set(rec.date, shifts);
      });
      return [...people.values()]
        .sort((a, b) => a.name.localeCompare(b.name, 'th'))
        .map((person, index) => ({
          no: index + 1,
          id: person.id,
          code: person.code || '-',
          name: person.name || '-',
          shifts: schedPrint.value.days.map(day => {
            const shifts = person.shiftsByDate.get(day.dateString);
            if (!shifts || !shifts.size) return '-';
            return shifts.has('D') && shifts.has('N') ? 'D/N' : (shifts.has('D') ? 'D' : 'N');
          })
        }));
    });
    const schedReductionsInRange = computed(() => schedPrint.value.days.flatMap((day, i) => {
      const stats = schedPrint.value.stats[i];
      if (!stats?.reductions) return [];
      return ['D', 'N'].flatMap(shift => stats.reductions[shift].map(item => ({
        date: day.dateString, shift, code: item.code, position: item.position, label: item.label
      })));
    }));
    const schedShortagesInRange = computed(() => {
      const { days, rows, stats } = schedPrint.value;
      const positions = new Map(rows.map(r => [Number(r.no), r.position]));
      return days.flatMap((day, i) => ['D', 'N'].flatMap(shift => {
        const stat = stats[i]?.[shift];
        if (!stat || !stat.missing) return [];
        return stat.uncovered.map(slot => ({
          date: day.dateString, shift, no: slot.no, position: positions.get(Number(slot.no)) || '-',
          label: slot.text || '-', status: stat.status === 'short' ? 'ขาดจุด' : 'รอสรุปยอด'
        }));
      }));
    });

    function printSchedule(section = '') {
      if (!isAdmin.value) return;
      const sections = ['regular', 'spare-roster', 'leaves', 'spare-log', 'reductions', 'shortages'];
      const classes = ['print-schedule-mode', 'print-schedule-section', ...sections.map(s => `print-schedule-${s}`)];
      const cleanup = () => {
        document.body.classList.remove(...classes);
        window.removeEventListener('afterprint', cleanup);
      };
      cleanup();
      document.body.classList.add('print-schedule-mode');
      if (sections.includes(section)) document.body.classList.add('print-schedule-section', `print-schedule-${section}`);
      window.addEventListener('afterprint', cleanup);
      const topics = {regular:'ตารางเวรรวม','spare-roster':'ตารางสแปร์',leaves:'คนแจ้งลา','spare-log':'สแปร์มาปฏิบัติงาน',reductions:'สรุปลดจุด',shortages:'สรุปขาดจุด'};
      try { window.focus(); printNamedReport(reportName('สรุปตารางเวรและสแปร์',topics[section] || 'รวม',schedStartDate.value,schedEndDate.value)); } catch (e) { cleanup(); throw e; }
    }

    function printAdminSchedule() {
      if (!isAdmin.value) return;
      document.body.classList.add('print-admin-schedule-mode');
      window.focus(); printNamedReport(reportName('แก้ไขตารางเวร','Admin',adminEditStartDate.value,adminEditEndDate.value));
      setTimeout(() => document.body.classList.remove('print-admin-schedule-mode'), 1200);
    }

    function exportAdminScheduleCsv() {
      if (!isAdmin.value) return;
      const rows = adminEditGridRows.value, days = adminEditDays.value;
      const lines = [[`ตารางแก้ไข Admin ${formatDisplayDate(adminEditStartDate.value)} ถึง ${formatDisplayDate(adminEditEndDate.value)}`], ['No.', 'ตำแหน่ง', 'รหัส', 'ชื่อ-สกุล', ...days.map(d => `${d.date.getDate()}/${d.date.getMonth()+1}`)]];
      rows.forEach(row => {
        lines.push([row.no, row.position, row.code || '-', row.name, ...days.map(d => adminEditDisplayShift(row, d.dateString))]);
      });
      const blob = new Blob(['\ufeff' + lines.map(line => line.map(csvCell).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob), a = document.createElement('a');
      a.href = url; a.download = reportName('แก้ไขตารางเวร','Admin',adminEditStartDate.value,adminEditEndDate.value)+'.csv';
      document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    async function loadScheduleDrafts() {
      if (scheduleDraftBusy.value) return;
      scheduleDraftBusy.value = true;
      try {
        let drafts = null;
        if (CLOUD_ENABLED) {
          const snap = await fbDb.collection('settings').doc('schedule_drafts').get();
          const data = snap.exists ? snap.data() : {};
          drafts = data?.drafts;
          approvedSchedulePlan.value = data?.approvedPlan || null;
          approvedSchedulePlanHistory.value = Array.isArray(data?.approvedPlans)
            ? data.approvedPlans.filter(plan => plan && (!approvedSchedulePlan.value || plan.draftId !== approvedSchedulePlan.value.draftId || plan.effectiveFrom !== approvedSchedulePlan.value.effectiveFrom))
            : [];
        } else {
          drafts = safeParse('sws_schedule_drafts', []);
          approvedSchedulePlan.value = safeParse('sws_approved_schedule_plan', null);
          approvedSchedulePlanHistory.value = safeParse('sws_approved_schedule_plan_history', []);
        }
        scheduleDrafts.value = Array.isArray(drafts) ? drafts : [];
        scheduleDraftsReady.value = true;
        scheduleDraftMessage.value = '';
        if (scheduleRowsReady.value && !scheduleEditMode.value) initSchedule();
      } catch (error) {
        scheduleDraftMessage.value = 'โหลด Draft ไม่สำเร็จ ตรวจการเชื่อมต่อและสิทธิ์ Admin แล้วลองใหม่';
        console.error('loadScheduleDrafts', error);
      } finally { scheduleDraftBusy.value = false; }
    }

    async function persistScheduleDrafts(nextDrafts) {
      const normalized = (nextDrafts || []).slice(0, 30);
      if (CLOUD_ENABLED) {
        await fbDb.collection('settings').doc('schedule_drafts').set({
          drafts: plain(normalized), updatedAt: new Date().toISOString(),
          updatedBy: currentUser.value?.name || currentUser.value?.username || 'Admin',
          approvedPlan: plain(approvedSchedulePlan.value),
          approvedPlans: plain([...approvedSchedulePlanHistory.value, ...(approvedSchedulePlan.value ? [approvedSchedulePlan.value] : [])])
        });
      } else {
        localStorage.setItem('sws_schedule_drafts', JSON.stringify(normalized));
        localStorage.setItem('sws_approved_schedule_plan', JSON.stringify(approvedSchedulePlan.value));
        localStorage.setItem('sws_approved_schedule_plan_history', JSON.stringify(approvedSchedulePlanHistory.value));
      }
      scheduleDrafts.value = normalized;
    }

    function installApprovedSchedulePlan(nextPlan) {
      const allPlans = [...approvedSchedulePlanHistory.value, ...(approvedSchedulePlan.value ? [approvedSchedulePlan.value] : [])]
        .filter(plan => plan && (plan.draftId !== nextPlan.draftId || plan.effectiveFrom !== nextPlan.effectiveFrom));
      const [year, month, day] = String(nextPlan.effectiveFrom).split('-').map(Number);
      const dayBeforeStart = fmtDate(new Date(year, month - 1, day - 1));
      approvedSchedulePlanHistory.value = allPlans
        .map(plan => plan.effectiveFrom < nextPlan.effectiveFrom && (!plan.effectiveTo || plan.effectiveTo >= nextPlan.effectiveFrom)
          ? { ...plan, effectiveTo: dayBeforeStart }
          : plan)
        .filter(plan => !plan.effectiveTo || plan.effectiveTo >= plan.effectiveFrom);
      approvedSchedulePlan.value = nextPlan;
    }

    async function saveCurrentScheduleAsDraft() {
      if (!isAdmin.value || !scheduleDraftName.value.trim()) { alert('กรุณาระบุชื่อ Draft'); return; }
      if (!scheduleRowsReady.value || !adminEditDays.value.length) { alert('กำลังโหลดตาราง กรุณารอสักครู่'); return; }
      const rows = (adminEditGridRows.value || []).map(row => ({
        no: Number(row.no), position: row.position || '', code: row.code || '', name: row.name || '',
        shifts: adminEditDays.value.map(day => ({ date: day.dateString, shift: adminEditDisplayShift(row, day.dateString) || '-' }))
      }));
      if (!rows.length) { alert('ไม่พบข้อมูลตารางสำหรับบันทึก Draft'); return; }
      const draft = {
        id: `draft-${Date.now()}`, name: scheduleDraftName.value.trim(),
        startDate: adminEditStartDate.value, endDate: adminEditEndDate.value,
        source: 'active-schedule-snapshot', savedAt: new Date().toISOString(), rows
      };
      try {
        await persistScheduleDrafts([draft, ...scheduleDrafts.value.filter(item => item.name !== draft.name)]);
        scheduleDraftMessage.value = `บันทึก “${draft.name}” แล้ว · ตารางใช้งานจริงไม่เปลี่ยน`;
      } catch (error) { scheduleDraftMessage.value = 'บันทึก Draft ไม่สำเร็จ กรุณาตรวจการเชื่อมต่อ'; console.error('saveCurrentScheduleAsDraft', error); }
    }

    function parseScheduleCsv(text) {
      const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/).filter(line => line.trim());
      const sourceText = lines.slice(0, 4).join(' ');
      const rangeStartMatch = sourceText.match(/(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
      const rangeYear = rangeStartMatch ? Number(rangeStartMatch[3]) : null;
      const rangeMonth = rangeStartMatch ? Number(rangeStartMatch[2]) : null;
      const parseLine = line => {
        const cells = []; let value = '', quoted = false;
        for (let i = 0; i < line.length; i++) {
          const ch = line[i];
          if (ch === '"' && quoted && line[i + 1] === '"') { value += '"'; i++; }
          else if (ch === '"') quoted = !quoted;
          else if (ch === ',' && !quoted) { cells.push(value); value = ''; }
          else value += ch;
        }
        cells.push(value); return cells;
      };
      const parsed = lines.map(parseLine);
      const headerIndex = parsed.findIndex(row => row[0]?.trim().toLowerCase() === 'no.' && /ตำแหน่ง/.test(row[1] || ''));
      if (headerIndex < 0) throw new Error('ไม่พบหัวตาราง No.,ตำแหน่ง,รหัส,ชื่อ-สกุล');
      const headers = parsed[headerIndex];
      const thaiMonths = { 'มค':1, 'มกราคม':1, 'กพ':2, 'กุมภาพันธ์':2, 'มีค':3, 'มีนาคม':3, 'เมย':4, 'เมษายน':4, 'พค':5, 'พฤษภาคม':5, 'มิย':6, 'มิถุนายน':6, 'กค':7, 'กรกฎาคม':7, 'สค':8, 'สิงหาคม':8, 'กย':9, 'กันยายน':9, 'ตค':10, 'ตุลาคม':10, 'พย':11, 'พฤศจิกายน':11, 'ธค':12, 'ธันวาคม':12 };
      const dateHeaders = headers.slice(4).map(value => {
        const m = String(value || '').trim().match(/^(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2,4}))?$/);
        if (m) return { day: Number(m[1]), month: Number(m[2]), year: m[3] ? Number(m[3].length === 2 ? `20${m[3]}` : m[3]) : null };
        const thai = String(value || '').trim().match(/^(\d{1,2})[-/]([^\s]+)$/);
        if (!thai) return null;
        const month = thaiMonths[thai[2].replace(/\./g, '').toLowerCase()];
        return month ? { day: Number(thai[1]), month, year: null } : null;
      });
      const validDateHeaders = dateHeaders.filter(Boolean);
      if (!validDateHeaders.length) throw new Error('อ่านวันที่จากหัวคอลัมน์ไม่ได้ ต้องมีวันที่แบบ 23/1 หรือ 23-ม.ค.');
      const rows = parsed.slice(headerIndex + 1).filter(row => /^\d+$/.test(String(row[0] || '').trim()) && row.length >= 5).map(row => ({
        no: Number(row[0]), position: String(row[1] || '').trim(), code: String(row[2] || '').trim(),
        name: String(row[3] || '').trim(), rawShifts: row.slice(4, 4 + dateHeaders.length).map(value => String(value || '').trim().toUpperCase())
      }));
      if (!rows.length || !dateHeaders.length) throw new Error('ไม่พบแถวพนักงานหรือคอลัมน์วันที่');
      let rollingYear = rangeYear || parseDate(adminEditStartDate.value).getFullYear();
      let previousMonth = rangeMonth || validDateHeaders[0].month;
      const datedHeaders = dateHeaders.map((item, index) => {
        if (!item) return null;
        if (item.year) rollingYear = item.year;
        else if (index > 0 && item.month < previousMonth) rollingYear++;
        else if (index === 0 && rangeMonth && item.month < rangeMonth) rollingYear++;
        previousMonth = item.month;
        const year = item.year || rollingYear;
        return `${year}-${String(item.month).padStart(2,'0')}-${String(item.day).padStart(2,'0')}`;
      });
      const result = rows.map(row => ({
        no: row.no, position: row.position, code: row.code, name: row.name,
        shifts: row.rawShifts.map((shift, index) => ({ date: datedHeaders[index], shift: shift || '-' })).filter(item => item.date)
      }));
      if (result.some(row => row.shifts.length !== validDateHeaders.length)) throw new Error('จำนวนวันที่ในแถวไม่ตรงกับหัวตาราง');
      return result;
    }

    async function importScheduleDraftCsv(event) {
      const file = event?.target?.files?.[0];
      if (!file || !isAdmin.value) return;
      if (!scheduleDraftImportName.value.trim()) { alert('กรุณาระบุชื่อ Draft'); event.target.value = ''; return; }
      try {
        const rows = parseScheduleCsv(await file.text());
        const dates = [...new Set(rows.flatMap(row => row.shifts.map(item => item.date)))].sort();
        const dateSerial = value => { const [y, m, d] = value.split('-').map(Number); return Math.floor(Date.UTC(y, m - 1, d) / 86400000); };
        const hasFourWeekPattern = dates.length >= 28 && dateSerial(dates[27]) - dateSerial(dates[0]) === 27;
        const draft = {
          id: `draft-${Date.now()}`, name: scheduleDraftImportName.value.trim(),
          startDate: dates[0], endDate: dates.at(-1), source: file.name,
          // Imported roster files are reusable 4-week patterns when they contain
          // at least 28 calendar days. A later payroll cycle can then reuse this
          // saved draft without uploading a new CSV each month.
          repeatDays: hasFourWeekPattern ? 28 : null,
          savedAt: new Date().toISOString(), rows
        };
        await persistScheduleDrafts([draft, ...scheduleDrafts.value.filter(item => item.name !== draft.name)]);
        scheduleDraftMessage.value = `นำเข้า “${draft.name}” แล้ว ${rows.length} แถว · ข้อมูลใช้งานจริงไม่เปลี่ยน`;
      } catch (error) {
        scheduleDraftMessage.value = `นำเข้า CSV ไม่สำเร็จ: ${error.message || 'รูปแบบไฟล์ไม่ตรง'}`;
      } finally { event.target.value = ''; }
    }

    async function removeScheduleDraft(draft) {
      if (!isAdmin.value || !draft || !confirm(`ลบ Draft “${draft.name}” ออกจากคลัง?`)) return;
      try {
        await persistScheduleDrafts(scheduleDrafts.value.filter(item => item.id !== draft.id));
        scheduleDraftMessage.value = `ลบ “${draft.name}” แล้ว`;
      } catch (error) { scheduleDraftMessage.value = 'ลบ Draft ไม่สำเร็จ'; console.error('removeScheduleDraft', error); }
    }

    function toggleScheduleDraft(draft) {
      expandedScheduleDraftId.value = expandedScheduleDraftId.value === draft.id ? '' : draft.id;
    }

    function scheduleDraftShiftTotal(draft, date, shift) {
      return (draft?.rows || []).reduce((total, row) => total + (row.shifts || []).filter(item => item.date === date && item.shift === shift).length, 0);
    }

    function scheduleDraftRepeatDays(draft) {
      const saved = Number(draft?.repeatDays);
      // Snapshot drafts are archival copies and must stay date-bound.
      if (draft?.source === 'active-schedule-snapshot') return 0;
      const dates = [...new Set((draft?.rows || []).flatMap(row => (row.shifts || []).map(item => item.date).filter(Boolean)))].sort();
      const serial = value => { const [y, m, d] = value.split('-').map(Number); return Math.floor(Date.UTC(y, m - 1, d) / 86400000); };
      const repeatDays = Number.isInteger(saved) && saved >= 7 ? saved : (dates.length >= 28 && serial(dates[27]) - serial(dates[0]) === 27 ? 28 : 0);
      if (!repeatDays || !draft?.startDate || dates.length < repeatDays || serial(dates[repeatDays - 1]) - serial(dates[0]) !== repeatDays - 1) return 0;

      // A reusable 4-week pattern must have the same planned D/N headcount on
      // each occurrence of a weekday. This rejects transition CSVs that mix
      // the old 19-person roster with the new 18-person roster.
      const weekdayCounts = new Map();
      for (const date of dates.slice(0, repeatDays)) {
        const [y, m, d] = date.split('-').map(Number);
        const weekday = new Date(y, m - 1, d).getDay();
        let dayCount = 0, nightCount = 0;
        for (const row of draft.rows || []) {
          // Fireman leave rotation is owned by the Master engine, not the
          // reusable 4-week roster template.
          if (/fire\s*man/i.test(String(row.position || ''))) continue;
          const shift = String((row.shifts || []).find(item => item.date === date)?.shift || '').toUpperCase();
          if (shift === 'D' || shift === 'PH') dayCount++;
          if (shift === 'N') nightCount++;
        }
        const counts = `${dayCount}/${nightCount}`;
        if (weekdayCounts.has(weekday) && weekdayCounts.get(weekday) !== counts) return 0;
        weekdayCounts.set(weekday, counts);
      }
      return repeatDays;
    }

    function scheduleDraftEffectiveFrom(draft) {
      const requestedDate = scheduleDraftEffectiveDate.value;
      const repeatDays = scheduleDraftRepeatDays(draft);
      return repeatDays && draft?.startDate && requestedDate < draft.startDate ? draft.startDate : requestedDate;
    }

    function scheduleDraftCanPrepare(draft) {
      const date = scheduleDraftEffectiveFrom(draft);
      if (!date || !draft) return false;
      return scheduleDraftRepeatDays(draft) > 0 || (date >= draft.startDate && date <= draft.endDate);
    }

    function scheduleDraftShiftForDate(row, date, draft, repeatDays) {
      if (!repeatDays) return (row.shifts || []).find(item => item.date === date)?.shift || '';
      const [sy, sm, sd] = String(draft.startDate).split('-').map(Number);
      const [ty, tm, td] = String(date).split('-').map(Number);
      const offset = Math.floor((Date.UTC(ty, tm - 1, td) - Date.UTC(sy, sm - 1, sd)) / 86400000);
      const sourceDate = fmtDate(new Date(sy, sm - 1, sd + ((offset % repeatDays + repeatDays) % repeatDays)));
      return (row.shifts || []).find(item => item.date === sourceDate)?.shift || '';
    }

    function applyApprovedRecurringDraft(rows, cycle) {
      const plans = [...approvedSchedulePlanHistory.value, ...(approvedSchedulePlan.value ? [approvedSchedulePlan.value] : [])]
        .filter(plan => plan?.status === 'APPROVED' && Array.isArray(plan.rows) && [0, 28].includes(Number(plan.repeatDays)));
      if (!Array.isArray(rows) || !cycle || !plans.length) return rows;
      const hasEmployeeCode = value => {
        const code = String(value || '').trim();
        return !!code && !/^[-–—]+$/.test(code);
      };
      const cycleDays = getCycleDays(cycle);
      const positionKey = value => String(value || '').trim()
        .replace(/\s*\([^)]*\)/g, '')
        .replace(/\s+/g, ' ')
        .toLowerCase();
      for (const plan of plans) {
      const repeatDays = Number(plan.repeatDays);
      const matchedTargets = new Set();
      const patternRows = new Map(plan.rows.map(row => [String(row.code || '').trim(), row]).filter(([code]) => hasEmployeeCode(code)));
      const patternRowsByNo = new Map(plan.rows.map(row => [Number(row.no), row]).filter(([no]) => Number.isFinite(no)));
      if (!patternRows.size && !patternRowsByNo.size) continue;
      const matchVacantPatternRow = (target, date) => {
        const person = rowOnDate(target, date);
        const targetPosition = positionKey(person?.position || target.position);
        if (!targetPosition) return null;
        const direct = patternRowsByNo.get(Number(target.no));
        if (direct && !hasEmployeeCode(direct.code)
          && positionKey(direct.position) === targetPosition) return direct;

        // The relief pool is a unique semantic row; its display No. may shift
        // after a vacancy is removed. Other vacant positions must never reuse
        // a single same-position Draft row across multiple live rows.
        const isReliefTarget = !!target.isReliefPool || /spare\s*relief\s*pool/i.test(String(person?.position || target.position || ''));
        if (isReliefTarget) {
          const poolPatterns = plan.rows.filter(row => /spare\s*relief\s*pool/i.test(String(row.position || ''))
            || /^SPARE-RELIEF$/i.test(String(row.code || '').trim()));
          if (poolPatterns.length === 1) return poolPatterns[0];
        }

        // When a vacancy/reduced slot was moved to another display No. in the
        // Draft, match it by its unchanged pre-transition shift signature.
        // D/N/H before effectiveFrom are historical identity clues; blank
        // shifts after effectiveFrom are the change to apply, not identity.
        const priorDays = cycleDays.map((day, index) => ({ day, index }))
          .filter(({ day }) => day.dateString >= plan.patternStartDate && day.dateString < plan.effectiveFrom);
        const candidates = plan.rows.filter(row => !hasEmployeeCode(row.code)
          && positionKey(row.position) === targetPosition);
        const scored = candidates.map(row => {
          let compared = 0;
          let matches = 0;
          for (const { day, index } of priorDays) {
            const expected = String(scheduleDraftShiftForDate(row, day.dateString, { startDate: plan.patternStartDate }, 0) || '').toUpperCase();
            const actual = String(target.shifts?.[index] || '').toUpperCase();
            if (!['D', 'N', 'H', 'PH', 'L'].includes(expected) || !['D', 'N', 'H', 'PH', 'L'].includes(actual)) continue;
            compared++;
            if (expected === actual) matches++;
          }
          return { row, compared, matches };
        }).filter(item => item.compared >= 3 && item.matches === item.compared);
        if (!scored.length) return null;
        const maxCompared = Math.max(...scored.map(item => item.compared));
        const best = scored.filter(item => item.compared === maxCompared);
        return best.length === 1 ? best[0].row : null;
      };
      for (const target of rows) {
        // Fireman rest rotation is owned by the Master engine. The relief-pool
        // row follows its explicit Draft pattern and contributes planned
        // coverage when it carries a D/N shift; actual attendance is still
        // credited only when a spare arrival is recorded.
        if (/spare\s*relief\s*pool/i.test(String(target.position || ''))) {
          // Keep matching by the stable relief-pool code / No.40 row.
        } else if (/fire\s*man/i.test(String(target.position || ''))) continue;
        for (let index = 0; index < cycleDays.length; index++) {
          const date = cycleDays[index].dateString;
          if (date < plan.effectiveFrom || (plan.effectiveTo && date > plan.effectiveTo)) continue;
          const person = rowOnDate(target, date);
          const rawCode = String(person?.code || target.code || '').trim();
          const code = hasEmployeeCode(rawCode) ? rawCode : '';
          let patternRow = patternRows.get(code);
          // The app keeps SPARE-RELIEF as a stable internal code, while CSVs
          // commonly export No.40 with a dash. Let that dedicated row match
          // its same-No./same-position Draft row even though the target has
          // an internal code.
          const isReliefPool = !!target.isReliefPool || /spare\s*relief\s*pool/i.test(String(target.position || ''));
          if (!patternRow && (!code || isReliefPool)) patternRow = matchVacantPatternRow(target, date);
          if (!patternRow) continue;
          matchedTargets.add(target);
          const shift = String(scheduleDraftShiftForDate(patternRow, date, { startDate: plan.patternStartDate }, repeatDays) || '').toUpperCase();
          if (['D', 'N', 'H', 'PH', 'L'].includes(shift)) {
            target.shifts[index] = shift;
          } else {
            // Empty cells are explicit no-duty days in both transition and
            // recurring Drafts. Clear the old Master shift after a row has
            // been matched, instead of leaving a stale shift behind.
            target.shifts[index] = '';
          }
        }
      }
      // A recurring Draft defines the active set of vacant slots. Once a
      // complete payroll cycle starts on/after its effective date, omit
      // unmatched code-less slots that the Draft removed. Keep named people
      // and the stable relief-pool row intact.
      if (repeatDays === 28 && cycleDays[0]?.dateString >= plan.effectiveFrom) {
        rows = rows.filter(target => {
          if (matchedTargets.has(target) || /fire\s*man|spare\s*relief\s*pool/i.test(String(target.position || '')) || target.isReliefPool) return true;
          const person = rowOnDate(target, cycleDays[0].dateString);
          const code = person?.code || target.code;
          if (hasEmployeeCode(code)) return true;
          // This transition removes one Guard vacancy. Preserve other
          // code-less service rows, especially the Reception vacancy that
          // remains part of the roster even when its row number moved.
          const vacantPosition = String(person?.position || target.position || '')
            .replace(/\s*\([^)]*\)/g, '').trim().toLowerCase();
          return vacantPosition !== 'guard';
        });
      }
      }
      return rows;
    }

    function approvedDraftHeadcount(date, shiftType) {
      const plan = [...approvedSchedulePlanHistory.value, ...(approvedSchedulePlan.value ? [approvedSchedulePlan.value] : [])]
        .filter(item => item?.status === 'APPROVED' && item.effectiveFrom <= date && (!item.effectiveTo || date <= item.effectiveTo))
        .sort((a, b) => String(b.effectiveFrom).localeCompare(String(a.effectiveFrom)))[0];
      const repeatDays = Number(plan?.repeatDays);
      if (plan?.status !== 'APPROVED' || !Array.isArray(plan.rows) || ![0, 28].includes(repeatDays) || !date || date < plan.effectiveFrom || (plan.effectiveTo && date > plan.effectiveTo)) return null;
      let sourceDate = date;
      if (repeatDays) {
        const [sy, sm, sd] = String(plan.patternStartDate).split('-').map(Number);
        const [ty, tm, td] = String(date).split('-').map(Number);
        const offset = Math.floor((Date.UTC(ty, tm - 1, td) - Date.UTC(sy, sm - 1, sd)) / 86400000);
        sourceDate = fmtDate(new Date(sy, sm - 1, sd + ((offset % repeatDays + repeatDays) % repeatDays)));
      }
      return plan.rows.reduce((total, row) => {
        // No.40 is a planned relief-pool duty. Count its scheduled D/N as
        // planned coverage; actual coverage is still credited only when a
        // spare arrival is recorded by getDailyActual().
        const firemanMatch = String(row.position || '').match(/fire\s*man\s*([1-4])?/i);
        let shift;
        if (firemanMatch) {
          const firemanIndex = firemanMatch[1] ? Number(firemanMatch[1]) : Number(row.no) - 1;
          shift = String(getPatternShift(firemanIndex, parseDate(date)) || '').toUpperCase();
        } else {
          shift = String((row.shifts || []).find(item => item.date === sourceDate)?.shift || '').toUpperCase();
        }
        return total + (shiftType === 'D' ? (shift === 'D' || shift === 'PH' ? 1 : 0) : (shift === 'N' ? 1 : 0));
      }, 0);
    }

    async function approveScheduleDraftForDateRange(draft) {
      if (!isAdmin.value || !draft?.rows?.length || scheduleEditMode.value) return;
      if (scheduleDraftRepeatDays(draft) > 0) { alert('Draft นี้เป็นแพตเทิร์น 28 วัน กรุณาใช้ปุ่มอนุมัติใช้ทุกรอบ'); return; }
      const effectiveFrom = scheduleDraftEffectiveFrom(draft);
      scheduleDraftEffectiveDate.value = effectiveFrom;
      const requestedEnd = !scheduleDraftContinuous.value && scheduleDraftUseUntilDate.value ? scheduleDraftUseUntilDate.value : draft.endDate;
      const effectiveTo = requestedEnd > draft.endDate ? draft.endDate : requestedEnd;
      if (!effectiveFrom || effectiveFrom < draft.startDate || effectiveFrom > effectiveTo) {
        alert('วันเริ่มใช้ต้องอยู่ในช่วงไฟล์ Draft และไม่อยู่หลังวันสิ้นสุด'); return;
      }
      const confirmed = confirm(`อนุมัติ “${draft.name}” ให้มีผลเฉพาะ ${formatDisplayDate(effectiveFrom)} ถึง ${formatDisplayDate(effectiveTo)} หรือไม่?\n\nระบบจะใช้กะและยอดจำนวนคนตามวันที่ในไฟล์กับทุกหน้าที่แสดงตารางเวร โดย Fireman ยังคงใช้สูตรหมุนวันหยุดจาก Master`);
      if (!confirmed) return;
      const previousPlan = approvedSchedulePlan.value;
      const previousHistory = approvedSchedulePlanHistory.value;
      installApprovedSchedulePlan({
        status: 'APPROVED', draftId: draft.id, name: draft.name,
        effectiveFrom, effectiveTo, patternStartDate: draft.startDate,
        repeatDays: 0, rows: plain(draft.rows),
        approvedBy: currentUser.value?.name || currentUser.value?.username || 'Admin',
        approvedAt: new Date().toISOString()
      });
      try {
        await persistScheduleDrafts(scheduleDrafts.value);
        initSchedule();
        scheduleDraftMessage.value = `อนุมัติ “${draft.name}” แล้ว · ใช้ตามวันที่ ${formatDisplayDate(effectiveFrom)} ถึง ${formatDisplayDate(effectiveTo)} · ตารางและยอดตามสัญญาจะอ่านจาก Draft`;
      } catch (error) {
        approvedSchedulePlan.value = previousPlan;
        approvedSchedulePlanHistory.value = previousHistory;
        scheduleDraftMessage.value = 'อนุมัติ Draft ช่วงวันที่ไม่สำเร็จ กรุณาตรวจการเชื่อมต่อ';
        console.error('approveScheduleDraftForDateRange', error);
      }
    }

    function scheduleDraftGddlViolations(draft, effectiveFrom) {
      if (!scheduleRowsReady.value) return [{ name: 'ตารางรอบก่อนหน้า', reason: 'ยังโหลดตารางปัจจุบันไม่ครบ จึงตรวจความต่อเนื่องก่อนวันเริ่มไม่ได้' }];
      const start = parseDate(effectiveFrom);
      const monday = new Date(start);
      monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
      const startDate = fmtDate(monday);
      const violations = [];
      const seenCodes = new Set();
      const draftRows = (draft.rows || []).filter(row => {
        const code = String(row.code || '').trim();
        if (!code || /^[-–—]+$/.test(code) || Number(row.no) === 40
          || /spare\s*relief\s*pool|fire\s*man/i.test(String(row.position || ''))
          || seenCodes.has(code)) return false;
        seenCodes.add(code);
        return true;
      });
      // Fireman shifts are intentionally supplied by the Master rotation,
      // so validate that generated rotation rather than the CSV cells.
      const masterFiremen = scheduleData.value.filter(row => Number(row.no) >= 2 && Number(row.no) <= 5
        && /fire\s*man/i.test(String(row.position || '')) && String(row.code || '').trim())
        .map(row => ({ ...row, masterFireman: true }));
      masterFiremen.forEach(row => {
        const code = String(row.code || '').trim();
        if (!seenCodes.has(code)) { seenCodes.add(code); draftRows.push(row); }
      });
      for (const draftRow of draftRows) {
        const code = String(draftRow.code || '').trim();
        const workedDates = [];
        const weekStats = new Map();
        let missingPriorDate = false;
        for (let dayOffset = 0; dayOffset < 56; dayOffset++) {
          const date = new Date(monday);
          date.setDate(date.getDate() + dayOffset);
          const dateString = fmtDate(date);
          let shift = '';
          if (dateString < effectiveFrom) {
            const priorContext = getCycleContext(cycleIdForDate(date));
            const index = priorContext
              ? utcDayNum(date.getFullYear(), date.getMonth(), date.getDate()) - priorContext.startDayNum
              : -1;
            const priorRow = !priorContext || index < 0 || index >= priorContext.rows.length
              ? null
              : priorContext.rows.find(row => {
              const person = rowOnDate(row, dateString);
              return !person?.isSpare && String(person?.code || '').trim() === code;
            });
            if (!priorContext || index < 0 || !priorRow) missingPriorDate = true;
            else shift = String(getEffectiveShift(priorRow, index, dateString) || '').toUpperCase();
          } else {
            shift = String(draftRow.masterFireman
              ? getPatternShift(Number(draftRow.no) - 1, date)
              : scheduleDraftShiftForDate(draftRow, dateString, { startDate: draft.startDate }, 28) || '').toUpperCase();
          }
          const hours = gddlShiftHours(draftRow.position, shift);
          const weekStart = new Date(date);
          weekStart.setDate(weekStart.getDate() - ((weekStart.getDay() + 6) % 7));
          const key = fmtDate(weekStart);
          const stats = weekStats.get(key) || { days: 0, hours: 0 };
          if (hours > 0) { stats.days++; stats.hours += hours; workedDates.push(dateString); }
          weekStats.set(key, stats);
        }
        if (missingPriorDate) {
          violations.push({ name: draftRow.name || code, reason: 'ไม่พบตารางเดิมครบช่วงก่อนวันเริ่ม จึงยืนยันความต่อเนื่อง GDDL ไม่ได้' });
          continue;
        }
        const overWeeks = [...weekStats.entries()].filter(([, stats]) => stats.days > GDDL_MAX_WEEK_DAYS || stats.hours > GDDL_MAX_WEEK_HOURS);
        let run = 0, maxRun = 0, previous = null;
        for (const dateString of workedDates) {
          const date = parseDate(dateString);
          run = previous && date.getTime() - previous.getTime() === 86400000 ? run + 1 : 1;
          maxRun = Math.max(maxRun, run);
          previous = date;
        }
        if (overWeeks.length || maxRun >= 7) {
          const details = overWeeks.map(([week, stats]) => `${formatDisplayDate(week)}: ${stats.days} วัน/${stats.hours} ชม.`);
          if (maxRun >= 7) details.push(`ทำงานต่อเนื่อง ${maxRun} วัน`);
          violations.push({ name: draftRow.name || code, reason: details.join(' · ') });
        }
      }
      return violations;
    }

    async function approveScheduleDraftForOngoingUse(draft) {
      if (!isAdmin.value || !draft?.rows?.length || scheduleEditMode.value) return;
      const repeatDays = scheduleDraftRepeatDays(draft);
      if (repeatDays !== 28) {
        alert('Draft นี้ยังอนุมัติใช้ต่อเนื่องไม่ได้ ต้องเป็นแพตเทิร์น 28 วันต่อเนื่องและยอดกะ D/N ของแต่ละวันในสัปดาห์ต้องคงที่');
        return;
      }
      const effectiveFrom = scheduleDraftEffectiveFrom(draft);
      scheduleDraftEffectiveDate.value = effectiveFrom;
      const effectiveTo = scheduleDraftContinuous.value ? '' : scheduleDraftUseUntilDate.value;
      if (!effectiveFrom || (!scheduleDraftContinuous.value && (!effectiveTo || effectiveTo < effectiveFrom))) {
        alert('กรุณากำหนดวันเริ่มใช้ และวันสิ้นสุดที่ไม่ก่อนวันเริ่ม');
        return;
      }
      const boundaryStart = parseDate(effectiveFrom);
      boundaryStart.setDate(boundaryStart.getDate() - ((boundaryStart.getDay() + 6) % 7));
      const priorDays = [];
      for (const day = new Date(boundaryStart); day < parseDate(effectiveFrom); day.setDate(day.getDate() + 1)) {
        priorDays.push({ date: new Date(day) });
      }
      if (priorDays.length && !await loadCyclesForDays(priorDays)) {
        alert('โหลดตารางรอบก่อนหน้าสำหรับตรวจ GDDL ไม่ครบ กรุณารอสักครู่แล้วลองอีกครั้ง');
        return;
      }
      const gddlViolations = scheduleDraftGddlViolations(draft, effectiveFrom);
      if (gddlViolations.length) {
        alert('ยังอนุมัติ Draft ต่อเนื่องไม่ได้ เพราะตรวจพบปัญหา GDDL หรือข้อมูลตารางก่อนวันเริ่มไม่ครบ:\n'
          + gddlViolations.slice(0, 10).map(item => `${item.name}: ${item.reason}`).join('\n'));
        return;
      }
      const confirmed = confirm(`อนุมัติ “${draft.name}” เป็นตารางแม่แบบ ${scheduleDraftContinuous.value ? 'แบบใช้ต่อเนื่องไม่กำหนดวันสิ้นสุด' : `ตั้งแต่ ${formatDisplayDate(effectiveFrom)} ถึง ${formatDisplayDate(effectiveTo)}`}?\n\nระบบจะใช้แพตเทิร์น 28 วันนี้กับทุกรอบที่อยู่ในช่วงดังกล่าวโดยอัตโนมัติ ไม่ต้องยืนยันซ้ำรายเดือน`);
      if (!confirmed) return;
      const previousPlan = approvedSchedulePlan.value;
      const previousHistory = approvedSchedulePlanHistory.value;
      installApprovedSchedulePlan({
        status: 'APPROVED', draftId: draft.id, name: draft.name,
        effectiveFrom, effectiveTo, patternStartDate: draft.startDate,
        repeatDays, rows: plain(draft.rows),
        approvedBy: currentUser.value?.name || currentUser.value?.username || 'Admin',
        approvedAt: new Date().toISOString()
      });
      try {
        await persistScheduleDrafts(scheduleDrafts.value);
        initSchedule();
        scheduleDraftMessage.value = `อนุมัติ “${draft.name}” แล้ว · เริ่ม ${formatDisplayDate(effectiveFrom)} · ${effectiveTo ? `ถึง ${formatDisplayDate(effectiveTo)}` : 'ใช้ต่อเนื่องไม่มีกำหนด'}`;
      } catch (error) {
        approvedSchedulePlan.value = previousPlan;
        approvedSchedulePlanHistory.value = previousHistory;
        scheduleDraftMessage.value = 'อนุมัติ Draft ไม่สำเร็จ กรุณาตรวจการเชื่อมต่อและลองอีกครั้ง';
        console.error('approveScheduleDraftForOngoingUse', error);
      }
    }

    async function stopApprovedSchedulePlan() {
      if (!isAdmin.value || !approvedSchedulePlan.value || scheduleEditMode.value) return;
      if (!confirm(`หยุดใช้ Draft “${approvedSchedulePlan.value.name || ''}” ตั้งแต่วันนี้เป็นต้นไปหรือไม่? วันที่ก่อนหน้านี้จะคงเดิม`)) return;
      const previousPlan = approvedSchedulePlan.value;
      const yesterday = new Date(); yesterday.setDate(yesterday.getDate() - 1);
      const stopThrough = fmtDate(yesterday);
      approvedSchedulePlan.value = stopThrough < previousPlan.effectiveFrom
        ? null
        : { ...previousPlan, effectiveTo: stopThrough, stoppedAt: new Date().toISOString() };
      try {
        await persistScheduleDrafts(scheduleDrafts.value);
        initSchedule();
        scheduleDraftMessage.value = 'หยุดแผน Draft แล้ว · ตารางหลังวันที่หยุดจะกลับไปใช้แพตเทิร์น Master';
      } catch (error) {
        approvedSchedulePlan.value = previousPlan;
        scheduleDraftMessage.value = 'หยุดใช้ Draft ไม่สำเร็จ กรุณาตรวจการเชื่อมต่อ';
        console.error('stopApprovedSchedulePlan', error);
      }
    }

    async function prepareScheduleFromDraft(draft) {
      if (!isAdmin.value || !draft?.rows?.length) return;
      if (scheduleEditMode.value) { alert('กรุณาบันทึกหรือยกเลิกโหมดแก้ไขปัจจุบันก่อน'); return; }
      const effectiveDate = scheduleDraftEffectiveFrom(draft);
      scheduleDraftEffectiveDate.value = effectiveDate;
      const repeatDays = scheduleDraftRepeatDays(draft);
      if (!effectiveDate || (!repeatDays && (effectiveDate < draft.startDate || effectiveDate > draft.endDate))) {
        alert('Draft นี้มีช่วงเปลี่ยนแพตเทิร์นหรือจำนวนคน จึงยังใช้วนข้ามช่วงวันที่ไม่ได้ กรุณาใช้ไฟล์แพตเทิร์น 28 วันที่จำนวนคนคงที่ หรือเลือกวันภายในช่วงไฟล์'); return;
      }
      const draftCodes = [...new Set(draft.rows.map(row => String(row.code || '').trim()).filter(code => code && code !== '-'))];
      if (!draftCodes.length) { alert('Draft นี้ไม่มีรหัสพนักงานสำหรับจับคู่'); return; }
      const targetCycleId = cycleIdForDate(parseDate(effectiveDate));
      const targetCycleIndex = payrollCycles.value.findIndex(cycle => cycle.id === targetCycleId);
      if (targetCycleIndex < 0) { alert('ไม่พบรอบตารางที่ครอบคลุมวันที่เริ่มใช้ Draft'); return; }
      const targetCycle = payrollCycles.value[targetCycleIndex];
      const targetEndDate = fmtDate(new Date(targetCycle.endYear, targetCycle.endMonthNum - 1, 22));
      scheduleDraftStageSummary.value = '';
      scheduleDraftMessage.value = '';
      // เลือกรอบที่จะมีผลก่อน เพื่อให้ตัวแก้ไขใช้ชุดตำแหน่งของรอบนั้น
      if (selectedCycleIndex.value !== targetCycleIndex) {
        selectedCycleIndex.value = targetCycleIndex;
        await initSchedule();
      }
      adminEditStartDate.value = effectiveDate;
      adminEditEndDate.value = repeatDays ? targetEndDate : draft.endDate;
      const allDays = adminEditDays.value.map(day => ({ date: day.date }));
      if (!await loadCyclesForDays(allDays)) { alert('โหลดตารางช่วง Draft ไม่ครบ กรุณาลองใหม่'); return; }
      if (!gddlBoundaryLoaded.value) await loadGddlBoundaryCycles();
      await beginScheduleEdit();
      if (!scheduleEditMode.value) return;

      const conflicts = [], unmatched = [], planned = [];
      const hasEmployeeCode = value => {
        const normalized = String(value || '').trim();
        return !!normalized && !/^[-–—]+$/.test(normalized);
      };
      const datesToApply = adminEditDays.value.map(day => day.dateString).filter(date => date >= effectiveDate && date <= adminEditEndDate.value);
      for (const draftRow of draft.rows) {
        const code = String(draftRow.code || '').trim();
        if (Number(draftRow.no) === 40 || /fire\s*man/i.test(String(draftRow.position || ''))) continue;
        const isPoolDraftRow = /spare\s*relief\s*pool/i.test(String(draftRow.position || ''));
        const isCodeLessDraftRow = !hasEmployeeCode(code);
        const hasAnyScheduledShift = (draftRow.shifts || []).some(item => ['D','N','H','PH','L'].includes(String(item.shift || '').trim().toUpperCase()));
        if (isCodeLessDraftRow && !hasAnyScheduledShift && !isPoolDraftRow) continue;
        const draftPosition = String(draftRow.position || '').trim().replace(/\s+/g, ' ').toLowerCase();
        if ((!code || code === '-') && !draftPosition) continue;
        for (const date of datesToApply) {
          let shift = String(scheduleDraftShiftForDate(draftRow, date, draft, repeatDays) || '').trim().toUpperCase();
          if (shift === '-') shift = '';
          const label = code && code !== '-' ? code : `${draftRow.position || 'ตำแหน่งว่าง'} No.${draftRow.no}`;
          if (!['D','N','H','PH','L'].includes(shift) && !(isCodeLessDraftRow && !shift)) { unmatched.push(`${label} · ${formatDisplayDate(date)} (ไม่มีวันต้นแบบ)`); continue; }
          const cycleId = cycleIdForDate(parseDate(date));
          const rows = adminEditDraftRows.value[cycleId] || [];
          const matches = rows.filter(row => {
            const person = rowOnDate(row, date);
            if (!person) return false;
            const targetCode = String(person.code || row.code || '').trim();
            const isPoolTarget = !!row.isReliefPool || !!person.isReliefPool || /spare\s*relief\s*pool/i.test(String(person.position || row.position || '')) || /^SPARE-RELIEF$/i.test(targetCode);
            if (isPoolDraftRow) return isPoolTarget;
            if (Number(row.no) === 40 || isPoolTarget) return false;
            if (code && code !== '-') return !person.isSpare && !row.isSpare && targetCode === code;
            const targetPosition = String(person.position || row.position || '').trim().replace(/\s+/g, ' ').toLowerCase();
            return !hasEmployeeCode(targetCode) && Number(row.no) === Number(draftRow.no) && targetPosition === draftPosition;
          });
          if (isPoolDraftRow && matches.length !== 1) {
            (matches.length ? conflicts : unmatched).push(`${label} · ${formatDisplayDate(date)}`);
            continue;
          }
          if (isCodeLessDraftRow && !isPoolDraftRow && matches.length === 0) {
            // Vacant rows can move in a Draft. Match by position only when
            // there is one unambiguous live vacancy of that position.
            const samePositionVacancies = rows.filter(row => {
              const person = rowOnDate(row, date);
              if (!person || Number(row.no) === 40 || /spare\s*relief\s*pool/i.test(String(person.position || row.position || ''))) return false;
              const targetCode = String(person.code || row.code || '').trim();
              const targetPosition = String(person.position || row.position || '').trim().replace(/\s+/g, ' ').toLowerCase();
              return !hasEmployeeCode(targetCode) && targetPosition === draftPosition;
            });
            if (samePositionVacancies.length === 1) matches.push(samePositionVacancies[0]);
          }
          if (matches.length !== 1) { (matches.length ? conflicts : unmatched).push(`${label} · ${formatDisplayDate(date)}`); continue; }
          const cycle = payrollCycles.value.find(item => item.id === cycleId);
          if (!cycle) { unmatched.push(`${code} · ${formatDisplayDate(date)}`); continue; }
          const idx = utcDayNum(parseDate(date).getFullYear(), parseDate(date).getMonth(), parseDate(date).getDate()) - utcDayNum(cycle.startYear, cycle.startMonthNum - 1, 23);
          const row = matches[0];
          if (idx < 0 || idx >= row.shifts.length) { unmatched.push(`${code} · ${formatDisplayDate(date)}`); continue; }
          planned.push({ cycleId, row, idx, date, shift });
        }
      }
      if (conflicts.length || unmatched.length) {
        cancelScheduleEdits();
        alert(`หยุดเตรียม Draft ไว้ก่อน เพราะจับคู่รหัสพนักงานได้ไม่ครบ\nไม่พบ/จับคู่ซ้ำ ${unmatched.length + conflicts.length} รายการ\n${[...unmatched, ...conflicts].slice(0, 12).join('\n')}`);
        return;
      }
      let changed = 0;
      planned.forEach(item => {
        if (item.row.shifts[item.idx] !== item.shift) { item.row.shifts[item.idx] = item.shift; changed++; }
      });
      adminEditDraftRows.value = { ...adminEditDraftRows.value };
      scheduleEditDirty.value = scheduleEditHasChanges();
      scheduleDraftStageSummary.value = `เตรียม “${draft.name}” ตั้งแต่ ${formatDisplayDate(effectiveDate)} ถึง ${formatDisplayDate(adminEditEndDate.value)} แล้ว · ${repeatDays ? `วนแพตเทิร์น ${repeatDays} วัน` : 'ใช้ตามวันที่ในไฟล์'} · จับคู่ ${draftCodes.length} รหัส · เปลี่ยนกะ ${changed} ช่อง · ยังไม่บันทึกลงตารางจริง`;
      if (!changed) scheduleDraftMessage.value = 'ค่ากะในตารางจริงตรงกับ Draft อยู่แล้ว ไม่มีช่องเปลี่ยน';
    }

    function csvCell(v) {
      let t = v === null || v === undefined ? '' : String(v);
      // กัน Excel ตีความข้อความที่ขึ้นต้นด้วย = + - @ เป็นสูตร (ไม่แตะตัวเลขและเครื่องหมาย '-' เดี่ยวๆ)
      if (typeof v === 'string' && /^[=+\-@]/.test(t) && t !== '-' && !/^-?\d+(\.\d+)?$/.test(t)) t = "'" + t;
      return /[",\n\r]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t;
    }

    // สร้างไฟล์ CSV (เปิดใน Excel ได้ ภาษาไทยไม่เพี้ยนเพราะใส่ BOM ตอนดาวน์โหลด)
    function buildScheduleCsv() {
      const { days, rows, stats } = schedPrint.value;
      const lines = [];
      lines.push([`ตารางเวรรวม ${formatDisplayDate(schedStartDate.value)} ถึง ${formatDisplayDate(schedEndDate.value)}`]);
      lines.push(['No.', 'ตำแหน่ง', 'รหัส', 'ชื่อ-สกุล', ...days.map(d => `${d.dayNumber}/${d.monthNumber} ${d.dayName}`), 'D', 'N', 'PH', 'หยุด (H)', 'ลดจุด (R)', 'ลา (L)', 'รวมวันทำงาน']);
      rows.forEach(r => lines.push([r.displayNo, r.position, r.code || '-', r.name, ...r.shifts, r.d, r.n, r.ph, r.h, r.r, r.l, r.workDays]));
      lines.push([]);
      [['D', 'กะเช้า'], ['N', 'กะดึก']].forEach(([k, label]) => {
        lines.push(['', '', '', `${label}: ขอสแปร์`, ...stats.map(s => (s ? s[k].requested : ''))]);
        lines.push(['', '', '', `${label}: สแปร์ที่มา`, ...stats.map(s => (s ? s[k].arrived : ''))]);
        lines.push(['', '', '', `${label}: สถานะ`, ...stats.map(s => (s && s[k].status !== 'none' ? spareStatusText(s[k]).replace(/[✓⚠️⏳]/g, '').trim() : ''))]);
      });
      lines.push([]);
      lines.push(['ตารางสแปร์ที่เข้าปฏิบัติงาน']);
      lines.push(['No.', 'รหัส', 'ชื่อ-สกุล', ...days.map(d => `${d.dayNumber}/${d.monthNumber} ${d.dayName}`)]);
      schedSpareRoster.value.forEach(r => lines.push([r.no, r.code, r.name, ...r.shifts]));
      lines.push([]);
      lines.push(['รายการแจ้งลา (ขอสแปร์)']);
      lines.push(['วันที่', 'กะ', 'รหัส', 'ชื่อ-สกุล', 'ตำแหน่ง', 'เหตุผล', 'ผู้บันทึก', 'เวลาบันทึก', 'แก้ไขล่าสุด', 'แก้ไขโดย']);
      schedLeaveInRange.value.forEach(r => lines.push([formatDisplayDate(r.date), r.shift, r.guardCode || '-', r.guardName, r.position, r.reason, r.loggedBy, formatActionTimestamp(r.timestamp), formatActionTimestamp(r.updatedAt), r.updatedBy || '']));
      lines.push([]);
      lines.push(['สแปร์ที่มาปฏิบัติงาน']);
      lines.push(['วันที่', 'กะ', 'แทนจุด', 'รหัส', 'ชื่อ-สกุล', 'หมายเหตุ', 'ผู้บันทึก', 'เวลาบันทึก', 'แก้ไขล่าสุด', 'แก้ไขโดย']);
      schedSpareInRange.value.forEach(r => lines.push([formatDisplayDate(r.date), r.shift, r.positionText || '-', r.code || '-', r.name, r.note || '', r.loggedBy, formatActionTimestamp(r.timestamp), formatActionTimestamp(r.updatedAt || r.editedAt), r.updatedBy || r.editedBy || '']));
      lines.push([]);
      lines.push(['สรุปรายการลดจุดปฏิบัติงาน']);
      lines.push(['วันที่', 'กะ', 'Dailywork', 'ตำแหน่ง', 'ผู้ปฏิบัติงาน / สถานะ']);
      schedReductionsInRange.value.forEach(r => lines.push([formatDisplayDate(r.date), r.shift, r.code, r.position || '-', r.label]));
      lines.push([]);
      lines.push(['5. สรุปขาดจุด']);
      lines.push(['วันที่', 'กะ', 'No.', 'ตำแหน่ง', 'รายละเอียด', 'สถานะ']);
      schedShortagesInRange.value.forEach(r => lines.push([formatDisplayDate(r.date), r.shift, r.no, r.position, r.label, r.status]));
      lines.push([]);
      lines.push(['ลายเซ็น', 'Site Manager', 'Account Executive', 'Account Manager', 'Continental - Safety office']);
      lines.push(['ลงชื่อ', '________________', '________________', '________________', '________________']);
      lines.push(['วันที่', '', '', '', '']);
      return lines.map(l => l.map(csvCell).join(',')).join('\r\n');
    }

    function exportScheduleCsv() {
      if (!isAdmin.value) return;
      const blob = new Blob(['\ufeff' + buildScheduleCsv()], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = reportName('สรุปตารางเวรและสแปร์','รวม',schedStartDate.value,schedEndDate.value)+'.csv';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    function exportScheduleSectionCsv(section) {
      if (!isAdmin.value) return;
      const { days, rows, stats } = schedPrint.value;
      const dayHeads = days.map(d => `${d.dayNumber}/${d.monthNumber} ${d.dayName}`);
      const lines = [[`สรุปตารางเวรและสแปร์ · ${formatDisplayDate(schedStartDate.value)} ถึง ${formatDisplayDate(schedEndDate.value)}`]];
      if (section === 'regular') {
        lines.push(['1. ตารางเวรรวม และสรุปสแปร์รายวัน']);
        lines.push(['No.', 'ตำแหน่ง', 'รหัส', 'ชื่อ-นามสกุล', ...dayHeads, 'D', 'N', 'PH', 'H', 'R', 'L', 'รวมวัน']);
        rows.forEach(r => lines.push([r.displayNo, r.position, r.code || '-', r.name, ...r.shifts, r.d, r.n, r.ph, r.h, r.r, r.l, r.workDays]));
        lines.push([]);
        [['D', 'กะเช้า'], ['N', 'กะดึก']].forEach(([k, label]) => {
          lines.push([`${label}: ขอสแปร์`, ...stats.map(s => s ? s[k].requested : '')]);
          lines.push([`${label}: สแปร์ที่มา`, ...stats.map(s => s ? s[k].arrived : '')]);
          lines.push([`${label}: สถานะ`, ...stats.map(s => s && s[k].status !== 'none' ? spareStatusText(s[k]).replace(/[✓⚠️⏳]/g, '').trim() : '')]);
        });
      } else if (section === 'spare-roster') {
        lines.push(['ตารางสแปร์ที่เข้าปฏิบัติงาน']);
        lines.push(['No.', 'รหัส', 'ชื่อ-สกุล', ...dayHeads]);
        schedSpareRoster.value.forEach(r => lines.push([r.no, r.code, r.name, ...r.shifts]));
      } else if (section === 'leaves') {
        lines.push(['2. รายการแจ้งคนลา (ขอสแปร์)']);
        lines.push(['วันที่', 'กะ', 'รหัส', 'ชื่อ-สกุล', 'ตำแหน่ง', 'เหตุผล', 'ผู้บันทึก', 'เวลาบันทึก', 'แก้ไขล่าสุด', 'แก้ไขโดย']);
        schedLeaveInRange.value.forEach(r => lines.push([formatDisplayDate(r.date), r.shift, r.guardCode || '-', r.guardName, r.position, r.reason, r.loggedBy, formatActionTimestamp(r.timestamp), formatActionTimestamp(r.updatedAt), r.updatedBy || '']));
      } else if (section === 'spare-log') {
        lines.push(['3. รายการสแปร์ที่มาปฏิบัติงาน']);
        lines.push(['วันที่', 'กะ', 'แทนจุด', 'รหัส', 'ชื่อ-สกุล', 'หมายเหตุ', 'ผู้บันทึก', 'เวลาบันทึก', 'แก้ไขล่าสุด', 'แก้ไขโดย']);
        schedSpareInRange.value.forEach(r => lines.push([formatDisplayDate(r.date), r.shift, r.positionText || '-', r.code || '-', r.name, r.note || '', r.loggedBy, formatActionTimestamp(r.timestamp), formatActionTimestamp(r.updatedAt || r.editedAt), r.updatedBy || r.editedBy || '']));
      } else if (section === 'reductions') {
        lines.push(['4. สรุปรายการลดจุดปฏิบัติงาน']);
        lines.push(['วันที่', 'กะ', 'Dailywork', 'ตำแหน่ง', 'ผู้ปฏิบัติงาน / สถานะ']);
        schedReductionsInRange.value.forEach(r => lines.push([formatDisplayDate(r.date), r.shift, r.code, r.position || '-', r.label]));
      } else if (section === 'shortages') {
        lines.push(['5. สรุปขาดจุด']);
        lines.push(['วันที่', 'กะ', 'No.', 'ตำแหน่ง', 'รายละเอียด', 'สถานะ']);
        schedShortagesInRange.value.forEach(r => lines.push([formatDisplayDate(r.date), r.shift, r.no, r.position, r.label, r.status]));
      } else return;
      const csv = lines.map(line => line.map(csvCell).join(',')).join('\r\n');
      const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      const topics = {regular:'ตารางเวรรวม','spare-roster':'ตารางสแปร์',leaves:'คนแจ้งลา','spare-log':'สแปร์มาปฏิบัติงาน',reductions:'สรุปลดจุด',shortages:'สรุปขาดจุด'};
      a.download = reportName('สรุปตารางเวรและสแปร์',topics[section] || section,schedStartDate.value,schedEndDate.value)+'.csv';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    // =========================================================================
    // หน้า "ใบลงชื่อเข้าปฏิบัติหน้าที่": 1 วัน = 1 หน้า A4 แนวตั้ง มีทั้งกะเช้า (D) และกะดึก (N)
    //   ดึงรายชื่อจากตารางเวรของวันนั้น / จุดที่ไม่มี รปภ.ประจำ (ตำแหน่งว่าง, โควตาสแปร์, คนลา) เว้นชื่อไว้
    // =========================================================================
    const signStartDate = ref(fmtDate(new Date()));
    const signEndDate = ref(fmtDate(new Date()));
    const signMaxDays = 31;
    const signReassignments = ref({});
    const signReviewConfirmed = ref('');
    const SIGN_DAY_FULL_TH = ['อาทิตย์', 'จันทร์', 'อังคาร', 'พุธ', 'พฤหัสบดี', 'ศุกร์', 'เสาร์'];
    const SIGN_MONTH_TH = ['มกราคม', 'กุมภาพันธ์', 'มีนาคม', 'เมษายน', 'พฤษภาคม', 'มิถุนายน',
      'กรกฎาคม', 'สิงหาคม', 'กันยายน', 'ตุลาคม', 'พฤศจิกายน', 'ธันวาคม'];

    const signRange = computed(() => {
      const days = [];
      let truncated = false;
      const cur = parseDate(signStartDate.value);
      const end = parseDate(signEndDate.value);
      if (isNaN(cur) || isNaN(end)) return { days, truncated };
      while (cur <= end) {
        if (days.length >= signMaxDays) { truncated = true; break; }
        days.push({ date: new Date(cur), dateString: fmtDate(cur) });
        cur.setDate(cur.getDate() + 1);
      }
      return { days, truncated };
    });
    const signRangeDays = computed(() => signRange.value.days);
    const signRangeTruncated = computed(() => signRange.value.truncated);

    // ลำดับชั้นการดันตำแหน่ง (บนลงล่าง): Site M/Fireman > Senior > Sup > Asst > Emergency Driver > Guard > Admin
    // CCTV และ Reception เป็นตำแหน่งเฉพาะ ไม่เสนออัตโนมัติ (ให้ Site เป็นผู้เลือกคนเอง)
    const SIGN_RANK = { siteManager: 0, fireman: 0, seniorSup: 1, supervisor: 2, asstSup: 3, driver: 4, guard: 5, admin1: 6, admin2: 6 };
    function recentSwapTargetNo(worker, dateString, shiftType, candidates) {
      if (!worker || !dateString) return null;
      const cutoff = parseDate(dateString); cutoff.setDate(cutoff.getDate() - 30);
      const allowed = new Set(candidates.map(item => Number(item.no)));
      const counts = new Map();
      positionSwaps.value.forEach(s => {
        if (Number(s.fromGuardNo) !== Number(worker.no) || s.shift !== shiftType || s.date >= dateString || s.date < fmtDate(cutoff)) return;
        const target = Number(s.toPositionNo);
        if (allowed.has(target)) counts.set(target, (counts.get(target) || 0) + 1);
      });
      return [...counts].sort((a,b) => b[1]-a[1] || b[0]-a[0])[0]?.[0] || null;
    }
    function signSuggestSlot(groups, openSlots, usedTargets, worker) {
      const group = groups.find(g => g.match(worker));
      const workerRank = group ? SIGN_RANK[group.key] : undefined;
      if (workerRank === undefined) return null;
      const options = openSlots
        .filter(slot => !usedTargets.has(slot.no) && SIGN_RANK[slot.groupKey] !== undefined && SIGN_RANK[slot.groupKey] >= workerRank)
        .sort((a, b) => (SIGN_RANK[a.groupKey] - workerRank) - (SIGN_RANK[b.groupKey] - workerRank));
      return options[0] || null;
    }

    const signSheets = computed(() => {
      return signRangeDays.value.map(day => {
        const date = day.date;
        const ctx = getCycleContext(cycleIdForDate(date));
        const out = {
          dateString: day.dateString, D: [], N: [],
          notes: { D: [], N: [] },
          review: { D: [], N: [] },
          dayFullName: SIGN_DAY_FULL_TH[date.getDay()],
          dateThai: formatDisplayDate(day.dateString),
          holidayName: isPublicHoliday(day.dateString) ? (getHolidayName(day.dateString) || 'วันหยุดนักขัตฤกษ์') : ''
        };
        if (!ctx) return out;
        const idx = utcDayNum(date.getFullYear(), date.getMonth(), date.getDate()) - ctx.startDayNum;
        ['D', 'N'].forEach(t => {
          const board = buildDayShiftBoard(date, day.dateString, t, ctx.rows, idx);
          out[t] = board.slots;
          const usedTargets = new Set();
          board.excessWorkers.forEach(w => {
            const key = `${day.dateString}|${t}|${w.no}`;
            const hasManualChoice = Object.prototype.hasOwnProperty.call(signReassignments.value, key);
            const suggested = board.openSlots.find(slot => slot.no === recentSwapTargetNo(w, day.dateString, t, board.openSlots))
              || signSuggestSlot(getFixedSlotGroups(date, t), board.openSlots, usedTargets, w);
            const selectedNo = hasManualChoice
              ? (signReassignments.value[key] === '' ? '' : Number(signReassignments.value[key]))
              : (suggested ? suggested.no : '');
            const target = board.openSlots.find(slot => slot.no === selectedNo) || null;
            const assigned = !!target && !usedTargets.has(target.no);
            if (assigned) {
              usedTargets.add(target.no);
              const slotIndex = out[t].findIndex(slot => slot.no === target.no);
              if (slotIndex >= 0) {
                out[t][slotIndex] = {
                  ...target, code: w.code || '', name: w.name || '', position: target.position,
                  dailywork: target.dailywork, kind: 'auto_assigned', sourcePosition: w.position, sourceNo: w.no,
                  swapNote: `ระบบเสนอให้ย้ายจาก ${w.position} มาแทนตำแหน่งว่าง`
                };
              }
            }
            const item = { key, worker: w, options: board.openSlots, selectedNo: selectedNo || '', assigned };
            out.review[t].push(item);
            out.notes[t].push(assigned
              ? `⚠️ ตรวจยืนยัน: ${w.name} (${w.position}) → ${target.position} ${target.dailywork ? '(' + target.dailywork + ')' : ''}`
              : `⚠️ ยังไม่มีจุดที่ระบบเสนอให้ ${w.name} (${w.position}) — ให้ Site เลือกจุดเอง หรือทำรายการสลับจุดก่อนพิมพ์`);
          });
          const reducedCodes = getDailyReductionCodes(day.dateString, t);
          if (reducedCodes.length) {
            const baseBoard = buildDayShiftBoard(date, day.dateString, t, ctx.rows, idx, null, [], true);
            reducedCodes.forEach(code => {
              const slot = baseBoard.slots.find(item => item.dailywork === code);
              out.notes[t].push(`ลดจุด R · ${slot?.position || 'จุด'} (${code})${slot?.name ? ' · ' + slot.name : ''}`);
            });
          }
          const weekdayCounts = new Map();
          for (let offset = 0; offset < 7; offset++) {
            const weekdayDate = new Date(date); weekdayDate.setDate(date.getDate() - ((date.getDay() + 6) % 7) + offset);
            if (weekdayDate.getDay() < 1 || weekdayDate.getDay() > 5) continue;
            getFixedSlotGroups(weekdayDate, t).forEach(group => {
              weekdayCounts.set(group.key, Math.max(weekdayCounts.get(group.key) || 0, group.count));
            });
          }
          if (date.getDay() === 0 || date.getDay() === 6) {
            getFixedSlotGroups(date, t).forEach(group => {
              const normalCount = weekdayCounts.get(group.key) || 0;
              const removed = (DAILYWORK_CODES[t][group.key] || []).slice(group.count, normalCount);
              if (removed.length) out.notes[t].push(`ลดจุดประจำสัปดาห์ · ${group.label} (${removed.join(', ')})`);
            });
          }
          out[t].forEach((r, i) => {
            const n = i + 1;
            if (r.kind === 'leave') out.notes[t].push(`รปภ.ประจำ ${r.leaveName} ตำแหน่ง ${r.position} ลำดับ ${n} (ลา)`);
            else if (r.kind === 'vacant') out.notes[t].push(`ตำแหน่ง ${r.position} ลำดับ ${n} (ว่าง)`);
            else if (r.kind === 'required_open') out.notes[t].push(`ลำดับ ${n} ${r.position}: ${r.swapNote}`);
            else if (r.kind === 'moved_out') out.notes[t].push(`ลำดับ ${n} ${r.position} ว่าง (${r.swapNote})`);
            else if (r.kind === 'swapped_in') out.notes[t].push(`ลำดับ ${n} ${r.position}: ${r.swapNote}`);
            else if (r.kind === 'spare_in') out.notes[t].push(`ลำดับ ${n} ${r.position}: ${r.swapNote}`);
          });
        });
        // ปรับความสูงแถวอัตโนมัติให้พอดี 1 หน้า A4 (พื้นที่ใช้ได้ ~279mm): แถวเยอะ / รายการลายาว -> แถวเตี้ยลง + ตัวอักษรเล็กลง
        const noteMm = t => (out.notes[t].length ? 4 + Math.ceil(out.notes[t].length / 2) * 7.5 : 4);
        const fixedMm = 14 + 2 * 12 + 2 * 3 + 20 + noteMm('D') + noteMm('N') + 12; // หัวกระดาษ + หัวตาราง + ลายเซ็น + สรุป + กันเผื่อ
        const rows = Math.max(1, out.D.length + out.N.length);
        out.rowMm = Math.round(Math.min(6.2, Math.max(3.6, (279 - fixedMm) / rows)) * 100) / 100;
        out.fontPx = out.rowMm >= 5.4 ? 11 : (out.rowMm >= 4.6 ? 10 : 9);
        return out;
      });
    });

    const signReviewItems = computed(() => signSheets.value.flatMap(sh =>
      ['D', 'N'].flatMap(shift => sh.review[shift].map(item => ({
        ...item, dateString: sh.dateString, shift
      })))));
    const signHasReviewItems = computed(() => signReviewItems.value.length > 0);
    const signLockedAssignments = computed(() => positionSwaps.value
      .filter(s => s.source === 'sign_confirmation' && s.date >= signStartDate.value && s.date <= signEndDate.value)
      .map(s => ({ ...s, key: `${s.date}|${s.shift}|${s.fromGuardNo}` }))
      .sort((a, b) => a.date.localeCompare(b.date) || a.shift.localeCompare(b.shift)));
    const signReviewSignature = computed(() => JSON.stringify(signSheets.value.map(sh => ({
      dateString: sh.dateString,
      D: sh.D.map(r => [r.no, r.code, r.name, r.kind, r.dailywork]),
      N: sh.N.map(r => [r.no, r.code, r.name, r.kind, r.dailywork]),
      review: ['D', 'N'].map(t => sh.review[t].map(i => [i.key, i.selectedNo, i.assigned]))
    }))));

    function setSignReassignment(key, targetNo) {
      signReassignments.value = { ...signReassignments.value, [key]: targetNo };
      signReviewConfirmed.value = '';
    }

    // ถอนเฉพาะการยืนยันไว้ก่อน แล้วคงตำแหน่งที่เลือกเพื่อให้แก้ต่อได้
    function cancelSignConfirmation() {
      if (!isSupervisor.value) return;
      signReviewConfirmed.value = '';
    }

    // ยกเลิกจุดที่เสนอในใบลงชื่อ เพื่อให้ยังเห็นคนเกินตำแหน่งและไปทำรายการสลับจุดจริงได้
    function cancelSignReassignment(key) {
      if (!isSupervisor.value) return;
      signReassignments.value = { ...signReassignments.value, [key]: '' };
      signReviewConfirmed.value = '';
    }

    function cancelSignLockedAssignment(rec) {
      if (!isSupervisor.value || !rec) return;
      if (!confirm(`ยกเลิกการล็อกตำแหน่งของ ${rec.fromGuardName} วันที่ ${formatDisplayDate(rec.date)} กะ${rec.shift === 'N' ? 'ดึก' : 'เช้า'} หรือไม่? จุดนี้จะกลับมาเป็นตำแหน่งว่าง และต้องตรวจ/ยืนยันใหม่ก่อนพิมพ์`)) return;
      signReassignments.value = { ...signReassignments.value, [rec.key]: '' };
      positionSwaps.value = positionSwaps.value.filter(item => String(item.id) !== String(rec.id));
      persistSwapRemove(rec);
      signReviewConfirmed.value = '';
    }

    let signConfirming = false;
    async function confirmSignAssignments() {
      if (!isSupervisor.value || !signHasReviewItems.value || signConfirming) return;
      const assignedItems = signReviewItems.value.filter(item => item.assigned);
      const conflicts = assignedItems.filter(item =>
        positionSwaps.value.some(s => s.date === item.dateString && s.shift === item.shift
          && (Number(s.fromGuardNo) === Number(item.worker.no) || Number(s.toPositionNo) === Number(item.selectedNo)))
        || spareArrivals.value.some(a => a.date === item.dateString && a.shift === item.shift && Number(a.positionNo) === Number(item.selectedNo)));
      if (conflicts.length) {
        alert(`⚠️ ยืนยันไม่ได้ เนื่องจากมีการใช้ต้นทางหรือจุดปลายทางแล้ว:\n${conflicts.map(item => `${formatDisplayDate(item.dateString)} กะ${item.shift} · ${item.worker.name}`).join('\n')}\nกรุณาโหลดข้อมูลใหม่แล้วตรวจสอบอีกครั้ง`);
        return;
      }
      const newRecords = [];
      assignedItems.forEach(item => {
        const target = item.options.find(option => Number(option.no) === Number(item.selectedNo));
        if (!target) return;
        const rec = {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          date: item.dateString, shift: item.shift,
          fromGuardNo: Number(item.worker.no), fromGuardCode: item.worker.code || '',
          fromGuardName: item.worker.name || '', fromPositionName: item.worker.position || '',
          toPositionNo: Number(target.no), toPositionName: target.position || '', toPersonName: target.name || '', dailywork: target.dailywork || '',
          note: 'ยืนยันการจัดตำแหน่งจากใบลงชื่อ', source: 'sign_confirmation',
          loggedBy: currentUser.value ? currentUser.value.name : 'Supervisor', timestamp: new Date().toISOString()
        };
        newRecords.push(rec);
      });
      // บันทึกขึ้นระบบกลางให้สำเร็จก่อน จึงค่อยถือว่ายืนยันและอนุญาตให้พิมพ์
      if (CLOUD_ENABLED && newRecords.length) {
        signConfirming = true;
        try {
          await Promise.all(newRecords.map(rec => fbDb.collection('positionSwaps').doc(String(rec.id)).set(plain(rec))));
        } catch (e) {
          newRecords.forEach(rec => { fbDb.collection('positionSwaps').doc(String(rec.id)).delete().catch(() => {}); });
          cloudWriteError(e);
          alert('⚠️ ยังไม่ได้ยืนยันการจัดตำแหน่ง เพราะบันทึกขึ้นระบบกลางไม่สำเร็จ กรุณาลองใหม่ก่อนพิมพ์ใบลงชื่อ');
          return;
        } finally {
          signConfirming = false;
        }
      }
      newRecords.forEach(rec => {
        if (!positionSwaps.value.some(s => String(s.id) === String(rec.id))) positionSwaps.value.unshift(rec);
      });
      if (!CLOUD_ENABLED && newRecords.length) savePositionSwaps();
      if (newRecords.length) sortPositionSwaps();
      signReviewConfirmed.value = signReviewSignature.value;
    }

    // วันในช่วงที่เลือกซึ่งยังโหลดตารางเวรของรอบนั้นไม่ครบ (ถ้าพิมพ์ตอนนี้ใบจะว่างหรือไม่ครบ)
    function signSheetNotReadyReason() {
      if (CLOUD_ENABLED) {
        if (!scheduleRowsReady.value) return 'ตารางเวรของรอบปัจจุบันยังโหลดไม่เสร็จ';
        if (!spareArrivalsReady.value) return 'ข้อมูลสแปร์ยังโหลดไม่เสร็จ';
        if (!dailyReductionsReady.value) return 'ข้อมูลการลดจุดยังโหลดไม่เสร็จ';
      }
      const missing = signRangeDays.value.filter(day => !getCycleContext(cycleIdForDate(day.date)));
      if (missing.length) return `ยังโหลดตารางเวรของวันที่ ${formatDisplayDate(missing[0].dateString)}${missing.length > 1 ? ` และอีก ${missing.length - 1} วัน` : ''} ไม่สำเร็จ`;
      return '';
    }

    function printSignSheet() {
      if (!isSupervisor.value) return;
      const notReady = signSheetNotReadyReason();
      if (notReady) {
        alert(`⏳ ยังพิมพ์ใบลงชื่อไม่ได้: ${notReady}\nกรุณารอสักครู่แล้วลองอีกครั้ง`);
        loadCyclesForDays(signRangeDays.value);
        return;
      }
      if (signHasReviewItems.value && signReviewConfirmed.value !== signReviewSignature.value) {
        alert('⚠️ กรุณาตรวจสอบ/แก้ไขตำแหน่งที่ระบบเสนอ แล้วกดยืนยันก่อนพิมพ์ใบลงชื่อ');
        return;
      }
      // ใส่คลาสพิเศษให้ body ระหว่างพิมพ์ เพื่อซ่อนส่วนอื่นของเว็บแบบ display:none (กันหน้าว่างท้ายเอกสาร)
      const cls = 'print-sign-mode';
      document.body.classList.add(cls);
      const cleanup = () => { document.body.classList.remove(cls); window.removeEventListener('afterprint', cleanup); };
      window.addEventListener('afterprint', cleanup);
      try { printNamedReport(reportName('ใบลงชื่อเข้าปฏิบัติหน้าที่','',signStartDate.value,signEndDate.value)); } finally { setTimeout(cleanup, 1500); }
    }

    // =========================================================================
    // ระบบสลับจุด (Position Swap ภายในกะเดียวกัน — Sup / Admin)
    // =========================================================================
    const positionSwaps = ref([]);
    const positionSwapsReady = ref(!CLOUD_ENABLED);
    const showSwapModal = ref(false);
    const swapForm = ref({
      date: fmtDate(new Date()),
      shift: 'D',
      fromGuardNo: '',
      toPositionNo: '',
      note: ''
    });

    function initPositionSwaps() {
      if (CLOUD_ENABLED) {
        positionSwaps.value = [];
        return;
      }
      const saved = safeParse('sws_position_swaps', []);
      positionSwaps.value = Array.isArray(saved) ? saved : [];
    }

    function savePositionSwaps() {
      localStorage.setItem('sws_position_swaps', JSON.stringify(positionSwaps.value));
    }

    function persistSwapAdd(rec) {
      if (CLOUD_ENABLED) {
        cloudWrite(fbDb.collection('positionSwaps').doc(String(rec.id)).set(plain(rec)));
      } else {
        savePositionSwaps();
      }
    }

    function persistSwapRemove(rec) {
      if (CLOUD_ENABLED) {
        cloudWrite(fbDb.collection('positionSwaps').doc(String(rec.id)).delete());
      } else {
        savePositionSwaps();
      }
    }

    function sortPositionSwaps() {
      positionSwaps.value.sort((a, b) =>
        String(b.date).localeCompare(String(a.date)) || String(b.timestamp || '').localeCompare(String(a.timestamp || '')));
    }

    // ตัวเลือกสำหรับฟอร์มสลับจุด:
    //   - workingGuards: คนประจำที่มาทำงานในวัน/กะนั้นอยู่แล้ว (ไม่หยุด H, ไม่ลา L, ไม่ถูกลดจุด R, ไม่ใช่จุดว่าง)
    //   - neededTargets: ตำแหน่งที่ Fix ไว้และยังว่างอยู่ (ห้ามเลือกจุดที่มีคนประจำ/สลับจุด/สแปร์ลงแล้ว)
    const swapOptions = computed(() => {
      const f = swapForm.value;
      const d = f.date ? parseDate(f.date) : null;
      const ctx = d && !isNaN(d.getTime()) ? getCycleContext(cycleIdForDate(d)) : null;
      const rows = ctx ? ctx.rows : scheduleData.value;
      const idx = ctx ? (utcDayNum(d.getFullYear(), d.getMonth(), d.getDate()) - ctx.startDayNum) : -1;
      const shiftType = f.shift === 'N' ? 'N' : 'D';
      const resolved = f.date ? resolveDayShiftSwaps(f.date, shiftType) : { movedOut: new Set(), movedInByTarget: new Map() };

      const workingGuards = [];
      rows.forEach(rawRow => {
        const r = rowOnDate(rawRow, f.date);
        if (idx < 0 || !r.shifts || idx >= r.shifts.length) return;
        const s = getEffectiveShift(r, idx, f.date);
        const rowShift = s === 'N' ? 'N' : (s === 'D' || s === 'PH') ? 'D' : (s === 'L' ? leaveShiftOf(r, d, f.date) : null);

        // คนที่จะย้ายไปทำแทนจุดอื่นได้: ต้องเป็นคนประจำที่มาเข้าเวรในกะนั้นจริงๆ และยังไม่ถูกย้ายในวัน/กะนั้น
        if (!r.isSpare && !leaveShiftIndex.value[`${r.no}|${f.date}`] && (s === 'D' || s === 'PH' || s === 'N') && rowShift === shiftType && !resolved.movedOut.has(r.no)) {
          workingGuards.push({
            no: r.no,
            code: r.code || '',
            name: r.name,
            position: r.position,
            shift: s,
            label: `No.${r.no} ${r.name} (${r.position})`
          });
        }
      });

      let neededTargets = [];
      if (d && !isNaN(d.getTime()) && idx >= 0) {
        const board = buildDayShiftBoard(d, f.date, shiftType, rows, idx);
        neededTargets = board.openSlots.map(sl => ({
          no: sl.no,
          position: sl.position,
          dailywork: sl.dailywork || '',
          label: sl.label
        }));
      }
      const worker = workingGuards.find(g => Number(g.no) === Number(f.fromGuardNo));
      const recentNo = worker ? recentSwapTargetNo(worker, f.date, shiftType, neededTargets) : null;
      const suggestedTargets = neededTargets.map(target => ({...target, recentlyUsed: Number(target.no) === Number(recentNo)}));
      return { workingGuards, neededTargets: suggestedTargets, otherTargets: [], recentTargetNo: recentNo };
    });

    // เปลี่ยนวันที่หรือกะในฟอร์ม -> รีเซ็ตผู้ย้ายเพื่อไม่ให้ค้างค่าของวันเดิม
    watch([() => swapForm.value.date, () => swapForm.value.shift], () => {
      swapForm.value.fromGuardNo = '';
      swapForm.value.toPositionNo = '';
    });

    function openSwapModal(dateStr = null, shift = 'D', toPosNo = '') {
      swapForm.value = {
        date: dateStr || fmtDate(new Date()),
        shift: shift || 'D',
        fromGuardNo: '',
        toPositionNo: toPosNo || '',
        note: ''
      };
      showSwapModal.value = true;
    }

    function submitSwap() {
      if (!isSupervisor.value) return;
      const f = swapForm.value;
      if (!f.date) { alert('⚠️ กรุณาระบุวันที่'); return; }
      if (f.shift !== 'D' && f.shift !== 'N') { alert('⚠️ กรุณาเลือกกะ (เช้า/ดึก)'); return; }
      const fromNo = Number(f.fromGuardNo);
      const toNo = Number(f.toPositionNo);
      if (!fromNo) { alert('⚠️ กรุณาเลือก รปภ. ที่จะย้ายจุด'); return; }
      if (!toNo) { alert('⚠️ กรุณาเลือกจุด/ตำแหน่งที่ไปทำแทน'); return; }
      if (fromNo === toNo) { alert('⚠️ ไม่สามารถย้ายไปจุดเดิมของตนเองได้'); return; }

      const d = parseDate(f.date);
      const ctx = getCycleContext(cycleIdForDate(d));
      const rows = ctx ? ctx.rows : scheduleData.value;
      const fromRaw = rows.find(r => r.no === fromNo);
      const toRaw = rows.find(r => r.no === toNo);
      const fromRow = fromRaw && rowOnDate(fromRaw, f.date);
      const toRow = toRaw && rowOnDate(toRaw, f.date);
      if (!fromRow || !toRow) { alert('⚠️ ไม่พบข้อมูลพนักงานหรือตำแหน่งที่เลือก'); return; }

      const alreadyFrom = positionSwaps.value.find(s => s.date === f.date && s.shift === f.shift && Number(s.fromGuardNo) === fromNo);
      if (alreadyFrom) {
        alert(`⚠️ ${fromRow.name} มีรายการสลับจุดในวันและกะนี้แล้ว (ไปแทน ${alreadyFrom.toPositionName})`);
        return;
      }
      const alreadyTo = positionSwaps.value.find(s => s.date === f.date && s.shift === f.shift && Number(s.toPositionNo) === toNo);
      if (alreadyTo) {
        alert(`⚠️ ห้ามวางทับ! จุด No.${toNo} ${toRow.position} มี "${alreadyTo.fromGuardName}" สลับจุดมาทำแทนอยู่แล้ว`);
        return;
      }
      const takenBySpare = spareArrivals.value.find(a => a.date === f.date && a.shift === f.shift && Number(a.positionNo) === toNo);
      if (takenBySpare) {
        alert(`⚠️ ห้ามวางทับ! จุด No.${toNo} ${toRow.position} มีสแปร์ "${takenBySpare.name}" ลงปฏิบัติงานอยู่แล้ว`);
        return;
      }
      if (ctx) {
        const idx = utcDayNum(d.getFullYear(), d.getMonth(), d.getDate()) - ctx.startDayNum;
        const s = (toRow.shifts && idx >= 0 && idx < toRow.shifts.length) ? getEffectiveShift(toRow, idx, f.date) : null;
        const rowShift = s === 'N' ? 'N' : (s === 'D' || s === 'PH') ? 'D' : null;
        const resolved = resolveDayShiftSwaps(f.date, f.shift);
        if (!toRow.isSpare && !leaveShiftIndex.value[`${toNo}|${f.date}`] && rowShift === f.shift && !resolved.movedOut.has(toNo)) {
          alert(`⚠️ ห้ามวางทับ! จุด No.${toNo} ${toRow.position} มี รปภ.ประจำ "${toRow.name}" ปฏิบัติงานอยู่แล้ว`);
          return;
        }
      }

      const rec = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        date: f.date,
        shift: f.shift,
        fromGuardNo: fromNo,
        fromGuardCode: fromRow.code || '',
        fromGuardName: fromRow.name,
        fromPositionName: fromRow.position,
        toPositionNo: toNo,
        toPositionName: toRow.isReliefPool ? 'Spare Relief Pool' : toRow.position,
        dailywork: (swapOptions.value.neededTargets.find(target => Number(target.no) === toNo) || {}).dailywork || '',
        toPersonName: toRow.isSpare ? 'ตำแหน่งว่าง' : toRow.name,
        note: (f.note || '').trim(),
        loggedBy: currentUser.value ? currentUser.value.name : 'Supervisor',
        timestamp: new Date().toISOString()
      };

      positionSwaps.value.unshift(rec);
      sortPositionSwaps();
      persistSwapAdd(rec);
      showSwapModal.value = false;
      alert(`✅ บันทึกสลับจุดเรียบร้อยแล้ว\n${rec.fromGuardName} (${rec.fromPositionName})\n➔ ไปทำแทน: No.${rec.toPositionNo} ${rec.toPositionName}\nวันที่ ${formatDisplayDate(rec.date)} กะ${rec.shift === 'N' ? 'ดึก' : 'เช้า'}`);
    }

    function cancelSwap(rec) {
      if (!isSupervisor.value) return;
      if (!confirm(`ยกเลิกการสลับจุดของ ${rec.fromGuardName} วันที่ ${formatDisplayDate(rec.date)} กะ${rec.shift === 'N' ? 'ดึก' : 'เช้า'} หรือไม่?`)) return;
      positionSwaps.value = positionSwaps.value.filter(s => s.id !== rec.id);
      persistSwapRemove(rec);
    }

    // ค้นหาข้อมูลสลับจุดของพนักงานในวันหนึ่ง (ใช้แสดงในตารางเวรรวมและคำนวณค่าแรง)
    function getGuardSwapOnDate(guardNo, dateString) {
      return positionSwaps.value.find(s => s.date === dateString && Number(s.fromGuardNo) === Number(guardNo)) || null;
    }

    // =========================================================================
    // ระบบอัตราค่าแรง & สรุปค่าแรงตามสลิปเงินเดือน (เฉพาะ Admin เท่านั้น!)
    // =========================================================================
    const defaultWageConfig = {
      baseWage: 400,           // ค่าแรงขั้นต่ำ 8 ชม./วัน
      otNormal: 250,           // ค่าล่วงเวลา 1.25 เท่า (4 ชม. x 62.50 บาท)
      holidayWage: 400,        // วันหยุดนักขัตฤกษ์ (เรทอัตราค่าแรงขั้นต่ำ 400 บาท)
      otHoliday: 500,          // ค่าล่วงเวลา 2.5 เท่า วันนักขัตฤกษ์ (4 ชม. x 125 บาท)
      diligencePerDay: 40,     // เบี้ยขยัน วันละ 40 บาท
      diligenceMinDays: 20,    // ไม่มีการลา และทำงาน >= 20 วัน/รอบ (วัน R ไม่ทำให้เสียเบี้ยขยัน)
      spare: {                 // ค่าแรงสแปร์ (บ.ต้นสังกัดจัดมา) ต่อกะ — ค่าเริ่มต้นเท่ากับคนประจำ แก้ได้ในหน้าตั้งค่า
        baseWage: 400, otNormal: 250, holidayWage: 400, otHoliday: 500,
        usePositionRate: true  // บวกค่าตำแหน่งตามจุดที่สแปร์เข้าแทน
      },
      positionRates: {
        siteManager: 895,      // SM (Site M.)
        fireman: 795,          // Fireman 1-4
        seniorSup: 520,        // Senior Sup.
        supervisor: 435,       // Sup.
        asstSup: 305,          // Asst. Sup
        cctv: 300,             // CCTV
        emergencyDriver: 265,  // Emergency Driver
        admin: 245,            // Admin
        guard: 245,            // Guard
        reception: 760         // Reception
      }
    };

    const wageConfig = ref(JSON.parse(JSON.stringify(defaultWageConfig)));
    // สถานะการโหลดอัตราค่าแรง/วันหยุดจากระบบกลาง: loading | ok | missing | error (โหมด local = ok เสมอ)
    const wageConfigStatus = ref(CLOUD_ENABLED ? 'loading' : 'ok');
    const holidaysStatus = ref(CLOUD_ENABLED ? 'loading' : 'ok');
    // คืนข้อความปัญหา ถ้าข้อมูลที่ใช้คำนวณค่าแรงยังไม่ใช่ค่าจริงจากระบบกลาง
    function wageInputsProblem() {
      if (!CLOUD_ENABLED) return null;
      const items = [['อัตราค่าแรง', wageConfigStatus.value], ['วันนักขัตฤกษ์', holidaysStatus.value]];
      const blocked = items.filter(([, st]) => st === 'loading' || st === 'error');
      if (blocked.length) {
        return { block: true, text: blocked.map(([name, st]) => `${name}: ${st === 'error' ? 'อ่านจากระบบกลางไม่สำเร็จ' : 'กำลังโหลด'}`).join('\n') };
      }
      const missing = items.filter(([, st]) => st === 'missing');
      if (missing.length) {
        return { block: false, text: missing.map(([name]) => `${name}: ยังไม่มีข้อมูลที่บันทึกไว้ในระบบกลาง (ระบบกำลังใช้ค่าเริ่มต้นในโปรแกรม)`).join('\n') };
      }
      return null;
    }
    const showWageSettings = ref(false);
    const selectedWageGuardDetail = ref(null);
    let unsubWage = null;

    function initWageConfig() {
      if (CLOUD_ENABLED) {
        wageConfig.value = JSON.parse(JSON.stringify(defaultWageConfig));
        return;
      }
      const saved = safeParse('sws_wage_config', null);
      if (saved && saved.positionRates) {
        wageConfig.value = {
          ...defaultWageConfig,
          ...saved,
          positionRates: { ...defaultWageConfig.positionRates, ...saved.positionRates },
          spare: { ...defaultWageConfig.spare, ...(saved.spare || {}) }
        };
      } else {
        wageConfig.value = JSON.parse(JSON.stringify(defaultWageConfig));
      }
    }

    async function saveWageConfig() {
      if (!isAdmin.value) return;
      if (CLOUD_ENABLED) {
        try {
          await fbDb.collection('wageSettings').doc('main').set(plain(wageConfig.value));
          wageConfigStatus.value = 'ok';
          alert('✅ บันทึกตั้งค่าอัตราค่าแรงขึ้นระบบกลางแล้ว');
        } catch (e) {
          cloudWriteError(e);
        }
        return;
      }
      localStorage.setItem('sws_wage_config', JSON.stringify(wageConfig.value));
      alert('✅ บันทึกตั้งค่าอัตราค่าแรงเรียบร้อยแล้ว');
    }

    function resetWageConfigDefault() {
      if (!isAdmin.value) return;
      if (!confirm('รีเซ็ตอัตราค่าแรงกลับเป็นค่าเริ่มต้นตามสลิปบริษัทหรือไม่?')) return;
      wageConfig.value = JSON.parse(JSON.stringify(defaultWageConfig));
      saveWageConfig();
    }

    function refreshWageSubscription() {
      if (!CLOUD_ENABLED) return;
      if (unsubWage) { unsubWage(); unsubWage = null; }
      wageConfigStatus.value = 'loading';
      if (isAdmin.value) {
        unsubWage = fbDb.collection('wageSettings').doc('main').onSnapshot(snap => {
          if (snap.metadata.hasPendingWrites) return;
          if (snap.exists && snap.data()) {
            const d = snap.data();
            wageConfig.value = {
              ...defaultWageConfig,
              ...d,
              positionRates: { ...defaultWageConfig.positionRates, ...(d.positionRates || {}) },
              spare: { ...defaultWageConfig.spare, ...(d.spare || {}) }
            };
            wageConfigStatus.value = 'ok';
          } else {
            wageConfigStatus.value = 'missing';
          }
        }, err => { console.warn('อ่านอัตราค่าแรงไม่ได้', err); wageConfigStatus.value = 'error'; });
      } else {
        wageConfig.value = JSON.parse(JSON.stringify(defaultWageConfig));
      }
    }

    function getPositionAllowanceKey(posName) {
      const p = String(posName || '').toLowerCase();
      if (p.includes('site manager') || p === 'sm' || p.includes('sm.')) return 'siteManager';
      if (p.includes('fire man') || p.includes('fireman')) return 'fireman';
      if (p.includes('senior')) return 'seniorSup';
      if (p.includes('ass.') || p.includes('asst')) return 'asstSup';
      if (p.includes('supervisor') || p.includes('sup')) return 'supervisor';
      if (p.includes('cctv')) return 'cctv';
      if (p.includes('emergency')) return 'emergencyDriver';
      if (p.includes('reception')) return 'reception';
      if (p.includes('admin')) return 'admin';
      return 'guard';
    }

    function getPositionAllowanceLabel(key) {
      const labels = {
        siteManager: 'Site Manager (SM)',
        fireman: 'Fireman',
        seniorSup: 'Senior Sup.',
        supervisor: 'Supervisor',
        asstSup: 'Asst. Sup',
        cctv: 'CCTV',
        emergencyDriver: 'Emergency Driver',
        admin: 'Admin',
        guard: 'Guard',
        reception: 'Reception'
      };
      return labels[key] || 'Guard';
    }

    function getPositionAllowance(posName, cfg = wageConfig.value) {
      const key = getPositionAllowanceKey(posName);
      return Number((cfg.positionRates && cfg.positionRates[key]) || 0);
    }

    // สรุปค่าแรงรายบุคคลในรอบที่กำลังเลือกอยู่ (เฉพาะ Admin)
    // กฎวันนักขัตฤกษ์ (PH):
    //  - ทุกคนได้ค่า PH 400 บ./วัน ไม่ว่าจะมาทำงานหรือไม่ (shift = PH หรือ H/L/R ในวัน PH)
    //  - คนที่มาทำงาน (shift = PH): ได้ OT 2.5x (500 บ.) เพิ่ม แต่ไม่ได้ OT 1.25x
    //  - คนที่ไม่มาทำงาน (shift = H/L/R/ว่าง ในวัน PH): ได้แค่ค่า PH 400 บ. ไม่ได้ OT ใดๆ
    const wageSummaries = computed(() => {
      if (!isAdmin.value) return [];
      const cfg = wageConfig.value;
      const days = currentCycleDays.value;
      const cycleId = currentCycle.value.id;

      const raw = schedulePersons.value
        .filter(g => !g.isReliefPool)
        .map(guard => {
          let normalDays = 0;
          let phDaysWorked = 0;    // มาทำงานวัน PH (ได้ทั้ง 400 + OT 2.5x)
          let phDaysOff = 0;       // ไม่มาทำงานวัน PH (ได้แค่ 400)
          let offDays = 0;
          let reducedDays = 0;
          let leaveDays = 0;
          let swappedDays = 0;
          let totalBase = 0;
          let totalOt125 = 0;
          let totalHolidayBase = 0;  // ค่า PH 400 รวม (ทั้งมาและไม่มา)
          let totalOt250 = 0;        // OT 2.5x เฉพาะคนที่มาทำวัน PH
          let totalPositionPay = 0;

          const posMap = {};
          const dailyDetails = [];

          days.forEach((day, dIdx) => {
            if (guard.segStart && (day.dateString < guard.segStart || day.dateString > guard.segEnd)) return;
            // Vacation is displayed as PH, but remains leave for wage calculations.
            const s = leaveStatusIndex.value[`${guard.no}|${day.dateString}`] === 'PH'
              ? 'L' : getEffectiveShift(guard, dIdx, day.dateString);
            const isPH = day.isHoliday || false; // วันนักขัตฤกษ์จริง

            // กรณีวันนักขัตฤกษ์ที่ไม่ได้มาทำงาน (H / L / R แต่วันนั้นเป็น PH)
            if (isPH && (s === 'H' || s === 'L' || s === 'R')) {
              // ได้ค่า PH 400 บ. แต่ไม่มี OT ใดๆ ไม่มีค่าตำแหน่ง
              const dayHolBase = Number(cfg.holidayWage || 0);
              totalHolidayBase += dayHolBase;
              phDaysOff++;
              if (s === 'L') leaveDays++;
              if (s === 'R') reducedDays++;
              dailyDetails.push({
                dateString: day.dateString,
                dayName: day.dayName,
                shift: s === 'L' ? 'L(PH)' : (s === 'R' ? 'R(PH)' : 'H(PH)'),
                isSwapped: false,
                fromPos: guard.position,
                effectivePos: s === 'R' ? '— ลดจุด —' : '— ไม่ได้มาทำงาน —',
                dayBase: 0,
                dayOt125: 0,
                dayHolBase: dayHolBase,
                dayOt250: 0,
                posRate: 0,
                isPHNotWorked: true,
                dayTotal: dayHolBase
              });
              return;
            }

            if (s === 'H') { offDays++; return; }
            if (s === 'L') { leaveDays++; return; }
            if (s === 'R') {
              reducedDays++;
              dailyDetails.push({
                dateString: day.dateString, dayName: day.dayName, shift: 'R', isSwapped: false,
                fromPos: guard.position, effectivePos: '— ลดจุด —', dayBase: 0, dayOt125: 0,
                dayHolBase: 0, dayOt250: 0, posRate: 0, dayTotal: 0
              });
              return;
            }
            if (s !== 'D' && s !== 'N' && s !== 'PH') return;

            const shiftForSwap = s === 'N' ? 'N' : 'D';
            const sw = !guard.isSpare
              ? positionSwaps.value.find(x => x.date === day.dateString && x.shift === shiftForSwap && Number(x.fromGuardNo) === guard.no)
              : null;

            const effectivePos = sw ? sw.toPositionName : guard.position;
            const posKey = getPositionAllowanceKey(effectivePos);
            const posLabel = getPositionAllowanceLabel(posKey);
            const posRate = Number((cfg.positionRates && cfg.positionRates[posKey]) || 0);

            if (sw) swappedDays++;

            let dayBase = 0;
            let dayOt125 = 0;
            let dayHolBase = 0;
            let dayOt250 = 0;

            if (s === 'PH') {
              // มาทำงานวัน PH: ได้ 400 (PH) + OT 2.5x (500) แต่ไม่ได้ OT 1.25x
              phDaysWorked++;
              dayHolBase = Number(cfg.holidayWage || 0);
              dayOt250 = Number(cfg.otHoliday || 0);
              totalHolidayBase += dayHolBase;
              totalOt250 += dayOt250;
            } else {
              // วันทำงานปกติ (D หรือ N): ได้ค่าแรง 400 + OT 1.25x (250)
              normalDays++;
              dayBase = Number(cfg.baseWage || 0);
              dayOt125 = Number(cfg.otNormal || 0);
              totalBase += dayBase;
              totalOt125 += dayOt125;
            }

            totalPositionPay += posRate;

            if (!posMap[posKey]) posMap[posKey] = { label: posLabel, days: 0, rate: posRate, amount: 0 };
            posMap[posKey].days += 1;
            posMap[posKey].amount += posRate;

            dailyDetails.push({
              dateString: day.dateString,
              dayName: day.dayName,
              shift: s,
              isSwapped: !!sw,
              fromPos: guard.position,
              effectivePos: posLabel,
              dayBase,
              dayOt125,
              dayHolBase,
              dayOt250,
              posRate,
              dayTotal: dayBase + dayOt125 + dayHolBase + dayOt250 + posRate
            });
          });

          const phDays = phDaysWorked + phDaysOff;
          // ตรวจวันลาจาก leaveRecords ในรอบนี้ด้วย เพื่อความแม่นยำ
          const leaveRecCount = leaveRecords.value.filter(r => cycleIdForRecordDate(r.date) === cycleId && r.guardNo === guard.no
            && (!guard.segStart || (r.date >= guard.segStart && r.date <= guard.segEnd))).length;
          const totalLeave = Math.max(leaveDays, leaveRecCount);
          const workDays = normalDays + phDaysWorked;
          // วัน R (ลดจุด): ไม่ได้ค่าแรง แต่ไม่ทำให้เสียเบี้ยขยัน จึงนับเป็นวันที่ไม่ขาดสำหรับเกณฑ์และเบี้ยขยัน
          const diligenceDays = workDays + reducedDays;
          const eligibleDiligence = !guard.isSpare && totalLeave === 0 && diligenceDays >= Number(cfg.diligenceMinDays || 20);
          const diligencePay = eligibleDiligence ? diligenceDays * Number(cfg.diligencePerDay || 0) : 0;
          const totalPay = totalBase + totalOt125 + totalHolidayBase + totalOt250 + totalPositionPay + diligencePay;

          return {
            key: guard.key || String(guard.no),
            no: guard.no,
            displayNo: guard.displayNo ?? guard.no,
            code: guard.code,
            name: guard.name,
            position: guard.position,
            isSpare: guard.isSpare,
            diligenceDays,
            normalDays,
            phDays,
            phDaysWorked,
            phDaysOff,
            workDays,
            offDays,
            reducedDays,
            leaveDays: totalLeave,
            swappedDays,
            totalBase,
            totalOt125,
            totalHolidayBase,
            totalOt250,
            totalPositionPay,
            eligibleDiligence,
            diligencePay,
            totalPay,
            positionBreakdown: Object.values(posMap),
            dailyDetails
          };
        });
      const grouped = new Map();
      const sumFields = ['diligenceDays', 'normalDays', 'phDays', 'phDaysWorked', 'phDaysOff', 'workDays', 'offDays', 'reducedDays', 'leaveDays', 'swappedDays', 'totalBase', 'totalOt125', 'totalHolidayBase', 'totalOt250', 'totalPositionPay'];
      raw.forEach(r => {
        const key = r.code ? `code:${r.code}` : `name:${String(r.name || '').trim().toLowerCase()}`;
        let item = grouped.get(key);
        if (!item) {
          item = { ...r, key, positionBreakdown: [], dailyDetails: [], _positionMap: new Map() };
          sumFields.forEach(f => { item[f] = 0; });
          grouped.set(key, item);
        }
        sumFields.forEach(f => { item[f] += Number(r[f] || 0); });
        r.positionBreakdown.forEach(pos => {
          const current = item._positionMap.get(pos.label) || { ...pos, days: 0, amount: 0 };
          current.days += pos.days; current.amount += pos.amount;
          item._positionMap.set(pos.label, current);
        });
        item.dailyDetails.push(...r.dailyDetails);
        item.isSpare = item.isSpare && r.isSpare;
      });
      return [...grouped.values()].map(item => {
        item.positionBreakdown = [...item._positionMap.values()];
        if (item.positionBreakdown.length > 1) item.position = item.positionBreakdown.map(x => x.label).join(' / ');
        item.dailyDetails.sort((a, b) => String(a.dateString).localeCompare(String(b.dateString)));
        item.eligibleDiligence = !item.isSpare && item.leaveDays === 0 && item.diligenceDays >= Number(cfg.diligenceMinDays || 20);
        item.diligencePay = item.eligibleDiligence ? item.diligenceDays * Number(cfg.diligencePerDay || 0) : 0;
        item.totalPay = item.totalBase + item.totalOt125 + item.totalHolidayBase + item.totalOt250 + item.totalPositionPay + item.diligencePay;
        delete item._positionMap;
        return item;
      });
    });

    // ค่าแรงสแปร์ที่มาปฏิบัติงานในรอบที่เลือก (คิดต่อกะ ตามตั้งค่า wageConfig.spare)
    const spareWageSummaries = computed(() => {
      if (!isAdmin.value) return [];
      const cfg = wageConfig.value;
      const sc = { ...defaultWageConfig.spare, ...(cfg.spare || {}) };
      const cycleId = currentCycle.value.id;
      const people = new Map();
      spareArrivals.value
        .filter(rec => rec.date && cycleIdForRecordDate(rec.date) === cycleId && (rec.shift === 'D' || rec.shift === 'N'))
        .forEach(rec => {
          const key = rec.personId || normalizeSpareCode(rec.code) || normalizeSpareName(rec.name);
          let p = people.get(key);
          if (!p) {
            p = { key, code: rec.code || '', name: rec.name || '', shifts: 0, normalShifts: 0, phShifts: 0,
              totalBase: 0, totalOt125: 0, totalHolidayBase: 0, totalOt250: 0, totalPositionPay: 0, totalPay: 0,
              positionBreakdown: {}, dailyDetails: [] };
            people.set(key, p);
          }
          const isPH = isPublicHoliday(rec.date);
          const posKey = getPositionAllowanceKey(rec.positionName || '');
          const posRate = sc.usePositionRate ? Number((cfg.positionRates && cfg.positionRates[posKey]) || 0) : 0;
          const dayBase = isPH ? 0 : Number(sc.baseWage || 0);
          const dayOt125 = isPH ? 0 : Number(sc.otNormal || 0);
          const dayHolBase = isPH ? Number(sc.holidayWage || 0) : 0;
          const dayOt250 = isPH ? Number(sc.otHoliday || 0) : 0;
          p.shifts++;
          if (isPH) p.phShifts++; else p.normalShifts++;
          p.totalBase += dayBase; p.totalOt125 += dayOt125; p.totalHolidayBase += dayHolBase; p.totalOt250 += dayOt250;
          p.totalPositionPay += posRate;
          const total = dayBase + dayOt125 + dayHolBase + dayOt250 + posRate;
          p.totalPay += total;
          const label = getPositionAllowanceLabel(posKey);
          const pb = p.positionBreakdown[posKey] || (p.positionBreakdown[posKey] = { label, shifts: 0, rate: posRate, amount: 0 });
          pb.shifts++; pb.amount += posRate;
          p.dailyDetails.push({ date: rec.date, shift: rec.shift, isPH, position: rec.positionName || '-', total });
        });
      return [...people.values()]
        .map(p => ({ ...p, positionBreakdown: Object.values(p.positionBreakdown), dailyDetails: p.dailyDetails.sort((a, b) => a.date.localeCompare(b.date) || a.shift.localeCompare(b.shift)) }))
        .sort((a, b) => String(a.name).localeCompare(String(b.name), 'th'));
    });

    const spareWageTotals = computed(() => spareWageSummaries.value.reduce((acc, p) => {
      acc.shifts += p.shifts; acc.base += p.totalBase; acc.ot125 += p.totalOt125; acc.holBase += p.totalHolidayBase;
      acc.ot250 += p.totalOt250; acc.positionPay += p.totalPositionPay; acc.total += p.totalPay;
      return acc;
    }, { shifts: 0, base: 0, ot125: 0, holBase: 0, ot250: 0, positionPay: 0, total: 0 }));

    const wageGrandTotals = computed(() => {
      return wageSummaries.value.reduce((acc, r) => {
        if (r.isSpare) return acc;
        acc.workDays += r.workDays;
        acc.base += r.totalBase;
        acc.ot125 += r.totalOt125;
        acc.holBase += r.totalHolidayBase;
        acc.ot250 += r.totalOt250;
        acc.positionPay += r.totalPositionPay;
        acc.diligence += r.diligencePay;
        acc.total += r.totalPay;
        return acc;
      }, { workDays: 0, base: 0, ot125: 0, holBase: 0, ot250: 0, positionPay: 0, diligence: 0, total: 0 });
    });

    function fmtMoney(n) {
      return Number(n || 0).toLocaleString('th-TH', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
    }

    function exportWageCsv() {
      if (!isAdmin.value) return;
      if (!confirmWageInputsReady()) return;
      const cfg = wageConfig.value;
      const lines = [];
      lines.push([`สรุปอัตราค่าแรงและเงินเดือน ${currentCycle.value.name}`]);
      lines.push(['No.', 'รหัส', 'ชื่อ-สกุล', 'ตำแหน่งหลัก', 'วันปกติ', 'PH(ทั้งหมด)', 'มาทำ PH', 'หยุด PH', 'รวมวันทำงาน', 'วันลา', 'สลับจุด(วัน)',
        `ค่าแรงปกติ(${cfg.baseWage})`, `OT 1.25x(${cfg.otNormal})`, `ค่าแรง PH(${cfg.holidayWage})`, `OT 2.5x(${cfg.otHoliday})`,
        'ค่าตำแหน่งรวม', 'รายละเอียดค่าตำแหน่ง', `เบี้ยขยัน(${cfg.diligencePerDay}/วัน)`, 'รวมค่าแรงสุทธิ(บาท)', 'หมายเหตุ']);
      wageSummaries.value.forEach(r => {
        const bd = r.positionBreakdown.map(p => `${p.label} ${p.days}วันx${p.rate}=${p.amount}`).join(' | ');
        lines.push([
          r.displayNo, r.code || '-', r.name, r.position, r.normalDays, r.phDays, r.phDaysWorked, r.phDaysOff, r.workDays, r.leaveDays, r.swappedDays,
          r.totalBase, r.totalOt125, r.totalHolidayBase, r.totalOt250, r.totalPositionPay, bd, r.diligencePay, r.totalPay,
          r.isSpare ? 'ตำแหน่งว่าง (ไม่รวมในยอดรวม)' : ''
        ]);
      });
      const g = wageGrandTotals.value;
      lines.push(['', '', 'รวมทั้งหมด (เฉพาะคนประจำ)', '', '', '', '', '', g.workDays, '', '', g.base, g.ot125, g.holBase, g.ot250, g.positionPay, '', g.diligence, g.total, '']);
      const sp = spareWageSummaries.value;
      if (sp.length) {
        lines.push([]);
        lines.push(['ค่าแรงสแปร์ (บ.ต้นสังกัดจัดมา)']);
        lines.push(['No.', 'รหัส', 'ชื่อ-สกุล', 'จำนวนกะ', 'กะปกติ', 'กะ PH', 'ค่าแรงปกติ', 'OT 1.25x', 'ค่าแรง PH', 'OT 2.5x', 'ค่าตำแหน่งรวม', 'รายละเอียดค่าตำแหน่ง', 'รวมค่าแรงสุทธิ(บาท)']);
        sp.forEach((p, i) => lines.push([i + 1, p.code || '-', p.name, p.shifts, p.normalShifts, p.phShifts, p.totalBase, p.totalOt125, p.totalHolidayBase, p.totalOt250, p.totalPositionPay,
          p.positionBreakdown.map(x => `${x.label} ${x.shifts}กะx${x.rate}=${x.amount}`).join(' | '), p.totalPay]));
        const st = spareWageTotals.value;
        lines.push(['', '', 'รวมสแปร์', st.shifts, '', '', st.base, st.ot125, st.holBase, st.ot250, st.positionPay, '', st.total]);
        lines.push([]);
        lines.push(['', '', 'รวมทั้งหมด (ประจำ + สแปร์)', '', '', '', '', '', '', '', '', '', g.total + st.total]);
      }

      const blob = new Blob(['\ufeff' + lines.map(l => l.map(csvCell).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      const d = currentCycleDays.value;
      a.download = reportName('สรุปชั่วโมงการปฏิบัติงาน','',d[0]?.dateString,d[d.length-1]?.dateString)+'.csv';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    // ตรวจว่าอัตราค่าแรง/วันนักขัตฤกษ์เป็นค่าจริงจากระบบกลางก่อนพิมพ์หรือส่งออก
    function confirmWageInputsReady() {
      const problem = wageInputsProblem();
      if (!problem) return true;
      if (problem.block) {
        alert(`⛔ ยังพิมพ์/ส่งออกไม่ได้ เพราะข้อมูลที่ใช้คำนวณค่าแรงยังไม่พร้อม:\n${problem.text}\n\nกรุณารอสักครู่หรือโหลดหน้าใหม่ แล้วลองอีกครั้ง`);
        return false;
      }
      return confirm(`⚠️ พบข้อมูลที่ยังไม่ได้บันทึกในระบบกลาง:\n${problem.text}\n\nยอดค่าแรงอาจไม่ตรงกับที่ต้องการ ต้องการดำเนินการต่อหรือไม่?`);
    }

    function printWageSummary() {
      if (!isAdmin.value) return;
      if (!confirmWageInputsReady()) return;
      const d = currentCycleDays.value;
      printNamedReport(reportName('สรุปชั่วโมงการปฏิบัติงาน','',d[0]?.dateString,d[d.length-1]?.dateString));
    }

    // =========================================================================
    // DAILY CONTRACT CALCULATIONS
    // =========================================================================
    function getDailyContract(dateObj, shiftType, dateString = null) {
      const fixed = getFixedSlotGroups(dateObj, shiftType).reduce((sum, group) => sum + group.count, 0);
      const keyDate = dateString || fmtDate(dateObj);
      const planned = approvedDraftHeadcount(keyDate, shiftType);
      return Math.max(0, (planned === null ? fixed : planned) - getDailyReductionCodes(keyDate, shiftType).length);
    }

    // จำนวนคนที่ปฏิบัติงานจริงของกะนั้น = รปภ.ประจำที่มาทำงาน (ไม่นับตำแหน่งว่าง/โควตาสแปร์/คนลา) + สแปร์ที่บันทึกว่ามาจริง
    // (ตรงกับหน้า "สรุปการขอสแปร์": ขาด = ขอสแปร์ - สแปร์ที่มา)
    function getDailyActual(dayIdx, shiftType) {
      if (!scheduleData.value.length) return 0;
      const regular = scheduleData.value.reduce((acc, guard) => {
        const ds = currentCycleDays.value[dayIdx]?.dateString;
        if (guard.isSpare || rowOnDate(guard, ds).isSpare) return acc; // ตำแหน่งว่าง / แถว 40 ไม่ใช่คนจริง
        if (leaveShiftIndex.value[`${guard.no}|${ds}`]) return acc;
        const s = getEffectiveShift(guard, dayIdx, ds);
        return acc + ((s === shiftType || (shiftType === 'D' && s === 'PH')) ? 1 : 0);
      }, 0);
      const day = currentCycleDays.value[dayIdx];
      const arrived = day ? (arrivalsIndex.value[`${day.dateString}|${shiftType}`] || []).length : 0;
      return regular + arrived;
    }

    // ป้ายสถานะของยอดขาด: กะยังไม่จบ = "รอ" / กะจบแล้ว = "ขาด" (เหมือนหน้าสรุปการขอสแปร์)
    function getDailyGapLabel(dayIdx, shiftType) {
      const st = spareDayStats.value[dayIdx];
      return st && st[shiftType] && st[shiftType].status === 'pending' ? 'รอ' : 'ขาด';
    }

    function getDailySpareGap(dayIdx, dateObj, shiftType) {
      const contract = getDailyContract(dateObj, shiftType, currentCycleDays.value[dayIdx]?.dateString);
      const actual = getDailyActual(dayIdx, shiftType);
      return Math.max(0, contract - actual);
    }

    // ตารางเวรเริ่มต้นเป็นโหมดดูอย่างเดียว; Admin ต้องเปิดโหมดแก้ไขโดยตั้งใจก่อน
    async function beginScheduleEdit() {
      if (!isAdmin.value || scheduleEditMode.value) return;
      if (!gddlBoundaryLoaded.value || !scheduleRowsReady.value) { loadGddlBoundaryCycles(); alert('⏳ กำลังโหลดตารางเวรของสัปดาห์ที่คาบเกี่ยว กรุณารอสักครู่ก่อนแก้ไข'); return; }
      const rangeStart = parseDate(adminEditStartDate.value), rangeEnd = parseDate(adminEditEndDate.value);
      const rangeLength = Math.floor((rangeEnd - rangeStart) / 86400000) + 1;
      if (!adminEditDays.value.length || !Number.isFinite(rangeLength) || rangeLength > 62 || rangeLength < 1) { alert('กรุณาเลือกช่วงวันที่ถูกต้อง ไม่เกิน 62 วัน'); return; }
      if (!await loadCyclesForDays(adminEditDays.value)) { alert('โหลดตารางของช่วงวันที่เลือกไม่ครบ กรุณาตรวจการเชื่อมต่อแล้วลองอีกครั้ง'); return; }
      const draft = {}, originals = {};
      adminEditCycleIds.value.forEach(id => {
        const ctx = getCycleContext(id);
        if (!ctx) return;
        const rows = JSON.parse(JSON.stringify(ctx.rows));
        draft[id] = JSON.parse(JSON.stringify(rows));
        originals[id] = rows;
      });
      if (Object.keys(draft).length !== adminEditCycleIds.value.length) { alert('ไม่พบข้อมูลรอบเงินเดือนบางช่วงที่เลือก'); return; }
      adminEditDraftRows.value = draft;
      adminEditOriginalRows.value = originals;
      scheduleEditOriginal.value = JSON.parse(JSON.stringify(scheduleData.value));
      const today = fmtDate(new Date());
      const first = adminEditDays.value[0]?.dateString || '';
      const last = adminEditDays.value.at(-1)?.dateString || '';
      transferDate.value = today >= first && today <= last ? today : (today < first ? first : today);
      transferDrafts.value = [];
      scheduleEditDirty.value = false;
      adminEditLastChange.value = null;
      adminPastEditConfirmed.value = false;
      scheduleEditMode.value = true;
    }

    function scheduleEditHasChanges() {
      const changed = Object.keys(adminEditDraftRows.value).some(id => {
        const byNo = new Map((adminEditOriginalRows.value[id] || []).map(r => [Number(r.no), r]));
        return (adminEditDraftRows.value[id] || []).some(r => JSON.stringify(r.shifts) !== JSON.stringify(byNo.get(Number(r.no))?.shifts));
      });
      return changed || transferDrafts.value.length > 0;
    }

    function resetScheduleEditState() {
      scheduleEditMode.value = false;
      scheduleEditDirty.value = false;
      scheduleDraftStageSummary.value = '';
      scheduleEditOriginal.value = null;
      adminEditDraftRows.value = {};
      adminEditOriginalRows.value = {};
      adminPastEditConfirmed.value = false;
    }

    function changedAdminRowsByCycle() {
      const out = {};
      Object.keys(adminEditDraftRows.value).forEach(id => {
        const originals = new Map((adminEditOriginalRows.value[id] || []).map(r => [Number(r.no), r]));
        out[id] = (adminEditDraftRows.value[id] || []).filter(r => JSON.stringify(r.shifts) !== JSON.stringify(originals.get(Number(r.no))?.shifts));
      });
      return out;
    }

    function adminRangeGddlViolations(changedByCycle) {
      const changedPeople = new Set();
      Object.entries(changedByCycle).forEach(([id, rows]) => rows.forEach(r => {
        const original = (adminEditOriginalRows.value[id] || []).find(x => Number(x.no) === Number(r.no));
        if (!original) return;
        const cycle = payrollCycles.value.find(c => c.id === id);
        if (!cycle) return;
        const days = getCycleDays(cycle);
        r.shifts.forEach((shift, idx) => {
          if (shift === original.shifts[idx] || !days[idx]) return;
          const date = days[idx].dateString;
          [rowOnDate(r, date), rowOnDate(original, date)].forEach(person => {
            if (person && !person.isSpare && person.code) changedPeople.add(person.code);
          });
        });
      }));
      if (!changedPeople.size) return [];
      const rangeStart = parseDate(adminEditDays.value[0].dateString), rangeEnd = parseDate(adminEditDays.value.at(-1).dateString);
      rangeStart.setDate(rangeStart.getDate() - 6); rangeEnd.setDate(rangeEnd.getDate() + 6);
      // Validate against the same roster shown in the editor. When a transfer
      // is staged, using the untransferred draft rows here counts the worker at
      // their old post (and can count a D/N on a date that is H at the target).
      const ctxRows = id => transferDrafts.value.length
        ? draftTransferRowsForCycle(id)
        : (adminEditDraftRows.value[id] || getCycleContext(id)?.rows || []);
      const violations = [];
      changedPeople.forEach(code => {
        const work = [];
        for (let d = new Date(rangeStart); d <= rangeEnd; d.setDate(d.getDate() + 1)) {
          const ds = fmtDate(d), rows = ctxRows(cycleIdForDate(d));
          let match = null, shift = '-';
          for (const row of rows) {
            const person = rowOnDate(row, ds);
            if (!person.isSpare && person.code === code) {
              const cycle = payrollCycles.value.find(c => c.id === cycleIdForDate(d));
              if (!cycle) continue;
              const idx = utcDayNum(d.getFullYear(), d.getMonth(), d.getDate()) - utcDayNum(cycle.startYear, cycle.startMonthNum - 1, 23);
              match = person; shift = getEffectiveShift(row, idx, ds) || '-'; break;
            }
          }
          const hours = match ? gddlShiftHours(match.position, shift) : 0;
          work.push({ date: ds, hours });
        }
        const weeks = new Map();
        work.forEach(x => {
          const d = parseDate(x.date), monday = new Date(d); monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
          const key = fmtDate(monday), v = weeks.get(key) || { days: 0, hours: 0, dates: [] };
          if (x.hours > 0) { v.days++; v.hours += x.hours; v.dates.push(x.date); }
          weeks.set(key, v);
        });
        let run = 0, maxRun = 0;
        const consecutiveViolations = {};
        work.forEach((x, index) => {
          run = x.hours > 0 ? run + 1 : 0;
          maxRun = Math.max(maxRun, run);
          if (run >= 7) consecutiveViolations[work[index - 6].date] = 1;
        });
        const maxWeekDays = Math.max(0, ...[...weeks.values()].map(w => w.days));
        const maxWeek = Math.max(0, ...[...weeks.values()].map(w => w.hours));
        const weekViolations = [...weeks.entries()]
          .filter(([, value]) => value.days > GDDL_MAX_WEEK_DAYS || value.hours > GDDL_MAX_WEEK_HOURS)
          .map(([weekStart, value]) => ({ weekStart, days: value.days, hours: value.hours, dates: value.dates }));
        if (weekViolations.length || maxRun >= 7) {
          violations.push({ guard: { name: permanentStaff.value.find(p => p.code === code)?.name || code }, stats: { maxWeekDays, maxWeek, maxConsecutiveDays: maxRun, weekViolations, consecutiveViolations } });
        }
      });
      return violations;
    }

    function transferAssignmentsAtDate(date, priorMoves = []) {
      const assignments = new Map();
      if (!date) return assignments;
      const cycleId = cycleIdForDate(parseDate(date));
      const rows = adminEditDraftRows.value[cycleId] || (cycleId === currentCycle.value.id ? scheduleData.value : getCycleContext(cycleId)?.rows) || [];
      rows.filter(r => Number(r.no) >= 1 && Number(r.no) <= 39).forEach(r => {
        const p = rowOnDate(r, date);
        const seg = (r.segments || []).find(x => date >= x.startDate && date <= x.endDate);
        assignments.set(Number(r.no), p.isSpare ? null : { code: p.code || '', name: p.name || '', position: p.position || r.position, workHoursType: p.workHoursType || r.workHoursType, startDate: seg?.empStart || r.startDate || '' });
      });
      priorMoves.filter(m => m.effectiveDate <= date).forEach(m => {
        const person = assignments.get(Number(m.fromNo));
        assignments.set(Number(m.fromNo), null);
        const target = permanentStaff.value.find(slot => Number(slot.no) === Number(m.toNo));
        assignments.set(Number(m.toNo), person ? { ...person, position: target?.position || m.toPosition, workHoursType: person.workHoursType || target?.workHoursType || m.workHoursType, startDate: m.effectiveDate } : null);
      });
      return assignments;
    }
    const transferAssignments = computed(() => transferAssignmentsAtDate(transferDate.value, transferDrafts.value));
    const positionTransferHistory = computed(() => positionTransfers.value.slice()
      .sort((a, b) => String(b.effectiveDate).localeCompare(String(a.effectiveDate)) || String(b.timestamp || '').localeCompare(String(a.timestamp || '')))
      .slice(0, 15));
    const transferSourceOptions = computed(() => permanentStaff.value.filter(s => transferAssignments.value.get(Number(s.no))?.code)
      .map(s => ({ ...s, assigned: transferAssignments.value.get(Number(s.no)) })));
    const transferTargetOptions = computed(() => permanentStaff.value.filter(s => !transferAssignments.value.get(Number(s.no))));

    function draftTransferRowsForCycle(cycleId) {
      const cycle = payrollCycles.value.find(c => c.id === cycleId);
      if (!cycle) return [];
      const baseRows = adminEditDraftRows.value[cycleId] || getCycleContext(cycleId)?.rows || (cycleId === currentCycle.value.id ? scheduleData.value : []);
      if (!transferDate.value || !transferDrafts.value.length || !baseRows.length) return baseRows;
      const cycleDays = getCycleDays(cycle);
      const cycleStart = cycleDays[0]?.dateString, cycleEnd = cycleDays.at(-1)?.dateString;
      if (!cycleStart || !cycleEnd) return baseRows;
      let rows = baseRows;
      const orderedMoves = transferDrafts.value.map((move, index) => ({ ...move, _index: index }))
        .sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate) || a._index - b._index);
      orderedMoves.forEach(move => {
        if (move.effectiveDate > cycleEnd) return;
        const effectiveStart = move.effectiveDate < cycleStart ? cycleStart : move.effectiveDate;
        const beforeDateObject = parseDate(effectiveStart); beforeDateObject.setDate(beforeDateObject.getDate() - 1);
        const beforeDate = fmtDate(beforeDateObject);
        const updateSlot = (row, person, vacant) => {
          const sourceSegments = row.segments?.length ? row.segments : buildSlotSegments(permanentStaff.value.find(p => Number(p.no) === Number(row.no)) || row, cycleDays);
          const before = sourceSegments.flatMap(seg => {
            if (seg.endDate < effectiveStart) return [seg];
            return seg.startDate < effectiveStart ? [{ ...seg, endDate: beforeDate }] : [];
          });
          const after = vacant
            ? { key: `draft-vacant-${row.no}-${move.effectiveDate}`, isVacant: true, code: '', name: '[ตำแหน่งว่าง - รอสแปร์]', position: row.position, workHoursType: row.workHoursType, empStart: '', empEnd: '', startDate: effectiveStart, endDate: cycleEnd }
            : { key: `draft-${row.no}-${person.code}-${move.effectiveDate}`, isVacant: false, code: person.code, name: person.name, position: row.position, workHoursType: person.workHoursType || row.workHoursType, empStart: move.effectiveDate, empEnd: '', startDate: effectiveStart, endDate: cycleEnd };
          const segments = [...before, after], latest = segments[segments.length - 1];
          return { ...row, segments, code: latest.isVacant ? '' : latest.code, name: latest.name, isSpare: segments.every(x => x.isVacant) };
        };
        rows = rows.map(row => {
          if (Number(row.no) === Number(move.fromNo)) return updateSlot(row, null, true);
          if (Number(row.no) === Number(move.toNo)) return updateSlot(row, move, false);
          return row;
        });
      });
      return rows;
    }
    const scheduleAdminPreviewRows = computed(() => draftTransferRowsForCycle(currentCycle.value.id));

    function addPositionTransferDraft() {
      if (!isAdmin.value || !scheduleEditMode.value) return;
      const fromNo = Number(transferFromNo.value), toNo = Number(transferToNo.value);
      if (!transferDate.value || !fromNo || !toNo || fromNo === toNo) { alert('กรุณาเลือกวันที่ ตำแหน่งต้นทาง และตำแหน่งปลายทาง'); return; }
      if (transferDate.value < transferDateMin.value) { alert('วันที่มีผลต้องไม่ก่อนวันนี้ และต้องเพิ่มรายการตามลำดับวันที่จากน้อยไปมาก'); return; }
      const first = adminEditDays.value[0]?.dateString, last = adminEditDays.value.at(-1)?.dateString;
      if (!first || !last || transferDate.value < first || transferDate.value > last) { alert(`วันที่ย้ายต้องอยู่ในช่วงวันที่แก้ไข (${first || '-'} ถึง ${last || '-'})`); return; }
      const person = transferAssignments.value.get(fromNo);
      if (!person?.code) { alert('ตำแหน่งต้นทางไม่มีผู้ครองตำแหน่งในวันที่เลือก'); return; }
      if (transferAssignments.value.get(toNo)) { alert('ตำแหน่งปลายทางยังมีผู้ครองตำแหน่ง กรุณาจัดการย้ายออกก่อน'); return; }
      if (transferDrafts.value.some(m => m.code === person.code && m.effectiveDate === transferDate.value)) { alert('รายชื่อนี้ถูกจัดย้ายในวันนี้แล้ว'); return; }
      const source = permanentStaff.value.find(x => Number(x.no) === fromNo);
      const target = permanentStaff.value.find(x => Number(x.no) === toNo);
      transferDrafts.value.push({ fromNo, toNo, code: person.code, name: person.name, fromPosition: source?.position || person.position, toPosition: target?.position || '', workHoursType: person.workHoursType || '', personStartDate: person.startDate || transferDate.value, effectiveDate: transferDate.value });
      transferFromNo.value = ''; transferToNo.value = ''; scheduleEditDirty.value = true;
    }

    function removePositionTransferDraft(index) {
      if (!isAdmin.value) return;
      transferDrafts.value.splice(index, 1);
      if (transferDate.value < transferDateMin.value) transferDate.value = transferDateMin.value;
      scheduleEditDirty.value = scheduleEditHasChanges() || transferDrafts.value.length > 0;
    }

    function buildTransferRosterResult() {
      const nextStaff = permanentStaff.value.map(p => ({ ...p }));
      const nextFormer = formerStaff.value.map(p => ({ ...p }));
      const ordered = transferDrafts.value.map((move, index) => ({ ...move, _index: index }))
        .sort((a, b) => a.effectiveDate.localeCompare(b.effectiveDate) || a._index - b._index);
      const applied = [], touched = new Set();
      for (const move of ordered) {
        const assignments = transferAssignmentsAtDate(move.effectiveDate, applied);
        const person = assignments.get(Number(move.fromNo));
        if (!person?.code || person.code !== move.code) return { ok: false, error: `${move.name} ไม่ได้อยู่ที่ No.${move.fromNo} ในวันที่ ${formatDisplayDate(move.effectiveDate)}` };
        if (assignments.get(Number(move.toNo))) return { ok: false, error: `No.${move.toNo} ยังมีผู้ครองตำแหน่งในวันที่ ${formatDisplayDate(move.effectiveDate)}` };
        const sourceSlot = nextStaff.find(p => Number(p.no) === Number(move.fromNo));
        const dayBefore = parseDate(move.effectiveDate); dayBefore.setDate(dayBefore.getDate() - 1);
        const targetSlot = nextStaff.find(p => Number(p.no) === Number(move.toNo));
        if (!sourceSlot || !targetSlot) return { ok: false, error: 'ไม่พบตำแหน่งต้นทางหรือปลายทางในทะเบียน' };
        nextFormer.unshift({
          archiveId: `${person.code}_transfer_${move.effectiveDate}_${Date.now()}_${move.fromNo}`,
          no: Number(move.fromNo), position: sourceSlot.position, code: person.code, name: person.name,
          startDate: person.startDate || move.personStartDate || '', endDate: fmtDate(dayBefore),
          workHoursType: person.workHoursType || sourceSlot.workHoursType, status: 'TRANSFERRED',
          transferredFromNo: Number(move.fromNo), transferredToNo: Number(move.toNo)
        });
        applied.push(move);
        touched.add(Number(move.fromNo)); touched.add(Number(move.toNo));
      }
      const lastDate = ordered.at(-1)?.effectiveDate;
      if (lastDate) {
        const finalAssignments = transferAssignmentsAtDate(lastDate, applied);
        for (const no of touched) {
          const idx = nextStaff.findIndex(p => Number(p.no) === no), slot = nextStaff[idx];
          const person = finalAssignments.get(no);
          nextStaff[idx] = person
            ? { ...slot, code: person.code, name: person.name, isVacant: false, startDate: person.startDate || lastDate, endDate: '' }
            : { ...slot, code: '', name: '', isVacant: true, startDate: '', endDate: '' };
        }
      }
      const activeCodes = nextStaff.filter(p => !p.isVacant).map(p => p.code).filter(Boolean);
      if (new Set(activeCodes).size !== activeCodes.length) return { ok: false, error: 'ผลลัพธ์มีรหัสพนักงานซ้ำ กรุณาตรวจรายการย้าย' };
      return { ok: true, staff: nextStaff, former: nextFormer };
    }

    function scheduleAdminViolations(rows, transferResult = null) {
      const result = transferResult || buildTransferRosterResult();
      if (!result.ok) return [{ guard: { name: result.error }, stats: { maxWeekDays: 0, maxWeek: 0, maxConsecutiveDays: 0 } }];
      const people = new Map(transferDrafts.value.map(move => [String(move.code || '').trim(), move]));
      const violations = [];
      people.forEach((move, code) => {
        if (!code) return;
        // Compare the same person's date-by-date roster before and after the
        // staged transfer. D/N alone count toward GDDL; H/R/PH break work runs.
        const before = adminEmployeeGddlMetrics(code, false);
        const after = adminEmployeeGddlMetrics(code, true);
        const weekViolations = Object.entries(after.weeks || {})
          .filter(([, week]) => week.days > GDDL_MAX_WEEK_DAYS || week.hours > GDDL_MAX_WEEK_HOURS)
          .map(([weekStart, week]) => ({ weekStart, days: week.days, hours: week.hours, dates: week.dates || [] }));
        const consecutiveViolations = (after.sevenDayStarts || []).reduce((out, start) => (out[start] = 1, out), {});
        const exceeds = weekViolations.length > 0 || after.maxConsecutiveDays >= 7;
        if (exceeds && adminGddlViolationWorsened(before, after)) {
          violations.push({ guard: { code, name: move.name || code }, stats: {
            maxWeekDays: after.maxWeekDays, maxWeek: after.maxWeekHours,
            maxConsecutiveDays: after.maxConsecutiveDays, weekViolations, consecutiveViolations
          } });
        }
      });
      return violations;
    }

    async function saveScheduleEdits() {
      if (!isAdmin.value || !scheduleEditMode.value) return;
      if (!gddlBoundaryLoaded.value || !scheduleRowsReady.value) { alert('⏳ กำลังโหลดข้อมูลตารางเวรสำหรับตรวจ GDDL กรุณารอสักครู่'); return; }
      const changedByCycle = changedAdminRowsByCycle();
      const changedRows = Object.values(changedByCycle).flat();
      const hasTransfers = transferDrafts.value.length > 0;
      const transferResult = hasTransfers ? buildTransferRosterResult() : null;
      if (transferResult && !transferResult.ok) { alert(`⚠️ บันทึกการย้ายไม่ได้: ${transferResult.error}`); return; }
      const violations = [...adminRangeGddlViolations(changedByCycle), ...(hasTransfers ? scheduleAdminViolations(scheduleAdminPreviewRows.value, transferResult) : [])];
      if (violations.length) {
        const explain = x => {
          const weekly = (x.stats.weekViolations || []).map(w => {
            const weekEnd = parseDate(w.weekStart); weekEnd.setDate(weekEnd.getDate() + 6);
            return `สัปดาห์ ${formatDisplayDate(w.weekStart)}–${formatDisplayDate(fmtDate(weekEnd))}: ${w.days} วัน / ${w.hours} ชม. [${w.dates.map(formatDisplayDate).join(', ')}]`;
          });
          const consecutive = Object.keys(x.stats.consecutiveViolations || {}).map(start => {
            const end = parseDate(start); end.setDate(end.getDate() + 6);
            return `ทำงานต่อเนื่องครบ 7 วัน ${formatDisplayDate(start)}–${formatDisplayDate(fmtDate(end))}`;
          });
          return `${x.guard.name}: สูงสุด ${x.stats.maxWeekDays} วัน / ${x.stats.maxWeek} ชม. ต่อสัปดาห์ · ติดกันสูงสุด ${x.stats.maxConsecutiveDays || 0} วัน${weekly.length ? `\n  ${weekly.join('\n  ')}` : ''}${consecutive.length ? `\n  ${consecutive.join('\n  ')}` : ''}`;
        };
        alert('⚠️ บันทึกไม่ได้ เพราะมีตารางเกิน GDDL 5/2 หรือทำงานต่อเนื่องครบ 7 วัน:\n' + violations.slice(0, 8).map(explain).join('\n'));
        return;
      }
      if (!changedRows.length && !hasTransfers) { resetScheduleEditState(); alert('ไม่มีการเปลี่ยนแปลง'); return; }
      const changedCycleIds = Object.keys(changedByCycle).filter(id => changedByCycle[id].length);
      const transferSummary = [...new Set(transferDrafts.value.map(m => m.effectiveDate))].sort().map(formatDisplayDate).join(', ');
      const summary = `${changedRows.length ? `\n- แก้ตาราง ${changedRows.length} ตำแหน่ง ใน ${changedCycleIds.length} รอบเงินเดือน (${changedCycleIds.join(', ')})` : ''}${hasTransfers ? `\n- ย้ายตำแหน่ง ${transferDrafts.value.length} รายการ วันที่มีผล ${transferSummary}` : ''}`;
      if (!confirm('ยืนยันบันทึกการแก้ไขตารางและย้ายตำแหน่งหรือไม่?' + summary + '\nการบันทึกจะมีผลกับตารางจริงและประวัติพนักงาน')) return;

      let nextStaff = transferResult?.staff || permanentStaff.value.map(p => ({ ...p }));
      let nextFormer = transferResult?.former || formerStaff.value.map(p => ({ ...p }));
      if (hasTransfers) {
        if (!gddlBoundaryLoaded.value) { alert('ยังโหลดข้อมูล GDDL ไม่ครบ จึงยังบันทึกการย้ายตำแหน่งไม่ได้'); return; }
      }
      const firstTransferDate = hasTransfers ? [...new Set(transferDrafts.value.map(m => m.effectiveDate))].sort()[0] : '';
      const transferRecord = hasTransfers ? { id: `transfer_${firstTransferDate}_${Date.now()}`, effectiveDate: firstTransferDate, effectiveDates: [...new Set(transferDrafts.value.map(m => m.effectiveDate))].sort(), transfers: transferDrafts.value.map(m => ({ ...m })), createdBy: currentUser.value?.name || currentUser.value?.username || 'Admin', timestamp: new Date().toISOString(), status: 'APPLIED' } : null;
      try {
        const afterRows = {}, nextAdminDocs = {}, existingAdminDocsByCycle = {}, detailGroups = [];
        let changedCellCount = 0;
        const revisionId = `schedule_edit_${Date.now()}`;
        const createdAt = new Date().toISOString();
        for (const [cycleId, rows] of Object.entries(changedByCycle)) {
          if (!rows.length) continue;
          const cycle = payrollCycles.value.find(item => item.id === cycleId);
          if (!cycle) throw new Error(`ไม่พบข้อมูลงวด ${cycleId}`);
          let existingDocs;
          if (CLOUD_ENABLED) {
            const snap = await fbDb.collection('scheduleAdminEdits').doc(cycleId).collection('rows').get();
            existingAdminDocsByCycle[cycleId] = snap.docs.map(doc => doc.data());
            existingDocs = rows.map(row => ({ no: Number(row.no), data: existingAdminDocsByCycle[cycleId].find(doc => Number(doc.no) === Number(row.no)) || null }));
          } else {
            const localDocs = safeParse(`sws_admin_schedule_${cycleId}`, []);
            const all = Array.isArray(localDocs) ? localDocs : [];
            existingAdminDocsByCycle[cycleId] = all;
            existingDocs = rows.map(row => ({ no: Number(row.no), data: all.find(doc => Number(doc.no) === Number(row.no)) || null }));
          }
          const afterEntries = [];
          const baselineRows = buildCycleRows(cycle), cycleDays = getCycleDays(cycle);
          for (const editedRow of rows) {
            const oldDoc = existingDocs.find(doc => doc.no === Number(editedRow.no))?.data || null;
            const overrides = adminShiftOverrideMap(oldDoc, cycle, editedRow.no);
            const baseline = baselineRows.find(row => Number(row.no) === Number(editedRow.no));
            const original = (adminEditOriginalRows.value[cycleId] || []).find(row => Number(row.no) === Number(editedRow.no));
            const cells = [];
            editedRow.shifts.forEach((shift, index) => {
              if (!original || !cycleDays[index] || shift === original.shifts[index]) return;
              const date = cycleDays[index].dateString;
              if (baseline && shift === baseline.shifts[index]) delete overrides[date];
              else overrides[date] = shift;
              const person = rowOnDate(adminEditRowForCell(editedRow.no, date) || editedRow, date);
              cells.push({ date, before: original.shifts[index] || '-', after: shift || '-', code: person?.code || '', name: person?.name || '', position: person?.position || editedRow.position });
              changedCellCount++;
            });
            if (cells.length) detailGroups.push({ cycleId, no: Number(editedRow.no), position: editedRow.position, cells });
            const afterDoc = Object.keys(overrides).length
              ? { no: Number(editedRow.no), shiftOverrides: overrides, updatedAt: createdAt, updatedBy: currentUser.value?.name || currentUser.value?.username || 'Admin' }
              : null;
            afterEntries.push({ no: Number(editedRow.no), data: afterDoc ? plain(afterDoc) : null });
          }
          afterRows[cycleId] = afterEntries;
          const oldList = existingAdminDocsByCycle[cycleId] || [];
          nextAdminDocs[cycleId] = [...oldList.filter(doc => !rows.some(row => Number(row.no) === Number(doc.no))), ...afterEntries.filter(entry => entry.data).map(entry => entry.data)];
        }
        const historyRecord = changedRows.length ? {
          revisionId, action: 'EDIT', cycleIds: changedCycleIds, createdAt,
          createdBy: currentUser.value?.name || currentUser.value?.username || 'Admin',
          summary: `แก้ไข ${changedCellCount} ช่อง ใน ${detailGroups.length} แถว${hasTransfers ? ` · มีรายการย้ายตำแหน่ง ${transferDrafts.value.length} รายการแยกตามวันที่` : ''}`,
          changedCellCount, details: detailGroups,
          transferCount: hasTransfers ? transferDrafts.value.length : 0
        } : null;
        if (CLOUD_ENABLED) {
          const batch = fbDb.batch();
          Object.entries(afterRows).forEach(([cycleId, entries]) => entries.forEach(entry => {
            const ref = fbDb.collection('scheduleAdminEdits').doc(cycleId).collection('rows').doc(String(entry.no));
            if (entry.data) batch.set(ref, plain(entry.data)); else batch.delete(ref);
          }));
          if (historyRecord) batch.set(fbDb.collection('scheduleAdminEditHistory').doc(revisionId), plain(historyRecord));
          if (hasTransfers) {
            batch.set(fbDb.collection('roster').doc('history'), { staff: plain(nextFormer) });
            batch.set(fbDb.collection('roster').doc('main'), { staff: plain(nextStaff) });
            batch.set(fbDb.collection('positionTransfers').doc(transferRecord.id), plain(transferRecord));
          }
          await batch.commit();
          Object.entries(nextAdminDocs).forEach(([cycleId, docs]) => {
            const cycle = payrollCycles.value.find(item => item.id === cycleId);
            scheduleAdminRowsCache.value = { ...scheduleAdminRowsCache.value, [cycleId]: docs };
            if (cycle) {
              const merged = overlayRows(buildCycleRows(cycle), legacyScheduleRowsCache.value[cycleId] || [], cycle, docs);
              if (cycleId === currentCycle.value.id) scheduleData.value = merged;
              else cloudCycleCache.value = { ...cloudCycleCache.value, [cycleId]: merged };
            }
          });
        } else {
          Object.entries(nextAdminDocs).forEach(([cycleId, docs]) => localStorage.setItem(`sws_admin_schedule_${cycleId}`, JSON.stringify(docs)));
          if (historyRecord) {
            const localHistory = safeParse('sws_admin_schedule_history', []);
            const updatedHistory = [historyRecord, ...(Array.isArray(localHistory) ? localHistory : [])];
            localStorage.setItem('sws_admin_schedule_history', JSON.stringify(updatedHistory));
            scheduleEditHistory.value = updatedHistory.filter(item => item.cycleIds?.includes(currentCycle.value.id)).slice(0, 50);
          }
          if (hasTransfers) {
            localStorage.setItem('sws_permanent_staff', JSON.stringify(nextStaff));
            localStorage.setItem('sws_former_staff', JSON.stringify(nextFormer));
            const all = [...positionTransfers.value, transferRecord]; localStorage.setItem('sws_position_transfers', JSON.stringify(all)); positionTransfers.value = all;
          }
        }
      } catch (e) {
        cloudWriteError(e); alert('⚠️ บันทึกไม่สำเร็จ ข้อมูลจริงยังไม่ได้เปลี่ยน กรุณาตรวจสอบสิทธิ์ Firebase Rules'); return;
      }
      if (hasTransfers) { permanentStaff.value = nextStaff; formerStaff.value = nextFormer; positionTransfers.value = [...positionTransfers.value, transferRecord]; }
      if (!CLOUD_ENABLED) Object.keys(nextAdminDocs).forEach(cycleId => {
        const cycle = payrollCycles.value.find(item => item.id === cycleId);
        if (!cycle) return;
        const normalRows = safeParse(`sws_schedule_v3_${cycleId}`, null);
        const base = Array.isArray(normalRows) ? normalRows : buildCycleRows(cycle);
        applyRosterHistoryToCycle(base, cycle);
        applyLocalAdminOverrides(base, cycle);
        if (cycleId === currentCycle.value.id) scheduleData.value = base;
      });
      if (hasTransfers) applyRosterHistoryToCycle(scheduleData.value, currentCycle.value);
      syncRowsWithRoster(scheduleData.value);
      transferDrafts.value = []; transferFromNo.value = ''; transferToNo.value = '';
      resetScheduleEditState();
      if (changedRows.length) await loadScheduleEditHistory();
      alert(hasTransfers ? `✅ บันทึกการย้ายตำแหน่ง ${transferRecord.transfers.length} รายการแล้ว\nวันที่มีผล: ${transferRecord.effectiveDates.map(formatDisplayDate).join(', ')}` : '✅ บันทึกการแก้ไขตารางเวรแล้ว');
    }

    async function loadScheduleEditHistory() {
      if (!isAdmin.value) return;
      scheduleEditHistoryError.value = '';
      try {
        if (CLOUD_ENABLED) {
          const snap = await fbDb.collection('scheduleAdminEditHistory')
            .where('cycleIds', 'array-contains', currentCycle.value.id).get();
          scheduleEditHistory.value = snap.docs.map(doc => doc.data())
            .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
        } else {
          const all = safeParse('sws_admin_schedule_history', []);
          scheduleEditHistory.value = (Array.isArray(all) ? all : [])
            .filter(item => item.cycleIds?.includes(currentCycle.value.id))
            .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''))).slice(0, 50);
        }
      } catch (e) {
        console.warn('โหลดประวัติการแก้ไขตารางไม่ได้', e);
        scheduleEditHistoryError.value = 'โหลดประวัติไม่ได้ กรุณาตรวจว่า Firebase Rules อนุญาต Admin ใช้งาน scheduleAdminEditHistory แล้ว';
      }
    }

    async function rollbackLatestScheduleEdit(revision = scheduleEditRollbackTarget.value) {
      if (!isAdmin.value || !revision || revision.action !== 'EDIT') return;
      const confirmed = confirm(`ยืนยันย้อนคืนรายการแก้ไขตารางล่าสุดหรือไม่?\n${revision.summary || revision.revisionId}\n\nระบบจะคืนเฉพาะช่องกะที่รายการนี้แก้ โดยไม่เปลี่ยน Draft ตารางปกติ และไม่ย้อนรายการย้ายตำแหน่ง`);
      if (!confirmed) return;
      try {
        const relatedHistory = [];
        if (CLOUD_ENABLED) {
          for (const cycleId of revision.cycleIds || []) {
            const snap = await fbDb.collection('scheduleAdminEditHistory').where('cycleIds', 'array-contains', cycleId).get();
            relatedHistory.push(...snap.docs.map(doc => doc.data()));
          }
        } else {
          const all = safeParse('sws_admin_schedule_history', []);
          relatedHistory.push(...(Array.isArray(all) ? all : []));
        }
        const rolledBack = new Set(relatedHistory.filter(item => item.action === 'ROLLBACK' && item.rollbackOf).map(item => item.rollbackOf));
        if (rolledBack.has(revision.revisionId)) { alert('รายการนี้ถูกย้อนคืนไปแล้ว'); await loadScheduleEditHistory(); return; }
        for (const cycleId of revision.cycleIds || []) {
          const newerActive = relatedHistory.some(item => item.cycleIds?.includes(cycleId) && item.action === 'EDIT'
            && !rolledBack.has(item.revisionId) && String(item.createdAt || '') > String(revision.createdAt || ''));
          if (newerActive) { alert(`ยังย้อนรายการนี้ไม่ได้ เพราะรอบ ${cycleId} มีรายการแก้ไขใหม่กว่าที่ยังไม่ถูกย้อนคืน กรุณาย้อนรายการล่าสุดก่อน`); return; }
        }
        const rollbackId = `schedule_rollback_${Date.now()}`;
        const rollbackRecord = {
          revisionId: rollbackId, action: 'ROLLBACK', rollbackOf: revision.revisionId,
          cycleIds: revision.cycleIds || [], createdAt: new Date().toISOString(),
          createdBy: currentUser.value?.name || currentUser.value?.username || 'Admin',
          summary: `ย้อนคืนรายการแก้ไข ${revision.revisionId} · คืนค่า ${revision.changedCellCount || 0} ช่อง`,
          changedCellCount: revision.changedCellCount || 0,
          details: (revision.details || []).map(group => ({ ...group, cells: (group.cells || []).map(cell => ({ date: cell.date, before: cell.after, after: cell.before })) })),
          transferCount: 0
        };
        const rollbackRows = {}, nextAdminDocsByCycle = {};
        for (const cycleId of revision.cycleIds || []) {
          const cycle = payrollCycles.value.find(item => item.id === cycleId);
          if (!cycle) throw new Error(`ไม่พบข้อมูลงวด ${cycleId}`);
          let currentDocs;
          if (CLOUD_ENABLED) {
            const snap = await fbDb.collection('scheduleAdminEdits').doc(cycleId).collection('rows').get();
            currentDocs = snap.docs.map(doc => doc.data());
          } else {
            const localDocs = safeParse(`sws_admin_schedule_${cycleId}`, []);
            currentDocs = Array.isArray(localDocs) ? localDocs : [];
          }
          const nextDocs = [...currentDocs];
          const changedRows = [];
          const baselineRows = buildCycleRows(cycle), cycleDays = getCycleDays(cycle);
          for (const group of (revision.details || []).filter(item => item.cycleId === cycleId)) {
            const idx = nextDocs.findIndex(doc => Number(doc.no) === Number(group.no));
            const currentDoc = idx >= 0 ? nextDocs[idx] : null;
            const overrides = adminShiftOverrideMap(currentDoc, cycle, group.no);
            for (const cell of group.cells || []) {
              const dayIndex = cycleDays.findIndex(day => day.dateString === cell.date);
              if (dayIndex < 0) continue;
              const baseline = baselineRows.find(row => Number(row.no) === Number(group.no));
              if (baseline && cell.before === baseline.shifts[dayIndex]) delete overrides[cell.date];
              else if (['D', 'N', 'H', 'PH', 'L'].includes(cell.before)) overrides[cell.date] = cell.before;
              else delete overrides[cell.date];
            }
            const restored = Object.keys(overrides).length
              ? { ...(currentDoc || {}), no: Number(group.no), shiftOverrides: overrides, updatedAt: rollbackRecord.createdAt, updatedBy: rollbackRecord.createdBy }
              : null;
            if (idx >= 0) {
              if (restored) nextDocs[idx] = restored;
              else nextDocs.splice(idx, 1);
            } else if (restored) nextDocs.push(restored);
            changedRows.push({ no: Number(group.no), data: restored });
          }
          rollbackRows[cycleId] = changedRows;
          nextAdminDocsByCycle[cycleId] = nextDocs;
        }
        if (CLOUD_ENABLED) {
          const batch = fbDb.batch();
          Object.entries(rollbackRows).forEach(([cycleId, entries]) => entries.forEach(entry => {
            const ref = fbDb.collection('scheduleAdminEdits').doc(cycleId).collection('rows').doc(String(entry.no));
            if (entry.data) batch.set(ref, plain(entry.data)); else batch.delete(ref);
          }));
          batch.set(fbDb.collection('scheduleAdminEditHistory').doc(rollbackId), plain(rollbackRecord));
          await batch.commit();
        }
        for (const [cycleId, nextDocs] of Object.entries(nextAdminDocsByCycle)) {
          scheduleAdminRowsCache.value = { ...scheduleAdminRowsCache.value, [cycleId]: nextDocs };
          if (!CLOUD_ENABLED) localStorage.setItem(`sws_admin_schedule_${cycleId}`, JSON.stringify(nextDocs));
          const cycle = payrollCycles.value.find(item => item.id === cycleId);
          if (cycle) {
            const normalRows = CLOUD_ENABLED ? (legacyScheduleRowsCache.value[cycleId] || []) : (safeParse(`sws_schedule_v3_${cycleId}`, null) || []);
            const base = normalRows.length ? JSON.parse(JSON.stringify(normalRows)) : buildCycleRows(cycle);
            const restored = overlayRows(base, CLOUD_ENABLED ? normalRows : [], cycle, nextDocs);
            if (cycleId === currentCycle.value.id) scheduleData.value = restored;
            else if (CLOUD_ENABLED) cloudCycleCache.value = { ...cloudCycleCache.value, [cycleId]: restored };
          }
        }
        if (!CLOUD_ENABLED) {
          const all = safeParse('sws_admin_schedule_history', []);
          const updated = [rollbackRecord, ...(Array.isArray(all) ? all : [])];
          localStorage.setItem('sws_admin_schedule_history', JSON.stringify(updated));
        }
        await loadScheduleEditHistory();
        alert('✅ ย้อนคืนรายการแก้ไขแล้ว ตารางกลับไปใช้ค่าก่อนรายการนั้น โดย Draft ปกติไม่ถูกเปลี่ยน');
      } catch (e) {
        console.warn('ย้อนคืนรายการแก้ไขตารางไม่สำเร็จ', e);
        cloudWriteError(e);
        alert('⚠️ ย้อนคืนไม่สำเร็จ ข้อมูลตารางยังไม่เปลี่ยน กรุณาตรวจสิทธิ์ Firebase Rules ของ scheduleAdminEdits และ scheduleAdminEditHistory');
      }
    }

    function cancelScheduleEdits() {
      if (!scheduleEditMode.value) return;
      if ((scheduleEditHasChanges() || transferDrafts.value.length) && !confirm('ยกเลิกการแก้ไขและทิ้งการเปลี่ยนแปลงที่ยังไม่บันทึกหรือไม่?')) return;
      if (scheduleEditOriginal.value) scheduleData.value = scheduleEditOriginal.value;
      transferDrafts.value = []; transferFromNo.value = ''; transferToNo.value = '';
      resetScheduleEditState();
    }

    function finishScheduleEditBeforeNavigation() {
      if (!scheduleEditMode.value) return true;
      if (!scheduleEditHasChanges()) { resetScheduleEditState(); return true; }
      if (!gddlBoundaryLoaded.value || !scheduleRowsReady.value) { alert('⏳ กำลังโหลดข้อมูลตารางเวรสำหรับตรวจ GDDL กรุณารอสักครู่'); return false; }
      if (transferDrafts.value.length) {
        const transferResult = buildTransferRosterResult();
        if (!transferResult.ok) { alert(`⚠️ รายการย้ายตำแหน่งไม่ถูกต้อง: ${transferResult.error}`); return false; }
      }
      const violations = scheduleAdminViolations(scheduleAdminPreviewRows.value);
      if (violations.length) {
        alert('⚠️ ยังออกจากโหมดแก้ไขไม่ได้ เพราะมีตารางเกิน GDDL 5/2 หรือทำงานต่อเนื่องครบ 7 วัน:\n' + violations.slice(0, 8).map(x => `${x.guard.name}: ${x.stats.maxWeekDays} วัน / ${x.stats.maxWeek} ชม. / ติดกันสูงสุด ${x.stats.maxConsecutiveDays || 0} วัน`).join('\n'));
        return false;
      }
      // ให้หน้าบันทึกยืนยันการเปลี่ยนแปลงเพียงจุดเดียว แล้วคงหน้าไว้จนกว่าผู้ใช้เลือกนำทางอีกครั้ง
      saveScheduleEdits();
      return false;
    }

    function editShift(guard, sIdx) {
      if (!isAdmin.value || !scheduleEditMode.value) return;
      const day = currentCycleDays.value[sIdx];
      if (day && getEffectiveShift(guard, sIdx, day.dateString) === 'R') {
        alert('⚠️ วันนี้ถูกลดจุดและแสดงเป็น R แล้ว หากต้องการเปลี่ยนกะ กรุณายกเลิกการลดจุดของวันนั้นก่อน');
        return;
      }
      if (day && leaveShiftIndex.value[`${guard.no}|${day.dateString}`]) {
        alert('⚠️ วันที่นี้มีรายการแจ้งลาอยู่ กรุณาแก้ไขหรือยกเลิกรายการลาในหัวข้อแจ้งคนลาก่อน');
        return;
      }
      const current = guard.shifts[sIdx];
      const choices = ['D', 'N', 'H'];
      const currentIdx = choices.indexOf(current);
      const nextIdx = currentIdx < 0 ? 0 : (currentIdx + 1) % choices.length;
      const statGuard = day
        ? (personRowsOf(guard).find(p => day.dateString >= (p.segStart || '0000-01-01') && day.dateString <= (p.segEnd || '9999-12-31')) || guard)
        : guard;
      const beforeStats = weeklyHoursStats(statGuard);
      guard.shifts[sIdx] = choices[nextIdx];
      const afterStats = weeklyHoursStats(statGuard);
      if (day) {
        const monday = parseDate(day.dateString);
        monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
        const weekKey = fmtDate(monday);
        const beforeWeek = beforeStats.weeks.find(w => w.weekStart === weekKey);
        const afterWeek = afterStats.weeks.find(w => w.weekStart === weekKey);
        const exceeds = afterWeek && (afterWeek.hours > GDDL_MAX_WEEK_HOURS || afterWeek.workDays > GDDL_MAX_WEEK_DAYS);
        const increased = !beforeWeek || afterWeek.hours > beforeWeek.hours || afterWeek.workDays > beforeWeek.workDays;
        const createdConsecutiveViolation = Object.keys(afterStats.consecutiveViolations || {}).some(start => !(beforeStats.consecutiveViolations || {})[start]);
        if ((exceeds && increased) || createdConsecutiveViolation) {
          guard.shifts[sIdx] = current;
          alert(createdConsecutiveViolation
            ? `⚠️ เปลี่ยนกะไม่ได้ เพราะจะทำให้ ${statGuard.name} ทำงานต่อเนื่องครบ 7 วัน ซึ่งเกินเกณฑ์`
            : `⚠️ เปลี่ยนกะไม่ได้ เพราะจะทำให้ ${statGuard.name} ทำงาน ${afterWeek.workDays} วัน / ${afterWeek.hours} ชม. ในสัปดาห์นี้ เกินเกณฑ์ GDDL 5/2`);
          return;
        }
      }
      scheduleEditDirty.value = scheduleEditHasChanges();
    }

    function countShifts(guard, shiftChar) {
      if (!guard || !guard.shifts) return 0;
      return guard.shifts.filter((_, idx) => getEffectiveShift(guard, idx, currentCycleDays.value[idx]?.dateString) === shiftChar).length;
    }

    function getGddlWeekWindowDays() {
      const cycleDays = currentCycleDays.value;
      if (!cycleDays.length) return [];
      const start = parseDate(cycleDays[0].dateString);
      // ถอยไปอีก 1 สัปดาห์ เพื่อตรวจการทำงานต่อเนื่อง 7 วันที่เริ่มก่อนสัปดาห์แรกของรอบ
      start.setDate(start.getDate() - ((start.getDay() + 6) % 7) - 7);
      const end = parseDate(cycleDays[cycleDays.length - 1].dateString);
      end.setDate(end.getDate() + (6 - ((end.getDay() + 6) % 7)));
      const days = [];
      for (const d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) days.push({ date: new Date(d) });
      return days;
    }

    async function loadGddlBoundaryCycles() {
      if (!CLOUD_ENABLED) { gddlBoundaryLoaded.value = true; return; }
      gddlBoundaryLoaded.value = false;
      let loaded = false;
      try { loaded = await loadCyclesForDays(getGddlWeekWindowDays()); }
      finally { gddlBoundaryLoaded.value = loaded; }
    }

    // คิดสัปดาห์เต็ม จันทร์-อาทิตย์ แม้ช่วงนั้นจะข้ามรอบเงินเดือน
    function weeklyHoursStats(guard, rowsOverride = null, cycleRowsOverride = null) {
      if (!guard || !guard.shifts) return { total: 0, maxWeek: 0, maxWeekDays: 0, maxConsecutiveDays: 0, consecutiveViolations: {}, weeks: [] };
      const days = currentCycleDays.value;
      const hrs = guard.shifts.map((_, idx) => gddlShiftHours(guard.position, getEffectiveShift(guard, idx, days[idx]?.dateString)));
      const total = hrs.reduce((a, b) => a + b, 0);
      const weekStarts = new Map();
      days.forEach(day => {
        const monday = parseDate(day.dateString);
        monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
        weekStarts.set(fmtDate(monday), monday);
      });
      const workedDates = new Set();
      const ctxCache = {};
      const ctxFor = id => (id in ctxCache ? ctxCache[id] : (ctxCache[id] = cycleRowsOverride && cycleRowsOverride[id]
        ? { rows: cycleRowsOverride[id], startDayNum: utcDayNum(payrollCycles.value.find(c => c.id === id).startYear, payrollCycles.value.find(c => c.id === id).startMonthNum - 1, 23) }
        : (id === currentCycle.value.id && rowsOverride
          ? { rows: rowsOverride, startDayNum: utcDayNum(currentCycle.value.startYear, currentCycle.value.startMonthNum - 1, 23) }
          : getCycleContext(id))));
      // สัปดาห์ก่อนสัปดาห์แรกของรอบ: ใช้นับ 'วันต่อเนื่อง' เท่านั้น ไม่นำไปคิดชั่วโมง/วันต่อสัปดาห์ของรอบนี้
      const firstMondayStr = [...weekStarts.keys()].sort()[0];
      if (firstMondayStr) {
        const prevMonday = parseDate(firstMondayStr);
        prevMonday.setDate(prevMonday.getDate() - 7);
        for (let i = 0; i < 7; i++) {
          const date = new Date(prevMonday);
          date.setDate(date.getDate() + i);
          const ds = fmtDate(date);
          const ctx = ctxFor(cycleIdForDate(date));
          const row = ctx && findPersonRow(ctx.rows, guard, ds);
          if (!row) continue;
          const idx = utcDayNum(date.getFullYear(), date.getMonth(), date.getDate()) - ctx.startDayNum;
          if (gddlShiftHours(rowOnDate(row, ds).position || guard.position, getEffectiveShift(row, idx, ds)) > 0) workedDates.add(ds);
        }
      }
      const weeks = [...weekStarts.entries()].map(([weekStart, monday]) => {
        let hours = 0, workDays = 0;
        const workDates = [];
        for (let i = 0; i < 7; i++) {
          const date = new Date(monday);
          date.setDate(date.getDate() + i);
          const dateString = fmtDate(date);
          const ctx = ctxFor(cycleIdForDate(date));
          const row = ctx && findPersonRow(ctx.rows, guard, dateString);
          if (!row) continue;
          const idx = utcDayNum(date.getFullYear(), date.getMonth(), date.getDate()) - ctx.startDayNum;
          const shift = getEffectiveShift(row, idx, dateString);
          const shiftHour = gddlShiftHours(rowOnDate(row, dateString).position || guard.position, shift);
          hours += shiftHour;
          if (shiftHour > 0) { workDays++; workedDates.add(dateString); workDates.push(dateString); }
        }
        return { weekStart, hours, workDays, workDates };
      });
      const consecutiveViolations = {};
      let maxConsecutiveDays = 0, consecutiveDays = 0, previousDate = null;
      [...workedDates].sort().forEach(dateString => {
        const date = parseDate(dateString);
        consecutiveDays = previousDate && date.getTime() - previousDate.getTime() === 86400000 ? consecutiveDays + 1 : 1;
        maxConsecutiveDays = Math.max(maxConsecutiveDays, consecutiveDays);
        // รายงานเฉพาะการครบ 7 วันที่ไปสิ้นสุดภายในสัปดาห์ของรอบนี้ (ไม่ย้อนไปตัดสินสัปดาห์ของรอบก่อนหน้า)
        if (consecutiveDays >= 7 && dateString >= firstMondayStr) {
          const windowStart = new Date(date);
          windowStart.setDate(windowStart.getDate() - 6);
          consecutiveViolations[fmtDate(windowStart)] = 1;
        }
        previousDate = date;
      });
      return {
        total,
        maxWeek: Math.max(0, ...weeks.map(w => w.hours)),
        maxWeekDays: Math.max(0, ...weeks.map(w => w.workDays)),
        maxConsecutiveDays, consecutiveViolations,
        weeks
      };
    }

    // บุคคลทั้งหมดในตารางรอบนี้ (ตำแหน่งที่มีหลายคนในรอบจะแยกเป็นรายบุคคล)
    const schedulePersons = computed(() => scheduleData.value.flatMap(personRowsOf).map((person, index) => ({ ...person, displayNo: index + 1 })));

    const scheduleGddlStats = computed(() => new Map(
      schedulePersons.value.filter(g => !g.isSpare && !g.isReliefPool).map(g => [g.key || String(g.no), weeklyHoursStats(g)])
    ));

    // สถิติ GDDL ของแถวตำแหน่ง: ถ้ามีหลายคนในรอบ ให้รวมเป็นค่าที่แย่ที่สุด
    function getScheduleGddlStats(guard) {
      const empty = { maxWeek: 0, maxWeekDays: 0, maxConsecutiveDays: 0, consecutiveViolations: {}, weeks: [] };
      const list = personRowsOf(guard).filter(p => !p.isSpare)
        .map(p => scheduleGddlStats.value.get(p.key || String(p.no))).filter(Boolean);
      if (!list.length) return empty;
      if (list.length === 1) return list[0];
      return {
        maxWeek: Math.max(...list.map(x => x.maxWeek)),
        maxWeekDays: Math.max(...list.map(x => x.maxWeekDays)),
        maxConsecutiveDays: Math.max(...list.map(x => x.maxConsecutiveDays || 0)),
        consecutiveViolations: Object.assign({}, ...list.map(x => x.consecutiveViolations || {})),
        weeks: list.flatMap(x => x.weeks)
      };
    }

    function checkGDDL(guard) {
      if (!guard || guard.isSpare || guard.isReliefPool || !gddlBoundaryLoaded.value || !scheduleRowsReady.value) return false;
      const stats = getScheduleGddlStats(guard);
      return stats.maxWeek <= GDDL_MAX_WEEK_HOURS && stats.maxWeekDays <= GDDL_MAX_WEEK_DAYS && Object.keys(stats.consecutiveViolations || {}).length === 0;
    }

    function isWeekend(dateObj) {
      const d = dateObj.getDay();
      return d === 0 || d === 6;
    }

    function getShiftStyle(shift, isDateSelected = false) {
      if (isDateSelected) {
        switch (shift) {
          case 'D': return 'bg-amber-300 text-amber-950 border-amber-500 ring-1 ring-amber-400 font-black';
          case 'N': return 'bg-indigo-300 text-indigo-950 border-indigo-500 ring-1 ring-indigo-400 font-black';
          case 'H': return 'bg-slate-300 text-slate-700 border-slate-400 ring-1 ring-slate-400 font-bold';
          case 'R': return 'bg-rose-300 text-rose-950 border-rose-500 ring-1 ring-rose-400 font-black';
          case 'L': return 'bg-red-300 text-red-950 border-red-500 ring-1 ring-red-400 font-black';
          case 'PH': return 'bg-purple-300 text-purple-950 border-purple-500 ring-1 ring-purple-400 font-black';
          default: return 'bg-amber-100 text-slate-900 ring-1 ring-amber-300';
        }
      }
      switch (shift) {
        case 'D': return 'bg-amber-100/90 text-amber-950 border-amber-300';
        case 'N': return 'bg-indigo-100/90 text-indigo-950 border-indigo-300';
        case 'H': return 'bg-slate-200/80 text-slate-500 border-slate-300';
        case 'R': return 'bg-rose-100 text-rose-900 border-rose-300';
        case 'L': return 'bg-red-200 text-red-950 border-red-300';
        case 'PH': return 'bg-purple-200 text-purple-950 border-purple-300';
        default: return 'bg-white text-slate-700';
      }
    }

    // Guard Individual Tab state
    const selectedGuardNo = ref(1);
    const selectedGuard = computed(() => {
      const list = schedulePersons.value;
      return list.find(g => String(g.key || g.no) === String(selectedGuardNo.value)) || list[0];
    });

    const guardWorkHoursText = computed(() => {
      if (!selectedGuard.value) return '';
      return getPositionWorkHours(selectedGuard.value.position, 'D').text;
    });

    // จำนวนวันลาของ guard ที่เลือก ในรอบที่แสดงอยู่
    const selectedGuardLeaveDays = computed(() => {
      if (!selectedGuard.value) return 0;
      const g = selectedGuard.value;
      // นับจาก leaveRecords เฉพาะในรอบที่เปิดอยู่
      const fromLeave = currentCycleLeaves.value.filter(r => r.guardNo === g.no
        && (!g.segStart || (r.date >= g.segStart && r.date <= g.segEnd))).length;
      // นับจากเซลล์ที่เป็น L ในตาราง (กรณีแก้ไขตรงๆ)
      const fromShift = (g.shifts || []).filter((_, idx) => getEffectiveShift(g, idx, currentCycleDays.value[idx]?.dateString) === 'L').length;
      return Math.max(fromLeave, fromShift);
    });

    const selectedGuardStats = computed(() => {
      if (!selectedGuard.value) return null;
      const st = weeklyHoursStats(selectedGuard.value);
      return { total: st.total, maxWeek: st.maxWeek, maxWeekDays: st.maxWeekDays, maxConsecutiveDays: st.maxConsecutiveDays, ok: st.maxWeek <= GDDL_MAX_WEEK_HOURS && st.maxWeekDays <= GDDL_MAX_WEEK_DAYS && Object.keys(st.consecutiveViolations || {}).length === 0 };
    });

    function selectTab(tab) {
      if (tab !== currentTab.value && !finishScheduleEditBeforeNavigation()) return;
      if (tab === 'invoice' && !isAdmin.value) return;
      if (tab === 'schedule_admin' && !isAdmin.value) { alert('🔒 หน้าแก้ไขตารางเวรสงวนสิทธิ์เฉพาะ Admin'); return; }
      if (tab === 'billing' && !isAdmin.value) {
        alert('🔒 หัวข้อ "สรุปชั่วโมงการปฏิบัติงาน" สงวนสิทธิ์เฉพาะ Admin (Site Manager) เท่านั้น ตามข้อกำหนดข้อ 7');
        return;
      }
      if (tab === 'schedule_print' && !isAdmin.value) {
        alert('🔒 หัวข้อ "สรุปตารางเวรและสแปร์" สงวนสิทธิ์เฉพาะ Admin (Site Manager) เท่านั้น');
        return;
      }
      if (tab === 'permanent_roster' && !isAdmin.value) {
        alert('🔒 หัวข้อ "จัดการ รปภ.ประจำ" สงวนสิทธิ์เฉพาะ Admin (Site Manager) เท่านั้น');
        return;
      }
      if (tab === 'spare_registry' && !isAdmin.value) {
        alert('🔒 หัวข้อ "ทะเบียนสแปร์" สงวนสิทธิ์เฉพาะ Admin (Site Manager) เท่านั้น');
        return;
      }
      if (tab === 'wage_summary' && !isAdmin.value) {
        alert('🔒 หัวข้อ "อัตราค่าแรง" สงวนสิทธิ์เฉพาะ Admin (Site Manager) เท่านั้น');
        return;
      }
      if (tab === 'position_swap' && !isSupervisor.value) {
        alert('🔒 หัวข้อ "สลับจุด" สำหรับ Supervisor / Admin เท่านั้น กรุณาเข้าสู่ระบบก่อน');
        return;
      }
      if (tab === 'sign_sheet' && !isSupervisor.value) {
        alert('🔒 หัวข้อ "ใบลงชื่อเข้าปฏิบัติหน้าที่" สำหรับ Supervisor / Admin เท่านั้น กรุณาเข้าสู่ระบบก่อน');
        return;
      }
      if (tab === 'invoice') {
        invoice.initialize();
      }
      if (tab === 'billing' || tab === 'schedule_print') {
        cloudCycleCache.value = {}; // เข้าหน้าวางบิล/พิมพ์ตารางทุกครั้ง โหลดตารางรอบอื่นจากระบบกลางใหม่
        loadBillingCycles();
        loadCyclesForDays(schedRangeDays.value);
      }
      if (tab === 'sign_sheet') {
        const today = fmtDate(new Date());
        signStartDate.value = today;
        signEndDate.value = today;
        cloudCycleCache.value = {};
        loadCyclesForDays(signRangeDays.value);
      }
      currentTab.value = tab;
      if (tab === 'schedule_admin') requestAnimationFrame(updateAdminStickyOffset);
      if (tab === 'schedule_admin') { loadScheduleEditHistory(); loadScheduleDrafts(); }
    }

    // =========================================================================
    // CLOUD SYNC (Firestore) — โครงสร้างข้อมูล:
    //   users/{uid}                    บัญชี + สิทธิ์ (role/status)
    //   roster/main                    { staff: [...] }  ทะเบียน รปภ.ประจำ 39 ตำแหน่ง
    //   settings/holidays              { list: [...] }   วันนักขัตฤกษ์
    //   leaveRecords/{id}              บันทึกคนลา/คนแทน
    //   schedules/{cycleId}/rows/{no}  แถวตารางเวรที่ถูกแก้ไข (แถวที่ไม่เคยแก้ใช้ค่าจากแพทเทิร์น)
    // =========================================================================
    const cloudCycleCache = ref({});
    const legacyScheduleRowsCache = ref({});
    let unsubRows = null;
    let unsubAdminRows = null;
    let unsubApprovedSchedulePlan = null;
    let rowsCycleId = null;

    function cloudWriteError(e) {
      console.warn('เขียน Firestore ไม่สำเร็จ', e);
      if (e && e.code === 'permission-denied') {
        alert('⛔ ไม่มีสิทธิ์บันทึกข้อมูล (ยังไม่ได้เข้าสู่ระบบ / บัญชีถูกระงับ / ยังไม่ได้รับอนุมัติ)\nข้อมูลบนหน้าจอจะถูกคืนค่าตามระบบกลาง');
      } else {
        alert('⚠️ บันทึกข้อมูลขึ้นระบบกลางไม่สำเร็จ กรุณาตรวจสอบอินเทอร์เน็ตแล้วลองใหม่');
      }
    }

    function cloudWrite(promise) {
      Promise.resolve(promise).catch(cloudWriteError);
    }

    // แบ่งเขียนทีละ 20 รายการ (ลดความเสี่ยงชน limit ของ Rules ที่ใช้ get() ตรวจสิทธิ์)
    function commitOps(ops) {
      const CHUNK = 20;
      const jobs = [];
      for (let i = 0; i < ops.length; i += CHUNK) {
        const batch = fbDb.batch();
        ops.slice(i, i + CHUNK).forEach(fn => fn(batch));
        jobs.push(batch.commit());
      }
      return Promise.all(jobs);
    }

    async function commitOpsSequential(ops) {
      const CHUNK = 20;
      for (let i = 0; i < ops.length; i += CHUNK) {
        const batch = fbDb.batch();
        ops.slice(i, i + CHUNK).forEach(fn => fn(batch));
        await batch.commit();
      }
    }

    function cloudSaveRows(cycleId, rows) {
      if (!currentUser.value) return; // รปภ.ทั่วไปแก้ไม่ได้ (Rules บังคับอีกชั้น)
      const col = fbDb.collection('schedules').doc(cycleId).collection('rows');
      cloudWrite(commitOps(rows.map(r => batch => batch.set(col.doc(String(r.no)), plain(r)))));
    }

    async function cloudSaveAdminRows(cycleId, rows) {
      if (!isAdmin.value) throw new Error('Admin only');
      if (!CLOUD_ENABLED) {
        localStorage.setItem(`sws_admin_schedule_${cycleId}`, JSON.stringify(rows));
        return;
      }
      const col = fbDb.collection('scheduleAdminEdits').doc(cycleId).collection('rows');
      await commitOps(rows.map(r => batch => batch.set(col.doc(String(r.no)), plain(r))));
    }

    // แก้แถวของรอบใดก็ได้ในระบบกลาง (ใช้ตอนยกเลิกการลาของรอบที่ไม่ได้เปิดอยู่)
    async function cloudPatchRow(cycleId, no, mutate) {
      const cycle = payrollCycles.value.find(c => c.id === cycleId);
      if (!cycle) return;
      try {
        const ref = fbDb.collection('schedules').doc(cycleId).collection('rows').doc(String(no));
        const snap = await ref.get();
        const row = snap.exists ? snap.data() : buildCycleRows(cycle).find(r => r.no === no);
        if (!row) return;
        if (mutate(row)) await ref.set(plain(row));
      } catch (e) {
        cloudWriteError(e);
      }
    }

    // นำแถวที่แก้ไขในระบบกลางมาทับแถวจากแพทเทิร์น; รอบย้อนหลังยึดข้อมูลบุคคลตามประวัติ
    function overlayRows(base, cloudRows, cycle, adminRows = []) {
      const len = getCycleDays(cycle).length;
      cloudRows.forEach(cr => {
        if (!cr || !Array.isArray(cr.shifts) || cr.shifts.length !== len) return;
        const i = base.findIndex(r => Number(r.no) === Number(cr.no));
        if (i !== -1) base[i] = cr;
      });
      if (cycle.id === currentCycle.value.id) syncRowsWithRoster(base);
      else applyRosterHistoryToCycle(base, cycle);
      // An approved recurring Draft is the baseline for its effective dates;
      // sparse Admin edits remain the final, date-specific override.
      applyApprovedRecurringDraft(base, cycle);
      // Admin edits are sparse date overrides over the ordinary schedule.
      // Never replace a full row or modify the normal Draft schedule document.
      applyAdminScheduleOverrides(base, adminRows, cycle);
      return base;
    }

    function subscribeCycleRows(cycle) {
      if (unsubRows) { unsubRows(); unsubRows = null; }
      if (unsubAdminRows) { unsubAdminRows(); unsubAdminRows = null; }
      rowsCycleId = cycle.id;
      const refresh = () => {
        if (rowsCycleId !== cycle.id) return;
        const legacy = legacyScheduleRowsCache.value[cycle.id] || [];
        const adminRows = scheduleAdminRowsCache.value[cycle.id] || [];
        scheduleData.value = overlayRows(buildCycleRows(cycle), legacy, cycle, adminRows);
        scheduleRowsReady.value = true;
        cloudStatus.value = 'online';
      };
      unsubRows = fbDb.collection('schedules').doc(cycle.id).collection('rows').onSnapshot(snap => {
        if (rowsCycleId !== cycle.id || snap.metadata.hasPendingWrites) return;
        legacyScheduleRowsCache.value = { ...legacyScheduleRowsCache.value, [cycle.id]: snap.docs.map(d => d.data()) };
        refresh();
      }, err => {
        console.warn('อ่านตารางเวรจากระบบกลางไม่ได้', err);
        scheduleRowsReady.value = false;
        cloudStatus.value = 'error';
      });
      unsubAdminRows = fbDb.collection('scheduleAdminEdits').doc(cycle.id).collection('rows').onSnapshot(snap => {
        if (rowsCycleId !== cycle.id || snap.metadata.hasPendingWrites) return;
        scheduleAdminRowsCache.value = { ...scheduleAdminRowsCache.value, [cycle.id]: snap.docs.map(d => d.data()) };
        refresh();
      }, err => {
        console.warn('อ่านตารางแก้ไข Admin ไม่ได้', err);
        cloudStatus.value = 'error';
      });
    }

    // โหลดตารางของรอบอื่นที่ช่วงวางบิลคาบเกี่ยว (รอบที่เปิดอยู่ใช้ข้อมูลสดอยู่แล้ว)
    function loadBillingCycles() {
      return loadCyclesForDays(billingDays.value);
    }

    async function loadCyclesForDays(days) {
      if (!CLOUD_ENABLED) return true;
      let allLoaded = true;
      const ids = new Set();
      days.forEach(d => ids.add(cycleIdForDate(d.date)));
      for (const id of ids) {
        if (id === currentCycle.value.id) continue;
        const cycle = payrollCycles.value.find(c => c.id === id);
        if (!cycle) { allLoaded = false; continue; }
        try {
          const [snap, adminSnap] = await Promise.all([
            fbDb.collection('schedules').doc(id).collection('rows').get(),
            fbDb.collection('scheduleAdminEdits').doc(id).collection('rows').get()
          ]);
          const adminDocs = adminSnap.docs.map(d => d.data());
          scheduleAdminRowsCache.value = { ...scheduleAdminRowsCache.value, [id]: adminDocs };
          cloudCycleCache.value = {
            ...cloudCycleCache.value,
            [id]: overlayRows(buildCycleRows(cycle), snap.docs.map(d => d.data()), cycle, adminDocs)
          };
        } catch (e) {
          console.warn('โหลดตารางรอบ ' + id + ' ไม่ได้', e);
          allLoaded = false;
        }
      }
      return allLoaded;
    }

    function startCloudListeners() {
      const onErr = what => err => {
        console.warn('อ่านข้อมูลจากระบบกลางไม่ได้: ' + what, err);
        cloudStatus.value = 'error';
        const code = String(err && err.code || '');
        const detail = code.includes('permission-denied')
          ? 'Firebase ปฏิเสธสิทธิ์อ่านข้อมูล (permission-denied)'
          : (code ? `Firebase แจ้ง ${code}` : 'เชื่อมต่อ Firebase ไม่สำเร็จ');
        if (what === 'sparePeople') {
          sparePeopleLoadError.value = detail + ' — ตรวจว่าได้ Publish firestore.rules ที่อนุญาตให้อ่าน /sparePeople แล้ว จากนั้นรีโหลดหน้า';
          sparePeopleReady.value = true;
        } else if (what === 'spareArrivals') {
          spareArrivalsLoadError.value = detail + ' — ตรวจการเชื่อมต่อและสิทธิ์อ่าน spareArrivals แล้วรีโหลดหน้า';
          spareArrivalsReady.value = true;
        } else if (what === 'regular_spares') {
          regularSparesLoadError.value = detail + ' — ตรวจการเชื่อมต่อและสิทธิ์อ่าน settings/regular_spares แล้วรีโหลดหน้า';
          regularSparesReady.value = true;
        }
      };

      fbDb.collection('roster').doc('main').onSnapshot(snap => {
        if (snap.metadata.hasPendingWrites) return;
        const staff = snap.exists ? snap.data().staff : null;
        if (Array.isArray(staff) && staff.length) permanentStaff.value = staff;
        syncRowsWithRoster(scheduleData.value);
        const refreshed = { ...cloudCycleCache.value };
        Object.keys(refreshed).forEach(id => {
          const cycle = payrollCycles.value.find(item => item.id === id);
          if (cycle) refreshed[id] = applyRosterHistoryToCycle(refreshed[id], cycle);
        });
        cloudCycleCache.value = refreshed;
        cloudStatus.value = 'online';
      }, onErr('roster'));

      fbDb.collection('roster').doc('history').onSnapshot(snap => {
        if (snap.metadata.hasPendingWrites) return;
        const staff = snap.exists ? snap.data().staff : null;
        if (Array.isArray(staff)) {
          formerStaff.value = staff;
          syncRowsWithRoster(scheduleData.value);
          const refreshed = { ...cloudCycleCache.value };
          Object.keys(refreshed).forEach(id => {
            const cycle = payrollCycles.value.find(item => item.id === id);
            if (cycle) refreshed[id] = applyRosterHistoryToCycle(refreshed[id], cycle);
          });
          cloudCycleCache.value = refreshed;
        }
        cloudStatus.value = 'online';
      }, onErr('roster history'));

      fbDb.collection('settings').doc('holidays').onSnapshot(snap => {
        if (snap.metadata.hasPendingWrites) return;
        const list = snap.exists ? snap.data().list : null;
        if (Array.isArray(list)) { publicHolidays.value = list; holidaysStatus.value = 'ok'; }
        else holidaysStatus.value = 'missing';
        cloudStatus.value = 'online';
      }, err => { holidaysStatus.value = 'error'; onErr('holidays')(err); });

      fbDb.collection('settings').doc('daily_reductions').onSnapshot(snap => {
        if (snap.metadata.hasPendingWrites) return;
        const records = snap.exists ? snap.data().records : null;
        dailyReductions.value = records && typeof records === 'object' && !Array.isArray(records) ? records : {};
        dailyReductionsReady.value = true;
        cloudStatus.value = 'online';
      }, onErr('daily_reductions'));

      fbDb.collection('leaveRecords').onSnapshot(snap => {
        if (snap.metadata.hasPendingWrites) return;
        leaveRecords.value = snap.docs
          .map(d => d.data())
          .sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')));
        leaveRecordsReady.value = true;
        cloudStatus.value = 'online';
      }, onErr('leaveRecords'));

      fbDb.collection('spareArrivals').onSnapshot(snap => {
        // ใช้ข้อมูล snapshot ได้แม้มี write ค้างในเครื่อง: Firestore ไม่ส่ง metadata-only event
        // โดยค่าเริ่มต้น หาก return ตรงนี้ readiness อาจค้างจนกว่าจะมีข้อมูลเปลี่ยนอีกครั้ง
        spareArrivals.value = snap.docs.map(d => d.data());
        spareArrivalsReady.value = true;
        spareArrivalsLoadError.value = '';
        sortSpareArrivals();
        cloudStatus.value = 'online';
      }, onErr('spareArrivals'));

      fbDb.collection('settings').doc('regular_spares').onSnapshot(snap => {
        const list = snap.exists ? snap.data().list : null;
        if (Array.isArray(list)) regularSpares.value = list;
        regularSparesReady.value = true;
        regularSparesLoadError.value = '';
      }, onErr('regular_spares'));

      fbDb.collection('sparePeople').onSnapshot(snap => {
        sparePeople.value = snap.docs.map(d => d.data());
        sparePeopleReady.value = true;
        sparePeopleLoadError.value = '';
        cloudStatus.value = 'online';
      }, onErr('sparePeople'));

      // One-shot fallback: if a live listener never emits its first event,
      // fetch the three datasets directly so the registry cannot wait forever.
      retrySpareRegistryLoads();

      fbDb.collection('positionTransfers').onSnapshot(snap => {
        if (snap.metadata.hasPendingWrites) return;
        positionTransfers.value = snap.docs.map(d => d.data())
          .sort((a, b) => String(a.effectiveDate).localeCompare(String(b.effectiveDate)) || String(a.timestamp || '').localeCompare(String(b.timestamp || '')));
        cloudStatus.value = 'online';
      }, onErr('positionTransfers'));

      fbDb.collection('positionSwaps').onSnapshot(snap => {
        if (snap.metadata.hasPendingWrites) return;
        positionSwaps.value = snap.docs.map(d => d.data());
        positionSwapsReady.value = true;
        sortPositionSwaps();
        cloudStatus.value = 'online';
      }, onErr('positionSwaps'));

      refreshWageSubscription();
    }

    async function retrySpareRegistryLoads() {
      if (!CLOUD_ENABLED || spareRegistryRetrying.value) return;
      spareRegistryRetrying.value = true;
      sparePeopleReady.value = false;
      spareArrivalsReady.value = false;
      regularSparesReady.value = false;
      sparePeopleLoadError.value = '';
      spareArrivalsLoadError.value = '';
      regularSparesLoadError.value = '';
      const timedGet = async (label, requestFactory) => {
        let timer;
        try {
          return await Promise.race([
            // เรียก get() ภายใน try เสมอ เพื่อจับทั้งกรณี throw ทันทีและ Promise reject
            Promise.resolve().then(requestFactory),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), 12000); })
          ]);
        } catch (err) {
          const code = String(err && err.code || '');
          const detail = err && err.message === 'timeout'
            ? 'หมดเวลารอ Firebase ตอบกลับ (12 วินาที)'
            : code.includes('permission-denied')
              ? 'Firebase ปฏิเสธสิทธิ์อ่านข้อมูล (permission-denied)'
              : (code ? `Firebase แจ้ง ${code}` : 'เชื่อมต่อ Firebase ไม่สำเร็จ');
          const help = label === 'ทะเบียนบุคคล'
            ? 'ตรวจ Rules ของ /sparePeople และการเชื่อมต่อ'
            : label === 'ประวัติการมาปฏิบัติงาน'
              ? 'ตรวจ Rules ของ /spareArrivals และการเชื่อมต่อ'
              : 'ตรวจ Rules ของ settings/regular_spares และการเชื่อมต่อ';
          const message = `${detail} — ${help}`;
          if (label === 'ทะเบียนบุคคล') { sparePeopleLoadError.value = message; sparePeopleReady.value = true; }
          else if (label === 'ประวัติการมาปฏิบัติงาน') { spareArrivalsLoadError.value = message; spareArrivalsReady.value = true; }
          else { regularSparesLoadError.value = message; regularSparesReady.value = true; }
          throw err;
        } finally { clearTimeout(timer); }
      };
      const jobs = [
        timedGet('ทะเบียนบุคคล', () => fbDb.collection('sparePeople').get()).then(snap => {
          sparePeople.value = snap.docs.map(d => d.data()); sparePeopleReady.value = true; sparePeopleLoadError.value = '';
        }),
        timedGet('ประวัติการมาปฏิบัติงาน', () => fbDb.collection('spareArrivals').get()).then(snap => {
          spareArrivals.value = snap.docs.map(d => d.data()); spareArrivalsReady.value = true; spareArrivalsLoadError.value = ''; sortSpareArrivals();
        }),
        timedGet('รายชื่อสแปร์ประจำ', () => fbDb.collection('settings').doc('regular_spares').get()).then(snap => {
          const list = snap.exists ? snap.data().list : null; regularSpares.value = Array.isArray(list) ? list : [];
          regularSparesReady.value = true; regularSparesLoadError.value = '';
        })
      ];
      await Promise.allSettled(jobs);
      spareRegistryRetrying.value = false;
    }

    // Admin: ย้ายข้อมูลที่เคยแก้ไว้ใน localStorage ของเครื่องนี้ ขึ้นระบบกลาง (ทำครั้งเดียว)
    async function migrateLocalToCloud() {
      if (!CLOUD_ENABLED || !isAdmin.value) return;
      if (!confirm('ย้ายข้อมูลที่บันทึกไว้ในเครื่องนี้ขึ้นระบบกลางหรือไม่?\n\n- ทะเบียน รปภ.ประจำ ประวัติพนักงานพ้นสภาพ วันนักขัตฤกษ์ และรายการลดจุดรายวัน จะทับข้อมูลในระบบกลาง\n- ข้อมูลคนลา สแปร์ และแถวตารางเวรที่เคยแก้ไขจะถูกอัปโหลด\n- บัญชีผู้ใช้เดิมในเครื่อง (รหัสผ่านแบบเก่า) จะไม่ถูกย้าย\n- ข้อมูลในเครื่องยังอยู่เหมือนเดิม')) return;

      const sum = { staff: 0, former: 0, holidays: 0, reductions: 0, leaves: 0, spares: 0, rows: 0, cycles: 0 };
      try {
        const staff = safeParse('sws_permanent_staff', null);
        if (Array.isArray(staff) && staff.length) {
          await fbDb.collection('roster').doc('main').set({ staff: plain(staff) });
          sum.staff = staff.length;
        }
        const former = safeParse('sws_former_staff', []);
        if (Array.isArray(former) && former.length) {
          await fbDb.collection('roster').doc('history').set({ staff: plain(former) });
          sum.former = former.length;
        }
        const hol = safeParse('sws_public_holidays', null);
        if (Array.isArray(hol)) {
          await fbDb.collection('settings').doc('holidays').set({ list: plain(hol) });
          sum.holidays = hol.length;
        }
        const reductions = safeParse('sws_daily_reductions', null);
        if (reductions && typeof reductions === 'object' && !Array.isArray(reductions)) {
          await fbDb.collection('settings').doc('daily_reductions').set({ records: plain(reductions) });
          sum.reductions = Object.keys(reductions).length;
        }
        const leaves = safeParse('sws_leave_records', []);
        if (Array.isArray(leaves) && leaves.length) {
          await commitOps(leaves.map(r => batch => batch.set(fbDb.collection('leaveRecords').doc(String(r.id)), plain(r))));
          sum.leaves = leaves.length;
        }
        const spares = safeParse('sws_spare_arrivals', []);
        if (Array.isArray(spares) && spares.length) {
          await commitOps(spares.map(r => batch => batch.set(fbDb.collection('spareArrivals').doc(String(r.id)), plain(r))));
          sum.spares = spares.length;
        }
        const keys = [];
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (k && k.indexOf('sws_schedule_v3_') === 0) keys.push(k);
        }
        for (const key of keys) {
          const cycleId = key.replace('sws_schedule_v3_', '');
          const cycle = payrollCycles.value.find(c => c.id === cycleId);
          const rows = safeParse(key, null);
          if (!cycle || !Array.isArray(rows)) continue;
          const base = buildCycleRows(cycle);
          const changed = rows.filter(r => {
            const b = base.find(x => x.no === r.no);
            return b && Array.isArray(r.shifts) && (JSON.stringify(b.shifts) !== JSON.stringify(r.shifts) || r.replacementName);
          });
          if (!changed.length) continue;
          const col = fbDb.collection('schedules').doc(cycleId).collection('rows');
          await commitOps(changed.map(r => batch => batch.set(col.doc(String(r.no)), plain(r))));
          sum.rows += changed.length;
          sum.cycles++;
        }
        alert(`✅ ย้ายข้อมูลขึ้นระบบกลางสำเร็จ\n- รายชื่อ รปภ.ประจำ: ${sum.staff} ตำแหน่ง\n- ประวัติพนักงานพ้นสภาพ: ${sum.former} รายการ\n\n- วันนักขัตฤกษ์: ${sum.holidays} วัน\n- รายการลดจุดรายวัน: ${sum.reductions} กะ/วัน\n- บันทึกคนลา: ${sum.leaves} รายการ\n- สแปร์ที่มาปฏิบัติงาน: ${sum.spares} รายการ\n- แถวตารางเวรที่แก้ไข: ${sum.rows} แถว (${sum.cycles} รอบ)`);
      } catch (e) {
        cloudWriteError(e);
      }
    }

    onMounted(() => {
      document.addEventListener('fullscreenchange', syncScheduleFullscreen);
      let stickyOffsetFrame = 0;
      const scheduleStickyOffsetUpdate = () => {
        if (stickyOffsetFrame) cancelAnimationFrame(stickyOffsetFrame);
        stickyOffsetFrame = requestAnimationFrame(() => {
          stickyOffsetFrame = 0;
          updateAdminStickyOffset();
        });
      };
      window.addEventListener('scroll', scheduleStickyOffsetUpdate, { passive: true });
      window.addEventListener('resize', scheduleStickyOffsetUpdate, { passive: true });
      window.addEventListener('beforeunload', event => {
        if (scheduleEditMode.value && scheduleEditHasChanges()) { event.preventDefault(); event.returnValue = ''; }
      });
      if (!CLOUD_ENABLED) positionTransfers.value = safeParse('sws_position_transfers', []);
      initUsers();
      initHolidays();
      initDailyReductions();
      initPermanentStaff();
      initFormerStaff();
      initLeaveRecords();
      initSpareArrivals();
      initRegularSpares();
      initSparePeople();
      initPositionSwaps();
      initWageConfig();
      initSchedule();
      loadScheduleDrafts();
      subscribeApprovedSchedulePlan();
      loadGddlBoundaryCycles();
      if (CLOUD_ENABLED) startCloudListeners();
      // อัปเดตเวลาทุกนาที เพื่อให้สถานะ "รอสแปร์ -> ขาด" เปลี่ยนเองเมื่อหมดกะ
      if (typeof setInterval === 'function') setInterval(() => { nowTick.value = Date.now(); }, 60000);
    });

    onBeforeUnmount(() => {
      document.removeEventListener('fullscreenchange', syncScheduleFullscreen);
      document.body.classList.remove('schedule-fullscreen-fallback');
      document.getElementById('app')?.classList.remove('schedule-fullscreen-fallback-active');
      if (unsubApprovedSchedulePlan) { unsubApprovedSchedulePlan(); unsubApprovedSchedulePlan = null; }
    });

    watch([currentTab, adminEditStartDate, adminEditEndDate], () => {
      if (currentTab.value === 'schedule_admin') requestAnimationFrame(updateAdminStickyOffset);
    }, { flush: 'post' });

    watch(isAdmin, allowed => {
      if (!allowed && ['schedule_print', 'schedule_admin', 'permanent_roster', 'spare_registry', 'billing', 'wage_summary', 'admin_settings'].includes(currentTab.value)) {
        currentTab.value = 'schedule';
      }
      if (CLOUD_ENABLED) refreshWageSubscription();
    });

    // หมดเซสชัน/ออกจากระบบขณะอยู่หน้าของ Supervisor ให้กลับหน้าตารางเวร (กันหน้าว่างค้าง)
    watch(isSupervisor, allowed => {
      if (!allowed && ['position_swap', 'sign_sheet'].includes(currentTab.value)) currentTab.value = 'schedule';
    });

    watch(selectedCycleIndex, () => {
      try { localStorage.setItem('sws_selected_cycle', currentCycle.value.id); } catch (e) {}
      initSchedule();
      loadGddlBoundaryCycles();
      // ตั้งช่วงวางบิลเริ่มต้นให้ตรงกับรอบที่เลือก (ผู้ใช้ยังแก้เองได้)
      const c = currentCycle.value;
      billingStartDate.value = fmtDate(new Date(c.startYear, c.startMonthNum - 1, 23));
      billingEndDate.value = fmtDate(new Date(c.endYear, c.endMonthNum - 1, 22));
      schedStartDate.value = fmtDate(new Date(c.startYear, c.startMonthNum - 1, 23));
      schedEndDate.value = fmtDate(new Date(c.endYear, c.endMonthNum - 1, 22));
      if (!scheduleEditMode.value) {
        adminEditStartDate.value = fmtDate(new Date(c.startYear, c.startMonthNum - 1, 23));
        adminEditEndDate.value = fmtDate(new Date(c.endYear, c.endMonthNum - 1, 22));
      }
      if (currentTab.value === 'schedule_admin') { loadScheduleEditHistory(); loadScheduleDrafts(); }
    });

    watch([billingStartDate, billingEndDate], () => {
      loadBillingCycles();
    });

    watch([schedStartDate, schedEndDate], () => {
      loadCyclesForDays(schedRangeDays.value);
    });

    watch([adminEditStartDate, adminEditEndDate], () => {
      if (scheduleEditMode.value || !adminEditDays.value.length) return;
      const start = parseDate(adminEditStartDate.value), end = parseDate(adminEditEndDate.value);
      if ((end - start) / 86400000 >= 62) return;
      loadCyclesForDays(adminEditDays.value);
    });

    watch([signStartDate, signEndDate], () => {
      loadCyclesForDays(signRangeDays.value);
    });

    // ฟอร์มบันทึกสแปร์: เลือกวันที่ในรอบอื่น -> โหลดตารางรอบนั้นมาเพื่อแสดงจุดที่ต้องการสแปร์
    watch(() => leaveForm.value.date, () => {
      if (showLeaveModal.value && !editingLeaveId.value) onLeaveGuardChange();
    });

    watch([() => spareForm.value.date, showSpareModal], () => {
      if (showSpareModal.value && spareForm.value.date) loadCyclesForDays([{ date: parseDate(spareForm.value.date) }]);
    });

    return {
      currentTab,
      selectTab,
      currentUser,
      isAdmin,
      isSupervisor,
      scheduleEditMode,
      scheduleEditDirty,
      adminEditStartDate,
      adminEditEndDate,
      adminEditDays,
      adminEditCycleIds,
      adminEditSelectedNameDate,
      adminEditGridRows,
      adminEditPerson,
      adminEditDisplayShift,
      adminEditColumnTotal,
      adminEditShift,
      adminEditLastChange,
      scheduleEditHistory,
      scheduleEditHistoryError,
      scheduleDrafts,
      scheduleDraftsReady,
      scheduleDraftBusy,
      scheduleDraftName,
      scheduleDraftImportName,
      scheduleDraftEffectiveDate,
      scheduleDraftUseUntilDate,
      scheduleDraftContinuous,
      approvedSchedulePlan,
      scheduleDraftMessage,
      scheduleDraftStageSummary,
      expandedScheduleDraftId,
      loadScheduleDrafts,
      saveCurrentScheduleAsDraft,
      importScheduleDraftCsv,
      removeScheduleDraft,
      toggleScheduleDraft,
      scheduleDraftShiftTotal,
      scheduleDraftRepeatDays,
      scheduleDraftCanPrepare,
      approveScheduleDraftForDateRange,
      approveScheduleDraftForOngoingUse,
      stopApprovedSchedulePlan,
      prepareScheduleFromDraft,
      scheduleEditRollbackTarget,
      loadScheduleEditHistory,
      rollbackLatestScheduleEdit,
      scrollAdminSchedule,
      beginScheduleEdit,
      saveScheduleEdits,
      cancelScheduleEdits,
      transferDrafts,
      transferDate,
      transferDateMin,
      transferFromNo,
      transferToNo,
      transferSourceOptions,
      transferTargetOptions,
      scheduleAdminPreviewRows,
      positionTransfers,
      positionTransferHistory,
      addPositionTransferDraft,
      removePositionTransferDraft,
      isGuardViewer,
      showLoginModal,
      showRegisterModal,
      loginForm,
      registerForm,
      handleLogin,
      handleRegister,
      logout,
      userAccounts,
      approveSupervisor,
      suspendSupervisor,
      deleteSupervisor,
      permanentStaff,
      editingStaff,
      showStaffModal,
      openEditStaff,
      saveStaffModal,
      formerStaff,
      showFormerStaff,
      showEndEmploymentModal,
      endingStaff,
      endEmploymentDate,
      openEndEmployment,
      vacateStaff,
      publicHolidays,
      newHoliday,
      addHoliday,
      removeHoliday,
      isPublicHoliday,
      getHolidayName,
      dailyReductionsReady,
      showDailyReductionModal,
      dailyReductionForm,
      openDailyReductionModal,
      changeDailyReductionDate,
      getDailyReductionOptions,
      saveDailyReductionForm,
      getDailyReductionCodes,
      getReducedPostCodeForStaff,
      payrollCycles,
      selectedCycleIndex,
      currentCycle,
      currentCycleDays,
      scheduleData,
      scheduleFullscreenRoot,
      scheduleFullscreen,
      scheduleFullscreenFallback,
      scheduleTableZoom,
      toggleScheduleFullscreen,
      zoomScheduleTable,
      gddlBoundaryLoaded,
      scheduleRowsReady,
      isWeekend,
      getEffectiveShift,
      formatDisplayDate,
      formatActionTimestamp,
      getScheduleGddlStats,
      getShiftStyle,
      editShift,
      countShifts,
      cloudEnabled: CLOUD_ENABLED,
      activeStaff,
      nowTick,
      spareArrivals,
      getSpareWeeklyGddlStats,
      getSpareNextAvailableDates,
      formatSpareAvailableDate,
      gddlMaxWeekDays: GDDL_MAX_WEEK_DAYS,
      showSpareModal,
      spareForm,
      editingSpareArrivalId,
      openSpareModal,
      openEditSpareModal,
      onSparePersonChange,
      submitSpare,
      cancelSpare,
      spareDayStats,
      spareSpotOptions,
      pinUnlocked,
      pinInput,
      pinError,
      pinRemember,
      submitPin,
      lockApp,
      spareTotals,
      spareShortagePoints,
      selectedDateStr,
      toggleSelectDate,
      selectedGuardId,
      toggleSelectGuard,
      selectedSpareDate,
      selectSpareDate,
      spareStatusText,
      spareStatusClass,
      schedStartDate,
      schedEndDate,
      schedRangeDays,
      schedRangeTruncated,
      schedPrint,
      schedLeaveInRange,
      schedSpareInRange,
      schedSpareRoster,
      schedReductionsInRange,
      schedShortagesInRange,
      signStartDate,
      signEndDate,
      signMaxDays,
      signRangeDays,
      signRangeTruncated,
      signSheets,
      signReviewItems,
      signHasReviewItems,
      signLockedAssignments,
      signReviewConfirmed,
      signReviewSignature,
      setSignReassignment,
      cancelSignConfirmation,
      cancelSignReassignment,
      cancelSignLockedAssignment,
      confirmSignAssignments,
      printSignSheet,
      printSchedule,
      printAdminSchedule,
      exportAdminScheduleCsv,
      buildScheduleCsv,
      exportScheduleCsv,
      exportScheduleSectionCsv,
      cloudStatus,
      authReady,
      migrateLocalToCloud,
      checkGDDL,
      weeklyHoursStats,
      gddlMaxWeekHours: GDDL_MAX_WEEK_HOURS,
      selectedGuardStats,
      getDailyContract,
      getDailyActual,
      getDailySpareGap,
      getDailyGapLabel,
      resetScheduleToMaster,
      leaveRecords,
      showLeaveModal,
      leaveForm,
      leaveReasons,
      editingLeaveId,
      openLeaveModal,
      openEditLeaveModal,
      onLeaveGuardChange,
      submitLeave,
      cancelLeave,
      billingStartDate,
      billingEndDate,
      billingDays,
      billingGuardSummaries,
      billingSpareDispatches,
      printBilling,
      invoice,
      getPositionWorkHours,
      selectedGuardNo,
      selectedGuard,
      guardWorkHoursText,
      selectedGuardLeaveDays,
      showChangePasswordModal,
      changePasswordForm,
      changePasswordError,
      changePasswordLoading,
      openChangePasswordModal,
      handleChangePassword,
      // สแปร์ประจำ
      regularSpares,
      regularSparesReady,
      regularSparesLoadError,
      showRegularSpareMgr,
      regularSpareForm,
      addRegularSpare,
      removeRegularSpare,
      pickRegularSpare,
      sparePeople,
      sparePeopleReady,
      sparePeopleLoadError,
      spareArrivalsLoadError,
      spareArrivalsReady,
      spareRegistryRetrying,
      retrySpareRegistryLoads,
      unlinkedSpareCount,
      sparePersonForm,
      editingSparePersonId,
      sparePersonSearch,
      spareMergeSourceId,
      spareMergeTargetId,
      spareRegistryBusy,
      legacySpareReviewItems,
      legacySpareReviewCandidates,
      openLegacySpareReview,
      closeLegacySpareReview,
      activeSparePeople,
      filteredSparePeople,
      spareMergedIntoLabel,
      sparePersonAliasLabels,
      spareDuplicateGroups,
      openNewSparePerson,
      editSparePerson,
      cancelSparePersonEdit,
      saveSparePerson,
      setSparePersonActive,
      migrateLegacySparePeople,
      mergeSparePeople,
      spareHistoryCount: (personId) => spareArrivals.value.filter(r => r.personId === personId).length,
      // สลับจุดภายในกะ (Sup / Admin)
      currentCycleLeaves,
      currentCycleSpares,
      currentCycleSwaps,
      positionSwaps,
      showSwapModal,
      swapForm,
      swapOptions,
      openSwapModal,
      submitSwap,
      cancelSwap,
      getGuardSwapOnDate,
      // อัตราค่าแรง & สรุปค่าแรง (เฉพาะ Admin)
      wageConfig,
      showWageSettings,
      selectedWageGuardDetail,
      saveWageConfig,
      resetWageConfigDefault,
      getPositionAllowanceLabel,
      wageSummaries,
      wageGrandTotals,
      spareWageSummaries,
      spareWageTotals,
      schedulePersons,
      leavePeopleOnDate,
      fmtMoney,
      exportWageCsv,
      printWageSummary,
      // แก้ไขรายการสแปร์ย้อนหลัง (Admin)
      editingSpareId,
      spareEditForm,
      startEditSpare,
      cancelEditSpare,
      saveEditSpare
    };
  }
}).mount('#app');
