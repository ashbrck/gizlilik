// Fiske Futbolu: yalnızca çevrimiçi oda için Firebase (CalmOver'ın calmover-70e4d projesi).
// Hesap yok: ilk çevrimiçi oyunda anonim giriş yapılır, rakibe takma ad görünür.
import { initializeApp } from "./vendor/firebase/firebase-app.js";
import { getAuth, signInAnonymously } from "./vendor/firebase/firebase-auth.js";
import { getDatabase, ref, get, onValue, onDisconnect, runTransaction, set, update, remove,
  query, orderByChild, limitToLast, limitToFirst, endAt, push, serverTimestamp } from "./vendor/firebase/firebase-database.js";

const app = initializeApp({
  apiKey: "AIzaSyASk3_rI1EmnQWw09zv5onugsGVMN2lUNA",
  authDomain: "calmover-70e4d.firebaseapp.com",
  databaseURL: "https://calmover-70e4d-default-rtdb.europe-west1.firebasedatabase.app",
  projectId: "calmover-70e4d",
  storageBucket: "calmover-70e4d.firebasestorage.app",
  messagingSenderId: "889333994727",
  appId: "1:889333994727:web:66f7f1cd62de3e5d557e42"
});
const auth = getAuth(app);
const database = getDatabase(app);

window.FiskeFirebase = {
  auth, database, ref, get, onValue, onDisconnect, runTransaction, set, update, remove,
  query, orderByChild, limitToLast, limitToFirst, endAt, push, serverTimestamp,
  async girisYap() {
    if (auth.currentUser) return auth.currentUser;
    try { return (await signInAnonymously(auth)).user; }
    catch (error) {
      const code = String(error && error.code || "");
      if (/network/.test(code)) throw new Error("İnternet bağlantısı yok.");
      if (/operation-not-allowed|admin-restricted/.test(code)) throw new Error("Çevrimiçi oyun şu an kapalı (sunucuda anonim giriş açık değil).");
      throw error;
    }
  },
  // Anonim kimliği siler (giriş hiç yapılmadıysa yapılacak bir şey yok)
  async kimligiSil() {
    await auth.authStateReady();
    if (auth.currentUser) await auth.currentUser.delete();
  }
};
